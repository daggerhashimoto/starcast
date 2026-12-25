/**
 * The buyer's side of payment channels: one channel per seller, opened with a ReserveAuth, paid
 * with cumulative SpendingAuths and raised with TopUpAuths.
 *
 * A receipt is checked against the buyer's own numbers before anything is signed for it. Each
 * channel's state is saved before a signature leaves this process, so a restart or a crash neither
 * loses track of a reserve nor signs a second, different voucher with the same number.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { formatUsdc } from "./config.js";
import { resolveStateRootDir, writeJsonAtomicStrict } from "./pending_open_store.js";
import {
  AUTH_HEADER,
  type CanonicalInferRequest,
  type CloseAck,
  RESERVE_HEADER,
  SellerConnection,
  SellerResponseError,
  type SignedReceipt,
  TOP_UP_HEADER,
  VOUCHER_HEADER,
  type VoucherAck,
  encodeHeaderJson,
  readReceipt,
  receiptHashHex,
  signRequestAuth,
  verifyReceipt,
} from "./v2_protocol.js";
import {
  type ChannelRecord,
  type SettlementAdapter,
  SettlementError,
  TOP_UP_THRESHOLD_BPS,
  planTopUp,
} from "./v2_settlement.js";
import {
  MAX_I128,
  type PricingNusd,
  type ReserveAuthJson,
  type SignedTopUpAuth,
  type SpendingAuthJson,
  canonicalHashHex,
  canonicalJson,
  maxBillableInputTokens,
  nanodollarsToStroopsCeil,
  readArray,
  readDecimal,
  reserveAuthToJson,
  sha256,
  spendingAuthToJson,
  topUpAuthToJson,
  totalInputTokens,
  totalOutputTokens,
  turnCeilingNanodollars,
  turnNanodollars,
} from "./v2_wire.js";

/** The seller's bill does not match what the buyer saw. No voucher is signed for it. */
export class ReceiptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReceiptError";
  }
}

/** The deposit, or the most the user allows per seller, does not cover a request. */
export class InsufficientFundsError extends Error {
  constructor(
    readonly neededStroops: bigint,
    message: string,
  ) {
    super(message);
    this.name = "InsufficientFundsError";
  }
}

// ---------------------------------------------------------------------------
// Saved state
// ---------------------------------------------------------------------------

/** A request that was sent and not yet billed. It holds no part of the prompt. */
interface TurnState {
  request_id: string;
  request_hash: string;
  body_bytes: number;
  service_id: string;
  max_output_tokens: number;
  pricing: PricingNusd;
  sent_at_ms: number;
  /** Once the reply was read to its end. */
  response_hash?: string;
}

/**
 * - `open`: usable.
 * - `retired`: not used any more, but the ledger may still hold its reserve.
 * - `disputed`: the seller sent a bill that does not add up.
 */
export type ChannelUse = "open" | "retired" | "disputed";

export interface ChannelState {
  channel_id: string;
  seller_id: string;
  seller_address: string;
  /** Where the seller takes its three operations. */
  base_url: string;
  use: ChannelUse;
  reserve: ReserveAuthJson;
  /** A seller has answered a request on it, so it is on the ledger. */
  opened: boolean;
  reserved_stroops: string;
  /** The highest total the buyer signed for. The seller may put it on the ledger at any time. */
  signed_stroops: string;
  /** The channel surely lives until this ledger. */
  expiry_ledger: number;
  seq: string;
  cumulative_nusd: string;
  voucher: SpendingAuthJson | null;
  acked_seq: string;
  turns: TurnState[];
}

export interface ChannelStore {
  load(): ChannelState[];
  save(states: ChannelState[]): void;
}

export class MemoryChannelStore implements ChannelStore {
  #json = "[]";

  load(): ChannelState[] {
    return JSON.parse(this.#json) as ChannelState[];
  }

  save(states: ChannelState[]): void {
    this.#json = JSON.stringify(states);
  }
}

/** One file for each buyer and channels contract. */
export class FileChannelStore implements ChannelStore {
  readonly filePath: string;

  constructor(settlement: SettlementAdapter) {
    this.filePath = path.join(resolveStateRootDir(), "v2-channels", `${channelStoreKey(settlement)}.json`);
  }

  load(): ChannelState[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    try {
      const saved = JSON.parse(raw) as { version?: unknown; channels?: unknown };
      if (saved.version !== 1 || !Array.isArray(saved.channels)) throw new Error("unknown form");
      return saved.channels as ChannelState[];
    } catch (err) {
      // Going on without it would forget reserves that are locked on the ledger.
      throw new Error(
        `Saved channels in ${this.filePath} cannot be read (${err instanceof Error ? err.message : String(err)}). Move the file aside to start without them.`,
      );
    }
  }

  save(states: ChannelState[]): void {
    writeJsonAtomicStrict(this.filePath, { version: 1, channels: states }, "v2 channels");
  }
}

/** Names the saved channels of one buyer key on one channels contract. */
export function channelStoreKey(settlement: SettlementAdapter): string {
  const { networkIdHex, channelsContractId } = settlement.domain;
  return canonicalHashHex([networkIdHex, channelsContractId, settlement.address]).slice(0, 32);
}

// ---------------------------------------------------------------------------
// One channel
// ---------------------------------------------------------------------------

/** Turns one seller runs at once on a channel. */
export const MAX_TURNS_AT_ONCE = 4;
/** Turns whose bill never came. The oldest go first; a seller cannot bill them after the channel. */
const MAX_SAVED_TURNS = 256;

export class BuyerChannel {
  /** Checked receipts that wait for an earlier one, by number. */
  readonly #waiting = new Map<bigint, SignedReceipt>();
  /** Most that each running turn may still cost. */
  readonly #running = new Map<string, bigint>();
  readonly #queue: (() => void)[] = [];
  #slots = 0;
  /** Payments go out one after the other, so an older voucher never follows a newer one. */
  payments: Promise<void> = Promise.resolve();

  constructor(
    readonly state: ChannelState,
    private readonly settlement: SettlementAdapter,
    private readonly persist: () => void,
  ) {}

  get id(): string {
    return this.state.channel_id;
  }

  get spentStroops(): bigint {
    return nanodollarsToStroopsCeil(BigInt(this.state.cumulative_nusd));
  }

  get reservedStroops(): bigint {
    return BigInt(this.state.reserved_stroops);
  }

  /** What was spent plus the most that running turns may still cost. */
  get committedStroops(): bigint {
    let total = this.spentStroops;
    for (const ceiling of this.#running.values()) total += ceiling;
    return total;
  }

  get runningTurns(): number {
    return this.#running.size;
  }

  /** Waits for one of the channel's places. The caller gives it back with `leave`. */
  async enter(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#slots < MAX_TURNS_AT_ONCE) {
      this.#slots += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const go = () => {
        signal?.removeEventListener("abort", stop);
        resolve();
      };
      const stop = () => {
        this.#queue.splice(this.#queue.indexOf(go), 1);
        reject(signal?.reason);
      };
      this.#queue.push(go);
      signal?.addEventListener("abort", stop, { once: true });
    });
  }

  leave(): void {
    const next = this.#queue.shift();
    if (next) next();
    else this.#slots -= 1;
  }

  /** Signs one request. The turn is saved first, so that its bill is known after a crash. */
  prepare(
    request: CanonicalInferRequest,
    pricing: PricingNusd,
    topUp: SignedTopUpAuth | null,
  ): { headers: Record<string, string>; body: string } {
    const body = JSON.stringify(request);
    const bodyBytes = Buffer.byteLength(body);
    const requestHash = hashHex(body);
    this.#running.set(
      request.request_id,
      nanodollarsToStroopsCeil(turnCeilingNanodollars(bodyBytes, request.max_output_tokens, pricing)),
    );
    this.state.turns.push({
      request_id: request.request_id,
      request_hash: requestHash,
      body_bytes: bodyBytes,
      service_id: request.service_id,
      max_output_tokens: request.max_output_tokens,
      pricing,
      sent_at_ms: Date.now(),
    });
    this.state.turns.splice(0, this.state.turns.length - MAX_SAVED_TURNS);
    if (topUp) this.#noteSigned(topUp);
    this.persist();

    const headers = this.#authHeaders("infer", request.request_id, requestHash, pricing);
    if (!this.state.opened) headers[RESERVE_HEADER] = encodeHeaderJson(this.state.reserve);
    if (topUp) headers[TOP_UP_HEADER] = encodeHeaderJson(topUpAuthToJson(this.settlement.domain, topUp));
    const voucher = this.unpaidVoucher;
    if (voucher) headers[VOUCHER_HEADER] = encodeHeaderJson(voucher);
    return { headers, body };
  }

  markOpened(): void {
    if (this.state.opened) return;
    this.state.opened = true;
    this.persist();
  }

  /** The seller does not know the channel (yet), so the next request carries the reserve again. */
  markUnopened(): void {
    this.state.opened = false;
    this.persist();
  }

  /** A turn that the seller refused, or that ended with an error, is never billed. */
  forgetTurn(requestId: string): void {
    this.state.turns = this.state.turns.filter((turn) => turn.request_id !== requestId);
    this.persist();
  }

  /** The turn no longer runs here. Its receipt may still come. */
  turnEnded(requestId: string): void {
    this.#running.delete(requestId);
  }

  noteResponse(requestId: string, responseHash: string): void {
    const turn = this.state.turns.find((t) => t.request_id === requestId);
    if (turn) turn.response_hash = responseHash;
  }

  retire(use: "retired" | "disputed"): void {
    if (this.state.use === "disputed") return;
    this.state.use = use;
    this.persist();
  }

  /** The highest voucher, unless the seller has confirmed it. */
  get unpaidVoucher(): SpendingAuthJson | null {
    const { voucher, seq, acked_seq } = this.state;
    return voucher && BigInt(acked_seq) < BigInt(seq) ? voucher : null;
  }

  /** The seller says it does not have the voucher after all. */
  forgetAck(): void {
    this.state.acked_seq = "0";
  }

  acknowledge(ack: VoucherAck): void {
    if (ack.acceptedSeq > BigInt(this.state.acked_seq)) this.state.acked_seq = ack.acceptedSeq.toString();
    this.noteReserved(ack.reservedStroops);
    this.persist();
  }

  /** What the seller says is locked. It cannot be more than what the buyer signed for. */
  noteReserved(stroops: bigint): void {
    if (stroops > 0n && stroops <= BigInt(this.state.signed_stroops)) {
      this.state.reserved_stroops = stroops.toString();
    }
  }

  #noteSigned(topUp: SignedTopUpAuth): void {
    if (topUp.newReservedStroops > BigInt(this.state.signed_stroops)) {
      this.state.signed_stroops = topUp.newReservedStroops.toString();
    }
  }

  /** Takes over what the ledger says about the channel. */
  syncWithLedger(record: ChannelRecord): void {
    this.state.opened = true;
    this.state.expiry_ledger = record.expiryLedger;
    this.state.reserved_stroops = record.reservedStroops.toString();
    if (record.reservedStroops > BigInt(this.state.signed_stroops)) {
      this.state.signed_stroops = record.reservedStroops.toString();
    }
    if (record.status !== "active" && this.state.use === "open") this.state.use = "retired";
  }

  /** Accepts all unpaid receipts a seller lists. The next request or payment carries the voucher. */
  acceptUnpaid(value: unknown): void {
    const before = this.state.seq;
    for (const receipt of readArray(value, "receipts", 1_000)) this.acceptReceipt(readReceipt(receipt));
    if (this.state.seq === before) this.forgetAck();
  }

  /**
   * Checks a receipt, and signs for it once every earlier one is in. Receipts are numbered in the
   * order in which turns finish, so with several turns at once they can arrive out of order.
   */
  acceptReceipt(receipt: SignedReceipt): void {
    const seq = BigInt(receipt.seq);
    if (seq <= BigInt(this.state.seq) || this.#waiting.has(seq)) return;
    const turn = this.state.turns.find((t) => t.request_id === receipt.request_id);
    if (!turn) throw new ReceiptError("The receipt is for a request that was never sent");
    // A turn stays open until its receipt is signed for, so this one could be billed twice.
    if ([...this.#waiting.values()].some((r) => r.request_id === receipt.request_id)) {
      throw new ReceiptError("The seller sent two receipts for one request");
    }
    this.#check(receipt, turn);
    this.#waiting.set(seq, receipt);
    for (;;) {
      const next = this.#waiting.get(BigInt(this.state.seq) + 1n);
      if (!next) return;
      this.#sign(next);
      this.#waiting.delete(BigInt(next.seq));
    }
  }

  /**
   * Checks that the seller signed for this request and this reply. `acceptReceipt` cannot tell: it
   * passes over a number that was signed for before, whatever else the receipt says.
   */
  checkReply(receipt: SignedReceipt, requestHash: string, responseHash: string): void {
    const problem = this.#replyProblem(receipt, requestHash, responseHash);
    if (problem) throw new ReceiptError(problem);
  }

  /** `responseHash` is left out while the reply is still being read. */
  #replyProblem(receipt: SignedReceipt, requestHash: string, responseHash?: string): string | null {
    return receipt.seller_ed25519_pk !== this.state.seller_id || !verifyReceipt(receipt)
      ? "The receipt is not signed by this seller"
      : receipt.channel_id !== this.id
        ? "The receipt is for another channel"
        : receipt.request_hash !== requestHash
          ? "The receipt is for another request body"
          : responseHash !== undefined && receipt.response_hash !== responseHash
            ? "The reply was changed on its way here"
            : null;
  }

  #check(receipt: SignedReceipt, turn: TurnState): void {
    const { usage } = receipt;
    const problem =
      this.#replyProblem(receipt, turn.request_hash, turn.response_hash) ??
      (receipt.service_id !== turn.service_id
        ? "The receipt is for another model"
        : canonicalJson(receipt.pricing_nusd) !== canonicalJson(turn.pricing)
          ? "The receipt uses other prices than the seller's manifest"
          : BigInt(receipt.turn_nusd) !== turnNanodollars(usage, turn.pricing)
            ? "The receipt's cost does not match its token counts"
            : totalOutputTokens(usage) > turn.max_output_tokens
              ? "The receipt bills more output than was asked for"
              : totalInputTokens(usage) > maxBillableInputTokens(turn.body_bytes)
                ? "The receipt bills more input than was sent"
                : null);
    if (problem) throw new ReceiptError(problem);
  }

  #sign(receipt: SignedReceipt): void {
    const cumulativeNusd = BigInt(this.state.cumulative_nusd) + BigInt(receipt.turn_nusd);
    const amount = nanodollarsToStroopsCeil(cumulativeNusd);
    if (
      BigInt(receipt.cumulative_nusd) !== cumulativeNusd ||
      BigInt(receipt.cumulative_amount_stroops) !== amount
    ) {
      throw new ReceiptError("The receipt's running total does not match this channel");
    }
    if (amount > BigInt(this.state.signed_stroops)) {
      throw new ReceiptError("The receipt is above what was reserved for this seller");
    }
    const voucher = this.settlement.signSpending({
      channelIdHex: this.id,
      seq: BigInt(receipt.seq),
      cumulativeAmountStroops: amount,
      usageHashHex: canonicalHashHex(receipt.usage),
      receiptHashHex: receiptHashHex(receipt),
    });
    this.state.cumulative_nusd = cumulativeNusd.toString();
    this.state.seq = receipt.seq;
    this.state.voucher = spendingAuthToJson(this.settlement.domain, voucher);
    this.state.turns = this.state.turns.filter((turn) => turn.request_id !== receipt.request_id);
    // Its cost is known now and part of the total, so its ceiling no longer counts.
    this.turnEnded(receipt.request_id);
    this.persist();
  }

  /** Sends what is unpaid, and a top-up if there is one. */
  async send(connection: SellerConnection, topUp: SignedTopUpAuth | null): Promise<VoucherAck | null> {
    const voucher = this.unpaidVoucher;
    if (!voucher && !topUp) return null;
    if (topUp) {
      this.#noteSigned(topUp);
      this.persist();
    }
    const ack = await connection.sendVoucher({
      ...(voucher ? { voucher } : {}),
      ...(topUp ? { topup: topUpAuthToJson(this.settlement.domain, topUp) } : {}),
    });
    this.acknowledge(ack);
    return ack;
  }

  /** Asks the seller to settle now instead of when the channel has been idle for a while. */
  requestSettlement(connection: SellerConnection): Promise<CloseAck> {
    const body = JSON.stringify({ channel_id: this.id });
    return connection.close(this.#authHeaders("close", newRequestId(), hashHex(body)), body);
  }

  #authHeaders(
    op: "infer" | "close",
    requestId: string,
    requestHash: string,
    pricing?: PricingNusd,
  ): Record<string, string> {
    const auth = signRequestAuth(this.settlement.signer, {
      op,
      channel_id: this.id,
      request_id: requestId,
      request_hash: requestHash,
      ...(pricing ? { pricing_hash: canonicalHashHex(pricing) } : {}),
      issued_at_unix: Math.floor(Date.now() / 1000),
    });
    return { [AUTH_HEADER]: encodeHeaderJson(auth) };
  }
}

export function newRequestId(): string {
  return randomBytes(12).toString("hex");
}

export function hashHex(body: string): string {
  return Buffer.from(sha256(body)).toString("hex");
}

// ---------------------------------------------------------------------------
// All channels of one buyer
// ---------------------------------------------------------------------------

export interface BuyerChannelsOptions {
  settlement: SettlementAdapter;
  store?: ChannelStore;
  /** Locked for each seller at first, and added by each top-up. */
  reserveStroops?: bigint;
  /** Most that may be locked for one seller. */
  maxReserveStroops?: bigint;
  log?: (line: string) => void;
}

export interface SellerRef {
  sellerId: string;
  sellerAddress: string;
  baseUrl: string;
}

export interface CloseResult {
  channelIdHex: string;
  sellerId: string;
  outcome: "settled" | "cancelled" | "unreachable";
  spentStroops: bigint;
  detail?: string;
}

export const DEFAULT_RESERVE_STROOPS = 5_000_000n;
export const DEFAULT_MAX_RESERVE_STROOPS = 50_000_000n;
/** Too little time to start a turn on. Sellers settle about 30 minutes (360 ledgers) before the end. */
const MIN_REMAINING_LEDGERS = 400;
/** Too little time for a seller to get an open or a top-up into the ledger: about a minute. */
const MIN_DEADLINE_LEDGERS = 12;
const LEDGER_CACHE_MS = 15_000;
const LEDGER_MS = 5_000;
const CLOSE_ATTEMPTS = 4;

export class BuyerChannels {
  readonly #settlement: SettlementAdapter;
  readonly #store: ChannelStore;
  readonly #reserveStroops: bigint;
  readonly #maxReserveStroops: bigint;
  readonly #log: (line: string) => void;
  readonly #channels: BuyerChannel[] = [];
  readonly #opening = new Map<string, Promise<BuyerChannel>>();
  #ledger: { sequence: number; readAtMs: number } | null = null;

  constructor(options: BuyerChannelsOptions) {
    this.#settlement = options.settlement;
    this.#store = options.store ?? new MemoryChannelStore();
    this.#reserveStroops = options.reserveStroops ?? DEFAULT_RESERVE_STROOPS;
    this.#maxReserveStroops = options.maxReserveStroops ?? DEFAULT_MAX_RESERVE_STROOPS;
    this.#log = options.log ?? (() => {});
    if (this.#reserveStroops <= 0n || this.#maxReserveStroops < this.#reserveStroops) {
      throw new Error("The reserve must be above zero and not above the most allowed per seller");
    }
  }

  get all(): readonly BuyerChannel[] {
    return this.#channels;
  }

  /** The seller has a channel that a request could use without opening one. */
  has(sellerId: string): boolean {
    return this.#channels.some((c) => c.state.seller_id === sellerId && c.state.use === "open" && c.state.opened);
  }

  /** Loads saved channels and drops those that the ledger has closed or never saw. */
  async load(): Promise<void> {
    const states = this.#store.load();
    if (states.length === 0) return;
    const ledger = await this.#currentLedger();
    const records = await Promise.all(
      states.map((state) => this.#settlement.getChannel(state.channel_id)),
    );
    states.forEach((state, i) => {
      const record = records[i];
      if (record?.status === "closed") return;
      if (!record && ledger > state.reserve.deadline_ledger) return;
      const channel = this.#track(state);
      if (record) channel.syncWithLedger(record);
    });
    this.#save();
  }

  /** A channel to the seller on which `ceilingStroops` more can be spent, or a new one. */
  async acquire(
    seller: SellerRef,
    ceilingStroops: bigint,
    minReserveStroops: bigint,
  ): Promise<BuyerChannel> {
    // Only one channel is opened for each seller, however many requests start at once.
    const opening = this.#opening.get(seller.sellerId);
    if (opening) return opening;
    const acquired = this.#findOrOpen(seller, ceilingStroops, minReserveStroops);
    this.#opening.set(seller.sellerId, acquired);
    try {
      return await acquired;
    } finally {
      this.#opening.delete(seller.sellerId);
    }
  }

  async #findOrOpen(
    seller: SellerRef,
    ceilingStroops: bigint,
    minReserveStroops: bigint,
  ): Promise<BuyerChannel> {
    const ledger = await this.#currentLedger();
    for (const channel of this.#channels) {
      const { state } = channel;
      if (state.seller_id !== seller.sellerId || state.use !== "open") continue;
      const usable = state.opened
        ? ledger + MIN_REMAINING_LEDGERS < state.expiry_ledger
        : ledger + MIN_DEADLINE_LEDGERS < state.reserve.deadline_ledger &&
          channel.reservedStroops >= minReserveStroops;
      if (usable) {
        state.base_url = seller.baseUrl;
        return channel;
      }
      channel.retire("retired");
    }

    const available = (await this.#requireAccount()).availableStroops;
    const roomy = divideCeil(ceilingStroops * 10_000n, TOP_UP_THRESHOLD_BPS);
    const needed = max(ceilingStroops, minReserveStroops);
    const wanted = max(this.#reserveStroops, roomy, minReserveStroops);
    const amount = min(wanted, available, this.#maxReserveStroops);
    if (amount < needed) {
      throw this.#shortfall(needed, available, `This request may cost up to ${formatUsdc(needed)}`);
    }

    const reserve = await this.#settlement.signReserve({
      seller: seller.sellerAddress,
      maxAmountStroops: amount,
    });
    const channel = this.#track({
      channel_id: reserve.channelIdHex,
      seller_id: seller.sellerId,
      seller_address: seller.sellerAddress,
      base_url: seller.baseUrl,
      use: "open",
      reserve: reserveAuthToJson(this.#settlement.domain, reserve),
      opened: false,
      reserved_stroops: amount.toString(),
      signed_stroops: amount.toString(),
      expiry_ledger: ledger + reserve.sessionTtlLedgers,
      seq: "0",
      cumulative_nusd: "0",
      voucher: null,
      acked_seq: "0",
      turns: [],
    });
    this.#save();
    this.#log(`Reserving ${formatUsdc(amount)} for seller ${seller.sellerId.slice(0, 12)}.`);
    return channel;
  }

  /** `fundedStroops` is the most the deposit could cover, whatever the limit for one seller. */
  #shortfall(needed: bigint, fundedStroops: bigint, what: string): InsufficientFundsError {
    return new InsufficientFundsError(
      needed,
      fundedStroops >= needed
        ? `${what}, above the ${formatUsdc(this.#maxReserveStroops)} allowed for one seller. Ask for fewer output tokens or raise --max-reserve-usdc.`
        : `${what}, but the deposit covers only ${formatUsdc(fundedStroops)}. Add to it with "starcast v2-vault deposit".`,
    );
  }

  /**
   * A signature that raises the reserve so that `ceilingStroops` more fits, or null if it already
   * does. `requiredStroops` is what the seller asked for, if it did.
   */
  async topUpToFit(
    channel: BuyerChannel,
    ceilingStroops: bigint,
    requiredStroops = 0n,
  ): Promise<SignedTopUpAuth | null> {
    const needed = max(channel.committedStroops + ceilingStroops, requiredStroops);
    if (needed <= channel.reservedStroops) return null;
    const { availableStroops } = await this.#requireAccount();
    const target = this.#planTopUp(channel, max(needed, channel.reservedStroops), availableStroops);
    if (target === null || target < needed) {
      throw this.#shortfall(
        needed,
        channel.reservedStroops + availableStroops,
        `With this request, this seller's reserve would have to be ${formatUsdc(needed)}`,
      );
    }
    return this.#signTopUp(channel, target);
  }

  #planTopUp(channel: BuyerChannel, committed: bigint, available: bigint): bigint | null {
    return planTopUp({
      reservedStroops: channel.reservedStroops,
      committedStroops: committed,
      availableStroops: available,
      stepStroops: this.#reserveStroops,
      maxReservedStroops: this.#maxReserveStroops,
    });
  }

  #signTopUp(channel: BuyerChannel, newReservedStroops: bigint): Promise<SignedTopUpAuth> {
    this.#log(
      `Raising the reserve for seller ${channel.state.seller_id.slice(0, 12)} to ${formatUsdc(newReservedStroops)}.`,
    );
    return this.#settlement.signTopUp({
      channelIdHex: channel.id,
      seller: channel.state.seller_address,
      newReservedStroops,
    });
  }

  /** The proactive top-up at 80%, so that a conversation does not stall. Null if there is no need. */
  async #proactiveTopUp(channel: BuyerChannel): Promise<SignedTopUpAuth | null> {
    if (channel.state.use !== "open") return null;
    const committed = channel.committedStroops;
    if (committed * 10_000n < channel.reservedStroops * TOP_UP_THRESHOLD_BPS) return null;
    const { availableStroops } = await this.#requireAccount();
    const target = this.#planTopUp(channel, committed, availableStroops);
    // The last crumbs of a deposit are not worth a transaction.
    if (target === null || (target - channel.reservedStroops) * 10n < this.#reserveStroops) return null;
    return this.#signTopUp(channel, target);
  }

  /**
   * Pays the seller in the background, and raises the reserve once 80% of it is used. A payment
   * that fails is not lost: the next request carries the same voucher.
   */
  pay(channel: BuyerChannel, connection: SellerConnection): void {
    channel.payments = channel.payments.then(async () => {
      try {
        const topUp = await this.#proactiveTopUp(channel).catch((err: unknown) => {
          this.#log(`The reserve could not be raised: ${errorText(err)}`);
          return null;
        });
        try {
          await channel.send(connection, topUp);
        } catch (err) {
          if (!topUp || !(err instanceof SellerResponseError) || err.code !== "top_up_rejected") throw err;
          this.#log(`The seller could not raise the reserve: ${err.message}`);
          await channel.send(connection, null);
        }
      } catch (err) {
        this.#log(`A payment to ${channel.state.seller_id.slice(0, 12)} goes out with the next request: ${errorText(err)}`);
      }
    });
  }

  /** Pays each channel and asks its seller to settle. */
  async closeAll(
    connect: (baseUrl: string) => SellerConnection,
    options: { onlyUnused?: boolean } = {},
  ): Promise<CloseResult[]> {
    const open = this.#channels.filter(
      ({ state }) => state.opened && !(options.onlyUnused && state.use === "open"),
    );
    return Promise.all(open.map((channel) => this.close(channel, connect(channel.state.base_url))));
  }

  async close(channel: BuyerChannel, connection: SellerConnection): Promise<CloseResult> {
    await channel.payments;
    const base = { channelIdHex: channel.id, sellerId: channel.state.seller_id };
    channel.retire("retired");
    for (let attempt = 1; ; attempt += 1) {
      try {
        await channel.send(connection, null);
        const ack = await channel.requestSettlement(connection);
        this.#drop(channel);
        return { ...base, outcome: ack.status, spentStroops: ack.spentStroops };
      } catch (err) {
        const code = err instanceof SellerResponseError ? err.code : null;
        if (attempt < CLOSE_ATTEMPTS && code === "voucher_required") {
          try {
            channel.acceptUnpaid((err as SellerResponseError).details.receipts);
            continue;
          } catch (receiptErr) {
            channel.retire("disputed");
            return { ...base, outcome: "unreachable", spentStroops: channel.spentStroops, detail: errorText(receiptErr) };
          }
        }
        if (attempt < CLOSE_ATTEMPTS && code === "turns_in_flight") {
          await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
          continue;
        }
        return { ...base, outcome: "unreachable", spentStroops: channel.spentStroops, detail: errorText(err) };
      }
    }
  }

  /** Forgets a channel whose reserve the ledger has released. */
  #drop(channel: BuyerChannel): void {
    const index = this.#channels.indexOf(channel);
    if (index !== -1) this.#channels.splice(index, 1);
    this.#save();
  }

  forget(channelIdHex: string): void {
    const channel = this.#channels.find((c) => c.id === channelIdHex);
    if (channel) this.#drop(channel);
  }

  #track(state: ChannelState): BuyerChannel {
    const channel = new BuyerChannel(state, this.#settlement, () => this.#save());
    this.#channels.push(channel);
    return channel;
  }

  #save(): void {
    this.#store.save(this.#channels.map((channel) => channel.state));
  }

  async #requireAccount(): Promise<{ availableStroops: bigint }> {
    const account = await this.#settlement.getBuyerAccount();
    if (!account) {
      throw new SettlementError(
        "buyer_not_found",
        `${this.#settlement.address} has no deposit yet. Make one with "starcast v2-vault deposit <usdc>".`,
      );
    }
    return account;
  }

  /** Good to a few ledgers, which is all that the margins above need. */
  async #currentLedger(): Promise<number> {
    const known = this.#ledger;
    const ageMs = known ? Date.now() - known.readAtMs : Infinity;
    if (known && ageMs <= LEDGER_CACHE_MS) return known.sequence;
    try {
      this.#ledger = { sequence: await this.#settlement.getLedger(), readAtMs: Date.now() };
      return this.#ledger.sequence;
    } catch (err) {
      // An open channel still works while the RPC server is down.
      if (known) return known.sequence + Math.ceil(ageMs / LEDGER_MS);
      throw err;
    }
  }
}

/** An amount in an error's details, which a seller may write as a string or as a number. */
export function readAmount(value: unknown): bigint {
  try {
    return readDecimal(typeof value === "number" ? String(value) : value, "amount", MAX_I128);
  } catch {
    return 0n;
  }
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function divideCeil(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function max(...values: bigint[]): bigint {
  return values.reduce((a, b) => (b > a ? b : a));
}

function min(...values: bigint[]): bigint {
  return values.reduce((a, b) => (b < a ? b : a));
}
