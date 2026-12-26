/**
 * Compiles the tests, this package and the sibling sources that they import into `.test-build/`,
 * so that the browser code runs against the real seller of `starcast-node`.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = `${root}.test-build`;

rmSync(out, { recursive: true, force: true });
const { status } = spawnSync(process.execPath, [`${root}node_modules/typescript/bin/tsc`, "-p", `${root}tsconfig.test.json`], {
  stdio: "inherit",
});
if (status !== 0) process.exit(status ?? 1);

// `starcast-node` imports the protocol by its package name, which is not installed here.
const protocol = `${out}/node_modules/@starcast/protocol`;
mkdirSync(protocol, { recursive: true });
writeFileSync(`${protocol}/package.json`, JSON.stringify({ name: "@starcast/protocol", type: "module", exports: "./index.js" }));
writeFileSync(`${protocol}/index.js`, 'export * from "../../../starcast-protocol/src/index.js";\n');
writeFileSync(`${out}/package.json`, JSON.stringify({ type: "module" }));
