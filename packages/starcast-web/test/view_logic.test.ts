/** What the pages work out by themselves: costs, earnings, search, reasons and commands. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { creditPairFees, diversityMultiplierPpm } from "../../starcast-points/src/scoring.js";
import type { ExclusionReason, ForfeitReason } from "../../starcast-points/src/types.js";
import { duration, seconds } from "../src/components/clock.js";
import * as commands from "../src/components/commands.js";
import { describeEffect, explainReason, groupFlags } from "../src/components/eligibility.js";
import {
  averagePrice, compareCosts, diversityMultiplier, GPU_PRESETS, projectSeller, REFERENCES, WORKLOADS, workloadUsage, workloadUsd,
} from "../src/components/estimates.js";
import { axisTicks, fleetStats, hasTeeLink, median } from "../src/components/fleet.js";
import { fuzzyScore } from "../src/components/fuzzy.js";
import { DirectoryClient, type DirectoryOffering } from "../src/lib/directory.js";
import { turnNanodollars } from "../src/lib/metering.js";
import { offering } from "./support.js";
import { FakeTestnet, config } from "./testnet.js";

type Change = Partial<typeof offering>;

/** Verified listings, one seller each. */
async function listings(...changes: Change[]): Promise<DirectoryOffering[]> {
  const net = new FakeTestnet();
  for (const change of changes) net.addSeller().offered = { ...offering, ...change };
  const { offerings, rejected } = await new DirectoryClient(config, net.fetch).getOfferings();
  assert.deepEqual(rejected, []);
  return offerings;
}

const [chat, audit, agent] = WORKLOADS;
const price = (input: number, output: number) => ({ ...offering.pricing_nusd, input, output });

describe("the cost estimator", () => {
  test("bills like a real turn", async () => {
    const [item] = await listings({});
    const { pricing_nusd: pricing } = item!.offering;
    assert.equal(workloadUsd(audit, pricing), 0.00224);
    assert.equal(workloadUsd(chat, pricing), 0.0002);
    for (const work of WORKLOADS) {
      assert.equal(workloadUsd(work, pricing), Number(turnNanodollars(workloadUsage(work), pricing)) / 1e9);
      const usage = workloadUsage(work);
      assert.equal(usage.input_tokens + usage.cache_read_tokens, work.inputTokens);
    }
  });

  test("charges long-context rates above the threshold and says so", async () => {
    const long = { input: 160, cache_read: 20, cache_write: 160, output: 480 };
    const pricing_nusd = { ...offering.pricing_nusd, long_context_threshold: 32_000, long_context: long };
    const items = await listings({ pricing_nusd, context_length: 262_144, max_output_tokens: 32_768 });
    const [short] = compareCosts(audit, items);
    const [large] = compareCosts({ ...agent, cachePercent: 0 }, items);
    assert.deepEqual([short!.isLong, short!.usd], [false, 0.00224]);
    assert.deepEqual([large!.isLong, large!.usd], [true, 0.0232]);
  });

  test("puts the cheapest first and models that cannot take the request last", async () => {
    const items = await listings(
      { service_id: "dear", pricing_nusd: price(500, 900) },
      { service_id: "small", pricing_nusd: price(1, 1), context_length: 16_384 },
      { service_id: "brief", pricing_nusd: price(2, 2), max_output_tokens: 1_024 },
      { service_id: "cheap", pricing_nusd: price(50, 90) },
    );
    assert.deepEqual(
      compareCosts(audit, items).map(({ item, limit }) => [item.offering.service_id, limit]),
      [["cheap", null], ["dear", null], ["small", "context"], ["brief", "output"]],
    );
  });

  test("compares with round reference prices", () => {
    assert.deepEqual(REFERENCES.map(({ pricing }) => workloadUsd(audit, pricing)), [0.108, 0.014]);
  });
});

describe("the earnings estimator", () => {
  const plan = { priceIn: 0.08, priceOut: 0.24, volume: 2, inputPercent: 75, buyers: 10, isTee: false };

  test("takes the protocol fee off and adds up", () => {
    const { blendedPrice, daily, monthly, annual, weeklyPoints } = projectSeller(plan);
    const round = (n: number) => Number(n.toFixed(6));
    assert.deepEqual([blendedPrice, daily, monthly, annual].map(round), [0.12, 0.234, 7.02, 85.41]);
    assert.equal(weeklyPoints, 420);
    assert.equal(projectSeller({ ...plan, isTee: true }).weeklyPoints, 525);
    assert.equal(projectSeller({ ...plan, volume: 0 }).monthly, 0);
  });

  test("scores buyers like the points service", () => {
    for (const buyers of [1, 2, 3, 6, 7, 9, 10, 25, 49, 50, 400]) {
      assert.ok(Math.abs(diversityMultiplier(buyers) - diversityMultiplierPpm(buyers) / 1e6) < 1e-6, `${buyers} buyers`);
      // Fees of 1,000 USDC in equal parts, against the share that the estimator credits.
      const each = 10_000_000_000n / BigInt(buyers);
      const credited = Number(creditPairFees(Array.from({ length: buyers }, () => each))) / Number(each * BigInt(buyers));
      assert.ok(Math.abs(credited - Math.min(1, buyers * 0.15)) < 1e-6, `${buyers} buyers`);
    }
  });

  test("compares with the directory at the same mix", async () => {
    const items = await listings({ pricing_nusd: price(80, 240) }, { pricing_nusd: price(80, 450) });
    assert.equal(averagePrice(items, 75)?.toFixed(5), "0.14625");
    assert.equal(averagePrice([], 75), null);
  });

  test("has the presets from the page", () => {
    assert.deepEqual(GPU_PRESETS.map(({ name }) => name), ["RTX 4090 24GB", "L4 24GB", "A100 80GB", "H100 80GB TEE"]);
  });
});

describe("the fleet", () => {
  test("adds up verified listings and only counts a TEE that links an attestation", async () => {
    const items = await listings(
      { hardware_hint: { gpu: "NVIDIA H100 TEE", vram_gb: 80 } },
      { verification_tier: "tee_e2ee", tee_attestation_url: "https://example.com/report" },
    );
    assert.deepEqual(items.map(hasTeeLink), [false, true]);
    const stats = fleetStats(items);
    assert.deepEqual([stats.sellers, stats.models, stats.listings, stats.encrypted, stats.linked, stats.medianSpeed], [2, 1, 2, 2, 1, 55.5]);
    assert.deepEqual([fleetStats([]).medianSpeed, fleetStats([]).medianTtft], [null, null]);
  });

  test("finds medians and round axis steps", () => {
    assert.deepEqual([median([]), median([3]), median([9, 1, 5]), median([1, 4])], [null, 3, 5, 2.5]);
    assert.deepEqual(axisTicks(136.2), [0, 50, 100, 150]);
    assert.deepEqual(axisTicks(450), [0, 200, 400, 600]);
    assert.deepEqual(axisTicks(0), [0, 1]);
    for (const highest of [0.003, 1, 7, 55.5, 99, 100, 101, 12_345]) {
      const ticks = axisTicks(highest);
      assert.ok(ticks.at(-1)! >= highest && ticks.length >= 3 && ticks.length <= 5, `${highest}: ${ticks}`);
    }
  });
});

describe("reasons of the points service", () => {
  const excluded: Record<ExclusionReason, true> = {
    micro_channel_spam: true, circular_wash_loop: true, direct_transfer_link: true, common_funder_link: true,
    transfer_history_too_busy: true, unreadable_transfer_history: true,
  };
  const forfeited: Record<ForfeitReason, true> = { circular_wash_loop: true, fingerprint_failed: true, quality_below_minimum: true };

  test("each have words of their own", () => {
    const generic = explainReason("some_new_rule");
    assert.equal(generic.label, "Some new rule");
    for (const code of Object.keys({ ...excluded, ...forfeited })) {
      const { label, detail } = explainReason(code);
      assert.ok(!label.includes("_") && label !== explainReason(`x_${code}`).label && detail !== generic.detail, code);
    }
    assert.equal(explainReason("micro_channel_spam").label, "Below the minimum");
    assert.equal(explainReason("constructor").label, "Constructor");
    assert.equal(explainReason("").label, "Other rule");
  });

  test("are counted once per rule", () => {
    const flag = { role: "seller", reason: "micro_channel_spam", effect: "excluded", channels: 4 };
    assert.deepEqual(groupFlags([flag, { ...flag, channels: 3 }, { ...flag, role: "buyer" }]), [
      { ...flag, channels: 7 },
      { ...flag, role: "buyer" },
    ]);
  });

  test("a forfeit has no number of channels, and is never put as zero of them", () => {
    const forfeit = { role: "seller", reason: "quality_below_minimum", effect: "forfeited", channels: null };
    const excluded = { role: "seller", reason: "micro_channel_spam", effect: "excluded", channels: 1 };
    assert.deepEqual(groupFlags([forfeit, forfeit, excluded]), [forfeit, excluded]);
    assert.equal(describeEffect(forfeit), "No points this week");
    assert.equal(describeEffect(excluded), "1 channel not counted");
    assert.equal(describeEffect({ effect: "excluded", channels: null }), "Entire week excluded");
    assert.match(explainReason("some_new_rule", "forfeited").detail, /lost this week’s points/);
  });
});

describe("the command palette's search", () => {
  test("wants every word, and prefers the start of one", () => {
    assert.equal(fuzzyScore("", "anything"), 0);
    assert.ok(fuzzyScore("vault", "Open Vault & Wallet")! > fuzzyScore("ault", "Open Vault & Wallet")!);
    assert.ok(fuzzyScore("obsv", "Models Observatory") !== null);
    assert.ok(fuzzyScore("h100 qwen", "qwen/qwen4 H100 TEE") !== null);
    assert.equal(fuzzyScore("vault models", "Open Vault & Wallet"), null);
    assert.equal(fuzzyScore("zz", "Open Vault & Wallet"), null);
  });
});

describe("times", () => {
  test("are short", () => {
    assert.deepEqual([seconds(3_240), seconds(-5)], ["3.2s", "0.0s"]);
    assert.deepEqual([duration(172_080), duration(11_520), duration(61), duration(0)], ["1d 23h", "3h 12m", "2m", "0m"]);
  });
});

describe("commands to paste", () => {
  test("use one port, scoped files, matching SDK limits and an encrypted local proxy", () => {
    const { BUILD_CLI, commandsFor, sdkSnippet, START_PROXY } = commands;
    assert.match(BUILD_CLI, /node cli\/scripts\/installer\.mjs from-source "\$HOME\/starcast-/);
    assert.doesNotMatch([BUILD_CLI, commands.ACTIVATE_CLI, commands.UNINSTALL].join(" "), /--global|sudo/);
    assert.match(START_PROXY, /--profile \.\/starcast-selection.json --port 8787 --require-e2ee --evidence encrypted/);
    for (const client of ["openai", "anthropic", "claude-code", "codex", "cursor", "curl"] as const) {
      const commands = commandsFor(client);
      for (const command of Object.values(commands)) {
        assert.ok(command.includes("--client " + client) && command.includes("--port 8787"), command);
        assert.doesNotMatch(command, /--approve|--send|npx|Bearer/);
      }
      assert.match(commands.setup, /--key-file \.\/agent.key/);
      if (client !== "openai" && client !== "anthropic") continue;
      for (const language of ["TypeScript", "Python"] as const) {
        const snippet = sdkSnippet(client, language, "a/b", 65);
        assert.ok(snippet.includes("a/b") && snippet.includes("http://127.0.0.1:8787"), snippet);
        assert.ok(snippet.includes("agent.key") && snippet.includes("65"));
        assert.doesNotMatch(snippet, /"local"|process\.env/);
        assert.throws(() => sdkSnippet(client, language, "a/b' + code", 65), /Invalid profile/);
      }
    }
  });

  test("never contain a model name that could break out of its quotes", async () => {
    for (const bad of ["'", '"', "`", "$", "\\", ";", "&", "|", "<", "(", " ", "\n"]) {
      const net = new FakeTestnet();
      net.addSeller();
      const client = new DirectoryClient(config, async (url, init) => {
        const response = await net.fetch(url, init);
        if (!url.endsWith("/v1/offerings")) return response;
        const body = (await response.json()) as { offerings: { manifest: { offerings: { service_id: string }[] } }[] };
        body.offerings[0]!.manifest.offerings[0]!.service_id = `a${bad}b`;
        return Response.json(body);
      });
      const { offerings, rejected } = await client.getOfferings();
      assert.equal(offerings.length, 0);
      assert.match(rejected[0]!.message, /service_id has characters that are not allowed/);
    }
  });
});
