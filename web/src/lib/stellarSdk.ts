/**
 * On-demand dynamic loaders for `@stellar/stellar-sdk` and `@stellar/freighter-api`.
 * Keeps the 600+ KiB Stellar SDK bundle out of the eager first-paint entry graph.
 */

export type StellarSdkModule = typeof import("@stellar/stellar-sdk");
export type FreighterApiModule = typeof import("@stellar/freighter-api");

let stellarSdkPromise: Promise<StellarSdkModule> | null = null;
let freighterApiPromise: Promise<FreighterApiModule> | null = null;

export function loadStellarSdk(): Promise<StellarSdkModule> {
  if (!stellarSdkPromise) {
    stellarSdkPromise = import("@stellar/stellar-sdk");
  }
  return stellarSdkPromise;
}

export function loadFreighterApi(): Promise<FreighterApiModule> {
  if (!freighterApiPromise) {
    freighterApiPromise = import("@stellar/freighter-api");
  }
  return freighterApiPromise;
}
