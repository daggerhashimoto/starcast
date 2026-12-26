/**
 * Live Stellar Testnet (Protocol 30 "Bell" + Protocol 25 "X-Ray") defaults
 * and formatting utilities for `starcast`.
 */

/** Tokens per voucher. A strict gateway pauses for each one, so shorter intervals slow the reply. */
export const MIN_VOUCHER_CADENCE = 32;
export const MAX_VOUCHER_CADENCE = 128;

/** The public `mpp-vault` contract, and the only Coordinator that serves it. */
const PUBLIC_VAULT = {
  contractId: "CDNXN6XYTAI4HCBGFPIP26IGDESYDWHJ4UUKXZTO6XMZFHZS7FBMNWLN",
  coordinatorUrl: "https://starcast-gateway.0ai.run",
};

export const TESTNET_DEFAULTS = {
  rpcUrl:
    process.env.STARCAST_RPC_URL?.trim() ||
    process.env.BITS_RPC_URL?.trim() ||
    "https://soroban-testnet.stellar.org",
  friendbotUrl:
    process.env.STARCAST_FRIENDBOT_URL?.trim() ||
    process.env.BITS_FRIENDBOT_URL?.trim() ||
    "https://friendbot.stellar.org",
  networkPassphrase:
    process.env.STARCAST_NETWORK_PASSPHRASE?.trim() ||
    process.env.BITS_NETWORK_PASSPHRASE?.trim() ||
    "Test SDF Network ; September 2015",
  mppChannelId:
    process.env.MPP_CHANNEL_CONTRACT_ID?.trim() ||
    "CCS4YM2WB4MY3Q6HICSYKR6FQNZRNIBCPWY3RSDZY5Y6Y7PMWN74ZGNZ",
  opmlJudgeV2Id:
    process.env.OPML_JUDGE_V2_ID?.trim() ||
    "CBBLMFOS4RBM6EQLGM5FFHCVUIXERIVB4TEQDA2EDODOHPGU2OXLKRGD",
  /** Stellar Asset Contract of the token every deposit, price, stake and bond is paid in. */
  tokenContractId:
    process.env.STARCAST_TOKEN_CONTRACT_ID?.trim() ||
    "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  /** Classic asset behind `tokenContractId`; wallets need a trustline to it. Default: Circle's Testnet USDC. */
  assetCode: process.env.STARCAST_ASSET_CODE?.trim() || "USDC",
  assetIssuer:
    process.env.STARCAST_ASSET_ISSUER?.trim() ||
    "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  /** `mpp-vault` contract. The Coordinator's key is checked against it. */
  vaultContractId: process.env.VAULT_CONTRACT_ID?.trim() || PUBLIC_VAULT.contractId,
  defaultProviderAddress:
    process.env.MPP_PROVIDER_ADDRESS?.trim() ||
    "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV",
  defaultProviderUrl:
    process.env.MPP_PROVIDER_URL?.trim() ||
    "https://starcast-gateway.0ai.run",
  defaultModelSlot: 3,
  defaultWeightsRoot:
    "1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87",
  defaultChallengeWindowLedgers: 60,
  defaultTtlLedgers: 720,
  defaultBudgetUsdc: 2,
  defaultMaxTopUpUsdc: 10,
  defaultMaxTokens: 4096,
  defaultVoucherCadence: MIN_VOUCHER_CADENCE,
  /** USDC a wallet the CLI creates buys with its Friendbot XLM. */
  walletUsdcTarget: 50,
  /** Most test XLM a wallet setup may spend per USDC bought. */
  maxXlmPerUsdc: 5,
} as const;

/**
 * The Coordinator for a vault contract. The public one is only assumed for the public contract:
 * asking it about any other vault would look like that vault's own Coordinator is down, which is
 * what lets `--exit-if-unreachable` start an exit.
 */
export function coordinatorUrlFor(vaultContractId?: string, given?: string): string | undefined {
  const url = given?.trim() || process.env.VAULT_COORDINATOR_URL?.trim();
  if (url) return url;
  const contract = vaultContractId?.trim() || TESTNET_DEFAULTS.vaultContractId;
  return contract === PUBLIC_VAULT.contractId ? PUBLIC_VAULT.coordinatorUrl : undefined;
}

/** Most tokens one reply may ever ask for. A host's and a model's own limits are usually lower. */
export const MAX_REPLY_TOKENS = 128_000;

/** Wire amounts (`*_stroops` fields) count units of 1e-7 USDC; USDC has 7 decimals like XLM. */
export const UNITS_PER_USDC = 10_000_000n;

/**
 * Most we offer to pay per operation, in stroops of XLM (0.01 XLM). The network charges the going
 * rate, usually 100, so this only matters when it is busy: at the 100 minimum, a wallet setup can
 * lose out to other DEX trades until it expires.
 */
export const MAX_FEE_PER_OPERATION = "100000";

export interface StellarNetworkConfig {
  rpcUrl: string;
  friendbotUrl: string;
  networkPassphrase: string;
  mppChannelId: string;
  opmlJudgeV2Id: string;
  tokenContractId: string;
  assetCode: string;
  assetIssuer: string;
  /** Empty until `--vault-contract` or `VAULT_CONTRACT_ID` names one. */
  vaultContractId: string;
}

export function createNetworkConfig(
  overrides: Partial<StellarNetworkConfig> = {},
): StellarNetworkConfig {
  return {
    rpcUrl: overrides.rpcUrl?.trim() || TESTNET_DEFAULTS.rpcUrl,
    friendbotUrl: overrides.friendbotUrl?.trim() || TESTNET_DEFAULTS.friendbotUrl,
    networkPassphrase:
      overrides.networkPassphrase?.trim() || TESTNET_DEFAULTS.networkPassphrase,
    mppChannelId: overrides.mppChannelId?.trim() || TESTNET_DEFAULTS.mppChannelId,
    opmlJudgeV2Id: overrides.opmlJudgeV2Id?.trim() || TESTNET_DEFAULTS.opmlJudgeV2Id,
    tokenContractId: overrides.tokenContractId?.trim() || TESTNET_DEFAULTS.tokenContractId,
    assetCode: overrides.assetCode?.trim() || TESTNET_DEFAULTS.assetCode,
    assetIssuer: overrides.assetIssuer?.trim() || TESTNET_DEFAULTS.assetIssuer,
    vaultContractId: overrides.vaultContractId?.trim() || TESTNET_DEFAULTS.vaultContractId,
  };
}

/** Convert a decimal USDC amount (number or string) into exact integer units (1 USDC = 10,000,000 units). */
export function usdcToUnits(usdc: number | string): bigint {
  const str = String(usdc).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) {
    // Not repeated here or below, as people paste their secret key by mistake.
    throw new Error("Invalid USDC amount: expected a number such as 2.5.");
  }
  const [wholePart, fracPart = ""] = str.split(".");
  if (fracPart.length > 7) {
    throw new Error("Invalid USDC amount: it has more than 7 decimal places.");
  }
  const paddedFrac = fracPart.padEnd(7, "0");
  return BigInt(wholePart) * UNITS_PER_USDC + BigInt(paddedFrac || "0");
}

/** Format integer units as a plain decimal USDC string (e.g. `42000` -> `0.0042`). */
export function formatUsdcUnits(units: bigint | number): string {
  const value = typeof units === "bigint" ? units : BigInt(Math.trunc(units));
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const whole = abs / UNITS_PER_USDC;
  const frac = (abs % UNITS_PER_USDC).toString().padStart(7, "0").replace(/0+$/, "");
  const formatted = frac.length > 0 ? `${whole}.${frac}` : `${whole}`;
  return neg ? `-${formatted}` : formatted;
}

/** `42000` -> `0.0042 USDC`. */
export function formatUsdc(units: bigint | number): string {
  return `${formatUsdcUnits(units)} USDC`;
}

/** A per-token price with its per-1M-token equivalent, e.g. `10` -> `0.000001 USDC/token ($1 per 1M tokens)`. */
export function formatPricePerToken(units: bigint | number): string {
  const value = typeof units === "bigint" ? units : BigInt(Math.trunc(units));
  return `${formatUsdcUnits(value)} USDC/token ($${formatUsdcUnits(value * 1_000_000n)} per 1M tokens)`;
}

export function txExplorerUrl(txHash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${txHash}`;
}

export function accountExplorerUrl(address: string): string {
  return `https://stellar.expert/explorer/testnet/account/${address}`;
}

export function contractExplorerUrl(contractId: string): string {
  return `https://stellar.expert/explorer/testnet/contract/${contractId}`;
}

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function isStrictLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

export function validateProviderBaseUrl(url: string): { baseUrl: string; insecureRemoteHttp: boolean } {
  const baseUrl = normalizeBaseUrl(url);
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error("Invalid provider URL: expected an http:// or https:// URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      "Unsupported provider URL scheme: only https:// (or loopback http://) is allowed.",
    );
  }
  const insecureRemoteHttp = parsed.protocol === "http:" && !isStrictLoopbackHost(parsed.hostname);
  return { baseUrl, insecureRemoteHttp };
}

export function shortHex(hex: string, head = 12, tail = 8): string {
  const clean = hex.trim();
  if (clean.length <= head + tail + 3) return clean;
  return `${clean.slice(0, head)}...${clean.slice(-tail)}`;
}
