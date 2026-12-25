/** Encrypted requests at the seller: what is read, what is refused and when, and what is billed. */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  AUTH_HEADER,
  type BuyerRequest,
  type CanonicalInferRequest,
  E2EE_EVENT_PAD_BLOCK,
  E2EE_HEADER,
  E2eeError,
  E2eeResponseDecryptor,
  Ed25519Signer,
  HttpSellerTransport,
  type InMemoryLedger,
  NDJSON_CONTENT_TYPE,
  type OfferingSpec,
  RESERVE_HEADER,
  type RequestAuth,
  ResponseHasher,
  SSE_CONTENT_TYPE,
  SellerConnection,
  type SellerOp,
  type SellerRequest,
  SellerResponseError,
  type StreamEvent,
  type X25519KeyPair,
  decodeHeaderJson,
  encodeE2eeHeader,
  encodeHeaderJson,
  generateX25519KeyPair,
  maxBillableInputTokens,
  pricingHashHex,
  readE2eeHeader,
  readJsonStream,
  sha256Hex,
  signRequestAuth,
} from "@starcast/protocol";
import {
  ChannelBook,
  DEFAULT_SELLER_POLICY,
  FileChannelStore,
  MemoryChannelStore,
  SellerHandler,
  StarcastNode,
  type StarcastNodeOptions,
} from "../src/index.js";
import {
  MODEL,
  type Market,
  ask,
  createLedger,
  fundedBuyer,
  offering,
  openBuyerChannel,
  readAll,
  startMarket,
  waitFor,
} from "./support.js";

const { pricing_nusd: pricing } = offering;
const SECRET = "the vault opens at midnight";

/** Counts how often the seller begins to decrypt something. */
class CountingKeys implements X25519KeyPair {
  readonly #keys = generateX25519KeyPair();
  derived = 0;

  get publicKeyHex(): string {
    return this.#keys.publicKeyHex;
  }

  deriveSharedSecret(peerPkHex: string): Uint8Array {
    this.derived += 1;
    return this.#keys.deriveSharedSecret(peerPkHex);
  }
}

const keysOf = (node: StarcastNode, encryptionX25519PkHex: string) => ({
  seller: { address: node.sellerAddress, ed25519PkHex: node.sellerId, encryptionX25519PkHex },
});

/** A node that buyers reach directly, and one funded buyer. */
async function setup(t: TestContext, node: Partial<StarcastNodeOptions> = {}, known?: InMemoryLedger) {
  const e2ee = new CountingKeys();
  const market = await startMarket(t, {
    node: { endpoint: { mode: "direct" }, keepAliveMs: 20, e2ee, ...node },
    ...(known ? { ledger: known } : {}),
  });
  const { ledger, clock } = market;
  const buyer = fundedBuyer(ledger);
  const open = (change = {}, signer = buyer) =>
    openBuyerChannel(ledger, signer, market.node.sellerId, market.node.sellerAddress, {
      now: () => clock.now,
      ...keysOf(market.node, e2ee.publicKeyHex),
      ...change,
    });
  const refused = async (request: BuyerRequest, status: number, code: string): Promise<SellerResponseError> => {
    let refusal: SellerResponseError | undefined;
    await assert.rejects(market.connection.infer(request), (err: SellerResponseError) => {
      assert.equal(`${err.status} ${err.code}`, `${status} ${code}`, err.message);
      refusal = err;
      return true;
    });
    return refusal!;
  };
  const transport = new HttpSellerTransport(`${market.node.publicUrl}/v1`);
  return { ...market, e2ee, buyer, open, refused, transport };
}

/** The same, and how often the seller has read a buyer's account. */
async function countingReads(t: TestContext) {
  const reads = { count: 0 };
  const ledger = createLedger();
  const seller = Ed25519Signer.random();
  const settlement = ledger.adapterFor(seller.stellarAddress);
  const getBuyer = settlement.getBuyer.bind(settlement);
  settlement.getBuyer = (buyer) => {
    reads.count += 1;
    return getBuyer(buyer);
  };
  return { ...(await setup(t, { signer: seller, settlement }, ledger)), reads };
}

/** A connection that keeps what went to the seller and what came back, as they were on the way. */
function tapped(transport: HttpSellerTransport) {
  const calls: { op: SellerOp; request: SellerRequest; status: number; text: string }[] = [];
  const connection = new SellerConnection({
    async request(op, request) {
      const reply = await transport.request(op, request);
      const text = await readText(reply.body);
      calls.push({ op, request, status: reply.status, text });
      return { ...reply, body: (async function* () { yield text; })() };
    },
  });
  return { connection, calls };
}

/** A refusal without its encrypted part, whose random letters could spell anything. */
function readable(text: string): string {
  const { error } = JSON.parse(text);
  return JSON.stringify({ ...error, e2ee: undefined });
}

/** What the buyer makes of a refusal. */
async function refusalOf(call: Promise<unknown>): Promise<SellerResponseError> {
  const err = await call.then(() => null, (err: unknown) => err);
  assert.ok(err instanceof SellerResponseError, String(err));
  return err;
}

/** The same request with another body, signed again by `signer`. A `change` to undefined takes a field out. */
function resign(signer: Ed25519Signer, request: BuyerRequest, body: string, change: Partial<RequestAuth> = {}) {
  const auth = decodeHeaderJson(request.headers[AUTH_HEADER]!, AUTH_HEADER) as RequestAuth;
  const signed = signRequestAuth(signer, { ...auth, request_hash: sha256Hex(body), ...change });
  return { ...request, body, headers: { ...request.headers, [AUTH_HEADER]: encodeHeaderJson(signed) } };
}

const withHeader = (request: BuyerRequest, name: string, value: string): BuyerRequest => ({
  ...request,
  headers: { ...request.headers, [name]: value },
});

const without = (request: BuyerRequest, name: string): BuyerRequest => {
  const { [name]: _dropped, ...headers } = request.headers;
  return { ...request, headers };
};

/** The same request with another encryption header, which `signer` signs as well. */
const encryptedBy = (signer: Ed25519Signer, request: BuyerRequest, header: string): BuyerRequest =>
  resign(signer, withHeader(request, E2EE_HEADER, header), request.body, { e2ee_hash: sha256Hex(header) });

async function readText(body: AsyncIterable<string>): Promise<string> {
  let text = "";
  for await (const chunk of body) text += chunk;
  return text;
}

// --- Selling -------------------------------------------------------------------

test("an encrypted turn costs, streams and settles exactly like a plain one, tunnelled or direct", async (t) => {
  for (const mode of ["tunnel", "direct"] as const) {
    const { ledger, node, model, connection, discovery } = await startMarket(t, { node: { endpoint: { mode } } });
    const [candidate] = await discovery.query({ model: MODEL });
    const key = candidate!.manifest.encryption_x25519_pk!;
    assert.match(key, /^[0-9a-f]{64}$/);
    const buy = async (change: object) => {
      const channel = openBuyerChannel(ledger, fundedBuyer(ledger), node.sellerId, node.sellerAddress, change);
      const request = ask(SECRET);
      const first = await readAll(await channel.infer(connection, request, pricing));
      const second = await readAll(await channel.infer(connection, ask("Again é👋"), pricing));
      const { spent_stroops: spent, status } = await channel.close(connection);
      const bills = [first, second].map(({ all, text, types, receipt }) => {
        const { usage, turn_nusd, cumulative_nusd, response_hash, seq, finish_reason } = receipt!;
        const hasher = new ResponseHasher();
        for (const event of all) if (event.type === "delta") hasher.add(event);
        const hasPlainHash = response_hash === hasher.digestHex();
        return { hasPlainHash, bill: { text, types, usage, turn_nusd, cumulative_nusd, seq, finish_reason } };
      });
      const outcome = { bills: bills.map(({ bill }) => bill), spent, status };
      const hasPlainHashes = bills.map(({ hasPlainHash }) => hasPlainHash);
      return { request, requestHash: first.receipt!.request_hash, hasPlainHashes, outcome };
    };
    const plain = await buy({});
    const encrypted = await buy(keysOf(node, key));
    assert.deepEqual(encrypted.outcome, plain.outcome, mode);
    assert.deepEqual([plain.hasPlainHashes, encrypted.hasPlainHashes], [[true, true], [false, false]], "keyed or not");
    assert.equal(encrypted.outcome.bills[0]!.text, `You said: ${SECRET}`);
    assert.equal(plain.requestHash, sha256Hex(JSON.stringify(plain.request)));
    assert.notEqual(encrypted.requestHash, sha256Hex(JSON.stringify(encrypted.request)), "it is that of the encrypted body");
    assert.deepEqual(model.requests[2], encrypted.request, "the model gets the plain request");
  }
});

test("everything in an encrypted reply is encrypted but the keep-alives, in both stream formats", async (t) => {
  const { open, model, transport } = await setup(t);
  model.behaviour = "hangs";
  for (const [accept, blank] of [
    [SSE_CONTENT_TYPE, ": keep-alive\n\n"],
    [NDJSON_CONTENT_TYPE, "\n\n"],
  ] as const) {
    const buyer = new AbortController();
    const { e2ee, ...prepared } = open().prepareInfer(ask(SECRET), pricing);
    const reply = await transport.request("infer", withHeader({ ...prepared, signal: buyer.signal }, "accept", accept));
    assert.deepEqual([reply.status, reply.headers["content-type"], reply.headers[E2EE_HEADER]], [200, accept, "1"]);
    let text = "";
    await assert.rejects(async () => {
      for await (const chunk of reply.body) {
        text += chunk;
        if (text.includes(blank)) buyer.abort();
      }
    });
    assert.match(text, accept === SSE_CONTENT_TYPE ? /^event: e2ee\ndata: \{"type":"e2ee","seq":0,/ : /^\{"type":"e2ee","seq":0,/);
    assert.doesNotMatch(text, /You|said|delta|usage|tokens/);
    const events: unknown[] = [];
    const decryptor = new E2eeResponseDecryptor(e2ee!.keys.resKey, e2ee!.context);
    for await (const event of readJsonStream((async function* () { yield text; })(), accept)) events.push(decryptor.decrypt(event));
    assert.deepEqual(events.slice(0, 2).map((event) => (event as StreamEvent).type), ["delta", "usage"]);
    assert.deepEqual(events[0], { type: "delta", text: "You " });
  }
});

test("a failure in the middle of an encrypted reply is encrypted too", async (t) => {
  const { open, model, transport, connection } = await setup(t);
  model.behaviour = "down";
  const { e2ee: _e2ee, ...prepared } = open().prepareInfer(ask("Hi"), pricing);
  const text = await readText((await transport.request("infer", prepared)).body);
  assert.match(text, /^event: e2ee\n/);
  assert.doesNotMatch(text, /error|memory/);
  const { all } = await readAll(await open().infer(connection, ask("Hi"), pricing));
  assert.deepEqual(all.map((event) => event.type === "error" && event.error.code), ["upstream_error"]);
});

test("a plain request still gets a plain reply", async (t) => {
  const { open, node, transport, e2ee } = await setup(t);
  const plain = open({ seller: { address: node.sellerAddress, ed25519PkHex: node.sellerId } });
  const reply = await transport.request("infer", plain.prepareInfer(ask("Hi"), pricing));
  assert.deepEqual([reply.status, reply.headers[E2EE_HEADER]], [200, undefined]);
  assert.match(await readText(reply.body), /^event: delta\ndata: \{"type":"delta","text":"You "\}\n\n/);
  assert.equal(e2ee.derived, 0);
});

test("encrypted first requests sent at once share one channel, even if only one may wait for it", async (t) => {
  const { open, connection, e2ee, ledger, buyer } = await setup(t, { policy: { maxWaitingOpens: 1 } });
  const channel = open();
  const together = await Promise.all(["one", "two", "three"].map((text) => channel.infer(connection, ask(text), pricing)));
  const texts: string[] = [];
  for (const events of together) texts.push((await readAll(events)).text);
  assert.deepEqual(texts, ["one", "two", "three"].map((text) => `You said: ${text}`));
  assert.equal(channel.voucher!.seq, 3n);
  assert.equal(ledger.getBuyer(buyer.stellarAddress)!.activeChannels, 1);
  assert.equal(e2ee.derived, 3);
});

// --- Billing -------------------------------------------------------------------

test("the reserve must cover the plain request, not the longer encrypted one", async (t) => {
  const { open, connection, node } = await setup(t);
  // Some 121,000 stroops for the plain bytes, and 160,000 for those that are sent.
  const long = () => ask("x".repeat(360_000));
  const change = { maxAmountStroops: 130_000n };
  const encrypted = open(change).prepareInfer(long(), pricing);
  assert.ok(encrypted.body.length > 480_000);
  assert.equal((await readAll(await open(change).infer(connection, long(), pricing))).receipt!.seq, "1");
  const plain = open({ ...change, seller: { address: node.sellerAddress, ed25519PkHex: node.sellerId } });
  assert.equal((await readAll(await plain.infer(connection, long(), pricing))).receipt!.seq, "1");
  const tooLong = open(change).infer(connection, ask("x".repeat(400_000)), pricing);
  await assert.rejects(tooLong, { code: "reserve_rejected" });
});

test("no more input is billed than the plain request can hold", async (t) => {
  const { open, connection, model } = await setup(t);
  model.infer = async function* () {
    yield { type: "delta", text: "Hi" };
    yield { type: "usage", input_tokens: 900_000, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 1, reasoning_tokens: 0 };
    yield { type: "done", finish_reason: "stop" };
  };
  const request = ask("é".repeat(1_000));
  const channel = open();
  // The buyer checks the same limit, and refuses to pay for one token more.
  const { receipt } = await readAll(await channel.infer(connection, request, pricing));
  assert.equal(receipt!.usage.input_tokens, maxBillableInputTokens(Buffer.byteLength(JSON.stringify(request))));
  assert.equal(channel.voucher!.seq, 1n);
});

test("a reply that was left is paid before the next one, though both requests were encrypted", async (t) => {
  const { open, connection, model, clock } = await setup(t);
  const channel = open();
  model.behaviour = "hangs";
  const leaving = new AbortController();
  const events = await channel.infer(connection, ask("Tell me a story"), pricing, leaving.signal);
  let seen = 0;
  await assert.rejects(async () => {
    for await (const _ of events) if (++seen === 4) leaving.abort();
  });
  await waitFor(() => model.aborted === 1, "the model stops working");
  model.behaviour = "good";
  clock.now += 11_000;
  // The first try gets voucher_required. The second one is encrypted with a new key.
  const next = await readAll(await channel.infer(connection, ask("Hi"), pricing));
  assert.deepEqual([next.text, next.receipt!.seq, channel.voucher!.seq], ["You said: Hi", "2", 2n]);
});

// --- Refusing --------------------------------------------------------------------

test("nothing is decrypted before the buyer's signature is checked", async (t) => {
  const { open, refused, connection, e2ee, ledger, buyer, clock, model } = await setup(t);
  const stranger = Ed25519Signer.random();

  // On a channel that does not exist yet.
  const fresh = open().prepareInfer(ask(SECRET), pricing);
  await refused(without(fresh, AUTH_HEADER), 401, "invalid_auth");
  await refused({ ...fresh, body: fresh.body.replace('"ct":"', '"ct":"A') }, 401, "invalid_auth");
  await refused(resign(stranger, fresh, fresh.body), 401, "invalid_auth");
  await refused(without(fresh, RESERVE_HEADER), 402, "reserve_required");
  const foreign = open().prepareInfer(ask("Hi"), pricing).headers[RESERVE_HEADER]!;
  await refused(withHeader(fresh, RESERVE_HEADER, foreign), 400, "invalid_request");
  const reserve = decodeHeaderJson(fresh.headers[RESERVE_HEADER]!, RESERVE_HEADER) as { sig: string };
  const forged = encodeHeaderJson({ ...reserve, sig: "11".repeat(64) });
  assert.equal((await refused(withHeader(fresh, RESERVE_HEADER, forged), 402, "reserve_rejected")).details.reason, "bad_signature");
  const penniless = await refused(open({}, stranger).prepareInfer(ask("Hi"), pricing), 402, "reserve_rejected");
  assert.equal(penniless.details.reason, "buyer_not_found");
  assert.deepEqual([e2ee.derived, ledger.getBuyer(buyer.stellarAddress)!.activeChannels], [0, 0]);

  // And on one that does.
  const channel = open();
  await readAll(await channel.infer(connection, ask("Hi"), pricing));
  assert.equal(e2ee.derived, 1);
  const next = channel.prepareInfer(ask(SECRET), pricing);
  assert.ok(!(RESERVE_HEADER in next.headers));
  await refused(resign(stranger, next, next.body), 401, "invalid_auth");
  clock.now += 121_000;
  await refused(next, 401, "invalid_auth");
  await channel.close(connection);
  await refused(channel.prepareInfer(ask("Hi"), pricing), 409, "channel_closed");
  assert.deepEqual([e2ee.derived, model.requests.length], [2, 1], "one of them for the answer to `close`");
});

test("a request that was seen before, or comes after the end, is refused before it costs a decryption", async (t) => {
  const { open, connection, refused, e2ee, model } = await setup(t);
  const channel = open();
  const first = channel.prepareInfer(ask(SECRET), pricing);
  const { receipt } = await readAll(await connection.infer(first));
  assert.equal(e2ee.derived, 1);
  await refused(first, 409, "duplicate_request");
  // Also with another key and body, which only the buyer can sign.
  const { request_id } = decodeHeaderJson(first.headers[AUTH_HEADER]!, AUTH_HEADER) as RequestAuth;
  await refused(channel.prepareInfer(ask("Hi", { request_id }), pricing), 409, "duplicate_request");
  assert.deepEqual([e2ee.derived, model.requests.length], [1, 1]);
  assert.equal(receipt!.seq, "1");

  const closed = open();
  await readAll(await closed.infer(connection, ask("Hi"), pricing));
  const late = closed.prepareInfer(ask("Hi"), pricing);
  await closed.close(connection);
  const before = e2ee.derived;
  await refused(late, 409, "channel_closed");
  assert.equal(e2ee.derived, before);
});

test("the first request of a channel reads the buyer's account once, encrypted or not", async (t) => {
  const { open, connection, node, ledger, reads } = await countingReads(t);
  for (const change of [{}, { seller: { address: node.sellerAddress, ed25519PkHex: node.sellerId } }]) {
    const before = reads.count;
    const channel = open(change);
    await readAll(await channel.infer(connection, ask("Hi"), pricing));
    assert.equal(reads.count - before, 1);
    assert.equal(ledger.getChannel(channel.channelIdHex)!.status, "active");
  }
});

test("a seller without a key does not send buyers after a newer manifest", async (t) => {
  const { ledger, seller, open } = await setup(t);
  const settlement = ledger.adapterFor(seller.stellarAddress);
  const options = { settlement, now: Date.now, log: () => {} };
  const handler = new SellerHandler({
    ...options,
    book: new ChannelBook({ ...options, signer: seller, store: new MemoryChannelStore(), policy: DEFAULT_SELLER_POLICY }),
    domain: settlement.domain,
    sellerEd25519PkHex: seller.publicKeyHex,
    offerings: () => new Map(),
    keepAliveMs: 1_000,
    cancelDrainTimeoutMs: 1_000,
  });
  const reply = await handler.request("infer", open({ now: Date.now }).prepareInfer(ask(SECRET), pricing));
  const { error } = JSON.parse(await readText(reply.body));
  assert.deepEqual([reply.status, error.code, error.retryable], [400, "invalid_request", false]);
});

test("a buyer whose key was rotated on the ledger is known by the new one", async (t) => {
  const { open, connection, refused, ledger, buyer, e2ee } = await setup(t);
  const next = Ed25519Signer.random();
  ledger.rotateSigningKey(buyer.stellarAddress, next.publicKeyHex);
  const { reserveNonceFloor } = ledger.getBuyer(buyer.stellarAddress)!;
  await refused(open().prepareInfer(ask("Hi"), pricing), 402, "reserve_rejected");
  assert.equal(e2ee.derived, 0);
  const channel = open({ signer: next, reserveNonce: reserveNonceFloor });
  assert.equal((await readAll(await channel.infer(connection, ask("Hi"), pricing))).text, "You said: Hi");
});

test("a body that does not decrypt is refused before a channel is opened", async (t) => {
  const { open, refused, buyer, ledger, model } = await setup(t);
  const good = open().prepareInfer(ask(SECRET), pricing);
  const { ct } = JSON.parse(good.body) as { ct: string };
  const changed = Buffer.from(ct, "base64");
  changed[10]! ^= 1;
  const bodies = [
    JSON.stringify({ v: 1, ct: changed.toString("base64") }),
    JSON.stringify({ v: 1, ct: `${ct}\n` }),
    JSON.stringify({ v: 2, ct }),
    JSON.stringify({ v: 1 }),
    JSON.stringify(ask(SECRET)),
    "not json",
  ];
  const undecryptable: BuyerRequest[] = bodies.map((body) => resign(buyer, good, body));
  // Keys that the buyer signed for, but did not encrypt with.
  const { seller_x25519_pk: sellerPk } = readE2eeHeader(good.headers[E2EE_HEADER]!);
  for (const buyerPk of [generateX25519KeyPair().publicKeyHex, `01${"00".repeat(31)}`]) {
    undecryptable.push(encryptedBy(buyer, good, encodeE2eeHeader(buyerPk, sellerPk)));
  }
  // The buyer signed it for one request ID, and encrypted it for another.
  undecryptable.push(resign(buyer, good, good.body, { request_id: "another-request" }));
  for (const request of undecryptable) {
    assert.equal((await refused(request, 400, "invalid_request")).message, "Could not decrypt the request body");
  }
  for (const header of ["", "1", encodeHeaderJson({ v: 1 }), encodeE2eeHeader("00".repeat(32), sellerPk)]) {
    await refused(encryptedBy(buyer, good, header), 400, "invalid_request");
  }
  assert.deepEqual([ledger.getBuyer(buyer.stellarAddress)!.activeChannels, model.requests.length], [0, 0]);
});

test("a request whose header was stripped is not taken for a plain one", async (t) => {
  const { open, transport, e2ee, model } = await setup(t);
  const { headers, body } = open().prepareInfer(ask(SECRET), pricing);
  const { [E2EE_HEADER]: _stripped, ...rest } = headers;
  const reply = await transport.request("infer", { headers: rest, body });
  assert.equal(reply.status, 401);
  assert.equal(JSON.parse(await readText(reply.body)).error.code, "invalid_auth");
  assert.deepEqual([e2ee.derived, model.requests.length], [0, 0]);
});

test("the encryption header counts only as the buyer signed it, for infer as for close", async (t) => {
  const { open, node, buyer, transport, clock, e2ee, model } = await setup(t);
  const { connection, calls } = tapped(transport);
  const thief = encodeE2eeHeader(generateX25519KeyPair().publicKeyHex, e2ee.publicKeyHex);
  const stranger = Ed25519Signer.random();
  const plain = { seller: { address: node.sellerAddress, ed25519PkHex: node.sellerId } };

  for (const change of [{}, plain]) {
    const encrypts = change !== plain;
    // On a channel that is not open yet, and on one with a receipt that a refusal would list.
    const fresh = open(change).prepareInfer(ask(SECRET), pricing);
    const channel = open(change);
    await readAll(await connection.infer(channel.prepareInfer(ask("Hi"), pricing)));
    clock.now += 11_000;
    assert.equal((await refusalOf(channel.close(connection))).code, "voucher_required");
    const targets: [SellerOp, BuyerRequest][] = [
      ["infer", fresh],
      ["infer", channel.prepareInfer(ask(SECRET), pricing)],
      ["close", calls.at(-1)!.request],
    ];
    for (const [op, sent] of targets) {
      const { e2ee: _keys, ...request } = sent as BuyerRequest;
      const auth = decodeHeaderJson(request.headers[AUTH_HEADER]!, AUTH_HEADER) as RequestAuth;
      const header = request.headers[E2EE_HEADER];
      assert.equal(auth.e2ee_hash, header && sha256Hex(header));
      const claim = (e2ee_hash: unknown, from: BuyerRequest = request): BuyerRequest =>
        withHeader(from, AUTH_HEADER, encodeHeaderJson({ ...auth, e2ee_hash }));
      /** Even with the buyer's own signature, such a field is no hash. */
      const signed = (e2ee_hash: unknown) => resign(buyer, request, request.body, { e2ee_hash } as Partial<RequestAuth>);
      const swapped = withHeader(request, E2EE_HEADER, thief);
      const attacks: [what: string, request: BuyerRequest, message: RegExp][] = [
        [encrypts ? "swapped" : "injected", swapped, encrypts ? /does not match/ : /not covered/],
        ["another header and its hash", claim(sha256Hex(thief), swapped), /not signed by the buyer/],
        ["another header, signed by a stranger", encryptedBy(stranger, request, thief), /not signed by the buyer/],
        ["null for a hash", signed(null), /e2ee_hash must be 64 lowercase hex/],
        ["a short hash", signed("ab".repeat(31)), /e2ee_hash must be 64 lowercase hex/],
        ["a hash in capitals", signed(sha256Hex(thief).toUpperCase()), /e2ee_hash must be 64 lowercase hex/],
        ...(encrypts
          ? ([
              ["stripped", without(request, E2EE_HEADER), /does not match/],
              ["hash taken out", claim(undefined), /not covered/],
              ["one more character", withHeader(request, E2EE_HEADER, `${header}A`), /does not match/],
              // An `infer` without both is a plain one, whose body then is no request.
              ...(op === "close" ? [["both taken out", claim(undefined, without(request, E2EE_HEADER)), /not signed by the buyer/]] : []),
            ] as [string, BuyerRequest, RegExp][])
          : ([["a hash and no header", signed(sha256Hex(thief)), /does not match/]] as [string, BuyerRequest, RegExp][])),
      ];
      for (const [what, attack, message] of attacks) {
        const before = [e2ee.derived, model.requests.length];
        const reply = await transport.request(op, attack);
        const { error, ...rest } = JSON.parse(await readText(reply.body));
        assert.deepEqual([reply.status, error.code], [401, "invalid_auth"], `${op}: ${what}`);
        assert.match(error.message, message, `${op}: ${what}`);
        assert.deepEqual([Object.keys(error), Object.keys(rest)], [["code", "message", "retryable"], []], `${op}: ${what}`);
        assert.deepEqual([e2ee.derived, model.requests.length], before, `${op}: ${what}, before any key is derived`);
      }
    }
    // None of that was held against the buyer: the same signed requests still count.
    const [, , [, close]] = targets;
    assert.equal((await transport.request("close", close)).status, 402);
    await channel.infer(connection, ask("Hi"), pricing).then(readAll);
    assert.equal((await channel.close(connection)).status, "settled");
  }
});

test("an error in plain text repeats nothing that came encrypted", async (t) => {
  const { open, transport, node } = await setup(t);
  const send = async (change: object, request: Partial<CanonicalInferRequest>) => {
    const { headers, body }: SellerRequest = open(change).prepareInfer(ask(SECRET, request), pricing);
    const reply = await transport.request("infer", { headers, body });
    return { status: reply.status, text: await readText(reply.body) };
  };
  const unknown = await send({}, { service_id: "secret/model" });
  assert.equal(unknown.status, 404);
  assert.doesNotMatch(unknown.text, /secret/);
  const tooMuch = await send({}, { max_output_tokens: 9_000 });
  assert.equal(tooMuch.status, 400);
  assert.doesNotMatch(tooMuch.text, /vault|Qwen|8192|max_output/);
  const plain = { seller: { address: node.sellerAddress, ed25519PkHex: node.sellerId } };
  assert.match((await send(plain, { service_id: "secret/model" })).text, /does not serve secret\/model/);
});

test("unpaid receipts of encrypted turns are never sent in plain text, with or without the header", async (t) => {
  const { open, transport, clock, buyer, node } = await setup(t);
  const leaks = /"receipts"|service_id|usage|tokens|_hash|nusd|seq|Qwen|stroops|\d/;
  const { connection, calls } = tapped(transport);
  const leaveUnpaid = async (change = {}) => {
    const channel = open(change);
    const { receipt } = await readAll(await connection.infer(channel.prepareInfer(ask(SECRET), pricing)));
    clock.now += 11_000;
    return { channel, receipt };
  };
  const { channel, receipt } = await leaveUnpaid();

  for (const refuse of [
    () => connection.infer(channel.prepareInfer(ask("Hi"), pricing)),
    () => channel.close(connection),
  ]) {
    const refusal = await refusalOf(refuse());
    assert.equal(refusal.code, "voucher_required");
    assert.deepEqual(refusal.details, { receipts: [receipt] });
    const { status, text, op, request } = calls.at(-1)!;
    const { error } = JSON.parse(text);
    assert.deepEqual([status, Object.keys(error).sort()], [402, ["code", "e2ee", "message", "retryable"]]);
    assert.doesNotMatch(readable(text), leaks);

    // The directory takes the header off, but the buyer has signed that there is one.
    const bare = await transport.request(op, without(request, E2EE_HEADER));
    assert.deepEqual([bare.status, JSON.parse(await readText(bare.body)).error], [401, {
      code: "invalid_auth",
      message: "The signature does not match the encryption header",
      retryable: false,
    }]);

    // Not even the buyer gets them without encryption.
    if (op !== "close") continue;
    const plainClose = resign(buyer, without(request, E2EE_HEADER), request.body, { e2ee_hash: undefined });
    const plainReply = await transport.request(op, plainClose);
    assert.deepEqual(JSON.parse(await readText(plainReply.body)).error, {
      code: "voucher_required",
      message: "Send an encrypted request to retrieve unpaid receipts",
      retryable: false,
    });
  }
  const plainBody = JSON.stringify(ask("Hi"));
  const { headers: rest } = without(channel.prepareInfer(ask("Hi"), pricing), E2EE_HEADER);
  const plainRequest = resign(buyer, { headers: rest, body: plainBody }, plainBody, {
    request_id: (JSON.parse(plainBody) as CanonicalInferRequest).request_id,
    pricing_hash: pricingHashHex(pricing),
    e2ee_hash: undefined,
  });
  const plainRefusal = await refusalOf(connection.infer(plainRequest));
  assert.deepEqual([plainRefusal.code, plainRefusal.details], ["voucher_required", {}]);

  // With it, the next turn finds, checks and pays them by itself.
  assert.equal((await readAll(await channel.infer(connection, ask("Hi"), pricing))).receipt!.seq, "2");
  assert.equal((await channel.close(connection)).status, "settled");

  // The pattern does find a leak: this is what a plain turn shows.
  await leaveUnpaid({ seller: { address: node.sellerAddress, ed25519PkHex: node.sellerId } }).then(({ channel }) =>
    refusalOf(channel.close(connection)),
  );
  assert.match(readable(calls.at(-1)!.text), leaks);
});

test("a refusal that was changed on its way is no refusal", async (t) => {
  const { open, connection, clock, transport } = await setup(t);
  const channel = open();
  await readAll(await connection.infer(channel.prepareInfer(ask(SECRET), pricing)));
  clock.now += 11_000;
  const relabelling = new SellerConnection({
    async request(op, request) {
      const reply = await transport.request(op, request);
      const text = (await readText(reply.body)).replace("voucher_required", "price_changed");
      return { ...reply, body: (async function* () { yield text; })() };
    },
  });
  await assert.rejects(channel.infer(relabelling, ask("Hi"), pricing), E2eeError);
  await assert.rejects(channel.close(relabelling), E2eeError);
  assert.equal((await readAll(await channel.infer(connection, ask("Hi"), pricing))).receipt!.seq, "2");
});

test("neither headers nor refusals tell which of two models an encrypted request is for", async (t) => {
  const { open, model, node, transport } = await setup(t);
  const cheap = { input: 7, cache_read: 1, cache_write: 9, output: 30, long_context_threshold: 0 };
  const other: OfferingSpec = {
    ...offering,
    service_id: "Tiny/Model-1B",
    aliases: [],
    max_output_tokens: 512,
    pricing_nusd: { ...cheap, input: 98_765 },
  };
  model.offered = [offering, other];
  await node.heartbeat();
  const { connection, calls } = tapped(transport);

  /** Everything that somebody on the way sees of one refusal, and what the buyer gets. */
  const observe = async ({ service_id, pricing_nusd }: OfferingSpec, what: string) => {
    const buy = (channel: ReturnType<typeof open>, prices = pricing_nusd, change = {}, text = SECRET) =>
      channel.infer(connection, ask(text, { service_id, ...change }), prices);
    const refusal = await refusalOf(
      what === "price_changed" ? buy(open(), { ...pricing_nusd, output: 1 })
      : what === "invalid_request" ? buy(open(), pricing_nusd, { max_output_tokens: 9_999 })
      : what === "reserve_rejected" ? buy(open({ maxAmountStroops: 100_001n }), pricing_nusd, {}, "x".repeat(400_000))
      : (async () => {
          const channel = open({ maxAmountStroops: 400_000n });
          await readAll(await buy(channel));
          return buy(channel, pricing_nusd, {}, "x".repeat(1_300_000));
        })(),
    );
    assert.equal(refusal.code, what);
    const { request, text, status } = calls.at(-1)!;
    const { error } = JSON.parse(text);
    const { pricing_hash } = decodeHeaderJson(request.headers[AUTH_HEADER]!, AUTH_HEADER) as RequestAuth;
    for (const known of [offering, other]) assert.notEqual(pricing_hash, pricingHashHex(known.pricing_nusd), what);
    assert.doesNotMatch(readable(text), /\d|Tiny|Qwen|max_output|tokens/, what);
    const seen = { status, ...error, e2ee: { ...error.e2ee, nonce: error.e2ee.nonce.length, ct: error.e2ee.ct.length } };
    return { seen, read: { message: refusal.message, details: refusal.details } };
  };

  const expected: Record<string, [RegExp | object, RegExp | object]> = {
    price_changed: [{ pricing_nusd: offering.pricing_nusd }, { pricing_nusd: other.pricing_nusd }],
    invalid_request: [/at most 8192/, /at most 512/],
    reserve_rejected: [/reserve of \d+/, /reserve of \d+/],
    top_up_required: [{ reserved_stroops: "400000" }, { reserved_stroops: "400000" }],
  };
  for (const [what, wants] of Object.entries(expected)) {
    const [a, b] = [await observe(offering, what), await observe(other, what)];
    assert.deepEqual(a.seen, b.seen, what);
    assert.notDeepEqual(a.read, b.read, `the buyer does see the difference: ${what}`);
    for (const [i, { read }] of [a, b].entries()) {
      const want = wants[i]!;
      if (want instanceof RegExp) assert.match(read.message, want);
      else assert.deepEqual({ ...read.details, ...want }, read.details);
    }
  }
});

test("the size of each encrypted event is a whole number of blocks", async (t) => {
  const { open, transport } = await setup(t);
  const { connection, calls } = tapped(transport);
  await readAll(await open().infer(connection, ask("a bcde fghijklm nopqrstuvw"), pricing));
  const sizes = [...calls[0]!.text.matchAll(/"ct":"([^"]+)"/g)].map(([, ct]) => Buffer.from(ct!, "base64").length - 16);
  assert.ok(sizes.length > 8);
  assert.ok(sizes.every((size) => size > 0 && size % E2EE_EVENT_PAD_BLOCK === 0), sizes.join());
});

// --- Keys ------------------------------------------------------------------------

/** The error exactly as it is sent. */
async function rawError(market: Market, request: SellerRequest) {
  const transport = new HttpSellerTransport(`${market.directoryUrl}/v1/route/${market.node.sellerId}`);
  const reply = await transport.request("infer", { headers: request.headers, body: request.body });
  return { status: reply.status, body: JSON.parse(await readText(reply.body)) };
}

test("a restarted node has a new key, says so, and goes on with the same channel", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "starcast-node-"));
  t.after(() => rm(folder, { recursive: true }));
  const market = await startMarket(t, { node: { store: new FileChannelStore(folder) } });
  const { ledger, node, seller, model, connection, discovery, directoryUrl, clock } = market;
  /** Undefined while the node is not connected. */
  const keyOnSale = async () => (await discovery.query({ model: MODEL }))[0]?.manifest.encryption_x25519_pk;
  const oldKey = (await keyOnSale())!;
  const channel = openBuyerChannel(ledger, fundedBuyer(ledger), node.sellerId, node.sellerAddress, {
    now: () => clock.now,
    ...keysOf(node, oldKey),
  });
  await readAll(await channel.infer(connection, ask("Hi"), pricing));
  await node.stop({ settle: false });
  for (const file of await readdir(folder)) assert.ok(!(await readFile(join(folder, file), "utf8")).includes(oldKey));

  clock.now += 1_000;
  const restarted = new StarcastNode({
    signer: seller,
    settlement: (ledger as InMemoryLedger).adapterFor(seller.stellarAddress),
    plugins: [model],
    directoryUrl,
    store: new FileChannelStore(folder),
    now: () => clock.now,
  });
  await restarted.start();
  t.after(() => restarted.stop({ settle: false, drainMs: 0 }));
  await waitFor(async () => ![undefined, oldKey].includes(await keyOnSale()), "the new manifest is published");
  const newKey = await keyOnSale();

  const { status, body } = await rawError(market, channel.prepareInfer(ask("Hi"), pricing));
  assert.equal(status, 409);
  assert.deepEqual(body, {
    error: {
      code: "encryption_key_rotated",
      message: "The seller rotated its encryption key; refresh the manifest and retry",
      retryable: true,
    },
  });
  await assert.rejects(channel.infer(connection, ask("Hi"), pricing), { code: "encryption_key_rotated", retryable: true });
  const next = await readAll(await channel.infer(connection, ask("Hi"), pricing, undefined, newKey));
  assert.deepEqual([next.text, next.receipt!.seq, channel.voucher!.seq], ["You said: Hi", "2", 2n]);
  assert.equal(model.requests.length, 2);
  await assert.rejects(channel.close(connection), { status: 409, code: "encryption_key_rotated" });
  assert.equal((await channel.close(connection, undefined, newKey)).status, "settled");
});
