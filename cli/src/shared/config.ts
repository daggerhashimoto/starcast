/** Stellar Testnet defaults, amounts and addresses that every part of the CLI uses. */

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
  /** Stellar Asset Contract of the token every deposit, price, stake and bond is paid in. */
  tokenContractId:
    process.env.STARCAST_TOKEN_CONTRACT_ID?.trim() ||
    "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  /** Classic asset behind `tokenContractId`; wallets need a trustline to it. Default: Circle's Testnet USDC. */
  assetCode: process.env.STARCAST_ASSET_CODE?.trim() || "USDC",
  assetIssuer:
    process.env.STARCAST_ASSET_ISSUER?.trim() ||
    "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  /** USDC a wallet the CLI creates buys with its Friendbot XLM. */
  walletUsdcTarget: 50,
  /** Most test XLM a wallet setup may spend per USDC bought. */
  maxXlmPerUsdc: 5,
} as const;

/** Wire amounts (`*_stroops` fields) count units of 1e-7 USDC; USDC has 7 decimals like XLM. */
export const UNITS_PER_USDC = 10_000_000n;

/**
 * Most we offer to pay per operation, in stroops of XLM (0.01 XLM). The network charges the going
 * rate, usually 100, so this only matters when it is busy: at the 100 minimum, a wallet setup can
 * lose out to other DEX trades until it expires.
 */
export const MAX_FEE_PER_OPERATION = "100000";

/** Named as the sender when a call is only simulated. It signs nothing, and any account would do. */
export const SIMULATION_ADDRESS = "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV";

export interface NetworkConfig {
  rpcUrl: string;
  friendbotUrl: string;
  networkPassphrase: string;
  tokenContractId: string;
  assetCode: string;
  assetIssuer: string;
}

export function createNetworkConfig(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    rpcUrl: overrides.rpcUrl?.trim() || TESTNET_DEFAULTS.rpcUrl,
    friendbotUrl: overrides.friendbotUrl?.trim() || TESTNET_DEFAULTS.friendbotUrl,
    networkPassphrase:
      overrides.networkPassphrase?.trim() || TESTNET_DEFAULTS.networkPassphrase,
    tokenContractId: overrides.tokenContractId?.trim() || TESTNET_DEFAULTS.tokenContractId,
    assetCode: overrides.assetCode?.trim() || TESTNET_DEFAULTS.assetCode,
    assetIssuer: overrides.assetIssuer?.trim() || TESTNET_DEFAULTS.assetIssuer,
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
