/**
 * Builds the page of the app into `page/`, with the build that `starcast-web` has for it. The page talks
 * to no host itself, as Rust does that. So its policy may name the way to Rust and nothing else.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../../starcast-web/", import.meta.url));
const { status } = spawnSync("npm", ["run", "build:desktop"], { cwd: web, stdio: "inherit" });
if (status !== 0) process.exit(status ?? 1);

const file = new URL("../page/index.html", import.meta.url);
const policy = readFileSync(file, "utf8").match(/connect-src ([^;"]*)/)?.[1];
if (policy !== "'self' ipc: http://ipc.localhost") throw new Error(`The page may talk to "${policy}"`);
