/**
 * Everybody else who helps the person who asks: those who got the link, and strangers from the lobby.
 *
 * Anybody can put devices into the lobby that never answer, or that connect and do nothing. So only those
 * with a stake count, chance decides who is called, and whoever does not get on has to make room for the
 * next one.
 */
import { WAGE } from "./asker.ts";
import { LedgerBoard } from "./chain/board.ts";
import type { Chain } from "./chain/chain.ts";
import { Codes } from "./codes.ts";
import type { OwnDesk } from "./crew.ts";
import type { Board } from "./link/board.ts";
import { bridge } from "./link/bridge.ts";
import { type Device as Offered, connect, watch } from "./link/lobby.ts";
import type { Peer } from "./link/meet.ts";
import { createRoom, hostRoom, inviteLink } from "./link/room.ts";
import { network } from "./link/rtc.ts";
import { NoLink, type Reason, whyNot } from "./link/why.ts";
import { hex } from "./protocol.ts";
import { STAKE, type Stakes } from "./stakes.ts";
import type { Device, State, Swarm } from "./state.ts";

/** Strangers that help at the same time. With more, a word would only have a longer way. */
const MOST = 16;
/** So many more than the next bigger model takes, because strangers come and go. They check the others. */
const SPARE = 2;
/** MB. A device with less room is of no use. */
export const LEAST_ROOM = 40;
/** Between two looks at everybody, in ms. */
const LOOK = 1_000;
/**
 * A call takes two ledgers and some seconds. Whoever needs longer may still come, but others are called too.
 * A goodbye takes one ledger, and until it is here, whoever has just left looks as if it was free.
 */
const LEDGERS = 3;
const SECONDS = 4;
/** How much of its part a device has to load in which time, in ms. Otherwise it is too slow, or only pretends. */
const STEP = 0.05;
const PATIENCE = 45_000;
/** How long a device that was no help is left alone, in ms. Each time it is twice as long, up to so many times. */
const REST = 20_000;
const MOST_DOUBLED = 8;
/** Nobody is called if the person did nothing on this page for so long, in ms. */
const ATTENTION = 300_000;
const SIGNS = ["pointerdown", "pointermove", "keydown", "scroll", "visibilitychange"];
/** Before another try if the reason is on this side, and before other devices are considered again, in ms. */
const AGAIN = 15_000;
/** Reasons that are no fault of the device that was called. */
const OWN_FAULTS: readonly Reason[] = ["post", "slow", "hidden", "closed", "browser", "insecure"];

/** What this needs from the page of the person who asks. */
export interface Home {
  swarm: Swarm;
  chain: Chain;
  stakes: Stakes;
  desk: OwnDesk;
  /** Whether a device may not come in, because it runs in this very page or because it has lied. */
  isBarred(id: string): boolean;
  /** Somebody from the lobby is on the way, or no longer. See `Strangers.coming`. */
  onchange(): void;
}

/** A device from the lobby that was called. */
interface Guest {
  readonly device: Offered;
  readonly over: AbortController;
  /** Somebody else is called in the place of one that is late. The desk knows those that are here. */
  step: "called" | "late" | "connected" | "here";
  /** When it was called or last seen to get on, and how far it was by then. */
  since: number;
  layers: string;
  loaded: number;
  /** It has loaded all that it needs for its work. */
  isReady: boolean;
  /** Words that it had worked on for this page before it came. */
  before: number;
  /** It has worked, or it was sent away for no fault of its own. So it can soon be called again. */
  isFine: boolean;
}

export class Strangers {
  readonly #home: Home;
  readonly #board: Board;
  /** Who is free, by what everybody says. */
  #lobby: Offered[] = [];
  readonly #guests = new Map<string, Guest>();
  /** Devices that were no help, how often in a row, and when they get another chance. */
  readonly #resting = new Map<string, { times: number; until: number }>();
  /** How many strangers there should be, and how many calls in a row led to nothing. */
  #wanted = 0;
  #misses = 0;
  /** For which devices and models it was worked out who is needed, and when, and the ids of others who would be useful. */
  #considered = { what: "", when: -Infinity, useful: new Set<string>() };
  #isHiring = false;
  #isChecking = false;
  /** Nobody is called before this time. */
  #pause = -Infinity;
  /** When there was a sign of the person for the last time. */
  #seen = performance.now();
  /** The code for phones, once there is a room, and whether the page shows it. */
  #codes: Codes | null = null;
  #showsCode = false;

  constructor(home: Home) {
    this.#home = home;
    this.#board = new LedgerBoard(home.chain);
  }

  /** Lets others in for as long as the page is open. */
  async open(): Promise<void> {
    const onlobby = (devices: Offered[]) => {
      this.#lobby = devices;
      this.#look();
    };
    watch(this.#board, onlobby, { admit: (keys) => haveStakes(this.#home.chain, keys) });
    const see = () => (this.#seen = performance.now());
    for (const sign of SIGNS) addEventListener(sign, see, { capture: true, passive: true });
    void this.#openRoom();
    void this.#checkNetwork();
    for (; ; await this.#home.chain.sleep(LOOK)) this.#look();
  }

  /** Whether strangers from the lobby may help. If not, those who are here go after the current answer. */
  setOpen(open: boolean): void {
    this.#home.swarm.set({ open });
    this.#wanted = this.#misses = 0;
    this.#pause = -Infinity;
    this.#considered.what = "";
    this.#look();
  }

  /** The page shows its code, or no longer. */
  showCode(on: boolean): void {
    this.#showsCode = on;
    this.#codes?.show(on);
  }

  /** Devices from the lobby that the desk may not know yet, as the page shows them. */
  get coming(): Device[] {
    const nothing = { checks: [], layers: null, bytes: 0, loaded: 0, words: 0, earned: 0, stake: 0, checked: 0 };
    return [...this.#guests]
      .filter(([, { step }]) => step !== "late")
      .map(([id, { device }]) => {
        const { kind } = device.offer;
        return { ...nothing, id, kind, here: false, job: "spare", step: "connecting", canLie: false };
      });
  }

  // ------------------------------------------------------------------ whoever has the link

  /** Lets in whoever has the link. If that fails, the same link works again a little later. */
  async #openRoom(): Promise<void> {
    const { chain, desk, swarm } = this.#home;
    const onfail = (error: unknown) => console.warn("Somebody could not be connected:", error);
    const room = await createRoom();
    const link = inviteLink(room, location.href);
    const onchange = (code: string | null) => swarm.set({ room: { code, link } });
    for (; ; await chain.sleep(AGAIN)) {
      try {
        await chain.openCourier();
        const codes = (this.#codes ??= new Codes(chain, room, location.href, onchange));
        if (this.#showsCode) codes.show(true);
        const callers = hostRoom(this.#board, desk.me, room, { onfail, takeShown: (name) => codes.take(name) });
        for await (const caller of callers) this.#welcome(caller).catch(onfail);
        return;
      } catch (error) {
        console.warn("Nobody else can join for now:", error);
      }
    }
  }

  /** Brings a device to the desk, once it can lose something. Resolves when it has left. */
  async #welcome({ key, port }: Peer, onhere?: () => void): Promise<void> {
    try {
      await this.#home.stakes.expect(key);
      const { port1, port2 } = new MessageChannel();
      const over = bridge(port, port1);
      await this.#home.desk.worker.join(port2, key, false);
      onhere?.();
      await over;
    } finally {
      port.close();
    }
  }

  // ------------------------------------------------------------------ the lobby

  /** Sees whether everybody gets on, and whether somebody else is needed. */
  #look(): void {
    const { chain, swarm } = this.#home;
    const now = performance.now();
    for (const [id, guest] of this.#guests) this.#watchOver(id, guest, now);
    if (swarm.state.unreachable && now >= this.#pause) void this.#checkNetwork();

    const free = this.#lobby.filter((device) => this.#isFree(device, now));
    const lobby = chain.isReachable ? { devices: free.length, rooms: 0 } : null;
    if (lobby?.devices !== swarm.state.lobby?.devices) swarm.set({ lobby });
    void this.#hire(free);
  }

  #watchOver(id: string, guest: Guest, now: number): void {
    const { chain, swarm, onchange } = this.#home;
    const { devices, open } = swarm.state;
    if (!open) {
      if (guest.step !== "here" || !isAnswering(swarm.state)) dismiss(guest);
      return;
    }
    if (guest.step === "called" && now - guest.since > 1_000 * (LEDGERS * chain.pace + SECONDS)) {
      guest.step = "late";
      this.#misses++;
      onchange();
    }
    const device = guest.step === "here" && devices.find((device) => device.id === id);
    if (!device) return;
    if (device.words > guest.before) guest.isFine = true;
    const [loaded, layers] = [device.loaded, `${device.layers}`];
    guest.isReady = device.step === "ready" && device.layers !== null;
    if (guest.isReady || layers !== guest.layers || loaded >= guest.loaded + STEP) {
      Object.assign(guest, { since: now, layers, loaded });
    } else if (now - guest.since > PATIENCE) {
      console.debug(`Device ${id.slice(0, 6)} does not get on, so it has to go: ${device.step}, ${loaded.toFixed(2)}.`);
      guest.over.abort();
    }
  }

  #isFree({ key, offer }: Offered, now: number): boolean {
    const id = hex(key);
    const isAway = now < (this.#resting.get(id)?.until ?? 0) || this.#guests.has(id) || this.#home.isBarred(id);
    return !isAway && offer.memory >= LEAST_ROOM && offer.wants <= WAGE;
  }

  /** Calls as many devices as the next bigger model takes, and some more in case that somebody leaves. */
  async #hire(free: readonly Offered[]): Promise<void> {
    const { state } = this.#home.swarm;
    const isReady = state.open && state.stellar === "connected" && !state.unreachable;
    const now = performance.now();
    const isAlone = now > this.#seen + ATTENTION && !isAnswering(state);
    if (!isReady || isAlone || this.#isHiring || free.length === 0 || now < this.#pause) return;
    this.#isHiring = true;
    try {
      const guests = [...this.#guests.values()].filter(({ step }) => step !== "late");
      const others = shuffled(free).slice(0, MOST - guests.length);
      const needed = await this.#consider(guests, others);
      if (needed.length > 0) this.#wanted = guests.length + needed.length + SPARE;
      this.#wanted = Math.min(MOST, Math.max(SPARE, this.#wanted));
      const missing = this.#wanted - guests.length;
      if (missing <= 0) return;
      const useful = shuffled(free).filter(({ key }) => this.#considered.useful.has(hex(key)));
      // If nobody answers, there may be many who only pretend to be there.
      const called = [...new Set([...needed, ...useful])].slice(0, missing + this.#misses);
      if (called.length === 0) return;
      const areGood = await haveStakes(this.#home.chain, called.map(({ key }) => key));
      if (!this.#home.swarm.state.open) return;
      for (const [i, device] of called.entries()) {
        if (areGood[i]) void this.#call(device);
        else this.#letRest(hex(device.key));
      }
    } catch (error) {
      console.warn("Nobody can be called right now:", error);
      this.#pause = performance.now() + AGAIN;
      this.#considered.what = "";
    } finally {
      this.#isHiring = false;
    }
  }

  /**
   * Finds out whom of these the next bigger model takes, and who else would be useful. One model after the
   * other, because each has to be loaded first.
   */
  async #consider(guests: readonly Guest[], others: readonly Offered[]): Promise<Offered[]> {
    const { model, models, next } = this.#home.swarm.state;
    const ids = [...this.#guests.keys(), ...others.map(({ key }) => hex(key))].sort();
    const what = [model?.name, models.length, ...ids].join();
    const now = performance.now();
    // While many come and go, there is something new all the time.
    const isSame = what === this.#considered.what || (ids.length >= MOST && now < this.#considered.when + AGAIN);
    if (next || isSame) return [];
    // The desk does not know those who are on the way, but nobody else is needed in their place.
    const coming = guests.filter(({ step }) => step !== "here").map(({ device }) => device);
    const all = [...coming, ...others];
    const offers = all.map(({ offer: { memory, speed } }) => ({ memory, speed }));
    const { needed, useful } = await this.#home.desk.worker.pick(offers);
    this.#considered = { what, when: now, useful: new Set(useful.map((i) => hex(all[i].key))) };
    return needed.map((i) => all[i]).filter((device) => !coming.includes(device));
  }

  async #call(device: Offered): Promise<void> {
    const { chain, desk, onchange, swarm } = this.#home;
    const id = hex(device.key);
    const over = new AbortController();
    const before = swarm.state.devices.find((known) => known.id === id)?.words ?? 0;
    const start = { step: "called", since: performance.now(), layers: "", loaded: 0, isReady: false } as const;
    const guest: Guest = { device, over, ...start, before, isFine: false };
    this.#guests.set(id, guest);
    onchange();
    try {
      const port = await connect(this.#board, desk.me, device, { signal: over.signal });
      over.signal.addEventListener("abort", () => port.close());
      this.#misses = 0;
      // Others may have come while this one took its time.
      const here = [...this.#guests.values()].filter(({ step }) => step === "connected" || step === "here");
      if (here.length >= this.#wanted) return dismiss(guest);
      guest.step = "connected";
      onchange();
      await this.#welcome({ key: device.key, port }, () => {
        Object.assign(guest, { step: "here", since: performance.now() });
      });
      // It was ready and nobody asked for anything, so somebody else may need it more.
      if (guest.isReady && !isAnswering(swarm.state)) guest.isFine = true;
    } catch (error) {
      if (over.signal.aborted) return;
      console.warn(`Device ${id.slice(0, 6)} is no help:`, error);
      if (!(error instanceof NoLink) || !OWN_FAULTS.includes(error.reason)) return;
      guest.isFine = true;
      this.#pause = performance.now() + AGAIN;
      if (error.reason !== "post" && error.reason !== "slow") swarm.set({ unreachable: whyNot(error) });
    } finally {
      this.#guests.delete(id);
      if (!guest.isFine) this.#letRest(id);
      else if (over.signal.aborted) this.#resting.delete(id);
      else this.#resting.set(id, { times: 0, until: performance.now() + 1_000 * LEDGERS * chain.pace });
      onchange();
    }
  }

  /** A device was no help. It gets another chance, but each time it has to wait longer for that. */
  #letRest(id: string): void {
    const times = (this.#resting.get(id)?.times ?? 0) + 1;
    const until = performance.now() + REST * 2 ** Math.min(times - 1, MOST_DOUBLED);
    this.#resting.set(id, { times, until });
  }

  /** Finds out whether others can connect to this page. Some networks hide it. */
  async #checkNetwork(): Promise<void> {
    if (this.#isChecking) return;
    this.#isChecking = true;
    const problem = await network().then(
      (own) => (own === "open" ? null : whyNot(new NoLink(own))),
      (error: unknown) => whyNot(error),
    );
    this.#isChecking = false;
    if (problem) this.#pause = performance.now() + AGAIN;
    if (problem !== this.#home.swarm.state.unreachable) this.#home.swarm.set({ unreachable: problem });
  }
}

/** Which of these devices can lose something. That is the only thing about them that nobody can make up. */
export async function haveStakes(chain: Chain, keys: readonly Uint8Array[]): Promise<boolean[]> {
  const known = await chain.devices(keys);
  return keys.map((key) => {
    const record = known.get(hex(key));
    return record !== undefined && !record.caught && record.funds - record.leaving >= STAKE;
  });
}

/** Sends a device away that did nothing wrong. */
function dismiss(guest: Guest): void {
  guest.isFine = true;
  guest.over.abort();
}

function isAnswering({ turns }: State): boolean {
  const step = turns.at(-1)?.step;
  return step === "waiting" || step === "writing";
}

/** The same things in an order that nobody can foresee. */
function shuffled<T>(list: readonly T[]): T[] {
  return list
    .map((item) => ({ item, place: Math.random() }))
    .sort((a, b) => a.place - b.place)
    .map(({ item }) => item);
}
