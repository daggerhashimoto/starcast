/** The money of the person who asks: a session in the contract that pays the devices. */
import type { Chain } from "./chain/chain.ts";
import type { OwnDesk } from "./crew.ts";
import { sameBytes } from "./engine.ts";
import { hex, readList } from "./protocol.ts";
import { type Record, type SignedList, keepRecords, readRecords } from "./records.ts";

/** Units that go into a session: 1 USDC, enough for hundreds of thousands of words. */
export const DEPOSIT = 10_000_000n;
/** The number of a session follows from what is in it, so each one gets up to so many units more. */
const EXTRA = 1_000;
/** An old session goes on if it has at least this left. */
const WORTHWHILE = DEPOSIT / 5n;

export class Cashier {
  readonly #chain: Chain;
  readonly #desk: Pick<OwnDesk, "me" | "worker">;
  readonly #record: Record;
  /** One payment after the other. */
  #turn: Promise<unknown> = Promise.resolve();
  /** The last transaction that paid somebody. */
  #hash: string | null = null;

  private constructor(chain: Chain, desk: OwnDesk, record: Record) {
    this.#chain = chain;
    this.#desk = desk;
    this.#record = record;
  }

  /** Goes on with the session from before the page was closed, or opens a new one. */
  static async open(chain: Chain, desk: OwnDesk): Promise<Cashier> {
    const { key } = desk.me;
    const [known] = readRecords(chain.contractId, key);
    const session = known && (await chain.session(known.id));
    if (session) {
      const old = new Cashier(chain, desk, known);
      const isOpen = session.key && sameBytes(session.key, key) && session.refund_from === null;
      if (isOpen && session.left >= WORTHWHILE) return old;
      // Before it is forgotten, everybody gets what they were promised.
      await old.pay();
    }
    const deposit = DEPOSIT + BigInt(Math.floor(EXTRA * Math.random()));
    await chain.stock(deposit);
    const id = await chain.start(key, deposit);
    const cashier = new Cashier(chain, desk, { id, deposit: Number(deposit), lists: [] });
    cashier.#keep();
    return cashier;
  }

  /** Has the desk pay from this session. */
  async fund(): Promise<void> {
    const { networkId: network, contractId: contract, setup, ledger } = this.#chain;
    const { id, deposit, lists } = this.#record;
    const { worker } = this.#desk;
    await worker.tick(ledger);
    const signed = lists.map(({ list }) => list);
    await worker.fund({ network, contract, id }, deposit, setup.window, setup.turn, signed);
  }

  /**
   * Remembers the newest list. Whoever is in it gets all that the lists before it promised, and more. So an
   * older list only matters for as long as it names a device that is in none of the later ones.
   */
  keep(newest: SignedList): void {
    const named = new Set<string>();
    const lists = [...this.#record.lists, { ...newest, isPaid: false }].reverse().filter(({ list }) => {
      const devices = readList(list).totals.map(({ device }) => hex(device));
      const isNeeded = devices.some((device) => !named.has(device));
      for (const device of devices) named.add(device);
      return isNeeded;
    });
    this.#record.lists = lists.reverse();
    this.#keep();
  }

  /** Has the contract pay everybody. Returns the last transaction that did. */
  pay(): Promise<string | null> {
    const paid = this.#turn.then(async () => {
      for (const one of this.#record.lists.filter(({ isPaid }) => !isPaid)) {
        const { number, totals } = readList(one.list);
        this.#hash = (await this.#chain.pay(this.#record.id, number, totals, one.signature)).hash;
        one.isPaid = true;
        this.#keep();
      }
      return this.#hash;
    });
    this.#turn = paid.catch(() => undefined);
    return paid;
  }

  #keep(): void {
    keepRecords(this.#chain.contractId, this.#desk.me.key, [this.#record]);
  }
}
