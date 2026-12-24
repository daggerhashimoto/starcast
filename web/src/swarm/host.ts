/** The page of a person who asks. Other devices can come in by its link. */
import { dareInAddress, goEarning } from "./address.ts";
import { Ahead } from "./ahead.ts";
import { Cashier, DEPOSIT } from "./cashier.ts";
import type { Chain } from "./chain/chain.ts";
import type { Loss } from "./chain/events.ts";
import { Refusal } from "./chain/sender.ts";
import { Crew, type OwnDesk, type OwnDevice, type Room, kindOfDevice, startDesk, startJudge } from "./crew.ts";
import { Arena } from "./dares/arena.ts";
import type { News } from "./desk.ts";
import { guard } from "./guard.ts";
import type { Liar, Matter, Suspect } from "./judge.ts";
import { MODELS } from "./models/catalog.ts";
import { hex } from "./protocol.ts";
import { type Knowing, Pursuit } from "./pursue.ts";
import { closeUp } from "./rows.ts";
import { openChain } from "./settings.ts";
import { STAKE, Stakes } from "./stakes.ts";
import type { Catch, Device, Proof, State, Swarm, Turn } from "./state.ts";
import { Strangers } from "./strangers.ts";

/** Some browsers tell how many GB a device has. */
const { deviceMemory = 8 } = navigator as { deviceMemory?: number };
/** What a phone may hold. It has only one device. */
const PHONE: Room = { memory: 300, card: "maybe" };
/**
 * What each of the three devices of a computer may hold, in MB, and its graphics card. The card is one more
 * device, so quick that it can check all the others. Together they run a model of 400 MB and check every
 * number of it, or one of 1,100 MB if there is a lot of memory. Otherwise that takes one more device.
 */
const [EACH, CARD] = deviceMemory < 8 ? [150, 0] : deviceMemory < 32 ? [300, 700] : [400, 1_300];
/** Before another try to reach Stellar, in ms, and how often to try to prove a lie. */
const AGAIN = 15_000;
const TRIES = 20;
/** Before a device of this page comes back that was silent for too long, in ms, and how often it may fail. */
const BREAK = 3_000;
const RETURNS = 5;

export async function host(swarm: Swarm): Promise<void> {
  await new Host(swarm).open();
}

class Host {
  readonly #swarm: Swarm;
  readonly #crew = new Crew();
  readonly #isComputer = kindOfDevice() === "computer" && navigator.hardwareConcurrency >= 4;
  /** The ids of all devices that ever ran in this page. */
  readonly #here = new Set<string>();
  #desk!: OwnDesk;
  /** The devices that the desk knows. */
  #devices: readonly Device[] = [];
  /** These come once Stellar answers. */
  #chain: Chain | null = null;
  #stakes: Stakes | null = null;
  #cashier: Cashier | null = null;
  #strangers: Strangers | null = null;
  /** The page shows the code for phones. */
  #showsCode = false;
  #arena: Arena | null = null;
  /** The models that have run here, by their names. The browser has kept them. */
  readonly #models = new Set<string>();
  /** What Stellar said about catches, and the transactions that paid for answers. The desk does not know. */
  readonly #verdicts = new Map<number, Partial<Catch>>();
  readonly #links = new Map<number, Proof["links"]>();
  /** Devices that lied. The contract hears of each only once, because one lie costs everything. */
  readonly #accused = new Set<string>();
  /** Devices of this page that are on their way back. */
  readonly #returning = new Set<string>();
  readonly #ahead: Ahead;

  constructor(swarm: Swarm) {
    this.#swarm = swarm;
    this.#ahead = new Ahead(swarm, () => 1e6 * this.#crew.devices.reduce((sum, { room }) => sum + room.memory, 0));
  }

  async open(): Promise<void> {
    this.#desk = await startDesk({
      tell: (news) => this.#show(news),
      prove: (found, liar, finder, evidence) => void this.#prove(found, liar, finder, evidence),
      pursue: (matter, catches) => void this.#pursue(matter, catches),
      keep: (list, signature) => this.#cashier?.keep({ list, signature }),
    });
    const { worker } = this.#desk;
    this.#swarm.actions = {
      ask: (question) => void worker.ask(question),
      stop: () => void worker.stop(),
      lie: (device, how) => void worker.lie(device, how),
      join: () => void this.#join(),
      leave: () => this.#leave(),
      setOpen: (open) => {
        this.#strangers?.setOpen(open);
        if (open) this.#ahead.expect();
      },
      showCode: (on) => {
        this.#showsCode = on;
        this.#strangers?.showCode(on);
      },
      loadAhead: (on) => this.#ahead.set(on),
      offer: goEarning,
    };
    await worker.learn();
    const joined = this.#join();
    if (this.#isComputer && CARD > 0) void joined.then(() => this.#addCard());
    void this.#reachStellar(joined);
    await joined;
    void worker.tell();
  }

  // ------------------------------------------------------------------ the devices of this page

  async #join(): Promise<void> {
    if (this.#crew.devices.length === 0) {
      const rooms = this.#isComputer ? Array<Room>(3).fill({ memory: EACH, card: "no" }) : [PHONE];
      await Promise.all(rooms.map((room) => this.#start(room)));
    }
    await Promise.all(this.#crew.devices.map((device) => this.#hire(device)));
    this.#swarm.set({ me: this.#crew.devices[0].id });
  }

  /** It takes a second to find out whether the graphics card works, so the others start without it. */
  async #addCard(): Promise<void> {
    try {
      const device = await this.#start({ memory: CARD, card: "only" });
      await this.#hire(device);
      await this.#stakes?.putDown([device.me.key]);
    } catch (error) {
      console.debug("It goes on without a graphics card:", error);
    }
  }

  #leave(): void {
    for (const { worker } of this.#crew.devices) void worker.stop();
    this.#swarm.set({ me: null });
  }

  async #start(room: Room): Promise<OwnDevice> {
    const owner = { tell: () => undefined, keep: () => undefined, isFunded: async () => true };
    const device = await this.#crew.start(room, owner);
    this.#here.add(device.id);
    return device;
  }

  async #hire({ me, worker }: OwnDevice): Promise<void> {
    const { port1, port2 } = new MessageChannel();
    await worker.serve(port1, true);
    await this.#desk.worker.join(port2, me.key, true);
  }

  /**
   * The desk sends a device away that is silent for too long. If the computer only had a lot to do, or has
   * slept, it gets its place back as soon as its worker answers again.
   */
  async #bringBack(id: string): Promise<void> {
    const device = this.#crew.get(id);
    if (!device || this.#returning.has(id)) return;
    this.#returning.add(id);
    for (let tries = 0; tries < RETURNS; tries++) {
      await new Promise((resolve) => setTimeout(resolve, BREAK));
      if (this.#crew.get(id) !== device || this.#swarm.state.me === null) break;
      const isBack = await this.#hire(device).then(
        () => true,
        (error: unknown) => console.debug("A device is not back yet:", error),
      );
      if (isBack) break;
    }
    this.#returning.delete(id);
  }

  /** Nobody trusts the key of a device that has lied. If it runs in this page, another one takes its place. */
  async #replace(id: string): Promise<OwnDevice | null> {
    this.#accused.add(id);
    const device = await this.#crew.replace(id);
    if (!device) return null;
    this.#here.add(device.id);
    await this.#hire(device);
    if (this.#swarm.state.me === id) this.#swarm.set({ me: device.id });
    return device;
  }

  /** Sends a liar away. The one that takes its place here needs a stake like everybody else. */
  async #oust(id: string): Promise<void> {
    const device = await this.#replace(id);
    if (!device) return;
    this.#stakes?.putDown([device.me.key]).catch((error: unknown) => console.warn("No stake yet:", error));
  }

  // ------------------------------------------------------------------ money

  /** Until this is done, the devices of this page work for nothing. */
  async #reachStellar(joined: Promise<void>): Promise<void> {
    for (;;) {
      try {
        const chain = (this.#chain ??= await this.#openChain());
        if (!this.#strangers) this.#letIn(chain);
        await this.#openPurse(chain, joined);
        this.#swarm.set({ stellar: "connected" });
        return void this.#openArena(chain);
      } catch (error) {
        console.warn("Stellar cannot be reached:", error);
        this.#swarm.set({ stellar: "unreachable" });
        await new Promise((resolve) => setTimeout(resolve, AGAIN));
      }
    }
  }

  async #openChain(): Promise<Chain> {
    const chain = await openChain();
    this.#stakes = new Stakes(chain, () => this.#swarm.set({ devices: this.#complete() }));
    guard(chain, this.#crew, startJudge);
    // Anybody can prove that a device of this page was wrong.
    chain.watch((event) => {
      if (event.name !== "caught") return;
      this.#oust(hex(event.device)).catch((error: unknown) => console.warn("No new device:", error));
    });
    chain.onledger = () => {
      void this.#crew.tick(chain);
      void this.#desk.worker.tick(chain.ledger);
      this.#arena?.tick();
      if (this.#cashier) this.#swarm.set({ stellar: chain.isReachable ? "connected" : "unreachable" });
    };
    return chain;
  }

  async #openPurse(chain: Chain, joined: Promise<void>): Promise<void> {
    // Everything at once takes fewer ledgers than one thing after the other.
    await chain.stock(DEPOSIT + STAKE * (this.#isComputer ? 3n : 1n));
    await joined;
    const stakes = this.#stakes!;
    for (const { id, me } of this.#crew.devices) if ((await stakes.read(me.key)).caught) await this.#replace(id);
    const [cashier] = await Promise.all([
      Cashier.open(chain, this.#desk),
      stakes.putDown(this.#crew.devices.map(({ me }) => me.key)),
    ]);
    await this.#crew.tick(chain);
    await cashier.fund();
    this.#cashier = cashier;
    // The page may have been closed before the last answer was paid.
    cashier.pay().catch((error: unknown) => console.warn("The last answer is not paid yet:", error));
  }

  /** The dares. Everything else works without them. */
  async #openArena(chain: Chain): Promise<void> {
    const isIdle = () => this.#swarm.state.turns.at(-1)?.step !== "writing";
    const isHere = (id: string) => MODELS.some((known) => known.id === id && this.#models.has(known.name));
    for (;;) {
      try {
        this.#arena = await Arena.open({
          swarm: this.#swarm,
          chain,
          stakes: this.#stakes!,
          desk: this.#desk.worker,
          linked: dareInAddress(),
          devices: () => this.#crew.devices,
          judge: startJudge,
          canCheck: (model) => this.#isComputer && isIdle() && isHere(model),
        });
        if (this.#arena) Object.assign(this.#swarm.actions!, this.#arena.actions);
        return;
      } catch (error) {
        console.warn("The dares cannot be read:", error);
        await chain.sleep(AGAIN);
      }
    }
  }

  /** Has the contract pay for an answer, and shows the transaction with it. */
  async #pay(turn: number): Promise<void> {
    this.#links.set(turn, []);
    const hash = await this.#cashier!.pay();
    const url = hash && this.#chain!.linkTo(hash);
    if (!url) return;
    this.#links.set(turn, [{ label: "See the payment on Stellar", url }]);
    const { turns } = this.#swarm.state;
    this.#swarm.set({ turns: turns.map((one) => (one.id === turn ? this.#linked(one) : one)) });
  }

  /** Others can come in, by the link or from the lobby. */
  #letIn(chain: Chain): void {
    this.#strangers = new Strangers({
      swarm: this.#swarm,
      chain,
      stakes: this.#stakes!,
      desk: this.#desk,
      isBarred: (id) => this.#here.has(id) || this.#accused.has(id),
      onchange: () => this.#swarm.set({ devices: this.#complete() }),
    });
    this.#strangers.showCode(this.#showsCode);
    void this.#strangers.open();
  }

  // ------------------------------------------------------------------ lies

  /** Has the contract work out what a device got wrong. */
  #prove(found: number, liar: string, finder: Uint8Array, evidence: Uint8Array): Promise<void> {
    this.#oust(liar).catch((error: unknown) => console.warn("No new device:", error));
    return this.#ask(found, async (chain) => {
      const { loss, hash } = await chain.prove(finder, evidence);
      return { judge: "proven", ...shares(loss), link: chain.linkTo(hash) };
    });
  }

  /** Does work again that devices signed differently, and has the contract call whoever was wrong. */
  async #pursue(matter: Matter, catches: Catch[]): Promise<void> {
    const { suspects } = matter;
    const { worker, end } = startJudge();
    try {
      const liars = await worker.open(matter);
      const honest = suspects.filter(({ id }) => !liars.some((liar) => liar.id === id));
      await Promise.all(honest.map(({ id }) => this.#clear(id)));
      // A device can only lose its stake once.
      const news = liars.filter(({ id }) => !this.#accused.has(id));
      await Promise.all(news.map(({ id }) => this.#oust(id)));
      const own = this.#crew.devices.map(({ id, me: { key } }) => ({ id, key }));
      const by = [...suspects, ...own].find(({ id }) => !this.#accused.has(id))!;
      await Promise.all(news.map((liar) => this.#call(liar, by, matter, catches, worker)));
    } catch (error) {
      console.warn("Nobody knows who was wrong:", error);
    } finally {
      this.#swarm.set({ doubt: null });
      end();
    }
  }

  /** Has the contract make a liar show its work. */
  #call(liar: Liar, by: Pick<Suspect, "id" | "key">, matter: Matter, catches: Catch[], judge: Knowing): Promise<void> {
    const n = matter.suspects.findIndex(({ id }) => id === liar.id);
    const found = { ...catches[n], by: by.id };
    this.#swarm.set({ doubt: null, catches: [...this.#swarm.state.catches, found] });
    let pursuit: Pursuit | null = null;
    return this.#ask(found.id, async (chain) => {
      pursuit ??= await Pursuit.start(chain, judge, liar.claim);
      const onwait = (until: number) => this.#rule(found.id, { judge: "calling", until });
      const { loss, hash, proof } = await pursuit.finish(liar.id, by.key, onwait);
      const seen = proof && closeUp(matter.model, proof.verdict, proof.row);
      const link = hash ? chain.linkTo(hash) : null;
      return { ...seen, judge: seen ? "proven" : "silent", until: null, ...shares(loss), link };
    });
  }

  /** It was right after all. If it had to go, it can come back. Strangers do that by themselves. */
  async #clear(id: string): Promise<void> {
    const own = this.#crew.get(id);
    if ((await this.#desk.worker.forgive(id)) && own) await this.#hire(own);
  }

  /** Asks the contract about a catch, again and again if it cannot be reached. */
  async #ask(found: number, work: (chain: Chain) => Promise<Partial<Catch>>): Promise<void> {
    for (let tries = 0; tries < TRIES; tries++) {
      try {
        if (!this.#chain) throw new Error("There is no connection to Stellar.");
        return this.#rule(found, await work(this.#chain));
      } catch (error) {
        console.warn("There is no verdict yet:", error);
        this.#rule(found, { judge: "unreachable", until: null });
        if (error instanceof Refusal) return;
        await new Promise((resolve) => setTimeout(resolve, AGAIN));
      }
    }
  }

  #rule(found: number, verdict: Partial<Catch>): void {
    this.#verdicts.set(found, verdict);
    const { catches } = this.#swarm.state;
    this.#swarm.set({ catches: catches.map((one) => (one.id === found ? { ...one, ...verdict } : one)) });
  }

  // ------------------------------------------------------------------ the page

  /** Puts news from the desk into the page's state, along with what only the page knows. */
  #show({ devices, turns, catches, flashes, ...rest }: News): void {
    const { state } = this.#swarm;
    const changes: Partial<State> = { ...rest };
    if (rest.model) this.#models.add(rest.model.name);
    if (devices) {
      this.#devices = devices;
      changes.devices = this.#complete();
      for (const { id, step } of devices) if (step === "gone" && !this.#accused.has(id)) void this.#bringBack(id);
    }
    if (turns.length > 0) changes.turns = replaced(state.turns, turns.map((turn) => this.#linked(turn)));
    if (catches.length > 0) {
      const judged = catches.map((one) => ({ ...one, ...this.#verdicts.get(one.id) }));
      changes.catches = replaced(state.catches, judged);
    }
    this.#swarm.set(changes);
    for (const flash of flashes) this.#swarm.flash(flash);
    for (const { id, proof } of turns) {
      if (!proof?.payment || this.#links.has(id)) continue;
      this.#pay(id).catch((error: unknown) => console.warn("This answer is not paid yet:", error));
    }
  }

  /** Everybody who is here or on the way, with what only the page knows about them. */
  #complete(): Device[] {
    const known = new Set(this.#devices.map(({ id }) => id));
    const coming = this.#strangers?.coming.filter(({ id }) => !known.has(id)) ?? [];
    return [...this.#devices, ...coming].map((device) => ({
      ...device,
      step: this.#accused.has(device.id) ? "caught" : device.step,
      here: this.#here.has(device.id),
      hasCard: this.#crew.get(device.id)?.room.card === "only",
      stake: this.#stakes?.of(device.id) ?? 0,
    }));
  }

  #linked(turn: Turn): Turn {
    const links = this.#links.get(turn.id);
    return links && turn.proof ? { ...turn, proof: { ...turn.proof, links } } : turn;
  }
}

/** Where a stake went, in the page's words. */
function shares(loss: Loss | null): Pick<Catch, "lost" | "toFinder" | "toAsker" | "burned"> {
  const [toFinder, toAsker, burned] = loss ? [loss.finder, loss.buyer, loss.burned].map(Number) : [0, 0, 0];
  return { lost: toFinder + toAsker + burned, toFinder, toAsker, burned };
}

/** The list with newer versions of some items, and new ones at the end. */
function replaced<T extends { id: number }>(list: readonly T[], items: T[]): T[] {
  const newest = new Map([...list, ...items].map((item) => [item.id, item]));
  return [...newest.values()];
}
