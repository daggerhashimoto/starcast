/**
 * Buys from any number of sellers with one deposit. It keeps one open channel per seller, reserves
 * money when a channel is needed, replaces a channel that can no longer be used, and settles them all.
 */

import { formatStroops } from "./amounts.js";
import { canonicalJson, utf8Length } from "./bytes.js";
import {
  BrowserBuyerChannel,
  type BrowserBuyerChannelOptions,
  DEADLINE_AHEAD_LEDGERS,
  DEFAULT_MAX_RESERVE_STROOPS,
  type TurnEvent,
  type TurnRequest,
  priceChanged,
  readAmount,
} from "./channel.js";
import type { ChannelRecords, OpenedChannel } from "./channel_records.js";
import type { StarcastConfig } from "./config.js";
import type { DirectoryClient, DirectoryOffering } from "./directory.js";
import { manifestSecondsLeft } from "./directory.js";
import type { Ed25519Signer } from "./ed25519.js";
import { E2eeError } from "./e2ee.js";
import { InsufficientFundsError, ReceiptError, SellerResponseError, WalletSetupError } from "./errors.js";
import { type SignedOfferingManifest, verifyManifest } from "./manifest.js";
import { type PricingNusd, nanodollarsToStroopsCeil, turnCeilingNanodollars } from "./metering.js";
import type { FetchLike } from "./seller_connection.js";
import type { BuyerLedger } from "./soroban.js";
import { errorText } from "./validate.js";
import { type WireDomain, createWireDomain } from "./wire.js";

export interface BuyerSessionOptions {
  config: StarcastConfig;
  /** The account that holds the deposit. */
  address: string;
  /** The key that the deposit names. */
  signer: Ed25519Signer;
  ledger: BuyerLedger;
  directory: Pick<DirectoryClient, "fetchManifest">;
  records: ChannelRecords;
  fetch?: FetchLike;
  now?: () => number;
}

export interface BuyOptions {
  signal?: AbortSignal;
  /** True unless set to false. Sellers with a key are encrypted to in any case. */
  requireE2ee?: boolean;
}

export type SettleResult = { channelId: string; sellerAddress: string } & (
  | { status: "settled"; spentStroops: bigint; txHash: string | null }
  /** It was never opened, or the ledger had closed it already. */
  | { status: "nothing_to_do" }
  /**
   * The seller cannot settle it with this wallet, for example because the key was lost when the page
   * was closed. `requestClose` and `finalizeTimeoutClose` on the ledger get the money back.
   */
  | { status: "needs_request_close"; reason: string }
  | { status: "failed"; reason: string }
);

/** 0.05 USDC for each seller, so that a small deposit is enough for several. */
export const DEFAULT_RESERVE_STROOPS = 500_000n;
/** What sellers open a channel for at least. */
const MIN_RESERVE_STROOPS = 100_000n;
/** About a day. Until it is over, a seller that vanished can hold on to the reserve. */
const SESSION_TTL_LEDGERS = 17_280;
/** Sellers take no request in the last 360 ledgers of a channel. */
const MIN_REMAINING_LEDGERS = 400;
/** No ledger closes faster than this. */
const MIN_LEDGER_MS = 4_000;
const MAX_CHANNELS_TRIED = 3;
/** A manifest with less time left than this is fetched again before it is used. */
const MIN_MANIFEST_SECONDS = 30;

interface SellerChannel {
  channel: BrowserBuyerChannel;
  sellerAddress: string;
  sessionTtlLedgers: number;
  createdAt: number;
  /** Gets no further turn. */
  isRetired: boolean;
}

export class BuyerSession {
  readonly #options: BuyerSessionOptions;
  readonly #domain: Promise<WireDomain>;
  /** The channel in use with each seller, by its key. A promise while it is being made. */
  readonly #channels = new Map<string, Promise<SellerChannel>>();
  /** Channels that may be open and are not used any more. */
  readonly #retired = new Set<SellerChannel>();
  /** Sellers that have shown an encryption key. An older manifest without one does not undo that. */
  readonly #encrypting = new Set<string>();

  constructor(options: BuyerSessionOptions) {
    this.#options = options;
    this.#domain = createWireDomain(options.config.networkPassphrase, options.config.channelsContract);
  }

  /**
   * Runs one turn with the seller of `target` and pays for it. See `BrowserBuyerChannel.infer`, which
   * this calls on an open channel, or on a new one.
   *
   * Throws `WalletSetupError` or `InsufficientFundsError` if there is nothing to pay with, and
   * `price_changed` if the seller asks for other prices by now than `target` shows.
   */
  async *infer(target: DirectoryOffering, request: TurnRequest, options: BuyOptions = {}): AsyncGenerator<TurnEvent> {
    const manifest = await this.#currentManifest(target, request.service_id);
    const sellerPk = manifest.seller_ed25519_pk;
    if (manifest.encryption_x25519_pk !== undefined) this.#encrypting.add(sellerPk);
    else if (target.supportsE2ee || this.#encrypting.has(sellerPk)) {
      // Also with `requireE2ee` off: who saw a lock before must not lose it without a word.
      throw new E2eeError("downgraded", "The seller no longer publishes an encryption key. Nothing was sent in plain text.");
    } else if (options.requireE2ee ?? true) {
      throw new E2eeError("downgraded", "This seller publishes no encryption key, so it cannot be sent encrypted requests");
    }
    const pricing = target.offering.pricing_nusd;
    let minReserve = 0n;
    for (let tried = 1; ; tried++) {
      options.signal?.throwIfAborted();
      const current = await this.#channelFor(manifest, request, pricing, minReserve);
      let hasBegun = false;
      try {
        for await (const event of current.channel.infer(request, { ...options, pricing })) {
          hasBegun = true;
          yield event;
        }
        return;
      } catch (err) {
        // A seller that sent a wrong bill gets no further request in this channel.
        if (err instanceof ReceiptError) this.#retire(sellerPk, current);
        if (hasBegun || !(err instanceof SellerResponseError)) throw err;
        const asked = await this.#reserveAfter(err, current);
        this.#retire(sellerPk, current);
        if (tried === MAX_CHANNELS_TRIED) throw err;
        if (asked > minReserve) minReserve = asked;
      }
    }
  }

  /** The least that a new channel has to reserve, if one may help. Throws otherwise. */
  async #reserveAfter(err: SellerResponseError, { channel }: SellerChannel): Promise<bigint> {
    const reason = String(err.details.reason);
    const asked = readAmount(err.details.min_reserve_stroops);
    const wantsMore = asked > channel.reservedStroops && asked <= DEFAULT_MAX_RESERVE_STROOPS;
    switch (err.code) {
      case "channel_closed":
        return 0n;
      case "reserve_required":
        if (wantsMore) return asked;
        break;
      case "top_up_rejected":
        if (["channel_expired", "channel_not_active", "channel_not_found"].includes(reason)) return 0n;
        break;
      case "reserve_rejected":
        if (["deadline_passed", "nonce_too_low", "channel_exists"].includes(reason)) return 0n;
        if (reason === "below_minimum" && wantsMore) return asked;
        // A seller's word is no reason to blame the wallet, so the ledger has to agree.
        await this.#requireReady(channel.reservedStroops);
        break;
    }
    throw err;
  }

  /** Reads the deposit, and throws if it cannot be reserved from. */
  async #requireReady(neededStroops: bigint) {
    const { ledger, address, signer } = this.#options;
    const [account, isApproved] = await Promise.all([ledger.getBuyer(address), ledger.isModuleApproved(address)]);
    if (!account) throw new WalletSetupError("no_deposit", "Deposit some USDC first");
    if (account.signingKeyHex !== signer.publicKeyHex) {
      throw new WalletSetupError(
        "session_key_not_authorized",
        "Your deposit follows another signing key, such as one from another tab. Authorize this one first.",
      );
    }
    if (!isApproved) {
      throw new WalletSetupError("module_not_approved", "Approve the channels contract for your deposit first");
    }
    if (account.availableStroops < neededStroops) {
      throw new InsufficientFundsError(
        `This needs ${formatStroops(neededStroops)} USDC, and the deposit has ${formatStroops(account.availableStroops)} available`,
        neededStroops,
        account.availableStroops,
      );
    }
    return account;
  }

  /** The seller's manifest, fetched again if it is about to expire. Its offer must still be the same. */
  async #currentManifest(target: DirectoryOffering, serviceId: string): Promise<SignedOfferingManifest> {
    const { config, directory, now = Date.now } = this.#options;
    if (manifestSecondsLeft(target.manifest, now()) > MIN_MANIFEST_SECONDS) return target.manifest;
    const fresh = await verifyManifest(await directory.fetchManifest(target.sellerPk), {
      nowUnix: Math.floor(now() / 1000),
      allowLocalEndpoints: config.allowLocalEndpoints,
    });
    if (fresh.seller_ed25519_pk !== target.sellerPk) {
      throw new E2eeError("bad_key", "The directory returned another seller's manifest");
    }
    const offering = fresh.offerings.find((o) => o.service_id === serviceId);
    if (!offering || canonicalJson(offering.pricing_nusd) !== canonicalJson(target.offering.pricing_nusd)) {
      throw priceChanged();
    }
    return fresh;
  }

  // --- Channels ------------------------------------------------------------

  async #channelFor(
    manifest: SignedOfferingManifest,
    request: TurnRequest,
    pricing: PricingNusd,
    minReserve: bigint,
  ): Promise<SellerChannel> {
    const sellerPk = manifest.seller_ed25519_pk;
    const existing = this.#channels.get(sellerPk);
    if (existing) {
      const current = await existing.catch(() => null);
      if (current && this.#isUsable(current)) {
        current.channel.adopt(manifest);
        return current;
      }
      if (current) this.#retire(sellerPk, current);
      // Another turn may have replaced it while this one waited.
      const newer = this.#channels.get(sellerPk);
      if (newer && newer !== existing) return this.#channelFor(manifest, request, pricing, minReserve);
    }
    const created = this.#open(manifest, request, pricing, minReserve);
    this.#channels.set(sellerPk, created);
    created.catch(() => {
      if (this.#channels.get(sellerPk) === created) this.#channels.delete(sellerPk);
    });
    return created;
  }

  #isUsable({ channel, sessionTtlLedgers, createdAt, isRetired }: SellerChannel): boolean {
    const ledgersPassed = (this.#now() - createdAt) / MIN_LEDGER_MS;
    return !isRetired && channel.isUsable && sessionTtlLedgers - ledgersPassed >= MIN_REMAINING_LEDGERS;
  }

  async #open(
    manifest: SignedOfferingManifest,
    request: TurnRequest,
    pricing: PricingNusd,
    minReserve: bigint,
  ): Promise<SellerChannel> {
    const { ledger, records, address, signer } = this.#options;
    const ceiling = nanodollarsToStroopsCeil(
      // The request ID and the like come on top of what is known here.
      turnCeilingNanodollars(utf8Length(JSON.stringify(request)) + 256, request.max_output_tokens, pricing),
    );
    const needed = [ceiling, minReserve, MIN_RESERVE_STROOPS].reduce((a, b) => (a > b ? a : b));
    const [account, latestLedger, contract] = await Promise.all([
      this.#requireReady(needed),
      ledger.latestLedger(),
      ledger.getChannelsConfig(),
    ]);
    const wanted = needed > DEFAULT_RESERVE_STROOPS ? needed : DEFAULT_RESERVE_STROOPS;
    const terms = {
      maxAmountStroops: wanted < account.availableStroops ? wanted : account.availableStroops,
      deadlineLedger: latestLedger + DEADLINE_AHEAD_LEDGERS,
      sessionTtlLedgers: Math.min(SESSION_TTL_LEDGERS, contract.maxSessionTtlLedgers),
      reserveNonce: account.reserveNonceFloor,
    };
    const channel = await BrowserBuyerChannel.create(await this.#channelOptions(manifest), terms);
    // Before anything is sent, so that no reserve is ever forgotten.
    records.add({
      channelIdHex: channel.channelIdHex,
      buyer: address,
      signingKeyHex: signer.publicKeyHex,
      sellerPk: manifest.seller_ed25519_pk,
      sellerAddress: manifest.seller_address,
      deadlineLedger: terms.deadlineLedger,
      createdAtUnix: Math.floor(this.#now() / 1000),
    });
    return {
      channel,
      sellerAddress: manifest.seller_address,
      sessionTtlLedgers: terms.sessionTtlLedgers,
      createdAt: this.#now(),
      isRetired: false,
    };
  }

  async #channelOptions(manifest: SignedOfferingManifest): Promise<BrowserBuyerChannelOptions> {
    const { config, signer, address, ledger, directory, fetch } = this.#options;
    return {
      signer,
      buyer: address,
      manifest,
      domain: await this.#domain,
      directoryUrl: config.directoryUrl,
      fetchManifest: () => directory.fetchManifest(manifest.seller_ed25519_pk),
      funding: {
        latestLedger: () => ledger.latestLedger(),
        availableStroops: async () => (await ledger.getBuyer(address))?.availableStroops ?? 0n,
      },
      allowLocalEndpoints: config.allowLocalEndpoints,
      ...(fetch ? { fetch } : {}),
      now: () => this.#now(),
    };
  }

  #retire(sellerPk: string, current: SellerChannel): void {
    current.isRetired = true;
    if (current.channel.mayBeOpen) this.#retired.add(current);
    const inUse = this.#channels.get(sellerPk);
    void inUse?.then(
      (channel) => {
        if (channel === current && this.#channels.get(sellerPk) === inUse) this.#channels.delete(sellerPk);
      },
      () => {},
    );
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  // --- Settling ------------------------------------------------------------

  /**
   * Asks every seller to settle now, which returns what is left of each reserve to the deposit. It
   * includes channels of earlier page loads. One that fails does not keep the others from settling.
   */
  async settleAll(signal?: AbortSignal): Promise<SettleResult[]> {
    const { records, address } = this.#options;
    const open = await Promise.all([...this.#channels.values()].map((channel) => channel.catch(() => null)));
    const known = new Map([...open.filter((c) => c !== null), ...this.#retired].map((c) => [c.channel.channelIdHex, c]));
    const earlier = records.list(address).filter((record) => !known.has(record.channelIdHex));
    return Promise.all([
      ...[...known.values()].map((current) => this.#settle(current.channel, current.sellerAddress, signal, current)),
      ...earlier.map((record) => this.#settleEarlier(record, signal)),
    ]);
  }

  async #settle(
    channel: BrowserBuyerChannel,
    sellerAddress: string,
    signal?: AbortSignal,
    current?: SellerChannel,
  ): Promise<SettleResult> {
    const base = { channelId: channel.channelIdHex, sellerAddress };
    try {
      const ack = await channel.close(signal);
      this.#options.records.remove(channel.channelIdHex);
      if (current) {
        this.#retire(channel.sellerPkHex, current);
        this.#retired.delete(current);
      }
      return ack
        ? { ...base, status: "settled", spentStroops: ack.spentStroops, txHash: ack.txHash }
        : { ...base, status: "nothing_to_do" };
    } catch (err) {
      // The seller has never opened it, or has lost it. Only the ledger knows which.
      if (err instanceof SellerResponseError && err.code === "unknown_channel") {
        const onLedger = await this.#options.ledger.getChannel(channel.channelIdHex).catch(() => undefined);
        if (onLedger === null || onLedger?.status === "closed") return { ...base, status: "nothing_to_do" };
        return { ...base, status: "needs_request_close", reason: err.message };
      }
      if (err instanceof ReceiptError) return { ...base, status: "needs_request_close", reason: err.message };
      return { ...base, status: "failed", reason: errorText(err) };
    }
  }

  async #settleEarlier(record: OpenedChannel, signal?: AbortSignal): Promise<SettleResult> {
    const { ledger, records, signer, directory, config } = this.#options;
    const base = { channelId: record.channelIdHex, sellerAddress: record.sellerAddress };
    try {
      const onLedger = await ledger.getChannel(record.channelIdHex);
      if (!onLedger || onLedger.status === "closed") {
        if (onLedger || (await ledger.latestLedger()) > record.deadlineLedger) records.remove(record.channelIdHex);
        return { ...base, status: "nothing_to_do" };
      }
      if (record.signingKeyHex !== signer.publicKeyHex) {
        return { ...base, status: "needs_request_close", reason: "The key that opened this channel is gone" };
      }
      const manifest = await verifyManifest(await directory.fetchManifest(record.sellerPk), {
        nowUnix: Math.floor(this.#now() / 1000),
        allowLocalEndpoints: config.allowLocalEndpoints,
      });
      const channel = BrowserBuyerChannel.resume(await this.#channelOptions(manifest), record.channelIdHex);
      return await this.#settle(channel, record.sellerAddress, signal);
    } catch (err) {
      return { ...base, status: "failed", reason: errorText(err) };
    }
  }
}
