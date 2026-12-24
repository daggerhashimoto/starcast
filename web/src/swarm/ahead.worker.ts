/** The worker that loads a model in advance. It checks every number, which would hold up the page. */
import { type Wire, connect } from "./calls.ts";
import { Engine } from "./engine.ts";
import { type Later, later } from "./later.ts";
import { network } from "./loader.ts";
import { MODELS } from "./models/catalog.ts";
import { stockUp } from "./models/stock.ts";

/** What the page offers. */
export interface Watcher {
  /** So many bytes of the model are in the cache. */
  tell(loaded: number): void;
}

/** Ends when it may go on. */
let pause: Later<void> | null = null;
let isOver = false;

const own = {
  /** Brings a model into the browser's cache, and tells whether there is room for all of it. */
  async load(name: string): Promise<boolean> {
    const model = MODELS.find((one) => one.name === name)!;
    const engine = await Engine.fetch();
    return stockUp(model, {
      ...network(model),
      engine,
      ontell: (loaded) => void page.tell(loaded),
      hold: () => pause?.promise,
      isOver: () => isOver,
    });
  },
  pause(on: boolean): void {
    if (on) return void (pause ??= later());
    pause?.resolve();
    pause = null;
  },
  /** Ends after the section that has begun. */
  finish(): void {
    isOver = true;
    own.pause(false);
  },
};
export type AheadWorker = typeof own;

const page = connect<Watcher>(self as unknown as Wire, own);
