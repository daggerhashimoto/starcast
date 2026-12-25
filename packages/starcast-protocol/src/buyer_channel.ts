/**
 * The buyer's side of one channel: opens it with a ReserveAuth, signs each request, checks each
 * receipt against its own numbers, and pays only what adds up.
 */

import { randomBytes } from "node:crypto";
import { bytesToHex, canonicalJson, sha256Hex } from "./bytes.js";
import {
  E2EE_HEADER,
  E2eeResponseDecryptor,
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
import { type InferRequest, type SellerConnection, SellerResponseError } from "./seller_connection.js";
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
    /** `encryption_x25519_pk` of the seller's signed manifest. With it, every request is encrypted. */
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
  ): InferRequest {
    const plaintextBody = JSON.stringify(request);
    const encrypted =
      encryptionPkHex === undefined
        ? undefined
        : this.#encrypt(request.request_id, plaintextBody, encryptionPkHex);
    const body = encrypted?.body ?? plaintextBody;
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
    const headers: Record<string, string> = {
      [AUTH_HEADER]: this.#authHeader("infer", request.request_id, requestHash, pricing),
      ...encrypted?.headers,
    };
    if (!this.#opened) {
      headers[RESERVE_HEADER] = encodeHeaderJson(reserveAuthToJson(this.#options.domain, this.#reserve));
    }
    return { headers, body, ...(encrypted ? { e2ee: encrypted.e2ee } : {}) };
  }

  /** Uses a new key every time, also when the same request is sent again. */
  #encrypt(requestId: string, plaintextBody: string, sellerPkHex: string): Required<Omit<InferRequest, "signal">> {
    const { channelIdHex } = this;
    const ephemeral = generateX25519KeyPair();
    const { reqKey, resKey } = deriveE2eeKeys({
      sharedSecret: ephemeral.deriveSharedSecret(sellerPkHex),
      buyerPkHex: ephemeral.publicKeyHex,
      sellerPkHex,
      channelIdHex,
      requestId,
    });
    const context = { channelIdHex, requestId, sellerEd25519Pk: this.#options.seller.ed25519PkHex };
    return {
      headers: { [E2EE_HEADER]: encodeE2eeHeader(ephemeral.publicKeyHex, sellerPkHex) },
      body: encryptInferRequest(reqKey, context, plaintextBody),
      e2ee: new E2eeResponseDecryptor(resKey, context),
    };
  }

  /**
   * Runs one turn and pays for it. `signal` covers all of it, payment included. The generator checks
   * the receipt before it yields it, and throws `ReceiptError` instead of paying a wrong one.
   *
   * After `encryption_key_rotated`, get the seller's new manifest and pass its key as
   * `encryptionPkHex`. Without it the key in the options is used.
   */
  async infer(
    connection: SellerConnection,
    request: CanonicalInferRequest,
    pricing: PricingNusd,
    signal?: AbortSignal,
    encryptionPkHex?: string,
  ): Promise<AsyncGenerator<StreamEvent>> {
    const send = () => {
      const prepared = this.prepareInfer(request, pricing, encryptionPkHex);
      return connection.infer(signal ? { ...prepared, signal } : prepared);
    };
    let events: AsyncGenerator<StreamEvent>;
    try {
      events = await send();
    } catch (err) {
      if (!(err instanceof SellerResponseError)) throw err;
      // After a 5xx or a broken connection the turn may have run, and its receipt may still come.
      if (err.status < 500) this.#turns.delete(request.request_id);
      if (err.code !== "voucher_required") throw err;
      for (const receipt of readArray(err.details.receipts, "receipts", 1_000)) {
        this.acceptReceipt(readReceipt(receipt));
      }
      await this.pay(connection, signal);
      events = await send();
    }
    this.#opened = true;
    return this.#follow(connection, request.request_id, events, signal);
  }

  async *#follow(
    connection: SellerConnection,
    requestId: string,
    events: AsyncGenerator<StreamEvent>,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    const hasher = new ResponseHasher();
    for await (const event of events) {
      if (event.type === "delta") hasher.add(event);
      if (event.type === "error") this.#turns.delete(requestId);
      if (event.type === "receipt") {
        if (event.receipt.request_id !== requestId) {
          throw new ReceiptError("The receipt is for another request");
        }
        this.acceptReceipt(event.receipt, hasher.digestHex());
        await this.pay(connection, signal);
      }
      yield event;
    }
  }

  /**
   * Checks a receipt and signs for it once every earlier one is in. `responseHash` is left out for
   * a turn the buyer did not read to its end.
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

  #checkReceipt(receipt: SignedReceipt, turn: PendingTurn, responseHash: string | undefined): void {
    const { usage } = receipt;
    const refuse = (message: string): never => {
      throw new ReceiptError(message);
    };
    if (receipt.seller_ed25519_pk !== this.#options.seller.ed25519PkHex || !verifyReceipt(receipt)) {
      refuse("The receipt is not signed by this seller");
    }
    if (receipt.channel_id !== this.channelIdHex) refuse("The receipt is for another channel");
    if (receipt.service_id !== turn.serviceId) refuse("The receipt is for another model");
    if (!turn.requestHashes.includes(receipt.request_hash)) {
      refuse("The receipt is for another request body");
    }
    if (responseHash !== undefined && receipt.response_hash !== responseHash) {
      refuse("The reply was changed on its way here");
    }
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

  /** Asks the seller to settle now instead of when the channel has been idle for a while. */
  close(connection: SellerConnection, signal?: AbortSignal): Promise<CloseAck> {
    const body = JSON.stringify({ channel_id: this.channelIdHex });
    const requestId = randomBytes(12).toString("hex");
    return connection.close({
      headers: { [AUTH_HEADER]: this.#authHeader("close", requestId, sha256Hex(body)) },
      body,
      ...(signal ? { signal } : {}),
    });
  }

  #authHeader(
    op: "infer" | "close",
    requestId: string,
    requestHash: string,
    pricing?: PricingNusd,
  ): string {
    return encodeHeaderJson(
      signRequestAuth(this.#options.signer, {
        op,
        channel_id: this.channelIdHex,
        request_id: requestId,
        request_hash: requestHash,
        ...(pricing ? { pricing_hash: pricingHashHex(pricing) } : {}),
        issued_at_unix: Math.floor((this.#options.now ?? Date.now)() / 1000),
      }),
    );
  }
}
