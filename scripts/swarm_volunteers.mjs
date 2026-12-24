#!/usr/bin/env node
/**
 * Offers devices in the lobby, so that somebody who opens the page alone meets others.
 *
 *     node scripts/swarm_volunteers.mjs <address> [tabs]
 *
 * It opens the page in so many tabs of a browser without a window (4 if you do not say). Each tab is a
 * device of its own with a stake of its own, does real work for whoever needs it, and gets paid for it.
 * It needs up to 1 GB of memory and has to download the slices that it runs.
 *
 *     SWARM_BROWSER=firefox   uses another browser, also webkit
 *     SWARM_FOLDER=<folder>   keeps the keys, the stakes and the models there, not in target/
 *
 * Control-C takes all devices back. Their stakes stay in the contract until the next time.
 */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import * as playwright from "../web/node_modules/playwright/index.mjs";

const [address, count = "4"] = process.argv.slice(2);
if (!address || !(Number(count) >= 1)) {
  console.error("Say where the page is, and how many tabs to open: node scripts/swarm_volunteers.mjs <address> 4");
  process.exit(1);
}
const name = process.env.SWARM_BROWSER ?? "chromium";
const folder = resolve(process.env.SWARM_FOLDER ?? join(import.meta.dirname, "../target/swarm-volunteers", name));
/** Before a tab that broke is opened again, in ms. Each time in a row it is twice as long, up to the longest. */
const PAUSE = 2_000;
const LONGEST_PAUSE = 60_000;

const offer = new URL(address);
offer.hash = "#earn";

mkdirSync(folder, { recursive: true });
const browser = await playwright[name].launchPersistentContext(folder, {
  // Nobody looks at these pages, so they need not waste any work on pictures.
  viewport: { width: 400, height: 300 },
  deviceScaleFactor: 0.25,
  reducedMotion: "reduce",
});
const say = (tab, text) => console.log(new Date().toTimeString().slice(0, 8), `#${tab}`, text);

/** Whatever the page says about its device, in the words that a visitor reads. Before it starts, it has no `main`. */
await browser.exposeBinding("tellVolunteer", ({ page }, text) => tabs.get(page)?.(text));
await browser.addInitScript(() => {
  let last = "";
  const look = () => {
    const [title, first] = ["main h1", "main h1 ~ p"].map((part) => document.querySelector(part)?.textContent ?? "");
    // Counters change all the time. What counts is what the device does.
    const text = `${title}. ${first}`.replace(/[\d.,]+ ?[KM]?B( of [\d.,]+ ?[KM]?B)?/g, "…");
    if (title && text !== last) globalThis.tellVolunteer((last = text));
  };
  new MutationObserver(look).observe(document, { subtree: true, childList: true, characterData: true });
});

const tabs = new Map();
let isOver = false;

/** Keeps one device in the lobby for as long as this script runs. */
async function volunteer(tab) {
  for (let failures = 0; !isOver; ) {
    const page = await browser.newPage();
    tabs.set(page, (text) => {
      failures = 0;
      say(tab, text);
    });
    const broken = new Promise((resolve) => {
      page.on("crash", () => resolve("The tab broke down."));
      page.on("close", () => resolve("The tab was closed."));
    });
    const failed = page.goto(offer.href).then(() => broken, (error) => error.message.split("\n")[0]);
    const why = await failed;
    if (isOver) return;
    tabs.delete(page);
    await page.close().catch(() => undefined);
    const pause = Math.min(LONGEST_PAUSE, PAUSE * 2 ** failures++);
    say(tab, `${why} Once more in ${pause / 1_000} s.`);
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}

async function end() {
  if (isOver) return;
  isOver = true;
  console.log("Taking all devices back.");
  // Every page says goodbye when it is closed, so nobody calls a device that is gone.
  await Promise.all(browser.pages().map((page) => page.close({ runBeforeUnload: false }).catch(() => undefined)));
  await browser.close();
  process.exit();
}
process.on("SIGINT", end);
process.on("SIGTERM", end);
browser.on("close", end);

console.log(`${count} devices of this computer wait at ${offer.href}`);
await Promise.all(Array.from({ length: Number(count) }, (_, i) => volunteer(i + 1)));
