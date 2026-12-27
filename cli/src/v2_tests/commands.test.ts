/** Which code each command name reaches, and that v2 stands without the v1 code. */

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

test("v1-vault and v1-proxy are the commands that vault and proxy were before", async () => {
  const [unknown, status, proxy] = await Promise.all([
    run("v1-vault", "nonsense"),
    run("v1-vault", "status"),
    run("v1-proxy", "--provider", DEAD, "--port", "0"),
  ]);
  assert.match(unknown.text, /Unknown v1-vault command\. Use open, status, topup, withdraw or exit/);
  assert.match(status.text, /Pass --vault-id <id>/);
  assert.match(proxy.text, /Starcast OpenAI-Compatible MPP Proxy/);
  for (const { code } of [unknown, status, proxy]) assert.equal(code, 1);
});

test("a v1 command line is told where to go, and no value in it is repeated", async () => {
  const secret = Keypair.random().secret();
  const cases: [string[], string][] = [
    [["vault", "open", secret], '"starcast vault" has no command "open". That is now part of "starcast v1-vault".'],
    [["vault", "topup", secret], '"starcast vault" has no command "topup". That is now part of "starcast v1-vault".'],
    [["v2-vault", "exit", secret], '"starcast vault" has no command "exit". That is now part of "starcast v1-vault".'],
    [["vault", "status", "--vault-id", secret], '"starcast vault" has no option --vault-id. That is now part of "starcast v1-vault".'],
    [["proxy", "--provider", secret], '"starcast proxy" has no option --provider. That is now part of "starcast v1-proxy".'],
    [["proxy", "--vault"], '"starcast proxy" has no option --vault. That is now part of "starcast v1-proxy".'],
    [["v2-proxy", "--budget", secret], '"starcast proxy" has no option --budget. That is now part of "starcast v1-proxy".'],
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

test("the help names all of these commands", async () => {
  const { code, text } = await run("--help");
  assert.equal(code, 0);
  for (const name of ["proxy", "vault", "v1-proxy", "v1-vault", "v2-proxy", "v2-vault", "check-voucher"]) {
    assert.match(text, new RegExp(`(^|[\\s"(,])${name}\\b`, "m"), name);
  }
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

test("no v2 module needs v1 code, so v1 can be deleted", () => {
  const files = fs.readdirSync(DIST).filter((name) => name.endsWith(".js"));
  const shared = fs.readdirSync(path.join(DIST, "shared")).map((name) => `shared/${name}`);
  const v2 = files.filter((name) => name.startsWith("v2_"));
  assert.ok(v2.length >= 12 && shared.length >= 7, "found the modules");
  for (const file of v2) {
    for (const needed of importsOf(file)) assert.match(needed, /^(v2_\w+|shared\/\w+)\.js$/, `${file} needs ${needed}`);
  }
  for (const file of shared) {
    for (const needed of importsOf(file)) assert.match(needed, /^shared\/\w+\.js$/, `${file} needs ${needed}`);
  }
  // The search itself works: v1 does build on the shared modules.
  assert.ok(importsOf("proxy.js").has("shared/state.js") && importsOf("proxy.js").has("stream_validator.js"));
});
