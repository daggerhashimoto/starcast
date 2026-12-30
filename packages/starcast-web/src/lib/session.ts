/**
 * Buys from any number of sellers with one deposit. It keeps one open channel per seller, reserves
 * money when a channel is needed, replaces a channel that can no longer be used, and settles them all.
 */

import { formatStroops } from "./amounts.js";
import type { BillingObserver } from "./activity.js";
import {
  BrowserBuyerChannel,
  type BrowserBuyerChannelOptions,
  DEADLINE_AHEAD_LEDGERS,
  DEFAULT_MAX_RESERVE_STROOPS,
  type TurnEvent,
  type TurnRequest,
  type TurnOptions,
  priceChanged,
  readAmount,
} from "./channel.js";
import type { ChannelRecords, OpenedChannel } from "./channel_records.js";
import type { StarcastConfig } from "./config.js";
import type { DirectoryClient, DirectoryOffering } from "./directory.js";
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
import { exclusion, materialTerms, offerTerms, restrictions } from "./market.js";
import { rulesFor } from "./navigation.js";
import type { PricingNusd } from "./metering.js";
import { type CurrentLock, DEFAULT_RESERVE_STROOPS, MIN_RESERVE_STROOPS, requestBudget } from "./turn_budget.js";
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
  observe?: BillingObserver;
  fetch?: FetchLike;
  now?: () => number;
  /** The most time that one seller gets to settle, however it spends it. */
  closeTimeoutMs?: number;
  /** How long to wait until the ledger shows a close that the seller reports. */
  closeConfirmMs?: number;
  /** Wait before the ledger is read again. */
  closePollMs?: number;
}

export type BuyOptions = Omit<TurnOptions, "pricing">;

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
export { DEFAULT_RESERVE_STROOPS };
/** About a day. Until it is over, a seller that vanished can hold on to the reserve. */
const SESSION_TTL_LEDGERS = 17_280;
/** Sellers take no request in the last 360 ledgers of a channel. */
const MIN_REMAINING_LEDGERS = 400;
/** No ledger closes faster than this. */
const MIN_LEDGER_MS = 4_000;
const MAX_CHANNELS_TRIED = 3;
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
  readonly #live = new Map<string, SellerChannel>();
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
    const { approval } = options;
    const pricing = target.offering.pricing_nusd;
    const budget = requestBudget(request, pricing);
    const lock = this.currentLock(target.sellerPk);
    if (approval && (approval.terms !== offerTerms(target) || budget.maxTurnStroops > approval.maxTurnStroops ||
        approval.maxAdditionalLockStroops < 0n || approval.channelId !== (lock?.channelId ?? null) ||
        approval.reviewedLockStroops !== (lock?.unconfirmed ? 0n : lock?.reservedStroops ?? 0n) ||
        (lock?.unconfirmed && approval.maxAdditionalLockStroops < lock.reservedStroops))) {
      throw priceChanged();
    }
    const rules = rulesFor(approval?.filters ?? [], options.requireE2ee ?? true);
    const manifest = await this.#currentManifest(target, request.service_id, options.signal, rules);
    const sellerPk = manifest.seller_ed25519_pk;
    if (manifest.encryption_x25519_pk !== undefined) this.#encrypting.add(sellerPk);
    else if (target.supportsE2ee || this.#encrypting.has(sellerPk)) {
      // Also with `requireE2ee` off: who saw a lock before must not lose it without a word.
      throw new E2eeError("downgraded", "The seller no longer publishes an encryption key. Nothing was sent in plain text.");
    } else if (options.requireE2ee ?? true) {
      throw new E2eeError("downgraded", "This seller hasn’t provided an encryption key. Choose a seller that supports encrypted requests.");
    }
    const reasons = restrictions({ ...target, manifest }, { ...rules, reasoning: rules.reasoning || request.reasoning_effort !== undefined },
      this.#now(), { total_input: budget.estimatedInput, output: request.max_output_tokens, cached_included: 0, cache_write: 0 });
    if (reasons.length) throw new ReplyError("route_unavailable", exclusion[reasons[0]!]);
    let minReserve = 0n;
    for (let tried = 1; ; tried++) {
      options.signal?.throwIfAborted();
      const current = await this.#channelFor(manifest, request, pricing, minReserve, approval?.maxAdditionalLockStroops);
      let hasBegun = false;
      try {
        if (approval && current.channel.isReserveUnconfirmed) {
          await this.#checkPendingReserve(current, sellerPk);
          options.signal?.throwIfAborted();
        }
        for await (const event of current.channel.infer(request, { ...options, pricing })) {
          hasBegun = true;
          yield event;
        }
        return;
      } catch (err) {
        // A seller that sent a wrong bill gets no further request in this channel.
        if (err instanceof ReceiptError) this.#retire(sellerPk, current);
        if (hasBegun || !(err instanceof SellerResponseError)) throw err;
        if (approval) {
          if (["channel_closed", "reserve_rejected", "reserve_required"].includes(err.code)) this.#retire(sellerPk, current);
          throw err;
        }
        const asked = await this.#reserveAfter(err, current);
        this.#retire(sellerPk, current);
        if (tried === MAX_CHANNELS_TRIED) throw err;
        if (asked > minReserve) minReserve = asked;
      } finally {
        if (!current.channel.isReserveSent && !current.channel.isBusy) {
          this.#retire(sellerPk, current);
          this.#options.records.remove(current.channel.channelIdHex);
        }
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
    const [account, isApproved] = await Promise.all([
      ledger.getBuyer(address), ledger.isModuleApproved(address), ledger.checkNewLocks(),
    ]);
    if (!account) throw new WalletSetupError("no_deposit", "Deposit some USDC first");
    if (account.signingKeyHex !== signer.publicKeyHex) {
      throw new WalletSetupError(
        "session_key_not_authorized",
        "A different signing key controls this deposit. Approve this session in Wallet.",
      );
    }
    if (!isApproved) {
      throw new WalletSetupError("module_not_approved", "Approve the payment contract in Wallet first.");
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

  /** Every paid action re-reads the listed service. Even an unexpired signature can have been withdrawn. */
  async #currentManifest(target: DirectoryOffering, serviceId: string, signal: AbortSignal | undefined,
    rules: { tools?: boolean }): Promise<SignedOfferingManifest> {
    const { config, directory, now = Date.now } = this.#options;
    const fresh = await verifyManifest(await directory.fetchManifest(target.sellerPk, serviceId, signal, rules), {
      nowUnix: Math.floor(now() / 1000),
      allowLocalEndpoints: config.allowLocalEndpoints,
    });
    if (fresh.seller_ed25519_pk !== target.sellerPk) {
      throw new E2eeError("bad_key", "The offer came from a different seller. Check your selection.");
    }
    if (target.supportsE2ee && !fresh.encryption_x25519_pk) {
      throw new E2eeError("downgraded", "The seller no longer publishes an encryption key. Nothing was sent in plain text.");
    }
    const offering = fresh.offerings.find((o) => o.service_id === serviceId);
    if (!offering || fresh.issued_at_unix < target.manifest.issued_at_unix || !fresh.settlement_chains.includes(config.chain) ||
        materialTerms(fresh, offering) !== offerTerms(target)) {
      throw priceChanged();
    }
    return fresh;
  }

  // --- Channels ------------------------------------------------------------

  currentLock(sellerPk: string): CurrentLock | null {
    const active = this.#live.get(sellerPk);
    if (!active || !this.#isUsable(active)) return null;
    const channel = active.channel;
    if (!channel.isReserveSent) return null;
    return { channelId: channel.channelIdHex, reservedStroops: channel.reservedStroops, usedNusd: channel.committedNusd,
      unconfirmed: channel.isReserveUnconfirmed };
  }

  /** A lost first response is ambiguous. Use the same reserve ID, never a second one on that review. */
  async #checkPendingReserve(current: SellerChannel, sellerPk: string): Promise<void> {
    const { ledger, address, signer } = this.#options;
    const { channel } = current;
    const height = await ledger.latestLedger();
    const record = await ledger.getChannel(channel.channelIdHex);
    if (current.isRetired || this.#live.get(sellerPk) !== current) throw priceChanged();
    if (!record && height <= current.deadlineLedger) return;
    if (!record || record.channelIdHex !== channel.channelIdHex || record.status !== "active" || height > record.expiryLedger ||
        record.buyer !== address || record.signingKeyHex !== signer.publicKeyHex ||
        record.seller !== current.sellerAddress || record.reservedStroops !== channel.reservedStroops) {
      this.#retire(sellerPk, current);
      throw priceChanged();
    }
    channel.confirmReserveOnLedger();
  }

  async #channelFor(
    manifest: SignedOfferingManifest,
    request: TurnRequest,
    pricing: PricingNusd,
    minReserve: bigint,
    limit?: bigint,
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
      if (newer && newer !== existing) return this.#channelFor(manifest, request, pricing, minReserve, limit);
    }
    const created = this.#open(manifest, request, pricing, minReserve, limit);
    this.#channels.set(sellerPk, created);
    created.catch(() => {
      if (this.#channels.get(sellerPk) === created) this.#channels.delete(sellerPk);
    });
    const opened = await created;
    this.#live.set(sellerPk, opened);
    return opened;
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
    limit = DEFAULT_MAX_RESERVE_STROOPS,
  ): Promise<SellerChannel> {
    const { ledger, records, address, signer } = this.#options;
    const ceiling = requestBudget(request, pricing).maxTurnStroops;
    const needed = [ceiling, minReserve, MIN_RESERVE_STROOPS].reduce((a, b) => (a > b ? a : b));
    if (needed > limit || needed > DEFAULT_MAX_RESERVE_STROOPS) throw priceChanged();
    const [account, latestLedger, contract] = await Promise.all([
      this.#requireReady(needed),
      ledger.latestLedger(),
      ledger.getChannelsConfig(),
    ]);
    const wanted = needed > DEFAULT_RESERVE_STROOPS ? needed : limit < DEFAULT_RESERVE_STROOPS ? limit : DEFAULT_RESERVE_STROOPS;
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
      fetchManifest: (serviceId) => directory.fetchManifest(manifest.seller_ed25519_pk, serviceId),
      ...(this.#options.observe ? { observe: this.#options.observe } : {}),
      funding: {
        latestLedger: () => ledger.latestLedger(),
        availableStroops: async () => (await this.#requireReady(0n)).availableStroops,
      },
      allowLocalEndpoints: config.allowLocalEndpoints,
      ...(fetch ? { fetch } : {}),
      now: () => this.#now(),
    };
  }

  #retire(sellerPk: string, current: SellerChannel): void {
    current.isRetired = true;
    if (this.#live.get(sellerPk) === current) this.#live.delete(sellerPk);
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
    return this.#settleSelected(undefined, signal);
  }

  /** Once an account asks for a refund, do not send another turn through that channel. */
  retireChannel(channelId: string) {
    for (const [seller, current] of this.#live) {
      if (current.channel.channelIdHex === channelId) this.#retire(seller, current);
    }
  }

  async settleChannel(channelId: string, signal?: AbortSignal): Promise<SettleResult | null> {
    return (await this.#settleSelected(channelId, signal))[0] ?? null;
  }

  async #settleSelected(channelId?: string, signal?: AbortSignal): Promise<SettleResult[]> {
    const { records, address } = this.#options;
    const open = await Promise.all([...this.#channels.values()].map((channel) => channel.catch(() => null)));
    const known = new Map([...open.filter((c) => c !== null), ...this.#retired].map((c) => [c.channel.channelIdHex, c]));
    const selected = (id: string) => channelId === undefined || channelId === id;
    const earlier = records.list(address).filter((record) => selected(record.channelIdHex) && !known.has(record.channelIdHex));
    return Promise.all([
      ...[...known.values()].filter(c => selected(c.channel.channelIdHex)).map((current) => this.#settleKnown(current, signal)),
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
      return { ...base, status: "needs_request_close", reason: "The signing key for this channel is no longer available" };
    }
    let channel: BrowserBuyerChannel;
    try {
      const manifest = await verifyManifest(await directory.fetchManifest(record.sellerPk), {
        nowUnix: Math.floor(this.#now() / 1000),
        allowLocalEndpoints: config.allowLocalEndpoints,
      });
      if (manifest.seller_ed25519_pk !== record.sellerPk || manifest.seller_address !== record.sellerAddress ||
          !manifest.settlement_chains.includes(config.chain)) throw new ManifestError("invalid", "Seller does not match this channel");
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
    let reason = "The seller reported a payment that Stellar hasn’t confirmed";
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
  if (!(err instanceof SellerResponseError)) return "The seller sent an invalid response";
  switch (err.code) {
    case "unknown_channel":
      return "The seller couldn’t find this channel";
    case "seller_not_found":
    case "seller_offline":
    case "seller_timeout":
      return "The seller did not answer";
    default:
      return "The seller didn’t confirm payment";
  }
}
