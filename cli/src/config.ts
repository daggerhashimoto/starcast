/**
 * Live Stellar Testnet (Protocol 30 "Bell" + Protocol 25 "X-Ray") defaults
 * and formatting utilities for `starcast`.
 */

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
    "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH",
  opmlJudgeV2Id:
    process.env.OPML_JUDGE_V2_ID?.trim() ||
    "CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2",
  nativeXlmSacId:
    process.env.NATIVE_XLM_SAC_ID?.trim() ||
    "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  /** `mpp-vault` contract. Nothing is deployed on Testnet yet, so there is no built-in ID to trust. */
  vaultContractId: process.env.VAULT_CONTRACT_ID?.trim() || "",
  vaultCoordinatorUrl: process.env.VAULT_COORDINATOR_URL?.trim() || "",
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
  defaultBudgetXlm: 2,
  defaultMaxTopUpXlm: 10,
  defaultMaxTokens: 512,
  defaultVoucherCadence: 8,
  defaultPricePerTokenStroops: 1000n,
} as const;

/** Most tokens one reply may ever ask for. A host's and a model's own limits are usually lower. */
export const MAX_REPLY_TOKENS = 128_000;

export const STROOPS_PER_XLM = 10_000_000n;

export interface StellarNetworkConfig {
  rpcUrl: string;
  friendbotUrl: string;
  networkPassphrase: string;
  mppChannelId: string;
  opmlJudgeV2Id: string;
  nativeXlmSacId: string;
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
    nativeXlmSacId: overrides.nativeXlmSacId?.trim() || TESTNET_DEFAULTS.nativeXlmSacId,
    vaultContractId: overrides.vaultContractId?.trim() || TESTNET_DEFAULTS.vaultContractId,
  };
}

/** Convert decimal XLM (number or string) into exact integer stroops (1 XLM = 10,000,000 stroops). */
export function xlmToStroops(xlm: number | string): bigint {
  const str = String(xlm).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) {
    throw new Error(`Invalid XLM amount: "${str}"`);
  }
  const [wholePart, fracPart = ""] = str.split(".");
  if (fracPart.length > 7) {
    throw new Error(`XLM amount "${str}" has more than 7 decimal places (stroop precision).`);
  }
  const paddedFrac = fracPart.padEnd(7, "0");
  return BigInt(wholePart) * STROOPS_PER_XLM + BigInt(paddedFrac || "0");
}

/** Format integer stroops into human-readable XLM string (e.g. `1000` -> `0.0001`). */
export function formatStroopsToXlm(stroops: bigint | number): string {
  const value = typeof stroops === "bigint" ? stroops : BigInt(Math.trunc(stroops));
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const whole = abs / STROOPS_PER_XLM;
  const frac = (abs % STROOPS_PER_XLM).toString().padStart(7, "0").replace(/0+$/, "");
  const formatted = frac.length > 0 ? `${whole}.${frac}` : `${whole}`;
  return neg ? `-${formatted}` : formatted;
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
    throw new Error(`Invalid provider URL "${url}": expected an http:// or https:// URL.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      `Unsupported provider URL scheme "${parsed.protocol}": only https:// (or loopback http://) is allowed.`,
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
