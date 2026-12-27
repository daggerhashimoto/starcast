#!/usr/bin/env node
/**
 * `starcast` — Verifiable Pay-Per-Token AI Streaming CLI
 * over Stellar Protocol 30 ("Bell") MPP Payment Channels + Protocol 25 ("X-Ray")
 * native BN254 Poseidon2 OpML Fraud Proofs (`docs/SPEC.md`).
 */

import { Keypair } from "@stellar/stellar-sdk";
import {
  MAX_REPLY_TOKENS,
  MAX_VOUCHER_CADENCE,
  MIN_VOUCHER_CADENCE,
  TESTNET_DEFAULTS,
  accountExplorerUrl,
  contractExplorerUrl,
  coordinatorUrlFor,
  formatPricePerToken,
  formatUsdc,
  formatUsdcUnits,
  shortHex,
  txExplorerUrl,
  usdcToUnits,
} from "./config.js";
import {
  PaymentTokenError,
  assertHostPaymentToken,
  fetchMppDisputeBundle,
  fetchMppInfo,
  postMppVoucher,
  probeMpp402,
  requireMidLayerProof,
  streamMppInference,
  type MppProviderInfo,
  type MppReceiptEvent,
} from "./mpp.js";
import { formatPrivacyWarning, scanPromptForSecrets } from "./shared/privacy.js";
import { readSavedWalletSecret } from "./pending_open_store.js";
import {
  startStarcastProxy,
  startStarcastVaultProxy,
  type VaultProxyServerOptions,
} from "./proxy.js";
import type { ProxyHttpOptions } from "./shared/http.js";
import {
  PROXY_TTL_LEDGERS,
  errorMessage,
  isUnverifiedRelayProvider,
  modelMaxOutputTokens,
  providerMaxNewTokens,
} from "./session.js";
import {
  SorobanCallError,
  StellarMppClient,
  StellarVaultClient,
  fundWithFriendbot,
  resolveOrCreateWallet,
} from "./stellar.js";
import { optionText, programCommand, redactSecrets } from "./shared/safe_text.js";
import { StreamTurnValidator } from "./stream_validator.js";
import {
  MppVaultSession,
  VaultCoordinatorClient,
  readCoordinatorInfo,
  type VaultLockedLease,
  type VaultSessionOptions,
} from "./vault.js";
import { terminalAsk } from "./v2_account.js";
import { V2_HELP, cmdV2Vault, openV2Proxy } from "./v2_cli.js";
import { cmdInit } from "./v2_init.js";
import { DEFAULT_V2_PORT } from "./v2_proxy.js";
import { SELL_HELP, cmdSell } from "./v2_sell.js";
import { VAULT_VECTORS, checkVaultVectors } from "./vault_vectors.js";
import {
  VOUCHER_DOMAIN_TAG,
  VOUCHER_PREIMAGE_LEN,
  VOUCHER_V2_DOMAIN_TAG,
  VOUCHER_V2_PREIMAGE_LEN,
  ZERO_HASH_32_HEX,
  buildVoucherPreimage,
  buildVoucherPreimageV2,
  bytesToHex,
  keypairRawPublicKeyHex,
  networkIdHexFromPassphrase,
  resolveVoucherVersion,
  sha256Hex,
  signVoucher,
  verifyVoucher,
  type SignedVoucher,
} from "./voucher.js";

// ---------------------------------------------------------------------------
// Minimal ANSI Color Helper (auto-disabled for non-TTY or NO_COLOR)
// ---------------------------------------------------------------------------

let colorEnabled = Boolean(process.stderr.isTTY) && !process.env.NO_COLOR;
let stdoutColorEnabled = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

const c = {
  reset: (s: string, out = false) =>
    (out ? stdoutColorEnabled : colorEnabled) ? `${s}\x1b[0m` : s,
  bold: (s: string, out = false) =>
    (out ? stdoutColorEnabled : colorEnabled) ? `\x1b[1m${s}\x1b[0m` : s,
  dim: (s: string, out = false) =>
    (out ? stdoutColorEnabled : colorEnabled) ? `\x1b[2m${s}\x1b[0m` : s,
  cyan: (s: string, out = false) =>
    (out ? stdoutColorEnabled : colorEnabled) ? `\x1b[36m${s}\x1b[0m` : s,
  green: (s: string, out = false) =>
    (out ? stdoutColorEnabled : colorEnabled) ? `\x1b[32m${s}\x1b[0m` : s,
  yellow: (s: string, out = false) =>
    (out ? stdoutColorEnabled : colorEnabled) ? `\x1b[33m${s}\x1b[0m` : s,
  red: (s: string, out = false) =>
    (out ? stdoutColorEnabled : colorEnabled) ? `\x1b[31m${s}\x1b[0m` : s,
  magenta: (s: string, out = false) =>
    (out ? stdoutColorEnabled : colorEnabled) ? `\x1b[35m${s}\x1b[0m` : s,
  think: (s: string) => (stdoutColorEnabled ? `\x1b[2;36m${s}\x1b[0m` : s),
};

function log(msg = ""): void {
  process.stderr.write(`${redactSecrets(msg)}\n`);
}

function section(title: string): void {
  log(`\n${c.bold(c.cyan(`=== ${title} ===`))}`);
}

// ---------------------------------------------------------------------------
// Zero-Dependency Argv Parser
// ---------------------------------------------------------------------------

interface ParsedArgs {
  command: string;
  flags: Map<string, string | boolean>;
  positionals: string[];
}

const BOOLEAN_FLAGS = new Set([
  "help",
  "h",
  "strict-vouchers",
  "simulate-fraud",
  "no-onchain",
  "eager-open",
  "new-channel",
  "allow-sensitive",
  "allow-client-privacy-override",
  "allow-unauthenticated-topup",
  "allow-unauthenticated-withdraw",
  "vault",
  "finalize",
  "exit-if-unreachable",
  "force",
  "allow-local-sellers",
  "require-e2ee",
  "no-approve-module",
  "non-interactive",
  "dry-run",
  "write-only",
  "no-color",
  "version",
  "v",
]);

function parseArgv(argv: string[]): ParsedArgs {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        const key = arg.slice(2, eqIdx);
        const val = arg.slice(eqIdx + 1);
        flags.set(key, val);
      } else {
        const key = arg.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags.set(key, true);
        } else {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith("--")) {
            throw new Error(`Missing value for ${optionText(key, "an option")}`);
          }
          flags.set(key, next);
          i++;
        }
      }
    } else if (arg === "-h") {
      flags.set("help", true);
    } else if (arg === "-v") {
      flags.set("version", true);
    } else {
      positionals.push(arg);
    }
  }

  const command = positionals[0] ?? "help";
  return { command, flags, positionals: positionals.slice(1) };
}

function getStringFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const v = flags.get(key);
  if (typeof v === "string") return v;
  return undefined;
}

function getBoolFlag(flags: Map<string, string | boolean>, key: string): boolean {
  const v = flags.get(key);
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return v.toLowerCase() === "true" || v === "1";
  return false;
}

function getNumberFlag(
  flags: Map<string, string | boolean>,
  key: string,
  fallback: number,
): number {
  const raw = getStringFlag(flags, key);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid value for --${key}: expected a number.`);
  }
  return parsed;
}

function quantSchemeName(scheme: number): string {
  if (scheme === 0) return "TERNARY_158";
  if (scheme === 1) return "INT8";
  if (scheme === 2) return "INT4";
  return `SCHEME_${scheme}`;
}

function printHelp(): void {
  const helpText = `
${c.bold("starcast")} v0.1.0 — Verifiable Pay-Per-Token AI Streaming over Stellar Protocol 30 MPP

${c.bold("USAGE")}
  starcast <command> [options]

${c.bold("COMMANDS")}
  init            Set up a buyer in one go: wallet, test money, deposit, and what to point your tools at
  sell            Sell the model that runs on this machine (Ollama, LM Studio, vLLM, SGLang) or an API
  proxy           Run a local OpenAI- and Anthropic-compatible proxy that picks among many sellers
  vault           Deposit, inspect, withdraw and settle the USDC that the proxy pays sellers from
                  (v2-proxy and v2-vault are older names for these two)

${c.bold("V1 COMMANDS")} (one provider per payment channel, or the first vault contract)
  info            Query provider /api/mpp/info & verify canonical weights_root against opml-judge v2
  stream          Pay-per-token SSE stream over a Stellar MPP channel (+ optional --simulate-fraud)
  v1-proxy        Run a local OpenAI-compatible HTTP/SSE proxy backed by 1 Stellar MPP channel
                  (or, with --vault, by 1 vault that pays many providers)
  v1-vault        Open, inspect, top up, withdraw from or exit a v1 payment vault
  channel         Inspect a live MPP payment channel on Stellar Testnet
  refund          Get an expired channel's deposit back, or finish a close already under way
  check-voucher   Run self-test verifying v1 (120B), v2 (184B) & vault preimages & Ed25519 parity

${c.bold("BUYING AND SELLING")} (one deposit for all sellers in a directory, one payment channel for each)
${V2_HELP}

${c.bold("V1-PROXY OPTIONS")}
  --host <addr>             Bind address for local proxy (default: 127.0.0.1)
  --port <n>                Listen port for local proxy (default: 8080)
  --model <id>              Default model alias for multi-model relays (sets opening channel price)
  --legacy-v1-contract      Force legacy v1 open_channel instead of v2 open_relay_channel on Tier B
  --eager-open              Open the on-chain MPP channel at startup instead of on first request
  --resume-open-tx <hash>   Resume a previously submitted open_channel transaction hash (64 hex)
  --resume-channel <id>     Resume this channel (by default a matching open channel is reused)
  --new-channel             Always fund a new channel
  --ttl-ledgers <n>         Channel lifetime in ~5s ledgers (default: ${PROXY_TTL_LEDGERS}, about 24h)
  --stream-timeout <s>      Give up on a provider that is silent for this long (default: 90)
  --api-key <key>                 Require this key from clients; needed when --host is not loopback
  --cors-origin <urls>            Comma-separated web origins allowed to call the proxy (alias: --allow-origin)
  --allow-client-privacy-override Allow X-Starcast-Allow-Sensitive header to override Secret/PII Guard
  --allow-unauthenticated-topup   Allow POST /v1/mpp/topup without --api-key on loopback
  --max-topup-usdc <usdc>         Max USDC per POST /v1/mpp/topup call (default: ${TESTNET_DEFAULTS.defaultMaxTopUpUsdc})
  --max-price <units>             Refuse providers charging more per token, in units of 0.0000001 USDC

${c.bold("V1-VAULT")} (one balance for many providers; switching between them needs no transaction)
  starcast v1-vault open --budget <usdc> [--challenge-window <ledgers>]
  starcast v1-vault status --vault-id <id> [--coordinator <url>]
  starcast v1-vault topup --vault-id <id> --amount <usdc>
  starcast v1-vault withdraw --vault-id <id> [--amount <usdc>] [--coordinator <url>] [--exit-if-unreachable]
  starcast v1-vault exit --vault-id <id> [--finalize]
  starcast v1-proxy --vault --coordinator <url> --provider <url>,<url>...

  --vault                   Pay from a vault; reuses the wallet's open vault, or opens one with --budget
  --vault-id <id>           Use this vault (implies --vault)
  --vault-contract <C...>   mpp-vault contract ID (or set VAULT_CONTRACT_ID)
  --coordinator <url>       Lease Coordinator URL (or set VAULT_COORDINATOR_URL)
  --provider <urls>         With --vault: comma-separated; the first one that has a model serves it
  --challenge-window <n>    Ledgers a provider's claim waits before it settles (default: ${TESTNET_DEFAULTS.defaultChallengeWindowLedgers})
  --exit-if-unreachable     If the Coordinator gives no answer, start the exit that needs only your
                            wallet. This cannot be undone: the vault pays nobody after that
  --finalize                Collect the balance after the exit has unlocked
  --allow-unauthenticated-withdraw
                            Allow POST /v1/mpp/vault/withdraw without --api-key on loopback

${c.bold("STREAM AND V1-PROXY OPTIONS")}
  --provider <url>          Provider base URL (default: ${TESTNET_DEFAULTS.defaultProviderUrl})
  --model <id>              Target model alias or Bedrock model ID (for multi-model relays)
  --prompt <text>           Prompt text to stream (required; use "-" to read from stdin)
  --budget <usdc>           Max USDC locked in MPP channel (default: ${TESTNET_DEFAULTS.defaultBudgetUsdc})
  --max-price <units>       Refuse providers charging more per token, in units of 0.0000001 USDC
  --max-tokens <n>          Maximum tokens to generate, 1..${MAX_REPLY_TOKENS} (clamped to model cap; default: ${TESTNET_DEFAULTS.defaultMaxTokens})
  --cadence <n>             Tokens per off-chain Ed25519 voucher, ${MIN_VOUCHER_CADENCE}..${MAX_VOUCHER_CADENCE} (default: ${TESTNET_DEFAULTS.defaultVoucherCadence})
  --strict-vouchers         Require server-side pause until each cumulative voucher verifies
  --simulate-fraud          Inject bait-and-switch fault, run 5-round P25 Poseidon2 bisection,
                            slash rogue provider on opml-judge v2 & claim 100% channel refund
  --fraud-layer <n>         Layer index for fraud injection, 0..47 (default: 29)
  --fraud-row <n>           Row index for fraud injection, 0..2047 (default: 412)
  --fraud-delta <n>         Quantized INT8 output delta for fraud injection (default: 500)
  --wallet <S...>           Client Stellar Testnet secret key. It needs a USDC trustline and enough
                            USDC; nothing is bought for it. Default: a new wallet funded with test XLM
                            by Friendbot that swaps it for ${TESTNET_DEFAULTS.walletUsdcTarget} USDC (the proxy saves and reuses it)
  --provider-wallet <S...>  Provider secret key (enables instant cooperative_close / initiate_close)
  --provider-address <G...> Override provider Stellar address for open_channel
  --legacy-v1-contract      Force legacy v1 open_channel instead of v2 open_relay_channel on Tier B
  --unilateral-relay        Settle Tier B channel via initiate_relay_close + settle_channel (requires --provider-wallet)
  --allow-sensitive         Override client-side Secret/PII Guard warning on Open Tier host
  --no-onchain              Skip Friendbot & Soroban txs (local HTTP 402 + SSE + Ed25519 test mode)

${c.bold("SECRETS FROM THE ENVIRONMENT")} (flags are visible to other users in the process list)
  STARCAST_WALLET_SECRET, STARCAST_PROVIDER_WALLET_SECRET, STARCAST_PROXY_API_KEY

${c.bold("NETWORK OVERRIDES (DEFAULTS = STELLAR TESTNET PROTOCOL 30 'BELL')")}
  --rpc-url <url>           Soroban RPC URL (default: ${TESTNET_DEFAULTS.rpcUrl})
  --channel-contract <C...> mpp-stream-channel ID (default: ${TESTNET_DEFAULTS.mppChannelId})
  --judge-contract <C...>   opml-judge v2 ID (default: ${TESTNET_DEFAULTS.opmlJudgeV2Id})
  --token-contract <C...>   Payment token SAC ID (default: Testnet USDC ${TESTNET_DEFAULTS.tokenContractId});
                            set STARCAST_ASSET_CODE and STARCAST_ASSET_ISSUER to match a different token

${c.bold("EXAMPLES")}
  starcast init

  starcast vault status

  starcast info --provider ${TESTNET_DEFAULTS.defaultProviderUrl}

  starcast stream \\
    --provider ${TESTNET_DEFAULTS.defaultProviderUrl} \\
    --budget 2 --max-tokens 96 \\
    --prompt "Explain Stellar Protocol 30 MPP payment channels in 3 concise bullets."

  starcast stream \\
    --provider ${TESTNET_DEFAULTS.defaultProviderUrl} \\
    --budget 2 --max-tokens 96 --simulate-fraud \\
    --prompt "Audit a Soroban withdraw function missing require_auth()."

  starcast v1-proxy --budget 5 --port 8080

  starcast v1-proxy --vault --budget 5 --coordinator https://coordinator.example \\
    --vault-contract C... --provider https://tier-a.example,https://tier-b.example

  starcast refund --id 42

  starcast check-voucher
`;
  process.stdout.write(`${helpText.trimStart()}\n`);
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8").trim()));
    process.stdin.on("error", reject);
  });
}

function buildStellarClient(flags: Map<string, string | boolean>): StellarMppClient {
  return new StellarMppClient({
    rpcUrl: getStringFlag(flags, "rpc-url"),
    mppChannelId: getStringFlag(flags, "channel-contract"),
    opmlJudgeV2Id: getStringFlag(flags, "judge-contract"),
    tokenContractId: getStringFlag(flags, "token-contract"),
  });
}

function parseOptionalMaxPrice(flags: Map<string, string | boolean>): bigint | undefined {
  const raw = getStringFlag(flags, "max-price");
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed) || BigInt(trimmed) <= 0n) {
    throw new Error("Invalid --max-price value: expected a positive whole number of units (1 unit = 0.0000001 USDC).");
  }
  return BigInt(trimmed);
}

// ---------------------------------------------------------------------------
// Command: `info`
// ---------------------------------------------------------------------------

async function cmdInfo(flags: Map<string, string | boolean>): Promise<number> {
  const providerUrl = getStringFlag(flags, "provider") || TESTNET_DEFAULTS.defaultProviderUrl;
  const noOnchain = getBoolFlag(flags, "no-onchain");
  const stellar = buildStellarClient(flags);

  section("Provider Discovery (/api/mpp/info)");
  const info = await fetchMppInfo(providerUrl);

  const advertisedChannelContract = info.channel_contract_id || "";
  const advertisedJudgeContract = info.opml_judge_id || "";
  const channelContract = stellar.config.mppChannelId;
  const judgeContract = stellar.config.opmlJudgeV2Id;

  const unverifiedRelay = isUnverifiedRelayProvider(info);
  log(`Provider URL      : ${c.bold(providerUrl)}`);
  log(`Protocol          : ${info.protocol} (Stellar Protocol ${info.protocol_version})`);
  log(`Ready / Mode      : ${info.ready ? c.green("READY") : c.yellow("LOADING")} | ${info.mock_mode ? c.yellow("MOCK_MODE") : c.green("LIVE")} (${info.gpu_name})`);
  log(`Verification Mode : ${unverifiedRelay ? c.yellow("UNVERIFIED_RELAY (Tier B — no opml-judge fraud proofs)") : c.green("OPML_POSEIDON2 (Tier A)")}`);
  log(`Voucher Wire      : v${info.voucher_version ?? 1} (${(info.voucher_version ?? 1) === 2 ? "184B BTSR_MPP_VOUCH_2 domain-separated" : "120B BTSR_MPP_VOUCH_1 legacy"})${info.settlement_mode ? ` | Settlement: ${info.settlement_mode}` : ""}`);
  if (info.bedrock_region) {
    log(`Bedrock Region    : ${info.bedrock_region}`);
  }
  log(`Provider Address  : ${info.provider_address}`);
  log(`Model Slot #${info.model_slot}     : ${c.bold(info.model_id)} (${info.num_layers} layers, d=${info.d_model}, ${quantSchemeName(info.quant_scheme)})`);
  log(`Weights Root      : ${c.cyan(info.weights_root)}`);
  log(`Price / Token     : ${formatPricePerToken(info.price_per_token_stroops)} [${info.price_per_token_stroops} units] | Cadence: every ${info.voucher_cadence_tokens} tokens`);
  log(`Payment Token     : ${info.token_contract_id ? `${info.asset_code ?? "?"} ${info.token_contract_id}` : c.yellow("not advertised (older gateway that charges in XLM)")}`);
  log(`Ed25519 Backend   : ${info.ed25519_backend}`);
  log(`Privacy Tier      : ${c.yellow(info.privacy_tier)} — ${info.privacy_note}`);
  if (info.models && info.models.length > 0) {
    log(`Advertised Models : ${info.models.length} allowlisted models`);
    for (const m of info.models) {
      const ctx = m.max_context_tokens ? `${Math.round(m.max_context_tokens / 1000)}k ctx` : "";
      const access = m.access_type ?? "";
      const priceLabel =
        typeof m.price_per_token_stroops === "number"
          ? formatPricePerToken(m.price_per_token_stroops)
          : "";
      log(`  - ${c.bold(m.id)} -> ${m.bedrock_model_id ?? m.id} [${[access, ctx, priceLabel].filter(Boolean).join(", ")}]`);
    }
  }
  log(`MPP Channel ID    : ${advertisedChannelContract || channelContract}`);
  log(`  Explorer        : ${contractExplorerUrl(advertisedChannelContract || channelContract)}`);
  log(`OpML Judge v2 ID  : ${advertisedJudgeContract || judgeContract}`);
  log(`  Explorer        : ${contractExplorerUrl(advertisedJudgeContract || judgeContract)}`);

  if (!noOnchain) {
    const mismatches: string[] = [];
    if (advertisedChannelContract && advertisedChannelContract !== channelContract) {
      mismatches.push(
        `channel contract mismatch (provider=${advertisedChannelContract}, trusted=${channelContract}; pass --channel-contract if trusted)`,
      );
    }
    if (advertisedJudgeContract && advertisedJudgeContract !== judgeContract) {
      mismatches.push(
        `opml-judge contract mismatch (provider=${advertisedJudgeContract}, trusted=${judgeContract}; pass --judge-contract if trusted)`,
      );
    }
    try {
      assertHostPaymentToken(providerUrl, [info.token_contract_id], stellar.config.tokenContractId, stellar.config.assetCode);
    } catch (err) {
      if (!(err instanceof PaymentTokenError)) throw err;
      mismatches.push(err.message);
    }
    if (mismatches.length > 0) {
      log(c.red(`CONTRACT MISMATCH: ${mismatches.join("; ")}`));
      return 1;
    }

    if (unverifiedRelay) {
      section("Tier B Relay Notice");
      log(
        c.yellow(
          "Provider advertises UNVERIFIED_RELAY (Tier B): opml-judge v2 weight verification and fraud-proof slashing are skipped.",
        ),
      );
      return 0;
    }
    section("On-Chain opml-judge v2 Registration Check (Stellar Testnet)");
    const onchain = await stellar.getOpmlModel(info.model_slot);
    const rootMatch =
      onchain.modelWeightsRootHex.toLowerCase() === info.weights_root.toLowerCase();
    const dimsMatch =
      onchain.numLayers === info.num_layers &&
      onchain.dModel === info.d_model &&
      onchain.quantScheme === info.quant_scheme;

    log(`On-Chain Slot #${onchain.modelSlot}  : ${onchain.modelId}`);
    log(`On-Chain Dims     : ${onchain.numLayers} layers, d=${onchain.dModel}, ${quantSchemeName(onchain.quantScheme)}, min_stake=${formatUsdc(onchain.minStake)}`);
    log(`On-Chain Root     : ${c.cyan(onchain.modelWeightsRootHex)}`);

    if (rootMatch && dimsMatch) {
      log(
        c.green(
          "VERIFIED: Provider BN254 Poseidon2 weights_root and dimensions match on-chain opml-judge v2!",
        ),
      );
    } else {
      log(
        c.yellow(
          `MISMATCH: rootMatch=${rootMatch}, dimsMatch=${dimsMatch}. (Expected if provider is running in MPP_MOCK_MODE=1.)`,
        ),
      );
      if (!info.mock_mode) {
        return 1;
      }
    }
  }

  return 0;
}

// ---------------------------------------------------------------------------
// Command: `channel`
// ---------------------------------------------------------------------------

async function cmdChannel(flags: Map<string, string | boolean>, positionals: string[]): Promise<number> {
  const idStr = getStringFlag(flags, "id") ?? positionals[0];
  if (!idStr || !/^\d+$/.test(idStr)) {
    throw new Error("Usage: starcast channel --id <channel_id>");
  }
  const channelId = BigInt(idStr);
  const stellar = buildStellarClient(flags);

  section(`MPP Stream Channel #${channelId} (Stellar Testnet)`);
  const ch = await stellar.getChannel(channelId);
  log(`Status            : ${c.bold(ch.status)} | Tier: ${ch.tier ?? "OpmlVerified"}`);
  log(`Client            : ${ch.client}`);
  log(`Client Ed25519 PK : ${ch.clientEd25519PkHex}`);
  log(`Provider          : ${ch.provider}`);
  // A channel funded before the move to USDC holds another token; do not call its amounts USDC.
  const inToken = ch.token === stellar.config.tokenContractId;
  const amount = (units: bigint) => (inToken ? formatUsdc(units) : `${formatUsdcUnits(units)} (token ${ch.token})`);
  log(`Token SAC         : ${ch.token}${inToken ? ` (${stellar.config.assetCode})` : c.yellow(" (not the configured payment token)")}`);
  log(`Model Slot        : #${ch.modelSlot}`);
  log(`Deposit Locked    : ${amount(ch.deposit)}`);
  log(`Price / Token     : ${inToken ? formatPricePerToken(ch.pricePerToken) : `${amount(ch.pricePerToken)} per token`}`);
  log(`Claimed Tokens    : ${ch.claimedTokens} (voucher_seq=${ch.voucherSeq})`);
  log(`Claimed Amount    : ${amount(ch.claimedAmount)}`);
  log(`Bound OpML Job ID : ${ch.opmlJobId}`);
  log(`Challenge Window  : ${ch.challengeWindowLedgers} ledgers (close_initiated_ledger=${ch.closeInitiatedLedger})`);
  log(`Expiry Ledger     : ${ch.expiryLedger}`);
  log(`Opened At (ms)    : ${ch.openedAtMs} | Closed At (ms): ${ch.closedAtMs}`);
  log(`Contract Explorer : ${contractExplorerUrl(stellar.config.mppChannelId)}`);
  return 0;
}

// ---------------------------------------------------------------------------
// Command: `refund`
// ---------------------------------------------------------------------------

async function cmdRefund(flags: Map<string, string | boolean>, positionals: string[]): Promise<number> {
  const idStr = getStringFlag(flags, "id") ?? positionals[0];
  if (!idStr || !/^\d+$/.test(idStr)) {
    throw new Error("Usage: starcast refund --id <channel_id>");
  }
  const channelId = BigInt(idStr);
  const stellar = buildStellarClient(flags);

  section(`Refund MPP Stream Channel #${channelId} (Stellar Testnet)`);
  const ch = await stellar.getChannel(channelId);
  if (ch.status !== "Open" && ch.status !== "ClosingPending") {
    log(`Nothing to do: the channel is already settled (${ch.status}).`);
    return 0;
  }
  if (ch.status === "Open") {
    const left = ch.expiryLedger - (await stellar.getLatestLedgerSequence());
    if (left > 0) {
      throw new Error(
        `Channel #${channelId} is still active. Its deposit can be refunded from ledger ${ch.expiryLedger}, in about ${Math.ceil((left * 5) / 60)} minutes.`,
      );
    }
  }

  // Anyone may submit either call: the contract always pays the channel's own client and provider.
  const { keypair } = await resolveOrCreateWallet(
    getStringFlag(flags, "wallet") || process.env.STARCAST_WALLET_SECRET,
    stellar.config.friendbotUrl,
  );
  const settled =
    ch.status === "Open"
      ? await stellar.emergencyRefund(channelId, keypair)
      : await stellar.settleChannel(channelId, keypair);
  const paid = settled.value.status === "SettledHonest" ? settled.value.claimedAmount : 0n;
  log(`Status            : ${c.bold(settled.value.status)}`);
  const inToken = settled.value.token === stellar.config.tokenContractId;
  const amount = (units: bigint) =>
    inToken ? formatUsdc(units) : `${formatUsdcUnits(units)} (token ${settled.value.token})`;
  log(`Refunded          : ${amount(settled.value.deposit - paid)} to ${settled.value.client}`);
  log(`Paid to provider  : ${amount(paid)}`);
  log(`tx                : ${txExplorerUrl(settled.txHash)}`);
  return 0;
}

// ---------------------------------------------------------------------------
// Command: `check-voucher`
// ---------------------------------------------------------------------------

function cmdCheckVoucher(): number {
  section("Starcast MPP v1 (120B), v2 (184B) & Vault Voucher Parity Self-Test");
  // Deterministic 32-byte test seed
  const seed = Buffer.from(
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "hex",
  );
  const kp = Keypair.fromRawEd25519Seed(seed);
  const traceRootHex = TESTNET_DEFAULTS.defaultWeightsRoot;
  const responseHashHex = sha256Hex("Stellar Protocol 30 MPP streaming voucher parity vector");

  const fields = {
    channelId: 42n,
    voucherSeq: 7n,
    cumulativeTokens: 64n,
    cumulativeAmount: 64_000n,
    traceRootHex,
    responseHashHex,
  };

  const preimage = buildVoucherPreimage(
    fields.channelId,
    fields.voucherSeq,
    fields.cumulativeTokens,
    fields.cumulativeAmount,
    fields.traceRootHex,
    fields.responseHashHex,
  );
  if (preimage.length !== VOUCHER_PREIMAGE_LEN) {
    throw new Error(`Expected ${VOUCHER_PREIMAGE_LEN} bytes, got ${preimage.length}`);
  }
  const domainAscii = Buffer.from(preimage.slice(0, 16)).toString("ascii");
  if (domainAscii !== VOUCHER_DOMAIN_TAG) {
    throw new Error(`Domain tag mismatch: got "${domainAscii}"`);
  }

  const signed = signVoucher(kp, fields);
  const validByKp = verifyVoucher(kp, fields, signed.signature);
  const validByHexPk = verifyVoucher(signed.clientEd25519PkHex, fields, signed.signatureHex);
  const validByStrKey = verifyVoucher(kp.publicKey(), fields, signed.signatureHex);

  const tamperedAmountOk = verifyVoucher(
    kp,
    { ...fields, cumulativeAmount: fields.cumulativeAmount + 1n },
    signed.signature,
  );
  const forgedSig = new Uint8Array(signed.signature);
  forgedSig[0] ^= 0x01;
  const forgedSigOk = verifyVoucher(kp, fields, forgedSig);

  if (!validByKp || !validByHexPk || !validByStrKey || tamperedAmountOk || forgedSigOk) {
    throw new Error("v1 voucher cryptographic self-test failed!");
  }

  // Exact v2 (184B BTSR_MPP_VOUCH_2) cross-language Soroban Testnet test vector
  const testnetNetId = networkIdHexFromPassphrase(TESTNET_DEFAULTS.networkPassphrase);
  const expectedTestnetNetId =
    "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472";
  if (testnetNetId !== expectedTestnetNetId) {
    throw new Error(`Testnet network_id mismatch: ${testnetNetId} != ${expectedTestnetNetId}`);
  }
  const vectorContractId = "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH";
  const v2Preimage = buildVoucherPreimageV2(
    testnetNetId,
    vectorContractId,
    7n,
    42n,
    128n,
    25_600_000n,
    "aa".repeat(32),
    "55".repeat(32),
  );
  const expectedV2Hex =
    "425453525f4d50505f564f5543485f32" +
    "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472" +
    "a7809101bc78cf174cc9905fe27ffeb0bd61fc3f19a0a0d34a9720550b1b5b77" +
    "0000000000000007000000000000002a00000000000000800000000000000000000000000186a000" +
    "aa".repeat(32) +
    "55".repeat(32);
  if (v2Preimage.length !== VOUCHER_V2_PREIMAGE_LEN || bytesToHex(v2Preimage) !== expectedV2Hex) {
    throw new Error(`v2 184-byte Testnet parity vector mismatch: got ${bytesToHex(v2Preimage)}`);
  }

  const v2Fields = {
    ...fields,
    voucherVersion: 2 as const,
    networkPassphrase: TESTNET_DEFAULTS.networkPassphrase,
    channelContractId: vectorContractId,
  };
  const signedV2 = signVoucher(kp, v2Fields);
  const v2Valid = verifyVoucher(kp, v2Fields, signedV2.signature);
  const v2WrongNetOk = verifyVoucher(
    kp,
    { ...v2Fields, networkPassphrase: "Public Global Stellar Network ; September 2015" },
    signedV2.signature,
  );
  const v2WrongContractOk = verifyVoucher(
    kp,
    { ...v2Fields, channelContractId: TESTNET_DEFAULTS.opmlJudgeV2Id },
    signedV2.signature,
  );
  const v2AsV1Ok = verifyVoucher(kp, fields, signedV2.signature);
  if (!v2Valid || v2WrongNetOk || v2WrongContractOk || v2AsV1Ok) {
    throw new Error("v2 domain-separated voucher self-test failed!");
  }

  checkVaultVectors();

  log(`v1 Domain Tag     : ${domainAscii} (${VOUCHER_PREIMAGE_LEN} bytes exact)`);
  log(`v2 Domain Tag     : ${VOUCHER_V2_DOMAIN_TAG} (${VOUCHER_V2_PREIMAGE_LEN} bytes exact, network+contract bound)`);
  log(`Testnet Net ID    : ${testnetNetId}`);
  log(`Stellar Public    : ${kp.publicKey()}`);
  log(`Raw Ed25519 PK    : ${signed.clientEd25519PkHex}`);
  log(`v1 Preimage (120B): ${signed.preimageHex}`);
  log(`v2 Preimage (184B): ${signedV2.preimageHex}`);
  log(`v2 Signature (64B): ${signedV2.signatureHex}`);
  log(c.green("PASS: 120-byte big-endian layout, Keypair.sign/verify, and tamper rejection verified!"));
  log(c.green("PASS: 184-byte BTSR_MPP_VOUCH_2 exact Soroban parity & cross-network/contract rejection verified!"));
  log(
    c.green(
      `PASS: ${VAULT_VECTORS.length} vault preimages & signatures (${VAULT_VECTORS.map((v) => v.name).join(", ")}) match the mpp-vault contract!`,
    ),
  );
  return 0;
}

// ---------------------------------------------------------------------------
// Command: `stream`
// ---------------------------------------------------------------------------

async function cmdStream(flags: Map<string, string | boolean>): Promise<number> {
  const providerUrl = getStringFlag(flags, "provider") || TESTNET_DEFAULTS.defaultProviderUrl;
  const requestedModel = getStringFlag(flags, "model");
  let prompt = getStringFlag(flags, "prompt");
  if (prompt === "-") {
    prompt = await readStdin();
  }
  if (!prompt || prompt.trim().length === 0) {
    throw new Error('Missing required --prompt "<text>" argument (or pass --prompt - for stdin).');
  }

  const budgetUsdc = getNumberFlag(flags, "budget", TESTNET_DEFAULTS.defaultBudgetUsdc);
  const maxPriceStroops = parseOptionalMaxPrice(flags);
  const maxTokens = Math.trunc(getNumberFlag(flags, "max-tokens", TESTNET_DEFAULTS.defaultMaxTokens));
  const cadence = parseCadence(flags);
  const strictVouchers = getBoolFlag(flags, "strict-vouchers");
  const simulateFraud = getBoolFlag(flags, "simulate-fraud");
  const allowSensitive = getBoolFlag(flags, "allow-sensitive");
  const noOnchain = getBoolFlag(flags, "no-onchain");
  const legacyV1Contract = getBoolFlag(flags, "legacy-v1-contract");
  const unilateralRelay = getBoolFlag(flags, "unilateral-relay");
  const walletSecret = getStringFlag(flags, "wallet") || process.env.STARCAST_WALLET_SECRET;
  const providerWalletSecret =
    getStringFlag(flags, "provider-wallet") || process.env.STARCAST_PROVIDER_WALLET_SECRET;
  const providerAddressOverride = getStringFlag(flags, "provider-address");
  const fraudLayer = getStringFlag(flags, "fraud-layer")
    ? Math.trunc(getNumberFlag(flags, "fraud-layer", 29))
    : undefined;
  const fraudRow = getStringFlag(flags, "fraud-row")
    ? Math.trunc(getNumberFlag(flags, "fraud-row", 412))
    : undefined;
  const fraudDelta = getStringFlag(flags, "fraud-delta")
    ? Math.trunc(getNumberFlag(flags, "fraud-delta", 500))
    : undefined;

  if (maxTokens < 1 || maxTokens > MAX_REPLY_TOKENS) {
    throw new Error(`--max-tokens must be between 1 and ${MAX_REPLY_TOKENS}.`);
  }

  const depositStroops = usdcToUnits(budgetUsdc);
  if (depositStroops <= 0n) {
    throw new Error("--budget must be > 0 USDC.");
  }

  // -------------------------------------------------------------------------
  // Guard BEFORE any network transmission carrying prompt text!
  // -------------------------------------------------------------------------
  section("Step 1 — Client-Side Secret & PII Guard (OPEN_TIER)");
  const privacyScan = scanPromptForSecrets(prompt);
  if (!privacyScan.safe) {
    log(c.red(formatPrivacyWarning(privacyScan)));
    if (!allowSensitive) {
      log(c.red("Aborted before transmission. Zero prompt bytes sent to host or chain."));
      return 2;
    }
    log(c.yellow("Continuing because --allow-sensitive was explicitly passed."));
  } else {
    log(
      c.green("PASS") +
        " — No secrets/PII detected. (On-chain: hashes only; Open Tier GPU VRAM: plaintext.)",
    );
  }

  // -------------------------------------------------------------------------
  // Step 2 — Real HTTP 402 Payment Required MPP Challenge Discovery
  // -------------------------------------------------------------------------
  section("Step 2 — HTTP 402 MPP Payment Required Discovery");
  let effectiveMaxTokens = maxTokens;
  let discoveredInfo: MppProviderInfo | null = null;
  try {
    const info = await fetchMppInfo(providerUrl);
    discoveredInfo = info;
    const matchedModel = requestedModel
      ? info.models?.find(
          (m) =>
            m.id === requestedModel ||
            m.alias === requestedModel ||
            m.bedrock_model_id === requestedModel,
        )
      : undefined;
    const advertisedCap = modelMaxOutputTokens(matchedModel, providerMaxNewTokens(info));
    if (effectiveMaxTokens > advertisedCap) {
      log(
        c.yellow(
          `Clamping --max-tokens from ${effectiveMaxTokens} to provider cap ${advertisedCap}.`,
        ),
      );
      effectiveMaxTokens = advertisedCap;
    }
  } catch {
    // Best-effort discovery; proceed with requested maxTokens if /api/mpp/info is unavailable.
  }
  const probe = await probeMpp402(providerUrl, prompt, effectiveMaxTokens, cadence, requestedModel);
  const ch = probe.challenge;
  const isUnverifiedRelay =
    ch.privacy_tier === "UNVERIFIED_RELAY" ||
    ch.verification_mode === "unverified_relay" ||
    ch.supports_opml_dispute === false;
  if (simulateFraud && isUnverifiedRelay) {
    throw new Error(
      "Cannot use --simulate-fraud against a Tier B UNVERIFIED_RELAY provider (no opml-judge fraud proofs).",
    );
  }
  if (
    discoveredInfo?.voucher_version !== undefined &&
    ch.voucher_version !== undefined &&
    discoveredInfo.voucher_version !== ch.voucher_version
  ) {
    throw new Error(
      `Provider describes two different voucher versions: /api/mpp/info says v${discoveredInfo.voucher_version}, its 402 challenge says v${ch.voucher_version}.`,
    );
  }
  const stellar = buildStellarClient(flags);
  const voucherVersion = resolveVoucherVersion({
    advertisedVersion: ch.voucher_version ?? discoveredInfo?.voucher_version,
    advertisedNetworkIdHex: ch.network_id_hex ?? discoveredInfo?.network_id_hex,
    configuredNetworkPassphrase: stellar.config.networkPassphrase,
  });
  const usesRelayChannelContract =
    isUnverifiedRelay &&
    !legacyV1Contract &&
    (ch.settlement_mode === "unilateral_relay_v2" ||
      discoveredInfo?.settlement_mode === "unilateral_relay_v2" ||
      ch.channel_tier === "unverified_relay" ||
      discoveredInfo?.channel_tier === "unverified_relay");

  log(`${c.yellow(`HTTP ${probe.status} Payment Required`)} (${probe.error})`);
  log(`WWW-Authenticate  : ${c.cyan(probe.wwwAuthenticate)}`);
  log(`Model Slot #${ch.model_slot}     : ${ch.model_id}${ch.bedrock_model_id ? ` (${ch.bedrock_model_id})` : ""}`);
  if (isUnverifiedRelay) {
    log(`Verification Mode : ${c.yellow("UNVERIFIED_RELAY (Tier B — no opml-judge fraud proofs)")}`);
  }
  log(
    `Voucher Wire      : v${voucherVersion} (${voucherVersion === 2 ? "184B BTSR_MPP_VOUCH_2 domain-separated" : "120B BTSR_MPP_VOUCH_1 legacy"})${usesRelayChannelContract ? " | Tier: UnverifiedRelay (open_relay_channel)" : ""}`,
  );
  log(`Weights Root      : ${shortHex(ch.weights_root, 16, 12)}`);
  log(
    `Price / Token     : ${formatPricePerToken(ch.price_per_token_stroops)} | Suggested deposit: ${formatUsdcUnits(ch.suggested_deposit_stroops)} USDC`,
  );

  const pricePerTokenStroops = BigInt(ch.price_per_token_stroops);
  if (pricePerTokenStroops <= 0n) {
    throw new Error(`Provider advertised invalid price_per_token_stroops (${ch.price_per_token_stroops}).`);
  }
  if (maxPriceStroops !== undefined && pricePerTokenStroops > maxPriceStroops) {
    throw new Error(
      `Provider price ${formatPricePerToken(pricePerTokenStroops)} exceeds --max-price limit (${formatPricePerToken(maxPriceStroops)}). Nothing was deposited.`,
    );
  }
  if (depositStroops < pricePerTokenStroops) {
    throw new Error(
      `Budget ${formatUsdc(depositStroops)} is below the price of one token (${formatPricePerToken(pricePerTokenStroops)}).`,
    );
  }
  // This one-shot command pays for streamed tokens only.
  if (ch.final_charge === "required") {
    throw new Error(
      "Provider requires a final charge for input and thinking, which `starcast stream` does not pay. Nothing was deposited. Use `starcast v1-proxy`.",
    );
  }

  let onchainModel: Awaited<ReturnType<StellarMppClient["getOpmlModel"]>> | null = null;
  if (!noOnchain) {
    for (const [flag, configured, advertised] of [
      ["--channel-contract", stellar.config.mppChannelId, ch.channel_contract_id],
      ["--judge-contract", stellar.config.opmlJudgeV2Id, ch.opml_judge_id],
    ]) {
      if (advertised && advertised !== configured) {
        throw new Error(
          `Provider settles through contract ${advertised}, but this CLI is configured for ${configured}. Nothing was deposited. Pass ${flag} ${advertised} if you trust that contract.`,
        );
      }
    }
    assertHostPaymentToken(
      providerUrl,
      [ch.token_contract_id, discoveredInfo?.token_contract_id],
      stellar.config.tokenContractId,
      stellar.config.assetCode,
    );
    if (!isUnverifiedRelay) {
      onchainModel = await stellar.getOpmlModel(ch.model_slot);
      if (onchainModel.modelWeightsRootHex.toLowerCase() !== ch.weights_root.toLowerCase()) {
        throw new Error(
          `Provider weights_root mismatch for Model Slot #${ch.model_slot}: provider=${ch.weights_root} vs on-chain=${onchainModel.modelWeightsRootHex}. Nothing was deposited.`,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Step 3 — Wallet Setup & On-Chain MPP Payment Channel Open
  // -------------------------------------------------------------------------
  section(
    noOnchain
      ? "Step 3 — Offline Ephemeral Keypair (--no-onchain)"
      : "Step 3 — Open Stellar Protocol 30 MPP Payment Channel",
  );

  let clientKeypair: Keypair;
  let providerKeypair: Keypair | null = null;
  let providerAddress =
    providerAddressOverride || ch.provider_address || TESTNET_DEFAULTS.defaultProviderAddress;
  let channelId: bigint;
  let clientBalanceBefore: bigint | null = null;
  /** Wallets this command created, which may buy the USDC they lock or stake. */
  let walletEphemeral = false;
  let rogueProviderFunded = false;

  if (noOnchain) {
    clientKeypair = walletSecret ? Keypair.fromSecret(walletSecret) : Keypair.random();
    if (providerWalletSecret) {
      providerKeypair = Keypair.fromSecret(providerWalletSecret);
      providerAddress = providerKeypair.publicKey();
    }
    channelId = BigInt(Math.floor(Math.random() * 1_000_000_000) + 1);
    log(`Client Public Key : ${clientKeypair.publicKey()}`);
    log(`Client Ed25519 PK : ${keypairRawPublicKeyHex(clientKeypair)}`);
    log(`Mock Channel ID   : #${channelId} (budget=${formatUsdcUnits(depositStroops)} USDC, no on-chain txs)`);
  } else {
    const wallet = await resolveOrCreateWallet(walletSecret, stellar.config.friendbotUrl);
    clientKeypair = wallet.keypair;
    walletEphemeral = wallet.ephemeral;
    log(
      `Client Wallet     : ${c.bold(clientKeypair.publicKey())} ${wallet.ephemeral ? c.green("(new Testnet wallet: 10,000 test XLM from Friendbot for fees and the USDC swap)") : "(from --wallet)"}`,
    );
    log(`  Explorer        : ${accountExplorerUrl(clientKeypair.publicKey())}`);
    log(`Client Ed25519 PK : ${keypairRawPublicKeyHex(clientKeypair)}`);

    if (providerWalletSecret) {
      providerKeypair = Keypair.fromSecret(providerWalletSecret);
      providerAddress = providerKeypair.publicKey();
      log(`Provider Wallet   : ${providerAddress} (from --provider-wallet)`);
    } else if (simulateFraud && !providerAddressOverride) {
      // Auto-fund an ephemeral simulated rogue provider account so `--simulate-fraud` can
      // execute the FULL end-to-end attack (`initiate_close` -> bisection -> slash -> 100% refund)
      // autonomously on Stellar Testnet with a single CLI invocation!
      providerKeypair = Keypair.random();
      await fundWithFriendbot(providerKeypair.publicKey(), stellar.config.friendbotUrl);
      // It stakes on the judge (the same amount as step 6.1) and is paid by the channel.
      const minStake = onchainModel?.minStake ?? 0n;
      await stellar.ensureSpendable(providerKeypair, minStake > 100_000_000n ? minStake : 100_000_000n, {
        autoFund: true,
        purpose: "The demo provider's stake",
        log,
      });
      rogueProviderFunded = true;
      providerAddress = providerKeypair.publicKey();
      log(
        `Rogue Provider    : ${c.yellow(providerAddress)} (auto-funded demo provider for unilateral initiate_close + slash)`,
      );
      log(`  Explorer        : ${accountExplorerUrl(providerAddress)}`);
    } else {
      log(`Provider Address  : ${providerAddress}`);
    }

    await stellar.ensureSpendable(clientKeypair, depositStroops, {
      autoFund: wallet.ephemeral,
      purpose: "Opening the channel",
      log,
    });
    try {
      clientBalanceBefore = await stellar.getTokenBalance(clientKeypair.publicKey());
      log(`Client Balance    : ${formatUsdc(clientBalanceBefore)} (before channel open)`);
    } catch {
      // Non-fatal
    }

    log(
      `Locking ${formatUsdc(depositStroops)} into mpp-stream-channel (${stellar.config.mppChannelId}) via ${usesRelayChannelContract ? "open_relay_channel (Tier B)" : "open_channel"}...`,
    );
    const openParams = {
      clientSigner: clientKeypair,
      providerAddress,
      modelSlot: ch.model_slot,
      depositStroops,
      pricePerTokenStroops,
    };
    const opened = usesRelayChannelContract
      ? await stellar.openRelayChannel(openParams)
      : await stellar.openChannel(openParams);
    channelId = opened.channelId;
    log(
      `${c.green(`Channel #${channelId} OPENED`)} (ledger ${opened.ledger ?? "?"}) | tx: ${txExplorerUrl(opened.txHash)}`,
    );
  }

  // -------------------------------------------------------------------------
  // Step 4 — Live SSE Token Streaming + Off-Chain Ed25519 Vouchers (0 Gas!)
  // -------------------------------------------------------------------------
  section(
    `Step 4 — Live SSE Token Stream & Off-Chain Ed25519 Vouchers (0 gas/token${strictVouchers ? ", strict" : ""}${simulateFraud ? ", BAIT-AND-SWITCH FAULT" : ""})`,
  );

  let streamId = "";
  let voucherSeq = 0;
  let midStreamVouchersAcked = 0;
  let lastWasThink = false;
  let printedAnyToken = false;
  let voucherError: Error | null = null;
  let voucherChain: Promise<void> = Promise.resolve();
  let lastSignedVoucher: SignedVoucher | null = null;

  const enqueueVoucherPost = (
    targetStreamId: string,
    signed: SignedVoucher,
    label: string,
  ): Promise<void> => {
    voucherChain = voucherChain.then(async () => {
      const ack = await postMppVoucher(providerUrl, {
        stream_id: targetStreamId,
        channel_id: Number(signed.channelId),
        voucher_seq: Number(signed.voucherSeq),
        cumulative_tokens: Number(signed.cumulativeTokens),
        cumulative_amount_stroops: Number(signed.cumulativeAmount),
        trace_root_hex: signed.traceRootHex,
        response_hash_hex: signed.responseHashHex,
        client_sig_hex: signed.signatureHex,
      });
      if (!ack.ok || !ack.verified_ed25519) {
        throw new Error(`Provider failed to verify Ed25519 voucher #${signed.voucherSeq}`);
      }
      midStreamVouchersAcked++;
      log(
        c.dim(
          `\n  [voucher #${ack.voucher_seq} ${label} | ${ack.cumulative_tokens} tok | ${formatUsdc(ack.cumulative_amount_stroops)} | Ed25519 verified | 0 gas]`,
        ),
      );
    });
    voucherChain.catch((err) => {
      voucherError = err instanceof Error ? err : new Error(String(err));
    });
    return voucherChain;
  };

  const signStreamVoucher = (
    seq: bigint,
    cumulativeTokens: bigint,
    cumulativeAmount: bigint,
    traceRootHex: string,
    responseHashHex: string,
  ): SignedVoucher =>
    signVoucher(clientKeypair, {
      channelId,
      voucherSeq: seq,
      cumulativeTokens,
      cumulativeAmount,
      traceRootHex,
      responseHashHex,
      voucherVersion,
      networkPassphrase: stellar.config.networkPassphrase,
      channelContractId: stellar.config.mppChannelId,
    });

  let finalReceipt: MppReceiptEvent | null = null;
  const validator = new StreamTurnValidator({
    priorTokens: 0n,
    maxNewTokens: effectiveMaxTokens,
    pricePerTokenStroops,
    depositStroops,
    modelSlot: ch.model_slot,
    weightsRoot: ch.weights_root,
    isUnverifiedRelay,
  });
  let streamIntegrityError: Error | null = null;
  const streamAbort = new AbortController();

  let streamOutcome: Awaited<ReturnType<typeof streamMppInference>> | null = null;
  try {
    streamOutcome = await streamMppInference(
      providerUrl,
      {
        model: requestedModel,
        prompt,
        channelId: Number(channelId),
        clientEd25519PkHex: keypairRawPublicKeyHex(clientKeypair),
        depositStroops: Number(depositStroops),
        pricePerTokenStroops: Number(pricePerTokenStroops),
        maxNewTokens: effectiveMaxTokens,
        simulateFraud,
        fraudLayer,
        fraudRow,
        fraudDeltaQ10: fraudDelta,
        voucherCadenceTokens: cadence,
        strictVouchers,
        signal: streamAbort.signal,
      },
      {
        onMeta(evt) {
          streamId = evt.stream_id;
          log(
            `Stream Started    : stream_id=${c.bold(evt.stream_id)} | channel=#${evt.channel_id} | max_tokens=${evt.max_new_tokens} | cadence=${evt.voucher_cadence_tokens}`,
          );
          log("");
        },
        onToken(evt) {
          if (streamIntegrityError) return;
          streamId = streamId || evt.stream_id;

          let validated;
          try {
            validated = validator.validateToken(evt);
          } catch (err) {
            streamIntegrityError = err instanceof Error ? err : new Error(String(err));
            streamAbort.abort();
            return;
          }

          if (validated.textPiece) {
            if (!printedAnyToken && evt.in_think) {
              process.stdout.write(c.think("[thinking] "));
              lastWasThink = true;
            } else if (printedAnyToken && lastWasThink && !evt.in_think) {
              process.stdout.write("\n\n");
              lastWasThink = false;
            } else if (printedAnyToken && !lastWasThink && evt.in_think) {
              process.stdout.write(c.think("\n[thinking] "));
              lastWasThink = true;
            }

            process.stdout.write(evt.in_think ? c.think(validated.textPiece) : validated.textPiece);
            printedAnyToken = true;
          }

          if (evt.needs_voucher) {
            voucherSeq += 1;
            const signed = signStreamVoucher(
              BigInt(voucherSeq),
              validated.expectedCumTokens,
              validated.expectedCumAmount,
              ZERO_HASH_32_HEX,
              ZERO_HASH_32_HEX,
            );
            lastSignedVoucher = signed;
            void enqueueVoucherPost(streamId, signed, "interim");
          }
        },
        onReceipt(evt) {
          finalReceipt = evt;
        },
        onError(evt) {
          log(c.red(`\n[stream error] ${evt.error}: ${evt.detail}`));
        },
      },
    );
  } catch (err) {
    if (streamIntegrityError) {
      throw streamIntegrityError;
    }
    throw err;
  }

  if (printedAnyToken) {
    process.stdout.write("\n");
  }

  // Drain any in-flight mid-stream vouchers before signing the final settlement voucher
  await voucherChain;
  if (streamIntegrityError) {
    throw streamIntegrityError;
  }
  if (voucherError) {
    throw voucherError;
  }
  if (streamOutcome?.streamError) {
    throw new Error(
      `MPP stream terminated with error (${streamOutcome.streamError.error}): ${streamOutcome.streamError.detail}`,
    );
  }
  const receipt: MppReceiptEvent | null = finalReceipt ?? streamOutcome?.receipt ?? null;
  if (!receipt) {
    throw new Error("Stream ended without a final Poseidon2 receipt event.");
  }

  // Strictly validate final receipt fields against observed tokens, price, deposit, and canonical hash
  // BEFORE signing the final settlement voucher.
  const validatedReceipt = validator.validateReceipt(receipt, streamId || receipt.stream_id);
  const expectedFinalTokens = validatedReceipt.expectedCumTokens;
  const expectedFinalAmount = validatedReceipt.expectedCumAmount;
  if (validatedReceipt.finalCharge?.pay === false) {
    log(c.yellow(`Declined the provider's final charge: ${validatedReceipt.finalCharge.reason}.`));
  }

  // -------------------------------------------------------------------------
  // Step 5 — Final Settlement Voucher Binding (trace_root, response_hash)
  // -------------------------------------------------------------------------
  section("Step 5 — Final Settlement Voucher & Inference Receipt");
  voucherSeq += 1;
  const finalVoucher = signStreamVoucher(
    BigInt(voucherSeq),
    expectedFinalTokens,
    expectedFinalAmount,
    receipt.trace_root,
    receipt.response_hash,
  );
  lastSignedVoucher = finalVoucher;

  const finalAck = await postMppVoucher(providerUrl, {
    stream_id: receipt.stream_id,
    channel_id: Number(finalVoucher.channelId),
    voucher_seq: Number(finalVoucher.voucherSeq),
    cumulative_tokens: Number(finalVoucher.cumulativeTokens),
    cumulative_amount_stroops: Number(finalVoucher.cumulativeAmount),
    trace_root_hex: finalVoucher.traceRootHex,
    response_hash_hex: finalVoucher.responseHashHex,
    client_sig_hex: finalVoucher.signatureHex,
  });

  if (!finalAck.ok || !finalAck.verified_ed25519 || !finalAck.is_final_settlement_voucher) {
    throw new Error("Final settlement voucher was not accepted as verified final voucher.");
  }

  const unspentStroops = depositStroops - expectedFinalAmount;
  log(`Stream ID         : ${receipt.stream_id}`);
  log(`Channel ID        : #${channelId}`);
  if (receipt.model_id) {
    log(`Model             : ${receipt.model_id}${receipt.bedrock_model_id ? ` (${receipt.bedrock_model_id})` : ""}`);
  }
  if (receipt.bedrock_usage) {
    const bu = receipt.bedrock_usage;
    const cacheInfo =
      (bu.cache_read_input_tokens ?? 0) > 0 || (bu.cache_write_input_tokens ?? 0) > 0
        ? ` | cache_read=${bu.cache_read_input_tokens ?? 0}, cache_write=${bu.cache_write_input_tokens ?? 0}`
        : "";
    log(`Bedrock Usage     : in=${bu.input_tokens}, out=${bu.output_tokens}, total=${bu.total_tokens}${cacheInfo}`);
  }
  log(`Tokens Streamed   : ${c.bold(String(expectedFinalTokens))} tokens`);
  log(
    `Total Cost        : ${c.bold(formatUsdc(expectedFinalAmount))} | Refundable unspent: ${formatUsdcUnits(unspentStroops)} USDC`,
  );
  log(`Throughput        : ${receipt.elapsed_ms} ms (${receipt.tok_per_sec} tok/s)`);
  log(`Vouchers Signed   : ${voucherSeq} total (${midStreamVouchersAcked} interim + 1 final) | ${c.green("0 ledger gas per token")}`);
  log(`Trace Root (P2)   : ${c.cyan(receipt.trace_root)}`);
  log(`Response SHA-256  : ${receipt.response_hash}`);
  log(`Final Sig (64B)   : ${shortHex(finalVoucher.signatureHex, 16, 12)}`);
  log(
    `Tamper Flag       : ${receipt.bait_and_switch_tampered ? c.red(`TAMPERED (L${receipt.tampered_layer} R${receipt.tampered_row} delta=${receipt.fraud_delta_q10})`) : c.green("HONEST")}`,
  );

  // Honest settlement / readonly verification when NOT simulating fraud
  if (!simulateFraud && !noOnchain) {
    if (providerKeypair) {
      if (unilateralRelay && usesRelayChannelContract) {
        section("Tier B Unilateral Settlement (initiate_relay_close -> settle_channel)");
        const initiated = await stellar.initiateRelayClose({
          channelId,
          voucherSeq: finalVoucher.voucherSeq,
          cumulativeTokens: finalVoucher.cumulativeTokens,
          cumulativeAmountStroops: finalVoucher.cumulativeAmount,
          traceRootHex: finalVoucher.traceRootHex,
          responseHashHex: finalVoucher.responseHashHex,
          clientSigHex: finalVoucher.signatureHex,
          providerSigner: providerKeypair,
        });
        log(
          `${c.yellow(`Channel #${channelId} ${initiated.value.status}`)} | initiate_relay_close tx: ${txExplorerUrl(initiated.txHash)}`,
        );
        try {
          const settled = await stellar.settleChannel(channelId, providerKeypair);
          log(
            `${c.green(`Channel #${channelId} ${settled.value.status}`)} | Provider paid: ${formatUsdcUnits(settled.value.claimedAmount)} USDC | Client refunded: ${formatUsdcUnits(settled.value.deposit - settled.value.claimedAmount)} USDC`,
          );
          log(`  tx              : ${txExplorerUrl(settled.txHash)}`);
        } catch (err) {
          if (
            err instanceof SorobanCallError &&
            (err.code === 20 || err.codeName === "ChallengeWindowActive")
          ) {
            log(
              c.dim(
                `Challenge window active (${initiated.value.challengeWindowLedgers} ledgers). Finish settlement later with \`starcast refund --id ${channelId}\`.`,
              ),
            );
          } else {
            throw err;
          }
        }
      } else {
        section("Honest Fast-Path Settlement (cooperative_close)");
        const closed = await stellar.cooperativeClose({
          channelId,
          voucherSeq: finalVoucher.voucherSeq,
          cumulativeTokens: finalVoucher.cumulativeTokens,
          cumulativeAmountStroops: finalVoucher.cumulativeAmount,
          traceRootHex: finalVoucher.traceRootHex,
          responseHashHex: finalVoucher.responseHashHex,
          clientSigHex: finalVoucher.signatureHex,
          clientSigner: clientKeypair,
          providerSigner: providerKeypair,
        });
        log(
          `${c.green(`Channel #${channelId} ${closed.value.status}`)} | Provider paid: ${formatUsdcUnits(closed.value.claimedAmount)} USDC | Client refunded: ${formatUsdcUnits(closed.value.deposit - closed.value.claimedAmount)} USDC`,
        );
        log(`  tx              : ${txExplorerUrl(closed.txHash)}`);
      }
    } else {
      const okReadonly = await stellar.verifyVoucherReadonly({
        channelId,
        voucherSeq: finalVoucher.voucherSeq,
        cumulativeTokens: finalVoucher.cumulativeTokens,
        cumulativeAmountStroops: finalVoucher.cumulativeAmount,
        traceRootHex: finalVoucher.traceRootHex,
        responseHashHex: finalVoucher.responseHashHex,
        clientSigHex: finalVoucher.signatureHex,
        sourceAddress: clientKeypair.publicKey(),
      });
      log(
        `Soroban Ed25519   : ${okReadonly ? c.green("verify_voucher_readonly = true (0 gas simulation)") : c.red("verify_voucher_readonly = false")}`,
      );
      log(
        c.dim(
          `Channel #${channelId} remains Open for provider close (or pass --provider-wallet for instant cooperative_close).`,
        ),
      );
    }
    return 0;
  }

  // -------------------------------------------------------------------------
  // Step 6 — Bait-and-Switch Fraud Detection, Protocol 25 Bisection,
  //          Slashing & 100% Channel Refund (--simulate-fraud)
  // -------------------------------------------------------------------------
  if (simulateFraud) {
    const bundle = await fetchMppDisputeBundle(providerUrl, receipt.stream_id);
    const expectedRounds = Math.max(1, Math.ceil(Math.log2(Math.max(2, bundle.num_layers))));
    section(
      `Step 6 — Bait-and-Switch Fraud Proof, ${expectedRounds}-Round P25 Poseidon2 Bisection & 100% Refund`,
    );
    const fp = bundle.fraud_proof;

    let firstDivergence: number | null = null;
    for (let i = 0; i < bundle.worker_layer_hashes.length; i++) {
      if (
        bundle.worker_layer_hashes[i].toLowerCase() !==
        bundle.honest_layer_hashes[i].toLowerCase()
      ) {
        firstDivergence = i;
        break;
      }
    }

    log(`Dispute Bundle    : ${bundle.num_layers} layers, d=${bundle.d_model}, hash=${bundle.hash_scheme}`);
    log(`Honest Trace Root : ${c.green(shortHex(bundle.honest_trace_root, 16, 12))}`);
    log(`Worker Trace Root : ${c.red(shortHex(bundle.worker_trace_root, 16, 12))}`);
    if (firstDivergence === null) {
      log(c.green("Local Audit       : No trace discrepancy detected; skipping on-chain dispute."));
      return 0;
    }
    if (fp.layer_idx !== firstDivergence || fp.claimed_y_q10 === fp.computed_y_q10) {
      throw new Error(
        `Dispute bundle mismatch: first divergence is L${firstDivergence}, fraud proof targets L${fp.layer_idx} (claimed=${fp.claimed_y_q10}, computed=${fp.computed_y_q10}).`,
      );
    }
    log(
      `Local Audit       : ${c.red(`BAIT-AND-SWITCH DETECTED at Layer L${firstDivergence} Row R${fp.row_idx}`)} | claimed_y_q10=${fp.claimed_y_q10} vs computed_y_q10=${fp.computed_y_q10} (delta=${fp.claimed_y_q10 - (fp.computed_y_q10 ?? 0)})`,
    );
    log(
      `Merkle Proofs     : weight_proof=${fp.weight_proof.length} levels, trace_proof=${fp.trace_layer_proof.length} levels, output_row_proof=${fp.output_row_proof.length} levels`,
    );

    if (noOnchain) {
      // Simulate the interactive bisection locally without touching Testnet
      let lo = 0;
      let hi = bundle.num_layers - 1;
      let round = 0;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        const agrees =
          bundle.worker_layer_hashes[mid].toLowerCase() ===
          bundle.honest_layer_hashes[mid].toLowerCase();
        round++;
        const prevLo = lo;
        const prevHi = hi;
        if (agrees) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
        log(
          `  [dry-run round ${round}] [${String(prevLo).padStart(2, "0")}..${String(prevHi).padStart(2, "0")}] mid=${String(mid).padStart(2, "0")} -> ${agrees ? c.green("AGREE") : c.red("DIVERGE")} -> [${String(lo).padStart(2, "0")}..${String(hi).padStart(2, "0")}]`,
        );
      }
      log(
        c.green(
          `DRY-RUN COMPLETE: Bisection converged to Layer L${lo} (expected L${fp.layer_idx}) in ${round} rounds (--no-onchain).`,
        ),
      );
      return 0;
    }

    // Live Stellar Testnet execution!
    const modelCfg = await stellar.getOpmlModel(receipt.model_slot, clientKeypair.publicKey());
    if (bundle.weights_root.toLowerCase() !== modelCfg.modelWeightsRootHex.toLowerCase()) {
      log(
        c.yellow(
          `WARNING: Provider weights_root (${shortHex(bundle.weights_root)}) differs from on-chain opml-judge Slot #${receipt.model_slot} root (${shortHex(modelCfg.modelWeightsRootHex)}). On-chain resolve_single_row_fraud requires the real GPU provider matching Slot #${receipt.model_slot}.`,
        ),
      );
    }

    const stakeStroops =
      modelCfg.minStake > 100_000_000n ? modelCfg.minStake : 100_000_000n;

    // 6a. Submit fraudulent inference commitment to opml-judge v2
    const workerSigner = providerKeypair ?? clientKeypair;
    await stellar.prepareJudgeDeposit(workerSigner, stakeStroops, {
      autoFund: providerKeypair ? rogueProviderFunded : walletEphemeral,
      log,
    });
    log(
      `\n[6.1] opml-judge::submit_inference (worker=${shortHex(providerAddress, 10, 6)}, stake=${formatUsdcUnits(stakeStroops)} USDC)...`,
    );
    const submitted = await stellar.submitInference({
      workerAddress: providerAddress,
      modelSlot: receipt.model_slot,
      promptHashHex: bundle.prompt_hash,
      responseHashHex: bundle.response_hash,
      traceRootHex: bundle.worker_trace_root,
      stakeStroops,
      signer: workerSigner,
    });
    const opmlJobId = submitted.jobId;
    log(`  -> OpML Job #${opmlJobId} submitted | tx: ${txExplorerUrl(submitted.txHash)}`);

    // 6b. Rogue provider attempts unilateral cash-out (`initiate_close`) using final signed voucher
    let closeInitiated = false;
    if (providerKeypair && lastSignedVoucher) {
      log(
        `\n[6.2] mpp-stream-channel::initiate_close (rogue provider tries to claim ${formatUsdcUnits(lastSignedVoucher.cumulativeAmount)} USDC with Job #${opmlJobId})...`,
      );
      const closeRes = await stellar.initiateClose({
        channelId,
        voucherSeq: lastSignedVoucher.voucherSeq,
        cumulativeTokens: lastSignedVoucher.cumulativeTokens,
        cumulativeAmountStroops: lastSignedVoucher.cumulativeAmount,
        traceRootHex: lastSignedVoucher.traceRootHex,
        responseHashHex: lastSignedVoucher.responseHashHex,
        clientSigHex: lastSignedVoucher.signatureHex,
        opmlJobId,
        providerSigner: providerKeypair,
      });
      closeInitiated = true;
      log(
        `  -> Channel #${channelId} status=${c.yellow(closeRes.value.status)} (challenge window active!) | tx: ${txExplorerUrl(closeRes.txHash)}`,
      );
    } else {
      log(
        c.yellow(
          "\n[6.2] Skipping initiate_close (no --provider-wallet provided with --provider-address override). Proceeding with opml-judge slashing.",
        ),
      );
    }

    // 6c. Client opens dispute on opml-judge v2 (blocks provider withdrawal!)
    await stellar.prepareJudgeDeposit(clientKeypair, null, { autoFund: walletEphemeral, log });
    log(`\n[6.3] opml-judge::open_dispute (challenger=${shortHex(clientKeypair.publicKey(), 10, 6)}, job=#${opmlJobId})...`);
    const openedDispute = await stellar.openDispute({
      challengerAddress: clientKeypair.publicKey(),
      jobId: opmlJobId,
      signer: clientKeypair,
    });
    let dispute = openedDispute.value;
    log(
      `  -> Dispute OPEN [${dispute.lo}..${dispute.hi}] | tx: ${txExplorerUrl(openedDispute.txHash)}`,
    );

    // 6d. Interactive binary search over transformer layers
    log(
      `\n[6.4] Interactive ${expectedRounds}-Round Bisection over ${bundle.num_layers} Transformer Layers...`,
    );
    while (dispute.lo < dispute.hi) {
      const lo = dispute.lo;
      const hi = dispute.hi;
      const mid = Math.floor((lo + hi) / 2);
      const workerMidHash = bundle.worker_layer_hashes[mid];
      const honestMidHash = bundle.honest_layer_hashes[mid];
      const agrees = workerMidHash.toLowerCase() === honestMidHash.toLowerCase();

      const commitRes = await stellar.workerCommitMid({
        jobId: opmlJobId,
        midLayerHashHex: workerMidHash,
        // Only judges with turn deadlines take a midpoint proof; the older one rejects the argument.
        midLayerProof:
          dispute.turnDeadlineLedger !== undefined ? requireMidLayerProof(bundle, mid) : undefined,
        signer: workerSigner,
      });
      const selectRes = await stellar.challengerSelectHalf({
        jobId: opmlJobId,
        agreesWithMid: agrees,
        signer: clientKeypair,
      });
      dispute = selectRes.value;
      log(
        `  Round ${dispute.round}/${expectedRounds}: [${String(lo).padStart(2, "0")}..${String(hi).padStart(2, "0")}] mid=${String(mid).padStart(2, "0")} | ${agrees ? c.green("AGREE  ") : c.red("DIVERGE")} -> [${String(dispute.lo).padStart(2, "0")}..${String(dispute.hi).padStart(2, "0")}]`,
      );
      log(`    worker_commit_mid      : ${txExplorerUrl(commitRes.txHash)}`);
      log(`    challenger_select_half : ${txExplorerUrl(selectRes.txHash)}`);
    }

    if (dispute.lo !== fp.layer_idx) {
      throw new Error(
        `Bisection converged to layer ${dispute.lo}, expected fraud proof layer ${fp.layer_idx}`,
      );
    }

    // 6e. Native Protocol 25 Poseidon2 + INT8 single-row fraud resolution!
    log(
      `\n[6.5] opml-judge::resolve_single_row_fraud (Layer L${fp.layer_idx} Row R${fp.row_idx}, ${bundle.d_model} INT8 weights + 3 BN254 Poseidon2 Merkle proofs)...`,
    );
    const verdictRes = await stellar.resolveSingleRowFraud({
      jobId: opmlJobId,
      proof: fp,
      signer: clientKeypair,
    });
    const v = verdictRes.value;
    log(
      `  -> ${v.fraudProven ? c.red(c.bold("FRAUD PROVEN & PROVIDER SLASHED!")) : c.green("HONEST")}`,
    );
    log(
      `     Layer L${v.layerIdx} Row R${v.rowIdx} | claimed_y_q10=${v.claimedYQ10} vs computed_y_q10=${v.computedYQ10}`,
    );
    log(
      `     Slashed Stake : ${c.bold(formatUsdc(v.slashedStake))} credited to challenger`,
    );
    log(`     tx            : ${txExplorerUrl(verdictRes.txHash)}`);

    // 6f. Permissionless channel settlement -> VoidedFraudRefund (0 to provider, 100% refunded to client!)
    if (closeInitiated) {
      log(`\n[6.6] mpp-stream-channel::settle_channel (channel=#${channelId})...`);
      const settled = await stellar.settleChannel(channelId, clientKeypair);
      log(
        `  -> Channel #${channelId} final status: ${c.green(c.bold(settled.value.status))}`,
      );
      log(
        `     Provider Payout: ${c.bold("0 USDC")} | Client Refund: ${c.green(c.bold(`${formatUsdcUnits(settled.value.deposit)} USDC (100% REFUND!)`))}`,
      );
      log(`     tx            : ${txExplorerUrl(settled.txHash)}`);

      try {
        const clientBalanceAfter = await stellar.getTokenBalance(clientKeypair.publicKey());
        log(
          `     Client Balance: ${formatUsdcUnits(clientBalanceAfter)} USDC${clientBalanceBefore !== null ? ` (was ${formatUsdcUnits(clientBalanceBefore)} USDC before open; fees are paid in XLM)` : ""}`,
        );
      } catch {
        // Non-fatal
      }
    }

    log(
      `\n${c.green(c.bold("END-TO-END BAIT-AND-SWITCH PROTECTION PROVEN ON STELLAR TESTNET!"))}`,
    );
  }

  return 0;
}

function parseMaxTokensDefault(flags: Map<string, string | boolean>): number {
  const maxTokens = Math.trunc(getNumberFlag(flags, "max-tokens", TESTNET_DEFAULTS.defaultMaxTokens));
  if (maxTokens < 1 || maxTokens > MAX_REPLY_TOKENS) {
    throw new Error(`--max-tokens must be between 1 and ${MAX_REPLY_TOKENS}.`);
  }
  return maxTokens;
}

function parseCadence(flags: Map<string, string | boolean>): number {
  const cadence = Math.trunc(getNumberFlag(flags, "cadence", TESTNET_DEFAULTS.defaultVoucherCadence));
  if (cadence < MIN_VOUCHER_CADENCE || cadence > MAX_VOUCHER_CADENCE) {
    throw new Error(`--cadence must be between ${MIN_VOUCHER_CADENCE} and ${MAX_VOUCHER_CADENCE}.`);
  }
  return cadence;
}

function parseStreamTimeoutMs(flags: Map<string, string | boolean>): number {
  const seconds = getNumberFlag(flags, "stream-timeout", 90);
  if (seconds < 1 || seconds > 3600) {
    throw new Error("--stream-timeout must be between 1 and 3600 seconds.");
  }
  return seconds * 1000;
}

/** Options of the local server itself, the same whether it pays from a channel or a vault. */
function parseProxyHttpOptions(
  flags: Map<string, string | boolean>,
  defaultPort = 8080,
): ProxyHttpOptions {
  const port = Math.trunc(getNumberFlag(flags, "port", defaultPort));
  if (port < 0 || port > 65535) {
    throw new Error("--port must be between 0 and 65535.");
  }
  const maxTopUpUsdc = getNumberFlag(flags, "max-topup-usdc", TESTNET_DEFAULTS.defaultMaxTopUpUsdc);
  if (usdcToUnits(maxTopUpUsdc) <= 0n) {
    throw new Error("--max-topup-usdc must be > 0 USDC.");
  }
  const apiKey = getStringFlag(flags, "api-key") || process.env.STARCAST_PROXY_API_KEY || undefined;
  const rawAllowedOrigins = [
    getStringFlag(flags, "cors-origin"),
    getStringFlag(flags, "allow-origin"),
  ]
    .filter((v): v is string => Boolean(v))
    .join(",");
  const allowedOrigins = rawAllowedOrigins
    ? rawAllowedOrigins
        .split(",")
        .map((o) => o.trim().replace(/\/$/, ""))
        .filter(Boolean)
    : undefined;
  return {
    host: getStringFlag(flags, "host") || "127.0.0.1",
    port,
    apiKey,
    allowedOrigins,
    allowClientPrivacyOverride: getBoolFlag(flags, "allow-client-privacy-override"),
    allowUnauthenticatedTopUp: getBoolFlag(flags, "allow-unauthenticated-topup"),
    maxTopUpUsdc,
    eagerOpen: getBoolFlag(flags, "eager-open"),
    logger: (line) => log(line),
  };
}

async function runUntilSignal(shutdown: () => Promise<void>): Promise<void> {
  await new Promise<void>((resolve) => {
    const onSignal = () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      log("\nShutting down Starcast proxy... (Ctrl+C again to quit without settling)");
      void shutdown().finally(resolve);
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });
}

async function cmdProxy(flags: Map<string, string | boolean>): Promise<number> {
  if (getBoolFlag(flags, "vault") || flags.has("vault-id")) return cmdVaultProxy(flags);
  const providerUrl = getStringFlag(flags, "provider") || TESTNET_DEFAULTS.defaultProviderUrl;
  const defaultModel = getStringFlag(flags, "model");
  const legacyV1Contract = getBoolFlag(flags, "legacy-v1-contract");
  const budgetUsdc = getNumberFlag(flags, "budget", TESTNET_DEFAULTS.defaultBudgetUsdc);
  const maxPriceStroops = parseOptionalMaxPrice(flags);
  const maxTokensDefault = parseMaxTokensDefault(flags);
  const cadence = parseCadence(flags);
  const strictVouchers = getBoolFlag(flags, "strict-vouchers");
  const simulateFraud = getBoolFlag(flags, "simulate-fraud");
  const allowSensitive = getBoolFlag(flags, "allow-sensitive");
  const noOnchain = getBoolFlag(flags, "no-onchain");
  const resumeOpenTxHashRaw = getStringFlag(flags, "resume-open-tx");
  const resumeOpenTxHash = resumeOpenTxHashRaw ? resumeOpenTxHashRaw.trim().toLowerCase() : undefined;
  if (resumeOpenTxHash !== undefined && !/^[0-9a-f]{64}$/.test(resumeOpenTxHash)) {
    throw new Error("--resume-open-tx must be a 64-character hex transaction hash.");
  }
  const resumeChannelRaw = getStringFlag(flags, "resume-channel");
  if (resumeChannelRaw !== undefined && !/^\d+$/.test(resumeChannelRaw)) {
    throw new Error("--resume-channel must be a channel ID.");
  }
  const newChannel = getBoolFlag(flags, "new-channel");
  if ([resumeOpenTxHash, resumeChannelRaw, newChannel || undefined].filter((v) => v !== undefined).length > 1) {
    throw new Error("Use only one of --resume-open-tx, --resume-channel, and --new-channel.");
  }
  const ttlLedgers = getNumberFlag(flags, "ttl-ledgers", PROXY_TTL_LEDGERS);
  // Upper bound: the contract keeps channel storage alive for 518,400 ledgers (~30 days).
  if (!Number.isInteger(ttlLedgers) || ttlLedgers < 120 || ttlLedgers > 500_000) {
    throw new Error("--ttl-ledgers must be between 120 and 500000.");
  }
  const streamIdleTimeoutMs = parseStreamTimeoutMs(flags);
  const walletSecret = getStringFlag(flags, "wallet") || process.env.STARCAST_WALLET_SECRET;
  const providerWalletSecret =
    getStringFlag(flags, "provider-wallet") || process.env.STARCAST_PROVIDER_WALLET_SECRET;
  const providerAddressOverride = getStringFlag(flags, "provider-address");
  const fraudLayer = getStringFlag(flags, "fraud-layer")
    ? Math.trunc(getNumberFlag(flags, "fraud-layer", 29))
    : undefined;
  const fraudRow = getStringFlag(flags, "fraud-row")
    ? Math.trunc(getNumberFlag(flags, "fraud-row", 412))
    : undefined;
  const fraudDelta = getStringFlag(flags, "fraud-delta")
    ? Math.trunc(getNumberFlag(flags, "fraud-delta", 500))
    : undefined;

  const http = parseProxyHttpOptions(flags);

  section("Starcast OpenAI-Compatible MPP Proxy");
  const running = await startStarcastProxy({
    ...http,
    providerUrl,
    defaultModel,
    legacyV1Contract,
    budgetUsdc,
    maxPricePerTokenStroops: maxPriceStroops,
    maxTokensDefault,
    cadence,
    strictVouchers,
    simulateFraud,
    fraudLayer,
    fraudRow,
    fraudDelta,
    allowSensitive,
    noOnchain,
    resumeOpenTxHash,
    resumeChannelId: resumeChannelRaw !== undefined ? BigInt(resumeChannelRaw) : undefined,
    newChannel,
    ttlLedgers,
    streamIdleTimeoutMs,
    walletSecret,
    providerWalletSecret,
    providerAddressOverride,
    networkOverrides: {
      rpcUrl: getStringFlag(flags, "rpc-url"),
      mppChannelId: getStringFlag(flags, "channel-contract"),
      opmlJudgeV2Id: getStringFlag(flags, "judge-contract"),
      tokenContractId: getStringFlag(flags, "token-contract"),
    },
  });

  const snap = running.session.getStatusSnapshot();
  log(`${c.green(c.bold("PROXY READY"))}        : ${running.baseUrl}/v1`);
  log(`Model Slot #${snap.model_slot}     : ${snap.model_id}`);
  log(`Verification Mode : ${snap.supports_opml_dispute ? c.green(snap.verification_mode) : c.yellow(`${snap.verification_mode} (Tier B — no opml-judge fraud proofs)`)}`);
  log(
    `Voucher / Tier    : v${snap.voucher_version} (${snap.voucher_version === 2 ? "184B BTSR_MPP_VOUCH_2" : "120B BTSR_MPP_VOUCH_1"}) | tier=${snap.channel_tier} | settlement=${snap.settlement_mode}`,
  );
  if (snap.bedrock_region) {
    log(`Bedrock Region    : ${snap.bedrock_region}`);
  }
  if (snap.advertised_models && snap.advertised_models.length > 0) {
    const preview = snap.advertised_models.slice(0, 6).join(", ");
    const extra = snap.advertised_models.length > 6 ? `, +${snap.advertised_models.length - 6} more` : "";
    log(`Advertised Models : ${snap.advertised_models.length} (${preview}${extra})`);
  }
  log(`Weights Root      : ${shortHex(snap.weights_root, 16, 12)}`);
  log(`Channel Budget    : ${snap.deposit_usdc} USDC (${formatPricePerToken(snap.price_per_token_stroops)})`);
  log(
    `Channel State     : ${snap.channel_id !== null ? `#${snap.channel_id} (OPEN)` : "lazy (resumes or opens a channel on the first completion)"}`,
  );
  log(`Privacy Tier      : ${snap.privacy_tier} (Secret/PII Guard ${allowSensitive ? "BYPASSED" : "ACTIVE"})`);
  log("");
  log("OpenAI SDK / curl usage:");
  log(`  OPENAI_BASE_URL=${running.baseUrl}/v1 OPENAI_API_KEY=${http.apiKey ? "<your --api-key>" : "starcast"}`);
  log(`  POST ${running.baseUrl}/v1/chat/completions  (stream: true or false)`);
  log(`  GET  ${running.baseUrl}/v1/models`);
  log(`  GET  ${running.baseUrl}/v1/mpp/status`);
  log(`  POST ${running.baseUrl}/v1/mpp/topup   {"extra_usdc": 2}`);
  log(`  POST ${running.baseUrl}/v1/mpp/dispute`);
  log(`  POST ${running.baseUrl}/v1/mpp/reconcile`);
  log(`  POST ${running.baseUrl}/v1/mpp/close`);
  log("");
  log(
    providerWalletSecret
      ? "Press Ctrl+C to run cooperative_close on Stellar Testnet and exit."
      : "Press Ctrl+C to stop the local proxy (prints channel recovery info while awaiting provider settlement; pass --provider-wallet for instant cooperative_close).",
  );

  await runUntilSignal(running.shutdown);
  return 0;
}

// ---------------------------------------------------------------------------
// Command: `v1-vault`, and `v1-proxy --vault`
// ---------------------------------------------------------------------------

function parseVaultId(flags: Map<string, string | boolean>): bigint | undefined {
  const raw = getStringFlag(flags, "vault-id")?.trim();
  if (raw === undefined && !flags.has("vault-id")) return undefined;
  if (raw === undefined || !/^\d+$/.test(raw)) throw new Error("--vault-id must be a vault ID.");
  return BigInt(raw);
}

function requireVaultId(flags: Map<string, string | boolean>): bigint {
  const vaultId = parseVaultId(flags);
  if (vaultId === undefined) throw new Error("Pass --vault-id <id>.");
  return vaultId;
}

function vaultSessionOptions(flags: Map<string, string | boolean>): VaultSessionOptions {
  const challengeWindowLedgers = getNumberFlag(
    flags,
    "challenge-window",
    TESTNET_DEFAULTS.defaultChallengeWindowLedgers,
  );
  if (!Number.isInteger(challengeWindowLedgers) || challengeWindowLedgers < 1) {
    throw new Error("--challenge-window must be a positive number of ledgers.");
  }
  return {
    providerUrls: [],
    vaultId: parseVaultId(flags),
    budgetUsdc: getNumberFlag(flags, "budget", TESTNET_DEFAULTS.defaultBudgetUsdc),
    challengeWindowLedgers,
    coordinatorUrl: coordinatorUrlFor(getStringFlag(flags, "vault-contract"), getStringFlag(flags, "coordinator")),
    walletSecret: getStringFlag(flags, "wallet") || process.env.STARCAST_WALLET_SECRET,
    networkOverrides: {
      rpcUrl: getStringFlag(flags, "rpc-url"),
      vaultContractId: getStringFlag(flags, "vault-contract"),
      opmlJudgeV2Id: getStringFlag(flags, "judge-contract"),
      tokenContractId: getStringFlag(flags, "token-contract"),
    },
    logger: (line) => log(line),
  };
}

async function withVaultSession<T>(
  opts: VaultSessionOptions,
  work: (session: MppVaultSession) => Promise<T>,
): Promise<T> {
  const session = await MppVaultSession.init(opts);
  try {
    return await work(session);
  } finally {
    await session.close();
  }
}

function logLockedLeases(leases: VaultLockedLease[]): void {
  for (const lease of leases) {
    log(
      `  ${formatUsdcUnits(lease.lockedStroops)} USDC held by lease #${lease.leaseId} of ${lease.providerUrl ?? lease.provider} until ledger ${lease.unlockLedger}`,
    );
  }
}

function logExitSteps(vaultId: bigint, unlockLedger: number): void {
  log(`The vault pays nobody from now on. Its balance unlocks at ledger ${unlockLedger}. After that, run:`);
  log(`  starcast v1-vault exit --vault-id ${vaultId} --finalize`);
}

async function cmdVaultStatus(flags: Map<string, string | boolean>): Promise<number> {
  const vaultId = requireVaultId(flags);
  const opts = vaultSessionOptions(flags);
  const stellar = new StellarVaultClient(opts.networkOverrides ?? {});
  const vault = await stellar.getVault(vaultId);

  section(`Vault #${vaultId}`);
  log(`Status            : ${vault.status === "Active" ? c.green(vault.status) : c.yellow(vault.status)}`);
  log(`Owner             : ${vault.client}`);
  log(`Available         : ${c.bold(formatUsdcUnits(vault.availableBalance))} USDC`);
  log(`Deposited / Paid  : ${formatUsdcUnits(vault.totalDeposited)} / ${formatUsdcUnits(vault.totalSettled)} USDC`);
  log(`Withdrawn         : ${formatUsdcUnits(vault.totalWithdrawn)} USDC`);
  log(`Open claims       : ${vault.pendingClaimCount} (${formatUsdcUnits(vault.totalPending)} USDC)`);
  if (vault.status === "Exiting") log(`Exit unlocks at   : ledger ${vault.exitUnlockLedger}`);

  if (!opts.coordinatorUrl) return 0;
  // Leases are private to the vault's owner, so the Coordinator wants a signature.
  const secret = opts.walletSecret ?? readSavedWalletSecret();
  if (!secret) {
    log(c.dim("Leases: pass the vault owner's --wallet to list them."));
    return 0;
  }
  try {
    const coordinator = new VaultCoordinatorClient(opts.coordinatorUrl, Keypair.fromSecret(secret));
    await readCoordinatorInfo(coordinator, stellar.config);
    const state = await coordinator.getState(vaultId);
    log(`Withdrawable now  : ${formatUsdcUnits(state.withdrawableNow)} USDC`);
    log(`Active leases     : ${state.activeLeases.length}`);
    logLockedLeases(state.activeLeases);
  } catch (err) {
    log(c.yellow(`Leases: ${errorMessage(err)}`));
  }
  return 0;
}

async function cmdVault(
  flags: Map<string, string | boolean>,
  positionals: string[],
): Promise<number> {
  const action = positionals[0];
  switch (action) {
    case "status":
      return cmdVaultStatus(flags);

    case "open":
      if (flags.has("vault-id")) throw new Error("v1-vault open creates a new vault, so it takes no --vault-id.");
      return withVaultSession({ ...vaultSessionOptions(flags), newVault: true }, async (session) => {
        const vaultId = await session.ensureOpen();
        log(c.green(`Vault #${vaultId} is open.`));
        process.stdout.write(`${vaultId}\n`);
        return 0;
      });

    case "topup": {
      requireVaultId(flags);
      const amount = getStringFlag(flags, "amount");
      if (amount === undefined) throw new Error("Pass --amount <usdc>.");
      return withVaultSession(vaultSessionOptions(flags), async (session) => {
        const topup = await session.topUp(amount);
        log(
          c.green(
            `${topup.recovered ? "An earlier top-up had already gone through. Added" : "Added"} ${formatUsdcUnits(topup.extraStroops)} USDC; ${formatUsdcUnits(topup.availableStroops)} USDC available.`,
          ),
        );
        log(`  ${txExplorerUrl(topup.txHash)}`);
        return 0;
      });
    }

    case "withdraw": {
      const vaultId = requireVaultId(flags);
      const amount = getStringFlag(flags, "amount");
      return withVaultSession(vaultSessionOptions(flags), async (session) => {
        const result = await session.withdraw({
          amountStroops: amount === undefined ? undefined : usdcToUnits(amount),
          exitIfUnreachable: getBoolFlag(flags, "exit-if-unreachable"),
        });
        if (result.exit) {
          logExitSteps(vaultId, result.exit.unlockLedger);
          return 0;
        }
        log(
          `Withdrew ${c.bold(formatUsdcUnits(result.withdrawnStroops))} USDC; ${formatUsdcUnits(result.availableStroops)} USDC left in vault #${vaultId}.`,
        );
        if (result.txHash) log(`  ${txExplorerUrl(result.txHash)}`);
        logLockedLeases(result.lockedLeases);
        return result.withdrawnStroops > 0n ? 0 : 1;
      });
    }

    case "exit": {
      const vaultId = requireVaultId(flags);
      return withVaultSession(vaultSessionOptions(flags), async (session) => {
        if (getBoolFlag(flags, "finalize")) {
          const { refundedStroops, txHash } = await session.finalizeExit();
          log(c.green(`Vault #${vaultId} is closed; ${formatUsdcUnits(refundedStroops)} USDC returned.`));
          log(`  ${txExplorerUrl(txHash)}`);
          return 0;
        }
        const { unlockLedger } = await session.requestExit();
        logExitSteps(vaultId, unlockLedger);
        return 0;
      });
    }

    default:
      throw new Error(
        `${action === undefined ? "Say what to do" : "Unknown v1-vault command"}. Use open, status, topup, withdraw or exit.`,
      );
  }
}

/** Flags that only mean something for a payment channel. Ignoring one could surprise its user. */
const CHANNEL_ONLY_FLAGS = [
  "simulate-fraud",
  "fraud-layer",
  "fraud-row",
  "fraud-delta",
  "no-onchain",
  "resume-open-tx",
  "resume-channel",
  "new-channel",
  "ttl-ledgers",
  "legacy-v1-contract",
  "provider-wallet",
  "provider-address",
  "channel-contract",
];

async function cmdVaultProxy(flags: Map<string, string | boolean>): Promise<number> {
  const misplaced = CHANNEL_ONLY_FLAGS.filter((flag) => flags.has(flag));
  if (misplaced.length > 0) {
    throw new Error(`${misplaced.map((f) => `--${f}`).join(", ")} cannot be used with --vault.`);
  }
  const http = parseProxyHttpOptions(flags);
  const opts: VaultProxyServerOptions = {
    ...vaultSessionOptions(flags),
    ...http,
    providerUrls: (getStringFlag(flags, "provider") || TESTNET_DEFAULTS.defaultProviderUrl)
      .split(",")
      .map((url) => url.trim())
      .filter(Boolean),
    defaultModel: getStringFlag(flags, "model"),
    maxPricePerTokenStroops: parseOptionalMaxPrice(flags),
    maxTokensDefault: parseMaxTokensDefault(flags),
    cadence: parseCadence(flags),
    strictVouchers: getBoolFlag(flags, "strict-vouchers"),
    allowSensitive: getBoolFlag(flags, "allow-sensitive"),
    streamIdleTimeoutMs: parseStreamTimeoutMs(flags),
    allowUnauthenticatedWithdraw: getBoolFlag(flags, "allow-unauthenticated-withdraw"),
  };

  section("Starcast OpenAI-Compatible MPP Proxy (one vault, many providers)");
  const { session, baseUrl, shutdown } = await startStarcastVaultProxy(opts);
  log(`${c.green(c.bold("PROXY READY"))}        : ${baseUrl}/v1`);
  for (const host of session.hosts) {
    const tier = host.tier === 0 ? c.green("Tier A, OPML verified") : c.yellow("Tier B, UNVERIFIED_RELAY");
    const models = host.info.models?.length ? `${host.info.models.length} models` : host.info.model_id;
    log(`Provider          : ${host.url} (${tier}, ${models}, privacy ${host.info.privacy_tier})`);
  }
  log(`Vault Contract    : ${session.stellar.config.vaultContractId}`);
  log(
    `Vault             : ${session.vaultId !== null ? `#${session.vaultId}` : `opens with ${opts.budgetUsdc} USDC on the first completion`}`,
  );
  log(`Lease Coordinator : ${session.coordinator?.baseUrl}`);
  log(`Secret/PII Guard  : ${opts.allowSensitive ? "BYPASSED" : "ACTIVE"}`);
  log("");
  log("OpenAI SDK / curl usage:");
  log(`  OPENAI_BASE_URL=${baseUrl}/v1 OPENAI_API_KEY=${http.apiKey ? "<your --api-key>" : "starcast"}`);
  log(`  POST ${baseUrl}/v1/chat/completions  (stream: true or false)`);
  log(`  GET  ${baseUrl}/v1/models`);
  log(`  GET  ${baseUrl}/v1/mpp/vault`);
  log(`  POST ${baseUrl}/v1/mpp/vault/topup     {"extra_usdc": 2}`);
  log(`  POST ${baseUrl}/v1/mpp/vault/withdraw  {"amount_usdc": 1}  (no amount: everything)`);
  log("");
  log("Press Ctrl+C to stop. The vault stays open, and the next start reuses it.");

  await runUntilSignal(shutdown);
  return 0;
}

/** What only the v1 commands know. They were called `proxy` and `vault` until v2 became the default. */
const V1_ONLY_FLAGS = [
  ...CHANNEL_ONLY_FLAGS,
  "allow-client-privacy-override",
  "allow-sensitive",
  "allow-unauthenticated-topup",
  "allow-unauthenticated-withdraw",
  "budget",
  "cadence",
  "challenge-window",
  "coordinator",
  "eager-open",
  "exit-if-unreachable",
  "finalize",
  "judge-contract",
  "max-price",
  "max-tokens",
  "max-topup-usdc",
  "provider",
  "stream-timeout",
  "strict-vouchers",
  "vault",
  "vault-contract",
  "vault-id",
];
const V1_ONLY_VAULT_ACTIONS = ["open", "topup", "exit"];

/** Says where a v1 command line has to go now, before v2 calls its options unknown. */
function refuseV1Usage(command: "proxy" | "vault", { flags, positionals }: ParsedArgs): void {
  const flag = V1_ONLY_FLAGS.find((name) => flags.has(name));
  const action = command === "vault" && V1_ONLY_VAULT_ACTIONS.find((name) => name === positionals[0]);
  if (!flag && !action) return;
  throw new Error(
    `"starcast ${command}" has no ${action ? `command "${action}"` : `option --${flag}`}. That is now part of "starcast v1-${command}".`,
  );
}

// ---------------------------------------------------------------------------
// Main Entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const parsed = parseArgv(process.argv.slice(2));
  if (getBoolFlag(parsed.flags, "no-color")) {
    colorEnabled = false;
    stdoutColorEnabled = false;
  }

  if (getBoolFlag(parsed.flags, "version")) {
    process.stdout.write("starcast 0.1.0\n");
    process.exit(0);
  }

  if (getBoolFlag(parsed.flags, "help") || parsed.command === "help") {
    if (parsed.command === "sell") process.stdout.write(`${SELL_HELP}\n`);
    else printHelp();
    process.exit(0);
  }

  if (parsed.flags.has("max-topup-xlm")) {
    // Reading the old flag as USDC would silently change what a number means.
    throw new Error("--max-topup-xlm was renamed to --max-topup-usdc: amounts are now in USDC.");
  }

  if (parsed.flags.has("require-e2ee") && !["proxy", "v2-proxy"].includes(parsed.command)) {
    // Ignored, it would look as if the request was encrypted.
    throw new Error(
      "This command has no option --require-e2ee. Only proxy can encrypt requests end to end.",
    );
  }

  let exitCode = 0;
  switch (parsed.command) {
    case "init":
      exitCode = await cmdInit(parsed.flags, parsed.positionals, log, { ask: terminalAsk(), program: programCommand() });
      break;
    case "sell":
      exitCode = await cmdSell(parsed.flags, parsed.positionals, log, { ask: terminalAsk(), program: programCommand() });
      break;
    case "info":
      exitCode = await cmdInfo(parsed.flags);
      break;
    case "stream":
      exitCode = await cmdStream(parsed.flags);
      break;
    case "v1-proxy":
      exitCode = await cmdProxy(parsed.flags);
      break;
    case "v1-vault":
      exitCode = await cmdVault(parsed.flags, parsed.positionals);
      break;
    case "proxy":
    case "v2-proxy": {
      refuseV1Usage("proxy", parsed);
      if (parsed.positionals.length > 0) {
        // Most likely an option without its dashes, which must not be taken for left out.
        throw new Error(
          'Unexpected argument. "starcast proxy" takes only options, which start with "--".',
        );
      }
      const proxy = await openV2Proxy(
        parsed.flags,
        parseProxyHttpOptions(parsed.flags, DEFAULT_V2_PORT),
        log,
      );
      await runUntilSignal(proxy.shutdown);
      break;
    }
    case "vault":
    case "v2-vault":
      refuseV1Usage("vault", parsed);
      exitCode = await cmdV2Vault(parsed.flags, parsed.positionals, log);
      break;
    case "channel":
      exitCode = await cmdChannel(parsed.flags, parsed.positionals);
      break;
    case "refund":
      exitCode = await cmdRefund(parsed.flags, parsed.positionals);
      break;
    case "check-voucher":
      exitCode = cmdCheckVoucher();
      break;
    default:
      // Not repeated, as people paste their secret key by mistake.
      throw new Error('Unknown command. Run "starcast --help".');
  }

  process.exit(exitCode);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${c.red(`Error: ${redactSecrets(msg)}`)}\n`);
  process.exit(1);
});
