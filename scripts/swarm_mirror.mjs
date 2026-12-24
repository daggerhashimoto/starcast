#!/usr/bin/env node
/**
 * Makes the folders from which pages load models that are converted already. That is quicker than the way
 * over the makers, because the files are smaller and a device has nothing to calculate.
 *
 *     node scripts/swarm_mirror.mjs [folder] [model ...]
 *
 * It does what a browser does: it asks the makers for their files, converts them, and compares every
 * section with the model's fingerprint. Then it writes `<folder>/<model>/<section>-<n>.bin`, the words, the
 * licence, and a page about where everything comes from. The folder is web/public/models if you name none,
 * and a page there finds it under /models/. `web/public/_headers` says what a site has to send along.
 *
 * What is there already is checked and kept, so it can be started again at any time. It needs about 1.7 GB
 * on the disk for all models, and downloads 2.1 GB.
 *
 *     HF_ENDPOINT=<address>   takes the makers' files from there, not from https://huggingface.co
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Engine, Refused } from "../web/src/swarm/engine.ts";
import { MODELS, modelBytes, sectionBytes } from "../web/src/swarm/models/catalog.ts";
import { CHUNK, bring, loadFile } from "../web/src/swarm/models/source.ts";

/** The makers' pages name the Apache License 2.0 for these. Look at the page before you add another one. */
const APACHE = ["135m", "360m", "1b"];

const place = ({ repository, commit, path }) => `https://huggingface.co/${repository}/blob/${commit}/${path}`;

/** What people find next to the files. */
const about = ({ name, maker, id, weights, tokenizer }) => `${name}, converted to whole numbers

The model was made by ${maker}. The files here were made from these two:

- ${place(weights)}
  SHA-256 ${weights.sha256}
- ${place(tokenizer)}
  SHA-256 ${tokenizer.sha256}

Changes: every weight has become a whole number from -127 to 127, and every row has got a scale. The
result is cut into sections (<section>-<n>.bin). tokenizer.json is the maker's file as it is.

The licence is still that of the maker, the Apache License 2.0. It is in LICENSE.txt.

Nobody has to trust this copy. The fingerprint of the model is
${id}
and a device compares everything with it. docs/SWARM.md says how, and how to make these files yourself.
`;

/** Makes or completes the folder of one model. `tell` hears how many bytes are ready, and of how many. */
export async function mirror(model, folder, engine, { hub, tell = () => {} } = {}) {
  const home = join(folder, model.folder);
  const bytes = modelBytes(model);
  const total = model.roots.reduce((sum, _, section) => sum + sectionBytes(model, section), 0);
  await mkdir(home, { recursive: true });

  const isRight = async (section) => {
    const checker = engine.checker(bytes, section);
    try {
      for (let at = 0; at < sectionBytes(model, section); at += CHUNK) {
        checker.take(await readFile(join(home, `${section}-${at / CHUNK}.bin`)));
      }
      checker.end();
      return true;
    } catch (error) {
      if (error instanceof Refused || error.code === "ENOENT") return false;
      throw error;
    }
  };

  const make = (section) =>
    bring(model, section, { engine, hub }, async (pieces) => {
      const checker = engine.checker(bytes, section);
      const content = Buffer.alloc(sectionBytes(model, section));
      let at = 0;
      for await (const piece of pieces) {
        checker.take(piece);
        content.set(piece, at);
        at += piece.length;
      }
      checker.end();
      for (let n = 0; n * CHUNK < content.length; n += 1) {
        const file = join(home, `${section}-${n}.bin`);
        await writeFile(`${file}.part`, content.subarray(n * CHUNK, (n + 1) * CHUNK));
        await rename(`${file}.part`, file);
      }
    });

  let done = 0;
  for (let section = 0; section < model.roots.length; section += 1) {
    if (!(await isRight(section))) await make(section);
    tell((done += sectionBytes(model, section)), total);
  }
  const words = join(home, "tokenizer.json");
  const hash = createHash("sha256").update(await readFile(words).catch(() => "")).digest("hex");
  if (hash !== model.tokenizer.sha256) await writeFile(words, await loadFile(model, model.tokenizer, { hub }));
  await copyFile(join(import.meta.dirname, "apache-2.0.txt"), join(home, "LICENSE.txt"));
  await writeFile(join(home, "README.txt"), about(model));
  return total;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [folder = join(import.meta.dirname, "../web/public/models"), ...names] = process.argv.slice(2);
  const known = MODELS.filter(({ weights }) => weights);
  const wrong = names.filter((name) => !known.some((model) => model.folder === name));
  if (wrong.length > 0) {
    console.error(`There is no ${wrong.join(", ")}. The models are ${known.map((model) => model.folder).join(", ")}.`);
    process.exit(1);
  }
  const engine = await Engine.load(await WebAssembly.compile(await readFile(new URL("../web/src/swarm/engine.wasm", import.meta.url))));
  for (const model of known.filter(({ folder }) => names.length === 0 || names.includes(folder))) {
    if (!APACHE.includes(model.folder)) throw new Error(`Look up the licence of ${model.name} first.`);
    let last = 0;
    const tell = (done, total) => {
      const percent = Math.floor((100 * done) / total);
      if (percent < last + 10 && percent < 100) return;
      last = percent;
      console.log(`${model.name}: ${percent}% of ${Math.round(total / 1e6)} MB`);
    };
    await mirror(model, resolve(folder), engine, { hub: process.env.HF_ENDPOINT, tell });
  }
  console.log(`Ready in ${resolve(folder)}. Nothing has been uploaded.`);
}
