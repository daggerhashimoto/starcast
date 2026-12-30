/** Opt-in macOS exercise with the locally installed CLI binaries. The only model is a
 * scripted seller. Never use a personal account, a cloud endpoint or a networked wallet. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { codingClientLaunch } from "../dist/.test/v2_clients.js";
import { clientRequirements } from "../dist/.test/v2_market.js";
import { verifyReceipt } from "../dist/.test/v2_protocol.js";
import { say, until } from "../dist/.test/v2_tests/market.js";
import { strictMarket } from "../dist/.test/v2_tests/strict_market.js";

const launcher = "/usr/bin/sandbox-exec";
const root = fileURLToPath(new URL("../dist/.test/", import.meta.url));
if (process.platform !== "darwin" || !fs.existsSync(launcher)) {
  throw new Error("These opt-in checks need the macOS sandbox. No client was launched.");
}

function installed(command) {
  for (const dir of process.env.PATH.split(path.delimiter).filter(p => path.isAbsolute(p))) {
    const file = path.join(dir, command);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return fs.realpathSync(file);
  }
  throw new Error("Missing the local " + command + " executable.");
}

// Deny helper processes and non-fixture network access even for the version check.
// Both clients get a new home. No parent configuration, proxy, service key or token is inherited.
function isolated(file, args, work, port, settings = {}) {
  assert.ok(Number.isSafeInteger(port) && port > 0 && port < 65536);
  const policy = `(version 1)
(allow default)
(deny network*)
(deny process-fork)
(deny process-exec)
(allow process-exec (literal (param "CLIENT")))
(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.security.agent")
  (global-name "com.apple.securityd.xpc") (global-name "com.apple.secd") (global-name "com.apple.pasteboard.1"))
(deny file-write*)
(deny file-read-data (subpath (param "HOMES")) (subpath (param "REPO")) (subpath "/Volumes") (subpath "/private/var/folders"))
(allow file-read* (literal (param "CLIENT")))
(allow file-read-data file-read* file-write* (subpath (param "WORK")) (literal "/dev/null"))
(allow network-outbound (remote tcp "localhost:${port}"))`;
  const env = {
    HOME: work, PATH: "/usr/bin:/bin", TMPDIR: path.join(work, "tmp"), LANG: "en_US.UTF-8",
    TERM: "dumb", NO_COLOR: "1", CODEX_HOME: work, CLAUDE_CONFIG_DIR: work,
    DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...settings,
  };
  return new Promise((resolve, reject) => {
    const child = spawn(launcher, [
      "-D", "CLIENT=" + file, "-D", "WORK=" + work, "-D", "HOMES=" + path.dirname(fs.realpathSync(homedir())),
      "-D", "REPO=" + path.resolve(root, "../../.."), "-p", policy, file, ...args,
    ], { cwd: work, env, stdio: ["ignore", "pipe", "ignore"], timeout: 45_000, killSignal: "SIGKILL" });
    let stdout = "";
    child.stdout.on("data", chunk => { if (stdout.length < 32768) stdout += chunk; });
    child.on("error", () => reject(new Error("Could not start the isolated client")));
    child.on("close", status => status === 0
      ? resolve(stdout)
      : reject(new Error("Local client stopped before completion. Check the installed binary and its supported options.")));
  });
}

for (const client of ["codex", "claude-code"]) {
  test(client + " receives a streamed tool call and sends back its result through the scoped proxy", async t => {
    const codex = client === "codex";
    const { protocol } = clientRequirements(client);
    // This temporary directory is the client's whole working tree and state. A fresh
    // local thread lets Codex query an empty goal without modifying a real thread.
    const work = fs.realpathSync(fs.mkdtempSync(path.join(root, "agent-")));
    t.after(() => fs.rmSync(work, { force: true, recursive: true }));
    fs.mkdirSync(path.join(work, "tmp"));
    const sample = path.join(work, "sample.txt");
    fs.writeFileSync(sample, "prism test line\n");
    const fixture = {
      offering: { protocols: [protocol], supports_tools: true },
      script: (request, n) => {
        if (n !== 1) return { deltas: say("starcast", "_ready") };
        const name = codex ? "ns5_goals_get_goal" : "Read";
        if (!request.tools?.some(tool => tool.name === name)) return { refuse: { status: 400, code: "missing_tool" } };
        return {
          deltas: [{ type: "delta", tool_call: {
            index: 0, id: "call_fixture", name, arguments: JSON.stringify(codex ? {} : { file_path: sample }),
          } }],
          finish: "tool_calls",
        };
      },
    };
    const { market, proxy, issued, profile, activity, journal, owner } = await strictMarket(t, [fixture, fixture], {
      protocol, required: { tools: true, reasoning: false, verified_tee: false, encrypted: true },
      max_output_tokens: 1024, max_turn_stroops: "600000", daily_budget_stroops: "1200000",
    }, client);
    assert.equal(profile.sellers.length, 2);
    const launch = codingClientLaunch(client, profile, proxy.baseUrl + (codex ? "/v1" : ""), issued.secret);
    const file = installed(launch.command);
    const port = Number(new URL(proxy.baseUrl).port);
    const version = (await isolated(file, ["--version"], work, port)).match(/\b\d+\.\d+\.\d+\b/)?.[0];
    assert.ok(version, "Expected a version number from the installed client");
    const args = [
      ...launch.args, ...(codex ? ["exec", "--skip-git-repo-check", "--ignore-user-config", "--sandbox", "read-only"]
        : ["--no-session-persistence", "--tools", "Read", "-p"]), "Reply ready after checking the fixture.",
    ];
    assert.ok(!args.some(arg => arg.includes(issued.secret)));
    const output = await isolated(file, args, work, port, launch.env);
    assert.ok(output.includes("starcast_ready"), "Client did not receive the final text");
    const seller = market.sellers.find(s => s.id === profile.sellers[0].seller_id);
    assert.ok(seller);
    const other = market.sellers.find(s => s !== seller);
    assert.equal(other.requests.length, 0, "neither turn may reach the alternative");
    assert.equal(other.reserves.size, 0);
    assert.equal(seller.requests.length, 2);
    assert.equal(seller.e2eeHeaders.length, 2);
    assert.ok(seller.requests.every(r => r.max_output_tokens === profile.max_output_tokens));
    const result = seller.requests[1].messages.at(-1).content[0];
    assert.equal(result.type, "tool_result");
    assert.equal(result.tool_call_id, "call_fixture");
    assert.ok(codex ? /"goal":\s*null/.test(result.content) : result.content.includes("prism test line"),
      "Expected the local goal lookup or sample file, without a tool error");
    assert.equal(activity().length, 2);
    assert.ok(activity().every(r => r.billing === "checked" && r.delivery === "complete" && r.client === client));
    const { receipts } = journal.proofs(owner);
    assert.equal(receipts.length, 2);
    assert.ok(receipts.every(({ receipt }) => verifyReceipt(receipt) &&
      receipt.usage.input_tokens === 10 && receipt.usage.output_tokens === 5));
    await until(() => seller.paidStroops === 140n, "both synthetic payments");
    t.diagnostic(`${client} ${version} passed with two signed bills, using a simulated ledger.`);
  });
}
