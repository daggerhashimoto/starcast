/**
 * The public lobby: devices say what they can offer, and whoever has a question picks some of them.
 *
 * Anybody can post announcements of devices that do not exist. So whoever looks into the lobby has to say
 * what makes a device real, for example that it has something to lose. See `WatchOptions.admit`.
 */
import { sameBytes } from "../engine.ts";
import { type Later, later } from "../later.ts";
import type { Port } from "../port.ts";
import { hex } from "../protocol.ts";
import { type Device, type Offer, readAnnouncement, writeAnnouncement } from "./announcement.ts";
import { type Board, EVERYONE } from "./board.ts";
import { type HostOptions, HERE, type Me, type Options, type Peer, answerCalls, call } from "./meet.ts";
import { network } from "./rtc.ts";
import { newKeyPair } from "./secrets.ts";
import { NoLink } from "./why.ts";

export type { Device, Offer };

/** Seconds that an announcement counts, and until the next one. That one may take a while to get onto the ledger. */
const LIFETIME = 150;
const RENEW = 75;
const LONGEST_LIFETIME = 4 * LIFETIME;
/** Seconds until the next try when something did not work. */
const RETRY = 10;
/** A device says it at once if it can spare so many times more or less memory than others think. */
const NEWS = 1.5;
/** Devices in the list, and announcements whose signature is still to be checked. */
const MOST_DEVICES = 2_000;
const MOST_UNCHECKED = 10_000;
/** Devices to ask about at the same time, and how long to wait for more of them, in ms. */
const MOST_ASKED = 200;
const TOGETHER = 200;

export interface AnnounceOptions extends HostOptions {
  /** This device stops working while its page is hidden, as phones do. */
  sleepsWhenHidden?: boolean;
}

/** Everybody who calls a device in the lobby, one after the other. */
export interface Callers extends AsyncGenerator<Peer, void> {
  /** The device has become busy, or has room again. The lobby hears of that at once. */
  renew(): void;
}

/**
 * Tells the lobby again and again that this device is here, and hands out everybody who calls it. `offer`
 * is asked every time. As long as it has no memory to offer, the device is busy and not in the list.
 *
 * Ends when `signal` does, or when the loop over the callers is left. The lobby hears when the device
 * leaves, also when its page is closed. Fails if the network does not let others connect to it.
 */
export function announce(board: Board, me: Me, offer: () => Offer, options: AnnounceOptions = {}): Callers {
  const presence = new Presence(board, me, offer, options.sleepsWhenHidden ?? false);
  return Object.assign(waitForCalls(board, me, presence, options), { renew: () => presence.renew() });
}

async function* waitForCalls(
  board: Board,
  me: Me,
  presence: Presence,
  options: HostOptions,
): AsyncGenerator<Peer, void> {
  const { signal } = options;
  if (signal?.aborted) return;
  const door = await newKeyPair();
  const over = new AbortController();
  const end = () => over.abort();
  signal?.addEventListener("abort", end);
  if (signal?.aborted) end();
  let problem: unknown;
  presence.keep(door.key, over.signal).catch((error: unknown) => {
    problem = error;
    end();
  });
  try {
    yield* answerCalls(board, me, door, { ...options, signal: over.signal });
    if (problem) throw problem;
  } finally {
    signal?.removeEventListener("abort", end);
    end();
  }
}

/** What the lobby knows about this device. */
class Presence {
  readonly #board: Board;
  readonly #me: Me;
  readonly #offer: () => Offer;
  readonly #sleepsWhenHidden: boolean;
  #door!: Uint8Array;
  /** The memory that others think it can spare, and until when that counts. */
  #memory = 0;
  #until = 0;
  /** For while the page is being closed, when there is no time to sign anything. */
  #goodbye: { say: () => void; until: number } | undefined;
  #changed: Later<void> = later();

  constructor(board: Board, me: Me, offer: () => Offer, sleepsWhenHidden: boolean) {
    this.#board = board;
    this.#me = me;
    this.#offer = offer;
    this.#sleepsWhenHidden = sleepsWhenHidden;
  }

  renew(): void {
    this.#changed.resolve();
  }

  /** Keeps the lobby up to date until `signal` ends. Fails if others do not hear of this device any more. */
  async keep(door: Uint8Array, signal: AbortSignal): Promise<void> {
    this.#door = door;
    addEventListener("pagehide", () => this.#vanish(), { signal });
    addEventListener("pageshow", () => this.renew(), { signal });
    globalThis.document?.addEventListener("visibilitychange", () => this.#turn(), { signal });
    signal.addEventListener("abort", () => this.renew());
    try {
      while (!signal.aborted) {
        this.#changed = later();
        const pause = await this.#update(signal).catch((error: unknown) => {
          if (this.#board.now() >= this.#until) throw error;
          return RETRY;
        });
        await Promise.race([this.#sleep(pause), this.#changed.promise]);
      }
    } finally {
      if (this.#memory > 0) this.#say({ ...this.#offer(), memory: 0 }).catch(() => undefined);
    }
  }

  /** Posts what others have to know now. Returns the seconds until there may be something to say again. */
  async #update(signal: AbortSignal): Promise<number> {
    const offer = this.#offer();
    const memory = this.#isAsleep ? 0 : offer.memory;
    const left = this.#until - this.#board.now();
    if (memory === 0) {
      if (this.#memory > 0 && left > 0) await this.#say({ ...offer, memory });
      return RENEW;
    }
    // A little more or less is no news.
    const isNews = Math.max(memory, this.#memory) > NEWS * Math.min(memory, this.#memory);
    if (!isNews && left > LIFETIME - RENEW) return left - LIFETIME + RENEW;
    const own = await network();
    if (own !== "open") throw new NoLink(own);
    if (!signal.aborted) await this.#say(offer);
    return RENEW;
  }

  async #say(offer: Offer): Promise<void> {
    // Whoever hears two announcements believes the one that counts longer.
    const until = Math.max(Math.floor(this.#board.now()) + LIFETIME, this.#until + 1);
    const announcement = await this.#write(offer, until);
    // The page may be closed while this is still on its way, so the goodbye gets ready at the same time.
    const ready = offer.memory > 0 ? this.#prepare(offer, until + 1).catch(() => undefined) : undefined;
    await this.#board.say(EVERYONE, announcement).catch((error: unknown) => {
      throw new NoLink("post", error);
    });
    // After a goodbye in the meantime, nobody believes this any more.
    if (until > this.#until) [this.#memory, this.#until] = [offer.memory, until];
    await ready;
  }

  /** Without a goodbye, the device stays in the list for some time after its page was closed. */
  async #prepare(offer: Offer, until: number): Promise<void> {
    const goodbye = await this.#write({ ...offer, memory: 0, holds: [] }, until);
    const say = await this.#board.prepare?.(EVERYONE, goodbye, until - 1);
    if (say) this.#goodbye = { say, until };
  }

  #write(offer: Offer, until: number): Promise<Uint8Array> {
    return writeAnnouncement(this.#me, { offer, until, door: this.#door });
  }

  /** The page is about to stop. It may come back. */
  #vanish(): void {
    const goodbye = this.#goodbye;
    // Nobody would believe one that is older than the last announcement.
    if (!goodbye || goodbye.until <= this.#until) return;
    goodbye.say();
    [this.#memory, this.#until] = [0, goodbye.until];
  }

  get #isAsleep(): boolean {
    return this.#sleepsWhenHidden && document.hidden;
  }

  #turn(): void {
    if (this.#isAsleep) this.#vanish();
    this.renew();
  }

  #sleep(seconds: number): Promise<void> {
    const ms = 1_000 * seconds;
    return this.#board.sleep?.(ms) ?? new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export interface WatchOptions extends Pick<Options, "signal"> {
  /** Says which of these devices are real. It is asked about up to 200 at the same time, once for each. */
  admit?(keys: Uint8Array[]): Promise<boolean[]>;
}

/** Calls `onchange` with all devices that are free, whenever that changes, until `signal` ends. */
export function watch(
  board: Board,
  onchange: (devices: Device[]) => void,
  { signal, admit }: WatchOptions = {},
): void {
  if (signal?.aborted) return;
  /** What every device said last: those in the list, and those of whom nobody knows yet whether they are real. */
  const [devices, strangers] = [new Map<string, Device>(), new Map<string, Device>()];
  let unchecked = 0;
  let isAsking = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Many may come at once, and one new list is enough for all of them. */
  const tell = () => {
    timer ??= setTimeout(() => {
      timer = undefined;
      onchange([...devices.values()].filter(({ offer }) => offer.memory > 0));
    }, 50);
  };
  const isNews = ({ key, until, door }: Device) => {
    const now = board.now();
    const known = devices.get(hex(key)) ?? strangers.get(hex(key));
    if (until <= now || until > now + LONGEST_LIFETIME) return false;
    return !known || until > known.until || (until === known.until && !sameBytes(door, known.door));
  };
  const put = (list: Map<string, Device>, id: string, device: Device) => {
    if (!list.has(id) && list.size >= MOST_DEVICES) {
      // Somebody has to go. If chance decides, nobody can push the others out for good.
      list.delete([...list.keys()][Math.floor(Math.random() * list.size)]);
    }
    list.set(id, device);
  };
  const ask = async (admit: NonNullable<WatchOptions["admit"]>) => {
    if (isAsking) return;
    isAsking = true;
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    for (await wait(TOGETHER); strangers.size > 0 && !signal?.aborted; await wait(TOGETHER)) {
      const asked = [...strangers.keys()].slice(0, MOST_ASKED);
      const answers = await admit(asked.map((id) => strangers.get(id)!.key)).catch(() => null);
      if (answers === null) await wait(1_000 * RETRY);
      for (const [i, isReal] of (answers ?? []).entries()) {
        const device = strangers.get(asked[i]);
        strangers.delete(asked[i]);
        if (isReal && device) put(devices, asked[i], device);
      }
      if (!signal?.aborted) tell();
    }
    isAsking = false;
  };
  const stop = board.listen(({ to, data }) => {
    if (data[0] !== HERE || !sameBytes(to, EVERYONE) || unchecked >= MOST_UNCHECKED) return;
    const found = readAnnouncement(data);
    if (!found || !isNews(found.device)) return;
    unchecked++;
    void found.isGenuine().then((isGenuine) => {
      unchecked--;
      if (!isGenuine || !isNews(found.device) || signal?.aborted) return;
      const id = hex(found.device.key);
      if (!admit || devices.has(id)) {
        put(devices, id, found.device);
        tell();
      } else {
        put(strangers, id, found.device);
        void ask(admit);
      }
    });
  });
  const cleaner = setInterval(() => {
    const now = board.now();
    for (const [id, { until }] of strangers) if (until <= now) strangers.delete(id);
    for (const [id, { until }] of devices) if (until <= now && devices.delete(id)) tell();
  }, 1_000);
  const end = () => {
    stop();
    clearTimeout(timer);
    clearInterval(cleaner);
  };
  signal?.addEventListener("abort", end, { once: true });
}

/** Connects to a device from the lobby. */
export async function connect(board: Board, me: Me, device: Device, options?: Options): Promise<Port> {
  const { key, port } = await call(board, me, device.door, options);
  if (sameBytes(key, device.key)) return port;
  port.close();
  throw new NoLink("stranger");
}
