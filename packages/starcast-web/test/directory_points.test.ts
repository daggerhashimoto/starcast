/** The directory and Points clients, and amounts. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, describe, test } from "node:test";
import { formatStroops, nanodollarsToNumber, parseAmount, stroopsToNumber } from "../src/lib/amounts.js";
import { DirectoryClient } from "../src/lib/directory.js";
import { HttpError } from "../src/lib/http.js";
import { NetworkError } from "../src/lib/errors.js";
import { PointsClient } from "../src/lib/points.js";
import { FakeTestnet, TOP_BUYER, TOP_SELLER, config } from "./testnet.js";

let net: FakeTestnet;
let directory: DirectoryClient;
let points: PointsClient;

beforeEach(() => {
  net = new FakeTestnet();
  directory = new DirectoryClient(config, net.fetch);
  points = new PointsClient(config, net.fetch);
});

/** Lets a test change what the directory says. */
function tamper(change: (listing: { seller_id: string; offering: Record<string, unknown>; manifest: Record<string, unknown> }[]) => void) {
  return new DirectoryClient(config, async (url, init) => {
    const response = await net.fetch(url, init);
    if (!url.endsWith("/v1/offerings")) return response;
    const body = (await response.json()) as { offerings: Parameters<typeof change>[0] };
    change(body.offerings);
    return new Response(JSON.stringify(body));
  });
}

describe("offerings", () => {
  test("come from manifests that were checked here", async () => {
    const seller = net.addSeller();
    const plain = net.addSeller({ encrypts: false });
    const { offerings, rejected } = await directory.getOfferings();
    assert.deepEqual(rejected, []);
    assert.equal(offerings.length, 2);
    const [first, second] = offerings;
    assert.equal(first!.id, `${seller.signer.publicKeyHex}/Qwen/Qwen3-8B`);
    assert.equal(first!.sellerAddress, seller.signer.stellarAddress);
    assert.equal(first!.supportsE2ee, true);
    assert.equal(first!.isReachable, true);
    assert.equal(first!.qualityScore, 0.9);
    assert.equal(second!.sellerPk, plain.signer.publicKeyHex);
    assert.equal(second!.supportsE2ee, false);
  });

  test("a price that only the directory names does not count", async () => {
    net.addSeller();
    const lying = tamper(([entry]) => {
      entry!.offering.pricing_nusd = { input: 0, cache_read: 0, cache_write: 0, output: 0, long_context_threshold: 0 };
    });
    const { offerings } = await lying.getOfferings();
    assert.equal(offerings[0]!.offering.pricing_nusd.output, 240);
  });

  test("a changed manifest, and one of somebody else, take only that seller out", async () => {
    const good = net.addSeller();
    const changed = net.addSeller();
    const swapped = net.addSeller();
    const lying = tamper((listing) => {
      listing[1]!.manifest.ttl_sec = 299;
      listing[2]!.manifest = structuredClone(listing[0]!.manifest);
    });
    const { offerings, rejected } = await lying.getOfferings();
    assert.deepEqual(offerings.map((o) => o.sellerPk), [good.signer.publicKeyHex]);
    assert.deepEqual(
      rejected.map((r) => r.sellerPk),
      [changed.signer.publicKeyHex, swapped.signer.publicKeyHex],
    );
  });

  test("a manifest whose key was swapped is refused", async () => {
    net.addSeller();
    const lying = tamper(([entry]) => {
      entry!.manifest.encryption_x25519_pk = "09".padEnd(64, "0");
    });
    assert.equal((await lying.getOfferings()).offerings.length, 0);
  });

  test("a real reply of the live directory", async () => {
    const manifest = JSON.parse(readFileSync(new URL("../../../testdata/live_manifest.json", import.meta.url), "utf8")) as {
      seller_ed25519_pk: string;
      issued_at_unix: number;
      offerings: unknown[];
    };
    const body = {
      generated_at_unix: manifest.issued_at_unix + 5,
      offerings: [
        {
          seller_id: manifest.seller_ed25519_pk,
          offering: manifest.offerings[0],
          quality_score: 1,
          ttft_ms: null,
          tokens_per_sec: null,
          last_probe_at_unix: null,
          manifest,
        },
      ],
    };
    const at = (offsetSec: number) =>
      new DirectoryClient(
        config,
        async () => new Response(JSON.stringify(body)),
        () => (manifest.issued_at_unix + offsetSec) * 1000,
      );
    assert.equal((await at(5).getOfferings()).offerings.length, 1);
    const late = await at(100_000).getOfferings();
    assert.equal(late.offerings.length, 0);
    assert.equal(late.rejected[0]!.reason, "expired");
  });

  test("telemetry and health", async () => {
    const seller = net.addSeller();
    const [telemetry] = await directory.getTelemetry();
    assert.equal(telemetry!.id, `${seller.signer.publicKeyHex}/Qwen/Qwen3-8B`);
    assert.equal(telemetry!.passRate, 0.9);
    const health = await directory.getHealth();
    assert.equal(health.hasTestnetFaucet, true);
    assert.equal(health.sellersOnline, 1);
    net.faucet = "missing";
    assert.equal((await directory.getHealth()).hasTestnetFaucet, false);
  });

  test("what the faucet says", async () => {
    const address = net.addSeller().signer.stellarAddress;
    assert.equal((await directory.requestTestnetUsdc(address)).status, "unavailable");
    net.fund(address, 0n);
    assert.deepEqual(await directory.requestTestnetUsdc(address), { status: "sent", txHash: "ab".repeat(32) });
    for (const [faucet, status] of [
      ["already_funded", "already_funded"],
      ["unconfirmed", "pending"],
      ["limited", "unavailable"],
      ["missing", "unavailable"],
    ] as const) {
      net.faucet = faucet;
      assert.equal((await directory.requestTestnetUsdc(address)).status, status);
    }
  });

  test("a server that is down, and one that answers nonsense", async () => {
    net.trouble = () => "offline";
    await assert.rejects(directory.getOfferings(), NetworkError);
    net.trouble = () => new Response("<html>", { status: 502 });
    await assert.rejects(directory.getOfferings(), HttpError);
    net.trouble = () => new Response("[]");
    await assert.rejects(directory.getOfferings(), { name: "ValidationError" });
  });
});

describe("points", () => {
  test("health, epochs and both leaderboards", async () => {
    assert.equal((await points.getHealth()).ok, true);
    const epochs = await points.getEpochs();
    assert.deepEqual(epochs.map((e) => [e.epochId, e.status, e.sellerPoints, e.channels, e.buyers, e.sellers]), [
      ["2026-W52", "active", 120, 24, 4, 2],
      ["2026-W51", "finalized", null, null, null, null],
    ]);
    const sellers = await points.getLeaderboard("2026-W52", "seller");
    assert.deepEqual(sellers.entries, [
      { rank: 1, address: TOP_SELLER, points: 120, channels: 7, distinctCounterparties: 3, forfeited: false },
    ]);
    const buyers = await points.getLeaderboard("2026-W51", "buyer");
    assert.equal(buyers.entries[0]!.address, TOP_BUYER);
    assert.equal(buyers.entries[0]!.distinctCounterparties, 2);
  });

  test("a leaderboard cannot be shown under another week or role", async () => {
    for (const [id, role] of [["2026-W51", "buyer"], ["2026-W52", "seller"]]) {
      net.trouble = () => Response.json({ epoch_id: id, role, status: "active", total: 0, entries: [] });
      await assert.rejects(points.getLeaderboard("2026-W52", "buyer"), /selected week or role/);
    }
  });

  test("one account", async () => {
    const account = await points.getAccount(TOP_SELLER);
    assert.equal(account.sellerPoints, 80);
    assert.equal(account.provisionalSellerPoints, 120);
    assert.deepEqual(account.epochs, [
      {
        epochId: "2026-W52",
        status: "active",
        sellerPoints: 120,
        buyerPoints: 0,
        flags: [{ role: "seller", reason: "micro_channel_spam", effect: "excluded", channels: 4 }],
      },
    ]);
  });

  test("a forfeited seller, whose flag counts no channels", async () => {
    const flag = { role: "seller", reason: "fingerprint_failed", effect: "forfeited", counterparty: null, channels: null as unknown };
    const { fetch } = net;
    const forfeited = new PointsClient(config, async (url, init) => {
      const body = (await (await fetch(url, init)).json()) as { epochs: { flags: object[] }[] };
      body.epochs[0]!.flags.unshift(flag);
      return Response.json(body);
    });
    const { epochs } = await forfeited.getAccount(TOP_SELLER);
    assert.deepEqual(epochs[0]!.flags, [
      { role: "seller", reason: "fingerprint_failed", effect: "forfeited", channels: null },
      { role: "seller", reason: "micro_channel_spam", effect: "excluded", channels: 4 },
    ]);
    for (const channels of [undefined, "4", -1, 1.5]) {
      flag.channels = channels;
      await assert.rejects(forfeited.getAccount(TOP_SELLER), /flag\.channels/);
    }
  });

  test("what a user types never becomes part of the path", async () => {
    await assert.rejects(points.getAccount("../epochs"), /Stellar address starting with G/);
    await assert.rejects(points.getLeaderboard("2026-W52/../../health", "seller"), /Enter a week in the format/);
  });
});

describe("amounts", () => {
  test("text to stroops and back, exactly", () => {
    assert.equal(parseAmount("0.0000001"), 1n);
    assert.equal(parseAmount(" 12.5 "), 125_000_000n);
    assert.equal(parseAmount(0.1 + 0.2), 3_000_000n);
    assert.equal(formatStroops(125_000_000n), "12.5");
    assert.equal(formatStroops(-1n), "-0.0000001");
    assert.equal(formatStroops(0n), "0");
    assert.equal(stroopsToNumber(2_000_000n), 0.2);
    assert.equal(nanodollarsToNumber(1_120n), 0.00000112);
  });
});
