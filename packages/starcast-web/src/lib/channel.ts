/**
 * The buyer's side of one payment channel, for browsers.
 *
 * `infer` opens the channel along with its first request, encrypts each request to the seller, reads
 * the encrypted reply, checks the seller's receipt against its own numbers, and signs a voucher only
 * for what adds up. Whatever is wrong with a reply or a bill throws, and nothing is paid for it.
 *
 * Requests to a seller whose manifest has an `encryption_x25519_pk` are always encrypted. There is no
 * way back to plain text, whatever the seller, the directory or a newer manifest say.
 */

import { bytesToHex, canonicalJson, randomBytes, sha256Hex, utf8Length } from "./bytes.js";
import type { BillingObserver, BillingUpdate } from "./activity.js";
import { E2EE_HEADER, E2eeError, type E2eeTurn, encryptInferRequest, startE2eeCall } from "./e2ee.js";
import type { MessageSigner } from "./ed25519.js";
import { InsufficientFundsError, ReceiptError, ReplyError, SellerResponseError } from "./errors.js";
import { AUTH_HEADER, RESERVE_HEADER, VOUCHER_HEADER, encodeHeaderJson } from "./headers.js";
import { type SignedOfferingManifest, verifyManifest } from "./manifest.js";
import { materialTerms, processorLabel, serviceTier } from "./market.js";
import { MAX_RESERVE_STROOPS, type TurnApproval } from "./turn_budget.js";
import {
  type PricingNusd,
  type Usage,
  maxBillableInputTokens,
  maxTurnNanodollars,
  nanodollarsToStroopsCeil,
  totalInputTokens,
  totalOutputTokens,
  turnNanodollars,
} from "./metering.js";
import {
  type CanonicalInferRequest,
  type CloseAck,
  type DeltaEvent,
  type DoneEvent,
  type ReceiptEvent,
  ResponseHasher,
  type SignedReceipt,
  type StreamEvent,
  type UsageEvent,
  type VoucherAck,
  pricingHashHex,
  readReceipt,
  receiptHashHex,
  signRequestAuth,
  usageHashHex,
  verifyReceipt,
} from "./protocol.js";
import { type FetchLike, SellerConnection, sellerBaseUrl } from "./seller_connection.js";
import { readArray } from "./validate.js";
import {
  type SignedReserveAuth,
  type SignedSpendingAuth,
  type WireDomain,
  newChannelId,
  reserveAuthToJson,
  signReserveAuth,
  signSpendingAuth,
  signTopUpAuth,
  spendingAuthToJson,
  topUpAuthToJson,
} from "./wire.js";

/** Money that the buyer sets aside for one seller. */
export interface ReserveTerms {
  maxAmountStroops: bigint;
  /** The seller must open the channel by this ledger. */
  deadlineLedger: number;
  sessionTtlLedgers: number;
  /** `reserve_nonce_floor` of the buyer's deposit. */
  reserveNonce: bigint;
}

/** What a channel has to know of the ledger to raise its reserve. */
export interface ChannelFunding {
  latestLedger(): Promise<number>;
  /** The part of the deposit that no channel has reserved. */
  availableStroops(): Promise<bigint>;
}

export interface BrowserBuyerChannelOptions {
  /** The key that the buyer's deposit names. It signs everything here, and stays in memory. */
  signer: MessageSigner;
  /** The buyer's address in `starcast-deposits`. */
  buyer: string;
  /** From `verifyManifest`. */
  manifest: SignedOfferingManifest;
  domain: WireDomain;
  directoryUrl: string;
  /** The seller's current manifest as the directory has it. The channel checks it itself. */
  fetchManifest: (serviceId?: string) => Promise<unknown>;
  observe?: BillingObserver;
  funding: ChannelFunding;
  /** Top-ups stop here. */
  maxReserveStroops?: bigint;
  /** Refuse sellers that cannot decrypt. True unless set to false. */
  requireE2ee?: boolean;
  /** For development against a seller on this computer. */
  allowLocalEndpoints?: boolean;
  fetch?: FetchLike;
  now?: () => number;
}

/** One turn as the caller describes it. The channel gives it an ID. */
export type TurnRequest = Omit<CanonicalInferRequest, "request_id">;

/** A turn's events. The receipt comes last and is checked and paid. Errors are thrown instead. */
export type TurnEvent = DeltaEvent | UsageEvent | DoneEvent | ReceiptEvent;

export interface TurnOptions {
  /** Stops the reply. The seller still bills what it wrote until then. */
  signal?: AbortSignal;
  /** Overrides the channel's own setting for this turn. A seller with a key is always encrypted to. */
  requireE2ee?: boolean;
  /** What the buyer agreed to. The turn is refused as `price_changed` if the seller's manifest differs. */
  pricing?: PricingNusd;
  approval?: TurnApproval;
  threadId?: string;
  messageId?: string;
}

interface Delivered {
  visible: number;
  reasoning: number;
}

interface PendingTurn {
  /**
   * Hash of each body the request went out as. A request that is sent again is encrypted anew, and
   * the receipt may be for any of them.
   */
  requestHashes: string[];
  /** Before encryption, since that is what the model reads and the seller bills. */
  bodyBytes: number;
  serviceId: string;
  maxOutputTokens: number;
  pricing: PricingNusd;
  ceilingNusd: bigint;
  isRunning: boolean;
}

/** What was read of a reply that came to its end. */
interface ReadReply {
  responseHash: string;
  delivered: Delivered;
}

/** 5 USDC. Whatever a seller asks for, no more than this is locked for it. */
export const DEFAULT_MAX_RESERVE_STROOPS = MAX_RESERVE_STROOPS;
/** About ten minutes. */
export const DEADLINE_AHEAD_LEDGERS = 120;
const MAX_PAYMENT_STEPS = 5;
const MAX_CLOSE_STEPS = 6;
const PAYMENT_TIMEOUT_MS = 20_000;

/** Tokens without any text of their own, such as the end of the reply. */
const UNSEEN_TOKEN_ALLOWANCE = 64;
/** A tool call's own syntax, which the buyer gets as fields and not as text. */
const TOOL_CALL_WRAPPER_BYTES = 32;
/** Most of a reply that is read: this many bytes for each token asked for, or `MIN_REPLY_BYTES`. */
const MAX_REPLY_BYTES_PER_TOKEN = 64;
const MIN_REPLY_BYTES = 256 * 1024;
const EVENT_BYTES = 16;

export function newRequestId(): string {
  return bytesToHex(randomBytes(12));
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/** An amount out of an error, which may be anybody's. 0 if it is none. */
export function readAmount(value: unknown): bigint {
  return typeof value === "string" && /^\d{1,39}$/.test(value) ? BigInt(value) : 0n;
}

export function priceChanged(): SellerResponseError {
  return new SellerResponseError(409, "price_changed", "The seller changed its offer. Check the new price first.", false, {});
}

export class BrowserBuyerChannel {
  readonly channelIdHex: string;
  readonly #options: BrowserBuyerChannelOptions;
  /** Null for a channel of an earlier page load, which can only be closed. */
  readonly #reserve: SignedReserveAuth | null;
  readonly #turns = new Map<string, PendingTurn>();
  /** Signature of each receipt taken so far, by request. No request is paid twice. */
  readonly #accepted = new Map<string, string>();
  /** Checked receipts that wait for an earlier one, by sequence number. */
  readonly #waiting = new Map<bigint, SignedReceipt>();
  #manifest: SignedOfferingManifest;
  #connection: SellerConnection;
  /** Runs whatever changes the money of this channel, one after another. */
  #money: Promise<unknown> = Promise.resolve();
  #reserveSent: boolean;
  #opened: boolean;
  #disputed = false;
  #closed = false;
  #reservedStroops: bigint;
  #cumulativeNusd = 0n;
  #seq = 0n;
  #voucher: SignedSpendingAuth | null = null;
  #paidSeq = 0n;

  private constructor(options: BrowserBuyerChannelOptions, channelIdHex: string, reserve: SignedReserveAuth | null) {
    this.#options = options;
    this.channelIdHex = channelIdHex;
    this.#reserve = reserve;
    this.#reserveSent = this.#opened = reserve === null;
    this.#reservedStroops = reserve?.maxAmountStroops ?? 0n;
    this.#manifest = options.manifest;
    this.#connection = this.#connect(options.manifest);
  }

  /** Signs a reserve for a new channel. Nothing is sent before the first `infer`. */
  static async create(options: BrowserBuyerChannelOptions, terms: ReserveTerms): Promise<BrowserBuyerChannel> {
    const { signer, domain, buyer, manifest } = options;
    const id = await newChannelId(signer.publicKeyHex, manifest.seller_address);
    const reserve = await signReserveAuth(signer, domain, {
      ...id,
      ...terms,
      buyer,
      seller: manifest.seller_address,
    });
    return new BrowserBuyerChannel(options, id.channelIdHex, reserve);
  }

  /**
   * A channel from before the page was loaded again. `signer` must be the key that opened it. What was
   * billed is not known any more, so it can be closed but not used.
   */
  static resume(options: BrowserBuyerChannelOptions, channelIdHex: string): BrowserBuyerChannel {
    return new BrowserBuyerChannel(options, channelIdHex, null);
  }

  get sellerPkHex(): string {
    return this.#manifest.seller_ed25519_pk;
  }

  /** Everything billed and accepted so far. */
  get cumulativeNusd(): bigint {
    return this.#cumulativeNusd;
  }

  get reservedStroops(): bigint {
    return this.#reservedStroops;
  }

  /** Includes outstanding requests, even when the stream stopped before its receipt. */
  get committedNusd(): bigint {
    return [...this.#turns.values()].reduce((sum, turn) => sum + turn.ceilingNusd,
      [...this.#waiting.values()].reduce((sum, receipt) => sum + BigInt(receipt.turn_nusd), this.#cumulativeNusd));
  }

  async #record(change: BillingUpdate): Promise<void> {
    // Local reporting must not turn a completed operation into a retryable failure.
    try { await this.#options.observe?.(change); } catch { /* Signing and settlement are independent of storage. */ }
  }

  /** The highest voucher signed so far. It pays every receipt up to its `seq`. */
  get voucher(): SignedSpendingAuth | null {
    return this.#voucher;
  }

  /** True once the seller can read what is sent here. It never becomes false again. */
  get isEncrypted(): boolean {
    return this.#manifest.encryption_x25519_pk !== undefined;
  }

  /** The seller was sent the signed reserve, with which it can open this channel on the ledger. */
  get isReserveSent(): boolean {
    return this.#reserveSent;
  }

  /** The first request left the buyer, but no response established this reserve. */
  get isReserveUnconfirmed(): boolean {
    return this.#reserveSent && !this.#opened;
  }

  /** Only BuyerSession may call this after matching the live ledger record. */
  confirmReserveOnLedger(): void {
    if (this.isReserveUnconfirmed) this.#opened = true;
  }

  /** The seller may have locked money for this channel, and has not said that it is closed. */
  get mayBeOpen(): boolean {
    return this.#reserveSent && !this.#closed;
  }

  /** False once it is closed or the seller has sent a wrong bill. */
  get isUsable(): boolean {
    return this.#reserve !== null && !this.#closed && !this.#disputed;
  }

  /**
   * Takes over a manifest of the same seller, unless it is older, so that later turns use its offers,
   * its address and its key. A manifest that lost its encryption key is not taken over.
   */
  adopt(manifest: SignedOfferingManifest): void {
    const mine = this.#manifest;
    if (manifest.seller_ed25519_pk !== mine.seller_ed25519_pk || manifest.issued_at_unix < mine.issued_at_unix) return;
    if (this.isEncrypted && manifest.encryption_x25519_pk === undefined) return;
    this.#manifest = manifest;
    this.#connection = this.#connect(manifest);
  }

  get isBusy(): boolean {
    return [...this.#turns.values()].some((turn) => turn.isRunning);
  }

  // --- Turns ---------------------------------------------------------------

  /**
   * Runs one turn and pays for it. The receipt is checked before it is yielded, and a wrong one throws
   * `ReceiptError` instead of being paid. A reply that ends without a receipt throws as well, since the
   * rest of it may be missing.
   *
   * Pays what is due, raises the reserve and follows a new encryption key of the seller on its own.
   * Every other refusal is thrown as a `SellerResponseError`, before the first event.
   */
  async *infer(request: TurnRequest, options: TurnOptions = {}): AsyncGenerator<TurnEvent> {
    if (!this.isUsable) {
      throw new SellerResponseError(409, "channel_closed", "This channel can no longer be used", false, {});
    }
    this.#checkE2ee(options.requireE2ee ?? this.#options.requireE2ee ?? true);
    const { signal } = options;
    const offering = this.#manifest.offerings.find((o) => o.service_id === request.service_id);
    if (!offering) {
      throw new SellerResponseError(404, "unknown_service", `This seller does not serve ${request.service_id}`, false, {});
    }
    const pricing = offering.pricing_nusd;
    if (options.pricing && canonicalJson(options.pricing) !== canonicalJson(pricing)) throw priceChanged();
    const { approval } = options;
    if (approval && (approval.terms !== materialTerms(this.#manifest, offering) ||
        (approval.channelId !== null && approval.channelId !== this.channelIdHex))) throw priceChanged();
    const limit = approval ? approval.reviewedLockStroops + approval.maxAdditionalLockStroops
      : DEFAULT_MAX_RESERVE_STROOPS;
    if (this.#reservedStroops > limit) throw priceChanged();

    let requestId = newRequestId();
    let hasNewKey = false;
    let hasSentReserveAgain = false;
    try {
      for (let step = 1; ; step++) {
        let call: { events: AsyncGenerator<StreamEvent>; e2ee?: E2eeTurn };
        try {
          call = await this.#send({ request_id: requestId, ...request }, pricing, options, limit);
        } catch (err) {
          // Whatever the error says, the turn stays in `#turns`: it may have run, and its receipt may
          // still come. A buyer who had forgotten it could not pay it, nor anything after it.
          if (!(err instanceof SellerResponseError) || step === MAX_PAYMENT_STEPS) throw err;
          switch (err.code) {
            // These keep the request ID on purpose: should the refusal be made up, or the first copy be
            // sent once more by someone else, then the seller still runs, and bills, only one of them.
            case "voucher_required":
              await this.#payUnpaid(err, signal);
              continue;
            case "top_up_required":
              await this.#cover(readAmount(err.details.required_reserved_stroops), signal, limit);
              continue;
            case "reserve_required":
              if (!this.#opened || hasSentReserveAgain || (approval && approval.reviewedLockStroops > 0n)) throw err;
              // The seller has lost the channel, or has never opened it.
              this.#opened = false;
              hasSentReserveAgain = true;
              continue;
            case "encryption_key_rotated":
              // A fresh ID could produce a second bill. One consent covers only one request.
              if (hasNewKey || approval) throw err;
              hasNewKey = true;
              await this.#adoptNewKey(err, request.service_id, pricing);
              // Nobody signs this refusal, so the request may have been taken all the same.
              await this.#record({ requestId, stage: "interrupted" });
              this.#stopTurn(requestId);
              requestId = newRequestId();
              continue;
            default:
              throw err;
          }
        }
        yield* this.#follow(requestId, request.max_output_tokens, call.events, call.e2ee, signal);
        return;
      }
    } catch (err) {
      await this.#record({ requestId, stage: err instanceof ReceiptError ? "disputed"
        : err instanceof SellerResponseError || !this.#turns.has(requestId) ? "refused" : "interrupted" });
      this.#stopTurn(requestId);
      throw err;
    } finally {
      if (this.#turns.get(requestId)?.isRunning) await this.#record({ requestId, stage: "interrupted" });
      this.#stopTurn(requestId);
    }
  }

  #checkE2ee(requireE2ee: boolean): void {
    if (requireE2ee && !this.isEncrypted) {
      throw new E2eeError("downgraded", "This seller hasn’t provided an encryption key. Choose a seller that supports encrypted requests.");
    }
  }

  #stopTurn(requestId: string): void {
    const turn = this.#turns.get(requestId);
    if (turn) turn.isRunning = false;
  }

  async #send(
    request: CanonicalInferRequest,
    pricing: PricingNusd,
    options: TurnOptions,
    limit: bigint,
  ): Promise<{ events: AsyncGenerator<StreamEvent>; e2ee?: E2eeTurn }> {
    const { signal, approval, threadId, messageId } = options;
    const requestId = request.request_id;
    const plaintext = JSON.stringify(request);
    const bodyBytes = utf8Length(plaintext);
    const turn: PendingTurn = this.#turns.get(requestId) ?? {
      requestHashes: [],
      bodyBytes,
      serviceId: request.service_id,
      maxOutputTokens: request.max_output_tokens,
      pricing,
      ceilingNusd: maxTurnNanodollars(bodyBytes, request.max_output_tokens, pricing),
      isRunning: true,
    };
    const cap = nanodollarsToStroopsCeil(turn.ceilingNusd);
    const offered = this.#manifest.offerings.find(o => o.service_id === request.service_id);
    if (!offered || (approval && (cap > approval.maxTurnStroops ||
        approval.terms !== materialTerms(this.#manifest, offered)))) throw priceChanged();
    this.#turns.set(requestId, turn);
    // A reserve that is not open yet cannot be raised.
    try {
      if (this.#opened) await this.#cover(0n, signal, limit, !!approval);
      else if (approval && nanodollarsToStroopsCeil(this.committedNusd) > this.#reservedStroops) {
        if (this.isReserveUnconfirmed) {
          throw new ReplyError("reserve_unconfirmed", "Check the previous reserve in Activity → Channels before sending a larger request.");
        }
        throw priceChanged();
      }
    } catch (error) {
      if (!turn.requestHashes.length) this.#turns.delete(requestId);
      throw error;
    }

    const call = await this.#startEncryption(requestId);
    const body = call ? await encryptInferRequest(call.turn.keys.reqKey, call.turn.context, plaintext) : plaintext;
    const requestHash = await sha256Hex(body);
    turn.requestHashes.push(requestHash);
    const headers = await this.#sign("infer", requestId, requestHash, call?.header, {
      pricing_hash: await pricingHashHex(pricing, call?.turn.keys.hashKey),
    });
    if (!this.#opened) {
      headers[RESERVE_HEADER] = encodeHeaderJson(reserveAuthToJson(this.#options.domain, this.#reserve!));
    }
    if (this.#voucher && this.#paidSeq < this.#seq) {
      headers[VOUCHER_HEADER] = encodeHeaderJson(spendingAuthToJson(this.#options.domain, this.#voucher));
    }
    signal?.throwIfAborted();
    await this.#record({ requestId, stage: "submitted", startedAt: (this.#options.now ?? Date.now)(), serviceId: request.service_id,
      sellerPk: this.sellerPkHex, channelId: this.channelIdHex, encrypted: !!call, processors: processorLabel(offered),
      tier: serviceTier(offered, !!call),
      maxStroops: cap.toString(), lockedStroops: this.#reservedStroops.toString(),
      ...(threadId ? { threadId } : {}), ...(messageId ? { messageId } : {}) });
    signal?.throwIfAborted();
    this.#reserveSent = true;
    const events = await this.#connection.infer({
      headers,
      body,
      ...(call ? { e2ee: call.turn } : {}),
      ...(signal ? { signal } : {}),
    });
    this.#opened = true;
    return { events, ...(call ? { e2ee: call.turn } : {}) };
  }

  async *#follow(
    requestId: string,
    maxOutputTokens: number,
    events: AsyncGenerator<StreamEvent>,
    e2ee: E2eeTurn | undefined,
    signal?: AbortSignal,
  ): AsyncGenerator<TurnEvent> {
    const hasher = new ResponseHasher(e2ee?.keys.hashKey);
    const delivered: Delivered = { visible: 0, reasoning: 0 };
    const maxBytes = Math.max(MIN_REPLY_BYTES, maxOutputTokens * MAX_REPLY_BYTES_PER_TOKEN);
    const toolCalls = new Set<number>();
    let bytes = 0;
    let isDone = false;
    let received = false;
    for await (const event of events) {
      if (isDone && event.type !== "receipt" && event.type !== "error") {
        throw new ReplyError("bad_stream", "The seller kept sending data after the reply ended.");
      }
      bytes += EVENT_BYTES;
      switch (event.type) {
        case "delta":
          if (!received) {
            await this.#record({ requestId, stage: "receiving" });
            received = true;
          }
          bytes += countDelivered(event, delivered, toolCalls);
          if (bytes > maxBytes) {
            throw new ReplyError("reply_too_long", "The seller exceeded the reply limit.");
          }
          hasher.add(event);
          yield event;
          break;
        case "usage":
          if (bytes > maxBytes) {
            throw new ReplyError("reply_too_long", "The seller exceeded the reply limit.");
          }
          yield event;
          break;
        case "done":
          isDone = true;
          yield event;
          break;
        case "error":
          // Only an encrypted one is certain to be the seller's, who does not bill for such a turn.
          if (e2ee) this.#turns.delete(requestId);
          throw new ReplyError(event.error.code, event.error.message, event.error.retryable);
        case "receipt":
          if (!isDone || event.receipt.request_id !== requestId) {
            throw this.#dispute("The receipt does not belong to this reply");
          }
          await this.#accept(event.receipt, { responseHash: await hasher.digestHex(), delivered });
          await this.#payInTime();
          yield event;
          return;
      }
    }
    signal?.throwIfAborted();
    throw new ReplyError("cut_off", "The reply ended without a receipt, so it may be incomplete", true);
  }

  // --- Encryption and signatures -------------------------------------------

  #connect(manifest: SignedOfferingManifest): SellerConnection {
    return new SellerConnection(sellerBaseUrl(manifest, this.#options.directoryUrl), this.#options.fetch);
  }

  /** Makes a new key every time, also when the same request is sent again. */
  async #startEncryption(requestId: string): Promise<{ header: string; turn: E2eeTurn } | undefined> {
    const sellerKey = this.#manifest.encryption_x25519_pk;
    if (sellerKey === undefined) return undefined;
    return startE2eeCall(sellerKey, {
      channelIdHex: this.channelIdHex,
      requestId,
      sellerEd25519Pk: this.sellerPkHex,
    });
  }

  /** The buyer's signature and, for an encrypted request, the `E2EE_HEADER` that it covers. */
  async #sign(
    op: "infer" | "close",
    requestId: string,
    requestHash: string,
    e2eeHeader: string | undefined,
    extra: { pricing_hash?: string } = {},
  ): Promise<Record<string, string>> {
    const auth = await signRequestAuth(this.#options.signer, {
      op,
      channel_id: this.channelIdHex,
      request_id: requestId,
      request_hash: requestHash,
      ...extra,
      ...(e2eeHeader === undefined ? {} : { e2ee_hash: await sha256Hex(e2eeHeader) }),
      issued_at_unix: this.#nowUnix(),
    });
    return {
      [AUTH_HEADER]: encodeHeaderJson(auth),
      ...(e2eeHeader === undefined ? {} : { [E2EE_HEADER]: e2eeHeader }),
    };
  }

  #nowUnix(): number {
    return Math.floor((this.#options.now ?? Date.now)() / 1000);
  }

  /**
   * After a seller restarted with another key. Only a newer manifest with the seller's signature can
   * bring that key; what the refusal says does not count. `serviceId` and `pricing` are what the buyer
   * agreed to, and have to be in it unchanged.
   */
  async #adoptNewKey(refusal: SellerResponseError, serviceId?: string, pricing?: PricingNusd): Promise<void> {
    const old = this.#manifest;
    const fresh = await verifyManifest(await this.#options.fetchManifest(serviceId), {
      nowUnix: this.#nowUnix(),
      allowLocalEndpoints: this.#options.allowLocalEndpoints ?? false,
    });
    if (fresh.seller_ed25519_pk !== old.seller_ed25519_pk) {
      throw new E2eeError("bad_key", "The offer came from a different seller. Check your selection.");
    }
    if (fresh.encryption_x25519_pk === undefined) {
      throw new E2eeError("downgraded", "The seller no longer publishes an encryption key. Nothing was sent in plain text.");
    }
    // Someone who replays an old manifest must not bring back an old key.
    if (fresh.issued_at_unix < old.issued_at_unix || fresh.encryption_x25519_pk === old.encryption_x25519_pk) {
      throw refusal;
    }
    if (serviceId !== undefined) {
      const offering = fresh.offerings.find((o) => o.service_id === serviceId);
      const previous = old.offerings.find((o) => o.service_id === serviceId);
      if (!offering || !previous || materialTerms(fresh, offering) !== materialTerms(old, previous) ||
          canonicalJson(offering.pricing_nusd) !== canonicalJson(pricing)) {
        throw priceChanged();
      }
    }
    this.#manifest = fresh;
    this.#connection = this.#connect(fresh);
  }

  // --- Money ---------------------------------------------------------------

  #exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#money.then(run);
    this.#money = result.catch(() => {});
    return result;
  }

  #dispute(message: string): ReceiptError {
    this.#disputed = true;
    return new ReceiptError(message);
  }

  /**
   * Checks a receipt and signs for it once every earlier one is in. `reply` is left out for a turn
   * that was not read to its end: a seller also bills what it wrote after the buyer stopped reading.
   */
  #accept(receipt: SignedReceipt, reply?: ReadReply): Promise<void> {
    return this.#exclusive(async () => {
      if (!(await verifyReceipt(receipt)) || receipt.seller_ed25519_pk !== this.sellerPkHex) {
        throw this.#dispute("The receipt is not signed by this seller");
      }
      const known = this.#accepted.get(receipt.request_id);
      if (known !== undefined) {
        // Another request may have been told of this receipt before its own reply came to its end.
        if (known !== receipt.sig) throw this.#dispute("The seller billed one request twice");
        if (reply && receipt.response_hash !== reply.responseHash) {
          throw this.#dispute("The reply was changed on its way here");
        }
        if (reply) await this.#record({ requestId: receipt.request_id, stage: "checked", receipt, responseChecked: true });
        return;
      }
      const turn = this.#turns.get(receipt.request_id);
      if (!turn) throw this.#dispute("The receipt is for a request that was never sent");
      const seq = BigInt(receipt.seq);
      const problem = this.#problemWith(receipt, turn, reply);
      if (problem) throw this.#dispute(problem);
      if (seq <= this.#seq || this.#waiting.has(seq)) {
        throw this.#dispute("The receipt reused an earlier sequence number.");
      }
      this.#accepted.set(receipt.request_id, receipt.sig);
      this.#turns.delete(receipt.request_id);
      this.#waiting.set(seq, receipt);
      await this.#record({ requestId: receipt.request_id, stage: "checked", receipt, responseChecked: !!reply });

      for (let next = this.#waiting.get(this.#seq + 1n); next; next = this.#waiting.get(this.#seq + 1n)) {
        await this.#signFor(next);
        this.#waiting.delete(this.#seq);
      }
    });
  }

  #problemWith(receipt: SignedReceipt, turn: PendingTurn, reply?: ReadReply): string | null {
    const { usage } = receipt;
    if (receipt.channel_id !== this.channelIdHex) return "The receipt is for another channel";
    if (receipt.service_id !== turn.serviceId) return "The receipt is for another model";
    if (!turn.requestHashes.includes(receipt.request_hash)) return "The receipt doesn’t match the message you sent.";
    if (reply && receipt.response_hash !== reply.responseHash) return "The reply was changed on its way here";
    if (canonicalJson(receipt.pricing_nusd) !== canonicalJson(turn.pricing)) {
      return "The receipt uses different prices from the seller’s signed offer.";
    }
    if (BigInt(receipt.turn_nusd) !== turnNanodollars(usage, turn.pricing)) {
      return "The receipt's cost does not match its token counts";
    }
    if (BigInt(receipt.turn_nusd) > turn.ceilingNusd) return "The receipt exceeds the approved maximum";
    if (totalOutputTokens(usage) > turn.maxOutputTokens) return "The seller billed more output tokens than you allowed.";
    if (totalInputTokens(usage) > maxBillableInputTokens(turn.bodyBytes)) {
      return "The seller billed more input tokens than you sent.";
    }
    if (reply && billsUnseenOutput(usage, reply.delivered)) {
      return `The receipt bills ${usage.output_tokens} output tokens for a reply of ${reply.delivered.visible} bytes`;
    }
    return null;
  }

  async #signFor(receipt: SignedReceipt): Promise<void> {
    const cumulativeNusd = this.#cumulativeNusd + BigInt(receipt.turn_nusd);
    const amount = nanodollarsToStroopsCeil(cumulativeNusd);
    if (BigInt(receipt.cumulative_nusd) !== cumulativeNusd || BigInt(receipt.cumulative_amount_stroops) !== amount) {
      throw this.#dispute("The receipt's running total does not match this channel");
    }
    if (amount > this.#reservedStroops) throw this.#dispute("The bill exceeds the USDC reserved for this seller.");
    const seq = BigInt(receipt.seq);
    const voucher = await signSpendingAuth(this.#options.signer, this.#options.domain, {
      channelIdHex: this.channelIdHex,
      seq,
      cumulativeAmountStroops: amount,
      usageHashHex: await usageHashHex(receipt.usage),
      receiptHashHex: await receiptHashHex(receipt),
    });
    this.#cumulativeNusd = cumulativeNusd;
    this.#seq = seq;
    this.#voucher = voucher;
    await this.#record({ requestId: receipt.request_id, stage: "authorized" });
  }

  /** Sends the highest voucher. Sending it again is harmless. */
  async pay(signal?: AbortSignal): Promise<VoucherAck | null> {
    const voucher = this.#voucher;
    if (!voucher) return null;
    const ack = await this.#connection.sendVoucher({ voucher: spendingAuthToJson(this.#options.domain, voucher) }, signal);
    if (voucher.seq > this.#paidSeq) this.#paidSeq = voucher.seq;
    return ack;
  }

  /** The reply is complete by now, so a voucher that gets lost must not spoil it. The next request brings it. */
  async #payInTime(): Promise<void> {
    await this.pay(AbortSignal.timeout(PAYMENT_TIMEOUT_MS)).catch(() => {});
  }

  /** Pays the receipts that a refusal lists, such as those of replies that were stopped. */
  async #payUnpaid(refusal: SellerResponseError, signal?: AbortSignal): Promise<void> {
    // Left out if they are for encrypted requests, and this was a plain one.
    if (refusal.details.receipts === undefined) throw refusal;
    for (const receipt of readArray(refusal.details.receipts, "receipts", 1_000)) {
      await this.#accept(readReceipt(receipt));
    }
    await this.pay(signal);
  }

  /** Raises the reserve if it does not cover the turns that are running, or what the seller asks for. */
  #cover(askedStroops: bigint, signal?: AbortSignal, approvedLimit = DEFAULT_MAX_RESERVE_STROOPS, includePending = false): Promise<void> {
    return this.#exclusive(async () => {
      const running = [...this.#turns.values()].filter((turn) => turn.isRunning);
      const held = includePending ? this.committedNusd : running.reduce((sum, turn) => sum + turn.ceilingNusd, this.#cumulativeNusd);
      const needed = max(nanodollarsToStroopsCeil(held), askedStroops);
      if (needed <= this.#reservedStroops) return;
      const { funding, maxReserveStroops = DEFAULT_MAX_RESERVE_STROOPS } = this.#options;
      const [ledger, available] = await Promise.all([funding.latestLedger(), funding.availableStroops()]);
      if (approvedLimit < maxReserveStroops && needed > approvedLimit) throw priceChanged();
      const limit = min(approvedLimit, min(maxReserveStroops, this.#reservedStroops + available));
      if (needed > limit) {
        throw new InsufficientFundsError(
          limit === maxReserveStroops
            ? "This request exceeds the amount one seller can reserve. Shorten it or lower the output limit."
            : "You need more USDC for this request. Add funds in Wallet.",
          needed - this.#reservedStroops,
          max(limit - this.#reservedStroops, 0n),
        );
      }
      // Twice as much, so that a long chat needs only a few of these transactions.
      await this.#topUp(min(max(needed, 2n * this.#reservedStroops), limit), ledger + DEADLINE_AHEAD_LEDGERS, signal);
    });
  }

  /** Lets the seller lock more of the deposit, `newReservedStroops` in total. */
  topUp(newReservedStroops: bigint, deadlineLedger: number, signal?: AbortSignal): Promise<VoucherAck> {
    return this.#exclusive(() => this.#topUp(newReservedStroops, deadlineLedger, signal));
  }

  async #topUp(newReservedStroops: bigint, deadlineLedger: number, signal?: AbortSignal): Promise<VoucherAck> {
    const { signer, domain } = this.#options;
    const topUp = await signTopUpAuth(signer, domain, {
      channelIdHex: this.channelIdHex,
      newReservedStroops,
      deadlineLedger,
      seller: this.#manifest.seller_address,
    });
    const ack = await this.#connection.sendVoucher({ topup: topUpAuthToJson(domain, topUp) }, signal);
    this.#reservedStroops = newReservedStroops;
    return ack;
  }

  // --- Close ---------------------------------------------------------------

  /**
   * Asks the seller to settle on the ledger now, which returns the rest of the reserve. Null if the
   * seller never heard of this channel, or has said before that it is closed. The request is signed; a
   * refusal comes encrypted, because it may list unpaid receipts, and those are checked and paid first.
   *
   * The answer is not signed. Only the ledger can tell whether the reserve is really free.
   */
  async close(signal?: AbortSignal): Promise<CloseAck | null> {
    if (!this.mayBeOpen) return null;
    const body = JSON.stringify({ channel_id: this.channelIdHex });
    const requestHash = await sha256Hex(body);
    if (this.#paidSeq < this.#seq) await this.pay(signal);
    let hasNewKey = false;
    for (let step = 1; ; step++) {
      const requestId = newRequestId();
      const call = await this.#startEncryption(requestId);
      try {
        const ack = await this.#connection.close({
          headers: await this.#sign("close", requestId, requestHash, call?.header),
          body,
          ...(call ? { e2ee: call.turn } : {}),
          ...(signal ? { signal } : {}),
        });
        if (ack.channelIdHex !== this.channelIdHex) {
          throw new ReplyError("wrong_channel", "The seller confirmed the close of another channel");
        }
        this.#closed = true;
        return ack;
      } catch (err) {
        if (!(err instanceof SellerResponseError) || step === MAX_CLOSE_STEPS) throw err;
        if (err.code === "voucher_required") await this.#payUnpaid(err, signal);
        // A stopped reply goes on for a moment, until the seller has counted it.
        else if (err.code === "turns_in_flight") await sleep(250 * 2 ** step, signal);
        else if (err.code === "encryption_key_rotated" && !hasNewKey) {
          hasNewKey = true;
          await this.#adoptNewKey(err);
        } else throw err;
      }
    }
  }
}

function countDelivered(event: DeltaEvent, delivered: Delivered, toolCalls: Set<number>): number {
  if ("text" in event) {
    const size = utf8Length(event.text);
    delivered.visible += size;
    return size;
  }
  if ("reasoning" in event) {
    const size = utf8Length(event.reasoning);
    delivered.reasoning += size;
    return size;
  }
  if ("reasoning_signature" in event) return event.reasoning_signature.length;
  const { index, id = "", name = "", arguments: args = "" } = event.tool_call;
  const size = utf8Length(name) + utf8Length(args);
  delivered.visible += size + (toolCalls.has(index) ? 0 : TOOL_CALL_WRAPPER_BYTES);
  toolCalls.add(index);
  return size + id.length;
}

/**
 * Whether a bill has more output than the reply had bytes. Reasoning may be hidden, so it has a
 * count of its own. Some sellers leave that at zero and count the reasoning they sent as output.
 */
function billsUnseenOutput(usage: Usage, delivered: Delivered): boolean {
  const visible = delivered.visible + UNSEEN_TOKEN_ALLOWANCE;
  return usage.output_tokens > visible && totalOutputTokens(usage) > visible + delivered.reasoning;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal!.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
}
