/** `STARCAST_E2EE_V1`: the exact bytes, and everything between buyer and seller that must be refused. */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AUTH_HEADER,
  BuyerChannel,
  type CanonicalInferRequest,
  E2EE_HEADER,
  E2eeError,
  type E2eeEvent,
  E2eeResponseDecryptor,
  E2eeResponseEncryptor,
  Ed25519Signer,
  type InferRequest,
  MAX_BODY_BYTES,
  NDJSON_CONTENT_TYPE,
  type OfferingManifest,
  type PricingNusd,
  ReceiptError,
  ResponseHasher,
  SSE_CONTENT_TYPE,
  SellerConnection,
  type SellerRequest,
  type SignedReceipt,
  type StreamEvent,
  ValidationError,
  ZERO_USAGE,
  bytesToHex,
  createWireDomain,
  decodeHeaderJson,
  decryptInferRequest,
  deriveE2eeKeys,
  encodeE2eeHeader,
  encodeHeaderJson,
  encryptInferRequest,
  formatStreamEvent,
  generateX25519KeyPair,
  hexToBytes,
  maxBillableInputTokens,
  nanodollarsToStroopsCeil,
  readE2eeHeader,
  sha256Hex,
  signManifest,
  signReceipt,
  tunnelIdFor,
  turnNanodollars,
  verifyManifest,
  x25519KeyPairFromPrivateHex,
} from "../src/index.js";

/** The canonical vector of the specification. The CLI must produce the same bytes. */
const VECTOR = {
  buyerPrivHex: "11".repeat(32),
  sellerPrivHex: "22".repeat(32),
  buyerPkHex: "7b4e909bbe7ffe44c465a220037d608ee35897d31ef972f07f74892cb0f73f13",
  sellerPkHex: "0faa684ed28867b97f4a6a2dee5df8ce974e76b7018e3f22a1c4cf2678570f20",
  sellerEd25519Pk: "aa".repeat(32),
  channelIdHex: "bb".repeat(32),
  requestId: "req_e2ee_vector_1",
  sharedSecretHex: "9e004098efc091d4ec2663b4e9f5cfd4d7064571690b4bea97ab146ab9f35056",
  reqKeyHex: "65ce1bc8a9b0272f809a570d2892556783b96c08cc45c846055d80f2094962d0",
  resKeyHex: "5f75abbc0b8fbd849bc1156b97f1e892ef08b695550b90135442bde9f6f353dc",
  reqPlain:
    '{"request_id":"req_e2ee_vector_1","service_id":"Qwen/Qwen3-8B","messages":[{"role":"user","content":[{"type":"text","text":"secret prompt"}]}],"max_output_tokens":32}',
  reqCt:
    "2X1hbD08h2CeqhbRVuFP5zhWOYYTvudsxKDiRLox0ZxX9qkDW+wWt4mNHa0GG18WDvGT4Yl9eAZgfCJHdEFOWR2gXs8p185M5obIu/h/P0ZC4Mt5XN1g3sAuwZxDSBoQX6xmzKvatjdxAzj5B+uJmCnkTwO2fGoAwJ/wfL4HXQ1+Hf9J4E6PMSwzDE5H2j9sOMorooCDiKe5HhY0k806W52r/RcTYrRPfwW8/+nm9cvBnytSqtk=",
  res0Plain: '{"type":"delta","text":"secret reply"}',
  res0Ct: "Cf/f2mbmMsTaUWUlGKJEDLVUYCeaBQ6i0MUyK+pUZwEIzWVzf8wajSiK/IINm2xEdNiNSZFq",
  res1Plain: '{"type":"done","finish_reason":"stop"}',
  res1Ct: "Lb1aKPDnEdyYbCHmeIr58gXP18kR+5wug2AET6kMBvefoZE7fS71CvfAW/MH0d7LFdO3KZH2",
};
const context = {
  channelIdHex: VECTOR.channelIdHex,
  requestId: VECTOR.requestId,
  sellerEd25519Pk: VECTOR.sellerEd25519Pk,
};
const reqKey = hexToBytes(VECTOR.reqKeyHex, 32, "reqKey");
const resKey = hexToBytes(VECTOR.resKeyHex, 32, "resKey");
const body = (ct: unknown) => JSON.stringify({ v: 1, ct });
const otherContexts = [
  { ...context, channelIdHex: "bc".repeat(32) },
  { ...context, requestId: "req_e2ee_vector_2" },
  { ...context, sellerEd25519Pk: "ab".repeat(32) },
];

/** Changes one bit of the ciphertext or its tag. */
function flip(ct: string, at: number): string {
  const raw = Buffer.from(ct, "base64");
  raw[at < 0 ? raw.length + at : at]! ^= 1;
  return raw.toString("base64");
}

// --- Bytes -----------------------------------------------------------------

test("the canonical vector matches bit for bit, in both directions", () => {
  const buyer = x25519KeyPairFromPrivateHex(VECTOR.buyerPrivHex);
  const seller = x25519KeyPairFromPrivateHex(VECTOR.sellerPrivHex);
  assert.equal(buyer.publicKeyHex, VECTOR.buyerPkHex);
  assert.equal(seller.publicKeyHex, VECTOR.sellerPkHex);
  for (const sharedSecret of [
    buyer.deriveSharedSecret(seller.publicKeyHex),
    seller.deriveSharedSecret(buyer.publicKeyHex),
  ]) {
    assert.equal(bytesToHex(sharedSecret), VECTOR.sharedSecretHex);
    const { buyerPkHex, sellerPkHex } = VECTOR;
    const keys = deriveE2eeKeys({ sharedSecret, buyerPkHex, sellerPkHex, ...context });
    assert.equal(bytesToHex(keys.reqKey), VECTOR.reqKeyHex);
    assert.equal(bytesToHex(keys.resKey), VECTOR.resKeyHex);
  }

  const wireBody = `{"v":1,"ct":"${VECTOR.reqCt}"}`;
  assert.equal(encryptInferRequest(reqKey, context, VECTOR.reqPlain), wireBody);
  assert.equal(decryptInferRequest(reqKey, context, wireBody), VECTOR.reqPlain);

  const encryptor = new E2eeResponseEncryptor(resKey, context);
  const decryptor = new E2eeResponseDecryptor(resKey, context);
  for (const [seq, plain, ct] of [
    [0, VECTOR.res0Plain, VECTOR.res0Ct],
    [1, VECTOR.res1Plain, VECTOR.res1Ct],
  ] as const) {
    assert.deepEqual(encryptor.encrypt(JSON.parse(plain)), { type: "e2ee", seq, ct });
    assert.deepEqual(decryptor.decrypt({ type: "e2ee", seq, ct }), JSON.parse(plain));
  }
});

test("text of any script and an empty reply survive the way there and back", () => {
  for (const text of ["", "\ufeffé 👋 \u0000 \ud800", "x".repeat(100_000)]) {
    const plain = JSON.stringify({ text });
    assert.equal(decryptInferRequest(reqKey, context, encryptInferRequest(reqKey, context, plain)), plain);
  }
});

// --- Keys ------------------------------------------------------------------

test("public keys that would make the secret known to everybody are refused", () => {
  const pair = generateX25519KeyPair();
  const smallOrder = [
    "00".repeat(32),
    `01${"00".repeat(31)}`,
    "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
    "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
    `ec${"ff".repeat(30)}7f`,
    `ed${"ff".repeat(30)}7f`,
    `ee${"ff".repeat(30)}7f`,
  ];
  // X25519 ignores the highest bit, so each of them has a second spelling.
  const spellings = smallOrder.flatMap((key) => {
    const high = Buffer.from(key, "hex");
    high[31]! |= 0x80;
    return [key, high.toString("hex")];
  });
  for (const key of spellings) {
    assert.throws(() => pair.deriveSharedSecret(key), /not safe to use|all zeros/, key);
  }
  for (const key of ["", "ab", "zz".repeat(32), VECTOR.buyerPkHex.toUpperCase(), `${VECTOR.buyerPkHex}00`]) {
    assert.throws(() => pair.deriveSharedSecret(key), ValidationError, key);
  }
  assert.throws(() => x25519KeyPairFromPrivateHex("11"), RangeError);
});

test("a key pair does not show its private key", () => {
  const pair = x25519KeyPairFromPrivateHex(VECTOR.sellerPrivHex);
  assert.deepEqual(Object.keys(pair).sort(), ["deriveSharedSecret", "publicKeyHex"]);
  assert.ok(!JSON.stringify(pair).includes(VECTOR.sellerPrivHex));
  assert.notEqual(generateX25519KeyPair().publicKeyHex, generateX25519KeyPair().publicKeyHex);
});

test("the request header names both keys and the version", () => {
  const header = encodeE2eeHeader(VECTOR.buyerPkHex, VECTOR.sellerPkHex);
  const parsed = { v: 1, buyer_x25519_pk: VECTOR.buyerPkHex, seller_x25519_pk: VECTOR.sellerPkHex };
  assert.equal(header, encodeHeaderJson(parsed));
  assert.deepEqual(readE2eeHeader(header), parsed);
  for (const change of [
    { v: 2 },
    { v: "1" },
    { buyer_x25519_pk: "00".repeat(32) },
    { seller_x25519_pk: "00".repeat(32) },
    { buyer_x25519_pk: undefined },
    { seller_x25519_pk: VECTOR.sellerPkHex.toUpperCase() },
  ]) {
    assert.throws(() => readE2eeHeader(encodeHeaderJson({ ...parsed, ...change })), ValidationError);
  }
  for (const value of ["", "1", "{}"]) assert.throws(() => readE2eeHeader(value), ValidationError);
});

// --- Requests ----------------------------------------------------------------

test("a request that was changed, or was meant for another turn, does not decrypt", () => {
  for (const at of [0, 40, -16, -1]) {
    assert.throws(() => decryptInferRequest(reqKey, context, body(flip(VECTOR.reqCt, at))), E2eeError);
  }
  for (const other of otherContexts) {
    assert.throws(() => decryptInferRequest(reqKey, other, body(VECTOR.reqCt)), E2eeError);
  }
  assert.throws(() => decryptInferRequest(resKey, context, body(VECTOR.reqCt)), E2eeError);
  // The keys depend on the channel and the request too, not just what the tag covers.
  const { buyerPkHex, sellerPkHex } = VECTOR;
  const sharedSecret = hexToBytes(VECTOR.sharedSecretHex, 32, "secret");
  for (const other of otherContexts.slice(0, 2)) {
    const keys = deriveE2eeKeys({ sharedSecret, buyerPkHex, sellerPkHex, ...other });
    assert.throws(() => decryptInferRequest(keys.reqKey, context, body(VECTOR.reqCt)), E2eeError);
  }
});

test("only strict base64 of a whole tag is a ciphertext", () => {
  const { reqCt } = VECTOR;
  const bad = [
    "",
    "AAAA",
    Buffer.alloc(15).toString("base64"),
    reqCt.slice(0, -1),
    `${reqCt}=`,
    `${reqCt}\n`,
    ` ${reqCt}`,
    reqCt.replaceAll("+", "-").replaceAll("/", "_"),
    // The same bytes, but with bits set that belong to no byte.
    reqCt.replace("k=", "l="),
    null,
    7,
    [reqCt],
    undefined,
  ];
  for (const ct of bad) {
    assert.throws(() => decryptInferRequest(reqKey, context, body(ct)), /not valid base64/, String(ct));
  }
  for (const wire of ["", "[]", "null", VECTOR.reqPlain, JSON.stringify({ v: 2, ct: reqCt }), JSON.stringify({ ct: reqCt })]) {
    assert.throws(() => decryptInferRequest(reqKey, context, wire), wire);
  }
});

test("the size limit holds for the plain body and for the one that is sent", () => {
  assert.throws(() => encryptInferRequest(reqKey, context, "x".repeat(MAX_BODY_BYTES + 1)), /The request is above/);
  const grows = "x".repeat(Math.ceil(MAX_BODY_BYTES * 0.75));
  assert.throws(() => encryptInferRequest(reqKey, context, grows), /The encrypted request is above/);
  assert.throws(() => decryptInferRequest(reqKey, context, " ".repeat(MAX_BODY_BYTES + 1)), /The encrypted request is above/);
  const fits = "é".repeat(6_000_000);
  assert.ok(decryptInferRequest(reqKey, context, encryptInferRequest(reqKey, context, fits)) === fits);
});

// --- Replies -----------------------------------------------------------------

const reply: StreamEvent[] = ["one ", "two ", "three"].map((text) => ({ type: "delta", text }));
const encryptAll = (events: StreamEvent[] = reply) => {
  const encryptor = new E2eeResponseEncryptor(resKey, context);
  return events.map((event) => encryptor.encrypt(event));
};
const decryptAll = (events: unknown[], where = context, key = resKey) => {
  const decryptor = new E2eeResponseDecryptor(key, where);
  return events.map((event) => decryptor.decrypt(event));
};

test("events must come from the seller, unchanged and in order, each of them once", () => {
  const [a, b, c] = encryptAll() as [E2eeEvent, E2eeEvent, E2eeEvent];
  assert.deepEqual(decryptAll([a, b, c]), reply);

  const refused: [string, unknown[], RegExp][] = [
    ["reordered", [b, a, c], /out of order/],
    ["dropped at the start", [b, c], /missing/],
    ["dropped in the middle", [a, c], /missing/],
    ["repeated", [a, a, b], /out of order/],
    ["renumbered after a drop", [a, { ...c, seq: 1 }], /changed/],
    ["renumbered after a repeat", [a, { ...a, seq: 1 }], /changed/],
    ["without a number", [{ type: "e2ee", ct: a.ct }], /missing/],
    ["with a number as text", [{ ...a, seq: "0" }], /missing/],
    ["changed", [a, { ...b, ct: flip(b.ct, 3) }], /changed/],
    ["with a changed tag", [a, { ...b, ct: flip(b.ct, -1) }], /changed/],
    ["not base64", [{ ...a, ct: `${a.ct} ` }], /base64/],
    ["without a ciphertext", [{ type: "e2ee", seq: 0 }], /base64/],
    ["not encrypted", [a, reply[1]], /not encrypted/],
    ["not an event", [a, null], /not encrypted/],
  ];
  for (const [what, events, message] of refused) {
    assert.throws(() => decryptAll(events), (err) => err instanceof E2eeError && message.test(err.message), what);
  }
  for (const other of otherContexts) assert.throws(() => decryptAll([a], other), E2eeError);
  assert.throws(() => decryptAll([a], context, reqKey), E2eeError, "the request's key");
});

test("a refused event cannot be sent again in the right form", () => {
  const [a] = encryptAll();
  const decryptor = new E2eeResponseDecryptor(resKey, context);
  assert.throws(() => decryptor.decrypt(reply[0]), E2eeError);
  assert.throws(() => decryptor.decrypt(a), E2eeError);
});

// --- Connection --------------------------------------------------------------

const encrypted = (e2ee = new E2eeResponseDecryptor(resKey, context)): InferRequest => ({
  headers: { [E2EE_HEADER]: encodeE2eeHeader(VECTOR.buyerPkHex, VECTOR.sellerPkHex) },
  body: body(VECTOR.reqCt),
  e2ee,
});

/** A connection whose far end answers with exactly this. */
function answering(events: object[], headers: Record<string, string>, status = 200) {
  const sent: SellerRequest[] = [];
  let left = false;
  const contentType = headers["content-type"] ?? SSE_CONTENT_TYPE;
  const connection = new SellerConnection({
    async request(_op, request) {
      sent.push(request);
      const chunks = async function* () {
        try {
          yield contentType === SSE_CONTENT_TYPE ? ": keep-alive\n\n" : "\n";
          for (const event of events) {
            yield status === 200 ? formatStreamEvent(event as StreamEvent, contentType) : JSON.stringify(event);
          }
        } finally {
          left = true;
        }
      };
      return { status, headers: { "content-type": contentType, ...headers }, body: chunks() };
    },
  });
  return { connection, sent, hasLeft: () => left };
}

async function read(events: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const all: StreamEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

test("an encrypted reply is read in both stream formats, between keep-alives", async () => {
  for (const contentType of [SSE_CONTENT_TYPE, NDJSON_CONTENT_TYPE]) {
    const { connection, sent } = answering(encryptAll(), { [E2EE_HEADER]: "1", "content-type": contentType });
    assert.deepEqual(await read(await connection.infer(encrypted())), reply);
    assert.ok(!("e2ee" in sent[0]!), "what decrypts the reply is not handed to the transport");
  }
});

test("a reply without the header is refused, even if its events are encrypted", async () => {
  for (const headers of [{}, { [E2EE_HEADER]: "0" }, { [E2EE_HEADER]: "" }, { [E2EE_HEADER]: "true" }]) {
    for (const events of [encryptAll(), reply]) {
      const { connection, hasLeft } = answering(events, headers as Record<string, string>);
      await assert.rejects(connection.infer(encrypted()), E2eeError);
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(hasLeft(), "the seller can stop");
    }
  }
});

test("a single event that is not encrypted ends the reply, and nothing of it is passed on", async () => {
  const [a, b] = encryptAll() as [E2eeEvent, E2eeEvent];
  const { connection, hasLeft } = answering([a, { type: "delta", text: "injected" }, b], { [E2EE_HEADER]: "1" });
  const seen: StreamEvent[] = [];
  await assert.rejects(async () => {
    for await (const event of await connection.infer(encrypted())) seen.push(event);
  }, E2eeError);
  assert.deepEqual(seen, [reply[0]]);
  assert.ok(hasLeft());
});

test("what is inside an encrypted event is checked like any other event", async () => {
  const odd = encryptAll([{ type: "gift", text: "hello" } as unknown as StreamEvent]);
  const { connection } = answering(odd, { [E2EE_HEADER]: "1" });
  await assert.rejects(async () => read(await connection.infer(encrypted())), ValidationError);
});

test("errors before the reply stay readable", async () => {
  const error = { code: "encryption_key_rotated", message: "Refresh the manifest", retryable: true };
  const { connection } = answering([{ error }], { "content-type": "application/json" }, 409);
  await assert.rejects(connection.infer(encrypted()), { status: 409, code: error.code, retryable: true });
});

test("an encrypted request is not sent without what decrypts its reply, nor the other way round", async () => {
  const { connection, sent } = answering(reply, {});
  const { e2ee, ...withoutDecryptor } = encrypted();
  await assert.rejects(connection.infer(withoutDecryptor), E2eeError);
  await assert.rejects(connection.infer({ headers: {}, body: "{}", e2ee: e2ee! }), E2eeError);
  assert.equal(sent.length, 0);
  assert.deepEqual(await read(await connection.infer({ headers: {}, body: "{}" })), reply, "older sellers");
});

// --- Buyer channel -----------------------------------------------------------

const NOW = 1_798_140_000;
const domain = createWireDomain(
  "Test SDF Network ; September 2015",
  "CDYN742LIOAUQW7VYQTE7SJS5EWTAW7GUJMT2MPUCI7VW5Y5VNQF5WDA",
);
const pricing: PricingNusd = { input: 80, cache_read: 5, cache_write: 100, output: 320, long_context_threshold: 0 };
const buyer = Ed25519Signer.fromSeedHex("07".repeat(32));
const seller = Ed25519Signer.fromSeedHex("08".repeat(32));
const sellerKeys = x25519KeyPairFromPrivateHex(VECTOR.sellerPrivHex);

const openChannel = (encryptionX25519PkHex: string | undefined = sellerKeys.publicKeyHex) =>
  new BuyerChannel({
    signer: buyer,
    buyer: buyer.stellarAddress,
    seller: { address: seller.stellarAddress, ed25519PkHex: seller.publicKeyHex, encryptionX25519PkHex },
    domain,
    maxAmountStroops: 5_000_000n,
    deadlineLedger: 1_060,
    sessionTtlLedgers: 17_280,
    reserveNonce: 0n,
  });

const ask = (text = "a secret prompt", id = "request-1"): CanonicalInferRequest => ({
  request_id: id,
  service_id: "secret/model",
  messages: [{ role: "user", content: [{ type: "text", text }] }],
  max_output_tokens: 100,
});

/** What the seller makes of a request. */
function receive(channel: BuyerChannel, { headers, body: wireBody }: SellerRequest, keys = sellerKeys) {
  const header = readE2eeHeader(headers[E2EE_HEADER]!);
  const auth = decodeHeaderJson(headers[AUTH_HEADER]!, AUTH_HEADER) as { request_id: string; request_hash: string };
  const turn = {
    channelIdHex: channel.channelIdHex,
    requestId: auth.request_id,
    sellerEd25519Pk: seller.publicKeyHex,
  };
  const derived = deriveE2eeKeys({
    sharedSecret: keys.deriveSharedSecret(header.buyer_x25519_pk),
    buyerPkHex: header.buyer_x25519_pk,
    sellerPkHex: keys.publicKeyHex,
    ...turn,
  });
  return {
    header,
    auth,
    plain: decryptInferRequest(derived.reqKey, turn, wireBody),
    encryptor: new E2eeResponseEncryptor(derived.resKey, turn),
  };
}

function bill(channel: BuyerChannel, requestHash: string, change: Partial<SignedReceipt> = {}): SignedReceipt {
  const usage = change.usage ?? { ...ZERO_USAGE, input_tokens: 20, output_tokens: 1 };
  const cost = turnNanodollars(usage, pricing);
  return signReceipt(seller, {
    receipt_version: 1,
    request_id: "request-1",
    channel_id: channel.channelIdHex,
    seller_ed25519_pk: seller.publicKeyHex,
    service_id: "secret/model",
    seq: "1",
    usage,
    pricing_nusd: pricing,
    turn_nusd: String(cost),
    cumulative_nusd: String(cost),
    cumulative_amount_stroops: String(nanodollarsToStroopsCeil(cost)),
    request_hash: requestHash,
    response_hash: new ResponseHasher().digestHex(),
    finish_reason: "stop",
    issued_at_unix: NOW,
    ...change,
  });
}

test("a buyer encrypts with a new key each time and signs what is sent", () => {
  const channel = openChannel();
  const [first, again] = [channel.prepareInfer(ask(), pricing), channel.prepareInfer(ask(), pricing)];
  for (const prepared of [first, again]) {
    const { header, auth, plain } = receive(channel, prepared);
    assert.equal(plain, JSON.stringify(ask()));
    assert.equal(auth.request_hash, sha256Hex(prepared.body));
    assert.equal(header.seller_x25519_pk, sellerKeys.publicKeyHex);
    const visible = [prepared.body, ...Object.values(prepared.headers).map((h) => Buffer.from(h, "base64url").toString())];
    assert.doesNotMatch(visible.join("\n"), /secret/);
    assert.deepEqual(Object.keys(JSON.parse(prepared.body)), ["v", "ct"]);
  }
  assert.notEqual(receive(channel, first).header.buyer_x25519_pk, receive(channel, again).header.buyer_x25519_pk);
  assert.notEqual(first.body, again.body);
  assert.notEqual(first.e2ee, again.e2ee);
});

test("a seller without a key gets plain requests, and one with a bad key gets none", () => {
  const plain = new BuyerChannel({
    signer: buyer,
    buyer: buyer.stellarAddress,
    seller: { address: seller.stellarAddress, ed25519PkHex: seller.publicKeyHex },
    domain,
    maxAmountStroops: 5_000_000n,
    deadlineLedger: 1_060,
    sessionTtlLedgers: 17_280,
    reserveNonce: 0n,
  }).prepareInfer(ask(), pricing);
  assert.equal(plain.body, JSON.stringify(ask()));
  assert.ok(!(E2EE_HEADER in plain.headers) && !("e2ee" in plain));
  for (const key of ["", "00".repeat(32), `01${"00".repeat(31)}`]) {
    assert.throws(() => openChannel(key).prepareInfer(ask(), pricing), key);
  }
});

test("the key of a new manifest can be used on a channel that is already open", () => {
  const channel = openChannel();
  const rotated = generateX25519KeyPair();
  const prepared = channel.prepareInfer(ask(), pricing, rotated.publicKeyHex);
  assert.equal(receive(channel, prepared, rotated).plain, JSON.stringify(ask()));
  assert.throws(() => receive(channel, prepared, sellerKeys), E2eeError);
});

test("the limit on billed input counts the bytes of the plain request, not of the longer encrypted one", () => {
  const plainBytes = Buffer.byteLength(JSON.stringify(ask("é".repeat(500))));
  const accept = (extra: number) => {
    const channel = openChannel();
    const prepared = channel.prepareInfer(ask("é".repeat(500)), pricing);
    assert.ok(Buffer.byteLength(prepared.body) > plainBytes + 1);
    const usage = { ...ZERO_USAGE, input_tokens: maxBillableInputTokens(plainBytes) + extra, output_tokens: 1 };
    channel.acceptReceipt(bill(channel, sha256Hex(prepared.body), { usage }));
    return channel.voucher!.seq;
  };
  assert.equal(accept(0), 1n);
  assert.throws(() => accept(1), /bills more input than was sent/);
});

test("a receipt is for the encrypted body, whichever time it was sent", () => {
  const sendTwice = (second = ask()) => {
    const channel = openChannel();
    const hashes = [ask(), second].map((request) => sha256Hex(channel.prepareInfer(request, pricing).body));
    return { channel, hashes };
  };
  for (const nth of [0, 1]) {
    const { channel, hashes } = sendTwice();
    channel.acceptReceipt(bill(channel, hashes[nth]!));
    assert.equal(channel.voucher!.seq, 1n);
  }
  const { channel, hashes } = sendTwice(ask("something else"));
  assert.throws(() => channel.acceptReceipt(bill(channel, hashes[0]!)), ReceiptError, "another request with this ID");
  assert.throws(() => channel.acceptReceipt(bill(channel, sha256Hex(JSON.stringify(ask())))), ReceiptError);
  assert.equal(channel.voucher, null);
});

/** A seller that answers one turn, and a proxy that may change what it sends. */
function serving(
  channel: BuyerChannel,
  change: (events: object[]) => object[] = (events) => events,
  headers: Record<string, string> = { [E2EE_HEADER]: "1" },
) {
  const ops: string[] = [];
  const connection = new SellerConnection({
    async request(op, request) {
      ops.push(op);
      if (op !== "infer") {
        return { status: 200, headers: {}, body: (async function* () { yield "{}"; })() };
      }
      const { encryptor, auth } = receive(channel, request);
      const hasher = new ResponseHasher();
      for (const event of reply) if (event.type === "delta") hasher.add(event);
      const receipt = bill(channel, auth.request_hash, { response_hash: hasher.digestHex() });
      const events: StreamEvent[] = [...reply, { type: "done", finish_reason: "stop" }, { type: "receipt", receipt }];
      const sent = change(events.map((event) => encryptor.encrypt(event)));
      const chunks = async function* () {
        for (const event of sent) yield formatStreamEvent(event as StreamEvent, SSE_CONTENT_TYPE);
      };
      return { status: 200, headers: { "content-type": SSE_CONTENT_TYPE, ...headers }, body: chunks() };
    },
  });
  return { connection, ops };
}

test("a whole encrypted turn is checked and paid like a plain one", async () => {
  const channel = openChannel();
  const { connection, ops } = serving(channel);
  const events = await read(await channel.infer(connection, ask(), pricing));
  assert.deepEqual(events.map(({ type }) => type), ["delta", "delta", "delta", "done", "receipt"]);
  assert.deepEqual(events.slice(0, 3), reply);
  assert.deepEqual(ops, ["infer", "voucher"]);
  assert.equal(channel.voucher!.cumulativeAmountStroops, 20n, "20 * 80 + 320 nanodollars");
});

test("nothing is paid for a reply that was touched on its way", async () => {
  const cases: [string, (events: object[]) => object[], Record<string, string>?][] = [
    ["header stripped", (events) => events, {}],
    ["replaced by plain text", () => reply],
    ["changed", ([a, b, ...rest]) => [a!, { ...b!, ct: flip((b as E2eeEvent).ct, 0) }, ...rest]],
    ["dropped", ([a, _b, ...rest]) => [a!, ...rest]],
    ["reordered", ([a, b, ...rest]) => [b!, a!, ...rest]],
    ["repeated", ([a, ...rest]) => [a!, a!, ...rest]],
    ["plain event injected", ([a, ...rest]) => [a!, { type: "delta", text: "buy now" }, ...rest]],
  ];
  for (const [what, change, headers] of cases) {
    const channel = openChannel();
    const { connection, ops } = serving(channel, change, headers);
    await assert.rejects(async () => read(await channel.infer(connection, ask(), pricing)), E2eeError, what);
    assert.deepEqual([channel.voucher, ops], [null, ["infer"]], what);
  }
});

// --- Manifest ----------------------------------------------------------------

test("a manifest carries the encryption key under its signature, and is valid without one", () => {
  const base: OfferingManifest = {
    manifest_version: 2,
    seller_address: seller.stellarAddress,
    seller_ed25519_pk: seller.publicKeyHex,
    settlement_chains: ["stellar-testnet"],
    endpoint_mode: "tunnel",
    tunnel_id: tunnelIdFor(seller.publicKeyHex),
    endpoint_url: null,
    offerings: [
      {
        service_id: "secret/model",
        aliases: [],
        protocols: ["openai-chat"],
        modality: "text",
        verification_tier: "community",
        context_length: 32_768,
        max_output_tokens: 8_192,
        pricing_nusd: pricing,
        tee_attestation_url: null,
      },
    ],
    issued_at_unix: NOW,
    ttl_sec: 300,
  };
  const verify = (value: unknown) => verifyManifest(value, { nowUnix: NOW });
  const older = signManifest(seller, base);
  assert.equal("encryption_x25519_pk" in verify(older), false);

  const signed = signManifest(seller, { ...base, encryption_x25519_pk: sellerKeys.publicKeyHex });
  const read = verify(JSON.parse(JSON.stringify(signed)));
  assert.equal(read.encryption_x25519_pk, sellerKeys.publicKeyHex);
  assert.deepEqual(verify(read), read, "what was read still verifies");

  const { encryption_x25519_pk: _key, ...stripped } = signed;
  const attackers = generateX25519KeyPair().publicKeyHex;
  for (const forged of [stripped, { ...signed, encryption_x25519_pk: attackers }, { ...older, encryption_x25519_pk: attackers }]) {
    assert.throws(() => verify(forged), { name: "ManifestError", reason: "bad_signature" });
  }
  for (const key of ["00".repeat(32), "ab", sellerKeys.publicKeyHex.toUpperCase(), "", 7, null]) {
    const bad = signManifest(seller, { ...base, encryption_x25519_pk: key as string });
    assert.throws(() => verify(bad), { name: "ManifestError", reason: "invalid" }, String(key));
  }
});
