#!/usr/bin/env node
/**
 * Puts the swarm's contract and the one with the dares on a network, and prints the settings that the web
 * app needs.
 *
 *     node scripts/swarm_network.mjs local     a Stellar network of its own in Docker, for tests
 *     node scripts/swarm_network.mjs testnet   the public test network, paid in Circle's test USDC
 *     node scripts/swarm_network.mjs stop      removes the local network again
 *
 * A local network that is there already goes on, and only gets other contracts. With `dares` behind the name
 * of the network, the contracts stay as they are, and only the dares are put up once more.
 *
 * The settings go into `target/swarm-<network>.json`, and those of the public test network also into
 * `web/src/swarm/network.json`, where the web app finds them. It takes others from the environment:
 *
 *     VITE_SWARM_NETWORK="$(cat target/swarm-local.json)" npm --prefix web run dev
 *
 * The dares are in `scripts/swarm_dares.json`. The account that puts them up is in
 * `target/swarm-<network>.maker`. It holds test money only, but whoever has this file can take back dares.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadStellarSdk } from "../web/src/lib/stellarSdk.ts";
import { Chain } from "../web/src/swarm/chain/chain.ts";
import { Dares } from "../web/src/swarm/chain/dares.ts";
import { Sender } from "../web/src/swarm/chain/sender.ts";
import { isProblem, makeDare } from "../web/src/swarm/dares/rules.ts";
import { MODELS } from "../web/src/swarm/models/catalog.ts";
import { loadTokenizer } from "../web/src/swarm/models/tokenizer.ts";

const ROOT = join(import.meta.dirname, "..");
const TARGET = process.env.CARGO_TARGET_DIR ?? join(ROOT, "target");
/** Where the built contracts are. */
const BUILT = process.env.SWARM_WASM ?? join(TARGET, "wasm32v1-none/release");
const DARES = process.env.SWARM_DARES ?? join(ROOT, "scripts/swarm_dares.json");
/** What the web app uses if nobody says otherwise. With `SWARM_REHEARSAL` set, it stays as it is. */
const PUBLISHED = join(ROOT, "web/src/swarm/network.json");
const CONTAINER = "starcast-swarm-local";
const PORT = process.env.SWARM_PORT ?? "8010";
/** Units of 0.0000001 USDC. */
const USDC = 10_000_000n;

const NETWORKS = {
  local: {
    rpc: `http://127.0.0.1:${PORT}/rpc`,
    passphrase: "Standalone Network ; February 2017",
    friendbot: `http://127.0.0.1:${PORT}/friendbot`,
    explorer: null,
    // A ledger takes a second here, but a slow device needs as long as anywhere to show its work.
    window: 120,
    turn: 40,
  },
  testnet: {
    rpc: "https://soroban-testnet.stellar.org",
    passphrase: "Test SDF Network ; September 2015",
    friendbot: "https://friendbot.stellar.org",
    explorer: "https://stellar.expert/explorer/testnet/tx/",
    asset: { code: "USDC", issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" },
    // A ledger takes about five seconds, so an answer is final after ten minutes. With real money, everybody
    // should have an hour to look at it.
    window: 120,
    turn: 24,
  },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const docker = (...args) => execFileSync("docker", args, { stdio: ["ignore", "ignore", "pipe"] });

const [name, only] = process.argv.slice(2);
if (name === "stop") {
  docker("rm", "--force", CONTAINER);
  process.exit();
}
const network = NETWORKS[name];
if (!network) throw new Error("Say which network: local or testnet.");
const { rpc, passphrase, friendbot, explorer, window, turn } = network;

const sdk = await loadStellarSdk();
const { Asset, Operation, nativeToScVal } = sdk;
const server = new sdk.rpc.Server(rpc, { allowHttp: name === "local" });
const desk = { sdk, server, passphrase, now: () => Date.now() / 1000, sleep };

const isUp = async () => (await server.getHealth()).status === "healthy";
if (name === "local" && !(await isUp().catch(() => false))) {
  docker("rm", "--force", CONTAINER);
  docker(
    ...["run", "--detach", "--name", CONTAINER, "--publish", `127.0.0.1:${PORT}:8000`, "--memory", "3g"],
    ...["stellar/quickstart:latest", "--local", "--limits", "testnet", "--enable", "rpc"],
  );
  await until("The network is up", isUp);
}

mkdirSync(join(ROOT, "target"), { recursive: true });
const settingsFile = join(ROOT, "target", `swarm-${name}.json`);
const makerFile = join(ROOT, "target", `swarm-${name}.maker`);

async function until(what, isTrue) {
  for (let tries = 0; tries < 120; tries++) {
    if (await isTrue().catch(() => false)) return console.error(what);
    await sleep(1_000);
  }
  throw new Error(`Never: ${what}`);
}

/** A new account with test XLM. */
async function account() {
  const sender = new Sender(desk, randomBytes(32));
  await until(`Account ${sender.address}`, async () => {
    if ((await sender.holds(Asset.native()).catch(() => ({ exists: false }))).exists) return true;
    await fetch(`${friendbot}?addr=${sender.address}`);
    return (await sender.holds(Asset.native())).exists;
  });
  return sender;
}

/** Puts a contract on the network, and returns its address. */
async function create(deployer, name, ...constructorArgs) {
  const wasm = readFileSync(join(BUILT, `${name}.wasm`));
  await deployer.send(Operation.uploadContractWasm({ wasm }));
  const { value, hash } = await deployer.send(
    Operation.createCustomContract({
      address: new sdk.Address(deployer.address),
      wasmHash: sdk.hash(wasm),
      salt: randomBytes(32),
      constructorArgs,
    }),
  );
  console.error(`${name} is ${value}, created in transaction ${hash}`);
  return value;
}

async function deploy() {
  const deployer = await account();
  let { asset } = network;
  if (!asset) {
    // A local USDC, and somebody who sells as much of it as anybody wants for as many XLM.
    asset = { code: "USDC", issuer: deployer.address };
    const usdc = new Asset(asset.code, asset.issuer);
    const [selling, buying] = [usdc, Asset.native()];
    await deployer.send(Operation.manageSellOffer({ selling, buying, amount: "1000000", price: "1" }));
    await deployer.send(Operation.createStellarAssetContract({ asset: usdc }));
  }
  const address = (one) => new sdk.Address(one).toScVal();
  const contract = await create(
    deployer,
    "starcast_swarm",
    address(new Asset(asset.code, asset.issuer).contractId(passphrase)),
    nativeToScVal(window, { type: "u32" }),
    nativeToScVal(turn, { type: "u32" }),
    nativeToScVal(USDC, { type: "i128" }),
  );
  const dares = await create(deployer, "starcast_dares", address(contract));
  return { rpc, passphrase, friendbot, contract, dares, asset, explorer };
}

/** The secret of the account that puts up dares. It is made on the first run. */
function makerSeed() {
  if (!existsSync(makerFile)) writeFileSync(makerFile, randomBytes(32).toString("hex"), { mode: 0o600 });
  return Buffer.from(readFileSync(makerFile, "utf8"), "hex");
}

/**
 * Puts up all dares of the list, one after the other, because people see them in the order of their numbers.
 * Of a dare with `copies`, there is another one when somebody has won it. That is only good for easy ones,
 * because everybody can read what the first winner wrote. They stand next to each other. Returns the
 * settings with what the page has to know about them.
 */
async function putUp(settings) {
  const list = JSON.parse(readFileSync(DARES, "utf8"));
  const chain = await Chain.open(settings, { owner: makerSeed(), courier: randomBytes(32), sleep });
  const dares = await Dares.open(chain);
  const units = (prize) => BigInt(Math.round(prize * Number(USDC)));
  await chain.stock(list.reduce((sum, { prize, copies = 1 }) => sum + BigInt(copies) * units(prize), 0n));
  const unsolved = [...(settings.unsolved ?? [])];
  for (const { model: name, prize, copies = 1, isUnsolved, ...wish } of list) {
    const model = MODELS.find((known) => known.name === name);
    const dare = makeDare({ model, tokenizer: await loadTokenizer(model) }, wish);
    if (isProblem(dare)) throw new Error(`"${wish.goal}" cannot be put up: ${dare.problem}`);
    for (let n = 0; n < copies; n++) {
      const { value } = await dares.open(dare.rules, Buffer.from(model.id, "hex"), units(prize));
      console.error(`Dare ${value}: ${name} has to say "${wish.goal}" for ${prize} USDC`);
      if (isUnsolved) unsolved.push(Number(value));
    }
  }
  chain.close();
  return { ...settings, makers: [...new Set([...(settings.makers ?? []), chain.address])], unsolved };
}

const settings = only === "dares" ? JSON.parse(readFileSync(settingsFile, "utf8")) : await deploy();
function keep(all) {
  writeFileSync(settingsFile, JSON.stringify(all));
  if (name === "testnet" && !process.env.SWARM_REHEARSAL) writeFileSync(PUBLISHED, `${JSON.stringify(all, null, 2)}\n`);
}
keep(settings);
keep(await putUp(settings));
console.log(readFileSync(settingsFile, "utf8"));
