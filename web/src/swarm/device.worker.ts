/** The worker of one device. The page can have several. */
import { type Wire, connect } from "./calls.ts";
import { type Accusation, Device, type Place } from "./device.ts";
import { Engine, type Session } from "./engine.ts";
import { findCard } from "./graphics.ts";
import { FarPort } from "./link/far.ts";
import { loader, nameOf } from "./loader.ts";
import { LocalPort } from "./port.ts";

/** The page hears about the work at most this often, in ms. */
const PACE = 100;

/** What a device does now, and what it has done so far. */
export interface Work {
  jobs: { model: string; lo: number; hi: number; loaded: number; bytes: number; stalled: boolean; isReady: boolean }[];
  words: number;
  /** Units. */
  earned: number;
  /** MB of weights that it could take in for the next stranger. */
  free: number;
  /** How many of those it works for have to go when the next one comes, because they do not use it. */
  idle: number;
  /** Million weights per second. */
  speed: number;
  /** It uses a graphics card. */
  hasCard: boolean;
}

/** What the page says about a device. `card` tells whether it uses the graphics card. */
export interface About extends Pick<Place, "kind" | "memory" | "canLie" | "wants"> {
  card: "no" | "maybe" | "only";
}

/** What a device needs the page for. */
export interface Owner {
  tell(work: Work): void;
  /** The newest list that pays it. The page keeps it, in case it gets closed. */
  keep(list: Uint8Array, signature: Uint8Array): void;
  /** Whether the contract knows this session, and this key pays for it. */
  isFunded(session: Session, payer: Uint8Array): Promise<boolean>;
}

let device: Device;
let time = { now: 0, window: 0, turn: 0 };
let timer: ReturnType<typeof setTimeout> | undefined;

/** What the page can call. `begin` comes first. */
const own = {
  /**
   * `seed` are the 32 secret bytes of the device's key. Returns the public key. Fails if it shall use
   * nothing but a graphics card, and there is none that works.
   */
  async begin(seed: Uint8Array, { card, ...about }: About): Promise<Uint8Array> {
    const engine = await Engine.fetch();
    const key = engine.becomeDevice(seed);
    const search = card === "no" ? undefined : findCard(engine, key);
    const found = await (card === "only" ? search : search?.catch(() => undefined));
    // Some phones have a graphics card that is slower than their processor.
    const graphics = card === "only" || (found && found.speed > engine.speed()) ? found : undefined;
    device = new Device({
      ...about,
      engine,
      key,
      graphics,
      load: loader(engine),
      time: {
        ledger: () => time.now,
        get window() {
          return time.window;
        },
        get turn() {
          return time.turn;
        },
      },
      isFunded: (session, payer) => owner.isFunded(session, payer),
      onpaid: (_, list, signature) => void owner.keep(list, signature),
      onchange: changed,
    });
    return key;
  },
  sign: (message: Uint8Array) => device.place.engine.sign(message),
  /** The newest ledger, and how the contract counts time. */
  tick(now: number, window: number, turn: number): void {
    time = { now, window, turn };
    device.look();
    if (device.jobs.length > 0 && device.idle === 0) return;
    // How much it can take in depends on how busy the computer is.
    device.measure();
    changed();
  },
  /** See `Device.serve`. */
  serve(port: MessagePort, isOwn: boolean, isBrief = false): void {
    device.serve(isOwn ? new LocalPort(port) : new FarPort(port), isOwn, isBrief);
  },
  lie: (how: string) => device.lie(how),
  /** Works for nobody any more. It can still explain what it did. */
  stop: () => device.stop(),
  /** The contract has nothing left in this session. */
  quit: (session: bigint) => device.quit(session),
  /** See `Device.explain`. */
  explain: (accusation: Accusation, entry?: { layer: number; place: number }) => device.explain(accusation, entry),
  /** No dispute is open any more. */
  rest: () => device.rest(),
};
export type DeviceWorker = typeof own;

const owner = connect<Owner>(self as unknown as Wire, own);

function changed(): void {
  timer ??= setTimeout(tell, PACE);
}

function tell(): void {
  timer = undefined;
  const jobs = device.jobs.map(({ trail: { lo, hi }, modelId, loaded, bytes, stalled, step }) => {
    return { model: nameOf(modelId), lo, hi, loaded, bytes, stalled, isReady: step === "ready" };
  });
  const { idle, offer, place, speed, words } = device;
  const [earned, free] = [device.earned / 1000, offer].map(Math.floor);
  void owner.tell({ jobs, words, earned, free, idle, speed, hasCard: !!place.graphics });
}
