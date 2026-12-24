/** Where the swarm's contract is, and what everybody is paid in. */
export interface Network {
  /** The address of a Stellar RPC server. */
  rpc: string;
  passphrase: string;
  /** Gives test money to new accounts. */
  friendbot: string;
  /** The swarm's contract, C… */
  contract: string;
  /** The contract that pays whoever gets the AI to say something, if there is one. */
  dares?: string;
  /** The accounts of the makers of this page. Their dares are shown to everybody. */
  makers?: readonly string[];
  /** Those of their dares that they could not win themselves, by their numbers. */
  unsolved?: readonly number[];
  asset: { code: string; issuer: string };
  /** A site that shows a transaction when its hash is added to this address. Null if there is none. */
  explorer: string | null;
}
