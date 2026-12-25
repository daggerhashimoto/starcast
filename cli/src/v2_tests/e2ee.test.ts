/** `STARCAST_E2EE_V1`: the wire format, and whole turns past a directory that reads and meddles. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import { MemoryChannelStore } from "../v2_channel.js";
import {
  E2EE_HEADER,
  E2eeError,
  type E2eeErrorCode,
  type E2eeRequestHeader,
  E2eeResponseDecryptor,
  E2eeResponseEncryptor,
  decryptInferRequest,
  deriveE2eeKeys,
  deriveSharedSecret,
  encryptInferRequest,
  encryptTurn,
  generateX25519KeyPair,
  x25519KeyPairFromPrivateHex,
} from "../v2_e2ee.js";
import {
  type SignedOfferingManifest,
  type SignedRequestAuth,
  decodeHeaderJson,
  signManifest,
  verifyManifest,
} from "../v2_protocol.js";
import { type RunningV2Proxy, startV2Proxy } from "../v2_proxy.js";
import type { RouteRequest, V2Router } from "../v2_router.js";
import { MAX_BODY_BYTES, ValidationError } from "../v2_wire.js";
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
  reqPlain:
    '{"request_id":"req_e2ee_vector_1","service_id":"Qwen/Qwen3-8B","messages":[{"role":"user","content":[{"type":"text","text":"secret prompt"}]}],"max_output_tokens":32}',
  reqCt:
    "2X1hbD08h2CeqhbRVuFP5zhWOYYTvudsxKDiRLox0ZxX9qkDW+wWt4mNHa0GG18WDvGT4Yl9eAZgfCJHdEFOWR2gXs8p185M5obIu/h/P0ZC4Mt5XN1g3sAuwZxDSBoQX6xmzKvatjdxAzj5B+uJmCnkTwO2fGoAwJ/wfL4HXQ1+Hf9J4E6PMSwzDE5H2j9sOMorooCDiKe5HhY0k806W52r/RcTYrRPfwW8/+nm9cvBnytSqtk=",
  res0Plain: '{"type":"delta","text":"secret reply"}',
  res0Ct: "Cf/f2mbmMsTaUWUlGKJEDLVUYCeaBQ6i0MUyK+pUZwEIzWVzf8wajSiK/IINm2xEdNiNSZFq",
  res1Plain: '{"type":"done","finish_reason":"stop"}',
  res1Ct: "Lb1aKPDnEdyYbCHmeIr58gXP18kR+5wug2AET6kMBvefoZE7fS71CvfAW/MH0d7LFdO3KZH2",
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
  const { reqKey, resKey } = deriveE2eeKeys({ sharedSecret, ...VECTOR });
  assert.equal(reqKey.toString("hex"), VECTOR.reqKeyHex);
  assert.equal(resKey.toString("hex"), VECTOR.resKeyHex);

  const wireBody = encryptInferRequest(VECTOR.reqPlain, reqKey, TURN);
  assert.equal(wireBody, `{"v":1,"ct":"${VECTOR.reqCt}"}`);
  assert.equal(decryptInferRequest(wireBody, reqKey, TURN), VECTOR.reqPlain);

  const encryptor = new E2eeResponseEncryptor(resKey, TURN);
  assert.deepEqual(encryptor.encrypt(JSON.parse(VECTOR.res0Plain)), RES_0);
  assert.deepEqual(encryptor.encrypt(JSON.parse(VECTOR.res1Plain)), RES_1);
  const decryptor = new E2eeResponseDecryptor(resKey, TURN);
  assert.equal(JSON.stringify(decryptor.decrypt(RES_0)), VECTOR.res0Plain);
  assert.equal(JSON.stringify(decryptor.decrypt(RES_1)), VECTOR.res1Plain);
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
  assert.equal(new Set(turns.map((turn) => turn.header.buyer_x25519_pk)).size, 3);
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
  const most = Math.floor((MAX_BODY_BYTES - 15) / 4) * 3 - 16;
  const wireBody = encryptInferRequest("x".repeat(most), REQ_KEY, TURN);
  assert.ok(wireBody.length <= MAX_BODY_BYTES && wireBody.length > MAX_BODY_BYTES - 4);
  assert.equal(decryptInferRequest(wireBody, REQ_KEY, TURN).length, most);
  assert.throws(
    () => encryptInferRequest("x".repeat(most + 1), REQ_KEY, TURN),
    isE2eeError("e2ee_too_large", /The encrypted request has/),
  );
  assert.throws(
    () => encryptInferRequest("x".repeat(MAX_BODY_BYTES + 1), REQ_KEY, TURN),
    isE2eeError("e2ee_too_large", /The request has/),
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

  for (const pk of ["00".repeat(32), "AB".repeat(32), "ab".repeat(31), "", 5]) {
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
  const auth = decodeHeaderJson(String(request.headers["x-starcast-auth"])) as SignedRequestAuth;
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
  await assert.rejects(market.router().infer(REQUEST), failsWith("invalid_request", 400));
  assert.equal(seller.requests.length, 0);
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
  const refused = router.channels.all.find((channel) => channel.state.seller_id === first.id)!;
  assert.deepEqual([refused.state.turns.length, refused.runningTurns], [0, 0], "no turn is left behind");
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
  assert.equal(await read(await router.infer(REQUEST)), "Hello there", "the seller is not blamed");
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
    .map(({ request }) => (decodeHeaderJson(String(request.headers["x-starcast-auth"])) as SignedRequestAuth).request_id);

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
