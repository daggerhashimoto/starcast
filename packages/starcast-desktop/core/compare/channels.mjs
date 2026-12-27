/** Whole lives of a buyer's channel, against a seller that is sometimes wrong, or whose words are changed on the way. */

import { NETWORK, NOW } from "./cases.mjs";
import { chunksOf } from "./random.mjs";
import { P, decode, outcomeJson, randomness } from "./typescript.mjs";

const PRICING = P.readPricing({ input: 100, output: 400, cache_read: 10, cache_write: 125 });

/** Remembers what it did, so that `examples/compare.rs` can hear the same answers. */
class Seller {
  signer;
  answers = [];
  trace = [];
  isCalm = false;
  unpaid = [];
  sent = [];
  seq = 0;
  cumulative = 0n;

  constructor(random) {
    this.random = random;
    this.signer = P.Ed25519Signer.fromSeedHex(random.hex(32));
    this.x25519 = P.x25519KeyPairFromPrivateHex(random.hex(32));
  }

  async request(op, { headers, body }) {
    const { accept: _accept, "content-type": _type, ...own } = headers;
    this.trace.push({ op, headers: own, body });
    const answer = op === "infer" ? this.infer(own, body) : this.acknowledge(op, own);
    this.answers.push(answer);
    const replyHeaders = {
      ...(answer.content_type === undefined ? {} : { "content-type": answer.content_type }),
      ...(answer.e2ee === undefined ? {} : { [P.E2EE_HEADER]: answer.e2ee }),
    };
    return { status: answer.status, headers: replyHeaders, body: P.decodeUtf8(decode(answer.chunks)) };
  }

  answer(status, text, head = {}) {
    return { status, chunks: chunksOf(this.random, Buffer.from(text)), ...head };
  }

  turnOf(headers) {
    const auth = P.decodeHeaderJson(headers[P.AUTH_HEADER], P.AUTH_HEADER);
    if (headers[P.E2EE_HEADER] === undefined) return { auth };
    const { buyer_x25519_pk: buyerPkHex, seller_x25519_pk: sellerPkHex } = P.readE2eeHeader(headers[P.E2EE_HEADER]);
    const sharedSecret = this.x25519.deriveSharedSecret(buyerPkHex);
    const keys = P.deriveE2eeKeys({ sharedSecret, buyerPkHex, sellerPkHex, channelIdHex: auth.channel_id, requestId: auth.request_id });
    const context = { channelIdHex: auth.channel_id, requestId: auth.request_id, sellerEd25519Pk: this.signer.publicKeyHex };
    return { auth, keys, context };
  }

  refuse(status, code, details, { keys, context }, isSealed = keys && this.random.chance(0.8)) {
    const all = { message: `Refused: ${code}`, ...details };
    const e2ee = isSealed && P.encryptErrorDetails(keys.errKey, context, code, all, this.random.bytes(12), 256);
    const error = { code, message: "Refused", retryable: true, ...(isSealed ? { e2ee } : details) };
    return this.answer(status, JSON.stringify({ error }));
  }

  acknowledge(op, headers) {
    const kind = this.isCalm ? 11 : this.random.below(12);
    if (kind === 0) return this.answer(200, "not JSON");
    if (kind === 1) return this.refuse(503, "overloaded", {}, op === "close" ? this.turnOf(headers) : {});
    if (op === "voucher") this.unpaid = [];
    return this.answer(200, "{}");
  }

  bill(auth, body, request, digest, changes = {}) {
    const usage = { ...P.ZERO_USAGE, input_tokens: this.random.below(body.length), output_tokens: this.random.below(request.max_output_tokens + 1), ...changes.usage };
    const cost = P.turnNanodollars(usage, PRICING);
    const receipt = {
      receipt_version: 1,
      request_id: request.request_id,
      channel_id: auth.channel_id,
      seller_ed25519_pk: this.signer.publicKeyHex,
      service_id: request.service_id,
      seq: String(this.seq + 1),
      usage,
      pricing_nusd: PRICING,
      turn_nusd: String(cost),
      cumulative_nusd: String(this.cumulative + cost),
      cumulative_amount_stroops: String(P.nanodollarsToStroopsCeil(this.cumulative + cost)),
      request_hash: auth.request_hash,
      response_hash: digest,
      finish_reason: "stop",
      issued_at_unix: NOW,
      ...changes.fields,
    };
    return P.signReceipt(changes.signer ?? this.signer, receipt);
  }

  infer(headers, body) {
    const { random } = this;
    const { auth, keys, context } = this.turnOf(headers);
    const plain = keys ? P.decryptInferRequest(keys.reqKey, context, body) : body;
    const request = JSON.parse(plain);

    const kind = random.below(34);
    // The TypeScript pays again when a receipt has an old number, where the Rust stops. If that payment
    // failed as well, nothing would show how the Rust should have ended the reply.
    this.isCalm = (kind >= 4 && kind <= 24 && kind !== 18) || kind === 27;
    if (this.unpaid.length > 0 && random.chance(0.6)) {
      const receipts = random.chance(0.9) ? { receipts: random.chance(0.8) ? this.unpaid : [...this.unpaid].reverse() } : {};
      return this.refuse(402, "voucher_required", receipts, { keys, context });
    }
    if (kind === 0) return this.refuse(429, "overloaded", { more: [1, "é"] }, { keys, context });
    if (kind === 1) return this.refuse(409, "encryption_key_rotated", {}, {});
    if (kind === 2) return this.answer(502, "<html>");
    if (kind === 3) return this.refuse(402, "voucher_required", { receipts: random.pick([[{}], 5, null, []]) }, { keys, context });

    const hasher = new P.ResponseHasher(keys?.hashKey);
    const events = Array.from({ length: random.below(5) }, () =>
      random.pick([{ type: "delta", text: random.text() }, { type: "delta", reasoning: "…" }, { type: "usage", ...P.ZERO_USAGE }]),
    );
    for (const event of events) if (event.type === "delta") hasher.add(event);
    events.push({ type: "done", finish_reason: "stop" });

    const hash = () => random.hex(32);
    const wrong = {
      4: { fields: { service_id: "another" } },
      5: { fields: { request_hash: hash() } },
      6: { fields: { response_hash: hash() } },
      7: { fields: { channel_id: hash() } },
      8: { fields: { pricing_nusd: { ...PRICING, output: 401 } } },
      9: { fields: { turn_nusd: "1" } },
      10: { fields: { cumulative_nusd: "1" } },
      11: { fields: { cumulative_amount_stroops: "1" } },
      12: { usage: { output_tokens: request.max_output_tokens + 1 } },
      13: { usage: { input_tokens: Buffer.byteLength(plain) + 4_097 } },
      14: { fields: { request_id: "req_other_one" } },
      15: { signer: P.Ed25519Signer.fromSeedHex(hash()) },
      16: { fields: { seq: "0" } },
      17: { fields: { seq: String(this.seq + 2) } },
      18: { usage: { input_tokens: Buffer.byteLength(plain) + 4_096, output_tokens: request.max_output_tokens } },
    }[kind];
    const receipt = this.bill(auth, plain, request, hasher.digestHex(), wrong);
    if (!wrong || kind === 18) {
      this.seq++;
      this.cumulative += BigInt(receipt.turn_nusd);
      this.unpaid.push(receipt);
      this.sent.push(receipt);
    }
    if (kind === 19) events.push({ type: "error", error: { code: "provider_failed", message: "é", retryable: false } });
    else if (kind === 20 && this.sent.length > 1) events.push({ type: "receipt", receipt: { ...random.pick(this.sent), request_id: request.request_id } });
    else if (kind !== 21) events.push({ type: "receipt", receipt });
    if (kind === 22) events.push({ type: "delta", text: "more" });
    if (kind === 23) events.push(events.at(-1));
    if (kind === 24) events.splice(0, 1, { type: "delta", text: "changed" });
    if (kind === 25) events.splice(1, 0, { type: "delta" });
    if (kind === 31) events.splice(-1, 0, { type: "error", error: { code: "late", message: "", retryable: true } });
    if (kind === 26) events.push({ type: "error", error: {} });

    const encryptor = keys && new P.E2eeResponseEncryptor(keys.resKey, context);
    let sent = encryptor ? events.map((event) => encryptor.encrypt(event)) : events;
    if (kind === 27) sent = [sent[0], sent[0], ...sent.slice(1)];
    if (kind === 28) sent = events;
    const content_type = random.pick([undefined, P.SSE_CONTENT_TYPE, P.NDJSON_CONTENT_TYPE]);
    const text = sent.map((event) => P.formatStreamEvent(event, content_type ?? P.SSE_CONTENT_TYPE)).join("");
    const head = { content_type, ...(keys && kind !== 29 ? { e2ee: "1" } : {}) };
    return this.answer(200, kind === 30 ? text.slice(0, random.below(text.length)) : text, head);
  }
}

/**
 * Where the Rust is stricter on purpose. The TypeScript buyer passes on events that no receipt covers, and
 * takes a receipt with an old number without looking at it. Returns how the Rust ends such a reply.
 */
function watchReply(trace, seller, channelIdHex, hasher) {
  let isBilled = false;
  /** Without the payment that the TypeScript made for this very event. */
  const stop = (message) => ({ trace: trace.at(-1).op === "voucher" ? trace.slice(0, -1) : trace.slice(), message });
  return (event) => {
    if (isBilled) return stop("The reply went on after its receipt");
    if (event.type === "delta") hasher.add(event);
    if (event.type !== "receipt") return null;
    isBilled = true;
    const { receipt } = event;
    if (receipt.seller_ed25519_pk !== seller.signer.publicKeyHex || !P.verifyReceipt(receipt)) return stop("The receipt is not signed by this seller");
    if (receipt.channel_id !== channelIdHex) return stop("The receipt is for another channel");
    if (receipt.response_hash !== hasher.digestHex()) return stop("The reply was changed on its way here");
    return null;
  };
}

/** Plays one channel in TypeScript. Returns the script for the Rust, what it should answer, and how often it is stricter. */
export async function playChannel(random) {
  const seller = new Seller(random);
  const connection = new P.SellerConnection(seller);
  const seed = random.hex(32);
  const signer = P.Ed25519Signer.fromSeedHex(seed);
  const contract = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
  const isEncrypted = random.chance(0.6);
  const options = {
    seed,
    buyer: signer.stellarAddress,
    seller: seller.signer.stellarAddress,
    seller_pk: seller.signer.publicKeyHex,
    ...(isEncrypted ? { encryption_pk: seller.x25519.publicKeyHex } : {}),
    passphrase: NETWORK,
    contract,
    max_amount: String(random.pick([1_000_000n, 1_000_000n, 5_000n, 0n])),
  };
  let now = NOW;
  const used = [];
  randomness.source = (length) => {
    const bytes = random.bytes(length);
    used.push(bytes);
    return bytes;
  };
  const channel = new P.BuyerChannel({
    signer,
    buyer: options.buyer,
    seller: { address: options.seller, ed25519PkHex: options.seller_pk, encryptionX25519PkHex: options.encryption_pk },
    domain: P.createWireDomain(NETWORK, contract),
    maxAmountStroops: BigInt(options.max_amount),
    deadlineLedger: 1_060,
    sessionTtlLedgers: 17_280,
    reserveNonce: 9_007_199_254_740_993n,
    now: () => now * 1000 + 999,
  });

  const steps = [];
  const results = [];
  let stricter = 0;
  let previous = null;
  for (let i = 1 + random.below(8); i > 0; i--) {
    now += random.below(100);
    seller.answers = [];
    seller.trace = [];
    seller.isCalm = false;
    const step = { do: random.pick(["infer", "infer", "infer", "infer", "infer", "accept", "pay", "top_up", "close"]), now };
    let known = null;
    let outcome = null;
    try {
      if (step.do === "infer") {
        const text = { role: "user", content: [{ type: "text", text: random.text() }] };
        const fresh = { request_id: `req_${random.hex(6)}`, service_id: "qwen3-30b", messages: [text], max_output_tokens: 1 + random.below(900) };
        // The same request again, or another one with the same ID.
        const request = previous && random.chance(0.2) ? { ...previous, ...(random.chance(0.3) ? { max_output_tokens: 901 } : {}) } : fresh;
        previous = request;
        Object.assign(step, { request, pricing: PRICING });
        if (random.chance(0.05)) step.key = random.pick(["0".repeat(64), `01${"0".repeat(62)}`]);
        const typed = P.readInferRequest(request);
        const events = await channel.infer(connection, typed, PRICING, undefined, step.key);
        const { keys } = seller.turnOf(seller.trace.at(-1).headers);
        const watch = watchReply(seller.trace, seller, channel.channelIdHex, new P.ResponseHasher(keys?.hashKey));
        for await (const event of events) {
          known ??= watch(event);
          seller.trace.push(event);
        }
      } else if (step.do === "accept") {
        const receipt = random.pick([...seller.sent, ...seller.unpaid, {}]);
        Object.assign(step, { receipt, ...(random.chance(0.2) ? { response_hash: random.hex(32) } : {}) });
        channel.acceptReceipt(P.readReceipt(receipt), step.response_hash);
      } else if (step.do === "pay") {
        await channel.pay(connection);
      } else if (step.do === "top_up") {
        Object.assign(step, { amount: String(random.pick([2_000_000, 9_000_000, 1])), deadline: 2_000 });
        await channel.topUp(connection, BigInt(step.amount), step.deadline);
      } else {
        await channel.close(connection);
      }
    } catch (err) {
      outcome = outcomeJson(err);
    }
    if (known) stricter++;
    steps.push({ ...step, answers: seller.answers });
    results.push({
      trace: known ? known.trace : seller.trace,
      outcome: known ? ["Receipt", known.message] : outcome,
      cumulative_nusd: channel.cumulativeNusd.toString(),
      reserved: channel.reservedStroops.toString(),
      voucher: channel.voucher?.signatureHex ?? null,
    });
  }
  randomness.source = null;
  const script = { options, random: Buffer.concat(used).toString("hex"), steps };
  return { args: ["channel", JSON.stringify(script)], expected: { ok: results }, stricter, results };
}
