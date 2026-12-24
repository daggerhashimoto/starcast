/** What the contracts tell the world. See `src/events.rs` of `contracts/starcast-swarm` and `contracts/starcast-dares`. */
import type { rpc } from "@stellar/stellar-sdk";
import type { StellarSdkModule } from "../../lib/stellarSdk.ts";

/** What the judge found out about one number. */
export interface Finding {
  session: bigint;
  device: Uint8Array;
  position: number;
  kind: number;
  layer: number;
  place: number;
  index: number;
  said: bigint;
  right: bigint;
  guilty: boolean;
}

/** Where the stake of a device went. */
export interface Loss {
  burned: bigint;
  finder: bigint;
  buyer: bigint;
}

/** A device lost its stake. It either got a number wrong, or it did not answer in a dispute. */
interface Caught {
  session: bigint;
  device: Uint8Array;
  /** Who noticed the wrong number, and what the contract worked out. Null if the device did not answer. */
  by: Uint8Array | null;
  finding: Finding | null;
  loss: Loss;
}

interface Events {
  said: { room: Uint8Array; to: Uint8Array; data: Uint8Array };
  staked: { device: Uint8Array; amount: bigint };
  left: { device: Uint8Array; to: string; amount: bigint; from: number };
  taken: { device: Uint8Array; to: string; amount: bigint };
  added: { session: bigint; amount: bigint };
  /** Whoever pays for this session gets the rest of its money back from that ledger on. */
  stopped: { session: bigint; refund_from: number };
  paid: { session: bigint; device: Uint8Array; amount: bigint };
  /** What a session owed a device that had been caught. Nobody gets it. */
  burned: { session: bigint; device: Uint8Array; amount: bigint };
  caught: Caught;
  accused: { dispute: bigint; device: Uint8Array; session: bigint; position: number; deadline: number };
  shown: { dispute: bigint; device: Uint8Array; deadline: number };
  pointed: { dispute: bigint; device: Uint8Array; layer: number; place: number; deadline: number };
  closed: { dispute: bigint; device: Uint8Array; gave_up: boolean };
  asked: { question: bigint; model: Uint8Array; from: string; reward: bigint };
  /** Nobody can take the answer back from that ledger on, unless one of its devices has to explain it. */
  answered: { question: bigint; final_from: number };
  settled: { question: bigint; reward: bigint };
  /** The contract that asked has heard the answer, or could not take it. */
  told: { question: bigint; to: string; taken: boolean };

  // The rest is about dares. No name is used by both contracts.
  opened: { dare: bigint; model: Uint8Array; owner: string; prize: bigint };
  raised: { dare: bigint; prize: bigint };
  /** Somebody has a place in line for a text that nobody can read before it is claimed, until that ledger. */
  noted: { dare: bigint; note: number; until: number };
  claimed: { dare: bigint; question: bigint; note: number; player: string };
  /** The contract knows what the AI said to the player. */
  heard: { dare: bigint; question: bigint; note: number; right: boolean };
  /** Its owner takes it back. It has no room for new claims from that ledger on. */
  closing: { dare: bigint; ends: number };
  /** The prize is gone: to the player with this place in line, or without one, back to the owner. */
  ended: { dare: bigint; to: string; prize: bigint; note?: number };
}

/** The parts of an event that anybody can search for, after its name. The others are in its data. */
const TOPICS: { [K in keyof Events]: (keyof Events[K] & string)[] } = {
  said: ["room", "to"],
  staked: ["device"],
  left: ["device"],
  taken: ["device"],
  added: ["session"],
  stopped: ["session"],
  paid: ["session", "device"],
  burned: ["session", "device"],
  caught: ["session", "device"],
  accused: ["dispute", "device"],
  shown: ["dispute", "device"],
  pointed: ["dispute", "device"],
  closed: ["dispute", "device"],
  asked: ["question", "model"],
  answered: ["question"],
  settled: ["question"],
  told: ["question"],
  opened: ["dare", "model"],
  raised: ["dare"],
  noted: ["dare"],
  claimed: ["dare", "question"],
  heard: ["dare", "question"],
  closing: ["dare"],
  ended: ["dare", "to"],
};

export type Happened = {
  [K in keyof Events]: Events[K] & { name: K; ledger: number; /** Seconds since 1970. */ at: number; hash: string };
}[keyof Events];

/** Null if it is something that no page needs. */
export function readEvent(sdk: StellarSdkModule, event: rpc.Api.EventResponse): Happened | null {
  const { topic, value, ledger, ledgerClosedAt, txHash: hash } = event;
  const [name, ...rest] = topic.map((part): unknown => sdk.scValToNative(part));
  if (typeof name !== "string" || !Object.hasOwn(TOPICS, name)) return null;
  const searchable = TOPICS[name as keyof Events].map((key, i) => [key, rest[i]]);
  const data = sdk.scValToNative(value) as object;
  const at = Date.parse(ledgerClosedAt) / 1000;
  return { ...data, ...Object.fromEntries(searchable), name, ledger, at, hash } as Happened;
}
