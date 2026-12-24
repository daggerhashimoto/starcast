/** What a device of this page earns for others. Its stake and its wages are the same money in the contract. */
import type { Chain } from "./chain/chain.ts";
import { Refusal } from "./chain/sender.ts";
import type { OwnDevice } from "./crew.ts";
import { type Session, sameBytes } from "./engine.ts";
import { readList } from "./protocol.ts";
import { type Record, type SignedList, keepRecords, readRecords } from "./records.ts";

/**
 * How long a list waits for whoever signed it to send it in, in ms. Nobody knows what other devices were
 * promised out of the same deposit, so it is better not to wait for long.
 */
const SOON = 5 * 60_000;

const sessionOf = ({ list }: SignedList) =>
  new DataView(readList(list).session.slice(64).buffer).getBigUint64(0, true);

export class Wages {
  readonly #chain: Chain;
  readonly #device: Pick<OwnDevice, "me" | "worker">;
  /** The newest list of every session, until the contract has paid by it. */
  readonly #open: Map<bigint, Record>;
  /** One collection after the other. */
  #turn: Promise<unknown> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(chain: Chain, device: Pick<OwnDevice, "me" | "worker">) {
    this.#chain = chain;
    this.#device = device;
    this.#open = new Map(readRecords(chain.contractId, device.me.key).map((record) => [record.id, record]));
    chain.watch((event) => {
      // Whoever pays is about to take the rest of the deposit back.
      if (event.name === "stopped" && this.#open.has(event.session)) this.#collectNow();
    });
  }

  /** Whether the contract holds money of this session, and this key can sign for it. */
  async isFunded({ network, contract, id }: Session, payer: Uint8Array): Promise<boolean> {
    if (!sameBytes(network, this.#chain.networkId) || !sameBytes(contract, this.#chain.contractId)) return false;
    const session = await this.#chain.session(id);
    return session?.key ? sameBytes(session.key, payer) && session.refund_from === null && session.left > 0n : false;
  }

  /** Remembers the newest list that pays this device. Collects by it soon, if nobody else does. */
  keep(newest: SignedList): void {
    const id = sessionOf(newest);
    this.#open.set(id, { id, deposit: 0, lists: [{ ...newest, isPaid: false }] });
    this.#keep();
    this.#collectSoon();
  }

  /** Sends in every list that whoever signed it has not sent in yet. */
  collect(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const collected = this.#turn.then(async () => {
      const failures: unknown[] = [];
      for (const record of [...this.#open.values()]) {
        await this.#collect(record).catch((error: unknown) => failures.push(error));
      }
      if (failures.length === 0) return;
      this.#collectSoon();
      throw failures[0];
    });
    this.#turn = collected.catch(() => undefined);
    return collected;
  }

  /** Asks for the stake and everything that was earned. The contract sends it to an address `window` ledgers later. */
  async leave(to: string): Promise<void> {
    const { key, sign } = this.#device.me;
    const { funds, leaves } = await this.#chain.device(key);
    if (funds === 0n) return;
    await this.#chain.leave(key, to, await sign(this.#chain.leavingMessage(leaves, to)));
  }

  /** The money that is on its way out of the contract. Null if there is none. */
  async leaving(): Promise<{ to: string; amount: bigint; from: number } | null> {
    const { bound_until, leaving, leaving_from, leaving_to } = await this.#chain.device(this.#device.me.key);
    if (leaving === 0n || !leaving_to) return null;
    return { to: leaving_to, amount: leaving, from: Math.max(leaving_from, bound_until + 1) };
  }

  /** Has the contract send the money that this device asked for, if it is time for that. Says whether it was. */
  async take(): Promise<boolean> {
    const leaving = await this.leaving();
    if (!leaving || this.#chain.ledger < leaving.from) return false;
    await this.#chain.take(this.#device.me.key);
    return true;
  }

  async #collect(record: Record): Promise<void> {
    const { me, worker } = this.#device;
    const { id, lists } = record;
    const { number, totals } = readList(lists[0].list);
    const promised = totals.find(({ device }) => sameBytes(device, me.key))?.total ?? 0n;
    const isOpen = async () => (await this.#chain.paid(id, me.key)) < promised;
    try {
      if (await isOpen()) {
        await this.#chain.pay(id, number, totals, lists[0].signature);
        // The contract pays what it can. If that is not all, there is nothing left to work for.
        if (await isOpen()) await worker.quit(id);
      }
    } catch (error) {
      if (!(error instanceof Refusal) || error.code === 0) throw error;
      console.warn("This list pays nobody:", error);
    }
    // There may be a newer list by now.
    if (this.#open.get(id) === record) this.#open.delete(id);
    this.#keep();
  }

  #collectSoon(): void {
    this.#timer ??= setTimeout(() => this.#collectNow(), SOON);
  }

  #collectNow(): void {
    this.collect().catch((error: unknown) => console.warn("The wages are still to be collected:", error));
  }

  #keep(): void {
    keepRecords(this.#chain.contractId, this.#device.me.key, [...this.#open.values()]);
  }
}
