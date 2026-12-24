/** Which Stellar network this page works on. That is decided when the page is built. */
import { Chain } from "./chain/chain.ts";
import type { Network } from "./chain/network.ts";
import { startClock } from "./clock.ts";
import { secretOf } from "./keys.ts";
import published from "./network.json";

/**
 * `scripts/swarm_network.mjs` writes these settings. The ones of the public test network are in `network.json`,
 * and the page uses them unless it gets others.
 */
const given: string | undefined = import.meta.env.VITE_SWARM_NETWORK;
const network = given ? (JSON.parse(given) as Network) : (published as Network | null);

/** The contract, seen from this page's own two accounts. */
export async function openChain(): Promise<Chain> {
  if (!network) throw new Error("This page was built without a network.");
  const [owner, courier] = await Promise.all([secretOf("owner"), secretOf("courier")]);
  return Chain.open(network, { owner: owner.seed, courier: courier.seed, sleep: startClock() });
}
