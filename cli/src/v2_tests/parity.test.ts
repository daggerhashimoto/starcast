/**
 * The CLI has its own copy of the v2 protocol, because `@starcast/protocol` is private and `starcast` has
 * to install without it. Here each side reads, checks and pays what the other one wrote.
 *
 * Needs the built package: `npm install && npm run build` in `packages/starcast-protocol`.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { ReceiptError } from "../v2_channel.js";
import * as cliE2ee from "../v2_e2ee.js";
import * as cliProtocol from "../v2_protocol.js";
import * as cliWire from "../v2_wire.js";
import { Market, PRICING, REQUEST, type Script, read, say } from "./market.js";
import { V2_WIRE_VECTORS } from "./vectors.js";

const PACKAGE = new URL("../../../../packages/starcast-protocol/", import.meta.url);
const HOW_TO_BUILD = 'Run "npm install && npm run build" in packages/starcast-protocol first.';

function newest(dir: URL, ending: string): number {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(ending)) : [];
  return Math.max(0, ...files.map((name) => fs.statSync(new URL(name, dir)).mtimeMs));
}

// Fails and does not skip: a check that quietly did not run looks the same as one that passed.
const built = newest(new URL("dist/", PACKAGE), ".js");
assert.ok(built > 0, `${fileURLToPath(PACKAGE)}dist is missing. ${HOW_TO_BUILD}`);
assert.ok(built >= newest(new URL("src/", PACKAGE), ".ts"), `packages/starcast-protocol/dist is out of date. ${HOW_TO_BUILD}`);

type Loose = any;
const theirs: Loose = await import(new URL("dist/index.js", PACKAGE).href);
const ours: Loose = { ...cliWire, ...cliE2ee, ...cliProtocol };
/** Writer and reader, both ways round. */
const PAIRS = [
  ["the CLI writes, the package reads", ours, theirs],
  ["the package writes, the CLI reads", theirs, ours],
] as const;

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const overTheWire = (value: unknown) => JSON.parse(JSON.stringify(value));
const plain = (value: object) => ({ ...value });
const now = Math.floor(Date.now() / 1000);
const seed = () => randomBytes(32).toString("hex");

const LONG_PRICING = {
  ...PRICING,
  long_context_threshold: 1_000,
  long_context: { input: 700, cache_read: 70, cache_write: 900, output: 3_300 },
};
const USAGES = [
  cliWire.ZERO_USAGE,
  { ...cliWire.ZERO_USAGE, input_tokens: 1, output_tokens: 1 },
  { ...cliWire.ZERO_USAGE, input_tokens: 1_000, output_tokens: 7, reasoning_tokens: 5 },
  { ...cliWire.ZERO_USAGE, input_tokens: 600, cache_read_tokens: 300, cache_write_tokens: 101, output_tokens: 9 },
  { ...cliWire.ZERO_USAGE, input_tokens: 987_654, cache_read_tokens: 12_345, output_tokens: 65_535 },
];
/** With every field that a seller may fill in. */
const OFFERING = {
  service_id: "qwen3-32b",
  aliases: ["qwen"],
  protocols: ["openai-chat", "anthropic-messages"],
  modality: "text",
  verification_tier: "tee_e2ee",
  context_length: 131_072,
  max_output_tokens: 8_192,
  pricing_nusd: LONG_PRICING,
  supports_tools: true,
  supports_reasoning: true,
  hardware_hint: { gpu: "RTX 4090", vram_gb: 24, quantization: "int8" },
  tee_attestation_url: "https://tee.example.com/quote",
};
const DELTAS = [
  { type: "delta", reasoning: "Let me think… 漢字 🙂" },
  { type: "delta", reasoning_signature: "c2ln" },
  { type: "delta", text: "Hello" },
  { type: "delta", text: " \u0000\n\"there\"" },
  { type: "delta", tool_call: { index: 0, id: "call_1", name: "look", arguments: '{"a":' } },
  { type: "delta", tool_call: { index: 0, arguments: "1}" } },
];

test("both sides have the same tags, lengths, headers and limits", () => {
  const same = Object.keys(theirs).filter(
    (name) => /^[A-Z][A-Z0-9_]+$/.test(name) && name in ours && typeof theirs[name] !== "function",
  );
  for (const name of same) assert.deepEqual(ours[name], theirs[name], name);
  for (const name of [
    ...["RESERVE_AUTH_TAG", "TOP_UP_AUTH_TAG", "SPENDING_AUTH_TAG", "REQUEST_AUTH_TAG", "RECEIPT_TAG", "MANIFEST_TAG"],
    ...["RESERVE_AUTH_LEN", "TOP_UP_AUTH_LEN", "SPENDING_AUTH_LEN", "CHANNEL_SALT_LEN", "NUSD_PER_STROOP"],
    ...["AUTH_HEADER", "RESERVE_HEADER", "TOP_UP_HEADER", "VOUCHER_HEADER", "E2EE_HEADER", "E2EE_VERSION"],
    ...["RECEIPT_VERSION", "MANIFEST_VERSION", "E2EE_EVENT_PAD_BLOCK", "MAX_E2EE_REQUEST_BYTES", "MAX_BODY_BYTES"],
  ]) {
    assert.ok(same.includes(name), `${name} is on both sides`);
  }
  assert.equal(ours.E2EE_RESPONSE_VALUE, theirs.E2EE_REPLY);
});

test("both sides are tested against the same vectors", () => {
  const file = JSON.parse(fs.readFileSync(new URL("testdata/v2_wire_vectors.json", PACKAGE), "utf8"));
  assert.deepEqual(overTheWire(V2_WIRE_VECTORS), file);
});

test("both sides write the same canonical JSON and hash", () => {
  const values = [
    { b: 1, a: { d: [true, null, "é\u2028"], c: undefined }, "": "x", Z: "/" },
    [],
    [{ z: 1, y: [{ b: 2, a: 1 }] }],
    "text",
    Number.MAX_SAFE_INTEGER,
  ];
  for (const value of values) {
    assert.equal(ours.canonicalJson(value), theirs.canonicalJson(value));
    assert.equal(ours.canonicalHashHex(value), theirs.canonicalHashHex(value));
  }
  for (const side of [ours, theirs]) assert.throws(() => side.canonicalJson({ a: 0.5 }));
});

test("both sides bill a turn the same", () => {
  for (const pricing of [PRICING, LONG_PRICING]) {
    assert.deepEqual(ours.readPricing(pricing), theirs.readPricing(pricing));
    for (const usage of USAGES) {
      const nusd = ours.turnNanodollars(usage, pricing);
      assert.equal(nusd, theirs.turnNanodollars(usage, pricing));
      for (const more of [0n, 1n, 99n]) {
        assert.equal(ours.nanodollarsToStroopsCeil(nusd + more), theirs.nanodollarsToStroopsCeil(nusd + more));
      }
      assert.equal(ours.totalInputTokens(usage), theirs.totalInputTokens(usage));
      assert.equal(ours.totalOutputTokens(usage), theirs.totalOutputTokens(usage));
    }
    for (const [bytes, output] of [[0, 1], [900, 50], [2_000_000, 8_192]]) {
      const ceiling = ours.turnCeilingNanodollars(bytes, output, pricing);
      assert.equal(ceiling, theirs.turnCeilingNanodollars(bytes, output, pricing));
      assert.ok(ceiling > 0n);
      assert.equal(ours.maxBillableInputTokens(bytes), theirs.maxBillableInputTokens(bytes));
    }
  }
});

for (const [name, writer, reader] of PAIRS) {
  test(`reserves, top-ups and vouchers: ${name}`, () => {
    const contract = V2_WIRE_VECTORS.channels_contract_id;
    const [from, to] = [writer, reader].map((side) => side.createWireDomain(Networks.TESTNET, contract));
    const signer = writer.Ed25519Signer.random();
    const seller = Keypair.random().publicKey();
    const channelSalt = randomBytes(16);
    const channelIdHex = writer.computeChannelId(signer.publicKeyHex, seller, channelSalt);
    assert.equal(channelIdHex, reader.computeChannelId(signer.publicKeyHex, seller, channelSalt));
    const reserve = {
      buyer: signer.stellarAddress,
      seller,
      channelIdHex,
      channelSaltHex: hex(channelSalt),
      maxAmountStroops: 5_000_000n,
      sessionTtlLedgers: 17_280,
      deadlineLedger: 4_000_000,
      reserveNonce: (1n << 63n) + 5n,
    };
    const topUp = { channelIdHex, newReservedStroops: 9_000_000n, deadlineLedger: 4_000_001, seller };
    const spending = {
      channelIdHex,
      seq: 3n,
      cumulativeAmountStroops: 123_456n,
      usageHashHex: seed(),
      receiptHashHex: seed(),
    };
    for (const [kind, auth] of [["Reserve", reserve], ["TopUp", topUp], ["Spending", spending]] as const) {
      const lower = kind[0].toLowerCase() + kind.slice(1);
      assert.equal(hex(writer[`build${kind}AuthPreimage`](from, auth)), hex(reader[`build${kind}AuthPreimage`](to, auth)));
      const signed = writer[`sign${kind}Auth`](signer, from, auth);
      const json = overTheWire(writer[`${lower}AuthToJson`](from, signed));
      const received = reader[`${lower}AuthFromJson`](to, json);
      assert.deepEqual(plain(received), plain(signed));
      assert.equal(reader[`verify${kind}Auth`](signer.publicKeyHex, to, received), true, kind);
      const [field] = Object.keys(auth).filter((key) => typeof (auth as Loose)[key] === "bigint");
      const changed = { ...received, [field]: received[field] + 1n };
      assert.equal(reader[`verify${kind}Auth`](signer.publicKeyHex, to, changed), false, `a changed ${kind}`);
    }
  });

  test(`receipts and the hash of a reply: ${name}`, () => {
    const signer = writer.Ed25519Signer.random();
    for (const key of [undefined, randomBytes(32)]) {
      const [one, other] = [writer, reader].map((side) => new side.ResponseHasher(key));
      for (const delta of DELTAS) {
        one.add(delta);
        other.add(delta);
      }
      assert.equal(one.digestHex(), other.digestHex());
      assert.equal(writer.pricingHashHex(LONG_PRICING, key), reader.pricingHashHex(LONG_PRICING, key));
    }
    const usage = USAGES[3];
    const receipt = {
      receipt_version: 1,
      request_id: "request-1",
      channel_id: seed(),
      seller_ed25519_pk: signer.publicKeyHex,
      service_id: "qwen3-32b",
      seq: "1",
      usage,
      pricing_nusd: LONG_PRICING,
      turn_nusd: "1234",
      cumulative_nusd: "1234",
      cumulative_amount_stroops: "13",
      request_hash: seed(),
      response_hash: seed(),
      finish_reason: "stop",
      issued_at_unix: now,
    };
    const signed = writer.signReceipt(signer, receipt);
    const received = reader.readReceipt(overTheWire(signed));
    assert.equal(reader.verifyReceipt(received), true);
    assert.equal(reader.receiptHashHex(received), writer.receiptHashHex(signed));
    assert.equal(reader.verifyReceipt({ ...received, seq: "2" }), false);
    assert.equal(reader.verifyReceipt({ ...received, response_hash: seed() }), false);
  });

  test(`manifests: ${name}`, () => {
    const signer = writer.Ed25519Signer.random();
    const manifest = {
      manifest_version: 2,
      seller_address: signer.stellarAddress,
      seller_ed25519_pk: signer.publicKeyHex,
      settlement_chains: ["stellar-testnet"],
      endpoint_mode: "tunnel",
      tunnel_id: writer.tunnelIdFor(signer.publicKeyHex),
      endpoint_url: null,
      offerings: [OFFERING],
      encryption_x25519_pk: writer.generateX25519KeyPair().publicKeyHex,
      issued_at_unix: now,
      ttl_sec: 300,
    };
    const json = overTheWire(writer.signManifest(signer, manifest));
    assert.deepEqual(reader.verifyManifest(json, { nowUnix: now }), json);
    assert.throws(() => reader.verifyManifest({ ...json, ttl_sec: 301 }, { nowUnix: now }), { reason: "bad_signature" });
    assert.throws(() => reader.verifyManifest(json, { nowUnix: now + 301 }), { reason: "expired" });
  });

  test(`signed requests: ${name}`, () => {
    const signer = writer.Ed25519Signer.random();
    const base = { channel_id: seed(), request_id: "request-1", request_hash: seed(), issued_at_unix: now };
    for (const auth of [
      { op: "infer", ...base, pricing_hash: seed() },
      { op: "infer", ...base, pricing_hash: seed(), e2ee_hash: seed() },
      { op: "close", ...base },
    ]) {
      const header = writer.encodeHeaderJson(writer.signRequestAuth(signer, auth));
      const received = reader.readRequestAuth(reader.decodeHeaderJson(header, "x-starcast-auth"));
      assert.equal(reader.verifyRequestAuth(signer.publicKeyHex, received), true);
      assert.equal(reader.verifyRequestAuth(signer.publicKeyHex, { ...received, request_hash: seed() }), false);
    }
  });
}

const WRONG_VALUES = [
  ...[undefined, null, true, false, 0, 1, -1, 0.5, 2 ** 53, "", " ", "0", "01", "-1", "1e3", "x", "é", "stop"],
  ...["x".repeat(5_000), "00".repeat(32), "FF".repeat(32), "00".repeat(64), "9".repeat(60), String(2n ** 64n)],
  ...["http://example.com", "https://127.0.0.1", "https://a.example.com/x?y#z", [], {}, [null], ["x", "x"], { a: 1 }],
];

/** Copies of a JSON value, each with one part, at any depth, left out, added or replaced. */
function* damaged(value: Loose): Generator<unknown> {
  yield* WRONG_VALUES;
  if (typeof value !== "object" || value === null) return;
  if (!Array.isArray(value)) yield { ...value, not_a_field: 1 };
  for (const key of Object.keys(value)) {
    for (const part of damaged(value[key])) {
      const copy = Array.isArray(value) ? [...value] : { ...value };
      copy[key as Loose] = part;
      yield copy;
    }
  }
}

/** What a reader makes of a value: its result, or that it refused, and for a manifest also why. */
function outcome(read: () => unknown): unknown {
  try {
    return { result: read() };
  } catch (err) {
    return { refused: (err as Loose).reason ?? true };
  }
}

test("both sides accept, refuse and keep the same of damaged messages", () => {
  const signer = ours.Ed25519Signer.random();
  const receipt = ours.signReceipt(signer, {
    receipt_version: 1,
    request_id: "request-1",
    channel_id: seed(),
    seller_ed25519_pk: signer.publicKeyHex,
    service_id: "qwen3-32b",
    seq: "1",
    usage: USAGES[3],
    pricing_nusd: LONG_PRICING,
    turn_nusd: "1234",
    cumulative_nusd: "1234",
    cumulative_amount_stroops: "13",
    request_hash: seed(),
    response_hash: seed(),
    finish_reason: "stop",
    issued_at_unix: now,
  });
  const base = { channel_id: seed(), request_id: "request-1", request_hash: seed(), issued_at_unix: now };
  const infer = ours.signRequestAuth(signer, { op: "infer", ...base, pricing_hash: seed(), e2ee_hash: seed() });
  const close = ours.signRequestAuth(signer, { op: "close", ...base });
  const manifest = {
    manifest_version: 2,
    seller_address: signer.stellarAddress,
    seller_ed25519_pk: signer.publicKeyHex,
    settlement_chains: ["stellar-testnet"],
    endpoint_mode: "direct",
    tunnel_id: null,
    endpoint_url: "https://seller.example.com",
    offerings: [OFFERING],
    encryption_x25519_pk: ours.generateX25519KeyPair().publicKeyHex,
    issued_at_unix: now,
    ttl_sec: 300,
  };
  const reserve = {
    buyer: signer.stellarAddress,
    seller: Keypair.random().publicKey(),
    channelIdHex: seed(),
    channelSaltHex: "ab".repeat(16),
    maxAmountStroops: 5n,
    sessionTtlLedgers: 100,
    deadlineLedger: 200,
    reserveNonce: 1n,
  };
  const spending = { channelIdHex: seed(), seq: 3n, cumulativeAmountStroops: 7n, usageHashHex: seed(), receiptHashHex: seed() };
  const topUp = { channelIdHex: seed(), newReservedStroops: 9n, deadlineLedger: 200, seller: reserve.seller };
  const domain = (side: Loose) => side.createWireDomain(Networks.TESTNET, V2_WIRE_VECTORS.channels_contract_id);
  const json = (kind: string, auth: object) =>
    ours[`${kind[0].toLowerCase()}${kind.slice(1)}AuthToJson`](domain(ours), ours[`sign${kind}Auth`](signer, domain(ours), auth));

  const readers: [string, unknown, (side: Loose, value: unknown) => unknown][] = [
    ["usage", USAGES[3], (side, value) => side.readUsage(value)],
    ["pricing", LONG_PRICING, (side, value) => side.readPricing(value)],
    ["receipt", receipt, (side, value) => side.readReceipt(value)],
    ["infer auth", infer, (side, value) => side.readRequestAuth(value)],
    ["close auth", close, (side, value) => side.readRequestAuth(value)],
    ["reserve", json("Reserve", reserve), (side, value) => ({ ...side.reserveAuthFromJson(domain(side), value) })],
    ["top-up", json("TopUp", topUp), (side, value) => ({ ...side.topUpAuthFromJson(domain(side), value) })],
    ["voucher", json("Spending", spending), (side, value) => ({ ...side.spendingAuthFromJson(domain(side), value) })],
    // Signed once it is damaged, so that not the signature alone gives it away.
    [
      "manifest",
      manifest,
      (side, value) => side.verifyManifest(side.signManifest(signer, value), { nowUnix: now }),
    ],
    // The package exports no reader for all events, but the one for those that a seller's model makes.
    ...[...DELTAS, { type: "usage", ...USAGES[3] }, { type: "done", finish_reason: "stop", enclave_sig: "c2ln" }].map(
      (event): [string, unknown, (side: Loose, value: unknown) => unknown] => [
        `${event.type} event`,
        event,
        (side, value) => (side === ours ? side.readStreamEvent(value) : side.readPluginEvent(value)),
      ],
    ),
    ["header", ours.encodeHeaderJson(infer), (side, value) => side.decodeHeaderJson(value as string, "x-starcast-auth")],
  ];
  for (const [name, good, read] of readers) {
    assert.ok("result" in (outcome(() => read(ours, good)) as object), `an undamaged ${name} is read`);
    assert.deepEqual(outcome(() => read(ours, good)), outcome(() => read(theirs, good)), name);
    for (const bad of damaged(good)) {
      if (name === "header" && typeof bad !== "string") continue;
      const [mine, other] = [ours, theirs].map((side) => outcome(() => read(side, bad)));
      assert.deepEqual(mine, other, `${name}: ${JSON.stringify(bad)?.slice(0, 2_000)}`);
    }
  }
  for (const side of [ours, theirs]) {
    const long = side.encodeHeaderJson("x".repeat(4_000));
    assert.throws(() => side.decodeHeaderJson(long, "x-starcast-auth"), /x-starcast-auth must be base64url JSON/);
  }
});

/** The two sides order the arguments of their E2EE functions differently. */
const sealed = {
  encryptRequest: (side: Loose, key: Uint8Array, turn: object, body: string): string =>
    side === ours ? side.encryptInferRequest(body, key, turn) : side.encryptInferRequest(key, turn, body),
  decryptRequest: (side: Loose, key: Uint8Array, turn: object, body: string): string =>
    side === ours ? side.decryptInferRequest(body, key, turn) : side.decryptInferRequest(key, turn, body),
  encryptError: (side: Loose, key: Uint8Array, turn: object, code: string, details: object): object =>
    side === ours ? side.encryptErrorDetails(details, key, turn, code) : side.encryptErrorDetails(key, turn, code, details),
  decryptError: (side: Loose, key: Uint8Array, turn: object, code: string, value: unknown): object =>
    side === ours ? side.decryptErrorDetails(value, key, turn, code) : side.decryptErrorDetails(key, turn, code, value),
};

/** Each side makes its own secret from its own private key, as over the network. */
function keysOf(side: Loose, ownPrivateHex: string, peerPkHex: string, isBuyer: boolean, turn: Loose) {
  const own = side.x25519KeyPairFromPrivateHex(ownPrivateHex);
  const sharedSecret = side === ours ? side.deriveSharedSecret(own.privateKey, peerPkHex) : own.deriveSharedSecret(peerPkHex);
  const [buyerPkHex, sellerPkHex] = isBuyer ? [own.publicKeyHex, peerPkHex] : [peerPkHex, own.publicKeyHex];
  return side.deriveE2eeKeys({ sharedSecret, buyerPkHex, sellerPkHex, channelIdHex: turn.channelIdHex, requestId: turn.requestId });
}

for (const [name, buyer, seller] of [
  ["the CLI buys, the package sells", ours, theirs],
  ["the package buys, the CLI sells", theirs, ours],
] as const) {
  test(`an encrypted turn: ${name}`, () => {
    const turn = { channelIdHex: seed(), requestId: "request-1", sellerEd25519Pk: seed() };
    const [buyerPrivate, sellerPrivate] = [seed(), seed()];
    const publicOf = (side: Loose, key: string): string => side.x25519KeyPairFromPrivateHex(key).publicKeyHex;
    const buyerKeys = keysOf(buyer, buyerPrivate, publicOf(seller, sellerPrivate), true, turn);
    const sellerKeys = keysOf(seller, sellerPrivate, publicOf(buyer, buyerPrivate), false, turn);
    for (const key of ["reqKey", "resKey", "hashKey", "errKey"]) {
      assert.equal(hex(buyerKeys[key]), hex(sellerKeys[key]), key);
    }

    const body = JSON.stringify({ text: "Hi 漢字 🙂" });
    const wireBody = sealed.encryptRequest(buyer, buyerKeys.reqKey, turn, body);
    assert.ok(!wireBody.includes("Hi"));
    assert.equal(sealed.decryptRequest(seller, sellerKeys.reqKey, turn, wireBody), body);
    const otherTurn = { ...turn, requestId: "request-2" };
    assert.throws(() => sealed.decryptRequest(seller, sellerKeys.reqKey, otherTurn, wireBody));

    const encryptor = new seller.E2eeResponseEncryptor(sellerKeys.resKey, turn);
    const events = DELTAS.map((delta) => overTheWire(encryptor.encrypt(delta)));
    const decryptor = new buyer.E2eeResponseDecryptor(buyerKeys.resKey, turn);
    assert.deepEqual(events.map((event) => decryptor.decrypt(event)), DELTAS);
    const swapped = new buyer.E2eeResponseDecryptor(buyerKeys.resKey, turn);
    assert.throws(() => swapped.decrypt(events[1]));

    const details = { reason: "nonce_too_low", receipts: [] };
    const error = overTheWire(sealed.encryptError(seller, sellerKeys.errKey, turn, "voucher_required", details));
    assert.deepEqual(sealed.decryptError(buyer, buyerKeys.errKey, turn, "voucher_required", error), details);
    assert.throws(() => sealed.decryptError(buyer, buyerKeys.errKey, turn, "another_code", error));
  });
}

test("the package reads the encryption header and the request that the CLI sends", () => {
  const sellerPk = ours.generateX25519KeyPair().publicKeyHex;
  const turn = { channelIdHex: seed(), requestId: "request-1", sellerEd25519Pk: seed() };
  const { call } = cliE2ee.encryptTurn("{}", sellerPk, turn);
  assert.deepEqual(theirs.readE2eeHeader(cliProtocol.encodeHeaderJson(call.header)), call.header);

  const request: cliProtocol.CanonicalInferRequest = {
    request_id: "request-1",
    service_id: "qwen3-32b",
    messages: [
      { role: "system", content: [{ type: "text", text: "Be brief", cache_breakpoint: true }] },
      { role: "user", content: [{ type: "text", text: "Hi" }, { type: "image", media_type: "image/png", data: "aGk=" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Hm", signature: "c2ln" },
          { type: "tool_call", id: "call_1", name: "look", arguments: "{}" },
        ],
      },
      { role: "tool", content: [{ type: "tool_result", tool_call_id: "call_1", content: "42", is_error: false }] },
    ],
    max_output_tokens: 100,
    tools: [{ name: "look", description: "Looks", parameters: { type: "object" }, strict: true }],
    tool_choice: { name: "look" },
    parallel_tool_calls: false,
    response_format: { type: "json_schema", name: "answer", schema: { type: "object" }, strict: true },
    reasoning_effort: "max",
    temperature: 0.7,
    top_p: 0.9,
    seed: 7,
    stop: ["END"],
  };
  assert.deepEqual(theirs.readInferRequest(overTheWire(request)), request);
});

// ---------------------------------------------------------------------------
// A receipt with an old number (pull request 32)
// ---------------------------------------------------------------------------

const markets: Market[] = [];
after(() => Promise.all(markets.map((market) => market.close())));

/**
 * `acceptReceipt` passes over a number that was signed for before. If the reply was not checked first, a
 * seller could answer with anything and a receipt that was paid already.
 */
for (const [name, script, message] of [
  ["a reply that nobody signed for", { bill: (r) => ({ ...r, seq: "1", response_hash: "00".repeat(32) }) }, /The reply was changed/],
  ["another request body", { bill: (r) => ({ ...r, seq: "1", request_hash: "00".repeat(32) }) }, /another request body/],
  ["another channel", { bill: (r) => ({ ...r, seq: "1", channel_id: "00".repeat(32) }) }, /another channel/],
  ["a changed signature", { forge: (r) => ({ ...r, seq: "1" }) }, /not signed by this seller/],
  [
    "another seller's signature",
    { forge: (r) => cliProtocol.signReceipt(cliWire.Ed25519Signer.random(), { ...r, seq: "1" }) },
    /not signed by this seller/,
  ],
] as [string, Pick<Script, "bill" | "forge">, RegExp][]) {
  for (const e2ee of [false, true]) {
    test(`a receipt with an old number and ${name} is refused${e2ee ? ", encrypted too" : ""}`, async () => {
      const honest: Script = { deltas: say("Hello") };
      const market = await Market.open(undefined, [
        { e2ee, script: (_request, n) => (n === 1 ? honest : { deltas: say("A cheaper model wrote this."), ...script }) },
      ]);
      markets.push(market);
      const router = market.router();
      assert.equal(await read(await router.infer(REQUEST)), "Hello");
      const [channel] = router.channels.all;
      const paid = channel.state.voucher;
      assert.equal(channel.state.seq, "1");
      await assert.rejects(
        async () => read(await router.infer(REQUEST)),
        (err) => err instanceof ReceiptError && message.test(err.message),
      );
      assert.deepEqual(channel.state.voucher, paid, "nothing more is signed for");
      assert.equal(channel.state.use, "disputed");
    });
  }
}
