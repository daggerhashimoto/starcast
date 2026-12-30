/** Run the guide's local commands against a disposable model. Never run account or publication commands. */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { Page } from "playwright";
import { runSell } from "../../../starcast-node/src/sell.js";
import { config, TOP_BUYER } from "../testnet.js";
import { button, context, everythingStored, field, net, origin } from "./harness.js";

const model = "Lab42/Revision-Q8";
const marker = "local-only-report-note";
const command = (page: Page, name: string) =>
  page.locator(".command").filter({ has: button(page, "Copy " + name) }).locator("code");
const read = async (page: Page, label: string, data: unknown) => page.getByLabel(label, { exact: true }).setInputFiles({
  name: "selected.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(data)),
});
const invalid = (page: Page) => page.getByText(/Choose the matching Testnet JSON file/);
const publication = (page: Page) => command(page, "seller publication");

async function openSeller(width = 1280) {
  const page = await context.newPage();
  await page.setViewportSize({ width, height: 760 });
  const requests: string[] = [];
  page.on("request", request => requests.push([request.url(), request.postData(), JSON.stringify(request.headers())].join(" ")));
  await page.goto(origin + "/#sell");
  await page.getByRole("heading", { name: "Sell access to your model" }).waitFor();
  return {
    page,
    privateOnly: async (...values: string[]) => {
      const stored = await everythingStored(page);
      for (const value of [marker, ...values]) {
        assert.equal(requests.some(line => line.includes(value) || line.includes(encodeURIComponent(value))), false, "private input left this page");
        assert.equal(stored.includes(value), false, "private input was retained");
      }
      assert.deepEqual(net.writes, []);
      assert.equal(net.relay.requests.length, 0);
      assert.equal(net.sellers.flatMap(seller => seller.requests).length, 0);
    },
  };
}

/** All server URLs and writable paths are test-owned. The UI command is parsed as arguments, never passed to a shell. */
async function localServer(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "starcast-browser-seller-"));
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/v1/chat/completions") {
      calls.push(body);
      // The mock returns ordinary text when asked for a tool, so tool support must be withheld.
      const content = body.includes("fee(14)") ? "28" : "ORBIT";
      const events = [{ choices: [{ delta: { content }, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 1 } }];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url === "/v1/models" ? { data: [{ id: model, max_model_len: 8192 }] } : {}));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(directory, { force: true, recursive: true });
  });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1";
  const dead = "http://127.0.0.1:1/v1";
  return {
    calls,
    report: async (page: Page, label: string) => {
      const text = (await command(page, label).textContent())!;
      assert.match(text, /^node cli\/dist\/index\.js sell .* --json > seller-(discovery|plan|test)\.json$/);
      const args = text.split(" > ")[0]!.split(" ").slice(3);
      assert.ok(args.some(arg => ["--discover", "--dry-run", "--test-local"].includes(arg)));
      assert.doesNotMatch(text, /--publish|--write-only|--config-out|--base-url|--secret/);
      if (!args.includes("--discover")) args.push("--base-url", base);
      args.push("--config-out", join(directory, "config"), "--secret-out", join(directory, "unused"));
      const lines: string[] = [];
      const result = await runSell(args, {
        env: {}, log: line => lines.push(line), hardware: async () => null,
        probe: { baseUrls: { ollama: dead, lmstudio: dead, vllm: base, sglang: dead } },
        serve: async () => { throw new Error("Local checks must not start a seller"); },
      });
      assert.equal(result, 0);
      assert.deepEqual(readdirSync(directory), []);
      assert.equal(lines.length, 1);
      assert.doesNotMatch(lines[0]!, /127\.0\.0\.1|api_key|secret|data_dir/);
      return JSON.parse(lines[0]!);
    },
  };
}

async function fits(page: Page, widths: number[]) {
  for (const width of widths) {
    await page.setViewportSize({ width, height: 710 });
    const problems = await page.evaluate(() => {
      const scroller = document.querySelector(".page-scroll")!;
      const issues: string[] = [];
      const measure = (state: string) => {
        const bounds = scroller.getBoundingClientRect();
        if (scroller.scrollWidth > scroller.clientWidth) issues.push(state + " scrolls sideways");
        const controls = ".sell-page :is(.panel, .command, h3, details, summary, button, .sell-import, .sell-switch, dd, .input-shell)";
        for (const item of document.querySelectorAll(controls)) {
          // Gecko can retain rectangles from the last viewport inside a closed disclosure.
          if (!item.checkVisibility()) continue;
          const box = item.getBoundingClientRect();
          if (box.width && (box.left < bounds.left - 1 || box.right > bounds.right + 1)) {
            issues.push(state + " " + item.tagName + " " + item.textContent?.slice(0, 45));
          }
        }
      };
      measure("as shown");
      const closed = document.querySelectorAll<HTMLDetailsElement>(".sell-page details:not([open])");
      try {
        for (const section of closed) section.open = true;
        measure("expanded");
      } finally {
        for (const section of closed) section.open = false;
      }
      return issues;
    });
    assert.deepEqual(problems, [], "seller content at " + width);
  }
}

test("a seller can explore prices on a phone before choosing a model, with publication still gated", async () => {
  const { page, privateOnly } = await openSeller(320);
  const price = page.getByLabel("Output price", { exact: true });
  assert.equal(await price.isVisible(), false);
  assert.equal(await page.getByLabel("Concurrent streams").isVisible(), false);
  await button(page, "Set your rates").press("Enter");
  await price.fill("0.9");
  await page.getByLabel("Daily volume").fill("1");
  await page.getByText("0.877500 Testnet USDC", { exact: true }).waitFor();
  await button(page, "Publish on Testnet").press("Enter");
  assert.equal(await command(page, "prepare seller account").count(), 0);
  assert.equal(await publication(page).count(), 0);
  await button(page, "Go to local tests").click();
  assert.match((await command(page, "seller dry run").textContent())!, /--price-out 900/);
  assert.equal(await command(page, "local compatibility test").count(), 0);
  await button(page, "Enter a model ID instead").click();
  await page.getByLabel("Exact model ID").fill(model);
  await button(page, "Manage a node").click();
  await button(page, "Create an offer").click();
  assert.equal(await page.getByLabel("Exact model ID").inputValue(), model);
  await button(page, "Continue to pricing").click();
  assert.equal(await price.inputValue(), "0.9");
  await privateOnly(model);
});

test("seller journey binds discovery, exact node reports and explicit approval without exposing files or acting", async t => {
  const local = await localServer(t);
  const { page, privateOnly } = await openSeller();
  assert.equal(await publication(page).count(), 0);
  await button(page, "Hosted API").click();
  await page.getByText("Hosted APIs are in private testing").waitFor();
  assert.equal(await command(page, "seller dry run").count(), 0);
  await button(page, "My machine").click();
  await page.getByText("Build the seller node and CLI").click();
  await read(page, "Open model list", { kind: "seller_discovery", version: 1, servers: [], private_key: marker });
  await invalid(page).waitFor();
  await read(page, "Open model list", await local.report(page, "local discovery"));
  await page.getByRole("button", { name: /vLLM · Lab42\/Revision-Q8/ }).click();
  assert.equal(await page.getByLabel("Exact model ID").inputValue(), model);
  await page.getByText("Capacity limits").click();
  assert.equal(await page.getByLabel("Context tokens").inputValue(), "8192");
  await page.getByLabel("Context tokens").fill("8193");
  await page.getByText(/The server reported 8,192 context tokens/).waitFor();
  assert.equal(await command(page, "seller dry run").count(), 0);
  await page.getByLabel("Context tokens").fill("8192");
  await page.getByLabel("Concurrent streams").fill("2");
  await page.getByLabel("Minimum reserve · test USDC").fill("0.012");
  await page.getByLabel("Test tool calls and a follow-up reply").check();
  await button(page, "Continue to pricing").click();
  await page.getByText("Cache and long requests").click();
  await page.getByLabel("Price long requests separately").check();
  const threshold = page.getByLabel("Input threshold", { exact: true });
  await threshold.fill("");
  assert.ok(await page.getByLabel("Price long requests separately").isChecked());
  assert.ok(await button(page, "Review offer").isDisabled());
  assert.ok(await button(page, "Save draft").isDisabled());
  await threshold.fill("2048");
  await page.getByLabel("Long output", { exact: true }).fill("0.72");
  await page.getByText("Operating expenses · real USD").click();
  await page.getByLabel("Rent per hour").fill("0.25");
  await page.getByLabel("Daily test budget").fill("0.30");
  const estimate = page.getByRole("region", { name: "Earnings estimator" });
  assert.equal(await field(estimate, "Operating cost per day").textContent(), "$6.000000");
  await fits(page, [1280, 768, 390, 320]);
  await button(page, "Review offer").click();
  await page.getByText("Preview settings without running the model").click();
  assert.equal(await command(page, "local compatibility test").count(), 0);
  const plan = await local.report(page, "seller dry run");
  assert.equal(local.calls.length, 0);
  assert.equal(plan.policy.min_reserve_stroops, "120000");
  assert.equal(plan.offer.pricing_nusd.long_context.output, 720);
  await read(page, "Open plan or test", plan);
  await page.getByText(/Run the local tests next/).waitFor();
  assert.equal(await command(page, "prepare seller account").count(), 0);
  await page.getByLabel(/I run this model/).check();
  await page.getByText(/Up to 6 test requests and 768 reply tokens/).waitFor();
  const trial = await local.report(page, "local compatibility test");
  assert.equal(local.calls.length, 5);
  assert.equal(trial.tests[0].tools, "failed");
  await read(page, "Open plan or test", { ...trial, notes: marker });
  await page.getByText(/Local checks passed/).waitFor();
  await page.getByText("Tool calls disabled").waitFor();
  await page.getByText(/Encrypted tunnel · Text only/).waitFor();
  const dryRun = (await command(page, "seller dry run").textContent())!;
  await button(page, "Review listing").click();
  assert.match((await command(page, "prepare seller account").textContent())!, / --write-only$/);
  await page.getByText(/Publishing may fund your Testnet account/).waitFor();
  const confirm = page.getByLabel(/I checked the payout address/);
  const payout = page.getByLabel("Payout address", { exact: true });
  const show = button(page, "Show publish command");
  await payout.fill("G-invalid");
  assert.equal(await confirm.isDisabled(), true);
  await payout.fill(TOP_BUYER);
  assert.equal(await show.isDisabled(), true);
  await confirm.check();
  await show.click();
  const publish = (await publication(page).textContent())!;
  assert.equal(publish, dryRun.split(" --dry-run")[0] +
    " --seller-address " + TOP_BUYER + " --publish --confirm-rights");
  await fits(page, [1280, 768, 390, 320]);
  assert.ok(await payout.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + 1),
    "The entire payout address must be readable before publishing on a narrow phone");
  await privateOnly(TOP_BUYER, model, "simulated_stroops");
  await button(page, "Test locally").click();
  await read(page, "Open plan or test", { ...trial, chain: "stellar-mainnet" });
  await invalid(page).waitFor();
  await button(page, "Publish on Testnet").click();
  assert.equal(await publication(page).count(), 0);
  assert.equal(await show.count(), 0);
  await button(page, "Go to local tests").click();
  await read(page, "Open plan or test", trial);
  await button(page, "Review listing").click();
  await show.waitFor();
  assert.equal(await confirm.isChecked(), false);
  assert.equal(await payout.inputValue(), "");
  await button(page, "Set your rates").click();
  await page.getByLabel("Input price", { exact: true }).fill("0.19");
  await button(page, "Publish on Testnet").click();
  assert.equal(await show.count(), 0);
  await button(page, "Go to local tests").click();
  await read(page, "Open plan or test", trial);
  await invalid(page).waitFor();
  await button(page, "Save draft").click();
  await page.getByText(/Saved in this tab/).waitFor();
  assert.ok((await everythingStored(page)).includes(model));
  await privateOnly(TOP_BUYER, "simulated_stroops");
  await page.reload();
  await page.getByText("Draft restored.").waitFor();
  assert.equal(await page.getByLabel("Exact model ID").inputValue(), model);
  assert.equal(await page.getByLabel(/I run this model/).isChecked(), false);
  assert.equal(await show.count(), 0);
  await button(page, "Clear").click();
  await page.getByText("Draft cleared.").waitFor();
  await privateOnly(TOP_BUYER, model);
});

test("returning operators can inspect stale snapshots, review all actions and reconcile multiple services locally", async () => {
  const { page, privateOnly } = await openSeller(390);
  await button(page, "Manage a node").click();
  const channel = "ab".repeat(32);
  const owner = page.getByRole("region", { name: "Local seller reports" });
  const controls = page.getByRole("region", { name: "Node settings" });
  const preview = command(page, "operation preview");
  const apply = command(page, "apply operation locally");
  const reviewed = controls.getByLabel(/I checked the preview/);
  const manage = "node packages/starcast-node/dist/cli.js manage ";
  const target = " --seller-address " + TOP_BUYER + " --chain " + config.chain + " --channels-contract " + config.channelsContract;
  assert.equal(await command(page, "local status").textContent(), manage + "status > seller-status.json");
  assert.equal(await command(page, "local earnings").textContent(), manage + "earnings > seller-earnings.json");
  assert.equal(await preview.textContent(), manage + "pause");
  assert.equal(await reviewed.count(), 0);
  assert.equal(await apply.count(), 0);
  const status = {
    version: 1, seller: TOP_BUYER, network: "stellar-testnet", contract: config.channelsContract, fresh: false,
    price_conflicts: [model],
    desired: { revision: 3, mode: "paused", paused: [model] },
    last_snapshot: {
      seller: TOP_BUYER, applied_revision: 2, mode: "accepting", running: true, accepting: true, tunnel: true,
      captured_at: Date.now() - 90_000, active_streams: 1, open_channels: 2, pending_openings: 0,
      concurrency: 3, max_channels: 12, offers: [{ service_id: model }], notes: marker,
      withheld_for_price: [model + "-old"],
      local_tests: [{
        source: "local_test", service_id: model, checked_at: new Date().toISOString(), passed: true,
        encrypted: true, streaming: true, meter: true, repository: true, repeated: true, cancelled: true,
        tools: "failed", measured_requests: 4, simulated_stroops: "110", output_tokens_per_second: 52,
      }],
    },
  };
  await read(page, "Open local report", { ...status, contract: undefined });
  await owner.getByText(/report is missing the contract address/).waitFor();
  assert.equal(await reviewed.count(), 0);
  assert.equal(await preview.textContent(), manage + "pause");
  await read(page, "Open local report", status);
  await owner.getByText(/already out of date/).waitFor();
  await owner.getByText(/Saved prices differ from the setup/).waitFor();
  await owner.getByText(/Paused because prices differed/).waitFor();
  await owner.getByText(/node hasn’t confirmed/).waitFor();
  assert.equal(await field(owner, "Streams").textContent(), "1 / 3");
  await owner.getByText(/Text passed · Tool calls disabled/).click();
  await owner.getByText(/4 measured requests · 0.0000110 simulated USDC/).waitFor();
  assert.equal(await field(owner, "Channels").textContent(), "2 / 12");
  const service = controls.getByLabel(/Exact service ID/);
  const revision = " --if-revision 3";
  assert.equal(await preview.textContent(), manage + "pause" + target + revision);
  await service.fill("invalid ID && other-command");
  await controls.getByText(/Enter a valid ID/).waitFor();
  assert.equal(await preview.count(), 0);
  await service.fill(model);
  for (const [title, args] of [
    ["Pause", "pause --service " + model], ["Resume", "resume --service " + model],
    ["Reprice", "price --service " + model + " --price-in 100 --price-out 400"],
    ["Drain", "drain"], ["Retire", "retire"], ["Recover", "recover"], ["Settle", "settle --channel " + channel],
  ] as const) {
    await controls.getByRole("combobox", { name: "Operation" }).selectOption({ label: title });
    assert.equal(await apply.count(), 0);
    if (title === "Reprice") {
      await controls.getByLabel("Input · nUSD per token").fill("100");
      await controls.getByLabel("Output · nUSD per token").fill("400");
    }
    if (title === "Settle") {
      await controls.getByLabel("Channel ID").fill(channel.slice(1));
      assert.equal(await preview.count(), 0);
      await controls.getByLabel("Channel ID").fill(channel);
    }
    const scoped = manage + args + target + (title === "Recover" ? "" : revision);
    assert.equal(await preview.textContent(), scoped);
    await reviewed.check();
    assert.equal(await apply.textContent(), scoped + " --apply");
    if (title === "Reprice") {
      await controls.getByLabel(/Use a complete rate file/).check();
      assert.equal(await apply.count(), 0);
      assert.equal(await preview.textContent(), manage + "price --service " + model + " --rates rates.json" + target + revision);
    }
  }
  await fits(page, [320, 390, 768, 1100]);
  await read(page, "Open local report", { ...status, network: "stellar-mainnet" });
  await invalid(page).waitFor();
  assert.equal(await owner.getByText(/already out of date/).count(), 0);
  assert.equal(await apply.count(), 0);
  assert.equal(await preview.textContent(), manage + "pause");
  assert.equal(await service.inputValue(), "");
  await read(page, "Open local report", { ...status, contract: config.depositsContract });
  await invalid(page).waitFor();
  assert.equal(await reviewed.count(), 0);
  assert.equal(await apply.count(), 0);
  const earnings = {
    version: 1, seller: TOP_BUYER, network: config.chain, contract: config.channelsContract, coverage: "local_channels",
    as_of: new Date().toISOString(), issued_stroops: "15139", open_receivable_stroops: "0", gross_settled_stroops: "15139",
    verified_payout_stroops: "14761", verified_fee_stroops: "378", uncollected_stroops: "0", unmatched_settlements: 0,
    pending_opens: 0, pending_settlement_stroops: "0", expenses: [{ provider: "openai", attempts: [
      { held_micro: "1000", charge: { actual_micro: "90", outcome: "completed" }, source: "directory_probe" },
      { held_micro: "700", charge: { actual_micro: null, outcome: "cancelled" }, source: "private_trial" },
    ] }],
    channels: [{
      channel_id: channel, status: "settled", expiry_ledger: 90999, settlement_attempts: 1, attribution_complete: true,
      issued_stroops: "15139", voucher_stroops: "15139", gross_settled_stroops: "15139", released_stroops: "484861",
      uncollected_stroops: "0", unvouchered_stroops: "0", protocol_fee_stroops: "378", seller_payout_stroops: "14761",
      voucher_seq: "2", treasury_deferred: true, unbilled: [], pending_settlement_stroops: "0", receipts: [
        { seq: "1", service_id: "gpt-6.2-sol", turn_nusd: "101660", turn_stroops: "1017", source: "directory_probe", covered: true },
        { seq: "2", service_id: "claude-opus-5.5", turn_nusd: "1412200", turn_stroops: "14122", source: "unclassified", covered: true },
      ], services: [
        { service_id: "gpt-6.2-sol", receipt_count: 1, issued_nusd: "101660", issued_stroops: "1017",
          voucher_stroops: "1017", gross_settled_stroops: "1017", uncollected_stroops: "0" },
        { service_id: "claude-opus-5.5", receipt_count: 1, issued_nusd: "1412200", issued_stroops: "14122",
          voucher_stroops: "14122", gross_settled_stroops: "14122", uncollected_stroops: "0" },
      ],
    }],
  };
  await read(page, "Open local report", earnings);
  await owner.getByText("Channel payments and deadlines").waitFor();
  assert.equal(await preview.textContent(), manage + "pause" + target);
  assert.equal(await reviewed.isChecked(), false);
  assert.equal(await field(owner, "Verified payout").textContent(), "0.0014761");
  assert.equal(await field(owner, "Verified fees").textContent(), "0.0000378");
  assert.equal(await field(owner, "Awaiting confirmation").textContent(), "0.0000000");
  await owner.getByText(/\$0\.000090000 reported · \$0\.000700000 pending/).waitFor();
  await owner.getByText(/expires at ledger 90999/).click();
  await owner.getByText(/Treasury fee pending/).waitFor();
  const split = owner.getByRole("region", { name: "Gross by model" });
  assert.deepEqual(await field(split, "Collected before fees").allTextContents(), ["0.0001017", "0.0014122"]);
  await owner.getByText(/gpt-6.2-sol · 0.000101660 · Directory test/).waitFor();
  await owner.getByText(/claude-opus-5.5 · 0.001412200 · Source unknown/).waitFor();
  await fits(page, [1280, 680, 390, 320]);
  await privateOnly(TOP_BUYER, model, channel, "held_micro", "verified_payout_stroops");
  const earlier = earnings.channels[0]!;
  await read(page, "Open local report", {
    ...earnings, gross_settled_stroops: "0", verified_payout_stroops: "0", verified_fee_stroops: "0",
    pending_settlement_stroops: "15139", channels: [{ ...earlier, status: "settlement_pending", pending_settlement_stroops: "15139",
      released_stroops: null, gross_settled_stroops: "0", protocol_fee_stroops: null, seller_payout_stroops: null,
      treasury_deferred: null, services: earlier.services.map(s => ({ ...s, gross_settled_stroops: "0" })) }],
  });
  await owner.getByText(/Payment pending/).click();
  await owner.getByText(/0.0015139 USDC awaits confirmation/).waitFor();
  assert.equal(await field(owner, "Awaiting confirmation").textContent(), "0.0015139");
  assert.deepEqual(await field(split, "Collected before fees").allTextContents(), ["0.0000000", "0.0000000"]);
  await read(page, "Open local report", { ...earnings, channels: [{ ...earlier, voucher_stroops: "15140" }] });
  await owner.getByText(/expires at ledger 90999/).click();
  await owner.getByText(/Can’t show totals by model/).waitFor();
  assert.equal(await split.count(), 0);
  await button(owner, "Clear report").click();
  assert.equal(await owner.getByText("Channel payments and deadlines").count(), 0);
  assert.equal(await reviewed.count(), 0);
  assert.equal(await preview.textContent(), manage + "pause");
  await button(page, "Create an offer").click();
  await button(page, "Manage a node").click();
  assert.equal(await controls.getByLabel(/Exact service ID/).inputValue(), "");
  await privateOnly(TOP_BUYER, model, channel);
});

test("public diagnostics can be refreshed and never treat paused, stale, failed or unavailable evidence as listed", async () => {
  const seller = net.addSeller();
  const { page, privateOnly } = await openSeller(390);
  const check = page.getByRole("region", { name: "Check your node" });
  const card = check.locator(".node-model");
  const input = check.getByLabel("Stellar address or seller public key");
  let state = "listed";
  await page.route("**/v1/sellers/*", async route => {
    const response = await net.fetch(route.request().url());
    const body = await response.json();
    const offer = body.offerings[0];
    if (state === "expired") offer.evidence.fresh_until_unix = body.generated_at_unix - 1;
    if (state === "stale") body.generated_at_unix -= 300;
    if (state === "busy") offer.evidence.busy = true;
    if (state === "failed") offer.last_failure = "bad_usage";
    if (state === "paused") body.paused = true;
    if (state === "offline") body.online = false;
    if (state === "pending" || state === "suspended") offer.status = state;
    if (state === "changed") body.manifest.offerings[0].pricing_nusd.output++;
    await route.fulfill({ json: body, headers: { "access-control-allow-origin": origin } });
  });
  await page.getByRole("button", { name: /Check listing/ }).click();
  assert.equal(await input.evaluate(element => document.activeElement === element), true);
  await input.fill(seller.signer.publicKeyHex);
  await button(check, "Check").click();
  await card.getByText("Listed", { exact: true }).waitFor();
  await card.getByText("Test history and tools").click();
  assert.ok(await field(card, "Test reserve · test USDC").isVisible());
  assert.equal(await field(card, "Test reserve · test USDC").textContent(), "0.0100000");
  assert.equal(await field(card, "Last check · test USDC").textContent(), "0.0001000");
  assert.equal(await field(card, "Tool test").textContent(), "Not tested");
  for (const [next, expected] of [
    ["pending", "Pending"], ["suspended", "Suspended"], ["paused", "Paused"], ["offline", "Offline"],
    ["busy", "Busy"], ["expired", "Test results out of date"], ["failed", "Test failed"], ["stale", "Out of date"],
    ["changed", "Listing status unknown"], ["listed", "Listed"],
  ] as const) {
    state = next;
    await button(check, "Check").click();
    if (state === "changed") await check.getByText(/Couldn’t check the current listing/).waitFor();
    await card.getByText(expected, { exact: true }).waitFor();
    assert.equal(await card.getByText("Listed", { exact: true }).count(), next === "listed" ? 1 : 0);
    assert.equal(await check.getByText("Listed in the directory: passed").count(), next === "listed" ? 1 : 0);
    assert.equal(await command(page, "apply operation locally").count(), 0);
  }
  await fits(page, [900, 390, 320]);
  await privateOnly();
});
