/** The directory's side of probing: whose turn it is, what stays listed, and what a restart keeps. */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, describe, test } from "node:test";
import type { OfferingSpec } from "@starcast/protocol";
import { type DirectoryOptions, DirectoryServer, type ShopperOptions } from "../src/index.js";
import { RESERVE, ScriptedSeller, direct, fundedShopper, manifest, offering, startDirectory } from "./support.js";

async function startProbing(
  t: TestContext,
  shopper: Partial<ShopperOptions> = {},
  options: Partial<DirectoryOptions> = {},
) {
  const funded = fundedShopper(50_000_000n, shopper);
  const clock = { now: Date.now() };
  const logs: string[] = [];
  const server = await startDirectory(t, {
    allowUnprobed: false,
    probeTickMs: 0,
    reclaimTickMs: 0,
    shopper: funded.options,
    now: () => clock.now,
    log: (line) => void logs.push(line),
    ...options,
  });
  const publish = async (seller: ScriptedSeller, offerings: OfferingSpec[], port: number) => {
    const issued = { issued_at_unix: Math.floor(clock.now / 1000), ttl_sec: 900 };
    const signed = manifest(seller.signer, offerings, { ...direct(port), ...issued });
    const reply = await server.post("/v1/manifests", signed);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply.body.offerings as { service_id: string; status: string }[];
  };
  const listed = async () =>
    ((await server.get("/v1/offerings")).offerings as { seller_id: string }[]).map((o) => o.seller_id);
  return { ...funded, ...server, clock, logs, publish, listed };
}

async function stateFolder(t: TestContext): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "starcast-directory-"));
  t.after(() => rm(folder, { recursive: true }));
  return folder;
}

// Each scenario runs real sellers on the same event loop. Preserve parallel probes within
// a scenario, without spending its response deadline on unrelated fixtures.
describe("probing", () => {
  test("four hanging sellers with many offerings do not keep a fifth from being listed", async (t) => {
    const { directory, ledger, clock, publish, listed } = await startProbing(t, { timeoutMs: 600 });
    const hanging = [0, 1, 2, 3].map(() => new ScriptedSeller(ledger));
    for (const seller of hanging) {
      seller.hangsAt = "infer";
      const offerings = Array.from({ length: 12 }, (_, i) => offering(`model-${i}`));
      await publish(seller, offerings, await seller.listen(t));
    }
    // They take every place there is, and have been waiting for longer than the fifth.
    const first = directory.runDueProbes();
    clock.now += 1_000;
    const good = new ScriptedSeller(ledger);
    await publish(good, [offering("model-0")], await good.listen(t));
    await first;
    assert.deepEqual(hanging.map((seller) => seller.steps.length), [1, 1, 1, 1]);

    await directory.runDueProbes();
    assert.deepEqual(await listed(), [good.id]);
    assert.deepEqual(hanging.map((seller) => seller.steps.length), [1, 1, 1, 1], "all their offerings rest");

    // Each time they hang, they rest for longer.
    const { retryMs } = directory.quality.policy;
    clock.now += retryMs + 1;
    await directory.runDueProbes();
    clock.now += retryMs + 1;
    await directory.runDueProbes();
    assert.deepEqual(hanging.map((seller) => seller.steps.length), [2, 2, 2, 2]);
  });

  test("the seller that has waited longest is probed first, whichever was published first", async (t) => {
    const { directory, ledger, clock, publish } = await startProbing(t);
    const sellers = Array.from({ length: 6 }, () => new ScriptedSeller(ledger));
    // Due from last to first, a second apart, but published from first to last.
    for (const seller of [...sellers].reverse()) {
      directory.quality.dueAt(seller.id, "model-a");
      clock.now += 1_000;
    }
    for (const seller of sellers) await publish(seller, [offering("model-a")], await seller.listen(t));
    const probed = () => sellers.map((seller) => seller.steps.length > 0);
    await directory.runDueProbes();
    assert.deepEqual(probed(), [false, false, true, true, true, true]);
    await directory.runDueProbes();
    assert.deepEqual(probed(), [true, true, true, true, true, true]);
  });

  test("an offering that becomes too dear to test leaves the list, and returns when it is cheap again", async (t) => {
    const { directory, ledger, clock, publish, listed, logs } = await startProbing(t);
    const seller = new ScriptedSeller(ledger);
    const port = await seller.listen(t);
    await publish(seller, [offering("model-a")], port);
    await directory.runDueProbes();
    assert.deepEqual(await listed(), [seller.id]);

    clock.now += 60_000;
    const [dear] = await publish(seller, [offering("model-a", 400_000)], port);
    assert.equal(dear!.status, "pending");
    assert.deepEqual(await listed(), []);
    const { status, score, ttftMs } = directory.quality.get(seller.id, "model-a");
    assert.deepEqual({ status, score, ttftMs }, { status: "pending", score: null, ttftMs: null });
    const before = seller.steps.length;
    await directory.runDueProbes();
    assert.equal(seller.steps.length, before, "it is not even tried");
    assert.equal(logs.filter((line) => line.includes("costs too much to test")).length, 1);

    clock.now += 1_000;
    await publish(seller, [offering("model-a")], port);
    await directory.runDueProbes();
    assert.deepEqual(await listed(), [seller.id]);
  });

  test("a suspended offering does not get out of its suspension by a dear price", async (t) => {
    const { directory, ledger, clock, publish } = await startProbing(t);
    const seller = new ScriptedSeller(ledger);
    const port = await seller.listen(t);
    const failure = { score: 0, failure: "wrong_answer", ttftMs: null, tokensPerSec: null } as const;
    for (let i = 0; i < 3; i++) directory.quality.record(seller.id, "model-a", failure);
    assert.equal((await publish(seller, [offering("model-a", 400_000)], port))[0]!.status, "suspended");
    clock.now += directory.quality.policy.cooldownMs;
    await publish(seller, [offering("model-a")], port);
    await directory.runDueProbes();
    assert.equal(directory.quality.get(seller.id, "model-a").status, "suspended", "one pass is not enough");
  });

  test("a seller at its limit is not probed, and its old score runs out", async (t) => {
    const { directory, ledger, clock, publish, listed } = await startProbing(t, {
      maxDailyStroopsPerSeller: RESERVE,
    });
    // The limit is one of a UTC day, and what follows takes more than two hours.
    const dayMs = 24 * 60 * 60_000;
    clock.now = Math.ceil(clock.now / dayMs) * dayMs;
    const seller = new ScriptedSeller(ledger);
    const port = await seller.listen(t);
    await publish(seller, [offering("model-a")], port);
    await directory.runDueProbes();
    assert.deepEqual(await listed(), [seller.id]);
    // What the first probe cost leaves no room for another reserve.
    for (let minutes = 0; minutes <= 130; minutes += 13) {
      clock.now += 13 * 60_000;
      await publish(seller, [offering("model-a")], port);
      await directory.runDueProbes();
    }
    assert.equal(seller.steps.filter((step) => step === "open").length, 1);
    assert.deepEqual(await listed(), []);
    assert.equal(directory.quality.get(seller.id, "model-a").lastFailure, null);
  });

  test("a restart keeps who is listed, who is suspended and which reserves are still locked", async (t) => {
    const folder = await stateFolder(t);
    const stateFile = join(folder, "state.json");
    const { directory, options, ledger, clock, publish, account } = await startProbing(t, {}, { stateFile });
    const [good, bad, lying] = [0, 1, 2].map(() => new ScriptedSeller(ledger)) as [
      ScriptedSeller,
      ScriptedSeller,
      ScriptedSeller,
    ];
    bad.bills = (usage) => ({ ...usage, input_tokens: 4_200 });
    lying.liesAboutClosing = true;
    const ports = new Map<ScriptedSeller, number>();
    for (const seller of [good, bad, lying]) ports.set(seller, await seller.listen(t));
    const publishAll = async () => {
      for (const [seller, port] of ports) await publish(seller, [offering("model-a")], port);
    };
    for (let i = 0; i < 3; i++) {
      await publishAll();
      await directory.runDueProbes();
      clock.now += directory.quality.policy.retryMs + 1;
    }
    const before = [good, bad].map((seller) => directory.quality.get(seller.id, "model-a"));
    assert.deepEqual(before.map(({ status }) => status), ["listed", "suspended"]);
    assert.equal(account().lockedStroops, RESERVE);
    // No `close`: the file has to be right at any moment.
    assert.deepEqual((await readdir(folder)).sort(), ["state.json", "state.json.writer"]);
    assert.equal((await stat(stateFile)).mode & 0o777, 0o600);
    assert.ok(!(await readFile(stateFile, "utf8")).includes("sig"), "no signed reserves in it");

    // Simulate an isolated crash restore without asking the first writer to flush.
    const restored = join(folder, "restored.json");
    await writeFile(restored, await readFile(stateFile), { mode: 0o600 });
    const again = new DirectoryServer({
      chain: "stellar-testnet",
      shopper: options,
      stateFile: restored,
      now: () => clock.now,
    });
    assert.deepEqual([good, bad].map((seller) => again.quality.get(seller.id, "model-a")), before);
    assert.equal(again.quality.isDue(good.id, "model-a"), false, "nor is everybody probed at once");
    await again.reclaimChannels();
    ledger.sequence += 180;
    await again.reclaimChannels();
    assert.equal(account().lockedStroops, 0n);
    await again.close();
  });

  test("telemetry says what the shopper found, also after an update from a version without it", async (t) => {
    const stateFile = join(await stateFolder(t), "state.json");
    const { directory, ledger, clock, publish, get, listed } = await startProbing(t, {}, { stateFile });
    const [good, forging] = [new ScriptedSeller(ledger), new ScriptedSeller(ledger)];
    forging.bills = (usage) => ({ ...usage, input_tokens: 4_200 });
    const ports = await Promise.all([good.listen(t), forging.listen(t)]);
    for (let i = 0; i < 3; i++) {
      await publish(good, [offering("model-a")], ports[0]!);
      await publish(forging, [offering("model-a")], ports[1]!);
      await directory.runDueProbes();
      clock.now += directory.quality.policy.cooldownMs;
    }
    assert.deepEqual(await listed(), [good.id]);
    const before = await get("/v1/telemetry/quality");
    assert.equal(before.probing, true);
    const of = (seller: ScriptedSeller, rows: any[]) => rows.find((row) => row.seller_id === seller.id);
    assert.equal(of(good, before.offerings).pass_rate, 1);
    const { status, probes_total, pass_rate, uptime_ratio, fingerprint_failed, last_failure } = of(
      forging,
      before.offerings,
    );
    assert.deepEqual(
      { status, probes_total, pass_rate, uptime_ratio, fingerprint_failed, last_failure },
      {
        status: "suspended",
        probes_total: 3,
        pass_rate: 0,
        uptime_ratio: 1,
        fingerprint_failed: true,
        last_failure: "bad_receipt",
      },
    );

    await directory.close();
    const restart = async () => {
      const again = await startDirectory(t, { allowUnprobed: false, stateFile, now: () => clock.now });
      const rows = (await again.get("/v1/telemetry/quality")).offerings;
      await again.directory.close();
      return rows;
    };
    assert.deepEqual(await restart(), before.offerings);
    // The file as the version before this one wrote it.
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    for (const track of state.quality) {
      delete track.outcomes;
      delete track.verificationTier;
    }
    await writeFile(stateFile, JSON.stringify(state));
    assert.deepEqual(await restart(), before.offerings);
  });

  test("a run without a shopper does not forget locked reserves", async (t) => {
    const stateFile = join(await stateFolder(t), "state.json");
    const { directory, options, ledger, publish } = await startProbing(t, {}, { stateFile });
    const seller = new ScriptedSeller(ledger);
    seller.liesAboutClosing = true;
    await publish(seller, [offering("model-a")], await seller.listen(t));
    await directory.runDueProbes();

    await directory.close();
    const plain = new DirectoryServer({ chain: "stellar-testnet", stateFile });
    await plain.listen();
    await plain.close();
    const again = new DirectoryServer({ chain: "stellar-testnet", stateFile, shopper: options });
    await again.reclaimChannels();
    assert.equal(ledger.getBuyer(options.identities[0]!.stellarAddress)!.lockedStroops, RESERVE);
    ledger.sequence += 180;
    await again.reclaimChannels();
    assert.equal(ledger.getBuyer(options.identities[0]!.stellarAddress)!.lockedStroops, 0n);
    await again.close();
  });

  test("a damaged state file stops the start instead of being replaced", async (t) => {
    const folder = await stateFolder(t);
    const stateFile = join(folder, "state.json");
    const { options } = fundedShopper();
    const start = () => new DirectoryServer({ chain: "stellar-testnet", stateFile, shopper: options });
    for (const text of ['{"version":1,"qual', '{"version":2}', '{"version":1,"quality":[{"key":"a"}]}']) {
      await writeFile(stateFile, text);
      assert.throws(start, /state\.json (is damaged|cannot be used)/, text);
      assert.equal(await readFile(stateFile, "utf8"), text);
    }
    const missing = join(folder, "missing", "state.json");
    const nowhere = new DirectoryServer({ chain: "stellar-testnet", stateFile: missing });
    await assert.rejects(nowhere.listen(), "a path that cannot be written is noticed at once");
  });
});

// One at a time and after the others, whose sellers have to answer within milliseconds.
describe("probing for hours", () => {
  /** Ten minutes go by between two rounds, as when every probe is slow. */
  const ROUND_MS = 10 * 60_000;

  test("sellers take turns, however many offerings each of them has", async (t) => {
    const { directory, ledger, clock, publish, listed } = await startProbing(t);
    const good = new ScriptedSeller(ledger);
    const many = Array.from({ length: 16 }, (_, i) => offering(`model-${i}`));
    const sellers: [ScriptedSeller, OfferingSpec[], number][] = [[good, [offering("model-0")], await good.listen(t)]];
    for (let i = 0; i < 4; i++) {
      const large = new ScriptedSeller(ledger);
      sellers.push([large, many, await large.listen(t)]);
    }
    // One round more than a pass is good for.
    const rounds = 14;
    for (let round = 0; round < rounds; round++) {
      for (const seller of sellers) await publish(...seller);
      await directory.runDueProbes();
      assert.ok((await listed()).includes(good.id), `still listed in round ${round}`);
      clock.now += ROUND_MS;
    }
    const probes = sellers.map(([seller]) => seller.steps.filter((step) => step === "open").length);
    assert.ok(probes[0]! >= 4, `probed as soon as it was due, ${probes[0]} times in all`);
    // One of the others has to wait whenever it is the small seller's turn, but only for that round.
    assert.ok(probes.slice(1).every((count) => count >= rounds - probes[0]!), `the others keep theirs: ${probes}`);
  });

  test("new sellers cannot push a listed one off the list, nor keep it from being tested again", async (t) => {
    const { directory, ledger, clock, publish, listed } = await startProbing(t);
    const known = [new ScriptedSeller(ledger), new ScriptedSeller(ledger)];
    const ports = await Promise.all(known.map((seller) => seller.listen(t)));
    let served = 0;
    for (let round = 0; round <= 13; round++) {
      for (const [i, seller] of known.entries()) await publish(seller, [offering("model-a")], ports[i]!);
      // Each round brings as many new sellers as there are places, and they have never been probed.
      const strangers = round === 0 ? [] : Array.from({ length: 4 }, () => new ScriptedSeller(ledger));
      for (const seller of strangers) await publish(seller, [offering("model-a")], await seller.listen(t));
      await directory.runDueProbes();
      served = Math.max(served, ...(round < 9 ? [0] : [strangers.filter(({ steps }) => steps.length > 0).length]));
      const online = await listed();
      assert.ok(known.every(({ id }) => online.includes(id)), `both still listed in round ${round}`);
      clock.now += ROUND_MS;
    }
    assert.ok(served >= 3, "only one place is kept for them");
  });

  test("made-up offerings leave nothing in the state file", async (t) => {
    const stateFile = join(await stateFolder(t), "state.json");
    const { directory, ledger, clock, publish } = await startProbing(t, {}, { stateFile });
    const seller = new ScriptedSeller(ledger);
    const port = await seller.listen(t);
    for (let tick = 0; tick < 5; tick++) {
      const names = Array.from({ length: 64 }, (_, i) => offering(`org/model-${tick}-${i}`));
      await publish(seller, names, port);
      await directory.runDueProbes();
      clock.now += 5_000;
    }
    assert.equal(JSON.parse(await readFile(stateFile, "utf8")).quality.length, 5, "one for each probe");
  });
});
