/** Which code each command name reaches, and that nothing of v1 is left. */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";

const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-commands-"));
after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

/** Nothing listens on port 1, so no command gets further than its first call. */
const DEAD = "http://127.0.0.1:1";

function run(...args: string[]): Promise<{ code: number; text: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1", STARCAST_STATE_DIR: stateDir };
  for (const name of Object.keys(env)) {
    if (name.startsWith("STARCAST_") && name !== "STARCAST_STATE_DIR") delete env[name];
  }
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(DIST, "index.js"), ...args], { env, timeout: 60_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? Number(err.code) : 0, text: stdout + stderr }),
    );
  });
}

test("vault and proxy are v2, and their old names v2-vault and v2-proxy do the same", async () => {
  const v2Actions = /Use deposit, status, withdraw, close, finalize, approve-module, revoke-module or bump-nonce/;
  const cases: [string, string[], RegExp][] = [
    ["vault", ["nonsense"], v2Actions],
    ["vault", ["status"], /There is no wallet yet\. Run "starcast init" first/],
    ["vault", ["deposit", "0", "--wallet", Keypair.random().secret()], /above 0 USDC/],
    ["proxy", [], /Pass --directory <url> or set STARCAST_DIRECTORY_URL/],
    ["proxy", ["--directory", DEAD], /There is no wallet yet|--channels-contract/],
    ["proxy", ["stray"], /"starcast proxy" takes only options/],
  ];
  await Promise.all(
    cases.map(async ([command, args, message]) => {
      const [now, alias] = await Promise.all([run(command, ...args), run(`v2-${command}`, ...args)]);
      assert.match(now.text, message);
      assert.equal(now.code, 1);
      assert.deepEqual(alias, now, `v2-${command} ${args.join(" ")}`);
    }),
  );
});

const V1_COMMANDS = ["open", "stream", "channel", "topup", "refund", "status", "info", "check-voucher", "v1-vault", "v1-proxy"];

test("a v1 command line does nothing, and no value in it is repeated", async () => {
  const secret = Keypair.random().secret();
  const cases: [string[], string][] = [
    ...V1_COMMANDS.map((name): [string[], string] => [[name, secret], "Unknown command. "]),
    [["vault", "open", secret], "This vault command takes no amount."],
    [["vault", "topup"], "Use deposit, status, withdraw"],
    [["vault", "status", "--vault-id", secret], '"starcast vault" has no option --vault-id.'],
    [["proxy", "--provider", secret], '"starcast proxy" has no option --provider.'],
    [["proxy", "--allow-sensitive", secret], '"starcast proxy" has no option --allow-sensitive.'],
    [["v2-proxy", "--budget", secret], '"starcast proxy" has no option --budget.'],
  ];
  await Promise.all(
    cases.map(async ([args, message]) => {
      const { code, text } = await run(...args);
      assert.equal(code, 1);
      assert.ok(text.includes(message), text);
      assert.ok(!text.includes(secret));
    }),
  );
});

test("the help names every command, and none of v1", async () => {
  const { code, text } = await run("--help");
  const names = (name: string) => new RegExp(`(^|[\\s"(,])${name}\\b`, "m").test(text);
  assert.equal(code, 0);
  for (const name of ["init", "sell", "proxy", "vault", "v2-proxy", "v2-vault"]) assert.ok(names(name), name);
  for (const name of ["check-voucher", "v1-vault", "v1-proxy", "refund"]) assert.ok(!names(name), name);
});

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

/** The local modules that a compiled module needs, also through others. */
function importsOf(start: string): Set<string> {
  const seen = new Set<string>();
  const queue = [start];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    const code = fs.readFileSync(path.join(DIST, file), "utf8");
    for (const [, name] of code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.[^"']+)["']/g)) {
      queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), name)));
    }
  }
  return seen;
}

test("the package holds the v2 modules and what they share, and nothing else", () => {
  const files = fs.readdirSync(DIST).filter((name) => name.endsWith(".js"));
  const shared = fs.readdirSync(path.join(DIST, "shared")).map((name) => `shared/${name}`);
  const reached = importsOf("index.js");
  assert.ok(reached.size >= 18, "found the modules");
  assert.deepEqual([...reached].sort(), [...files, ...shared].sort());
  for (const file of files) assert.match(file, /^(index|v2_\w+)\.js$/);
  for (const file of shared) {
    for (const needed of importsOf(file)) assert.match(needed, /^shared\/\w+\.js$/, `${file} needs ${needed}`);
  }
});
