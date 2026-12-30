// Offline across the compiled directory, seller and points packages. No operator, provider or RPC credentials.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Address, Networks, ScInt, xdr } from "@stellar/stellar-sdk";
import { Ed25519Signer, InMemoryLedger, createWireDomain } from "@starcast/protocol";
import { DirectoryServer } from "../dist/index.js";
import { StarcastNode } from "../../starcast-node/dist/index.js";
import { LifecycleIndex, PointsServer, PointsStore } from "../../starcast-points/dist/index.js";

const network = "stellar-testnet";
const contract = "CDYN742LIOAUQW7VYQTE7SJS5EWTAW7GUJMT2MPUCI7VW5Y5VNQF5WDA";
const domain = createWireDomain(Networks.TESTNET, contract);
const startLedger = 1_000;
const timestamp = (ledger) => 1_800_000_000 + ledger;
const position = (ledger, suffix) =>
  String(BigInt(ledger) << 32n).padStart(19, "0") + "-" + String(suffix).padStart(10, "0");
const bytes = (hex) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
const amount = (n) => new ScInt(n).toI128();
const symbol = (s) => xdr.ScVal.scvSymbol(s);
const read = async (path) => JSON.parse(await readFile(path, "utf8"));

// The in-memory ledger verifies each signature. Generate synthetic XDR envelopes only for
// transactions it accepted, using the actual reserve, voucher and observed fee and seller deltas.
class ProbeLedger extends InMemoryLedger {
  events = [];

  record(txHash, topic, channel, fields) {
    const ledger = this.sequence++;
    const data = {
      channel_id: bytes(channel.channelIdHex), buyer: Address.fromString(channel.buyer).toScVal(),
      seller: Address.fromString(channel.seller).toScVal(), ...fields,
    };
    this.events.push({
      id: position(ledger, 1), type: "contract", ledger, contractId: contract, txHash,
      ledgerClosedAt: new Date(timestamp(ledger) * 1_000).toISOString(), transactionIndex: 1, operationIndex: 1,
      topic: [symbol(topic).toXDR("base64")],
      value: xdr.ScVal.scvMap(Object.keys(data).sort().map((name) =>
        new xdr.ScMapEntry({ key: symbol(name), val: data[name] }))).toXDR("base64"),
    });
    return txHash;
  }

  openChannel(seller, reserve) {
    const tx = super.openChannel(seller, reserve);
    const channel = this.getChannel(reserve.channelIdHex);
    return this.record(tx, "channel_opened", channel, {
      reserved_stroops: amount(channel.reservedStroops), expiry_ledger: xdr.ScVal.scvU32(channel.expiryLedger),
    });
  }

  closeChannel(seller, voucher) {
    const fee = this.treasury;
    const payout = this.payouts.get(seller) ?? 0n;
    const tx = super.closeChannel(seller, voucher);
    return this.record(tx, "channel_settled", this.getChannel(voucher.channelIdHex), {
      seq: xdr.ScVal.scvU64(voucher.seq), spent_stroops: amount(voucher.cumulativeAmountStroops),
      protocol_fee: amount(this.treasury - fee), seller_payout: amount(this.payouts.get(seller) - payout),
      usage_hash: bytes(voucher.usageHashHex), receipt_hash: bytes(voucher.receiptHashHex),
    });
  }
}

// Solve the generated plain-text tasks used by the wiretap fixture. Each request crossed the real encrypted tunnel.
function model() {
  const requests = [];
  return {
    name: "fixture", requests,
    async health() { return { ok: true, queue_depth: 0 }; },
    async offerings() {
      return ["first", "second"].map((service_id) => ({
        service_id, aliases: [], protocols: ["openai-chat"], modality: "text", verification_tier: "community",
        context_length: 32_768, max_output_tokens: 8_192, supports_tools: false, tee_attestation_url: null,
        pricing_nusd: { input: 100, cache_read: 20, cache_write: 100, output: 400, long_context_threshold: 0 },
      }));
    },
    async *infer(req) {
      requests.push(req.request_id);
      const prompt = req.messages.at(-1).content[0].text;
      const [a, b] = [...prompt.matchAll(/\d+/g)].map(Number);
      const answer = prompt.startsWith("Repeat this sentence") ? Array(8).fill(prompt.split("\n")[1]).join("\n") :
        Array.from({ length: 40 }, (_, i) => a + Math.sign(b - a) * i).join(" ");
      const pieces = answer.match(/\S+\s*/g);
      for (const text of pieces) yield { type: "delta", text };
      yield { type: "usage", input_tokens: 9, output_tokens: pieces.length,
        cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 };
      yield { type: "done", finish_reason: "stop" };
    },
  };
}

async function json(url, expected = 200, method = "GET") {
  const response = await fetch(url, { method, redirect: "error" });
  const data = await response.json();
  assert.equal(response.status, expected, data.error?.code);
  return data;
}

test("one probe writer survives a lost final reply, fenced publisher and seller reconnect", { timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "owner-replica-"));
  const stateFile = join(root, "state.json");
  const replicateTo = join(root, "catalog.json");
  const probeExportFile = join(root, "probes.json");
  const writer = stateFile + ".writer";
  const signer = Ed25519Signer.random();
  const buyer = Ed25519Signer.random();
  const ledger = new ProbeLedger({ domain, startLedger });
  ledger.deposit(buyer.stellarAddress, buyer.publicKeyHex, 50_000_000n);
  const settlement = ledger.adapterFor(signer.stellarAddress);
  const plugin = model();
  let instant = Date.now();
  const now = () => instant;
  const options = {
    chain: network, stateFile, probeExportFile, replicateTo, now, probeTickMs: 0, reclaimTickMs: 0,
    quality: { minIntervalMs: 10_000, maxIntervalMs: 10_000 },
    shopper: { identities: [buyer], ledger: ledger.adapterFor("unused"), minTokensPerSec: 0 },
  };
  let readerClockOffset = 0;
  const reader = new DirectoryServer({ chain: network, readReplica: replicateTo, now: () => instant + readerClockOffset });
  const old = new DirectoryServer(options);
  let replacement, node, points, indexer;
  const resume = Promise.withResolvers();
  t.after(async () => {
    resume.resolve();
    await node?.stop({ settle: false, drainMs: 0 });
    await points?.close();
    indexer?.close();
    await reader.close();
    await old.close();
    await replacement?.close();
    await rm(root, { recursive: true, force: true });
  });
  const oldUrl = await old.listen();
  const readerUrl = await reader.listen();
  const catalog = readerUrl + "/v1/offerings";
  const firstPage = catalog + "?limit=1";
  const connect = async (directoryUrl) => {
    node = new StarcastNode({
      signer, settlement, directoryUrl, now, plugins: [plugin], tunnelRetryMs: 60_000, heartbeatMs: 60_000, log: () => {},
    });
    await node.start();
    for (let i = 0; i < 1_000; i++) {
      const status = await fetch(directoryUrl + "/v1/sellers/" + signer.publicKeyHex);
      const row = await status.json();
      if (row.online) {
        assert.deepEqual(row.offerings.map((o) => o.status), ["pending", "pending"]);
        return row.manifest;
      }
      await delay(5);
    }
    assert.fail("seller never published");
  };
  const round = (owner) => Promise.all([owner.runDueProbes(), owner.runDueProbes(), reader.runDueProbes()]);
  const qualify = async (owner) => {
    const before = plugin.requests.length;
    for (const total of [1, 2]) {
      await round(owner);
      owner.refreshReplica();
      assert.equal((await json(catalog)).total, total);
      assert.equal(plugin.requests.length, before + 2 * total);
    }
    await round(owner);
    assert.equal(plugin.requests.length, before + 4);
  };
  const manifest = await connect(oldUrl);
  await assert.rejects(new DirectoryServer(options).listen(), /writer/);
  await qualify(old);
  const page = await json(firstPage);
  assert.equal(page.total, 2);
  assert.deepEqual(page.offerings[0].manifest, manifest);
  const last = await json(firstPage + "&cursor=" + page.next_cursor);
  assert.equal(last.snapshot_id, page.snapshot_id);
  assert.equal(last.complete, true);
  assert.equal((await json(readerUrl + "/v1/models")).models.length, 2);
  await json(readerUrl + "/v1/route/" + signer.publicKeyHex + "/infer", 405, "POST");
  assert.equal(plugin.requests.length, 4);

  // Advance only the reader first. A concurrent periodic publication cannot mask the expiry.
  readerClockOffset = 15_000;
  assert.equal((await json(catalog, 503)).error.code, "replica_stale");
  instant += readerClockOffset;
  readerClockOffset = 0;
  old.refreshReplica();
  await json(firstPage + "&cursor=" + page.next_cursor, 409);
  const prior = await json(firstPage);

  // Hold the final response after the ledger accepted the voucher. Cut the owner's rights
  // between the headers and body of a concurrent signed publication. No lease timeout is needed.
  const accepted = Promise.withResolvers();
  const settle = settlement.closeChannel.bind(settlement);
  settlement.closeChannel = async (voucher) => {
    const result = await settle(voucher);
    accepted.resolve(voucher.channelIdHex);
    await resume.promise;
    return result;
  };
  const running = round(old);
  const interrupted = await Promise.race([accepted.promise, running.then(() => assert.fail("missing settlement"))]);
  const pending = (await read(probeExportFile)).channels.at(-1);
  assert.equal(pending.channel_id, interrupted);
  assert.deepEqual([pending.attempts, pending.successful_requests, pending.owed_stroops], [2, 1, null]);
  const partial = request(oldUrl + "/v1/manifests", { method: "POST", headers: { expect: "100-continue" } });
  partial.flushHeaders();
  await once(partial, "continue");
  const marker = await readFile(writer);
  await rm(writer); // Fault injection in this test's private temporary directory only.
  partial.end(JSON.stringify(manifest));
  const [response] = await once(partial, "response");
  response.resume();
  assert.equal(response.statusCode, 503);
  assert.equal((await json(catalog, 503)).error.code, "replica_stale");
  await writeFile(writer, marker);
  resume.resolve();
  await running;
  assert.equal((await json(oldUrl + "/v1/health", 503)).error.code, "owner_lost");
  await assert.rejects(old.runDueProbes(), /no longer owns/);
  assert.equal(plugin.requests.length, 6);
  await node.stop({ settle: false, drainMs: 0 });
  node = undefined;
  await old.close();

  replacement = new DirectoryServer({ ...options, requireState: true });
  const newUrl = await replacement.listen();
  old.refreshReplica();
  assert.equal((await json(catalog)).total, 0);
  await json(firstPage + "&cursor=" + prior.next_cursor, 409);
  await round(replacement);
  await replacement.reclaimChannels();
  assert.equal(plugin.requests.length, 6);
  assert.equal((await read(stateFile)).shopper.channels.length, 0);
  assert.deepEqual((await read(probeExportFile)).channels.at(-1), pending);
  settlement.closeChannel = settle;
  const renewed = await connect(newUrl);
  assert.notEqual(renewed.encryption_x25519_pk, manifest.encryption_x25519_pk);
  replacement.refreshReplica();
  assert.equal((await json(catalog)).total, 0);
  await qualify(replacement);
  assert.deepEqual((await json(firstPage)).offerings[0].manifest, renewed);
  assert.equal(new Set(plugin.requests).size, 10);
  const { channels } = await read(probeExportFile);
  assert.equal(new Set(channels.map((row) => row.channel_id)).size, 5);
  assert.equal((await readFile(replicateTo, "utf8")).includes(interrupted), false);

  indexer = new LifecycleIndex({
    networkPassphrase: Networks.TESTNET, directory: join(root, "events"), activityFiles: [probeExportFile],
    contracts: [{ kind: "channels", contract, startLedger }], now: () => timestamp(ledger.sequence),
  });
  const scan = {
    from: { startLedger }, oldest: startLedger, cursor: position(ledger.sequence, 0xffff_ffff),
    latest: ledger.sequence, latestClosedAtUnix: timestamp(ledger.sequence), limit: 100, events: ledger.events,
  };
  assert.equal(indexer.archive(contract).accept(scan), 10);
  assert.equal(indexer.archive(contract).accept(scan), 0);
  const gross = (ledger.payouts.get(signer.stellarAddress) ?? 0n) + ledger.treasury;
  assert.ok(gross > 0n);
  assert.equal(indexer.channel(network, contract, interrupted).status, "settled");
  points = new PointsServer(new PointsStore(join(root, "points")), { lifecycle: indexer });
  const url = await points.listen(0);
  const activity = await json(url + "/v1/activity?network=" + network + "&contract=" + contract);
  assert.equal(activity.history_complete, true);
  assert.equal(activity.stale, false);
  assert.equal(activity.participants_with_checked_settlement, 0);
  assert.equal(activity.participants_on_multiple_utc_days, 0);
  assert.deepEqual(activity.cohorts.find((row) => row.source === "directory_probe"), {
    source: "directory_probe", attempts: 10, successful_requests: 9, sellers: 1,
    channels: 5, settled_channels: 5, unmatched_records: 0, settled_stroops: gross.toString(),
  });
  for (const row of activity.cohorts) if (row.source !== "directory_probe") assert.equal(row.channels, 0);
  for (const id of [interrupted, signer.publicKeyHex, buyer.stellarAddress]) {
    assert.equal(JSON.stringify(activity).includes(id), false);
  }
});
