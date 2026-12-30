#!/usr/bin/env node
/** Opt-in only. The SDKs and generated buyer are never installed into the CLI package. */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { verifySdkClients } from "../test-clients/verify.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixtures = path.join(root, "test-clients");
const stage = fs.mkdtempSync(path.join(root, ".verify-sdk-"));
try {
  // No inherited registry credentials, provider keys, personal configs or testnet state.
  const env = { HOME: stage, PATH: process.env.PATH, LANG: "C", UV_PYTHON_DOWNLOADS: "never" };
  const run = (command, args) => execFileSync(command, args, {
    cwd: stage, env, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", timeout: 180_000,
  }).trim();
  const python = run("python3.12", ["-I", "-S", "-c", "import sys; print(sys.executable)"]);
  const pyVersion = run(python, ["--version"]);
  console.log("Synthetic SDK checks · Node", process.versions.node, "·", pyVersion);
  for (const file of ["package.json", "package-lock.json", "requirements.txt"]) {
    fs.copyFileSync(path.join(fixtures, file), path.join(stage, file));
  }
  run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier", "--fetch-retries=1"]);
  run("uv", ["--no-config", "--no-cache", "--quiet", "pip", "install", "--python", python,
    "--only-binary", ":all:", "--target", "python", "--requirement", "requirements.txt"]);
  await verifySdkClients(stage, python);
  console.log("12 checked fixture receipts. No external inference or payment.");
} finally {
  fs.rmSync(stage, { force: true, recursive: true });
}
