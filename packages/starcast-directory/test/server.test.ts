import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import { type TestContext, test } from "node:test";
import {
  type DirectoryFrame,
  DirectoryDiscoveryAdapter,
  Ed25519Signer,
  type HelloFrame,
  InMemoryLedger,
  type NodeFrame,
  type OfferingManifest,
  type OfferingSpec,
  SellerConnection,
  TUNNEL_CLOSE,
  createWireDomain,
  signHello,
  signManifest,
  tunnelIdFor,
} from "@starcast/protocol";
import { WebSocket } from "ws";
import { type DirectoryOptions, DirectoryServer, SecretShopper, TunnelError } from "../src/index.js";

const offering = (serviceId: string, output = 400, extra: Partial<OfferingSpec> = {}): OfferingSpec => ({
  service_id: serviceId,
  aliases: [],
  protocols: ["openai-chat"],
  modality: "text",
  verification_tier: "community",
  context_length: 32_768,
  max_output_tokens: 8_192,
  pricing_nusd: { input: 100, cache_read: 20, cache_write: 100, output, long_context_threshold: 0 },
  tee_attestation_url: null,
  ...extra,
});

function manifest(signer: Ed25519Signer, offerings: OfferingSpec[], extra: Partial<OfferingManifest> = {}) {
  return signManifest(signer, {
    manifest_version: 2,
    seller_address: signer.stellarAddress,
    seller_ed25519_pk: signer.publicKeyHex,
    settlement_chains: ["stellar-testnet"],
    endpoint_mode: "tunnel",
    tunnel_id: tunnelIdFor(signer.publicKeyHex),
    endpoint_url: null,
    offerings,
    issued_at_unix: Math.floor(Date.now() / 1000),
    ttl_sec: 300,
    ...extra,
  });
}

const direct = (port: number): Partial<OfferingManifest> => ({
  endpoint_mode: "direct",
  tunnel_id: null,
  endpoint_url: `http://127.0.0.1:${port}`,
});

async function startDirectory(t: TestContext, options: Partial<DirectoryOptions> = {}) {
  const directory = new DirectoryServer({
    chain: "stellar-testnet",
    allowUnprobed: true,
    allowLocalEndpoints: true,
    ...options,
  });
  const url = await directory.listen();
  t.after(() => directory.close());
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(url + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  const get = async (path: string) => (await (await fetch(url + path)).json()) as any;
  return { directory, url, post, get };
}

/** The node's end of a tunnel, driven by hand. */
class FakeNode {
  readonly frames: DirectoryFrame[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  #wake: () => void = () => {};

  constructor(
    readonly socket: WebSocket,
    readonly signer: Ed25519Signer,
  ) {
    socket.on("message", (data) => {
      this.frames.push(JSON.parse(data.toString()));
      this.#wake();
    });
    this.closed = new Promise((resolve) =>
      socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })),
    );
  }

  async next<T extends DirectoryFrame["type"]>(type: T): Promise<Extract<DirectoryFrame, { type: T }>> {
    while (this.frames.length === 0) await new Promise<void>((resolve) => (this.#wake = resolve));
    const frame = this.frames.shift()!;
    assert.equal(frame.type, type);
    return frame as Extract<DirectoryFrame, { type: T }>;
  }

  send(frame: NodeFrame): void {
    this.socket.send(JSON.stringify(frame));
  }
}

async function dial(
  t: TestContext,
  url: string,
  signer: Ed25519Signer,
  change: (hello: Omit<HelloFrame, "sig">) => Omit<HelloFrame, "sig"> = (hello) => hello,
): Promise<FakeNode> {
  const node = new FakeNode(new WebSocket(`${url.replace("http", "ws")}/v1/tunnel`), signer);
  t.after(() => node.socket.terminate());
  const { nonce } = await node.next("challenge");
  const hello = change({
    type: "hello",
    seller_ed25519_pk: signer.publicKeyHex,
    nonce,
    audience: new URL(url).host,
    issued_at_unix: Math.floor(Date.now() / 1000),
  });
  node.send(signHello(signer, hello));
  return node;
}

test("publishing checks signature, age, chain and tier", async (t) => {
  const { post } = await startDirectory(t);
  const signer = Ed25519Signer.random();
  const good = manifest(signer, [offering("model-a")], direct(1));
  const now = good.issued_at_unix;
  const cases: [unknown, number, string][] = [
    ["not json", 400, "invalid_request"],
    [{ ...good, ttl_sec: 200 }, 400, "manifest_bad_signature"],
    [manifest(signer, [offering("model-a")], { issued_at_unix: now - 400 }), 400, "manifest_expired"],
    [manifest(signer, [offering("model-a")], { issued_at_unix: now + 400 }), 400, "manifest_from_the_future"],
    [manifest(signer, [offering("model-a")], { settlement_chains: ["stellar-mainnet"] }), 409, "wrong_chain"],
    [
      manifest(signer, [
        offering("model-a", 400, { verification_tier: "tee_e2ee", tee_attestation_url: "https://tee.example/quote" }),
      ]),
      409,
      "tier_not_supported",
    ],
    ["x".repeat(300_000), 413, "body_too_large"],
  ];
  for (const [body, status, code] of cases) {
    const reply = await post("/v1/manifests", body);
    assert.equal(reply.status, status, code);
    assert.equal(reply.body.error.code, code);
  }

  const accepted = await post("/v1/manifests", good);
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.body, {
    seller_id: signer.publicKeyHex,
    expires_at_unix: now + 300,
    offerings: [{ service_id: "model-a", status: "listed" }],
  });
  const older = await post("/v1/manifests", manifest(signer, [offering("model-a")], { issued_at_unix: now - 5 }));
  assert.equal(older.body.error.code, "stale_manifest");
});

test("offerings can be filtered and sorted, and candidates verify at the buyer", async (t) => {
  const { directory, url, post, get } = await startDirectory(t);
  const [cheap, fast, good] = [Ed25519Signer.random(), Ed25519Signer.random(), Ed25519Signer.random()];
  await post("/v1/manifests", manifest(cheap, [offering("Org/Model-A", 100)], direct(1)));
  await post("/v1/manifests", manifest(fast, [offering("Org/Model-A", 300, { aliases: ["a-latest"] })], direct(2)));
  await post("/v1/manifests", manifest(good, [offering("Org/Model-A", 200), offering("other", 50)], direct(3)));
  const measured = (signer: Ed25519Signer, score: number, ttftMs: number) =>
    directory.quality.record(signer.publicKeyHex, "Org/Model-A", { score, failure: null, ttftMs, tokensPerSec: 50 });
  measured(cheap, 0.5, 900);
  measured(fast, 0.8, 100);
  measured(good, 1, 500);

  const names = new Map([cheap, fast, good].map((s, i) => [s.publicKeyHex, ["cheap", "fast", "good"][i]]));
  const find = async (query: string) =>
    (await get(`/v1/offerings?${query}`)).offerings.map((o: any) => names.get(o.seller_id));
  assert.deepEqual(await find("model=org/model-a"), ["cheap", "good", "fast"]);
  assert.deepEqual(await find("model=org/model-a&sort=latency"), ["fast", "good", "cheap"]);
  assert.deepEqual(await find("model=org/model-a&sort=quality"), ["good", "fast", "cheap"]);
  assert.deepEqual(await find("model=org/model-a&min_quality=0.7"), ["good", "fast"]);
  assert.deepEqual(await find("model=org/model-a&max_output_nusd=200"), ["cheap", "good"]);
  assert.deepEqual(await find("model=A-Latest"), ["fast"]);
  assert.deepEqual(await find("model=org/model-a&limit=1"), ["cheap"]);
  assert.deepEqual(await find("tier=tee_e2ee"), []);
  assert.equal((await fetch(`${url}/v1/offerings?sort=random`)).status, 400);

  const adapter = new DirectoryDiscoveryAdapter(url, { allowLocalEndpoints: true });
  const candidates = await adapter.query({ model: "other" });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]!.offering.pricing_nusd.output, 50);
});

test("a seller disappears when its manifest expires or its circuit opens", async (t) => {
  const clock = { now: Date.now() };
  const { directory, post, get } = await startDirectory(t, { now: () => clock.now });
  const signer = Ed25519Signer.random();
  await post("/v1/manifests", manifest(signer, [offering("a"), offering("b")], direct(1)));
  const listed = async () => (await get("/v1/offerings")).offerings.map((o: any) => o.offering.service_id);
  assert.deepEqual(await listed(), ["a", "b"]);

  for (let i = 0; i < 3; i++) {
    directory.quality.record(signer.publicKeyHex, "a", {
      score: 0,
      failure: "wrong_answer",
      ttftMs: null,
      tokensPerSec: null,
    });
  }
  assert.deepEqual(await listed(), ["b"]);
  const again = await post("/v1/manifests", manifest(signer, [offering("a"), offering("b")], direct(1)));
  assert.deepEqual(
    again.body.offerings,
    [
      { service_id: "a", status: "suspended", reason: "wrong_answer" },
      { service_id: "b", status: "listed" },
    ],
    "a new manifest does not wipe the record",
  );
  assert.deepEqual((await get("/v1/health")).offerings, { listed: 1, pending: 0, suspended: 1 });

  clock.now += 301_000;
  assert.deepEqual(await listed(), []);
});

test("without --allow-unprobed nothing is listed before a probe", async (t) => {
  const { post, get } = await startDirectory(t, { allowUnprobed: false });
  const reply = await post("/v1/manifests", manifest(Ed25519Signer.random(), [offering("a")], direct(1)));
  assert.equal(reply.body.offerings[0].status, "pending");
  assert.deepEqual((await get("/v1/offerings")).offerings, []);
});

test("a tunnel needs a fresh hello, signed by the seller for this directory", async (t) => {
  const { url } = await startDirectory(t);
  const signer = Ed25519Signer.random();
  const other = Ed25519Signer.random();
  const changes: [string, (hello: Omit<HelloFrame, "sig">) => Omit<HelloFrame, "sig">][] = [
    ["Wrong nonce", (hello) => ({ ...hello, nonce: "00".repeat(32) })],
    ["Wrong audience", (hello) => ({ ...hello, audience: "directory.example.com" })],
    ["Check the clock", (hello) => ({ ...hello, issued_at_unix: hello.issued_at_unix - 300 })],
    ["Bad signature", (hello) => ({ ...hello, seller_ed25519_pk: other.publicKeyHex })],
  ];
  for (const [reason, change] of changes) {
    const node = await dial(t, url, signer, change);
    assert.deepEqual(await node.closed, { code: TUNNEL_CLOSE.UNAUTHORIZED, reason });
  }
  const node = await dial(t, url, signer);
  assert.equal((await node.next("welcome")).tunnel_id, tunnelIdFor(signer.publicKeyHex));
});

test("requests run over the tunnel, many at a time", async (t) => {
  const { url, post, get } = await startDirectory(t);
  const signer = Ed25519Signer.random();
  await post("/v1/manifests", manifest(signer, [offering("a")]));
  assert.deepEqual((await get("/v1/offerings")).offerings, [], "not listed while its tunnel is down");
  const route = `${url}/v1/route/${signer.publicKeyHex}/infer`;
  assert.equal((await fetch(route, { method: "POST", body: "{}" })).status, 503);

  const node = await dial(t, url, signer);
  await node.next("welcome");
  assert.equal((await get("/v1/offerings")).offerings.length, 1);

  const send = (body: string) =>
    fetch(route, {
      method: "POST",
      headers: { "x-starcast-auth": "abc", cookie: "private=1", authorization: "Bearer private" },
      body,
    });
  const replies = [send("één"), send("two")];
  const requests = [await node.next("request"), await node.next("request")];
  requests.sort((a, b) => (a.body < b.body ? 1 : -1));
  const [first, second] = requests as [(typeof requests)[0], (typeof requests)[0]];
  assert.equal(first.body, "één");
  assert.equal(first.op, "infer");
  assert.equal(first.headers["x-starcast-auth"], "abc");
  assert.equal(first.headers.cookie, undefined);
  assert.equal(first.headers.authorization, undefined);

  const head = { status: 200, headers: { "content-type": "text/event-stream", "set-cookie": "x=1" } };
  for (const { id } of [first, second]) node.send({ type: "response_head", id, ...head });
  const responses = await Promise.all(replies);
  node.send({ type: "response_chunk", id: second.id, data: "data: two\n\n" });
  node.send({ type: "response_chunk", id: first.id, data: "data: één\n\n" });
  for (const { id } of [first, second]) node.send({ type: "response_end", id });
  const texts = await Promise.all(responses.map((response) => response.text()));
  assert.deepEqual(texts.sort(), ["data: two\n\n", "data: één\n\n"].sort());
  assert.equal(responses[0]!.headers.get("content-type"), "text/event-stream");
  assert.equal(responses[0]!.headers.get("set-cookie"), null);
});

test("a buyer who leaves cancels the request, and a lost tunnel breaks the reply", async (t) => {
  const { url } = await startDirectory(t);
  const signer = Ed25519Signer.random();
  const node = await dial(t, url, signer);
  await node.next("welcome");
  const route = `${url}/v1/route/${signer.publicKeyHex}/infer`;
  const begin = async (signal?: AbortSignal) => {
    const reply = fetch(route, { method: "POST", body: "{}", signal: signal ?? null });
    const { id } = await node.next("request");
    node.send({ type: "response_head", id, status: 200, headers: {} });
    node.send({ type: "response_chunk", id, data: "partial" });
    return { id, response: await reply };
  };

  const buyer = new AbortController();
  const cancelled = await begin(buyer.signal);
  buyer.abort();
  assert.equal((await node.next("cancel")).id, cancelled.id);

  const broken = await begin();
  node.socket.terminate();
  await assert.rejects(broken.response.text(), "a cut reply must not look complete");
});

test("a newer connection of the same seller replaces the older one", async (t) => {
  const { url, get } = await startDirectory(t);
  const signer = Ed25519Signer.random();
  const older = await dial(t, url, signer);
  await older.next("welcome");
  const newer = await dial(t, url, signer);
  await newer.next("welcome");
  assert.equal((await older.closed).code, TUNNEL_CLOSE.REPLACED);
  assert.equal((await get("/v1/health")).tunnels, 1);
});

test("a silent seller times out, and too many requests are refused", async (t) => {
  const { url, post } = await startDirectory(t, { tunnel: { headTimeoutMs: 100, maxStreamsPerSeller: 1 } });
  const signer = Ed25519Signer.random();
  const node = await dial(t, url, signer);
  await node.next("welcome");
  const path = `/v1/route/${signer.publicKeyHex}/infer`;
  const slow = post(path, {});
  const { id } = await node.next("request");
  assert.equal((await post(path, {})).body.error.code, "too_many_streams");
  assert.deepEqual((await slow).body.error, {
    code: "seller_timeout",
    message: "The seller stopped answering",
    retryable: true,
  });
  assert.equal((await node.next("cancel")).id, id);
});

test("a client that resets a refused upgrade does not take the directory down", async (t) => {
  const { url, get } = await startDirectory(t);
  const { hostname, port } = new URL(url);
  const upgrade =
    `GET /not-a-tunnel HTTP/1.1\r\nHost: ${hostname}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
    "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n";
  for (let i = 0; i < 20; i++) {
    const socket = connect({ port: Number(port), host: hostname, allowHalfOpen: true });
    socket.on("error", () => {});
    await once(socket, "connect");
    socket.write(upgrade);
    // Half of them leave before the answer, the others right after it.
    if (i % 2) assert.match(String((await once(socket, "data"))[0]), /^HTTP\/1\.1 404 /);
    else await new Promise((resolve) => setImmediate(resolve));
    socket.resetAndDestroy();
    await once(socket, "close");
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await get("/v1/health")).ok, true);
});

test("a seller whose tunnel is full is busy, not unreachable", async (t) => {
  const ledger = new InMemoryLedger({
    domain: createWireDomain(
      "Test SDF Network ; September 2015",
      "CDYN742LIOAUQW7VYQTE7SJS5EWTAW7GUJMT2MPUCI7VW5Y5VNQF5WDA",
    ),
  });
  const identity = Ed25519Signer.random();
  ledger.deposit(identity.stellarAddress, identity.publicKeyHex, 50_000_000n);
  const options = { identities: [identity], ledger: ledger.adapterFor("unused") };
  const signer = Ed25519Signer.random();
  const signed = manifest(signer, [offering("a")]);

  const probe = (code: "too_many_streams" | "seller_timeout") => {
    const request = async () => {
      throw new TunnelError(code, "No");
    };
    return new SecretShopper(options).probe(new SellerConnection({ request }), signed, offering("a"));
  };
  assert.equal(await probe("too_many_streams"), "busy");
  const offline = await probe("seller_timeout");
  assert.ok(offline !== "busy" && offline.failure === "unreachable", "other tunnel errors still count");

  // The same through a real tunnel that takes no more requests.
  const { directory, url, post } = await startDirectory(t, {
    allowUnprobed: false,
    shopper: options,
    probeTickMs: 0,
    tunnel: { maxStreamsPerSeller: 0 },
  });
  await (await dial(t, url, signer)).next("welcome");
  await post("/v1/manifests", signed);
  await directory.runDueProbes();
  const { status, score, lastFailure } = directory.quality.get(signer.publicKeyHex, "a");
  assert.deepEqual({ status, score, lastFailure }, { status: "pending", score: null, lastFailure: null });
});

test("a request that is too large for a frame is refused, and the tunnel stays up", async (t) => {
  const { url, post } = await startDirectory(t);
  const signer = Ed25519Signer.random();
  const node = await dial(t, url, signer);
  await node.next("welcome");
  const path = `/v1/route/${signer.publicKeyHex}/infer`;
  // JSON writes each of these bytes as six characters.
  const reply = await post(path, "\0".repeat(8 * 1024 * 1024));
  assert.equal(reply.status, 413);
  assert.equal(reply.body.error.code, "body_too_large");
  const next = post(path, {});
  const { id } = await node.next("request");
  node.send({ type: "response_head", id, status: 200, headers: {} });
  node.send({ type: "response_chunk", id, data: "{}" });
  node.send({ type: "response_end", id });
  assert.equal((await next).status, 200);
});

test("route errors tell the buyer where to go", async (t) => {
  const { url, post } = await startDirectory(t);
  const signer = Ed25519Signer.random();
  const path = `/v1/route/${signer.publicKeyHex}/infer`;
  const unknown = await post(path, {});
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, "seller_not_found");
  await post("/v1/manifests", manifest(signer, [offering("a")], direct(7)));
  const reply = await post(path, {});
  assert.equal(reply.status, 409);
  assert.equal(reply.body.error.code, "seller_is_direct");
  assert.equal(reply.body.error.endpoint_url, "http://127.0.0.1:7");
  assert.equal((await fetch(`${url}${path}`)).status, 405);
  assert.equal((await fetch(`${url}/v1/route/abc/infer`, { method: "POST" })).status, 404);
});
