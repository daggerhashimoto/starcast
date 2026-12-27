/** `starcast init`: from nothing to a funded buyer and the commands that point a coding tool at it. */

import { Keypair } from "@stellar/stellar-sdk";
import { formatUsdc, formatUsdcUnits } from "./shared/config.js";
import { readSavedWalletSecret, savedWalletPath } from "./shared/state.js";
import {
  type Ask,
  V2_TESTNET,
  clientKeyPath,
  loadOrCreateKeyFile,
  prepareTestnetAccount,
  readKeyFile,
  waitForUsdc,
} from "./v2_account.js";
import { errorText } from "./v2_channel.js";
import {
  type Flags,
  NETWORK_FLAGS,
  amount,
  buildClient,
  buildSettlement,
  checkFlags,
  cmdV2Vault,
  isOn,
  readDirectoryUrl,
  text,
} from "./v2_cli.js";
import { shellQuote } from "./shared/safe_text.js";
import { type SellerCandidate, classifyHost } from "./v2_protocol.js";
import { DirectoryDiscoveryAdapter } from "./v2_router.js";
import type { SettlementChain } from "./v2_settlement.js";
import { readOneOf, readRecord } from "./v2_wire.js";

type Log = (line?: string) => void;

export interface InitOptions {
  /** Left out when nobody is there to answer. */
  ask?: Ask | null;
  /** Wait before the ledger is read again. */
  waitMs?: number;
  /** How this program is started, for the commands that are printed. Default: `starcast`. */
  program?: string;
}

export const CHAINS = ["stellar-testnet", "stellar-mainnet"] as const satisfies readonly SettlementChain[];
const INIT_FLAGS = [...NETWORK_FLAGS, "chain", "directory", "deposit", "non-interactive"];
/** Named in every command that is printed, so it need not be the proxy's own default. */
const PROXY_PORT = 8787;
/** What is deposited without being asked for. Only ever test money. */
const AUTO_DEPOSIT_UNITS = 50_000_000n;
const DIRECTORY_TIMEOUT_MS = 15_000;
const FAUCET_TIMEOUT_MS = 20_000;

interface Wallet {
  keypair: Keypair;
  source: string;
  /** It came with `--wallet`, so the next command does not know it. */
  isPassed: boolean;
  /** `v2-vault deposit` swaps test XLM for the USDC that this wallet is short of. */
  canSwap: boolean;
}

/** The wallet that the other v2 commands use as well, or a new one. */
function openWallet(flags: Flags, chain: SettlementChain): Wallet {
  const given = text(flags, "wallet", "STARCAST_WALLET_SECRET");
  if (given) {
    const isPassed = text(flags, "wallet") !== undefined;
    let keypair: Keypair;
    try {
      keypair = Keypair.fromSecret(given);
    } catch {
      throw new Error("The wallet is not a Stellar secret key (S...).");
    }
    return { keypair, source: isPassed ? "--wallet" : "STARCAST_WALLET_SECRET", isPassed, canSwap: false };
  }
  const keyPath = clientKeyPath(chain);
  if (chain === "stellar-testnet" && readKeyFile(keyPath) === null) {
    // Made by an earlier command. A second wallet would leave its deposit behind.
    const saved = readSavedWalletSecret();
    if (saved) return { keypair: Keypair.fromSecret(saved), source: savedWalletPath(), isPassed: false, canSwap: true };
  }
  const { secret, created } = loadOrCreateKeyFile(keyPath);
  return {
    keypair: Keypair.fromSecret(secret),
    source: created ? `${keyPath}, new and readable only by you` : keyPath,
    isPassed: false,
    canSwap: false,
  };
}

const dollars = (nusd: number) => `$${nusd / 1_000}`;

function logModels(candidates: SellerCandidate[], log: Log): void {
  const byModel = new Map<string, SellerCandidate[]>();
  for (const candidate of candidates) {
    const model = candidate.offering.service_id;
    byModel.set(model, [...(byModel.get(model) ?? []), candidate]);
  }
  for (const [model, sellers] of byModel) {
    const { pricing_nusd: price } = sellers
      .map(({ offering }) => offering)
      .reduce((best, next) => (next.pricing_nusd.output < best.pricing_nusd.output ? next : best));
    const encrypted = sellers.filter(({ manifest }) => manifest.encryption_x25519_pk).length;
    const e2ee = encrypted === sellers.length ? "E2EE" : encrypted > 0 ? `E2EE at ${encrypted}` : "no E2EE";
    const count = sellers.length === 1 ? "1 seller" : `${sellers.length} sellers`;
    log(`  ${model}: ${dollars(price.input)} in, ${dollars(price.output)} out per 1M tokens (${count}, ${e2ee})`);
  }
}

/** Shows what is on sale. False if the directory is not one to put money down for right now. */
async function checkDirectory(url: string, chain: SettlementChain, log: Log): Promise<boolean> {
  try {
    const response = await fetch(`${url}/v1/health`, {
      headers: { accept: "application/json", "user-agent": "starcast-cli" },
      redirect: "error",
      signal: AbortSignal.timeout(DIRECTORY_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const health = readRecord(await response.json(), "health");
    const itsChain = readOneOf(health.settlement_chain, "settlement_chain", CHAINS);
    if (itsChain !== chain) {
      log(`Directory: ${url} is for ${itsChain}, not ${chain}. Pass another --directory.`);
      return false;
    }
    const allowLocalEndpoints = classifyHost(new URL(url).hostname) === "local";
    const found = await new DirectoryDiscoveryAdapter(url, { allowLocalEndpoints }).query({});
    const candidates = found.filter(({ manifest }) => manifest.settlement_chains.includes(chain));
    if (candidates.length === 0) {
      log(`Directory: ${url} is up, but nobody sells there right now`);
      return true;
    }
    log(`Directory: ${url} is up`);
    logModels(candidates, log);
    if (!candidates.some(({ manifest }) => manifest.encryption_x25519_pk)) {
      log("  No seller takes encrypted requests yet. With --require-e2ee, the proxy waits for one.");
    }
    return true;
  } catch (err) {
    log(`Directory: ${url} cannot be used right now: ${errorText(err)}`);
    return false;
  }
}

async function askFaucet(directoryUrl: string, address: string): Promise<boolean> {
  try {
    const response = await fetch(`${directoryUrl}/v1/testnet/faucet`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "starcast-cli" },
      body: JSON.stringify({ address }),
      redirect: "error",
      signal: AbortSignal.timeout(FAUCET_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

interface Setup {
  flags: Flags;
  wallet: Wallet;
  directoryUrl: string;
  isDirectoryReady: boolean;
  options: InitOptions;
  log: Log;
}

/**
 * Account, USDC, deposit and approval. What is there already is left alone. False if a deposit was
 * asked for and there is no USDC for it.
 */
async function setUpPayment({ flags, wallet, directoryUrl, isDirectoryReady, options, log }: Setup): Promise<boolean> {
  const { program = "starcast" } = options;
  const client = buildClient(flags);
  const settlement = buildSettlement(flags, wallet.keypair, client);
  const accountOptions = {
    network: client.config,
    log: (step: string) => log(`Account:  ${step}`),
    ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
  };
  let usdc = await prepareTestnetAccount(wallet.keypair, accountOptions);

  const vault = async (...args: string[]) => {
    const vaultFlags: Flags = new Map([...flags].filter(([name]) => NETWORK_FLAGS.includes(name)));
    if ((await cmdV2Vault(vaultFlags, args, log)) !== 0) throw new Error(`"v2-vault ${args[0]}" did not finish`);
  };
  const wanted = text(flags, "deposit");
  const account = wanted === undefined ? await settlement.getBuyerAccount() : null;
  const deposited = (account?.availableStroops ?? 0n) + (account?.lockedStroops ?? 0n);
  if (account && deposited > 0n) {
    log(`Deposit:  ${formatUsdc(account.availableStroops)} free, ${formatUsdc(account.lockedStroops)} reserved`);
    if (await settlement.isModuleApproved()) log("Approval: done");
    else await vault("approve-module");
    return true;
  }

  if (usdc === 0n && (await askFaucet(directoryUrl, wallet.keypair.publicKey()))) {
    usdc = await waitForUsdc(wallet.keypair.publicKey(), accountOptions);
    if (usdc > 0n) log(`USDC:     got ${formatUsdc(usdc)} from the directory's faucet`);
  }
  if (usdc === 0n && !(wanted !== undefined && wallet.canSwap)) {
    log("USDC:     none yet. Get some for free, then run this command again:");
    log(`          https://faucet.circle.com (choose Stellar Testnet, address ${wallet.keypair.publicKey()})`);
    return wanted === undefined;
  }
  if (wanted !== undefined) {
    await vault("deposit", wanted);
    return true;
  }
  log(`USDC:     ${formatUsdc(usdc)} in the wallet`);
  if (!isDirectoryReady) {
    log(`Deposit:  none made, because the directory is not ready. "${program} init --deposit <usdc>" makes one.`);
    return true;
  }
  const suggested = formatUsdcUnits(usdc < AUTO_DEPOSIT_UNITS ? usdc : AUTO_DEPOSIT_UNITS);
  const question = "Deposit how much USDC to pay sellers from (0 for none)?";
  const answer = options.ask ? await options.ask(question, suggested) : suggested;
  if (/^0*(\.0*)?$/.test(answer)) {
    log(`Deposit:  none. "${program} init --deposit <usdc>" makes one.`);
    return true;
  }
  await vault("deposit", answer);
  return true;
}

function logCommands(program: string, flags: Flags, wallet: Wallet, directoryUrl: string, log: Log): void {
  const options = ["channels-contract", "deposits-contract", "rpc-url", "token-contract"].flatMap((name) => {
    const value = text(flags, name);
    return value ? [`--${name}`, shellQuote(value)] : [];
  });
  const origin = `http://127.0.0.1:${PROXY_PORT}`;
  log();
  if (wallet.isPassed) {
    log("--wallet is not saved. Set STARCAST_WALLET_SECRET to the same key before you start the proxy.");
  }
  log("Start the encrypted proxy and leave it running:");
  log(
    `  ${program} v2-proxy --directory ${shellQuote(directoryUrl)} --require-e2ee --port ${PROXY_PORT} ${options.join(" ")}`,
  );
  log("Then, in another terminal:");
  log("  Claude Code");
  log(`    ANTHROPIC_BASE_URL=${origin} ANTHROPIC_AUTH_TOKEN=local claude`);
  log("  Cursor, Codex and the OpenAI SDKs");
  log(`    OPENAI_BASE_URL=${origin}/v1 OPENAI_API_KEY=local`);
}

export async function cmdInit(given: Flags, positionals: string[], log: Log, options: InitOptions = {}): Promise<number> {
  checkFlags(given, INIT_FLAGS, "init");
  if (positionals.length > 0) {
    // Not repeated, as people paste their secret key by mistake.
    throw new Error('Unexpected argument. "starcast init" takes only options, which start with "--".');
  }
  const chain = readOneOf(text(given, "chain") ?? "stellar-testnet", "--chain", CHAINS);
  const isTestnet = chain === "stellar-testnet";
  const ask = isOn(given, "non-interactive") ? null : options.ask;
  const deposit = text(given, "deposit");
  if (deposit !== undefined) {
    if (!isTestnet) throw new Error("--deposit works only on stellar-testnet for now.");
    amount(deposit, "--deposit");
  }
  const directoryUrl = readDirectoryUrl(given) ?? (isTestnet ? V2_TESTNET.directoryUrl : undefined);
  if (!directoryUrl) throw new Error(`--chain ${chain} has no default directory. Pass --directory <url>.`);

  const flags: Flags = new Map(given);
  const channels = text(given, "channels-contract", "STARCAST_V2_CHANNELS_CONTRACT_ID");
  flags.set("channels-contract", channels ?? V2_TESTNET.channelsContractId);
  // Another channels contract names its own deposits contract.
  const deposits =
    text(given, "deposits-contract", "STARCAST_V2_DEPOSITS_CONTRACT_ID") ??
    (channels ? undefined : V2_TESTNET.depositsContractId);
  if (deposits) flags.set("deposits-contract", deposits);
  // Throws if one of them is wrong, before a wallet is made and before the commands at the end repeat it.
  buildSettlement(flags, Keypair.random(), buildClient(flags));

  const wallet = openWallet(given, chain);
  log(`Wallet:   ${wallet.keypair.publicKey()} (${wallet.source})`);
  const isDirectoryReady = await checkDirectory(directoryUrl, chain, log);
  if (!isTestnet) {
    log("Account:  on Mainnet, you send it XLM for fees and add the USDC trustline yourself. Nothing was sent.");
    log("Next:     v2-vault and v2-proxy work only on Testnet for now, so there is nothing to start yet.");
    return 0;
  }

  const { program = "starcast" } = options;
  let exitCode = 0;
  try {
    const setup = { flags, wallet, directoryUrl, isDirectoryReady, options: { ...options, ask }, log };
    if (!(await setUpPayment(setup))) exitCode = 1;
  } catch (err) {
    log(`Payment:  not set up yet: ${errorText(err)}`);
    if (deposit === undefined) {
      // The commands below are still what was asked for.
      log("          Run this command again later. What is done already is not done twice.");
    } else {
      log(`          "${program} v2-vault status" shows whether the deposit was made. Look before you repeat it.`);
      exitCode = 1;
    }
  }
  logCommands(program, flags, wallet, directoryUrl, log);
  return exitCode;
}
