/**
 * Loads the next bigger model before anybody can run it. When somebody opens the code for another device or
 * lets strangers in, that device will soon be here, and a model of 1 GB should not only start to load then.
 *
 * It gives way to everything else: it waits until nothing else is loaded, stands still while an answer is
 * written, and leaves the rest to the devices as soon as they can run the model.
 */
import type { AheadWorker, Watcher } from "./ahead.worker.ts";
import { type Remote, connect } from "./calls.ts";
import { MODELS, sliceBytes } from "./models/catalog.ts";
import type { State, Swarm } from "./state.ts";

/** So much of a model must fit into the devices of this page. Otherwise others run much of it, and nobody knows yet what. */
const SHARE = 0.8;
/** So many times the size of the model must be free in the browser's storage. Chrome always says that there are 10 GB. */
const FREE = 1.2;
/** The page hears of every step of this size. */
const STEP = 0.005;

/** Somebody who brings a model into the cache. `end` stops it at once. */
export interface Loader {
  worker: Remote<AheadWorker>;
  end(): void;
}

function startLoader(watcher: Watcher): Loader {
  const thread = new Worker(new URL("./ahead.worker.ts", import.meta.url), { type: "module" });
  return { worker: connect<AheadWorker>(thread, watcher), end: () => thread.terminate() };
}

/** One model that this page tries to load in advance. */
interface Attempt {
  name: string;
  /** Null before it begins, when it is done, and if it cannot be done here. */
  loader: Loader | null;
}

export class Ahead {
  readonly #swarm: Swarm;
  readonly #room: () => number;
  readonly #start: typeof startLoader;
  /** Somebody else is about to come. */
  #isExpected = false;
  /** The model that this page can run with their help. */
  #goal: string | null = null;
  /** The person has stopped it, and only the person starts it again. */
  #isRefused = false;
  /** The browser took less than it had promised. Another try would only load the same part once more. */
  #isFull = false;
  #attempt: Attempt | null = null;

  /** `room` tells how many bytes the devices of this page can hold together. */
  constructor(swarm: Swarm, room: () => number, start = startLoader) {
    this.#swarm = swarm;
    this.#room = room;
    this.#start = start;
    swarm.watch(() => this.#look());
  }

  /** The person wants it, or does not want it any more. */
  set(on: boolean): void {
    this.#isRefused = !on;
    this.#isExpected = on;
    this.#goal = null;
    // What did not work before may work now.
    if (this.#swarm.state.ahead === null) this.#attempt = null;
    this.#look();
  }

  /** Somebody else is about to come. */
  expect(): void {
    if (!this.#isRefused) this.set(true);
  }

  /** Called whenever anything changes on the page. */
  #look(): void {
    const { model, models, next } = this.#swarm.state;
    if (this.#isExpected) this.#goal ??= models.find(({ missing }) => missing > 0)?.name ?? null;
    // Whoever was expected is here.
    if (this.#goal !== null && this.#goal === model?.name) [this.#isExpected, this.#goal] = [false, null];
    const goal = models.find(({ name }) => name === this.#goal);
    const name = goal && goal.missing > 0 && !next ? goal.name : null;
    if (this.#attempt && this.#attempt.name !== name) this.#giveUp(this.#attempt);
    if (name !== null && !this.#attempt) void this.#load(name);
    this.#pause();
  }

  #giveUp({ loader }: Attempt): void {
    this.#attempt = null;
    // A device may already wait for the section that has begun.
    if (this.#isExpected) void loader?.worker.finish();
    else loader?.end();
    if (this.#swarm.state.ahead) this.#swarm.set({ ahead: null });
  }

  /** Stands still while an answer is written. */
  #pause(): void {
    const { ahead, turns } = this.#swarm.state;
    const isPaused = isAnswering(turns);
    if (!ahead || ahead.isPaused === isPaused || !this.#attempt?.loader) return;
    void this.#attempt.loader.worker.pause(isPaused);
    this.#swarm.set({ ahead: { ...ahead, isPaused } });
  }

  async #load(name: string): Promise<void> {
    const attempt: Attempt = { name, loader: null };
    this.#attempt = attempt;
    const model = MODELS.find((known) => known.name === name);
    const bytes = model ? sliceBytes(model) : Infinity;
    if (this.#isFull || this.#room() < SHARE * bytes) return;
    if (!(await mayLoad(bytes)) || this.#attempt !== attempt) return;
    const show = (loaded: number) => {
      if (this.#attempt !== attempt) return;
      const before = this.#swarm.state.ahead;
      if (before && loaded < 1 && loaded < before.loaded + STEP) return;
      const isPaused = loaded < 1 && !!before?.isPaused;
      this.#swarm.set({ ahead: { model: name, bytes, loaded, isPaused } });
    };
    const { worker, end } = (attempt.loader = this.#start({ tell: (loaded) => show(loaded / bytes) }));
    show(0);
    let isHere = false;
    try {
      isHere = await worker.load(name);
      if (!isHere && this.#attempt === attempt) this.#isFull = true;
    } catch (error) {
      console.debug(`${name} is not loaded in advance:`, error);
    }
    end();
    attempt.loader = null;
    if (isHere) show(1);
    else if (this.#attempt === attempt) this.#swarm.set({ ahead: null });
  }
}

const isAnswering = (turns: State["turns"]) => ["waiting", "writing"].includes(turns.at(-1)?.step ?? "");

/** Whether this browser may load so much that nobody has asked for yet. */
async function mayLoad(bytes: number): Promise<boolean> {
  const { connection, storage } = navigator as {
    connection?: { saveData?: boolean; type?: string };
    storage?: StorageManager;
  };
  if (connection?.saveData || connection?.type === "cellular") return false;
  const { quota = 0, usage = 0 } = (await storage?.estimate().catch(() => null)) ?? {};
  return quota - usage >= FREE * bytes;
}
