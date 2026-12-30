/** The `starcast proxy` and `starcast vault` commands. `v2-proxy` and `v2-vault` are older names for them. */

import { randomUUID } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { accountExplorerUrl, createNetworkConfig, formatUsdc, isMarketNetwork, txExplorerUrl, usdcToUnits } from "./shared/config.js";
import { claimLiveChannel, readSavedWalletSecret, releaseLiveChannel, resolveStateRootDir } from "./shared/state.js";
import { SECRET_MODES } from "./shared/privacy.js";
import type { ProxyHttpOptions } from "./shared/http.js";
import { optionText, shellQuote } from "./shared/safe_text.js";
import { openClientWallet } from "./shared/wallet.js";
import { V2_TESTNET, clientKeyPath, readKeyFile } from "./v2_account.js";
import { BudgetJournal } from "./v2_journal.js";
import { ENDPOINTS, type Selection, loadSelection } from "./v2_market.js";
import { MarketStore, randomHex } from "./v2_market_store.js";
import { startNotifications } from "./v2_events.js";
import { GUIDED_PORT, registerProxy } from "./v2_runtime.js";
import {
  BuyerChannels,
  DEFAULT_MAX_RESERVE_STROOPS,
  DEFAULT_RESERVE_STROOPS,
  FileChannelStore,
  channelStoreKey,
  errorText,
  settledWithin,
} from "./v2_channel.js";
import { SellerConnection, readBaseUrl } from "./v2_protocol.js";
import { type RunningV2Proxy, parsePrice, startV2Proxy } from "./v2_proxy.js";
import { DirectoryDiscoveryAdapter, ROUTE_MODES, V2Router, findEncryptionKey } from "./v2_router.js";
import {
  type BuyerAccount,
  SorobanV2SettlementAdapter,
  StarcastV2ContractClient,
  refundLedger,
} from "./v2_settlement.js";
import { MAX_U64, canonicalHashHex, readDecimal, readOneOf } from "./v2_wire.js";

export type Flags = Map<string, string | boolean>;
type Log = (line?: string) => void;

export const NETWORK_FLAGS = [
  "channels-contract",
  "deposits-contract",
  "token-contract",
  "rpc-url",
  "wallet",
  "no-color",
];
const PROXY_FLAGS = [
  ...NETWORK_FLAGS,
  "directory",
  "mode",
  "model",
  "secrets",
  "max-price-input",
  "max-price-output",
  "reserve-usdc",
  "max-reserve-usdc",
  "allow-local-sellers",
  "require-e2ee",
  "host",
  "port",
  "api-key",
  "cors-origin",
  "allow-origin",
  "profile",
  "evidence",
];
const VAULT_FLAGS = [...NETWORK_FLAGS, "amount", "channel", "force", "floor", "no-approve-module", "directory", "testnet"];
/** Options that only one command knows. With another one they would do nothing. */
const VAULT_FLAG_OF: Record<string, string> = {
  floor: "bump-nonce",
  "no-approve-module": "deposit",
  directory: "close",
};
/** How long a stopping proxy waits for replaced channels to settle. The next start tries again. */
const SHUTDOWN_CLOSE_MS = 15_000;

export const V2_HELP = `  starcast init                             Set up a buyer: wallet, test money, deposit, and the
                                            commands for Claude Code, Cursor, Codex and the SDKs
  starcast sell                             Review a seller draft. "starcast sell --help" lists options
  starcast vault deposit <usdc> --testnet   Add to the deposit that all sellers are paid from, and
                                            allow the channels contract to reserve parts of it
  starcast vault status --testnet           Show the deposit and the open channels
  starcast vault withdraw [<usdc>] --testnet Take back what is not reserved (default: all of it)
  starcast vault close --testnet [--force]  Ask sellers to settle now. With --force, start a close on
                                            the ledger for those that do not answer
  starcast vault finalize --testnet         Get back the reserves whose time is up
  starcast vault approve-module --testnet   Allow the channels contract to reserve from the deposit
  starcast vault revoke-module --testnet    Allow no new channels. Open ones still settle, and can grow
  starcast vault bump-nonce --testnet       Void pending reserves (optional --floor <n>)
  --testnet                   With vault, use the public Starcast Testnet contracts and Circle USDC.
                              For a custom deployment replace --testnet with --channels-contract <C...>
  starcast proxy --directory <url>          Serve /v1/chat/completions, /v1/responses, /v1/messages
                                            and /v1/models on http://127.0.0.1:8377
  starcast proxy --profile <file>           Strict Testnet setup on 127.0.0.1:8787. Requires a scoped
                                            key, approved readers, matching terms and a hard budget
  --evidence <policy>         With --profile, keep encrypted signed receipts or metadata only
                              (encrypted or metadata, default encrypted)

  --channels-contract <C...>  starcast-channels ID (or set STARCAST_V2_CHANNELS_CONTRACT_ID)
  --deposits-contract <C...>  Also check that it uses this starcast-deposits contract
  --channel <id>              With close or finalize: only this channel
  --no-approve-module         With deposit: do not allow the channels contract anything
  --directory <url>           Where to find sellers (or set STARCAST_DIRECTORY_URL). With close: where
                              to look up the keys that keep sellers' lists of unpaid receipts private
  --mode <mode>               cheapest, fastest, balanced or tee_only (default cheapest with a profile,
                              balanced otherwise)
  --model <id>                Legacy proxy only. Used when a client asks for a model that nobody sells
  --secrets <mode>            mask: swap API keys and other secrets for placeholders and put them
                              back in the reply (default). block: refuse such prompts. off
  --max-price-input <usd>     Most to pay per million input tokens, also for writing them to a cache
                              or reading them from it; also --max-price-output
  --reserve-usdc <usdc>       Reserved for a seller at a time (default: ${formatUsdc(DEFAULT_RESERVE_STROOPS)})
  --max-reserve-usdc <usdc>   Most reserved for one seller (default: ${formatUsdc(DEFAULT_MAX_RESERVE_STROOPS)})
  --require-e2ee              Use only sellers that take end-to-end encrypted requests.
                              Always on with a profile. On the legacy proxy without this flag,
                              requests are encrypted for each seller that supports it, and the
                              directory can read those to the others. A request that was tried
                              encrypted is not sent in the clear, nor is a repeat of it for 10
                              minutes. Only this option also covers the next message of a chat, and
                              a directory that hides the sellers that encrypt
  --allow-local-sellers       Accept sellers on local addresses (development only)
  --host <addr>, --port <n>   Default 127.0.0.1, port 8787 with a profile or 8377 otherwise
  --api-key <key>             Legacy proxy only. Required for a non-loopback host
                              Profiles require loopback and STARCAST_PROXY_API_KEY unset
  --cors-origin <urls>        Comma-separated web origins that may call the proxy
  --wallet <S...>             The wallet that pays (or set STARCAST_WALLET_SECRET)
  Also --rpc-url and --token-contract, as below

  With init:
  --profile <file>            Print a scoped Testnet start for the exported selection
  --port <n>                  Port in the printed commands (default 8787)
  --chain <chain>             stellar-testnet (default) or stellar-mainnet
  --directory <url>           Default on Testnet: ${V2_TESTNET.directoryUrl}
  --deposit <usdc>            Deposit this much. Without it, up to 5 test USDC if there is no deposit yet
  --non-interactive           Ask nothing
  Without --wallet, it uses the wallet of earlier commands or makes ~/.starcast/client.key`;

/** An ignored flag could cost money, so an unknown one is an error. */
export function checkFlags(flags: Flags, known: string[], command: string): void {
  for (const [flag, value] of flags) {
    if (!known.includes(flag)) throw new Error(`"starcast ${command}" has no ${optionText(flag)}.`);
    if (typeof value === "string" && !value.trim()) throw new Error(`Missing value for ${optionText(flag)}.`);
  }
}

export function text(flags: Flags, name: string, env?: string): string | undefined {
  const value = flags.get(name);
  return (typeof value === "string" ? value.trim() : "") || (env && process.env[env]?.trim()) || undefined;
}

/** Written as `--name`, `--name=true` or `--name=false`. Anything else is an error, not "off". */
export function isOn(flags: Flags, name: string): boolean {
  const value = flags.get(name) ?? false;
  if (typeof value === "boolean") return value;
  return readOneOf(value, `--${name}`, ["true", "false"]) === "true";
}

export function amount(raw: string, label: string): bigint {
  const units = usdcToUnits(raw);
  if (units <= 0n) throw new Error(`${label} must be above 0 USDC.`);
  return units;
}

export function readDirectoryUrl(flags: Flags): string | undefined {
  const url = text(flags, "directory", "STARCAST_DIRECTORY_URL");
  return url && readBaseUrl(url, "--directory", { allowLocal: true });
}

/** A wrong value is not repeated, here and in `buildSettlement`, as people paste their secret key by mistake. */
export function buildClient(flags: Flags): StarcastV2ContractClient {
  const rpcUrl = text(flags, "rpc-url");
  const tokenContractId = text(flags, "token-contract");
  if (rpcUrl !== undefined && !URL.canParse(rpcUrl)) throw new Error("--rpc-url is not a valid URL.");
  if (tokenContractId !== undefined && !StrKey.isValidContract(tokenContractId)) {
    throw new Error("--token-contract must be a contract ID (C...).");
  }
  return new StarcastV2ContractClient({ rpcUrl, tokenContractId });
}

export function buildSettlement(
  flags: Flags,
  wallet: Keypair,
  client: StarcastV2ContractClient,
): SorobanV2SettlementAdapter {
  const channelsContractId = text(flags, "channels-contract", "STARCAST_V2_CHANNELS_CONTRACT_ID");
  if (!channelsContractId) {
    throw new Error("Pass --channels-contract <C...> or set STARCAST_V2_CHANNELS_CONTRACT_ID.");
  }
  const depositsContractId = text(flags, "deposits-contract", "STARCAST_V2_DEPOSITS_CONTRACT_ID");
  return new SorobanV2SettlementAdapter({
    wallet,
    client,
    channelsContractId,
    ...(depositsContractId ? { depositsContractId } : {}),
  });
}

/** The wallet that was named, or else the one that `starcast init` made. */
function namedWalletSecret(flags: Flags): string | undefined {
  return text(flags, "wallet", "STARCAST_WALLET_SECRET") ?? readKeyFile(clientKeyPath()) ?? undefined;
}

/**
 * The wallet, without its lock. Enough to sign and to read: only commands that send transactions
 * need the lock. So a deposit can be made while the proxy runs.
 */
export function readWallet(flags: Flags): Keypair {
  const secret = namedWalletSecret(flags) ?? readSavedWalletSecret();
  if (!secret) {
    throw new Error('There is no wallet yet. Run "starcast init" first, or pass --wallet.');
  }
  return Keypair.fromSecret(secret);
}

/** Runs something that sends transactions, which one wallet can only do from one place at a time. */
async function withWallet<T>(
  flags: Flags,
  log: Log,
  run: (settlement: SorobanV2SettlementAdapter, autoFund: boolean) => Promise<T>,
): Promise<T> {
  const client = buildClient(flags);
  let release = () => {};
  try {
    const { keypair, saved } = await openClientWallet(
      namedWalletSecret(flags),
      client,
      log,
      (unlock) => {
        release = unlock;
      },
    );
    return await run(buildSettlement(flags, keypair, client), saved !== null);
  } finally {
    release();
  }
}

/** Opens the saved channels for this process alone: two would sign different vouchers. */
async function openChannels(
  settlement: SorobanV2SettlementAdapter,
  { directoryUrl, profile, gateway, keepProof, ...options }: {
    /** For sellers that are not reached through a directory. */
    directoryUrl?: string;
    reserveStroops?: bigint;
    maxReserveStroops?: bigint;
    profile?: Selection;
    gateway?: boolean;
    keepProof?: boolean;
    log: Log;
  },
): Promise<{ channels: BuyerChannels; release: () => void; journal?: BudgetJournal }> {
  const key = `v2:${channelStoreKey(settlement)}`;
  const session = randomUUID();
  await claimLiveChannel(key, session, 0n, null, "The channel state of this wallet");
  let store: MarketStore | undefined;
  const release = () => {
    try { store?.close(); } finally { releaseLiveChannel(key, session); }
  };
  try {
    let journal: BudgetJournal | undefined;
    if (profile || MarketStore.exists()) {
      try {
        store = new MarketStore(profile ? { initializeFor: channelStoreKey(settlement), gateway } : {});
        if (store.id === channelStoreKey(settlement)) {
          journal = new BudgetJournal(store, profile ?? null, Date.now, keepProof);
          journal.recover();
        }
      } catch (error) {
        // A damaged history must never prevent independent close, withdrawal or finalization.
        if (profile) throw error;
        options.log("The market history is unavailable. Keep its outstanding holds for review.");
      }
    }
    const channels = new BuyerChannels({
      settlement,
      store: new FileChannelStore(settlement),
      proactiveTopUp: !profile,
      onChecked: (receipt) => {
        try { journal?.checked(receipt); }
        catch (error) {
          if (profile) throw error;
          options.log("Checked a receipt. Its budget hold needs review in Activity.");
        }
      },
      findEncryptionKey: async ({ sellerId, baseUrl }) => {
        const route = `/v1/route/${sellerId}`;
        const url = baseUrl.endsWith(route) ? baseUrl.slice(0, -route.length) : directoryUrl;
        // Only a signed key is read here, so it does not matter where the manifest's own URL points.
        return url && findEncryptionKey(new DirectoryDiscoveryAdapter(url, { allowLocalEndpoints: true }), sellerId);
      },
      ...options,
    });
    await channels.load();
    return { channels, release, journal };
  } catch (err) {
    release();
    throw err;
  }
}

/** Keep a follow-up on the same buyer, network and listener. A gateway rejects personal
 * contract flags, while a personal vault needs either --testnet or the original contracts. */
export function buyerCommands(flags: Flags, gateway = false, program = "starcast") {
  const channels = text(flags, "channels-contract", "STARCAST_V2_CHANNELS_CONTRACT_ID");
  const deposits = text(flags, "deposits-contract", "STARCAST_V2_DEPOSITS_CONTRACT_ID");
  const token = text(flags, "token-contract");
  const publicTestnet = (!channels || channels === V2_TESTNET.channelsContractId) &&
    (!deposits || deposits === V2_TESTNET.depositsContractId) &&
    isMarketNetwork(createNetworkConfig({ tokenContractId: token }));
  // Keep secrets out of both logs and argv. Private RPC URLs can hold credentials in a path,
  // query or userinfo. Require the original value in the environment for those endpoints.
  const rpc = text(flags, "rpc-url");
  const plainRpc = rpc && /^https?:\/\/[A-Za-z0-9.:\[\]-]+\/?$/.test(rpc);
  const env = [
    flags.has("wallet") ? 'STARCAST_WALLET_SECRET="${STARCAST_WALLET_SECRET:?Set the same wallet}" ' : "",
    rpc && !plainRpc ? 'STARCAST_RPC_URL="${STARCAST_RPC_URL:?Set the same RPC URL}" ' : "",
  ].join("");
  const stateDir = gateway ? shellQuote(resolveStateRootDir()) : undefined;
  const command = (name: string) => gateway
    ? `${env}${program} gateway ${name} --state-dir ${stateDir}`
    : `${env}${program} ${name}`;
  const contracts = [
    ["channels-contract", channels], ["deposits-contract", deposits], ["token-contract", token],
  ].flatMap(([name, id]) => id && StrKey.isValidContract(id) ? [`--${name} ${id}`] : []);
  const rpcOption = rpc && plainRpc ? [`--rpc-url ${shellQuote(rpc)}`] : [];
  return {
    proxy: (args: string) => [command(gateway ? "start" : "proxy"), args, ...(gateway ? [] : contracts), ...rpcOption].join(" "),
    fund: gateway ? [command("fund"), "--deposit <usdc>", ...rpcOption].join(" ") : undefined,
    diagnose: (port: number, file?: string) =>
      `${command("diagnose")}${file ? " --profile " + shellQuote(file) : ""} --port ${port}`,
    vault(action: string, channel?: string) {
      const directory = action === "close" ? readDirectoryUrl(flags) : undefined;
      return [
        command(`vault ${action}`),
        ...(gateway ? [] : publicTestnet ? ["--testnet"] : contracts),
        ...rpcOption,
        ...(directory && (!publicTestnet || directory !== V2_TESTNET.directoryUrl || process.env.STARCAST_DIRECTORY_URL)
          ? [`--directory ${shellQuote(directory)}`] : []),
        ...(channel ? [`--channel ${shellQuote(channel)}`] : []),
      ].join(" ");
    },
  };
}

type BuyerCommands = ReturnType<typeof buyerCommands>;

function logAccount(account: BuyerAccount | null, log: Log, commands: BuyerCommands): void {
  if (!account) {
    log(`No deposit yet. Make one with "${commands.fund ?? commands.vault("deposit <usdc>")}".`);
    return;
  }
  log(`Deposit:  ${formatUsdc(account.availableStroops)} free, ${formatUsdc(account.lockedStroops)} reserved`);
}

/** Without the approval no seller can open a channel, and each would refuse for the same reason. */
async function logMissingApproval(settlement: SorobanV2SettlementAdapter, log: Log, commands: BuyerCommands): Promise<void> {
  const isApproved = await settlement.isModuleApproved().catch(() => null);
  if (isApproved === false) {
    log(`Approval: missing, so no seller can be paid yet. Run "${commands.vault("approve-module")}".`);
  }
}

async function approveModule(settlement: SorobanV2SettlementAdapter, log: Log): Promise<void> {
  const contract = settlement.domain.channelsContractId;
  if (await settlement.isModuleApproved()) return;
  const { txHash } = await settlement.approveModule();
  log(`Approved channels contract ${contract}. It can reserve only what you sign for.`);
  if (txHash) log(`  ${txExplorerUrl(txHash)}`);
}

// ---------------------------------------------------------------------------
// proxy
// ---------------------------------------------------------------------------

export function marketDefaults(given: Flags): Flags {
  const flags = new Map(given);
  if (!text(flags, "channels-contract", "STARCAST_V2_CHANNELS_CONTRACT_ID")) {
    flags.set("channels-contract", V2_TESTNET.channelsContractId);
    if (!text(flags, "deposits-contract", "STARCAST_V2_DEPOSITS_CONTRACT_ID")) {
      flags.set("deposits-contract", V2_TESTNET.depositsContractId);
    }
  }
  if (!readDirectoryUrl(flags)) flags.set("directory", V2_TESTNET.directoryUrl);
  return flags;
}

export async function openV2Proxy(flags: Flags, http: ProxyHttpOptions, log: Log, gateway = false): Promise<RunningV2Proxy> {
  checkFlags(flags, PROXY_FLAGS, "proxy");
  const profile = flags.has("profile") ? loadSelection(text(flags, "profile") ?? "") : undefined;
  if (profile) {
    flags = marketDefaults(flags);
    if (flags.has("model") || flags.has("api-key") || http.apiKey || text(flags, "secrets") === "off" ||
        (flags.has("require-e2ee") && !isOn(flags, "require-e2ee"))) {
      throw new Error("Profiles require scoped keys, exact models, encryption and secret masking or blocking.");
    }
    if (profile.expires_at_unix <= Date.now() / 1000) throw new Error("The selection expired. Export a fresh profile.");
  } else if (gateway || flags.has("evidence")) {
    throw new Error("This option requires --profile.");
  }
  const evidence = readOneOf(text(flags, "evidence") ?? "encrypted", "--evidence", ["metadata", "encrypted"]);
  const directoryUrl = readDirectoryUrl(flags);
  if (!directoryUrl) throw new Error("Pass --directory <url> or set STARCAST_DIRECTORY_URL.");
  const mode = readOneOf(text(flags, "mode") ?? (profile ? "cheapest" : "balanced"), "--mode", ROUTE_MODES);
  const secretMode = readOneOf(text(flags, "secrets") ?? "mask", "--secrets", SECRET_MODES);
  const requireE2ee = Boolean(profile) || isOn(flags, "require-e2ee");
  const allowLocalEndpoints = isOn(flags, "allow-local-sellers");
  const defaultModel = text(flags, "model");
  const maxPriceInput = text(flags, "max-price-input");
  const maxPriceOutput = text(flags, "max-price-output");
  const reserve = text(flags, "reserve-usdc");
  const maxReserve = text(flags, "max-reserve-usdc");
  const reserveStroops = reserve ? amount(reserve, "--reserve-usdc") : DEFAULT_RESERVE_STROOPS;
  const maxReserveStroops = maxReserve
    ? amount(maxReserve, "--max-reserve-usdc")
    : reserveStroops > DEFAULT_MAX_RESERVE_STROOPS
      ? reserveStroops
      : DEFAULT_MAX_RESERVE_STROOPS;

  const network = buildClient(flags);
  if (profile && !isMarketNetwork(network.config)) {
    throw new Error("This profile requires Circle USDC on Stellar Testnet.");
  }
  const settlement = buildSettlement(flags, readWallet(flags), network);
  // Fails now, and not at the first request, if the contracts are not the ones this client pays in.
  await settlement.getConfig();
  const { channels, release, journal } = await openChannels(settlement, {
    directoryUrl,
    profile, gateway, keepProof: evidence === "encrypted",
    reserveStroops,
    maxReserveStroops,
    log,
  });
  try {
    const router = new V2Router({
      discovery: new DirectoryDiscoveryAdapter(directoryUrl, { allowLocalEndpoints }),
      channels,
      chain: settlement.chain,
      mode,
      requireE2ee,
      journal: profile ? journal : undefined,
      log,
      ...(defaultModel ? { defaultModel } : {}),
      ...(maxPriceInput ? { maxPriceInputNusd: parsePrice(maxPriceInput, "--max-price-input") } : {}),
      ...(maxPriceOutput ? { maxPriceOutputNusd: parsePrice(maxPriceOutput, "--max-price-output") } : {}),
    });
    const probeKey = randomHex(32);
    const proxy = await startV2Proxy({
      router, probeKey,
      secretMode,
      log,
      ...(http.host ? { host: http.host } : {}),
      port: http.port ?? (profile ? GUIDED_PORT : undefined),
      ...(http.apiKey ? { apiKey: http.apiKey } : {}),
      ...(http.allowedOrigins ? { allowedOrigins: http.allowedOrigins } : {}),
    });
    let unregister: () => void;
    try {
      unregister = registerProxy({
        host: http.host ?? "127.0.0.1", port: proxy.port, directory: directoryUrl, mode,
        channelsContract: settlement.domain.channelsContractId, depositsContract: text(flags, "deposits-contract"),
        rpc: network.config.rpcUrl, tokenContract: network.config.tokenContractId, buyer: settlement.address,
        profile, evidence: profile ? evidence : undefined,
        profileHash: profile && canonicalHashHex(profile), protected: profile ? "tool" : http.apiKey ? "shared" : "loopback",
        requiredEncryption: requireE2ee, masking: secretMode, gateway, allowLocal: allowLocalEndpoints,
        reserve: reserveStroops.toString(), maxReserve: maxReserveStroops.toString(),
        maxInputRate: maxPriceInput ? parsePrice(maxPriceInput, "--max-price-input") : undefined,
        maxOutputRate: maxPriceOutput ? parsePrice(maxPriceOutput, "--max-price-output") : undefined,
      }, probeKey);
    } catch (error) {
      await proxy.shutdown();
      throw error;
    }
    const commands = buyerCommands(flags, gateway);
    log(`Buyer:    ${settlement.address}`);
    const account = await settlement.getBuyerAccount().catch(() => undefined);
    if (account === undefined) log(`Deposit unknown. Check "${commands.vault("status")}" before adding funds.`);
    else logAccount(account, log, commands);
    await logMissingApproval(settlement, log, commands);
    if (gateway) log("Customer gateway handles plaintext and signs payments. Restrict /v1/workspace/ to authorized members.");
    log(`Routing:  ${mode}, sellers from ${new URL(directoryUrl).origin}`);
    log(
      `E2EE:     ${requireE2ee ? "required (X25519+AES-256-GCM)" : "auto (X25519+AES-256-GCM when seller supports it)"}`,
    );
    log(`Secrets:  ${secretMode}`);
    if (profile) {
      log(profile.protocol === "anthropic-messages" ? `Base URL: ANTHROPIC_BASE_URL=${proxy.baseUrl}`
        : `Base URL: OPENAI_BASE_URL=${proxy.baseUrl}/v1`);
      log(`Endpoint: ${proxy.baseUrl}${ENDPOINTS[profile.protocol]}. Use the scoped key and setup for your selected client.`);
      log(`Profile:  ${profile.service_id} · ${profile.protocol} · ${profile.sellers.length} approved seller(s), scoped tools only.`);
      log(`Limits:   ${profile.max_turn_stroops} stroops per request, ${profile.daily_budget_stroops} per UTC day at this authority.`);
      log(`Evidence: ${evidence}. Use "${commands.diagnose(proxy.port)}" to verify the running endpoint. Add --client for your tool.`);
    } else {
      log(`OpenAI:   OPENAI_BASE_URL=${proxy.baseUrl}/v1`);
      log(`Claude:   ANTHROPIC_BASE_URL=${proxy.baseUrl}${http.apiKey ? " (requires the configured API key)" : " ANTHROPIC_AUTH_TOKEN=local claude"}`);
      log("Legacy routing can lower output limits and retry before the first token. Use --profile for scoped keys and hard budgets.");
    }
    // Channels that are used up or were replaced still hold a reserve until their sellers settle.
    const cleanup = channels
      .closeAll((url) => new SellerConnection(url), { onlyUnused: true })
      .catch((err: unknown) => log(`Old channels could not be closed: ${errorText(err)}`));
    const stopNotifications = profile && journal ? startNotifications(journal.db, log) : undefined;
    return {
      ...proxy,
      shutdown: async () => {
        try {
          await proxy.shutdown();
          await settledWithin([cleanup, channels.closings()], SHUTDOWN_CLOSE_MS);
        } finally {
          await stopNotifications?.();
          unregister();
          release();
        }
        const open = channels.all.length;
        if (open > 0) {
          log(`${open} channel(s) stay open for the next start. "${commands.vault("close")}" asks sellers to settle.`);
        }
      },
    };
  } catch (err) {
    release();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// vault
// ---------------------------------------------------------------------------

export async function cmdV2Vault(flags: Flags, positionals: string[], log: Log, gateway = false, program = "starcast"): Promise<number> {
  checkFlags(flags, VAULT_FLAGS, "vault");
  const [action, given, ...rest] = positionals;
  if (isOn(flags, "testnet")) {
    const channels = text(flags, "channels-contract", "STARCAST_V2_CHANNELS_CONTRACT_ID");
    const deposits = text(flags, "deposits-contract", "STARCAST_V2_DEPOSITS_CONTRACT_ID");
    if ((channels && channels !== V2_TESTNET.channelsContractId) || (deposits && deposits !== V2_TESTNET.depositsContractId) ||
        !isMarketNetwork(buildClient(flags).config)) {
      throw new Error("--testnet requires the public Starcast Testnet contracts and Circle USDC. Review your overrides.");
    }
    flags = new Map(flags);
    flags.set("channels-contract", V2_TESTNET.channelsContractId);
    flags.set("deposits-contract", V2_TESTNET.depositsContractId);
    if (action === "close" && !readDirectoryUrl(flags)) flags.set("directory", V2_TESTNET.directoryUrl);
  }
  // What was given is not repeated in any of these messages, as people paste their secret key by mistake.
  if (rest.length > 0) throw new Error('Unexpected argument. "starcast vault" takes a command and an amount.');
  const usdc = given ?? text(flags, "amount");
  if (usdc !== undefined && action !== "deposit" && action !== "withdraw") {
    throw new Error("This vault command takes no amount. Only deposit and withdraw do.");
  }
  for (const [flag, command] of Object.entries(VAULT_FLAG_OF)) {
    if (flags.has(flag) && action !== command) {
      throw new Error(`--${flag} works only with "vault ${command}".`);
    }
  }
  const commands = buyerCommands(flags, gateway, program);
  switch (action) {
    case "deposit": {
      if (usdc === undefined) throw new Error(`Say how much: ${commands.vault("deposit <usdc>")}.`);
      const stroops = amount(usdc, "The deposit");
      // Read before any money moves, as a value that is neither true nor false is an error.
      const skipApproval = isOn(flags, "no-approve-module");
      return withWallet(flags, log, async (settlement, autoFund) => {
        // Checks the contracts and their token before any USDC is bought or moved.
        await settlement.getConfig();
        await settlement.client.ensureSpendable(readWallet(flags), stroops, {
          autoFund,
          purpose: "The deposit",
          log,
        });
        const { value, txHash } = await settlement.deposit(stroops);
        log(`Added ${formatUsdc(stroops)}.`);
        if (txHash) log(`  ${txExplorerUrl(txHash)}`);
        logAccount(value, log, commands);
        if (skipApproval) {
          await logMissingApproval(settlement, log, commands);
          return 0;
        }
        try {
          await approveModule(settlement, log);
        } catch (err) {
          // The money has moved, so this must not look like a deposit that failed.
          log(`The deposit is made, but the channels contract is not approved yet: ${errorText(err)}`);
          log(`Run "${commands.vault("approve-module")}" to try that part again.`);
          return 1;
        }
        return 0;
      });
    }

    case "withdraw":
      readWallet(flags);
      return withWallet(flags, log, async (settlement) => {
        const account = await settlement.getBuyerAccount();
        const stroops = usdc === undefined ? (account?.availableStroops ?? 0n) : amount(usdc, "The amount");
        if (!account || stroops === 0n) {
          log("Nothing is free to withdraw.");
          logAccount(account, log, commands);
          return 1;
        }
        const { value, txHash } = await settlement.withdraw(stroops);
        log(`Withdrew ${formatUsdc(stroops)} to ${settlement.address}.`);
        if (txHash) log(`  ${txExplorerUrl(txHash)}`);
        logAccount(value, log, commands);
        return 0;
      });

    case "status": {
      const settlement = buildSettlement(flags, readWallet(flags), buildClient(flags));
      log(`Buyer:    ${settlement.address}`);
      log(`          ${accountExplorerUrl(settlement.address)}`);
      logAccount(await settlement.getBuyerAccount(), log, commands);
      await logMissingApproval(settlement, log, commands);
      const states = new FileChannelStore(settlement).load();
      const records = await Promise.all(states.map((state) => settlement.getChannel(state.channel_id)));
      states.forEach((state, i) => {
        const record = records[i];
        const reserved = formatUsdc(record?.reservedStroops ?? BigInt(state.reserved_stroops));
        const spent = formatUsdc(BigInt(state.voucher?.cumulative_amount_stroops ?? "0"));
        log(`Channel ${state.channel_id}`);
        log(`  seller ${state.seller_id}`);
        log(`  ${record?.status ?? "not on the ledger"}, ${state.use}: ${spent} of ${reserved} spent`);
      });
      return 0;
    }

    case "close":
      readWallet(flags);
      return closeChannels(flags, log, commands);

    case "finalize":
      readWallet(flags);
      return finalizeChannels(flags, log);

    case "approve-module":
      readWallet(flags);
      return withWallet(flags, log, async (settlement) => {
        await approveModule(settlement, log);
        log("Sellers can open channels with the reserves you sign.");
        return 0;
      });

    case "revoke-module":
      readWallet(flags);
      return withWallet(flags, log, async (settlement) => {
        const contract = settlement.domain.channelsContractId;
        if (!(await settlement.isModuleApproved())) {
          log(`Channels contract ${contract} is not approved.`);
          return 0;
        }
        const { txHash } = await settlement.revokeModuleApproval();
        log(`Channels contract ${contract} can open no new channel from your deposit.`);
        log("Channels that are open still settle, and can grow if you sign for it.");
        if (txHash) log(`  ${txExplorerUrl(txHash)}`);
        return 0;
      });

    case "bump-nonce": {
      readWallet(flags);
      const wanted = text(flags, "floor");
      if (flags.has("floor") && wanted === undefined) throw new Error("--floor needs a number.");
      const floor = wanted === undefined ? null : readDecimal(wanted, "--floor", MAX_U64);
      return withWallet(flags, log, async (settlement) => {
        const account = await settlement.getBuyerAccount();
        if (!account) {
          logAccount(account, log, commands);
          return 1;
        }
        const current = account.reserveNonceFloor;
        const next = floor ?? current + 1n;
        if (next <= current) throw new Error(`--floor must be above the current floor, ${current}.`);
        const { value, txHash } = await settlement.bumpNonceFloor(next);
        log(`Nonce floor: ${value.reserveNonceFloor}. Signed reserves that no seller has opened are void.`);
        if (txHash) log(`  ${txExplorerUrl(txHash)}`);
        return 0;
      });
    }

    default:
      throw new Error(
        `${action === undefined ? "Say what to do" : "Unknown vault command"}. Use deposit, status, withdraw, close, finalize, approve-module, revoke-module or bump-nonce.`,
      );
  }
}

async function closeChannels(flags: Flags, log: Log, commands: BuyerCommands): Promise<number> {
  const wanted = text(flags, "channel");
  const directoryUrl = readDirectoryUrl(flags);
  const force = isOn(flags, "force");
  return withWallet(flags, log, async (settlement) => {
    const { channels, release } = await openChannels(settlement, { log, ...(directoryUrl ? { directoryUrl } : {}) });
    try {
      // Loading has compared them with the ledger. What is not on it holds no reserve.
      const chosen = channels.all.filter(({ id, state }) => state.opened && (!wanted || id === wanted));
      if (chosen.length === 0) {
        log(wanted ? "No saved channel has the ID in --channel." : "No channel is open.");
        return wanted ? 1 : 0;
      }
      let left = 0;
      for (const channel of chosen) {
        const result = await channels.close(channel, new SellerConnection(channel.state.base_url));
        if (result.outcome !== "unreachable") {
          log(`Channel ${channel.id}: ${result.outcome}, ${formatUsdc(result.spentStroops)} paid.`);
          continue;
        }
        left += 1;
        log(`Channel ${channel.id}: the seller did not settle (${result.detail}).`);
        if (!force) continue;
        const record = await settlement.getChannel(channel.id);
        if (record?.status !== "active") continue;
        const { value, txHash } = await settlement.requestClose(channel.id);
        const { closeTimeoutLedgers } = await settlement.getConfig();
        log(`  Asked the ledger to close it. "${commands.vault("finalize", channel.id)}" works from ledger ${refundLedger(value, closeTimeoutLedgers)}.`);
        if (txHash) log(`  ${txExplorerUrl(txHash)}`);
      }
      if (left > 0 && !force) {
        log("Try again later, or use --force to close without the seller.");
      }
      return left > 0 ? 1 : 0;
    } finally {
      release();
    }
  });
}

async function finalizeChannels(flags: Flags, log: Log): Promise<number> {
  const wanted = text(flags, "channel");
  return withWallet(flags, log, async (settlement) => {
    // Loading drops channels that are closed already.
    const { channels, release } = await openChannels(settlement, { log });
    try {
      const chosen = channels.all.filter(({ id }) => !wanted || id === wanted);
      if (chosen.length === 0) {
        log("No channel holds a reserve.");
        return 0;
      }
      const [ledger, { closeTimeoutLedgers }] = await Promise.all([
        settlement.getLedger(),
        settlement.getConfig(),
      ]);
      let failed = 0;
      for (const { id } of chosen) {
        const record = await settlement.getChannel(id);
        if (!record) {
          log(`Channel ${id}: not on the ledger, so it holds nothing.`);
          continue;
        }
        const from = refundLedger(record, closeTimeoutLedgers);
        if (ledger < from) {
          log(`Channel ${id}: can be refunded from ledger ${from}, in about ${Math.ceil(((from - ledger) * 5) / 60)} minutes.`);
          continue;
        }
        try {
          const { txHash } = await settlement.finalizeTimeoutClose(id);
          channels.forget(id);
          log(`Channel ${id}: ${formatUsdc(record.reservedStroops)} is free again.`);
          if (txHash) log(`  ${txExplorerUrl(txHash)}`);
        } catch (err) {
          failed += 1;
          log(`Channel ${id}: ${errorText(err)}`);
        }
      }
      return failed > 0 ? 1 : 0;
    } finally {
      release();
    }
  });
}
