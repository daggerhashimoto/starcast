/** `STARCAST_E2EE_V1`: the wire format, and whole turns past a directory that reads and meddles. */

import assert from "node:assert/strict";
import { createCipheriv, createHash, createHmac } from "node:crypto";
import { after, test } from "node:test";
import { MemoryChannelStore, hashHex } from "../v2_channel.js";
import {
  E2EE_EVENT_PAD_BLOCK,
  E2EE_HEADER,
  E2eeError,
  type E2eeErrorCode,
  type E2eeRequestHeader,
  E2eeResponseDecryptor,
  E2eeResponseEncryptor,
  MAX_E2EE_REQUEST_BYTES,
  checkEncryptable,
  decryptErrorDetails,
  decryptInferRequest,
  deriveE2eeKeys,
  deriveSharedSecret,
  encryptErrorDetails,
  encryptInferRequest,
  encryptTurn,
  generateX25519KeyPair,
  x25519KeyPairFromPrivateHex,
} from "../v2_e2ee.js";
import {
  AUTH_HEADER,
  type DeltaEvent,
  type RequestAuth,
  ResponseHasher,
  type SellerCall,
  SellerConnection,
  type SignedOfferingManifest,
  type SignedReceipt,
  type SignedRequestAuth,
  decodeHeaderJson,
  encodeHeaderJson,
  pricingHashHex,
  readRequestAuth,
  receiptHashHex,
  signManifest,
  signRequestAuth,
  verifyManifest,
  verifyRequestAuth,
} from "../v2_protocol.js";
import { type RunningV2Proxy, startV2Proxy } from "../v2_proxy.js";
import {
  DirectoryDiscoveryAdapter,
  RouteError,
  type RouteRequest,
  type V2Router,
  findEncryptionKey,
} from "../v2_router.js";
import { MAX_BODY_BYTES, type SpendingAuthJson, ValidationError, canonicalHashHex, canonicalJson } from "../v2_wire.js";
import {
  Market,
  type MockSeller,
  PRICING,
  REQUEST,
  type SellerOptions,
  type Tapped,
  UNSIGNED_KEY,
  failsWith,
  read,
  say,
  until,
} from "./market.js";

const markets: Market[] = [];
const proxies: RunningV2Proxy[] = [];
after(async () => {
  await Promise.all(proxies.map((proxy) => proxy.shutdown()));
  await Promise.all(markets.map((market) => market.close()));
});

async function open(sellers: SellerOptions[] = [{ e2ee: true }]) {
  const market = await Market.open(undefined, sellers);
  markets.push(market);
  return market;
}

/** A dearer second seller, so the first one is asked first. */
const DEARER: SellerOptions = {
  offering: { pricing_nusd: { ...PRICING, input: 400, cache_write: 500, output: 2_000 } },
  script: () => ({ deltas: say("second") }),
};

const isE2eeError = (code: E2eeErrorCode, message = /./) => (err: unknown) => {
  assert.ok(err instanceof E2eeError, String(err));
  assert.equal(err.code, code, err.message);
  assert.match(err.message, message);
  return true;
};

// ---------------------------------------------------------------------------
// Wire format
// ---------------------------------------------------------------------------

/** From the specification. `packages/starcast-protocol` has to match it too. */
const VECTOR = {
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
  res0Ct: "Cf/f2mbmMsTaUWUlGKJEDLVUYCeaBQ6i0MUyK+pUZwEIzWVzf8xU0Dx5wM87El1WYAU4vGm4qSvQiQ5uP2NXv2nvmuP5q66dE0mOKb2qwgk=",
  res1Plain: '{"type":"done","finish_reason":"stop"}',
  res1PaddedLen: 64,
  res1Ct: "Lb1aKPDnEdyYbCHmeIr58gXP18kR+5wug2AET6kMBvefoZE7fS7vpMAcLSpX12s4edZpbtgxfho5VS29+dFG9Noe/KrYJL3b2riB9pB+nJc=",
  errCode: "voucher_required",
  errNonceB64: "MzMzMzMzMzMzMzMz",
  errPlain: '{"receipts":[{"seq":"1"}]}',
  errCt: "IXV+/BTtFiGm7HO8KBQ/D5mO1RwUo4kriirdVqY7ujdS4V8PT3SZgl0e",
  pricingCanonical: '{"cache_read":10,"cache_write":80,"input":80,"long_context_threshold":0,"output":240}',
  keyedPricingHashHex: "e28a97719322666fac554ffb7261dffa62810ecbe99c0a57e52e3ea257864f17",
};
const TURN = {
  channelIdHex: VECTOR.channelIdHex,
  requestId: VECTOR.requestId,
  sellerEd25519Pk: VECTOR.sellerEd25519Pk,
};
const OTHER_TURNS = [
  { ...TURN, channelIdHex: "bc".repeat(32) },
  { ...TURN, requestId: "req_e2ee_vector_2" },
  { ...TURN, sellerEd25519Pk: "ab".repeat(32) },
];
const REQ_KEY = Buffer.from(VECTOR.reqKeyHex, "hex");
const RES_KEY = Buffer.from(VECTOR.resKeyHex, "hex");
const HASH_KEY = Buffer.from(VECTOR.hashKeyHex, "hex");
const ERR_KEY = Buffer.from(VECTOR.errKeyHex, "hex");
const ERR = { v: 1, nonce: VECTOR.errNonceB64, ct: VECTOR.errCt };
const RES_0 = { type: "e2ee", seq: 0, ct: VECTOR.res0Ct };
const RES_1 = { type: "e2ee", seq: 1, ct: VECTOR.res1Ct };

/** Spellings that a lenient base64 reader would take for `ct`. */
const respelled = (ct: string) => [
  ` ${ct}`,
  `${ct}\n`,
  `${ct.slice(0, 8)}!${ct.slice(8)}`,
  ct.replaceAll("+", "-").replaceAll("/", "_"),
  `${ct}=`,
];
/** Length of what is inside a ciphertext. */
const plainBytes = (ct: string) => Buffer.from(ct, "base64").length - 16;
/** Changes one bit of byte `at`, counted from the end if it is negative. */
function flip(ct: string, at: number): string {
  const raw = Buffer.from(ct, "base64");
  raw[at < 0 ? raw.length + at : at] ^= 1;
  return raw.toString("base64");
}

test("the vector of the specification matches bit for bit, in both directions", () => {
  const buyer = x25519KeyPairFromPrivateHex(VECTOR.buyerPrivHex);
  const seller = x25519KeyPairFromPrivateHex(VECTOR.sellerPrivHex);
  assert.equal(buyer.publicKeyHex, VECTOR.buyerPkHex);
  assert.equal(seller.publicKeyHex, VECTOR.sellerPkHex);
  const sharedSecret = deriveSharedSecret(buyer.privateKey, seller.publicKeyHex);
  assert.equal(sharedSecret.toString("hex"), VECTOR.sharedSecretHex);
  assert.deepEqual(deriveSharedSecret(seller.privateKey, buyer.publicKeyHex), sharedSecret);
  const { reqKey, resKey, hashKey, errKey } = deriveE2eeKeys({ sharedSecret, ...VECTOR });
  assert.equal(reqKey.toString("hex"), VECTOR.reqKeyHex);
  assert.equal(resKey.toString("hex"), VECTOR.resKeyHex);
  assert.equal(hashKey.toString("hex"), VECTOR.hashKeyHex);
  assert.equal(errKey.toString("hex"), VECTOR.errKeyHex);

  const wireBody = encryptInferRequest(VECTOR.reqPlain, reqKey, TURN);
  assert.equal(wireBody, `{"v":1,"ct":"${VECTOR.reqCt}"}`);
  assert.equal(decryptInferRequest(wireBody, reqKey, TURN), VECTOR.reqPlain);

  const encryptor = new E2eeResponseEncryptor(resKey, TURN);
  assert.deepEqual(encryptor.encrypt(JSON.parse(VECTOR.res0Plain)), RES_0);
  assert.deepEqual(encryptor.encrypt(JSON.parse(VECTOR.res1Plain)), RES_1);
  const decryptor = new E2eeResponseDecryptor(resKey, TURN);
  assert.equal(JSON.stringify(decryptor.decrypt(RES_0)), VECTOR.res0Plain);
  assert.equal(JSON.stringify(decryptor.decrypt(RES_1)), VECTOR.res1Plain);
  assert.equal(plainBytes(VECTOR.res0Ct), VECTOR.res0PaddedLen);
  assert.equal(plainBytes(VECTOR.res1Ct), VECTOR.res1PaddedLen);

  const nonce = Buffer.from(VECTOR.errNonceB64, "base64");
  assert.deepEqual(encryptErrorDetails(JSON.parse(VECTOR.errPlain), errKey, TURN, VECTOR.errCode, nonce), ERR);
  assert.equal(JSON.stringify(decryptErrorDetails(ERR, errKey, TURN, VECTOR.errCode)), VECTOR.errPlain);

  const pricing = JSON.parse(VECTOR.pricingCanonical);
  assert.equal(canonicalJson(pricing), VECTOR.pricingCanonical);
  assert.equal(pricingHashHex(pricing, hashKey), VECTOR.keyedPricingHashHex);
  assert.equal(pricingHashHex(pricing), canonicalHashHex(pricing), "plaintext turns keep the plain hash");
});

test("the hash of a reply is keyed for encrypted turns, over the same bytes", () => {
  const deltas: DeltaEvent[] = [...say("a", "é\n"), { type: "delta", reasoning: "b" }];
  const bytes = deltas.map((delta) => `${canonicalJson(delta)}\n`).join("");
  for (const [key, expected] of [
    [undefined, createHash("sha256").update(bytes).digest("hex")],
    [HASH_KEY, createHmac("sha256", HASH_KEY).update(bytes).digest("hex")],
  ] as const) {
    const hasher = new ResponseHasher(key);
    for (const delta of deltas) hasher.add(delta);
    assert.equal(hasher.digestHex(), expected);
    // Asked for at the end of the reply and again for its receipt.
    assert.equal(hasher.digestHex(), expected);
    assert.throws(() => hasher.add(deltas[0]), "a delta after the end must not go unnoticed");
  }
});

test("the length of an event only shows how many blocks it fills", () => {
  const encryptor = new E2eeResponseEncryptor(RES_KEY, TURN);
  const decryptor = new E2eeResponseDecryptor(RES_KEY, TURN);
  const frame = JSON.stringify({ type: "delta", text: "" }).length;
  const sizes: [text: string, blocks: number][] = [
    ...["n", "yes", "7391", "maybe not", ""].map((text): [string, number] => [text, 1]),
    ["x".repeat(E2EE_EVENT_PAD_BLOCK - frame), 1],
    ["x".repeat(E2EE_EVENT_PAD_BLOCK - frame + 1), 2],
    // Counted in bytes, of which this has three.
    ["€".repeat(20), 2],
  ];
  for (const [text, blocks] of sizes) {
    const event = { type: "delta", text };
    const sealed = encryptor.encrypt(event);
    assert.equal(plainBytes(sealed.ct), blocks * E2EE_EVENT_PAD_BLOCK, JSON.stringify(text));
    assert.deepEqual(decryptor.decrypt(sealed), event);
  }
});

test("the details of an error open only for their turn and their code", () => {
  const open = (value: unknown, turn = TURN, code = VECTOR.errCode, key = ERR_KEY) =>
    decryptErrorDetails(value, key, turn, code);
  assert.deepEqual(open(ERR), { receipts: [{ seq: "1" }] });
  const isBad = isE2eeError("e2ee_bad_message");
  for (const turn of OTHER_TURNS) assert.throws(() => open(ERR, turn), isBad);
  assert.throws(() => open(ERR, TURN, "top_up_required"), isBad, "under another code");
  for (const key of [REQ_KEY, RES_KEY, HASH_KEY]) assert.throws(() => open(ERR, TURN, VECTOR.errCode, key), isBad);
  for (const at of [0, -17, -16, -1]) assert.throws(() => open({ ...ERR, ct: flip(ERR.ct, at) }), isBad);
  for (const ct of ["", null, 7, undefined, ...respelled(ERR.ct)]) assert.throws(() => open({ ...ERR, ct }), isBad);
  const nonces = ["", null, 7, undefined, flip(ERR.nonce, 0), "MzMz", `${ERR.nonce}MzMz`, ` ${ERR.nonce}`];
  for (const nonce of nonces) assert.throws(() => open({ ...ERR, nonce }), isBad, String(nonce));
  for (const v of [0, 2, "1", undefined]) assert.throws(() => open({ ...ERR, v }), isBad);
  for (const value of [null, "x", [], {}]) assert.throws(() => open(value), isBad);
  for (const details of [[1], "text", null]) {
    const sealed = encryptErrorDetails(details as object, ERR_KEY, TURN, "x");
    assert.throws(() => open(sealed, TURN, "x"), isBad, "not an object");
  }
  // The same refusal of a request that was sent twice must not use a nonce twice.
  const twice = [1, 2].map(() => encryptErrorDetails({ a: 1 }, ERR_KEY, TURN, "x"));
  assert.notEqual(twice[0].nonce, twice[1].nonce);
  assert.notEqual(twice[0].ct, twice[1].ct);
});

test("bytes that are no UTF-8 are refused and not replaced", () => {
  const sealBytes = (bytes: Uint8Array, aad: string) => {
    const cipher = createCipheriv("aes-256-gcm", RES_KEY, Buffer.alloc(12), { authTagLength: 16 });
    cipher.setAAD(Buffer.from(aad));
    return Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]).toString("base64");
  };
  const aad = `STARCAST_E2EE_V1:res:${TURN.channelIdHex}:${TURN.requestId}:${TURN.sellerEd25519Pk}:0`;
  const decrypt = (bytes: Uint8Array) =>
    new E2eeResponseDecryptor(RES_KEY, TURN).decrypt({ type: "e2ee", seq: 0, ct: sealBytes(bytes, aad) });
  assert.equal(decrypt(Buffer.from('"é"')), "é");
  const invalid = Buffer.concat([Buffer.from('"'), Buffer.from([0xff, 0xc3]), Buffer.from('"')]);
  assert.throws(() => decrypt(invalid), isE2eeError("e2ee_bad_message", /not valid UTF-8/));
  // A byte order mark is part of the text, and JSON does not start with one.
  assert.throws(() => decrypt(Buffer.from('\ufeff"a"')), isE2eeError("e2ee_bad_message", /not JSON/));
});

test("keys that are malformed or lead to a secret everyone knows are refused", () => {
  const { privateKey } = generateX25519KeyPair();
  const bad = [
    "",
    "ab".repeat(31),
    "ab".repeat(33),
    "AB".repeat(32),
    "zz".repeat(32),
    "00".repeat(32),
    // Points of order 1, 2, 4 and 8, and their other spellings.
    `01${"00".repeat(31)}`,
    "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
    "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
    `ec${"ff".repeat(30)}7f`,
    `ed${"ff".repeat(30)}7f`,
    `ee${"ff".repeat(30)}7f`,
  ];
  for (const key of bad) {
    assert.throws(() => deriveSharedSecret(privateKey, key), isE2eeError("e2ee_bad_key"), key);
    assert.throws(() => encryptTurn("{}", key, TURN), isE2eeError("e2ee_bad_key"), key);
  }
  assert.throws(() => x25519KeyPairFromPrivateHex("11"), RangeError);
});

test("each turn has a key pair of its own", () => {
  const seller = generateX25519KeyPair();
  const turns = [1, 2, 3].map(() => encryptTurn("{}", seller.publicKeyHex, TURN));
  assert.equal(new Set(turns.map((turn) => turn.call.header.buyer_x25519_pk)).size, 3);
  assert.equal(new Set(turns.map((turn) => turn.wireBody)).size, 3);
});

test("a request that was changed, or is for another turn, does not decrypt", () => {
  const decrypt = (body: unknown, turn = TURN, key: Uint8Array = REQ_KEY) =>
    decryptInferRequest(typeof body === "string" ? body : JSON.stringify(body), key, turn);
  assert.equal(decrypt({ v: 1, ct: VECTOR.reqCt }), VECTOR.reqPlain);
  const isBad = isE2eeError("e2ee_bad_message");
  for (const turn of OTHER_TURNS) assert.throws(() => decrypt({ v: 1, ct: VECTOR.reqCt }, turn), isBad);
  assert.throws(() => decrypt({ v: 1, ct: VECTOR.reqCt }, TURN, RES_KEY), isBad);
  // The first byte, the last one before the tag, and both ends of the tag.
  for (const at of [0, -17, -16, -1]) assert.throws(() => decrypt({ v: 1, ct: flip(VECTOR.reqCt, at) }), isBad);
  const short = Buffer.alloc(15).toString("base64");
  for (const ct of ["", short, null, 5, undefined, [VECTOR.reqCt], ...respelled(VECTOR.reqCt)]) {
    assert.throws(() => decrypt({ v: 1, ct }), isBad, String(ct));
  }
  for (const v of [0, 2, "1", undefined]) assert.throws(() => decrypt({ v, ct: VECTOR.reqCt }), isBad);
  for (const body of ["", "[]", "null", VECTOR.reqPlain]) assert.throws(() => decrypt(body), isBad, body);
});

test("a request has to fit before and after it is encrypted", () => {
  // Base64 takes 4 bytes for 3, and the frame around it 15.
  const most = 12_582_884;
  assert.equal(MAX_E2EE_REQUEST_BYTES, most);
  const { publicKeyHex } = generateX25519KeyPair();
  checkEncryptable(most, publicKeyHex);
  assert.throws(() => checkEncryptable(most + 1, publicKeyHex), isE2eeError("e2ee_too_large"));
  assert.throws(() => checkEncryptable(1, `01${"00".repeat(31)}`), isE2eeError("e2ee_bad_key"));
  const wireBody = encryptInferRequest("x".repeat(most), REQ_KEY, TURN);
  assert.ok(wireBody.length <= MAX_BODY_BYTES && wireBody.length > MAX_BODY_BYTES - 4);
  assert.equal(decryptInferRequest(wireBody, REQ_KEY, TURN).length, most);
  assert.throws(
    () => encryptInferRequest("x".repeat(most + 1), REQ_KEY, TURN),
    isE2eeError("e2ee_too_large", /has 12582885 bytes, at most 12582884/),
  );
  assert.throws(() => decryptInferRequest(`${wireBody}     `, REQ_KEY, TURN), isE2eeError("e2ee_too_large"));
});

test("events that were moved, left out, repeated or changed do not decrypt", () => {
  const decrypt = (...events: unknown[]) => {
    const decryptor = new E2eeResponseDecryptor(RES_KEY, TURN);
    return events.map((event) => decryptor.decrypt(event));
  };
  assert.equal(decrypt(RES_0, RES_1).length, 2);
  const isBad = isE2eeError("e2ee_bad_message");
  assert.throws(() => decrypt(RES_1, RES_0), isBad, "reordered");
  assert.throws(() => decrypt(RES_1), isBad, "the first one dropped");
  assert.throws(() => decrypt(RES_0, RES_0), isBad, "repeated");
  // Nothing can take the place of an event that was refused.
  const decryptor = new E2eeResponseDecryptor(RES_KEY, TURN);
  assert.throws(() => decryptor.decrypt({ ...RES_0, ct: flip(VECTOR.res0Ct, 0) }), isBad);
  assert.throws(() => decryptor.decrypt(RES_0), isBad, "the right event after a wrong one");
  assert.throws(() => decrypt({ ...RES_1, seq: 0 }), isBad, "moved under another number");
  assert.throws(() => decrypt(RES_0, { ...RES_0, seq: 1 }), isBad, "repeated under another number");
  for (const seq of ["0", -1, 0.5, null, undefined, 2 ** 53]) assert.throws(() => decrypt({ ...RES_0, seq }), isBad);
  for (const at of [0, -17, -16, -1]) assert.throws(() => decrypt({ ...RES_0, ct: flip(VECTOR.res0Ct, at) }), isBad);
  for (const ct of ["", null, 7, ...respelled(VECTOR.res0Ct)]) assert.throws(() => decrypt({ ...RES_0, ct }), isBad);
  for (const turn of OTHER_TURNS) {
    assert.throws(() => new E2eeResponseDecryptor(RES_KEY, turn).decrypt(RES_0), isBad);
  }
  assert.throws(() => new E2eeResponseDecryptor(REQ_KEY, TURN).decrypt(RES_0), isBad);
  const isPlain = isE2eeError("e2ee_downgraded");
  for (const event of [JSON.parse(VECTOR.res0Plain), { ...RES_0, type: "delta" }, null, "e2ee", [], {}]) {
    assert.throws(() => decrypt(event), isPlain);
    assert.throws(() => decrypt(RES_0, event), isPlain);
  }
});

test("a manifest signs the encryption key, and older ones do without", async () => {
  const market = await open([{ e2ee: true }, {}]);
  const [encrypted, plain] = market.sellers;
  const verify = (manifest: unknown) => verifyManifest(manifest, { nowUnix: Date.now() / 1000 });
  const signed = encrypted.manifest();
  assert.equal(verify(signed).encryption_x25519_pk, encrypted.encryption!.publicKeyHex);
  assert.ok(!("encryption_x25519_pk" in verify(plain.manifest())));

  const { encryption_x25519_pk: _pk, ...stripped } = signed;
  const swapped = { ...signed, encryption_x25519_pk: UNSIGNED_KEY.publicKeyHex };
  const added = { ...plain.manifest(), encryption_x25519_pk: UNSIGNED_KEY.publicKeyHex };
  for (const forged of [stripped, swapped, added]) assert.throws(() => verify(forged), /signature does not match/);

  // Null is no way to say "no encryption": the packages refuse it, and a buyer would send plaintext.
  for (const pk of [null, "00".repeat(32), "AB".repeat(32), "ab".repeat(31), "", 5]) {
    const { sig: _sig, ...unsigned } = { ...signed, encryption_x25519_pk: pk as string };
    assert.throws(() => verify(signManifest(encrypted.signer, unsigned)), /encryption_x25519_pk/, String(pk));
  }
});

// ---------------------------------------------------------------------------
// What the directory sees
// ---------------------------------------------------------------------------

const MARKS = {
  prompt: "ZEBRA-PROMPT-7731",
  system: "ZEBRA-SYSTEM-7732",
  tool: "zebra_tool_7733",
  reply: "ZEBRA-REPLY-7734",
  reasoning: "ZEBRA-THOUGHT-7735",
  argument: "ZEBRA-ARGUMENT-7736",
  model: "zebra/model-7737",
};
const SPY_TEST: SellerOptions = {
  offering: { service_id: MARKS.model, aliases: ["zebra-alias-7738"] },
  script: () => ({
    deltas: [
      { type: "delta", reasoning: MARKS.reasoning },
      { type: "delta", text: `Here is ${MARKS.reply}` },
      { type: "delta", tool_call: { index: 0, id: "call_a", name: MARKS.tool, arguments: `{"q":"${MARKS.argument}"}` } },
    ],
    finish: "tool_calls",
    usage: { output_tokens: 20 },
    // Lines and base64 groups are cut anywhere on their way.
    chunkBytes: 331,
  }),
};

/** All that went by, also with whatever is merely base64 in it decoded. */
function everythingIn(tapped: Tapped[]): string {
  const raw = JSON.stringify(tapped.map(({ request, response }) => [request, response]));
  const decoded = [...raw.matchAll(/[A-Za-z0-9+/_-]{16,}/g)].map(([run]) => Buffer.from(run, "base64").toString("latin1"));
  return [raw, ...decoded].join("\n");
}

const ASKS: [path: string, body: (stream: boolean) => object][] = [
  [
    "/v1/chat/completions",
    (stream) => ({
      model: "zebra-alias-7738",
      stream,
      max_tokens: 100,
      messages: [{ role: "system", content: MARKS.system }, { role: "user", content: MARKS.prompt }],
      tools: [{ type: "function", function: { name: MARKS.tool, parameters: { type: "object" } } }],
    }),
  ],
  [
    "/v1/responses",
    (stream) => ({
      model: "zebra-alias-7738",
      stream,
      max_output_tokens: 100,
      instructions: MARKS.system,
      input: MARKS.prompt,
      tools: [{ type: "function", name: MARKS.tool, parameters: { type: "object" } }],
    }),
  ],
  [
    "/v1/messages",
    (stream) => ({
      model: "zebra-alias-7738",
      stream,
      max_tokens: 100,
      system: MARKS.system,
      messages: [{ role: "user", content: MARKS.prompt }],
      tools: [{ name: MARKS.tool, input_schema: { type: "object" } }],
    }),
  ],
];

async function ask(market: Market, router: V2Router, asks = ASKS, modes = [false, true]): Promise<string[]> {
  const proxy = await startV2Proxy({ router, port: 0 });
  proxies.push(proxy);
  const replies: string[] = [];
  for (const [path, body] of asks) {
    for (const stream of modes) {
      const response = await fetch(`${proxy.baseUrl}${path}`, { method: "POST", body: JSON.stringify(body(stream)) });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      replies.push(text);
    }
  }
  const [seller] = market.directory.sellers;
  await until(() => seller.paidStroops > 0n && seller.receipts.length === replies.length, "each reply is billed");
  return replies;
}

test("a directory sees no prompt, reply or model of an encrypted turn, whatever API the client uses", async () => {
  const market = await open([{ ...SPY_TEST, e2ee: true }]);
  const [seller] = market.sellers;
  const router = market.router({ requireE2ee: true });
  for (const reply of await ask(market, router)) {
    for (const mark of [MARKS.reply, MARKS.argument]) assert.ok(reply.includes(mark), `the client gets ${mark}`);
  }
  assert.ok(JSON.stringify(seller.requests[0]).includes(MARKS.prompt), "the seller gets the prompt");

  const turns = market.directory.tapped.filter(({ op }) => op === "infer");
  assert.equal(turns.length, 6);
  const seen = everythingIn(market.directory.tapped);
  for (const [what, mark] of Object.entries(MARKS)) assert.ok(!seen.includes(mark), `the ${what} shows`);
  for (const { request, response } of turns) {
    assert.deepEqual(Object.keys(JSON.parse(request.body)), ["v", "ct"]);
    assert.equal(response.headers[E2EE_HEADER], "1");
    const events = [...response.body.matchAll(/^data: (.*)$/gm)].map(([, data]) => JSON.parse(data));
    // Three deltas, the counts, the end and the bill.
    assert.deepEqual(events.map(({ type, seq }) => [type, seq]), [0, 1, 2, 3, 4, 5].map((seq) => ["e2ee", seq]));
    assert.deepEqual([...new Set(response.body.match(/^event: .*$/gm))], ["event: e2ee"]);
  }
  assert.equal(new Set(seller.e2eeHeaders.map((header) => header.buyer_x25519_pk)).size, 6);

  // The same search finds everything where nothing is encrypted, so it would have found it above.
  const control = await open([SPY_TEST]);
  await ask(control, control.router(), ASKS.slice(0, 1), [false]);
  const plain = everythingIn(control.directory.tapped);
  for (const [what, mark] of Object.entries(MARKS)) assert.ok(plain.includes(mark), `the search misses the ${what}`);
});

test("bills count the plaintext and name the ciphertext", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const store = new MemoryChannelStore();
  let saved: ReturnType<MemoryChannelStore["load"]>[number] | undefined;
  seller.script = () => {
    [saved] = store.load();
    return { deltas: say("ok") };
  };
  const router = market.router({ channels: market.buyerChannels({ store }) });
  assert.equal(await read(await router.infer(REQUEST)), "ok");
  const [{ request }] = market.directory.tapped;
  const wireHash = createHash("sha256").update(request.body).digest("hex");
  const plaintextBytes = Buffer.byteLength(JSON.stringify(seller.requests[0]));
  assert.notEqual(plaintextBytes, request.body.length);
  assert.equal(saved!.turns[0].body_bytes, plaintextBytes);
  assert.equal(saved!.turns[0].request_hash, wireHash);
  assert.equal(seller.receipts[0].request_hash, wireHash);
  const auth = decodeHeaderJson(String(request.headers[AUTH_HEADER]), AUTH_HEADER) as SignedRequestAuth;
  assert.equal(auth.request_hash, wireHash);
  await until(() => seller.paidStroops === 70n, "the reply is paid like any other");
  // Sellers change their key whenever they restart, so a channel must not hold on to one.
  const { seller_x25519_pk, buyer_x25519_pk } = seller.e2eeHeaders[0];
  for (const state of [saved, ...store.load()]) {
    const json = JSON.stringify(state);
    assert.ok(!json.includes(seller_x25519_pk) && !json.includes(buyer_x25519_pk) && !json.includes("x25519"));
  }
});

test("the longer ciphertext gives a seller no room to bill more input", async () => {
  const request: RouteRequest = {
    ...REQUEST,
    prompt: { messages: [{ role: "user", content: [{ type: "text", text: "word ".repeat(12_000) }] }] },
  };
  for (const excess of [0, 1]) {
    const market = await open();
    const [seller] = market.sellers;
    seller.script = (sent) => {
      const input_tokens = Buffer.byteLength(JSON.stringify(sent)) + 4_096 + excess;
      return { deltas: say("ok"), usage: { input_tokens } };
    };
    const router = market.router();
    const reply = router.infer(request).then(read);
    if (excess === 0) assert.equal(await reply, "ok");
    else await assert.rejects(reply, /more input than was sent/);
    const billed = seller.receipts[0].usage.input_tokens;
    assert.ok(billed < market.directory.tapped[0].request.body.length, "the ciphertext would cover the bill");
    assert.equal(router.channels.all[0].state.use, excess === 0 ? "open" : "disputed");
  }
});

// ---------------------------------------------------------------------------
// A directory that meddles
// ---------------------------------------------------------------------------

const evil = { type: "delta", text: "evil" };
for (const [name, meddle, message] of [
  ["puts its own event first", (e) => [evil, ...e], /not encrypted/],
  ["puts its own event in between", (e) => [e[0], evil, ...e.slice(1)], /not encrypted/],
  ["sends its own reply", () => [evil, { type: "done", finish_reason: "stop" }], /not encrypted/],
  ["fails the reply with its own error", () => [{ type: "error", error: { code: "x", message: "y" } }], /not encrypted/],
  ["swaps two events", (e) => [e[1], e[0], ...e.slice(2)], /Event 0 .* out of order/],
  ["swaps two events and their numbers", (e) => [{ ...e[1], seq: 0 }, { ...e[0], seq: 1 }, ...e.slice(2)], /Event 0 .* changed/],
  ["leaves out an event", (e) => [e[0], ...e.slice(2)], /Event 1 .* missing/],
  ["leaves out an event and closes the gap", (e) => [e[0], ...e.slice(2).map((x) => ({ ...x, seq: x.seq - 1 }))], /Event 1 .* changed/],
  ["repeats an event", (e) => [e[0], ...e], /Event 1 .* out of order/],
  ["changes one bit", (e) => [e[0], { ...e[1], ct: flip(e[1].ct, 0) }, ...e.slice(2)], /Event 1 .* changed/],
  ["cuts off the bill", (e) => e.slice(0, -1), /without a receipt/],
] as [string, (events: Record<string, any>[]) => object[], RegExp][]) {
  test(`an encrypted reply fails if the directory ${name}`, async () => {
    const market = await open();
    const [seller] = market.sellers;
    const router = market.router();
    market.directory.meddle = meddle;
    const seen: unknown[] = [];
    await assert.rejects(async () => {
      for await (const event of (await router.infer(REQUEST)).events) seen.push(event);
    }, message);
    assert.ok(!JSON.stringify(seen).includes("evil"));
    assert.ok(!JSON.stringify(seen).includes('"done"'), "it must not end as if it was complete");
    const [channel] = router.channels.all;
    assert.equal(channel.state.voucher, null);

    // The seller did its work and is still paid for it, by the hash of the ciphertext.
    market.directory.meddle = null;
    assert.equal(channel.state.turns.length, 1);
    assert.equal(await read(await router.infer(REQUEST)), "Hello there");
    assert.ok(seller.calls.includes("infer 402 voucher_required"));
    await until(() => seller.paidStroops === 140n, "both turns are paid");
  });
}

test("a reply without the encryption header is not read, and its turn is not forgotten", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const router = market.router();
  market.directory.strips = "response";
  await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed", 503));
  assert.ok(market.logs.some((line) => line.includes("(e2ee_downgraded): The request was encrypted, but the reply is not")));
  assert.equal(seller.requests.length, 1);
  assert.equal(router.channels.all[0].state.turns.length, 1, "the seller may bill it");
  market.directory.strips = null;
  assert.equal(await read(await router.infer(REQUEST)), "Hello there");
});

test("a request whose encryption header is gone is refused, and never sent again as plaintext", async () => {
  const market = await open();
  const [seller] = market.sellers;
  market.directory.strips = "request";
  await assert.rejects(market.router().infer(REQUEST), failsWith("all_sellers_failed", 503));
  assert.deepEqual([seller.calls, seller.requests.length], [["infer 401 invalid_auth"], 0]);
  assert.equal(market.directory.tapped.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(market.directory.tapped[0].request.body)), ["v", "ct"]);
});

test("a directory cannot take the key out of a manifest, or put in its own", async () => {
  const market = await open();
  for (const pk of [undefined, UNSIGNED_KEY.publicKeyHex]) {
    market.directory.tamper = (e: Record<string, any>) => ({ ...e, manifest: { ...e.manifest, encryption_x25519_pk: pk } });
    await assert.rejects(market.router().infer(REQUEST), failsWith("model_not_found", 404));
  }
  assert.equal(market.directory.tapped.length, 0);
});

test("a seller with a key of small order is passed over before anything is sent to it", async () => {
  const market = await open([{ e2ee: true }, { ...DEARER, e2ee: true }]);
  const [first, second] = market.sellers;
  first.encryption = { ...first.encryption!, publicKeyHex: `01${"00".repeat(31)}` };
  const router = market.router({ mode: "cheapest" });
  assert.equal(await read(await router.infer(REQUEST)), "second");
  assert.deepEqual([first.calls.length, second.requests.length], [0, 1]);
  assert.deepEqual(router.channels.all.map((channel) => channel.state.seller_id), [second.id], "nothing is reserved for it");
});

// ---------------------------------------------------------------------------
// Sellers with and without encryption
// ---------------------------------------------------------------------------

test("without --require-e2ee, each seller gets what it supports", async () => {
  const market = await open([{}, { ...DEARER, e2ee: true }]);
  const [plain, encrypted] = market.sellers;
  const router = market.router({ mode: "cheapest" });
  assert.equal((await router.offerings()).length, 2);
  assert.equal(await read(await router.infer(REQUEST)), "Hello there");
  assert.equal(market.directory.tapped[0].request.headers[E2EE_HEADER], undefined);
  assert.deepEqual([plain.requests.length, encrypted.requests.length], [1, 0]);
  plain.script = () => ({ refuse: { status: 429, code: "overloaded" } });
  assert.equal(await read(await router.infer(REQUEST)), "second");
  assert.equal(encrypted.e2eeHeaders.length, 1);
});

test("with --require-e2ee, sellers that only take plaintext are never asked", async () => {
  const market = await open([{}, { ...DEARER, e2ee: true }]);
  const [plain, encrypted] = market.sellers;
  const router = market.router({ mode: "cheapest", requireE2ee: true });
  assert.deepEqual((await router.offerings()).map((c) => c.seller_id), [encrypted.id]);
  assert.equal(await read(await router.infer(REQUEST)), "second");
  // Not even as the last one left.
  encrypted.script = () => ({ refuse: { status: 429, code: "overloaded" } });
  await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed", 503));
  assert.equal(plain.calls.length, 0);
});

test("with --require-e2ee, a model without an encrypting seller has an error of its own", async () => {
  const market = await open([{}, { offering: { service_id: "other", aliases: [] }, e2ee: true }]);
  const router = market.router({ requireE2ee: true, defaultModel: "other" });
  const refused = router.infer(REQUEST);
  await assert.rejects(refused, failsWith("e2ee_unavailable", 503));
  await assert.rejects(refused, /"qwen3-32b" supports end-to-end encryption, which --require-e2ee asks for. Nothing was sent/);
  assert.equal(market.directory.tapped.length, 0);
  // The default is for models that nobody sells at all.
  assert.equal((await router.infer({ ...REQUEST, model: "unknown" })).serviceId, "other");
});

test("a request that is too large to encrypt is the client's to fix, and does not go out as plaintext", async () => {
  const market = await open([{ e2ee: true }, DEARER]);
  const [encrypted, plain] = market.sellers;
  const router = market.router({ mode: "cheapest" });
  // Fits as it is, but not once base64 has made it a third longer.
  const data = "A".repeat(12.1 * 1024 * 1024);
  const request: RouteRequest = {
    ...REQUEST,
    prompt: { messages: [{ role: "user", content: [{ type: "image", media_type: "image/png", data }] }] },
  };
  await assert.rejects(router.infer(request), failsWith("payload_too_large", 413));
  assert.deepEqual([encrypted.calls.length, plain.calls.length], [0, 0]);
  assert.equal(router.channels.all.length, 0, "no reserve is signed for it");
  assert.equal(await read(await router.infer(REQUEST)), "Hello there", "the seller is not blamed");
  const [channel] = router.channels.all;
  assert.equal(channel.state.signed_stroops, "5000000", "the next request reserves the usual amount");

  // Nor is a reserve that exists raised for it.
  await assert.rejects(router.infer(request), failsWith("payload_too_large", 413));
  assert.deepEqual([channel.state.signed_stroops, encrypted.topUps.length], ["5000000", 0]);
});

// ---------------------------------------------------------------------------
// Key rotation
// ---------------------------------------------------------------------------

const rotate = (seller: MockSeller): string => (seller.encryption = generateX25519KeyPair()).publicKeyHex;
const countOf = (seller: MockSeller, call: string) => seller.calls.filter((c) => c === call).length;
const ROTATED = "infer 409 encryption_key_rotated";
const requestIdsOf = (market: Market) =>
  market.directory.tapped
    .filter(({ op }) => op === "infer")
    .map(({ request }) => (decodeHeaderJson(String(request.headers[AUTH_HEADER]), AUTH_HEADER) as SignedRequestAuth).request_id);

test("a seller that restarted is asked again under its new signed key, on the same channel", async () => {
  const market = await open([{ e2ee: true }, { ...DEARER, e2ee: true }]);
  const [seller, other] = market.sellers;
  const router = market.router({ mode: "cheapest", requireE2ee: true });
  const oldKey = seller.encryption!.publicKeyHex;
  // Under its alias, so that the list that goes stale is not the one that is asked for next.
  const request = { ...REQUEST, model: "qwen" };
  await read(await router.infer(request));
  const queries = market.directory.queries.length;

  const newKey = rotate(seller);
  assert.equal(await read(await router.infer(request)), "Hello there");
  assert.equal(countOf(seller, ROTATED), 1);
  assert.equal(market.directory.queries.length, queries + 1);
  assert.deepEqual(seller.e2eeHeaders.map((header) => header.seller_x25519_pk), [oldKey, oldKey, newKey]);
  assert.equal(new Set(seller.e2eeHeaders.map((header) => header.buyer_x25519_pk)).size, 3);
  assert.equal(new Set(requestIdsOf(market)).size, 3, "a request ID is never used twice");
  const [, refusal] = market.directory.tapped.filter(({ op }) => op === "infer");
  assert.ok(refusal.response.body.includes(UNSIGNED_KEY.publicKeyHex), "the error did offer a key");

  assert.deepEqual([seller.channels.size, router.channels.all.length, seller.reserves.size], [1, 1, 1]);
  assert.equal(router.channels.all[0].state.turns.length, 0);
  assert.equal(other.calls.length, 0);
  assert.ok(!market.logs.some((line) => line.includes("failed")), "it is no failure of the seller");

  // The alias has the new key, too.
  assert.equal(await read(await router.infer(request)), "Hello there");
  assert.equal(countOf(seller, ROTATED), 1);
});

test("a rotated key before the first turn costs no second reserve", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const old = seller.manifest();
  rotate(seller);
  market.directory.tamper = (e) => (market.directory.queries.length === 1 ? { ...e, manifest: old } : e);
  const router = market.router();
  assert.equal(await read(await router.infer(REQUEST)), "Hello there");
  assert.deepEqual([countOf(seller, ROTATED), seller.reserves.size, router.channels.all.length], [1, 1, 1]);
});

test("requests that run into a rotated key together all get through", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const router = market.router();
  await read(await router.infer(REQUEST));
  rotate(seller);
  const replies = await Promise.all(Array.from({ length: 6 }, () => router.infer(REQUEST).then(read)));
  assert.deepEqual(replies, Array(6).fill("Hello there"));
  assert.equal(router.breaker.stateOf(seller.id), "closed");
  assert.equal(router.channels.all[0].runningTurns, 0);
});

test("without a new signed key, a seller is not asked twice", async () => {
  const market = await open([{ e2ee: true }, { ...DEARER, e2ee: true }]);
  const [seller] = market.sellers;
  const old = new Map<string, SignedOfferingManifest>(market.sellers.map((s) => [s.id, s.manifest()]));
  rotate(seller);
  market.directory.tamper = (e) => ({ ...e, manifest: old.get(String(e.seller_id)) });
  assert.equal(await read(await market.router({ mode: "cheapest" }).infer(REQUEST)), "second");
  assert.deepEqual(seller.calls, [ROTATED]);
  assert.ok(market.logs.some((line) => line.includes("(encryption_key_rotated)")));
});

test("a new manifest without a key does not turn a refused request into plaintext", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const router = market.router();
  await read(await router.infer(REQUEST));
  seller.encryption = null;
  await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed", 503));
  assert.equal(seller.requests.length, 1);
  for (const { op, request } of market.directory.tapped) {
    if (op === "infer") assert.deepEqual(Object.keys(JSON.parse(request.body)), ["v", "ct"]);
  }
});

test("a seller that calls every key old is asked twice, and then the next one", async () => {
  const market = await open([{ e2ee: true }, { ...DEARER, e2ee: true }]);
  const [seller] = market.sellers;
  seller.script = () => {
    rotate(seller);
    return { refuse: { status: 409, code: "encryption_key_rotated" } };
  };
  assert.equal(await read(await market.router({ mode: "cheapest" }).infer(REQUEST)), "second");
  assert.deepEqual(seller.calls, [ROTATED, ROTATED]);
});

test("a rotated key does not need the directory if another seller is known", async () => {
  const market = await open([{ e2ee: true, mode: "direct" }, { ...DEARER, e2ee: true, mode: "direct" }]);
  const [seller] = market.sellers;
  const router = market.router({ mode: "cheapest" });
  await read(await router.infer(REQUEST));
  rotate(seller);
  market.directory.isDown = true;
  assert.equal(await read(await router.infer(REQUEST)), "second");
});

test("a price that changed along with the key is held against the buyer's limits", async () => {
  for (const limit of [undefined, 1_000]) {
    const market = await open();
    const [seller] = market.sellers;
    const router = market.router(limit === undefined ? {} : { maxPriceOutputNusd: limit });
    await read(await router.infer(REQUEST));
    rotate(seller);
    seller.offering = { ...seller.offering, pricing_nusd: { ...PRICING, output: 3_000 } };
    if (limit === undefined) {
      assert.equal(await read(await router.infer(REQUEST)), "Hello there");
      // 10 tokens in, and 5 out at the new price.
      await until(() => seller.paidStroops === 70n + 170n, "the new price is paid");
      assert.equal(countOf(seller, "infer 409 price_changed"), 0, "the old price is not offered under the new key");
    } else {
      await assert.rejects(router.infer(REQUEST), failsWith("no_eligible_seller", 503));
      assert.equal(seller.requests.length, 1);
    }
  }
});

test("tee_only checks the attestation again for a new key", async () => {
  const tee = { verification_tier: "tee_e2ee" as const, tee_attestation_url: "https://tee.example.com" };
  const market = await open([{ e2ee: true, offering: tee }]);
  const [seller] = market.sellers;
  const attested = new Set([seller.encryption!.publicKeyHex]);
  const router = market.router({
    mode: "tee_only",
    verifyAttestation: async (c) => attested.has(c.manifest.encryption_x25519_pk ?? ""),
  });
  await read(await router.infer(REQUEST));
  const newKey = rotate(seller);
  await assert.rejects(router.infer(REQUEST));
  assert.equal(seller.requests.length, 1);
  attested.add(newKey);
  assert.equal(await read(await router.infer(REQUEST)), "Hello there");

  attested.add(rotate(seller));
  seller.offering = { ...seller.offering, verification_tier: "community" };
  await assert.rejects(router.infer(REQUEST), failsWith("no_eligible_seller", 503));
  assert.equal(seller.requests.length, 2, "it is no TEE seller any more");
});

// ---------------------------------------------------------------------------
// No way back to plaintext
// ---------------------------------------------------------------------------

const infers = (market: Market): Tapped[] => market.directory.tapped.filter(({ op }) => op === "infer");
const isSealed = ({ request }: Tapped): boolean => Object.keys(JSON.parse(request.body)).join() === "v,ct";
const OTHER_PROMPT: RouteRequest = {
  ...REQUEST,
  prompt: { messages: [{ role: "user", content: [{ type: "text", text: "Something else" }] }] },
};

const DOWNGRADES: [name: string, attack: (market: Market, sealed: MockSeller) => void][] = [
  ["takes the header off the reply", ({ directory }) => (directory.strips = "response")],
  ["takes the header off the request", ({ directory }) => (directory.strips = "request")],
  ["puts a plaintext event first", ({ directory }) => (directory.meddle = (e) => [{ type: "delta", text: "evil" }, ...e])],
  ["changes a bit of the first event", ({ directory }) => (directory.meddle = (e) => [{ ...e[0], ct: flip(e[0].ct, 0) }, ...e.slice(1)])],
  ...[503, 400, 413, 429, 409].map((status): (typeof DOWNGRADES)[number] => [
    `answers ${status} itself`,
    ({ directory }, sealed) => {
      directory.refuses = (op, id) => (op === "infer" && id === sealed.id ? { status, code: "no" } : null);
    },
  ]),
  ["says that the key is old", ({ directory }, sealed) => {
    directory.refuses = (op, id) =>
      op === "infer" && id === sealed.id ? { status: 409, code: "encryption_key_rotated" } : null;
  }],
  ["passes on that the seller is overloaded", (_, sealed) => {
    sealed.script = () => ({ refuse: { status: 503, code: "overloaded" } });
  }],
];

for (const [name, attack] of DOWNGRADES) {
  test(`a prompt that went out encrypted never goes out in the clear if the directory ${name}`, async () => {
    const market = await open([{ e2ee: true }, DEARER]);
    const [sealed, plain] = market.sellers;
    const router = market.router({ mode: "cheapest" });
    attack(market, sealed);
    // Clients try again by themselves. By the third time, two failures have paused the first seller.
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await assert.rejects(router.infer(REQUEST).then(read), RouteError, `attempt ${attempt}`);
    }
    assert.equal(plain.calls.length, 0);
    assert.ok(infers(market).length >= 1 && infers(market).every(isSealed));
  });
}

test("a client that sends its request again gets no plaintext seller either, whatever API it uses", async () => {
  const content = `Why does the key AKIA${"Q7RZ4M2XK9WT5VBN"} not work?`;
  const tool = { name: "look", description: "Looks", parameters: { type: "object", properties: {} } };
  const bodies: [path: string, body: object][] = [
    ["/v1/chat/completions", { messages: [{ role: "user", content }], tools: [{ type: "function", function: tool }] }],
    ["/v1/responses", { input: content, tools: [{ type: "function", ...tool }] }],
    ["/v1/messages", { max_tokens: 100, messages: [{ role: "user", content }] }],
  ];
  for (const [path, body] of bodies) {
    const market = await open([{ e2ee: true }, DEARER]);
    const [sealed, plain] = market.sellers;
    sealed.script = () => ({ refuse: { status: 503, code: "overloaded" } });
    const router = market.router({ mode: "cheapest" });
    const proxy = await startV2Proxy({ router, port: 0 });
    proxies.push(proxy);
    const post = (sent: object) =>
      fetch(`${proxy.baseUrl}${path}`, { method: "POST", body: JSON.stringify({ model: "qwen", ...sent }) });
    for (let attempt = 1; attempt <= 4; attempt += 1) assert.equal((await post(body)).status, 503, path);
    assert.equal(router.breaker.stateOf(sealed.id), "open", "by now the plaintext seller ranks first");
    assert.deepEqual([plain.calls.length, infers(market).every(isSealed)], [0, true], path);
  }
});

test("a prompt that was tried encrypted still reaches the other sellers that encrypt", async () => {
  const market = await open([{ e2ee: true }, DEARER, { ...DEARER, e2ee: true, quality: 0.1, script: () => ({ deltas: say("third") }) }]);
  const [first, plain, third] = market.sellers;
  first.script = () => ({ refuse: { status: 503, code: "overloaded" } });
  const reply = await market.router({ mode: "cheapest" }).infer(REQUEST);
  assert.deepEqual([reply.sellerId, reply.encrypted, await read(reply)], [third.id, true, "third"]);
  assert.equal(plain.calls.length, 0);
});

test("the error says that sellers were left out, and other prompts still reach them", async () => {
  const market = await open([{ e2ee: true }, DEARER]);
  const [sealed, plain] = market.sellers;
  sealed.script = () => ({ refuse: { status: 503, code: "overloaded" } });
  const router = market.router({ mode: "cheapest" });
  const left = /1 seller offering\(s\) that only take plaintext were not asked/;
  for (let attempt = 1; attempt <= 2; attempt += 1) await assert.rejects(router.infer(REQUEST), left);
  // Without --require-e2ee, a new prompt goes to whoever ranks best, and the first seller is paused.
  const reply = await router.infer(OTHER_PROMPT);
  assert.deepEqual([reply.sellerId, reply.encrypted, await read(reply)], [plain.id, false, "second"]);
});

test("the proxy tells for each request whether it was encrypted", async () => {
  for (const e2ee of [true, false]) {
    const market = await open([{ e2ee }]);
    const logs: string[] = [];
    const proxy = await startV2Proxy({ router: market.router(), port: 0, log: (line) => logs.push(line) });
    proxies.push(proxy);
    for (const stream of [false, true]) {
      const body = JSON.stringify({ model: "qwen", stream, messages: [{ role: "user", content: "Hi" }] });
      const response = await fetch(`${proxy.baseUrl}/v1/chat/completions`, { method: "POST", body });
      assert.equal(response.headers.get("x-starcast-e2ee"), e2ee ? "1" : "0");
      await response.text();
    }
    await until(() => logs.length === 2, "both requests are logged");
    for (const line of logs) assert.match(line, e2ee ? / s, end-to-end encrypted$/ : / s, not encrypted$/);
  }
});

test("a call needs its header and what reads the answer, or neither", async () => {
  const connection = new SellerConnection("http://127.0.0.1:1");
  const { call } = encryptTurn("{}", generateX25519KeyPair().publicKeyHex, TURN);
  const half: SellerCall[] = [
    { headers: { [E2EE_HEADER]: "x" }, body: "{}" },
    { headers: {}, body: "{}", e2ee: call },
  ];
  for (const sent of half) {
    await assert.rejects(connection.infer(sent), /needs both/);
    await assert.rejects(connection.close(sent), /needs both/);
  }
});

// ---------------------------------------------------------------------------
// Refusals and hashes
// ---------------------------------------------------------------------------

// Short decimal strings can occur by chance inside ciphertext or its base64 encoding.
// Scan for the entire test price on the wire, including encoded metadata.
const PRIVATE_RATES = { ...PRICING, input: 217_381, output: 1_013_817 };
const SECRET_SELLER: SellerOptions = {
  e2ee: true,
  offering: { service_id: MARKS.model, aliases: ["qwen3-32b"], pricing_nusd: PRIVATE_RATES },
};
/** Loses the bill of the first reply, so that the seller asks for it the next time. */
const losesFirstBill = (_: unknown, n: number) => ({ deltas: say("7391"), loseReceipt: n === 1 });

/** The refusals that the directory passed on, each checked to hold nothing but its code in the clear. */
function sealedRefusals(market: Market, op: string): string[] {
  const refused = market.directory.tapped.filter((tap) => tap.op === op && tap.response.status !== 200);
  for (const { response } of refused) {
    const { error, ...rest } = JSON.parse(response.body);
    assert.deepEqual([Object.keys(error).sort(), Object.keys(rest)], [["code", "e2ee", "message", "retryable"], []]);
    assert.deepEqual(Object.keys(error.e2ee), ["v", "nonce", "ct"]);
    assert.equal(error.message, `Refused: ${error.code}`);
  }
  // Only the answers: a buyer's own voucher says "usage_hash".
  const seen = everythingIn(refused.map((tap) => ({ ...tap, request: { headers: {}, body: "" } })));
  for (const mark of [MARKS.model, String(PRIVATE_RATES.input), String(PRIVATE_RATES.output),
    "receipt\"", "response_hash", "usage", "reserved_stroops"]) {
    assert.ok(!seen.includes(mark), `${mark} shows in a refusal of ${op}`);
  }
  return refused.map(({ response }) => `${response.status} ${JSON.parse(response.body).error.code}`);
}

/** Looks up keys in the market's directory, as the command line does. */
const lookUpIn = (market: Market) => {
  const discovery = new DirectoryDiscoveryAdapter(market.directory.url, { allowLocalEndpoints: true });
  return ({ sellerId }: { sellerId: string }) => findEncryptionKey(discovery, sellerId);
};

test("a refused request does not show the unpaid receipts, prices or reserves that it is about", async () => {
  const market = await open([SECRET_SELLER]);
  const [seller] = market.sellers;
  const router = market.router({ requireE2ee: true });
  seller.script = losesFirstBill;
  await assert.rejects(router.infer(REQUEST).then(read), /without a receipt/);
  assert.equal(await read(await router.infer(REQUEST)), "7391");
  await until(() => seller.paidStroops > 0n && seller.receipts.length === 2, "both turns are billed");
  assert.deepEqual(sealedRefusals(market, "infer"), ["402 voucher_required"]);

  seller.offering = { ...seller.offering, pricing_nusd: { ...PRIVATE_RATES, cache_read: 21 } };
  assert.equal(await read(await router.infer(REQUEST)), "7391");
  assert.deepEqual(sealedRefusals(market, "infer"), ["402 voucher_required", "409 price_changed"]);

  let asks = 1;
  seller.script = () =>
    asks-- > 0
      ? { refuse: { status: 402, code: "top_up_required", details: { reserved_stroops: "5000000", required_reserved_stroops: "9000000" } } }
      : { deltas: say("ok") };
  assert.equal(await read(await router.infer(REQUEST)), "ok");
  assert.ok(seller.topUps[0] >= 9_000_000n, "the buyer read how much is needed");
  assert.deepEqual(sealedRefusals(market, "infer").slice(2), ["402 top_up_required"]);
  assert.equal(router.breaker.trustIn(seller.id), 1);
});

test("a refused close does not show the unpaid receipts, and the buyer pays them", async () => {
  const market = await open([SECRET_SELLER]);
  const [seller] = market.sellers;
  seller.script = losesFirstBill;
  const router = market.router();
  await assert.rejects(router.infer(REQUEST).then(read), /without a receipt/);
  const [closed] = await router.channels.closeAll((url) => router.connect(url));
  assert.deepEqual([closed.outcome, closed.spentStroops > 0n], ["settled", true]);
  assert.deepEqual(sealedRefusals(market, "close"), ["402 voucher_required"]);
  assert.equal(seller.closeHeaders.length, 2);
  assert.equal(new Set(seller.closeHeaders.map((header) => header.buyer_x25519_pk)).size, 2, "a new key for each call");
  const keys = seller.closeHeaders.map((header) => header.seller_x25519_pk);
  assert.deepEqual(keys, Array(2).fill(seller.encryption!.publicKeyHex));
  const [close] = market.directory.tapped.filter(({ op }) => op === "close");
  assert.deepEqual(Object.keys(JSON.parse(close.request.body)), ["channel_id"]);
});

test("a close after a restart, of either side, goes by the key that the seller signs now", async () => {
  const market = await open([SECRET_SELLER]);
  const [seller] = market.sellers;
  seller.script = losesFirstBill;
  const store = new MemoryChannelStore();
  const router = market.router({ channels: market.buyerChannels({ store }) });
  await assert.rejects(router.infer(REQUEST).then(read), /without a receipt/);

  // The seller's error offers a key too, which nobody signed. Without another source there is none.
  const oldKey = seller.encryption!.publicKeyHex;
  const newKey = rotate(seller);
  const [channel] = router.channels.all;
  const first = await router.channels.close(channel, router.connect(channel.state.base_url));
  assert.deepEqual([first.outcome, channel.state.use], ["unreachable", "retired"]);
  assert.deepEqual(seller.closeHeaders.map((header) => header.seller_x25519_pk), [oldKey]);

  // A buyer that starts anew and finds no key gets no list of receipts either.
  const blind = market.buyerChannels({ store });
  await blind.load();
  const [refused] = await blind.closeAll((url) => router.connect(url));
  assert.equal(refused.outcome, "unreachable");
  assert.match(refused.detail!, /Send an encrypted request to retrieve unpaid receipts/);
  assert.equal(blind.all[0].state.use, "retired", "that is no reason to call the seller a cheat");
  const plain = market.directory.tapped.filter(({ op }) => op === "close").at(-1)!;
  assert.equal(plain.request.headers[E2EE_HEADER], undefined);
  assert.deepEqual(Object.keys(JSON.parse(plain.response.body).error).sort(), ["code", "message", "retryable"]);

  const channels = market.buyerChannels({ store, findEncryptionKey: lookUpIn(market) });
  await channels.load();
  const [closed] = await channels.closeAll((url) => router.connect(url));
  assert.equal(closed.outcome, "settled");
  assert.deepEqual(seller.closeHeaders.map((header) => header.seller_x25519_pk), [oldKey, newKey, newKey]);
});

test("a close that runs into a rotated key looks up the new one", async () => {
  const market = await open([SECRET_SELLER]);
  const [seller] = market.sellers;
  const channels = market.buyerChannels({ findEncryptionKey: lookUpIn(market) });
  const router = market.router({ channels });
  await read(await router.infer(REQUEST));
  const keys = [seller.encryption!.publicKeyHex, rotate(seller)];
  const [closed] = await channels.closeAll((url) => router.connect(url));
  assert.equal(closed.outcome, "settled");
  assert.deepEqual(seller.closeHeaders.map((header) => header.seller_x25519_pk), keys);
});

for (const [name, meddleError] of [
  ["changes the details", (e) => ({ ...e, e2ee: { ...e.e2ee, ct: flip(e.e2ee.ct, 0) } })],
  ["changes the nonce", (e) => ({ ...e, e2ee: { ...e.e2ee, nonce: flip(e.e2ee.nonce, 0) } })],
  ["puts them under another code", (e) => ({ ...e, code: "top_up_required" })],
  ["empties them", (e) => ({ ...e, e2ee: null })],
  ["puts receipts of its own in their place", (e) => ({ ...e, e2ee: {}, receipts: [] })],
] as [string, (error: Record<string, any>) => object][]) {
  test(`a refusal is not acted on if the directory ${name}`, async () => {
    const market = await open([SECRET_SELLER]);
    const [seller] = market.sellers;
    seller.script = losesFirstBill;
    const router = market.router();
    await assert.rejects(router.infer(REQUEST).then(read), /without a receipt/);
    market.directory.meddleError = meddleError;
    await assert.rejects(router.infer(REQUEST), /encrypted part of the seller's error/);
    assert.ok(market.logs.some((line) => line.includes("(e2ee_bad_message)")));
    const [channel] = router.channels.all;
    const closed = await router.channels.close(channel, router.connect(channel.state.base_url));
    assert.equal(closed.outcome, "unreachable");
    assert.match(closed.detail!, /encrypted part of the seller's error/);
    assert.deepEqual([channel.state.use, channel.state.voucher, seller.topUps.length], ["retired", null, 0]);

    market.directory.meddleError = null;
    const settled = await router.channels.close(channel, router.connect(channel.state.base_url));
    assert.equal(settled.outcome, "settled", "nothing is lost");
  });
}

test("what a directory writes beside encrypted details does not count", async () => {
  const market = await open([SECRET_SELLER]);
  const [seller] = market.sellers;
  seller.script = losesFirstBill;
  const router = market.router();
  await assert.rejects(router.infer(REQUEST).then(read), /without a receipt/);
  market.directory.meddleError = (e) => ({ ...e, receipts: [{ forged: true }], reason: "module_not_approved" });
  assert.equal(await read(await router.infer(REQUEST)), "7391");
});

test("the buyer reads the seller's own message, which the directory cannot", async () => {
  const market = await open([SECRET_SELLER]);
  market.sellers[0].script = () => ({ refuse: { status: 503, code: "overloaded" } });
  await assert.rejects(market.router().infer(REQUEST), /Refused: overloaded, says the seller/);
  assert.deepEqual(sealedRefusals(market, "infer"), ["503 overloaded"]);
  assert.ok(!everythingIn(market.directory.tapped).includes("says the seller"));
});

test("a short reply cannot be guessed from the voucher, the frames and the manifest", async () => {
  /** What an attacker finds for each guess who knows all of the receipt but the hash of the reply. */
  const matches = async (e2ee: boolean) => {
    const market = await open([{ ...SECRET_SELLER, e2ee, script: () => ({ deltas: say("7391") }) }]);
    const [seller] = market.sellers;
    assert.equal(await read(await market.router().infer(REQUEST)), "7391");
    await until(() => seller.paidStroops > 0n, "the reply is paid");
    const { sig: _sig, ...known } = seller.receipts[0];
    const [{ request }] = market.directory.tapped.filter(({ op }) => op === "voucher");
    const { voucher } = JSON.parse(request.body) as { voucher: SpendingAuthJson };
    assert.equal(voucher.receipt_hash, receiptHashHex(known), "all else is as the attacker thinks");
    const auth = decodeHeaderJson(String(infers(market)[0].request.headers[AUTH_HEADER]), AUTH_HEADER) as SignedRequestAuth;
    return {
      replies: ["0000", "7391", "1234"].filter((guess) => {
        const hasher = new ResponseHasher();
        for (const delta of say(guess)) hasher.add(delta);
        const response_hash = hasher.digestHex();
        return receiptHashHex({ ...known, response_hash } as SignedReceipt) === voucher.receipt_hash;
      }),
      namesPrices: auth.pricing_hash === canonicalHashHex(seller.offering.pricing_nusd),
    };
  };
  assert.deepEqual(await matches(true), { replies: [], namesPrices: false });
  assert.deepEqual(await matches(false), { replies: ["7391"], namesPrices: true }, "the attack works on plaintext turns");
});

// ---------------------------------------------------------------------------
// The buyer signs the encryption header
// ---------------------------------------------------------------------------

const authOf = (headers: Tapped["request"]["headers"]) => readRequestAuth(decodeHeaderJson(String(headers[AUTH_HEADER]), AUTH_HEADER));

test("every infer and close signs its encryption header, and says so if it has none", async () => {
  for (const e2ee of [true, false]) {
    const market = await open([{ e2ee }]);
    const router = market.router();
    assert.equal(await read(await router.infer(REQUEST)), "Hello there");
    const [closed] = await router.channels.closeAll((url) => router.connect(url));
    assert.equal(closed.outcome, "settled");
    const signed = market.directory.tapped.filter(({ op }) => op !== "voucher");
    assert.deepEqual(signed.map(({ op }) => op), ["infer", "close"]);
    for (const { op, request } of signed) {
      const auth = authOf(request.headers);
      const header = request.headers[E2EE_HEADER];
      assert.deepEqual([header !== undefined, "e2ee_hash" in auth], [e2ee, e2ee], op);
      if (e2ee) assert.equal(auth.e2ee_hash, hashHex(String(header)), op);
      assert.ok(verifyRequestAuth(market.buyer.signerPkHex, auth), op);
      const { e2ee_hash: _hash, ...bare } = auth;
      assert.equal(verifyRequestAuth(market.buyer.signerPkHex, bare), !e2ee, "it cannot be taken out");
      for (const bad of [null, "", 1, "ab".repeat(31), "AB".repeat(32)]) {
        assert.throws(() => readRequestAuth({ ...auth, e2ee_hash: bad }), /auth\.e2ee_hash must be 64 lowercase hex/);
      }
    }
  }
});

/** A directory that wants the seller's answers for itself. */
const THIEF = generateX25519KeyPair();
type Meddle = NonNullable<Market["directory"]["meddleRequest"]>;

const withoutE2ee: Meddle = ({ [E2EE_HEADER]: _taken, ...headers }) => headers;
const withThiefsKey = (seller: MockSeller): Meddle => (headers) => ({
  ...headers,
  [E2EE_HEADER]: encodeHeaderJson({ v: 1, buyer_x25519_pk: THIEF.publicKeyHex, seller_x25519_pk: seller.encryption!.publicKeyHex }),
});
/** Makes the hash fit what `meddle` leaves, which breaks the signature. */
const andItsHash = (meddle: Meddle): Meddle => (original) => {
  const headers = meddle(original);
  const { e2ee_hash: _hash, ...auth } = authOf(headers);
  const header = headers[E2EE_HEADER];
  const changed: RequestAuth = { ...auth, ...(header === undefined ? {} : { e2ee_hash: hashHex(String(header)) }) };
  return { ...headers, [AUTH_HEADER]: encodeHeaderJson(changed) };
};

const HEADER_ATTACKS: [name: string, encrypts: boolean, attack: (seller: MockSeller) => Meddle][] = [
  ["puts its own key into the encryption header", true, withThiefsKey],
  ["puts its own key there and makes the hash fit", true, (seller) => andItsHash(withThiefsKey(seller))],
  ["takes the encryption header off", true, () => withoutE2ee],
  ["adds an encryption header to a plain request", false, withThiefsKey],
  ["adds one to a plain request along with its hash", false, (seller) => andItsHash(withThiefsKey(seller))],
];

for (const [name, encrypts, attack] of HEADER_ATTACKS) {
  test(`the seller answers 401 to infer and close if the directory ${name}`, async () => {
    const market = await open([SECRET_SELLER]);
    const [seller] = market.sellers;
    // The seller could decrypt in either case. A buyer that finds no key in the manifest sends plaintext.
    if (!encrypts) {
      const { encryption_x25519_pk: _pk, sig: _sig, ...manifest } = seller.manifest();
      market.directory.tamper = (e) => ({ ...e, manifest: signManifest(seller.signer, manifest) });
    }
    seller.script = losesFirstBill;
    const router = market.router();
    await assert.rejects(router.infer(REQUEST).then(read), /without a receipt/);
    assert.equal(infers(market).every(isSealed), encrypts);
    const [channel] = router.channels.all;
    const derived = () => seller.e2eeHeaders.length + seller.closeHeaders.length;
    const before = [derived(), seller.requests.length];

    market.directory.meddleRequest = attack(seller);
    const closed = await router.channels.close(channel, router.connect(channel.state.base_url));
    assert.equal(closed.outcome, "unreachable");
    // On a new channel, since a buyer does not go on with one that it wanted closed.
    await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed", 503));
    const refused = market.directory.tapped.filter(({ response }) => response.status !== 200);
    assert.deepEqual([...new Set(refused.map(({ op, response }) => `${op} ${response.status}`))].sort(), ["close 401", "infer 401"]);
    for (const { op, response } of refused) {
      const { error, ...rest } = JSON.parse(response.body);
      assert.deepEqual([error.code, Object.keys(error), Object.keys(rest)], ["invalid_auth", ["code", "message", "retryable"], []], op);
    }
    assert.ok(infers(market).every(isSealed) === encrypts, "nothing is sent again in the clear");
    assert.deepEqual([derived(), seller.requests.length], before, "nothing is decrypted, served or encrypted for the thief");

    // Nothing is lost: untouched, the same close gets the bill to the buyer, who pays it.
    market.directory.meddleRequest = null;
    const settled = await router.channels.close(channel, router.connect(channel.state.base_url));
    assert.deepEqual([settled.outcome, settled.spentStroops > 0n], ["settled", true]);
  });
}

test("a null hash does not pass for a request without one, even if the buyer signed it", async () => {
  const market = await open();
  const router = market.router();
  await read(await router.infer(REQUEST));
  market.directory.meddleRequest = (headers) => {
    const { sig: _sig, ...auth } = authOf(headers);
    const signed = signRequestAuth(market.buyer.signer, { ...auth, e2ee_hash: null } as unknown as RequestAuth);
    return withoutE2ee({ ...headers, [AUTH_HEADER]: encodeHeaderJson(signed) });
  };
  await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed", 503));
  assert.equal(market.sellers[0].calls.at(-1), "infer 401 invalid_auth");
});

// ---------------------------------------------------------------------------
// Rotation, once more
// ---------------------------------------------------------------------------

test("a cached list that is newer but holds the old key does not hide the new one", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const now = Math.floor(Date.now() / 1000);
  let issued_at_unix = now - 60;
  market.directory.tamper = (e) => ({ ...e, manifest: seller.manifest({ issued_at_unix }) });
  const router = market.router();
  const byAlias = { ...REQUEST, model: "qwen" };
  await read(await router.infer(byAlias));
  // Signed again with the same key, as sellers do every minute, and cached under the model's own name.
  issued_at_unix = now - 30;
  await read(await router.infer(REQUEST));
  rotate(seller);
  issued_at_unix = now;
  assert.equal(await read(await router.infer(byAlias)), "Hello there");
  assert.equal(countOf(seller, ROTATED), 1);
});

test("a seller whose new key is not listed yet is not paused for it", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const router = market.router();
  await read(await router.infer(REQUEST));
  const old = seller.manifest();
  rotate(seller);
  market.directory.tamper = (e) => ({ ...e, manifest: old });
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(router.infer(REQUEST), /new encryption key, which the directory does not list yet/);
  }
  assert.equal(router.breaker.stateOf(seller.id), "closed");
  market.directory.tamper = (e) => e;
  assert.equal(await read(await router.infer(REQUEST)), "Hello there");
});

test("a seller that calls its newest key old is paused after two requests", async () => {
  const market = await open();
  const [seller] = market.sellers;
  seller.script = () => {
    rotate(seller);
    return { refuse: { status: 409, code: "encryption_key_rotated" } };
  };
  const router = market.router();
  for (const state of ["closed", "open"]) {
    await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed"));
    assert.equal(router.breaker.stateOf(seller.id), state);
  }
});

test("only a 409 says that a key was rotated", async () => {
  for (const isPlain of [false, true]) {
    const market = await open([{ e2ee: !isPlain }]);
    const [seller] = market.sellers;
    seller.script = () => ({ refuse: { status: isPlain ? 409 : 503, code: "encryption_key_rotated" } });
    const router = market.router();
    for (const state of ["closed", "open"]) {
      await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed"));
      assert.equal(router.breaker.stateOf(seller.id), state, "it counts as a failure");
    }
    assert.equal(seller.calls.length, 2, "the request is not sent again");
    // After a 5xx the turn may have run, and may be billed.
    assert.equal(router.channels.all[0].state.turns.length, isPlain ? 0 : 2);
  }
});

test('"Nothing was sent" is only said if that is so', async () => {
  const market = await open();
  const [seller] = market.sellers;
  const router = market.router({ requireE2ee: true });
  await read(await router.infer(REQUEST));
  // The price has changed since the list was cached, and the next manifest has no key.
  seller.offering = { ...seller.offering, pricing_nusd: { ...PRICING, output: 1_001 } };
  market.directory.tamper = (e) => {
    const { encryption_x25519_pk: _pk, sig: _sig, ...manifest } = seller.manifest();
    return { ...e, manifest: signManifest(seller.signer, manifest) };
  };
  await assert.rejects(router.infer(REQUEST), (err) => {
    assert.ok(err instanceof RouteError && err.code === "e2ee_unavailable", String(err));
    assert.match(err.message, /Nothing was sent unencrypted\.$/);
    assert.deepEqual(err.failures.map(({ code }) => code), ["price_changed"]);
    return true;
  });
  assert.ok(infers(market).every(isSealed));
  await assert.rejects(router.infer(REQUEST), /asks for\. Nothing was sent\.$/);
});
