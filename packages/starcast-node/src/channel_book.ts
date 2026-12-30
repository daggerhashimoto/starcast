/**
 * The seller's side of every open channel: opens them on the ledger, decides which turns may start,
 * numbers and signs receipts, takes vouchers, and settles.
 */

import {
  type BuyerAccount,
  type ChannelRecord,
  type CloseAck,
  type Ed25519Signer,
  type FinishReason,
  MAX_REQUEST_AGE_SEC,
  NUSD_PER_STROOP,
  type PricingNusd,
  SettlementError,
  type SettlementAdapter,
  type SignedReceipt,
  type SignedRequestAuth,
  type SignedReserveAuth,
  type SignedSpendingAuth,
  type SignedTopUpAuth,
  type Usage,
  type VoucherAck,
  hasOwnChannelId,
  limitUsage,
  maxBillableInputTokens,
  nanodollarsToStroopsCeil,
  receiptHashHex,
  signReceipt,
  turnNanodollars,
  usageHashHex,
  verifyRequestAuth,
  verifyReserveAuth,
  verifySpendingAuth,
  verifyTopUpAuth,
} from "@starcast/protocol";
import { SellerError } from "./seller_error.js";
import type { ChannelState, ChannelStore, UnpaidReceipt } from "./store.js";

export interface SellerPolicy {
  minReserveStroops: bigint;
  /** Shortest session accepted. Must leave time to settle before the channel expires. */
  minSessionTtlLedgers: number;
  /** Settle this many ledgers (5 seconds each) before a channel expires. */
  expiryMarginLedgers: number;
  /** Settle a channel that has had no request for this long. */
  idleCloseMs: number;
  /** Turns of one channel that may run or wait for payment at the same time. */
  maxOpenTurnsPerChannel: number;
  maxConcurrentTurns: number;
  /**
   * Channels held open at the same time. Each one needs a transaction of its own to settle, and all
   * of them must fit into the contract's close timeout if their buyers ask to close at once.
   */
  maxOpenChannels: number;
  /**
   * How long a buyer may take to pay a receipt before the next request is refused. A stopping node
   * waits this long for the last vouchers.
   */
  unpaidGraceSec: number;
  /** Channels that may wait at the same time to be opened on the ledger. */
  maxWaitingOpens: number;
  /** How long a reply goes on without its buyer until the model server has counted its tokens. */
  cancelDrainTimeoutMs: number;
  /**
   * Replies in a row that a buyer may leave before they are counted. After that they have to wait,
   * because nobody can bill for such replies.
   */
  maxUncountedTurns: number;
}

export const DEFAULT_SELLER_POLICY: SellerPolicy = {
  minReserveStroops: 100_000n,
  minSessionTtlLedgers: 720,
  expiryMarginLedgers: 360,
  idleCloseMs: 10 * 60_000,
  maxOpenTurnsPerChannel: 4,
  maxConcurrentTurns: 32,
  // At one transaction per ledger, well within the usual close timeout of 180 ledgers.
  maxOpenChannels: 100,
  unpaidGraceSec: 10,
  maxWaitingOpens: 10,
  cancelDrainTimeoutMs: 4_000,
  maxUncountedTurns: 5,
};

export interface Turn {
  requestId: string;
  requestHash: string;
  /** Whether the request came encrypted. */
  encrypted: boolean;
  serviceId: string;
  bodyBytes: number;
  maxOutputTokens: number;
  pricing: PricingNusd;
  /** Held free in the reserve while the turn runs. */
  ceilingNusd: bigint;
  /** Cuts the reply short when the channel has to settle now. */
  cancel: AbortController;
}

export interface TurnResult {
  usage: Usage;
  finishReason: FinishReason;
  responseHash: string;
  /** The buyer left, and `usage` does not cover all that the model server did for them. */
  isUncounted?: boolean;
}

/** A channel's stored state, and what only matters while this process runs. */
export interface Channel {
  state: ChannelState;
  turns: Map<string, Turn>;
  /** The top-up that is on its way to the ledger. */
  topUp: Promise<void> | null;
  settling: Promise<CloseAck> | null;
}

/** An open that every request for the same channel waits for. */
interface Opening {
  channel: Promise<Channel>;
  waiting: number;
  /** Fires when nobody waits any more. */
  abandoned: AbortController;
}

/** A reserve that may become a channel at any moment. */
interface Unconfirmed {
  reserve: SignedReserveAuth;
  /** The signal of the open that is running. Null if only the ledger can tell what became of it. */
  abandoned: AbortSignal | null;
  /** The last ledger it is waited for, set when the ledger is first asked about it. */
  waitUntil?: number;
}

export interface ChannelBookOptions {
  signer: Ed25519Signer;
  settlement: SettlementAdapter;
  store: ChannelStore;
  policy: SellerPolicy;
  now: () => number;
  log: (message: string) => void;
}

const MAX_REMEMBERED_CLOSED = 10_000;
const SWEEP_BATCH = 8;
const PAYMENT_POLL_MS = 25;
const TOP_UP_SUGGESTED_PERCENT = 80n;
/** An RPC server may be this many ledgers behind. */
const LEDGER_LAG = 12;
/**
 * How far ahead the deadline of a reserve may be, about an hour. If its open is cut off, it holds a
 * channel's place until then.
 */
const MAX_RESERVE_DEADLINE_AHEAD = 720;
/** How long a buyer who left too many replies uncounted has to wait. */
const UNCOUNTED_WAIT_MS = 10 * 60_000;

export class ChannelBook {
  readonly #options: ChannelBookOptions;
  readonly #channels = new Map<string, Channel>();
  /** Channels being opened, so that parallel first requests share one transaction. */
  readonly #opening = new Map<string, Opening>();
  /** Reserves that passed every check, until it is certain what became of them on the ledger. */
  readonly #unconfirmed = new Map<string, Unconfirmed>();
  /** Replies in a row that a buyer left uncounted, and when the last one ended. */
  readonly #uncounted = new Map<string, { turns: number; at: number }>();
  /** Answers for recently closed channels. */
  readonly #closed = new Map<string, CloseAck>();

  constructor(options: ChannelBookOptions) {
    this.#options = options;
  }

  get turnsInFlight(): number {
    return [...this.#channels.values()].reduce((total, channel) => total + channel.turns.size, 0);
  }

  get size(): number {
    return this.#channels.size;
  }

  get pendingOpenings(): number { return this.#unconfirmed.size; }

  cancelActive(): void {
    for (const channel of this.#channels.values()) for (const turn of channel.turns.values()) turn.cancel.abort();
  }

  get minReserveStroops(): bigint {
    return this.#options.policy.minReserveStroops;
  }

  async load(): Promise<void> {
    const { store } = this.#options;
    for (const state of await store.load()) this.#add(state);
    for (const reserve of await store.loadOpenings()) {
      const id = reserve.channelIdHex;
      if (this.#channels.has(id)) await store.deleteOpening(id);
      else this.#unconfirmed.set(id, { reserve, abandoned: null });
    }
  }

  find(channelIdHex: string): Channel | undefined {
    return this.#channels.get(channelIdHex);
  }

  closedAck(channelIdHex: string): CloseAck | undefined {
    return this.#closed.get(channelIdHex);
  }

  require(channelIdHex: string): Channel {
    const channel = this.#channels.get(channelIdHex);
    if (channel) return channel;
    if (this.#closed.has(channelIdHex)) throw channelClosed();
    throw new SellerError("unknown_channel", "This seller has no such channel");
  }

  // --- Opening and topping up ----------------------------------------------

  /**
   * Checks that the buyer who will pay for this reserve also signed the request, before anything else
   * is done for them. `open` checks it again, together with all the rest, and takes the account from
   * here so that the ledger is not read twice.
   */
  async checkBuyer(reserve: SignedReserveAuth, auth: SignedRequestAuth): Promise<BuyerAccount> {
    const { settlement } = this.#options;
    this.#checkSeller(reserve);
    // A channel that is being opened has its place in the queue already.
    if (!this.#opening.has(reserve.channelIdHex)) this.#checkOpenQueue();
    const account = await settlement.getBuyer(reserve.buyer).catch(reserveFailed);
    return this.#checkSigner(account, reserve, auth);
  }

  #checkSeller(reserve: SignedReserveAuth): void {
    if (reserve.seller !== this.#options.settlement.sellerAddress) {
      throw reserveRejected("not_authorized", "The reserve names another seller");
    }
  }

  /** The owner of the deposit must have signed both the reserve and the request. */
  #checkSigner(
    account: BuyerAccount | null,
    reserve: SignedReserveAuth,
    auth: SignedRequestAuth,
  ): BuyerAccount {
    if (!account) throw reserveRejected("buyer_not_found", "This buyer has no deposit");
    if (!verifyReserveAuth(account.buyerPkHex, this.#options.settlement.domain, reserve)) {
      throw reserveRejected("bad_signature", "The reserve is not signed by the buyer's current key");
    }
    if (!hasOwnChannelId(account.buyerPkHex, reserve)) {
      throw reserveRejected("invalid_channel_id", "The channel ID was not made from this salt, buyer and seller");
    }
    if (!verifyRequestAuth(account.buyerPkHex, auth)) throw badAuth();
    return account;
  }

  /**
   * Checks everything it can for free before it pays for a transaction. Nothing is sent any more once
   * the `signal` of every request that waits for this channel has aborted. `account` is what
   * `checkBuyer` has just returned, if it was called.
   */
  async open(
    reserve: SignedReserveAuth,
    auth: SignedRequestAuth,
    ceilingNusd: bigint,
    signal?: AbortSignal,
    account?: BuyerAccount,
  ): Promise<Channel> {
    const id = reserve.channelIdHex;
    let opening = this.#opening.get(id);
    // Everybody else has left it, but perhaps too late to stop it.
    while (opening?.abandoned.signal.aborted) {
      await opening.channel.catch(() => {});
      opening = this.#opening.get(id);
    }
    if (this.#closed.has(id)) throw channelClosed();
    const channel = this.#channels.get(id);
    if (channel) return channel;
    if (!opening) {
      const abandoned = new AbortController();
      const opened = this.#open(reserve, auth, ceilingNusd, abandoned.signal, account);
      opening = { channel: opened.finally(() => this.#opening.delete(id)), waiting: 0, abandoned };
      this.#opening.set(id, opening);
    }

    const { abandoned } = opening;
    opening.waiting += 1;
    const leave = () => {
      opening.waiting -= 1;
      if (opening.waiting === 0) abandoned.abort();
    };
    signal?.addEventListener("abort", leave, { once: true });
    if (signal?.aborted) leave();
    try {
      return await opening.channel;
    } finally {
      signal?.removeEventListener("abort", leave);
    }
  }

  async #open(
    reserve: SignedReserveAuth,
    auth: SignedRequestAuth,
    ceilingNusd: bigint,
    abandoned: AbortSignal,
    known?: BuyerAccount,
  ): Promise<Channel> {
    const { settlement, policy, log } = this.#options;
    const ceiling = nanodollarsToStroopsCeil(ceilingNusd);
    const minimum = ceiling > policy.minReserveStroops ? ceiling : policy.minReserveStroops;
    this.#checkSeller(reserve);
    if (reserve.maxAmountStroops < minimum) {
      throw reserveRejected("below_minimum", `This request needs a reserve of ${minimum} stroops or more`, {
        min_reserve_stroops: minimum.toString(),
      });
    }
    if (reserve.sessionTtlLedgers < policy.minSessionTtlLedgers) {
      throw reserveRejected("ttl_too_short", `A session must last ${policy.minSessionTtlLedgers} ledgers or more`);
    }
    this.#checkOpenQueue();

    try {
      const [account, ledger] = await Promise.all([
        known ?? settlement.getBuyer(reserve.buyer),
        settlement.getLedger(),
      ]);
      this.#checkSigner(account, reserve, auth);
      if (reserve.deadlineLedger > ledger + MAX_RESERVE_DEADLINE_AHEAD) {
        throw reserveRejected(
          "deadline_too_far",
          `The deadline may be at most ${MAX_RESERVE_DEADLINE_AHEAD} ledgers ahead`,
        );
      }
      this.#checkCancellations(reserve.buyer);
      // Only now, so that reserves nobody signed cannot take up the places.
      this.#checkOpenQueue();
      if (this.#channels.size + this.#expectedChannels(reserve.channelIdHex) >= policy.maxOpenChannels) {
        throw new SellerError("too_many_channels", "This seller has no room for another channel; try again later");
      }
      const { channel, txHash } = await this.#lock(reserve, abandoned);
      const { channelIdHex, reservedStroops } = channel.state;
      log(`Opened channel ${channelIdHex} with ${reservedStroops} stroops (${txHash ?? "found open"})`);
      return channel;
    } catch (err) {
      if (abandoned.aborted && err === abandoned.reason) {
        throw new SellerError("overloaded", "The request ended before its channel was opened");
      }
      return reserveFailed(err);
    }
  }

  /** Opens go to the ledger one after another, so a longer queue would only outlast its buyers. */
  #checkOpenQueue(): void {
    const waiting = [...this.#unconfirmed.values()].filter(({ abandoned }) => abandoned && !abandoned.aborted);
    if (waiting.length >= this.#options.policy.maxWaitingOpens) {
      throw new SellerError("overloaded", "Too many channels are being opened; try again soon");
    }
  }

  /** Reserves other than this one that will be channels unless the ledger refuses them. */
  #expectedChannels(channelIdHex: string): number {
    const others = [...this.#unconfirmed].filter(([id]) => id !== channelIdHex);
    return others.filter(([, { abandoned }]) => !abandoned?.aborted).length;
  }

  async #lock(
    reserve: SignedReserveAuth,
    abandoned: AbortSignal,
  ): Promise<{ channel: Channel; txHash: string | null }> {
    const id = reserve.channelIdHex;
    /** An earlier transaction for it may still land, whatever becomes of this one. */
    const isRepeated = this.#unconfirmed.has(id);
    this.#unconfirmed.set(id, { reserve, abandoned });
    try {
      if (!await this.#store(id, (store) => store.saveOpening(reserve))) {
        if (!isRepeated) this.#unconfirmed.delete(id);
        throw new SellerError("overloaded", "Opening cannot be recorded safely");
      }
      const { value, txHash } = await this.#options.settlement.openChannel(reserve, { signal: abandoned });
      return { channel: await this.#adopt(value), txHash };
    } catch (err) {
      if (err instanceof SellerError) throw err;
      const isUnsent = abandoned.aborted && err === abandoned.reason;
      const isRefused = err instanceof SettlementError && !err.retryable;
      if (!isRepeated && (isRefused || isUnsent)) await this.#forgetOpening(id);
      // `sweep` finds out what the ledger made of it.
      else this.#unconfirmed.set(id, { reserve, abandoned: null });
      throw err;
    }
  }

  /** Takes over a channel that the ledger shows as open. */
  async #adopt(record: ChannelRecord): Promise<Channel> {
    // A sweep and a retry can both find it. Its receipts must not start over at the second time.
    const known = this.#channels.get(record.channelIdHex);
    const channel =
      known ??
      this.#add({
        channelIdHex: record.channelIdHex,
        buyer: record.buyer,
        buyerPkHex: record.buyerPkHex,
        reservedStroops: record.reservedStroops,
        expiryLedger: record.expiryLedger,
        cumulativeNusd: 0n,
        lastSeq: 0n,
        unpaid: [],
        voucher: null,
        recentRequests: [],
        lastUsedAt: this.#options.now(),
        closing: false,
        issued: [],
        unbilled: [],
        lastLedger: record.openedLedger,
        closeRequestedLedger: record.closeRequestedLedger,
      });
    this.#unconfirmed.delete(record.channelIdHex);
    // In this order, so that one of the two is on disk at any moment.
    if (await this.#save(channel)) await this.#forgetOpening(record.channelIdHex);
    return channel;
  }

  async #forgetOpening(channelIdHex: string): Promise<void> {
    this.#unconfirmed.delete(channelIdHex);
    await this.#store(channelIdHex, (store) => store.deleteOpening(channelIdHex));
  }

  /** Finds out what became of reserves whose open was cut off, by an RPC failure or a restart. */
  async #resolveOpenings(ledger: number): Promise<void> {
    const unresolved = [...this.#unconfirmed.values()].filter(({ abandoned }) => abandoned === null);
    await this.#inBatches(unresolved, ({ reserve }) => reserve.channelIdHex, async (unconfirmed) => {
      const { reserve } = unconfirmed;
      const id = reserve.channelIdHex;
      // One that an earlier version left on disk may name any deadline. Its transaction is long over.
      unconfirmed.waitUntil ??= Math.min(reserve.deadlineLedger, ledger + MAX_RESERVE_DEADLINE_AHEAD);
      const record = await this.#options.settlement.getChannel(id);
      // The buyer may have come back in the meantime, and then that request takes care of it.
      if (this.#unconfirmed.get(id)?.abandoned !== null) return;
      if (record && record.status !== "closed") {
        await this.#adopt(record);
        this.#options.log(`Channel ${id} was opened after all`);
      } else if (record || ledger > unconfirmed.waitUntil + LEDGER_LAG) {
        await this.#forgetOpening(id);
      }
    });
  }

  /** Checks everything it can for free before it takes the channel's only place in the queue. */
  async topUp(channel: Channel, topUp: SignedTopUpAuth): Promise<void> {
    const { settlement } = this.#options;
    const { state } = channel;
    const refuse = (reason: string, message: string): never => {
      throw new SellerError("top_up_rejected", message, { reason });
    };
    const checkPlace = () => {
      if (state.closing) throw channelClosed();
      if (channel.topUp) throw new SellerError("overloaded", "Another top-up of this channel is still running");
    };
    checkPlace();
    if (topUp.seller !== settlement.sellerAddress) refuse("not_authorized", "The top-up names another seller");
    try {
      const [account, ledger] = await Promise.all([settlement.getBuyer(state.buyer), settlement.getLedger()]);
      if (!account) return refuse("buyer_not_found", "This buyer has no deposit");
      if (!verifyTopUpAuth(account.buyerPkHex, settlement.domain, topUp)) {
        refuse("bad_signature", "The top-up is not signed by the buyer's current key");
      }
      // Most likely sent again because the first answer got lost.
      if (topUp.newReservedStroops <= state.reservedStroops) return;
      if (topUp.deadlineLedger < ledger) refuse("deadline_passed", "The top-up can no longer be used");

      checkPlace();
      const sent = settlement.topUpChannel(topUp).then(async ({ value }) => {
        state.reservedStroops = value.reservedStroops;
        await this.#save(channel);
      });
      channel.topUp = sent.finally(() => {
        channel.topUp = null;
      });
      await channel.topUp;
    } catch (err) {
      if (!(err instanceof SettlementError)) throw err;
      if (err.retryable) throw settlementUnavailable();
      refuse(err.code, "The ledger refused the top-up");
    }
  }

  // --- Turns ---------------------------------------------------------------

  /** Refuses a request that can never run in this channel. It costs nothing, so it comes first. */
  checkNew({ state }: Channel, requestId: string): void {
    if (state.closing) throw channelClosed();
    if (state.recentRequests.some(([id]) => id === requestId)) {
      throw new SellerError("duplicate_request", "This request_id was already used in this channel");
    }
  }

  /** Throws unless the buyer has paid what is due and the reserve covers this turn. */
  async beginTurn(channel: Channel, turn: Turn): Promise<void> {
    const { policy, now } = this.#options;
    const { state, turns } = channel;
    const nowUnix = Math.floor(now() / 1000);
    this.checkNew(channel, turn.requestId);
    this.#checkCancellations(state.buyer);
    const openTurns = turns.size + state.unpaid.length;
    const overdue = state.unpaid.some(({ receipt: r }) => nowUnix - r.issued_at_unix > policy.unpaidGraceSec);
    if (overdue || (state.unpaid.length > 0 && openTurns >= policy.maxOpenTurnsPerChannel)) {
      throw voucherRequired(state.unpaid, turn.encrypted);
    }
    if (openTurns >= policy.maxOpenTurnsPerChannel || this.turnsInFlight >= policy.maxConcurrentTurns) {
      throw new SellerError("overloaded", "Too many requests are running; try again soon");
    }
    const held = [...turns.values()].reduce((sum, t) => sum + t.ceilingNusd, 0n);
    const required = nanodollarsToStroopsCeil(state.cumulativeNusd + held + turn.ceilingNusd);
    if (required > state.reservedStroops) {
      throw new SellerError("top_up_required", "The reserve does not cover this request", {
        reserved_stroops: state.reservedStroops.toString(),
        required_reserved_stroops: required.toString(),
      });
    }

    turns.set(turn.requestId, turn);
    state.lastUsedAt = now();
    // An older ID is refused by its age already. The factor allows for a buyer's clock running ahead.
    const oldest = nowUnix - 2 * MAX_REQUEST_AGE_SEC;
    state.recentRequests = state.recentRequests.filter(([, usedAt]) => usedAt >= oldest);
    state.recentRequests.push([turn.requestId, nowUnix]);
    if (!await this.#save(channel)) {
      turns.delete(turn.requestId);
      throw new SellerError("overloaded", "Request cannot be recorded safely");
    }
  }

  #checkCancellations(buyer: string): void {
    const uncounted = this.#uncounted.get(buyer);
    if (!uncounted || uncounted.turns < this.#options.policy.maxUncountedTurns) return;
    const waitMs = uncounted.at + UNCOUNTED_WAIT_MS - this.#options.now();
    if (waitMs <= 0) return void this.#uncounted.delete(buyer);
    throw new SellerError(
      "too_many_cancellations",
      "Too many replies in a row were cancelled before they could be billed; try again later",
      {},
      Math.ceil(waitMs / 1_000),
    );
  }

  #noteCancellation(buyer: string): void {
    const at = this.#options.now();
    for (const [id, uncounted] of this.#uncounted) {
      if (at - uncounted.at >= UNCOUNTED_WAIT_MS) this.#uncounted.delete(id);
    }
    this.#uncounted.set(buyer, { turns: (this.#uncounted.get(buyer)?.turns ?? 0) + 1, at });
  }

  /** Ends a turn that is not billed. */
  dropTurn(channel: Channel, requestId: string): void {
    channel.turns.delete(requestId);
    channel.state.lastUsedAt = this.#options.now();
  }

  async unbilled(channel: Channel, turn: Turn, outcome: "cancelled" | "failed"): Promise<void> {
    this.dropTurn(channel, turn.requestId);
    (channel.state.unbilled ??= []).push({
      request_id: turn.requestId, service_id: turn.serviceId, outcome, at: this.#options.now(),
    });
    await this.#save(channel);
  }

  /** Bills a turn. Returns null if it was cancelled before it cost anything. */
  async finishTurn(channel: Channel, turn: Turn, result: TurnResult): Promise<SignedReceipt | null> {
    const { signer, now, log } = this.#options;
    const { state } = channel;
    this.dropTurn(channel, turn.requestId);
    const usage = limitUsage(result.usage, turn.pricing, {
      inputTokens: maxBillableInputTokens(turn.bodyBytes),
      outputTokens: turn.maxOutputTokens,
      nusd: state.reservedStroops * NUSD_PER_STROOP - state.cumulativeNusd,
    });
    const turnNusd = turnNanodollars(usage, turn.pricing);
    const measuredNusd = turnNanodollars(result.usage, turn.pricing);
    if (measuredNusd > turnNusd) {
      log(`Waived ${measuredNusd - turnNusd} nanodollars of ${turn.requestId}: above what the buyer agreed to`);
    }
    if (result.isUncounted) this.#noteCancellation(state.buyer);
    else if (turnNusd > 0n) this.#uncounted.delete(state.buyer);
    if (turnNusd === 0n && result.finishReason === "cancelled") {
      await this.unbilled(channel, turn, "cancelled");
      return null;
    }

    state.cumulativeNusd += turnNusd;
    state.lastSeq += 1n;
    const receipt = signReceipt(signer, {
      receipt_version: 1,
      request_id: turn.requestId,
      channel_id: state.channelIdHex,
      seller_ed25519_pk: signer.publicKeyHex,
      service_id: turn.serviceId,
      seq: state.lastSeq.toString(),
      usage,
      pricing_nusd: turn.pricing,
      turn_nusd: turnNusd.toString(),
      cumulative_nusd: state.cumulativeNusd.toString(),
      cumulative_amount_stroops: nanodollarsToStroopsCeil(state.cumulativeNusd).toString(),
      request_hash: turn.requestHash,
      response_hash: result.responseHash,
      finish_reason: result.finishReason,
      issued_at_unix: Math.floor(now() / 1000),
    });
    state.unpaid.push({ receipt, encrypted: turn.encrypted });
    const { seq, service_id, turn_nusd, pricing_nusd, request_id, finish_reason, issued_at_unix } = receipt;
    (state.issued ??= []).push({ seq, service_id, turn_nusd, pricing_nusd, request_id, finish_reason, issued_at_unix });
    if (!await this.#save(channel)) return null;
    return receipt;
  }

  // --- Vouchers ------------------------------------------------------------

  async acceptVoucher(channel: Channel, voucher: SignedSpendingAuth): Promise<void> {
    // The ledger takes one voucher per channel, so none may slip in while one is on its way there.
    await channel.settling?.catch(() => {});
    if (this.#channels.get(channel.state.channelIdHex) !== channel) throw channelClosed();

    const { state } = channel;
    const refuse = (message: string): never => {
      throw new SellerError("voucher_rejected", message);
    };
    if (!verifySpendingAuth(state.buyerPkHex, this.#options.settlement.domain, voucher)) {
      refuse("The voucher is not signed by this channel's buyer key");
    }
    if (voucher.seq <= (state.voucher?.seq ?? 0n)) {
      if (!await this.#save(channel)) throw new SellerError("overloaded", "Voucher is not yet durable");
      return;
    }
    // After submission even a failed RPC can mean the ledger already paid this
    // exact voucher. Do not replace it with a later receipt during recovery.
    if (state.closing && state.settlementAttempts) throw settlementUnavailable();
    const receipt = state.unpaid.find(({ receipt: r }) => BigInt(r.seq) === voucher.seq)?.receipt;
    if (!receipt) return refuse("No receipt has this voucher's seq");
    if (
      BigInt(receipt.cumulative_amount_stroops) !== voucher.cumulativeAmountStroops ||
      usageHashHex(receipt.usage) !== voucher.usageHashHex ||
      receiptHashHex(receipt) !== voucher.receiptHashHex
    ) {
      refuse("The voucher does not match the receipt with its seq");
    }
    state.voucher = voucher;
    state.unpaid = state.unpaid.filter(({ receipt: r }) => BigInt(r.seq) > voucher.seq);
    if (!await this.#save(channel)) throw new SellerError("overloaded", "Voucher is not yet durable");
  }

  ack({ state }: Channel): VoucherAck {
    const spent = nanodollarsToStroopsCeil(state.cumulativeNusd);
    return {
      type: "voucher_ack",
      channel_id: state.channelIdHex,
      accepted_seq: (state.voucher?.seq ?? 0n).toString(),
      accepted_amount_stroops: (state.voucher?.cumulativeAmountStroops ?? 0n).toString(),
      reserved_stroops: state.reservedStroops.toString(),
      unpaid_receipts: state.unpaid.length,
      top_up_suggested: spent * 100n >= state.reservedStroops * TOP_UP_SUGGESTED_PERCENT,
    };
  }

  // --- Settling ------------------------------------------------------------

  /** Closes a channel because its buyer asked for it. `encrypted` says whether a refusal will be. */
  async closeForBuyer(channel: Channel, encrypted: boolean): Promise<CloseAck> {
    if (channel.turns.size > 0) {
      throw new SellerError("turns_in_flight", "Requests are still running in this channel");
    }
    if (channel.state.unpaid.length > 0) throw voucherRequired(channel.state.unpaid, encrypted);
    try {
      return await this.#settle(channel);
    } catch (err) {
      if (err instanceof SettlementError) throw settlementUnavailable();
      throw err;
    }
  }

  /**
   * Settles channels that are idle, about to expire, or that their buyer is closing on the ledger.
   * Tries again those that could not be settled before.
   */
  async sweep(): Promise<void> {
    if (this.#channels.size === 0 && this.#unconfirmed.size === 0) return;
    const ledger = await this.#options.settlement.getLedger();
    await this.#resolveOpenings(ledger);
    await this.#forEachChannel((channel) => this.#review(channel, ledger));
  }

  /**
   * Settles everything, for example before the node stops. Call it while vouchers can still come in:
   * the last receipts may have gone out a moment ago.
   */
  async settleAll(): Promise<void> {
    // What is already sent may lock a buyer's money at any moment, and nobody else would free it.
    await Promise.allSettled([...this.#opening.values()].map(({ channel }) => channel));
    await this.#waitForVouchers();
    if (this.#unconfirmed.size > 0) {
      await this.#options.settlement
        .getLedger()
        .then((ledger) => this.#resolveOpenings(ledger))
        .catch((err: unknown) => this.#options.log(`Could not check the last openings: ${reasonOf(err)}`));
    }
    await this.#forEachChannel(async (channel) => void (await this.#settle(channel)));
  }

  async settleWhenIdle(id: string): Promise<boolean> {
    const channel = this.find(id);
    if (!channel) return !this.#unconfirmed.has(id);
    if (channel.turns.size || this.#mayStillPay(channel)) return false;
    await this.#settle(channel);
    return true;
  }

  /** Returns as soon as no recent receipt is unpaid, and after the grace period in any case. */
  async #waitForVouchers(): Promise<void> {
    const giveUpAt = performance.now() + this.#options.policy.unpaidGraceSec * 1_000;
    while ([...this.#channels.values()].some((channel) => this.#mayStillPay(channel))) {
      const left = giveUpAt - performance.now();
      if (left <= 0) return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(left, PAYMENT_POLL_MS)));
    }
  }

  #mayStillPay({ state }: Channel): boolean {
    const nowUnix = Math.floor(this.#options.now() / 1000);
    const { unpaidGraceSec } = this.#options.policy;
    return state.unpaid.some(({ receipt: r }) => nowUnix - r.issued_at_unix <= unpaidGraceSec);
  }

  #forEachChannel(run: (channel: Channel) => Promise<void>): Promise<void> {
    const deadline = ({ state }: Channel) => Math.min(state.expiryLedger, state.closeRequestedLedger ?? Infinity);
    return this.#inBatches([...this.#channels.values()].sort((a, b) => deadline(a) - deadline(b)), ({ state }) => state.channelIdHex, run);
  }

  async #inBatches<T>(items: T[], idOf: (item: T) => string, run: (item: T) => Promise<void>): Promise<void> {
    for (let i = 0; i < items.length; i += SWEEP_BATCH) {
      await Promise.all(
        items.slice(i, i + SWEEP_BATCH).map((item) =>
          run(item).catch((err: unknown) => {
            this.#options.log(`Channel ${idOf(item)} is not settled yet: ${reasonOf(err)}`);
          }),
        ),
      );
    }
  }

  async #review(channel: Channel, ledger: number): Promise<void> {
    const { settlement, policy, now } = this.#options;
    const { state, turns } = channel;
    state.lastLedger = ledger;
    if (!state.closing) {
      const record = await settlement.getChannel(state.channelIdHex);
      if (record) state.closeRequestedLedger = record.closeRequestedLedger;
      const expiring = ledger >= state.expiryLedger - policy.expiryMarginLedgers;
      // A missing record can mean an RPC node that lags behind, so it is no reason to act.
      const urgent = expiring || (record?.status ?? "active") !== "active";
      const idle = turns.size === 0 && now() - state.lastUsedAt >= policy.idleCloseMs;
      if (!urgent && (!idle || this.#mayStillPay(channel))) {
        await this.#save(channel);
        return;
      }
      state.closing = true;
      // Once the deadline passes the buyer gets everything back, also what earlier vouchers paid for.
      // No reply still running is worth that, so it is cut short.
      for (const turn of turns.values()) turn.cancel.abort();
    }
    await this.#settle(channel);
  }

  #settle(channel: Channel): Promise<CloseAck> {
    channel.settling ??= this.#settleNow(channel).finally(() => {
      channel.settling = null;
    });
    return channel.settling;
  }

  async #settleNow(channel: Channel): Promise<CloseAck> {
    const { settlement, store, log } = this.#options;
    const { state } = channel;
    const id = state.channelIdHex;
    state.closing = true;
    await channel.topUp?.catch(() => {});
    state.settlementAttempts = (state.settlementAttempts ?? 0) + 1;
    await this.#save(channel);
    const { voucher } = state;
    const owed = voucher?.cumulativeAmountStroops ?? 0n;
    const { value: outcome, txHash } = await (
      voucher && owed > 0n ? settlement.closeChannel(voucher) : settlement.cancelChannel(id)
    ).catch(async (err: unknown): Promise<never> => {
      state.lastSettlementFailure = err instanceof SettlementError ? err.code : "unknown";
      await this.#save(channel);
      throw err;
    });
    const spent = outcome === "refunded" ? 0n : owed;

    const ack: CloseAck = {
      type: "close_ack",
      channel_id: id,
      status: spent > 0n ? "settled" : "cancelled",
      spent_stroops: spent.toString(),
      tx_hash: txHash,
    };
    state.final = {
      status: outcome === "refunded" ? "refunded" : spent > 0n ? "settled" : "cancelled",
      at: this.#options.now(), tx_hash: txHash, gross_stroops: String(spent),
    };
    if (voucher && outcome === "refunded") await store.archiveRefunded(state);
    else if (store.archiveClosed) await store.archiveClosed(state);
    else await store.delete(id);
    this.#channels.delete(id);
    this.#closed.set(id, ack);
    if (this.#closed.size > MAX_REMEMBERED_CLOSED) this.#closed.delete(this.#closed.keys().next().value!);
    if (voucher && outcome === "refunded") {
      log(`Channel ${id} was refunded before voucher seq ${voucher.seq} (${owed} stroops) could settle`);
      return ack;
    }
    const missed = nanodollarsToStroopsCeil(state.cumulativeNusd) - spent;
    log(
      `Closed channel ${id} for ${spent} stroops (${txHash ?? "already closed"})` +
        (missed > 0n ? `; ${missed} stroops were billed but never paid` : ""),
    );
    return ack;
  }

  #add(state: ChannelState): Channel {
    const channel: Channel = { state, turns: new Map(), topUp: null, settling: null };
    this.#channels.set(state.channelIdHex, channel);
    return channel;
  }

  async #save(channel: Channel): Promise<boolean> {
    const id = channel.state.channelIdHex;
    // A turn that was cut short may end after its channel closed, and must not bring the file back.
    if (this.#channels.get(id) !== channel || channel.state.final) return false;
    return this.#store(id, (store) => store.save(channel.state));
  }

  /** Preserve settlement and recovery on a full disk. Admission and acknowledgement require durability. */
  async #store(channelIdHex: string, write: (store: ChannelStore) => Promise<void>): Promise<boolean> {
    try {
      await write(this.#options.store);
      return true;
    } catch (err) {
      this.#options.log(`WARNING: channel ${channelIdHex} is not right on disk: ${reasonOf(err)}`);
      return false;
    }
  }
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function badAuth(message = "The request is not signed by the buyer's key"): SellerError {
  return new SellerError("invalid_auth", message);
}

const channelClosed = () => new SellerError("channel_closed", "This channel is closed; open a new one");
const settlementUnavailable = () =>
  new SellerError("settlement_unavailable", "The ledger did not confirm in time; try again");
const reserveRejected = (reason: string, message: string, details = {}) =>
  new SellerError("reserve_rejected", message, { reason, ...details });
/** Tells the buyer what the ledger said. Everything else stays the error it is. */
const reserveFailed = (err: unknown): never => {
  if (!(err instanceof SettlementError)) throw err;
  throw err.retryable ? settlementUnavailable() : reserveRejected(err.code, "The ledger refused the reserve");
};
/** A receipt names the model, its usage and a hash of the reply, all of which came encrypted. */
const voucherRequired = (unpaid: UnpaidReceipt[], encrypted: boolean) =>
  encrypted || !unpaid.some((entry) => entry.encrypted)
    ? new SellerError("voucher_required", "Pay the last receipts first", {
        receipts: unpaid.map(({ receipt }) => receipt),
      })
    : new SellerError("voucher_required", "Send an encrypted request to retrieve unpaid receipts");
