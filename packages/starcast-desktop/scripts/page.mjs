/**
 * Builds the page of the app into `page/`. `starcast-web` has a build of its own for that. Until it is
 * there, this takes the website, with one change: the website talks to its services itself, and in the app
 * Rust does that. So the policy of the page loses every host and gets the way to Rust instead.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../../starcast-web/", import.meta.url));
const page = fileURLToPath(new URL("../page", import.meta.url));
const file = `${page}/index.html`;
const run = (command, args) => {
  const { status } = spawnSync(command, args, { cwd: web, stdio: "inherit" });
  if (status !== 0) process.exit(status ?? 1);
};

if (existsSync(`${web}/vite.desktop.config.ts`)) {
  run("npm", ["run", "build:desktop"]);
} else {
  run(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--outDir", page, "--emptyOutDir"]);
  const html = readFileSync(file, "utf8");
  writeFileSync(file, html.replace(/connect-src 'self'[^;"]*/, "connect-src 'self' ipc: http://ipc.localhost"));
}

const policy = readFileSync(file, "utf8").match(/connect-src ([^;"]*)/)?.[1];
if (policy !== "'self' ipc: http://ipc.localhost") throw new Error(`The page may talk to "${policy}"`);
