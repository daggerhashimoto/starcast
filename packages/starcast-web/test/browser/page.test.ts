/** What a visitor without a wallet gets, and the security policy. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MODEL } from "../support.js";
import { TOP_BUYER, TOP_SELLER } from "../testnet.js";
import { button, choice, closeSettings, context, forgive, net, openPage, openSettings, origin } from "./harness.js";

describe("the page", () => {
  test("mounts, shows verified offers and points, and loads no Stellar code for that", async () => {
    const seller = net.addSeller();
    const page = await context.newPage();
    const scripts: Promise<string>[] = [];
    page.on("response", (response) => {
      if (response.url().endsWith(".js")) scripts.push(response.text());
    });
    await page.goto(origin);
    await page.getByTitle("Choose model").getByText(MODEL, { exact: true }).waitFor();
    await (await openSettings(page)).getByRole("switch", { name: "Require encryption", checked: true }).waitFor();
    await closeSettings(page);
    await choice(page, "Private").waitFor();
    // Sending asks for the choice, keeps the words, and sends nothing to anybody.
    await page.getByLabel("Message", { exact: true }).fill("No wallet");
    await button(page, "Send").click();
    await page.getByRole("alert").getByText("Choose how to send it", { exact: true }).waitFor();
    assert.equal(await page.getByLabel("Message", { exact: true }).inputValue(), "No wallet");
    assert.equal(seller.requests.length, 0);
    assert.deepEqual(net.writes, []);

    await page.getByTitle("Choose model").click();
    const picker = page.getByRole("dialog", { name: "Choose model" });
    const selected = picker.getByRole("group", { name: "Paid · E2EE", exact: true }).getByRole("button", { pressed: true }).filter({ hasText: MODEL });
    const address = seller.signer.stellarAddress;
    const short = `Seller ${address.slice(0, 7)}…${address.slice(-5)}`;
    await selected.getByText(short, { exact: true }).waitFor();
    await picker.getByRole("link", { name: "Compare all models" }).click();
    const model = page.getByRole("table", { name: "Models" }).getByRole("row").filter({ hasText: short });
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
    forgive(/status of 503 .*\/v1\/offerings/);
  });

  test("Connect & sell shows each full command and copies it on one line, including on phones", async () => {
    net.addSeller();
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const page = await openPage();
    await page.getByRole("link", { name: "Connect & sell" }).click();
    const clone = "git clone https://github.com/kimbotai1337/starcast.git";
    const local = "http://127.0.0.1:8787";
    const buyer = page.locator(".buyer-setup .command code");
    assert.deepEqual(await buyer.allTextContents(), [
      `${clone} && cd starcast/cli && npm install && npm run build`,
      "node dist/index.js init",
      "node dist/index.js v2-proxy --directory https://directory.0ai.run --require-e2ee --port 8787",
      `ANTHROPIC_BASE_URL=${local} ANTHROPIC_AUTH_TOKEN=local claude`,
    ]);
    const checkLayout = async () => {
      for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        const layout = await page.evaluate(() => {
          const commands = Array.from(document.querySelectorAll<HTMLElement>(".command code"));
          const containers = [document.documentElement, ...document.querySelectorAll(".page-scroll, .command")];
          return {
            fits: containers.every(el => el.scrollWidth <= el.clientWidth),
            readable: commands.every(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1),
            wraps: commands.some(el => el.clientHeight > 2 * parseFloat(getComputedStyle(el).lineHeight)),
            singleLine: commands.every(el => !el.textContent?.includes("\n")),
          };
        });
        assert.ok(layout.fits && layout.readable && layout.singleLine, JSON.stringify(layout));
        if (viewport.width === 390) assert.ok(layout.wraps);
        const command = page.locator(".command").first();
        await button(command, "Copy command").click();
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await command.locator("code").textContent());
      }
    };
    await checkLayout();
    await page.getByRole("link", { name: "Sell your GPU", exact: true }).click();
    await page.getByText("Other ways to start it", { exact: true }).click();
    assert.deepEqual(await page.locator(".seller-setup .command code").allTextContents(), [
      `${clone} && cd starcast && for p in packages/starcast-protocol packages/starcast-directory packages/starcast-node cli; do (cd "$p" && npm install && npm run build) || break; done`,
      // The earnings estimator's, for the price that is in its fields.
      "node cli/dist/index.js sell --price-in 80 --price-out 240",
      "node cli/dist/index.js sell",
      "node cli/dist/index.js sell --backend ollama --price-in 80 --price-out 240",
    ]);
    await checkLayout();
    await page.getByRole("link", { name: "Connect your tools", exact: true }).click();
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
