/** Where Starcast v2 lives on Stellar Testnet. All of it is public. */

import type { SettlementChain } from "./manifest.js";
import { readBaseUrl } from "./net_guard.js";

export interface StarcastConfig {
  chain: SettlementChain;
  networkPassphrase: string;
  directoryUrl: string;
  pointsUrl: string;
  /** Answers for free and without a wallet, but not end-to-end encrypted. See `free_relay.ts`. */
  relayUrl: string;
  rpcUrl: string;
  horizonUrl: string;
  friendbotUrl: string;
  /** Holds buyers' USDC. */
  depositsContract: string;
  /** Opens and settles payment channels out of the deposits. */
  channelsContract: string;
  /** The Stellar Asset Contract of `USDC:<usdcIssuer>`. */
  usdcContract: string;
  usdcIssuer: string;
  /** Where people get Testnet USDC by hand. */
  manualFaucetUrl: string;
  /** Accept sellers on this computer. Never true in a production build. */
  allowLocalEndpoints: boolean;
}

/** Set by Vite, and missing in Node. Only `npm run dev` lets these replace anything. */
interface DevEnv {
  DEV?: boolean;
  VITE_DIRECTORY_URL?: string;
  VITE_POINTS_URL?: string;
  VITE_FREE_RELAY_URL?: string;
}
const env: DevEnv = (import.meta as unknown as { env?: DevEnv }).env ?? {};
const dev = env.DEV ? env : {};
const allowLocalEndpoints = dev.DEV ?? false;

export const STARCAST_CONFIG: Readonly<StarcastConfig> = Object.freeze({
  chain: "stellar-testnet",
  networkPassphrase: "Test SDF Network ; September 2015",
  directoryUrl: dev.VITE_DIRECTORY_URL ?? "https://directory.0ai.run",
  pointsUrl: dev.VITE_POINTS_URL ?? "https://points.0ai.run",
  relayUrl: readBaseUrl(dev.VITE_FREE_RELAY_URL ?? "https://starcast-gateway.0ai.run", "VITE_FREE_RELAY_URL", { allowLocal: allowLocalEndpoints }),
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  friendbotUrl: "https://friendbot.stellar.org",
  depositsContract: "CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO",
  channelsContract: "CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S",
  usdcContract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  usdcIssuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  manualFaucetUrl: "https://faucet.circle.com",
  allowLocalEndpoints,
});
