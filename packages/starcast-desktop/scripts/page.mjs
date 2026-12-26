/**
 * Builds the page of the app into `page/`: the production build of `starcast-web`, with one change.
 * The website talks to its services itself. In the app Rust does that, so the policy of the page
 * loses every host and gets the way to Rust instead.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../../starcast-web/", import.meta.url));
const page = fileURLToPath(new URL("../page", import.meta.url));
const { status } = spawnSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--outDir", page, "--emptyOutDir"], {
  cwd: web,
  stdio: "inherit",
});
if (status !== 0) process.exit(status ?? 1);

const file = `${page}/index.html`;
const html = readFileSync(file, "utf8");
const closed = html.replace(/connect-src 'self'[^;"]*/, "connect-src 'self' ipc: http://ipc.localhost");
if (closed === html) throw new Error("index.html has no Content-Security-Policy to change");
writeFileSync(file, closed);
