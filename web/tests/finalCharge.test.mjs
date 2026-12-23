import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { USAGE_RATES } from "./gateway.mjs";
import { VAULT_CONTRACT } from "./vault.mjs";
import { approve, button, capture, dialog, fits, received, server, visit } from "./helpers.mjs";

const message = (page) => page.getByRole("textbox", { name: /^Message / });
const USAGE = {
  input_tokens: 200,
  cache_read_tokens: 40,
  cache_write_tokens: 0,
  hidden_thinking_tokens: 500,
};
// "Test answer" is 2 units of 2500. The usage costs 1,357,000, so 541 more units are due.
const STREAMED = 5_000;
const FULL = 1_357_500;
const NO_TEXT = 1_352_500; // The same usage when nothing of the reply arrived.

/** The app on the fixture's relay, paying from a vault or, with `vault: false`, from a channel. */
async function openRelay(
  t,
  {
    vault = true,
    mode = "optional",
    rates = USAGE_RATES,
    cheat,
    usage = USAGE,
    relay = true,
    width,
    height,
    clock,
    set,
  } = {},
) {
  const page = await visit(t, width, height, async (context) => {
    if (clock) await context.clock.install();
    server.state.vault.enabled = vault;
    server.state.bedrockUnilateralV2 = true;
    server.state.finalCharge = mode;
    server.state.cheat = cheat;
    server.state.usage = { ...usage };
    if (rates) server.state.bedrockModels[0].usage_rates = rates;
    set?.(server.state);
    await context.addInitScript(
      ([key, value]) => {
        if (!localStorage.getItem(key)) localStorage.setItem(key, value);
      },
      [
        "bitsoroban_contract_config_v6",
        JSON.stringify({
          opmlWorkerUrl: server.origin,
          ...(vault ? { mppVaultId: VAULT_CONTRACT, vaultCoordinatorUrl: server.origin } : {}),
          modelEndpoints: { 4: `${server.origin}/bedrock` },
        }),
      ],
    );
    return "";
  });
  if (relay) await pickRelay(page);
  return page;
}

async function pickRelay(page) {
  await page.locator(".sc-model-trigger").click();
  const menu = page.getByRole("menu", { name: "Choose model" });
  await menu.getByRole("menuitemradio", { name: /Sonnet|Slot #4/i }).click();
  await menu.waitFor({ state: "hidden" });
  await page.getByTitle(/0\.00025 USDC \/ token/).waitFor();
}

async function ask(page, text) {
  await message(page).fill(text);
  await message(page).press("Enter");
}
/** The first message, which funds the vault or opens the channel. */
async function start(page, text = "Hello", { vault = true } = {}) {
  await ask(page, text);
  if (vault) await button(dialog(page), "Fund 5 USDC & send").click();
  else await approve(page);
}
async function until(check, what) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail(`Timed out waiting for ${what}`);
}
const settled = (count) => until(() => server.state.settled.length >= count, "a final voucher");
const outcomes = () => server.state.settled.map(({ total, amount }) => ({ total, amount }));
const signed = (vault) =>
  (vault ? server.state.vault.vouchers : server.state.vouchers).map(
    (v) => v.cumulative_amount_stroops,
  );
const sum = (amounts) => amounts.reduce((total, amount) => total + amount, 0);
const receipt = (page, turn = 1) => page.locator(".sc-receipt").nth(turn - 1);
const bill = (page) => dialog(page).getByRole("region", { name: "Cost breakdown" });

test("the charge math passes every shared vector", async () => {
  const lib = await server.loadModule("/src/lib/finalCharge.ts");
  const { cases } = JSON.parse(
    await readFile(new URL("../../ml/testdata/final-charge-vectors.json", import.meta.url), "utf8"),
  );
  assert.ok(cases.length >= 9);
  for (const c of cases) {
    const price = BigInt(c.price_per_token_stroops);
    const rates = lib.parseUsageRates(c.usage_rates);
    assert.ok(rates, c.name);
    const own = lib.finalChargeFor({
      rates,
      price,
      usage: { ...c.usage, output_tokens: c.reported_output_tokens },
      maxNewTokens: c.max_new_tokens,
      streamedUnits: c.streamed_units,
      remainingUnits:
        c.remaining_units_after_stream === null
          ? undefined
          : BigInt(c.remaining_units_after_stream),
    });
    assert.deepEqual(
      {
        long_prompt_applied: own.longPrompt,
        cost_stroops: Number(own.cost),
        units: Number(own.units),
        amount_stroops: Number(own.amount),
      },
      (({ units_before_cap: _, ...expected }) => expected)(c.expect),
      c.name,
    );
  }
});

test("rates must be complete and in proportion, and every claim in a charge is checked", async () => {
  const lib = await server.loadModule("/src/lib/finalCharge.ts");
  const long = { over_tokens: 1000, ...USAGE_RATES, long_prompt: undefined };
  delete long.long_prompt;
  const bad = [
    undefined,
    null,
    [],
    { ...USAGE_RATES, input_stroops_per_1m: -1 },
    { ...USAGE_RATES, input_stroops_per_1m: 1.5 },
    { ...USAGE_RATES, input_stroops_per_1m: "500000000" },
    { ...USAGE_RATES, output_stroops_per_1m: 2 ** 53 },
    (({ long_prompt: _, ...rest }) => rest)(USAGE_RATES),
    { ...USAGE_RATES, long_prompt: {} },
    { ...USAGE_RATES, long_prompt: (({ over_tokens: _, ...rest }) => rest)(long) },
  ];
  for (const rates of bad)
    assert.equal(lib.parseUsageRates(rates), undefined, JSON.stringify(rates));
  assert.ok(lib.parseUsageRates({ ...USAGE_RATES, long_prompt: long }));

  const fit = (change, price = 2500n) =>
    lib.ratesInProportion({ ...USAGE_RATES, ...change }, price);
  assert.equal(fit({}), true);
  assert.equal(fit({ output_stroops_per_1m: 2_500_000_001 }), false);
  assert.equal(fit({ cache_write_stroops_per_1m: 2_500_000_001 }), false);
  assert.equal(fit({ long_prompt: { ...long, output_stroops_per_1m: 25_000_000_000 } }), true);
  assert.equal(fit({ long_prompt: { ...long, output_stroops_per_1m: 25_000_000_001 } }), false);
  assert.equal(fit({ long_prompt: { ...long, input_stroops_per_1m: 2_600_000_000 } }), false);

  // 500 bytes sent: the reply was 2 units, so 1 unit at 2500 covers 13 units of input.
  const own = {
    relay: true,
    rates: USAGE_RATES,
    price: 2500n,
    bytes: 500,
    maxNewTokens: 100,
    streamed: 2,
    priorAmount: 10_000n,
    priorTokens: 4,
    limit: 100_000_000n,
  };
  const charged = (usage, units, change = {}, totals = {}) => {
    const cost = usage.input_tokens * 500 + usage.output_tokens * 2500;
    const amount = units * 2500;
    return {
      turn_amount_stroops: 5_000 + amount,
      cumulative_amount_stroops: 15_000 + amount,
      channel_cumulative_amount_stroops: 15_000 + amount,
      channel_cumulative_tokens: 6 + units,
      tokens_streamed: 6 + units,
      ...totals,
      final_charge: {
        units,
        amount_stroops: amount,
        cost_stroops: cost,
        streamed_cumulative_tokens: 6,
        streamed_cumulative_amount_stroops: 15_000,
        usage: { cache_read_tokens: 0, cache_write_tokens: 0, hidden_thinking_tokens: 0, ...usage },
        usage_rates: { ...USAGE_RATES },
        long_prompt_applied: false,
        ...change,
      },
    };
  };
  const usage = { input_tokens: 1524, output_tokens: 2 };
  // 1524 * 500 + 2 * 2500 = 767,000, less 5,000 streamed: 305 units.
  assert.deepEqual(lib.judgeFinalCharge(charged(usage, 305), own), { pay: true, units: 305 });
  assert.deepEqual(lib.judgeFinalCharge(charged(usage, 300), own), { pay: true, units: 300 });
  // A buyer who left early owes the same, and gets the same checks.
  const stopped = (units) => ({ ...charged(usage, units), stopped: true });
  assert.deepEqual(lib.judgeFinalCharge(stopped(305), own), { pay: true, units: 305 });
  assert.equal(lib.judgeFinalCharge(stopped(306), own).pay, false);
  const refused = (receipt, change = {}) => {
    const verdict = lib.judgeFinalCharge(receipt, { ...own, ...change });
    assert.equal(verdict.pay, false, JSON.stringify(receipt));
    return verdict.reason;
  };
  assert.match(refused(charged(usage, 306)), /more than the reply cost/);
  assert.match(refused(charged({ ...usage, input_tokens: 1525 }, 305)), /more input/);
  assert.match(refused(charged({ ...usage, output_tokens: 101 }, 305)), /longer reply/);
  assert.match(refused(charged({ ...usage, hidden_thinking_tokens: 3 }, 305)), /longer reply/);
  assert.match(refused(charged(usage, 305, { cost_stroops: 767_001 })), /own calculation/);
  assert.match(refused(charged(usage, 305, { long_prompt_applied: true })), /own calculation/);
  assert.match(refused(charged(usage, 305, { amount_stroops: 762_501 })), /more than the reply/);
  assert.match(refused(charged(usage, 305, { units: 305.5 })), /incomplete/);
  assert.match(refused(charged(usage, 305, { usage: null })), /incomplete/);
  for (const key of [
    "turn_amount_stroops",
    "cumulative_amount_stroops",
    "channel_cumulative_amount_stroops",
    "channel_cumulative_tokens",
    "tokens_streamed",
  ]) {
    assert.match(refused(charged(usage, 305, {}, { [key]: 9_999_999 })), /totals/, key);
    assert.match(refused(charged(usage, 305, {}, { [key]: "x" })), /totals/, key);
  }
  assert.match(refused(charged(usage, 305), { relay: false }), /verified/);
  assert.match(refused(charged(usage, 305), { rates: undefined }), /never agreed/);
  // Only what the lease or deposit still covers is payable.
  assert.deepEqual(lib.judgeFinalCharge(charged(usage, 10), { ...own, limit: 40_000n }), {
    pay: true,
    units: 10,
  });
  assert.match(refused(charged(usage, 11), { limit: 40_000n }), /more than the reply/);

  const lines = lib.chargeLines({
    ...charged(usage, 305).final_charge,
    usage: { ...charged(usage, 305).final_charge.usage, cache_write_tokens: 3 },
    usage_rates: { ...USAGE_RATES, cache_write_stroops_per_1m: 625_000_001 },
  });
  assert.deepEqual(
    lines.map((l) => [l.label.split(" (")[0], l.tokens, Number(l.amount), l.rounded]),
    [
      ["Visible output", 2, 5_000, false],
      ["Hidden thinking", 0, 0, false],
      ["Input", 1524, 762_000, false],
      ["Cached input", 0, 0, false],
      ["Cache storage", 3, 1_875, true],
    ],
  );
});

test("no charge the app accepts costs more than the maximum it showed", async () => {
  const lib = await server.loadModule("/src/lib/finalCharge.ts");
  const long = { over_tokens: 1500, ...USAGE_RATES, long_prompt: undefined };
  delete long.long_prompt;
  for (const key of Object.keys(USAGE_RATES).filter((k) => k !== "long_prompt")) long[key] *= 2;
  const price = 2500n;
  for (const rates of [USAGE_RATES, { ...USAGE_RATES, long_prompt: long }])
    for (const bytes of [10, 500, 3000])
      for (const kind of ["input_tokens", "cache_read_tokens", "cache_write_tokens"])
        for (const streamed of [0, 2, 100]) {
          // Every check at its limit: as much input as the app allows, and a full-length reply.
          const usage = {
            input_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            output_tokens: 100,
            hidden_thinking_tokens: 0,
            [kind]: bytes + 1024,
          };
          const { units } = lib.finalChargeFor({
            rates,
            price,
            usage,
            maxNewTokens: 100,
            streamedUnits: streamed,
          });
          const paid = (BigInt(streamed) + units) * price;
          const most = lib.mostFor(rates, bytes, 100n, price);
          assert.ok(paid <= most, `${paid} is over ${most} (${kind}, ${bytes}, ${streamed})`);
        }
});

test("prices and maximums count the input a relay charges for", async (t) => {
  const page = await openRelay(t);
  await message(page).fill("Hello");
  const before = await page.locator(".is-cost b").innerText();
  await message(page).press("Enter");
  await dialog(page).getByText("$50.00 / 1M tokens").first().waitFor();
  await dialog(page).getByText(/, \$62\.50 if cached for later/).waitFor();
  const shown = await dialog(page).getByText("This reply costs at most").locator("..").innerText();
  // The line under the message box and the review promise the same maximum.
  assert.equal(before, shown.match(/[\d.]+ USDC/)[0]);
  const maximum = Math.round(Number(shown.match(/([\d.]+) USDC/)[1]) * 1e7);
  await button(dialog(page), "Fund 5 USDC & send").click();
  await received(page);
  await settled(1);
  const { messages } = server.state.streams[0];
  const tokens = Buffer.byteLength(JSON.stringify(messages)) + 1024;
  // The reply limit in Settings. The lease then covered a little less.
  const cost = tokens * 625 + 2048 * 2500;
  assert.equal(maximum, Math.ceil(cost / 2500) * 2500);

  await page.getByRole("button", { name: "Regenerate" }).first().click();
  const extra = dialog(page).getByText("Maximum extra cost").locator("..");
  assert.ok(Number((await extra.innerText()).match(/([\d.]+) USDC/)[1]) * 1e7 > 2048 * 2500);
});

for (const [mode, vault, prices, says] of [
  ["optional", true, ["$50.00", "$250.00", "$5.00"], /Input, at \$50\.00 \/ 1M tokens/],
  ["optional", false, ["$50.00", "$250.00", "$5.00"], /Input, at \$50\.00 \/ 1M tokens/],
  ["off", true, ["$0.00", "$250.00", "$0.00"], /You pay for output tokens only/],
])
  test(`the prices and the model panel show what a relay charges for input (${mode}, ${vault ? "vault" : "channel"})`, async (t) => {
    const page = await openRelay(t, { mode, vault });
    await button(page, "Models & pricing").first().click();
    const pane = page.getByRole("region", { name: "Models & pricing" });
    const card = pane.getByRole("button", { pressed: true });
    await card.getByText("$250").waitFor();
    assert.deepEqual(await card.locator(".sc-rates b").allInnerTexts(), prices);
    await button(page, "Chat").first().click();
    await page.locator(".sc-model-trigger").first().click();
    await page.getByText("Model details & endpoints").click();
    const lead = dialog(page).getByRole("region", { name: "Selected model details" });
    assert.match(await lead.innerText(), says);
  });

for (const [width, height] of [
  [1440, 900],
  [390, 844],
]) {
  test(`vault: an honest charge is paid and itemised, and the next reply continues from it (${width}px)`, async (t) => {
    const page = await openRelay(t, { width, height });
    await start(page);
    await received(page);
    await settled(1);
    assert.deepEqual(server.state.streams[0].usage_rates, USAGE_RATES);
    assert.deepEqual(server.state.signed, [false]); // Vault requests need no signed headers.
    assert.deepEqual(outcomes(), [{ total: "full", amount: FULL }]);
    await receipt(page).getByText("0.13575 USDC").waitFor();
    await receipt(page).getByText(/2 tokens \+ final charge/).waitFor();
    // The lease has room for the input on top of the reply, and the reply limit leaves it there.
    const [lease] = server.state.vault.leases;
    const { messages, max_new_tokens } = server.state.streams[0];
    const reserve = Math.ceil(Buffer.byteLength(JSON.stringify(messages)) / 3) * 625;
    assert.equal(lease.cap_stroops, 5_000_000 + reserve);
    assert.equal(max_new_tokens, 2000);

    await receipt(page).click();
    await dialog(page).getByText("2 streamed tokens plus a final charge").waitFor();
    const text = await bill(page).innerText();
    for (const part of [
      "Visible output",
      "2 tokens at $250.00 / 1M",
      "Hidden thinking (reported by the provider)",
      "500 tokens at $250.00 / 1M",
      "200 tokens at $50.00 / 1M",
      "Cached input",
      "40 tokens at $5.00 / 1M",
      "0.1250 USDC",
      "Rounding to whole tokens",
      "Total",
      "0.13575 USDC",
    ])
      assert.ok(text.includes(part), `${part} is missing from:\n${text}`);
    assert.ok(!text.includes("Cache storage"));
    await fits(page);
    await capture(page, "final-charge-paid");
    await bill(page).getByText("Total").scrollIntoViewIfNeeded();
    await capture(page, "final-charge-paid-total");
    await page.keyboard.press("Escape");
    await dialog(page).waitFor({ state: "hidden" });

    await ask(page, "Again");
    await received(page, 2);
    await settled(2);
    const second = server.state.streams[1];
    assert.equal(second.vault_lease.lease_id, server.state.streams[0].vault_lease.lease_id);
    assert.equal(second.expected_prior_lease_amount_stroops, FULL);
    assert.deepEqual(outcomes()[1], { total: "full", amount: 2 * FULL });
    assert.equal(server.state.owing.size, 0);
  });
}

test("channel: a required charge is paid, and the channel total includes it", async (t) => {
  const page = await openRelay(t, { vault: false, mode: "required" });
  await start(page, "Hello", { vault: false });
  await received(page);
  await settled(1);
  assert.deepEqual(server.state.streams[0].usage_rates, USAGE_RATES);
  // The relay takes a channel's agreement only with the voucher key's signature.
  assert.deepEqual(server.state.signed, [true]);
  assert.deepEqual(outcomes(), [{ total: "full", amount: FULL }]);
  assert.equal(server.state.vouchers.at(-1).cumulative_tokens, FULL / 2500);
  await receipt(page).click();
  assert.match(await bill(page).innerText(), /500 tokens at \$250\.00 \/ 1M[\s\S]*0\.13575 USDC/);
  await page.keyboard.press("Escape");
  await dialog(page).waitFor({ state: "hidden" });

  await ask(page, "Again");
  await received(page, 2);
  await settled(2);
  assert.equal(server.state.streams[1].expected_prior_channel_tokens, FULL / 2500);
  assert.equal(server.state.streams[1].prior_voucher.cumulative_tokens, FULL / 2500);
  assert.deepEqual(outcomes()[1], { total: "full", amount: 2 * FULL });

  // Closing pays exactly what the dialog says, both final charges included.
  await button(page, "Settle").click();
  await dialog(page).getByText(/for every reply, final charges included/).waitFor();
  await dialog(page).getByText("0.2715 USDC").waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  for (const name of ["Cancel", "Cooperative close", "Settle channel"]) {
    const box = await button(dialog(page), name).boundingBox();
    assert.ok(box.width > box.height, `${name} is squeezed: ${JSON.stringify(box)}`);
    assert.ok(box.height < 56, `${name} wraps: ${JSON.stringify(box)}`);
  }
  await fits(page);
  await button(dialog(page), "Settle channel").click();
  await page.getByText(/The provider was paid 0\.2715 USDC, final charge included\./).waitFor();
  const claimed = await page.evaluate(async () => {
    const { readMppChannel } = await import("/tests/ledger.mjs");
    return String((await readMppChannel({ channelId: 81n })).channel.claimedAmountStroops);
  });
  assert.equal(claimed, String(2 * FULL));
});

for (const [name, vault] of [
  ["vault", true],
  ["channel", false],
])
  test(`${name}: a receipt opened beside the chat leaves its title room`, async (t) => {
    const page = await openRelay(t, { vault });
    await start(page, "How many primes are there between 100 and 160? Think it through.", { vault });
    await receipt(page).click();
    await page.getByRole("heading", { name: "Reply receipt" }).waitFor();
    for (const width of [1280, 1366, 1440, 1536]) {
      await page.setViewportSize({ width, height: 900 });
      const title = page.locator(".sc-thread-title span");
      await until(async () => (await title.boundingBox())?.width >= 180, `a readable title at ${width}px`);
      await fits(page);
    }
  });

/** The streamed total is all that was signed, the reply stays, and the host gets nothing more. */
async function declined(
  page,
  why,
  { vault = true, streamed = STREAMED, text = "Test answer" } = {},
) {
  await settled(1);
  await page.locator('.sc-live[aria-busy="false"]').waitFor();
  assert.deepEqual(outcomes(), [{ total: "streamed", amount: streamed }]);
  assert.ok(Math.max(...signed(vault)) === streamed, String(signed(vault)));
  await page.locator(".sc-prose").getByText(text).waitFor();
  const alert = page.getByRole("alert").filter({ hasText: "Final charge not paid" });
  assert.match(await alert.innerText(), why);
  assert.match(await alert.innerText(), /won’t pay this host again/);
  const sent = signed(vault).length;
  await ask(page, "Again");
  await page.getByText(/Starcast declined a charge from this host/).waitFor();
  assert.equal(server.state.streams.length, 1);
  assert.equal(signed(vault).length, sent);
}

for (const [cheat, why] of Object.entries({
  input: /more input than this app sent/,
  output: /longer reply than this app asked for/,
  rates: /other rates than the ones agreed/,
  units: /more than the reply cost/,
  totals: /totals don’t add up/,
})) {
  test(`vault: a charge that cheats on ${cheat} is declined`, async (t) => {
    const page = await openRelay(t, { cheat });
    await start(page);
    await declined(page, why);
    assert.ok(server.state.charges.size, "the fixture offered a charge");
    await receipt(page).getByText("0.0005 USDC").waitFor();
    await receipt(page).click();
    await dialog(page).getByText("Final charge declined").waitFor();
    assert.equal(await bill(page).count(), 0);
    if (cheat === "units") {
      await capture(page, "final-charge-declined");
      await page.setViewportSize({ width: 390, height: 844 });
      await fits(page);
      await capture(page, "final-charge-declined");
      await page.keyboard.press("Escape");
      await dialog(page).waitFor({ state: "hidden" });
      await capture(page, "final-charge-declined-turn");
    }
  });
}

for (const vault of [true, false]) {
  test(`${vault ? "vault" : "channel"}: a charge of no units pays the streamed total and declines nothing`, async (t) => {
    // Nothing but the two pieces that arrived, so their price covers the cost exactly.
    const usage = {
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      hidden_thinking_tokens: 0,
    };
    const page = await openRelay(t, { vault, usage });
    await start(page, "Hello", { vault });
    await received(page);
    await page.locator('.sc-live[aria-busy="false"]').waitFor();
    await until(() => signed(vault).at(-1) === STREAMED, "the final voucher");
    assert.equal(server.state.charges.size, 0);

    await ask(page, "Again");
    await received(page, 2);
    await until(() => signed(vault).at(-1) === 2 * STREAMED, "the second final voucher");
    const second = server.state.streams[1];
    if (vault) assert.equal(second.expected_prior_lease_amount_stroops, STREAMED);
    else assert.equal(second.expected_prior_channel_tokens, STREAMED / 2500);
    assert.equal(await page.getByRole("alert").count(), 0);
    await receipt(page).click();
    await dialog(page).getByRole("heading", { name: "Reply receipt" }).waitFor();
    assert.equal(await bill(page).count(), 0);
  });
}

test("vault: a charge the request never agreed to is declined", async (t) => {
  const page = await openRelay(t, { mode: "off", cheat: "unasked" });
  await start(page);
  await declined(page, /never agreed to/);
  assert.ok(!("usage_rates" in server.state.streams[0]));
});

test("vault: a verified host can't add a charge", async (t) => {
  const page = await openRelay(t, { relay: false, cheat: "verified" });
  await start(page);
  await declined(page, /this host is a verified one/, { streamed: 2_000 });
  assert.ok(!("usage_rates" in server.state.streams[0]));
});

test("channel: a declined charge is not signed later by settlement either", async (t) => {
  const page = await openRelay(t, { vault: false, cheat: "units" });
  await start(page, "Hello", { vault: false });
  await declined(page, /more than the reply cost/, { vault: false });
  await button(page, "Settle").click();
  await button(dialog(page), "Settle channel").click();
  await page.getByText(/The provider was paid for 2 tokens\./).waitFor();
  const claimed = await page.evaluate(async () => {
    const { readMppChannel } = await import("/tests/ledger.mjs");
    return String((await readMppChannel({ channelId: 81n })).channel.claimedAmountStroops);
  });
  assert.equal(claimed, String(STREAMED));
  assert.equal(Math.max(...signed(false)), STREAMED);
});

test("other rates in the stream's metadata sign nothing", async (t) => {
  const page = await openRelay(t, { cheat: "meta" });
  await start(page);
  await page.getByText(/Gateway changed the usage rates/).waitFor();
  assert.equal(server.state.vault.vouchers.length, 0);
});

for (const [name, options] of Object.entries({
  "a relay without the feature": { mode: "off", rates: null },
  "a relay with rates out of proportion": {
    rates: { ...USAGE_RATES, output_stroops_per_1m: 2_600_000_000 },
  },
})) {
  test(`${name} gets no usage_rates and is paid as before`, async (t) => {
    const page = await openRelay(t, options);
    await start(page);
    await received(page);
    await until(() => server.state.vault.vouchers.length === 1, "the voucher");
    await ask(page, "Again");
    await received(page, 2);
    await until(() => server.state.vault.vouchers.length === 2, "the second voucher");
    for (const stream of server.state.streams) assert.ok(!("usage_rates" in stream));
    assert.deepEqual(server.state.signed, [false, false]);
    assert.deepEqual(signed(true), [STREAMED, 2 * STREAMED]);
    await receipt(page).click();
    await dialog(page).getByText("2 tokens at $250.00 / 1M tokens").waitFor();
    assert.equal(await bill(page).count(), 0);
  });
}

test("a host that requires a charge at unusable rates is refused before any deposit", async (t) => {
  const page = await openRelay(t, {
    mode: "required",
    rates: { ...USAGE_RATES, input_stroops_per_1m: -1 },
  });
  await start(page);
  await page.getByText(/requires a final charge, but its usage rates are missing/).waitFor();
  assert.equal(server.state.streams.length, 0);
  assert.equal(
    await page.evaluate(async () => (await import("/tests/ledger.mjs")).transactions()),
    0,
  );
});

test("a lost receipt is fetched, checked and paid", async (t) => {
  const page = await openRelay(t, { set: (s) => (s.loseReceipt = true) });
  await start(page);
  await received(page);
  await settled(1);
  assert.deepEqual(server.state.receiptRequests, ["fixture-1"]);
  assert.deepEqual(outcomes(), [{ total: "full", amount: FULL }]);
});

for (const [name, options, asked, says] of [
  ["with no receipt to fetch", { set: (s) => (s.dropAfter = 1) }, ["fixture-1"], /ended before its final cost/],
  [
    "without opting in",
    { mode: "off", set: (s) => (s.loseReceipt = true) },
    [],
    /The final payment wasn’t signed/,
  ],
]) {
  test(`a broken stream ${name} signs nothing for the reply`, async (t) => {
    const page = await openRelay(t, options);
    await start(page);
    await page.getByText(says).waitFor();
    assert.deepEqual(server.state.receiptRequests, asked);
    assert.equal(server.state.vault.vouchers.length, 0);
  });
}

test("a reply with nothing to show still pays its charge", async (t) => {
  const page = await openRelay(t, { set: (s) => Object.assign(s, { reply: "", thinking: "" }) });
  await start(page);
  await page.getByText("No visible text. The receipt lists what the provider billed.").waitFor();
  await settled(1);
  // 500 hidden tokens, 200 input and 40 cached cost 1,352,000: 541 units.
  assert.deepEqual(outcomes(), [{ total: "full", amount: 1_352_500 }]);
  await receipt(page).click();
  assert.match(await bill(page).innerText(), /Visible output\s*0 tokens/);
});

for (const [name, options] of [
  ["vault", {}],
  // The charge leaves this lease over 80% used, which would otherwise start a new one.
  ["a nearly used up vault lease", { usage: { ...USAGE, hidden_thinking_tokens: 1800 } }],
  ["channel", { vault: false }],
]) {
  test(`${name}: a lost final voucher goes again with the next message`, async (t) => {
    const vault = options.vault ?? true;
    const full = options.usage ? 4_607_500 : FULL;
    const page = await openRelay(t, {
      ...options,
      set: (s) => options.usage && (s.vault.defaultLease = 5_000_000),
    });
    let lost = 0;
    await page.route(`${server.origin}/bedrock/api/mpp/voucher`, (route) =>
      !lost && !/"trace_root_hex":"0{64}"/.test(route.request().postData())
        ? (lost++, route.abort())
        : route.fallback(),
    );
    await start(page, "Hello", { vault });
    await received(page);
    await until(() => lost === 1, "the lost voucher");
    assert.equal(server.state.owing.size, 1);

    await ask(page, "Again");
    await received(page, 2);
    await settled(1);
    const [first, second] = server.state.streams;
    assert.equal(second.prior_voucher.cumulative_amount_stroops, full);
    if (vault) {
      assert.equal(second.vault_lease.lease_id, first.vault_lease.lease_id);
      assert.equal(second.expected_prior_lease_amount_stroops, full);
    } else assert.equal(second.expected_prior_channel_tokens, full / 2500);
    assert.equal(server.state.owing.size, 0);
    // What is left of the nearly used up lease holds only a short second reply.
    if (!options.usage) assert.deepEqual(outcomes(), [{ total: "full", amount: 2 * full }]);
    else assert.equal(outcomes()[0].total, "full");
  });
}

// The relay stores the receipt and charge before the last piece, so a reply can break off and still
// owe. These lose that piece, and as many requests for the receipt as `down`.
const breaks = (down) => (state) => {
  state.cutLastPiece = true;
  state.receiptDown = down;
  state.cadence = 1; // A voucher for each piece, so later voucher numbers are exercised.
};
const prose = (page, turn = 1) => page.locator(".sc-prose").nth(turn - 1);
const idle = (page) => page.locator('.sc-live[aria-busy="false"]').waitFor();
const LEFT = "This reply ended before its final cost arrived";
/** The piece that arrived is on screen, and the app has given up on the rest. */
async function brokeOff(page, says = LEFT) {
  await prose(page).getByText("Test").waitFor();
  await page.getByText(says).waitFor();
  await idle(page);
  assert.equal(server.state.settled.length, 0);
  assert.equal(server.state.owing.size, 1);
}
/** Nothing was signed above the piece that arrived, and the host gets nothing more. */
async function unsigned(page, vault, sent) {
  await idle(page);
  assert.deepEqual(outcomes(), []);
  assert.ok(Math.max(0, ...signed(vault)) <= 2_500, String(signed(vault)));
  assert.equal(server.state.streams.length, sent);
}

for (const vault of [true, false]) {
  const kind = vault ? "vault" : "channel";
  test(`${kind}: a reply that lost its last piece is paid in full and shown whole`, async (t) => {
    const page = await openRelay(t, { vault, set: breaks(0) });
    await start(page, "Hello", { vault });
    await received(page);
    await settled(1);
    assert.equal(await prose(page).innerText(), "Test answer");
    assert.equal(server.state.receiptRequests.length, 1);
    assert.deepEqual(outcomes(), [{ total: "full", amount: FULL }]);
    await receipt(page).getByText("0.13575 USDC").waitFor();
    await ask(page, "Again");
    await received(page, 2);
    await settled(2);
    assert.deepEqual(outcomes()[1], { total: "full", amount: 2 * FULL });
    assert.equal(server.state.refused.length, 0);
  });

  for (const reload of [false, true]) {
    const when = reload ? " before a reload" : "";
    test(`${kind}: a reply that broke off${when} is paid before the next message goes`, async (t) => {
      const page = await openRelay(t, { vault, set: breaks(1) });
      await start(page, "Hello", { vault });
      await brokeOff(page);
      if (reload) {
        await page.reload();
        await prose(page).getByText("Test").waitFor();
        await page.getByText("$250.00 / 1M tokens").first().waitFor();
      }
      await ask(page, "Again");
      await received(page, 2);
      await settled(2);
      assert.equal(server.state.refused.length, 1, "one refusal, then one retry");
      assert.equal(server.state.streams.length, 2);
      assert.equal(server.state.owing.size, 0);
      // The vault's retry runs on a new lease. The channel's counts on from the paid reply.
      assert.deepEqual(outcomes(), [
        { total: "full", amount: FULL },
        { total: "full", amount: vault ? FULL : 2 * FULL },
      ]);
      if (!vault) {
        assert.equal(server.state.streams[1].expected_prior_channel_tokens, FULL / 2500);
        const numbers = server.state.vouchers.map((v) => v.voucher_seq);
        assert.deepEqual(
          numbers,
          [...new Set(numbers)].sort((a, b) => a - b),
        );
      }
      assert.equal(await prose(page).innerText(), "Test answer");
      await receipt(page).click();
      assert.match(
        await bill(page).innerText(),
        /500 tokens at \$250\.00 \/ 1M[\s\S]*0\.13575 USDC/,
      );
    });
  }

  test(`${kind}: a debt left by another chat is settled from that chat`, async (t) => {
    const page = await openRelay(t, { vault, set: breaks(1) });
    await start(page, "Hello", { vault });
    await brokeOff(page);
    await button(page, "Start new chat").click();
    await ask(page, "Other");
    if (!vault) await approve(page);
    await received(page);
    await settled(2);
    assert.deepEqual(outcomes(), [
      { total: "full", amount: FULL },
      { total: "full", amount: FULL },
    ]);
    assert.equal(server.state.streams.length, 2);
    await page
      .getByRole("button", { name: /^Hello/ })
      .first()
      .click();
    await prose(page).getByText("Test answer").waitFor();
    await receipt(page).getByText("0.13575 USDC").waitFor();
  });

  test(`${kind}: a debt this tab has no record of gets no signature`, async (t) => {
    const page = await openRelay(t, { vault, ...(vault ? { width: 390, height: 844 } : {}) });
    await start(page, "Hello", { vault });
    await received(page);
    await settled(1);
    const before = signed(vault).length;
    server.state.strayDebt = true;
    await ask(page, "Again");
    await page.getByText(/doesn’t have what it needs to check that reply/).waitFor();
    await idle(page);
    await fits(page);
    await capture(page, `final-charge-no-record-${kind}`);
    assert.equal(signed(vault).length, before);
    assert.equal(server.state.streams.length, 1);
  });

  for (const [name, cheat, down] of [
    ["counts more pieces than its text can hold, asked for at once", { inflate: 500 }, 0],
    ["counts more pieces than its text can hold, asked for later", { inflate: 500 }, 1],
    ["shows another reply than the one that started", { rewrite: "Other words" }, 1],
  ]) {
    test(`${kind}: a fetched receipt that ${name} is not signed`, async (t) => {
      const page = await openRelay(t, {
        vault,
        set: (s) => Object.assign((breaks(down)(s), s), cheat),
      });
      await start(page, "Hello", { vault });
      await brokeOff(page, down ? LEFT : "The final payment wasn’t signed.");
      if (down) {
        await ask(page, "Again");
        await page.getByText(/receipt doesn’t match the reply that arrived/).waitFor();
        await unsigned(page, vault, 1);
      }
      await ask(page, "Once more");
      await page.getByText(/Starcast declined a charge from this host/).waitFor();
      await unsigned(page, vault, 1);
    });
  }

  test(`${kind}: a fetched receipt with another text's hash is not signed`, async (t) => {
    const page = await openRelay(t, {
      vault,
      set: (s) => (breaks(0)(s), (s.wrongHash = true)),
    });
    await start(page, "Hello", { vault });
    await brokeOff(page);
    await ask(page, "Again");
    await page.getByText(/receipt doesn’t match the reply that arrived/).waitFor();
    await unsigned(page, vault, 1);
  });

  for (const [when, down] of [
    ["at once", 0],
    ["later", 1],
  ]) {
    test(`${kind}: a bad charge on a reply fetched ${when} is declined`, async (t) => {
      const page = await openRelay(t, {
        vault,
        set: (s) => (breaks(down)(s), (s.cheat = "input")),
      });
      await start(page, "Hello", { vault });
      if (down) {
        await brokeOff(page);
        await ask(page, "Again"); // The relay refuses it until the earlier reply is settled.
      }
      await settled(1);
      await received(page);
      assert.equal(await prose(page).innerText(), "Test answer");
      assert.deepEqual(outcomes(), [{ total: "streamed", amount: STREAMED }]);
      assert.equal(Math.max(...signed(vault)), STREAMED);
      if (!down) await ask(page, "Again");
      await page.getByText(/Starcast declined a charge from this host/).waitFor();
      await idle(page);
      assert.equal(server.state.streams.length, 1);
      assert.equal(server.state.settled.length, 1);
    });
  }
}

// A vault outlives the tab that asked, and so does what a reply left owing.

const SECRET = `S${"A".repeat(55)}`;
const PAID_TWICE = [
  { total: "full", amount: FULL },
  { total: "full", amount: FULL },
];

/** Holds replies one piece short, after the relay has finished and charged. */
function holdReplies() {
  let release;
  server.state.hold = new Promise((resolve) => (release = resolve));
  return () => {
    server.state.hold = null;
    release();
  };
}

/** Another tab of the same browser: it shares the vault and the voucher key, but no chats. */
async function anotherTab(t, page) {
  const next = await page.context().newPage();
  next.setDefaultTimeout(6500);
  const errors = [];
  next.on("pageerror", (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await next.goto(`${server.origin}/?`);
  await message(next).waitFor();
  await pickRelay(next);
  return next;
}

/** What a tab of this browser can read back: local storage, and once decrypted the vault and channel rows. */
const saved = (page) =>
  page.evaluate(async () => {
    const done = (r) =>
      new Promise((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    const db = await done(indexedDB.open("starcast.chat"));
    const store = () => db.transaction("settings").objectStore("settings");
    const key = await done(store().get("key"));
    const under = async (prefix) => {
      const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
      const [ids, rows] = await Promise.all([
        done(store().getAllKeys(range)),
        done(store().getAll(range)),
      ]);
      return Promise.all(
        rows.map(async ({ iv, data }, i) => {
          const additionalData = new TextEncoder().encode(ids[i]);
          const json = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv, additionalData },
            key,
            data,
          );
          return JSON.parse(new TextDecoder().decode(json));
        }),
      );
    };
    const [vault, channels] = [await under("vault:"), await under("channel:")];
    db.close();
    return { local: JSON.stringify(Object.entries(localStorage)), vault, channels };
  });
const owedLeases = async (page) => (await saved(page)).vault.filter((row) => row.openCharge);
/** What is saved about unpaid replies, outside the tab that asked: on leases, or in a row per channel. */
const debts = async (page, vault) => {
  const { vault: leases, channels } = await saved(page);
  return (vault ? leases : channels).filter((row) => row.openCharge || row.asked);
};
const noDebts = (page, vault, why) => until(async () => !(await debts(page, vault)).length, why);
/** A message from another tab, which has a channel of its own. */
const askThere = (page, text, vault) =>
  vault ? ask(page, text) : start(page, text, { vault: false });

for (const vault of [true, false]) {
  const kind = vault ? "vault" : "channel";

  test(`${kind}: a tab closed mid-reply leaves a charge that the next tab pays`, async (t) => {
    const page = await openRelay(t, { vault, set: (s) => (s.cadence = 1) });
    const release = holdReplies();
    await start(page, "Hello", { vault });
    await prose(page).getByText("Test").waitFor();
    await until(() => signed(vault).length === 1, "the first piece's voucher");
    await until(async () => (await debts(page, vault))[0]?.seq === 1, "its number");
    const [debt] = await debts(page, vault);
    assert.equal(server.state.owing.size, 1);
    const next = await anotherTab(t, page);
    await page.close();
    release();
    await askThere(next, "Again", vault);
    await received(next);
    await settled(2);
    assert.equal(server.state.refused.length, 1, "one refusal, then one retry");
    assert.equal(server.state.streams.length, 2);
    assert.equal(server.state.owing.size, 0);
    assert.deepEqual(outcomes(), PAID_TWICE);
    assert.equal(await prose(next).innerText(), "Test answer");
    await noDebts(next, vault, "both rows to go once paid");
    if (vault) return;
    // The closed tab may have signed a voucher for each piece since it saved their number.
    const [first, last] = server.state.vouchers.filter((v) => v.channel_id === 81);
    assert.deepEqual(
      [first.voucher_seq, last.voucher_seq],
      [1, debt.seq + debt.openCharge.maxNewTokens + 1],
    );
  });

  test(`${kind}: a tab closed before its final voucher arrived leaves it to the next tab`, async (t) => {
    const page = await openRelay(t, { vault });
    await page.route(`${server.origin}/bedrock/api/mpp/voucher`, (route) => route.abort());
    await start(page, "Hello", { vault });
    await page.getByText("0.13575 USDC").first().waitFor();
    await idle(page);
    assert.equal(server.state.settled.length, 0);
    const next = await anotherTab(t, page);
    await page.close();
    await askThere(next, "Again", vault);
    await received(next);
    await settled(2);
    assert.deepEqual(outcomes(), PAID_TWICE);
  });

  test(`${kind}: a next tab signs no other total than the final voucher already signed`, async (t) => {
    const page = await openRelay(t, { vault });
    await page.route(`${server.origin}/bedrock/api/mpp/voucher`, (route) => route.abort());
    await start(page, "Hello", { vault });
    await page.getByText("0.13575 USDC").first().waitFor();
    await idle(page);
    const next = await anotherTab(t, page);
    await page.close();
    // The relay now serves a longer bill for the same reply, priced correctly from the same rates.
    server.state.usage = { ...USAGE, cache_write_tokens: 500 };
    server.state.rebills.get("fixture-1")();
    const before = signed(vault).length;
    await askThere(next, "Again", vault);
    await next.getByText(/has changed since it was signed/).waitFor();
    assert.equal(signed(vault).length, before);
    assert.deepEqual(outcomes(), []);
  });
}

for (const vault of [true, false])
  test(`${vault ? "vault" : "channel"}: a reply too sensitive to save is still paid after a reload`, async (t) => {
    const page = await openRelay(t, {
      vault,
      set: (s) => (breaks(1)(s), Object.assign(s, { reply: `${SECRET} done`, thinking: "" })),
    });
    await start(page, "Hello", { vault });
    await page.getByText(LEFT).waitFor();
    await idle(page);
    await page.reload();
    await page.getByText(LEFT).waitFor();
    assert.equal(await prose(page).count(), 0, "its text wasn't saved");
    await page.getByText("$250.00 / 1M tokens").first().waitFor();
    await ask(page, "Again");
    await received(page, 2);
    await settled(2);
    assert.equal(server.state.refused.length, 1);
    assert.equal(server.state.streams.length, 2);
    assert.deepEqual(outcomes(), [
      { total: "full", amount: FULL },
      { total: "full", amount: vault ? FULL : 2 * FULL },
    ]);
  });

const LIES = [
  ["counts more pieces than its text can hold", { inflate: 500 }, /doesn’t match the reply/],
  ["bills more input than was sent", { cheat: "input" }, /billed more input than this app sent/],
];
for (const vault of [true, false]) {
  const kind = vault ? "vault" : "channel";
  for (const [name, lie, says] of LIES) {
    test(`${kind}: with no text to compare, a receipt that ${name} gets nothing signed`, async (t) => {
      const set = (s) => Object.assign((breaks(1)(s), s), lie);
      const page = await openRelay(t, { vault, set });
      await start(page, "Hello", { vault });
      await brokeOff(page);
      const next = await anotherTab(t, page);
      await page.close();
      const before = signed(vault).length;
      await askThere(next, "Again", vault);
      await next.getByText(says).waitFor();
      await fits(next);
      assert.equal(signed(vault).length, before);
      assert.deepEqual(outcomes(), []);
      const closed = async () => (await debts(next, vault)).some((row) => row.openCharge);
      await until(async () => !(await closed()), "the closed tab's numbers to go");
      await ask(next, "Once more");
      await next.getByText(/Starcast declined a charge from this host/).waitFor();
      assert.equal(signed(vault).length, before);
      assert.equal(server.state.streams.length, 1);
    });
  }

  for (const closes of [false, true]) {
    const then = closes ? "once it closes, pays for it" : "leaves it to finish and pay";
    test(`${kind}: a second tab leaves a running reply alone, and ${then}`, async (t) => {
      const page = await openRelay(t, { vault, set: (s) => (s.cadence = 1) });
      const release = holdReplies();
      await start(page, "Hello", { vault });
      await prose(page).getByText("Test").waitFor();
      await until(() => signed(vault).length === 1, "the first piece's voucher");
      const next = await anotherTab(t, page);
      await askThere(next, "Again", vault);
      await next.getByText(/doesn’t have what it needs to check that reply/).waitFor();
      assert.equal(signed(vault).length, 1, "nothing signed on the running reply");
      if (vault) assert.equal(server.state.receiptRequests.length, 0);
      assert.equal(server.state.streams.length, 1);
      if (closes) await page.close();
      release();
      if (!closes) {
        await received(page);
        await settled(1);
      }
      await ask(next, "Once more");
      await received(next);
      await settled(2);
      assert.deepEqual(outcomes(), PAID_TWICE);
      assert.equal(server.state.streams.length, 2);
    });
  }
}

// A final voucher fixes what its reply costs, whether or not the relay took it.

const NO_USAGE = { ...USAGE, input_tokens: 0, cache_read_tokens: 0, hidden_thinking_tokens: 0 };

/** Refuses the first final voucher, as a relay that lost the stream would. */
async function refuseFinalVoucher(page) {
  let refused = false;
  await page.route(`${server.origin}/bedrock/api/mpp/voucher`, (route) => {
    if (refused || /^0+$/.test(route.request().postDataJSON().trace_root_hex))
      return route.continue();
    refused = true;
    return route.fulfill({ status: 409, json: { detail: "Voucher refused." } });
  });
}

for (const vault of [true, false]) {
  for (const charged of [true, false]) {
    const kind = vault ? "vault" : "channel";
    const which = charged ? "its charge" : "a reply without a charge";
    test(`${kind}: after the voucher for ${which} was refused, a longer bill is not signed`, async (t) => {
      const page = await openRelay(t, { vault, usage: charged ? USAGE : NO_USAGE });
      await refuseFinalVoucher(page);
      await start(page, "Hello", { vault });
      await idle(page);
      server.state.usage = { ...USAGE, cache_write_tokens: 500 };
      server.state.rebills.get("fixture-1")();
      await ask(page, "Again");
      await page.getByText(/has changed since it was signed/).waitFor();
      assert.equal(server.state.streams.length, 1);
      assert.deepEqual(outcomes(), []);
      const most = charged ? FULL : STREAMED;
      assert.ok(
        signed(vault).every((amount) => amount <= most),
        String(signed(vault)),
      );
    });
  }
}

for (const vault of [true, false])
  test(`${vault ? "vault" : "channel"}: a next tab signs no longer bill for a reply without a charge whose voucher was refused`, async (t) => {
    const page = await openRelay(t, { vault, usage: NO_USAGE });
    await refuseFinalVoucher(page);
    await start(page, "Hello", { vault });
    await idle(page);
    server.state.usage = { ...USAGE, cache_write_tokens: 500 };
    server.state.rebills.get("fixture-1")();
    const next = await anotherTab(t, page);
    await page.close();
    const before = signed(vault);
    await askThere(next, "Again", vault);
    await next.getByText(/has changed since it was signed/).waitFor();
    assert.deepEqual(signed(vault), before);
  });

test("vault: a reply whose voucher arrived with the next request can't be billed again", async (t) => {
  const page = await openRelay(t, {});
  await refuseFinalVoucher(page);
  await start(page);
  await idle(page);
  // This message delivers the first reply's voucher, and its own reply takes over the lease.
  server.state.usage = NO_USAGE;
  await ask(page, "Again");
  await received(page, 2);
  await idle(page);
  assert.equal(server.state.streams.length, 2);
  server.state.usage = { ...USAGE, cache_write_tokens: 500 };
  server.state.rebills.get("fixture-1")();
  const before = signed(true);
  await ask(page, "Once more");
  await page.getByText(/has changed since it was signed/).waitFor();
  assert.deepEqual(signed(true), before);
});

test("a relay that gives a later reply an earlier one's id gets nothing signed for it", async (t) => {
  const page = await openRelay(t, {});
  await refuseFinalVoucher(page);
  await start(page);
  await idle(page);
  // The next message delivers that voucher. The first reply stays marked open in the chat.
  server.state.usage = NO_USAGE;
  await ask(page, "Again");
  await received(page, 2);
  await idle(page);
  const first = structuredClone(server.state.receipts.get("fixture-1"));
  // The relay drops the first lease, then answers on a new one under the first reply's id.
  server.state.vault.leases[0].final = 0;
  server.state.reuse = "fixture-1";
  breaks(1)(server.state);
  // A repeated id also makes React warn about two replies with one key.
  page.removeAllListeners("console");
  await ask(page, "Once more");
  await until(() => server.state.streams.length === 3, "the third reply");
  await idle(page);
  const { lease_id } = server.state.vault.leases[1];
  server.state.receipts.set("fixture-1", { ...first, lease_id });
  server.state.owing.clear();
  server.state.owing.set("fixture-1", {
    key: server.state.streams[0].client_ed25519_pk_hex,
    stream_id: "fixture-1",
    full: FULL,
    amount: FULL,
  });
  const posted = [];
  page.on("request", (r) => r.url().endsWith("/api/mpp/voucher") && posted.push(r));
  await ask(page, "And again");
  await page.getByText(/doesn’t have what it needs to check that reply/).waitFor();
  assert.equal(posted.length, 0);
});

test("a tab that loaded early doesn't write its old copy over another tab's lease", async (t) => {
  const page = await openRelay(t, {});
  await funded(page);
  const early = await anotherTab(t, page);
  await early.getByRole("button", { name: /^Vault · / }).click();
  const drawer = dialog(early);
  await drawer.getByRole("button", { name: /^Withdraw \d/ }).waitFor();
  await ask(page, "Again");
  await received(page, 2);
  await settled(2);
  const lease = async () => (await saved(page)).vault.find((row) => row.seq);
  const paid = await lease();
  await drawer.getByRole("button", { name: /^Withdraw \d/ }).click();
  // This tab's copy of the fake chain has no such vault, so the withdrawal stops short. It has
  // released the leases by then, which is when it would write them.
  await until(() => server.state.vault.withdrawals.length === 1, "the withdrawal ticket");
  await delay(500);
  const after = await lease();
  assert.deepEqual([after.seq, after.spent], [paid.seq, paid.spent]);
});

test("a closed tab's lease is taken as it now stands, not as it was first read", async (t) => {
  const page = await openRelay(t, {});
  await funded(page);
  const next = await anotherTab(t, page);
  // The first tab's request waits on its way out. Its numbers are saved already.
  let go;
  const out = new Promise((resolve) => (go = resolve));
  await page.route(STREAM(), async (route) => {
    await out;
    await route.continue();
  });
  await ask(page, "Waiting");
  await until(async () => (await askedLeases(next)).length, "the saved request");
  const [{ leaseId }] = await askedLeases(next);
  // The relay tells the second tab that this reply is owed, and is slow to say which lease it was.
  const key = server.state.streams[0].client_ed25519_pk_hex;
  server.state.owing.set("fixture-2", {
    key,
    stream_id: "fixture-2",
    full: 9 * FULL,
    amount: FULL,
  });
  let answer;
  const slow = new Promise((resolve) => (answer = resolve));
  let asked = 0;
  await next.route(`${server.origin}/bedrock/api/mpp/receipt`, async (route) => {
    asked++;
    await slow;
    await route.continue();
  });
  const posted = [];
  next.on("request", (r) => r.url().endsWith("/api/mpp/voucher") && posted.push(r));
  await ask(next, "Again");
  await until(() => asked, "the receipt request");
  // Meanwhile the first tab's reply finishes, is paid, and the tab closes.
  server.state.owing.clear();
  go();
  await settled(2);
  await until(
    async () =>
      !(await saved(next)).vault.some(
        (row) => row.leaseId?.$integer === leaseId.$integer && (row.openCharge || row.asked),
      ),
    "the first tab's last save",
  );
  await page.close();
  answer();
  await next.getByText(/doesn’t have what it needs to check that reply/).waitFor();
  assert.equal(posted.length, 0);
});

test("a reply this app turned down at its start leaves nothing to pay", async (t) => {
  const page = await openRelay(t, {});
  await funded(page);
  server.state.cheat = "meta";
  await ask(page, "Again");
  await page.getByText(/Gateway changed the usage rates/).waitFor();
  await idle(page);
  assert.deepEqual(await askedLeases(page), []);
});

// The numbers are saved before the request goes out: its response can be lost after the relay ran it.

const STREAM = () => `${server.origin}/bedrock/api/mpp/stream`;
const askedLeases = async (page) => (await saved(page)).vault.filter((row) => row.asked);

/**
 * The relay gets this request, and nothing of its answer arrives. It stops writing when it sees the
 * connection break, so the reply is empty, unless a proxy lost it `whole`.
 */
async function loseAnswer(route, whole = false) {
  server.state.loseAnswer = !whole;
  await route.fetch().catch(() => undefined);
  server.state.loseAnswer = false;
}
async function loseResponses(page, count = 1, whole = false) {
  await page.route(STREAM(), async (route) => {
    const { vault_lease, channel_id } = route.request().postDataJSON();
    if (!count || !(vault_lease || channel_id)) return route.continue();
    count--;
    await loseAnswer(route, whole);
    await route.abort();
  });
}
async function lost(page, text) {
  await ask(page, text);
  await page.getByText(/Connection failed|Reply interrupted/).waitFor();
}
const owed = () => until(() => server.state.owing.size === 1, "the lost reply's bill");
/** Like `received`, where a reply before this one may have no text. */
async function billed(page, turn) {
  await receipt(page, turn).waitFor();
  await idle(page);
}
const advance = (page, ledgers) =>
  page.evaluate(async (n) => (await import("/tests/ledger.mjs")).advanceLedger(n), ledgers);
/** One reply paid for, so that the vault or channel is funded and the next request is a plain one. */
async function funded(page, vault = true) {
  await start(page, "Hello", { vault });
  await received(page);
  await settled(1);
}

test("a reply whose response was lost before it began is paid before the next message", async (t) => {
  const page = await openRelay(t, {});
  await funded(page);
  await loseResponses(page);
  await lost(page, "Lost on the way");
  await owed();
  await ask(page, "Again");
  await received(page, 2);
  await settled(3);
  assert.equal(server.state.refused.length, 1, "one refusal, then one retry");
  assert.equal(server.state.owing.size, 0);
  assert.deepEqual(
    outcomes().map((o) => o.total),
    ["full", "full", "full"],
  );
  assert.equal(server.state.settled[1].stream_id, "fixture-2");
  assert.deepEqual(await askedLeases(page), []);
});

for (const [name, { first, reload, whole, next = "Again" }] of Object.entries({
  "whose response was lost": { first: true },
  "whose page was reloaded before it began": { reload: true },
  "that is asked for again": { next: "Lost on the way" },
  "that a proxy lost": { whole: true },
  "that a proxy lost and is asked for again": { whole: true, next: "Lost on the way" },
}))
  test(`channel: a reply ${name} is paid and shown before the next message goes`, async (t) => {
    const page = await openRelay(t, { vault: false });
    if (!first) await funded(page, false);
    let ran;
    if (reload)
      await page.route(STREAM(), async (route) => (await loseAnswer(route), (ran = true)), {
        times: 1,
      });
    else await loseResponses(page, 1, whole);
    if (first) await start(page, "Lost on the way", { vault: false });
    else await ask(page, "Lost on the way");
    if (reload) {
      await until(() => ran, "the relay's answer");
      await page.reload();
      await page.getByText(/^At most .* for this reply/).waitFor();
    } else await page.getByText(/Reply interrupted/).waitFor();
    await owed();

    await ask(page, next);
    const turn = first ? 1 : 2;
    // A reply cut short was never the answer, so its message is sent again.
    const replies = whole && next !== "Again" ? turn : turn + 1;
    await billed(page, replies);
    await settled(replies);
    assert.deepEqual(server.state.refused, ["final_charge_unpaid"]);
    assert.equal(server.state.streams.length, replies);
    const costs = Array.from({ length: replies }, (_, i) =>
      i + 1 === turn && !whole ? NO_TEXT : FULL,
    );
    assert.deepEqual(
      outcomes(),
      costs.map((_, i) => ({ total: "full", amount: sum(costs.slice(0, i + 1)) })),
    );
    await page.locator(".sc-user").nth(turn - 1).getByText("Lost on the way").waitFor();
    if (!whole) await page.getByText("The reply stopped before the first word.").waitFor();
    assert.equal(await prose(page, whole ? replies : replies - 1).innerText(), "Test answer");
    assert.equal(await message(page).inputValue(), "");
    await noDebts(page, false, "nothing left to pay");

    await ask(page, "One more");
    await billed(page, replies + 1);
    assert.equal(server.state.refused.length, 1, "nothing is left to settle");
  });

/** The relay gets the next request twice, as when a browser sends it again on a new connection. */
const resend = (page, whole = false) =>
  page.route(
    STREAM(),
    async (route) => {
      await loseAnswer(route, whole);
      await route.continue();
    },
    { times: 1 },
  );

test("a request the browser sent twice pays for the copy whose response was lost", async (t) => {
  const page = await openRelay(t, {});
  await funded(page);
  await resend(page);
  await ask(page, "Sent twice");
  await received(page, 2);
  await settled(3);
  assert.deepEqual(server.state.refused, ["final_charge_unpaid"]);
  assert.equal(server.state.settled[1].stream_id, "fixture-2");
  assert.equal(server.state.owing.size, 0);
  assert.deepEqual(await askedLeases(page), []);
});

for (const whole of [true, false])
  test(`channel: a request the browser sent twice is ${whole ? "answered by the copy whose response was lost" : "asked again when that cut the first copy short"}`, async (t) => {
    const page = await openRelay(t, { vault: false });
    await funded(page, false);
    await resend(page, whole);
    await ask(page, "Sent twice");
    await billed(page, whole ? 2 : 3);
    await settled(whole ? 2 : 3);
    assert.deepEqual(server.state.refused, ["final_charge_unpaid"]);
    assert.equal(server.state.streams.length, whole ? 2 : 3);
    assert.deepEqual(outcomes().at(-1), {
      total: "full",
      amount: whole ? 2 * FULL : 2 * FULL + NO_TEXT,
    });
    assert.equal(await prose(page, 2).innerText(), "Test answer");
    assert.equal(await message(page).inputValue(), "");
  });

/** The next request's connection breaks, and a tunnel hides that from the relay when the copy arrives. */
const hideBreak = (page) =>
  page.route(
    STREAM(),
    async (route) => {
      server.state.pauseAfter = 0;
      void route.fetch().catch(() => undefined);
      await until(() => server.state.running.size, "the first copy");
      server.state.pauseAfter = undefined;
      await route.continue();
    },
    { times: 1 },
  );

for (const vault of [true, false])
  test(`${vault ? "vault" : "channel"}: a copy refused while the relay was busy with the first leaves that one payable`, async (t) => {
    const page = await openRelay(t, { vault });
    await funded(page, vault);
    // Being asked for the lease back would tell the relay that this buyer has left.
    await page.route("**/api/mpp/lease/release", (route) => route.abort());
    // Checked with the next message's numbers, this would be more input than was sent.
    server.state.usage = { ...USAGE, input_tokens: 4000 };
    await hideBreak(page);
    await ask(page, "A much longer message. ".repeat(170));
    if (vault) await received(page, 2);
    else await page.getByText(/Reply interrupted/).waitFor();
    await idle(page);
    assert.deepEqual(server.state.refused, []);
    [...server.state.running.values()][0].cut();
    await owed();
    server.state.usage = { ...USAGE };
    await ask(page, "Again");
    await billed(page, 3);
    await settled(vault ? 4 : 3);
    assert.deepEqual(server.state.refused, ["final_charge_unpaid"]);
    assert.ok(outcomes().every((o) => o.total === "full"));
    assert.equal(server.state.owing.size, 0);
    await noDebts(page, vault, "nothing left to pay");
  });

test("channel: a reply to one of two unanswered messages is shown under both", async (t) => {
  const page = await openRelay(t, { vault: false });
  await funded(page, false);
  await page.route(STREAM(), (route) => route.abort(), { times: 1 });
  await lost(page, "Never arrived");
  await loseResponses(page);
  await lost(page, "Ran unheard");
  await ask(page, "Again");
  await billed(page, 3);
  await settled(3);
  const question = page.locator(".sc-user").nth(1);
  assert.match(await question.innerText(), /Never arrived\s+Ran unheard/);
});

for (const vault of [true, false])
  test(`${vault ? "vault" : "channel"}: a message that fails after a broken-off reply says so`, async (t) => {
    const page = await openRelay(t, { vault, set: breaks(1) });
    await start(page, "Hello", { vault });
    await brokeOff(page);
    await loseResponses(page);
    await lost(page, "Refused unheard");
    await idle(page);
    await fits(page);
    await ask(page, "Again");
    await received(page, 2);
    await settled(2);
    assert.ok(outcomes().every((o) => o.total === "full"));
    await noDebts(page, vault, "nothing left to pay");
  });

for (const vault of [true, false])
  test(`${vault ? "vault" : "channel"}: a lost final voucher and then a lost answer leave nothing unpaid`, async (t) => {
    const page = await openRelay(t, { vault });
    const vouchers = `${server.origin}/bedrock/api/mpp/voucher`;
    await page.route(vouchers, (route) => route.abort());
    await start(page, "Hello", { vault });
    await page.getByText("0.13575 USDC").first().waitFor();
    await idle(page);
    await page.unroute(vouchers);
    // This request brings that voucher along, so the relay runs it.
    await loseResponses(page, 1, true);
    await lost(page, "Ran unheard");
    await idle(page);
    await ask(page, "Ran unheard");
    await received(page, 2);
    // A vault chat keeps no text for it, so there the message goes out again.
    await settled(vault ? 2 : 1);
    assert.equal(server.state.streams.length, vault ? 3 : 2);
    assert.equal(server.state.owing.size, 0);
    await noDebts(page, vault, "nothing left to pay");
  });

test("channel: once a closed tab's reply is paid, nothing asked after it is left", async (t) => {
  const page = await openRelay(t, { vault: false, set: breaks(1) });
  await start(page, "Hello", { vault: false });
  await brokeOff(page);
  await neverArrives(page);
  await ask(page, "Hi");
  await until(async () => (await debts(page, false))[0]?.asked, "the unanswered message");
  await idle(page);
  const next = await anotherTab(t, page);
  await page.close();
  await askThere(next, "Again", false);
  await received(next);
  await settled(2);
  assert.deepEqual(outcomes()[0], { total: "full", amount: FULL });
  await noDebts(next, false, "nothing left to pay");
});

test("channel: a message sent again isn't taken to be answered by the reply to another", async (t) => {
  const page = await openRelay(t, { vault: false });
  await funded(page, false);
  // The first one runs. The second is refused over it, and that refusal is lost too.
  await loseResponses(page, 2);
  await lost(page, "Ran unheard");
  await lost(page, "Refused unheard");
  await ask(page, "Refused unheard");
  await billed(page, 3);
  await settled(3);
  assert.equal(server.state.streams.length, 3);
  assert.equal(server.state.streams[2].messages.at(-1).content, "Refused unheard");
  assert.match(await page.locator(".sc-user").nth(1).innerText(), /Ran unheard\s+Refused unheard/);
});

test("the numbers of a request that failed stay saved only while its reply may be owed", async () => {
  const { stillAsked } = await server.loadModule("/src/lib/unpaid.ts");
  const { ContextLengthError, StreamRejected } = await server.loadModule("/src/lib/mpp.ts");
  const [asked, earlier] = [{ streamId: "" }, { streamId: "" }];
  const knows = (streamId) => ["known", ""].includes(streamId);
  const unpaid = (streamId) =>
    new StreamRejected("", 402, "final_charge_unpaid", undefined, { streamId });
  for (const mayHaveRun of [
    new TypeError("Failed to fetch"),
    unpaid(undefined),
    unpaid("news"),
    new StreamRejected("", 409, "lease_busy"),
    new StreamRejected("", 502, ""),
  ])
    assert.equal(stillAsked(asked, earlier, mayHaveRun, false, knows), asked);
  for (const refused of [
    unpaid("known"),
    new StreamRejected("", 402, "payment_required"),
    new StreamRejected("", 422, ""),
    new ContextLengthError("Too long"),
  ]) {
    assert.equal(stillAsked(asked, earlier, refused, false, knows), earlier);
    assert.equal(stillAsked(asked, undefined, refused, false, knows), undefined);
  }
  assert.equal(stillAsked(asked, earlier, new Error("Other terms"), true, knows), earlier);
});

test("requests without an answer are kept side by side, each with its own bill", async () => {
  const { named, openIds, saveCharge, savedCharge, withEarlier } =
    await server.loadModule("/src/lib/unpaid.ts");
  const numbers = (bytes) => ({ streamId: "", price: 2500n, bytes });
  const [one, two, three] = [100, 200, 300].map(numbers);
  assert.equal(withEarlier(one), one);
  assert.equal(withEarlier(numbers(100), one).rivals, undefined, "the same message again");
  let asked = withEarlier(three, withEarlier(two, one));
  assert.deepEqual(asked, { ...three, rivals: [two, one] });
  assert.deepEqual(withEarlier(numbers(200), asked), { ...two, rivals: [three, one] });

  // The relay names a reply, which may be to any of them. The next request is none of those.
  asked = withEarlier(numbers(400), named(asked, "first"));
  assert.deepEqual(openIds({ asked }), ["", "first"]);
  assert.deepEqual(savedCharge({ asked }, "first").rivals.length, 2);
  const lease = { asked };
  const handle = { current: () => lease, save: (changes) => Object.assign(lease, changes) };
  saveCharge(handle, "first", { signed: 7n });
  assert.equal(savedCharge(lease, "first").signed, 7n);
  assert.equal(lease.asked.signed, undefined);
  saveCharge(handle, "first");
  assert.deepEqual(lease.asked, numbers(400));
  saveCharge(handle, "");
  assert.equal(lease.asked, undefined);
});

const LONG = "A much longer message. ".repeat(170);
const neverArrives = (page) => page.route(STREAM(), (route) => route.abort(), { times: 1 });

for (const vault of [true, false]) {
  const kind = vault ? "vault" : "channel";
  /** Two messages without an answer. The relay ran the long one. */
  async function twoLost(page, later = true) {
    await funded(page, vault);
    // More input than the short message has bytes.
    server.state.usage = { ...USAGE, input_tokens: 4000 };
    if (later) {
      await neverArrives(page);
      await lost(page, "Short");
      await idle(page);
    }
    await loseResponses(page);
    await lost(page, LONG);
    await owed();
    await idle(page);
    if (!later) {
      await neverArrives(page);
      await lost(page, "Short");
      await idle(page);
    }
  }
  const paidForLong = async (page) => {
    await settled(3);
    assert.equal(server.state.settled[1].stream_id, "fixture-2");
    assert.ok(outcomes().every((o) => o.total === "full"));
    assert.equal(server.state.owing.size, 0);
    await noDebts(page, vault, "nothing left to pay");
  };

  for (const later of [true, false])
    test(`${kind}: after two unanswered messages, the ${later ? "later" : "earlier"} one is paid for if it ran`, async (t) => {
      const page = await openRelay(t, { vault });
      await twoLost(page, later);
      server.state.usage = { ...USAGE };
      await ask(page, "Again");
      await billed(page, vault ? 2 : 3);
      await paidForLong(page);
    });

  test(`${kind}: another tab pays for the later of two messages that a closed tab got no answer to`, async (t) => {
    const page = await openRelay(t, { vault });
    await twoLost(page);
    const next = await anotherTab(t, page);
    await page.close();
    server.state.usage = { ...USAGE };
    await askThere(next, "Again", vault);
    await received(next);
    await paidForLong(next);
  });

  test(`${kind}: a bill that fits neither of two unanswered messages gets nothing signed`, async (t) => {
    const page = await openRelay(t, { vault });
    await twoLost(page);
    server.state.usage = { ...USAGE, input_tokens: 40_000 };
    server.state.rebills.get("fixture-2")();
    const before = signed(vault);
    const { length } = server.state.streams;
    await ask(page, "Again");
    await page.getByText(/billed more input than this app sent/).waitFor();
    await idle(page);
    await ask(page, "Once more");
    await page.getByText(/Starcast declined a charge from this host/).waitFor();
    assert.deepEqual(signed(vault), before);
    assert.equal(server.state.streams.length, length);
    if (vault) return;
    // This host gets no other message, so settling must not suggest one.
    await button(page, "Settle").click();
    await button(dialog(page), "Settle channel").waitFor();
    assert.equal(await dialog(page).getByText(/Send another message first/).count(), 0);
  });

  test(`${kind}: two replies owed at once are each checked against their own request`, async (t) => {
    const page = await openRelay(t, { vault });
    await funded(page, vault);
    // Each connection breaks before the first word, and a tunnel hides that from the relay.
    const { running, owing } = server.state;
    server.state.pauseAfter = 0;
    await page.route("**/api/mpp/lease/release", (route) => route.abort());
    await page.route(STREAM(), async (route) => {
      const others = running.size;
      const refused = await Promise.race([
        route.fetch().catch(() => null),
        until(() => running.size > others, "the reply to start").catch(() => null),
      ]);
      return refused ? route.fulfill({ response: refused }) : route.abort();
    });
    await lost(page, "Ran unheard");
    await idle(page);
    // The first still keeps its lease busy, so this one goes out on another.
    if (!vault) await button(page, "Start new chat").click();
    await ask(page, LONG);
    if (!vault) await approve(page);
    await until(() => running.size === 2, "both replies to run");
    await idle(page);
    await page.unroute(STREAM());
    server.state.pauseAfter = undefined;
    const [first, second] = running.values();
    first.cut();
    await until(() => owing.size === 1, "the first bill");
    // More input than any other message here has bytes.
    server.state.usage = { ...USAGE, input_tokens: 4000 };
    second.cut();
    await until(() => owing.size === 2, "the second bill");
    server.state.usage = { ...USAGE };
    await ask(page, "Again");
    await page.getByText(/another earlier reply still owes its final charge/).waitFor();
    await idle(page);
    assert.equal(owing.size, 1);
    await ask(page, "Again");
    await settled(4);
    await idle(page);
    assert.ok(outcomes().every((o) => o.total === "full"));
    assert.equal(owing.size, 0);
    await noDebts(page, vault, "nothing left to pay");
  });

  test(`${kind}: a bill signed for an unanswered message stays fixed while more messages fail`, async (t) => {
    const page = await openRelay(t, { vault });
    await funded(page, vault);
    await loseResponses(page);
    await lost(page, "Ran unheard");
    await owed();
    await idle(page);
    await refuseFinalVoucher(page);
    const before = signed(vault).length;
    await ask(page, "Again");
    await until(() => signed(vault).length > before || server.state.receiptRequests.length > 1, "the bill");
    await idle(page);
    server.state.usage = { ...USAGE, cache_write_tokens: 500 };
    server.state.rebills.get("fixture-2")();
    for (const text of ["Once more", "And again"]) {
      await ask(page, text);
      await page.getByText(/has changed since it was signed/).waitFor();
      await idle(page);
    }
    assert.ok(signed(vault).every((amount) => amount <= FULL + NO_TEXT), String(signed(vault)));
    assert.equal(outcomes().length, 1);
  });
}

test("a request sent twice is paid with the next message if its receipt can't be read at first", async (t) => {
  const page = await openRelay(t, {});
  await funded(page);
  await resend(page);
  const receipts = `${server.origin}/bedrock/api/mpp/receipt`;
  await page.route(receipts, (route) => route.abort());
  await ask(page, "Sent twice");
  await page.getByText(/doesn’t have what it needs to check that reply/).waitFor();
  await idle(page);
  await page.unroute(receipts);
  await ask(page, "Again");
  await received(page, 2);
  await settled(3);
  assert.equal(server.state.settled[1].stream_id, "fixture-2");
  assert.deepEqual(await askedLeases(page), []);
});

test("a request refused over another reply leaves nothing saved once that reply is settled", async (t) => {
  const page = await openRelay(t, { set: breaks(1) });
  await start(page);
  await brokeOff(page);
  // Refused over that reply, which the app pays. The second try is refused for another reason.
  let asks = 0;
  await page.route(STREAM(), (route) =>
    ++asks === 2
      ? route.fulfill({ status: 422, json: { detail: "Reply limit too high." } })
      : route.continue(),
  );
  await ask(page, "Again");
  await page.getByText(/Reply limit too high/).waitFor();
  await idle(page);
  assert.equal(server.state.owing.size, 0);
  assert.deepEqual(await askedLeases(page), []);
});

for (const vault of [true, false]) {
  const kind = vault ? "vault" : "channel";
  test(`${kind}: another tab pays for a response that a closed tab never got`, async (t) => {
    const page = await openRelay(t, { vault });
    await funded(page, vault);
    await loseResponses(page);
    await lost(page, "Lost on the way");
    const next = await anotherTab(t, page);
    await page.close();
    await askThere(next, "Again", vault);
    await received(next);
    await settled(3);
    assert.equal(server.state.settled[1].stream_id, "fixture-2");
    assert.equal(server.state.owing.size, 0);
    await noDebts(next, vault, "nothing left to pay");
  });

  test(`${kind}: the numbers are saved while the request is still out, and hold none of its words`, async (t) => {
    const page = await openRelay(t, { vault });
    await funded(page, vault);
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await page.route(STREAM(), async (route) => {
      await held;
      await route.continue();
    });
    await ask(page, "Quixotic zeppelin");
    await page.getByText(/Waiting for relay/).first().waitFor();
    await until(async () => (await debts(page, vault)).length, "the saved request");
    const rows = await saved(page);
    const [{ asked }] = await debts(page, vault);
    assert.equal(asked.streamId, "");
    assert.equal(server.state.streams.length, 1, "the relay has not seen it yet");
    assert.doesNotMatch(JSON.stringify(rows), /Quixotic|zeppelin/i);
    release();
    await received(page, 2);
    await settled(2);
    await noDebts(page, vault, "nothing left to pay");
  });

  test(`${kind}: a request the relay refused leaves nothing saved, unlike one that a tunnel failed`, async (t) => {
    const page = await openRelay(t, { vault });
    await funded(page, vault);
    let answer = { status: 422, json: { detail: "Reply limit too high." } };
    await page.route(STREAM(), (route) => route.fulfill(answer));
    await ask(page, "Again");
    await page.getByText(vault ? /Reply limit too high/ : /Reply interrupted/).waitFor();
    await idle(page);
    await noDebts(page, vault, "nothing saved");
    answer = { status: 502, contentType: "text/html", body: "<h1>Bad gateway</h1>" };
    await ask(page, "Again");
    await until(async () => (await debts(page, vault)).length === 1, "its numbers to stay");
    await idle(page);
    assert.equal((await debts(page, vault)).length, 1);
  });
}

test("an unanswered request keeps its numbers while the refusal of the next one is lost", async (t) => {
  const page = await openRelay(t, {});
  await funded(page);
  await loseResponses(page, 2);
  await lost(page, `A long message that the relay runs. ${"And more of it. ".repeat(20)}`);
  const [first] = await askedLeases(page);
  // The relay refuses this one, since the first is owed, and the refusal is lost too.
  await lost(page, "Short");
  assert.equal(server.state.refused.length, 1);
  assert.equal(server.state.streams.length, 2);
  const [second] = await askedLeases(page);
  assert.deepEqual(second.asked.rivals, [first.asked]);
  await ask(page, "Again");
  await received(page, 2);
  await settled(3);
  assert.equal(server.state.settled[1].stream_id, "fixture-2");
});

test("a lost response on a lease that still carries an unsent voucher is paid too", async (t) => {
  const page = await openRelay(t, {});
  await refuseFinalVoucher(page);
  await start(page);
  await idle(page);
  await loseResponses(page);
  // This request delivers the first reply's voucher, then runs and is charged.
  await lost(page, "Lost on the way");
  await owed();
  await ask(page, "Again");
  await received(page, 2);
  await settled(2);
  assert.equal(server.state.owing.size, 0);
  assert.deepEqual(
    server.state.settled.map((s) => [s.stream_id, s.total]),
    [
      ["fixture-2", "full"],
      ["fixture-3", "full"],
    ],
  );
});

for (const vault of [true, false]) {
  const kind = vault ? "vault" : "channel";
  for (const [name, lie, says] of LIES)
    test(`${kind}: a lost response's receipt that ${name} gets nothing signed`, async (t) => {
      const page = await openRelay(t, { vault });
      await funded(page, vault);
      await loseResponses(page);
      Object.assign(server.state, lie);
      await lost(page, "Lost on the way");
      const before = signed(vault).length;
      await ask(page, "Again");
      await page.getByText(says).waitFor();
      assert.equal(signed(vault).length, before);
      if (vault) assert.deepEqual(await askedLeases(page), []);
    });

  test(`${kind}: a relay that names a reply already paid gets nothing for the unanswered request`, async (t) => {
    const page = await openRelay(t, { vault });
    await funded(page, vault);
    // The relay never gets this one, so it has no reply to charge for.
    await page.route(STREAM(), (route) => route.abort(), { times: 1 });
    await lost(page, "Never sent");
    const [sent] = server.state.streams;
    server.state.owing.set("fixture-1", {
      key: sent.client_ed25519_pk_hex,
      stream_id: "fixture-1",
      full: 9 * FULL,
      amount: FULL,
    });
    const before = signed(vault).length;
    await ask(page, "Again");
    await page.getByText(/doesn’t have what it needs to check that reply/).waitFor();
    assert.equal(signed(vault).length, before);
    if (vault) assert.equal((await askedLeases(page))[0].asked.streamId, "");
  });
}

// A relay refuses a key that owes it, so a charge is paid on the way out of the vault if it can be.

const UNPAID = /Exit countdown started · A relay may still be owed for an earlier reply/;

async function openVault(page) {
  await page.getByRole("button", { name: /^Vault · / }).click();
  return dialog(page);
}
async function requestExit(page) {
  const drawer = (await dialog(page).count()) ? dialog(page) : await openVault(page);
  await drawer.getByText("Emergency withdrawal").click();
  await button(drawer, "Request exit").click();
  await drawer.getByText(/^in about 35 min/).waitFor({ timeout: 12_000 });
  return drawer;
}
const activity = async (page) => {
  await button(dialog(page), "Close panel").click();
  await button(page, "Activity").click();
  return dialog(page);
};

test("leaving the vault pays what an earlier reply still owes", async (t) => {
  const page = await openRelay(t, { set: breaks(1) });
  await start(page);
  await brokeOff(page);
  await requestExit(page);
  assert.deepEqual(outcomes(), [{ total: "full", amount: FULL }]);
  assert.equal(server.state.owing.size, 0);
  const log = await activity(page);
  await log.getByText("Exit countdown started").waitFor();
  assert.doesNotMatch(await log.innerText(), UNPAID);
});

test("a reply paid on the way out loses its old error, even if the exit then fails", async (t) => {
  const page = await openRelay(t, { set: breaks(1) });
  await start(page);
  await brokeOff(page);
  await page.evaluate(async () => {
    (await import("/tests/ledger.mjs")).testLedger.failExitOnce = true;
  });
  await page.getByRole("button", { name: /^Vault · / }).click();
  const drawer = dialog(page);
  await drawer.getByText("Emergency withdrawal").click();
  await button(drawer, "Request exit").click();
  await drawer.getByText(/Test network interruption/).waitFor();
  assert.deepEqual(outcomes(), [{ total: "full", amount: FULL }]);
  await button(drawer, "Close panel").click();
  await receipt(page).waitFor();
  assert.equal(await page.getByText("network error").count(), 0);
});

for (const [name, path] of [
  ["gives no receipt", "receipt"],
  ["never answers the voucher", "voucher"],
]) {
  test(`a relay that ${name} doesn't hold up the exit`, async (t) => {
    const page = await openRelay(t, { set: breaks(1) });
    await start(page);
    await brokeOff(page);
    await page.route(`${server.origin}/bedrock/api/mpp/${path}`, (route) =>
      path === "receipt" ? route.abort() : new Promise(() => {}),
    );
    await requestExit(page);
    assert.equal(server.state.settled.length, 0);
    await (await activity(page)).getByText(UNPAID).waitFor();
  });
}

test("a settlement that outlasts the exit's time limit signs nothing afterwards", async (t) => {
  const page = await openRelay(t, { set: breaks(1) });
  await start(page);
  await brokeOff(page);
  let asked = 0;
  let answer;
  const slow = new Promise((resolve) => (answer = resolve));
  // The first answer shows there is a charge. The one it would be signed from comes too late.
  await page.route(`${server.origin}/bedrock/api/mpp/receipt`, async (route) => {
    if (++asked > 1) await slow;
    await route.continue();
  });
  const before = signed(true);
  await requestExit(page);
  answer();
  await delay(1000);
  assert.equal(asked, 2);
  assert.deepEqual(signed(true), before);
});

test("on the way out, a relay caught overcharging is paid nothing more", async (t) => {
  const page = await openRelay(t, { set: breaks(1) });
  await start(page);
  await brokeOff(page);
  // A second reply breaks off too, on another lease. The relay doesn't ask for the first.
  server.state.owing.clear();
  breaks(1)(server.state);
  await ask(page, "Again");
  await until(() => server.state.streams.length === 2, "the second reply");
  await idle(page);
  await until(async () => (await owedLeases(page)).length === 2, "both replies on their leases");
  server.state.receipts.get("fixture-1").turn_tokens += 500;
  const before = signed(true);
  await requestExit(page);
  assert.deepEqual(signed(true), before);
  await (await activity(page)).getByText(UNPAID).waitFor();
});

test("leaving signs nothing for a receipt that doesn't check out", async (t) => {
  const page = await openRelay(t, { set: (s) => (breaks(1)(s), (s.inflate = 500)) });
  await start(page);
  await brokeOff(page);
  const before = signed(true).length;
  await requestExit(page);
  assert.equal(signed(true).length, before);
  await (await activity(page)).getByText(UNPAID).waitFor();
});

test("leaving says a relay may be owed for a request that got no answer", async (t) => {
  const page = await openRelay(t, {});
  await funded(page);
  await loseResponses(page);
  await lost(page, "Lost on the way");
  const before = signed(true).length;
  await requestExit(page);
  assert.equal(signed(true).length, before);
  await (await activity(page)).getByText(UNPAID).waitFor();
});

test("leaving pays a reply without suspecting the message that was refused over it", async (t) => {
  const page = await openRelay(t, { set: breaks(1) });
  await start(page);
  await brokeOff(page);
  server.state.receiptDown = Infinity;
  await ask(page, "Again");
  await page.getByText(/didn’t return that reply’s receipt/).waitFor();
  await idle(page);
  assert.deepEqual(await askedLeases(page), []);
  server.state.receiptDown = 0;
  await requestExit(page);
  assert.deepEqual(outcomes(), [{ total: "full", amount: FULL }]);
  const log = await activity(page);
  await log.getByText("Exit countdown started").waitFor();
  assert.doesNotMatch(await log.innerText(), UNPAID);
  await noDebts(page, true, "nothing left to pay");
});

test("leaving the vault lets a reply in another open tab run on", async (t) => {
  const page = await openRelay(t, { set: (s) => (s.cadence = 1) });
  const release = holdReplies();
  await start(page);
  await prose(page).getByText("Test").waitFor();
  await until(() => signed(true).length === 1, "the first piece's voucher");
  const next = await anotherTab(t, page);
  const chain = await page.evaluate(async () => (await import("/tests/ledger.mjs")).snapshot());
  await next.evaluate(async (json) => (await import("/tests/ledger.mjs")).adopt(json), chain);
  await requestExit(next);
  // The relay takes a question about this reply's receipt as its buyer leaving.
  assert.deepEqual(server.state.receiptRequests, []);
  release();
  await received(page);
  await settled(1);
  assert.deepEqual(outcomes(), [{ total: "full", amount: FULL }]);
});

test("leaving signs nothing for a broken-off reply that carries no charge", async (t) => {
  const page = await openRelay(t, { usage: NO_USAGE, set: breaks(1) });
  await start(page);
  await page.getByText(LEFT).waitFor();
  await idle(page);
  const before = signed(true).length;
  await requestExit(page);
  assert.equal(signed(true).length, before);
  const log = await activity(page);
  await log.getByText("Exit countdown started").waitFor();
  assert.doesNotMatch(await log.innerText(), UNPAID);
});

for (const vault of [true, false])
  test(`${vault ? "vault" : "channel"}: what is saved to settle a reply holds none of its words`, async (t) => {
    const page = await openRelay(t, {
      vault,
      set: (s) => Object.assign(s, { cadence: 1, reply: "Marigold lighthouse", thinking: "" }),
    });
    holdReplies();
    await start(page, "Quixotic zeppelin", { vault });
    await prose(page).getByText("Marigold").waitFor();
    await until(() => signed(vault).length === 1, "the first piece's voucher");
    const rows = await saved(page);
    const [{ openCharge, channel }] = await debts(page, vault);
    assert.equal(openCharge.streamId, "fixture-1");
    assert.deepEqual(
      Object.keys(openCharge).sort(),
      [
        "bytes",
        "limit",
        "maxNewTokens",
        "modelSlot",
        "price",
        "priorAmount",
        "rates",
        "streamId",
        ...(vault ? ["vaultContractId"] : ["priorTokens", "turnIndex"]),
      ].sort(),
    );
    assert.doesNotMatch(JSON.stringify(rows), /Quixotic|zeppelin|Marigold|lighthouse/i);
    if (!vault) assert.equal(channel.key, undefined, "only the voucher key's public half");
  });

test("channel: what a closed tab owes is never signed for with another key", async (t) => {
  const page = await openRelay(t, { vault: false, set: breaks(1) });
  await start(page, "Hello", { vault: false });
  await brokeOff(page);
  await page.evaluate(() => localStorage.removeItem("bitsoroban_testnet_session_secret_v1"));
  const next = await anotherTab(t, page);
  await page.close();
  await next.route(STREAM(), (route) =>
    route.request().postDataJSON().channel_id
      ? route.fulfill({
          status: 402,
          json: { error_code: "final_charge_unpaid", unpaid_stream_id: "fixture-1" },
        })
      : route.continue(),
  );
  const before = signed(false);
  await askThere(next, "Again", false);
  await next.getByText(/doesn’t have what it needs to check that reply/).waitFor();
  assert.deepEqual(signed(false), before);
});

for (const [name, change, says] of [
  ["of another reply", { stream_id: "fixture-9" }, /didn’t return that reply’s receipt/],
  ["with no trace root", { trace_root: "0".repeat(64) }, /doesn’t match the reply that arrived/],
]) {
  test(`a receipt ${name}, fetched to settle a debt, is not signed`, async (t) => {
    const page = await openRelay(t, { set: breaks(1) });
    await start(page);
    await brokeOff(page);
    await page.route(`${server.origin}/bedrock/api/mpp/receipt`, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), ...change } });
    });
    await ask(page, "Again");
    await page.getByText(says).waitFor();
    await unsigned(page, true, 1);
  });
}

test("a relay that still asks after being paid is not asked a third time", async (t) => {
  const page = await openRelay(t, { set: breaks(1) });
  await start(page);
  await brokeOff(page);
  let requests = 0;
  await page.route(`${server.origin}/bedrock/api/mpp/stream`, (route) => {
    requests++;
    return route.fulfill({
      status: 402,
      contentType: "application/json",
      body: JSON.stringify({ error_code: "final_charge_unpaid", unpaid_stream_id: "fixture-1" }),
    });
  });
  await ask(page, "Again");
  await page.getByText(/another earlier reply still owes its final charge/).waitFor();
  await delay(300);
  assert.equal(requests, 2);
  assert.deepEqual(outcomes(), [{ total: "full", amount: FULL }]);
});

test("a channel request with no agreement is told of a debt without its reply", async (t) => {
  const rates = { ...USAGE_RATES, output_stroops_per_1m: 1_000_000_000_000 };
  const page = await openRelay(t, { vault: false, rates, set: (s) => (s.strayDebt = true) });
  await start(page, "Hello", { vault: false });
  await page.getByText(/but didn’t say for which reply/).waitFor();
  await idle(page);
  assert.deepEqual(server.state.signed, [false]);
  assert.equal(server.state.vouchers.length, 0);
  assert.deepEqual(server.state.receiptRequests, []);
});

test("a fetched receipt may count unseen pieces only as far as its own reply allows", async () => {
  const lib = await server.loadModule("/src/lib/finalCharge.ts");
  const seen = { text: " Héllo ", tokens: 2, maxNewTokens: 100 };
  const fair = (turn_tokens, full_text = "Héllo world", change = {}) =>
    lib.fairCount({ turn_tokens, full_text }, { ...seen, ...change });
  // "Héllo world" is 12 bytes, so it can hold 76 pieces at most.
  assert.equal(fair(2), true);
  assert.equal(fair(76), true);
  assert.equal(fair(77), false);
  assert.equal(fair(50, "Héllo world", { maxNewTokens: 50 }), true);
  assert.equal(fair(50, "Héllo world", { maxNewTokens: 49 }), false);
  assert.equal(fair(3, "Hello world"), false);
  assert.equal(fair(1), false);
  assert.equal(fair(2.5), false);
});

test("changed rates are read again, and the next message uses them", async (t) => {
  const page = await openRelay(t);
  const changed = { ...USAGE_RATES, cache_read_stroops_per_1m: 40_000_000 };
  server.state.bedrockModels[0].usage_rates = changed;
  await start(page);
  await page.getByText(/The relay changed its usage rates/).waitFor();
  assert.equal(server.state.streams.length, 0);
  assert.equal(server.state.vault.vouchers.length, 0);
  await delay(600);
  await ask(page, "Hello again");
  await received(page);
  assert.deepEqual(server.state.streams[0].usage_rates, changed);
  await settled(1);
});

for (const vault of [true, false])
  test(`${vault ? "vault" : "channel"}: a relay that changes its list of models is still paid`, async (t) => {
    const page = await openRelay(t, { vault });
    await funded(page, vault);
    // A restart with one more model does this.
    server.state.catalogRoot = "ab".repeat(32);
    await ask(page, "A whole reply");
    await received(page, 2);
    await settled(2);
    server.state.catalogRoot = "cd".repeat(32);
    await loseResponses(page);
    await lost(page, "One without an answer");
    await owed();
    await ask(page, "Again");
    await settled(4);
    await idle(page);
    assert.ok(outcomes().every((o) => o.total === "full"), JSON.stringify(outcomes()));
    assert.equal(server.state.owing.size, 0);
    await noDebts(page, vault, "nothing left to pay");
  });

for (const [code, says] of [
  ["final_charge_unpaid", /but didn’t say for which reply/],
  ["app_update_required", /now requires a final charge/],
]) {
  test(`${code} is explained, and nothing is signed or retried`, async (t) => {
    const page = await openRelay(t);
    let requests = 0;
    await page.route(`${server.origin}/bedrock/api/mpp/stream`, (route) => {
      requests++;
      return route.fulfill({
        status: 402,
        contentType: "application/json",
        body: JSON.stringify({ error: code, error_code: code, detail: "Fixture refusal" }),
      });
    });
    await start(page);
    await page.getByText(says).waitFor();
    await delay(300);
    assert.equal(requests, 1);
    assert.equal(server.state.vault.vouchers.length, 0);
  });
}

// A buyer who stops a reply or loses the connection still owes its input and hidden thinking.

const STOPPED = 1_355_000; // One piece and the same 541 units.
const EARLIER = /Getting the final cost of an earlier reply first/;
const RECEIPTS = () => `${server.origin}/bedrock/api/mpp/receipt`;
const finals = (vault) =>
  (vault ? server.state.vault.vouchers : server.state.vouchers).filter(
    (v) => !/^0+$/.test(v.trace_root_hex),
  );

/** Replies go quiet after `pieces` pieces, until their buyer leaves. */
const quiet =
  (pieces = 1) =>
  (state) =>
    Object.assign(state, { pauseAfter: pieces, cadence: 1 });

/** Keeps the relay busy with the replies whose buyer left, until this is called. */
function holdClosing() {
  let close;
  server.state.closing = new Promise((resolve) => (close = resolve));
  return close;
}
/** Stops a reply that went quiet. The ones after it run through. */
async function stopReply(page, turn = 1) {
  await prose(page, turn).getByText("Test").waitFor();
  server.state.pauseAfter = undefined;
  await button(page, "Stop").click();
}
async function leaveReply(page, turn = 1) {
  await stopReply(page, turn);
  await button(page, "Don’t wait").click();
  await page.getByText(LEFT).waitFor();
  await idle(page);
}
/** From a new chat, deletes the one before it. */
async function deleteChat(page) {
  await button(page, "Start new chat").click();
  await button(page, "Open chats").click();
  const old = dialog(page).locator(".sc-conversation").filter({ hasText: "Hello" });
  await button(old, "Chat actions").click();
  await button(old, "Delete chat").click();
  await button(old, "Confirm delete").click();
  await old.waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  await dialog(page).waitFor({ state: "hidden" });
}
const claimed = (page) =>
  page.evaluate(async () => {
    const { readMppChannel } = await import("/tests/ledger.mjs");
    return Number((await readMppChannel({ channelId: 81n })).channel.claimedAmountStroops);
  });

for (const vault of [true, false]) {
  const kind = vault ? "vault" : "channel";

  test(`${kind}: a stopped reply says that its final cost is coming, then pays it in full`, async (t) => {
    const phone = vault ? {} : { width: 390, height: 844 };
    const page = await openRelay(t, { vault, set: quiet(), ...phone });
    const close = holdClosing();
    await start(page, "Hello", { vault });
    await prose(page).getByText("Test").waitFor();
    const running = page.locator(".is-streaming, .is-live:text('Replying')");
    assert.ok(await running.count());
    await stopReply(page);
    const note = page.locator(".sc-final-cost");
    assert.match(await note.innerText(), /^Reply stopped\. Its final cost is on its way\./);
    assert.match(await note.innerText(), /You still pay for your input and the model’s thinking/);
    await button(page, "Don’t wait").waitFor();
    assert.equal(await running.count(), 0);
    assert.deepEqual(finals(vault), []);
    await fits(page);
    await capture(page, `final-charge-stopping-${kind}`);
    close();
    await received(page);
    await settled(1);
    assert.deepEqual(outcomes(), [{ total: "full", amount: STOPPED }]);
    assert.equal(await note.count(), 0);
    await page.getByText("Stopped", { exact: true }).waitFor();
    assert.equal(await prose(page).innerText(), "Test");
    await receipt(page).getByText("0.1355 USDC").waitFor();
    await receipt(page).click();
    const text = await bill(page).innerText();
    assert.match(text, /1 token at \$250\.00 \/ 1M[\s\S]*500 tokens at \$250\.00 \/ 1M/);
    assert.match(text, /You don’t pay for text you didn’t get/);
    await bill(page).getByText("Total").scrollIntoViewIfNeeded();
    await fits(page);
    await capture(page, `final-charge-stopped-${kind}`);
    await page.keyboard.press("Escape");
    await dialog(page).waitFor({ state: "hidden" });

    await ask(page, "Again");
    await received(page, 2);
    await settled(2);
    assert.deepEqual(outcomes()[1], { total: "full", amount: STOPPED + FULL });
    assert.deepEqual(server.state.refused, []);
  });

  test(`${kind}: a reply stopped before its first word still pays for the thinking`, async (t) => {
    const page = await openRelay(t, { vault, set: quiet(0) });
    const close = holdClosing();
    await start(page, "Hello", { vault });
    await page.getByText("Waiting for the first word…").waitFor();
    await button(page, "Stop").click();
    await page.getByText("The reply stopped before the first word.").waitFor();
    await page.locator(".sc-final-cost").waitFor();
    close();
    await settled(1);
    assert.deepEqual(outcomes(), [{ total: "full", amount: NO_TEXT }]);
    await receipt(page).getByText("0.13525 USDC").waitFor();
    await page.getByText("The reply stopped before the first word.").waitFor();
  });

  test(`${kind}: a wrong charge on a stopped reply is declined`, async (t) => {
    const page = await openRelay(t, { vault, cheat: "input", set: quiet() });
    await start(page, "Hello", { vault });
    await stopReply(page);
    await declined(page, /more input than this app sent/, { vault, streamed: 2_500, text: "Test" });
  });

  test(`${kind}: a stopped reply that its provider doesn't finish pays for what arrived`, async (t) => {
    const set = (s) => Object.assign(quiet()(s), { outlasts: true });
    const page = await openRelay(t, { vault, set });
    await start(page, "Hello", { vault });
    await stopReply(page);
    await received(page);
    await until(() => finals(vault).length === 1, "the final voucher");
    assert.equal(signed(vault).at(-1), 2_500);
    assert.equal(server.state.charges.size, 0);
    await ask(page, "Again");
    await received(page, 2);
    await settled(1);
    assert.deepEqual(outcomes(), [{ total: "full", amount: 2_500 + FULL }]);
    assert.deepEqual(server.state.refused, []);
  });

  // However the app leaves a reply, no voucher may fix its total before its cost is known.
  for (const [name, leave] of Object.entries({
    "that wasn’t waited for": leaveReply,
    "whose page was reloaded": async (page) => {
      await stopReply(page);
      await page.locator(".sc-final-cost").waitFor();
      await page.reload();
      await prose(page).getByText("Test").waitFor();
      await page.getByText("$250.00 / 1M tokens").first().waitFor();
    },
    "whose stop didn’t get through": async (page) => {
      await page.route(/\/stop$/, (route) => route.abort());
      await stopReply(page);
    },
  }))
    test(`${kind}: a stopped reply ${name} is paid with the next message`, async (t) => {
      const page = await openRelay(t, { vault, set: quiet() });
      const close = holdClosing();
      await start(page, "Hello", { vault });
      await leave(page);
      await page.getByText(LEFT).waitFor();
      await unsigned(page, vault, 1);
      await ask(page, "Again");
      await page.getByText(EARLIER).first().waitFor();
      assert.deepEqual(finals(vault), []);
      close();
      await received(page, 2);
      await settled(2);
      assert.deepEqual(server.state.refused, ["final_charge_unpaid"]);
      assert.deepEqual(outcomes(), [
        { total: "full", amount: STOPPED },
        { total: "full", amount: vault ? FULL : STOPPED + FULL },
      ]);
      await receipt(page).getByText("0.1355 USDC").waitFor();
      assert.equal(await page.getByText(LEFT).count(), 0);
    });

  test(`${kind}: a reply that wasn’t waited for is paid from a new chat`, async (t) => {
    const page = await openRelay(t, { vault, set: quiet() });
    const close = holdClosing();
    await start(page, "Hello", { vault });
    await leaveReply(page);
    await button(page, "Start new chat").click();
    await ask(page, "Other");
    if (!vault) await approve(page);
    await page.getByText(EARLIER).first().waitFor();
    close();
    await received(page);
    await settled(2);
    assert.deepEqual(outcomes(), [
      { total: "full", amount: STOPPED },
      { total: "full", amount: FULL },
    ]);
  });

  test(`${kind}: a dropped connection is given as long as the relay may take`, async (t) => {
    const page = await openRelay(t, { vault, set: quiet(), clock: true });
    const close = holdClosing();
    await start(page, "Hello", { vault });
    await prose(page).getByText("Test").waitFor();
    [...server.state.running.values()][0].cut();
    await page.getByText("The reply broke off. Its final cost is on its way.").first().waitFor();
    await until(() => server.state.receiptRequests.length, "the receipt request");
    await page.clock.fastForward(35_000);
    await delay(200);
    close();
    await received(page);
    await settled(1);
    assert.deepEqual(outcomes(), [{ total: "full", amount: STOPPED }]);
    assert.deepEqual(server.state.receiptRequests, ["fixture-1"]);
  });
}

test("a deleted chat leaves what its last reply owes to the next one", async (t) => {
  const page = await openRelay(t, { set: quiet() });
  const close = holdClosing();
  await start(page);
  await leaveReply(page);
  await deleteChat(page);
  close();
  await ask(page, "Other");
  await received(page);
  await settled(2);
  assert.deepEqual(outcomes(), [
    { total: "full", amount: STOPPED },
    { total: "full", amount: FULL },
  ]);
});

test("a reply can still be paid for after its lease has run out", async (t) => {
  const page = await openRelay(t, { set: quiet() });
  const close = holdClosing();
  await start(page);
  await leaveReply(page);
  close();
  await advance(page, 500);
  const drawer = await openVault(page); // Reads the ledger, and drops leases that are over.
  await button(drawer, "Withdraw 5 USDC").waitFor();
  await button(drawer, "Close panel").click();
  await ask(page, "Again");
  await received(page, 2);
  await settled(2);
  assert.equal(server.state.settled[0].stream_id, "fixture-1");
  assert.deepEqual(outcomes()[0], { total: "full", amount: STOPPED });
});

test("a withdrawal waits for a stopped reply's cost, and returns the rest", async (t) => {
  const page = await openRelay(t, { set: quiet() });
  const close = holdClosing();
  await start(page);
  await leaveReply(page);
  await page.getByText(/That is paid with your next message .*, or when you withdraw\.$/).waitFor();
  const drawer = await openVault(page);
  await drawer.getByRole("button", { name: /^Withdraw \d/ }).click();
  await drawer.getByText(EARLIER).waitFor();
  assert.equal(server.state.vault.withdrawals.length, 0);
  await fits(page);
  await capture(page, "final-charge-withdrawal");
  close();
  await drawer.getByText(/returned to your wallet/).waitFor();
  assert.deepEqual(outcomes(), [{ total: "full", amount: STOPPED }]);
  assert.equal(server.state.owing.size, 0);
  const [{ max_withdraw_amount }] = server.state.vault.withdrawals;
  assert.equal(max_withdraw_amount, 50_000_000 - STOPPED);
  const log = await activity(page);
  await log.getByText(/returned to your wallet/).waitFor();
  assert.doesNotMatch(await log.innerText(), /may still be owed/);
});

test("a withdrawal goes on when what is owed can't be checked, and leaves that to the provider", async (t) => {
  const page = await openRelay(t, { set: quiet() });
  const close = holdClosing();
  await start(page);
  await leaveReply(page);
  close();
  await page.route(RECEIPTS(), (route) => route.abort());
  const drawer = await openVault(page);
  await drawer.getByRole("button", { name: /^Withdraw \d/ }).click();
  await drawer.getByText(/returned to your wallet/).waitFor();
  assert.deepEqual(finals(true), []);
  const [{ max_withdraw_amount }] = server.state.vault.withdrawals;
  assert.equal(max_withdraw_amount, 50_000_000 - STOPPED);
  const log = await activity(page);
  await log.getByText(/returned to your wallet · A relay may still be owed/).waitFor();
});

test("the emergency exit cuts short a withdrawal that is paying, which then signs nothing", async (t) => {
  const page = await openRelay(t, { set: quiet() });
  const close = holdClosing();
  await start(page);
  await leaveReply(page);
  close();
  let asked = 0;
  let answer;
  const slow = new Promise((resolve) => (answer = resolve));
  // The withdrawal asks first. The exit asks next, and gets no answer at all.
  await page.route(RECEIPTS(), async (route) => {
    if (++asked === 2) return;
    await slow;
    await route.continue();
  });
  const drawer = await openVault(page);
  await drawer.getByRole("button", { name: /^Withdraw \d/ }).click();
  await drawer.getByText(EARLIER).waitFor();
  await until(() => asked, "the receipt request");
  await drawer.getByText("Emergency withdrawal").click();
  await button(drawer, "Request exit").click();
  await until(() => asked === 2, "the exit's own request");
  answer();
  await drawer.getByText(/^in about 35 min/).waitFor({ timeout: 12_000 });
  assert.deepEqual(finals(true), []);
  assert.equal(server.state.vault.withdrawals.length, 0);
});

test("a message to one provider doesn't wait for another that is still billing", async (t) => {
  // The vault holds one lease of this size, so the next one needs the first one's rest.
  const set = (s) => (quiet()(s), (s.vault.defaultLease = 30_000_000));
  const page = await openRelay(t, { set });
  const close = holdClosing();
  await start(page);
  await leaveReply(page);
  await page.locator(".sc-model-trigger").click();
  await page.getByRole("menuitemradio", { name: /Qwen3 30B/ }).click();
  await ask(page, "Again");
  await received(page);
  assert.equal(server.state.running.size, 1, "the relay is still billing");
  // That answer settled nothing with the first provider.
  await page.getByText(LEFT).waitFor();
  await page.locator(".sc-model-trigger").click();
  await page.getByRole("menuitemradio", { name: /Sonnet/ }).click();
  await ask(page, "Back again");
  await page.getByText(EARLIER).first().waitFor();
  close();
  await received(page, 3);
  await settled(2);
  assert.deepEqual(outcomes()[0], { total: "full", amount: STOPPED });
  assert.equal(await page.getByText(LEFT).count(), 0);
});

for (const [name, wait] of Object.entries({
  "a stopped reply": stopReply,
  "a withdrawal": async (page) => {
    await leaveReply(page);
    const drawer = await openVault(page);
    await drawer.getByRole("button", { name: /^Withdraw \d/ }).click();
    await drawer.getByText(EARLIER).waitFor();
  },
}))
  test(`the emergency exit doesn't sit out ${name} that waits for a relay`, async (t) => {
    const page = await openRelay(t, { set: quiet() });
    const close = holdClosing();
    await start(page);
    await wait(page);
    const drawer = await requestExit(page);
    assert.equal(server.state.running.size, 1, "the relay is still billing");
    assert.equal(server.state.vault.withdrawals.length, 0);
    assert.deepEqual(finals(true), []);

    // What stayed unpaid is payable from the next vault too.
    close();
    await advance(page, 500);
    await button(drawer, "Close panel").click();
    await button(await openVault(page), "Finalize exit").click();
    await dialog(page).getByText("Fund once. Chat with every model.").waitFor();
    await button(dialog(page), "Close panel").click();
    await button(page, "Start new chat").click();
    await start(page, "Again");
    await received(page);
    await settled(2);
    assert.deepEqual(outcomes(), [
      { total: "full", amount: STOPPED },
      { total: "full", amount: FULL },
    ]);
  });

for (const [name, wait] of Object.entries({
  "a stopped reply": stopReply,
  "a settlement": async (page) => {
    await leaveReply(page);
    await button(page, "Settle").click();
    await button(dialog(page), "Settle channel").click();
    await page.getByText(EARLIER).first().waitFor();
  },
}))
  test(`the emergency refund doesn't sit out ${name} that waits for a relay`, async (t) => {
    const page = await openRelay(t, { vault: false, set: quiet() });
    const close = holdClosing();
    await start(page, "Hello", { vault: false });
    await wait(page);
    await page.locator(".sc-channel-key").click();
    await button(dialog(page), "Claim emergency refund").click();
    await page.getByText(/This channel expired and was refunded/).waitFor();
    assert.equal(server.state.running.size, 1, "the relay is still billing");
    assert.deepEqual(finals(false), []);

    // What stayed unpaid is payable from the next chat, also once this one is gone.
    close();
    await deleteChat(page);
    await ask(page, "Again");
    await approve(page);
    await received(page);
    await settled(2);
    assert.deepEqual(outcomes(), [
      { total: "full", amount: STOPPED },
      { total: "full", amount: FULL },
    ]);
    await noDebts(page, false, "nothing left to pay");
  });

for (const vault of [true, false])
  for (const about of ["receipt", "voucher"])
    test(`${vault ? "vault: the exit" : "channel: the refund"} doesn't sit out a relay that says nothing about a ${about}`, async (t) => {
      const page = await openRelay(t, { vault, set: quiet() });
      const close = holdClosing();
      await start(page, "Hello", { vault });
      await leaveReply(page);
      close();
      let asked = 0;
      await page.route(`${server.origin}/bedrock/api/mpp/${about}`, () => void asked++);
      await ask(page, "Again");
      await until(() => asked, `the ${about} request`);
      // Well before that request would time out by itself.
      const soon = { timeout: 3_000 };
      if (vault) {
        const drawer = await openVault(page);
        await drawer.getByText("Emergency withdrawal").click();
        await button(drawer, "Request exit").click();
        await drawer.getByText("Checking for unpaid replies…").waitFor(soon);
      } else {
        await page.locator(".sc-channel-key").click();
        // Further away once there is a receipt to settle from.
        if (about === "voucher") {
          await button(dialog(page), "Inspect channel").click();
          await dialog(page).locator(".sc-hatch summary").click();
        }
        await button(dialog(page), "Claim emergency refund").click();
        await page.getByText(/This channel expired and was refunded/).waitFor(soon);
      }
      assert.equal(server.state.streams.length, 1, "the message never ran");
    });

for (const [name, spoil, paid] of [
  ["gets the cost of its last reply first", undefined, FULL + STOPPED],
  ["pays for what arrived of a reply its provider didn't finish", "outlasts", FULL + 2_500],
  // The relay's word is needed for that cost only, not for the replies before it.
  ["pays for the replies before it when the relay is gone", "gone", FULL],
  ["says once that a charge was wrong, then leaves it out", "wrong", FULL + 2_500],
])
  test(`channel: settling ${name}`, async (t) => {
    const page = await openRelay(t, { vault: false });
    await funded(page, false);
    quiet()(server.state);
    if (spoil === "wrong") server.state.cheat = "input";
    server.state.outlasts = spoil === "outlasts";
    const close = holdClosing();
    await ask(page, "Again");
    await leaveReply(page, 2);
    await page.getByText(/That is paid with your next message .*, or when you settle\.$/).waitFor();
    const settle = async () => {
      await button(page, "Settle").click();
      await button(dialog(page), "Settle channel").click();
    };
    if (spoil === "gone") await page.route(RECEIPTS(), (route) => route.abort());
    else {
      await button(page, "Settle").click();
      await dialog(page).getByText(/final cost of your last reply is added first/).waitFor();
      await capture(page, "final-charge-settle-left");
      await button(dialog(page), "Cancel").click();
    }
    await settle();
    if (!spoil) await page.getByText(EARLIER).first().waitFor();
    close();
    if (spoil === "wrong") {
      await page.getByText(/billed more input than this app sent/).first().waitFor();
      await idle(page);
      await settle();
    }
    await page.getByText(/^The provider was paid/).waitFor();
    assert.equal(await claimed(page), paid);
  });

test("channel: a top-up goes through while a reply is unpaid, which the next message then pays", async (t) => {
  const page = await openRelay(t, { vault: false, set: breaks(1) });
  await start(page, "Hello", { vault: false });
  await brokeOff(page);
  await button(page, "Top up").click();
  await button(dialog(page), "Confirm top-up").click();
  await until(() => server.state.toppedUp.length === 1, "the top-up");
  await dialog(page).waitFor({ state: "detached" });
  await ask(page, "Again");
  await received(page, 2);
  await settled(2);
  assert.ok(outcomes().every((o) => o.total === "full"));
  assert.equal(server.state.streams[1].deposit_stroops, server.state.toppedUp[0].new_deposit_stroops);
});

test("channel: settling says that a message without an answer isn't included", async (t) => {
  const page = await openRelay(t, { vault: false });
  await funded(page, false);
  const note = dialog(page).getByText(/A message got no answer, and what it may have cost isn’t included/);
  await button(page, "Settle").click();
  await button(dialog(page), "Settle channel").waitFor();
  assert.equal(await note.count(), 0);
  await button(dialog(page), "Cancel").click();
  await loseResponses(page);
  await lost(page, "Lost on the way");
  await idle(page);
  await button(page, "Settle").click();
  await note.waitFor();
  await fits(page);
});

test("channel: closing doesn't forget a message that ran after a reply nobody billed", async (t) => {
  const page = await openRelay(t, { vault: false });
  await funded(page, false);
  quiet()(server.state);
  server.state.outlasts = true;
  const close = holdClosing();
  await ask(page, "Again");
  await leaveReply(page, 2);
  close();
  await until(() => server.state.receipts.has("fixture-2"), "that reply's receipt");
  // The relay is owed nothing for it, so it runs the next message, and that answer gets lost.
  server.state.outlasts = false;
  await loseResponses(page);
  await lost(page, "Ran unheard");
  await idle(page);
  assert.deepEqual(server.state.refused, []);
  assert.equal(server.state.owing.size, 1);
  await button(page, "Settle").click();
  await button(dialog(page), "Settle channel").click();
  await page.getByText(/^The provider was paid/).waitFor();

  // The relay refuses the key until that message is paid, whichever chat asks.
  await button(page, "New chat").click();
  await ask(page, "Other");
  await approve(page);
  await received(page);
  assert.equal(server.state.owing.size, 0);
  assert.equal(server.state.streams.length, 4);
});

test("vault: a tab that comes back after another one paid for its reply doesn't call it unsigned", async (t) => {
  const page = await openRelay(t, { set: breaks(1) });
  await start(page);
  await brokeOff(page);
  await page.goto(`${server.origin}/starcast/polyfills.js`);
  const next = await anotherTab(t, page);
  await ask(next, "Again");
  await received(next);
  await settled(2);
  await page.goto(`${server.origin}/?`);
  await page.getByText(LEFT).waitFor();
  await ask(page, "Back again");
  await page.getByText("The provider has answered since, so nothing is owed for it.").waitFor();
  assert.equal(await page.getByText(/The final payment wasn’t signed/).count(), 0);
  await settled(3);
  assert.ok(outcomes().every((o) => o.total === "full"));
});

test("channel: a first reply without a receipt says what else settles the chat", async (t) => {
  const page = await openRelay(t, { vault: false, set: quiet() });
  const close = holdClosing();
  await start(page, "Hello", { vault: false });
  await leaveReply(page);
  close();
  await page.route(RECEIPTS(), (route) => route.fulfill({ status: 404, json: {} }));
  await button(page, "Settle").click();
  await button(dialog(page), "Settle channel").click();
  await page.getByText(/^The provider sent no final cost for this reply/).waitFor();
  assert.deepEqual(finals(false), []);
});

test("channel: a first reply without a charge settles for what arrived, whatever its receipt adds up to", async (t) => {
  const set = (s) => Object.assign(quiet()(s), { outlasts: true });
  const page = await openRelay(t, { vault: false, set });
  const close = holdClosing();
  await start(page, "Hello", { vault: false });
  await leaveReply(page);
  close();
  await page.route(RECEIPTS(), async (route) => {
    const response = await route.fetch();
    const more = { channel_cumulative_tokens: 900, tokens_streamed: 900 };
    await route.fulfill({ response, json: { ...(await response.json()), ...more } });
  });
  await button(page, "Settle").click();
  await button(dialog(page), "Settle channel").click();
  await page.getByText(/^The provider was paid/).waitFor();
  assert.equal(await claimed(page), 2_500);
});

// A channel's own tab can come back after another one has paid for its reply, and a browser that
// crashed brings a tab back as it was some time before.

const VOUCHERS = () => `${server.origin}/bedrock/api/mpp/voucher`;
const LOST = "[This message wasn’t saved]";
/** Leaves the app in this tab, which keeps its saved chats. */
const leave = (page) => page.goto(`${server.origin}/starcast/polyfills.js`);
/** The composer is there once the channel has been checked. */
async function comeBack(page) {
  await page.goto(`${server.origin}/?`);
  await message(page).waitFor();
  // The provider has been checked as well by the time one of these shows.
  const price = page.getByText("$250.00 / 1M tokens");
  await price.or(page.getByText(/Reply interrupted| for this reply/)).first().waitFor();
}
/** The latest message has its reply, and that is paid for. */
async function answered(page, text) {
  const last = page.locator("article").last();
  await last.locator(".sc-user").getByText(text).waitFor();
  await last.locator(".sc-receipt").waitFor();
  await idle(page);
}
/** Holds this tab's vouchers back until `arrive`. `sent` tells when it has sent one. */
async function holdVouchers(page) {
  let arrive, tell;
  const [held, sent] = [new Promise((r) => (arrive = r)), new Promise((r) => (tell = r))];
  await page.route(VOUCHERS(), async (route) => {
    tell();
    await held;
    await route.continue();
  });
  return { arrive, sent };
}
/** The tab's saved chats, once nothing more is being saved. */
async function save(page) {
  const read = () => page.evaluate(() => sessionStorage.getItem("starcast.tab.v1"));
  let now = await read();
  for (let last; now !== last; now = await read()) {
    last = now;
    await delay(300);
  }
  return now;
}
/** Keeps a copy of the channel's row in the browser, or puts it back. */
const rowCopy = (page, back = false) =>
  page.evaluate(async (back) => {
    const done = (r) => new Promise((resolve) => (r.onsuccess = () => resolve(r.result)));
    const db = await done(indexedDB.open("starcast.chat"));
    const store = () => db.transaction("settings", "readwrite").objectStore("settings");
    const id = (await done(store().getAllKeys())).find((k) => String(k).startsWith("channel:"));
    const row = await done(store().get(back ? "copy" : id));
    if (row) await done(store().put(row, back ? id : "copy"));
    db.close();
  }, back);
/** The browser never wrote this tab's latest changes to its disk, nor those to the row since a copy. */
async function crash(page, older) {
  await leave(page);
  await page.evaluate((chats) => sessionStorage.setItem("starcast.tab.v1", chats), older);
  await rowCopy(page, true);
  await comeBack(page);
}
/** What the relay turns down as wrong. */
function refusals(page) {
  const list = [];
  page.on("response", async (r) => {
    if ([400, 404, 409].includes(r.status())) list.push(`${r.status()} ${await r.text()}`);
  });
  return list;
}
async function settleChannel(page) {
  await button(page, "Settle").click();
  await button(dialog(page), "Settle channel").click();
  await page.getByText(/^The provider was paid/).waitFor();
}
/** A tab whose reply broke off is away while another one asks, and so pays for that reply. */
async function paidByAnotherTab(t, page) {
  await start(page, "Hello", { vault: false });
  await brokeOff(page);
  await leave(page);
  const next = await anotherTab(t, page);
  await start(next, "From another tab", { vault: false });
  await received(next);
  await settled(2);
  return next;
}

test("channel: a tab goes on from the reply that another one paid for meanwhile", async (t) => {
  const page = await openRelay(t, { vault: false, set: breaks(1) });
  const refused = refusals(page);
  const next = await paidByAnotherTab(t, page);
  await comeBack(page);
  await ask(page, "Again");
  await answered(page, "Again");
  await settled(3);
  assert.equal(await prose(page).innerText(), "Test answer", "with the piece that got lost");
  assert.equal(await page.getByText(LEFT).count(), 0);
  await receipt(page).getByText("0.13575 USDC").waitFor();
  await ask(next, "Once more");
  await received(next, 2);
  await settled(4);
  assert.deepEqual(
    outcomes().map((o) => o.amount),
    [FULL, FULL, 2 * FULL, 2 * FULL],
  );
  assert.equal(server.state.refused.length, 1, "only the other tab was asked to pay");
  const rows = (await saved(page)).channels;
  assert.deepEqual(
    rows.map((row) => row.paid.receipt.stream_id),
    ["fixture-3", "fixture-4"],
  );
  assert.doesNotMatch(JSON.stringify(rows), /Hello|Again|From another|Once more|Test answer/);
  await settleChannel(page);
  assert.equal(await claimed(page), 2 * FULL);
  assert.deepEqual(refused, []);
});

for (const [relay, spoil] of Object.entries({
  "is down": (page) => page.route("**/bedrock/**", (route) => route.abort()),
  "has another text for it": () => {
    server.state.receipts.get("fixture-1").full_text = "Not that reply";
  },
}))
  test(`channel: what another tab paid for settles when the relay ${relay}`, async (t) => {
    const page = await openRelay(t, { vault: false, set: breaks(1) });
    await paidByAnotherTab(t, page);
    await spoil(page);
    await page.goto(`${server.origin}/?`);
    await receipt(page).getByText("0.13575 USDC").waitFor();
    assert.equal(await prose(page).innerText(), "Test", "the piece that arrived");
    await settleChannel(page);
    assert.equal(await claimed(page), FULL);
  });

test("channel: a tab that returns while another one pays for its reply waits for that", async (t) => {
  const page = await openRelay(t, { vault: false, set: breaks(1) });
  await start(page, "Hello", { vault: false });
  await brokeOff(page);
  await leave(page);
  const next = await anotherTab(t, page);
  const { arrive, sent } = await holdVouchers(next);
  await start(next, "From another tab", { vault: false });
  await sent;

  const refused = refusals(page);
  await page.goto(`${server.origin}/?`);
  await page.locator(".sc-user").waitFor();
  await delay(1500);
  assert.equal((await message(page).count()) + (await button(page, "Settle").count()), 0);
  await page.getByText("Checking your channel…").waitFor();
  assert.ok((await debts(next, false))[0].paid, "saved before it was sent");
  arrive();
  await received(page);
  await settled(2);
  await ask(page, "Again");
  await received(page, 2);
  await received(next);
  assert.equal(server.state.refused.length, 1);
  assert.deepEqual(refused, []);
});

test("channel: a tab that returns signs nothing on a channel that another one is paying on", async (t) => {
  const page = await openRelay(t, { vault: false });
  const refused = refusals(page);
  await funded(page, false);
  await button(page, "Start new chat").click();
  breaks(1)(server.state);
  await start(page, "Other", { vault: false });
  await page.getByText(LEFT).waitFor();
  await idle(page);
  // The chat in front is checked first when the tab returns. The other one waits until it is opened.
  const open = (name) => page.getByRole("button", { name }).first().click();
  await open(/^Hello/);
  await save(page);
  await leave(page);
  const next = await anotherTab(t, page);
  const { arrive, sent } = await holdVouchers(next);
  await start(next, "From another tab", { vault: false });
  await sent;

  await comeBack(page);
  await ask(page, "Again");
  await page.getByText(/send a message there/).waitFor();
  assert.equal(finals(false).length, 1, "only the first reply's");
  arrive();
  await received(next);
  await ask(page, "Again");
  await received(page, 2);
  await open(/^Other/);
  await receipt(page).getByText("0.13575 USDC").waitFor();
  await ask(page, "And on");
  await received(page, 2);
  await settled(5);
  assert.equal(finals(false).length, 5, "each reply is paid once");
  assert.deepEqual(refused, []);
});

for (const [name, { fails, hands }] of Object.entries({
  "whose voucher never arrived": { fails: VOUCHERS, hands: true },
  "that couldn’t read the receipt": { fails: () => RECEIPTS() },
}))
  test(`channel: a tab pays by itself after another one ${name}`, async (t) => {
    const page = await openRelay(t, { vault: false, set: breaks(1) });
    const refused = refusals(page);
    await start(page, "Hello", { vault: false });
    await brokeOff(page);
    await leave(page);
    const next = await anotherTab(t, page);
    await next.route(fails(), (route) => route.abort());
    await start(next, "From another tab", { vault: false });
    await idle(next);
    assert.equal(server.state.owing.size, 1);
    await comeBack(page);
    // The other tab is still open, and signs no more on this channel.
    await ask(page, "Again");
    await received(page, 2);
    await idle(page);
    assert.equal(server.state.owing.size, 0);
    // A voucher that was signed goes along with the message. No other total is ever signed.
    assert.equal(server.state.refused.length, hands ? 1 : 2);
    assert.equal(await prose(page).innerText(), "Test answer");
    assert.deepEqual([...new Set(finals(false).map((v) => v.cumulative_amount_stroops))].sort(), hands ? [2 * FULL] : [FULL, 2 * FULL]);
    await ask(next, "Once more");
    await received(next);
    assert.deepEqual(refused, []);
  });

test("channel: a message without an answer isn't sent again once another tab has paid for its reply", async (t) => {
  const page = await openRelay(t, { vault: false });
  await funded(page, false);
  await loseResponses(page);
  await lost(page, "Lost on the way");
  await owed();
  await leave(page);
  const next = await anotherTab(t, page);
  await start(next, "From another tab", { vault: false });
  await received(next);
  await settled(3);
  await comeBack(page);
  await billed(page, 2);
  await page.locator(".sc-user").nth(1).getByText("Lost on the way").waitFor();
  await page.getByText("The reply stopped before the first word.").waitFor();
  assert.equal(await page.getByText(/Reply interrupted/).count(), 0);
  assert.equal(await message(page).inputValue(), "");
  await ask(page, "Again");
  await billed(page, 3);
  assert.equal(server.state.refused.length, 1);
});

async function forgets(page, reply, broken) {
  if (broken) breaks(1)(server.state);
  await ask(page, "Forgotten");
  if (!broken) return Promise.all([received(page, reply), settled(reply)]);
  await prose(page, reply).getByText("Test").waitFor();
  await page.getByText(LEFT).waitFor();
  await idle(page);
}
test("channel: a reload keeps the words of a message whose answer got lost", async (t) => {
  const page = await openRelay(t, { vault: false });
  await page.route(VOUCHERS(), (route) => route.abort());
  await start(page, "Hello", { vault: false });
  await page.getByText("0.13575 USDC").first().waitFor();
  await idle(page);
  await page.unroute(VOUCHERS());
  // This request brings the first reply's voucher along, so the relay runs it.
  await loseResponses(page, 1, true);
  await lost(page, "Ran unheard");
  await idle(page);
  await save(page);
  await comeBack(page);
  await ask(page, "Again");
  await billed(page, 3);
  assert.equal(server.state.owing.size, 0);
  await page.locator(".sc-user").nth(1).getByText("Ran unheard").waitFor();
  assert.equal(await page.getByText(LOST).count(), 0);
});

async function midReply(page, row) {
  Object.assign(server.state, { cadence: 1, delay: 250, reply: "One two three four five six" });
  await ask(page, "Forgotten");
  await until(() => signed(false).length === 3, "two pieces' vouchers");
  if (row) await rowCopy(page);
  const older = await page.evaluate(() => sessionStorage.getItem("starcast.tab.v1"));
  await until(() => signed(false).length === 6, "more of them");
  return older;
}
/** Returns the chat as it was around its second message, and goes on with it until the crash. */
const CRASHES = {
  "before a reply that broke off": async (page) => {
    const older = await save(page);
    await forgets(page, 2, true);
    return older;
  },
  "in the middle of a reply": (page) => midReply(page),
  "in the middle of a reply, like its row,": (page) => midReply(page, true),
  "before a reply that was paid": async (page) => {
    const older = await save(page);
    await forgets(page, 2);
    return older;
  },
  "two replies earlier": async (page) => {
    const older = await save(page);
    await forgets(page, 2);
    await forgets(page, 3);
    return older;
  },
  "two replies earlier, of which one is unpaid,": async (page) => {
    const older = await save(page);
    await forgets(page, 2);
    await forgets(page, 3, true);
    return older;
  },
  "while its message was on the way": async (page) => {
    let go;
    const out = new Promise((resolve) => (go = resolve));
    await page.route(STREAM(), async (route) => (await out, route.continue()), { times: 1 });
    await ask(page, "Forgotten");
    await until(async () => (await debts(page, false)).length, "the saved request");
    const older = await save(page);
    go();
    await received(page, 2);
    await settled(2);
    return older;
  },
};
for (const [when, forget] of Object.entries(CRASHES))
  for (const settles of [false, true])
    test(`channel: a chat restored as it was ${when} can still ${settles ? "settle" : "go on"}`, async (t) => {
      const page = await openRelay(t, { vault: false });
      const refused = refusals(page);
      await funded(page, false);
      const older = await forget(page);
      await crash(page, older);
      const draft = await message(page).inputValue();
      const untrue = await page.getByText(/before the first word|\b0 tokens/).allInnerTexts();
      Object.assign(server.state, { delay: 0, reply: "Test answer" });
      if (settles) await settleChannel(page);
      else {
        await ask(page, "Again");
        await answered(page, "Again");
        const known = /^(in|while) /.test(when) ? "Forgotten" : LOST;
        await page.locator(".sc-user").nth(1).getByText(known).waitFor();
        const text = when.includes("middle") ? /^One two three/ : /^Test answer$/;
        assert.match(await prose(page, 2).innerText(), text);
      }
      assert.equal(draft, "", "nothing to send again");
      assert.deepEqual(untrue, [], "what arrived isn't known");
      assert.equal(server.state.owing.size, 0);
      const bills = finals(false).map((v) => v.cumulative_amount_stroops);
      assert.equal(bills.length, server.state.streams.length, "each reply is paid once");
      const total = bills.at(-1);
      const shown = (total / 1e7).toFixed(7).replace(/0{1,3}$/, "");
      if (settles) assert.equal(await claimed(page), total);
      else await page.getByText(`${shown} USDC spent`).first().waitFor();
      assert.deepEqual(refused, []);
    });

test("channel: a chat keeps count of its vouchers across the numbers it skips", async (t) => {
  const page = await openRelay(t, { vault: false, set: breaks(1) });
  const refused = refusals(page);
  await start(page, "Hello", { vault: false });
  await brokeOff(page);
  const [{ seq, openCharge }] = await debts(page, false);
  await page.reload();
  await page.getByText("$250.00 / 1M tokens").first().waitFor();
  await ask(page, "Again");
  await received(page, 2);
  await settled(2);
  // Nothing is under way now, so this reload skips no more of them.
  await save(page);
  await page.reload();
  await page.getByText("$250.00 / 1M tokens").first().waitFor();
  await ask(page, "Once more");
  await received(page, 3);
  await settled(3);
  // Each reply gets a voucher per piece and a final one. This one may have had them all.
  const used = seq + openCharge.maxNewTokens + 1;
  assert.deepEqual(
    server.state.vouchers.map((v) => v.voucher_seq),
    [seq, ...[1, 2, 3, 4, 5, 6, 7].map((n) => used + n)],
  );
  await receipt(page, 3).click();
  await button(dialog(page), "Signed vouchers").click();
  await button(dialog(page), "See all 8 channel vouchers").click();
  await dialog(page).getByText("8 signatures").waitFor();
  await dialog(page).locator(".sc-vouchers").getByText(`#${used + 7}`).waitFor();
  await fits(page);
  assert.deepEqual(refused, []);
});

test("channel: a voucher that didn't arrive isn't put down to a missing final cost", async (t) => {
  const page = await openRelay(t, { vault: false, set: breaks(1) });
  await start(page, "Hello", { vault: false });
  await brokeOff(page);
  await page.route(VOUCHERS(), (route) =>
    route.fulfill({ status: 503, json: { detail: "Try that voucher again." } }),
  );
  await button(page, "Settle").click();
  await button(dialog(page), "Settle channel").click();
  await page.getByText("Try that voucher again.").waitFor();
  assert.equal(await page.getByText(/sent no final cost/).count(), 0);
});

test("channel: rows of tabs that never return are limited, and those that still owe go last", async (t) => {
  const page = await openRelay(t, { vault: false, set: breaks(1) });
  await start(page, "Hello", { vault: false });
  await brokeOff(page);
  await until(async () => (await debts(page, false)).length, "the unpaid reply's row");
  await leave(page);
  // Sixty channels of closed tabs, all opened later than that one and all paid for.
  await page.evaluate(async () => {
    const done = (r) => new Promise((resolve) => (r.onsuccess = () => resolve(r.result)));
    const db = await done(indexedDB.open("starcast.chat"));
    const store = () => db.transaction("settings", "readwrite").objectStore("settings");
    const key = await done(store().get("key"));
    const id = (await done(store().getAllKeys())).find((k) => String(k).startsWith("channel:"));
    const seal = (additionalData) => ({
      name: "AES-GCM",
      iv: crypto.getRandomValues(new Uint8Array(12)),
      additionalData: new TextEncoder().encode(additionalData),
    });
    const { iv, data } = await done(store().get(id));
    const row = await crypto.subtle.decrypt({ ...seal(id), iv }, key, data);
    const { openCharge, ...paid } = JSON.parse(new TextDecoder().decode(row));
    for (let n = 1000; n < 1060; n++) {
      const as = id.replace(/\d+$/, n);
      const opening = { ...paid.channel.opening, timestampIso: new Date(Date.now() + n * 1000).toISOString() };
      const channel = { ...paid.channel, channelId: { $integer: String(n) }, opening };
      const algorithm = seal(as);
      const text = new TextEncoder().encode(JSON.stringify({ ...paid, tab: "closed", channel }));
      const copy = { iv: algorithm.iv, data: await crypto.subtle.encrypt(algorithm, key, text) };
      await done(store().put(copy, as));
    }
    db.close();
  });
  const kept = async () =>
    (await saved(page)).channels.map((row) => Number(row.channel.channelId.$integer));
  assert.equal((await kept()).length, 61);
  await anotherTab(t, page);
  await until(async () => (await kept()).length === 50, "the oldest rows to go");
  assert.deepEqual(await kept(), [...Array.from({ length: 49 }, (_, i) => 1011 + i), 81]);
});

test("the test relay refuses on a channel what the real gateways refuse", async (t) => {
  const page = await openRelay(t, { vault: false });
  const sent = [];
  page.on("request", (r) => {
    if ([VOUCHERS(), STREAM()].includes(r.url())) sent.push({ url: r.url(), data: r.postDataJSON(), headers: r.headers() });
  });
  await funded(page, false);
  const first = sent.find((r) => r.url === VOUCHERS());
  const request = sent.find((r) => r.url === STREAM() && r.data.channel_id);
  const answer = async ({ url, data, headers }, change = {}) => {
    const response = await page.request.post(url, { data: { ...data, ...change }, headers });
    return `${response.status()} ${(await response.json()).detail}`;
  };
  assert.equal(await answer(first), "400 Non-monotonic voucher_seq");
  assert.equal(await answer(first, { stream_id: "news" }), "404 Unknown stream_id");
  assert.match(await answer(request), /^409 Channel total changed/);
  await ask(page, "Again");
  await received(page, 2);
  await settled(2);
  assert.match(await answer(first), /^400 .* superseded stream_id$/);
  // Asking for a running reply's receipt ends it.
  Object.assign(server.state, { delay: 200, reply: "One two three four five six" });
  await ask(page, "At length");
  await prose(page, 3).getByText("One").waitFor();
  const response = await page.request.post(RECEIPTS(), { data: { stream_id: "fixture-3" } });
  const { stopped, turn_tokens } = await response.json();
  assert.ok(stopped && turn_tokens < 6, `${stopped} ${turn_tokens}`);
  await received(page, 3);
});
