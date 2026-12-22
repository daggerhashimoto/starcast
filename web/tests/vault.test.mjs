import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { VAULT_CONTRACT } from "./vault.mjs";
import {
  button,
  capture,
  dialog,
  fits,
  received,
  server,
  visit,
  waitForSheetMotion,
} from "./helpers.mjs";

const message = (page) => page.getByRole("textbox", { name: /^Message / });
const pill = (page) => page.locator(".sc-vault-pill");
const usdPer1M = (units) => `$${(units / 10).toFixed(2)}`;
const chain = (page) =>
  page.evaluate(async () => {
    const { testLedger, transactions } = await import("/tests/ledger.mjs");
    return { ...testLedger, transactions: transactions() };
  });
const advance = (page, ledgers) =>
  page.evaluate(async (n) => (await import("/tests/ledger.mjs")).advanceLedger(n), ledgers);

/** A browser whose saved settings name a vault. Slot #4's provider is the Tier B relay. */
function openVaultApp(t, { width, height, settings, prepare } = {}) {
  return visit(t, width, height, async (context) => {
    server.state.vault.enabled = true;
    await prepare?.(context);
    await context.addInitScript(
      ([key, value]) => {
        if (!localStorage.getItem(key)) localStorage.setItem(key, value);
      },
      [
        "bitsoroban_contract_config_v6",
        JSON.stringify({
          opmlWorkerUrl: server.origin,
          mppVaultId: VAULT_CONTRACT,
          vaultCoordinatorUrl: server.origin,
          modelEndpoints: { 4: `${server.origin}/bedrock` },
          ...settings,
        }),
      ],
    );
    return "";
  });
}
async function ask(page, text) {
  await message(page).fill(text);
  await message(page).press("Enter");
}
async function fundWithFirstMessage(page, text = "Hello") {
  await ask(page, text);
  await dialog(page)
    .getByText("Fund your Starcast Vault once to chat across all models")
    .waitFor();
  // A provider the user chose: who runs it is in view before any deposit.
  await dialog(page).getByText(new URL(server.origin).host, { exact: true }).waitFor();
  await button(dialog(page), "Fund 5 USDC & send").click();
  await received(page);
}
async function pickModel(page, name) {
  await page.locator(".sc-model-trigger").click();
  const menu = page.getByRole("menu", { name: "Choose model" });
  await menu.getByRole("menuitemradio", { name }).click();
  await menu.waitFor({ state: "hidden" });
  await page.getByTitle(/USDC \/ token/).or(page.locator(".sc-terms").getByText("/ 1M tokens")).first().waitFor();
}
async function openDrawer(page) {
  await pill(page).click();
  await dialog(page).getByRole("heading", { name: "Starcast Vault" }).waitFor();
  return dialog(page);
}

test("vault preimages, signatures and error codes match the contract's shared vectors", async () => {
  const vectors = JSON.parse(
    await readFile(
      new URL("../../contracts/mpp-vault/testdata/vault-vectors.json", import.meta.url),
      "utf8",
    ),
  );
  const vault = await server.loadModule("/src/lib/vault.ts");
  const { MPP_VAULT_ERRORS } = await server.loadModule("/src/lib/stellar.ts");
  const hex = (bytes) => Buffer.from(bytes).toString("hex");
  assert.equal(
    hex(await vault.providerXdrHash(vectors.sample_provider_account)),
    vectors.sample_provider_account_xdr_hash_hex,
  );
  assert.equal(
    hex(await vault.providerXdrHash(vectors.sample_provider_contract)),
    vectors.sample_provider_contract_xdr_hash_hex,
  );

  const build = {
    STARCAST_VLT_LS1: (domain, i) =>
      vault.buildVaultLeasePreimage(domain, {
        provider: i.provider,
        leaseId: BigInt(i.lease_id),
        tier: i.tier === 1 ? "UnverifiedRelay" : "OpmlVerified",
        cap: BigInt(i.cap_stroops),
        expiryLedger: i.expiry_ledger,
      }),
    STARCAST_VLT_VC1: (domain, i) =>
      vault.buildVaultVoucherPreimage(domain, {
        provider: i.provider,
        leaseId: BigInt(i.lease_id),
        tier: i.tier === 1 ? "UnverifiedRelay" : "OpmlVerified",
        modelSlot: i.model_slot,
        voucherSeq: BigInt(i.voucher_seq),
        cumulativeAmount: BigInt(i.cumulative_amount),
        traceRootHex: i.trace_root_hex,
        responseHashHex: i.response_hash_hex,
      }),
    STARCAST_VLT_WD1: (domain, i) =>
      vault.buildVaultWithdrawPreimage(domain, {
        withdrawNonce: BigInt(i.withdraw_nonce),
        maxWithdrawAmount: BigInt(i.max_withdraw_amount),
        expiryLedger: i.expiry_ledger,
      }),
    STARCAST_VLT_RL1: (domain, i) =>
      vault.buildVaultReleasePreimage(domain, {
        provider: i.provider,
        leaseId: BigInt(i.lease_id),
        finalAmount: BigInt(i.final_amount_stroops),
      }),
  };
  let checked = 0;
  for (const group of ["preimages", "preimages_contract_provider_tier_b"]) {
    for (const [tag, vector] of Object.entries(vectors[group])) {
      const domain = {
        networkPassphrase: vectors.network_passphrase,
        vaultContractId: vectors.sample_vault_contract_id,
        vaultId: BigInt(vector.inputs.vault_id),
      };
      const bytes = await build[tag](domain, vector.inputs);
      assert.equal(bytes.length, vector.length, `${group} ${tag}`);
      assert.equal(hex(bytes), vector.preimage_hex, `${group} ${tag}`);
      const { public_key_hex: publicKey, seed_hex: seed } = vectors.test_keys[vector.signer];
      const key = Keypair.fromRawEd25519Seed(Buffer.from(seed, "hex"));
      assert.equal(hex(key.sign(Buffer.from(bytes))), vector.signature_hex, `${group} ${tag}`);
      assert.ok(await vault.verifyEd25519(bytes, vector.signature_hex, publicKey));
      bytes[90] ^= 1;
      assert.ok(!(await vault.verifyEd25519(bytes, vector.signature_hex, publicKey)));
      checked++;
    }
  }
  assert.equal(checked, 7);

  for (const [name, code] of Object.entries(vectors.errors.VaultError))
    assert.equal(MPP_VAULT_ERRORS[code]?.[0], name, `error #${code}`);
  assert.equal(
    Object.keys(MPP_VAULT_ERRORS).length,
    Object.keys(vectors.errors.VaultError).length,
  );
});

test("Models & pricing compares relay and Qwen quotes without funding the vault", async (t) => {
  const page = await openVaultApp(t);
  const before = await chain(page);
  await button(page, "Models & pricing").click();
  const pane = page.getByRole("region", { name: "Models & pricing" });
  const qwen = pane.getByRole("button", { name: /^Qwen3 30B/ });
  const relay = pane.getByRole("group").getByRole("button", { name: /sonnet/i });
  // Prices are USDC per 1M tokens straight from each host's rate, with no exchange rate.
  const qwenRate = usdPer1M(server.state.price);
  const relayRate = usdPer1M(server.state.bedrockModels[0].price_per_token_stroops);
  await qwen.getByText(qwenRate).waitFor();
  await relay.getByText(relayRate).waitFor();
  await button(pane, "Vault deposit · 5 USDC").waitFor();
  await qwen.getByText("50,000 output tokens").waitFor();
  await relay.getByText("20,000 output tokens").waitFor();
  await relay.click();
  await pane.getByText("Can’t be disputed").waitFor();
  assert.equal(await relay.getAttribute("aria-pressed"), "true");
  await qwen.getByText(qwenRate).waitFor();
  await relay.getByText(relayRate).waitFor();
  await button(pane, "Vault deposit · 5 USDC").click();
  await dialog(page).getByLabel("Vault deposit in test USDC").waitFor();
  assert.deepEqual(await chain(page), before);
  assert.equal(server.state.challenges.length, 0);
});

test("one funded vault pays for a Tier A chat, a Tier B chat and a mid-chat model switch", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  server.state.reply = "One two three four five six seven eight nine ten.";
  server.state.cadence = 8; // shorter than the 32 the app asks for
  assert.equal(await pill(page).innerText(), "Fund Vault");
  await capture(page, "vault-home");
  await fundWithFirstMessage(page, "Which layer is verified?");
  const funded = await chain(page);
  assert.equal(funded.vaultOpens, 1);
  assert.equal(funded.opens, 0);
  assert.equal(server.state.challenges.length, 0);
  const bar = page.locator(".sc-chat-bar");
  await button(bar, "This chat cost 0.0010 USDC · Can be disputed").waitFor();
  await bar.getByText("Can be disputed", { exact: true }).waitFor();
  await button(page, "Vault · 4.99 USDC").waitFor();
  const sidebar = page.getByRole("complementary", { name: "Conversation history" });
  const active = sidebar.locator('[aria-current="true"]');
  await active.getByText("Vault · 0.0010 USDC", { exact: true }).waitFor();
  await active.getByText(/Qwen3/).waitFor();
  await message(page).fill("Keep this vault draft");
  assert.equal(await sidebar.getByRole("heading", { name: "Drafts" }).count(), 0);
  await button(sidebar, "Collapse sidebar").click();
  await button(bar, "Vault · 4.99 USDC").waitFor();
  await button(bar, "Open sidebar").click();
  assert.equal(await message(page).inputValue(), "Keep this vault draft");
  assert.equal(await button(page, "Settle").count(), 0);
  assert.equal(await page.getByText(/before you close|settle before/i).count(), 0);
  await fits(page);
  await capture(page, "vault-chat");

  await button(page.locator(".sc-sidebar"), "Start new chat").click();
  await button(page, "Models & pricing").click();
  const pricing = page.getByRole("region", { name: "Models & pricing" });
  await button(pricing, "Vault balance · 4.999 USDC").waitFor();
  await pricing.getByText("49,990 output tokens").waitFor();
  await pricing.getByText("19,996 output tokens").waitFor();
  await button(pricing, "Use Qwen3 30B").click();
  await pickModel(page, /Claude Sonnet/);
  await page.locator(".sc-model-trigger").getByText("Relay", { exact: true }).waitFor();
  await ask(page, "And on a relay?");
  await received(page);
  assert.equal(await dialog(page).count(), 0);
  await button(bar, "This chat cost 0.0025 USDC · Can’t be disputed").waitFor();
  await bar.getByText("Can’t be disputed", { exact: true }).waitFor();
  assert.deepEqual(await chain(page), funded);

  // The same chat goes back to a verified model. Its badge stays honest about both.
  await pickModel(page, /Qwen3 30B/);
  await ask(page, "Switch back.");
  await received(page, 2);
  await button(bar, "This chat cost 0.0035 USDC · Partly disputable").waitFor();
  await active.getByText("Vault · 0.0035 USDC", { exact: true }).waitFor();
  await sidebar.getByText("Vault · 0.0010 USDC", { exact: true }).waitFor();
  await bar.getByText("Partly disputable", { exact: true }).waitFor();
  assert.deepEqual(await chain(page), funded);

  const [tierA, tierB] = vault.leases;
  assert.equal(vault.leases.length, 2);
  assert.equal(tierA.provider, vault.hosts[""].address);
  assert.equal(tierA.tier, "opml_verified");
  assert.equal(tierA.spent, 20_000);
  assert.equal(tierB.provider, vault.hosts["/bedrock"].address);
  assert.equal(tierB.tier, "unverified_relay");
  assert.equal(tierB.spent, 25_000);
  // Voucher numbers and totals run on across chats that share a lease.
  const signed = vault.vouchers.filter((v) => v.lease_id === tierA.lease_id);
  assert.deepEqual(
    signed.map((v) => [v.voucher_seq, v.cumulative_amount_stroops]),
    [
      [1, 8_000],
      [2, 10_000],
      [3, 18_000],
      [4, 20_000],
    ],
  );
  assert.equal(server.state.streams[2].expected_prior_lease_amount_stroops, 10_000);
  assert.equal(server.state.streams[2].channel_id, undefined);

  const drawer = await openDrawer(page);
  await drawer.getByRole("heading", { name: "4.9955 USDC" }).waitFor();
  const leases = drawer.locator(".sc-leases li");
  assert.equal(await leases.count(), 2);
  await leases.nth(0).getByText("Can be disputed").waitFor();
  await leases.nth(0).getByText("0.0020 / 0.5000 USDC").waitFor();
  await leases.nth(1).getByText("Can’t be disputed").waitFor();
  await leases.nth(1).getByText(/^Expires in about/).waitFor();
  await capture(page, "vault-drawer");
});

test("a lease renews silently at 80% use, and the old one is released", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  server.state.reply = "One two three four five six seven eight nine ten.";
  vault.defaultLease = 50_000; // 50 tokens
  vault.hintsRenewal = false; // The app must notice by itself.
  await button(page, "Chat settings").click();
  await dialog(page).getByLabel("Reply limit").fill("10");
  await button(dialog(page), "Apply settings").click();
  await fundWithFirstMessage(page, "Reply 1");
  const funded = await chain(page);
  for (let turn = 2; turn <= 6; turn++) {
    await ask(page, `Reply ${turn}`);
    await received(page, turn);
    assert.equal(vault.leases.length, turn <= 4 ? 1 : 2, `reply ${turn}`);
  }
  assert.equal(await dialog(page).count(), 0);
  assert.deepEqual(await chain(page), funded);
  const [first, second] = vault.leases;
  assert.equal(first.spent, 40_000);
  assert.equal(first.final, 40_000);
  assert.equal(second.spent, 20_000);
  assert.equal(second.final, undefined);
  assert.deepEqual(
    vault.vouchers.filter((v) => v.lease_id === second.lease_id).map((v) => v.voucher_seq),
    [1, 2],
  );
  await button(page.locator(".sc-chat-bar"), "This chat cost 0.0060 USDC · Can be disputed").waitFor();
});

test("top-up takes one click, and withdrawal returns everything when all providers are online", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  server.state.reply = "One two three four five six seven eight nine ten.";
  await fundWithFirstMessage(page);
  await button(page, "Session wallet · Wallet menu").click();
  await dialog(page).getByText(/This key owns your vault/).waitFor();
  assert.equal(await button(dialog(page), "New session key").count(), 0);
  await button(dialog(page), "Close panel").click();

  const drawer = await openDrawer(page);
  await button(drawer, "Add 5 USDC").click();
  await button(drawer, "Withdraw 9.999 USDC").waitFor();
  assert.equal((await chain(page)).vaultTopUps, 1);
  await drawer.getByText("Another amount").click();
  await drawer.getByLabel("Custom amount in test USDC").fill("0.25");
  await button(drawer, "Add").click();
  await button(drawer, "Withdraw 10.249 USDC").click();
  await drawer.getByText("10.249 USDC returned to your wallet").waitFor();
  assert.equal(await drawer.getByText(/still held/).count(), 0);
  await button(page, "Vault · 0.00 USDC").waitFor();
  assert.equal(vault.withdrawals.length, 1);
  assert.equal(vault.leases[0].final, 10_000);
  // The provider can still claim exactly what the buyer signed for.
  assert.equal([...vault.vaults.values()][0].available, 10_000);
  await button(drawer, "Activity").click();
  const activity = dialog(page);
  await activity.getByRole("heading", { name: "Vault #7" }).waitFor();
  await activity.getByText("Withdrew from the vault").waitFor();
  assert.equal(await activity.getByText("Topped up the vault").count(), 2);
  await button(activity, "Close panel").click();
  await button(page, "Start new chat").click();
  await message(page).fill("Can I still send?");
  await page.getByText("Top up your vault to keep chatting").waitFor();
  assert.ok(await button(page, "Send").isDisabled());
});

test("an offline provider holds back only its own lease, with a countdown", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  server.state.reply = "One two three four five six seven eight nine ten.";
  await fundWithFirstMessage(page);
  await button(page, "Start new chat").click();
  await pickModel(page, /Claude Sonnet/);
  await ask(page, "Hello relay");
  await received(page);
  vault.hosts["/bedrock"].offline = true;

  const drawer = await openDrawer(page);
  await button(drawer, "Withdraw 4.9965 USDC").click();
  await drawer.getByText("4.499 USDC returned to your wallet").waitFor();
  await drawer.getByText(/0\.5 USDC is still held for 1 provider.*in about 3\d min/).waitFor();
  await waitForSheetMotion(page);
  await capture(page, "vault-withdraw-held");
  assert.equal([...vault.vaults.values()][0].available, 5_010_000);
  await button(page, "Vault · 0.49 USDC").waitFor();

  await advance(page, 430);
  await button(drawer, "Close panel").click();
  const later = await openDrawer(page);
  await button(later, "Withdraw 0.501 USDC").click();
  await later.getByText("0.501 USDC returned to your wallet").waitFor();
  assert.equal([...vault.vaults.values()][0].available, 0);
});

test("a reply never starts on a lease that could expire before a long reply ends", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  await fundWithFirstMessage(page);
  await advance(page, 200);
  await ask(page, "Plenty of time left");
  await received(page, 2);
  assert.equal(vault.leases.length, 1);
  await advance(page, 60); // under 10 minutes left
  await button(await openDrawer(page), "Close panel").click(); // reads the ledger again
  await ask(page, "Now a long story");
  await received(page, 3);
  assert.equal(vault.leases.length, 2);
});

test("a release from a provider the Coordinator doesn't trust still shows what is held, and until when", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  server.state.reply = "One two three four five six seven eight nine ten.";
  vault.hosts[""].untrusted = true;
  await fundWithFirstMessage(page);
  const drawer = await openDrawer(page);
  await button(drawer, "Withdraw 4.999 USDC").click();
  await drawer.getByText("4.5 USDC returned to your wallet").waitFor();
  assert.equal(vault.leases[0].final, 10_000); // The provider was online and signed its release.
  await drawer.getByText(/0\.499 USDC is still held for 1 provider.*in about 35 min/).waitFor();
  await drawer
    .getByRole("img", { name: "0 USDC available, 0.499 USDC reserved for providers", exact: true })
    .waitFor();
  await button(drawer, "Ask providers again").waitFor();
  assert.equal(await drawer.getByRole("button", { name: /^Withdraw \d/ }).count(), 0);

  await advance(page, 430);
  await button(drawer, "Close panel").click();
  const later = await openDrawer(page);
  await button(later, "Withdraw 0.5 USDC").click();
  await later.getByText("0.5 USDC returned to your wallet").waitFor();
  assert.equal(await later.getByText(/still held/).count(), 0);
});

test("the drawer shows what the Coordinator holds back, not what this browser assumes", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  server.state.reply = "One two three four five six seven eight nine ten.";
  await fundWithFirstMessage(page);
  // The Coordinator got this release from the provider itself.
  vault.leases[0].final = 10_000;
  const drawer = await openDrawer(page);
  await drawer
    .getByRole("img", { name: "4.999 USDC available, 0 USDC reserved for providers", exact: true })
    .waitFor();
});

test("a rotated-out Router key stops working when the contract says so", async (t) => {
  const { checkVaultInfo } = await server.loadModule("/src/lib/vault.ts");
  const domain = {
    networkPassphrase: "Test SDF Network ; September 2015",
    vaultContractId: VAULT_CONTRACT,
    vaultId: 7n,
  };
  const old = "ab".repeat(32);
  const accepts = (onChain, key = old) => {
    try {
      checkVaultInfo(
        {
          vaultContractId: VAULT_CONTRACT,
          networkIdHex: createHash("sha256").update(domain.networkPassphrase).digest("hex"),
          leaseSignerPkHex: key,
        },
        {
          domain,
          onChain: {
            leaseSignerPkHex: "cd".repeat(32),
            prevLeaseSignerPkHex: old,
            prevSignerValidUntil: 1_050,
            ledger: 1_000,
            readAt: Date.now(),
            ...onChain,
          },
        },
      );
      return true;
    } catch (error) {
      assert.match(error.message, /does not recognize this Coordinator’s key/);
      return false;
    }
  };
  assert.ok(accepts({}));
  assert.ok(accepts({ ledger: 1_050 }));
  assert.ok(!accepts({ ledger: 1_051 }));
  assert.ok(!accepts({ ledger: Infinity }));
  assert.ok(!accepts({ readAt: Date.now() - 600_000 })); // Read ten minutes ago.
  assert.ok(accepts({ ledger: Infinity }, "cd".repeat(32)));
  assert.ok(!accepts({ prevLeaseSignerPkHex: "0".repeat(64) }, "0".repeat(64)));

  const page = await openVaultApp(t);
  const { vault } = server.state;
  const key = Buffer.from(Keypair.random().rawPublicKey()).toString("hex");
  const refused = /does not recognize this Coordinator’s key/;
  vault.rotated = { key, validUntil: 999 };
  await ask(page, "Hello");
  await button(dialog(page), "Fund 5 USDC & send").click();
  await page.getByText(refused).waitFor();
  assert.equal((await chain(page)).vaultOpens, undefined);
  assert.equal(server.state.streams.length, 0);

  // Inside the grace period the old key still counts, as it does on chain.
  vault.rotated = { key, validUntil: 1_200 };
  await message(page).press("Enter");
  await button(dialog(page), "Fund 5 USDC & send").click();
  await received(page);

  // It expires while this page is open.
  await advance(page, 400);
  const signed = vault.vouchers.length;
  await ask(page, "On a new lease");
  await page.getByText(/sent a lease this vault would reject/).waitFor();
  assert.equal(server.state.streams.length, 1);
  assert.equal(vault.vouchers.length, signed);
  const drawer = await openDrawer(page);
  await drawer.getByRole("button", { name: /^Withdraw \d/ }).click();
  await drawer.getByText(refused).waitFor();
  assert.equal(vault.withdrawals.length, 0);

  // The Coordinator moves to the current key. No reload is needed.
  vault.rotated = undefined;
  await drawer.getByRole("button", { name: /^Withdraw \d/ }).click();
  await drawer.getByText(/returned to your wallet/).waitFor();
});

test("the exit hatch returns the balance without the Coordinator", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  await fundWithFirstMessage(page);
  vault.coordinatorDown = true;
  await page.reload();
  await button(page, "Vault · 4.99 USDC").waitFor();
  let drawer = await openDrawer(page);
  await drawer.getByText(/The vault service is offline/).waitFor();
  await button(drawer, "Withdraw 4.9998 USDC").click();
  await drawer.getByText("Couldn’t reach the vault Coordinator.").waitFor();
  await button(drawer, "Request exit").click();
  await drawer.getByText(/^in about 35 min/).waitFor();
  assert.ok(await button(drawer, "Finalize exit").isDisabled());
  await capture(page, "vault-exit");
  await button(drawer, "Close panel").click();
  await page.getByText("This chat can’t continue here").waitFor();

  await advance(page, 420);
  drawer = await openDrawer(page);
  await button(drawer, "Finalize exit").click();
  await drawer.getByText("Fund once. Chat with every model.").waitFor();
  assert.equal(await pill(page).innerText(), "Fund Vault");
  const [closed] = vault.vaults.values();
  assert.deepEqual([closed.status, closed.available], ["Closed", 0]);
  assert.equal(vault.withdrawals.length, 0);
});

async function askForMismatch(page) {
  await button(page, "Chat settings").click();
  await dialog(page).getByRole("button", { name: /Dispute test/ }).click();
  await button(dialog(page), "Mismatch on next reply").click();
  await button(dialog(page), "Apply settings").click();
}

test("a proven mismatch puts the lease claim back into the vault, even after an interruption", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  // The gateway pays out to the demo provider that this browser signs for.
  vault.hosts[""].address = await page.evaluate(async () =>
    (await import("/src/lib/wallet.ts")).getOrCreateProviderDemoKeypair().publicKey(),
  );
  await page.reload();
  await message(page).waitFor();
  await page.getByTitle(/USDC \/ token/).waitFor();
  await askForMismatch(page);
  await fundWithFirstMessage(page, "Tamper with this reply");
  await page.getByText("Test mismatch at layer 29, row 412.").waitFor();
  await page.evaluate(async () => {
    (await import("/tests/ledger.mjs")).testLedger.failResolveOnce = true;
  });
  await button(page, "Dispute and refund").click();
  await button(dialog(page), "Prove mismatch").click();
  await dialog(page).getByText("Test network interruption").waitFor();
  assert.equal([...vault.vaults.values()][0].available, 49_998_000);
  await button(dialog(page), "Continue dispute").click();
  await dialog(page).getByRole("heading", { name: "Mismatch proven" }).waitFor();
  await waitForSheetMotion(page);
  await capture(page, "vault-dispute");
  await button(dialog(page), "Done").click();
  await page.getByText("Mismatch proven. 0.0002 USDC is back in your vault.").waitFor();
  assert.equal((await chain(page)).jobs, 1);
  assert.equal([...vault.vaults.values()][0].available, 50_000_000);
  await button(page, "Vault · 5.00 USDC").waitFor();

  // The disputed lease is never used again.
  await ask(page, "An honest reply");
  await received(page, 2);
  assert.equal(vault.leases.length, 2);
  assert.equal(server.state.streams[1].simulate_fraud, false);
});

test("another chat never pays on a lease that has an open mismatch", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  await askForMismatch(page);
  await fundWithFirstMessage(page, "Tamper with this reply");
  await page.getByText("Test mismatch at layer 29, row 412.").waitFor();
  const [suspect] = vault.leases;
  const signed = vault.vouchers.filter((v) => v.lease_id === suspect.lease_id).length;
  // A later honest voucher on this lease would let the provider claim without a dispute.
  await button(page.locator(".sc-sidebar"), "Start new chat").click();
  await ask(page, "An honest reply");
  await received(page);
  assert.equal(vault.leases.length, 2);
  assert.equal(vault.vouchers.filter((v) => v.lease_id === suspect.lease_id).length, signed);
});

test("a buyer disputes a claim that an external provider made for itself", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  await askForMismatch(page);
  await fundWithFirstMessage(page, "Tamper with this reply");
  await button(page, "Dispute and refund").click();
  await button(dialog(page), "Prove mismatch").click();
  await dialog(page).getByText(/hasn’t claimed payment for this reply/).waitFor();
  assert.equal((await chain(page)).jobs, 0);

  const bundle = [...server.state.bundles.values()][0];
  await page.evaluate(
    async ({ voucher: v, lease: l, bundle, contract, provider }) => {
      const ledger = await import("/tests/ledger.mjs");
      const { DEFAULT_CONTRACT_CONFIG } = await import("/src/config/contracts.ts");
      const config = { ...DEFAULT_CONTRACT_CONFIG, mppVaultId: contract };
      ledger.testLedger.remoteLayerHashes = bundle.worker_layer_hashes;
      const { jobId } = await ledger.invokeOpmlSubmitInference({
        config,
        modelSlot: 3,
        traceRootHex: v.trace_root_hex,
        responseHashHex: v.response_hash_hex,
      });
      await ledger.invokeVaultInitiateOpmlLeaseClaim({
        config,
        vaultId: BigInt(v.vault_id),
        provider,
        leaseId: BigInt(v.lease_id),
        tier: "OpmlVerified",
        modelSlot: 3,
        cap: BigInt(l.cap_stroops),
        expiryLedger: l.expiry_ledger,
        routerPkHex: l.router_signer_pk_hex,
        routerSigHex: l.router_sig_hex,
        voucherSeq: v.voucher_seq,
        cumulativeAmount: BigInt(v.cumulative_amount_stroops),
        traceRootHex: v.trace_root_hex,
        responseHashHex: v.response_hash_hex,
        clientSigHex: v.client_sig_hex,
        opmlJobId: jobId,
        signer: { address: provider },
      });
    },
    {
      voucher: vault.vouchers.at(-1),
      lease: server.state.streams[0].vault_lease,
      bundle,
      contract: VAULT_CONTRACT,
      provider: vault.hosts[""].address,
    },
  );
  await button(dialog(page), /Prove mismatch|Continue dispute/).click();
  await dialog(page).getByRole("heading", { name: "Mismatch proven" }).waitFor();
  const { midProofs, jobs } = await chain(page);
  assert.equal(midProofs, undefined);
  assert.equal(jobs, 1);
  assert.equal([...vault.vaults.values()][0].available, 50_000_000);
});

test("a vault from a link needs approval on every load, and is never saved", async (t) => {
  const link = () =>
    new URLSearchParams({
      worker: server.origin,
      coordinator: server.origin,
      mppVault: VAULT_CONTRACT,
    }).toString();
  const page = await visit(t, 1440, 900, () => {
    server.state.vault.enabled = true;
    return link();
  });
  await ask(page, "Hello");
  const fund = button(dialog(page), "Fund 5 USDC & send");
  await dialog(page).getByText("Custom endpoint or contract override active.").waitFor();
  assert.ok(await fund.isDisabled());
  await dialog(page).getByRole("checkbox").check();
  await capture(page, "vault-review");
  await fund.click();
  await received(page);
  await ask(page, "No second approval");
  await received(page, 2);
  assert.equal(await dialog(page).count(), 0);

  await page.reload();
  await button(page, "Vault · 4.99 USDC").waitFor();
  const drawer = await openDrawer(page);
  await capture(page, "vault-drawer-override");
  assert.ok(await button(drawer, "Add 2 USDC").isDisabled());
  assert.ok(await button(drawer, "Withdraw 4.9996 USDC").isDisabled());
  assert.ok(await drawer.getByRole("button", { name: "Request exit", includeHidden: true }).isDisabled());
  await button(drawer, "Close panel").click();
  await ask(page, "After a reload");
  await dialog(page).getByRole("heading", { name: "Check this provider" }).waitFor();
  assert.ok(await button(dialog(page), "Send").isDisabled());
  await dialog(page).getByRole("checkbox").check();
  await button(dialog(page), "Send").click();
  await received(page, 3);
  assert.equal((await chain(page)).vaultOpens, 1);
  assert.ok(
    !(await page.evaluate(() => JSON.stringify(localStorage))).includes(VAULT_CONTRACT),
  );
});

test("a reload keeps the vault, its lease and voucher numbers, with nothing secret in plain text", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  await fundWithFirstMessage(page);
  await page.reload();
  await received(page);
  await button(page.locator(".sc-chat-bar"), "This chat cost 0.0002 USDC · Can be disputed").waitFor();
  await ask(page, "Still here?");
  await received(page, 2);
  assert.equal(vault.leases.length, 1);
  assert.deepEqual(
    vault.vouchers.map((v) => v.voucher_seq),
    [1, 2],
  );
  assert.equal(server.state.streams[1].prior_voucher.voucher_seq, 1);
  const saved = await page.evaluate(async () => {
    const databases = await indexedDB.databases();
    const rows = [];
    for (const { name } of databases) {
      const db = await new Promise((resolve) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
      });
      for (const store of db.objectStoreNames) {
        const all = await new Promise((resolve) => {
          const request = db.transaction(store).objectStore(store).getAll();
          request.onsuccess = () => resolve(request.result);
        });
        for (const row of all) {
          const text = JSON.stringify(row, (_, v) =>
            v instanceof ArrayBuffer || ArrayBuffer.isView(v)
              ? new TextDecoder().decode(v)
              : typeof v === "bigint"
                ? String(v)
                : v,
          );
          rows.push(text);
        }
      }
      db.close();
    }
    return { rows, storage: JSON.stringify([{ ...localStorage }, { ...sessionStorage }]) };
  });
  assert.ok(saved.rows.length > 0);
  const lease = server.state.streams[0].vault_lease;
  for (const text of [...saved.rows, saved.storage]) {
    assert.doesNotMatch(text, /\bS[A-Z2-7]{55}\b/);
    assert.ok(!text.includes(lease.router_sig_hex));
    assert.ok(!text.includes(vault.vouchers[0].client_sig_hex));
  }
});

test("a disagreement or a dropped reply moves on to a new lease without asking", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  server.state.reply = "One two three four five six seven eight nine ten.";
  await fundWithFirstMessage(page);
  const funded = await chain(page);
  vault.leases[0].spent += 1_000; // The gateway counted a token that never arrived.
  await ask(page, "Second");
  await received(page, 2);
  assert.equal(vault.leases.length, 2);
  assert.equal(vault.leases[1].spent, 10_000);

  server.state.dropAfter = 4;
  await ask(page, "Third");
  await page.getByText("The final payment wasn’t signed").waitFor();
  await page.getByText(/4 tokens metered\. Your vault pays at most what you signed for/).waitFor();
  server.state.dropAfter = undefined;
  await page.locator('.sc-live[aria-busy="false"]').waitFor();
  await ask(page, "Fourth");
  await received(page, 3);
  assert.equal(vault.leases.length, 3);
  assert.equal(await dialog(page).count(), 0);
  assert.deepEqual(await chain(page), funded);
});

test("a higher token rate needs one approval and never charges the vault first", async (t) => {
  const page = await openVaultApp(t);
  server.state.reply = "One two three four five six seven eight nine ten.";
  await fundWithFirstMessage(page);
  server.state.price = 1200;
  await ask(page, "Is it still cheap?");
  await dialog(page).getByRole("heading", { name: "The price changed" }).waitFor();
  await dialog(page).getByText(/Your vault wasn’t charged/).waitFor();
  assert.equal(server.state.streams.length, 1);
  await button(dialog(page), "Accept new price").click();
  await dialog(page).waitFor({ state: "detached" });
  assert.equal(await message(page).inputValue(), "Is it still cheap?");
  await message(page).press("Enter");
  await received(page, 2);
  await ask(page, "And again");
  await received(page, 3);
  await button(page.locator(".sc-chat-bar"), "This chat cost 0.0034 USDC · Can be disputed").waitFor();
  assert.deepEqual(
    server.state.streams.map((s) => s.price_per_token_stroops),
    [1000, 1200, 1200],
  );
});

test("a lease or Coordinator that the contract would reject never gets a voucher or a deposit", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  const router = vault.router;
  vault.advertisedSigner = StrKey.decodeEd25519PublicKey(Keypair.random().publicKey());
  vault.advertisedSigner = Buffer.from(vault.advertisedSigner).toString("hex");
  await ask(page, "Hello");
  await button(dialog(page), "Fund 5 USDC & send").click();
  await page.getByText(/does not recognize this Coordinator’s key/).waitFor();
  assert.equal((await chain(page)).vaultOpens, undefined);

  vault.advertisedSigner = router;
  vault.forgeLeases = true;
  await message(page).press("Enter");
  await button(dialog(page), "Fund 5 USDC & send").click();
  await page.getByText(/sent a lease this vault would reject/).waitFor();
  assert.equal(server.state.streams.length, 0);
  assert.equal(vault.vouchers.length, 0);

  vault.forgeLeases = false;
  await message(page).press("Enter");
  await received(page);
  assert.equal((await chain(page)).vaultOpens, 1);
});

test("a gateway that bills more than the agreed rate gets no voucher for it", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  server.state.reply = "One two three four five six seven eight nine ten.";
  await fundWithFirstMessage(page);
  const signed = vault.vouchers.length;
  vault.overbill = 1;
  await ask(page, "Charge me extra");
  await page.getByText("The final payment wasn’t signed").waitFor();
  await page.getByText(/0 tokens metered/).waitFor();
  assert.equal(vault.vouchers.length, signed);
  vault.overbill = 0;
  await page.locator('.sc-live[aria-busy="false"]').waitFor();
  const requests = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/api/mpp/stream")) requests.push(r.postDataJSON().vault_lease.lease_id);
  });
  await ask(page, "Honest again");
  await received(page, 2);
  // The suspect lease is dropped at once, before the gateway has to refuse it.
  assert.deepEqual(requests, [vault.leases[1].lease_id]);
});

test("a receipt without a trace commitment gets no final voucher", async (t) => {
  const page = await openVaultApp(t);
  const { vault } = server.state;
  await fundWithFirstMessage(page);
  const signed = vault.vouchers.length;
  server.state.zeroTrace = true;
  await ask(page, "Nothing to dispute");
  await page.getByText("The final payment wasn’t signed").waitFor();
  assert.equal(vault.vouchers.length, signed);
});

test("a second tab uses the vault that the first tab funded", async (t) => {
  const page = await openVaultApp(t);
  const other = await page.context().newPage();
  await other.goto(server.origin);
  await message(other).waitFor();
  assert.equal(await pill(other).innerText(), "Fund Vault");
  await fundWithFirstMessage(page);
  const chainState = await page.evaluate(async () =>
    (await import("/tests/ledger.mjs")).snapshot(),
  );
  await other.evaluate(
    async (json) => (await import("/tests/ledger.mjs")).adopt(json),
    chainState,
  );
  await ask(other, "From the second tab");
  await button(dialog(other), "Fund 5 USDC & send").click();
  await received(other);
  assert.equal((await chain(other)).vaultOpens, undefined);
  // Each tab signs on its own lease, so voucher numbers never clash.
  assert.equal(server.state.vault.leases.length, 2);
});

for (const [lost, what] of [
  ["after", "a deposit whose confirmation got lost is found again, not paid twice"],
  ["before", "a deposit that never went out can simply be sent again"],
])
  test(what, async (t) => {
    const page = await openVaultApp(t);
    await page.evaluate(async (value) => {
      (await import("/tests/ledger.mjs")).testLedger.loseOpenReply = value;
    }, lost);
    await ask(page, "Is my money safe?");
    await button(dialog(page), "Fund 5 USDC & send").click();
    await page.getByText(/^Connection failed\./).first().waitFor();
    assert.equal((await chain(page)).vaultOpens, lost === "after" ? 1 : undefined);

    // The browser must remember the deposit even if the page is closed in between.
    await page.reload();
    await message(page).waitFor();
    await button(page, "Fund Vault").waitFor();
    await fundWithFirstMessage(page, "And now?");
    assert.equal((await chain(page)).vaultOpens, 1);
    await button(page, "Vault · 4.99 USDC").waitFor();
  });

test("a chat can still use its own payment channel", async (t) => {
  const page = await openVaultApp(t);
  const drawer = await openDrawer(page);
  await button(drawer, "Use a channel per chat instead").click();
  await button(drawer, "Close panel").click();
  await ask(page, "One deposit for this chat");
  await button(dialog(page), "Lock 2 USDC & send").click();
  await received(page);
  await button(page, "Settle").waitFor();
  const { opens, vaultOpens } = await chain(page);
  assert.deepEqual([opens, vaultOpens], [1, undefined]);
});

test("a live host is paid from the vault, and a channel it would refuse is not offered", async (t) => {
  const page = await openVaultApp(t, {
    prepare: () => {
      server.state.live = true;
    },
  });
  const drawer = await openDrawer(page);
  await button(drawer, "Use a channel per chat instead").waitFor({ state: "detached" });
  await button(drawer, "Close panel").click();
  await fundWithFirstMessage(page);
  const { opens, vaultOpens } = await chain(page);
  assert.deepEqual([opens, vaultOpens], [0, 1]);
});

for (const width of [375, 320])
  test(`the vault pill, chat bar and drawer fit a ${width}px phone`, async (t) => {
    const page = await openVaultApp(t, { width, height: 740 });
    await fits(page);
    const network = button(page, "Stellar Testnet");
    const target = await network.boundingBox();
    assert.ok(target.width >= 44 && target.height >= 44);
    assert.ok(target.x + target.width <= (await pill(page).boundingBox()).x);
    await network.tap();
    await button(dialog(page), "Save and check").waitFor();
    await button(dialog(page), "Close panel").tap();
    await capture(page, "vault-home");
    await fundWithFirstMessage(page, "Does it fit?");
    await button(page, "Vault · 4.99 USDC").waitFor();
    await fits(page);
    await capture(page, "vault-chat");
    await openDrawer(page);
    await waitForSheetMotion(page);
    await fits(page);
    await capture(page, "vault-drawer");
  });
