/** The workers of this page: the desk of the person who asks, and the devices that run in this browser. */
import type { AskerWorker } from "./asker.worker.ts";
import { type Remote, connect } from "./calls.ts";
import type { Chain } from "./chain/chain.ts";
import type { Office } from "./desk.ts";
import type { About, DeviceWorker, Owner } from "./device.worker.ts";
import type { JudgeWorker } from "./judge.worker.ts";
import { type Secret, secretOf } from "./keys.ts";
import type { Me } from "./link/meet.ts";
import { hex } from "./protocol.ts";
import type { Device } from "./state.ts";

export interface OwnDevice {
  id: string;
  room: Room;
  /** Its key, and what signs with it. */
  me: Me;
  worker: Remote<DeviceWorker>;
}

export interface OwnDesk {
  /** The key that signs payments. */
  me: Me;
  worker: Remote<AskerWorker>;
}

/** What sort of device this is. A laptop looks like any other computer from here. */
export function kindOfDevice(): Device["kind"] {
  const { userAgent, maxTouchPoints } = navigator;
  if (/iPhone|Android.+Mobile/.test(userAgent)) return "phone";
  const isTablet = /iPad|Android/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
  return isTablet ? "tablet" : "computer";
}

/** Fails if the worker does. Otherwise whoever waits for its first answer would wait for ever. */
function orBroken<T>(thread: Worker, answer: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    thread.onerror = () => reject(new Error("This browser cannot run the AI."));
    answer.then(resolve, reject);
  });
}

export async function startDesk(office: Office): Promise<OwnDesk> {
  const { seed } = await secretOf("payer");
  const thread = new Worker(new URL("./asker.worker.ts", import.meta.url), { type: "module" });
  const worker = connect<AskerWorker>(thread, office);
  const key = await orBroken(thread, worker.begin(seed));
  return { me: { key, sign: worker.sign }, worker };
}

/** Somebody who does disputed work again. `end` lets go of it. */
export function startJudge(): { worker: Remote<JudgeWorker>; end(): void } {
  const thread = new Worker(new URL("./judge.worker.ts", import.meta.url), { type: "module" });
  return { worker: connect<JudgeWorker>(thread, {}), end: () => thread.terminate() };
}

/** What a device may hold, in MB, and whether it uses the graphics card. */
export type Room = Pick<About, "memory" | "card">;

/** The devices of this page. */
export class Crew {
  readonly #devices = new Map<string, OwnDevice & { thread: Worker; again(): Promise<OwnDevice> }>();
  #time: [now: number, window: number, turn: number] = [0, 0, 0];

  get devices(): readonly OwnDevice[] {
    return [...this.#devices.values()];
  }

  get(id: string): OwnDevice | undefined {
    return this.#devices.get(id);
  }

  async start(room: Room, owner: Owner): Promise<OwnDevice> {
    return this.#start(room, owner, await secretOf("device"));
  }

  /**
   * Ends a device whose key is worth nothing any more, and starts another one in its place. Null if it is
   * none of these.
   */
  async replace(id: string): Promise<OwnDevice | null> {
    const device = this.#devices.get(id);
    this.#devices.delete(id);
    device?.thread.terminate();
    return device?.again() ?? null;
  }

  async #start(room: Room, owner: Owner, secret: Secret): Promise<OwnDevice> {
    const thread = new Worker(new URL("./device.worker.ts", import.meta.url), { type: "module" });
    const worker = connect<DeviceWorker>(thread, owner);
    const about = { ...room, kind: kindOfDevice(), canLie: true, wants: 1 };
    const key = await orBroken(thread, worker.begin(secret.seed, about)).catch((error: unknown) => {
      thread.terminate();
      throw error;
    });
    const again = async () => {
      await secret.renew();
      return this.#start(room, owner, secret);
    };
    const device = { id: hex(key), room, me: { key, sign: worker.sign }, worker, thread, again };
    this.#devices.set(device.id, device);
    await worker.tick(...this.#time);
    return device;
  }

  /** Tells all devices which ledger is the newest. */
  async tick({ ledger, setup }: Chain): Promise<void> {
    this.#time = [ledger, setup.window, setup.turn];
    await Promise.all(this.devices.map(({ worker }) => worker.tick(...this.#time)));
  }
}
