import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { type IncomingMessage, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Ed25519Signer, type NodeFrame, signHello } from "@starcast/protocol";
import { Keypair, Networks, type Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { WebSocket } from "ws";
import {
  type DirectoryOptions,
  DirectoryServer,
  type FaucetAccount,
  type FaucetFlags,
  type FaucetLedger,
  HorizonFaucetLedger,
  PaymentRefusedError,
  TESTNET_USDC_ISSUER,
  TRUSTED_IP_HEADERS,
  type TestnetFaucetOptions,
  type TrustedIpHeader,
  clientIp,
  formatUsdc,
  parseUsdc,
  readCorsOrigins,
  readFaucetOptions,
  readTrustedIpHeader,
} from "../src/index.js";
import { direct, manifest, offering, sleep, startDirectory } from "./support.js";

const APP = "https://app.0ai.run";
const EVIL = "https://evil.example";
const CORS_ORIGINS = [APP, "http://localhost:5173"];
const HOUR_MS = 60 * 60_000;

const CORS_HEADERS = {
  "access-control-allow-origin": APP,
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers":
    "content-type, accept, x-starcast-auth, x-starcast-reserve, x-starcast-topup, x-starcast-voucher, x-starcast-e2ee",
  "access-control-expose-headers": "content-type, retry-after, x-starcast-e2ee",
  "access-control-max-age": "600",
  vary: "Origin",
};

function assertCors(response: Response, what: string): void {
  const found = Object.keys(CORS_HEADERS).map((name) => [name, response.headers.get(name)]);
  assert.deepEqual(Object.fromEntries(found), CORS_HEADERS, what);
}

function assertNoCors(response: Response, what: string): void {
  const names = [...response.headers.keys()].filter((name) => name.startsWith("access-control-"));
  assert.deepEqual(names, [], what);
}

const preflight = (url: string, origin?: string) =>
  fetch(url, {
    method: "OPTIONS",
    headers: { "access-control-request-method": "POST", ...(origin ? { origin } : {}) },
  });

// --- CORS ------------------------------------------------------------------

test("a preflight is answered for allowed origins only", async (t) => {
  const { url } = await startDirectory(t, { corsOrigins: CORS_ORIGINS });
  for (const path of ["/v1/offerings", `/v1/route/${"a".repeat(64)}/infer`]) {
    const allowed = await preflight(url + path, APP);
    assert.equal(allowed.status, 204);
    assert.equal(await allowed.text(), "");
    assertCors(allowed, path);

    for (const origin of [EVIL, "null", `${APP}.evil.example`, "http://app.0ai.run", `${APP}:8443`]) {
      const refused = await preflight(url + path, origin);
      assert.equal(refused.status, 403, origin);
      assert.equal(((await refused.json()) as any).error.code, "origin_not_allowed");
      assertNoCors(refused, origin);
      assert.equal(refused.headers.get("vary"), "Origin");
    }

    const missing = await preflight(url + path);
    assert.equal(missing.status, 405);
    assertNoCors(missing, "no origin");
    assert.equal(missing.headers.get("vary"), "Origin");
  }
  const local = await preflight(`${url}/v1/offerings`, "http://localhost:5173");
  assert.equal(local.headers.get("access-control-allow-origin"), "http://localhost:5173");
});

test("every answer to an allowed origin can be read, errors too", async (t) => {
  const { url } = await startDirectory(t, { corsOrigins: CORS_ORIGINS });
  const post = { method: "POST", body: "not json" };
  const cases: [string, RequestInit, number][] = [
    ["/v1/health", {}, 200],
    ["/v1/offerings", {}, 200],
    ["/v1/telemetry/quality", {}, 200],
    ["/v1/offerings?sort=random", {}, 400],
    ["/v1/manifests", post, 400],
    ["/v1/manifests", { ...post, body: "x".repeat(64 * 1024 + 1) }, 413],
    ["/v1/manifests", {}, 405],
    ["/v1/nothing", {}, 404],
    [`/v1/route/${"a".repeat(64)}/infer`, post, 404],
  ];
  for (const [path, init, status] of cases) {
    const what = `${path} ${status}`;
    const allowed = await fetch(url + path, { ...init, headers: { origin: APP } });
    assert.equal(allowed.status, status, what);
    assertCors(allowed, what);

    // Others get the same answer, but their browser keeps it from them.
    const other = await fetch(url + path, { ...init, headers: { origin: EVIL } });
    assert.equal(other.status, status, what);
    assertNoCors(other, what);
    assert.equal(other.headers.get("vary"), "Origin", what);

    const none = await fetch(url + path, init);
    assertNoCors(none, what);
    assert.equal(none.headers.get("vary"), "Origin", what);
  }
});

/** A seller behind a tunnel that answers each request with the next of `replies`. */
async function connectSeller(
  t: TestContext,
  url: string,
  replies: { status: number; headers: Record<string, string> }[],
): Promise<string> {
  const signer = Ed25519Signer.random();
  const socket = new WebSocket(`${url.replace("http", "ws")}/v1/tunnel`);
  t.after(() => socket.terminate());
  const send = (frame: NodeFrame) => socket.send(JSON.stringify(frame));
  await new Promise<void>((resolve) =>
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "welcome") resolve();
      if (frame.type === "challenge") {
        const { nonce } = frame;
        const audience = new URL(url).host;
        const issued_at_unix = Math.floor(Date.now() / 1000);
        const seller_ed25519_pk = signer.publicKeyHex;
        send(signHello(signer, { type: "hello", seller_ed25519_pk, nonce, audience, issued_at_unix }));
      }
      if (frame.type === "request") {
        send({ type: "response_head", id: frame.id, ...replies.shift()! });
        send({ type: "response_chunk", id: frame.id, data: "data: {}\n\n" });
        send({ type: "response_end", id: frame.id });
      }
    }),
  );
  return signer.publicKeyHex;
}

test("streamed replies and the errors of sellers carry the headers, and sellers cannot change them", async (t) => {
  const { url, post } = await startDirectory(t, { corsOrigins: CORS_ORIGINS });
  const hostile = { "access-control-allow-origin": EVIL, "access-control-allow-credentials": "true", vary: "x" };
  const seller = await connectSeller(t, url, [
    { status: 200, headers: { "content-type": "text/event-stream", "x-starcast-e2ee": "v1", ...hostile } },
    { status: 402, headers: { "content-type": "application/json" } },
    { status: 409, headers: { "content-type": "application/json" } },
    { status: 429, headers: { "content-type": "application/json", "retry-after": "7" } },
  ]);
  const infer = `${url}/v1/route/${seller}/infer`;
  const ask = () => fetch(infer, { method: "POST", headers: { origin: APP }, body: "{}" });

  const stream = await ask();
  assert.equal(stream.status, 200);
  assertCors(stream, "stream");
  assert.equal(stream.headers.get("access-control-allow-credentials"), null);
  assert.equal(stream.headers.get("content-type"), "text/event-stream");
  assert.equal(stream.headers.get("x-starcast-e2ee"), "v1");
  assert.equal(await stream.text(), "data: {}\n\n");
  for (const status of [402, 409, 429]) {
    const reply = await ask();
    assert.equal(reply.status, status);
    assertCors(reply, `seller's ${status}`);
    await reply.text();
    if (status === 429) assert.equal(reply.headers.get("retry-after"), "7");
  }

  const elsewhere = Ed25519Signer.random();
  await post("/v1/manifests", manifest(elsewhere, [offering("a")], direct(7)));
  const moved = await fetch(`${url}/v1/route/${elsewhere.publicKeyHex}/infer`, {
    method: "POST",
    headers: { origin: APP },
  });
  assert.equal(moved.status, 409);
  assertCors(moved, "the directory's own 409");
});

test("a seller cannot have the directory send a web page", async (t) => {
  const { url } = await startDirectory(t);
  const cases: [string | undefined, string][] = [
    ["text/html", "application/octet-stream"],
    ["text/html; charset=utf-8", "application/octet-stream"],
    ["TEXT/HTML", "application/octet-stream"],
    ["image/svg+xml", "application/octet-stream"],
    ["application/xhtml+xml", "application/octet-stream"],
    ["text/html, application/json", "application/octet-stream"],
    ["application/json, text/html", "application/octet-stream"],
    ["", "application/octet-stream"],
    ["application/json; charset=utf-8", "application/json"],
    ["Text/Event-Stream", "text/event-stream"],
    // What buyers take it for.
    [undefined, "text/event-stream"],
  ];
  const replies = cases.map(([type]) => ({ status: 200, headers: type === undefined ? {} : { "content-type": type } }));
  const seller = await connectSeller(t, url, replies as { status: number; headers: Record<string, string> }[]);
  for (const op of ["infer", "voucher", "close"]) replies.push({ status: 402, headers: { "content-type": `text/html;${op}` } });
  for (const [type, expected] of cases) {
    const reply = await fetch(`${url}/v1/route/${seller}/infer`, { method: "POST", body: "{}" });
    assert.equal(reply.headers.get("content-type"), expected, type);
    assert.equal(reply.headers.get("x-content-type-options"), "nosniff");
    assert.equal(await reply.text(), "data: {}\n\n", "the text itself is not changed");
  }
  for (const op of ["infer", "voucher", "close"]) {
    const reply = await fetch(`${url}/v1/route/${seller}/${op}`, { method: "POST", body: "{}" });
    assert.deepEqual([reply.status, reply.headers.get("content-type")], [402, "application/octet-stream"], op);
    await reply.text();
  }
});

test("without origins the server behaves as if there were no CORS", async (t) => {
  const { url } = await startDirectory(t);
  const health = await fetch(`${url}/v1/health`, { headers: { origin: APP } });
  assertNoCors(health, "health");
  assert.equal(health.headers.get("vary"), null);
  const refused = await preflight(`${url}/v1/health`, APP);
  assert.equal(refused.status, 405);
  assertNoCors(refused, "preflight");
});

test("only exact http and https origins are accepted", () => {
  const bad = [
    "*",
    "https://*",
    "https://*.0ai.run",
    "null",
    "app.0ai.run",
    `${APP}/`,
    `${APP}/chat`,
    `${APP}?x=1`,
    `${APP}#x`,
    `${APP}:443`,
    "https://APP.0ai.run",
    "https://user@app.0ai.run",
    "ftp://app.0ai.run",
    "file:///tmp",
    "",
  ];
  for (const origin of bad) {
    const start = () => new DirectoryServer({ chain: "stellar-testnet", corsOrigins: [APP, origin] });
    assert.throws(start, /CORS origin/, origin);
  }
  assert.deepEqual(readCorsOrigins([`${APP}, http://localhost:5173`, "https://0ai.run"], "https://env.example"), [
    ...CORS_ORIGINS,
    "https://0ai.run",
  ]);
  assert.deepEqual(readCorsOrigins([], `${APP},`), [APP]);
  assert.deepEqual(readCorsOrigins([], undefined), []);
  assert.throws(() => readCorsOrigins([], `${APP},*`), /CORS origin/);
});

// --- Faucet ----------------------------------------------------------------

const wallet = () => Keypair.random().publicKey();
const usdc = (amount: string) => ({ code: "USDC", issuer: TESTNET_USDC_ISSUER, stroops: parseUsdc(amount, "amount") });

/** A ledger that takes a moment for everything, and refuses a wrong sequence number like the real one. */
class FakeLedger implements FaucetLedger {
  readonly keypair = Keypair.random();
  readonly accounts = new Map<string, FaucetAccount>();
  readonly payments: { destination: string; amount: string; txHash: string }[] = [];
  reads = 0;
  submitting = 0;
  mostAtOnce = 0;
  /** What becomes of the next payments. `lost` ones arrive, but nobody hears of it. */
  outcome: "paid" | "refused" | "lost" = "paid";
  isDown = false;
  /** Shows the faucet's sequence number as it was at the start. */
  isBehind = false;
  /** Nothing is read until this resolves. */
  opens: Promise<void> = Promise.resolve();
  #sequence = 41n;

  constructor() {
    this.accounts.set(this.keypair.publicKey(), { sequence: 41n, balances: [usdc("100")] });
  }

  /** A new account with a trustline. */
  visitor(balance = "0"): string {
    const address = wallet();
    this.accounts.set(address, { sequence: 1n, balances: [usdc(balance)] });
    return address;
  }

  async account(address: string): Promise<FaucetAccount | null> {
    this.reads += 1;
    await this.opens;
    await sleep(1);
    if (this.isDown) throw new Error("connect ECONNREFUSED");
    const account = this.accounts.get(address);
    if (!account || address !== this.keypair.publicKey()) return account ?? null;
    return { ...account, sequence: this.isBehind ? 41n : this.#sequence };
  }

  async submit(transactionXdr: string): Promise<void> {
    this.mostAtOnce = Math.max(this.mostAtOnce, ++this.submitting);
    try {
      const tx = TransactionBuilder.fromXDR(transactionXdr, Networks.TESTNET) as Transaction;
      assert.ok(this.keypair.verify(tx.hash(), tx.signatures[0]!.signature), "signed for Testnet by the faucet");
      assert.ok(Number(tx.timeBounds!.maxTime) <= Date.now() / 1_000 + 31, "is not valid for long");
      if (BigInt(tx.sequence) !== this.#sequence + 1n) throw new PaymentRefusedError("tx_bad_seq");
      await sleep(3);
      if (this.outcome === "refused") throw new PaymentRefusedError("op_underfunded");
      this.#sequence += 1n;
      assert.equal(tx.operations.length, 1);
      const payment = tx.operations[0]!;
      assert.ok(payment.type === "payment");
      assert.deepEqual([payment.asset.code, payment.asset.issuer], ["USDC", TESTNET_USDC_ISSUER]);
      const { destination, amount } = payment;
      this.payments.push({ destination, amount, txHash: Buffer.from(tx.hash()).toString("hex") });
      if (this.outcome === "lost") throw new Error("HTTP 504");
    } finally {
      this.submitting -= 1;
    }
  }
}

async function startFaucet(
  t: TestContext,
  faucet: Partial<TestnetFaucetOptions> = {},
  options: Partial<DirectoryOptions> = {},
  trustedIpHeader: TrustedIpHeader | null = "cf-connecting-ip",
) {
  const ledger = new FakeLedger();
  // Noon, so that a few hours more are still the same day.
  const clock = { now: Date.UTC(2026, 11, 26, 12) };
  const logs: string[] = [];
  const { url, get } = await startDirectory(t, {
    testnetFaucet: { secret: ledger.keypair.secret(), ledger, ...faucet },
    now: () => clock.now,
    log: (message) => void logs.push(message),
    ...(trustedIpHeader ? { trustedIpHeader } : {}),
    ...options,
  });
  let visitors = 0;
  /** Each call comes from another IP, unless the test names one. */
  const ask = async (address: unknown, headers: Record<string, string> = {}) => {
    visitors += 1;
    const response = await fetch(`${url}/v1/testnet/faucet`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": `198.51.100.${visitors}`, ...headers },
      body: JSON.stringify({ address }),
    });
    const body = (await response.json()) as any;
    const retryAfter = Number(response.headers.get("retry-after"));
    return { status: response.status, code: body.error?.code, retryAfter, response, body };
  };
  t.after(() => assert.ok(!logs.join("\n").includes(ledger.keypair.secret()), "the secret is never logged"));
  return { ledger, clock, logs, url, get, ask };
}

test("a faucet cannot be set up on Mainnet", () => {
  const testnetFaucet = { secret: Keypair.random().secret(), ledger: new FakeLedger() };
  assert.throws(
    () => new DirectoryServer({ chain: "stellar-mainnet", testnetFaucet }),
    /Testnet faucet cannot run on stellar-mainnet/,
  );
  new DirectoryServer({ chain: "stellar-mainnet" });
  new DirectoryServer({ chain: "stellar-testnet", testnetFaucet });
});

test("bad faucet settings stop the start without showing the secret", () => {
  const secret = Keypair.random().secret();
  const start = (change: Partial<TestnetFaucetOptions>) => () =>
    new DirectoryServer({ chain: "stellar-testnet", testnetFaucet: { secret, ledger: new FakeLedger(), ...change } });
  const broken = `${secret.slice(0, -1)}!`;
  assert.throws(start({ secret: broken }), (err: Error) => /secret key/.test(err.message) && !err.message.includes(broken));
  assert.throws(start({ secret: wallet() }), /secret key/);
  assert.throws(start({ usdcIssuer: "GABC" }), /issuer/);
  assert.throws(start({ dripStroops: 0n }), /at most 1 USDC/);
  assert.throws(start({ dripStroops: 10_000_001n }), /at most 1 USDC/);
  assert.throws(start({ dailyCapStroops: 2_499_999n }), /daily cap/);
  start({ dripStroops: 10_000_000n, dailyCapStroops: 10_000_000n })();
});

test("health says if there is a faucet, and without one there is no route", async (t) => {
  const { get } = await startFaucet(t);
  assert.equal((await get("/v1/health")).testnet_faucet, true);

  for (const chain of ["stellar-testnet", "stellar-mainnet"] as const) {
    const without = await startDirectory(t, { chain });
    assert.equal((await without.get("/v1/health")).testnet_faucet, false);
    const reply = await without.post("/v1/testnet/faucet", { address: wallet() });
    assert.deepEqual([reply.status, reply.body.error.code], [404, "not_found"]);
  }
});

test("a new visitor gets demo USDC, once in 24 hours", async (t) => {
  const { ledger, clock, ask } = await startFaucet(t, {}, { corsOrigins: CORS_ORIGINS });
  const address = ledger.visitor("0.1");
  const paid = await ask(address, { origin: APP });
  assert.equal(paid.status, 200);
  assertCors(paid.response, "200");
  const { txHash } = ledger.payments[0]!;
  assert.deepEqual(paid.body, { ok: true, address, amount_usdc: "0.25", tx_hash: txHash });
  assert.deepEqual(ledger.payments, [{ destination: address, amount: "0.2500000", txHash }]);

  clock.now += HOUR_MS;
  const { reads } = ledger;
  const again = await ask(address, { origin: APP });
  assert.deepEqual([again.status, again.code, again.retryAfter], [429, "address_limit", 23 * 3_600]);
  assertCors(again.response, "429");
  assert.equal(ledger.reads, reads, "Horizon is not asked for nothing");

  clock.now += 23 * HOUR_MS - 1;
  assert.deepEqual([(await ask(address)).status, (await ask(address)).retryAfter], [429, 1]);
  clock.now += 1;
  assert.equal((await ask(address)).status, 200);
  assert.equal(ledger.payments.length, 2);
});

test("only a plain account can be paid, and a pasted secret is not repeated", async (t) => {
  const { ledger, url, ask } = await startFaucet(t);
  const secret = Keypair.random().secret();
  const contract = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
  const broken = `${wallet().slice(0, -1)}!`;
  for (const address of [undefined, null, 7, "", "alice", contract, secret, broken, [wallet()]]) {
    const { status, code, body } = await ask(address);
    assert.deepEqual([status, code], [400, "invalid_request"], String(address));
    assert.ok(!JSON.stringify(body).includes(secret));
  }
  const headers = { "content-type": "application/json" };
  const send = (init: RequestInit) => fetch(`${url}/v1/testnet/faucet`, { headers, ...init });
  assert.equal((await send({ method: "POST", body: "[]" })).status, 400);
  assert.equal((await send({ method: "POST", body: "not json" })).status, 400);
  assert.equal((await send({ method: "POST", body: " ".repeat(1_025) })).status, 413);
  assert.equal((await send({})).status, 405);
  assert.equal(ledger.reads, 0);
});

test("the account must exist, trust USDC and be nearly empty", async (t) => {
  const { ledger, ask } = await startFaucet(t);
  const stranger = wallet();
  const missing = await ask(stranger);
  assert.deepEqual([missing.status, missing.code], [400, "account_not_funded"]);
  assert.equal(missing.body.error.message, "Fund the Testnet account with XLM via Friendbot first");

  // USDC of somebody else is not USDC.
  ledger.accounts.set(stranger, { sequence: 1n, balances: [{ ...usdc("5"), issuer: wallet() }] });
  const noTrustline = await ask(stranger);
  assert.deepEqual([noTrustline.status, noTrustline.code], [400, "missing_usdc_trustline"]);
  assert.equal(noTrustline.body.error.message, "Add the Testnet USDC trustline before requesting demo USDC");

  ledger.accounts.set(stranger, { sequence: 1n, balances: [usdc("0.2")] });
  const rich = await ask(stranger);
  assert.deepEqual([rich.status, rich.code], [409, "already_funded"]);
  assert.equal(rich.body.error.message, "Account already holds enough Testnet USDC");
  assert.equal(ledger.payments.length, 0);

  // None of that counted against the visitor.
  ledger.accounts.set(stranger, { sequence: 1n, balances: [usdc("0.1999999")] });
  assert.equal((await ask(stranger)).status, 200);
});

test("with a small drip, an account that holds as much has enough", async (t) => {
  const { ledger, ask } = await startFaucet(t, { dripStroops: 500_000n });
  assert.equal((await ask(ledger.visitor("0.05"))).code, "already_funded");
  const paid = await ask(ledger.visitor("0.0499999"));
  assert.equal(paid.body.amount_usdc, "0.05");
});

test("an IP gets three payments in 24 hours, but failed ones do not count", async (t) => {
  const { ledger, clock, ask } = await startFaucet(t);
  const from = { "cf-connecting-ip": "203.0.113.9" };
  for (let i = 0; i < 4; i++) assert.equal((await ask(wallet(), from)).code, "account_not_funded");
  assert.equal((await ask(ledger.visitor(), from)).status, 200);
  clock.now += 2 * HOUR_MS;
  assert.equal((await ask(ledger.visitor(), from)).status, 200);
  assert.equal((await ask(ledger.visitor(), from)).status, 200);
  const fourth = await ask(ledger.visitor(), from);
  assert.deepEqual([fourth.status, fourth.code, fourth.retryAfter], [429, "ip_limit", 22 * 3_600]);
  assert.equal((await ask(ledger.visitor())).status, 200, "others are not affected");

  // The first payment is a day old, the other two are not.
  clock.now += 22 * HOUR_MS;
  assert.equal((await ask(ledger.visitor(), from)).status, 200);
  assert.equal((await ask(ledger.visitor(), from)).code, "ip_limit");
});

test("an IP waits for one answer before it asks again", async (t) => {
  const { ledger, ask } = await startFaucet(t);
  const from = { "cf-connecting-ip": "203.0.113.9" };
  let open = () => {};
  ledger.opens = new Promise((resolve) => (open = resolve));
  const first = ask(ledger.visitor(), from);
  while (ledger.reads === 0) await sleep(1);
  for (let i = 0; i < 5; i++) {
    const waiting = await ask(ledger.visitor(), from);
    assert.deepEqual([waiting.status, waiting.code, waiting.retryAfter], [429, "request_in_progress", 5]);
  }
  const other = ask(ledger.visitor());
  while (ledger.reads === 1) await sleep(1);
  open();
  assert.deepEqual([(await first).status, (await other).status], [200, 200], "others do not wait");
  assert.equal(ledger.payments.length, 2);

  // Neither a payment nor an error keeps the place.
  assert.equal((await ask(wallet(), from)).code, "account_not_funded");
  assert.equal((await ask(ledger.visitor(), from)).status, 200);
});

test("an IP can ask 20 times in an hour, whatever comes of it", async (t) => {
  const { ledger, clock, ask } = await startFaucet(t);
  const from = { "cf-connecting-ip": "203.0.113.9" };
  const paid = ledger.visitor();
  assert.equal((await ask(paid, from)).status, 200);
  clock.now += HOUR_MS / 2;
  const others: [unknown, string][] = [
    ["not an address", "invalid_request"],
    [wallet(), "account_not_funded"],
    [ledger.visitor("5"), "already_funded"],
    [paid, "address_limit"],
  ];
  for (let i = 0; i < 16; i++) {
    const [address, code] = others[i % others.length]!;
    assert.equal((await ask(address, from)).code, code);
  }
  ledger.outcome = "refused";
  assert.equal((await ask(ledger.visitor(), from)).code, "faucet_unavailable");
  ledger.outcome = "paid";
  ledger.isDown = true;
  assert.equal((await ask(ledger.visitor(), from)).code, "horizon_unavailable");
  ledger.isDown = false;
  assert.equal((await ask(undefined, from)).code, "invalid_request");

  const { reads } = ledger;
  const tooMany = await ask(ledger.visitor(), from);
  assert.deepEqual([tooMany.status, tooMany.code, tooMany.retryAfter], [429, "too_many_attempts", 1_800]);
  assert.equal(ledger.reads, reads, "Horizon is not asked any more");
  assert.equal((await ask(ledger.visitor())).status, 200, "others are not affected");

  // The first one is an hour old now. Those that were turned away do not make the wait longer.
  clock.now += HOUR_MS / 2;
  assert.equal((await ask(ledger.visitor(), from)).status, 200);
  assert.equal((await ask(ledger.visitor(), from)).code, "too_many_attempts");
});

test("a body that is no JSON counts as an attempt", async (t) => {
  const { url } = await startFaucet(t);
  const headers = { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" };
  const send = async () => {
    const response = await fetch(`${url}/v1/testnet/faucet`, { method: "POST", headers, body: "{" });
    return ((await response.json()) as any).error.code;
  };
  for (let i = 0; i < 20; i++) assert.equal(await send(), "invalid_request");
  assert.equal(await send(), "too_many_attempts");
});

test("a web page that was not named cannot ask the faucet, not even without a preflight", async (t) => {
  for (const corsOrigins of [CORS_ORIGINS, []]) {
    const { ledger, url, ask } = await startFaucet(t, {}, { corsOrigins });
    const address = ledger.visitor();
    const refused = corsOrigins.length > 0 ? [EVIL, "null", `${APP}.evil.example`] : [EVIL, "null", APP];
    for (const origin of refused) {
      // The second is what a browser sends for any page without asking first.
      for (const type of ["application/json", "text/plain;charset=UTF-8"]) {
        const reply = await ask(address, { origin, "content-type": type });
        assert.deepEqual([reply.status, reply.code], [403, "origin_not_allowed"], `${origin} ${type}`);
        assertNoCors(reply.response, origin);
        assert.equal(reply.response.headers.get("vary"), corsOrigins.length > 0 ? "Origin" : null);
      }
    }
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data", "application/jsonp"]) {
      const reply = await ask(address, { "content-type": type });
      assert.deepEqual([reply.status, reply.code], [415, "unsupported_media_type"], type);
    }
    const untyped = await fetch(`${url}/v1/testnet/faucet`, {
      method: "POST",
      body: new Blob([JSON.stringify({ address })]),
    });
    assert.equal(untyped.status, 415);
    assert.equal(ledger.reads, 0, "none of them got to the faucet");

    // The command line sends no origin.
    assert.equal((await ask(address)).status, 200);
    const typed = await ask(ledger.visitor(), { "content-type": "Application/JSON; charset=utf-8" });
    assert.equal(typed.status, 200);
  }
  const { ledger, ask } = await startFaucet(t, {}, { corsOrigins: CORS_ORIGINS });
  const wrongType = await ask(ledger.visitor(), { origin: APP, "content-type": "text/plain" });
  assert.equal(wrongType.status, 415);
  assertCors(wrongType.response, "415");
  assert.equal((await ask(ledger.visitor(), { origin: APP })).status, 200);
});

test("an IP is read from the header that the operator names, in all the ways to write it", async (t) => {
  type Case = [trusted: TrustedIpHeader, same: Record<string, string>[], other: Record<string, string>];
  const cases: Case[] = [
    [
      "cf-connecting-ip",
      [
        { "cf-connecting-ip": "9.9.9.9", "x-forwarded-for": "10.0.0.1" },
        { "cf-connecting-ip": "::ffff:9.9.9.9" },
        { "cf-connecting-ip": "::FFFF:0909:0909" },
        { "cf-connecting-ip": "0:0:0:0:0:ffff:909:909" },
      ],
      { "cf-connecting-ip": "::ffff:909:90a" },
    ],
    // One /64 is one visitor.
    [
      "cf-connecting-ip",
      [
        { "cf-connecting-ip": "2001:db8::1" },
        { "cf-connecting-ip": "2001:0DB8:0:0:ffff::" },
        { "cf-connecting-ip": "2001:db8:0:0:1:2:3:4" },
        { "cf-connecting-ip": "2001:db8::5:6:7:8" },
      ],
      { "cf-connecting-ip": "2001:db8:0:1::1" },
    ],
    // Nothing usable in it: the peer itself. Two values mean that the proxy did not overwrite the header.
    [
      "cf-connecting-ip",
      [
        { "cf-connecting-ip": "", "x-forwarded-for": "203.0.113.1" },
        { "cf-connecting-ip": "x".repeat(500), "x-real-ip": "203.0.113.2" },
        { "cf-connecting-ip": "unknown", "true-client-ip": "203.0.113.3" },
        { "cf-connecting-ip": "203.0.113.4, 203.0.113.5" },
      ],
      { "cf-connecting-ip": "203.0.113.4" },
    ],
    // A proxy adds the address that it sees to what the visitor sent.
    [
      "x-forwarded-for",
      [
        { "x-forwarded-for": "203.0.113.1" },
        { "x-forwarded-for": "1.1.1.1, 203.0.113.1" },
        { "x-forwarded-for": "2.2.2.2,3.3.3.3,::ffff:cb00:7101", "cf-connecting-ip": "4.4.4.4" },
        { "x-forwarded-for": ", 203.0.113.1 " },
      ],
      { "x-forwarded-for": "203.0.113.1, 203.0.113.2" },
    ],
  ];
  for (const [trustedIpHeader, same, other] of cases) {
    const { ledger, ask } = await startFaucet(t, {}, {}, trustedIpHeader);
    const codes: unknown[] = [];
    for (const headers of same) codes.push((await ask(ledger.visitor(), headers)).code);
    assert.deepEqual(codes, [undefined, undefined, undefined, "ip_limit"], JSON.stringify(same));
    assert.equal((await ask(ledger.visitor(), other)).status, 200, JSON.stringify(other));
  }
});

test("without a named header, none is believed", async (t) => {
  const { ledger, ask } = await startFaucet(t, {}, {}, null);
  const codes: unknown[] = [];
  for (const [i, name] of TRUSTED_IP_HEADERS.entries()) {
    codes.push((await ask(ledger.visitor(), { [name]: `203.0.113.${i}` })).code);
  }
  assert.deepEqual(codes, [undefined, undefined, undefined, "ip_limit"]);
});

test("only a proxy on this machine is believed about who is asking", () => {
  const headers = {
    "cf-connecting-ip": "203.0.113.1",
    "x-forwarded-for": "203.0.113.9, 203.0.113.2",
    "x-real-ip": "203.0.113.3",
    "true-client-ip": "203.0.113.4",
  };
  const from = (remoteAddress: string | undefined, trusted?: TrustedIpHeader) =>
    clientIp({ socket: { remoteAddress }, headers } as unknown as IncomingMessage, trusted);
  for (const local of ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1"]) {
    const seen = TRUSTED_IP_HEADERS.map((name) => from(local, name));
    assert.deepEqual(seen, ["203.0.113.1", "203.0.113.2", "203.0.113.3", "203.0.113.4"], local);
    assert.ok(!from(local).startsWith("203."), `${local} without a named header`);
  }
  for (const trusted of [undefined, ...TRUSTED_IP_HEADERS]) {
    assert.equal(from("198.51.100.7", trusted), "198.51.100.7");
    assert.equal(from("::ffff:198.51.100.7", trusted), "198.51.100.7");
    assert.equal(from("::ffff:c633:6407", trusted), "198.51.100.7");
    assert.equal(from("10.0.0.5", trusted), "10.0.0.5");
    assert.equal(from("2001:db8:1:2:3::4", trusted), "2001:db8:1:2::/64");
    assert.equal(from("fe80::1%en0", trusted), "fe80:0:0:0::/64");
    assert.equal(from("::2", trusted), "0:0:0:0::/64");
    assert.equal(from(undefined, trusted), "");
  }
});

test("only known headers can be named", () => {
  assert.equal(readTrustedIpHeader(" CF-Connecting-IP "), "cf-connecting-ip");
  for (const unset of [undefined, "", " "]) assert.equal(readTrustedIpHeader(unset), undefined);
  for (const bad of ["forwarded", "x-client-ip", "cf-connecting-ip, x-real-ip", "host"]) {
    assert.throws(() => readTrustedIpHeader(bad), /trusted IP header must be one of: cf-connecting-ip, /, bad);
    const trustedIpHeader = bad as TrustedIpHeader;
    assert.throws(() => new DirectoryServer({ chain: "stellar-testnet", trustedIpHeader }), /must be one of/);
  }
});

test("the daily cap holds for everybody together, until midnight UTC", async (t) => {
  const { ledger, clock, ask } = await startFaucet(t, { dailyCapStroops: 7_500_000n });
  const replies = await Promise.all(Array.from({ length: 5 }, () => ask(ledger.visitor())));
  assert.deepEqual(replies.map(({ status }) => status).sort(), [200, 200, 200, 429, 429]);
  const next = await ask(ledger.visitor());
  assert.deepEqual([next.status, next.code, next.retryAfter], [429, "daily_cap", 12 * 3_600]);
  clock.now += 12 * HOUR_MS;
  assert.equal((await ask(ledger.visitor())).status, 200);
});

test("payments at the same time go out one by one, each with its own sequence number", async (t) => {
  const { ledger, ask } = await startFaucet(t);
  // Horizon can be a ledger behind right after a payment.
  ledger.isBehind = true;
  const visitors = Array.from({ length: 12 }, () => ledger.visitor());
  const replies = await Promise.all(visitors.map((address) => ask(address)));
  assert.deepEqual(replies.map(({ status }) => status), visitors.map(() => 200));
  assert.equal(ledger.mostAtOnce, 1);
  assert.deepEqual(ledger.payments.map(({ destination }) => destination).sort(), [...visitors].sort());
  assert.equal(new Set(replies.map(({ body }) => body.tx_hash)).size, visitors.length);
});

test("asking twice at the same time pays once", async (t) => {
  const { ledger, ask } = await startFaucet(t);
  const address = ledger.visitor();
  const replies = await Promise.all([ask(address), ask(address), ask(address)]);
  assert.deepEqual(replies.map(({ status }) => status).sort(), [200, 429, 429]);
  const waiting = replies.filter(({ status }) => status === 429);
  assert.deepEqual(waiting.map(({ code, retryAfter }) => [code, retryAfter]), Array(2).fill(["drip_in_progress", 5]));
  assert.equal(ledger.payments.length, 1);
});

test("the queue has an end", async (t) => {
  const { ledger, ask } = await startFaucet(t);
  const replies = await Promise.all(Array.from({ length: 24 }, () => ask(ledger.visitor())));
  const busy = replies.filter(({ code }) => code === "faucet_busy");
  assert.ok(busy.length > 0);
  assert.ok(busy.every(({ status, retryAfter }) => status === 503 && retryAfter === 10));
  assert.equal(ledger.payments.length, replies.length - busy.length);
});

test("a refused payment does not count, one with an unknown end does", async (t) => {
  const { ledger, logs, ask } = await startFaucet(t, { dailyCapStroops: 5_000_000n });
  const from = { "cf-connecting-ip": "203.0.113.9" };
  const address = ledger.visitor();
  ledger.outcome = "refused";
  for (let i = 0; i < 4; i++) {
    const refused = await ask(address, from);
    assert.deepEqual([refused.status, refused.code], [503, "faucet_unavailable"]);
    assert.ok(!JSON.stringify(refused.body).includes("op_underfunded"), "that is for the operator");
  }
  assert.match(logs.join("\n"), /cannot pay: op_underfunded/);

  ledger.outcome = "lost";
  const lost = await ask(address, from);
  assert.deepEqual([lost.status, lost.code], [502, "payment_unconfirmed"]);
  assert.equal(lost.body.error.retryable, false);
  assert.equal(lost.body.error.tx_hash, ledger.payments[0]!.txHash);
  ledger.outcome = "paid";
  assert.equal((await ask(address, from)).code, "address_limit");

  // The faucet asks the ledger for its number again, and goes on.
  assert.equal((await ask(ledger.visitor(), from)).status, 200);
  assert.equal((await ask(ledger.visitor(), from)).code, "daily_cap");
});

test("when Horizon is down nobody is paid, and nothing counts", async (t) => {
  const { ledger, logs, ask } = await startFaucet(t);
  const address = ledger.visitor();
  ledger.isDown = true;
  const down = await ask(address);
  assert.deepEqual([down.status, down.code, down.body.error.retryable], [502, "horizon_unavailable", true]);
  assert.ok(!JSON.stringify(down.body).includes("ECONNREFUSED"));
  assert.match(logs.join("\n"), /ECONNREFUSED/);
  ledger.isDown = false;
  assert.equal((await ask(address)).status, 200);
});

test("amounts are read and written without floats", () => {
  for (const [text, stroops, short = text] of [
    ["0.25", 2_500_000n],
    ["15.0", 150_000_000n, "15"],
    ["0.0000001", 1n],
    ["922337203685.4775807", 9_223_372_036_854_775_807n],
    ["0", 0n],
  ] as const) {
    assert.equal(parseUsdc(text, "amount"), stroops);
    assert.equal(formatUsdc(stroops), short);
  }
  for (const bad of ["", ".5", "1.", "-1", "1e3", "0.00000001", " 1", "1,5", 0.25, undefined]) {
    assert.throws(() => parseUsdc(bad, "amount"), /amount must be/, String(bad));
  }
});

// --- Horizon ---------------------------------------------------------------

test("the ledger is read and paid through Horizon", async (t) => {
  const requests: { line: string; type: string | undefined; agent: string | undefined; body: string }[] = [];
  let answer: { status: number; body: unknown } = { status: 200, body: {} };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { "content-type": type, "user-agent": agent } = request.headers;
    requests.push({ line: `${request.method} ${request.url}`, type, agent, body });
    response.writeHead(answer.status, { "content-type": "application/json", location: "/elsewhere" });
    response.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const horizon = new HorizonFaucetLedger(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);

  const address = wallet();
  const line = { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: TESTNET_USDC_ISSUER };
  answer.body = {
    sequence: "9007199254740993",
    balances: [
      { balance: "12.0000000", limit: "922337203685.4775807", ...line },
      { balance: "1.0000000", asset_type: "liquidity_pool_shares", liquidity_pool_id: "ab" },
      { balance: "9999.9999900", asset_type: "native" },
    ],
  };
  assert.deepEqual(await horizon.account(address), { sequence: 9_007_199_254_740_993n, balances: [usdc("12")] });
  assert.equal(requests[0]!.line, `GET /accounts/${address}`);
  assert.match(requests[0]!.agent!, /^starcast-directory/);

  answer = { status: 404, body: { status: 404 } };
  assert.equal(await horizon.account(address), null);
  for (const [status, body] of [[500, {}], [200, "<html>"], [200, { sequence: 5, balances: [] }], [302, {}]] as const) {
    answer = { status, body };
    await assert.rejects(horizon.account(address), `${status} ${JSON.stringify(body)}`);
  }

  requests.length = 0;
  answer = { status: 200, body: { successful: true } };
  await horizon.submit("AAAA+/8=");
  assert.equal(requests[0]!.line, "POST /transactions");
  assert.equal(requests[0]!.type, "application/x-www-form-urlencoded");
  assert.equal(requests[0]!.body, "tx=AAAA%2B%2F8%3D");

  const refused = (reason: RegExp) =>
    assert.rejects(horizon.submit("AAAA"), (err) => err instanceof PaymentRefusedError && reason.test(err.message));
  answer = { status: 400, body: { title: "x", extras: { result_codes: { transaction: "tx_bad_seq" } } } };
  await refused(/tx_bad_seq/);
  answer = { status: 400, body: { title: "Transaction Malformed", extras: { envelope_xdr: "AAAA" } } };
  await refused(/Transaction Malformed/);
  // It may or may not have been paid after any of these.
  for (const [status, body] of [[504, {}], [503, {}], [408, {}], [200, "<html>"], [302, {}]] as const) {
    answer = { status, body };
    await assert.rejects(horizon.submit("AAAA"), (err) => !(err instanceof PaymentRefusedError), String(status));
  }
});

// --- Command line ----------------------------------------------------------

/** Files with the secret of a faucet: one only its owner can read, one for everybody, and one that is no key. */
function secretFiles(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "starcast-faucet-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const secret = Keypair.random().secret();
  const write = (name: string, text: string, mode: number) => {
    writeFileSync(join(dir, name), text, { mode });
    return join(dir, name);
  };
  return {
    secret,
    good: write("good", `${secret}\n`, 0o600),
    open: write("open", secret, 0o644),
    group: write("group", secret, 0o640),
    dir,
    wrong: write("wrong", "S-NOT-A-KEY", 0o600),
    missing: join(dir, "missing"),
  };
}

test("the faucet's settings are read from flags, and its secret from a private file", (t) => {
  const { secret, good, open, group, wrong, missing, dir } = secretFiles(t);
  const pipe = join(dir, "pipe");
  execFileSync("mkfifo", ["-m", "600", pipe]);
  const link = join(dir, "link");
  symlinkSync(open, link);
  const file = { "testnet-faucet-secret-file": good };
  const { ledger, ...defaults } = readFaucetOptions(file, {})!;
  assert.ok(ledger instanceof HorizonFaucetLedger);
  const usdcIssuer = TESTNET_USDC_ISSUER;
  assert.deepEqual(defaults, { secret, usdcIssuer, dripStroops: 2_500_000n, dailyCapStroops: 150_000_000n });
  assert.equal(readFaucetOptions({}, { STARCAST_TESTNET_FAUCET_SECRET_FILE: good })!.secret, secret);
  assert.equal(readFaucetOptions(file, { STARCAST_TESTNET_FAUCET_SECRET_FILE: missing })!.secret, secret);
  assert.equal(readFaucetOptions({}, {}), undefined);

  const issuer = wallet();
  const { ledger: _, ...changed } = readFaucetOptions(
    {
      ...file,
      "testnet-faucet-usdc-issuer": issuer,
      "testnet-faucet-drip-usdc": "0.5",
      "testnet-faucet-daily-cap-usdc": "2",
    },
    {},
  )!;
  assert.deepEqual(changed, { secret, usdcIssuer: issuer, dripStroops: 5_000_000n, dailyCapStroops: 20_000_000n });

  const refused: [FaucetFlags, RegExp][] = [
    [{ "testnet-faucet-secret-file": open }, /chmod 600/],
    [{ "testnet-faucet-secret-file": group }, /chmod 600/],
    [{ "testnet-faucet-secret-file": link }, /chmod 600/],
    [{ "testnet-faucet-secret-file": dir }, /is not a file/],
    // Does not wait for somebody to write to it.
    [{ "testnet-faucet-secret-file": pipe }, /is not a file/],
    [{ "testnet-faucet-secret-file": missing }, /ENOENT/],
    [{ "testnet-faucet-drip-usdc": "0.5" }, /--testnet-faucet-drip-usdc needs --testnet-faucet-secret-file/],
    [{ ...file, "testnet-faucet-drip-usdc": "lots" }, /--testnet-faucet-drip-usdc must be/],
    [{ ...file, "testnet-faucet-daily-cap-usdc": "-1" }, /--testnet-faucet-daily-cap-usdc must be/],
    [{ ...file, "testnet-faucet-horizon-url": "http://horizon.example.com" }, /https/],
  ];
  for (const [flags, message] of refused) assert.throws(() => readFaucetOptions(flags, {}), message);

  const testnetFaucet = readFaucetOptions({ "testnet-faucet-secret-file": wrong }, {})!;
  assert.throws(
    () => new DirectoryServer({ chain: "stellar-testnet", testnetFaucet }),
    (err: Error) => /secret key/.test(err.message) && !err.message.includes("S-NOT-A-KEY"),
  );
});

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("starcast-directory does not repeat a secret key that was pasted in the wrong place", (t) => {
  const { secret, dir } = secretFiles(t);
  const cases = (key: string): [string[], RegExp][] => [
    [["--testnet-faucet-secret-file", key], /ENOENT.*S…/],
    [["--cors-origins", key], /CORS origin "S…"/],
    [[`--${key}`], /Unknown option '--S…'/],
    [[key], /Unexpected argument 'S…'/],
    [["--chain", key], /--chain must be one of/],
  ];
  for (const [args, message] of [...cases(secret), ...cases(`${secret}${secret}`)]) {
    // On a port that is refused after everything else was read, so that nothing starts.
    const child = spawnSync(process.execPath, [CLI, "--port", "no", ...args], { cwd: dir, env: {}, encoding: "utf8" });
    const text = child.stdout + child.stderr;
    const what = args.join(" ").replaceAll(secret, "S…");
    assert.equal(child.status, 1, what);
    assert.match(text, message, what);
    for (let i = 0; i + 8 <= secret.length; i++) {
      assert.ok(!text.toUpperCase().includes(secret.slice(i, i + 8)), `${what} shows a part of the key`);
    }
  }
});

test("starcast-directory starts with origins and a faucet, but with no faucet on Mainnet", async (t) => {
  const { secret, good } = secretFiles(t);
  const run = (args: string[], env: Record<string, string> = {}) => {
    const child = spawn(process.execPath, [CLI, "--port", "0", ...args], { stdio: ["ignore", "pipe", "pipe"], env });
    t.after(() => child.kill("SIGKILL"));
    const output = { text: "" };
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output.text += chunk));
    return { child, output };
  };
  const refuses = async (args: string[], env: Record<string, string>, message: RegExp) => {
    const { child, output } = run(args, env);
    assert.deepEqual(await once(child, "close"), [1, null], output.text);
    assert.match(output.text, message);
    assert.ok(!output.text.includes(secret));
  };
  const starts = async (args: string[]) => {
    const { child, output } = run(args);
    const giveUpAt = Date.now() + 20_000;
    while (!/Listening on \S+/.test(output.text)) {
      assert.ok(Date.now() < giveUpAt && child.exitCode === null, output.text);
      await sleep(20);
    }
    const url = /Listening on (\S+)/.exec(output.text)![1]!;
    const health = await fetch(`${url}/v1/health`, { headers: { origin: APP } });
    assertCors(health, args.join(" "));
    assert.equal(((await health.json()) as any).testnet_faucet, true);
    child.kill("SIGTERM");
    assert.deepEqual(await once(child, "exit"), [0, null], output.text);
    assert.ok(!output.text.includes(secret));
  };
  // One after another, as the tests of the prober run next to these and depend on the clock.
  const inEnv = { STARCAST_TESTNET_FAUCET_SECRET_FILE: good };
  await refuses(["--chain", "stellar-mainnet"], inEnv, /cannot run on stellar-mainnet/);
  await refuses([], { STARCAST_CORS_ORIGINS: `${APP},*` }, /CORS origin/);
  await refuses(["--trusted-ip-header", "forwarded"], {}, /trusted IP header must be one of/);
  await refuses([], { STARCAST_TRUSTED_IP_HEADER: "x-client-ip" }, /trusted IP header must be one of/);
  await starts([
    ...["--cors-origins", `https://0ai.run,${APP}`, "--cors-origins", "http://localhost:5173"],
    ...["--testnet-faucet-secret-file", good, "--testnet-faucet-usdc-issuer", wallet()],
    ...["--testnet-faucet-horizon-url", "http://127.0.0.1:1", "--testnet-faucet-drip-usdc", "0.5"],
    ...["--testnet-faucet-daily-cap-usdc", "2", "--trusted-ip-header", "CF-Connecting-IP"],
  ]);
});
