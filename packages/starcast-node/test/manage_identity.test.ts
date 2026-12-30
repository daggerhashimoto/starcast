/** The seller's config/key directory may move. The same identity must still see its original obligations. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { manage } from "../src/manage.js";
import { TESTNET, buildNodeConfig, sellerHome } from "../src/sell.js";

test("seller management pins commands to reviewed defaults across config roots and key changes", async t => {
  const root = await mkdtemp(join(tmpdir(), "seller-home-"));
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  });
  const settings = buildNodeConfig({
    network: TESTNET, backend: "ollama", baseUrl: "http://127.0.0.1:1/v1", model: "example",
    priceIn: 80, priceOut: 240, contextLength: 4096,
  });
  const key = Keypair.random();
  const seller = key.publicKey();
  const secret = key.secret();
  const config = { ...settings, onboarding: { seller_address: seller } };
  const env = { STARCAST_STATE_DIR: join(root, "first") };
  for (const name of ["first", "second"]) {
    const home = join(root, name, "node");
    await mkdir(home, { mode: 0o700, recursive: true });
    await writeFile(join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
    await writeFile(join(home, "seller.secret"), secret + "\n", { mode: 0o600 });
  }
  assert.equal(sellerHome(env), join(root, "first", "node"));
  assert.equal(sellerHome({ STARCAST_STATE_DIR: "  " }), join(root, ".starcast", "node"));
  const run = async (...args: string[]) => {
    const lines: string[] = [];
    await manage(args, env, value => lines.push(value));
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.includes(secret) || lines[0]!.includes(root), false);
    const report = JSON.parse(lines[0]!);
    assert.equal(report.seller, seller);
    assert.equal(report.network, TESTNET.chain);
    assert.equal(report.contract, TESTNET.channelsContract);
    return report;
  };
  const target = ["--seller-address", seller, "--chain", TESTNET.chain, "--channels-contract", TESTNET.channelsContract];
  assert.equal((await run("initialize")).initialized, false);
  await assert.rejects(run("initialize", "--upgrade", "--apply"), /legacy seller marker/);
  assert.equal((await run("initialize", ...target, "--apply")).applied, true);
  assert.equal((await run("initialize", ...target, "--apply")).applied, false);
  await assert.rejects(run("initialize", "--upgrade", "--apply"), /legacy seller marker/);
  const marker = join(root, ".starcast", "node", TESTNET.channelsContract, seller, "seller-state.json");
  await writeFile(marker, JSON.stringify({
    version: 1, seller, network: TESTNET.chain, contract: TESTNET.channelsContract, last_directory_issue: 91,
  }), { mode: 0o600 });
  assert.match((await run("initialize")).message, /initialize --upgrade --apply/);
  await assert.rejects(run("initialize", "--apply"), /--upgrade/);
  const upgraded = await run("initialize", "--upgrade", ...target, "--apply");
  assert.equal(upgraded.version, 2);
  assert.equal(upgraded.lastIssue, 91);
  assert.equal((await run("initialize")).version, 2);
  assert.equal((await run("retire")).applied, false);
  assert.equal((await run("recover")).applied, false);
  assert.equal((await run("price", "--service", "example", "--price-in", "100", "--price-out", "300")).applied, false);
  assert.equal((await run("earnings")).coverage, "local_channels");
  const otherKey = Keypair.random();
  await assert.rejects(run("retire", "--seller-address", otherKey.publicKey(), "--apply"), /seller address/);
  await assert.rejects(run("retire", ...target, "--seller-address=" + seller, "--apply"), /only once/);
  await assert.rejects(run("retire", "--channels-contract", TESTNET.depositsContract, "--apply"), /channels contract/);
  await assert.rejects(run("retire", "--chain", "stellar-mainnet", "--apply"), /chain/);
  await assert.rejects(run("retire", "--chain", "", "--apply"), /chain|argument/);
  await assert.rejects(run("retire", "--upgrade", "--apply"), /operation/);
  const before = await run("status");
  assert.equal(before.desired.revision, 0);
  assert.equal(before.desired.mode, "accepting");
  const reprice = ["price", "--service", "example", "--price-in", "100", "--price-out", "300", ...target, "--if-revision", "0"];
  assert.equal((await run(...reprice)).applied, false);
  await assert.rejects(run(...reprice, "--if-revision=1", "--apply"), /only once/);
  await assert.rejects(run("recover", "--if-revision", "0"), /operation/);
  assert.equal((await run("pause", ...target, "--if-revision", "0", "--apply")).requested.mode, "paused");
  await assert.rejects(run(...reprice, "--apply"), /instructions changed/);
  await assert.rejects(run("retire", ...target, "--if-revision", "0", "--apply"), /instructions changed/);
  assert.deepEqual((await run("status")).desired.prices, {});

  env.STARCAST_STATE_DIR = join(root, "second");
  assert.equal((await run("initialize")).initialized, true);
  assert.equal((await run("status", ...target)).desired.mode, "paused");
  assert.equal((await run("resume", ...target, "--if-revision", "1", "--apply")).requested.revision, 2);
  await writeFile(join(sellerHome(env), "seller.secret"), otherKey.secret(), { mode: 0o600 });
  await assert.rejects(run("retire", "--apply"), /reviewed seller address/);
  env.STARCAST_STATE_DIR = join(root, "first");
  assert.equal((await run("status")).desired.mode, "accepting");
});
