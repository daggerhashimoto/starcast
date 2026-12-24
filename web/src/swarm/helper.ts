/**
 * The page of a device that helps: the person who made a link, or anybody who finds it in the lobby.
 *
 * Whatever goes wrong, it tries again for as long as the page is open: after a lost connection, after the
 * phone was in a pocket, and when the network lets others in again.
 */
import { hideInvitation } from "./address.ts";
import { stayAwake } from "./awake.ts";
import { LedgerBoard } from "./chain/board.ts";
import type { Chain } from "./chain/chain.ts";
import { takeGift } from "./gift.ts";
import { Crew, type OwnDevice, kindOfDevice, startJudge } from "./crew.ts";
import type { Owner, Work } from "./device.worker.ts";
import { guard } from "./guard.ts";
import type { Board } from "./link/board.ts";
import { bridge } from "./link/bridge.ts";
import { type Callers, type Offer, announce, watch } from "./link/lobby.ts";
import { type Invite, joinRoom } from "./link/room.ts";
import { network } from "./link/rtc.ts";
import { NoLink } from "./link/why.ts";
import { MODELS } from "./models/catalog.ts";
import type { Port } from "./port.ts";
import { hex } from "./protocol.ts";
import { openChain } from "./settings.ts";
import { STAKE, Stakes } from "./stakes.ts";
import type { Device, State, Swarm } from "./state.ts";
import { LEAST_ROOM, haveStakes } from "./strangers.ts";
import { type Sum, keepSum, readSum } from "./sum.ts";
import { Wages } from "./wages.ts";

/** MB that a device may hold. Phones give a page less than computers do. */
const ROOM = { phone: 350, tablet: 500, laptop: 1000, computer: 1000 };
/** Strangers that a device works for at the same time. */
const PLACES = { phone: 1, tablet: 2, laptop: 3, computer: 3 };
/** The least that it works for. See `Place.wants`. */
const WANTS = 1;
/** Before it tries again, in ms. Each time in a row it is twice as long, up to the longest. */
const PAUSE = 1_000;
const LONGEST_PAUSE = 30_000;
/** How long the page says that money has arrived, before it talks about new money, in ms. */
const SHOWN = 60_000;

/** With an invitation, this page helps whoever made it. Without one, it helps anybody. */
export function help(swarm: Swarm, invite: Invite | null): Promise<void> {
  swarm.set({ invited: true });
  const helper = new Helper(swarm, invite);
  swarm.actions = {
    ask: () => undefined,
    stop: () => undefined,
    lie: (_, how) => helper.lie(how),
    join: () => void helper.join(),
    leave: () => helper.leave(),
    payOut: (address) => helper.payOut(address.trim()),
  };
  return helper.join();
}

/** What a device needs to work for others. */
interface Post {
  chain: Chain;
  board: Board;
  stakes: Stakes;
  device: OwnDevice;
  wages: Wages;
}

/** Something that stands in the way, in words for people. */
class Problem extends Error {}

class Helper {
  readonly #swarm: Swarm;
  readonly #invite: Invite | null;
  /** The secret of the gift in the code, for the first try. */
  #gift: Uint8Array | null;
  readonly #kind = kindOfDevice();
  /** It goes to sleep if nobody touches it, and stops when its page is hidden. */
  readonly #isMobile = this.#kind === "phone" || this.#kind === "tablet";
  readonly #crew = new Crew();
  readonly #owner: Owner = {
    tell: (work) => this.#hear(work),
    keep: (list, signature) => this.#wages!.keep({ list, signature }),
    isFunded: (session, payer) => this.#wages!.isFunded(session, payer),
  };
  #post: Promise<Post> | null = null;
  #chain: Chain | null = null;
  #stakes: Stakes | null = null;
  #wages: Wages | null = null;
  /** The contract is being asked to send money that is due. */
  #isTaking = false;
  /** When money arrived at an address of the owner. */
  #paid = 0;
  /** Ends when the stake is in the contract, or cannot get there. */
  #staked: Promise<void> = Promise.resolve();
  /** What the device does, and what it did before this page was loaded. */
  #work: Work = { jobs: [], words: 0, earned: 0, free: 0, idle: 0, speed: 0, hasCard: false };
  #before: Sum = { words: 0, earned: 0 };
  /** Everybody it works for right now. */
  readonly #visits = new Set<Port>();
  /** Everybody who calls it in the lobby. Null as long as it is not there. */
  #callers: Callers | null = null;
  #failures = 0;
  #over = new AbortController();

  constructor(swarm: Swarm, invite: Invite | null) {
    this.#swarm = swarm;
    this.#invite = invite;
    this.#gift = invite?.ticket?.gift ?? null;
  }

  lie(how: string): void {
    for (const { worker } of this.#crew.devices) void worker.lie(how);
  }

  /** Helps until this device is taken back. If it does already, it does not wait any longer before it tries again. */
  async join(): Promise<void> {
    this.#over.abort();
    const { signal } = (this.#over = new AbortController());
    this.#failures = 0;
    this.#swarm.set({ problem: null });
    stayAwake(signal, (needsTap) => this.#swarm.set({ needsTap: needsTap && this.#isMobile }));
    while (!signal.aborted) {
      await this.#help(signal).catch((error: unknown) => {
        if (signal.aborted) return;
        console.warn("This device cannot help:", error);
        this.#failures++;
        if (this.#visits.size === 0) this.#swarm.set({ problem: explain(error) });
      });
      await pause(Math.min(LONGEST_PAUSE, PAUSE * 2 ** this.#failures), signal);
    }
  }

  /** Stops helping. The stake and the wages stay in the contract, so the device can come back at once. */
  leave(): void {
    this.#stop();
    this.#wages?.collect().catch((error: unknown) => console.warn("The wages are still to be collected:", error));
  }

  /** Works for nobody any more. What else has changed is shown at the same time. */
  #stop(changes: Partial<State> = {}): void {
    this.#over.abort();
    const devices = this.#swarm.state.devices.map((device): Device => ({ ...device, step: "gone" }));
    this.#swarm.set({ ...changes, devices, me: null });
    for (const { worker } of this.#crew.devices) void worker.stop();
  }

  /**
   * Stops helping, and has the contract send all that this device has to an address of its owner. If
   * something about the address is wrong, it says so in words for people, and nothing has changed.
   */
  async payOut(to: string): Promise<string | null> {
    const [chain, wages, [device]] = [this.#chain, this.#wages, this.#crew.devices];
    if (!chain || !wages || !device) throw new Error("This device is not ready.");
    const { funds } = await chain.device(device.me.key);
    const problem = await chain.whyNotTo(to, funds);
    if (problem) return problem;
    // Only what has arrived in the contract can be asked for.
    await this.#staked.catch(() => undefined);
    await wages.collect().catch((error: unknown) => console.warn("The wages are still to be collected:", error));
    const { caught, funds: amount, leaves } = await chain.device(device.me.key);
    if (caught) return "This device got a number wrong and lost its money, so there is nothing to send.";
    if (amount === 0n) return "This device has no money yet.";
    await wages.leave(to).catch(async (error: unknown) => {
      // Nobody may have heard that it worked, but the contract knows.
      if ((await chain.device(device.me.key)).leaves === leaves) throw error;
    });
    const due = chain.timeOf(chain.ledger + chain.setup.window);
    this.#stop({ payout: { to, amount: Number(amount), due, isPaid: false } });
    return null;
  }

  /** What is on its way to an address of the owner. */
  async #payout(): Promise<State["payout"]> {
    const leaving = await this.#wages!.leaving();
    if (!leaving) return null;
    return { to: leaving.to, amount: Number(leaving.amount), due: this.#chain!.timeOf(leaving.from), isPaid: false };
  }

  /** Has the contract send the money that is due. Called at every new ledger. */
  async #takeWhatIsDue(): Promise<void> {
    const { me, payout } = this.#swarm.state;
    // Whoever helps again has something new to send.
    if (payout?.isPaid && me && Date.now() > this.#paid + SHOWN) this.#swarm.set({ payout: null });
    if (!payout || payout.isPaid || Date.now() < payout.due || this.#isTaking) return;
    this.#isTaking = true;
    try {
      const isPaid = await this.#wages!.take();
      if (isPaid) this.#paid = Date.now();
      // Somebody may ask about old work until the last moment, and then it takes longer.
      this.#swarm.set({ payout: isPaid ? { ...payout, isPaid } : await this.#payout() });
    } catch (error) {
      console.warn("The money is still in the contract:", error);
      this.#swarm.set({ payout: { ...payout, due: Date.now() + LONGEST_PAUSE } });
    } finally {
      this.#isTaking = false;
    }
  }

  /** Ends when the person with the link has left, or when `signal` does. Fails if nobody can be helped now. */
  async #help(signal: AbortSignal): Promise<void> {
    const own = await network();
    if (own !== "open") {
      const problem = new NoLink(own);
      if (!this.#invite) throw problem;
      // If both are in the same network, it works all the same.
      this.#swarm.set({ problem: problem.message });
    }
    this.#post ??= this.#open();
    const post = await this.#post.catch((error: unknown) => {
      this.#post = null;
      throw error;
    });
    if (signal.aborted) return;
    const { chain, device, wages, stakes } = post;
    if ((await stakes.read(device.me.key)).caught) {
      // It lied, and nobody lets it in with this key any more. It gets a new one.
      this.#post = null;
      return this.#help(signal);
    }
    this.#swarm.set({ me: device.id, stellar: "connected" });
    this.#show();
    wages.collect().catch((error: unknown) => console.warn("The wages are still to be collected:", error));
    const gift = await this.#unwrap(post);
    this.#staked = this.#putDown(post, gift);
    this.#staked.catch(() => undefined);
    if (!gift) await chain.openCourier();
    if (this.#invite) {
      const board = gift ? new LedgerBoard(chain, gift) : post.board;
      // The other side waits for the stake too, so both can happen at the same time.
      await this.#visit({ ...post, board }, this.#invite, signal);
      await this.#staked;
    } else {
      await this.#staked;
      await this.#wait(post, signal);
    }
  }

  /** The gift from the code, for a device that has no stake yet. Null if there is none, or none any more. */
  async #unwrap({ chain, device, stakes }: Post): Promise<Chain | null> {
    const secret = this.#gift;
    this.#gift = null;
    if (!secret || stakes.of(device.id) >= STAKE) return null;
    return takeGift(chain, secret).catch(() => null);
  }

  /** Puts this device's stake down. What the gift does not pay, it pays itself. */
  async #putDown({ chain, device, stakes }: Post, gift: Chain | null): Promise<void> {
    const { key } = device.me;
    if (gift) {
      // It needs its own accounts too, but not before there are wages to collect.
      const own = Promise.all([chain.openCourier(), chain.stock(STAKE)]);
      own.catch((error: unknown) => console.warn("This device has no accounts yet:", error));
      await gift.stake([{ device: key, amount: STAKE }]).catch((error: unknown) => {
        console.debug("Somebody else has got the gift:", error);
      });
    }
    await stakes.putDown([key]);
  }

  /** Gets everything ready that it takes to work for others. After a failure, it goes on from there. */
  async #open(): Promise<Post> {
    const chain = (this.#chain ??= await openChain());
    if (!this.#stakes) {
      this.#stakes = new Stakes(chain, () => this.#show());
      guard(chain, this.#crew, startJudge);
      chain.onledger = () => {
        void this.#crew.tick(chain);
        void this.#takeWhatIsDue();
        this.#swarm.set({ stellar: chain.isReachable ? "connected" : "unreachable" });
      };
    }
    const stakes = this.#stakes;
    const room = { memory: ROOM[this.#kind], card: "maybe" } as const;
    let device = this.#crew.devices[0] ?? (await this.#crew.start(room, this.#owner).catch(broken));
    // It lied in another visit, and nobody would let it in with this key.
    if ((await stakes.read(device.me.key)).caught) device = (await this.#crew.replace(device.id).catch(broken))!;
    this.#before = readSum(device.id);
    const wages = (this.#wages = new Wages(chain, device));
    await this.#crew.tick(chain);
    this.#swarm.set({ payout: await this.#payout() });
    return { chain, board: new LedgerBoard(chain), stakes, device, wages };
  }

  // ------------------------------------------------------------------ whom it helps

  /** Works for whoever made the link, until one of the two leaves. */
  async #visit(post: Post, invite: Invite, signal: AbortSignal): Promise<void> {
    const { port } = await joinRoom(post.board, post.device.me, invite, { signal });
    hideInvitation();
    this.#isFine();
    await this.#serve(post, port, false);
  }

  /** Waits in the lobby, and works for everybody who calls. */
  async #wait(post: Post, signal: AbortSignal): Promise<void> {
    const { board, chain, device } = post;
    const isFull = () => this.#visits.size - this.#work.idle >= PLACES[this.#kind];
    const over = new AbortController();
    signal.addEventListener("abort", () => over.abort(), { signal: over.signal });
    const count = (devices: { key: Uint8Array }[]) => {
      const others = devices.filter(({ key }) => hex(key) !== device.id);
      this.#swarm.set({ lobby: { devices: others.length, rooms: 0 } });
    };
    try {
      this.#callers = announce(board, device.me, () => this.#offer(isFull()), {
        signal: over.signal,
        accept: () => !isFull(),
        onfail: (error) => console.warn("Somebody could not be connected:", error),
        sleepsWhenHidden: this.#isMobile,
      });
      watch(board, count, { signal: over.signal, admit: (keys) => haveStakes(chain, keys) });
      this.#isFine();
      for await (const { port } of this.#callers) {
        if (isFull()) port.close();
        else void this.#serve(post, port, true);
      }
    } finally {
      over.abort();
      this.#callers = null;
    }
  }

  /** What it tells the lobby. */
  #offer(isFull: boolean): Offer {
    const { free, speed, hasCard } = this.#work;
    const memory = isFull || free < LEAST_ROOM ? 0 : free;
    return { kind: this.#kind, memory, speed: Math.round(speed), wants: WANTS, gpu: hasCard, holds: [] };
  }

  /** Works for one person until the connection ends. Somebody from the lobby who does not need it has to let go. */
  async #serve({ device, wages }: Post, port: Port, isFromLobby: boolean): Promise<void> {
    const { port1, port2 } = new MessageChannel();
    const over = bridge(port, port1);
    this.#visits.add(port);
    this.#callers?.renew();
    this.#show();
    void device.worker.serve(port2, false, isFromLobby);
    const start = performance.now();
    await over;
    console.debug(`A visit is over after ${Math.round((performance.now() - start) / 1_000)} s.`);
    this.#visits.delete(port);
    this.#callers?.renew();
    this.#show();
    wages.collect().catch((error: unknown) => console.warn("The wages are still to be collected:", error));
  }

  // ------------------------------------------------------------------ what the page shows

  #isFine(): void {
    this.#failures = 0;
    this.#swarm.set({ problem: null });
    this.#show();
  }

  /** The device got, finished or lost a job, or did some work. */
  #hear(work: Work): void {
    const [before, [own]] = [this.#work, this.#crew.devices];
    this.#work = work;
    if (own && work.words !== before.words) keepSum(own.id, this.#sum);
    if (work.free !== before.free || work.idle !== before.idle) this.#callers?.renew();
    this.#show();
  }

  get #sum(): Sum {
    return { words: this.#before.words + this.#work.words, earned: this.#before.earned + this.#work.earned };
  }

  /** A helper only sees what its own device does. The chat is none of its business. */
  #show(): void {
    const [own] = this.#crew.devices;
    if (!own || this.#over.signal.aborted) return;
    const { jobs } = this.#work;
    const newest = jobs.at(-1);
    const known = MODELS.find(({ name }) => name === newest?.model);
    const bytes = jobs.reduce((sum, job) => sum + job.bytes, 0);
    const loaded = jobs.reduce((sum, job) => sum + (job.isReady ? job.bytes : job.loaded), 0);
    const isReady = jobs.some((job) => job.isReady);
    const isStalled = jobs.some((job) => !job.isReady && job.stalled);
    const loading = bytes > 0 && loaded >= bytes ? "verifying" : isStalled ? "stalled" : "downloading";
    const idle = this.#callers && this.#visits.size === 0 ? "waiting" : "connecting";
    const device: Device = {
      id: own.id,
      kind: this.#kind,
      here: true,
      job: "run",
      checks: [],
      step: jobs.length === 0 ? idle : isReady ? "ready" : loading,
      layers: newest ? [newest.lo, newest.hi] : null,
      bytes,
      loaded: bytes > 0 ? loaded / bytes : 0,
      ...this.#sum,
      stake: this.#stakes?.of(own.id) ?? 0,
      checked: 0,
      canLie: true,
      hasCard: this.#work.hasCard,
    };
    const { layers, d } = known?.config ?? {};
    const model = known && { name: known.name, size: known.numbers, layers: layers!, row: d!, missing: 0 };
    this.#swarm.set({ devices: [device], model: model ?? null });
  }
}

/** The engine does not start here, and nothing can change that. */
function broken(error: Error): never {
  throw new Problem(error.message);
}

function explain(error: unknown): string {
  if (error instanceof NoLink || error instanceof Problem) return error.message;
  return "Stellar can’t be reached, and without it nobody can pay this device.";
}

/** Waits, but not longer than until something may have changed: somebody looks at the page, or the network is back. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const over = new AbortController();
    const end = () => {
      clearTimeout(timer);
      over.abort();
      resolve();
    };
    const timer = setTimeout(end, ms);
    signal.addEventListener("abort", end, { signal: over.signal });
    addEventListener("online", end, { signal: over.signal });
    addEventListener("pageshow", end, { signal: over.signal });
    document.addEventListener("visibilitychange", () => !document.hidden && end(), { signal: over.signal });
    if (signal.aborted) end();
  });
}
