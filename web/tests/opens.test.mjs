// Opens that collide. Each takes the next number from a counter, so when several land in one ledger
// all but one fail with "outside of the footprint". Only that confirmed failure may be sent again:
// after any unknown outcome a resend could lock a second deposit. These tests run the real
// `stellar.ts` against a simulated RPC that answers with real XDR.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SorobanDataBuilder, TransactionBuilder, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { send, server, visit } from "./helpers.mjs";

const PASSPHRASE = "Test SDF Network ; September 2015";
const GIVE_UP =
  "Many people are opening at once, and others got in first each time. Nothing was deposited. Try again in a minute.";
const ext = xdr.ExtensionPoint.v0();

/** A `getTransaction` answer: success returning number 7, or a failure for `reason`. */
function outcome(reason, envelopeXdr, ledger) {
  const storageLimit = xdr.ScError.sceStorage(xdr.ScErrorCode.scecExceededLimit);
  const [error, text] = {
    "contract-error": [xdr.ScError.sceContract(12), "contract call failed"],
    "other-limit": [storageLimit, "contract data key size exceeds the network limit"],
  }[reason] ?? [storageLimit, "trying to access contract data key outside of the footprint"];
  const event = new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext,
      contractId: null,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(error)],
          data: xdr.ScVal.scvVec([xdr.ScVal.scvString(text), nativeToScVal(11n, { type: "u64" })]),
        }),
      ),
    }),
  });
  const failed = reason !== "success";
  const trapped = xdr.OperationResult.opInner(
    xdr.OperationResultTr.invokeHostFunction(
      xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped(),
    ),
  );
  return {
    status: failed ? "FAILED" : "SUCCESS",
    ledger,
    createdAt: "0",
    applicationOrder: 1,
    feeBump: false,
    envelopeXdr,
    ...(["success", "no-events", "footprint-in-meta"].includes(reason)
      ? {}
      : { diagnosticEventsXdr: [event.toXdr("base64")] }),
    resultXdr: new xdr.TransactionResult({
      feeCharged: 100n,
      result: failed
        ? xdr.TransactionResultResult.txFailed([trapped])
        : xdr.TransactionResultResult.txSuccess([]),
      ext: xdr.TransactionResultExt.v0(),
    }).toXdr("base64"),
    resultMetaXdr: xdr.TransactionMeta.v4(
      new xdr.TransactionMetaV4({
        ext,
        txChangesBefore: [],
        operations: [],
        txChangesAfter: [],
        sorobanMeta: failed
          ? null
          : new xdr.SorobanTransactionMetaV2({
              ext: xdr.SorobanTransactionMetaExt.v0(),
              returnValue: nativeToScVal(7n, { type: "u64" }),
            }),
        events: [],
        diagnosticEvents: reason === "footprint-in-meta" ? [event] : [],
      }),
    ).toXdr("base64"),
  };
}

/**
 * Answers the page's Soroban RPC calls. `plan` names what happens to each transaction in turn, and
 * the rest succeed: a failure reason, or a way of never learning the outcome ("lost-send",
 * "lost-poll", "not-found").
 */
async function fakeRpc(page, plan = []) {
  const rpc = { plan: [...plan], sends: [] };
  const results = new Map();
  let ledger = 1000;
  await page.route("https://soroban-testnet.stellar.org/**", async (route) => {
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const { id, method, params } = route.request().postDataJSON();
    const reply = (result) =>
      route.fulfill({
        headers,
        json: { jsonrpc: "2.0", id, result: { latestLedger: ledger, latestLedgerCloseTime: "0", ...result } },
      });
    if (method === "getLedgerEntries") {
      const key = xdr.LedgerKey.fromXdr(params.keys[0], "base64");
      // This node never shows the failed transactions, so the sequence number stays behind.
      const account = new xdr.AccountEntry({
        accountId: key.account.accountId,
        balance: 1_000_000_000n,
        seqNum: 50n,
        numSubEntries: 0,
        inflationDest: null,
        flags: 0,
        homeDomain: "",
        thresholds: Buffer.from([1, 0, 0, 0]),
        signers: [],
        ext: xdr.AccountEntryExt.v0(),
      });
      return reply({
        entries: [
          { key: params.keys[0], xdr: xdr.LedgerEntryData.account(account).toXdr("base64"), lastModifiedLedgerSeq: 1 },
        ],
      });
    }
    if (method === "simulateTransaction")
      return reply({
        id: "1",
        events: [],
        minResourceFee: "100",
        transactionData: new SorobanDataBuilder().build().toXdr("base64"),
        results: [{ auth: [], xdr: nativeToScVal(7n, { type: "u64" }).toXdr("base64") }],
      });
    if (method === "sendTransaction") {
      const tx = TransactionBuilder.fromXDR(params.transaction, PASSPHRASE);
      const hash = Buffer.from(tx.hash()).toString("hex");
      const fate = rpc.plan.shift() ?? "success";
      rpc.sends.push({ hash, sequence: Number(tx.sequence), method: String(tx.operations[0].func.invokeContract.functionName) });
      ledger++;
      const unknown = ["lost-send", "lost-poll", "not-found"].includes(fate);
      results.set(hash, unknown ? fate : outcome(fate, params.transaction, ledger));
      return fate === "lost-send" ? route.abort() : reply({ status: "PENDING", hash });
    }
    assert.equal(method, "getTransaction");
    const result = results.get(params.hash);
    if (result === "lost-poll") return route.abort();
    if (rpc.time) return reply({ status: "NOT_FOUND", oldestLedgerCloseTime: "0", ...rpc.time(), ...result });
    return reply(typeof result === "object" ? result : { status: "NOT_FOUND" });
  });
  return rpc;
}

/** Runs one real open in the page. Waits are recorded and skipped. */
function open(page, { call = "invokeMppOpenChannel", mode = "session" } = {}) {
  return page.evaluate(
    async ([call, mode]) => {
      const stellar = await import("/src/lib/stellar.ts?original");
      const { DEFAULT_CONTRACT_CONFIG: config } = await import("/src/config/contracts.ts");
      const sdk = await (await import("/src/lib/stellarSdk.ts")).loadStellarSdk();
      const key = sdk.Keypair.random();
      const statuses = [];
      const waits = [];
      let approvals = 0;
      const signer = {
        mode,
        address: key.publicKey(),
        signTransactionXdr: async (txXdr, passphrase) => {
          approvals++;
          const tx = sdk.TransactionBuilder.fromXDR(txXdr, passphrase);
          tx.sign(key);
          return tx.toXDR();
        },
      };
      const realSetTimeout = window.setTimeout;
      window.setTimeout = (fn, ms, ...args) => {
        // 1200 ms is the pause between looks at a sent transaction.
        if (ms >= 1000 && ms !== 1200) waits.push(ms);
        return realSetTimeout(fn, ms >= 1000 ? 0 : ms, ...args);
      };
      try {
        const { channelId, vaultId } = await stellar[call]({
          config: { ...config, mppVaultId: config.mppVaultId || config.mppChannelId },
          client: key.publicKey(),
          clientEd25519PkHex: "11".repeat(32),
          provider: sdk.Keypair.random().publicKey(),
          depositStroops: 20_000_000n,
          pricePerTokenStroops: 10n,
          signer,
          status: (s) => statuses.push(s),
        });
        return { id: Number(channelId ?? vaultId), statuses, waits, approvals };
      } catch (e) {
        return { error: e.message, statuses, waits, approvals };
      } finally {
        window.setTimeout = realSetTimeout;
      }
    },
    [call, mode],
  );
}

test("an open that lost its number is simulated, signed and sent again until it lands", async (t) => {
  const page = await visit(t);
  const rpc = await fakeRpc(page, ["footprint", "footprint-in-meta"]);
  const result = await open(page);
  assert.equal(result.id, 7);
  assert.equal(result.approvals, 3, "each send is signed again");
  assert.equal(new Set(rpc.sends.map((s) => s.hash)).size, 3);
  assert.deepEqual(rpc.sends.map((s) => s.sequence), [51, 52, 53], "a failed transaction uses up its number");
  assert.equal(result.waits.length, 2);
  result.waits.forEach((ms, i) => assert.ok(ms >= 1000 && ms <= 10_000 * (i + 1), `wait ${i + 1}: ${ms}`));
  assert.deepEqual(result.statuses, [
    "Another buyer opened at the same moment, so nothing was deposited. Trying again (2 of 6)…",
    "Another buyer opened at the same moment, so nothing was deposited. Trying again (3 of 6)…",
  ]);

  for (const [call, method] of [
    ["invokeMppOpenRelayChannel", "open_relay_channel"],
    ["invokeVaultOpen", "open_vault"],
  ]) {
    rpc.plan.push("footprint");
    rpc.sends.length = 0;
    const again = await open(page, { call });
    assert.equal(again.id, 7, again.error);
    assert.deepEqual(rpc.sends.map((s) => s.method), [method, method]);
    assert.equal(again.statuses.length, 1);
  }
});

test("Freighter is asked to approve again, and the status says why", async (t) => {
  const page = await visit(t);
  await fakeRpc(page, ["footprint"]);
  const result = await open(page, { mode: "freighter" });
  assert.deepEqual([result.id, result.approvals], [7, 2]);
  assert.deepEqual(result.statuses, [
    "Another buyer opened at the same moment, so nothing was deposited. Freighter will ask you to approve again (try 2 of 6)…",
  ]);
});

for (const fate of ["lost-send", "lost-poll", "not-found"]) {
  test(`an open with an unknown outcome is never sent again (${fate})`, async (t) => {
    const page = await visit(t);
    const rpc = await fakeRpc(page);
    for (const before of [[], ["footprint"]]) {
      rpc.plan = [...before, fate];
      rpc.sends.length = 0;
      const result = await open(page);
      assert.ok(result.error, "the open must not report success");
      assert.doesNotMatch(result.error, /Nothing was deposited/, "it may have been");
      assert.equal(rpc.sends.length, before.length + 1);
      assert.equal(result.waits.length, before.length);
    }
  });
}

test("a sent deposit is looked up until the ledger decides, and never guessed", async (t) => {
  const page = await visit(t);
  const rpc = await fakeRpc(page);
  const find = (hash, validUntil) =>
    page.evaluate(
      async ([hash, validUntil]) => {
        const { findOpenedVault } = await import("/src/lib/stellar.ts?original");
        const { DEFAULT_CONTRACT_CONFIG: config } = await import("/src/config/contracts.ts");
        const realSetTimeout = window.setTimeout;
        window.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 1200 ? 0 : ms, ...args);
        try {
          const found = await findOpenedVault({ config, sent: { hash, validUntil } });
          return found && [Number(found.vaultId), found.meta.txHash === hash];
        } catch (e) {
          return e.message;
        } finally {
          window.setTimeout = realSetTimeout;
        }
      },
      [hash, validUntil],
    );

  // Named before it is sent, and valid for a minute.
  const sent = await page.evaluate(async () => {
    const { invokeVaultOpen } = await import("/src/lib/stellar.ts?original");
    const { DEFAULT_CONTRACT_CONFIG: config } = await import("/src/config/contracts.ts");
    const sdk = await (await import("/src/lib/stellarSdk.ts")).loadStellarSdk();
    const key = sdk.Keypair.random();
    let named;
    await invokeVaultOpen({
      config,
      clientEd25519PkHex: "11".repeat(32),
      depositStroops: 1n,
      signer: {
        mode: "session",
        address: key.publicKey(),
        signTransactionXdr: async (xdr, passphrase) => {
          const tx = sdk.TransactionBuilder.fromXDR(xdr, passphrase);
          tx.sign(key);
          return tx.toXDR();
        },
      },
      beforeSend: async (tx) => {
        named = tx;
      },
    });
    return { ...named, left: named.validUntil - Date.now() / 1000 };
  });
  assert.equal(sent.hash, rpc.sends[0].hash);
  assert.ok(sent.left > 0 && sent.left <= 61, `valid for ${sent.left}s`);
  assert.deepEqual(await find(sent.hash, sent.validUntil), [7, true]);

  // Not seen yet: wait. Only a ledger that closed after the deadline rules it out.
  let now = 98;
  rpc.time = () => ({ latestLedgerCloseTime: String(now++) });
  assert.equal(await find("ab".repeat(32), 100), null);
  assert.equal(now, 102, "it looked again until a ledger closed after second 100");

  rpc.time = () => ({ oldestLedgerCloseTime: "500", latestLedgerCloseTime: "900" });
  assert.match(await find("ab".repeat(32), 100), /too old to check here/);

  // Anything that proves nothing is an error, never "nothing was deposited".
  rpc.time = () => ({ oldestLedgerCloseTime: undefined, latestLedgerCloseTime: undefined });
  assert.match(await find("ab".repeat(32), 100), /no new one was made/);
  rpc.time = () => ({ latestLedgerCloseTime: "900" });
  assert.match(await find("ab".repeat(32), 0), /no new one was made/);
  rpc.time = () => ({ latestLedgerCloseTime: "99" });
  assert.match(await find("ab".repeat(32), 100), /no new one was made/, "a ledger that stands still");
  await page.route("https://soroban-testnet.stellar.org/**", (route) => route.abort());
  assert.match(await find("ab".repeat(32), 100), /no new one was made/);
});

test("every other failure is reported once, as before", async (t) => {
  const page = await visit(t);
  const rpc = await fakeRpc(page);
  for (const reason of ["contract-error", "other-limit", "no-events"]) {
    rpc.plan = [reason];
    rpc.sends.length = 0;
    const result = await open(page);
    assert.match(result.error, /^On-chain transaction failed at ledger \d+/, reason);
    assert.deepEqual([rpc.sends.length, result.waits.length, result.statuses.length], [1, 0, 0], reason);
  }
});

test("an open that keeps losing gives up after six sends and says nothing was deposited", async (t) => {
  const page = await visit(t);
  const rpc = await fakeRpc(page, Array(9).fill("footprint"));
  const result = await open(page);
  assert.equal(result.error, GIVE_UP);
  assert.equal(rpc.sends.length, 6);
  assert.equal(result.waits.length, 5);
});

test("the chat shows why it is trying again, then the plain error", async (t) => {
  const page = await visit(t, 1440, 900, async (context) => {
    // Use the real open instead of the simulated one, with the shortest waits.
    await context.addInitScript(() => (Math.random = () => 0));
    return "worker=" + encodeURIComponent(server.origin);
  });
  const rpc = await fakeRpc(page, Array(6).fill("footprint"));
  await page.route(/\/src\/lib\/stellar\.ts(\?t=\d+)?$/, (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `export * from "/tests/ledger.mjs";
        export { invokeMppOpenChannel } from "/src/lib/stellar.ts?original";`,
    }),
  );
  await page.reload();
  await page.getByTitle(/USDC \/ token/).waitFor();
  await send(page, "Hello from a busy moment");
  await page.getByText(/Another buyer opened at the same moment.*Trying again \(2 of 6\)/).first().waitFor();
  await page.getByRole("alert").getByText(GIVE_UP).waitFor({ timeout: 20_000 });
  assert.equal(rpc.sends.length, 6);
});
