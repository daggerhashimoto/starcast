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
import { formatUsdc } from "./shared/config.js";
import { resolveStateRootDir, writeJsonAtomicStrict } from "./shared/state.js";
import { redactSecrets } from "./shared/safe_text.js";
import { E2EE_HEADER, type E2eeCall, encryptAnswers, encryptTurn } from "./v2_e2ee.js";
import {
  AUTH_HEADER,
  type CanonicalInferRequest,
  type CloseAck,
  type DeltaEvent,
  type InferCall,
  RESERVE_HEADER,
  SellerConnection,
  SellerResponseError,
  type SignedReceipt,
  TOP_UP_HEADER,
  VOUCHER_HEADER,
  type VoucherAck,
  encodeHeaderJson,
  pricingHashHex,
  readReceipt,
  receiptHashHex,
  signRequestAuth,
  verifyReceipt,
} from "./v2_protocol.js";
import {
  type BuyerAccount,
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
  type Usage,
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

/** Every place on the channel stayed taken by other requests of this buyer. */
export class ChannelBusyError extends Error {
  constructor() {
    super("The requests already running with this seller took too long to make room");
    this.name = "ChannelBusyError";
  }
}

// ---------------------------------------------------------------------------
// Delivered content
// ---------------------------------------------------------------------------

/** Bytes of a reply that reached the buyer. A token stands for one byte or more. */
export interface DeliveredBytes {
  /** Text and tool calls. */
  visible: number;
  reasoning: number;
}

/** What a model writes around each tool call. It is billed, but only the call itself is sent. */
export const TOOL_CALL_WRAPPER_BYTES = 32;

export function deliveredBytes(delta: DeltaEvent): DeliveredBytes {
  if ("text" in delta) return { visible: Buffer.byteLength(delta.text), reasoning: 0 };
  if ("reasoning" in delta) return { visible: 0, reasoning: Buffer.byteLength(delta.reasoning) };
  if (!("tool_call" in delta)) return { visible: 0, reasoning: 0 };
  const { name = "", arguments: args = "" } = delta.tool_call;
  return { visible: Buffer.byteLength(name) + Buffer.byteLength(args), reasoning: 0 };
}

/** Tokens without any text of their own, such as the end of the reply. */
const UNSEEN_TOKEN_ALLOWANCE = 64;

/**
 * Whether a bill has more output than the reply had bytes. Reasoning may be hidden, so it has a
 * count of its own. Some sellers leave that at zero and count the reasoning they sent as output.
 */
function billsUnseenOutput(usage: Usage, delivered: DeliveredBytes): boolean {
  const visible = delivered.visible + UNSEEN_TOKEN_ALLOWANCE;
  return usage.output_tokens > visible && totalOutputTokens(usage) > visible + delivered.reasoning;
}

/** More than this is no text or code, even with a chat template around it. */
const SUSPICIOUS_BYTES_PER_TOKEN = 2;
const TEMPLATE_TOKENS = 1_024;
/** Hidden reasoning is suspicious once it is this long, and this much longer than the answer. */
const HIDDEN_REASONING_TOKENS = 1_024;
const HIDDEN_REASONING_RATIO = 8;

/** The most input that a seller can bill for a body without being marked for it. */
export function plausibleInputTokens(bodyBytes: number): number {
  return bodyBytes / SUSPICIOUS_BYTES_PER_TOKEN + TEMPLATE_TOKENS;
}

/** What in a bill is possible, so that it is paid, but unlikely. */
function suspicionsAbout(usage: Usage, bodyBytes: number, delivered?: DeliveredBytes): string[] {
  const found: string[] = [];
  const input = totalInputTokens(usage);
  if (input > plausibleInputTokens(bodyBytes)) {
    found.push(`${input} input tokens for a request of ${bodyBytes} bytes`);
  }
  const hidden = usage.reasoning_tokens - (delivered?.reasoning ?? Infinity);
  if (hidden > HIDDEN_REASONING_TOKENS && hidden > HIDDEN_REASONING_RATIO * (delivered?.visible ?? 0)) {
    found.push(`${hidden} reasoning tokens that were not sent, for an answer of ${delivered?.visible} bytes`);
  }
  return found;
}

// ---------------------------------------------------------------------------
// Saved state
// ---------------------------------------------------------------------------

/** A request that was sent and not yet billed. It holds no part of the prompt. */
interface TurnState {
  request_id: string;
  /** Of the body as it was sent, so of the ciphertext if it was encrypted. */
  request_hash: string;
  /** Of the body before it was encrypted, which is what tokens are counted by. */
  body_bytes: number;
  service_id: string;
  max_output_tokens: number;
  pricing: PricingNusd;
  maximum_stroops?: string;
  sent_at_ms: number;
  /** Both once the reply was read to its end. Before that, a seller may have sent more. */
  response_hash?: string;
  delivered?: DeliveredBytes;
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
  readonly #whenIdle: (() => void)[] = [];
  #slots = 0;
  #topUp: { ended: Promise<void>; end: () => void } | null = null;
  /**
   * From the signed manifest that the last encrypted request went by, for a `close`. Not saved: the
   * seller has another one once it restarts.
   */
  #sellerEncryptionPk: string | undefined;
  /** Payments go out one after the other, so an older voucher never follows a newer one. */
  payments: Promise<void> = Promise.resolve();

  constructor(
    readonly state: ChannelState,
    private readonly settlement: SettlementAdapter,
    private readonly persist: () => void,
    private readonly onChecked?: (receipt: SignedReceipt) => void,
  ) {}

  get id(): string {
    return this.state.channel_id;
  }

  get sellerEncryptionX25519PkHex(): string | undefined {
    return this.#sellerEncryptionPk;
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

  /**
   * Waits for one of the channel's places, and throws `ChannelBusyError` after `timeoutMs`. The
   * caller gives the place back with `leave`.
   */
  async enter(signal?: AbortSignal, timeoutMs?: number): Promise<void> {
    signal?.throwIfAborted();
    if (this.#slots < MAX_TURNS_AT_ONCE) {
      this.#slots += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
      };
      const go = () => {
        settle();
        resolve();
      };
      const quit = (reason: unknown) => {
        settle();
        this.#queue.splice(this.#queue.indexOf(go), 1);
        reject(reason);
      };
      const stop = () => quit(signal?.reason);
      const timer =
        timeoutMs === undefined ? undefined : setTimeout(() => quit(new ChannelBusyError()), timeoutMs);
      this.#queue.push(go);
      signal?.addEventListener("abort", stop, { once: true });
    });
  }

  leave(): void {
    const next = this.#queue.shift();
    if (next) {
      next();
      return;
    }
    this.#slots -= 1;
    if (this.#slots === 0) for (const resolve of this.#whenIdle.splice(0)) resolve();
  }

  /** Resolves once no request has a place on the channel or waits for one. */
  async idle(): Promise<void> {
    if (this.#slots > 0) await new Promise<void>((resolve) => this.#whenIdle.push(resolve));
  }

  /**
   * Signs one request. The turn is saved first, so that its bill is known after a crash.
   *
   * `sellerEncryptionX25519PkHex` encrypts the request and its reply. It comes from the seller's
   * current manifest each time and is not part of the channel, because sellers change it whenever
   * they restart. Left out, the request goes out as plaintext.
   */
  prepare(
    request: CanonicalInferRequest,
    pricing: PricingNusd,
    topUp: SignedTopUpAuth | null,
    sellerEncryptionX25519PkHex?: string,
    maximumStroops?: bigint,
  ): InferCall {
    const plaintextBody = JSON.stringify(request);
    const bodyBytes = Buffer.byteLength(plaintextBody, "utf8");
    // Comes first, because it throws if the seller's key is of no use, and then nothing is sent.
    const encrypted =
      sellerEncryptionX25519PkHex === undefined
        ? null
        : encryptTurn(plaintextBody, sellerEncryptionX25519PkHex, {
            channelIdHex: this.id,
            requestId: request.request_id,
            sellerEd25519Pk: this.state.seller_id,
          });
    if (encrypted) this.#sellerEncryptionPk = sellerEncryptionX25519PkHex;
    const body = encrypted?.wireBody ?? plaintextBody;
    const requestHash = hashHex(body);
    this.#running.set(
      request.request_id,
      maximumStroops ?? nanodollarsToStroopsCeil(turnCeilingNanodollars(bodyBytes, request.max_output_tokens, pricing)),
    );
    this.state.turns.push({
      request_id: request.request_id,
      request_hash: requestHash,
      body_bytes: bodyBytes,
      service_id: request.service_id,
      max_output_tokens: request.max_output_tokens,
      pricing,
      ...(maximumStroops === undefined ? {} : { maximum_stroops: maximumStroops.toString() }),
      sent_at_ms: Date.now(),
    });
    this.state.turns.splice(0, this.state.turns.length - MAX_SAVED_TURNS);
    this.persist();

    const pricingHash = pricingHashHex(pricing, encrypted?.call.hashKey);
    const headers = this.#signedHeaders("infer", request.request_id, requestHash, encrypted?.call, pricingHash);
    if (!this.state.opened) headers[RESERVE_HEADER] = encodeHeaderJson(this.state.reserve);
    if (topUp) headers[TOP_UP_HEADER] = encodeHeaderJson(topUpAuthToJson(this.settlement.domain, topUp));
    const voucher = this.unpaidVoucher;
    if (voucher) headers[VOUCHER_HEADER] = encodeHeaderJson(voucher);
    return { headers, body, ...(encrypted ? { e2ee: encrypted.call } : {}) };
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

  /** The whole reply was read, so its bill can be held against it. */
  noteResponse(requestId: string, responseHash: string, delivered: DeliveredBytes): void {
    const turn = this.state.turns.find((t) => t.request_id === requestId);
    if (turn) Object.assign(turn, { response_hash: responseHash, delivered });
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

  noteSigned(topUp: SignedTopUpAuth): void {
    if (topUp.newReservedStroops > BigInt(this.state.signed_stroops)) {
      this.state.signed_stroops = topUp.newReservedStroops.toString();
      this.persist();
    }
  }

  /** Resolves once the top-up on its way has ended, well or not. Null if there is none. */
  get toppingUp(): Promise<void> | null {
    return this.#topUp?.ended ?? null;
  }

  /**
   * Takes the channel's only place for a top-up: a seller refuses a second one while the first is on
   * its way to the ledger. Whoever takes the place gives it back with `endTopUp`.
   */
  startTopUp(): void {
    if (this.#topUp) throw new Error("Another top-up of this channel is still on its way");
    let end = () => {};
    const ended = new Promise<void>((resolve) => (end = resolve));
    this.#topUp = { ended, end };
  }

  /** `applied` is the top-up if the seller took it, and null if it did not or if nobody knows. */
  endTopUp(applied: SignedTopUpAuth | null): void {
    if (applied) this.noteReserved(applied.newReservedStroops);
    this.#topUp?.end();
    this.#topUp = null;
    if (applied) this.persist();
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

  /**
   * Accepts all unpaid receipts a seller lists, and returns what looks wrong about them. The next
   * request or payment carries the voucher.
   */
  acceptUnpaid(value: unknown): string[] {
    const before = this.state.seq;
    const suspicions = readArray(value, "receipts", 1_000).flatMap((receipt) =>
      this.acceptReceipt(readReceipt(receipt)),
    );
    if (this.state.seq === before) this.forgetAck();
    return suspicions;
  }

  /**
   * Checks a receipt, and signs for it once every earlier one is in. Receipts are numbered in the
   * order in which turns finish, so with several turns at once they can arrive out of order.
   *
   * Returns what is unlikely about a bill that is not provably wrong.
   */
  acceptReceipt(receipt: SignedReceipt): string[] {
    const seq = BigInt(receipt.seq);
    const turn = this.state.turns.find((t) => t.request_id === receipt.request_id);
    if (seq <= BigInt(this.state.seq) || this.#waiting.has(seq)) {
      if (turn?.maximum_stroops !== undefined && this.#waiting.get(seq)?.sig !== receipt.sig) {
        throw new ReceiptError("A new request reused a receipt sequence number");
      }
      return [];
    }
    if (!turn) throw new ReceiptError("The receipt is for a request that was never sent");
    // A turn stays open until its receipt is signed for, so this one could be billed twice.
    if ([...this.#waiting.values()].some((r) => r.request_id === receipt.request_id)) {
      throw new ReceiptError("The seller sent two receipts for one request");
    }
    this.#check(receipt, turn);
    const suspicions = suspicionsAbout(receipt.usage, turn.body_bytes, turn.delivered);
    this.#waiting.set(seq, receipt);
    for (;;) {
      const next = this.#waiting.get(BigInt(this.state.seq) + 1n);
      if (!next) return suspicions;
      try { this.#sign(next); }
      catch (error) { this.#waiting.delete(BigInt(next.seq)); throw error; }
      this.#waiting.delete(BigInt(next.seq));
    }
  }

  /**
   * Checks that the seller signed for this request and this reply. `acceptReceipt` cannot tell: it
   * passes over a number that was signed for before, whatever else the receipt says.
   */
  checkReply(
    receipt: SignedReceipt,
    requestHash: string,
    responseHash: string,
    delivered: DeliveredBytes,
  ): void {
    const problem = this.#replyProblem(receipt, requestHash, responseHash, delivered);
    if (problem) throw new ReceiptError(problem);
  }

  /**
   * `responseHash` and `delivered` are left out unless the reply was read to its end: a seller also
   * bills what it wrote after the buyer stopped reading.
   */
  #replyProblem(
    receipt: SignedReceipt,
    requestHash: string,
    responseHash?: string,
    delivered?: DeliveredBytes,
  ): string | null {
    return receipt.seller_ed25519_pk !== this.state.seller_id || !verifyReceipt(receipt)
      ? "The receipt is not signed by this seller"
      : receipt.channel_id !== this.id
        ? "The receipt is for another channel"
        : receipt.request_hash !== requestHash
          ? "The receipt is for another request body"
          : responseHash !== undefined && receipt.response_hash !== responseHash
            ? "The reply was changed on its way here"
            : delivered && billsUnseenOutput(receipt.usage, delivered)
              ? `The receipt bills ${receipt.usage.output_tokens} output tokens for a reply of ${delivered.visible} bytes`
              : null;
  }

  #check(receipt: SignedReceipt, turn: TurnState): void {
    const { usage } = receipt;
    const problem =
      this.#replyProblem(receipt, turn.request_hash, turn.response_hash, turn.delivered) ??
      (receipt.service_id !== turn.service_id
        ? "The receipt is for another model"
        : canonicalJson(receipt.pricing_nusd) !== canonicalJson(turn.pricing)
          ? "The receipt uses other prices than the seller's manifest"
          : BigInt(receipt.turn_nusd) !== turnNanodollars(usage, turn.pricing)
            ? "The receipt's cost does not match its token counts"
            : turn.maximum_stroops !== undefined &&
              nanodollarsToStroopsCeil(BigInt(receipt.turn_nusd)) > BigInt(turn.maximum_stroops)
              ? "The receipt exceeds the buyer's permitted maximum"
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
    // Never publish or persist a newer voucher ahead of its durable checked charge. If this
    // process stops here the unpaid bill can be checked again against the same request.
    this.onChecked?.(receipt);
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
    const ack = await connection.sendVoucher({
      ...(voucher ? { voucher } : {}),
      ...(topUp ? { topup: topUpAuthToJson(this.settlement.domain, topUp) } : {}),
    });
    this.acknowledge(ack);
    return ack;
  }

  /**
   * Asks the seller to settle now instead of when the channel has been idle for a while. With its
   * encryption key, a refusal that lists unpaid receipts comes back encrypted.
   */
  requestSettlement(connection: SellerConnection, sellerEncryptionX25519PkHex?: string): Promise<CloseAck> {
    const body = JSON.stringify({ channel_id: this.id });
    const requestId = newRequestId();
    const e2ee =
      sellerEncryptionX25519PkHex === undefined
        ? undefined
        : encryptAnswers(sellerEncryptionX25519PkHex, {
            channelIdHex: this.id,
            requestId,
            sellerEd25519Pk: this.state.seller_id,
          });
    const headers = this.#signedHeaders("close", requestId, hashHex(body), e2ee);
    return connection.close({ headers, body, ...(e2ee ? { e2ee } : {}) });
  }

  /** The buyer's signature and, for an encrypted call, the `E2EE_HEADER` that it covers. */
  #signedHeaders(
    op: "infer" | "close",
    requestId: string,
    requestHash: string,
    e2ee: E2eeCall | undefined,
    pricingHash?: string,
  ): Record<string, string> {
    const e2eeHeader = e2ee && encodeHeaderJson(e2ee.header);
    const auth = signRequestAuth(this.settlement.signer, {
      op,
      channel_id: this.id,
      request_id: requestId,
      request_hash: requestHash,
      ...(pricingHash === undefined ? {} : { pricing_hash: pricingHash }),
      ...(e2eeHeader === undefined ? {} : { e2ee_hash: hashHex(e2eeHeader) }),
      issued_at_unix: Math.floor(Date.now() / 1000),
    });
    return {
      [AUTH_HEADER]: encodeHeaderJson(auth),
      ...(e2eeHeader === undefined ? {} : { [E2EE_HEADER]: e2eeHeader }),
    };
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
  /** Most that may be locked for one seller, in all of the buyer's channels to it together. */
  maxReserveStroops?: bigint;
  /** Reaches the seller of a channel that was replaced, to have it settled. */
  connect?: (baseUrl: string) => SellerConnection;
  /**
   * The encryption key in a seller's current signed manifest, or undefined if it has none or cannot
   * be found. Asked for a `close` on a channel that has sent no encrypted request since it was
   * loaded, or whose seller has a new key.
   */
  findEncryptionKey?: (seller: Pick<SellerRef, "sellerId" | "baseUrl">) => Promise<string | undefined>;
  /** How long the ledger may take to show a close that a seller has acknowledged. */
  closeConfirmMs?: number;
  onChecked?: (receipt: SignedReceipt) => void;
  /** Profile users review each incremental lock. Never grow one in the background. */
  proactiveTopUp?: boolean;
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
  /** `unreachable` also stands for a seller that says it closed the channel when the ledger does not. */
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
/** How long a request waits for old channels to settle when their reserves leave it no room. */
const SETTLE_WAIT_MS = 15_000;
/** Sellers answer once their transaction is through, but our RPC server may be a ledger behind. */
const CLOSE_CONFIRM_MS = 5_000;
const CLOSE_POLL_MS = 1_000;

export class BuyerChannels {
  readonly #settlement: SettlementAdapter;
  readonly #store: ChannelStore;
  readonly #reserveStroops: bigint;
  readonly #maxReserveStroops: bigint;
  readonly #connect: (baseUrl: string) => SellerConnection;
  readonly #findEncryptionKey: NonNullable<BuyerChannelsOptions["findEncryptionKey"]>;
  readonly #closeConfirmMs: number;
  readonly #log: (line: string) => void;
  readonly #onChecked?: (receipt: SignedReceipt) => void;
  readonly #proactive: boolean;
  readonly #channels: BuyerChannel[] = [];
  readonly #closing = new Map<BuyerChannel, Promise<CloseResult>>();
  readonly #opening = new Map<string, Promise<BuyerChannel>>();
  /** For each seller, the last step that counts its reserves and may sign for more. */
  readonly #signing = new Map<string, Promise<unknown>>();
  #ledger: { sequence: number; readAtMs: number } | null = null;

  constructor(options: BuyerChannelsOptions) {
    this.#settlement = options.settlement;
    this.#store = options.store ?? new MemoryChannelStore();
    this.#reserveStroops = options.reserveStroops ?? DEFAULT_RESERVE_STROOPS;
    this.#maxReserveStroops = options.maxReserveStroops ?? DEFAULT_MAX_RESERVE_STROOPS;
    this.#connect = options.connect ?? ((baseUrl) => new SellerConnection(baseUrl));
    this.#findEncryptionKey = options.findEncryptionKey ?? (async () => undefined);
    this.#closeConfirmMs = options.closeConfirmMs ?? CLOSE_CONFIRM_MS;
    this.#log = options.log ?? (() => {});
    this.#onChecked = options.onChecked;
    this.#proactive = options.proactiveTopUp ?? true;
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
      // Signed by an older version. Nobody can open it any more without its salt.
      else if (state.reserve.channel_salt === undefined && state.use === "open") state.use = "retired";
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

    const closings = this.#closeReplaced(seller.sellerId);
    const roomy = divideCeil(ceilingStroops * 10_000n, TOP_UP_THRESHOLD_BPS);
    const needed = max(ceilingStroops, minReserveStroops, 1n);
    const wanted = max(this.#reserveStroops, roomy, minReserveStroops);
    const open = () => this.#oneByOne(seller.sellerId, () => this.#open(seller, needed, wanted, ledger));
    try {
      return await open();
    } catch (err) {
      if (closings.length === 0 || !(err instanceof InsufficientFundsError)) throw err;
      await settledWithin(closings, SETTLE_WAIT_MS);
      return open();
    }
  }

  async #open(seller: SellerRef, needed: bigint, wanted: bigint, ledger: number): Promise<BuyerChannel> {
    const account = await this.#requireAccount();
    const { availableStroops } = account;
    const held = await this.#heldBySeller(seller.sellerId, account);
    const amount = min(wanted, availableStroops, this.#maxReserveStroops - held);
    if (amount < needed) {
      throw this.#shortfall(needed, availableStroops, held, `This request may cost up to ${formatUsdc(needed)}`);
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

  /** Two steps at once would both sign for the same room below the limit of the seller. */
  #oneByOne<T>(sellerId: string, step: () => Promise<T>): Promise<T> {
    const result = (this.#signing.get(sellerId) ?? Promise.resolve()).then(step);
    this.#signing.set(sellerId, result.catch(() => {}));
    return result;
  }

  /**
   * What the seller can still lock, or has locked, with the buyer's signatures for its channels
   * other than `except`. A seller's word is not enough to count a reserve as gone: it could open the
   * channel and say that it did not. Forgets channels that hold nothing any more.
   */
  async #heldBySeller(sellerId: string, account: BuyerAccount, except?: BuyerChannel): Promise<bigint> {
    const others = this.#channels.filter((c) => c.state.seller_id === sellerId && c !== except);
    if (others.length === 0) return 0n;
    const ledger = await this.#currentLedger();
    const held = await Promise.all(
      others.map(async (channel) => {
        const { state } = channel;
        const lapsed =
          ledger > state.reserve.deadline_ledger ||
          (!state.opened && BigInt(state.reserve.reserve_nonce) < account.reserveNonceFloor);
        if (state.opened || lapsed) {
          const record = await this.#settlement.getChannel(channel.id).catch(() => undefined);
          if (record?.status === "closed" || (record === null && lapsed)) {
            this.#drop(channel);
            return 0n;
          }
          if (record) channel.syncWithLedger(record);
        }
        return BigInt(state.signed_stroops);
      }),
    );
    return held.reduce((sum, stroops) => sum + stroops, 0n);
  }

  /**
   * `fundedStroops` is the most the deposit could cover, whatever the limit for one seller, and
   * `heldStroops` the part of that limit that the seller's other channels take up.
   */
  #shortfall(
    needed: bigint,
    fundedStroops: bigint,
    heldStroops: bigint,
    what: string,
  ): InsufficientFundsError {
    const held =
      heldStroops > 0n
        ? ` Earlier channels to this seller still hold ${formatUsdc(heldStroops)} of that. Review open channels with the wallet operator.`
        : "";
    return new InsufficientFundsError(
      needed,
      fundedStroops >= needed
        ? `${what}, above the ${formatUsdc(this.#maxReserveStroops)} allowed for one seller.${held} Ask for fewer output tokens or raise --max-reserve-usdc.`
        : `${what}, but the deposit covers only ${formatUsdc(fundedStroops)}. Ask the wallet operator to check balances before adding funds.`,
    );
  }

  /**
   * A signature that raises the reserve so that `ceilingStroops` more fits, or null if it already
   * does. `requiredStroops` is what the seller asked for, if it did.
   *
   * Waits for a top-up that is on its way, which may make enough room. The caller sends the one it
   * gets, and then calls `endTopUp`.
   */
  async topUpToFit(
    channel: BuyerChannel,
    ceilingStroops: bigint,
    requiredStroops = 0n,
    signal?: AbortSignal,
  ): Promise<SignedTopUpAuth | null> {
    let needed: bigint;
    for (;;) {
      needed = max(channel.committedStroops + ceilingStroops, requiredStroops);
      if (needed <= channel.reservedStroops) return null;
      if (!channel.toppingUp) break;
      await unlessAborted(channel.toppingUp, signal);
      // Given up in the meantime. The seller's answer leads to a new channel, without a top-up here.
      if (channel.state.use !== "open") return null;
    }
    channel.startTopUp();
    try {
      return await this.#oneByOne(channel.state.seller_id, () => this.#raiseTo(channel, needed));
    } catch (err) {
      channel.endTopUp(null);
      throw err;
    }
  }

  async #raiseTo(channel: BuyerChannel, needed: bigint): Promise<SignedTopUpAuth> {
    const account = await this.#requireAccount();
    const { availableStroops } = account;
    const held = await this.#heldBySeller(channel.state.seller_id, account, channel);
    const target = this.#planTopUp(channel, max(needed, channel.reservedStroops), availableStroops, held);
    if (target === null || target < needed) {
      throw this.#shortfall(
        needed,
        channel.reservedStroops + availableStroops,
        held,
        `With this request, this seller's reserve would have to be ${formatUsdc(needed)}`,
      );
    }
    return this.#signTopUp(channel, target);
  }

  #planTopUp(channel: BuyerChannel, committed: bigint, available: bigint, held: bigint): bigint | null {
    return planTopUp({
      reservedStroops: channel.reservedStroops,
      committedStroops: committed,
      availableStroops: available,
      stepStroops: this.#reserveStroops,
      maxReservedStroops: this.#maxReserveStroops - held,
    });
  }

  async #signTopUp(channel: BuyerChannel, newReservedStroops: bigint): Promise<SignedTopUpAuth> {
    this.#log(
      `Raising the reserve for seller ${channel.state.seller_id.slice(0, 12)} to ${formatUsdc(newReservedStroops)}.`,
    );
    const topUp = await this.#settlement.signTopUp({
      channelIdHex: channel.id,
      seller: channel.state.seller_address,
      newReservedStroops,
    });
    channel.noteSigned(topUp);
    return topUp;
  }

  /**
   * The proactive top-up at 80%, so that a conversation does not stall. Null if there is no need, or
   * if one is on its way. The caller sends the one it gets, and then calls `endTopUp`.
   */
  async #proactiveTopUp(channel: BuyerChannel): Promise<SignedTopUpAuth | null> {
    if (!this.#proactive || channel.state.use !== "open" || channel.toppingUp) return null;
    const committed = channel.committedStroops;
    if (committed * 10_000n < channel.reservedStroops * TOP_UP_THRESHOLD_BPS) return null;
    return this.#oneByOne(channel.state.seller_id, async () => {
      const account = await this.#requireAccount();
      const held = await this.#heldBySeller(channel.state.seller_id, account, channel);
      const target = this.#planTopUp(channel, committed, account.availableStroops, held);
      // The last crumbs of a deposit are not worth a transaction.
      if (target === null || (target - channel.reservedStroops) * 10n < this.#reserveStroops) return null;
      // A request may have started one since.
      if (channel.toppingUp) return null;
      channel.startTopUp();
      try {
        return await this.#signTopUp(channel, target);
      } catch (err) {
        channel.endTopUp(null);
        throw err;
      }
    });
  }

  /**
   * Pays the seller in the background, and raises the reserve once 80% of it is used. A payment
   * that fails is not lost: the next request carries the same voucher.
   */
  pay(channel: BuyerChannel, connection: SellerConnection): void {
    channel.payments = channel.payments.then(async () => {
      let topUp: SignedTopUpAuth | null = null;
      try {
        topUp = await this.#proactiveTopUp(channel).catch((err: unknown) => {
          this.#log(`The reserve could not be raised: ${errorText(err)}`);
          return null;
        });
        try {
          await channel.send(connection, topUp);
        } catch (err) {
          const isRefused =
            err instanceof SellerResponseError && ["top_up_rejected", "overloaded"].includes(err.code);
          if (!topUp || !isRefused) throw err;
          this.#log(`The seller could not raise the reserve: ${err.message}`);
          await channel.send(connection, null);
        }
      } catch (err) {
        this.#log(`A payment to ${channel.state.seller_id.slice(0, 12)} goes out with the next request: ${errorText(err)}`);
      } finally {
        // If the seller took it, its answer said so, and what is reserved now.
        if (topUp) channel.endTopUp(null);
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

  /**
   * Has the seller settle its channels that are no longer used, so that their reserves come free.
   * Goes on in the background.
   */
  #closeReplaced(sellerId: string): Promise<unknown>[] {
    return this.#channels
      .filter(({ state }) => state.seller_id === sellerId && state.opened && state.use !== "open")
      .map((channel) =>
        this.close(channel, this.#connect(channel.state.base_url)).then(
          ({ outcome, detail }) =>
            this.#log(
              outcome === "unreachable"
                ? `Channel ${channel.id} was replaced, but its seller did not settle it yet: ${detail}`
                : `Channel ${channel.id} was replaced and is ${outcome}.`,
            ),
          (err: unknown) => this.#log(`Channel ${channel.id} could not be closed: ${errorText(err)}`),
        ),
      );
  }

  /** Waits for channels that are closing in the background. */
  async closings(): Promise<void> {
    await Promise.allSettled(this.#closing.values());
  }

  /** Pays the channel, once its last request is through, and asks its seller to settle. */
  close(channel: BuyerChannel, connection: SellerConnection): Promise<CloseResult> {
    let closing = this.#closing.get(channel);
    if (!closing) {
      closing = this.#closeNow(channel, connection).finally(() => this.#closing.delete(channel));
      this.#closing.set(channel, closing);
    }
    return closing;
  }

  async #closeNow(channel: BuyerChannel, connection: SellerConnection): Promise<CloseResult> {
    const base = { channelIdHex: channel.id, sellerId: channel.state.seller_id };
    channel.retire("retired");
    await channel.idle();
    await channel.payments;
    const { seller_id: sellerId, base_url: baseUrl } = channel.state;
    const findKey = () => this.#findEncryptionKey({ sellerId, baseUrl }).catch(() => undefined);
    let encryptionPk = channel.sellerEncryptionX25519PkHex ?? (await findKey());
    for (let attempt = 1; ; attempt += 1) {
      try {
        await channel.send(connection, null);
        const ack = await channel.requestSettlement(connection, encryptionPk);
        if (await this.#isReleased(channel)) {
          this.#drop(channel);
          return { ...base, outcome: ack.status, spentStroops: ack.spentStroops };
        }
        const detail = `it says ${ack.status}, but the ledger does not show the channel as closed`;
        return { ...base, outcome: "unreachable", spentStroops: channel.spentStroops, detail };
      } catch (err) {
        const { code = null, status = 0, details = {} } = err instanceof SellerResponseError ? err : {};
        if (attempt < CLOSE_ATTEMPTS && code === "encryption_key_rotated" && status === 409) {
          const renewed = await findKey();
          // Without one it is not asked again in the clear: the answer could then be read on its way.
          if (renewed !== undefined && renewed !== encryptionPk) {
            encryptionPk = renewed;
            continue;
          }
        }
        // A seller lists no receipts of encrypted turns to a buyer that did not encrypt its call.
        if (attempt < CLOSE_ATTEMPTS && code === "voucher_required" && details.receipts !== undefined) {
          try {
            channel.acceptUnpaid(details.receipts);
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

  /**
   * Whether the ledger has released the reserve of a channel that its seller says is closed. Until it
   * has, the channel keeps counting towards the seller's limit and can still be closed by force.
   */
  async #isReleased(channel: BuyerChannel): Promise<boolean> {
    const giveUpAt = Date.now() + this.#closeConfirmMs;
    for (;;) {
      const record = await this.#settlement.getChannel(channel.id).catch(() => undefined);
      if (record?.status === "closed") return true;
      // The seller never opened it. As long as it still could, that is no reason to forget it.
      if (record === null && (await this.#isTooLateToOpen(channel))) return true;
      if (Date.now() >= giveUpAt) return false;
      await new Promise((resolve) => setTimeout(resolve, CLOSE_POLL_MS));
    }
  }

  async #isTooLateToOpen({ state }: BuyerChannel): Promise<boolean> {
    const ledger = await this.#currentLedger().catch(() => 0);
    return ledger > state.reserve.deadline_ledger;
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
    const channel = new BuyerChannel(state, this.#settlement, () => this.#save(), this.#onChecked);
    this.#channels.push(channel);
    return channel;
  }

  #save(): void {
    this.#store.save(this.#channels.map((channel) => channel.state));
  }

  /** Whether the ledger lets the buyer's channels contract lock the deposit. */
  isApproved(): Promise<boolean> {
    return this.#settlement.isModuleApproved();
  }

  async #requireAccount(): Promise<BuyerAccount> {
    const account = await this.#settlement.getBuyerAccount();
    if (!account) {
      throw new SettlementError(
        "buyer_not_found",
        "This buyer has no deposit yet. Ask the wallet operator to review the account and deposit USDC.",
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
  return redactSecrets(err instanceof Error ? err.message : String(err));
}

/** Waits for `work`, which goes on for others, and throws the signal's reason if that fires first. */
async function unlessAborted(work: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return work;
  signal.throwIfAborted();
  let stop = () => {};
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Waits until all are settled, but no longer than `ms`. */
export async function settledWithin(work: Promise<unknown>[], ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([Promise.allSettled(work), timeout]);
  clearTimeout(timer);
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
