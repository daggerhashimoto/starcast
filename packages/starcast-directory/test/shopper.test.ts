/** One probe at a time: what it measures, what it locks, and how the money comes back. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { InMemoryLedger, type OfferingSpec, type Usage } from "@starcast/protocol";
import {
  type ProbeResult,
  SecretShopper,
  SellerBudgetError,
  type ShopperHooks,
  ShopperError,
  type ShopperOptions,
} from "../src/index.js";
import { RESERVE, ScriptedSeller, fundedShopper, manifest, offering, sleep } from "./support.js";

function setup(change: Partial<ShopperOptions> = {}, hooks?: ShopperHooks) {
  const funded = fundedShopper(50_000_000n, change);
  const shopper = new SecretShopper(funded.options, hooks);
  const seller = new ScriptedSeller(funded.ledger);
  const probe = async (extra: Partial<OfferingSpec> = {}, at = seller): Promise<ProbeResult> => {
    const spec = offering("model-a", 400, extra);
    const result = await shopper.probe(at.connection, manifest(at.signer, [spec]), spec);
    assert.ok(result !== "busy");
    return result;
  };
  return { ...funded, shopper, seller, probe };
}

/** Lets a seller's time to settle run out. */
async function reclaimAll(shopper: SecretShopper, ledger: InMemoryLedger): Promise<void> {
  await shopper.reclaim();
  ledger.sequence += 180;
  await shopper.reclaim();
}

// These tests measure real deadlines, including the gap between individual responses.
describe("the secret shopper", () => {
  test("each probe opens a channel of its own and closes it at the end", async () => {
    const { ledger, shopper, seller, probe, account } = setup();
    for (let i = 0; i < 2; i++) assert.equal((await probe()).failure, null);
    assert.equal(seller.steps.filter((step) => step === "open").length, 2);
    assert.equal(seller.steps.filter((step) => step === "close").length, 2);
    assert.equal(account().lockedStroops, 0n);
    assert.equal(shopper.openChannels, 0);
    const paid = ledger.payouts.get(seller.signer.stellarAddress)! + ledger.treasury;
    assert.ok(paid > 0n && account().availableStroops === 50_000_000n - paid, "the seller is paid for being tested");
  });

  test("a channel is closed after a failed test as well", async () => {
    const { shopper, seller, probe } = setup();
    seller.bills = (usage) => ({ ...usage, output_tokens: usage.output_tokens + 1_500 });
    assert.equal((await probe()).failure, "bad_receipt");
    assert.deepEqual([seller.steps.at(-1), shopper.openChannels], ["close", 0]);
  });

  // --- What is measured ------------------------------------------------------

  test("the wait for the head of a reply counts, but not the time to open the channel", async () => {
    const speed = async (headDelayMs: (nth: number) => number, extra: Partial<OfferingSpec> = {}) => {
      const { seller, probe } = setup({ maxTtftMs: 400 });
      seller.headDelayMs = headDelayMs;
      return probe(extra);
    };
    const opening = (nth: number) => (nth === 1 ? 600 : 0);
    const delayed = (nth: number) => (nth === 1 ? 0 : 600);
    const [slowToOpen, slowHead, slowToOpenNoTools, slowHeadNoTools] = await Promise.all([
      speed(opening),
      speed(delayed),
      speed(opening, { supports_tools: false }),
      speed(delayed, { supports_tools: false }),
    ]);
    for (const result of [slowToOpen, slowToOpenNoTools]) assert.equal(result.failure, null);
    for (const result of [slowHead, slowHeadNoTools]) {
      assert.equal(result.failure, "too_slow");
      assert.ok(result.ttftMs! >= 590, `${result.ttftMs} ms`);
    }
  });

  test("speed is that of the text a buyer can read, whatever was thought before", async () => {
    const { seller, probe } = setup({ minTokensPerSec: 400 });
    // Some 40 pieces of text in 400 ms or more, and a thousand tokens of reasoning on top.
    seller.pieceDelayMs = 10;
    seller.bills = (usage) => ({ ...usage, reasoning_tokens: 1_000 });
    const padded = await probe({ supports_reasoning: true });
    assert.equal(padded.failure, "too_slow");
    assert.ok(padded.tokensPerSec! < 110, `${padded.tokensPerSec} tokens per second`);

    const thinker = setup();
    thinker.seller.pieceDelayMs = 3;
    const quick = await thinker.probe();
    thinker.seller.reasoning = "Let me think.";
    thinker.seller.reasoningMs = 1_500;
    const slowStart = await thinker.probe();
    assert.equal(slowStart.failure, null);
    assert.ok(slowStart.tokensPerSec! > quick.tokensPerSec! / 4, "the time spent thinking is no part of it");
  });

  test("bills for input or reasoning that cannot be right are found", async () => {
    const billed = async (change: Partial<Usage>, extra: Partial<OfferingSpec> = {}, reasoning = "") => {
      const { seller, probe } = setup();
      seller.reasoning = reasoning;
      // The turn with the tool call is billed honestly.
      seller.bills = (usage) => (seller.requests.length === 1 ? usage : { ...usage, ...change });
      return (await probe(extra)).failure;
    };
    assert.equal(await billed({ input_tokens: 4_200 }), "bad_receipt", "for one line of text");
    assert.equal(await billed({ cache_read_tokens: 4_200 }), "bad_receipt", "cached input is input too");
    assert.equal(await billed({ input_tokens: 700 }), null, "a long chat template is no fraud");
    assert.equal(await billed({ reasoning_tokens: 500 }), "bad_receipt", "hidden and not declared");
    assert.equal(await billed({ reasoning_tokens: 500 }, { supports_reasoning: true }), null);
    assert.equal(await billed({ reasoning_tokens: 500 }, {}, "thinking ".repeat(60)), null, "the buyer saw it");
  });

  // --- One deadline ----------------------------------------------------------

  test("one deadline covers opening, replies, paying and closing", async () => {
    for (const [step, passes] of [["open", false], ["infer", false], ["voucher", false], ["close", true]] as const) {
      const { shopper, seller, probe } = setup({ timeoutMs: 300 });
      seller.hangsAt = step;
      const start = performance.now();
      const result = await probe();
      const took = performance.now() - start;
      assert.ok(took >= 280 && took < 1_500, `${step} took ${took} ms`);
      assert.equal(result.failure, passes ? null : "unreachable", step);
      assert.equal(result.timedOut ?? false, !passes, step);
      assert.equal(shopper.openChannels, 1, `${step}: the reserve is not forgotten`);
    }
  });

  test("a slow drip of text does not extend the deadline", async () => {
    const { seller, probe } = setup({ timeoutMs: 300 });
    seller.pieceDelayMs = 50;
    const start = performance.now();
    assert.equal((await probe()).timedOut, true);
    assert.ok(performance.now() - start < 1_500);
  });

  // --- Money -----------------------------------------------------------------

  test("a seller that opens channels and fails cannot drain the deposit, and the reserves come back", async () => {
    const { ledger, shopper, seller, probe, account } = setup({
      timeoutMs: 300,
      maxDailyStroopsPerSeller: 2n * RESERVE,
    });
    seller.hangsAt = "open";
    for (let i = 0; i < 2; i++) assert.equal((await probe()).failure, "unreachable");
    assert.equal(account().lockedStroops, 2n * RESERVE);
    await assert.rejects(probe(), SellerBudgetError);
    assert.equal(account().lockedStroops, 2n * RESERVE, "no more than its limit is ever locked");
    const other = new ScriptedSeller(ledger);
    assert.equal((await probe({}, other)).failure, null, "other sellers are tested as before");

    await shopper.reclaim();
    assert.equal(account().lockedStroops, 2n * RESERVE, "the seller has time to settle first");
    ledger.sequence += 179;
    await shopper.reclaim();
    assert.equal(shopper.openChannels, 2);
    ledger.sequence += 1;
    await shopper.reclaim();
    assert.deepEqual([shopper.openChannels, account().lockedStroops], [0, 0n]);
    seller.hangsAt = null;
    assert.equal((await probe()).failure, null, "nothing was paid, so its limit is free again");
  });

  test("a refused bill leaves the channel to the refund", async () => {
    const { ledger, shopper, seller, probe, account } = setup();
    seller.overchargeNusd = 1_000_000n;
    assert.equal((await probe()).failure, "bad_receipt");
    assert.ok(!seller.steps.includes("close"));
    assert.equal(shopper.openChannels, 1);
    await reclaimAll(shopper, ledger);
    assert.deepEqual([shopper.openChannels, account().availableStroops], [0, 50_000_000n]);
  });

  test("the ledger decides whether a channel is closed, not the seller", async () => {
    const { ledger, shopper, seller, probe, account } = setup();
    seller.liesAboutClosing = true;
    assert.equal((await probe()).failure, null);
    assert.deepEqual([shopper.openChannels, account().lockedStroops], [1, RESERVE]);
    await reclaimAll(shopper, ledger);
    assert.deepEqual([shopper.openChannels, account().lockedStroops], [0, 0n]);
  });

  test("a reserve that was never used is forgotten once nobody can open it", async () => {
    const { ledger, shopper, seller, probe } = setup({ timeoutMs: 100 });
    seller.hangsAt = "infer";
    await probe();
    await shopper.reclaim();
    assert.equal(shopper.openChannels, 1, "the seller could still open it");
    ledger.sequence += 60 + 13;
    await shopper.reclaim();
    assert.equal(shopper.openChannels, 0);
  });

  test("what was paid counts towards a limit until the day is over", async () => {
    const clock = { now: 20_000 * 86_400_000 };
    const { shopper, probe, options } = setup({ now: () => clock.now, maxDailyStroopsTotal: RESERVE });
    await probe();
    await assert.rejects(probe(), (err) => err instanceof ShopperError && /daily limit/.test(err.message));
    const restarted = new SecretShopper(options);
    restarted.restore(JSON.parse(JSON.stringify(shopper.state())));
    const spec = offering("model-a");
    const seller = new ScriptedSeller(new InMemoryLedger({ domain: options.ledger.domain }));
    const again = restarted.probe(seller.connection, manifest(seller.signer, [spec]), spec);
    await assert.rejects(again, ShopperError, "a restart does not clear it");
    clock.now += 86_400_000;
    assert.equal((await probe()).failure, null);
  });

  test("an account that did not approve the contract is the shopper's own trouble", async () => {
    const { ledger, identity, seller, probe } = setup();
    ledger.revokeModuleApproval(identity.stellarAddress);
    await assert.rejects(probe(), (err) => err instanceof ShopperError && /approved/.test(err.message));
    assert.deepEqual(seller.steps, []);
  });

  test("no reserve goes out before it is on record", async () => {
    const saved: number[] = [];
    let fails = true;
    const { shopper, seller, probe } = setup({}, {
      save: async () => {
        if (fails) throw new Error("disk full");
        await sleep(5);
        saved.push(seller.steps.length);
      },
      log: () => {},
    });
    await assert.rejects(probe(), (err) => err instanceof ShopperError && /disk full/.test(err.message));
    assert.deepEqual([seller.steps.length, shopper.openChannels], [0, 0]);
    fails = false;
    await probe();
    assert.equal(saved[0], 0, "written before the first request");
    assert.ok(saved[1]! > 0, "the first checked turn was recorded before the next attempt");
    assert.equal(saved.length, 3, "and once more when the channel is closed");
  });

  test("probes that run side by side do not promise the same money twice", async () => {
    const { ledger, options } = fundedShopper(RESERVE + 1n);
    const shopper = new SecretShopper(options);
    const spec = offering("model-a");
    const results = await Promise.allSettled(
      [new ScriptedSeller(ledger), new ScriptedSeller(ledger)].map((seller) =>
        shopper.probe(seller.connection, manifest(seller.signer, [spec]), spec),
      ),
    );
    const outcomes = results.map((r) => (r.status === "fulfilled" ? r.value : (r.reason as Error).name));
    assert.equal(outcomes.filter((outcome) => outcome === "ShopperError").length, 1);
    assert.equal(outcomes.filter((outcome) => typeof outcome === "object" && outcome.failure === null).length, 1);
  });
});

test("a failed checkpoint stops the next probe turn without losing the previous receipt", async () => {
  let writes = 0;
  const { shopper, seller, probe, account } = setup({}, {
    save: async () => { if (++writes === 2) throw new Error("disk full"); },
    log: () => {},
  });
  await assert.rejects(probe(), (err) => err instanceof ShopperError && /disk full/.test(err.message));
  assert.equal(seller.requests.length, 1);
  const [row] = shopper.probeExport("stellar-testnet").channels;
  assert.equal(row!.attempts, 1);
  assert.equal(row!.successful_requests, 1);
  assert.ok(BigInt(row!.owed_stroops!) > 0n);
  assert.equal(account().lockedStroops, 0n);
});

test("reasoning that was streamed may be billed as output, but is no part of the speed", async () => {
  // Some model servers count what they stream as reasoning, but do not say how much of it was.
  const thoughts = "thinking ".repeat(100);
  const billed = async (extraTokens: number, change: Partial<Usage> = {}, extra: Partial<OfferingSpec> = {}) => {
    const { seller, probe } = setup();
    seller.reasoning = thoughts;
    seller.bills = (usage) => ({ ...usage, output_tokens: usage.output_tokens + extraTokens, ...change });
    return (await probe(extra)).failure;
  };
  assert.equal(await billed(800), null);
  for (const supports_reasoning of [true, false]) assert.equal(await billed(800, {}, { supports_reasoning }), null);
  assert.equal(await billed(1_600), "bad_receipt", "more than both together can hold");
  assert.equal(await billed(800, { reasoning_tokens: 100 }), "bad_receipt", "a seller that tells them apart");

  const { seller, probe } = setup();
  seller.reasoning = thoughts;
  seller.pieceDelayMs = 10;
  // As many characters per token as in the answer: some 40 tokens in 400 ms can be read.
  seller.bills = (usage) => ({ ...usage, output_tokens: usage.output_tokens + 180 });
  const { failure, tokensPerSec } = await probe();
  assert.equal(failure, null);
  assert.ok(tokensPerSec! > 20 && tokensPerSec! < 200, `${tokensPerSec} tokens per second`);
});
