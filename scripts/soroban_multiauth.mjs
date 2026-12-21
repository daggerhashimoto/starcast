#!/usr/bin/env node
/**
 * Multi-party Soroban invocation helper for live Stellar Testnet E2E scripts.
 *
 * Signs distinct buyer + provider Soroban auth entries (`cooperative_close`,
 * `cooperative_lease_settle`) via `@stellar/stellar-sdk` v14 `authorizeEntry`
 * + re-simulation, reading keys from `<state-dir>/secrets.json` & `provider_secret.txt`
 * (never from CLI argv).
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_PKG = path.resolve(HERE, "../cli/package.json");
const require = createRequire(CLI_PKG);

const {
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  scValToNative,
  xdr,
} = require("@stellar/stellar-sdk");
const { Server, Api, assembleTransaction } = require("@stellar/stellar-sdk/rpc");

function parseStateDir(argv) {
  const idx = argv.indexOf("--state-dir");
  if (idx >= 0 && argv[idx + 1]) return path.resolve(argv[idx + 1]);
  if (process.env.STARCAST_E2E_STATE_DIR) return path.resolve(process.env.STARCAST_E2E_STATE_DIR);
  return path.join(process.env.HOME || "", ".starcast", "live-e2e");
}

function encodeArg(arg) {
  switch (arg.type) {
    case "address":
      return new Address(arg.value).toScVal();
    case "u32":
      return nativeToScVal(Number(arg.value), { type: "u32" });
    case "u64":
      return nativeToScVal(BigInt(arg.value), { type: "u64" });
    case "i128":
      return nativeToScVal(BigInt(arg.value), { type: "i128" });
    case "bytes":
    case "bytes32":
    case "bytes64":
      return nativeToScVal(Buffer.from(arg.value, "hex"), { type: "bytes" });
    case "bool":
      return nativeToScVal(Boolean(arg.value), { type: "bool" });
    case "enum_u32":
      return xdr.ScVal.scvU32(Number(arg.value));
    default:
      throw new Error(`Unsupported Soroban arg type: ${arg.type}`);
  }
}

function serialize(val) {
  if (typeof val === "bigint") return val.toString();
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) return Buffer.from(val).toString("hex");
  if (Array.isArray(val)) return val.map(serialize);
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = serialize(v);
    return out;
  }
  return val;
}

async function main() {
  const stateDir = parseStateDir(process.argv.slice(2));
  const dep = JSON.parse(fs.readFileSync(path.join(stateDir, "deployment.json"), "utf8"));
  const sec = JSON.parse(fs.readFileSync(path.join(stateDir, "secrets.json"), "utf8"));
  const providerSecret = fs.readFileSync(path.join(stateDir, "provider_secret.txt"), "utf8").trim();

  const SIGNERS = {
    buyer: Keypair.fromSecret(sec.buyer.secret),
    provider: Keypair.fromSecret(providerSecret),
    tier_b: Keypair.fromSecret(sec.tier_b.secret),
  };

  const req = JSON.parse(fs.readFileSync(0, "utf8"));
  const server = new Server(dep.rpc_url);
  const sourceKey = SIGNERS[req.source || "buyer"];
  const coSigners = (req.signers || ["buyer", "provider"]).map((k) => SIGNERS[k]);
  const signerByPub = new Map(coSigners.map((kp) => [kp.publicKey(), kp]));
  const passphrase = dep.network_passphrase || Networks.TESTNET;

  const account = await server.getAccount(sourceKey.publicKey());
  const contract = new Contract(req.contract_id);
  const scArgs = (req.args || []).map(encodeArg);

  const built = new TransactionBuilder(account, { fee: "100000", networkPassphrase: passphrase })
    .addOperation(contract.call(req.method, ...scArgs))
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(built);
  if (Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed for ${req.method}: ${sim.error}`);
  }
  if (req.readonly) {
    const rv = sim.result?.retval ? serialize(scValToNative(sim.result.retval)) : null;
    process.stdout.write(JSON.stringify({ ok: true, readonly: true, result: rv }) + "\n");
    return;
  }

  let latestSim = sim;
  let txToAssemble = built;
  const authEntries = sim.result?.auth || [];
  let signedAny = false;
  const signedAuth = [];
  for (const entry of authEntries) {
    const creds = typeof entry.credentials === "function" ? entry.credentials() : entry.credentials;
    let scAddr = null;
    if (creds?.type === "sorobanCredentialsAddress") {
      scAddr = creds.address.address;
    } else if (creds?.type === "sorobanCredentialsAddressV2") {
      scAddr = creds.addressV2.address;
    } else if (creds?.switch?.().name === "sorobanCredentialsAddress") {
      scAddr = creds.address().address();
    }
    if (scAddr) {
      const addr = Address.fromScAddress(scAddr).toString();
      const kp = signerByPub.get(addr);
      if (kp && addr !== sourceKey.publicKey()) {
        const authed = await authorizeEntry(entry, kp, sim.latestLedger + 100, passphrase);
        signedAuth.push(authed);
        signedAny = true;
        continue;
      }
    }
    signedAuth.push(entry);
  }

  if (signedAny) {
    const freshAccount = await server.getAccount(sourceKey.publicKey());
    const invokeOp = built.operations[0];
    txToAssemble = new TransactionBuilder(freshAccount, { fee: "100000", networkPassphrase: passphrase })
      .addOperation(Operation.invokeHostFunction({ source: invokeOp.source, func: invokeOp.func, auth: signedAuth }))
      .setTimeout(60)
      .build();
    latestSim = await server.simulateTransaction(txToAssemble);
    if (Api.isSimulationError(latestSim)) {
      throw new Error(`Re-simulation failed for ${req.method}: ${latestSim.error}`);
    }
  }

  const assembled = assembleTransaction(txToAssemble, latestSim).build();
  assembled.sign(sourceKey);

  const sendRes = await server.sendTransaction(assembled);
  if (sendRes.status === "ERROR") {
    throw new Error(`sendTransaction ERROR for ${req.method}: ${JSON.stringify(sendRes)}`);
  }

  const hash = sendRes.hash;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const txRes = await server.getTransaction(hash);
    if (txRes.status === "SUCCESS") {
      const rv = txRes.returnValue ? serialize(scValToNative(txRes.returnValue)) : null;
      process.stdout.write(JSON.stringify({ ok: true, hash, ledger: txRes.ledger, result: rv }) + "\n");
      return;
    }
    if (txRes.status === "FAILED") {
      throw new Error(`Transaction FAILED (${hash}) for ${req.method}: ${JSON.stringify(txRes)}`);
    }
  }
  throw new Error(`Timed out waiting for transaction ${hash}`);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
