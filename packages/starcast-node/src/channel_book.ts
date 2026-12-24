/**
 * The seller's side of every open channel: opens them on the ledger, decides which turns may start,
 * numbers and signs receipts, takes vouchers, and settles.
 */

import {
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
} from "@starcast/protocol";
import { SellerError } from "./seller_error.js";
import type { ChannelState, ChannelStore } from "./store.js";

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
  /** How long a buyer may take to pay a receipt before the next request is refused. */
  unpaidGraceSec: number;
}

export const DEFAULT_SELLER_POLICY: SellerPolicy = {
  minReserveStroops: 100_000n,
  minSessionTtlLedgers: 720,
  expiryMarginLedgers: 360,
  idleCloseMs: 10 * 60_000,
  maxOpenTurnsPerChannel: 4,
  maxConcurrentTurns: 32,
  unpaidGraceSec: 10,
};

export interface Turn {
  requestId: string;
  requestHash: string;
  serviceId: string;
  bodyBytes: number;
  maxOutputTokens: number;
  pricing: PricingNusd;
  /** Held free in the reserve while the turn runs. */
  ceilingNusd: bigint;
}

export interface TurnResult {
  usage: Usage;
  finishReason: FinishReason;
  responseHash: string;
}

/** A channel's stored state, and what only matters while this process runs. */
export interface Channel {
  state: ChannelState;
  turns: Map<string, Turn>;
  /** The last top-up. They run one after another. */
  topUps: Promise<void>;
  settling: Promise<CloseAck> | null;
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
const TOP_UP_SUGGESTED_PERCENT = 80n;

export class ChannelBook {
  readonly #options: ChannelBookOptions;
  readonly #channels = new Map<string, Channel>();
  /** Channels being opened, so that parallel first requests share one transaction. */
  readonly #opening = new Map<string, Promise<Channel>>();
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

  get minReserveStroops(): bigint {
    return this.#options.policy.minReserveStroops;
  }

  async load(): Promise<void> {
    for (const state of await this.#options.store.load()) this.#add(state);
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

  /** Checks everything it can for free before it pays for a transaction. */
  open(reserve: SignedReserveAuth, auth: SignedRequestAuth, ceilingNusd: bigint): Promise<Channel> {
    const id = reserve.channelIdHex;
    if (this.#closed.has(id)) throw channelClosed();
    let opening = this.#opening.get(id);
    if (!opening) {
      opening = this.#open(reserve, auth, ceilingNusd).finally(() => this.#opening.delete(id));
      this.#opening.set(id, opening);
    }
    return opening;
  }

  async #open(
    reserve: SignedReserveAuth,
    auth: SignedRequestAuth,
    ceilingNusd: bigint,
  ): Promise<Channel> {
    const { settlement, policy, now, log } = this.#options;
    const refuse = (reason: string, message: string, details = {}): never => {
      throw new SellerError("reserve_rejected", message, { reason, ...details });
    };
    const ceiling = nanodollarsToStroopsCeil(ceilingNusd);
    const minimum = ceiling > policy.minReserveStroops ? ceiling : policy.minReserveStroops;
    if (reserve.seller !== settlement.sellerAddress) refuse("not_authorized", "The reserve names another seller");
    if (reserve.maxAmountStroops < minimum) {
      refuse("below_minimum", `This request needs a reserve of ${minimum} stroops or more`, {
        min_reserve_stroops: minimum.toString(),
      });
    }
    if (reserve.sessionTtlLedgers < policy.minSessionTtlLedgers) {
      refuse("ttl_too_short", `A session must last ${policy.minSessionTtlLedgers} ledgers or more`);
    }

    try {
      const account = await settlement.getBuyer(reserve.buyer);
      if (!account) return refuse("buyer_not_found", "This buyer has no deposit");
      if (!verifyReserveAuth(account.buyerPkHex, settlement.domain, reserve)) {
        refuse("bad_signature", "The reserve is not signed by the buyer's current key");
      }
      if (!verifyRequestAuth(account.buyerPkHex, auth)) throw badAuth();
      const { value: record, txHash } = await settlement.openChannel(reserve);
      const channel = this.#add({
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
        lastUsedAt: now(),
        closing: false,
      });
      await this.#save(channel);
      log(`Opened channel ${record.channelIdHex} with ${record.reservedStroops} stroops (${txHash ?? "found open"})`);
      return channel;
    } catch (err) {
      if (!(err instanceof SettlementError)) throw err;
      if (err.retryable) throw settlementUnavailable();
      return refuse(err.code, "The ledger refused the reserve");
    }
  }

  async topUp(channel: Channel, topUp: SignedTopUpAuth): Promise<void> {
    const { settlement } = this.#options;
    const run = channel.topUps.then(async () => {
      if (topUp.newReservedStroops <= channel.state.reservedStroops) return;
      if (channel.state.closing) throw channelClosed();
      try {
        const { value } = await settlement.topUpChannel(topUp);
        channel.state.reservedStroops = value.reservedStroops;
        await this.#save(channel);
      } catch (err) {
        if (!(err instanceof SettlementError)) throw err;
        if (err.retryable) throw settlementUnavailable();
        throw new SellerError("top_up_rejected", "The ledger refused the top-up", { reason: err.code });
      }
    });
    channel.topUps = run.catch(() => {});
    return run;
  }

  // --- Turns ---------------------------------------------------------------

  /** Throws unless the buyer has paid what is due and the reserve covers this turn. */
  async beginTurn(channel: Channel, turn: Turn): Promise<void> {
    const { policy, now } = this.#options;
    const { state, turns } = channel;
    const nowUnix = Math.floor(now() / 1000);
    if (state.closing) throw channelClosed();
    if (state.recentRequests.some(([id]) => id === turn.requestId)) {
      throw new SellerError("duplicate_request", "This request_id was already used in this channel");
    }
    const openTurns = turns.size + state.unpaid.length;
    const overdue = state.unpaid.some((r) => nowUnix - r.issued_at_unix > policy.unpaidGraceSec);
    if (overdue || (state.unpaid.length > 0 && openTurns >= policy.maxOpenTurnsPerChannel)) {
      throw voucherRequired(state.unpaid);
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
    await this.#save(channel);
  }

  /** Ends a turn that is not billed. */
  dropTurn(channel: Channel, requestId: string): void {
    channel.turns.delete(requestId);
    channel.state.lastUsedAt = this.#options.now();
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
    if (turnNusd === 0n && result.finishReason === "cancelled") return null;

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
    state.unpaid.push(receipt);
    await this.#save(channel);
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
    if (voucher.seq <= (state.voucher?.seq ?? 0n)) return;
    const receipt = state.unpaid.find((r) => BigInt(r.seq) === voucher.seq);
    if (!receipt) return refuse("No receipt has this voucher's seq");
    if (
      BigInt(receipt.cumulative_amount_stroops) !== voucher.cumulativeAmountStroops ||
      usageHashHex(receipt.usage) !== voucher.usageHashHex ||
      receiptHashHex(receipt) !== voucher.receiptHashHex
    ) {
      refuse("The voucher does not match the receipt with its seq");
    }
    state.voucher = voucher;
    state.unpaid = state.unpaid.filter((r) => BigInt(r.seq) > voucher.seq);
    await this.#save(channel);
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

  /** Closes a channel because its buyer asked for it. */
  async closeForBuyer(channel: Channel): Promise<CloseAck> {
    if (channel.turns.size > 0) {
      throw new SellerError("turns_in_flight", "Requests are still running in this channel");
    }
    if (channel.state.unpaid.length > 0) throw voucherRequired(channel.state.unpaid);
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
    if (this.#channels.size === 0) return;
    const ledger = await this.#options.settlement.getLedger();
    await this.#forEachChannel((channel) => this.#review(channel, ledger));
  }

  /** Settles everything, for example before the node stops. */
  async settleAll(): Promise<void> {
    await this.#forEachChannel(async (channel) => void (await this.#settle(channel)));
  }

  async #forEachChannel(run: (channel: Channel) => Promise<void>): Promise<void> {
    const channels = [...this.#channels.values()];
    for (let i = 0; i < channels.length; i += SWEEP_BATCH) {
      await Promise.all(
        channels.slice(i, i + SWEEP_BATCH).map((channel) =>
          run(channel).catch((err: unknown) => {
            const reason = err instanceof Error ? err.message : String(err);
            this.#options.log(`Channel ${channel.state.channelIdHex} is not settled yet: ${reason}`);
          }),
        ),
      );
    }
  }

  async #review(channel: Channel, ledger: number): Promise<void> {
    const { settlement, policy, now } = this.#options;
    const { state, turns } = channel;
    if (!state.closing) {
      const record = await settlement.getChannel(state.channelIdHex);
      const idle = turns.size === 0 && now() - state.lastUsedAt >= policy.idleCloseMs;
      const expiring = ledger >= state.expiryLedger - policy.expiryMarginLedgers;
      // A missing record can mean an RPC node that lags behind, so it is no reason to act.
      if (!idle && !expiring && (record?.status ?? "active") === "active") return;
      state.closing = true;
    }
    const nowUnix = Math.floor(now() / 1000);
    const mayStillPay = state.unpaid.some((r) => nowUnix - r.issued_at_unix <= policy.unpaidGraceSec);
    if (turns.size === 0 && !mayStillPay) await this.#settle(channel);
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
    await channel.topUps;
    await this.#save(channel);
    const { voucher } = state;
    const spent = voucher?.cumulativeAmountStroops ?? 0n;
    const { txHash } =
      voucher && spent > 0n ? await settlement.closeChannel(voucher) : await settlement.cancelChannel(id);

    const ack: CloseAck = {
      type: "close_ack",
      channel_id: id,
      status: spent > 0n ? "settled" : "cancelled",
      spent_stroops: spent.toString(),
      tx_hash: txHash,
    };
    this.#channels.delete(id);
    this.#closed.set(id, ack);
    if (this.#closed.size > MAX_REMEMBERED_CLOSED) this.#closed.delete(this.#closed.keys().next().value!);
    await store.delete(id);
    const missed = nanodollarsToStroopsCeil(state.cumulativeNusd) - spent;
    log(
      `Closed channel ${id} for ${spent} stroops (${txHash ?? "already closed"})` +
        (missed > 0n ? `; ${missed} stroops were billed but never paid` : ""),
    );
    return ack;
  }

  #add(state: ChannelState): Channel {
    const channel: Channel = { state, turns: new Map(), topUps: Promise.resolve(), settling: null };
    this.#channels.set(state.channelIdHex, channel);
    return channel;
  }

  /** A full disk must not stop the sale: the channel stays right in memory. */
  async #save(channel: Channel): Promise<void> {
    try {
      await this.#options.store.save(channel.state);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.#options.log(`WARNING: channel ${channel.state.channelIdHex} is not on disk: ${reason}`);
    }
  }
}

export function badAuth(message = "The request is not signed by the buyer's key"): SellerError {
  return new SellerError("invalid_auth", message);
}

const channelClosed = () => new SellerError("channel_closed", "This channel is closed; open a new one");
const settlementUnavailable = () =>
  new SellerError("settlement_unavailable", "The ledger did not confirm in time; try again");
const voucherRequired = (receipts: SignedReceipt[]) =>
  new SellerError("voucher_required", "Pay the last receipts first", { receipts });
