/**
 * Packs `dist` into installers for this system and starts each packed app once. The arguments are the
 * processor types, for instance `--arm64 --x64`. `npm run build` in the package comes first.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
if (!existsSync("dist/main.js")) throw new Error('Run "npm run build" in packages/starcast-desktop first');

const { devDependencies } = JSON.parse(readFileSync("package.json", "utf8"));
const archs = process.argv.slice(2).filter((arg) => /^--(arm64|x64)$/.test(arg));
const cli = createRequire(import.meta.url).resolve("electron-builder/cli.js");
run(process.execPath, [
  cli,
  "--projectDir", ".",
  "--config", "build/electron-builder.yml",
  `-c.electronVersion=${devDependencies.electron}`,
  "--publish", "never",
  ...archs,
]);

const APPS = {
  darwin: ["mac-arm64/Starcast.app/Contents/MacOS/starcast", "mac/Starcast.app/Contents/MacOS/starcast"],
  win32: ["win-unpacked/starcast.exe"],
  linux: ["linux-unpacked/starcast"],
};
const apps = APPS[process.platform].map((path) => join("out", path)).filter((path) => existsSync(path));
if (apps.length < Math.max(1, archs.length)) throw new Error("A packed app is not where it was expected");
for (const app of apps) smokeTest(app);

/** The app's exit code and a file say how it went: a Windows app has no console to print to. */
function smokeTest(app) {
  const report = resolve("out", "smoke-test.json");
  rmSync(report, { force: true });
  const { status, signal } = spawnSync(resolve(app), ["--smoke-test", report], { stdio: "inherit", timeout: 120_000 });
  console.log(`${app}: exit ${status ?? signal}`);
  console.log(existsSync(report) ? readFileSync(report, "utf8") : "It wrote no report");
  if (status !== 0) process.exit(1);
}

function run(command, args) {
  const { status } = spawnSync(command, args, { stdio: "inherit" });
  if (status !== 0) process.exit(status ?? 1);
}
