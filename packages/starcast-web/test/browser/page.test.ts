/** What a visitor without a wallet gets, and the security policy. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MODEL } from "../support.js";
import { TOP_BUYER, TOP_SELLER } from "../testnet.js";
import { button, context, forgive, net, openPage, origin } from "./harness.js";

describe("the page", () => {
  test("mounts, shows verified offers and points, and loads no Stellar code for that", async () => {
    const seller = net.addSeller();
    const page = await context.newPage();
    const scripts: Promise<string>[] = [];
    page.on("response", (response) => {
      if (response.url().endsWith(".js")) scripts.push(response.text());
    });
    await page.goto(origin);
    await page.getByText("Encryption active", { exact: true }).waitFor();
    await page.getByRole("switch", { name: "Require E2EE", checked: true }).waitFor();
    await button(page, "Start Private Chat in 10s").waitFor();
    await page.getByLabel("Message", { exact: true }).fill("No wallet");
    assert.ok(await button(page, "Send").isDisabled());

    await page.getByTitle("Choose model").click();
    const picker = page.getByRole("dialog", { name: "Choose model" });
    const selected = picker.getByRole("button", { pressed: true }).filter({ hasText: MODEL });
    await selected.getByText("E2EE", { exact: true }).waitFor();
    const address = seller.signer.stellarAddress;
    await selected.getByText(`${address.slice(0, 5)}…${address.slice(-4)}`).waitFor();
    await picker.getByRole("link", { name: "Compare all models" }).click();
    await button(page, "Matrix").click();
    const model = page.getByRole("row").filter({ has: page.getByTitle(address) });
    await model.getByText(MODEL, { exact: true }).waitFor();
    await model.getByText("E2EE", { exact: true }).waitFor();

    await page.getByRole("link", { name: "Points", exact: true }).click();
    const epoch = page.getByRole("combobox", { name: "Epoch" });
    await epoch.getByRole("option", { name: "2026-W52", selected: true }).waitFor({ state: "attached" });
    const board = page.getByRole("table", { name: "Leaderboard" });
    const row = (address: string) => board.getByRole("row").filter({ has: page.getByTitle(address) });
    await row(TOP_SELLER).getByRole("cell", { name: "120", exact: true }).waitFor();
    await button(page, "Buyers").click();
    await row(TOP_BUYER).getByRole("cell", { name: "45", exact: true }).waitFor();
    await button(page, "Sellers").click();
    await row(TOP_SELLER).getByRole("cell", { name: "120", exact: true }).waitFor();
    assert.ok(scripts.length > 0);
    // One word of each package that nothing else contains.
    for (const script of await Promise.all(scripts)) {
      assert.ok(!script.includes("js-stellar-sdk") && !script.includes("FREIGHTER_EXTERNAL"));
    }
  });

  test("each refresh draws from all five backgrounds without repeating across cycles", async () => {
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(origin);
    const expected = ["mercury", "petal-arc", "refraction", "spectral-sea", "static-sunset"];
    const rim = page.locator(".sc-rim");
    let previous = "";
    for (let cycle = 0; cycle < 2; cycle++) {
      const seen = [];
      for (const _ of expected) {
        if (previous) await page.reload();
        const name = await rim.getAttribute("data-preset");
        assert.ok(name && expected.includes(name));
        assert.notEqual(name, previous);
        const still = rim.locator("img");
        assert.equal(await still.getAttribute("src"), `/starcast/gradients/${name}.webp`);
        await still.evaluate(img => (img as HTMLImageElement).decode());
        assert.equal(await rim.locator("canvas").evaluate(c => getComputedStyle(c).opacity), "0");
        seen.push(name);
        previous = name;
      }
      assert.deepEqual(seen.sort(), expected);
    }
  });

  test("runs under the policy that ships", async () => {
    const page = await openPage();
    const policy = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
    assert.match(policy!, /(^|; )script-src 'self';/);
    const refused = await page.evaluate(async () => {
      const directives: string[] = [];
      document.addEventListener("securitypolicyviolation", (event) => directives.push(event.effectiveDirective));
      const script = document.createElement("script");
      script.textContent = "window.wasRun = true";
      document.body.append(script);
      await fetch("https://elsewhere.example/").catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { directives, wasRun: "wasRun" in window };
    });
    assert.deepEqual(refused, { directives: ["script-src-elem", "connect-src"], wasRun: false });
    forgive(/Content Security Policy/);
  });

  test("says so if the directory is down, and recovers by itself", async () => {
    net.addSeller();
    net.trouble = (call) => (call === "/v1/offerings" ? new Response("{}", { status: 503 }) : undefined);
    const page = await context.newPage();
    await page.clock.install();
    await page.goto(origin);
    const alert = page.getByRole("region", { name: "Chat" }).getByRole("alert");
    await alert.getByText("Model directory unavailable.").waitFor();
    net.trouble = () => undefined;
    await page.clock.runFor(61_000);
    await alert.waitFor({ state: "detached" });
    await page.getByTitle("Choose model").getByText(MODEL, { exact: true }).waitFor();
    await page.getByText("Encryption active", { exact: true }).waitFor();
    forgive(/status of 503 .*\/v1\/offerings/);
  });

  test("Connect & Sell builds from GitHub and keeps long commands scrollable on desktop and mobile", async () => {
    net.addSeller();
    const page = await openPage();
    await page.getByRole("link", { name: "Connect & Sell" }).click();
    await page.getByText("Optional pricing and backend flags").click();
    const clone = "git clone https://github.com/kimbotai1337/starcast.git";
    const local = "http://127.0.0.1:8787";
    const buyer = page.locator(".buyer-setup .command code");
    assert.deepEqual(await buyer.allTextContents(), [
      `${clone} && cd starcast/cli && npm install && npm run build`,
      "node dist/index.js init",
      "node dist/index.js v2-proxy --directory https://directory.0ai.run --require-e2ee --port 8787",
      `ANTHROPIC_BASE_URL=${local} ANTHROPIC_AUTH_TOKEN=local claude`,
    ]);
    assert.deepEqual(await page.locator(".seller-setup .command code").allTextContents(), [
      `${clone} && cd starcast && for p in packages/starcast-protocol packages/starcast-directory packages/starcast-node cli; do (cd "$p" && npm install && npm run build) || break; done`,
      "node cli/dist/index.js sell",
      "node cli/dist/index.js sell --backend ollama --price-in 80 --price-out 240",
      // The earnings estimator's, for the price that is in its fields.
      "node cli/dist/index.js sell --price-in 80 --price-out 240",
    ]);
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      const layout = await page.evaluate(() => {
        const commands = Array.from(document.querySelectorAll<HTMLElement>(".command code"));
        const containers = [document.documentElement, ...document.querySelectorAll(".page-scroll, .command")];
        return {
          fits: containers.every(el => el.scrollWidth <= el.clientWidth),
          scrolls: commands.some(el => el.scrollWidth > el.clientWidth),
          singleLine: commands.every(el => {
            const style = getComputedStyle(el);
            return el.clientWidth > 0 && style.whiteSpace === "nowrap" && style.overflowX === "auto"
              && el.scrollHeight <= Math.ceil(parseFloat(style.lineHeight));
          }),
        };
      });
      assert.deepEqual(layout, { fits: true, scrolls: true, singleLine: true });
    }
    await button(page, "Cursor").click();
    await page.getByText(`${local}/v1`, { exact: true }).waitFor();
    await button(page, "Codex").click();
    assert.equal(await buyer.last().textContent(), `OPENAI_BASE_URL=${local}/v1 OPENAI_API_KEY=local codex`);
    for (const client of ["OpenAI SDK", "Anthropic SDK"]) {
      await button(page, client).click();
      const url = client === "OpenAI SDK" ? `${local}/v1` : local;
      for (const language of ["TypeScript", "Python"]) {
        await button(page, language).click();
        assert.ok((await page.locator(".code-block pre code").textContent())!.includes(`"${url}"`));
      }
    }
  });
});
