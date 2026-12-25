/** `STARCAST_E2EE_V1`: the exact bytes, and everything between buyer and seller that must be refused. */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  AUTH_HEADER,
  BuyerChannel,
  type BuyerRequest,
  type CanonicalInferRequest,
  E2EE_EVENT_PAD_BLOCK,
  E2EE_HEADER,
  E2eeError,
  type E2eeEvent,
  type E2eeKeys,
  E2eeResponseDecryptor,
  E2eeResponseEncryptor,
  Ed25519Signer,
  MAX_BODY_BYTES,
  MAX_E2EE_REQUEST_BYTES,
  NDJSON_CONTENT_TYPE,
  type OfferingManifest,
  type PricingNusd,
  ReceiptError,
  ResponseHasher,
  SSE_CONTENT_TYPE,
  SellerConnection,
  type SellerRequest,
  SellerResponseError,
  type SignedReceipt,
  type StreamEvent,
  ValidationError,
  ZERO_USAGE,
  bytesToHex,
  canonicalHashHex,
  canonicalJson,
  createWireDomain,
  decodeHeaderJson,
  decryptErrorDetails,
  decryptInferRequest,
  deriveE2eeKeys,
  encodeE2eeHeader,
  encodeHeaderJson,
  encryptErrorDetails,
  encryptInferRequest,
  formatStreamEvent,
  generateX25519KeyPair,
  hexToBytes,
  maxBillableInputTokens,
  nanodollarsToStroopsCeil,
  pricingHashHex,
  readE2eeHeader,
  readRequestAuth,
  sha256Hex,
  signManifest,
  signReceipt,
  tunnelIdFor,
  turnNanodollars,
  verifyManifest,
  verifyRequestAuth,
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
  hashKeyHex: "2563429dbddc217ac44cb7a37f27bad2aa4d8659791977845a3e472d74156cad",
  errKeyHex: "053ed4437e69c642527db98028ad7a84cd67bdaf0dec8b89682504a532087ee4",
  reqPlain:
    '{"request_id":"req_e2ee_vector_1","service_id":"Qwen/Qwen3-8B","messages":[{"role":"user","content":[{"type":"text","text":"secret prompt"}]}],"max_output_tokens":32}',
  reqCt:
    "2X1hbD08h2CeqhbRVuFP5zhWOYYTvudsxKDiRLox0ZxX9qkDW+wWt4mNHa0GG18WDvGT4Yl9eAZgfCJHdEFOWR2gXs8p185M5obIu/h/P0ZC4Mt5XN1g3sAuwZxDSBoQX6xmzKvatjdxAzj5B+uJmCnkTwO2fGoAwJ/wfL4HXQ1+Hf9J4E6PMSwzDE5H2j9sOMorooCDiKe5HhY0k806W52r/RcTYrRPfwW8/+nm9cvBnytSqtk=",
  res0Plain: '{"type":"delta","text":"secret reply"}',
  res0Ct: "Cf/f2mbmMsTaUWUlGKJEDLVUYCeaBQ6i0MUyK+pUZwEIzWVzf8xU0Dx5wM87El1WYAU4vGm4qSvQiQ5uP2NXv2nvmuP5q66dE0mOKb2qwgk=",
  res1Plain: '{"type":"done","finish_reason":"stop"}',
  res1Ct: "Lb1aKPDnEdyYbCHmeIr58gXP18kR+5wug2AET6kMBvefoZE7fS7vpMAcLSpX12s4edZpbtgxfho5VS29+dFG9Noe/KrYJL3b2riB9pB+nJc=",
  errCode: "voucher_required",
  errNonceB64: "MzMzMzMzMzMzMzMz",
  errPlain: '{"receipts":[{"seq":"1"}]}',
  errCt: "IXV+/BTtFiGm7HO8KBQ/D5mO1RwUo4kriirdVqY7ujdS4V8PT3SZgl0e",
  pricingCanonical: '{"cache_read":10,"cache_write":80,"input":80,"long_context_threshold":0,"output":240}',
  keyedPricingHashHex: "e28a97719322666fac554ffb7261dffa62810ecbe99c0a57e52e3ea257864f17",
};
const context = {
  channelIdHex: VECTOR.channelIdHex,
  requestId: VECTOR.requestId,
  sellerEd25519Pk: VECTOR.sellerEd25519Pk,
};
const reqKey = hexToBytes(VECTOR.reqKeyHex, 32, "reqKey");
const resKey = hexToBytes(VECTOR.resKeyHex, 32, "resKey");
const hashKey = hexToBytes(VECTOR.hashKeyHex, 32, "hashKey");
const errKey = hexToBytes(VECTOR.errKeyHex, 32, "errKey");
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
    assert.equal(bytesToHex(keys.hashKey), VECTOR.hashKeyHex);
    assert.equal(bytesToHex(keys.errKey), VECTOR.errKeyHex);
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

  const { errCode, errNonceB64, errPlain, errCt } = VECTOR;
  const sealed = { v: 1 as const, nonce: errNonceB64, ct: errCt };
  const nonce = Buffer.from(errNonceB64, "base64");
  assert.deepEqual(encryptErrorDetails(errKey, context, errCode, JSON.parse(errPlain), nonce), sealed);
  assert.deepEqual(decryptErrorDetails(errKey, context, errCode, sealed), JSON.parse(errPlain));

  const prices = JSON.parse(VECTOR.pricingCanonical) as PricingNusd;
  assert.equal(canonicalJson(prices), VECTOR.pricingCanonical);
  assert.equal(pricingHashHex(prices, hashKey), VECTOR.keyedPricingHashHex);
  assert.equal(pricingHashHex(prices), canonicalHashHex(prices), "a plain request keeps the plain hash");
});

test("a keyed hash of a reply is HMAC-SHA256 over the same bytes, and can be read halfway", () => {
  const deltas = ["7391", "é👋", ""].map((text) => ({ type: "delta", text }) as const);
  for (const key of [hashKey, Buffer.alloc(64, 7), Buffer.from("short")]) {
    const keyed = new ResponseHasher(key);
    let bytes = "";
    for (const delta of deltas) {
      keyed.add(delta);
      bytes += `${canonicalJson(delta)}\n`;
      const expected = createHmac("sha256", key).update(bytes, "utf8").digest("hex");
      assert.deepEqual([keyed.digestHex(), keyed.digestHex()], [expected, expected]);
    }
    const plain = new ResponseHasher();
    for (const delta of deltas) plain.add(delta);
    assert.equal(plain.digestHex(), sha256Hex(bytes));
    assert.notEqual(plain.digestHex(), keyed.digestHex());
  }
  assert.throws(() => new ResponseHasher(Buffer.alloc(65)), RangeError);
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

test("a request that would be too long once it is encrypted is refused before that", () => {
  assert.equal(MAX_E2EE_REQUEST_BYTES, 12_582_884);
  const longest = "x".repeat(MAX_E2EE_REQUEST_BYTES);
  const wireBody = encryptInferRequest(reqKey, context, longest);
  assert.ok(wireBody.length <= MAX_BODY_BYTES && wireBody.length > MAX_BODY_BYTES - 4);
  assert.ok(decryptInferRequest(reqKey, context, wireBody) === longest);
  // A key that no cipher takes shows that it does not get as far as encrypting.
  const noKey = new Uint8Array();
  for (const tooLong of [`${longest}x`, "é".repeat(MAX_E2EE_REQUEST_BYTES / 2 + 1)]) {
    assert.throws(() => encryptInferRequest(noKey, context, tooLong), /above 12582884 bytes/);
  }
  assert.throws(() => decryptInferRequest(reqKey, context, " ".repeat(MAX_BODY_BYTES + 1)), /The encrypted request is above/);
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

test("the size of an encrypted event does not tell short tokens apart", () => {
  const sizeOf = (event: StreamEvent) => {
    const [{ ct }] = encryptAll([event]) as [E2eeEvent];
    return Buffer.from(ct, "base64").length - 16;
  };
  const sizes = [1, 4, 8, 10].map((length) => sizeOf({ type: "delta", text: "x".repeat(length) }));
  assert.deepEqual(sizes, [64, 64, 64, 64]);
  // JSON of 63, 64 and 65 bytes, the last two in fewer characters than bytes.
  const around = ["x".repeat(37), `${"x".repeat(36)}é`, `${"x".repeat(37)}é`].map((text) => ({ type: "delta", text }) as const);
  assert.deepEqual(around.map((event) => Buffer.byteLength(JSON.stringify(event))), [63, 64, 65]);
  assert.deepEqual(around.map(sizeOf), [64, 64, 128], "nothing is added to a full block");
  assert.deepEqual(decryptAll(encryptAll(around)), around);
  assert.equal(E2EE_EVENT_PAD_BLOCK, 64);
});

test("a refused event cannot be sent again in the right form", () => {
  const [a] = encryptAll();
  const decryptor = new E2eeResponseDecryptor(resKey, context);
  assert.throws(() => decryptor.decrypt(reply[0]), E2eeError);
  assert.throws(() => decryptor.decrypt(a), E2eeError);
});

// --- Errors ------------------------------------------------------------------

test("the details of an error are for one request and one code only", () => {
  const { errCode: code } = VECTOR;
  const details = { receipts: [{ service_id: "secret/model" }], n: 7 };
  const sealed = encryptErrorDetails(errKey, context, code, details);
  assert.deepEqual(decryptErrorDetails(errKey, context, code, sealed), details);
  assert.notEqual(encryptErrorDetails(errKey, context, code, details).nonce, sealed.nonce, "a new nonce each time");

  const refused = (value: unknown, where = context, as = code, key = errKey) =>
    assert.throws(() => decryptErrorDetails(key, where, as, value), E2eeError, JSON.stringify(value));
  for (const other of otherContexts) refused(sealed, other);
  refused(sealed, context, "price_changed");
  for (const key of [reqKey, resKey, hashKey]) refused(sealed, context, code, key);
  for (const at of [0, -1]) refused({ ...sealed, ct: flip(sealed.ct, at) });
  refused({ ...sealed, nonce: flip(sealed.nonce, 0) });
  for (const nonce of [undefined, "", "AAAA", `${sealed.nonce} `, 7]) refused({ ...sealed, nonce });
  for (const value of [null, "x", [], {}, { ...sealed, v: 2 }, { ...sealed, ct: undefined }]) refused(value);
});

test("padding hides how long the details are, and nobody has to take it off", () => {
  const seal = (details: Record<string, unknown>) =>
    encryptErrorDetails(errKey, context, "price_changed", details, undefined, 256);
  const [cheap, dear] = [{ input: 8 }, { input: 1_000_000 }];
  assert.equal(seal(cheap).ct.length, seal(dear).ct.length);
  assert.deepEqual(decryptErrorDetails(errKey, context, "price_changed", seal(dear)), dear);
});

// --- Connection --------------------------------------------------------------

const KEYS: E2eeKeys = { reqKey, resKey, hashKey, errKey };
const encrypted = (e2ee: BuyerRequest["e2ee"] = { keys: KEYS, context }): BuyerRequest => ({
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

test("encrypted details of a refusal are read for infer and close, and anything wrong with them is no refusal", async () => {
  const code = "voucher_required";
  const e2ee = encryptErrorDetails(errKey, context, code, { receipts: ["r"], message: "Pay 1 receipt" });
  const refuse = (op: "infer" | "close", error: object) => {
    const { connection, sent } = answering([{ error }], { "content-type": "application/json" }, 402);
    return { result: (connection[op] as (request: BuyerRequest) => Promise<unknown>)(encrypted()), sent };
  };
  const good = { code, message: "Pay the last receipts first", retryable: false, e2ee };
  for (const op of ["infer", "close"] as const) {
    const { result, sent } = refuse(op, good);
    await assert.rejects(result, (err) => {
      assert.ok(err instanceof SellerResponseError);
      assert.deepEqual([err.status, err.code, err.message], [402, code, "Pay 1 receipt"]);
      assert.deepEqual(err.details, { receipts: ["r"] });
      return true;
    });
    assert.ok(!("e2ee" in sent[0]!), "the keys are not handed to the transport");
    // What stands beside the encrypted part could be anybody's.
    await assert.rejects(refuse(op, { ...good, receipts: ["forged"], reserved_stroops: "1" }).result, {
      details: { receipts: ["r"] },
    });
    for (const bad of [
      { ...good, code: "price_changed" },
      { ...good, e2ee: { ...e2ee, ct: flip(e2ee.ct, 2) } },
      { ...good, e2ee: null },
      { ...good, e2ee: "x" },
    ]) {
      await assert.rejects(refuse(op, bad).result, E2eeError);
    }
  }
});

test("an encrypted request is not sent without what decrypts its reply, nor the other way round", async () => {
  const { connection, sent } = answering(reply, {});
  const { e2ee, ...withoutKeys } = encrypted();
  for (const op of ["infer", "close"] as const) {
    await assert.rejects(connection[op](withoutKeys), E2eeError);
    await assert.rejects(connection[op]({ headers: {}, body: "{}", e2ee: e2ee! }), E2eeError);
  }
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

/** Null for a seller that has no key. */
const openChannel = (key: string | null = sellerKeys.publicKeyHex) =>
  new BuyerChannel({
    signer: buyer,
    buyer: buyer.stellarAddress,
    seller: {
      address: seller.stellarAddress,
      ed25519PkHex: seller.publicKeyHex,
      ...(key === null ? {} : { encryptionX25519PkHex: key }),
    },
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
  const auth = decodeHeaderJson(headers[AUTH_HEADER]!, AUTH_HEADER) as Record<"request_id" | "request_hash" | "pricing_hash", string>;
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
    turn,
    keys: derived,
    /** Throws for a `close`, whose body is not encrypted. */
    get plain() {
      return decryptInferRequest(derived.reqKey, turn, wireBody);
    },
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
    const { header, auth, plain, keys } = receive(channel, prepared);
    assert.equal(plain, JSON.stringify(ask()));
    assert.equal(auth.pricing_hash, pricingHashHex(pricing, keys.hashKey));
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

test("the buyer signs the encryption header of every infer and close, and none where there is none", async () => {
  const sent: SellerRequest[] = [];
  const connection = new SellerConnection({
    async request(_op, request) {
      sent.push(request);
      return { status: 200, headers: {}, body: (async function* () { yield "{}"; })() };
    },
  });
  for (const key of [sellerKeys.publicKeyHex, null]) {
    const channel = openChannel(key);
    sent.push(channel.prepareInfer(ask(), pricing));
    await channel.close(connection);
    for (const { headers } of sent.splice(0)) {
      const auth = readRequestAuth(decodeHeaderJson(headers[AUTH_HEADER]!, AUTH_HEADER));
      const header = headers[E2EE_HEADER];
      assert.deepEqual([header !== undefined, "e2ee_hash" in auth], [key !== null, key !== null], auth.op);
      assert.equal(auth.e2ee_hash, header && sha256Hex(header), auth.op);
      assert.ok(verifyRequestAuth(buyer.publicKeyHex, auth), auth.op);
      const { e2ee_hash: _hash, ...bare } = auth;
      assert.equal(verifyRequestAuth(buyer.publicKeyHex, bare), key === null, "it cannot be taken out");
      assert.ok(!verifyRequestAuth(buyer.publicKeyHex, { ...auth, e2ee_hash: "ab".repeat(32) }), auth.op);
      for (const bad of [null, "", 1, "ab".repeat(31), "AB".repeat(32), ["ab".repeat(32)]]) {
        assert.throws(() => readRequestAuth({ ...auth, e2ee_hash: bad }), /auth\.e2ee_hash must be 64 lowercase hex/);
      }
    }
  }
});

test("a seller without a key gets plain requests, and one with a bad key gets none", () => {
  const plain = openChannel(null).prepareInfer(ask(), pricing);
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
  assert.throws(() => receive(channel, prepared, sellerKeys).plain, E2eeError);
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
  /** An answer that somebody on the way gives in place of the seller's. */
  forge: () => { status: number; error: object } | undefined = () => undefined,
) {
  /** Requests that the seller has run, and will bill. */
  const taken: string[] = [];
  const unpaid: SignedReceipt[] = [];
  const ops: string[] = [];
  const connection = new SellerConnection({
    async request(op, request) {
      ops.push(op);
      if (op !== "infer") {
        return { status: 200, headers: {}, body: (async function* () { yield "{}"; })() };
      }
      const { encryptor, auth, keys, turn } = receive(channel, request);
      const hasher = new ResponseHasher(keys.hashKey);
      for (const event of reply) if (event.type === "delta") hasher.add(event);
      const refuse = (status: number, error: object) => ({
        status,
        headers: { "content-type": "application/json" },
        body: (async function* () { yield JSON.stringify({ error }); })(),
      });
      if (taken.includes(auth.request_id)) return refuse(409, { code: "duplicate_request", message: "", retryable: false });
      const cost = turnNanodollars({ ...ZERO_USAGE, input_tokens: 20, output_tokens: 1 }, pricing);
      if (unpaid.length > 0 && !ops.includes("voucher")) {
        const code = "voucher_required";
        const e2ee = encryptErrorDetails(keys.errKey, turn, code, { receipts: unpaid });
        return refuse(402, { code, message: "Pay the last receipts first", retryable: false, e2ee });
      }
      taken.push(auth.request_id);
      const total = cost * BigInt(taken.length);
      const receipt = bill(channel, auth.request_hash, {
        request_id: auth.request_id,
        seq: String(taken.length),
        cumulative_nusd: String(total),
        cumulative_amount_stroops: String(nanodollarsToStroopsCeil(total)),
        response_hash: hasher.digestHex(),
      });
      const forged = forge();
      if (forged) {
        unpaid.push(receipt);
        return refuse(forged.status, forged.error);
      }
      const events: StreamEvent[] = [...reply, { type: "done", finish_reason: "stop" }, { type: "receipt", receipt }];
      const sent = change(events.map((event) => encryptor.encrypt(event)));
      const chunks = async function* () {
        for (const event of sent) yield formatStreamEvent(event as StreamEvent, SSE_CONTENT_TYPE);
      };
      return { status: 200, headers: { "content-type": SSE_CONTENT_TYPE, ...headers }, body: chunks() };
    },
  });
  return { connection, ops, taken };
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

test("a reply that is cut off after any event is not taken for a whole one", async () => {
  for (let kept = 0; kept < 5; kept++) {
    const channel = openChannel();
    const { connection, ops } = serving(channel, (events) => events.slice(0, kept));
    const seen: StreamEvent[] = [];
    await assert.rejects(async () => {
      for await (const event of await channel.infer(connection, ask(), pricing)) seen.push(event);
    }, /The reply ended before a receipt arrived/);
    assert.deepEqual([seen.length, channel.voucher, ops], [kept, null, ["infer"]]);
  }
});

test("a reply without a receipt is whole if the seller says why", async () => {
  const channel = openChannel();
  const failure: StreamEvent = { type: "error", error: { code: "upstream_error", message: "Out of memory", retryable: true } };
  const connection = new SellerConnection({
    async request(_op, request) {
      const event = formatStreamEvent(receive(channel, request).encryptor.encrypt(failure), SSE_CONTENT_TYPE);
      return { status: 200, headers: { [E2EE_HEADER]: "1" }, body: (async function* () { yield event; })() };
    },
  });
  assert.deepEqual(await read(await channel.infer(connection, ask(), pricing)), [failure]);
});

test("a made-up refusal does not keep the buyer from paying for the turn, and so from all later ones", async () => {
  for (const [status, code] of [[409, "encryption_key_rotated"], [402, "price_changed"], [400, "invalid_request"]] as const) {
    let forged: ReturnType<NonNullable<Parameters<typeof serving>[3]>> = {
      status,
      error: { code, message: "Not from the seller", retryable: true },
    };
    const channel = openChannel();
    const { connection, taken } = serving(channel, undefined, undefined, () => forged);
    await assert.rejects(channel.infer(connection, ask(), pricing), { status, code });
    assert.deepEqual(taken, ["request-1"], "the seller did run it");
    forged = undefined;
    // The same ID is refused, and a new one is served once the first receipt is paid.
    const events = await read(await channel.infer(connection, ask("a secret prompt", "request-2"), pricing));
    assert.equal(events.at(-1)!.type, "receipt");
    assert.deepEqual([channel.voucher!.seq, taken], [2n, ["request-1", "request-2"]], code);
  }
});

test("a made-up demand for payment does not make the seller run a request twice", async () => {
  let isFirst = true;
  const forge = () => {
    if (!isFirst) return undefined;
    isFirst = false;
    return { status: 402, error: { code: "voucher_required", message: "Pay", retryable: false, receipts: [] } };
  };
  const channel = openChannel();
  const { connection, taken } = serving(channel, undefined, undefined, forge);
  await assert.rejects(channel.infer(connection, ask(), pricing), { code: "duplicate_request" });
  assert.deepEqual(taken, ["request-1"]);
});

test("close names a new key of the buyer, and the seller's current one if it is given", async () => {
  const channel = openChannel();
  const rotated = generateX25519KeyPair();
  const receipts = ["one of an encrypted turn"];
  for (const [keys, key] of [[sellerKeys, undefined], [rotated, rotated.publicKeyHex]] as const) {
    const connection = new SellerConnection({
      async request(op, request) {
        assert.equal(op, "close");
        assert.deepEqual(JSON.parse(request.body), { channel_id: channel.channelIdHex });
        const { header, auth, keys: derived, turn } = receive(channel, request, keys);
        assert.equal(header.seller_x25519_pk, keys.publicKeyHex);
        assert.equal(auth.request_hash, sha256Hex(request.body));
        assert.equal(auth.pricing_hash, undefined);
        const code = "voucher_required";
        const e2ee = encryptErrorDetails(derived.errKey, turn, code, { receipts });
        const text = JSON.stringify({ error: { code, message: "Pay the last receipts first", retryable: false, e2ee } });
        return { status: 402, headers: {}, body: (async function* () { yield text; })() };
      },
    });
    await assert.rejects(channel.close(connection, undefined, key), { code: "voucher_required", details: { receipts } });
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
