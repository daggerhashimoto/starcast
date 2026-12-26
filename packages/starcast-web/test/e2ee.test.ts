/** `STARCAST_E2EE_V1`: the canonical vector, both directions against the reference, and refusals. */

import assert from "node:assert/strict";
import { test } from "node:test";
import * as reference from "../../starcast-protocol/src/e2ee.js";
import * as referenceMessages from "../../starcast-protocol/src/messages.js";
import { bytesToHex, canonicalJson, hexToBytes, sha256Hex, toBase64, utf8Length } from "../src/lib/bytes.js";
import {
  type E2eeContext,
  E2eeError,
  E2eeResponseDecryptor,
  E2eeResponseEncryptor,
  E2EE_EVENT_PAD_BLOCK,
  MAX_E2EE_REQUEST_BYTES,
  decryptErrorDetails,
  decryptInferRequest,
  deriveE2eeKeys,
  e2eeHashHex,
  encodeE2eeHeader,
  encryptErrorDetails,
  encryptInferRequest,
  exportX25519PublicKey,
  generateX25519KeyPair,
  importX25519PublicKey,
  readE2eeHeader,
  readX25519PublicKey,
  startE2eeCall,
  x25519KeyPairFromPrivateHex,
} from "../src/lib/e2ee.js";
import { ResponseHasher, pricingHashHex } from "../src/lib/protocol.js";
import { ValidationError } from "../src/lib/validate.js";

/** Section 8 of the specification, word for word. */
const V = {
  buyerPrivHex: "1111111111111111111111111111111111111111111111111111111111111111",
  sellerPrivHex: "2222222222222222222222222222222222222222222222222222222222222222",
  buyerPkHex: "7b4e909bbe7ffe44c465a220037d608ee35897d31ef972f07f74892cb0f73f13",
  sellerPkHex: "0faa684ed28867b97f4a6a2dee5df8ce974e76b7018e3f22a1c4cf2678570f20",
  sellerEd25519Pk: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  channelIdHex: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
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
  res0PaddedLen: 64,
  res0Ct:
    "Cf/f2mbmMsTaUWUlGKJEDLVUYCeaBQ6i0MUyK+pUZwEIzWVzf8xU0Dx5wM87El1WYAU4vGm4qSvQiQ5uP2NXv2nvmuP5q66dE0mOKb2qwgk=",
  res1Plain: '{"type":"done","finish_reason":"stop"}',
  res1PaddedLen: 64,
  res1Ct:
    "Lb1aKPDnEdyYbCHmeIr58gXP18kR+5wug2AET6kMBvefoZE7fS7vpMAcLSpX12s4edZpbtgxfho5VS29+dFG9Noe/KrYJL3b2riB9pB+nJc=",
  errCode: "voucher_required",
  errNonceB64: "MzMzMzMzMzMzMzMz",
  errPlain: '{"receipts":[{"seq":"1"}]}',
  errCt: "IXV+/BTtFiGm7HO8KBQ/D5mO1RwUo4kriirdVqY7ujdS4V8PT3SZgl0e",
  pricingCanonical: '{"cache_read":10,"cache_write":80,"input":80,"long_context_threshold":0,"output":240}',
  keyedPricingHashHex: "e28a97719322666fac554ffb7261dffa62810ecbe99c0a57e52e3ea257864f17",
} as const;

const context: E2eeContext = {
  channelIdHex: V.channelIdHex,
  requestId: V.requestId,
  sellerEd25519Pk: V.sellerEd25519Pk,
};
const key = (hex: string) => hexToBytes(hex, 32, "key");
const reasonIs = (reason: E2eeError["reason"]) => (err: unknown) =>
  err instanceof E2eeError && err.reason === reason;

test("canonical vector: keys", async () => {
  const buyer = await x25519KeyPairFromPrivateHex(V.buyerPrivHex);
  const seller = await x25519KeyPairFromPrivateHex(V.sellerPrivHex);
  assert.equal(buyer.publicKeyHex, V.buyerPkHex);
  assert.equal(seller.publicKeyHex, V.sellerPkHex);
  const sharedSecret = await buyer.deriveSharedSecret(V.sellerPkHex);
  assert.equal(bytesToHex(sharedSecret), V.sharedSecretHex);
  assert.equal(bytesToHex(await seller.deriveSharedSecret(V.buyerPkHex)), V.sharedSecretHex);

  const keys = await deriveE2eeKeys({ sharedSecret, ...V });
  assert.equal(bytesToHex(keys.reqKey), V.reqKeyHex);
  assert.equal(bytesToHex(keys.resKey), V.resKeyHex);
  assert.equal(bytesToHex(keys.hashKey), V.hashKeyHex);
  assert.equal(bytesToHex(keys.errKey), V.errKeyHex);
});

test("canonical vector: request", async () => {
  const body = await encryptInferRequest(key(V.reqKeyHex), context, V.reqPlain);
  assert.equal(body, JSON.stringify({ v: 1, ct: V.reqCt }));
  assert.equal(await decryptInferRequest(key(V.reqKeyHex), context, body), V.reqPlain);
});

test("canonical vector: reply events", async () => {
  const encryptor = new E2eeResponseEncryptor(key(V.resKeyHex), context);
  const events = [
    { plain: V.res0Plain, ct: V.res0Ct, paddedLen: V.res0PaddedLen },
    { plain: V.res1Plain, ct: V.res1Ct, paddedLen: V.res1PaddedLen },
  ];
  const decryptor = new E2eeResponseDecryptor(key(V.resKeyHex), context);
  for (const [seq, { plain, ct, paddedLen }] of events.entries()) {
    const event = await encryptor.encrypt(JSON.parse(plain) as { type: string });
    assert.deepEqual(event, { type: "e2ee", seq, ct });
    assert.equal(atob(ct).length - 16, paddedLen);
    assert.deepEqual(await decryptor.decrypt(event), JSON.parse(plain));
  }
});

test("canonical vector: error details", async () => {
  const nonce = Uint8Array.from(atob(V.errNonceB64), (char) => char.charCodeAt(0));
  const details = JSON.parse(V.errPlain) as Record<string, unknown>;
  const sealed = await encryptErrorDetails(key(V.errKeyHex), context, V.errCode, details, nonce);
  assert.deepEqual(sealed, { v: 1, nonce: V.errNonceB64, ct: V.errCt });
  assert.deepEqual(await decryptErrorDetails(key(V.errKeyHex), context, V.errCode, sealed), details);
});

test("canonical vector: keyed pricing hash", async () => {
  const pricing = { input: 80, cache_read: 10, cache_write: 80, output: 240, long_context_threshold: 0 };
  assert.equal(canonicalJson(pricing), V.pricingCanonical);
  assert.equal(await pricingHashHex(pricing, key(V.hashKeyHex)), V.keyedPricingHashHex);
  assert.equal(await pricingHashHex(pricing), await sha256Hex(V.pricingCanonical));
});

test("the reference seller reads our request, and we read its reply and its errors", async () => {
  const seller = reference.generateX25519KeyPair();
  const { header, turn } = await startE2eeCall(seller.publicKeyHex, context);
  const sent = reference.readE2eeHeader(header);
  assert.equal(sent.seller_x25519_pk, seller.publicKeyHex);
  const theirs = reference.deriveE2eeKeys({
    sharedSecret: seller.deriveSharedSecret(sent.buyer_x25519_pk),
    buyerPkHex: sent.buyer_x25519_pk,
    sellerPkHex: sent.seller_x25519_pk,
    channelIdHex: context.channelIdHex,
    requestId: context.requestId,
  });

  const prompt = JSON.stringify({ text: "Grüße, 世界 🌍" });
  const body = await encryptInferRequest(turn.keys.reqKey, context, prompt);
  // Not a letter of base64, so it cannot be there by chance.
  assert.ok(!body.includes("ü"));
  assert.equal(reference.decryptInferRequest(theirs.reqKey, context, body), prompt);

  const encryptor = new reference.E2eeResponseEncryptor(theirs.resKey, context);
  const decryptor = new E2eeResponseDecryptor(turn.keys.resKey, context);
  const ours = new ResponseHasher(turn.keys.hashKey);
  const reply = new referenceMessages.ResponseHasher(theirs.hashKey);
  for (const text of ["", "a", "Grüße 🌍", "x".repeat(500)]) {
    const event = { type: "delta" as const, text };
    reply.add(event);
    const read = await decryptor.decrypt(encryptor.encrypt(event));
    assert.deepEqual(read, event);
    ours.add(read as typeof event);
  }
  assert.equal(await ours.digestHex(), reply.digestHex());

  const details = { message: "Pay first", receipts: [] };
  const sealed = reference.encryptErrorDetails(theirs.errKey, context, "voucher_required", details);
  assert.deepEqual(await decryptErrorDetails(turn.keys.errKey, context, "voucher_required", sealed), details);
});

test("every request gets a key pair of its own", async () => {
  const seller = await generateX25519KeyPair();
  const [a, b] = await Promise.all([
    startE2eeCall(seller.publicKeyHex, context),
    startE2eeCall(seller.publicKeyHex, context),
  ]);
  assert.notEqual(a.header, b.header);
  assert.notDeepEqual(a.turn.keys.reqKey, b.turn.keys.reqKey);
});

test("e2ee_hash is the SHA-256 of the header exactly as it is sent", async () => {
  const header = encodeE2eeHeader(V.buyerPkHex, V.sellerPkHex);
  assert.equal(header, reference.encodeE2eeHeader(V.buyerPkHex, V.sellerPkHex));
  assert.equal(await e2eeHashHex(header), await sha256Hex(header));
  assert.deepEqual(readE2eeHeader(header), {
    v: 1,
    buyer_x25519_pk: V.buyerPkHex,
    seller_x25519_pk: V.sellerPkHex,
  });
});

test("public keys go in and out of WebCrypto unchanged", async () => {
  const pair = (await crypto.subtle.generateKey("X25519", false, ["deriveBits"])) as CryptoKeyPair;
  const hex = await exportX25519PublicKey(pair.publicKey);
  assert.equal(hex, bytesToHex(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))));
  assert.equal((await importX25519PublicKey(hex)).type, "public");
});

test("refuses keys of small order, with and without the bit that X25519 ignores", async () => {
  const pair = await generateX25519KeyPair();
  const points = [
    "00".repeat(32),
    `01${"00".repeat(31)}`,
    "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
    "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
    `ec${"ff".repeat(30)}7f`,
    `ed${"ff".repeat(30)}7f`,
    `ee${"ff".repeat(30)}7f`,
  ];
  for (const point of points) {
    const withTopBit = point.slice(0, 62) + (Number.parseInt(point.slice(62), 16) | 0x80).toString(16);
    for (const bad of [point, withTopBit]) {
      assert.throws(() => readX25519PublicKey(bad, "key"), ValidationError);
      await assert.rejects(pair.deriveSharedSecret(bad), reasonIs("bad_key"));
      // The reference agrees that no secret comes out of it.
      assert.throws(() => reference.generateX25519KeyPair().deriveSharedSecret(bad));
    }
  }
  for (const bad of [null, "", "zz".repeat(32), V.sellerPkHex.toUpperCase(), V.sellerPkHex.slice(2)]) {
    assert.throws(() => readX25519PublicKey(bad, "key"), ValidationError);
  }
});

test("refuses a changed, moved or repeated event", async () => {
  const encryptor = new E2eeResponseEncryptor(key(V.resKeyHex), context);
  const first = await encryptor.encrypt({ type: "usage" });
  const second = await encryptor.encrypt({ type: "done" });
  const fresh = (over: Partial<E2eeContext> = {}) =>
    new E2eeResponseDecryptor(key(V.resKeyHex), { ...context, ...over });

  await assert.rejects(fresh().decrypt(second), reasonIs("bad_message"), "out of order");
  await assert.rejects(fresh().decrypt({ ...second, seq: 0 }), reasonIs("bad_message"), "renumbered");
  await assert.rejects(fresh({ requestId: "another_request" }).decrypt(first), reasonIs("bad_message"));
  await assert.rejects(fresh({ channelIdHex: "cc".repeat(32) }).decrypt(first), reasonIs("bad_message"));
  await assert.rejects(fresh({ sellerEd25519Pk: "dd".repeat(32) }).decrypt(first), reasonIs("bad_message"));
  const flipped = `${first.ct[0] === "A" ? "B" : "A"}${first.ct.slice(1)}`;
  await assert.rejects(fresh().decrypt({ ...first, ct: flipped }), reasonIs("bad_message"));

  const twice = fresh();
  await twice.decrypt(first);
  await assert.rejects(twice.decrypt(first), reasonIs("bad_message"), "repeated");
});

test("refuses an event in the clear, and does not let the next one take its place", async () => {
  const encryptor = new E2eeResponseEncryptor(key(V.resKeyHex), context);
  const decryptor = new E2eeResponseDecryptor(key(V.resKeyHex), context);
  for (const value of [{ type: "delta", text: "hi" }, null, "e2ee"]) {
    await assert.rejects(
      new E2eeResponseDecryptor(key(V.resKeyHex), context).decrypt(value),
      reasonIs("downgraded"),
    );
  }
  await assert.rejects(decryptor.decrypt({ type: "delta", text: "hi" }), reasonIs("downgraded"));
  await assert.rejects(decryptor.decrypt(await encryptor.encrypt({ type: "usage" })), reasonIs("bad_message"));
});

test("accepts base64 only in its one right form", async () => {
  const open = (ct: unknown) =>
    new E2eeResponseDecryptor(key(V.resKeyHex), context).decrypt({ type: "e2ee", seq: 0, ct });
  assert.deepEqual(await open(V.res0Ct), JSON.parse(V.res0Plain));
  const bad = [
    V.res0Ct.slice(0, -1),
    `${V.res0Ct}\n`,
    ` ${V.res0Ct}`,
    V.res0Ct.replaceAll("/", "_"),
    toBase64(new Uint8Array(15)),
    "",
    undefined,
    7,
  ];
  for (const ct of bad) await assert.rejects(open(ct), reasonIs("bad_message"));
});

test("an error's details hold only for its own code and request", async () => {
  const sealed = await encryptErrorDetails(key(V.errKeyHex), context, "price_changed", { a: 1 });
  const read = (code: string, value: unknown, over: Partial<E2eeContext> = {}) =>
    decryptErrorDetails(key(V.errKeyHex), { ...context, ...over }, code, value);
  assert.deepEqual(await read("price_changed", sealed), { a: 1 });
  await assert.rejects(read("voucher_required", sealed), reasonIs("bad_message"));
  await assert.rejects(read("price_changed", sealed, { requestId: "another_request" }), reasonIs("bad_message"));
  for (const bad of [null, {}, { ...sealed, v: 2 }, { ...sealed, nonce: "AAAA" }, { ...sealed, ct: "AAAA" }]) {
    await assert.rejects(read("price_changed", bad), reasonIs("bad_message"));
  }
  const again = await encryptErrorDetails(key(V.errKeyHex), context, "price_changed", { a: 1 });
  assert.notEqual(again.nonce, sealed.nonce);
});

test("pads by bytes, not by characters", async () => {
  const encryptor = new E2eeResponseEncryptor(key(V.resKeyHex), context);
  for (const text of ["", "é".repeat(20), "🌍".repeat(33)]) {
    const { ct } = await encryptor.encrypt({ type: "delta", text } as { type: string });
    const plainLen = atob(ct).length - 16;
    assert.equal(plainLen % E2EE_EVENT_PAD_BLOCK, 0);
    assert.ok(plainLen - utf8Length(JSON.stringify({ type: "delta", text })) < E2EE_EVENT_PAD_BLOCK);
  }
});

test("a request that would not fit once encrypted is refused before anything is sent", async () => {
  assert.equal(MAX_E2EE_REQUEST_BYTES, reference.MAX_E2EE_REQUEST_BYTES);
  await assert.rejects(
    encryptInferRequest(key(V.reqKeyHex), context, "x".repeat(MAX_E2EE_REQUEST_BYTES + 1)),
    ValidationError,
  );
});
