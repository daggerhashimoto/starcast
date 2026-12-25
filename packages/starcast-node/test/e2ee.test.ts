/** Encrypted requests at the seller: what is read, what is refused and when, and what is billed. */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  AUTH_HEADER,
  type CanonicalInferRequest,
  E2EE_HEADER,
  Ed25519Signer,
  HttpSellerTransport,
  type InferRequest,
  type InMemoryLedger,
  NDJSON_CONTENT_TYPE,
  RESERVE_HEADER,
  type RequestAuth,
  SSE_CONTENT_TYPE,
  type SellerRequest,
  type SellerResponseError,
  type StreamEvent,
  type X25519KeyPair,
  decodeHeaderJson,
  encodeE2eeHeader,
  encodeHeaderJson,
  generateX25519KeyPair,
  maxBillableInputTokens,
  readE2eeHeader,
  readJsonStream,
  sha256Hex,
  signRequestAuth,
} from "@starcast/protocol";
import { FileChannelStore, StarcastNode, type StarcastNodeOptions } from "../src/index.js";
import {
  MODEL,
  type Market,
  ask,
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
async function setup(t: TestContext, node: Partial<StarcastNodeOptions> = {}) {
  const e2ee = new CountingKeys();
  const market = await startMarket(t, { node: { endpoint: { mode: "direct" }, keepAliveMs: 20, e2ee, ...node } });
  const { ledger, clock } = market;
  const buyer = fundedBuyer(ledger);
  const open = (change = {}, signer = buyer) =>
    openBuyerChannel(ledger, signer, market.node.sellerId, market.node.sellerAddress, {
      now: () => clock.now,
      ...keysOf(market.node, e2ee.publicKeyHex),
      ...change,
    });
  const refused = async (request: InferRequest, status: number, code: string): Promise<SellerResponseError> => {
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

/** The same request with another body, signed again by `signer`. */
function resign(signer: Ed25519Signer, request: InferRequest, body: string, change: Partial<RequestAuth> = {}) {
  const auth = decodeHeaderJson(request.headers[AUTH_HEADER]!, AUTH_HEADER) as RequestAuth;
  const signed = signRequestAuth(signer, { ...auth, request_hash: sha256Hex(body), ...change });
  return { ...request, body, headers: { ...request.headers, [AUTH_HEADER]: encodeHeaderJson(signed) } };
}

const withHeader = (request: InferRequest, name: string, value: string): InferRequest => ({
  ...request,
  headers: { ...request.headers, [name]: value },
});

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
      const bills = [first, second].map(({ text, types, receipt }) => {
        const { usage, turn_nusd, cumulative_nusd, response_hash, seq, finish_reason } = receipt!;
        return { text, types, usage, turn_nusd, cumulative_nusd, response_hash, seq, finish_reason };
      });
      return { request, requestHash: first.receipt!.request_hash, outcome: { bills, spent, status } };
    };
    const plain = await buy({});
    const encrypted = await buy(keysOf(node, key));
    assert.deepEqual(encrypted.outcome, plain.outcome, mode);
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
    for await (const event of readJsonStream((async function* () { yield text; })(), accept)) events.push(e2ee!.decrypt(event));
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
  const without = (request: InferRequest, name: string): InferRequest => {
    const { [name]: _dropped, ...headers } = request.headers;
    return { ...request, headers };
  };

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
  assert.deepEqual([e2ee.derived, model.requests.length], [1, 1]);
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
  const undecryptable: InferRequest[] = bodies.map((body) => resign(buyer, good, body));
  // The directory can change this header, since the buyer does not sign it.
  const { seller_x25519_pk: sellerPk } = readE2eeHeader(good.headers[E2EE_HEADER]!);
  for (const buyerPk of [generateX25519KeyPair().publicKeyHex, `01${"00".repeat(31)}`]) {
    undecryptable.push(withHeader(good, E2EE_HEADER, encodeE2eeHeader(buyerPk, sellerPk)));
  }
  // The buyer signed it for one request ID, and encrypted it for another.
  undecryptable.push(resign(buyer, good, good.body, { request_id: "another-request" }));
  for (const request of undecryptable) {
    assert.equal((await refused(request, 400, "invalid_request")).message, "Could not decrypt the request body");
  }
  for (const header of ["", "1", encodeHeaderJson({ v: 1 }), encodeE2eeHeader("00".repeat(32), sellerPk)]) {
    await refused(withHeader(good, E2EE_HEADER, header), 400, "invalid_request");
  }
  assert.deepEqual([ledger.getBuyer(buyer.stellarAddress)!.activeChannels, model.requests.length], [0, 0]);
});

test("a request whose header was stripped is not taken for a plain one", async (t) => {
  const { open, transport, e2ee, model } = await setup(t);
  const { headers, body } = open().prepareInfer(ask(SECRET), pricing);
  const { [E2EE_HEADER]: _stripped, ...rest } = headers;
  const reply = await transport.request("infer", { headers: rest, body });
  assert.equal(reply.status, 400);
  assert.equal(JSON.parse(await readText(reply.body)).error.code, "invalid_request");
  assert.deepEqual([e2ee.derived, model.requests.length], [0, 0]);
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
  assert.doesNotMatch(tooMuch.text, /vault|Qwen/);
  const plain = { seller: { address: node.sellerAddress, ed25519PkHex: node.sellerId } };
  assert.match((await send(plain, { service_id: "secret/model" })).text, /does not serve secret\/model/);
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
  const request = ask("Hi");
  await assert.rejects(channel.infer(connection, request, pricing), { code: "encryption_key_rotated", retryable: true });
  const next = await readAll(await channel.infer(connection, request, pricing, undefined, newKey));
  assert.deepEqual([next.text, next.receipt!.seq, channel.voucher!.seq], ["You said: Hi", "2", 2n]);
  assert.equal(model.requests.length, 2);
});
