import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { ACTIVATE_CLI, BUILD_CLI, CLI_VERSION, UNINSTALL, commandsFor, exportProofCommand, gatewayCommands, initWallet, limitedKeyCommand, proxyCommand, SDK_PINS, sdkSnippet } from "../src/components/commands.js";
import { ActivityJournal, exportActivity } from "../src/lib/activity.js";
import { readDiagnostic } from "../src/lib/developerDiagnostics.js";
import { DirectoryClient } from "../src/lib/directory.js";
import { Ed25519Signer } from "../src/lib/ed25519.js";
import { SHORT_CHAT } from "../src/lib/market.js";
import { type SignedReceipt, signReceipt } from "../src/lib/protocol.js";
import { type Selection, type SelectionInput, type Tool, TOOL_IDS, TOOLS, checkTestProof, completedTests, developerPort, importTests,
  rememberSelection, selectionFor, selectionLimits } from "../src/lib/selection.js";
import { diagnosticFixture } from "./developerFixture.js";
import { MemoryStorage, offering } from "./support.js";
import { config, FakeTestnet } from "./testnet.js";

const sample: { now_unix: number; selection: Selection; proof: { network: string; receipts: {
  client: string; protocol: string; selection_id: string; receipt: SignedReceipt }[] } } =
    JSON.parse(readFileSync(new URL("../../../../../cli/testdata/selection-proof-v1.json", import.meta.url), "utf8"));
const now = sample.now_unix * 1000;

describe("Developer guides", () => {
  test("the installation and removal commands agree with the packaged CLI", () => {
    const { version } = JSON.parse(readFileSync(new URL("../../../../../cli/package.json", import.meta.url), "utf8"));
    assert.equal(CLI_VERSION, version);
    for (const cmd of [BUILD_CLI, ACTIVATE_CLI, UNINSTALL]) assert.ok(cmd.includes("$HOME/starcast-" + version));
    assert.match(ACTIVATE_CLI, /command -v starcast && starcast --version$/);
    assert.match(UNINSTALL, /installer\.mjs uninstall/);
  });

  test("one validated loopback port reaches every terminal, gateway and SDK generator", () => {
    try {
      for (const input of ["", "0", "01", " 8787", "65536", "123456", "1234567", "5.0", "1e3", "2 --approve"]) {
        developerPort.change(input);
        assert.equal(developerPort.getSnapshot().port, null);
      }
      for (const port of [1, 8377, 8787, 65535]) {
        developerPort.change(String(port));
        assert.equal(developerPort.getSnapshot().port, port);
        assert.ok(proxyCommand(port).includes(`--port ${port} --require-e2ee`));
        assert.equal(initWallet(port), `starcast init --profile ./starcast-selection.json --port ${port}`);
        for (const client of TOOL_IDS) {
          const gateway = gatewayCommands(client, port);
          for (const command of [...Object.values(commandsFor(client, port)), gateway.issue, gateway.preview, gateway.start]) {
            assert.ok(command.includes(`--port ${port}`), command);
            assert.doesNotMatch(command, /--approve|--send|--deposit|--wallet/);
          }
          for (const command of Object.values(gateway)) assert.ok(command.includes('--state-dir "$HOME/team-gateway"'));
          if (client === "openai" || client === "anthropic") for (const language of ["Python", "TypeScript"] as const) {
            const url = `http://127.0.0.1:${port}` + (client === "openai" ? "/v1" : "");
            assert.ok(sdkSnippet(client, language, "valid-model", 60, port).includes(`"${url}"`));
          }
        }
      }
      for (const port of [NaN, -1, 0, 0.5, 65536, "8377 --wallet" as unknown as number]) {
        assert.throws(() => proxyCommand(port));
        assert.throws(() => initWallet(port));
        assert.throws(() => gatewayCommands("curl", port));
        assert.throws(() => commandsFor("curl", port));
        assert.throws(() => sdkSnippet("openai", "Python", "model", 50, port));
      }
      assert.throws(() => commandsFor("curl --approve" as Tool, 8377));
    } finally { developerPort.change("8787"); }
  });

  test("SDK evidence matches the branch’s pinned local clients", () => {
    const fixture = (name: string) => readFileSync(new URL("../../../../../cli/test-clients/" + name, import.meta.url), "utf8");
    const typescript = JSON.parse(fixture("package.json")).dependencies;
    const python = fixture("requirements.txt").split("\n");
    for (const client of ["openai", "anthropic"] as const) {
      const pkg = client === "openai" ? client : "@anthropic-ai/sdk";
      assert.equal(SDK_PINS[client].TypeScript, pkg + "@" + typescript[pkg]);
      assert.ok(python.includes(SDK_PINS[client].Python));
    }
  });

  test("user-entered key constraints tighten profile limits and never become shell text", () => {
    const fields = { budget: "0.002", rpm: "5", concurrent: "1", hour: true };
    const issue = (changes: Partial<typeof fields>) => limitedKeyCommand("curl", 8377, "0.01", { ...fields, ...changes });
    assert.match(issue({}), /--port 8377 .*--daily-stroops 20000 --rpm 5 --concurrent 1 --expires-at-unix/);
    assert.match(issue({ budget: "", hour: false }), /--daily-stroops 100000 --rpm 5 --concurrent 1$/);
    for (const invalid of [{ budget: "0.02" }, { budget: "0.001 --approve" }, { rpm: "61" },
      { rpm: "3 --test" }, { concurrent: "1.0" }, { concurrent: "0" }, { concurrent: "5" }]) assert.throws(() => issue(invalid));
  });

  test("a bounded diagnostic snapshot can only return safe local hints, never signed evidence", async () => {
    const model = sample.selection.service_id;
    const report = diagnosticFixture(model, 8377);
    const inspect = (raw: unknown) => readDiagnostic(new File([JSON.stringify(raw)], "report.json"), "curl", 8377, model);
    const summary = await inspect(report);
    assert.equal(summary.guarded, true);
    assert.equal(summary.matchedDownload, false);
    const profile = sample.selection;
    const latest = {
      ...report,
      policy: { ...report.policy, selection_id: profile.selection_id, max_turn_stroops: profile.max_turn_stroops,
        max_output_tokens: profile.max_output_tokens, daily_budget_stroops: profile.daily_budget_stroops },
      offers: [{ model, seller: profile.sellers[0]!.seller_id }],
    };
    const match = (change: object) => readDiagnostic(new File([JSON.stringify({ ...latest, ...change })],
      "report.json"), "curl", 8377, model, profile);
    assert.equal((await match({})).matchedDownload, true);
    for (const change of [
      { offers: [{ model, seller: "aa".repeat(32) }] },
      { policy: { ...latest.policy, selection_id: "dd".repeat(16) } },
      { policy: { ...latest.policy, max_turn_stroops: "1" } },
      { policy: { ...latest.policy, daily_budget_stroops: "1" } },
      { policy: { ...latest.policy, max_output_tokens: profile.max_output_tokens + 1 } },
    ]) await assert.rejects(match(change), /latest download/);
    assert.equal(summary.fits, false);
    assert.match(summary.issues[0]!, /remaining limits/);
    assert.doesNotMatch(JSON.stringify(summary, (_, v) => typeof v === "bigint" ? String(v) : v),
      /private-|verified|last_verified|<button>|ready_for_planned_workload/);
    const success = { ...report, issues: [], ok: true, ready_for_planned_workload: true, budgets: [{ workload_fits: true }] };
    assert.equal((await inspect(success)).fits, true);
    await assert.rejects(checkTestProof(new MemoryStorage(), success), /receipt file/);
    for (const change of [{ no_spend: false }, { verified_client: true }, { version: "private-version" },
      { network: "stellar-mainnet" }, { client: "openai" }, { protocol: "anthropic-messages" },
      { policy: { ...report.policy, model: "other" } }, { proxy: { ...report.proxy, port: 9999 } },
      { proxy: { ...report.proxy, endpoint: "https://example.com" } }, { issues: [{ code: "toString" }] },
      { directory: { ...report.directory, eligible: 50 } }, { ready_for_planned_workload: true }]) {
      await assert.rejects(inspect({ ...report, ...change }), e => e instanceof Error && !e.message.includes("private-"));
    }
    await assert.rejects(inspect(sample.proof));
    await assert.rejects(inspect({ success: true }));
    await assert.rejects(inspect("x".repeat(262144)), /256 KB/);
    await assert.rejects(readDiagnostic(new File(["private-secret"], "private-name"), "curl", 8377, model),
      e => e instanceof Error && !e.message.includes("private-"));
  });
});

describe("CLI selection handoff", () => {
  test("the request size estimate includes template tokens, price boundaries, context and the tightest alternative", async () => {
    const net = new FakeTestnet();
    net.addSeller();
    const { offerings } = await new DirectoryClient(config, net.fetch).getOfferings();
    const first = offerings[0]!;
    const higher = { ...first, offering: { ...offering, pricing_nusd: {
      ...offering.pricing_nusd, long_context_threshold: 5_000,
      long_context: { input: 100, cache_read: 50, cache_write: 200, output: 400 },
    } } };
    assert.deepEqual(selectionLimits([first], SHORT_CHAT, 500, 50_000n), { planned: 2_000n, bytes: 28_172 });
    assert.deepEqual(selectionLimits([first], SHORT_CHAT, 500, 2_000n), { planned: 2_000n, bytes: 0 });
    // At 5,000 input the short rate still applies. One more token switches the entire bill.
    assert.deepEqual(selectionLimits([higher], SHORT_CHAT, 500, 5_200n), { planned: 2_000n, bytes: 904 });
    assert.deepEqual(selectionLimits([first, higher], { ...SHORT_CHAT, total_input: 5_001 }, 500, 12_002n),
      { planned: 12_002n, bytes: 905 });
    assert.deepEqual(selectionLimits([higher, first], SHORT_CHAT, 500, 12_001n), { planned: 2_000n, bytes: 904 });
    assert.equal(selectionLimits([higher], SHORT_CHAT, 500, 5_199n).bytes, 902);
  });

  test("reproduces the CLI's profile schema and accepts the matching protocol for all six clients", async () => {
    const net = new FakeTestnet();
    const seller = net.addSeller();
    seller.now = () => now;
    seller.offered = sample.selection.sellers[0]!.offering;
    const { offerings } = await new DirectoryClient(config, net.fetch, () => now).getOfferings();
    for (const client of TOOL_IDS) {
      const selection = selectionFor({ client, requirements: {}, plan: SHORT_CHAT, sellers: offerings,
        outputLimit: 512, cap: 20_000n, daily: 100_000n }, now - 5_000);
      assert.match(selection.selection_id, /^[0-9a-f]{32}$/);
      assert.equal(selection.protocol, TOOLS[client].protocol);
      assert.equal(selection.required.tools, TOOLS[client].tools);
      assert.equal(selection.required.encrypted, true);
      assert.deepEqual(Object.keys(selection).sort(), Object.keys(sample.selection).sort());
      assert.equal(selection.sellers.length, 1);
      if (client === "curl") {
        assert.deepEqual({ ...selection, selection_id: sample.selection.selection_id,
          sellers: [{ ...selection.sellers[0]!, seller_id: sample.selection.sellers[0]!.seller_id }] }, sample.selection);
      }
    }
  });

  test("a strict handoff requires a current, affordable, explicitly capable offer", async () => {
    const net = new FakeTestnet();
    net.addSeller();
    const hosted = net.addSeller();
    hosted.offered = { ...offering, aliases: [`starcast/hosted/partner/${offering.service_id}`] };
    const { offerings } = await new DirectoryClient(config, net.fetch).getOfferings();
    const input: SelectionInput = { client: "curl", sellers: offerings.slice(0,1), requirements: {}, plan: SHORT_CHAT,
      outputLimit: 512, cap: 20_000n, daily: 100_000n };
    const run = (change: Partial<SelectionInput>) => () => selectionFor({ ...input, ...change });
    assert.throws(run({ client: "codex" }), /doesn’t support your tool’s API/);
    assert.throws(run({ client: "cursor" }), /Tool support/);
    assert.throws(run({ requirements: { verified_tee: true } }), /verification/);
    assert.throws(run({ sellers: offerings }), /Backup sellers must list the same provider details/);
    assert.throws(run({ sellers: [] }), /seller/);
    assert.throws(run({ cap: 10n }), /exceed your limit/);
    assert.throws(run({ cap: 2_100n }), /No room for input tokens/);
    assert.throws(run({ daily: 1n }), /daily/);
    assert.throws(run({ outputLimit: 8193 }), /limit/);
    assert.throws(() => selectionFor(input, Date.now() + 600_000), /expired/);
    const profile = run({})();
    const store = new MemoryStorage();
    rememberSelection(store, "curl", profile);
    assert.doesNotMatch(store.dump(), /AUTH|seed|token_secret|prompt|messages":|private_key/);
  });

  test("export commands narrow evidence to one validated profile and client", () => {
    const id = sample.selection.selection_id;
    assert.equal(exportProofCommand("curl", id),
      `umask 077 && starcast activity export --proof --selection-id ${id} --client curl > starcast-receipts.json`);
    assert.throws(() => exportProofCommand("curl", id + " --approve"));
    assert.throws(() => exportProofCommand("curl --approve" as Tool, id));
  });

  test("a genuine alternative seller bill cannot qualify the selected coding client route", async () => {
    const { proof, selection } = sample;
    const store = new MemoryStorage();
    const signer = await Ed25519Signer.random();
    const entry = proof.receipts[0]!;
    const alt = { ...selection.sellers[0]!, seller_id: signer.publicKeyHex };
    const receipt = await signReceipt(signer, {
      ...entry.receipt, seller_ed25519_pk: signer.publicKeyHex,
      request_id: `sct_${selection.selection_id}_cursor_00000000000000`,
    });
    const proposed = { ...selection, required: { ...selection.required, tools: true }, sellers: [selection.sellers[0]!, alt] };
    rememberSelection(store, "cursor", proposed);
    const signed = { ...proof, receipts: [{ ...entry, client: "cursor", receipt }] };
    await assert.rejects(checkTestProof(store, signed, now), /primary seller/);
    rememberSelection(store, "cursor", { ...proposed, sellers: [...proposed.sellers].reverse() });
    assert.equal((await checkTestProof(store, signed, now)).length, 1);
  });

  test("old profile receipts do not block newer ones and a mixed file still rejects altered bills", async () => {
    const { proof, selection } = sample;
    const store = new MemoryStorage();
    const entry = proof.receipts[0]!;
    const signer = await Ed25519Signer.random();
    const age = 10 * 86_400;
    const prior = {
      ...selection, selection_id: "d5".repeat(16), expires_at_unix: selection.expires_at_unix - age,
      sellers: [{ ...selection.sellers[0]!, seller_id: signer.publicKeyHex }],
    };
    rememberSelection(store, "curl", prior);
    rememberSelection(store, "curl", selection);
    const receipt = await signReceipt(signer, {
      ...entry.receipt, seller_ed25519_pk: signer.publicKeyHex, channel_id: "87".repeat(32),
      request_id: `sct_${prior.selection_id}_curl_00000000000000`, issued_at_unix: entry.receipt.issued_at_unix - age,
    });
    const old = { ...entry, selection_id: prior.selection_id, receipt };
    for (const receipts of [[old, entry], [entry, old]]) {
      const matches = await checkTestProof(store, { ...proof, receipts }, now);
      assert.deepEqual(matches.map(match => match.selectionId), [selection.selection_id]);
    }
    for (const [bad, valid] of [[old, entry], [entry, old]] as const) {
      const changed = { ...bad, receipt: { ...bad.receipt, turn_nusd: "0" } };
      await assert.rejects(checkTestProof(store, { ...proof, receipts: [valid, changed] }, now), /signature/);
    }
    await assert.rejects(checkTestProof(store, { ...proof, receipts: Array(1_001).fill(entry) }, now), /inspect/);
  });

  test("only a matching seller signature on a signed test ID can prove a CLI charge", async () => {
    const store = new MemoryStorage();
    const { selection, proof } = sample;
    await assert.rejects(checkTestProof(store, proof, now), /No signed test/);
    rememberSelection(store, "curl", selection);
    const valid = await checkTestProof(store, proof, now);
    assert.equal(completedTests(valid).length, 1);
    assert.equal(valid[0]!.receipt.turn_nusd, "2640");
    assert.equal(completedTests([{ ...valid[0]!, needsTool: true }]).length, 0);
    const changed = (key: string, value: unknown) => ({ ...proof, receipts: [{ ...proof.receipts[0]!,
      receipt: { ...proof.receipts[0]!.receipt, [key]: value } }] });
    for (const bad of [{ success: true }, { ...proof, network: "stellar-mainnet" },
      { ...proof, receipts: [{ ...proof.receipts[0]!, client: "openai" }] }, changed("sig", "0".repeat(128)),
      changed("service_id", "wrong"), changed("request_id", "faked_id"), changed("turn_nusd", "0"),
      changed("finish_reason", "cancelled"), changed("response_hash", "a".repeat(64))]) {
      await assert.rejects(checkTestProof(store, bad, now));
    }
    await assert.rejects(checkTestProof(store, proof, now + 10 * 86400_000), /more than seven days since this profile expired/);
    rememberSelection(store, "curl", { ...selection, max_turn_stroops: "26" });
    await assert.rejects(checkTestProof(store, proof, now), /doesn’t match your profile or its token counts/);
    rememberSelection(store, "curl", selection);
    const journal = new ActivityJournal(store);
    const file = new File([JSON.stringify(proof)], "receipts.json");
    assert.equal((await importTests(store, journal, file, now)).added, 1);
    assert.equal((await importTests(store, journal, file, now)).added, 0);
    const entries = journal.getSnapshot().entries;
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.responseChecked, false);
    assert.equal(entries[0]!.testedProfile, selection.selection_id);
    journal.reload();
    assert.equal(journal.getSnapshot().entries[0]!.testedProfile, selection.selection_id);
    const signed = valid[0]!;
    const altered = (id: string, seq: string) => ({ ...signed, receipt: { ...signed.receipt, request_id: id, seq } });
    await assert.rejects(journal.importProofs([altered("another", "9"), altered("duplicate", signed.receipt.seq)]), /channel sequence/);
    assert.equal(journal.getSnapshot().entries.length, 1);
    assert.equal(await journal.importProofs([signed]), 0);
    assert.doesNotMatch(exportActivity(entries), /sct_|sig|hash|request_id|channel_id|authorization/);
  });
});
