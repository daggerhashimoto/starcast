/** Offline-only. No real wallet, network, GPU or provider access. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { OperationLab, initialize } from "./jobs.mjs";
import { CAPABILITY, authorize, digest, identity, offer, ticket } from "./terms.mjs";
import { testnetFixture } from "./testnet.mjs";

const key = () => generateKeyPairSync("ed25519").privateKey;
const start = 1_800_000_000;
const sample = { operation: CAPABILITY.operation, pages: ["Only the fixture sees this phrase.", "One\ntwo 🌍"] };

function setup(t, balance = 10_000, { sellerKey = key(), buyerKey = key(), testnet } = {}) {
  const seller = identity(sellerKey), buyer = identity(buyerKey);
  const root = mkdtempSync(join(tmpdir(), "starcast-operation-"));
  const dir = join(root, "run");
  const ctx = { now: start, sellerKey, buyerKey, seller, buyer, dir, root, balance };
  const ledger = initialize(dir, { seller, buyer, balance, testnet });
  ctx.ledger = ledger;
  ctx.close = () => { ctx.lab?.close(); ctx.lab = undefined; };
  t.after(() => { ctx.close(); rmSync(root, { recursive: true, force: true }); });
  ctx.restart = () => {
    ctx.close();
    ctx.lab = new OperationLab(dir, {
      seller, testnet, now: () => ctx.now,
      fault: point => {
        if (ctx.fail === point) {
          ctx.fail = null;
          throw new Error("Lost confirmation at " + point);
        }
      },
    });
    return ctx.lab;
  };
  ctx.restart();
  ctx.make = ({ document = sample, hold = "2000", cap = "2500", nonce } = {}) => {
    const quote = offer({ ledger, sellerKey, buyer, document, now: ctx.now, nonce });
    const order = authorize({ ledger, buyerKey, seller, document, quote, now: ctx.now, cap, hold });
    const id = quote.fields.job_id;
    return {
      order, id, document,
      submit: () => ctx.lab.submit(order, document),
      dispatch: () => ctx.lab.dispatch(id, document),
      complete: outcome => ctx.lab.complete(id, outcome),
      status: () => ctx.lab.status(ticket("status", order, buyerKey, ctx.now)),
      cancel: () => ctx.lab.cancel(ticket("cancel", order, buyerKey, ctx.now)),
    };
  };
  ctx.audit = () => {
    const audit = ctx.lab.audit();
    assert.equal(audit.accounts[buyer] + audit.accounts[seller] + audit.outstanding, balance, "all fixture units accounted for");
    return audit;
  };
  return ctx;
}

function exactlyOnce(ctx, executions, charge, returned) {
  const audit = ctx.audit();
  assert.equal(audit.provider_jobs, executions);
  assert.equal(audit.accounts[ctx.seller], charge);
  assert.equal(audit.outstanding, 0);
  const transfers = [["hold", charge + returned], ["settle", charge], ["refund", returned]].filter(([, value]) => value);
  assert.deepEqual(audit.transfers.map(row => [row.kind, row.stroops]), transfers);
}

test("G07 · payment discovery uses the pinned Testnet domain, even when machine defaults differ", t => {
  const ctx = setup(t);
  assert.deepEqual(ctx.lab.discover(), { status: 402, simulation: true, capability: CAPABILITY, seller: ctx.seller, ledger: ctx.ledger });
  assert.equal(CAPABILITY.network, "stellar-testnet");
  for (const source of ["../../cli/src/shared/config.ts", "../../packages/starcast-web/src/lib/config.ts"]) {
    const config = readFileSync(new URL(source, import.meta.url), "utf8");
    assert.ok(config.includes('"' + CAPABILITY.passphrase + '"'));
    assert.ok(config.includes('"' + CAPABILITY.asset + '"'));
  }
  exactlyOnce(ctx, 0, 0, 0);
});

test("G06 · a document is the unit. Other operations, providers, credentials and unbounded inputs are refused", t => {
  const ctx = setup(t);
  const quote = document => offer({ ledger: ctx.ledger, sellerKey: ctx.sellerKey, buyer: ctx.buyer, document, now: start });
  for (const extra of [
    { headers: {} }, { token: "fixture" }, { endpoint: "https://example.invalid" }, { model: "other" },
    { operation: "chat" }, { operation: "image" }, { pages: [] }, { pages: Array(9).fill("a") },
    { pages: [""] }, { pages: ["é".repeat(2049)] }, { pages: ["\ud800"] }, { pages: [42] }, { pages: new Array(2) },
  ]) assert.throws(() => quote({ ...sample, ...extra }));
  assert.equal(quote({ ...sample, pages: Array(8).fill("é".repeat(2048)) }).fields.page_count, 8);
  exactlyOnce(ctx, 0, 0, 0);
});

test("G06/G07 · changing seller, processor, asset, body, job ID, signatures, time or cap never reserves", t => {
  const ctx = setup(t);
  const { order } = ctx.make();
  const sign = values => authorize({
    ledger: ctx.ledger, buyerKey: ctx.buyerKey, seller: ctx.seller, document: sample, quote: order.quote, now: start, cap: "2500", ...values,
  });
  for (const values of [
    { hold: "1249" }, { cap: "1249" }, { cap: "5001" }, { cap: 1250 }, { cap: undefined },
    { hold: "2501" }, { hold: "1250.0" }, { hold: "01250" }, { hold: "-1" },
    { buyerKey: key() }, { seller: identity(key()) }, { now: start - 1 }, { now: start + 60 },
    { document: { ...sample, pages: ["Different"] } },
  ]) assert.throws(() => sign(values));
  for (const fields of [
    { network: "stellar-mainnet" }, { asset: "wrong" }, { processor: "another" }, { operation: "chat" },
    { fixed_stroops: "1000" }, { job_id: "0".repeat(64) }, { request_hash: "0".repeat(64) }, { extra: "x" },
  ]) {
    const copy = structuredClone(order);
    Object.assign(copy.quote.fields, fields);
    assert.throws(() => sign({ quote: copy.quote }));
    assert.throws(() => ctx.lab.submit(copy, sample));
  }
  for (const modify of [
    copy => copy.quote.signature = "0".repeat(128),
    copy => copy.authorization.fields.hold_stroops = "1250",
    copy => copy.authorization.signature = "0".repeat(128),
    copy => copy.authorization.fields.max_stroops = "4000",
    copy => copy.authorization = ctx.make().order.authorization,
  ]) {
    const copy = structuredClone(order);
    modify(copy);
    assert.throws(() => ctx.lab.submit(copy, sample));
  }
  ctx.now += 60;
  assert.throws(() => ctx.lab.submit(order, sample), /window/);
  exactlyOnce(ctx, 0, 0, 0);
});

test("G06 · a signed owner can read or cancel. Raw requests and result data stay separate", t => {
  const ctx = setup(t);
  const job = ctx.make();
  const read = ticket("status", job.order, ctx.buyerKey, start);
  assert.equal(job.submit().phase, "queued");
  assert.equal(job.status().confirmed_hold_stroops, "2000");
  assert.equal(job.status().result, null);
  assert.throws(() => ctx.lab.status(ticket("status", job.order, key(), start)), /signature/);
  assert.throws(() => ctx.lab.cancel(ticket("cancel", job.order, key(), start)), /signature/);
  assert.throws(() => ctx.lab.cancel(read), /signature/);
  assert.throws(() => ctx.lab.dispatch(job.id, { ...sample, pages: ["Changed payload"] }), /Document/);
  assert.equal(job.dispatch().phase, "running");
  ctx.restart();
  assert.equal(job.status().phase, "running");
  ctx.now += 60;
  assert.throws(() => ctx.lab.status(read), /Expired/);
  assert.equal(job.complete().phase, "paid");
  const status = job.status();
  assert.equal(status.result.request_hash, job.order.quote.fields.request_hash);
  assert.deepEqual(status.result.statistics[1], { characters: 9, words: 3, lines: 2 });
  assert.match(status.result_hash, /^[a-f0-9]{64}$/);
  for (const file of readdirSync(ctx.dir)) {
    const bytes = readFileSync(join(ctx.dir, file));
    assert.equal(bytes.includes(sample.pages[0]), false);
    assert.equal(bytes.includes(ctx.buyerKey.export({ format: "jwk" }).d), false);
  }
  exactlyOnce(ctx, 1, 1250, 750);
});

test("G07 · same nonce and changed terms conflict. Stable replay remains readable after quote expiry", t => {
  const ctx = setup(t);
  const nonce = "3".repeat(64);
  const job = ctx.make({ hold: "1250", nonce });
  const conflict = ctx.make({ nonce });
  const modified = ctx.make({ nonce, document: { ...sample, pages: ["Replacement"] } });
  job.submit();
  assert.throws(conflict.submit, /conflict/);
  assert.throws(modified.submit, /conflict/);
  for (const call of [job.submit, job.dispatch, job.dispatch, job.submit, job.complete, job.complete]) call();
  const receipt = job.status();
  ctx.now += 3600;
  ctx.restart().recover();
  for (const call of [job.submit, job.dispatch, job.cancel, job.complete]) assert.equal(call().phase, "paid");
  assert.deepEqual(job.status(), receipt);
  exactlyOnce(ctx, 1, 1250, 0);
});

test("G07 · insufficient funds never dispatch or partially lock", t => {
  const ctx = setup(t, 1999);
  const job = ctx.make();
  assert.equal(job.submit().phase, "declined");
  assert.equal(job.dispatch().phase, "declined");
  assert.equal(job.status().reason, "insufficient_balance");
  exactlyOnce(ctx, 0, 0, 0);
});

test("G06 · cancellation, expiry and provider failure explicitly refund a hold once", async t => {
  for (const reason of ["before_dispatch", "in_flight", "expired", "provider_failed", "invalid_result"]) {
    await t.test(reason, t => {
      const ctx = setup(t);
      const job = ctx.make();
      job.submit();
      if (reason !== "before_dispatch") job.dispatch();
      if (reason === "expired") {
        ctx.now += CAPABILITY.completion_seconds;
        ctx.restart().recover();
      } else if (reason === "provider_failed") job.complete("failed");
      else if (reason === "invalid_result") {
        const db = new DatabaseSync(join(ctx.dir, "simulator.sqlite"));
        try { db.prepare("UPDATE provider SET result = ? WHERE job_id = ?").run("{}", job.id); }
        finally { db.close(); }
        job.complete();
      } else job.cancel();
      assert.equal(job.status().reason, ["before_dispatch", "in_flight"].includes(reason) ? "cancelled" : reason);
      ctx.restart().recover();
      assert.equal(job.cancel().phase, "refunded");
      assert.equal(job.complete().phase, "refunded");
      assert.equal(job.status().result, null);
      assert.deepEqual(job.status().payment, { held_stroops: "2000", charged_stroops: "0", returned_stroops: "2000" });
      exactlyOnce(ctx, reason === "before_dispatch" ? 0 : 1, 0, 2000);
    });
  }
});

test("G06/G07 · committed effects survive a lost reply at each independent boundary", async t => {
  const cases = [
    ["reserve_intent", "submit"], ["reserved", "submit"], ["dispatch_intent", "dispatch"],
    ["provider_accepted", "dispatch"], ["provider_completed", "complete"],
    ["settlement_intent", "complete"], ["settled", "complete"],
    ["provider_cancelled", "cancel"], ["refund_intent", "cancel"], ["refunded", "cancel"],
  ];
  for (const [point, action] of cases) {
    await t.test(point, t => {
      const ctx = setup(t);
      const job = ctx.make();
      if (action !== "submit") job.submit();
      if (action === "complete" || action === "cancel") job.dispatch();
      ctx.fail = point;
      assert.throws(job[action], /Lost confirmation/);
      assert.equal(job.status().payment, null);
      assert.equal(job.status().result, null);
      const restarted = ctx.restart();
      if (point === "provider_completed") {
        // Cancellation after the provider durably completed cannot erase its valid claim.
        assert.equal(job.cancel().phase, "paid");
      } else restarted.recover();
      if (job.status().phase === "queued") job.dispatch();
      if (job.status().phase === "running") job.complete();
      const status = job.status();
      assert.equal(status.phase, action === "cancel" ? "refunded" : "paid");
      ctx.restart().recover();
      job.submit();
      job.complete();
      job.cancel();
      assert.deepEqual(job.status(), status);
      exactlyOnce(ctx, 1, action === "cancel" ? 0 : 1250, action === "cancel" ? 2000 : 750);
    });
  }
});

test("G07 · expired unsent reservations never run. A committed but unknown hold is returned", async t => {
  for (const point of ["reserve_intent", "reserved"]) {
    await t.test(point, t => {
      const ctx = setup(t);
      const job = ctx.make();
      ctx.fail = point;
      assert.throws(job.submit, /Lost confirmation/);
      ctx.now += 600;
      ctx.restart().recover();
      assert.equal(job.status().phase, point === "reserved" ? "refunded" : "expired");
      exactlyOnce(ctx, 0, 0, point === "reserved" ? 2000 : 0);
    });
  }
});

test("an unknown provider lookup never reruns a job. Recovery continues for independent holds", t => {
  const ctx = setup(t);
  const first = ctx.make(), second = ctx.make();
  first.submit();
  ctx.fail = "provider_accepted";
  assert.throws(first.dispatch, /Lost confirmation/);
  second.submit();
  ctx.now += 600;
  ctx.fail = "provider_lookup";
  const statuses = ctx.restart().recover();
  assert.deepEqual(statuses.map(row => row.phase), ["requires_review", "refunded"]);
  assert.equal(ctx.audit().provider_jobs, 1);
  assert.equal(ctx.audit().outstanding, 2000);
  ctx.restart().recover();
  assert.equal(first.status().phase, "refunded");
  assert.equal(ctx.audit().outstanding, 0);
  assert.equal(ctx.audit().provider_jobs, 1);
  assert.equal(ctx.audit().accounts[ctx.buyer], 10_000);
});

test("a missing provider record after confirmed acceptance cannot imply safe retry or refund", t => {
  const ctx = setup(t);
  const job = ctx.make();
  job.submit();
  job.dispatch();
  const db = new DatabaseSync(join(ctx.dir, "simulator.sqlite"));
  try { db.prepare("DELETE FROM provider WHERE job_id = ?").run(job.id); }
  finally { db.close(); }
  assert.throws(job.dispatch, /Lost provider history/);
  assert.throws(job.cancel, /Lost provider history/);
  assert.equal(ctx.restart().recover()[0].phase, "requires_review");
  assert.equal(ctx.audit().outstanding, 2000);
});

test("a wrong owner, different recovery pair or lost volume cannot reset the asset ledger", t => {
  const ctx = setup(t);
  const job = ctx.make();
  job.submit();
  ctx.close();
  const allocation = { buyer: ctx.buyer, seller: ctx.seller };
  assert.throws(() => initialize(ctx.dir, allocation), /EEXIST/);
  assert.throws(() => new OperationLab(ctx.dir, { seller: identity(key()) }), /Wrong seller/);
  const other = join(ctx.root, "other");
  initialize(other, allocation);
  const independent = new OperationLab(other, { seller: ctx.seller, now: () => ctx.now });
  try {
    assert.throws(() => independent.submit(job.order, sample), /Wrong settlement ledger/);
    assert.equal(independent.audit().transfers.length, 0);
  } finally { independent.close(); }
  const path = join(ctx.dir, "simulator.sqlite");
  copyFileSync(join(other, "simulator.sqlite"), path);
  assert.throws(ctx.restart, /different offline/);
  unlinkSync(path);
  assert.throws(ctx.restart, /Missing offline/);
});

/** Wait until all processes have started before releasing their inputs. No signing key enters a worker. */
async function race(ctx, participants) {
  const worker = `
    import { OperationLab } from ${JSON.stringify(new URL("jobs.mjs", import.meta.url).href)};
    process.stdout.write("ready\\n");
    let body = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) body += chunk;
    const { dir, seller, now, order, document, action, stop, crash } = JSON.parse(body);
    const lab = new OperationLab(dir, { seller, now: () => now, fault: point => {
      if (point === crash) process.exit(79);
    } });
    try {
      const id = order.quote.fields.job_id;
      if (action === "cancel") lab.cancel(stop);
      else if (action === "complete") lab.complete(id);
      else {
        lab.submit(order, document);
        lab.dispatch(id, document);
        lab.complete(id);
      }
    } finally { lab.close(); }
  `;
  const children = [];
  let ready = 0;
  const jobs = participants.map(({ job, action = "purchase", crash }) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ["--input-type=module", "-e", worker], { timeout: 20_000, env: {} },
      error => crash && error?.code === 79 ? resolve() : error || crash ? reject(error ?? new Error("Crash point missed")) : resolve());
    const message = JSON.stringify({
      dir: ctx.dir, seller: ctx.seller, now: ctx.now, order: job.order, document: job.document, action, crash,
      stop: action === "cancel" ? ticket("cancel", job.order, ctx.buyerKey, ctx.now) : undefined,
    });
    children.push({ child, message });
    child.stdin.on("error", reject);
    child.stdout.once("data", () => {
      if (++ready === participants.length) for (const row of children) row.child.stdin.end(row.message);
    });
  }));
  try { await Promise.all(jobs); }
  finally { for (const { child } of children) if (child.exitCode === null) child.kill(); }
}

test("G07 · a process exits during a write after the fixture confirms its own effect", async t => {
  for (const crash of ["reserved", "provider_accepted", "settled"]) {
    await t.test(crash, async t => {
      const ctx = setup(t);
      const job = ctx.make();
      ctx.close();
      await race(ctx, [{ job, crash }]);
      ctx.restart().recover();
      assert.equal(job.status().phase, { reserved: "queued", provider_accepted: "running", settled: "paid" }[crash]);
      job.submit();
      job.dispatch();
      job.complete();
      exactlyOnce(ctx, 1, 1250, 750);
    });
  }
});

test("G07 · concurrent independent processes execute a repeated request once", async t => {
  const ctx = setup(t);
  const job = ctx.make();
  await race(ctx, [{ job }, { job }, { job }, { job }]);
  assert.equal(job.status().phase, "paid");
  exactlyOnce(ctx, 1, 1250, 750);
});

test("G07 · overlapping jobs cannot overspend the same buyer balance", async t => {
  const ctx = setup(t, 2600);
  const a = ctx.make(), b = ctx.make();
  await race(ctx, [{ job: a }, { job: b }]);
  assert.deepEqual([a.status().phase, b.status().phase].sort(), ["declined", "paid"]);
  exactlyOnce(ctx, 1, 1250, 750);
});

test("G06 · simultaneous cancel and completion resolve to just one terminal transfer", async t => {
  const ctx = setup(t);
  const job = ctx.make();
  job.submit();
  job.dispatch();
  await race(ctx, [{ job, action: "cancel" }, { job, action: "complete" }]);
  const { phase } = job.status();
  assert.ok(["paid", "refunded"].includes(phase));
  exactlyOnce(ctx, 1, phase === "paid" ? 1250 : 0, phase === "paid" ? 750 : 2000);
});

const { Keypair, Networks, StrKey, TransactionBuilder } =
  createRequire(new URL("../../cli/package.json", import.meta.url))("@stellar/stellar-sdk");

function xdrLab(t) {
  const keys = testnetFixture();
  const ctx = setup(t, 10_000, keys);
  const db = new DatabaseSync(join(ctx.dir, "simulator.sqlite"));
  t.after(() => db.close());
  const rows = job => db.prepare("SELECT * FROM stellar_envelopes WHERE job_id = ? ORDER BY rowid").all(job.id);
  return { ctx, db, rows, binding: keys.testnet.binding };
}

test("G07 · signed Testnet XDR binds both payments to the same order through a lost settlement reply", t => {
  const { ctx, rows, binding } = xdrLab(t);
  const buyer = StrKey.encodeEd25519PublicKey(Buffer.from(ctx.buyer, "base64url"));
  const seller = StrKey.encodeEd25519PublicKey(Buffer.from(ctx.seller, "base64url"));
  const job = ctx.make();
  job.submit();
  job.dispatch();
  ctx.fail = "settled";
  assert.throws(() => job.complete(), /Lost confirmation/);
  assert.equal(job.status().payment, null);
  assert.equal(job.status().result, null);
  const saved = rows(job);
  assert.equal(saved.length, 2);
  assert.equal(ctx.restart().recover()[0].phase, "paid");
  const { evidence } = job.status().payment;
  assert.equal(evidence.order_hash, digest(job.order));
  assert.equal(evidence.hold_hash, saved[0].tx_hash);
  assert.equal(evidence.final_hash, saved[1].tx_hash);
  for (const [i, row] of saved.entries()) {
    const tx = TransactionBuilder.fromXDR(row.envelope, Networks.TESTNET);
    const keypair = Keypair.fromPublicKey(tx.source);
    assert.equal(tx.source, i ? binding.clearing : buyer);
    assert.equal(tx.sequence, "1");
    assert.equal(tx.signatures.length, 1);
    const signature = tx.signatures[0].signature.value;
    assert(keypair.verify(tx.hash(), signature));
    assert(!keypair.verify(TransactionBuilder.fromXDR(row.envelope, Networks.PUBLIC).hash(), signature));
    assert.equal(Buffer.from(tx.hash()).toString("hex"), row.tx_hash);
    assert.equal(tx.memo.type, "hash");
    assert.equal(Buffer.from(tx.memo.value).toString("hex"), digest([binding, ctx.ledger, job.id,
      digest(job.order.quote), digest(job.order), i ? "final" : "hold", i ? evidence.hold_hash : ""]));
    assert.deepEqual(tx.timeBounds, { minTime: String(start), maxTime: String(start + 59) });
    assert.deepEqual(tx.operations.map(op => [op.type, op.destination, op.amount]), i ?
      [["payment", seller, "0.0001250"], ["payment", buyer, "0.0000750"]] :
      [["payment", binding.clearing, "0.0002000"]]);
    for (const op of tx.operations) {
      assert.equal(op.asset.code, "USDC");
      assert.equal(op.asset.contractId(Networks.TESTNET), CAPABILITY.asset);
    }
  }
  job.submit();
  job.complete();
  job.cancel();
  assert.deepEqual(rows(job), saved);
  exactlyOnce(ctx, 1, 1250, 750);
  assert.throws(() => new OperationLab(ctx.dir, { seller: ctx.seller }), /Wrong seller/);
});

test("G07 · no second hold on retry, full refund after cancellation and exact charge with no zero transfer", t => {
  const { ctx, rows } = xdrLab(t);
  const decode = job => TransactionBuilder.fromXDR(rows(job)[1].envelope, Networks.TESTNET);
  assert.throws(() => ctx.make({ hold: "5001", cap: "5001" }), /cap/);
  const job = ctx.make({ hold: "5000", cap: "5000" });
  ctx.fail = "reserved";
  assert.throws(job.submit, /Lost confirmation/);
  assert.equal(job.status().confirmed_hold_stroops, null);
  const [hold] = rows(job);
  ctx.restart();
  job.submit();
  assert.deepEqual(rows(job), [hold]);
  ctx.fail = "refunded";
  assert.throws(job.cancel, /Lost confirmation/);
  assert.equal(job.status().payment, null);
  const original = rows(job);
  ctx.now += 600;
  ctx.restart().recover();
  job.cancel();
  job.submit();
  assert.deepEqual(rows(job), original);
  exactlyOnce(ctx, 0, 0, 5000);
  const refund = decode(job);
  assert.equal(refund.operations.length, 1);
  assert.equal(refund.operations[0].amount, "0.0005000");
  assert.equal(refund.operations[0].destination, TransactionBuilder.fromXDR(hold.envelope, Networks.TESTNET).source);
  const exact = ctx.make({ hold: "1250" });
  exact.submit();
  exact.dispatch();
  exact.complete();
  const paid = decode(exact);
  assert.equal(paid.sequence, "2");
  assert.equal(paid.operations.length, 1);
  assert.equal(paid.operations[0].amount, "0.0001250");
  assert.equal(ctx.audit().accounts[ctx.seller], 1250);
});

test("G07 · valid evidence for a different job cannot confirm this order at the same price", t => {
  const { ctx, db, rows } = xdrLab(t);
  const a = ctx.make(), b = ctx.make();
  for (const job of [a, b]) {
    job.submit();
    job.dispatch();
    job.complete();
  }
  const other = rows(b)[1];
  db.prepare("DELETE FROM stellar_envelopes WHERE job_id = ? AND kind='final'").run(b.id);
  db.prepare("UPDATE stellar_envelopes SET envelope=?, tx_hash=?, sequence=? WHERE job_id=? AND kind='final'")
    .run(other.envelope, other.tx_hash, other.sequence, a.id);
  assert.throws(a.status, /envelope or signature/);
  assert.deepEqual(ctx.restart().recover().map(row => row.phase), ["requires_review", "requires_review"]);
  assert.equal(ctx.audit().accounts[ctx.seller], 2500);
});

test("G07 · a missing envelope or a bad signature requires review, never a replacement transfer", t => {
  const { ctx, db, rows } = xdrLab(t);
  const job = ctx.make();
  job.submit();
  job.dispatch();
  ctx.fail = "settled";
  assert.throws(() => job.complete(), /Lost confirmation/);
  const [hold, final] = rows(job);
  const altered = Buffer.from(final.envelope, "base64");
  altered[altered.length - 1] ^= 1;
  db.prepare("UPDATE stellar_envelopes SET envelope = ? WHERE kind='final'").run(altered.toString("base64"));
  assert.equal(ctx.restart().recover()[0].phase, "requires_review");
  assert.equal(job.status().payment, null);
  assert.throws(job.submit, /envelope or signature/);
  db.exec("DELETE FROM stellar_envelopes WHERE kind='final'");
  assert.equal(ctx.restart().recover()[0].phase, "requires_review");
  assert.deepEqual(rows(job), [hold]);
  assert.equal(job.status().result, null);
  exactlyOnce(ctx, 1, 1250, 750);
});
