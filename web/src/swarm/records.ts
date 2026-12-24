/** What a page has to remember when it is closed: who owes whom how much. Nothing of it is secret. */
import { hex } from "./protocol.ts";

/** A list that pays devices, and the signature that makes it count. */
export interface SignedList {
  list: Uint8Array;
  signature: Uint8Array;
}

/** A session in the contract. */
export interface Record {
  id: bigint;
  /** All that was ever paid into it, in units. A device does not need to know that. */
  deposit: number;
  /** The lists that still matter, the newest one last, and whether the contract has paid by them. */
  lists: (SignedList & { isPaid: boolean })[];
}

/** How a record is stored. */
interface Kept {
  id: string;
  deposit: number;
  lists: { list: string; signature: string; isPaid: boolean }[];
}

const unhex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (byte) => parseInt(byte, 16));

/** Every key has its own records in every contract. */
const place = (contract: Uint8Array, key: Uint8Array) =>
  `starcast.swarm.records.${hex(contract).slice(0, 16)}.${hex(key).slice(0, 16)}`;

export function readRecords(contract: Uint8Array, key: Uint8Array): Record[] {
  try {
    const kept = JSON.parse(localStorage.getItem(place(contract, key)) ?? "[]") as Kept[];
    return kept.map(({ id, deposit, lists }) => ({
      id: BigInt(id),
      deposit,
      lists: lists.map(({ list, signature, isPaid }) => ({ list: unhex(list), signature: unhex(signature), isPaid })),
    }));
  } catch {
    return [];
  }
}

export function keepRecords(contract: Uint8Array, key: Uint8Array, records: readonly Record[]): void {
  const kept = records.map(({ id, deposit, lists }): Kept => ({
    id: `${id}`,
    deposit,
    lists: lists.map(({ list, signature, isPaid }) => ({ list: hex(list), signature: hex(signature), isPaid })),
  }));
  try {
    localStorage.setItem(place(contract, key), JSON.stringify(kept));
  } catch {
    // Then this page forgets them when it is closed.
  }
}
