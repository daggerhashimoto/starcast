/**
 * The Stellar SDK and the Freighter API, each loaded once and only when something needs it. They are
 * most of this app's code, and nobody needs them to look around.
 */

export type StellarSdk = typeof import("@stellar/stellar-sdk");
export type FreighterApi = typeof import("@stellar/freighter-api");

let sdk: Promise<StellarSdk> | undefined;
let freighter: Promise<FreighterApi> | undefined;

export function loadStellarSdk(): Promise<StellarSdk> {
  sdk ??= import("@stellar/stellar-sdk").catch((err: unknown) => {
    // So that a lost connection does not last until the page is loaded again.
    sdk = undefined;
    throw err;
  });
  return sdk;
}

export function loadFreighterApi(): Promise<FreighterApi> {
  freighter ??= import("@stellar/freighter-api").catch((err: unknown) => {
    freighter = undefined;
    throw err;
  });
  return freighter;
}
