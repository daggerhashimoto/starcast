/** What a visitor without a wallet gets, and the security policy. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MODEL } from "../support.js";
import { TOP_BUYER, TOP_SELLER } from "../testnet.js";
import { button, context, forgive, net, openPage, origin, shows } from "./harness.js";

describe("the page", () => {
  test("mounts, shows verified offers and points, and loads no Stellar code for that", async () => {
    const seller = net.addSeller();
    const page = await context.newPage();
    const scripts: string[] = [];
    page.on("response", async (response) => {
      if (response.url().endsWith(".js")) scripts.push(await response.text());
    });
    await page.goto(origin);
    await page.getByRole("option", { name: `${MODEL} by ${seller.signer.stellarAddress.slice(0, 6)}` }).waitFor({ state: "attached" });
    await shows(page, "Encryption", "on");
    await shows(page, "Blocked by", "no_wallet");
    await shows(page, "Epoch", "2026-W52");
    await page.getByText(`${TOP_SELLER}: 120`).waitFor();
    await button(page, "Show buyers").click();
    await page.getByText(`${TOP_BUYER}: 45`).waitFor();
    assert.ok(scripts.length > 0);
    // One word of each package that nothing else contains.
    for (const script of scripts) assert.ok(!script.includes("js-stellar-sdk") && !script.includes("FREIGHTER_EXTERNAL"));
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
    await alert.waitFor();
    net.trouble = () => undefined;
    await page.clock.runFor(61_000);
    await alert.waitFor({ state: "detached" });
    await page.getByRole("option", { name: MODEL }).waitFor({ state: "attached" });
    forgive(/503/);
  });
});
