/** Buyers who leave a reply before it ends: it is billed all the same, or they have to wait. */

import assert from "node:assert/strict";
import { type TestContext, describe, test } from "node:test";
import { type BuyerChannel, HttpSellerTransport, type SellerResponseError } from "@starcast/protocol";
import type { SellerPolicy } from "../src/index.js";
import { ask, fundedBuyer, offering, openBuyerChannel, readAll, startMarket, waitFor } from "./support.js";

const { pricing_nusd: pricing } = offering;

async function setup(t: TestContext, policy: Partial<SellerPolicy> = {}) {
  const market = await startMarket(t, { node: { endpoint: { mode: "direct" }, policy } });
  const { ledger, node, connection, clock, logs } = market;
  const buyer = fundedBuyer(ledger);
  const open = (signer = buyer) =>
    openBuyerChannel(ledger, signer, node.sellerId, node.sellerAddress, { now: () => clock.now });
  /** Reads two pieces of the reply and is gone. */
  const leave = async (channel: BuyerChannel, text = "Hi") => {
    const leaving = new AbortController();
    const events = await channel.infer(connection, ask(text), pricing, leaving.signal);
    await assert.rejects(async () => {
      let pieces = 0;
      for await (const event of events) if (event.type === "delta" && ++pieces === 2) leaving.abort();
    });
  };
  const uncounted = () => logs.filter((line) => line.includes("reported no token counts")).length;
  /** Leaves `times` replies that the model server never counts, one after another. */
  const leaveUncounted = async (channel: BuyerChannel, times: number) => {
    market.model.behaviour = "hangs_uncounted";
    for (let i = 0; i < times; i++) {
      const before = uncounted();
      await leave(channel);
      await waitFor(() => uncounted() > before, "the turn has ended");
    }
    market.model.behaviour = "good";
  };
  const isRefused = (sent: Promise<unknown>) =>
    assert.rejects(sent, (err: SellerResponseError) => {
      assert.deepEqual([err.status, err.code, err.retryable], [429, "too_many_cancellations", true]);
      return true;
    });
  return { ...market, buyer, open, leave, leaveUncounted, isRefused };
}

describe("a buyer who leaves", { concurrency: true }, () => {
  test("pays once the model server has counted the reply", async (t) => {
    const { model, open, leave, connection, clock, node } = await setup(t);
    const channel = open();
    model.behaviour = "counts_late";
    model.pieceDelayMs = 30;
    await leave(channel, "one two three four five");
    assert.equal(channel.cumulativeNusd, 0n);
    await waitFor(async () => {
      const health = await (await fetch(`${node.publicUrl}/v1/health`)).json();
      return (health as { turns_in_flight: number }).turns_in_flight === 0;
    }, "the reply is complete");
    // After the grace period the next request is refused until the reply is paid, which `infer` does.
    clock.now += 11_000;
    model.behaviour = "good";
    const { receipt } = await readAll(await channel.infer(connection, ask("Again"), pricing));
    const abandoned = 5n * 100n + 7n * 400n;
    assert.equal(channel.cumulativeNusd, abandoned + 100n + 3n * 400n);
    assert.equal(receipt!.seq, "2");
    assert.equal(model.aborted, 0, "the model could finish");
  });

  test("does not keep the model server busy if everything is counted already", async (t) => {
    const { model, open, leave } = await setup(t, { cancelDrainTimeoutMs: 60_000 });
    model.behaviour = "hangs";
    await leave(open());
    await waitFor(() => model.aborted === 1, "the model stops working");
  });

  test("does not keep it busy for longer than the time set for that", async (t) => {
    const { model, open, leave } = await setup(t, { cancelDrainTimeoutMs: 300 });
    model.behaviour = "hangs_uncounted";
    const startedAt = performance.now();
    await leave(open());
    await waitFor(() => model.aborted === 1, "the model stops working");
    const took = performance.now() - startedAt;
    assert.ok(took >= 290 && took < 2_000, `${took} ms`);
  });

  test("does not hold up a node that stops", async (t) => {
    const { model, open, leave, node } = await setup(t, { cancelDrainTimeoutMs: 60_000 });
    model.behaviour = "hangs_uncounted";
    await leave(open());
    const startedAt = performance.now();
    await node.stop({ settle: false, drainMs: 50 });
    assert.ok(performance.now() - startedAt < 3_000);
    assert.equal(model.aborted, 1);
  });

  test("has to wait after too many replies that nobody could bill", async (t) => {
    const { open, leaveUncounted, isRefused, connection, clock, ledger, node, model } = await setup(t, {
      cancelDrainTimeoutMs: 20,
      maxUncountedTurns: 3,
    });
    const channel = open();
    await leaveUncounted(channel, 2);
    await readAll(await channel.infer(connection, ask("This one is paid"), pricing));
    await leaveUncounted(channel, 3);
    const served = model.requests.length;
    await isRefused(channel.infer(connection, ask("Hi"), pricing));
    const fresh = open();
    await isRefused(fresh.infer(connection, ask("A new channel does not help"), pricing));
    assert.equal(ledger.getChannel(fresh.channelIdHex), null);
    assert.equal(model.requests.length, served);
    const reply = await new HttpSellerTransport(`${node.publicUrl}/v1`).request(
      "infer",
      open().prepareInfer(ask("Hi"), pricing),
    );
    assert.equal(reply.headers["retry-after"], "600");

    const somebodyElse = open(fundedBuyer(ledger));
    await readAll(await somebodyElse.infer(connection, ask("Hi"), pricing));
    clock.now += 10 * 60_000;
    await readAll(await channel.infer(connection, ask("I am back"), pricing));
  });
});
