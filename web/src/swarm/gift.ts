/**
 * A gift for the phone that scans a code: two accounts on Stellar with the stake of one device and what a
 * call costs. A new phone would have to open its own accounts and buy its stake first, and that takes three
 * ledgers.
 *
 * Both keys come from a secret in the code, so whoever sees the code can have the money. That is why gifts
 * only exist where money is for tests. A guest who lies loses the gift and nothing of its own, so its work
 * is checked like that of every stranger.
 */
import type { Chain } from "./chain/chain.ts";
import { STAKE } from "./stakes.ts";

/** Bytes of the secret. */
export const SECRET = 16;

/** Whether money is for tests here. */
export const hasGifts = ({ network }: Chain): boolean => Boolean(network.friendbot);

/** Puts one stake into a new gift. */
export async function fillGift(chain: Chain, secret: Uint8Array): Promise<void> {
  const gift = await open(chain, secret);
  await Promise.all([gift.openCourier(), gift.stock(STAKE, STAKE)]);
}

/** The contract, as the accounts of a gift reach it. Null if it was used, or if it is not there yet. */
export async function takeGift(chain: Chain, secret: Uint8Array): Promise<Chain | null> {
  if (!hasGifts(chain)) return null;
  const gift = await open(chain, secret);
  return (await gift.isStocked(STAKE)) ? gift : null;
}

async function open(chain: Chain, secret: Uint8Array): Promise<Chain> {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  const info = new TextEncoder().encode("starcast-swarm gift");
  const recipe = { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info };
  const seeds = new Uint8Array(await crypto.subtle.deriveBits(recipe, key, 8 * 64));
  return chain.as(seeds.slice(0, 32), seeds.slice(32));
}
