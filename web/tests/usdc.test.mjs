// Payments are in USDC. A host that charges in another token (or does not say) is refused before
// anything reaches the chain; a wallet the app created gets its trustline and USDC in one
// transaction; a connected wallet is only checked, and buys USDC only when the user approves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { USDC_TOKEN, XLM_TOKEN } from "./gateway.mjs";
import { VAULT_CONTRACT } from "./vault.mjs";
import { button, dialog, input, received, send, server, visit } from "./helpers.mjs";

const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

const chain = (page) =>
  page.evaluate(async () => {
    const { testLedger, transactions, classicTxs, freighterApprovals } = await import(
      "/tests/ledger.mjs"
    );
    return {
      ...testLedger,
      transactions: transactions(),
      classicTxs: structuredClone(classicTxs),
      approvals: freighterApprovals.length,
    };
  });

/** Before the page loads: USDC balances (`null` = no trustline) and an optional Freighter. */
const wallets =
  ({ usdc, freighter } = {}) =>
  async (context) => {
    await context.addInitScript(
      ([balances, address]) => {
        if (balances) sessionStorage.setItem("test-usdc", JSON.stringify(balances));
        if (address) sessionStorage.setItem("test-freighter", address);
      },
      [usdc, freighter],
    );
    return "worker=" + encodeURIComponent(server.origin);
  };

function vaultApp(t, { usdc, coordinatorToken, hostToken } = {}) {
  return visit(t, 1440, 900, async (context) => {
    server.state.vault.enabled = true;
    if (coordinatorToken !== undefined) server.state.vault.token = coordinatorToken;
    if (hostToken !== undefined) server.state.token = hostToken;
    await wallets({ usdc })(context);
    await context.addInitScript(
      ([key, value]) => localStorage.setItem(key, value),
      [
        "bitsoroban_contract_config_v6",
        JSON.stringify({
          opmlWorkerUrl: server.origin,
          mppVaultId: VAULT_CONTRACT,
          vaultCoordinatorUrl: server.origin,
        }),
      ],
    );
    return "";
  });
}

async function refused(page, pattern) {
  // Whatever happens first (a refusal, a reply or a vault pill with a balance), nothing may be on-chain.
  await page
    .getByRole("alert")
    .or(page.locator(".sc-receipt"))
    .or(page.getByRole("button", { name: /^Vault · \d/ }))
    .first()
    .waitFor({ timeout: 15000 });
  const ledger = await chain(page);
  assert.equal(ledger.opens, 0, "no channel may be opened");
  assert.equal(ledger.vaultOpens ?? 0, 0, "no vault may be opened");
  assert.equal(ledger.classicTxs.length, 0, "no USDC may be bought");
  assert.equal(ledger.transactions, 0, "nothing may reach the chain");
  await page.getByRole("alert").getByText(pattern).waitFor();
}

test("a host that charges in another token is refused before any on-chain call", async (t) => {
  const page = await visit(t);
  server.state.token = XLM_TOKEN;
  await send(page, "Pay me in XLM");
  await refused(
    page,
    /charges in token CDLZFC3S\w+, but this client pays in CBIELTK6\w+ \(USDC\)\. Nothing was deposited\./,
  );
  assert.equal(server.state.streams.length, 0);
});

test("a host that does not name its token is refused the same way", async (t) => {
  const page = await visit(t);
  server.state.token = null;
  await send(page, "Which token?");
  await refused(
    page,
    /does not say which token it charges in \(no token_contract_id\), so it runs an older Starcast version that charges in XLM\. This client pays only in USDC/,
  );
});

test("a top-up is refused when the host now charges in another token", async (t) => {
  const page = await visit(t);
  await send(page, "Open a channel");
  await received(page);
  const opened = await chain(page);
  server.state.token = XLM_TOKEN;
  await button(page, "Top up").click();
  await button(dialog(page), "Confirm top-up").click();
  await dialog(page)
    .getByRole("alert")
    .getByText(/charges in token CDLZFC3S\w+, but this client pays in CBIELTK6\w+ \(USDC\)\. Nothing was deposited\./)
    .waitFor();
  const after = await chain(page);
  assert.equal(after.topUps, 0);
  assert.equal(after.transactions, opened.transactions);
});

test("a vault is never funded through a Coordinator or host in another token", async (t) => {
  for (const [setup, pattern] of [
    [{ coordinatorToken: XLM_TOKEN }, /Coordinator .* charges in token CDLZFC3S/],
    [{ coordinatorToken: null }, /Coordinator .* does not say which token it charges in/],
    [{ hostToken: null }, /does not say which token it charges in/],
  ]) {
    await t.test(JSON.stringify(setup), async (t) => {
      const page = await vaultApp(t, setup);
      await input(page).fill("Fund the vault");
      await input(page).press("Enter");
      await button(dialog(page), "Fund 5 USDC & send").click();
      await refused(page, pattern);
    });
  }
});

test("a new session wallet gets its trustline and USDC in one transaction, only once", async (t) => {
  const page = await visit(t, 1440, 900, wallets({ usdc: { "*": null } }));
  await send(page, "First paid message");
  await received(page);
  let ledger = await chain(page);
  assert.equal(ledger.opens, 1);
  assert.equal(ledger.classicTxs.length, 1, "one setup transaction");
  const [setup] = ledger.classicTxs;
  assert.equal(setup.fee, "200", "the fee covers both operations");
  assert.equal(setup.signatures, 1);
  assert.deepEqual(
    setup.ops.map((op) => op.type),
    ["changeTrust", "pathPaymentStrictReceive"],
  );
  assert.deepEqual(setup.ops[0], { type: "changeTrust", asset: `USDC:${USDC_ISSUER}` });
  assert.deepEqual(setup.ops[1], {
    type: "pathPaymentStrictReceive",
    destination: setup.source,
    sendAsset: "native",
    sendMax: "250.0000000",
    destAsset: `USDC:${USDC_ISSUER}`,
    destAmount: "50.0000000",
    path: 0,
  });
  // The second message uses the open channel: nothing more is bought.
  await input(page).fill("Second message");
  await input(page).press("Enter");
  await received(page, 2);
  ledger = await chain(page);
  assert.equal(ledger.classicTxs.length, 1);

  // The same helper is safe to repeat and buys only what is missing.
  const runs = await page.evaluate(async (token) => {
    const { ensureSpendable } = await import("/src/lib/payment.ts");
    const { DEFAULT_CONTRACT_CONFIG } = await import("/src/config/contracts.ts");
    const { classicTxs } = await import("/tests/ledger.mjs");
    const config = { ...DEFAULT_CONTRACT_CONFIG, tokenContractId: token };
    const signer = (address) => ({
      mode: "session",
      address,
      signTransactionXdr: async (xdr) => xdr,
    });
    const funded = "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV";
    sessionStorage.setItem(
      "test-usdc",
      JSON.stringify({ "*": null, [funded]: "10000000" }),
    );
    const before = classicTxs.length;
    const enough = await ensureSpendable({
      config,
      signer: signer(funded),
      neededUnits: 5_000_000n,
      purpose: "Test",
    });
    const short = await ensureSpendable({
      config,
      signer: signer(funded),
      neededUnits: 20_000_000n,
      purpose: "Test",
    });
    return {
      enough: enough && enough.txHash,
      bought: String(short.boughtUnits),
      added: short.addedTrustline,
      txs: classicTxs.slice(before),
    };
  }, USDC_TOKEN);
  assert.equal(runs.enough, null, "a wallet with enough USDC sends nothing");
  assert.equal(runs.bought, "490000000", "buys up to 50 USDC, not 50 more");
  assert.equal(runs.added, false);
  assert.equal(runs.txs.length, 1);
  assert.equal(runs.txs[0].fee, "100");
  assert.deepEqual(
    runs.txs[0].ops.map((op) => [op.type, op.destAmount]),
    [["pathPaymentStrictReceive", "49.0000000"]],
  );
});

for (const [name, balance, pattern] of [
  [
    "no trustline",
    null,
    /has no USDC trustline\. Opening the channel needs 2 USDC\. Add a trustline to USDC \(issuer GBBD47IF\w+\) and get at least 2 USDC\./,
  ],
  [
    "a short balance",
    "5000000",
    /holds 0\.5 USDC, but opening the channel needs 2 USDC\. Get at least 1\.5 USDC more\./,
  ],
]) {
  test(`a connected wallet with ${name} is told what it needs and buys only on approval`, async (t) => {
    const address = Keypair.random().publicKey();
    const page = await visit(t, 1440, 900, wallets({ usdc: { [address]: balance }, freighter: address }));
    await button(page, "Wallet menu").click();
    await button(dialog(page), "Freighter").click();
    await button(dialog(page), "Connect Freighter").click();
    await dialog(page).getByText(balance === null ? "No USDC" : "0.50").first().waitFor();
    await button(dialog(page), "Close panel").click();
    await send(page, "Pay from my own wallet");
    await refused(page, pattern);
    assert.match(await page.getByRole("alert").innerText(), /Get test USDC/);
    assert.equal((await chain(page)).approvals, 0, "never swapped without asking");

    await button(page.getByRole("alert"), "Get test USDC").click();
    await page.waitForFunction(async () => (await import("/tests/ledger.mjs")).classicTxs.length > 0);
    const ledger = await chain(page);
    assert.equal(ledger.approvals, 1, "the user approved one transaction");
    assert.equal(ledger.classicTxs.length, 1);
    assert.deepEqual(
      ledger.classicTxs[0].ops.map((op) => [op.type, op.destAmount]),
      balance === null
        ? [["changeTrust", undefined], ["pathPaymentStrictReceive", "2.0000000"]]
        : [["pathPaymentStrictReceive", "1.5000000"]],
    );
    assert.equal(ledger.opens, 0, "buying USDC does not send the message");
  });
}

test("Settings checks that the payment token matches its asset before buying", async (t) => {
  const page = await visit(t);
  const error = await page.evaluate(async (token) => {
    const { paymentAsset } = await import("/src/lib/payment.ts");
    const { DEFAULT_CONTRACT_CONFIG } = await import("/src/config/contracts.ts");
    const sdk = await (await import("/src/lib/stellarSdk.ts")).loadStellarSdk();
    const ok = paymentAsset(sdk, DEFAULT_CONTRACT_CONFIG).getCode();
    try {
      paymentAsset(sdk, { ...DEFAULT_CONTRACT_CONFIG, tokenContractId: token });
      return ok + ": accepted";
    } catch (e) {
      return ok + ": " + e.message;
    }
  }, XLM_TOKEN);
  assert.match(error, /^USDC: Payment token CDLZ\w+ is not the contract of USDC:GBBD47\w+ on this network \(that is CBIELTK6\w+\)/);
});
