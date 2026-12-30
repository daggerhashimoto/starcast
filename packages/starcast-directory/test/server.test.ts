import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connect } from "node:net";
import { type TestContext, test } from "node:test";
import {
  type DirectoryFrame,
  DirectoryDiscoveryAdapter,
  Ed25519Signer,
  type HelloFrame,
  InMemoryLedger,
  type NodeFrame,
  type ProbeFailure,
  SellerConnection,
  TUNNEL_CLOSE,
  createWireDomain,
  signHello,
  tunnelIdFor,
} from "@starcast/protocol";
import { WebSocket } from "ws";
import { QualityTracker, SecretShopper, TunnelError, termsDigest } from "../src/index.js";
import { direct, manifest, offering, startDirectory } from "./support.js";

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
    ["x".repeat(64 * 1024 + 1), 413, "body_too_large"],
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

test("one seller cannot fill an answer alone", async (t) => {
  const { post, get } = await startDirectory(t);
  const [large, small] = [Ed25519Signer.random(), Ed25519Signer.random()];
  // As many offerings as a manifest may have, each of them cheaper than the other seller's.
  const many = Array.from({ length: 64 }, (_, i) =>
    offering(`org/a-model-with-quite-a-long-name-${i}`, 100 + i, {
      aliases: [`model-${i}`, "any"],
      hardware_hint: { gpu: "RTX PRO 6000", vram_gb: 96, quantization: "fp8" },
    }),
  );
  assert.equal((await post("/v1/manifests", manifest(large, many, direct(1)))).status, 200, "it fits in 64 KiB");
  await post("/v1/manifests", manifest(small, [offering("model-z", 900, { aliases: ["any"] })], direct(2)));

  const found = (await get("/v1/offerings?limit=1000")).offerings;
  assert.equal(found.length, 17);
  assert.deepEqual(
    found.slice(0, 16).map((o: any) => o.offering.pricing_nusd.output),
    Array.from({ length: 16 }, (_, i) => 100 + i),
    "its best ones by the order that was asked for",
  );
  assert.equal(found[16].seller_id, small.publicKeyHex);
  assert.equal((await get("/v1/offerings?model=any")).offerings.at(-1).seller_id, small.publicKeyHex);
  assert.equal((await get("/v1/offerings?model=model-63")).offerings.length, 1, "each one can still be found");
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

test("telemetry still shows sellers that are suspended, never passed or are gone", async (t) => {
  const clock = { now: Date.now() };
  const { directory, url, post, get } = await startDirectory(t, { allowUnprobed: false, now: () => clock.now });
  const [swapped, forged, offline, broken] = Array.from({ length: 4 }, () => Ed25519Signer.random()) as [
    Ed25519Signer,
    Ed25519Signer,
    Ed25519Signer,
    Ed25519Signer,
  ];
  const all = [swapped, forged, offline, broken];
  for (const signer of all) await post("/v1/manifests", manifest(signer, [offering("org/model")], direct(1)));
  const telemetry = () => get("/v1/telemetry/quality");
  assert.deepEqual((await telemetry()).offerings, [], "nothing was probed yet");

  const record = (signer: Ed25519Signer, failure: ProbeFailure | null) => {
    const result = { score: failure ? 0 : 1, failure, ttftMs: null, tokensPerSec: null };
    directory.quality.record(signer.publicKeyHex, "org/model", result);
  };
  for (const signer of [swapped, forged, offline]) record(signer, null);
  assert.equal((await get("/v1/offerings")).offerings.length, 3);
  record(broken, "bad_tool_call");
  const statusOf = async (signer: Ed25519Signer) =>
    (await telemetry()).offerings.find((o: any) => o.seller_id === signer.publicKeyHex).status;
  assert.deepEqual([await statusOf(swapped), await statusOf(broken)], ["listed", "pending"]);
  for (let i = 0; i < 3; i++) {
    record(swapped, "wrong_answer");
    record(forged, "bad_receipt");
    record(offline, "unreachable");
    if (i < 2) record(broken, "bad_tool_call");
  }
  assert.deepEqual((await get("/v1/offerings")).offerings, []);

  const probedAt = Math.floor(clock.now / 1000);
  const row = (signer: Ed25519Signer, passed: number, total: number, uptime: number, failure: ProbeFailure) => ({
    seller_id: signer.publicKeyHex,
    seller_address: signer.stellarAddress,
    service_id: "org/model",
    verification_tier: "community",
    status: "suspended",
    quality_score: passed / total,
    probes_total: total,
    probes_passed: passed,
    pass_rate: passed / total,
    uptime_ratio: uptime,
    fingerprint_failed: failure === "wrong_answer" || failure === "bad_receipt",
    last_failure: failure,
    last_probe_at_unix: probedAt,
  });
  const rows = [
    row(swapped, 1, 4, 1, "wrong_answer"),
    row(forged, 1, 4, 1, "bad_receipt"),
    row(offline, 1, 4, 0.25, "unreachable"),
    row(broken, 0, 3, 1, "bad_tool_call"),
  ].sort((a, b) => (a.seller_id < b.seller_id ? -1 : 1));
  // As text, because the order of the fields is part of the contract.
  const expected = (now: number) =>
    JSON.stringify({ generated_at_unix: Math.floor(now / 1000), probing: false, offerings: rows });
  const response = await fetch(`${url}/v1/telemetry/quality`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.equal(await response.text(), expected(clock.now));

  clock.now += 301_000;
  assert.equal((await get("/v1/health")).sellers, 0);
  assert.equal(JSON.stringify(await telemetry()), expected(clock.now), "also after their manifests ran out");
  assert.equal((await post("/v1/telemetry/quality", {})).status, 405);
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

test("a socket that arrives before a fresh manifest cannot inherit a crashed owner's qualification", async (t) => {
  const signer = Ed25519Signer.random();
  const id = signer.publicKeyHex;
  const signed = manifest(signer, [offering("model")]);
  const tracker = new QualityTracker({ initialStatus: "pending", now: Date.now });
  tracker.seen(id, "model", "community", termsDigest(signed, signed.offerings[0]!));
  tracker.record(id, "model", { score: 1, failure: null, ttftMs: 1, tokensPerSec: 40 });
  const dir = await mkdtemp(join(tmpdir(), "directory-lease-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, "state.json");
  await writeFile(stateFile, JSON.stringify({ version: 1, network: "stellar-testnet", shopper: null, quality: tracker.state() }));
  const { url, post, get } = await startDirectory(t, { stateFile, allowUnprobed: false });
  const node = await dial(t, url, signer);
  await node.next("welcome");
  assert.equal((await post("/v1/manifests", signed)).status, 200);
  assert.equal((await get("/v1/offerings")).total, 0);
  const row = (await get("/v1/sellers/" + id)).offerings[0];
  assert.equal(row.status, "pending");
  assert.equal(row.evidence.tools, "untested");
  assert.equal(row.samples.length, 1);
});

test("owner loss fences an open stream, invalidates discovery and requires reconnect and requalification", async (t) => {
  let now = 1;
  const { directory, url, get, post } = await startDirectory(t, {
    allowUnprobed: false, tunnel: { pingIntervalMs: 10_000, leaseClock: () => now },
  });
  const signer = Ed25519Signer.random();
  const id = signer.publicKeyHex;
  const old = await dial(t, url, signer);
  await old.next("welcome");
  await post("/v1/manifests", manifest(signer, [offering("a"), offering("b")]));
  const pass = { score: 1, failure: null, ttftMs: 1, tokensPerSec: 40 };
  for (const name of ["a", "b"]) directory.quality.record(id, name, pass);
  const first = await get("/v1/offerings?limit=1");
  assert.equal(first.total, 2);
  const route = "/v1/route/" + id;
  const started = fetch(url + route + "/infer", { method: "POST", body: "{}" });
  const request = await old.next("request");
  old.send({ type: "response_head", id: request.id, status: 200, headers: {} });
  old.send({ type: "response_chunk", id: request.id, data: "partial" });
  const response = await started;
  now += 20_001;
  assert.equal((await post(route + "/infer", {})).body.error.code, "seller_offline");
  await assert.rejects(response.text());
  assert.equal((await get("/v1/offerings?limit=1&cursor=" + first.next_cursor)).error.code, "snapshot_expired");
  assert.equal((await get("/v1/offerings")).total, 0);
  const current = await dial(t, url, signer);
  await current.next("welcome");
  assert.equal(current.frames.length, 0, "failed stream was not replayed");
  assert.equal((await get("/v1/offerings")).total, 0, "new connection has no inherited qualification");
  directory.quality.record(id, "a", pass);
  assert.equal((await get("/v1/offerings")).total, 1);

  const audience = new URL(url).host;
  const issued = Math.floor(Date.now() / 1000);
  const sig = signer.signHex(Buffer.from(`STARCAST_WITHDRAW_V1\n${audience}\n${id}\n${issued}`, "ascii"));
  assert.equal((await post("/v1/withdrawals", { seller_id: id, issued_at_unix: issued, audience, sig })).status, 200);
  assert.equal((await post(route + "/infer", {})).body.error.code, "seller_paused");
  for (const op of ["voucher", "close"]) {
    const payment = post(route + "/" + op, {});
    const frame = await current.next("request");
    assert.equal(frame.op, op);
    current.send({ type: "response_head", id: frame.id, status: 200, headers: { "content-type": "application/json" } });
    current.send({ type: "response_chunk", id: frame.id, data: "{}" });
    current.send({ type: "response_end", id: frame.id });
    assert.equal((await payment).status, 200);
  }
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
