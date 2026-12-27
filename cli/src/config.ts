/** Settings of the v1 channels, judge and vault, on top of `shared/config.ts`. */

import {
  type NetworkConfig,
  SIMULATION_ADDRESS,
  TESTNET_DEFAULTS as SHARED_DEFAULTS,
  createNetworkConfig as createSharedConfig,
} from "./shared/config.js";

// `TESTNET_DEFAULTS` and `createNetworkConfig` below replace the ones from there.
export * from "./shared/config.js";

/** Tokens per voucher. A strict gateway pauses for each one, so shorter intervals slow the reply. */
export const MIN_VOUCHER_CADENCE = 32;
export const MAX_VOUCHER_CADENCE = 128;

/** The public `mpp-vault` contract, and the only Coordinator that serves it. */
const PUBLIC_VAULT = {
  contractId: "CDNXN6XYTAI4HCBGFPIP26IGDESYDWHJ4UUKXZTO6XMZFHZS7FBMNWLN",
  coordinatorUrl: "https://starcast-gateway.0ai.run",
};

export const TESTNET_DEFAULTS = {
  ...SHARED_DEFAULTS,
  mppChannelId:
    process.env.MPP_CHANNEL_CONTRACT_ID?.trim() ||
    "CCS4YM2WB4MY3Q6HICSYKR6FQNZRNIBCPWY3RSDZY5Y6Y7PMWN74ZGNZ",
  opmlJudgeV2Id:
    process.env.OPML_JUDGE_V2_ID?.trim() ||
    "CBBLMFOS4RBM6EQLGM5FFHCVUIXERIVB4TEQDA2EDODOHPGU2OXLKRGD",
  /** `mpp-vault` contract. The Coordinator's key is checked against it. */
  vaultContractId: process.env.VAULT_CONTRACT_ID?.trim() || PUBLIC_VAULT.contractId,
  defaultProviderAddress: process.env.MPP_PROVIDER_ADDRESS?.trim() || SIMULATION_ADDRESS,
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

export interface StellarNetworkConfig extends NetworkConfig {
  mppChannelId: string;
  opmlJudgeV2Id: string;
  /** Empty until `--vault-contract` or `VAULT_CONTRACT_ID` names one. */
  vaultContractId: string;
}

export function createNetworkConfig(
  overrides: Partial<StellarNetworkConfig> = {},
): StellarNetworkConfig {
  return {
    ...createSharedConfig(overrides),
    mppChannelId: overrides.mppChannelId?.trim() || TESTNET_DEFAULTS.mppChannelId,
    opmlJudgeV2Id: overrides.opmlJudgeV2Id?.trim() || TESTNET_DEFAULTS.opmlJudgeV2Id,
    vaultContractId: overrides.vaultContractId?.trim() || TESTNET_DEFAULTS.vaultContractId,
  };
}
