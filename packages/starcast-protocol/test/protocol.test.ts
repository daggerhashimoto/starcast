import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import {
  type CanonicalInferRequest,
  ChannelMeter,
  Ed25519Signer,
  InMemoryLedger,
  type OfferingManifest,
  type PricingNusd,
  type ResponseReceipt,
  ResponseHasher,
  SettlementError,
  type SignedReceipt,
  SorobanSettlementAdapter,
  type Usage,
  BuyerChannel,
  ReceiptError,
  WrongDomainError,
  ZERO_USAGE,
  SellerConnection,
  type SellerOp,
  type SellerRequest,
  canonicalJson,
  classifyHost,
  computeChannelId,
  contractError,
  createWireDomain,
  decodeHeaderJson,
  extractContractId32,
  hasOwnChannelId,
  limitUsage,
  nanodollarsToStroopsCeil,
  readAddress,
  readBaseUrl,
  readChannelRecord,
  readInferRequest,
  readJsonStream,
  readPricing,
  reserveAuthFromJson,
  reserveAuthToJson,
  sha256Hex,
  signManifest,
  signReceipt,
  signReserveAuth,
  signSpendingAuth,
  signTopUpAuth,
  tunnelIdFor,
  turnNanodollars,
  usageHashHex,
  verifyEd25519,
  verifyManifest,
  verifySpendingAuth,
} from "../src/index.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const CONTRACT = "CDYN742LIOAUQW7VYQTE7SJS5EWTAW7GUJMT2MPUCI7VW5Y5VNQF5WDA";
const domain = createWireDomain(PASSPHRASE, CONTRACT);
const NOW = 1_798_140_000;

const pricing: PricingNusd = {
  input: 80,
  cache_read: 5,
  cache_write: 100,
  output: 320,
  long_context_threshold: 0,
};
const usage = (counts: Partial<Usage>): Usage => ({ ...ZERO_USAGE, ...counts });

// --- Metering --------------------------------------------------------------

test("a turn costs each kind of token at its own rate", () => {
  const cost = turnNanodollars(
    { input_tokens: 10, cache_read_tokens: 1_000, cache_write_tokens: 7, output_tokens: 3, reasoning_tokens: 2 },
    pricing,
  );
  assert.equal(cost, 10n * 80n + 1_000n * 5n + 7n * 100n + 5n * 320n);
});

test("tokens above what the buyer agreed to are waived, output first", () => {
  const counts = { input_tokens: 50, cache_read_tokens: 10, cache_write_tokens: 0, output_tokens: 30, reasoning_tokens: 20 };
  const limits = { inputTokens: 100, outputTokens: 100, nusd: 1_000_000n };
  assert.deepEqual(limitUsage(counts, pricing, limits), counts);
  assert.deepEqual(limitUsage(counts, pricing, { ...limits, outputTokens: 15 }), {
    ...counts,
    output_tokens: 0,
    reasoning_tokens: 15,
  });
  assert.equal(limitUsage(counts, pricing, { ...limits, inputTokens: 40 }).input_tokens, 30);
  for (const nusd of [0n, 1n, 79n, 4_051n, 12_345n, 20_049n]) {
    const billed = limitUsage(counts, pricing, { ...limits, nusd });
    const cost = turnNanodollars(billed, pricing);
    assert.ok(cost <= nusd, `${cost} is within ${nusd}`);
    assert.ok(nusd - cost < 320n, "no more than one token too many is waived");
  }
});

test("nanodollars round up to whole stroops", () => {
  const pairs: [bigint, bigint][] = [
    [0n, 0n],
    [1n, 1n],
    [99n, 1n],
    [100n, 1n],
    [101n, 2n],
    [2n ** 80n + 1n, 2n ** 80n / 100n + 1n],
  ];
  for (const [nusd, stroops] of pairs) assert.equal(nanodollarsToStroopsCeil(nusd), stroops, `${nusd}`);
  assert.throws(() => nanodollarsToStroopsCeil(-1n), RangeError);
});

test("a channel rounds its running total, not each turn", () => {
  const cheap: PricingNusd = { ...pricing, input: 3 };
  const meter = new ChannelMeter();
  for (let turn = 0; turn < 1_000; turn++) meter.addTurn(usage({ input_tokens: 1 }), cheap);
  assert.equal(meter.cumulativeNusd, 3_000n);
  assert.equal(meter.cumulativeStroops, 30n);
});

test("counts beyond 2^53 nanodollars stay exact", () => {
  const cost = turnNanodollars(usage({ input_tokens: 999_999_999 }), { ...pricing, input: 999_999_999 });
  assert.equal(cost, 999_999_998_000_000_001n);
});

test("long context rates apply above the threshold, to the whole turn", () => {
  const long = readPricing({
    ...pricing,
    long_context_threshold: 1_000,
    long_context: { input: 160, cache_read: 10, cache_write: 200, output: 480 },
  });
  assert.equal(turnNanodollars(usage({ input_tokens: 1_000 }), long), 80_000n);
  assert.equal(turnNanodollars(usage({ input_tokens: 900, cache_read_tokens: 101 }), long), 145_010n);
  assert.throws(() => readPricing({ ...pricing, long_context_threshold: 1_000 }), /long_context/);
  assert.throws(() => readPricing({ ...pricing, input: 0.5 }), /integer/);
});

// --- Canonical bytes, keys and wire messages -------------------------------

test("canonical JSON sorts keys, drops undefined and refuses fractions", () => {
  assert.equal(
    canonicalJson({ b: [1, null, "é\n"], a: { d: true, c: undefined } }),
    '{"a":{"d":true},"b":[1,null,"é\\n"]}',
  );
  assert.throws(() => canonicalJson({ a: 1.5 }), TypeError);
  assert.throws(() => canonicalJson({ a: 2 ** 53 }), TypeError);
  assert.throws(() => canonicalJson({ a: 1n }), TypeError);
});

test("keys of small order never verify", () => {
  // With the identity as key and R, this signature satisfies the plain equation for any message.
  const identity = `01${"00".repeat(31)}`;
  const forged = identity + "00".repeat(32);
  assert.equal(verifyEd25519(identity, Buffer.from("any message"), forged), false);
  assert.equal(verifyEd25519("zz", Buffer.from("x"), "00"), false);
});

test("only contracts have a contract ID", () => {
  assert.throws(() => extractContractId32(Ed25519Signer.random().stellarAddress), /not a contract/);
});

const buyer = Ed25519Signer.fromSeedHex("11".repeat(32));
const seller = Ed25519Signer.fromSeedHex("33".repeat(32));
const saltHex = "5a".repeat(16);
const reserveFields = {
  buyer: buyer.stellarAddress,
  seller: seller.stellarAddress,
  channelIdHex: computeChannelId(buyer.publicKeyHex, seller.stellarAddress, Buffer.from(saltHex, "hex")),
  channelSaltHex: saltHex,
  maxAmountStroops: 5_000_000n,
  deadlineLedger: 1_060,
  sessionTtlLedgers: 17_280,
  reserveNonce: 0n,
};

test("a reserve survives JSON and is refused for another network or contract", () => {
  const json = reserveAuthToJson(domain, signReserveAuth(buyer, domain, reserveFields));
  const parsed = reserveAuthFromJson(domain, JSON.parse(JSON.stringify(json)));
  assert.equal(parsed.maxAmountStroops, 5_000_000n);
  assert.equal(json.channel_salt, saltHex);
  assert.equal(parsed.channelSaltHex, saltHex);
  for (const channel_salt of [undefined, "5a".repeat(15), "5A".repeat(16)]) {
    assert.throws(() => reserveAuthFromJson(domain, { ...json, channel_salt }), /reserve\.channel_salt/);
  }
  const mainnet = createWireDomain("Public Global Stellar Network ; September 2015", CONTRACT);
  assert.throws(() => reserveAuthFromJson(mainnet, json), WrongDomainError);
  assert.throws(() => reserveAuthFromJson(domain, { ...json, max_amount_stroops: "-1" }), /decimal/);
  assert.throws(() => reserveAuthFromJson(domain, { ...json, deadline_ledger: 2 ** 32 }), /integer/);
});

test("only accounts and contracts are addresses of buyers and sellers", () => {
  const key = Buffer.alloc(32, 9);
  for (const address of [StrKey.encodeEd25519PublicKey(key), StrKey.encodeContract(key)]) {
    assert.equal(readAddress(address, "buyer"), address);
  }
  const others = {
    "liquidity pool": StrKey.encodeLiquidityPool(key),
    "claimable balance": StrKey.encodeClaimableBalance(Buffer.concat([Buffer.alloc(1), key])),
    "muxed account": StrKey.encodeMed25519PublicKey(Buffer.concat([key, Buffer.alloc(8)])),
    "secret seed": StrKey.encodeEd25519SecretSeed(key),
    "contract with a wrong checksum": `${StrKey.encodeContract(key).slice(0, -1)}A`,
  };
  const json = reserveAuthToJson(domain, signReserveAuth(buyer, domain, reserveFields));
  for (const [kind, address] of Object.entries(others)) {
    assert.throws(() => readAddress(address, "buyer"), { name: "ValidationError" }, kind);
    assert.throws(() => reserveAuthFromJson(domain, { ...json, seller: address }), /reserve\.seller/, kind);
  }
});

test("changing any field of a voucher breaks its signature", () => {
  const voucher = signSpendingAuth(buyer, domain, {
    channelIdHex: "ab".repeat(32),
    seq: 1n,
    cumulativeAmountStroops: 10n,
    usageHashHex: "01".repeat(32),
    receiptHashHex: "02".repeat(32),
  });
  assert.ok(verifySpendingAuth(buyer.publicKeyHex, domain, voucher));
  const changes = [
    { seq: 2n },
    { cumulativeAmountStroops: 11n },
    { channelIdHex: "ac".repeat(32) },
    { usageHashHex: "03".repeat(32) },
    { receiptHashHex: "03".repeat(32) },
  ];
  for (const change of changes) {
    assert.equal(verifySpendingAuth(buyer.publicKeyHex, domain, { ...voucher, ...change }), false);
  }
});

// --- Manifest --------------------------------------------------------------

const manifest: OfferingManifest = {
  manifest_version: 2,
  seller_address: seller.stellarAddress,
  seller_ed25519_pk: seller.publicKeyHex,
  settlement_chains: ["stellar-testnet"],
  endpoint_mode: "tunnel",
  tunnel_id: tunnelIdFor(seller.publicKeyHex),
  endpoint_url: null,
  offerings: [
    {
      service_id: "deepseek/deepseek-v4.1-flash",
      aliases: ["deepseek-v4.1-flash"],
      protocols: ["openai-chat", "anthropic-messages"],
      modality: "text",
      verification_tier: "community",
      context_length: 262_144,
      max_output_tokens: 16_384,
      pricing_nusd: pricing,
      hardware_hint: { gpu: "RTX PRO 6000", vram_gb: 96, quantization: "fp8" },
      tee_attestation_url: null,
    },
  ],
  issued_at_unix: NOW,
  ttl_sec: 300,
};
const rejects = (value: unknown, reason: string, nowUnix = NOW) =>
  assert.throws(() => verifyManifest(value, { nowUnix }), { name: "ManifestError", reason });

test("a manifest verifies until it expires", () => {
  const signed = signManifest(seller, manifest);
  assert.equal(verifyManifest(signed, { nowUnix: NOW + 299 }).offerings[0]!.pricing_nusd.input, 80);
  rejects(signed, "expired", NOW + 300);
  rejects(signed, "from_the_future", NOW - 61);
});

test("a manifest says whether a model bills reasoning, and an older one says nothing", () => {
  const read = (change: { supports_reasoning?: boolean }) => {
    const offerings = [{ ...manifest.offerings[0]!, ...change }];
    return verifyManifest(signManifest(seller, { ...manifest, offerings }), { nowUnix: NOW }).offerings[0]!;
  };
  assert.equal(read({ supports_reasoning: true }).supports_reasoning, true);
  assert.equal("supports_reasoning" in read({}), false);
});

test("a manifest cannot be changed or signed by someone else", () => {
  const signed = signManifest(seller, manifest);
  const cheaper = structuredClone(signed);
  cheaper.offerings[0]!.pricing_nusd.output = 1;
  rejects(cheaper, "bad_signature");
  rejects({ ...signed, extra: "added on the way" }, "bad_signature");
  rejects(signManifest(buyer, manifest), "bad_signature");
  rejects(signManifest(seller, { ...manifest, seller_address: buyer.stellarAddress }), "invalid");
});

test("a newer manifest with unknown fields still verifies", () => {
  const newer = { ...manifest, region: "eu" } as OfferingManifest;
  assert.doesNotThrow(() => verifyManifest(signManifest(seller, newer), { nowUnix: NOW }));
});

test("a direct seller needs a public https address", () => {
  const direct = (endpoint_url: string) =>
    signManifest(seller, { ...manifest, endpoint_mode: "direct", tunnel_id: null, endpoint_url });
  assert.doesNotThrow(() => verifyManifest(direct("https://gpu.example.com"), { nowUnix: NOW }));
  for (const url of [
    "http://gpu.example.com",
    "https://127.0.0.1",
    "https://10.1.2.3",
    "https://2130706433",
    "https://[::ffff:7f00:1]",
    "https://169.254.169.254",
    "https://user:pw@gpu.example.com",
  ]) {
    rejects(direct(url), "invalid");
  }
});

test("metadata hosts stay blocked where local hosts are allowed", () => {
  assert.equal(readBaseUrl("http://127.0.0.1:8000/v1/", "url", { allowLocal: true }), "http://127.0.0.1:8000/v1");
  for (const host of ["169.254.169.254", "metadata.google.internal", "[fd00:ec2::254]"]) {
    assert.equal(classifyHost(host), "forbidden", host);
    assert.throws(() => readBaseUrl(`http://${host}/`, "url", { allowLocal: true }), /metadata/);
  }
});

// --- Requests and streams --------------------------------------------------

const request = (id: string): CanonicalInferRequest => ({
  request_id: id,
  service_id: "deepseek/deepseek-v4.1-flash",
  messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
  max_output_tokens: 100,
});

test("requests are checked and unknown fields dropped", () => {
  assert.deepEqual(readInferRequest({ ...request("request-1"), user: "x" }), request("request-1"));
  const image = { type: "image", url: "http://169.254.169.254/latest" };
  assert.throws(
    () => readInferRequest({ ...request("request-1"), messages: [{ role: "user", content: [image] }] }),
    /media_type/,
  );
  assert.throws(() => readInferRequest({ ...request("request-1"), max_output_tokens: 0 }), /integer/);
});

test("both stream formats parse, however the text is cut", async () => {
  const collect = async (text: string, contentType: string, size: number) => {
    async function* chunks() {
      for (let i = 0; i < text.length; i += size) yield text.slice(i, i + size);
    }
    const values: unknown[] = [];
    for await (const value of readJsonStream(chunks(), contentType)) values.push(value);
    return values;
  };
  const sse = 'event: a\r\ndata: {"n":1}\r\n\r\n: keep-alive\n\ndata: {"n":\ndata: 2}\n\ndata: {"n":3}';
  for (const size of [1, 7, 1_000]) {
    assert.deepEqual(await collect(sse, "text/event-stream; charset=utf-8", size), [{ n: 1 }, { n: 2 }, { n: 3 }]);
    assert.deepEqual(await collect('{"n":1}\n\n{"n":2}', "application/x-ndjson", size), [{ n: 1 }, { n: 2 }]);
  }
});

// --- Buyer channel ---------------------------------------------------------

function openBuyerChannel(maxAmountStroops = 5_000_000n): BuyerChannel {
  return new BuyerChannel({
    signer: buyer,
    buyer: buyer.stellarAddress,
    seller: { address: seller.stellarAddress, ed25519PkHex: seller.publicKeyHex },
    domain,
    maxAmountStroops,
    deadlineLedger: 1_060,
    sessionTtlLedgers: 17_280,
    reserveNonce: 0n,
  });
}

test("a buyer's channel sends the salt that its ID was made from", () => {
  const channel = openBuyerChannel();
  const { headers } = channel.prepareInfer(request("request-1"), pricing);
  const reserve = reserveAuthFromJson(domain, decodeHeaderJson(headers["x-starcast-reserve"]!, "reserve"));
  assert.equal(reserve.channelIdHex, channel.channelIdHex);
  assert.ok(hasOwnChannelId(buyer.publicKeyHex, reserve));
  assert.equal(hasOwnChannelId(seller.publicKeyHex, reserve), false, "another buyer's key");
  assert.equal(hasOwnChannelId(buyer.publicKeyHex, { ...reserve, channelSaltHex: saltHex }), false);
});

test("one signal ends every kind of call to a seller", async () => {
  const seen: [SellerOp, AbortSignal | undefined][] = [];
  const connection = new SellerConnection({
    async request(op: SellerOp, sent: SellerRequest) {
      seen.push([op, sent.signal]);
      sent.signal?.throwIfAborted();
      return { status: 200, headers: {}, body: (async function* () { yield "{}"; })() };
    },
  });
  const channel = openBuyerChannel();
  channel.acceptReceipt(bill(channel, "request-1", 1, 0n), RESPONSE_HASH);
  const signal = AbortSignal.abort();
  const calls = [
    () => channel.pay(connection, signal),
    () => channel.topUp(connection, 6_000_000n, 1_060, signal),
    () => channel.close(connection, signal),
  ];
  for (const call of calls) await assert.rejects(call, { name: "AbortError" });
  assert.deepEqual(seen, [["voucher", signal], ["voucher", signal], ["close", signal]]);
  assert.equal(channel.reservedStroops, 5_000_000n, "a top-up that did not arrive does not count");
});

const RESPONSE_HASH = new ResponseHasher().digestHex();

function bill(
  channel: BuyerChannel,
  requestId: string,
  seq: number,
  before: bigint,
  change: Partial<ResponseReceipt> = {},
): SignedReceipt {
  const counts = change.usage ?? usage({ input_tokens: 20, output_tokens: 10 });
  const prepared = channel.prepareInfer(request(requestId), pricing);
  const auth = JSON.parse(Buffer.from(prepared.headers["x-starcast-auth"]!, "base64url").toString());
  const turn = turnNanodollars(counts, pricing);
  return signReceipt(seller, {
    receipt_version: 1,
    request_id: requestId,
    channel_id: channel.channelIdHex,
    seller_ed25519_pk: seller.publicKeyHex,
    service_id: "deepseek/deepseek-v4.1-flash",
    seq: String(seq),
    usage: counts,
    pricing_nusd: pricing,
    turn_nusd: String(turn),
    cumulative_nusd: String(before + turn),
    cumulative_amount_stroops: String(nanodollarsToStroopsCeil(before + turn)),
    request_hash: auth.request_hash,
    response_hash: RESPONSE_HASH,
    finish_reason: "stop",
    issued_at_unix: NOW,
    ...change,
  });
}

test("the buyer signs exactly what an honest receipt says", () => {
  const channel = openBuyerChannel();
  const receipt = bill(channel, "request-1", 1, 0n);
  channel.acceptReceipt(receipt, RESPONSE_HASH);
  assert.equal(channel.cumulativeNusd, 4_800n);
  assert.equal(channel.voucher?.cumulativeAmountStroops, 48n);
  assert.equal(channel.voucher?.usageHashHex, usageHashHex(receipt.usage));
  assert.ok(verifySpendingAuth(buyer.publicKeyHex, domain, channel.voucher!));
});

test("receipts that arrive out of order are paid in order", () => {
  const channel = openBuyerChannel();
  const second = bill(channel, "request-2", 2, 4_800n);
  channel.acceptReceipt(second);
  assert.equal(channel.voucher?.seq, undefined);
  channel.acceptReceipt(bill(channel, "request-1", 1, 0n));
  assert.equal(channel.voucher?.seq, 2n);
  assert.equal(channel.voucher?.cumulativeAmountStroops, 96n);
});

test("the buyer refuses every kind of wrong receipt", () => {
  const wrong: [string, Partial<ResponseReceipt>][] = [
    ["cost", { turn_nusd: "4801" }],
    ["prices", { pricing_nusd: { ...pricing, output: 321 } }],
    ["running total", { cumulative_nusd: "9999", cumulative_amount_stroops: "100" }],
    ["output", { usage: usage({ output_tokens: 101 }) }],
    ["input", { usage: usage({ input_tokens: 1_000_000 }) }],
    ["changed", { response_hash: "00".repeat(32) }],
    ["another request body", { request_hash: "00".repeat(32) }],
    ["another model", { service_id: "a-smaller-model" }],
    ["another channel", { channel_id: "00".repeat(32) }],
  ];
  for (const [message, change] of wrong) {
    const channel = openBuyerChannel();
    const receipt = bill(channel, "request-1", 1, 0n, change);
    assert.throws(
      () => channel.acceptReceipt(receipt, RESPONSE_HASH),
      (err) => err instanceof ReceiptError && err.message.includes(message),
      message,
    );
    assert.equal(channel.voucher, null, message);
  }
  const forged = openBuyerChannel();
  const { sig: _sig, ...unsigned } = bill(forged, "request-1", 1, 0n);
  assert.throws(() => forged.acceptReceipt(signReceipt(buyer, unsigned)), /not signed by this seller/);
  const small = openBuyerChannel(10n);
  assert.throws(() => small.acceptReceipt(bill(small, "request-1", 1, 0n)), /above the channel's reserve/);
});

test("a reply is refused if its receipt only looks like one that was paid before", async () => {
  const delta = { type: "delta", text: "A cheaper model wrote this." } as const;
  const hasher = new ResponseHasher();
  hasher.add(delta);
  const responseHash = hasher.digestHex();
  /** Pays for one turn, and asks for another whose receipt has the first one's `seq` and `change`. */
  const ask = async (change: Partial<ResponseReceipt>, signer = seller) => {
    const channel = openBuyerChannel();
    const paid = bill(channel, "request-1", 1, 0n);
    channel.acceptReceipt(paid, RESPONSE_HASH);
    const connection = new SellerConnection({
      async request(op: SellerOp, { body }: SellerRequest) {
        const { sig: _sig, ...unsigned } = paid;
        const honest = { request_id: "request-2", request_hash: sha256Hex(body), response_hash: responseHash };
        const receipt = signReceipt(signer, { ...unsigned, ...honest, ...change });
        const events = [delta, { type: "receipt", receipt }].map((event) => `data: ${JSON.stringify(event)}\n\n`);
        return { status: 200, headers: {}, body: (async function* () { yield op === "infer" ? events.join("") : "{}"; })() };
      },
    });
    const seen: string[] = [];
    try {
      for await (const { type } of await channel.infer(connection, request("request-2"), pricing)) seen.push(type);
    } finally {
      assert.equal(channel.voucher?.seq, 1n, "nothing more is signed for");
    }
    return seen;
  };
  const refused = (message: string) => (err: unknown) => err instanceof ReceiptError && err.message.includes(message);
  await assert.rejects(ask({}, buyer), refused("not signed by this seller"));
  await assert.rejects(ask({ response_hash: RESPONSE_HASH }), refused("changed"));
  await assert.rejects(ask({ request_hash: "00".repeat(32) }), refused("another request body"));
  await assert.rejects(ask({ channel_id: "00".repeat(32) }), refused("another channel"));
  // Another request in this channel may have brought the receipt first, and paid it.
  assert.deepEqual(await ask({}), ["delta", "receipt"]);
});

// --- In-memory contracts ---------------------------------------------------

function fundedLedger(): InMemoryLedger {
  const ledger = new InMemoryLedger({ domain });
  ledger.deposit(buyer.stellarAddress, buyer.publicKeyHex, 10_000_000n);
  return ledger;
}
const refuses = (run: () => Promise<unknown>, code: string) =>
  assert.rejects(run, (err) => err instanceof SettlementError && err.code === code, code);

interface MarketChannelExample {
  id: string; title: string; lock: number; turn_nusd: number[]; cumulative_stroops: number[];
  settled: number; seller: number; fee: number; released: number;
}
const examples: { channels: MarketChannelExample[] } = JSON.parse(readFileSync(
  new URL("../../../../../testdata/market/acceptance.json", import.meta.url), "utf8"));
for (const row of examples.channels) test(`${row.id} ${row.title}`, async () => {
  const ledger = fundedLedger();
  const adapter = ledger.adapterFor(seller.stellarAddress);
  const { channelIdHex } = reserveFields;
  const initial = ledger.getBuyer(buyer.stellarAddress)!.availableStroops;
  await adapter.openChannel(signReserveAuth(buyer, domain, { ...reserveFields, maxAmountStroops: BigInt(row.lock) }));
  const reserved = ledger.getBuyer(buyer.stellarAddress)!;
  assert.equal(reserved.lockedStroops, BigInt(row.lock));
  const beforeRelease = reserved.availableStroops;
  const meter = new ChannelMeter();
  // The examples give already-metered nanodollars. Feed them at one nUSD per unit to exercise cumulative rounding.
  const vouchers = row.turn_nusd.map((n, i) => {
    assert.equal(meter.addTurn(usage({ input_tokens: n }), { ...pricing, input: 1 }), BigInt(n));
    assert.equal(meter.cumulativeStroops, BigInt(row.cumulative_stroops[i]!));
    return signSpendingAuth(buyer, domain, { channelIdHex, seq: BigInt(i + 1), cumulativeAmountStroops: meter.cumulativeStroops,
      usageHashHex: "00".repeat(32), receiptHashHex: "00".repeat(32) });
  });
  if (row.id === "V05" || row.id === "V06") {
    ledger.requestClose(buyer.stellarAddress, channelIdHex);
    ledger.sequence += 179;
    assert.throws(() => ledger.finalizeTimeoutClose(channelIdHex), /still has time/);
    if (row.id === "V05") {
      ledger.sequence++;
      ledger.finalizeTimeoutClose(channelIdHex);
    }
  }
  const voucher = vouchers.at(-1)!;
  const expected = row.settled ? "settled" : "refunded";
  assert.equal((await adapter.closeChannel(voucher)).value, expected);
  assert.deepEqual(await adapter.closeChannel(voucher), { value: expected, txHash: null });
  const final = ledger.getBuyer(buyer.stellarAddress)!;
  assert.equal(initial - final.availableStroops, BigInt(row.settled));
  assert.equal(final.availableStroops - beforeRelease, BigInt(row.released));
  assert.equal(final.lockedStroops, 0n);
  assert.equal(final.activeChannels, 0);
  assert.equal(ledger.payouts.get(seller.stellarAddress), BigInt(row.seller));
  assert.equal(ledger.treasury, BigInt(row.fee));
});

test("the in-memory ledger enforces the contract's checks on open", async () => {
  const ledger = fundedLedger();
  const adapter = ledger.adapterFor(seller.stellarAddress);
  const open = (change: Partial<typeof reserveFields>, signer = buyer) =>
    adapter.openChannel(signReserveAuth(signer, domain, { ...reserveFields, ...change }));
  await refuses(() => open({}, seller), "bad_signature");
  await refuses(() => open({ deadlineLedger: 999 }), "deadline_passed");
  await refuses(() => open({ sessionTtlLedgers: 17_281 }), "invalid_ttl");
  await refuses(() => open({ maxAmountStroops: 0n }), "invalid_amount");
  await refuses(() => open({ maxAmountStroops: 10_000_001n }), "insufficient_available");
  await refuses(() => open({ buyer: Ed25519Signer.random().stellarAddress }), "buyer_not_found");
  await refuses(() => open({ seller: buyer.stellarAddress }), "not_authorized");
  const asOwnBuyer = signReserveAuth(buyer, domain, { ...reserveFields, seller: buyer.stellarAddress });
  await refuses(() => ledger.adapterFor(buyer.stellarAddress).openChannel(asOwnBuyer), "self_channel");
  await refuses(() => open({ channelIdHex: "ab".repeat(32) }), "invalid_channel_id");
  await refuses(() => open({ channelSaltHex: "00".repeat(16) }), "invalid_channel_id");
  ledger.bumpNonceFloor(buyer.stellarAddress, 5n);
  await refuses(() => open({ reserveNonce: 4n }), "nonce_too_low");

  const opened = await open({ reserveNonce: 5n });
  assert.equal(opened.value.expiryLedger, 1_000 + 17_280);
  assert.equal((await open({ reserveNonce: 5n })).txHash, null, "opening again is harmless");
  assert.equal((await adapter.getBuyer(buyer.stellarAddress))?.lockedStroops, 5_000_000n);
});

test("the in-memory ledger locks deposits only for an approved contract that is not frozen", async () => {
  const ledger = fundedLedger();
  const adapter = ledger.adapterFor(seller.stellarAddress);
  const reserve = signReserveAuth(buyer, domain, reserveFields);
  ledger.revokeModuleApproval(buyer.stellarAddress);
  assert.equal(await adapter.isModuleApproved!(buyer.stellarAddress), false);
  await refuses(() => adapter.openChannel(reserve), "module_not_approved");
  ledger.approveModule(buyer.stellarAddress);
  assert.equal(await adapter.isModuleApproved!(buyer.stellarAddress), true);
  ledger.moduleFrozen = true;
  await refuses(() => adapter.openChannel(reserve), "module_frozen");
  ledger.moduleFrozen = false;
  await adapter.openChannel(reserve);

  ledger.moduleFrozen = true;
  const { channelIdHex } = reserveFields;
  const topUp = { channelIdHex, newReservedStroops: 6_000_000n, deadlineLedger: 1_060, seller: seller.stellarAddress };
  await refuses(() => adapter.topUpChannel(signTopUpAuth(buyer, domain, topUp)), "module_frozen");
  await adapter.cancelChannel(channelIdHex);
  assert.equal(ledger.getBuyer(buyer.stellarAddress)?.availableStroops, 10_000_000n, "money still gets out");
});

test("a new signing key voids the reserves of the old one for good", async () => {
  const ledger = fundedLedger();
  const reserve = signReserveAuth(buyer, domain, reserveFields);
  ledger.rotateSigningKey(buyer.stellarAddress, buyer.publicKeyHex);
  assert.equal(ledger.getBuyer(buyer.stellarAddress)?.reserveNonceFloor, 0n, "the same key changes nothing");
  ledger.rotateSigningKey(buyer.stellarAddress, seller.publicKeyHex);
  ledger.rotateSigningKey(buyer.stellarAddress, buyer.publicKeyHex);
  assert.equal(ledger.getBuyer(buyer.stellarAddress)?.reserveNonceFloor, 2n);
  await refuses(() => ledger.adapterFor(seller.stellarAddress).openChannel(reserve), "nonce_too_low");
});

test("a buyer's adapter gets a reserve back, and repeating a step is harmless", async () => {
  const ledger = fundedLedger();
  const sellers = ledger.adapterFor(seller.stellarAddress);
  const buyers = ledger.adapterFor(buyer.stellarAddress);
  const { channelIdHex } = reserveFields;
  await sellers.openChannel(signReserveAuth(buyer, domain, reserveFields));
  await refuses(() => sellers.requestClose!(channelIdHex), "not_authorized");
  assert.ok((await buyers.requestClose!(channelIdHex)).txHash);
  assert.equal((await buyers.requestClose!(channelIdHex)).txHash, null);
  await refuses(() => buyers.finalizeTimeoutClose!(channelIdHex), "rejected");
  ledger.sequence += 180;
  assert.ok((await buyers.finalizeTimeoutClose!(channelIdHex)).txHash);
  assert.equal((await buyers.finalizeTimeoutClose!(channelIdHex)).txHash, null);
  assert.equal(ledger.getBuyer(buyer.stellarAddress)?.availableStroops, 10_000_000n);
});

test("closing splits the reserve between seller, treasury and buyer", async () => {
  const ledger = fundedLedger();
  const adapter = ledger.adapterFor(seller.stellarAddress);
  const channelIdHex = reserveFields.channelIdHex;
  await adapter.openChannel(signReserveAuth(buyer, domain, reserveFields));
  const topUp = { channelIdHex, newReservedStroops: 6_000_000n, deadlineLedger: 1_060, seller: seller.stellarAddress };
  await adapter.topUpChannel(signTopUpAuth(buyer, domain, topUp));
  const voucher = (cumulativeAmountStroops: bigint) =>
    signSpendingAuth(buyer, domain, {
      channelIdHex,
      seq: 1n,
      cumulativeAmountStroops,
      usageHashHex: "00".repeat(32),
      receiptHashHex: "00".repeat(32),
    });
  await refuses(() => adapter.closeChannel(voucher(6_000_001n)), "invalid_amount");
  // The key that opened the channel signs its vouchers, whatever key the buyer uses by now.
  ledger.rotateSigningKey(buyer.stellarAddress, seller.publicKeyHex);
  await adapter.closeChannel(voucher(1_000_000n));
  assert.equal(ledger.payouts.get(seller.stellarAddress), 975_000n);
  assert.equal(ledger.treasury, 25_000n);
  const account = await adapter.getBuyer(buyer.stellarAddress);
  assert.deepEqual([account?.availableStroops, account?.lockedStroops], [9_000_000n, 0n]);
});

test("a buyer gets the whole reserve back from a seller who vanished", async () => {
  const ledger = fundedLedger();
  await ledger.adapterFor(seller.stellarAddress).openChannel(signReserveAuth(buyer, domain, reserveFields));
  ledger.requestClose(buyer.stellarAddress, reserveFields.channelIdHex);
  ledger.sequence += 179;
  assert.throws(() => ledger.finalizeTimeoutClose(reserveFields.channelIdHex), /still has time/);
  ledger.sequence += 1;
  ledger.finalizeTimeoutClose(reserveFields.channelIdHex);
  assert.equal(ledger.getBuyer(buyer.stellarAddress)?.availableStroops, 10_000_000n);
});

test("a voucher counts as settled only if the closed channel paid it", async () => {
  const { channelIdHex } = reserveFields;
  const voucher = (seq: bigint) =>
    signSpendingAuth(buyer, domain, {
      channelIdHex,
      seq,
      cumulativeAmountStroops: 1_000n * seq,
      usageHashHex: "00".repeat(32),
      receiptHashHex: "00".repeat(32),
    });
  const open = async () => {
    const ledger = fundedLedger();
    const adapter = ledger.adapterFor(seller.stellarAddress);
    const { value } = await adapter.openChannel(signReserveAuth(buyer, domain, reserveFields));
    assert.deepEqual([value.highestSeq, value.closeRequestedLedger], [0n, null]);
    return { ledger, adapter };
  };

  const paid = await open();
  assert.equal((await paid.adapter.closeChannel(voucher(2n))).value, "settled");
  assert.equal((await paid.adapter.getChannel(channelIdHex))!.highestSeq, 2n);
  assert.deepEqual(await paid.adapter.closeChannel(voucher(2n)), { value: "settled", txHash: null });
  assert.deepEqual(await paid.adapter.closeChannel(voucher(3n)), { value: "refunded", txHash: null });

  const late = await open();
  late.ledger.requestClose(buyer.stellarAddress, channelIdHex);
  assert.equal((await late.adapter.getChannel(channelIdHex))!.closeRequestedLedger, 1_000);
  late.ledger.sequence += 180;
  late.ledger.finalizeTimeoutClose(channelIdHex);
  assert.deepEqual(await late.adapter.closeChannel(voucher(1n)), { value: "refunded", txHash: null });
  assert.equal(late.ledger.payouts.get(seller.stellarAddress), 0n);
});

test("the Soroban adapter reads a channel in full and tells a refund from a settlement", async () => {
  const { channelIdHex } = reserveFields;
  // What `scValToNative` makes of the contract's `ChannelRecord`.
  const closed = {
    channel_id: Buffer.from(channelIdHex, "hex"),
    buyer: buyer.stellarAddress,
    buyer_ed25519_pk: Buffer.from(buyer.publicKeyHex, "hex"),
    seller: seller.stellarAddress,
    reserved_stroops: 5_000_000n,
    highest_seq: 0n,
    status: 2,
    opened_ledger: 1_000,
    expiry_ledger: 18_280,
    close_requested_ledger: 1_200,
  };
  assert.deepEqual(readChannelRecord(closed), {
    channelIdHex,
    buyer: buyer.stellarAddress,
    buyerPkHex: buyer.publicKeyHex,
    seller: seller.stellarAddress,
    reservedStroops: 5_000_000n,
    status: "closed",
    openedLedger: 1_000,
    expiryLedger: 18_280,
    highestSeq: 0n,
    closeRequestedLedger: 1_200,
  });
  assert.equal(readChannelRecord({ ...closed, close_requested_ledger: 0 }).closeRequestedLedger, null);

  class ClosedChannel extends SorobanSettlementAdapter {
    highestSeq = 0n;
    override async getChannel() {
      return readChannelRecord({ ...closed, highest_seq: this.highestSeq });
    }
  }
  const adapter = new ClosedChannel({
    chain: "stellar-testnet",
    rpcUrl: "http://127.0.0.1:1",
    networkPassphrase: PASSPHRASE,
    channelsContractId: CONTRACT,
    depositsContractId: CONTRACT,
    sellerSecret: Keypair.random().secret(),
  });
  const voucher = signSpendingAuth(buyer, domain, {
    channelIdHex,
    seq: 3n,
    cumulativeAmountStroops: 124n,
    usageHashHex: "00".repeat(32),
    receiptHashHex: "00".repeat(32),
  });
  assert.deepEqual(await adapter.closeChannel(voucher), { value: "refunded", txHash: null });
  adapter.highestSeq = 3n;
  assert.deepEqual(await adapter.closeChannel(voucher), { value: "settled", txHash: null });
});

test("contract failures get the code of the contract that raised them", () => {
  const log = "\n\nEvent log (newest first):\n   0: [Diagnostic Event] data:Error(Contract, #12)";
  const code = (detail: string, contract: "deposits" | "channels" = "channels") =>
    contractError(detail + log, "open_channel", contract).code;
  assert.equal(code("HostError: Error(Contract, #11)"), "insufficient_available");
  assert.equal(code("HostError: Error(Contract, #5)"), "invalid_ttl");
  assert.equal(code("HostError: Error(Contract, #21)"), "unavailable");
  assert.equal(code("HostError: Error(Contract, #22)"), "payout_refused");
  assert.equal(code("HostError: Error(Contract, #23)"), "invalid_channel_id");
  assert.equal(code("HostError: Error(Contract, #24)"), "module_not_approved");
  assert.equal(code("HostError: Error(Contract, #25)"), "module_frozen");
  assert.equal(code("HostError: Error(Contract, #24)", "deposits"), "module_frozen");
  assert.equal(code("HostError: Error(Contract, #25)", "deposits"), "module_not_approved");
  assert.equal(code("HostError: Error(Contract, #5)", "deposits"), "buyer_not_found");
  assert.equal(code("HostError: Error(Crypto, InvalidInput)"), "bad_signature");
  assert.equal(code("HostError: Error(Context, InvalidAction)"), "rejected");
});
