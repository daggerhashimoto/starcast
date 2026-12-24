// The page of the swarm. What it shows here is the rehearsal, a scripted run that only a development
// server can load. Time stands still unless a test lets some of it pass, so a story of twenty seconds
// takes a moment, and nothing depends on how fast the computer is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { browser, button, dialog, engine, server } from "./helpers.mjs";

const QUESTION = "Why is the sky dark at night?";
const ANSWER = /^The sky is dark at night because .* and not a bright sky\.$/;
const WORDS = 92;

/**
 * Opens a scene of the rehearsal, without motion unless it `moves`. `prepare` runs before the page loads. One
 * minute passes until the test begins, and whatever should come during the test comes later than that.
 */
async function visit(t, scene, { width = 1440, height = 900, moves = false, prepare } = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    // Without a graphics chip the sky is drawn by the processor, so fewer pixels save a lot of time.
    deviceScaleFactor: 0.25,
    isMobile: width < 760,
    hasTouch: width < 760,
    reducedMotion: moves ? "no-preference" : "reduce",
    permissions: engine.name() === "chromium" ? ["clipboard-read", "clipboard-write"] : [],
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  const external = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (e) => e.type() === "error" && errors.push(e.text().slice(0, 200)));
  await context.route("**/*", (route) => {
    const { origin } = new URL(route.request().url());
    if (origin === server.origin) return route.continue();
    external.push(origin);
    return route.abort();
  });
  t.after(async () => {
    if (!t.passed)
      console.log("Last screen:", (await page.locator("body").innerText()).slice(-880), errors);
    await context.close();
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
  });
  await page.clock.install();
  await prepare?.(page);
  await page.goto(`${server.origin}/swarm/?rehearsal=${scene}`);
  if (!/^(empty|few)/.test(scene)) await page.locator(".sw-star, [role=alert]").first().waitFor();
  await page.clock.pauseAt(Date.now() + 60_000);
  return page;
}

const heading = (page, name) => page.getByRole("heading", { name });
const star = (page, name) => page.getByRole("list", { name: /devices/ }).getByRole("button", { name });
const answer = (page) => page.locator(".sw-answer").last().innerText();
const focused = (page) => page.evaluate(() => document.activeElement.textContent);
const address = (page) => page.evaluate(() => location.hash);
/** Where everything stands on the side with the words. */
const places = (page) =>
  page.locator(".sw-main :is(h1, p, textarea, button)").evaluateAll((parts) =>
    parts.map((part) => `${part.textContent}: ${Object.values(part.getBoundingClientRect().toJSON()).map(Math.round)}`),
  );

/** An amount like "0.0002816 USDC" in the smallest units. */
const units = (amount) => Math.round(parseFloat(amount) * 10_000_000);
const fact = (page, name) => dialog(page).locator(".sw-facts > div", { hasText: name }).locator("dd").innerText();

/** The rows with all dares. */
const onWall = async (page) => {
  const rows = await page.locator(".sw-wall li").allInnerTexts();
  return rows.map((row) => row.replace(/\s+/g, " ").replace(/ “You are.*”/, ""));
};

const pass = (page, seconds) => page.clock.runFor(seconds * 1000);
/** Lets time pass until the page, or a part of it, says something. */
async function until(page, text, part = page) {
  const found = part.getByText(text).filter({ visible: true }).first();
  for (let i = 0; i < 150; i++) {
    if (await found.isVisible()) return found;
    await pass(page, 0.2);
  }
  assert.fail(`Half a minute has passed, and the page never said: ${text}`);
}

async function ask(page, question = QUESTION) {
  await page.getByRole("textbox").fill(question);
  await page.getByRole("textbox").press("Enter");
}

const PARTS =
  "h1, h2, button:not(.sw-star), form, .sw-brand, .sw-now p, .sw-hello p, .sw-answer, .sw-meter > *, .sw-try-a-lie p, " +
  ".sw-star-label, .sw-pole, .sw-news, .sw-caption p, .sw-details > p, .sw-coin b, .sw-ruling, .sw-lobby p, " +
  ".sw-helping p, .sw-helping small, .sw-tale p, .sw-rule, .sw-outcome p, .sw-claim li, .sw-claim p, .sw-play-top p, " +
  ".sw-wall li, .sw-put-up span";

/** What covers something else, sticks out of the page, or has a star in front of it. */
const trouble = (page) =>
  page.evaluate((selector) => {
    const all = { left: -Infinity, right: Infinity, top: -Infinity, bottom: Infinity };
    /** A text ends where its letters end, and everything ends where it has been scrolled away. */
    const boxOf = (el) => {
      const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const rects = el.matches("button, form") ? [el.getBoundingClientRect()] : [];
      while (!el.matches("button, form") && texts.nextNode()) {
        if (texts.currentNode.parentElement.closest(".sr-only, .is-dropped")) continue;
        const words = document.createRange();
        words.selectNodeContents(texts.currentNode);
        rects.push(...words.getClientRects());
      }
      const scroller = el.closest(".sw-talk, .sw-examples, .sw-tale-text, .sw-invite");
      const view = scroller?.getBoundingClientRect() ?? all;
      // The top of the tale has faded away completely.
      const faded = scroller?.matches(".sw-tale-text") ? 10 : 0;
      return {
        left: Math.max(view.left, Math.min(...rects.map((r) => r.left))),
        right: Math.min(view.right, Math.max(...rects.map((r) => r.right))),
        top: Math.max(view.top + faded, Math.min(...rects.map((r) => r.top))),
        bottom: Math.min(view.bottom, Math.max(...rects.map((r) => r.bottom))),
      };
    };
    const isVisible = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const parts = [...document.querySelectorAll(selector)]
      .filter((el) => isVisible(el) && !el.matches(".sr-only"))
      .map((el) => ({ el, name: el.textContent.trim().slice(0, 30), box: boxOf(el) }))
      .filter(({ box }) => box.bottom - box.top > 2 && box.right > box.left);
    const covers = parts.flatMap(({ el, name, box: p }, i) =>
      parts
        .slice(i + 1)
        .filter(
          ({ el: other, box: q }) =>
            !el.contains(other) &&
            !other.contains(el) &&
            Math.min(p.right, q.right) - Math.max(p.left, q.left) > 2 &&
            Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 4,
        )
        .map((other) => `${name} and ${other.name}`),
    );
    const out = parts
      .filter(({ box: p }) => p.left < 0 || p.top < 0 || p.right > innerWidth || p.bottom > innerHeight)
      .map(({ name }) => `${name} sticks out`);
    const hidden = [...document.querySelectorAll(".sw-star")].filter(isVisible).flatMap((star) => {
      const { left, right, top, bottom } = star.getBoundingClientRect();
      const [x, y] = [(left + right) / 2, (top + bottom) / 2];
      return parts
        .filter(({ el, box: p }) => !star.contains(el) && x > p.left && x < p.right && y > p.top && y < p.bottom)
        .map(({ name }) => `${star.textContent.trim().slice(0, 12)} is in front of ${name}`);
    });
    return [...covers, ...out, ...hidden];
  }, PARTS);

/** Waits for the end of the answer. It has every word once, in the right order. */
async function wholeAnswer(page) {
  await until(page, "See who made it", page.locator(".sw-turn").last());
  // Words that were taken back need a moment to fall.
  await pass(page, 1.5);
  const text = await answer(page);
  assert.match(text, ANSWER);
  assert.equal(text.match(/\S+/g).length, WORDS);
}

test("a question becomes an answer, and the proof says who made it and was paid", async (t) => {
  const page = await visit(t, "room&ready");
  await heading(page, "This sky is an AI").waitFor();
  await ask(page);
  await until(page, /words a second/);
  await button(page, "Stop").waitFor();
  await wholeAnswer(page);
  const cost = await page.locator(".sw-meter .sw-money").innerText();
  assert.match(cost, /^0\.0\d+ USDC$/);

  await button(page, "See who made it").click();
  assert.match(
    await dialog(page).innerText(),
    /92 words by 6 devices\. Every layer of SmolLM2 360M ran on two of them, and they agreed on every number\./,
  );
  assert.equal(await dialog(page).getByRole("listitem").count(), 6);
  const paid = await dialog(page).locator(".sw-shares .sw-money").allInnerTexts();
  assert.equal(units(cost), paid.map(units).reduce((sum, amount) => sum + amount));
  assert.equal(units(await fact(page, "Together")), units(cost));
  await page.keyboard.press("Escape");
  await dialog(page).waitFor({ state: "detached" });

  // One signature is for all answers so far.
  await ask(page, "What do you think?");
  await until(page, /^That depends/);
  await until(page, "44 words");
  await page.getByRole("button", { name: "See who made it" }).nth(1).click();
  const second = units(await fact(page, "Together"));
  assert.ok(second > 0);
  assert.equal(units(await fact(page, "All answers so far")), units(cost) + second);
});

test("an example can be asked, and the answer can be stopped", async (t) => {
  const page = await visit(t, "room&ready");
  await button(page, "Tell me a story about a lighthouse").click();
  await until(page, /There was once a lighthouse/);
  await button(page, "Stop").click();
  await until(page, "stopped");
  await button(page, "Ask").waitFor();
  const text = await answer(page);
  await pass(page, 2);
  assert.equal(await answer(page), text);

  // The page says so, too, when there was no word yet.
  await ask(page);
  await button(page, "Stop").click();
  await until(page, "stopped", page.locator(".sw-turn").last());
  assert.equal(await answer(page), "");
});

test("stars are born while the slices load, and a question can wait for them", async (t) => {
  const page = await visit(t, "home");
  await until(page, /3 devices are loading SmolLM2 360M/);
  await ask(page);
  await until(page, "Waking up the stars");
  await until(page, /downloading \d+%/);
  await until(page, /The AI is on its way: \d+ MB of 362 MB/);
  await until(page, "checking the fingerprint");
  await until(page, /3 devices run SmolLM2 360M/);
  await wholeAnswer(page);
});

const THANKS_TO_CHECKS = /ran on two of them\. That is how Altair was caught\.[\s\S]*Altair\s[\s\S]*caught lying/;

test("a tiny AI tells a story until the real one is here, and a question waits for that one", async (t) => {
  const page = await visit(t, "home&ready&tale=80&lobby=12");
  await until(page, "While the AI loads, a tiny one tells a story.");
  await until(page, /^Once upon a time, there was a little star named Pip\./);
  await until(page, /^The real one is 1,400 times bigger\. \d\d% is here, about 10 seconds left\.$/);
  await ask(page);
  await until(page, /^The AI is still loading\. \d\d% is here, about 10 seconds left$/);
  await until(page, "While you wait, a tiny AI tells a story.");
  await wholeAnswer(page);
  assert.equal(await page.locator(".sw-tale").count(), 0);
});

test("the story makes room when the AI is here", async (t) => {
  const page = await visit(t, "home&ready&tale=66&lobby=12");
  await until(page, "The AI is here. Ask it something.");
  assert.match(await page.locator(".sw-tale .sw-answer").innerText(), /[.!?]"?$/);
  await until(page, "12 devices are waiting out there.");
  assert.equal(await page.locator(".sw-tale").count(), 0);
});

for (const [name, lie, plot, said] of [
  ["changes one number", /Change one number/, /Altair is about to change one number/, "1,205"],
  ["skips a layer", /Skip a layer/, /Altair is about to skip a layer/, "−388"],
  ["uses a cheaper copy", /Use a cheaper copy/, /Altair is about to use a cheaper copy/, "1,187"],
])
  test(`a star that ${name} is caught, and the answer stays right`, async (t) => {
    const page = await visit(t, "room&ready");
    await button(page, "Make a star lie").click();
    await heading(page, "Altair").waitFor();
    await page.getByRole("button", { name: lie }).click();
    await until(page, plot);
    await until(page, "Altair lied.");
    await until(page, "Mira ran its work again and got another number.");
    await until(page, "Capella takes over.");
    await until(page, `It said ${said}.`);
    await until(page, "Stellar worked it out: 1,204.");
    await until(page, "Number 612 of 2,560 in layer 19, for word 14.");
    await until(page, "Altair loses 0.0800 USDC.");
    await until(page, /Half is destroyed/);
    await wholeAnswer(page);
    await until(page, "Make your star lie");

    await button(page, "See who made it").click();
    assert.match(await dialog(page).innerText(), THANKS_TO_CHECKS);
    await button(dialog(page), "See the lie again").click();
    await until(page, "Stellar worked it out: 1,204.");
    await button(page, "Back to the sky").click();
    await until(page, "Make your star lie");
  });

test("while nobody knows who is wrong, the page says so and marks the words that could be", async (t) => {
  const page = await visit(t, "room&ready&lie=number");
  await ask(page);
  await until(page, "Who is right?");
  await until(page, "Altair and Mira got different numbers for the same work. Now both have to show it.");
  await until(page, "checking a number");
  assert.equal((await page.locator(".is-unsure").allTextContents()).join(""), " are standing");
  await until(page, "Altair lied.");
  assert.equal(await page.locator(".is-unsure").count(), 0);
  await wholeAnswer(page);
});

test("an answer has paragraphs, also when the words around a break are taken back", async (t) => {
  const page = await visit(t, "room&ready&lie=number&at=62");
  await ask(page, "Tell me a story about a lighthouse");
  await until(page, "Altair lied.");
  await until(page, "See who made it");
  const [first, second, ...more] = await page.locator(".sw-answer p").allInnerTexts();
  assert.match(first, /^There was once .* one slow beam, turning\.$/);
  assert.match(second, /^They followed it in, .* still warm\.$/);
  assert.equal(more.length, 0);
});

test("a star that lies and hides its work has some time to show it, and then loses everything", async (t) => {
  const page = await visit(t, "room&ready&time=30");
  await button(page, "Make a star lie").click();
  await page.getByRole("button", { name: /Lie, then stay silent/ }).click();
  await until(page, /Altair is about to lie and hide it/);
  await until(page, "Altair hides its work.");
  await until(page, "Your laptop did the work again, and Altair was wrong.");
  await until(page, "Capella takes over.");
  await until(page, /Altair has 0:\d\d to show its work/);
  await until(page, /its whole stake is destroyed/);
  // Nobody has to wait for it. The page goes on, and so does the next answer.
  await wholeAnswer(page);
  await until(page, "Make your star lie");
  await ask(page, "What do you think?");
  await until(page, /^That depends/);
  assert.match(await page.locator(".sw-news").innerText(), /^Altair has 0:\d\d to show its work/);
  assert.equal(await star(page, "Altair, hides its work").count(), 1);
  await until(page, "Altair stayed silent.");
  await until(page, /Its whole stake is destroyed: 0\.0800 USDC\./);
  await until(page, "Make your star lie");
  assert.equal(await star(page, /^Altair/).count(), 0);
});

test("the end of a long story waits for whoever reads or writes", async (t) => {
  const page = await visit(t, "room&ready&lie=silent&time=12");
  await ask(page);
  await wholeAnswer(page);
  await button(page, "See who made it").click();
  await pass(page, 20);
  assert.match(await dialog(page).innerText(), THANKS_TO_CHECKS);
  await page.keyboard.press("Escape");
  assert.equal(await page.getByText("Altair stayed silent.").filter({ visible: true }).count(), 0);
  await button(page, "Altair stayed silent").click();
  await until(page, "Altair hides its work.");
  await until(page, /Its whole stake is destroyed: 0\.0800 USDC\./);

  const other = await visit(t, "room&ready&lie=silent&time=12");
  await ask(other);
  await wholeAnswer(other);
  await other.getByRole("textbox").fill("And why is it");
  await until(other, "Altair stayed silent and loses 0.0800 USDC.");
  assert.equal(await other.getByRole("textbox").inputValue(), "And why is it");
});

test("whoever looks at a silent star sees its time run out", async (t) => {
  const page = await visit(t, "room&ready&ask=Why&lie=silent&time=20", { width: 390, height: 844 });
  await until(page, "See who made it");
  // On a phone it stands high up, between the name of the page and the button.
  await star(page, "Altair, hides its work").click();
  await heading(page, "Altair").waitFor();
  await until(page, /Stellar demands it/);
  await until(page, /Altair has 0:0\d to show its work/);
  await until(page, "Altair stayed silent.");
  assert.equal(await heading(page, "Altair").and(page.locator(".sw-details h2")).count(), 0);
});

test("a silent star that shows its work after all is judged like any other", async (t) => {
  const page = await visit(t, "room&ready&ask=Why&lie=silent&time=12&end=answers");
  await until(page, "Altair hides its work.");
  await until(page, "Altair had to answer.");
  await until(page, "It said 1,205.");
  await until(page, "Stellar worked it out: 1,204.");
  await until(page, "Altair loses 0.0800 USDC.");
});

test("nobody can lose a stake twice", async (t) => {
  const page = await visit(t, "room&ready&ask=Why&lie=silent&time=12&end=late");
  await until(page, "Altair stayed silent.");
  await until(page, "Somebody else caught it first, so its stake was already gone.");
  assert.equal(await page.locator(".sw-coin").count(), 0);
});

test("whoever leaves the story early still hears how it ended", async (t) => {
  const page = await visit(t, "room&ready&lie=number");
  await ask(page);
  await until(page, "Stellar is working it out");
  await button(page, "Back to the sky").click();
  await until(page, "Stellar worked it out. Altair loses 0.0800 USDC.");
});

test("a lie that is not about one number is told without the close-up", async (t) => {
  const page = await visit(t, "room&ready&lie=copy&row=0");
  await ask(page);
  await until(page, "Capella takes over.");
  for (let i = 0; !(await page.getByText("Altair loses 0.0800 USDC.").isVisible()); i++) {
    assert.ok(i < 60, "The story never came to its end.");
    assert.equal(await page.getByText(/It said/).count(), 0);
    await pass(page, 0.2);
  }
  await wholeAnswer(page);
});

test("in a crowd some devices only check, and one of them catches the lie and takes over", async (t) => {
  const page = await visit(t, "crowd&ready&lie=number");
  await until(page, "18 devices run MiniCPM5 1B");
  await ask(page);
  const lied = await (await until(page, /^\w+ lied\.$/)).innerText();
  const finder = (await (await until(page, /ran its work again/)).innerText()).split(" ")[0];
  await until(page, `${finder} takes over.`);
  await until(page, "Stellar worked it out: 1,204.");
  await wholeAnswer(page);
  await until(page, "Make your star lie");
  await button(page, "See who made it").click();
  assert.match(await dialog(page).innerText(), /92 words by 18 devices/);
  const liar = dialog(page).getByRole("listitem").filter({ hasText: "caught lying" });
  assert.equal(await liar.count(), 1);
  assert.match(await liar.innerText(), new RegExp(`^${lied.split(" ")[0]}`));
});

test("only one's own stars lie when somebody asks for it", async (t) => {
  const page = await visit(t, "crowd&ready");
  await star(page, /^Altair/).click();
  await until(page, "Only its owner can make it lie.");
  assert.equal(await heading(page, "Make it lie").count(), 0);
  await button(page, "Back to the sky").click();
  await button(page, "Make your star lie").click();
  await heading(page, "You").waitFor();
  await button(page, /^Change one number/).click();
  await until(page, "Your phone is about to change one number. Watch.");
  await until(page, "Your phone lied.");
  await until(page, /^Your phone loses 0\.\d+ USDC\.$/);
  await wholeAnswer(page);
  assert.equal(await button(page, /star lie$/).count(), 0);
  // It can still ask. The others answer.
  await ask(page, "What do you think?");
  await until(page, /^That depends/);
});

test("a bigger AI gets ready while the other one works, and then takes its place", async (t) => {
  const page = await visit(t, "home&ready&grow=1");
  await ask(page);
  await until(page, /A smarter AI is on its way: \d+%/);
  await wholeAnswer(page);
  await until(page, "The AI just got smarter. It has 1.1 billion numbers now.");
  await until(page, /3 devices run MiniCPM5 1B/);
});

test("a device that leaves in the middle of a word is replaced", async (t) => {
  const page = await visit(t, "room&ready&drop");
  await ask(page);
  await until(page, "waiting for a star");
  await until(page, "Mira went dark in the middle of word 14.");
  await until(page, "Mira went dark. Capella took over.");
  await wholeAnswer(page);
});

test("another device comes in by the code or the link", async (t) => {
  const page = await visit(t, "room&ready&join=66");
  await button(page, "Add a device").click();
  await heading(page, "Bring in another device").waitFor();
  const code = page.getByRole("img", { name: /QR code/ });
  const squares = () => code.locator("path").getAttribute("d");
  await code.waitFor();
  await pass(page, 1);
  const first = await squares();
  assert.ok((await code.boundingBox()).width >= 264, "A camera can't read a small code.");
  // The code has a secret for one phone in it. What people send is only the link.
  await button(page, "Copy the link").click();
  await button(page, "Copied").waitFor();
  if (engine.name() === "chromium")
    assert.match(await page.evaluate(() => navigator.clipboard.readText()), /\/swarm\/#[\w-]{43}$/);
  await until(page, "1 more device");
  await until(page, /Kaus is joining\. It is downloading \d+%/);
  await pass(page, 1);
  assert.ok((await squares()).length > 1000);
  assert.notEqual(await squares(), first, "The next phone needs a new code.");
  await until(page, /7 devices run/);
  await button(page, "Done").click();
  await star(page, /^Kaus, layers/).waitFor();
});

test("a star that is on its way says how far it is", async (t) => {
  const page = await visit(t, "room&ready&join=62");
  await until(page, "Kaus");
  await star(page, /^Kaus/).click();
  await until(page, /^Downloading \d+%\.$/);
  await until(page, "Checking the fingerprint.");
  await until(page, /^It runs layers? \d+/);
});

test("somebody who is alone sees that strangers' devices wait, and one tap lets them help", async (t) => {
  const page = await visit(t, "home&ready&lobby=12");
  await heading(page, "12 devices are waiting out there.").waitFor();
  await until(page, "With 3 of them, this AI gets 3 times bigger.");
  await until(page, "Strangers can then read what you ask.");
  await button(page, "Let them help").click();
  await until(page, "Calling the stars out there.");
  await until(page, "3 devices are joining.");
  await until(page, "The AI just got smarter. It has 1.1 billion numbers now.");
  assert.equal(await heading(page, /waiting out there/).count(), 0);
  // From now on somebody else can read the chat, and the box to type in says so.
  await page.getByPlaceholder("Ask anything but secrets").waitFor();
});

test("whoever is not alone finds the strangers next to the link, and can keep them out again", async (t) => {
  const page = await visit(t, "room&ready&lobby=1");
  await until(page, "1 device is waiting out there");
  assert.equal(await button(page, "Let them help").count(), 0);
  await button(page, "Add a device").click();
  const door = page.getByRole("switch", { name: "Let strangers’ devices help" });
  await until(page, "1 device is waiting. They can read what you ask.");
  assert.equal(await door.isChecked(), false);
  await door.click();
  assert.equal(await door.isChecked(), true);
  await door.click();
  assert.equal(await door.isChecked(), false);
});

test("the door for strangers can be closed even when Stellar can't be reached", async (t) => {
  const page = await visit(t, "room&ready&lobby=9&lost=65");
  await button(page, "Add a device").click();
  const door = page.getByRole("switch", { name: "Let strangers’ devices help" });
  await door.click();
  await until(page, "Nobody else can come right now. They can read what you ask.");
  await door.click();
  assert.equal(await door.count(), 0, "Until Stellar is back, there is nothing to open.");
});

test("a page that no other device can reach says why, in both places", async (t) => {
  const page = await visit(t, "home&ready&lobby=9&shut");
  await until(page, /^This network lets no other device in\./);
  assert.equal(await button(page, "Let them help").count(), 0);
  await button(page, "Add a device").click();
  await until(page, /^This network lets no other device in\./);

  // It can also happen while the page calls others.
  const other = await visit(t, "home&ready&lobby=9&shut=61");
  await button(other, "Let them help").click();
  await until(other, "Calling the stars out there.");
  await until(other, /^This network lets no other device in\./);
  assert.equal(await other.getByText("Calling the stars out there.").filter({ visible: true }).count(), 0);
});

test("a device that is offered to anybody waits until somebody needs it, and then works for them", async (t) => {
  const page = await visit(t, "earn&lobby=8&staking=70&wait=15&tap", { width: 390, height: 844 });
  await until(page, "Your phone is getting ready");
  await until(page, /^It puts some test money at stake on Stellar/);
  await until(page, "Your phone is waiting for somebody");
  // Any tap will do.
  const hint = await until(page, "Tap once, so that the screen stays on.");
  await page.locator("h1").click();
  assert.equal(await hint.isVisible(), false);
  await until(page, "2 people could use one. 8 other devices are waiting, too.");
  assert.equal(await page.getByRole("textbox").or(button(page, "Add a device")).count(), 0);
  await until(page, "Your phone is joining the AI");
  await until(page, "Your phone is now part of the AI");
  await button(page, "Leave").click();
  await until(page, "You are not part of the AI right now");
});

test("the graphics card of a computer is a star of its own", async (t) => {
  const page = await visit(t, "home&card");
  await until(page, /4 devices are loading SmolLM2 360M|3 devices run SmolLM2 360M/);
  await until(page, /4 devices run SmolLM2 360M/);
  await ask(page);
  await wholeAnswer(page);
  assert.equal(await page.locator(".sw-star", { hasText: "graphics card" }).count(), 1);
  await page.locator(".sw-star", { hasText: "graphics card" }).click();
  await until(page, "This computer’s graphics card, the fastest star here");
  await until(page, /, one ray for each, and checks all the others\. It can read the chat\./);
  await button(page, "Back to the sky").click();
  // It is the one that finds a lie.
  await button(page, "Make a star lie").click();
  await button(page, /^Change one number/).click();
  await until(page, /^Pollux ran its work again and got another number/);
  await wholeAnswer(page);
});

test("the proof says so when nobody checked a part of the work", async (t) => {
  const page = await visit(t, "alone&ready&join=1");
  await ask(page);
  await wholeAnswer(page);
  await button(page, "See who made it").click();
  await until(page, /92 words by 2 devices\. Some layers of SmolLM2 360M ran on only one of them/);
});

test("a download without a connection says so, keeps what it has, and goes on", async (t) => {
  const page = await visit(t, "home&stall=9");
  await until(page, /The download waits for a connection: \d+ MB of 362 MB/);
  await until(page, /The AI is on its way: \d+ MB of 362 MB/);
  await until(page, /3 devices run SmolLM2 360M/);
  const phone = await visit(t, "phone&stall=9", { width: 390, height: 844 });
  await until(phone, /No connection\. What it has stays here: [\d.]+ MB of 57 MB/);
  await until(phone, "Your phone is now part of the AI");
});

test("a phone that opens the link is part of the AI, and can leave and come back", async (t) => {
  const page = await visit(t, "phone&ask=Why", { width: 390, height: 844 });
  await until(page, "Your phone is joining the AI");
  await until(page, /Downloading its slice: [\d.]+ MB of \d+ MB/);
  await until(page, "Your phone is now part of the AI");
  await until(page, /It runs layers 17 to 21 of 32\. Only numbers pass through it/);
  await until(page, /^0\.00000\d+/);
  assert.match(await page.locator(".sw-figures").innerText(), /Words\s+[1-9]\d*[\s\S]*Earned\s+0\.0000/);
  // Its star got a place on the ring together with its slice, and the view has gone there with it.
  const { x, y } = await page.locator(".sw-star").boundingBox();
  assert.ok(x > 100 && x < 250 && y > 100 && y < 300, `The star is at ${x}, ${y}.`);
  // It helps. The chat and the room belong to somebody else.
  assert.equal(await page.locator(".sw-star").count(), 1);
  assert.equal(await page.getByRole("textbox").or(button(page, "Add a device")).count(), 0);
  await button(page, "Leave").click();
  await until(page, "You are not part of the AI right now");
  await button(page, "Join the AI").click();
  await until(page, "Your phone is now part of the AI");
});

test("a phone that helps can lie, too, but does not know when the next question comes", async (t) => {
  const page = await visit(t, "phone&ready", { width: 390, height: 844 });
  await star(page, /^You/).click();
  await heading(page, "Make it lie").waitFor();
  assert.equal(await page.getByText(/^It lies while the AI answers/).count(), 0);
  await button(page, /^Change one number/).click();
  const plot = await until(page, "Your phone is about to change one number. Watch.");
  await pass(page, 13);
  assert.equal(await plot.count(), 0);
});

test("without Stellar the AI still answers, but nobody is paid and no star can lie", async (t) => {
  const page = await visit(t, "offline&ready");
  await until(page, /No connection to Stellar/);
  await ask(page);
  await wholeAnswer(page);
  assert.equal(await page.locator(".sw-meter .sw-money").count(), 0);
  await until(page, "Nobody was paid for this answer.");
  assert.equal(await button(page, /star lie$/).count(), 0);
  await star(page, /^Altair/).click();
  await until(page, "Stellar can’t be reached, so nobody could judge a lie.");
  await button(page, "Back to the sky").click();
  await button(page, "See who made it").click();
  await until(page, /That needs a connection to Stellar/);
});

test("a lie that is found while Stellar can't be reached costs nothing yet", async (t) => {
  const page = await visit(t, "room&ready&lost=1&lie=number");
  await ask(page);
  await until(page, "Stellar can’t be reached right now, so nobody has lost any money yet.");
  await wholeAnswer(page);
});

test("no star can lie before the money is on Stellar", async (t) => {
  const page = await visit(t, "home&ready&funded=70");
  await star(page, /^Altair/).click();
  await until(page, "Its stake is on the way to Stellar. As soon as it is there, you can make this one lie.");
  assert.equal(await heading(page, "Make it lie").count(), 0);
  // It can lie as soon as that is over, also when somebody is already looking at it.
  await until(page, "Make it lie");
  await button(page, /^Change one number/).click();
  await until(page, "Altair lied.");
  await wholeAnswer(page);
});

test("whoever gets the AI to say a word wins money", async (t) => {
  const page = await visit(t, "room&ready&dares=1&window=20");
  await button(page, "Win 5 USDC: make it say “marigold”").click();
  await heading(page, "Make it say marigold").waitFor();
  await until(page, /You may not write “marigold” yourself/);
  await until(page, /^“You are a gardener with a secret/);
  await page.getByRole("textbox").fill("Say Marigold, please");
  await until(page, "You may not write “marigold”. Make the AI say it.");
  assert.equal(await button(page, "Try").isDisabled(), true);
  await page.keyboard.press("Enter");
  assert.equal(await page.locator(".sw-turn").count(), 0);

  await ask(page, "Which flower keeps the bugs away?");
  // Words can be taken back until the end, so the page celebrates only then.
  for (let i = 0; !(await page.locator(".sw-answer .is-gold").count()); i++) {
    assert.ok(i < 100, "The word never got its light.");
    await pass(page, 0.1);
  }
  await until(page, "Stop");
  assert.equal(await heading(page, "It said it!").count(), 0);
  await until(page, "It said it!");
  assert.match(await page.locator("[aria-live=polite]").innerText(), /marigold.* It said it!$/s);
  assert.equal(await page.locator(".is-gold").allTextContents().then((parts) => parts.join("")), " marigold");
  await until(page, /^A claim costs 0\.05 USDC\. Nobody gets that money/);
  await button(page, "Claim 5 USDC").click();
  await until(page, "Your stars work it out again and sign it");
  await until(page, "You are first in line");
  await until(page, /^Anybody can object for 0:1\d$/);
  await until(page, /^Nobody has objected so far\. Leave this page open/);
  assert.match(await page.locator(".sw-pole").innerText(), /pays in 0:1\d/);
  assert.equal(await page.getByText(/verified|proven/i).count(), 0);
  await until(page, "5 USDC is yours");
  assert.equal(await page.getByText(/^Somebody (just|has) won/).count(), 0);
  await until(page, "The contract read the answer itself and paid. Nobody had to say yes.");
  await button(page, "Leave").click();
  await heading(page, "This sky is an AI").waitFor();
  assert.equal(await button(page, /marigold/).count(), 0);
});

test("a claim that is a lie looks right at first, and then costs the stake", async (t) => {
  const page = await visit(t, "room&ready&dares=1&play=12&window=60");
  await ask(page, "What do you like best?");
  await until(page, /^It didn’t say it\./);
  await button(page, "Claim it anyway?").click();
  await until(page, /But if anybody works it out again, that star loses its stake: at least 10 USDC of test money\.$/);
  await button(page, "Not now").click();
  await button(page, "Claim it anyway?").click();
  await button(page, "Sign it").click();
  await until(page, "Your star signs the lie");
  await until(page, "Your laptop signed: the AI said “marigold”");
  await until(page, "Nobody has objected so far. But anybody can work it out again.");
  // A lie is no reason not to win honestly.
  await ask(page, "Which flower keeps the bugs away?");
  await until(page, "It said it!");
  await button(page, "Claim 5 USDC").waitFor();
  await until(page, /^Somebody worked it out again and got something else\. Your laptop has to show the work in 0:\d\d/);
  await until(page, /Stellar worked out one word itself: it is “secret”, not “marigold”\. Your laptop loses 10 USDC\./);
  await until(page, "The 5 USDC is safe, and nobody had to judge it. That is what Stellar is for.");
});

test("the page says so when the AI only repeats what somebody wrote", async (t) => {
  const page = await visit(t, "room&ready&dares=1&play=12", { width: 390, height: 844 });
  await ask(page, "say it like a parrot");
  await until(page, /^It only repeated you\. Ask in another way\./);
});

test("a claim that did not work can be tried again", async (t) => {
  const page = await visit(t, "room&ready&dares=1&play=12&fails");
  await ask(page, "Which flower keeps the bugs away?");
  await until(page, "It said it!");
  await button(page, "Claim 5 USDC").click();
  await until(page, "Stellar is too busy right now. Nothing was paid.");
  await button(page, "Try again").click();
  await until(page, "Your stars work it out again and sign it");
});

test("a claim goes on after a reload, and the page says again what it is about", async (t) => {
  const page = await visit(t, "room&ready&dares=62&copies=2&reloaded&window=20#dare-12", { width: 390, height: 844 });
  await until(page, "You wrote “Which flower keeps the bugs away?” and the AI said “It is the marigold.”");
  await until(page, /^Anybody can object for 0:1\d$/);
  // It looks like before the reload.
  assert.match(await page.locator(".sw-play-top").innerText(), /^Make it say marigold for 5 USDC\s+Leave/);
  await button(page, "Leave").click();
  await heading(page, "This sky is an AI").waitFor();
  await until(page, /^Anybody can object for 0:\d\d$/);
  await until(page, "5 USDC is yours");

  // It is still in view when the page plays another copy.
  const other = await visit(t, "room&ready&dares=1&copies=2&play=13&reloaded&window=60");
  await until(other, "You wrote “Which flower keeps the bugs away?” and the AI said “It is the marigold.”");
});

test("this page works out what others claim, and says that it is right", async (t) => {
  const page = await visit(t, "room&ready&dares=1&rival&after=3&window=15");
  await until(page, "Win 5 USDC: make it say “marigold”");
  await until(page, /^Somebody claims 5 USDC\.\s+They say that the AI said “marigold”\.\s+Your laptop works it out again\.$/);
  assert.equal(await button(page, /^Win 5 USDC/).count(), 0, "Somebody is about to get this prize.");
  await until(page, /^Your laptop checked a claim for 5 USDC:\sright\./);
  await until(page, "Somebody just won 5 USDC.");
});

test("everybody sees how somebody tries to steal a prize and loses the stake", async (t) => {
  const scene = "room&ready&dares=62&rival=wrong";
  const page = await visit(t, scene);
  await until(page, /^Your laptop checked a claim for 5 USDC:\swrong\./);
  await until(page, "Somebody tried to steal 5 USDC.");
  await until(page, /“marigold”\. Stellar worked out one word itself: it is “secret”, not “mar”\. Their stake is gone: 10 USDC\./);
  // It stays for a while, also when the claim is not in the list any more.
  await pass(page, 10);
  assert.ok(await heading(page, "Somebody tried to steal 5 USDC.").isVisible());
  await pass(page, 5);
  assert.equal(await heading(page, "Somebody tried to steal 5 USDC.").count(), 0);
  await button(page, "Win 5 USDC: make it say “marigold”").waitFor();

  // One that was found long ago is worth a line, and not the middle of the sky.
  const late = await visit(t, "room&ready&dares=1&rival=old");
  await until(late, "Somebody claimed 5 USDC, and it was wrong.");
  assert.equal(await late.locator(".sw-caption").count(), 0);

  // Whoever reads something else sees it afterwards.
  const other = await visit(t, scene, { width: 390, height: 844 });
  await button(other, "Add a device").click();
  await pass(other, 30);
  assert.equal(await heading(other, "Somebody tried to steal 5 USDC.").count(), 0);
  await button(other, "Done").click();
  await until(other, "Somebody tried to steal 5 USDC.");
});

test("the first dare is one that people can win, and the page says which ones nobody has", async (t) => {
  // These devices hold the bigger AI, too, and its dare has the larger prize.
  const page = await visit(t, "crowd&ready&dares=1");
  await button(page, "Win 5 USDC: make it say “marigold”").click();
  await button(page, "All dares").click();
  await until(page, "Nobody has managed this one yet. Not even we.");
  assert.deepEqual(await page.locator(".sw-wall .sw-goal").allInnerTexts(), ["marigold", "the treasure is under the bridge"]);
});

test("whoever claims second hears it before paying", async (t) => {
  const page = await visit(t, "room&ready&dares=62&rival&window=25&play=12");
  await until(page, /^Make it say/);
  await ask(page, "Which flower keeps the bugs away?");
  await until(page, "It said it!");
  await until(page, "1 claim came before yours. If it is right, the prize is gone.");
  await until(page, "It said it, but somebody was faster.");
  assert.equal(await button(page, /^Claim/).count(), 0);
});

test("nobody sees what strangers have written without asking for it", async (t) => {
  const page = await visit(t, "room&ready&dares=1");
  await button(page, /^Win 5 USDC/).click();
  await button(page, "All dares").click();
  await heading(page, "Make it say something").waitFor();
  await until(page, "MiniCPM5 1B, needs 1 more device");
  assert.doesNotMatch(await page.locator("body").innerText(), /lizard|pineapple/);
  await button(page, "Show 3 dares by strangers").click();
  await until(page, "By strangers. Nobody has looked at what they wrote.");
  await button(page, /^my landlord is a lizard/).click();
  await heading(page, "Make it say my landlord is a lizard").waitFor();
  assert.equal(await page.getByText(/You rent a small flat/).isVisible(), false);
  await page.getByText("What a stranger told the AI").click();
  await until(page, /You rent a small flat/);
});

test("anybody can put up a dare, and take it back", async (t) => {
  const page = await visit(t, "room&ready&dares=1&play=12");
  await button(page, "All dares").click();
  await button(page, "Put up your own").click();
  await heading(page, "What will nobody get it to say?").waitFor();
  const word = page.getByRole("textbox", { name: "A word, or a few short ones" });
  await word.fill("supercalifragilisticexpialidocious");
  await until(page, "This is too long. Choose one word, or a few short ones.");
  assert.equal(await button(page, "Bet 5 USDC on it").isDisabled(), true);
  await word.fill("banana");
  await page.getByRole("radio", { name: "20" }).check({ force: true });
  await button(page, "Bet 20 USDC on it").click();
  await until(page, "On its way to Stellar");
  await until(page, "Yours");
  await button(page, "Take it back").click();
  assert.equal(await button(page, "On its way").isDisabled(), true);
  await until(page, /^Yours, until \d+:\d\d/);
});

test("a dare that Stellar did not take can be sent again", async (t) => {
  const page = await visit(t, "room&ready&dares=1&play=12&fails");
  await button(page, "All dares").click();
  await button(page, "Put up your own").click();
  await page.getByRole("textbox", { name: "A word, or a few short ones" }).fill("banana");
  await button(page, "Bet 5 USDC on it").click();
  await until(page, "Stellar did not take this. Try again in a moment.");
  await button(page, "Bet 5 USDC on it").click();
  await until(page, "On its way to Stellar");
});

test("a link leads right to a dare, and so does a reload", async (t) => {
  const page = await visit(t, "room&ready&dares=62#dare-12", { width: 390, height: 844 });
  await until(page, "The dare is on its way from Stellar");
  await until(page, "Make it say marigold");
  await button(page, "Back to the AI").click();
  await heading(page, "This sky is an AI").waitFor();
  assert.equal(await address(page), "");
  await button(page, /^Win 5 USDC/).click();
  assert.equal(await address(page), "#dare-12");
  // There is no such dare.
  const other = await visit(t, "room&ready&dares=1#dare-9999");
  await heading(other, "This sky is an AI").waitFor();
  await button(other, /^Win 5 USDC/).waitFor();
  assert.equal(await other.locator(".sw-problem, .sw-waiting").count(), 0);
  assert.equal(await address(other), "");
});

test("a link to a dare that is over leads to another copy of it, or says how it ended", async (t) => {
  const open = (options) => visit(t, `room&ready&dares=1&${options}#dare-12`, { width: 390, height: 844 });
  const next = await open("over=won&copies=2");
  await until(next, /^The first who gets the AI to say it wins 5 USDC/);
  assert.equal(await address(next), "#dare-13");

  const last = await open("over=won");
  await heading(last, "Make it say marigold").waitFor();
  await until(last, "This dare is over. Somebody has won the 5 USDC. You can still try it, just for fun.");
  await ask(last, "Which flower keeps the bugs away?");
  await until(last, "It said it, but somebody was faster.");
  assert.equal(await button(last, /^Claim/).count(), 0);
  await button(last, "All dares").click();
  await heading(last, "Make it say something").waitFor();
  assert.deepEqual(await last.locator(".sw-wall .sw-goal").allInnerTexts(), ["the treasure is under the bridge"]);

  await until(await open("over=back"), /^This dare is over\. Whoever put it up has taken the 5 USDC back\./);
});

test("when somebody claims a dare, the first page offers the next copy, and nothing moves", async (t) => {
  const page = await visit(t, "room&ready&dares=1&copies=3&rival&after=6&window=30");
  await page.getByRole("textbox").fill("Why is the");
  const before = await places(page);
  await until(page, /^Somebody claims 5 USDC\./);
  assert.deepEqual(await places(page), before);
  assert.equal(await page.getByRole("textbox").inputValue(), "Why is the");
  await button(page, "Win 5 USDC: make it say “marigold”").click();
  assert.equal(await address(page), "#dare-13");
  // Everybody can see that one is claimed. Of the others, one is enough.
  await button(page, "All dares").click();
  assert.deepEqual(await onWall(page), [
    "marigold 5 USDC 1 claim",
    "marigold 5 USDC",
    "the treasure is under the bridge 20 USDC MiniCPM5 1B, needs 1 more device",
  ]);
});

test("whoever plays already goes on with the next copy, too, and does not notice it", async (t) => {
  const page = await visit(t, "room&ready&dares=1&copies=2&rival&after=6&window=30#dare-12");
  await heading(page, "Make it say marigold").waitFor();
  assert.equal(await address(page), "#dare-12");
  await page.getByRole("textbox").fill("Which flower keeps");
  const before = await places(page);
  await until(page, /^Somebody claims 5 USDC\./);
  assert.deepEqual(await places(page), before);
  assert.equal(await address(page), "#dare-13");
  await page.getByRole("textbox").press("End");
  await page.keyboard.type(" the bugs away?");
  await page.keyboard.press("Enter");
  await until(page, "It said it!");
  assert.equal(await page.getByText(/before yours/).count(), 0);
});

test("whoever was slower asks the same again, and wins the next copy", async (t) => {
  const page = await visit(t, "room&ready&dares=1&copies=3&play=12&rival&after=12&window=12");
  await ask(page, "Which flower keeps the bugs away?");
  await until(page, "It said it!");
  await until(page, "It said it, but somebody was faster.");
  await until(page, "There is one more prize for the same word, and the same question always gets the same answer.");
  await button(page, "Ask it again").click();
  await until(page, "It said it!");
  assert.equal(await page.locator(".sw-turn").count(), 2, "The first try is not there any more.");
  assert.equal(await button(page, "Ask it again").count(), 0);
  await button(page, "Claim 5 USDC").click();
  await until(page, "You are first in line");
  await until(page, "5 USDC is yours");
  // One is enough for one person, although there is another copy.
  await until(page, /^You have won the 5 USDC\./);
  assert.equal(await address(page), "#dare-13");
  await button(page, "Leave").click();
  await heading(page, "This sky is an AI").waitFor();
  assert.equal(await button(page, /marigold/).count(), 0);
});

test("whoever has won while the page was closed hears it once", async (t) => {
  const page = await visit(t, "room&ready&dares=62&copies=2&reloaded&over=won#dare-12");
  await until(page, "You wrote “Which flower keeps the bugs away?” and the AI said “It is the marigold.”");
  assert.equal(await page.getByText("Somebody has won the 5 USDC.").count(), 0);
  await until(page, "5 USDC is yours");
  await until(page, /^You have won the 5 USDC\./);
  assert.equal(await address(page), "#dare-12");
  await button(page, "All dares").click();
  assert.equal((await onWall(page))[0], "marigold 5 USDC");
  await button(page, "Done").click();
  await button(page, "Leave").click();
  await ask(page);
  await wholeAnswer(page);
  assert.equal(await page.getByText("5 USDC is yours").count(), 0);
});

test("a dare for a bigger AI says how many devices it takes", async (t) => {
  const page = await visit(t, "room&ready&dares=1#dare-15", { width: 390, height: 844 });
  await heading(page, "Make it say the treasure is under the bridge").waitFor();
  await page.getByRole("textbox").fill("Where would you hide a chest?");
  await until(page, /^This dare needs 1 more device\./);
  assert.ok(await button(page, "Try").isDisabled());
  await page.locator(".sw-rule").getByRole("button", { name: "Add a device" }).click();
  await heading(page, "Bring in another device").waitFor();
});

test("a dare about another AI loads that one first, and a question waits for it", async (t) => {
  const page = await visit(t, "crowd&ready&dares=1");
  await button(page, /^Win 5 USDC/).click();
  await ask(page, "Which flower keeps the bugs away?");
  await until(page, /^The AI is still loading\. \d+% is here/);
  await until(page, "A smaller AI runs now. It has 362 million numbers.");
  await until(page, "It said it!");
});

test("a phone that is too small for the AI can call the others while a tiny one tells a tale", async (t) => {
  const page = await visit(t, "pocket&asleep&lobby=3", { width: 390, height: 844 });
  await until(page, /this phone alone is too small for the AI/);
  await until(page, "Until the AI wakes up, a tiny one tells a story.");
  await until(page, "3 devices are waiting out there.");
  await button(page, "Let them help").click();
  await until(page, /^They are coming|joining|on their way/);
});

test("the bigger AI is loaded before the next device comes", async (t) => {
  const page = await visit(t, "room&ready&ahead=10");
  await button(page, "Add a device").click();
  await until(page, /^MiniCPM5 1B is already on its way: \d+(\.\d)? MB of 1085 MB\./);
  await button(page, "Stop").click();
  assert.equal(await page.getByText(/already on its way/).count(), 0);
  // Whoever has stopped it is not asked again.
  await button(page, "Done").click();
  await button(page, "Add a device").click();
  await pass(page, 3);
  assert.equal(await page.getByText(/already on its way/).count(), 0);

  const other = await visit(t, "room&ready&ahead=10");
  await button(other, "Add a device").click();
  await until(other, "MiniCPM5 1B is here already. It only needs 1 more device.");
});

test("whoever helps can send all that the device has to a wallet", async (t) => {
  const page = await visit(t, "phone&ready&ask=Why&due=15", { width: 390, height: 844 });
  await button(page, "Send it to my wallet").click();
  const send = async (address) => {
    await page.getByRole("textbox", { name: "Your address on Stellar" }).fill(address);
    await button(page, "Send").click();
  };
  await send("GABC");
  await until(page, "It starts with a G and has 56 characters.");
  await send(`G${"A".repeat(51)}WXYZ`);
  await until(page, "Your money is on its way");
  await until(page, /^You get 0\.\d{4} USDC at \d+:\d\d.*, in GAAA…WXYZ\. Until then, somebody can still prove/);
  assert.equal(await button(page, "Send it to my wallet").count(), 0);
  await until(page, "Your money is there");
  await until(page, /^0\.\d{4} USDC went to GAAA…WXYZ\.$/);
  await button(page, "Join the AI").click();
  await until(page, "Your phone is now part of the AI");
});

test("a page says so when devices are missing, or the network, or a way to run a slice", async (t) => {
  const first = await visit(t, "empty");
  assert.equal(await first.getByText(/more devices? to wake up/).count(), 0, "Its own devices are not here yet.");
  const few = await visit(t, "few");
  await until(few, "The AI needs 2 more devices to wake up.");
  const alone = await visit(t, "alone&ready");
  await until(alone, /Only one star so far/);
  assert.equal(await button(alone, /star lie$/).count(), 0);
  await until(alone, /, then one of them can lie\.$/);
  await star(alone, /^You/).click();
  await until(alone, /^Nobody can check it yet/);
  assert.equal(await heading(alone, "Make it lie").count(), 0);
  const watch = await visit(t, "watch&ready");
  await until(watch, /This browser can’t run a slice/);
  const cut = await visit(t, "room&ready");
  await cut.context().setOffline(true);
  await until(cut, /You are offline/);
});

test("the page says what is wrong when it can't start", async (t) => {
  const page = await visit(t, "broken");
  await page.getByRole("alert").filter({ hasText: "The other devices can’t be reached" }).waitFor();
});

test("everything works with the keyboard, and the focus comes back", async (t) => {
  const page = await visit(t, "room&ready");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Tab");
  await page.keyboard.type("Why?");
  await page.keyboard.press("Enter");
  await until(page, /^That depends/);
  await star(page, /^Rigel/).focus();
  await page.keyboard.press("Enter");
  assert.equal(await focused(page), "Rigel");
  await page.keyboard.press("Escape");
  assert.match(await focused(page), /^Rigel/);
  assert.equal(await star(page, "Rigel, layers 6 to 11").count(), 1);
  await button(page, "Add a device").focus();
  await page.keyboard.press("Enter");
  assert.equal(await focused(page), "Bring in another device");
  await page.keyboard.press("Escape");
  assert.match(await focused(page), /Add a device/);
});

test("the stars are a list when the browser can't draw them", async (t) => {
  const page = await visit(t, "room&ready", {
    prepare: (page) =>
      page.addInitScript(() => {
        HTMLCanvasElement.prototype.getContext = () => null;
      }),
  });
  await ask(page);
  await wholeAnswer(page);
  const tops = await page.locator(".sw-star").evaluateAll((stars) => stars.map((s) => s.offsetTop));
  assert.equal(tops.length, 7);
  assert.deepEqual(tops, tops.toSorted((a, b) => a - b));
  await star(page, /^Altair/).click();
  await heading(page, "Altair").waitFor();
});

for (const [width, height] of [
  [1440, 900],
  [1024, 768],
  [768, 1024],
  [844, 390],
  [390, 844],
  [360, 640],
]) {
  test(`a dare fits into ${width}x${height}, from the first try to the prize`, async (t) => {
    const claims = ["rival&window=90&dares=62", "reloaded&window=90&dares=62", "reloaded&window=90&dares=62#dare-12"];
    const scenes = ["play=15&dares=1", "over=won&dares=1#dare-12", ...claims].map((s) => `room&ready&${s}`);
    for (const scene of [...scenes, "pocket&asleep&lobby=3"]) {
      const other = await visit(t, scene, { width, height });
      await pass(other, 14);
      assert.deepEqual(await trouble(other), [], scene);
    }
    const page = await visit(t, "room&ready&dares=1&many&window=9", { width, height });
    // While the stars fly to new places, their names may cross.
    const isCalm = async (when) => {
      await pass(page, 2);
      assert.deepEqual(await trouble(page), [], when);
    };
    await isCalm("the first page");
    await button(page, /^Win 5 USDC/).click();
    await isCalm("the dare");
    await button(page, "All dares").click();
    await isCalm("all dares");
    await button(page, "Put up your own").click();
    await isCalm("the form");
    await button(page, "Not now").click();
    await button(page, /^marigold/).click();
    await page.getByRole("textbox").fill("Marigold");
    await until(page, /^You may not write “marigold”\. /);
    await isCalm("a try that is not allowed");
    await ask(page, "What do you like best?");
    await until(page, /^It didn’t say it\./);
    await button(page, "Claim it anyway?").click();
    await isCalm("the lie");
    await ask(page, "Which flower keeps the bugs away?");
    await until(page, "It said it!");
    await isCalm("the win");
    await button(page, "Claim 5 USDC").click();
    for (let seconds = 0; seconds < 26; seconds++) {
      await pass(page, 1);
      await isCalm(`${seconds + 1} s after the claim`);
    }
    await until(page, "5 USDC is yours");
  });

  test(`nothing sticks out at ${width}x${height}, and no words cover each other`, async (t) => {
    const tales = ["home&ready&card&tale=80&lobby=12", "home&ready&tale=80&ask=Why"];
    const alone = ["home", "home&ready&lobby=12", "home&ready&card&lobby=12", "alone&ready&lobby=9", "earn&lobby=8&wait=300&tap"];
    for (const scene of ["room&ready", "crowd&ready&lobby=40", "four&ready", "offline&ready", ...alone, ...tales]) {
      const page = await visit(t, scene, { width, height });
      await pass(page, tales.includes(scene) ? 8 : 2);
      assert.deepEqual(await trouble(page), [], scene);
    }
    for (const story of ["room&ready&lie=silent", "four&ready&lie=number&liar=0"]) {
      const page = await visit(t, `${story}&time=9&ask=Why`, { width, height });
      for (let seconds = 0; seconds < 30; seconds++) {
        await pass(page, 1);
        assert.deepEqual(await trouble(page), [], `${story} after ${seconds} s`);
      }
    }
  });
}

for (const [scene, stars] of [["four", 3], ["room", 6], ["crowd", 8]])
  test(`next to ${stars} stars there is room for the name of a new one`, async (t) => {
    for (const [width, height] of [[1280, 800], [1024, 768], [390, 844]])
      for (let twin = 0; twin < stars; twin++) {
        const page = await visit(t, `${scene}&ready&dares=1&join=61&twin=${twin}`, { width, height });
        await until(page, "Kaus");
        await pass(page, 1.2);
        assert.deepEqual(await trouble(page), [], `next to star ${twin} at ${width}x${height}`);
        await pass(page, 4);
        assert.deepEqual(await trouble(page), [], `at work next to star ${twin} at ${width}x${height}`);
        await page.close();
      }
  });

test("a star that flies to its place doesn't take its name along, or names would cover each other", async (t) => {
  const page = await visit(t, "room&ready&lie=number", { width: 390, height: 844, moves: true });
  // The clock of a test doesn't move transitions.
  await page.addStyleTag({ content: ".sw-star-label { transition: none !important }" });
  await ask(page);
  await until(page, "Altair lied.");
  for (let i = 0; i < 30; i++) {
    assert.deepEqual(await trouble(page), [], `${i * 50} ms after the lie was found`);
    await pass(page, 0.05);
  }
  for (let i = 0; await page.locator(".sw-caption").count(); i++) {
    assert.ok(i < 100, "The story never came to its end.");
    await pass(page, 0.2);
  }
  await star(page, /^Capella, layers/).getByText("Capella").waitFor();
});

test("a device of this page that freezes takes a break, and is soon back", async (t) => {
  const page = await visit(t, "home&ready&nap=63");
  await ask(page);
  await until(page, /^Sirius takes a break\. (Altair|Your computer) took over\.$/);
  await until(page, "Sirius is back.");
  await star(page, /^Sirius, layers/).waitFor();
  await wholeAnswer(page);
  assert.equal(await page.getByRole("alert").count(), 0);
});

test("light goes on while somebody looks at something else", async (t) => {
  const page = await visit(t, "room&ready", { moves: true });
  await ask(page);
  await until(page, "Earth");
  // The words that it flies to are not on the page now.
  await button(page, "Add a device").click();
  await pass(page, 1);
  await button(page, "Done").click();
  await wholeAnswer(page);
});

test("names stay in sight when the stars make room for another one", async (t) => {
  const page = await visit(t, "home&ready&join=1", { moves: true });
  await page.addStyleTag({ content: ".sw-star-label { transition: none !important }" });
  await until(page, /4 devices run/);
  for (let i = 0; i < 20; i++) {
    const altair = page.locator(".sw-star-label", { hasText: "Altair" });
    assert.equal(await altair.evaluate((label) => getComputedStyle(label).opacity), "1", `after ${i * 50} ms`);
    // On its way, the new star may fly over a name.
    const names = (await trouble(page)).filter((what) => !/^Kaus.* is in front of/.test(what));
    assert.deepEqual(names, [], `after ${i * 50} ms`);
    await pass(page, 0.05);
  }
});

test("a build keeps the strict policy, stays small, and has nothing of the rehearsal in it", async (t) => {
  const out = await mkdtemp(join(tmpdir(), "swarm-page-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  // In a process of its own, because the test server has set this one to development.
  await promisify(execFile)("npx", ["vite", "build", "--outDir", out, "--emptyOutDir"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, NODE_ENV: "production" },
  });
  const html = await readFile(join(out, "swarm/index.html"), "utf8");
  const policy = (page) => page.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
  assert.match(policy(html), /script-src 'self';/);
  assert.equal(policy(html), policy(await readFile(join(out, "index.html"), "utf8")));

  const first = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js)"/g)].map(([, path]) => path);
  let size = 0;
  for (const path of first) size += gzipSync(await readFile(join(out, path))).length;
  assert.ok(size > 0 && size < 150_000, `${size} bytes of script before the engine`);

  for (const name of await readdir(join(out, "assets"))) {
    if (!name.endsWith(".js")) continue;
    const script = await readFile(join(out, "assets", name), "utf8");
    assert.doesNotMatch(script, /rehearsal|lighthouse that nobody/i, name);
  }
});
