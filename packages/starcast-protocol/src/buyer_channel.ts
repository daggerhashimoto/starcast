/**
 * The buyer's side of one channel: opens it with a ReserveAuth, signs each request, checks each
 * receipt against its own numbers, and pays only what adds up.
 */

import { randomBytes } from "node:crypto";
import { bytesToHex, canonicalJson, sha256Hex } from "./bytes.js";
import {
  E2EE_HEADER,
  type E2eeTurn,
  deriveE2eeKeys,
  encodeE2eeHeader,
  encryptInferRequest,
  generateX25519KeyPair,
} from "./e2ee.js";
import type { Ed25519Signer } from "./keys.js";
import {
  AUTH_HEADER,
  type CanonicalInferRequest,
  type CloseAck,
  RESERVE_HEADER,
  ResponseHasher,
  type StreamEvent,
  type VoucherAck,
  encodeHeaderJson,
  pricingHashHex,
  signRequestAuth,
} from "./messages.js";
import {
  type PricingNusd,
  maxBillableInputTokens,
  nanodollarsToStroopsCeil,
  totalInputTokens,
  totalOutputTokens,
  turnNanodollars,
} from "./metering.js";
import { type SignedReceipt, readReceipt, receiptHashHex, usageHashHex, verifyReceipt } from "./receipt.js";
import { type BuyerRequest, type SellerConnection, SellerResponseError } from "./seller_connection.js";
import { readArray } from "./validate.js";
import {
  CHANNEL_SALT_LEN,
  type SignedReserveAuth,
  type SignedSpendingAuth,
  type WireDomain,
  computeChannelId,
  reserveAuthToJson,
  signReserveAuth,
  signSpendingAuth,
  signTopUpAuth,
  spendingAuthToJson,
  topUpAuthToJson,
} from "./wire.js";

/** The seller's bill does not match what the buyer saw. No voucher is signed for it. */
export class ReceiptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReceiptError";
  }
}

export interface BuyerChannelOptions {
  signer: Ed25519Signer;
  /** The buyer's address in `starcast-deposits`. */
  buyer: string;
  seller: {
    address: string;
    ed25519PkHex: string;
    /**
     * `encryption_x25519_pk` of the seller's signed manifest. With it, every request is encrypted, and
     * so is what the seller refuses it for.
     */
    encryptionX25519PkHex?: string;
  };
  domain: WireDomain;
  maxAmountStroops: bigint;
  /** The seller must open the channel by this ledger. */
  deadlineLedger: number;
  sessionTtlLedgers: number;
  reserveNonce: bigint;
  now?: () => number;
}

interface PendingTurn {
  /** Hash of the request as it is before encryption. */
  plaintextHash: string;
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
}

export class BuyerChannel {
  readonly channelIdHex: string;
  readonly #options: BuyerChannelOptions;
  readonly #reserve: SignedReserveAuth;
  readonly #turns = new Map<string, PendingTurn>();
  /** Checked receipts that wait for an earlier one, by sequence number. */
  readonly #waiting = new Map<bigint, SignedReceipt>();
  #opened = false;
  #reservedStroops: bigint;
  #cumulativeNusd = 0n;
  #seq = 0n;
  #voucher: SignedSpendingAuth | null = null;

  constructor(options: BuyerChannelOptions) {
    this.#options = options;
    const salt = randomBytes(CHANNEL_SALT_LEN);
    this.channelIdHex = computeChannelId(options.signer.publicKeyHex, options.seller.address, salt);
    this.#reservedStroops = options.maxAmountStroops;
    this.#reserve = signReserveAuth(options.signer, options.domain, {
      buyer: options.buyer,
      seller: options.seller.address,
      channelIdHex: this.channelIdHex,
      channelSaltHex: bytesToHex(salt),
      maxAmountStroops: options.maxAmountStroops,
      deadlineLedger: options.deadlineLedger,
      sessionTtlLedgers: options.sessionTtlLedgers,
      reserveNonce: options.reserveNonce,
    });
  }

  get cumulativeNusd(): bigint {
    return this.#cumulativeNusd;
  }

  get reservedStroops(): bigint {
    return this.#reservedStroops;
  }

  /** The highest voucher signed so far. It pays every receipt up to its `seq`. */
  get voucher(): SignedSpendingAuth | null {
    return this.#voucher;
  }

  /** `encryptionPkHex` takes the place of the seller's key in the options, which a restart changes. */
  prepareInfer(
    request: CanonicalInferRequest,
    pricing: PricingNusd,
    encryptionPkHex = this.#options.seller.encryptionX25519PkHex,
  ): BuyerRequest {
    const plaintextBody = JSON.stringify(request);
    const encryption = this.#startEncryption(request.request_id, encryptionPkHex);
    const e2ee = encryption?.e2ee;
    const body = e2ee ? encryptInferRequest(e2ee.keys.reqKey, e2ee.context, plaintextBody) : plaintextBody;
    const requestHash = sha256Hex(body);
    const plaintextHash = sha256Hex(plaintextBody);
    const earlier = this.#turns.get(request.request_id);
    this.#turns.set(request.request_id, {
      plaintextHash,
      requestHashes: [
        ...(earlier?.plaintextHash === plaintextHash ? earlier.requestHashes : []),
        requestHash,
      ],
      bodyBytes: Buffer.byteLength(plaintextBody, "utf8"),
      serviceId: request.service_id,
      maxOutputTokens: request.max_output_tokens,
      pricing,
    });
    const pricingHash = pricingHashHex(pricing, e2ee?.keys.hashKey);
    const headers = this.#signedHeaders("infer", request.request_id, requestHash, encryption?.header, pricingHash);
    if (!this.#opened) {
      headers[RESERVE_HEADER] = encodeHeaderJson(reserveAuthToJson(this.#options.domain, this.#reserve));
    }
    return { headers, body, ...(e2ee ? { e2ee } : {}) };
  }

  /** Makes a new key every time, also when the same request is sent again. */
  #startEncryption(
    requestId: string,
    sellerPkHex: string | undefined,
  ): { header: string; e2ee: E2eeTurn } | undefined {
    if (sellerPkHex === undefined) return undefined;
    const { channelIdHex } = this;
    const ephemeral = generateX25519KeyPair();
    const keys = deriveE2eeKeys({
      sharedSecret: ephemeral.deriveSharedSecret(sellerPkHex),
      buyerPkHex: ephemeral.publicKeyHex,
      sellerPkHex,
      channelIdHex,
      requestId,
    });
    return {
      header: encodeE2eeHeader(ephemeral.publicKeyHex, sellerPkHex),
      e2ee: { keys, context: { channelIdHex, requestId, sellerEd25519Pk: this.#options.seller.ed25519PkHex } },
    };
  }

  /**
   * Runs one turn and pays for it. `signal` covers all of it, payment included. The generator checks
   * the receipt before it yields it, and throws `ReceiptError` instead of paying a wrong one. It also
   * throws if the reply ends without a receipt or an error, since the rest of it may be missing.
   *
   * After `encryption_key_rotated`, get the seller's new manifest and pass its key as
   * `encryptionPkHex`. Without it the key in the options is used. Nobody signs that refusal, so the
   * seller may have taken the request all the same: ask again with a new `request_id`.
   */
  async infer(
    connection: SellerConnection,
    request: CanonicalInferRequest,
    pricing: PricingNusd,
    signal?: AbortSignal,
    encryptionPkHex?: string,
  ): Promise<AsyncGenerator<StreamEvent>> {
    const send = async () => {
      const prepared = this.prepareInfer(request, pricing, encryptionPkHex);
      const events = await connection.infer(signal ? { ...prepared, signal } : prepared);
      this.#opened = true;
      const sent = { requestId: request.request_id, requestHash: sha256Hex(prepared.body) };
      return this.#follow(connection, sent, events, prepared.e2ee?.keys.hashKey, signal);
    };
    try {
      return await send();
    } catch (err) {
      // Whatever the error says, the turn stays in `#turns`: it may have run, and its receipt may still
      // come. A buyer who had forgotten it could not pay it, nor anything after it.
      if (!(err instanceof SellerResponseError) || err.code !== "voucher_required") throw err;
      // Left out if they are for encrypted requests, and this was a plain one.
      if (err.details.receipts === undefined) throw err;
      for (const receipt of readArray(err.details.receipts, "receipts", 1_000)) {
        this.acceptReceipt(readReceipt(receipt));
      }
      await this.pay(connection, signal);
      // With the same ID on purpose: should the refusal be made up, or the first copy be sent once more
      // by someone else, then the seller still runs, and bills, only one of them.
      return send();
    }
  }

  async *#follow(
    connection: SellerConnection,
    { requestId, requestHash }: { requestId: string; requestHash: string },
    events: AsyncGenerator<StreamEvent>,
    hashKey?: Uint8Array,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    const hasher = new ResponseHasher(hashKey);
    let isComplete = false;
    for await (const event of events) {
      if (event.type === "delta") hasher.add(event);
      if (event.type === "error") {
        isComplete = true;
        // Only an encrypted one is certain to be the seller's, who does not bill for such a turn.
        if (hashKey) this.#turns.delete(requestId);
      }
      if (event.type === "receipt") {
        isComplete = true;
        if (event.receipt.request_id !== requestId) {
          throw new ReceiptError("The receipt is for another request");
        }
        const responseHash = hasher.digestHex();
        // Here, because `acceptReceipt` passes over a receipt whose number was signed for before.
        this.#checkReply(event.receipt, [requestHash], responseHash);
        this.acceptReceipt(event.receipt, responseHash);
        await this.pay(connection, signal);
      }
      yield event;
    }
    if (!isComplete) throw new Error("The reply ended before a receipt arrived");
  }

  /**
   * Checks a receipt and signs for it once every earlier one is in. `responseHash` is left out for
   * a turn the buyer did not read to its end. One whose number was signed for before, or that waits
   * already, is passed over without a check: that this returns says nothing about the reply.
   */
  acceptReceipt(receipt: SignedReceipt, responseHash?: string): void {
    const seq = BigInt(receipt.seq);
    if (seq <= this.#seq || this.#waiting.has(seq)) return;
    const turn = this.#turns.get(receipt.request_id);
    if (!turn) throw new ReceiptError("The receipt is for a request that was never sent");
    this.#checkReceipt(receipt, turn, responseHash);
    this.#turns.delete(receipt.request_id);
    this.#waiting.set(seq, receipt);

    for (let next = this.#waiting.get(this.#seq + 1n); next; next = this.#waiting.get(this.#seq + 1n)) {
      this.#sign(next);
      this.#waiting.delete(this.#seq);
    }
  }

  /** Checks that the seller signed for one of these request bodies, and for this reply. */
  #checkReply(receipt: SignedReceipt, requestHashes: string[], responseHash: string | undefined): void {
    if (receipt.seller_ed25519_pk !== this.#options.seller.ed25519PkHex || !verifyReceipt(receipt)) {
      throw new ReceiptError("The receipt is not signed by this seller");
    }
    if (receipt.channel_id !== this.channelIdHex) throw new ReceiptError("The receipt is for another channel");
    if (!requestHashes.includes(receipt.request_hash)) {
      throw new ReceiptError("The receipt is for another request body");
    }
    if (responseHash !== undefined && receipt.response_hash !== responseHash) {
      throw new ReceiptError("The reply was changed on its way here");
    }
  }

  #checkReceipt(receipt: SignedReceipt, turn: PendingTurn, responseHash: string | undefined): void {
    this.#checkReply(receipt, turn.requestHashes, responseHash);
    const { usage } = receipt;
    const refuse = (message: string): never => {
      throw new ReceiptError(message);
    };
    if (receipt.service_id !== turn.serviceId) refuse("The receipt is for another model");
    if (canonicalJson(receipt.pricing_nusd) !== canonicalJson(turn.pricing)) {
      refuse("The receipt uses other prices than the seller's manifest");
    }
    if (BigInt(receipt.turn_nusd) !== turnNanodollars(usage, turn.pricing)) {
      refuse("The receipt's cost does not match its token counts");
    }
    if (totalOutputTokens(usage) > turn.maxOutputTokens) {
      refuse("The receipt bills more output than was asked for");
    }
    if (totalInputTokens(usage) > maxBillableInputTokens(turn.bodyBytes)) {
      refuse("The receipt bills more input than was sent");
    }
  }

  #sign(receipt: SignedReceipt): void {
    const cumulativeNusd = this.#cumulativeNusd + BigInt(receipt.turn_nusd);
    const amount = nanodollarsToStroopsCeil(cumulativeNusd);
    if (
      BigInt(receipt.cumulative_nusd) !== cumulativeNusd ||
      BigInt(receipt.cumulative_amount_stroops) !== amount
    ) {
      throw new ReceiptError("The receipt's running total does not match this channel");
    }
    if (amount > this.#reservedStroops) {
      throw new ReceiptError("The receipt is above the channel's reserve");
    }
    this.#cumulativeNusd = cumulativeNusd;
    this.#seq = BigInt(receipt.seq);
    this.#voucher = signSpendingAuth(this.#options.signer, this.#options.domain, {
      channelIdHex: this.channelIdHex,
      seq: this.#seq,
      cumulativeAmountStroops: amount,
      usageHashHex: usageHashHex(receipt.usage),
      receiptHashHex: receiptHashHex(receipt),
    });
  }

  /** Sends the highest voucher. Sending it again is harmless. */
  async pay(connection: SellerConnection, signal?: AbortSignal): Promise<VoucherAck | null> {
    if (!this.#voucher) return null;
    const voucher = spendingAuthToJson(this.#options.domain, this.#voucher);
    return connection.sendVoucher({ voucher }, signal);
  }

  async topUp(
    connection: SellerConnection,
    newReservedStroops: bigint,
    deadlineLedger: number,
    signal?: AbortSignal,
  ): Promise<VoucherAck> {
    const topUp = signTopUpAuth(this.#options.signer, this.#options.domain, {
      channelIdHex: this.channelIdHex,
      newReservedStroops,
      deadlineLedger,
      seller: this.#options.seller.address,
    });
    const ack = await connection.sendVoucher(
      { topup: topUpAuthToJson(this.#options.domain, topUp) },
      signal,
    );
    this.#reservedStroops = newReservedStroops;
    return ack;
  }

  /**
   * Asks the seller to settle now instead of when the channel has been idle for a while. The body is
   * not encrypted, but a refusal is, because it may list unpaid receipts. `encryptionPkHex` is the same
   * as for `infer`.
   */
  async close(
    connection: SellerConnection,
    signal?: AbortSignal,
    encryptionPkHex = this.#options.seller.encryptionX25519PkHex,
  ): Promise<CloseAck> {
    const body = JSON.stringify({ channel_id: this.channelIdHex });
    const requestId = randomBytes(12).toString("hex");
    const encryption = this.#startEncryption(requestId, encryptionPkHex);
    return connection.close({
      headers: this.#signedHeaders("close", requestId, sha256Hex(body), encryption?.header),
      body,
      ...(encryption ? { e2ee: encryption.e2ee } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  /** The buyer's signature and, for an encrypted request, the `E2EE_HEADER` that it covers. */
  #signedHeaders(
    op: "infer" | "close",
    requestId: string,
    requestHash: string,
    e2eeHeader: string | undefined,
    pricingHash?: string,
  ): Record<string, string> {
    const auth = signRequestAuth(this.#options.signer, {
      op,
      channel_id: this.channelIdHex,
      request_id: requestId,
      request_hash: requestHash,
      ...(pricingHash === undefined ? {} : { pricing_hash: pricingHash }),
      ...(e2eeHeader === undefined ? {} : { e2ee_hash: sha256Hex(e2eeHeader) }),
      issued_at_unix: Math.floor((this.#options.now ?? Date.now)() / 1000),
    });
    return {
      [AUTH_HEADER]: encodeHeaderJson(auth),
      ...(e2eeHeader === undefined ? {} : { [E2EE_HEADER]: e2eeHeader }),
    };
  }
}
