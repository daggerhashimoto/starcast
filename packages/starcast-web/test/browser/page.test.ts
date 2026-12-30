/** What a visitor without a wallet gets, and the security policy. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MODEL, offering } from "../support.js";
import { TOP_BUYER, TOP_SELLER } from "../testnet.js";
import {
  button, choice, closeSettings, context, forgive, net, openPage, openSettings, origin, prepareClipboard,
  sellerDetails,
} from "./harness.js";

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
    await page.getByRole("group", { name: "Get started" }).waitFor();
    assert.equal(await choice(page, "Demo wallet").count(), 0);
    // Sending asks for the choice, keeps the words, and sends nothing to anybody.
    await page.getByLabel("Message", { exact: true }).fill("No wallet");
    await button(page, "Send").click();
    await choice(page, "Demo wallet").getByText("Set up & send").waitFor();
    assert.equal(await page.getByLabel("Message", { exact: true }).inputValue(), "No wallet");
    assert.equal(seller.requests.length, 0);
    assert.deepEqual(net.writes, []);

    await page.getByTitle("Choose model").click();
    const picker = page.getByRole("dialog", { name: "Choose model" });
    const selected = picker.getByRole("group", { name: "Paid · Encrypted", exact: true }).getByRole("button", { pressed: true }).filter({ hasText: MODEL });
    const address = seller.signer.stellarAddress;
    const short = `Seller ${address.slice(0, 7)}…${address.slice(-5)}`;
    await selected.getByText(short, { exact: true }).waitFor();
    await picker.getByRole("link", { name: "Compare all models" }).click();
    const model = page.getByRole("table", { name: "Models" }).getByRole("row").filter({ hasText: MODEL });
    await model.getByText(/1 seller/).waitFor();
    await button(model, `Details of ${MODEL}`).click();
    const offer = page.getByRole("table", { name: "Offers" }).getByRole("row").filter({ hasText: "Encrypted" });
    await sellerDetails(offer, address).waitFor();
    await page.getByRole("link", { name: "Activity", exact: true }).click();
    await page.getByRole("link", { name: "Points", exact: true }).click();
    const epoch = page.getByRole("combobox", { name: "Week" });
    await epoch.getByRole("option", { selected: true }).waitFor({ state: "attached" });
    assert.equal(await epoch.inputValue(), "2026-W52");
    const board = page.getByRole("table", { name: "Leaderboard" });
    const row = (address: string) => board.getByRole("row").filter({ has: page.getByTitle(address) });
    await page.getByRole("button", { name: "Buyers", pressed: true }).waitFor();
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
      const violations: { policy: string; directive: string }[] = [];
      document.addEventListener("securitypolicyviolation", event => {
        violations.push({ policy: event.originalPolicy, directive: event.effectiveDirective });
      });
      const script = document.createElement("script");
      script.textContent = "window.wasRun = true";
      document.body.append(script);
      await fetch("https://elsewhere.example/").catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { violations, wasRun: "wasRun" in window };
    });
    assert.equal(refused.wasRun, false);
    // Both policies must independently block each action. Only the HTTP header
    // can specify frame-ancestors, which also distinguishes the two reports.
    assert.equal(refused.violations.length, 4);
    for (const expected of [policy, policy + "; frame-ancestors 'none'"]) {
      const blocked = refused.violations.filter(v => v.policy === expected).map(v => v.directive);
      assert.deepEqual(blocked.sort(), ["connect-src", "script-src-elem"]);
    }
    forgive(/Content Security Policy|Content-Security-Policy: .*(?:script-src-elem|https:\/\/elsewhere\.example\/)/);
  });

  test("says so if the directory is down, and recovers by itself", async () => {
    net.addSeller();
    net.trouble = (call) => (call === "/v1/offerings" ? new Response("{}", { status: 503 }) : undefined);
    const page = await context.newPage();
    await page.clock.install();
    await page.goto(origin);
    const alert = page.getByRole("region", { name: "Chat" }).getByRole("alert");
    await alert.getByText("Couldn’t load models.").waitFor();
    net.trouble = () => undefined;
    await page.clock.runFor(61_000);
    await alert.waitFor({ state: "detached" });
    await page.getByTitle("Choose model").getByText(MODEL, { exact: true }).waitFor();
    forgive(/status of 503 .*\/v1\/offerings/);
  });

  test("an unreachable directory offers a retry and never reports zero sellers or a partial comparison", async () => {
    net.addSeller();
    net.trouble = call => call === "/v1/offerings" ? new Response("{}", { status: 503 }) : undefined;
    const page = await context.newPage();
    await page.goto(origin + "/buy");
    const again = button(page.getByRole("alert"), "Try again");
    await again.waitFor();
    assert.equal(await page.locator(".market-summary, .market-data, .market-table").count(), 0);
    net.trouble = () => undefined;
    await again.press("Enter");
    await button(page, "Details of " + MODEL).waitFor();
    assert.equal(await page.getByRole("alert").count(), 0);
    assert.equal(await button(page, "Compare sellers").isEnabled(), true);
    assert.deepEqual(net.writes, []);
    forgive(/status of 503 .*\/v1\/offerings/);
  });

  test("Developers and Sell copy the full commands on one line, including on phones", async () => {
    const seller = net.addSeller();
    seller.offered = { ...offering, supports_tools: true, protocols: ["openai-chat", "openai-responses", "anthropic-messages"] };
    await prepareClipboard();
    const page = await openPage();
    await page.getByTitle("Choose model").getByText(MODEL, { exact: true }).waitFor();
    await page.getByRole("link", { name: "Developers", exact: true }).click();
    const local = "http://127.0.0.1:8787";
    const buyer = page.locator(".buyer-setup .command code");
    await page.getByText("Install the CLI from source").click();
    assert.deepEqual((await buyer.allTextContents()).slice(0, 6), [
      'node cli/scripts/installer.mjs from-source "$HOME/starcast-0.1.0"',
      'export PATH="$HOME/starcast-0.1.0/node_modules/.bin:$PATH" && command -v starcast && starcast --version',
      "starcast init --profile ./starcast-selection.json --port 8787",
      "starcast proxy --profile ./starcast-selection.json --port 8787 --require-e2ee --evidence encrypted",
      "starcast diagnose --profile ./starcast-selection.json --client curl --port 8787",
      "starcast tools preview --profile ./starcast-selection.json --client curl --port 8787",
    ]);
    const checkLayout = async () => {
      for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        const layout = await page.evaluate(() => {
          const commands = Array.from(document.querySelectorAll<HTMLElement>(".command code")).filter(el => el.checkVisibility());
          const containers = [document.documentElement, ...document.querySelectorAll(".page-scroll, .command")].filter(el => el.checkVisibility());
          return {
            fits: containers.every(el => el.scrollWidth <= el.clientWidth),
            readable: commands.every(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1),
            wraps: commands.some(el => el.clientHeight > 2 * parseFloat(getComputedStyle(el).lineHeight)),
            singleLine: commands.every(el => !el.textContent?.includes("\n")),
          };
        });
        assert.ok(layout.fits && layout.readable && layout.singleLine, JSON.stringify(layout));
        if (viewport.width === 390) assert.ok(layout.wraps);
        const command = page.locator(".command:visible").first();
        await command.getByRole("button", { name: /^Copy / }).click();
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await command.locator("code").textContent());
      }
    };
    await checkLayout();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("link", { name: "Sell", exact: true }).click();
    await page.getByText("Build the seller node and CLI").click();
    await page.getByLabel("Exact model ID").fill(MODEL);
    const sellerCommands = await page.locator(".seller-setup .command code").allTextContents();
    assert.deepEqual(sellerCommands.slice(0, 3), [
      'for p in packages/starcast-protocol packages/starcast-directory packages/starcast-node cli; do (cd "$p" && npm ci && npm run build) || break; done',
      "node cli/dist/index.js sell --discover --json > seller-discovery.json",
      `node cli/dist/index.js sell --chain stellar-testnet --source local --backend ollama --model ${MODEL} --context-length 4096 --max-output 512 --concurrency 1 --max-channels 12 --min-reserve 100000 --price-in 80 --price-out 240 --cache-read 16 --cache-write 80 --dry-run --json > seller-plan.json`,
    ]);
    assert.doesNotMatch(sellerCommands.join(" "), /--publish|--confirm-rights/);
    await checkLayout();
    await page.getByRole("link", { name: "Connect your tools", exact: true }).click();
    await button(page, "Cursor").click();
    await page.getByText(`${local}/v1`, { exact: true }).waitFor();
    await button(page, "Codex").click();
    assert.ok((await buyer.allTextContents()).includes("starcast setup --client codex --key-file ./agent.key --port 8787 --out ./starcast-client"));
    for (const client of ["OpenAI SDK", "Anthropic SDK"]) {
      await button(page, client).click();
      const url = client === "OpenAI SDK" ? `${local}/v1` : local;
      const code = page.locator(".code-block pre code");
      if (!(await code.isVisible())) await page.getByText("Application code").click();
      for (const language of ["TypeScript", "Python"]) {
        await button(page, language).click();
        const snippet = (await code.textContent())!;
        assert.ok(snippet.includes(`"${url}"`) && snippet.includes(`"${MODEL}"`));
        assert.match(snippet, /agent\.key/);
      }
    }
  });
});
