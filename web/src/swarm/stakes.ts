/** What devices can lose if they lie, as the contract knows it. */
import type { Chain, DeviceRecord } from "./chain/chain.ts";
import { hex } from "./protocol.ts";

/** Units that every device puts down: 1 USDC. */
export const STAKE = 10_000_000n;
/** Changes that come together are read together, in ms. */
const TOGETHER = 100;
/** How long somebody new has to put something down, and how often to look, in ms. */
const PATIENCE = 120_000;
const LOOK = 2_000;

/** What a device keeps at stake, even if it is about to take some of its money out. */
const stays = ({ funds, leaving }: DeviceRecord) => funds - leaving;
/** What it has not promised for an answer to a contract either. */
const free = (record: DeviceRecord) => stays(record) - record.behind;

export class Stakes {
  readonly #chain: Chain;
  readonly #onchange: () => void;
  readonly #known = new Map<string, DeviceRecord>();
  readonly #stale = new Map<string, Uint8Array>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #turn: Promise<unknown> = Promise.resolve();

  constructor(chain: Chain, onchange: () => void) {
    this.#chain = chain;
    this.#onchange = onchange;
    chain.watch((event) => {
      if (event.name === "said" || !("device" in event)) return;
      const id = hex(event.device);
      if (!this.#known.has(id)) return;
      this.#stale.set(id, event.device);
      this.#timer ??= setTimeout(() => void this.#refresh(), TOGETHER);
    });
  }

  /** Units, or 0 if nobody asked about this device before. */
  of(id: string): number {
    return Number(this.#known.get(id)?.funds ?? 0n);
  }

  /** Reads what the contract knows about a device, and stays up to date from then on. */
  async read(key: Uint8Array): Promise<DeviceRecord> {
    const record = await this.#chain.device(key);
    this.#known.set(hex(key), record);
    this.#onchange();
    return record;
  }

  /**
   * Makes sure that each of these devices can lose so much, or twice as much if it is in here twice. The owner
   * of this page pays what is missing.
   */
  putDown(keys: readonly Uint8Array[], amount = STAKE): Promise<void> {
    // One after the other, or two of them could pay for the same device.
    const done = this.#turn.then(() => this.#pay(keys, amount));
    this.#turn = done.catch(() => undefined);
    return done;
  }

  async #pay(keys: readonly Uint8Array[], amount: bigint): Promise<void> {
    const wanted = new Map<string, { device: Uint8Array; amount: bigint }>();
    for (const device of keys) {
      const id = hex(device);
      wanted.set(id, { device, amount: amount + (wanted.get(id)?.amount ?? 0n) });
    }
    const missing = (
      await Promise.all(
        [...wanted.values()].map(async ({ device, amount }) => ({ device, amount: amount - free(await this.read(device)) })),
      )
    ).filter(({ amount }) => amount > 0n);
    if (missing.length === 0) return;
    await this.#chain.stock(missing.reduce((sum, { amount }) => sum + amount, 0n));
    await this.#chain.stake(missing);
    await Promise.all(missing.map(({ device }) => this.read(device)));
  }

  /** Waits until a device can lose enough to be trusted with work. Fails if that takes too long. */
  async expect(key: Uint8Array): Promise<void> {
    for (const start = performance.now(); ; await this.#chain.sleep(LOOK)) {
      const record = await this.read(key);
      if (record.caught) throw new Error("This device has lied before.");
      if (stays(record) >= STAKE) return;
      if (performance.now() - start > PATIENCE) throw new Error("This device has nothing at stake.");
    }
  }

  async #refresh(): Promise<void> {
    this.#timer = undefined;
    const keys = [...this.#stale.values()];
    this.#stale.clear();
    // If this fails, the next change brings the numbers up to date.
    await Promise.all(keys.map((key) => this.read(key))).catch(() => undefined);
  }
}
