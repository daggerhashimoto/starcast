/** The `starcast v2-proxy` and `starcast v2-vault` commands. */

import { randomUUID } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { accountExplorerUrl, formatUsdc, txExplorerUrl, usdcToUnits } from "./config.js";
import { claimLiveChannel, readSavedWalletSecret, releaseLiveChannel } from "./pending_open_store.js";
import { SECRET_MODES } from "./privacy.js";
import type { ProxyHttpOptions } from "./proxy.js";
import { openClientWallet } from "./session.js";
import {
  BuyerChannels,
  DEFAULT_MAX_RESERVE_STROOPS,
  DEFAULT_RESERVE_STROOPS,
  FileChannelStore,
  channelStoreKey,
  errorText,
} from "./v2_channel.js";
import { SellerConnection, readBaseUrl } from "./v2_protocol.js";
import { type RunningV2Proxy, parsePrice, startV2Proxy } from "./v2_proxy.js";
import { DirectoryDiscoveryAdapter, ROUTE_MODES, V2Router } from "./v2_router.js";
import {
  type BuyerAccount,
  SorobanV2SettlementAdapter,
  StarcastV2ContractClient,
  refundLedger,
} from "./v2_settlement.js";
import { readOneOf } from "./v2_wire.js";

export type Flags = Map<string, string | boolean>;
type Log = (line?: string) => void;

const NETWORK_FLAGS = [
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
  "host",
  "port",
  "api-key",
  "cors-origin",
  "allow-origin",
];
const VAULT_FLAGS = [...NETWORK_FLAGS, "amount", "channel", "force"];

export const V2_HELP = `  starcast v2-vault deposit <usdc>          Add to the deposit that all sellers are paid from
  starcast v2-vault status                  Show the deposit and the open channels
  starcast v2-vault withdraw [<usdc>]       Take back what is not reserved (default: all of it)
  starcast v2-vault close [--force]         Ask sellers to settle now. With --force, start a close on
                                            the ledger for those that do not answer
  starcast v2-vault finalize                Get back the reserves whose time is up
  starcast v2-proxy --directory <url>       Serve /v1/chat/completions, /v1/responses, /v1/messages
                                            and /v1/models on http://127.0.0.1:8377

  --channels-contract <C...>  starcast-channels ID (or set STARCAST_V2_CHANNELS_CONTRACT_ID)
  --deposits-contract <C...>  Also check that it uses this starcast-deposits contract
  --channel <id>              With close or finalize: only this channel
  --directory <url>           Where to find sellers (or set STARCAST_DIRECTORY_URL)
  --mode <mode>               cheapest, fastest, balanced or tee_only (default: balanced)
  --model <id>                Used when a client asks for a model that nobody sells
  --secrets <mode>            mask: swap API keys and other secrets for placeholders and put them
                              back in the reply (default). block: refuse such prompts. off
  --max-price-input <usd>     Most to pay per million input tokens; also --max-price-output
  --reserve-usdc <usdc>       Reserved for a seller at a time (default: ${formatUsdc(DEFAULT_RESERVE_STROOPS)})
  --max-reserve-usdc <usdc>   Most reserved for one seller (default: ${formatUsdc(DEFAULT_MAX_RESERVE_STROOPS)})
  --allow-local-sellers       Accept sellers on local addresses (development only)
  Also --host, --port, --api-key, --cors-origin, --wallet, --rpc-url and --token-contract as above`;

/** An ignored flag could cost money, so an unknown one is an error. */
function checkFlags(flags: Flags, known: string[], command: string): void {
  for (const flag of flags.keys()) {
    if (!known.includes(flag)) throw new Error(`"starcast ${command}" has no option --${flag}.`);
  }
}

function text(flags: Flags, name: string, env?: string): string | undefined {
  const value = flags.get(name);
  return (typeof value === "string" ? value.trim() : "") || (env && process.env[env]?.trim()) || undefined;
}

function amount(raw: string, label: string): bigint {
  const units = usdcToUnits(raw);
  if (units <= 0n) throw new Error(`${label} must be above 0 USDC.`);
  return units;
}

function buildClient(flags: Flags): StarcastV2ContractClient {
  return new StarcastV2ContractClient({
    rpcUrl: text(flags, "rpc-url"),
    tokenContractId: text(flags, "token-contract"),
  });
}

function buildSettlement(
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

/**
 * The wallet, without its lock. Enough to sign and to read: only commands that send transactions
 * need the lock. So a deposit can be made while the proxy runs.
 */
function readWallet(flags: Flags): Keypair {
  const secret = text(flags, "wallet", "STARCAST_WALLET_SECRET") ?? readSavedWalletSecret();
  if (!secret) {
    throw new Error('There is no wallet yet. Run "starcast v2-vault deposit <usdc>" first, or pass --wallet.');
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
      text(flags, "wallet", "STARCAST_WALLET_SECRET"),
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
  options: { reserveStroops?: bigint; maxReserveStroops?: bigint; log: Log },
): Promise<{ channels: BuyerChannels; release: () => void }> {
  const key = `v2:${channelStoreKey(settlement)}`;
  const session = randomUUID();
  await claimLiveChannel(key, session, 0n, null, "The channel state of this wallet");
  const release = () => releaseLiveChannel(key, session);
  try {
    const channels = new BuyerChannels({ settlement, store: new FileChannelStore(settlement), ...options });
    await channels.load();
    return { channels, release };
  } catch (err) {
    release();
    throw err;
  }
}

function logAccount(account: BuyerAccount | null, log: Log): void {
  if (!account) {
    log('No deposit yet. Make one with "starcast v2-vault deposit <usdc>".');
    return;
  }
  log(`Deposit:  ${formatUsdc(account.availableStroops)} free, ${formatUsdc(account.lockedStroops)} reserved`);
}

// ---------------------------------------------------------------------------
// v2-proxy
// ---------------------------------------------------------------------------

export async function openV2Proxy(flags: Flags, http: ProxyHttpOptions, log: Log): Promise<RunningV2Proxy> {
  checkFlags(flags, PROXY_FLAGS, "v2-proxy");
  const directory = text(flags, "directory", "STARCAST_DIRECTORY_URL");
  if (!directory) throw new Error("Pass --directory <url> or set STARCAST_DIRECTORY_URL.");
  const directoryUrl = readBaseUrl(directory, "--directory", { allowLocal: true });
  const mode = readOneOf(text(flags, "mode") ?? "balanced", "--mode", ROUTE_MODES);
  const secretMode = readOneOf(text(flags, "secrets") ?? "mask", "--secrets", SECRET_MODES);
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

  const settlement = buildSettlement(flags, readWallet(flags), buildClient(flags));
  // Fails now, and not at the first request, if the contracts are not the ones this client pays in.
  await settlement.getConfig();
  const { channels, release } = await openChannels(settlement, { reserveStroops, maxReserveStroops, log });
  try {
    const router = new V2Router({
      discovery: new DirectoryDiscoveryAdapter(directoryUrl, {
        allowLocalEndpoints: flags.get("allow-local-sellers") === true,
      }),
      channels,
      chain: settlement.chain,
      mode,
      log,
      ...(defaultModel ? { defaultModel } : {}),
      ...(maxPriceInput ? { maxPriceInputNusd: parsePrice(maxPriceInput, "--max-price-input") } : {}),
      ...(maxPriceOutput ? { maxPriceOutputNusd: parsePrice(maxPriceOutput, "--max-price-output") } : {}),
    });
    const proxy = await startV2Proxy({
      router,
      secretMode,
      log,
      ...(http.host ? { host: http.host } : {}),
      ...(http.port === undefined ? {} : { port: http.port }),
      ...(http.apiKey ? { apiKey: http.apiKey } : {}),
      ...(http.allowedOrigins ? { allowedOrigins: http.allowedOrigins } : {}),
    });
    log(`Buyer:    ${settlement.address}`);
    logAccount(await settlement.getBuyerAccount().catch(() => null), log);
    log(`Routing:  ${mode}, sellers from ${directoryUrl}`);
    log(`Secrets:  ${secretMode}`);
    log(`OpenAI:   OPENAI_BASE_URL=${proxy.baseUrl}/v1`);
    log(`Claude:   ANTHROPIC_BASE_URL=${proxy.baseUrl} ANTHROPIC_AUTH_TOKEN=${http.apiKey ? "<your key>" : "local"} claude`);
    // Channels that are used up or were replaced still hold a reserve until their sellers settle.
    const cleanup = channels.closeAll((url) => new SellerConnection(url), { onlyUnused: true });
    return {
      ...proxy,
      shutdown: async () => {
        try {
          await proxy.shutdown();
          await cleanup;
        } finally {
          release();
        }
        const open = channels.all.length;
        if (open > 0) {
          log(`${open} channel(s) stay open for the next start. "starcast v2-vault close" settles them now.`);
        }
      },
    };
  } catch (err) {
    release();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// v2-vault
// ---------------------------------------------------------------------------

export async function cmdV2Vault(flags: Flags, positionals: string[], log: Log): Promise<number> {
  checkFlags(flags, VAULT_FLAGS, "v2-vault");
  const [action, given, ...rest] = positionals;
  if (rest.length > 0) throw new Error(`Unexpected "${rest.join(" ")}".`);
  const usdc = given ?? text(flags, "amount");
  if (usdc !== undefined && action !== "deposit" && action !== "withdraw") {
    throw new Error(`"v2-vault ${action}" takes no amount.`);
  }
  switch (action) {
    case "deposit": {
      if (usdc === undefined) throw new Error("Say how much: starcast v2-vault deposit <usdc>.");
      const stroops = amount(usdc, "The deposit");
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
        logAccount(value, log);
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
          logAccount(account, log);
          return 1;
        }
        const { value, txHash } = await settlement.withdraw(stroops);
        log(`Withdrew ${formatUsdc(stroops)} to ${settlement.address}.`);
        if (txHash) log(`  ${txExplorerUrl(txHash)}`);
        logAccount(value, log);
        return 0;
      });

    case "status": {
      const settlement = buildSettlement(flags, readWallet(flags), buildClient(flags));
      log(`Buyer:    ${settlement.address}`);
      log(`          ${accountExplorerUrl(settlement.address)}`);
      logAccount(await settlement.getBuyerAccount(), log);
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
      return closeChannels(flags, log);

    case "finalize":
      readWallet(flags);
      return finalizeChannels(flags, log);

    default:
      throw new Error(
        `Unknown v2-vault command "${action ?? ""}". Use deposit, status, withdraw, close or finalize.`,
      );
  }
}

async function closeChannels(flags: Flags, log: Log): Promise<number> {
  const wanted = text(flags, "channel");
  return withWallet(flags, log, async (settlement) => {
    const { channels, release } = await openChannels(settlement, { log });
    try {
      // Loading has compared them with the ledger. What is not on it holds no reserve.
      const chosen = channels.all.filter(({ id, state }) => state.opened && (!wanted || id === wanted));
      if (chosen.length === 0) {
        log(wanted ? `No saved channel ${wanted}.` : "No channel is open.");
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
        if (flags.get("force") !== true) continue;
        const record = await settlement.getChannel(channel.id);
        if (record?.status !== "active") continue;
        const { value, txHash } = await settlement.requestClose(channel.id);
        const { closeTimeoutLedgers } = await settlement.getConfig();
        log(`  Asked the ledger to close it. "v2-vault finalize" works from ledger ${refundLedger(value, closeTimeoutLedgers)}.`);
        if (txHash) log(`  ${txExplorerUrl(txHash)}`);
      }
      if (left > 0 && flags.get("force") !== true) {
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
