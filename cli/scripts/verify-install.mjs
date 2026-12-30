/** Install the lockfile build as a new user would, without touching global npm state. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
const script = path.join(root, "scripts", "installer.mjs");
const scratch = fs.mkdtempSync(path.join(root, ".verify-install-"));
const state = path.join(scratch, "state");
const prefix = path.join(scratch, "version");
const options = { encoding: "utf8", cwd: scratch, env: { ...process.env, STARCAST_STATE_DIR: state } };
const run = (...args) => execFileSync(process.execPath, [script, ...args], {
  ...options, stdio: ["ignore", "pipe", "pipe"],
});
try {
  const { file, version, sha256 } = JSON.parse(run("pack", scratch));
  const archive = path.join(scratch, file);
  assert.equal(createHash("sha256").update(fs.readFileSync(archive)).digest("hex"), sha256);
  assert.equal(fs.readFileSync(archive + ".sha256", "utf8"), sha256 + "  " + file + "\n");
  assert.throws(() => run("install", archive, "0".repeat(64), prefix), /SHA-256/);
  assert.equal(fs.existsSync(prefix), false);
  run("install", archive, sha256, prefix);
  const bin = path.join(prefix, "node_modules", ".bin", "starcast");
  assert.equal(execFileSync(bin, ["--version"], options).trim(), "starcast " + version);
  assert.match(execFileSync(bin, ["--help"], options), /tools issue/);
  assert.throws(() => run("install", archive, sha256, prefix), /new directory/);
  const packageDir = path.join(prefix, "node_modules", "starcast");
  assert.ok(fs.existsSync(path.join(packageDir, "npm-shrinkwrap.json")));
  assert.ok(fs.existsSync(path.join(packageDir, "MARKET.md")));
  const service = "examples/starcast-gateway.service";
  assert.deepEqual(fs.readFileSync(path.join(packageDir, service)), fs.readFileSync(path.join(root, service)));
  assert.ok(!fs.existsSync(path.join(packageDir, "dist", ".test")));
  assert.ok(!fs.existsSync(path.join(packageDir, "dist", "v2_tests")));
  assert.ok(!fs.existsSync(path.join(packageDir, "testdata")));
  assert.ok(!fs.existsSync(path.join(packageDir, "test-clients")));
  const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest.dependencies), ["@stellar/stellar-sdk"]);
  for (const name of ["openai", "@anthropic-ai/sdk"]) {
    assert.ok(!fs.existsSync(path.join(prefix, "node_modules", name)));
  }
  fs.writeFileSync(path.join(prefix, "keep"), "unchanged");
  run("uninstall", prefix);
  assert.equal(fs.existsSync(bin), false);
  assert.equal(fs.existsSync(packageDir), false);
  assert.equal(fs.existsSync(state), false);
  assert.equal(fs.readFileSync(path.join(prefix, "keep"), "utf8"), "unchanged");
  // Repeat the web guide from the repository root with a disposable home,
  // including the fresh shell that runs diagnostics beside a running proxy.
  const home = path.join(scratch, "user home");
  fs.mkdirSync(home, { mode: 0o700 });
  const guided = path.join(home, "starcast-" + version);
  const shell = command => execFileSync("/bin/sh", ["-ec", command], {
    ...options, cwd: path.dirname(root), stdio: ["ignore", "pipe", "pipe"],
    env: { ...options.env, HOME: home, npm_config_cache: process.env.npm_config_cache ?? path.join(process.env.HOME, ".npm") },
  });
  assert.match(shell('node cli/scripts/installer.mjs from-source "$HOME/starcast-' + version + '"'), /Local build SHA-256 [a-f0-9]{64}/);
  const activate = 'export PATH="$HOME/starcast-' + version + '/node_modules/.bin:$PATH" && command -v starcast && starcast --version';
  assert.equal(shell(activate).trim(), path.join(guided, "node_modules/.bin/starcast") + "\nstarcast " + version);
  assert.throws(() => run("from-source", guided), /new directory/);
  shell('node cli/scripts/installer.mjs uninstall "$HOME/starcast-' + version + '"');
  assert.equal(fs.existsSync(path.join(guided, "node_modules/.bin/starcast")), false);
  assert.equal(fs.existsSync(state), false);
  assert.equal(fs.existsSync(path.join(home, ".starcast")), false);
  process.stdout.write("Verified the archive and guided installs and removal of starcast " + version + ".\n");
} finally { fs.rmSync(scratch, { force: true, recursive: true }); }
