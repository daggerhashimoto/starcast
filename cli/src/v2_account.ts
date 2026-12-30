/** What `starcast init` and `starcast sell` share: key files, a Testnet account, and questions. */

import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline/promises";
import { Account, Keypair, StrKey } from "@stellar/stellar-sdk";
import { type NetworkConfig, usdcToUnits } from "./shared/config.js";
import { resolveStateRootDir } from "./shared/state.js";
import { shellQuote } from "./shared/safe_text.js";
import { buildPaymentSetupTx, fundWithFriendbot, paymentAsset } from "./shared/stellar.js";
import type { SettlementChain } from "./v2_settlement.js";
import { readArray, readRecord } from "./v2_wire.js";

/** The public Testnet market. Mainnet has no contracts yet, so it has no defaults either. */
export const V2_TESTNET = {
  directoryUrl: "https://directory.0ai.run",
  channelsContractId: "CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S",
  depositsContractId: "CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO",
  rpcUrl: "https://soroban-testnet.stellar.org",
} as const;

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

// ---------------------------------------------------------------------------
// Key files
// ---------------------------------------------------------------------------

/** The buyer's key that `starcast init` makes. The v2 commands use it too. */
export function clientKeyPath(chain: SettlementChain = "stellar-testnet"): string {
  return path.join(resolveStateRootDir(), chain === "stellar-testnet" ? "client.key" : "client-mainnet.key");
}

/**
 * The secret key in a private file, or null if there is no such file. Errors never show the content.
 * What is checked is the file that was opened, and not its name, which could stand for another file a
 * moment later.
 */
export function readKeyFile(filePath: string): string | null {
  let file: number;
  try {
    // Without O_NONBLOCK, a pipe would be waited for until somebody writes to it.
    file = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let secret: string;
  try {
    const stat = fs.fstatSync(file);
    if (!stat.isFile()) throw new Error(`${filePath} is not a file`);
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(`${filePath} can be read by other users; run: chmod 600 ${shellQuote(filePath)}`);
    }
    secret = fs.readFileSync(file, "utf8").trim();
  } finally {
    fs.closeSync(file);
  }
  if (!StrKey.isValidEd25519SecretSeed(secret)) {
    throw new Error(`${filePath} does not hold a Stellar secret key (S...)`);
  }
  return secret;
}

/** New folders are private. An existing one is only changed if it is Starcast's own. */
export function makePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const root = resolveStateRootDir();
  const isOurs = dir === root || dir.startsWith(root + path.sep);
  if (isOurs && (fs.statSync(dir).mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

export function loadOrCreateKeyFile(filePath: string): { secret: string; created: boolean } {
  const existing = readKeyFile(filePath);
  if (existing) return { secret: existing, created: false };
  const secret = Keypair.random().secret();
  makePrivateDir(path.dirname(filePath));
  // Fails if another process has just made it, so no key is ever overwritten.
  fs.writeFileSync(filePath, `${secret}\n`, { mode: 0o600, flag: "wx" });
  return { secret, created: true };
}

// ---------------------------------------------------------------------------
// Testnet account
// ---------------------------------------------------------------------------

const HORIZON_TIMEOUT_MS = 30_000;
const DEFAULT_WAIT_MS = 1_500;
const MAX_READS = 10;

export interface TestnetAccountOptions {
  network: NetworkConfig;
  /** Told what was done, such as "added the USDC trustline". */
  log: (step: string) => void;
  /** Wait before the ledger is read again. */
  waitMs?: number;
  /** Publishing a seller also requires transaction fees and an authorized settlement asset. */
  seller?: boolean;
}

interface LedgerAccount {
  sequence: string;
  /** Null without a trustline. */
  usdcUnits: bigint | null;
}

const horizonUrl = () =>
  (process.env.STARCAST_HORIZON_URL?.trim() || "https://horizon-testnet.stellar.org").replace(/\/+$/, "");

async function readAccount(address: string, network: NetworkConfig, seller = false): Promise<LedgerAccount | null> {
  const response = await fetch(`${horizonUrl()}/accounts/${address}`, {
    redirect: "error",
    signal: AbortSignal.timeout(HORIZON_TIMEOUT_MS),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Horizon answered HTTP ${response.status}`);
  const account = readRecord(await response.json(), "account");
  const balances = readArray(account.balances, "balances", 1_000).map((entry) => readRecord(entry, "balance"));
  const line = balances.find((entry) => entry.asset_code === network.assetCode && entry.asset_issuer === network.assetIssuer);
  if (seller) {
    if (account.account_id !== undefined && account.account_id !== address) throw new Error("Horizon returned another settlement account");
    const xlm = balances.find(entry => entry.asset_type === "native")?.balance;
    if (typeof xlm !== "string" || !/^\d+(\.\d{1,7})?$/.test(xlm) || !/[1-9]/.test(xlm)) {
      throw new Error("The seller needs XLM for transaction fees");
    }
    if (line?.is_authorized === false) throw new Error("The seller's USDC trustline is not authorized");
  }
  return { sequence: String(account.sequence), usdcUnits: line ? usdcToUnits(String(line.balance)) : null };
}

async function readUntil(
  address: string,
  { network, waitMs = DEFAULT_WAIT_MS, seller }: TestnetAccountOptions,
  isReady: (account: LedgerAccount | null) => boolean,
): Promise<LedgerAccount | null> {
  for (let attempt = 1; ; attempt += 1) {
    const account = await readAccount(address, network, seller);
    if (isReady(account) || attempt === MAX_READS) return account;
    await new Promise((done) => setTimeout(done, waitMs));
  }
}

/** The account's USDC, read again for a while until some has arrived. */
export async function waitForUsdc(address: string, options: TestnetAccountOptions): Promise<bigint> {
  return (await readUntil(address, options, (account) => (account?.usdcUnits ?? 0n) > 0n))?.usdcUnits ?? 0n;
}

/**
 * Gives a Testnet account XLM from Friendbot and a USDC trustline, each only if it is missing.
 * Returns how much USDC it holds.
 */
export async function prepareTestnetAccount(keypair: Keypair, options: TestnetAccountOptions): Promise<bigint> {
  const { network, log } = options;
  if (network.networkPassphrase !== TESTNET_PASSPHRASE) {
    throw new Error("Accounts are only set up on Stellar Testnet");
  }
  const address = keypair.publicKey();
  const asset = paymentAsset(network);

  let account = await readAccount(address, network, options.seller);
  if (!account) {
    await fundWithFriendbot(address, network.friendbotUrl);
    account = await readUntil(address, options, (found) => found !== null);
    if (!account) throw new Error(`Friendbot paid ${address}, but Horizon does not show the account yet`);
    log("got test XLM from Friendbot");
  }
  if (account.usdcUnits !== null) return account.usdcUnits;

  const tx = buildPaymentSetupTx({
    source: new Account(address, account.sequence),
    networkPassphrase: network.networkPassphrase,
    asset,
    addTrustline: true,
    buyUnits: 0n,
    maxXlmPerUnit: 1,
  });
  tx.sign(keypair);
  const sent = await fetch(`${horizonUrl()}/transactions`, {
    method: "POST",
    body: new URLSearchParams({ tx: tx.toXDR() }),
    redirect: "error",
    signal: AbortSignal.timeout(HORIZON_TIMEOUT_MS),
  });
  await sent.body?.cancel();
  // Horizon can give up waiting for a transaction that still goes through, so the ledger decides.
  if (!sent.ok && sent.status !== 504) {
    throw new Error(`Horizon refused the USDC trustline (HTTP ${sent.status})`);
  }
  account = await readUntil(address, options, (found) => (found?.usdcUnits ?? null) !== null);
  if (!account || account.usdcUnits === null) throw new Error("The USDC trustline is not on the ledger yet");
  log("added the USDC trustline");
  return account.usdcUnits;
}

// ---------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------

/** Asks the person at the terminal. An empty answer means the fallback. */
export type Ask = (question: string, fallback: string) => Promise<string>;

const askTerminal: Ask = async (question, fallback) => {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await terminal.question(`${question} [${fallback}] `)).trim() || fallback;
  } finally {
    terminal.close();
  }
};

/** Null when nobody is there to answer. */
export const terminalAsk = (): Ask | null => (process.stdin.isTTY && process.stderr.isTTY ? askTerminal : null);
