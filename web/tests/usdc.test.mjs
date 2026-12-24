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

// Refusal tests start from wallets with no USDC, so a purchase before the check would show.
const empty = wallets({ usdc: { "*": null } });

test("a host that charges in another token is refused before any on-chain call", async (t) => {
  const page = await visit(t, 1440, 900, empty);
  server.state.token = XLM_TOKEN;
  await send(page, "Pay me in XLM");
  await refused(
    page,
    /charges in token CDLZFC3S\w+, but this client pays in CBIELTK6\w+ \(USDC\)\. Nothing was deposited\./,
  );
  assert.equal(server.state.streams.length, 0);
});

test("a host that does not name its token is refused the same way", async (t) => {
  const page = await visit(t, 1440, 900, empty);
  server.state.token = null;
  await send(page, "Which token?");
  await refused(
    page,
    /does not say which token it charges in \(no token_contract_id\), so it runs an older Starcast version that charges in XLM\. This client pays only in USDC/,
  );
});

test("a channel is refused when the host's info names another token than its 402", async (t) => {
  const page = await visit(t, 1440, 900, async (context) => {
    await context.route("**/api/mpp/info", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), token_contract_id: XLM_TOKEN } });
    });
    return empty(context);
  });
  await send(page, "Two answers about the token");
  await refused(page, /charges in token CDLZFC3S\w+, but this client pays in CBIELTK6\w+ \(USDC\)/);
});

test("a token that is not the configured asset's contract is refused before any deposit", async (t) => {
  // A link (or Settings) points the token at XLM without changing the asset, and the host agrees.
  const page = await visit(t, 1440, 900, async () => {
    server.state.token = XLM_TOKEN;
    return `worker=${encodeURIComponent(server.origin)}&token=${XLM_TOKEN}`;
  });
  await input(page).fill("Pay in the linked token");
  await input(page).press("Enter");
  await dialog(page).locator('input[type="checkbox"]').first().check();
  await dialog(page).getByRole("button", { name: /^Lock .* USDC & send$/ }).click();
  await refused(page, /Payment token CDLZFC3S\w+ is not the contract of USDC:GBBD47\w+ on this network/);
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
      const page = await vaultApp(t, { ...setup, usdc: { "*": null } });
      await input(page).fill("Fund the vault");
      await input(page).press("Enter");
      await button(dialog(page), "Fund 5 USDC & send").click();
      await refused(page, pattern);
    });
  }
});

test("a vault top-up is refused once the Coordinator leases in another token", async (t) => {
  const page = await vaultApp(t);
  await input(page).fill("Fund the vault");
  await input(page).press("Enter");
  await button(dialog(page), "Fund 5 USDC & send").click();
  await received(page);
  const funded = await chain(page);
  assert.equal(funded.vaultOpens, 1);
  server.state.vault.token = XLM_TOKEN;
  await page.locator(".sc-vault-pill").click();
  const drawer = dialog(page);
  await drawer.getByRole("heading", { name: "Starcast Vault" }).waitFor();
  await button(drawer, "Add 5 USDC").click();
  await drawer.getByRole("alert").getByText(/Coordinator .* charges in token CDLZFC3S/).waitFor();
  const after = await chain(page);
  assert.equal(after.vaultTopUps ?? 0, 0);
  assert.equal(after.transactions, funded.transactions);
});

test("a new session wallet gets its trustline and USDC in one transaction, only once", async (t) => {
  const page = await visit(t, 1440, 900, wallets({ usdc: { "*": null } }));
  await send(page, "First paid message");
  await received(page);
  let ledger = await chain(page);
  assert.equal(ledger.opens, 1);
  assert.equal(ledger.classicTxs.length, 1, "one setup transaction");
  const [setup] = ledger.classicTxs;
  assert.equal(setup.fee, "200000", "the fee limit covers both operations and outbids the 100 minimum");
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
  assert.equal(runs.txs[0].fee, "100000");
  assert.deepEqual(
    runs.txs[0].ops.map((op) => [op.type, op.destAmount]),
    [["pathPaymentStrictReceive", "49.0000000"]],
  );
});

for (const [name, balance, message] of [
  [
    "no trustline",
    null,
    "This wallet has no USDC yet. Starting this chat needs 2 USDC.",
  ],
  [
    "a short balance",
    "5000000",
    "This wallet has 0.5 USDC. Starting this chat needs 1.5 USDC more.",
  ],
]) {
  test(`a connected wallet with ${name} is told what it needs and buys only on approval`, async (t) => {
    const address = Keypair.random().publicKey();
    const page = await visit(t, 1440, 900, wallets({ usdc: { [address]: balance }, freighter: address }));
    await button(page, "Session wallet · Wallet menu").click();
    await button(dialog(page), "Freighter").click();
    await button(dialog(page), "Connect Freighter").click();
    await dialog(page).getByText(balance === null ? "No USDC" : "0.50").first().waitFor();
    await button(dialog(page), "Close panel").click();
    await send(page, "Pay from my own wallet");
    await refused(page, message);
    const alert = await page.getByRole("alert").innerText();
    assert.match(alert, /Get test USDC/);
    assert.doesNotMatch(alert, /https?:|[GC][A-Z2-7]{55}/, "no raw URL or full address");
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

test("a chat saved before the move to USDC still recovers and settles in its own token", async (t) => {
  const page = await visit(t);
  await send(page, "Opened before USDC");
  await received(page);
  // Rewrite the saved tab and the simulated ledger into their pre-USDC shape: the channel config
  // names `nativeXlmSacId` (no asset fields) and the channel was opened in the XLM token.
  await page.evaluate(async (xlm) => {
    const req = (r) => new Promise((ok, no) => ((r.onsuccess = () => ok(r.result)), (r.onerror = () => no(r.error))));
    const db = await req(indexedDB.open("starcast.chat", 1));
    const key = await req(db.transaction("settings").objectStore("settings").get("key"));
    db.close();
    const scope = new TextEncoder().encode("starcast.tab.v1");
    const [iv, data] = sessionStorage
      .getItem("starcast.tab.v1")
      .split(".")
      .map((b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0)));
    const tab = JSON.parse(
      new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: scope }, key, data)),
    );
    let rewritten = 0;
    for (const chat of tab) {
      const config = chat.channel?.config;
      if (!config) continue;
      config.nativeXlmSacId = xlm;
      delete config.tokenContractId;
      delete config.assetCode;
      delete config.assetIssuer;
      rewritten++;
    }
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: scope },
      key,
      new TextEncoder().encode(JSON.stringify(tab)),
    );
    const b64 = (u) => btoa(String.fromCharCode(...new Uint8Array(u)));
    sessionStorage.setItem("starcast.tab.v1", b64(nonce) + "." + b64(sealed));
    const ledger = JSON.parse(sessionStorage.getItem("test-ledger"));
    for (const [, channel] of ledger.channels) channel.token = xlm;
    sessionStorage.setItem("test-ledger", JSON.stringify(ledger));
    if (rewritten !== 1) throw new Error(`expected one saved channel, found ${rewritten}`);
  }, XLM_TOKEN);
  await page.reload();
  await page.locator(".sc-receipt").first().waitFor();
  // Its amounts are in XLM everywhere, including the receipt and the chat list.
  assert.match(await page.locator(".sc-receipt").first().innerText(), /XLM/);
  const sidebar = page.getByRole("complementary", { name: "Conversation history" });
  await sidebar.getByText(/^#\d+ · 1\.\d+ XLM left$/).waitFor();
  assert.doesNotMatch(await sidebar.innerText(), /\d USDC/);
  const bar = page.locator(".sc-chat-bar");
  await bar.getByRole("button", { name: /^Channel #\d+, 1\.\d+ XLM left$/ }).waitFor();
  assert.doesNotMatch(await bar.innerText(), /\d USDC/);
  // Adding to it is refused (it is not a USDC channel); settling works as before.
  await button(page, "Top up").click();
  await dialog(page).getByText(/was opened in XLM\. .*Settle it/).waitFor();
  assert.equal(await button(dialog(page), "Confirm top-up").count(), 0);
  await button(dialog(page), "Close panel").click();

  // A new chat pays in USDC. The total keeps the two tokens apart.
  await button(sidebar, "Start new chat").click();
  await page.getByText(/1\.\d+ XLM left in this tab/).waitFor();
  await send(page, "Opened after the move");
  await received(page);
  await button(sidebar, "Start new chat").click();
  const total = await page.getByText(/left in this tab/).innerText();
  assert.match(total, /1\.\d+ XLM/);
  assert.match(total, /1\.\d+ USDC/);
  assert.match(total, / \+ /);
  const before = await chain(page);

  await button(page, "Open chats").first().click();
  await dialog(page).getByRole("button", { name: /Opened before USDC/ }).first().click();
  await button(page, "Settle").click();
  assert.doesNotMatch(await dialog(page).innerText(), /USDC/);
  await button(dialog(page), "Settle channel").click();
  await page.getByText("Balance returned", { exact: true }).waitFor();
  await page.getByRole("button", { name: /transactions/i }).first().click();
  await page.getByText("Buyer balance").waitFor();
  const settled = await page.locator("main").innerText();
  assert.doesNotMatch(settled, /\d USDC/);
  assert.match(settled, /→ 100\.0000 XLM/, "wallet balances are read in XLM too");
  const ledger = await chain(page);
  assert.equal(ledger.topUps, 0);
  assert.equal(ledger.classicTxs.length, before.classicTxs.length);
});

test("settings saved before the move to USDC use the new built-in contracts, keeping custom ones", async (t) => {
  const page = await visit(t);
  const load = (saved) =>
    page.evaluate(async (value) => {
      const c = await import("/src/config/contracts.ts");
      localStorage.setItem(c.STORAGE_KEY, JSON.stringify(value));
      const { mppChannelId, opmlJudgeId, opmlWorkerUrl } = c.loadStoredContractConfig();
      return {
        mppChannelId,
        opmlJudgeId,
        opmlWorkerUrl,
        asksFirst: c.hasNonDefaultContracts(c.loadStoredContractConfig()),
        defaults: [c.DEFAULT_MPP_CHANNEL_ID, c.DEFAULT_OPML_JUDGE_ID],
      };
    }, saved);
  const before = {
    mppChannelId: "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH",
    opmlJudgeId: "CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2",
    opmlWorkerUrl: "https://host.example",
  };
  const moved = await load(before);
  assert.deepEqual([moved.mppChannelId, moved.opmlJudgeId], moved.defaults);
  assert.ok(!moved.defaults.includes(before.mppChannelId) && !moved.defaults.includes(before.opmlJudgeId));
  assert.equal(moved.opmlWorkerUrl, "https://host.example");
  assert.equal(moved.asksFirst, false);

  const custom = await load({ ...before, mppChannelId: XLM_TOKEN });
  assert.equal(custom.mppChannelId, XLM_TOKEN);
  assert.equal(custom.asksFirst, true);
});

test("the public vault pays by default, and clearing it in Settings keeps it off", async (t) => {
  const page = await visit(t);
  const { defaults, ...seen } = await page.evaluate(async () => {
    const c = await import("/src/config/contracts.ts");
    const load = (saved) => {
      if (saved) localStorage.setItem(c.STORAGE_KEY, JSON.stringify(saved));
      else localStorage.removeItem(c.STORAGE_KEY);
      const { mppVaultId, vaultCoordinatorUrl } = c.loadStoredContractConfig();
      return [mppVaultId, vaultCoordinatorUrl];
    };
    const own = { mppVaultId: c.DEFAULT_MPP_CHANNEL_ID, vaultCoordinatorUrl: "https://vault.example" };
    const link = (query) => c.parseUrlConfigOverrides(query).hasUntrustedOverride;
    return {
      defaults: [c.DEFAULT_MPP_VAULT_ID, c.DEFAULT_VAULT_COORDINATOR_URL],
      fresh: load(),
      savedBefore: load({ opmlModelSlot: 3 }),
      half: load({ mppVaultId: own.mppVaultId }),
      own: load(own),
      cleared: load({ mppVaultId: "", vaultCoordinatorUrl: "" }),
      links: [
        link(`mppVault=${c.DEFAULT_MPP_VAULT_ID}&coordinator=${c.DEFAULT_VAULT_COORDINATOR_URL}`),
        link(`mppVault=${own.mppVaultId}`),
        link(`coordinator=${own.vaultCoordinatorUrl}`),
      ],
    };
  });
  assert.equal(defaults[1], "https://starcast-gateway.0ai.run");
  assert.deepEqual([seen.fresh, seen.savedBefore, seen.half], [defaults, defaults, defaults]);
  assert.equal(seen.own[1], "https://vault.example");
  assert.deepEqual(seen.cleared, ["", ""]);
  assert.deepEqual(seen.links, [false, true, true]);
});

test("a live host that would refuse this page's channel is refused before any deposit", async (t) => {
  const page = await visit(t);
  server.state.live = true;
  server.state.providerAddress = Keypair.random().publicKey();
  await page.reload();
  await input(page).waitFor();
  await page.getByTitle(/USDC \/ token/).waitFor();
  await send(page, "Take my deposit?");
  await page.getByText(/won’t accept a channel opened from this page, so nothing was deposited/).first().waitFor();
  const { opens, transactions, classicTxs } = await chain(page);
  assert.deepEqual([opens, transactions, classicTxs], [0, 0, []]);
  assert.equal(server.state.streams.length, 0);
});

test("amounts are named by their own token, raw when its decimals are unknown", async (t) => {
  const page = await visit(t);
  const labels = await page.evaluate(
    async ([xlm, other]) => {
      const { DEFAULT_CONTRACT_CONFIG: config, tokenMoney } = await import("/src/config/contracts.ts");
      const show = (token, c = config) => {
        const m = tokenMoney(token, c);
        return [m.isPayment, `${m.amount(20_000_000n)} ${m.unit}`];
      };
      return {
        usdc: show(config.tokenContractId),
        xlm: show(xlm),
        other: show(other),
        oldUsdc: show(config.tokenContractId, { ...config, tokenContractId: other, assetCode: "EURC" }),
      };
    },
    [XLM_TOKEN, "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH"],
  );
  assert.deepEqual(labels.usdc, [true, "2 USDC"]);
  assert.deepEqual(labels.xlm, [false, "2 XLM"]);
  assert.equal(labels.other[0], false);
  assert.match(labels.other[1], /^20000000 units of token CCTY.*O3NH$/);
  assert.deepEqual(labels.oldUsdc, [false, "2 USDC"]);
});
