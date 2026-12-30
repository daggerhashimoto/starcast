import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Ed25519Signer, canonicalHashHex, verifyManifest } from "@starcast/protocol";
import { Catalog, type CatalogEntry, DirectoryServer, QualityTracker, Registry, listedOfferings, models } from "../src/index.js";
import { ScriptedSeller, direct, fundedShopper, manifest, offering, startDirectory } from "./support.js";

const pass = { score: 1, failure: null, ttftMs: 30, tokensPerSec: 40 };

test("signed model history ignores renewals, survives expiry and never republishes old prices", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "directory-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const historyFile = join(dir, "terms.json");
  const signer = Ed25519Signer.random();
  let now = Date.now();
  const options = { now: () => now, historyFile };
  const { post, get, directory, url } = await startDirectory(t, options);
  const publish = async (price: number, sibling: number) => {
    now += 1000;
    const signed = manifest(signer, [offering("shop/one", price), offering("sibling", sibling)], {
      ...direct(1), issued_at_unix: Math.floor(now / 1000),
    });
    assert.equal((await post("/v1/manifests", signed)).status, 200);
    return signed;
  };
  const first = await publish(10, 42);
  await publish(10, 42);
  await publish(10, 45);
  const second = await publish(15, 45);
  const model = (await get("/v1/models")).models.find((m: any) => m.service_id === "shop/one");
  assert.equal(model.history, "/v1/models/history?model=shop%2Fone");
  const page = await get(model.history + "&limit=1");
  assert.equal(page.source, "signed_publications");
  assert.equal(page.observations.length, 1);
  assert.deepEqual(page.observations[0].manifest, second);
  assert.equal(page.observations[0].manifest_digest, canonicalHashHex(second));
  assert.equal(page.observations[0].terms_digest, model.terms[0].terms_digest);
  const rest = await get(model.history + "&before=" + page.next_before);
  assert.equal(rest.next_before, null);
  assert.equal(rest.observations.length, 1);
  assert.deepEqual(rest.observations[0].manifest, first);
  assert.equal((await get(model.history + "&seller_id=" + "00".repeat(32))).observations.length, 0);
  for (const query of ["", "?model=a&limit=101", "?model=a&model=b", "?model=a&before=invalid"]) {
    assert.equal((await fetch(url + "/v1/models/history" + query)).status, 400);
  }
  await directory.close();
  now += 400_000;
  const next = await startDirectory(t, options);
  assert.equal((await next.get("/v1/offerings")).total, 0);
  assert.equal((await next.get(model.history)).observations.length, 2);
  await next.directory.close();
  const corrupt = JSON.parse(await readFile(historyFile, "utf8"));
  corrupt.revisions[0].manifest.offerings[0].pricing_nusd.output++;
  corrupt.digest = canonicalHashHex(corrupt.revisions);
  await writeFile(historyFile, JSON.stringify(corrupt));
  assert.throws(() => new DirectoryServer({ ...options, chain: "stellar-testnet", allowLocalEndpoints: true }), /signature/);
});

for (const total of [101, 1_001]) {
  test(`${total} signed offers survive a renewal while the cheapest output is on the final page`, () => {
    const now = Date.now();
    const issued_at_unix = Math.floor(now / 1000);
    const registry = new Registry({ chain: "stellar-testnet", allowLocalEndpoints: true, maxSellers: total, now: () => now });
    const quality = new QualityTracker({ initialStatus: "listed", now: () => now });
    const catalog = new Catalog("stellar-testnet", () => now);
    const entries = () => listedOfferings(registry.entries(), quality, false);
    const last = Ed25519Signer.random();
    for (let i = 1; i <= total; i++) {
      const signer = i === total ? last : Ed25519Signer.random();
      registry.publish(manifest(signer, [offering("one", i === total ? 1 : 10 + i)], { ...direct(1), issued_at_unix }));
      quality.record(signer.publicKeyHex, "one", { ...pass, ttftMs: i });
    }
    const filter = { limit: 100, sort: "latency" } as const;
    let page = catalog.read(filter, null, entries);
    const id = page.snapshot_id;
    const rows: CatalogEntry[] = [];
    assert.equal(page.complete, false);
    assert.ok(page.offerings.every((o) => o.offering.pricing_nusd.output > 1));
    const renewed = manifest(last, [offering("one", 555)], { ...direct(1), issued_at_unix: issued_at_unix + 1 });
    registry.publish(renewed);
    for (;;) {
      assert.equal(page.snapshot_id, id);
      assert.equal(page.offset, rows.length);
      assert.equal(page.total, total);
      rows.push(...page.offerings);
      assert.equal(page.complete, rows.length === total);
      if (!page.next_cursor) break;
      page = catalog.read(filter, page.next_cursor, entries);
    }
    assert.equal(new Set(rows.map((row) => row.seller_id)).size, total);
    assert.equal(rows.at(-1)!.offering.pricing_nusd.output, 1);
    assert.equal(rows.at(-1)!.seller_id, last.publicKeyHex);
    assert.deepEqual(models(rows).map((m) => [m.service_id, m.seller_keys]), [["one", total]]);
    const fresh = catalog.read({ limit: 1, sort: "price" }, null, entries);
    assert.notEqual(fresh.snapshot_id, id);
    assert.equal(fresh.offerings[0]!.offering.pricing_nusd.output, 11);
    assert.equal(entries().find((e) => e.seller_id === last.publicKeyHex)!.manifest_digest, canonicalHashHex(renewed));
  });
}

test("deferred offers, cursor replay, filters, expiry and exact signed extensions over HTTP", async (t) => {
  let now = Date.now();
  const { get, post, url } = await startDirectory(t, { now: () => now });
  const signer = Ed25519Signer.random();
  const signed = manifest(signer, Array.from({ length: 18 }, (_, i) => offering("m" + i)), direct(1));
  await post("/v1/manifests", signed);
  const first = await get("/v1/offerings");
  assert.equal(first.total, 18);
  assert.equal(first.offerings.length, 16);
  assert.equal(first.complete, false);
  const cursor = first.next_cursor;
  const next = await get("/v1/offerings?cursor=" + cursor);
  assert.equal(next.complete, true);
  assert.equal(next.offset, 16);
  assert.equal(next.offerings.length, 2);
  assert.equal(next.next_cursor, null);
  assert.deepEqual(await get("/v1/offerings?cursor=" + cursor), next);
  assert.deepEqual(next.offerings[0].manifest, signed);
  verifyManifest(next.offerings[0].manifest, { nowUnix: Math.floor(now / 1000), allowLocalEndpoints: true });
  for (const arg of ["junk", cursor + "&limit=1", cursor + "&sort=latency", cursor + "&model=other"]) {
    const response = await fetch(url + "/v1/offerings?cursor=" + arg);
    assert.equal(response.status, 409);
    assert.equal((await response.json() as any).error.code, "invalid_cursor");
  }
  now = first.expires_at_unix * 1000;
  assert.equal((await get("/v1/offerings?cursor=" + cursor)).error.code, "snapshot_expired");
});

test("seller lookup exposes pending checks, stale probes and claims without granting authority", async (t) => {
  let now = Date.now();
  const { directory, get, post, url } = await startDirectory(t, {
    now: () => now, allowUnprobed: false, quality: { maxScoreAgeMs: 20_000 },
  });
  const signer = Ed25519Signer.random();
  const id = signer.publicKeyHex;
  const issued = Math.floor(now / 1000);
  const rows = [
    offering("declared", 100, { hardware_hint: { gpu: "TEE", vram_gb: 64 } }),
    offering("linked", 100, { tee_attestation_url: "https://example.com/evidence" }),
    offering("pending", 100, { supports_tools: false }),
  ];
  const signed = manifest(signer, rows, { ...direct(1), issued_at_unix: issued });
  await post("/v1/manifests", signed);
  const lookup = () => get("/v1/sellers/" + id);
  directory.quality.record(id, "linked", pass);
  directory.quality.record(id, "declared", pass);
  const view = await lookup();
  assert.deepEqual(view.manifest, signed);
  assert.deepEqual(view.offerings.map((row: any) => [row.status, row.evidence.hardware, row.evidence.verified, row.evidence.tools]),
    [["listed", "declared", false, "passed"], ["listed", "linked", false, "passed"], ["pending", "unknown", false, "unsupported"]]);
  assert.equal((await get("/v1/offerings?tier=tee_e2ee")).total, 0);
  directory.quality.record(id, "linked", { ...pass, score: 0, failure: "bad_tool_call" });
  assert.equal((await lookup()).offerings[1].evidence.tools, "failed");
  assert.equal((await get("/v1/offerings")).total, 1);
  now += 10_000;
  directory.quality.postpone(id, "declared");
  now += 11_000;
  assert.equal((await get("/v1/offerings")).total, 0, "shopper outage does not make a stale sample current");
  const audience = new URL(url).host;
  const at = Math.floor(now / 1000);
  const command = Buffer.from(`STARCAST_WITHDRAW_V1\n${audience}\n${id}\n${at}`, "ascii");
  const body = { seller_id: id, audience, issued_at_unix: at, sig: Ed25519Signer.random().signHex(command) };
  assert.equal((await post("/v1/withdrawals", body)).status, 403);
  body.sig = signer.signHex(command);
  assert.equal((await post("/v1/withdrawals", body)).status, 200);
  assert.equal((await lookup()).paused, true);
  assert.equal((await post("/v1/manifests", signed)).status, 409);
  const newer = manifest(signer, rows, { ...direct(1), issued_at_unix: at + 1 });
  assert.equal((await post("/v1/manifests", newer)).status, 200);
  assert.equal((await lookup()).paused, false);
  assert.equal((await post("/v1/withdrawals", body)).status, 409);
});

test("a changed feature needs its own pass, while normal renewal keeps a stable terms digest", async (t) => {
  const { directory, get, post } = await startDirectory(t, { allowUnprobed: false });
  const signer = Ed25519Signer.random();
  const publish = async (offset: number, tools: boolean) => {
    const at = Math.floor(Date.now() / 1000) + offset;
    await post("/v1/manifests", manifest(signer, [offering("model", 100, { supports_tools: tools })],
      { ...direct(1), issued_at_unix: at }));
    return (await get("/v1/offerings")).offerings[0];
  };
  await publish(0, false);
  directory.quality.record(signer.publicKeyHex, "model", pass);
  const before = await publish(1, false);
  const after = await publish(2, false);
  assert.equal(before.terms_digest, after.terms_digest);
  assert.notEqual(before.manifest_digest, after.manifest_digest);
  assert.equal(await publish(3, true), undefined);
  assert.equal((await get("/v1/sellers/" + signer.publicKeyHex)).offerings[0].evidence.tools, "untested");
});

test("one writer schedules one paid probe and exports only operator metadata", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "directory-state-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, "state.json");
  const probeExportFile = join(dir, "probes.json");
  const { options, ledger } = fundedShopper();
  const { directory, post, get } = await startDirectory(t, {
    shopper: options, allowUnprobed: false, stateFile, probeExportFile, probeTickMs: 0, reclaimTickMs: 0,
  });
  const other = new DirectoryServer({ chain: "stellar-testnet", stateFile });
  await assert.rejects(other.listen(), /writer/);
  const seller = new ScriptedSeller(ledger);
  await post("/v1/manifests", manifest(seller.signer, [offering("one")], direct(await seller.listen(t))));
  await Promise.all([directory.runDueProbes(), directory.runDueProbes()]);
  const file = JSON.parse(await readFile(probeExportFile, "utf8"));
  assert.equal(file.source, "directory_probe");
  assert.equal(file.channels.length, 1);
  const [row] = file.channels;
  assert.equal(row.attempts, 2);
  assert.equal(row.successful_requests, 2);
  assert.equal(row.seller_id, seller.id);
  assert.equal(row.owed_stroops, (ledger.payouts.get(seller.signer.stellarAddress)! + ledger.treasury).toString());
  assert.equal(JSON.stringify(file).includes(options.identities[0]!.stellarAddress), false);
  const lookup = await get("/v1/sellers/" + seller.id);
  assert.equal(lookup.offerings[0].last_probe_stroops, row.owed_stroops);
  assert.equal(JSON.stringify(lookup).includes(row.channel_id), false);
  assert.equal(JSON.stringify(await get("/v1/offerings")).includes(row.channel_id), false);
  const previous = await readFile(stateFile, "utf8");
  await writeFile(stateFile + ".writer", "another owner");
  await assert.rejects(directory.runDueProbes(), /owns/);
  assert.equal((await get("/v1/offerings")).error.code, "owner_lost");
  await directory.close();
  assert.equal(await readFile(stateFile, "utf8"), previous);
  assert.throws(() => new DirectoryServer({ chain: "stellar-testnet", requireState: true, stateFile: join(dir, "lost") }), /Missing directory state/);
});

test("a read replica refuses writes, stalled leases, lost owners and stale page tokens", async (t) => {
  let now = Date.now();
  const dir = await mkdtemp(join(tmpdir(), "directory-read-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "catalog.json");
  const owner = await startDirectory(t, { now: () => now, stateFile: join(dir, "owner.json"), replicateTo: path });
  const reader = await startDirectory(t, { now: () => now, readReplica: path });
  const seller = Ed25519Signer.random();
  const signed = manifest(seller, [offering("one"), offering("two")], direct(1));
  assert.equal((await reader.post("/v1/manifests", signed)).status, 405);
  assert.equal((await owner.post("/v1/manifests", signed)).status, 200);
  owner.directory.refreshReplica();
  const first = await reader.get("/v1/offerings?limit=1");
  assert.equal(first.total, 2);
  assert.deepEqual(first.offerings[0].manifest, signed);
  now += 16_000;
  assert.equal((await reader.get("/v1/offerings")).error.code, "replica_stale");
  owner.directory.refreshReplica();
  assert.equal((await reader.get("/v1/offerings?limit=1&cursor=" + first.next_cursor)).error.code, "snapshot_expired");
  assert.equal((await reader.get("/v1/models")).models.length, 2);
  await owner.directory.close();
  assert.equal((await reader.get("/v1/offerings")).error.code, "replica_stale");
  assert.throws(() => new DirectoryServer({ chain: "stellar-testnet", readReplica: path, shopper: fundedShopper().options }),
    /cannot own/);
});

test("a displaced publisher cannot overwrite or remove the next generation's catalog", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "directory-generation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const replicateTo = join(dir, "catalog.json");
  const instant = Date.now();
  const now = () => instant;
  const prior = await startDirectory(t, { stateFile: join(dir, "old.json"), replicateTo, now });
  const reader = await startDirectory(t, { readReplica: replicateTo, now });
  const seller = Ed25519Signer.random();
  const signed = (name: string) => manifest(seller, [offering(name), offering("second")], {
    ...direct(1), issued_at_unix: Math.floor(instant / 1000),
  });
  assert.equal((await prior.post("/v1/manifests", signed("first"))).status, 200);
  prior.directory.refreshReplica();
  const page = await reader.get("/v1/offerings?limit=1");
  assert.ok(page.next_cursor);

  // Simulate a lost runtime volume in the fixture only. The old process still owns its private state.
  await rm(replicateTo + ".writer");
  const next = await startDirectory(t, { stateFile: join(dir, "next.json"), replicateTo, now });
  const replacement = signed("replacement");
  assert.equal((await next.post("/v1/manifests", replacement)).status, 200);
  next.directory.refreshReplica();
  const copy = await readFile(replicateTo, "utf8");
  prior.directory.refreshReplica();
  assert.equal((await prior.get("/v1/health")).error.code, "owner_lost");
  await assert.rejects(prior.directory.runDueProbes(), /no longer owns/);
  await prior.directory.close();
  assert.equal(await readFile(replicateTo, "utf8"), copy);
  assert.equal((await reader.get("/v1/offerings?limit=1&cursor=" + page.next_cursor)).error.code, "snapshot_expired");
  assert.deepEqual((await reader.get("/v1/offerings")).offerings[0].manifest, replacement);
});

test("a refund read started by a lost writer leaves the claim for its successor", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "directory-refund-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, "state.json");
  const { ledger, options: shopper, account } = fundedShopper();
  const read = shopper.ledger.getChannel.bind(shopper.ledger);
  let loseWriter = false;
  shopper.ledger.getChannel = async (id) => {
    const channel = await read(id);
    if (loseWriter) await rm(stateFile + ".writer");
    return channel;
  };
  const options = { shopper, stateFile, probeTickMs: 0, reclaimTickMs: 0, allowUnprobed: false };
  const old = await startDirectory(t, options);
  const seller = new ScriptedSeller(ledger);
  seller.overchargeNusd = 1_000_000n;
  await old.post("/v1/manifests", manifest(seller.signer, [offering("one")], direct(await seller.listen(t))));
  await old.directory.runDueProbes();
  const [held] = JSON.parse(await readFile(stateFile, "utf8")).shopper.channels;
  loseWriter = true;
  await old.directory.reclaimChannels();
  assert.equal(ledger.getChannel(held.channelIdHex)?.status, "active");
  assert.equal((await old.get("/v1/health")).error.code, "owner_lost");
  await old.directory.close();
  loseWriter = false;
  const next = await startDirectory(t, { ...options, requireState: true });
  await next.directory.reclaimChannels();
  ledger.sequence += 180;
  await next.directory.reclaimChannels();
  assert.equal(ledger.getChannel(held.channelIdHex)?.status, "closed");
  assert.equal(account().lockedStroops, 0n);
});
