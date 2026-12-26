/**
 * Bundles the main process, the preload script and the service processes into `dist`, next to a copy of
 * the built web app. Nothing is left to resolve at run time, so the packages that are linked in with
 * `file:` need not be packed.
 */

import { cpSync, existsSync, readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const isTest = process.argv.includes("--test");

const common = {
  bundle: true,
  platform: "node",
  target: "node24",
  external: ["electron"],
  logLevel: "warning",
  legalComments: "none",
};
/** Some CommonJS dependencies call `require`, which an ES module does not have. */
const esm = {
  ...common,
  format: "esm",
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
};

if (isTest) {
  const files = readdirSync("test").filter((name) => name.endsWith(".test.ts"));
  rmSync("dist/.test", { recursive: true, force: true });
  await build({ ...esm, target: "node22", entryPoints: files.map((name) => `test/${name}`), outdir: "dist/.test" });
} else {
  const web = "../starcast-web/dist";
  if (!existsSync(`${web}/index.html`)) {
    throw new Error('Build the web app first: "npm run build" in packages/starcast-web');
  }
  rmSync("dist", { recursive: true, force: true });
  await Promise.all([
    build({ ...esm, entryPoints: { main: "src/main/index.ts" }, outdir: "dist" }),
    // A sandboxed preload script has to be CommonJS, in one file.
    build({ ...common, format: "cjs", entryPoints: { preload: "src/preload/index.ts" }, outdir: "dist", outExtension: { ".js": ".cjs" } }),
  ]);
  cpSync(web, "dist/web", { recursive: true });
}
