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
import type { MessageSigner } from "./ed25519.js";
import { E2eeError } from "./e2ee.js";
import {
  InsufficientFundsError,
  NetworkError,
  ReceiptError,
  ReplyError,
  SellerResponseError,
  WalletSetupError,
} from "./errors.js";
import { HttpError } from "./http.js";
import { ManifestError, type SignedOfferingManifest, verifyManifest } from "./manifest.js";
import { type PricingNusd, nanodollarsToStroopsCeil, turnCeilingNanodollars } from "./metering.js";
import type { CloseAck } from "./protocol.js";
import type { FetchLike } from "./seller_connection.js";
import type { BuyerLedger } from "./soroban.js";
import { errorText } from "./validate.js";
import { type WireDomain, createWireDomain } from "./wire.js";

export interface BuyerSessionOptions {
  config: StarcastConfig;
  /** The account that holds the deposit. */
  address: string;
  /** The key that the deposit names. */
  signer: MessageSigner;
  ledger: BuyerLedger;
  directory: Pick<DirectoryClient, "fetchManifest">;
  records: ChannelRecords;
  fetch?: FetchLike;
  now?: () => number;
  /** The most time that one seller gets to settle, however it spends it. */
  closeTimeoutMs?: number;
  /** How long to wait until the ledger shows a close that the seller reports. */
  closeConfirmMs?: number;
  /** Wait before the ledger is read again. */
  closePollMs?: number;
}

export interface BuyOptions {
  signal?: AbortSignal;
  /** True unless set to false. Sellers with a key are encrypted to in any case. */
  requireE2ee?: boolean;
}

export type SettleResult = { channelId: string; sellerAddress: string } & (
  /** The seller has settled it, and the ledger shows it as closed. */
  | { status: "settled"; spentStroops: bigint; txHash: string | null }
  /** It holds no money: it was never opened, or the ledger had closed it already. */
  | { status: "nothing_to_do" }
  /**
   * The ledger still shows it as open, because the seller did not answer, did not do what it says, or
   * cannot settle it with this wallet, such as when the key was lost with the page. `requestClose` and
   * `finalizeTimeoutClose` on the ledger get the money back. `reason` has no full stop at its end.
   */
  | { status: "needs_request_close"; reason: string }
  /** The ledger cannot be read, so nobody knows. */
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
/** Settling takes the seller a transaction. One that takes longer must not hold up the page. */
const CLOSE_TIMEOUT_MS = 30_000;
/** Ledgers after its deadline until a channel that is not there counts as void, as RPC nodes can lag. */
const VOID_MARGIN_LEDGERS = 5;
/** The same as in the CLI. An RPC node can be a ledger behind the seller's. */
const CLOSE_CONFIRM_MS = 5_000;
const CLOSE_POLL_MS = 1_000;

/**
 * What the ledger says about a channel. `absent` ones can still be opened by their seller, and `void`
 * ones cannot any more.
 */
type OnLedger = "open" | "closed" | "absent" | "void";

interface SellerChannel {
  channel: BrowserBuyerChannel;
  sellerAddress: string;
  deadlineLedger: number;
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
      deadlineLedger: terms.deadlineLedger,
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
   *
   * A channel is forgotten only once the ledger shows that it holds no money, whatever its seller says:
   * without its record, nobody here could ask for the reserve back.
   */
  async settleAll(signal?: AbortSignal): Promise<SettleResult[]> {
    const { records, address } = this.#options;
    const open = await Promise.all([...this.#channels.values()].map((channel) => channel.catch(() => null)));
    const known = new Map([...open.filter((c) => c !== null), ...this.#retired].map((c) => [c.channel.channelIdHex, c]));
    const earlier = records.list(address).filter((record) => !known.has(record.channelIdHex));
    return Promise.all([
      ...[...known.values()].map((current) => this.#settleKnown(current, signal)),
      ...earlier.map((record) => this.#settleEarlier(record, signal)),
    ]);
  }

  async #settleKnown(current: SellerChannel, signal?: AbortSignal): Promise<SettleResult> {
    const { channel } = current;
    const { sellerPkHex, channelIdHex } = channel;
    const result = await this.#settle(channel, { ...current, channelIdHex }, signal);
    // The seller takes no further turn in a channel that it calls closed, so the next one needs another.
    if (!channel.mayBeOpen || result.isOver) this.#retire(sellerPkHex, current);
    if (result.isOver) this.#retired.delete(current);
    else if (channel.isReserveSent && current.isRetired) this.#retired.add(current);
    return result.result;
  }

  async #settleEarlier(record: OpenedChannel, signal?: AbortSignal): Promise<SettleResult> {
    const { records, signer, directory, config } = this.#options;
    const { channelIdHex } = record;
    const base = { channelId: channelIdHex, sellerAddress: record.sellerAddress };
    let onLedger: OnLedger;
    try {
      onLedger = await this.#lookUp(record);
    } catch (err) {
      return { ...base, status: "failed", reason: errorText(err) };
    }
    if (onLedger !== "open") {
      if (onLedger !== "absent") records.remove(channelIdHex);
      return { ...base, status: "nothing_to_do" };
    }
    if (record.signingKeyHex !== signer.publicKeyHex) {
      return { ...base, status: "needs_request_close", reason: "The key that opened this channel is gone" };
    }
    let channel: BrowserBuyerChannel;
    try {
      const manifest = await verifyManifest(await directory.fetchManifest(record.sellerPk), {
        nowUnix: Math.floor(this.#now() / 1000),
        allowLocalEndpoints: config.allowLocalEndpoints,
      });
      channel = BrowserBuyerChannel.resume(await this.#channelOptions(manifest), channelIdHex);
    } catch (err) {
      return { ...base, status: "needs_request_close", reason: whyNotSettled(err) };
    }
    return (await this.#settle(channel, record, signal)).result;
  }

  /** `isOver` if the channel holds no money and never will. Its record is gone then. */
  async #settle(
    channel: BrowserBuyerChannel,
    known: Pick<OpenedChannel, "channelIdHex" | "sellerAddress" | "deadlineLedger">,
    signal?: AbortSignal,
  ): Promise<{ result: SettleResult; isOver: boolean }> {
    const { records, closeTimeoutMs = CLOSE_TIMEOUT_MS } = this.#options;
    const { channelIdHex } = known;
    const base = { channelId: channelIdHex, sellerAddress: known.sellerAddress };
    const over = (result: SettleResult) => {
      records.remove(channelIdHex);
      return { result, isOver: true };
    };
    if (!channel.isReserveSent) return over({ ...base, status: "nothing_to_do" });

    let ack: CloseAck | null = null;
    let reason = "The seller says that it has settled, but the ledger does not show it";
    let onLedger: OnLedger;
    const timeout = AbortSignal.timeout(closeTimeoutMs);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      ack = await unlessAborted(channel.close(stop), stop);
    } catch (err) {
      if (signal?.aborted) return { result: { ...base, status: "failed", reason: errorText(err) }, isOver: false };
      reason = timeout.aborted ? "The seller did not finish closing in time" : whyNotSettled(err);
    }
    try {
      onLedger = ack ? await this.#waitForClose(known, signal) : await this.#lookUp(known);
    } catch (err) {
      return { result: { ...base, status: "failed", reason: `${reason}. ${errorText(err)}` }, isOver: false };
    }
    switch (onLedger) {
      case "closed":
        return over(
          ack
            ? { ...base, status: "settled", spentStroops: ack.spentStroops, txHash: ack.txHash }
            : { ...base, status: "nothing_to_do" },
        );
      case "void":
        return over({ ...base, status: "nothing_to_do" });
      case "absent":
        return { result: { ...base, status: "nothing_to_do" }, isOver: false };
      case "open":
        return { result: { ...base, status: "needs_request_close", reason }, isOver: false };
    }
  }

  async #lookUp({ channelIdHex, deadlineLedger }: Pick<OpenedChannel, "channelIdHex" | "deadlineLedger">): Promise<OnLedger> {
    const { ledger } = this.#options;
    // In this order: a channel that is opened between the two reads is seen, and not taken for void.
    const latestLedger = await ledger.latestLedger();
    const channel = await ledger.getChannel(channelIdHex);
    if (channel) return channel.status === "closed" ? "closed" : "open";
    return latestLedger > deadlineLedger + VOID_MARGIN_LEDGERS ? "void" : "absent";
  }

  /** Reads the ledger until it shows that the channel is closed, or for `closeConfirmMs`. */
  async #waitForClose(
    channel: Pick<OpenedChannel, "channelIdHex" | "deadlineLedger">,
    signal?: AbortSignal,
  ): Promise<OnLedger> {
    const { closeConfirmMs = CLOSE_CONFIRM_MS, closePollMs = CLOSE_POLL_MS } = this.#options;
    const giveUpAt = performance.now() + closeConfirmMs;
    let last: OnLedger | undefined;
    for (;;) {
      const isLastTry = performance.now() >= giveUpAt || signal?.aborted === true;
      try {
        last = await this.#lookUp(channel);
        if (last === "closed" || last === "void") return last;
      } catch (err) {
        if (isLastTry && last === undefined) throw err;
      }
      if (isLastTry && last !== undefined) return last;
      await new Promise((resolve) => setTimeout(resolve, closePollMs));
    }
  }
}

/** Rejects when `signal` fires, also if `work` waits for something that does not listen to it. */
async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop = () => {};
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason as Error);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** For the user, and without a word of the seller's: it may say anything. */
function whyNotSettled(err: unknown): string {
  if (err instanceof ReceiptError) return err.message;
  if (err instanceof NetworkError) return "The seller could not be reached";
  if (err instanceof ManifestError) return "The seller is no longer listed in the directory";
  if (err instanceof HttpError) return "The directory did not answer";
  if (err instanceof ReplyError && err.code === "wrong_channel") return err.message;
  if (!(err instanceof SellerResponseError)) return "The seller did not answer as it should";
  switch (err.code) {
    case "unknown_channel":
      return "The seller does not know this channel";
    case "seller_not_found":
    case "seller_offline":
    case "seller_timeout":
      return "The seller did not answer";
    default:
      return "The seller did not settle";
  }
}
