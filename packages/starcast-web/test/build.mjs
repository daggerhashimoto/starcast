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

// Node needs the older build of PDF.js, and knows nothing of Vite's `?url`: here the worker's address is a name.
const pdfjs = `${out}/node_modules/pdfjs-dist`;
const legacy = "node_modules/pdfjs-dist/legacy/build";
mkdirSync(`${pdfjs}/build`, { recursive: true });
writeFileSync(`${pdfjs}/package.json`, JSON.stringify({ name: "pdfjs-dist", type: "module", main: "index.js" }));
writeFileSync(`${pdfjs}/index.js`, `export * from "../../../${legacy}/pdf.mjs";\n`);
writeFileSync(`${pdfjs}/build/pdf.worker.min.mjs`,
  `export * from "../../../../${legacy}/pdf.worker.mjs";\nexport default "pdf.worker.min.mjs";\n`);
writeFileSync(`${out}/package.json`, JSON.stringify({ type: "module" }));
