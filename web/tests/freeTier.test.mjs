// Free replies: a relay can answer a few messages a day at its own cost. They must never turn into a
// payment by themselves, and must stay out of everything that counts, signs or settles money.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { VAULT_CONTRACT } from "./vault.mjs";
import {
  approve,
  button,
  capture,
  dialog,
  fits,
  received,
  server,
  visitUrl,
} from "./helpers.mjs";

const PAYMENT_FIELDS = [
  "channel_id",
  "vault_lease",
  "deposit_stroops",
  "client_ed25519_pk_hex",
  "price_per_token_stroops",
  "voucher_cadence_tokens",
  "usage_rates",
  "prior_voucher",
];
const PROOF_FIELDS = ["free_wallet_pk_hex", "free_wallet_sig_hex", "free_wallet_day"];

const message = (page) => page.getByRole("textbox", { name: /^Message / });
const bar = (page) => page.locator(".sc-channel-key");
const limit = (page) => page.getByText("You’ve used today’s free replies", { exact: true });
const sent = () => server.state.freeStreams;

/** The relay under `/bedrock`, with free replies on its first model. */
const relay = ({ guest = 2, wallet = 3, tier = {}, query = "", setup, tokens = 1024 } = {}) =>
  async (context) => {
    server.state.freeTier = {
      enabled: true,
      turnstile_required: false,
      global_cap_reached: false,
      ...tier,
    };
    Object.assign(server.state.bedrockModels[0], {
      free_tier_enabled: true,
      guest_daily_turns: guest,
      guest_max_tokens: tokens,
      wallet_daily_turns: wallet,
      wallet_max_tokens: tokens * 2,
    });
    await setup?.(context);
    return `/?worker=${encodeURIComponent(server.origin + "/bedrock")}${query}`;
  };
const open = (t, options, width, height) => visitUrl(t, relay(options), width, height);

async function ask(page, text) {
  await message(page).fill(text);
  await message(page).press("Enter");
}
/** Nothing was priced, opened, signed or charged. */
function nothingPaid() {
  const { challenges, streams, vouchers, vault } = server.state;
  assert.deepEqual(
    [challenges.length, streams.length, vouchers.length, vault.leases.length],
    [0, 0, 0, 0],
  );
}
/** Whether the page would hold back a reload or a closed tab. */
const holdsExit = (page) =>
  page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
const pickModel = async (page, name) => {
  await page.locator(".sc-model-trigger").click();
  const menu = page.getByRole("menu", { name: "Choose model" });
  await menu.getByRole("menuitemradio", { name }).click();
  await menu.waitFor({ state: "hidden" });
};

test("a guest gets free replies without a review, a deposit or a signature", async (t) => {
  const page = await open(t);
  server.state.thinking = "Let me think.";
  await page.getByText("2 free replies left today. No card needed.").waitFor();
  assert.equal(await page.locator(".sc-deposit").count(), 0);
  assert.equal(await page.locator(".sc-search-toggle").count(), 0);

  await ask(page, "Hello there");
  await received(page);
  assert.equal(await dialog(page).count(), 0);
  assert.equal(await page.locator(".sc-quick-followups").count(), 0);
  for (const label of ["Shorter", "Simpler", "Example"]) {
    assert.equal(await page.getByRole("button", { name: label, exact: true }).count(), 0);
  }
  await bar(page).getByText("1 free reply left today").waitFor();
  await page.locator(".sc-receipt").getByText("This reply was free").waitFor();
  const [first] = sent();
  assert.equal(first.free_tier, true);
  assert.equal(first.model, "claude-sonnet-4-6");
  assert.equal(first.max_new_tokens, 1024);
  for (const field of [...PAYMENT_FIELDS, ...PROOF_FIELDS]) assert.ok(!(field in first), field);
  assert.equal(await holdsExit(page), false);

  await page.locator(".sc-receipt").click();
  await dialog(page).getByText("Nothing", { exact: true }).waitFor();
  await dialog(page).getByText("Free from this relay", { exact: false }).waitFor();
  await dialog(page).getByText("Can’t be disputed", { exact: true }).waitFor();
  assert.equal(await dialog(page).getByText("Your signature").count(), 0);
  await button(dialog(page), "Close panel").click();

  await ask(page, "And again");
  await received(page, 2);
  assert.deepEqual(
    sent()[1].messages.slice(-3).map((m) => m.content),
    ["Hello there", "Test answer", "And again"],
  );
  await limit(page).waitFor();
  const history = page.getByRole("complementary", { name: "Conversation history" });
  await history.locator(".sc-chat-money").getByText("Free", { exact: true }).waitFor();
  await history.getByText("Claude Sonnet 4.6").waitFor();
  nothingPaid();
  await capture(page, "free-used-up");
  await fits(page);
});

test("a wallet key unlocks more free replies, and only for the relay it was unlocked on", async (t) => {
  const page = await open(t, { guest: 1 });
  await ask(page, "One");
  await received(page);
  await limit(page).waitFor();
  await message(page).fill("Two");
  assert.equal(await button(page, "Send").isDisabled(), true);

  await button(page, "Get 3 a day").click();
  await dialog(page).getByRole("heading", { name: "Free replies" }).waitFor();
  assert.ok(server.state.freeQuotaRequests.every((r) => !("free_wallet_pk_hex" in r)));
  // The key that the relay will see is named before anything is signed.
  const shown = await dialog(page).locator("code").first().getAttribute("title");
  await button(dialog(page), "Sign and get 3 a day").click();
  await bar(page).getByText("3 free replies left today").waitFor();
  assert.equal(await message(page).inputValue(), "Two");
  await message(page).press("Enter");
  await received(page, 2);
  await bar(page).getByText("2 free replies left today").waitFor();
  const [, second] = sent();
  assert.equal(
    Buffer.from(Keypair.fromPublicKey(shown).rawPublicKey()).toString("hex"),
    second.free_wallet_pk_hex,
  );
  assert.equal(second.max_new_tokens, 2048);
  for (const field of PAYMENT_FIELDS) assert.ok(!(field in second), field);

  // It stays unlocked on this device.
  server.state.freeQuotaRequests.length = 0;
  await page.reload();
  await bar(page).getByText("2 free replies left today").waitFor();
  assert.ok(server.state.freeQuotaRequests.some((r) => r.free_wallet_pk_hex));
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  assert.ok(!stored.includes(second.free_wallet_sig_hex));
  assert.ok(!stored.includes(second.free_wallet_pk_hex));

  // Another relay hears nothing about the key.
  server.state.freeQuotaRequests.length = 0;
  await page.goto(server.origin + "/?worker=" + encodeURIComponent(server.origin + "/bedrock/"));
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith("starcast.free"));
    localStorage.setItem(key, JSON.stringify(["https://another-relay.example"]));
  });
  await page.reload();
  await page.getByText(/free repl(y|ies) left today|You’ve used today’s free/).first().waitFor();
  assert.ok(server.state.freeQuotaRequests.length);
  assert.ok(server.state.freeQuotaRequests.every((r) => !("free_wallet_pk_hex" in r)));
  nothingPaid();
});

/** A funded vault next to the free relay, and an empty chat on its free model. */
async function openWithVault(t, options) {
  const page = await visitUrl(t, async (context) => {
    await relay(options)(context);
    server.state.vault.enabled = true;
    await context.addInitScript(
      ([key, value]) => {
        if (!localStorage.getItem(key)) localStorage.setItem(key, value);
      },
      [
        "bitsoroban_contract_config_v6",
        JSON.stringify({
          opmlWorkerUrl: server.origin + "/bedrock",
          mppVaultId: VAULT_CONTRACT,
          vaultCoordinatorUrl: server.origin,
          selectedRelayModel: "deepseek-r1",
        }),
      ],
    );
    return "/";
  });
  // Fund it with a paid message on a model without free replies.
  await ask(page, "Paid");
  await button(dialog(page), "Fund 5 USDC & send").click();
  await received(page);
  await button(page, "Start new chat").click();
  await pickModel(page, /Claude Sonnet 4\.6/);
  await page.getByText(/free repl(y|ies) left today\. No card needed\./).waitFor();
  return page;
}
const paid = () => server.state.streams.length;

test("a funded vault isn’t charged when free replies run out or go away", async (t) => {
  const page = await openWithVault(t, { guest: 1 });
  const leases = server.state.vault.leases.length;
  await ask(page, "Free");
  await received(page);
  await limit(page).waitFor();
  await ask(page, "Must not be paid for");
  await page.waitForTimeout(150);
  assert.deepEqual([paid(), server.state.vault.leases.length, sent().length], [1, leases, 1]);

  // The relay stops giving replies away while the chat is open. Paying needs a yes, once.
  server.state.freeTier = null;
  await page.reload();
  await ask(page, "Ask before charging");
  await dialog(page).getByRole("heading", { name: "Review cost" }).waitFor();
  await dialog(page).getByText("This reply costs at most").waitFor();
  assert.equal(paid(), 1);
  await button(dialog(page), "Send").click();
  await received(page, 2);
  assert.equal(paid(), 2);
  await ask(page, "No second question");
  await received(page, 3);
  assert.equal(paid(), 3);
});

test("a first message that was meant to be free isn’t retried from the vault without a yes", async (t) => {
  const page = await openWithVault(t);
  const leases = server.state.vault.leases.length;
  server.state.freeTier = null;
  await ask(page, "Free, I think");
  await page.getByText(/has no free replies on this relay/).waitFor();
  assert.equal(await message(page).inputValue(), "Free, I think");
  await page.getByTitle(/USDC \/ token/).waitFor();
  await message(page).press("Enter");
  await dialog(page).getByText("This reply costs at most").waitFor();
  assert.deepEqual([paid(), server.state.vault.leases.length, sent().length], [1, leases, 0]);
  await button(dialog(page), "Send").click();
  await received(page);
  assert.equal(paid(), 2);

  // That yes was for this model at its price, so the next chat doesn't ask again.
  await button(page, "Start new chat").click();
  await ask(page, "Another");
  await received(page);
  assert.equal(paid(), 3);
});

test("“Pay for replies” is the yes that lets a funded vault pay", async (t) => {
  const page = await openWithVault(t, { guest: 1 });
  await ask(page, "Free");
  await received(page);
  await button(page, "Pay for replies").click();
  await message(page).fill("Paid now");
  // The most it can cost is in view before the message goes out.
  await page.locator(".sc-terms").getByText(/At most .* USDC/).waitFor();
  assert.equal(paid(), 1);
  await message(page).press("Enter");
  await received(page, 2);
  assert.deepEqual([paid(), sent().length], [2, 1]);
  const { vault_lease, expected_prior_lease_amount_stroops, free_tier } = server.state.streams[1];
  assert.ok(vault_lease);
  assert.equal(free_tier, undefined);
  // The lease already holds the first chat's reply of 2 tokens, and nothing for the free one.
  assert.equal(
    expected_prior_lease_amount_stroops,
    server.state.streams[0].price_per_token_stroops * 2,
  );
});

test("paying in a chat that began free starts its channel at zero and settles only what was paid", async (t) => {
  const page = await open(t, { guest: 1 });
  await ask(page, "Free first");
  await received(page);
  await button(page, "Pay for replies").click();
  await message(page).fill("Paid second");
  await button(page, "Review cost").click();
  await approve(page);
  await received(page, 2);
  await ask(page, "Paid third");
  await received(page, 3);
  const [second, third] = server.state.streams;
  assert.equal(second.expected_prior_channel_tokens, 0);
  assert.ok(!("prior_voucher" in second));
  assert.ok(second.messages.some((m) => m.content === "Free first"));
  assert.equal(third.expected_prior_channel_tokens, 2);
  assert.equal(third.prior_voucher.cumulative_tokens, 2);
  assert.equal(server.state.vouchers.at(-1).cumulative_tokens, 4);
  // The free reply keeps its own receipt.
  await page.locator(".sc-receipt").first().getByText("This reply was free").waitFor();

  await button(page, "Settle").click();
  await button(dialog(page), "Settle channel").click();
  await page.getByText("Balance returned", { exact: true }).waitFor();
  assert.equal(server.state.vouchers.at(-1).stream_id, "fixture-2");
});

test("a free chat comes back after a reload with nothing to recover, and can go on", async (t) => {
  const page = await open(t, { guest: 5 });
  await ask(page, "Remember me");
  await received(page);
  await page.reload();
  await page.locator(".sc-receipt").getByText("This reply was free").waitFor();
  await bar(page).getByText("4 free replies left today").waitFor();
  assert.equal(await page.getByText(/didn’t finish|Checking your channel/).count(), 0);
  assert.equal(await holdsExit(page), false);

  await page.locator("article").first().hover();
  await button(page, "Regenerate").click();
  await dialog(page).getByText("Free", { exact: true }).waitFor();
  assert.equal(await dialog(page).getByText("USDC").count(), 0);
  await button(dialog(page), "Regenerate reply").click();
  await received(page, 2);
  assert.deepEqual(
    sent()[1].messages.filter((m) => m.role !== "system").map((m) => m.content),
    ["Remember me"],
  );
  await ask(page, "Next");
  await received(page, 3);
  nothingPaid();
});

test("a free reply can be stopped, and one that breaks off owes nothing", async (t) => {
  const page = await open(t, { guest: 5 });
  Object.assign(server.state, { reply: "word ".repeat(400), delay: 15 });
  await ask(page, "Talk for long");
  await page.locator(".sc-prose").getByText(/^word word/).waitFor();
  // No meter: nothing is adding up. The bar above still says what is left.
  assert.equal(await page.locator(".sc-token-count").count(), 0);
  assert.equal(await page.getByText(/sign(ed|ing) |You pay as/).count(), 0);
  await button(page, "Stop").click();
  await received(page);
  await page.locator(".sc-receipt").getByText("Stopped").waitFor();

  Object.assign(server.state, { delay: 0, dropAfter: 3 });
  await ask(page, "Break off");
  await page.getByText("This free reply didn’t finish").waitFor();
  await page.getByText("You owe nothing for it.", { exact: false }).waitFor();
  await page.getByText("The connection to the relay was lost.").waitFor();
  assert.equal(await page.getByText(/final payment|Channel details|metered/).count(), 0);
  assert.equal(await holdsExit(page), false);

  Object.assign(server.state, { dropAfter: undefined, reply: "Fine", wrongHash: true });
  await ask(page, "Lie about it");
  await page.getByText("This free reply didn’t finish").nth(1).waitFor();
  await page.getByText("The relay sent no receipt that matches this free reply.").waitFor();
  server.state.wrongHash = false;
  await ask(page, "Go on");
  await page.locator(".sc-prose").getByText("Fine", { exact: true }).last().waitFor();
  nothingPaid();
});

test("a link to someone else’s setup is checked before a free message or a signature", async (t) => {
  const channel = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
  const page = await open(t, { guest: 1, query: `&channel=${channel}` });
  await ask(page, "Is this safe?");
  await dialog(page).getByRole("heading", { name: "Check this provider" }).waitFor();
  assert.equal(await button(dialog(page), "Send").isDisabled(), true);
  assert.equal(sent().length, 0);
  await dialog(page).getByRole("checkbox").check();
  await button(dialog(page), "Send").click();
  await received(page);
  assert.equal(sent().length, 1);

  // A new visit through the link asks again, here before the key is used.
  await page.reload();
  await limit(page).waitFor();
  await button(page, "Get 3 a day").click();
  const sign = button(dialog(page), "Sign and get 3 a day");
  assert.equal(await sign.isDisabled(), true);
  assert.ok(server.state.freeQuotaRequests.every((r) => !("free_wallet_pk_hex" in r)));
  await dialog(page).getByRole("checkbox").check();
  await sign.click();
  await bar(page).getByText("3 free replies left today").waitFor();
  nothingPaid();
});

test("the app says why there are no free replies when guests or everyone are out", async (t) => {
  const page = await open(t, { tier: { turnstile_required: true } });
  await page.getByText("Guests can’t send free replies here").waitFor();
  await message(page).fill("Hi");
  assert.equal(await button(page, "Send").isDisabled(), true);
  await button(page, "Get 3 a day").click();
  await button(dialog(page), "Sign and get 3 a day").click();
  await page.getByText("3 free replies left today. No card needed.").waitFor();
  await message(page).press("Enter");
  await received(page);

  // Someone else uses up the rest between two messages.
  server.state.freeTier.global_cap_reached = true;
  await ask(page, "Still there?");
  await page.getByText("This relay has no free replies left today").waitFor();
  assert.equal(await message(page).inputValue(), "Still there?");
  assert.equal(await page.getByRole("button", { name: /^Get \d/ }).count(), 0);
  await button(page, "Pay for replies").waitFor();
  nothingPaid();
});

test("a busy relay’s answer is shown, and the message can be sent again", async (t) => {
  const page = await open(t);
  server.state.freeRefusal = "rate_limited";
  await ask(page, "Too fast");
  await page.getByText("Too many free messages at once. Wait a minute and try again.").waitFor();
  assert.equal(await message(page).inputValue(), "Too fast");
  await message(page).press("Enter");
  await received(page);
  assert.equal(sent().length, 1);
  nothingPaid();
});

test("a model that is too busy says so, and the message is kept to send again", async (t) => {
  const page = await open(t, { guest: 5 });
  const busy = page.getByText(
    "Claude Sonnet 4.6 is busy right now. Try again in a moment, or choose another model.",
  );
  await ask(page, "First");
  await received(page);
  await bar(page).getByText("4 free replies left today").waitFor();

  Object.assign(server.state, { freeOutage: "upstream_throttled", delay: 300 });
  await ask(page, "Second");
  await page.getByText("Waiting for the first word…").waitFor();
  await busy.waitFor();
  assert.equal(await message(page).inputValue(), "Second");
  assert.equal(await page.locator("article").count(), 1);
  assert.equal(await page.getByText(/didn’t finish|receipt that/).count(), 0);
  await bar(page).getByText("4 free replies left today").waitFor();
  await capture(page, "free-busy");
  await button(page, "Retry").click();
  await received(page, 2);
  assert.equal(await busy.count(), 0);

  // A new version of a reply that doesn't come leaves the reply there was.
  server.state.freeOutage = "upstream_unavailable";
  await page.locator("article").last().hover();
  await button(page, "Regenerate").last().click();
  await button(dialog(page), "Regenerate reply").click();
  const silent = page.getByText("Claude Sonnet 4.6 isn’t answering right now.", { exact: false });
  await silent.waitFor();
  assert.equal(await page.locator("article").count(), 2);
  assert.equal(await message(page).inputValue(), "");
  // Another model is what it asked for, so that settles it.
  await pickModel(page, /DeepSeek R1/);
  await silent.waitFor({ state: "detached" });
  await pickModel(page, /Claude Sonnet 4\.6/);

  // Trying again can't help a chat that is too long for the model, but another model can.
  server.state.freeOutage = "context_length_exceeded";
  await ask(page, "Too long");
  const tooLong = page.getByText("Context limit exceeded");
  await tooLong.waitFor();
  assert.equal(await page.locator("article").count(), 2);
  assert.equal(await message(page).inputValue(), "Too long");
  assert.equal(await button(page, "Retry").count(), 0);
  await capture(page, "free-too-long");
  await pickModel(page, /DeepSeek R1/);
  await tooLong.waitFor({ state: "detached" });
  assert.equal(await message(page).inputValue(), "Too long");
  await pickModel(page, /Claude Sonnet 4\.6/);

  // What was written in the meantime isn't overwritten.
  Object.assign(server.state, { freeOutage: "upstream_throttled", delay: 900 });
  await ask(page, "Third");
  await page.getByText("Waiting for the first word…").waitFor();
  await message(page).fill("Something else");
  await busy.waitFor();
  assert.equal(await message(page).inputValue(), "Something else");
  await page.getByText("This free reply didn’t finish").waitFor();
  assert.equal(await page.getByText("The reply stopped before the first word.").count(), 0);
  await page.locator(".sc-user").getByText("Third", { exact: true }).waitFor();
  nothingPaid();
});

test("a secret is held back from a free relay too", async (t) => {
  const page = await open(t);
  await ask(page, "My key is " + Keypair.random().secret());
  await dialog(page).getByRole("heading", { name: "Review sensitive text" }).waitFor();
  assert.equal(sent().length, 0);
});

test("the model list says which models have free replies, on a phone too", async (t) => {
  const page = await open(t, { guest: 25, wallet: 120 }, 390, 844);
  await page.locator(".sc-model-trigger").click();
  const menu = page.getByRole("menu", { name: "Choose model" });
  await menu.getByRole("menuitemradio", { name: /Claude Sonnet 4\.6.*25 free a day/ }).waitFor();
  const other = menu.getByRole("menuitemradio", { name: /DeepSeek R1/ });
  assert.ok(!/free/i.test(await other.innerText()));
  await capture(page, "free-models");
  // A model without them is paid for as ever.
  await other.click();
  await page.locator(".sc-deposit").waitFor();
  await message(page).fill("Hello");
  await button(page, "Review cost").waitFor();
  await pickModel(page, /Claude Sonnet 4\.6/);
  await button(page, "Send").click();
  await received(page);
  await bar(page).click();
  await dialog(page).getByText("24", { exact: true }).waitFor();
  await capture(page, "free-panel");
  await fits(page);
  nothingPaid();
});

test("a relay that only gives free replies never asks for a deposit", async (t) => {
  const page = await open(t, { guest: 1, wallet: 1, tier: { only: true } }, 390, 844);
  await page.getByText("Chat with open models for free.", { exact: false }).waitFor();
  await page.getByText("1 free reply left today. No card needed.").waitFor();
  assert.equal(await button(page, "Fund Vault").count(), 0);
  await ask(page, "First");
  await received(page);
  await limit(page).waitFor();
  await page.getByText(/^You get more at /).waitFor();
  await capture(page, "free-only-used");
  await bar(page).click();
  await dialog(page).getByRole("heading", { name: "Free replies" }).waitFor();
  assert.equal(await page.getByText(/Pay for replies/).count(), 0);
  assert.equal(await page.getByText("Fund Vault").count(), 0);
  nothingPaid();
});

test("a chat that paid is told when its relay only gives free replies, and isn’t charged", async (t) => {
  const page = await openWithVault(t, { guest: 2 });
  await ask(page, "Free");
  await received(page);
  await bar(page).click();
  await button(dialog(page), "Pay for replies in this chat").click();
  await button(page, "1 free reply left today · Use them instead").waitFor();

  // That yes was to this relay's prices. It has none now.
  server.state.freeTier.only = true;
  await page.reload();
  await bar(page).getByText("1 free reply left today").waitFor();
  assert.equal(await page.getByText(/Use them instead/).count(), 0);
  await ask(page, "Free too");
  await received(page, 2);
  assert.deepEqual([paid(), sent().length], [1, 2]);

  await page.getByRole("button", { name: /^Paid/ }).first().click();
  await ask(page, "Again");
  await page.getByText("This relay only gives free replies and takes no payment.", { exact: false }).waitFor();
  assert.equal(await message(page).inputValue(), "Again");
  assert.deepEqual([paid(), sent().length], [1, 2]);
});

test("a relay without free replies is never asked about them", async (t) => {
  const page = await visitUrl(t, "/?worker=" + encodeURIComponent(server.origin + "/bedrock"));
  await page.getByTitle(/USDC \/ token/).waitFor();
  await message(page).fill("Hello");
  await button(page, "Review cost").waitFor();
  assert.equal(await page.getByText(/free repl/i).count(), 0);
  assert.equal(server.state.freeQuotaRequests.length, 0);
});
