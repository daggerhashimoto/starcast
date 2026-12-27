/**
 * Makes the release build, without the folder names of the computer that makes it. The compiler and the C
 * code of the crates write the paths of their sources into the app, for error messages that nobody sees.
 * `check-release.mjs` then looks at the result.
 *
 *   npm run build -- <arguments of `tauri build`>
 */

import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("..", import.meta.url));
const target = process.env.CARGO_TARGET_DIR ?? `${here}src-tauri/target`;
/** In rustc the last one that fits wins. */
const names = [
  [homedir(), "/src"],
  [process.env.CARGO_HOME ?? `${homedir()}/.cargo`, "/cargo"],
  [fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, ""), "/starcast"],
  [target, "/target"],
];
const flags = (name) => names.map(([from, to]) => `${name}=${from}=${to}`);
const separator = "\x1f";
const env = {
  ...process.env,
  CARGO_ENCODED_RUSTFLAGS: [process.env.CARGO_ENCODED_RUSTFLAGS, ...flags("--remap-path-prefix")].filter(Boolean).join(separator),
  CFLAGS: [process.env.CFLAGS, ...flags("-ffile-prefix-map")].filter(Boolean).join(" "),
};

const run = (command, args) => {
  const { status } = spawnSync(command, args, { cwd: here, env, stdio: "inherit" });
  if (status !== 0) process.exit(status ?? 1);
};
run("npx", ["tauri", "build", ...process.argv.slice(2)]);
if (process.platform === "darwin") {
  run(process.execPath, ["scripts/check-release.mjs", `${target}/release/bundle/macos/Starcast.app`]);
}
