/** Sellers and a directory for tests. They keep to the frozen v2 protocol and check every signature. */

import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { BuyerChannels, type BuyerChannelsOptions, hashHex } from "../v2_channel.js";
import {
  E2EE_HEADER,
  E2eeError,
  type E2eeKeys,
  type E2eeRequestHeader,
  E2eeResponseEncryptor,
  type E2eeTurnId,
  type X25519KeyPair,
  decryptInferRequest,
  deriveE2eeKeys,
  deriveSharedSecret,
  encryptErrorDetails,
  generateX25519KeyPair,
} from "../v2_e2ee.js";
import {
  AUTH_HEADER,
  type CanonicalInferRequest,
  type DeltaEvent,
  type FinishReason,
  type OfferingSpec,
  type ResponseReceipt,
  ResponseHasher,
  type SignedOfferingManifest,
  type SignedReceipt,
  type SignedRequestAuth,
  decodeHeaderJson,
  pricingHashHex,
  readRequestAuth,
  receiptHashHex,
  signManifest,
  signReceipt,
  tunnelIdFor,
  verifyRequestAuth,
} from "../v2_protocol.js";
import {
  DirectoryDiscoveryAdapter,
  RouteError,
  type RouteRequest,
  type RoutedReply,
  V2Router,
  type V2RouterOptions,
} from "../v2_router.js";
import {
  InMemoryV2Ledger,
  InMemoryV2SettlementAdapter,
  SettlementError,
} from "../v2_settlement.js";
import {
  Ed25519Signer,
  type PricingNusd,
  type ReserveAuthJson,
  type SignedReserveAuth,
  type SignedSpendingAuth,
  type SpendingAuthJson,
  type TopUpAuthJson,
  type Usage,
  ZERO_USAGE,
  canonicalHashHex,
  computeChannelId,
  createWireDomain,
  fromHex,
  nanodollarsToStroopsCeil,
  reserveAuthFromJson,
  spendingAuthFromJson,
  topUpAuthFromJson,
  turnCeilingNanodollars,
  turnNanodollars,
  verifySpendingAuth,
} from "../v2_wire.js";

export const PRICING: PricingNusd = {
  input: 200,
  cache_read: 20,
  cache_write: 250,
  output: 1_000,
  long_context_threshold: 0,
};

/** What a mock seller does with one request. */
export interface Script {
  deltas?: DeltaEvent[];
  usage?: Partial<Usage>;
  finish?: FinishReason;
  /** Refuses the request. */
  refuse?: { status: number; code: string; details?: Record<string, unknown> };
  /** Ends the reply with an error event after this many deltas. */
  errorAfter?: number;
  /** Drops the connection after this many deltas. */
  dropAfter?: number;
  /** Changes a delta on the wire but not in the signed hash. */
  tamper?: (delta: DeltaEvent) => DeltaEvent;
  /** Changes the bill before it is signed. */
  bill?: (receipt: ResponseReceipt) => ResponseReceipt;
  /** Changes the signed bill on the wire, as someone between seller and buyer could. */
  forge?: (receipt: SignedReceipt) => SignedReceipt;
  /** Waits before the first delta, or before number `holdBefore`. A client that leaves then is billed for `usage`. */
  hold?: Promise<void>;
  holdBefore?: number;
  /** Sends a comment this often during `hold`. */
  keepAliveMs?: number;
  /** Ends the reply after `done`, as if the bill was lost on its way. */
  loseReceipt?: boolean;
  /** Waits before each delta. */
  pauseMs?: number;
  /** Splits the stream into pieces of this many bytes. */
  chunkBytes?: number;
}

interface SellerChannel {
  buyerPk: string;
  reserved: bigint;
  cumulativeNusd: bigint;
  receipts: SignedReceipt[];
  /** Numbers of the receipts for encrypted turns. No plaintext answer may hold one of them. */
  encryptedSeqs: Set<string>;
  voucher: SignedSpendingAuth | null;
  requestIds: Set<string>;
  /** A top-up is on its way to the ledger. Until it is there, the seller takes no other one. */
  isToppingUp: boolean;
}

class Refusal extends Error {
  /** Set once the seller has keys for the call. The details then go out encrypted. */
  secret: Secret | null = null;

  constructor(
    readonly status: number,
    readonly code: string,
    readonly details: Record<string, unknown> = {},
    message = `Refused: ${code}`,
  ) {
    super(message);
  }

  toBody(): object {
    const { code, message, status, details, secret } = this;
    const error = { code, message, retryable: status === 429 || status >= 500 };
    if (!secret) return { error: { ...error, ...details } };
    // Like the seller node: what goes out in the clear says no more than the code.
    const all = { ...details, message: `${message}, says the seller` };
    return { error: { ...error, e2ee: encryptErrorDetails(all, secret.keys.errKey, secret.turn, code) } };
  }
}

/** What a seller derived for one encrypted call. */
interface Secret {
  keys: E2eeKeys;
  turn: E2eeTurnId;
}

/** What a mock seller names in its refusals, and what no manifest holds. */
export const UNSIGNED_KEY = generateX25519KeyPair();

export const say = (...texts: string[]): DeltaEvent[] => texts.map((text) => ({ type: "delta", text }));

export const REQUEST: RouteRequest = {
  model: "qwen3-32b",
  prompt: { messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }] },
  maxOutputTokens: 100,
};

export async function read(reply: RoutedReply): Promise<string> {
  let text = "";
  for await (const event of reply.events) {
    if (event.type === "delta" && "text" in event) text += event.text;
  }
  return text;
}

export const failsWith = (code: string, status?: number) => (err: unknown) => {
  assert.ok(err instanceof RouteError, String(err));
  assert.equal(err.code, code, err.message);
  if (status !== undefined) assert.equal(err.status, status);
  return true;
};

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits until something holds, for work that goes on after a reply has ended. */
export async function until(holds: () => boolean, what: string): Promise<void> {
  for (let waited = 0; waited < 15_000; waited += 5) {
    if (holds()) return;
    await sleep(5);
  }
  assert.fail(`Timed out waiting until ${what}`);
}

async function listen(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

async function readText(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export interface SellerOptions {
  offering?: Partial<OfferingSpec>;
  mode?: "tunnel" | "direct";
  quality?: number | null;
  ttftMs?: number | null;
  tokensPerSec?: number | null;
  minReserve?: bigint;
  /** What the ledger takes for a top-up, before it is through. */
  topUpTakes?: () => Promise<void>;
  /** Acknowledges each close, but never sends it to the ledger. */
  fakesClose?: boolean;
  /** Signs an encryption key into its manifest and takes encrypted requests. */
  e2ee?: boolean;
  /** Answers one request. `n` counts from 1. */
  script?: (request: CanonicalInferRequest, n: number) => Script;
}

export class MockSeller {
  readonly signer = Ed25519Signer.random();
  readonly channels = new Map<string, SellerChannel>();
  /** Bodies of all accepted requests, decrypted. */
  readonly requests: CanonicalInferRequest[] = [];
  /** What came with each encrypted request that was signed along with it, accepted or not. */
  readonly e2eeHeaders: E2eeRequestHeader[] = [];
  /** The same for each close. */
  readonly closeHeaders: E2eeRequestHeader[] = [];
  readonly receipts: SignedReceipt[] = [];
  /** Every call that came in, as "infer 200" or "voucher 402 voucher_rejected". */
  readonly calls: string[] = [];
  readonly topUps: bigint[] = [];
  /** Each reserve that a buyer signed for this seller, by channel, whether it was used or not. */
  readonly reserves = new Map<string, SignedReserveAuth>();
  script: (request: CanonicalInferRequest, n: number) => Script;
  offering: OfferingSpec;
  /** Null if the seller only takes plaintext. */
  encryption: X25519KeyPair | null;
  url = "";
  close: () => Promise<void> = async () => {};
  readonly #ledger: InMemoryV2SettlementAdapter;
  #inferCount = 0;

  constructor(
    ledger: InMemoryV2Ledger,
    readonly options: SellerOptions = {},
  ) {
    this.#ledger = new InMemoryV2SettlementAdapter(ledger, this.signer);
    this.script = options.script ?? (() => ({ deltas: say("Hello", " there") }));
    this.encryption = options.e2ee ? generateX25519KeyPair() : null;
    this.offering = {
      service_id: "qwen3-32b",
      aliases: ["qwen"],
      protocols: ["openai-chat"],
      modality: "text",
      verification_tier: "community",
      context_length: 131_072,
      max_output_tokens: 8_192,
      pricing_nusd: PRICING,
      tee_attestation_url: null,
      ...options.offering,
    };
  }

  get id(): string {
    return this.signer.publicKeyHex;
  }

  get offeredStroops(): bigint {
    let offered = 0n;
    for (const { maxAmountStroops } of this.reserves.values()) offered += maxAmountStroops;
    return offered;
  }

  get paidStroops(): bigint {
    let paid = 0n;
    for (const { voucher } of this.channels.values()) paid += voucher?.cumulativeAmountStroops ?? 0n;
    return paid;
  }

  manifest(changes: Partial<SignedOfferingManifest> = {}): SignedOfferingManifest {
    const direct = this.options.mode === "direct";
    return signManifest(this.signer, {
      manifest_version: 2,
      seller_address: this.signer.stellarAddress,
      seller_ed25519_pk: this.id,
      settlement_chains: ["stellar-testnet"],
      endpoint_mode: direct ? "direct" : "tunnel",
      tunnel_id: direct ? null : tunnelIdFor(this.id),
      endpoint_url: direct ? this.url : null,
      offerings: [this.offering],
      ...(this.encryption ? { encryption_x25519_pk: this.encryption.publicKeyHex } : {}),
      issued_at_unix: Math.floor(Date.now() / 1000),
      ttl_sec: 300,
      ...changes,
    });
  }

  async start(): Promise<this> {
    const { url, close } = await listen((req, res) => {
      const op = req.url!.replace("/v1/", "");
      this.#handle(op, req, res).then(
        () => this.calls.push(`${op} 200`),
        (err: unknown) => {
          if (!(err instanceof Refusal)) {
            res.destroy();
            this.calls.push(`${op} ${String(err)}`);
            return;
          }
          this.calls.push(`${op} ${err.status} ${err.code}`);
          res.writeHead(err.status, { "content-type": "application/json" });
          res.end(JSON.stringify(err.toBody()));
        },
      );
    });
    this.url = url;
    this.close = close;
    return this;
  }

  async #handle(op: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readText(req);
    const header = (name: string): unknown => {
      const value = req.headers[`x-starcast-${name}`];
      return typeof value === "string" ? decodeHeaderJson(value, `x-starcast-${name}`) : undefined;
    };
    if (op === "infer") return this.#infer(body, this.#readAuth("infer", req.headers, body), header, res);
    if (op === "voucher") {
      const { voucher, topup } = JSON.parse(body) as { voucher?: SpendingAuthJson; topup?: TopUpAuthJson };
      const id = voucher?.channel_id ?? topup!.channel_id;
      const channel = this.channels.get(id);
      if (!channel) throw new Refusal(404, "unknown_channel");
      if (topup) await this.#topUp(channel, topup);
      if (voucher) this.#acceptVoucher(channel, voucher);
      const accepted = channel.voucher;
      reply(res, {
        type: "voucher_ack",
        channel_id: id,
        accepted_seq: (accepted?.seq ?? 0n).toString(),
        accepted_amount_stroops: (accepted?.cumulativeAmountStroops ?? 0n).toString(),
        reserved_stroops: channel.reserved.toString(),
        unpaid_receipts: this.#unpaid(channel).length,
        top_up_suggested: false,
      });
      return;
    }
    const auth = this.#readAuth("close", req.headers, body);
    const channel = this.channels.get(auth.channel_id);
    if (!channel) throw new Refusal(404, "unknown_channel");
    this.#checkSignature(auth, channel.buyerPk);
    const e2ee = header("e2ee") as E2eeRequestHeader | undefined;
    if (e2ee) this.closeHeaders.push(e2ee);
    const secret = e2ee ? this.#derive(e2ee, auth) : null;
    await this.#answer(secret, () => this.#checkPaid(channel, secret));
    const { voucher } = channel;
    let txHash: string | null = null;
    if (!this.options.fakesClose) {
      const closed = voucher
        ? await this.#ledger.closeChannel(voucher)
        : this.#ledger.ledger.cancelChannel(this.#ledger.address, auth.channel_id);
      txHash = closed.txHash;
    }
    this.channels.delete(auth.channel_id);
    reply(res, {
      type: "close_ack",
      channel_id: auth.channel_id,
      status: voucher ? "settled" : "cancelled",
      spent_stroops: (voucher?.cumulativeAmountStroops ?? 0n).toString(),
      tx_hash: txHash,
    });
  }

  /** Checks all of the signed header but its signature, before any key is derived. */
  #readAuth(op: "infer" | "close", headers: http.IncomingHttpHeaders, body: string): SignedRequestAuth {
    const refuse = (message: string) => new Refusal(401, "invalid_auth", {}, message);
    let auth: SignedRequestAuth;
    try {
      auth = readRequestAuth(decodeHeaderJson(String(headers[AUTH_HEADER]), AUTH_HEADER));
    } catch (err) {
      throw refuse(String(err));
    }
    if (auth.op !== op || auth.request_hash !== hashHex(body)) throw refuse("The signature is for another request");
    const e2eeHeader = headers[E2EE_HEADER];
    if (auth.e2ee_hash === undefined) {
      if (e2eeHeader !== undefined) throw refuse("The encryption header is not covered by the signature");
    } else if (e2eeHeader === undefined || hashHex(String(e2eeHeader)) !== auth.e2ee_hash) {
      throw refuse("The signature does not match the encryption header");
    }
    return auth;
  }

  #checkSignature(auth: SignedRequestAuth, buyerPk: string): void {
    if (!verifyRequestAuth(buyerPk, auth)) throw new Refusal(401, "invalid_auth");
  }

  /** The key of a channel's buyer, also before it is open. Undefined if the ledger will not open it. */
  async #buyerPkOf(auth: SignedRequestAuth, reserve: unknown): Promise<string | undefined> {
    const channel = this.channels.get(auth.channel_id);
    if (channel || !reserve) return channel?.buyerPk;
    const { buyer } = reserveAuthFromJson(this.#ledger.domain, reserve);
    return (await this.#ledger.getBuyerAccount(buyer))?.buyerPkHex;
  }

  #derive(e2ee: E2eeRequestHeader, auth: SignedRequestAuth): Secret {
    if (e2ee.v !== 1 || e2ee.seller_x25519_pk !== this.encryption?.publicKeyHex) {
      // A key in here has no signature, so a buyer must not use it.
      throw new Refusal(409, "encryption_key_rotated", {
        encryption_x25519_pk: UNSIGNED_KEY.publicKeyHex,
        seller_x25519_pk: UNSIGNED_KEY.publicKeyHex,
      });
    }
    const turn = { channelIdHex: auth.channel_id, requestId: auth.request_id, sellerEd25519Pk: this.id };
    const keys = deriveE2eeKeys({
      sharedSecret: deriveSharedSecret(this.encryption.privateKey, e2ee.buyer_x25519_pk),
      buyerPkHex: e2ee.buyer_x25519_pk,
      sellerPkHex: e2ee.seller_x25519_pk,
      channelIdHex: auth.channel_id,
      requestId: auth.request_id,
    });
    return { keys, turn };
  }

  /** Runs something whose refusals only the buyer may read, if it encrypted its call. */
  async #answer(secret: Secret | null, run: () => void | Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      if (err instanceof Refusal) err.secret = secret;
      throw err;
    }
  }

  /** Lists what is unpaid, but receipts of encrypted turns only to a buyer that encrypted its call. */
  #checkPaid(channel: SellerChannel, secret: Secret | null): void {
    const receipts = this.#unpaid(channel);
    if (receipts.length === 0) return;
    if (!secret && receipts.some(({ seq }) => channel.encryptedSeqs.has(seq))) {
      throw new Refusal(402, "voucher_required", {}, "Send an encrypted request to retrieve unpaid receipts");
    }
    throw new Refusal(402, "voucher_required", { receipts });
  }

  async #infer(
    body: string,
    auth: SignedRequestAuth,
    header: (name: string) => unknown,
    res: http.ServerResponse,
  ): Promise<void> {
    const buyerPk = await this.#buyerPkOf(auth, header("reserve"));
    if (buyerPk) this.#checkSignature(auth, buyerPk);
    this.#inferCount += 1;
    const e2ee = header("e2ee") as E2eeRequestHeader | undefined;
    if (e2ee) this.e2eeHeaders.push(e2ee);
    const secret = e2ee ? this.#derive(e2ee, auth) : null;
    return this.#answer(secret, () => this.#run(body, auth, secret, header, res));
  }

  async #run(
    body: string,
    auth: SignedRequestAuth,
    secret: Secret | null,
    header: (name: string) => unknown,
    res: http.ServerResponse,
  ): Promise<void> {
    let text = body;
    try {
      if (secret) text = decryptInferRequest(body, secret.keys.reqKey, secret.turn);
    } catch (err) {
      if (err instanceof E2eeError) throw new Refusal(400, "invalid_request");
      throw err;
    }
    const request = JSON.parse(text) as CanonicalInferRequest;
    // What is left of an encrypted request without its header is none.
    if (!Array.isArray(request.messages)) throw new Refusal(400, "invalid_request");
    const offered = header("reserve");
    if (offered) {
      const reserve = reserveAuthFromJson(this.#ledger.domain, offered);
      this.reserves.set(reserve.channelIdHex, reserve);
    }
    const script = this.script(request, this.#inferCount);
    if (script.refuse) {
      throw new Refusal(script.refuse.status, script.refuse.code, script.refuse.details);
    }
    const ceiling = nanodollarsToStroopsCeil(
      turnCeilingNanodollars(Buffer.byteLength(text), request.max_output_tokens, this.offering.pricing_nusd),
    );
    let channel = this.channels.get(auth.channel_id);
    if (!channel) {
      const reserve = offered as ReserveAuthJson | undefined;
      const minimum = this.options.minReserve ?? 100_000n;
      if (!reserve) throw new Refusal(402, "reserve_required", { min_reserve_stroops: minimum.toString() });
      const signed = reserveAuthFromJson(this.#ledger.domain, reserve);
      const least = ceiling > minimum ? ceiling : minimum;
      if (signed.maxAmountStroops < least) {
        throw new Refusal(402, "reserve_rejected", {
          reason: "below_minimum",
          min_reserve_stroops: least.toString(),
        });
      }
      // The ledger checks this too, but a seller must not pay for a transaction that has to fail.
      const buyer = await this.#ledger.getBuyerAccount(signed.buyer);
      const salt = fromHex(signed.channelSaltHex, 16, "salt");
      if (buyer && computeChannelId(buyer.buyerPkHex, signed.seller, salt) !== signed.channelIdHex) {
        throw new Refusal(402, "reserve_rejected", { reason: "invalid_channel_id" });
      }
      const record = await this.#settle("reserve_rejected", () => this.#ledger.openChannel(signed));
      channel = {
        buyerPk: record.buyerPkHex,
        reserved: record.reservedStroops,
        cumulativeNusd: 0n,
        receipts: [],
        encryptedSeqs: new Set(),
        voucher: null,
        requestIds: new Set(),
        isToppingUp: false,
      };
      this.channels.set(auth.channel_id, channel);
    }
    if (auth.request_id !== request.request_id) throw new Refusal(401, "invalid_auth");
    if (auth.pricing_hash !== pricingHashHex(this.offering.pricing_nusd, secret?.keys.hashKey)) {
      throw new Refusal(409, "price_changed", { pricing_nusd: this.offering.pricing_nusd });
    }
    if (channel.requestIds.has(request.request_id)) throw new Refusal(409, "duplicate_request");
    const topup = header("topup") as TopUpAuthJson | undefined;
    if (topup) await this.#topUp(channel, topup);
    const voucher = header("voucher") as SpendingAuthJson | undefined;
    if (voucher) this.#acceptVoucher(channel, voucher);
    this.#checkPaid(channel, secret);
    const required = nanodollarsToStroopsCeil(channel.cumulativeNusd) + ceiling;
    if (required > channel.reserved) {
      throw new Refusal(402, "top_up_required", {
        reserved_stroops: channel.reserved.toString(),
        required_reserved_stroops: required.toString(),
      });
    }
    channel.requestIds.add(request.request_id);
    this.requests.push(request);
    await this.#stream(request, body, auth, channel, script, res, secret);
  }

  async #stream(
    request: CanonicalInferRequest,
    body: string,
    auth: SignedRequestAuth,
    channel: SellerChannel,
    script: Script,
    res: http.ServerResponse,
    secret: Secret | null,
  ): Promise<void> {
    const encryptor = secret && new E2eeResponseEncryptor(secret.keys.resKey, secret.turn);
    /** Marks the receipt of an encrypted turn, so that it never shows up in the clear. */
    const bill = (more: Script, end: FinishReason): SignedReceipt => {
      if (secret) channel.encryptedSeqs.add(String(channel.receipts.length + 1));
      return this.#bill(request, body, auth, channel, hasher, more, end);
    };
    res.writeHead(200, { "content-type": "text/event-stream", ...(encryptor ? { [E2EE_HEADER]: "1" } : {}) });
    res.flushHeaders();
    const send = async (plain: { type: string }) => {
      const event = encryptor?.encrypt(plain) ?? plain;
      const bytes = Buffer.from(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      const size = script.chunkBytes ?? bytes.length;
      for (let at = 0; at < bytes.length; at += size) {
        res.write(bytes.subarray(at, at + size));
        if (script.chunkBytes) await sleep(0);
      }
    };
    res.write(": keep-alive\n\n");
    const hasher = new ResponseHasher(secret?.keys.hashKey);
    const deltas = script.deltas ?? [];
    for (const [i, delta] of deltas.entries()) {
      if (script.hold && i === (script.holdBefore ?? 0)) {
        const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), script.keepAliveMs ?? 60_000);
        const left = new Promise<"left">((resolve) => res.once("close", () => resolve("left")));
        const outcome = await Promise.race([script.hold, left]);
        clearInterval(keepAlive);
        if (outcome === "left") {
          bill(script, "cancelled");
          return;
        }
      }
      if (script.dropAfter === i) {
        bill({ ...script, usage: { output_tokens: i } }, "cancelled");
        await sleep(20);
        res.destroy();
        return;
      }
      if (script.errorAfter === i) break;
      if (script.pauseMs) await sleep(script.pauseMs);
      hasher.add(delta);
      await send(script.tamper ? script.tamper(delta) : delta);
    }
    if (script.errorAfter !== undefined) {
      await send({
        type: "error",
        error: { code: "upstream_error", message: "The model failed", retryable: true },
      } as { type: string });
      res.end();
      return;
    }
    const finish = script.finish ?? "stop";
    const receipt = bill(script, finish);
    await send({ type: "usage", ...receipt.usage } as { type: string });
    await send({ type: "done", finish_reason: finish } as { type: string });
    if (!script.loseReceipt) {
      await send({ type: "receipt", receipt: script.forge?.(receipt) ?? receipt } as { type: string });
    }
    res.end();
  }

  #bill(
    request: CanonicalInferRequest,
    body: string,
    auth: SignedRequestAuth,
    channel: SellerChannel,
    hasher: ResponseHasher,
    script: Script,
    finish: FinishReason,
  ): SignedReceipt {
    const usage: Usage = { ...ZERO_USAGE, input_tokens: 10, output_tokens: 5, ...script.usage };
    const turnNusd = turnNanodollars(usage, this.offering.pricing_nusd);
    const total = channel.cumulativeNusd + turnNusd;
    const receipt: ResponseReceipt = {
      receipt_version: 1,
      request_id: request.request_id,
      channel_id: auth.channel_id,
      seller_ed25519_pk: this.id,
      service_id: request.service_id,
      seq: String(channel.receipts.length + 1),
      usage,
      pricing_nusd: this.offering.pricing_nusd,
      turn_nusd: turnNusd.toString(),
      cumulative_nusd: total.toString(),
      cumulative_amount_stroops: nanodollarsToStroopsCeil(total).toString(),
      request_hash: hashHex(body),
      response_hash: hasher.digestHex(),
      finish_reason: finish,
      issued_at_unix: Math.floor(Date.now() / 1000),
    };
    const signed = signReceipt(this.signer, script.bill ? script.bill(receipt) : receipt);
    channel.cumulativeNusd = total;
    channel.receipts.push(signed);
    this.receipts.push(signed);
    return signed;
  }

  #unpaid(channel: SellerChannel): SignedReceipt[] {
    return channel.receipts.slice(Number(channel.voucher?.seq ?? 0n));
  }

  #acceptVoucher(channel: SellerChannel, json: SpendingAuthJson): void {
    const voucher = spendingAuthFromJson(this.#ledger.domain, json);
    const receipt = channel.receipts[Number(voucher.seq) - 1];
    if (
      !receipt ||
      !verifySpendingAuth(channel.buyerPk, this.#ledger.domain, voucher) ||
      voucher.cumulativeAmountStroops.toString() !== receipt.cumulative_amount_stroops ||
      voucher.receiptHashHex !== receiptHashHex(receipt) ||
      voucher.usageHashHex !== canonicalHashHex(receipt.usage)
    ) {
      throw new Refusal(402, "voucher_rejected");
    }
    if (voucher.seq > (channel.voucher?.seq ?? 0n)) channel.voucher = voucher;
  }

  async #topUp(channel: SellerChannel, json: TopUpAuthJson): Promise<void> {
    if (channel.isToppingUp) throw new Refusal(429, "overloaded");
    const topUp = topUpAuthFromJson(this.#ledger.domain, json);
    if (topUp.newReservedStroops <= channel.reserved) return;
    channel.isToppingUp = true;
    try {
      await this.options.topUpTakes?.();
      const record = await this.#settle("top_up_rejected", () => this.#ledger.topUpChannel(topUp));
      channel.reserved = record.reservedStroops;
      this.topUps.push(record.reservedStroops);
    } finally {
      channel.isToppingUp = false;
    }
  }

  async #settle<T>(code: string, send: () => Promise<{ value: T }>): Promise<T> {
    try {
      return (await send()).value;
    } catch (err) {
      if (err instanceof SettlementError) throw new Refusal(402, code, { reason: err.code });
      throw err;
    }
  }
}

function reply(res: http.ServerResponse, body: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** One request that went through a directory, as the directory saw it. */
export interface Tapped {
  op: string;
  request: { headers: http.IncomingHttpHeaders; body: string };
  response: { status: number; headers: http.IncomingHttpHeaders; body: string };
}

/** A directory that lists sellers and passes requests on to those behind a tunnel. */
export class MockDirectory {
  readonly tapped: Tapped[] = [];
  /** Takes `x-starcast-e2ee` away on this way. */
  strips: "request" | "response" | null = null;
  /** Changes the headers of an `infer` or a `close` on their way to the seller. */
  meddleRequest: ((headers: http.IncomingHttpHeaders) => http.IncomingHttpHeaders) | null = null;
  /** Changes the events of a reply on their way to the buyer. */
  meddle: ((events: Record<string, any>[]) => object[]) | null = null;
  /** The same for the error of a refusal. */
  meddleError: ((error: Record<string, any>, op: string) => object) | null = null;
  /** Answers in place of a seller. */
  refuses: ((op: string, sellerId: string) => { status: number; code: string } | null) | null = null;
  readonly sellers: MockSeller[] = [];
  /** Changes an entry on its way to the buyer, as a dishonest directory would. */
  tamper: (entry: Record<string, unknown>) => Record<string, unknown> = (entry) => entry;
  /** Pause a discovery refresh to exercise a policy change while a turn is waiting. */
  beforeListings?: () => Promise<void>;
  queries: string[] = [];
  isDown = false;
  chain = "stellar-testnet";
  /** Told the address that asks for test USDC, and answers with this status. Null: there is no faucet. */
  faucet: ((address: string) => number) | null = null;
  url = "";
  close: () => Promise<void> = async () => {};

  async start(): Promise<this> {
    const { url, close } = await listen((req, res) => void this.#handle(req, res));
    this.url = url;
    this.close = close;
    return this;
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url!, "http://directory");
    if (this.isDown) {
      res.writeHead(500).end();
      return;
    }
    if (url.pathname === "/v1/health") {
      reply(res, { ok: true, protocol_version: 2, settlement_chain: this.chain });
      return;
    }
    if (url.pathname === "/v1/testnet/faucet" && this.faucet) {
      let body = "";
      for await (const chunk of req) body += chunk;
      res.writeHead(this.faucet((JSON.parse(body) as { address: string }).address)).end();
      return;
    }
    if (url.pathname === "/v1/offerings") {
      this.queries.push(url.search);
      if (this.beforeListings) await this.beforeListings();
      const model = url.searchParams.get("model")?.toLowerCase();
      const offerings = this.sellers
        .filter(({ offering }) => !model || [offering.service_id, ...offering.aliases].some((id) => id.toLowerCase() === model))
        .map((seller) =>
          this.tamper({
            seller_id: seller.id,
            offering: seller.offering,
            quality_score: seller.options.quality ?? null,
            ttft_ms: seller.options.ttftMs ?? null,
            tokens_per_sec: seller.options.tokensPerSec ?? null,
            last_probe_at_unix: null,
            manifest: seller.manifest(),
          }),
        );
      reply(res, { generated_at_unix: Math.floor(Date.now() / 1000), offerings });
      return;
    }
    const [, id, op] = /^\/v1\/route\/([0-9a-f]{64})\/(\w+)$/.exec(url.pathname) ?? [];
    const seller = this.sellers.find((s) => s.id === id);
    if (!seller) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "seller_not_found", message: "No such seller", retryable: false } }));
      return;
    }
    const without = (headers: http.IncomingHttpHeaders, way: "request" | "response") => {
      const { [E2EE_HEADER]: _taken, ...rest } = headers;
      return this.strips === way ? rest : headers;
    };
    const tap: Tapped = {
      op,
      request: { headers: req.headers, body: "" },
      response: { status: 0, headers: {}, body: "" },
    };
    this.tapped.push(tap);
    req.on("data", (chunk: Buffer) => (tap.request.body += chunk.toString("latin1")));
    const refused = this.refuses?.(op, id);
    if (refused) {
      req.on("end", () => {
        res.writeHead(refused.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: refused.code, message: "Refused on the way", retryable: true } }));
      });
      return;
    }
    const sent = without(req.headers, "request");
    const headers = op === "voucher" || !this.meddleRequest ? sent : this.meddleRequest(sent);
    const passed = http.request(`${seller.url}/v1/${op}`, { method: "POST", headers }, (from) => {
      Object.assign(tap.response, { status: from.statusCode!, headers: from.headers });
      from.on("data", (chunk: Buffer) => (tap.response.body += chunk.toString("latin1")));
      from.on("error", () => res.destroy());
      const { meddle, meddleError } = this;
      if (meddleError && from.statusCode !== 200) {
        from.on("end", () => {
          const { error } = JSON.parse(tap.response.body) as { error: Record<string, any> };
          res.writeHead(from.statusCode!, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: meddleError(error, op) }));
        });
        return;
      }
      res.writeHead(from.statusCode!, without(from.headers, "response"));
      if (!meddle || !from.headers["content-type"]?.startsWith("text/event-stream")) {
        from.pipe(res);
        return;
      }
      from.on("end", () => {
        const events = [...tap.response.body.matchAll(/^data: (.*)$/gm)].map(([, data]) => JSON.parse(data));
        res.end(meddle(events).map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
      });
    });
    passed.on("error", () => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "seller_offline", message: "The seller is offline", retryable: true } }));
    });
    res.on("close", () => passed.destroy());
    req.pipe(passed);
  }
}

/** One buyer with a deposit, one directory and any number of sellers, on one ledger. */
export class Market {
  readonly ledger = new InMemoryV2Ledger({
    domain: createWireDomain(
      "Test SDF Network ; September 2015",
      "CDNXN6XYTAI4HCBGFPIP26IGDESYDWHJ4UUKXZTO6XMZFHZS7FBMNWLN",
    ),
  });
  readonly directory = new MockDirectory();
  readonly buyer = new InMemoryV2SettlementAdapter(this.ledger, Ed25519Signer.random());
  readonly logs: string[] = [];

  static async open(
    deposit = 100_000_000n,
    sellers: SellerOptions[] = [{}],
  ): Promise<Market & { sellers: MockSeller[] }> {
    const market = new Market();
    await market.directory.start();
    if (deposit > 0n) await market.buyer.deposit(deposit);
    await market.buyer.approveModule();
    for (const options of sellers) {
      market.directory.sellers.push(await new MockSeller(market.ledger, options).start());
    }
    return Object.assign(market, { sellers: market.directory.sellers });
  }

  buyerChannels(options: Partial<BuyerChannelsOptions> = {}): BuyerChannels {
    return new BuyerChannels({ settlement: this.buyer, log: (line) => this.logs.push(line), ...options });
  }

  router(options: Partial<V2RouterOptions> = {}): V2Router {
    return new V2Router({
      discovery: new DirectoryDiscoveryAdapter(this.directory.url, { allowLocalEndpoints: true }),
      channels: options.channels ?? this.buyerChannels(),
      chain: "stellar-testnet",
      log: (line) => this.logs.push(line),
      ...options,
    });
  }

  async close(): Promise<void> {
    await Promise.all([this.directory.close(), ...this.directory.sellers.map((seller) => seller.close())]);
  }
}
