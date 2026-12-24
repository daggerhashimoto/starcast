/**
 * The graphics card of a device. It does the same work as the engine, many times faster. The engine checks
 * all numbers of a model on their way to the card, and an invented model shows whether the card makes
 * mistakes. If anything is wrong with it, the processor does the work.
 */
import type { Card, Graphics, Loading } from "./device.ts";
import { type Engine, Refused, sameBytes } from "./engine.ts";
import { selfTest } from "./gpu/self-test.ts";
import { GpuLost, GpuSlice } from "./gpu/slice.ts";
import { speedOf } from "./gpu/speed.ts";
import { type KnownModel, MODELS, configBytes, modelBytes } from "./models/catalog.ts";
import { supplier } from "./loader.ts";

/** Browsers take a graphics card away when it hangs or sleeps. After so many times it is left alone. */
const TRIES = 3;
/** Its speed is measured with the shape of this model, for slices of so many million weights. */
const TYPICAL = MODELS.find(({ job }) => job === "answers")!;
const SLICE = 100;

/** The part of `navigator.gpu` that it takes. TypeScript does not know it yet. */
interface Gpu {
  requestAdapter(options?: { powerPreference?: "high-performance" }): Promise<Adapter | null>;
}
interface Adapter {
  info?: { isFallbackAdapter?: boolean };
  requestDevice(): Promise<GPUDevice>;
}

/** Fails if there is no graphics card that works. */
export async function findCard(engine: Engine, key: Uint8Array): Promise<Graphics> {
  const { gpu } = navigator as { gpu?: Gpu };
  const card = gpu && new BrowserCard(gpu, engine, key);
  if (!(await card?.measure())) throw new Error("There is no graphics card that works.");
  return card!;
}

class BrowserCard implements Graphics {
  speed = 0;
  readonly #gpu: Gpu;
  readonly #engine: Engine;
  readonly #key: Uint8Array;
  #tries = TRIES;
  #device: Promise<GPUDevice | null> | null = null;
  /** Whether the card does the work for models of a shape without a mistake, by their config. */
  readonly #tests = new Map<string, Promise<boolean>>();

  constructor(gpu: Gpu, engine: Engine, key: Uint8Array) {
    this.#gpu = gpu;
    this.#engine = engine;
    this.#key = key;
  }

  /** Finds out how fast it is. False if it does not work. */
  async measure(): Promise<boolean> {
    const device = await this.deviceFor(TYPICAL);
    if (!device) return false;
    const { speed, fixed } = await speedOf(device, configOf(TYPICAL));
    // Every run takes a little time, however small the slice is.
    this.speed = Math.round(SLICE / (fixed / 1000 + SLICE / speed));
    return true;
  }

  async open(model: Uint8Array, lo: number, hi: number, options: Loading): Promise<Card | null> {
    const known = MODELS.find((one) => sameBytes(modelBytes(one), model));
    const device = known && (await this.deviceFor(known));
    if (!device) return null;
    const { name, id, roots } = known;
    const manifest = { name, id, config: configOf(known), chunk: 0, roots: [...roots] };
    const supply = supplier(this.#engine, model, GpuSlice.missing(device, manifest, lo, hi), options);
    /** Why a part of the model did not arrive. The processor would not get it either. */
    let missing: { why: unknown } | null = null;
    const source = (section: number) =>
      supply(section).catch((why: unknown) => {
        missing = { why };
        throw why;
      });
    try {
      return cardOf(await GpuSlice.create(device, manifest, lo, hi, source, this.#key));
    } catch (error) {
      if (missing) throw (missing as { why: unknown }).why;
      console.warn("The graphics card does not take these layers:", error);
      return null;
    }
  }

  /** Null if the card is gone for good, or makes mistakes with models of this shape. */
  async deviceFor(model: KnownModel): Promise<GPUDevice | null> {
    const device = await (this.#device ??= this.#connect());
    if (!device) return null;
    const config = configOf(model);
    const test = this.#tests.get(`${config}`) ?? selfTest(device, config);
    this.#tests.set(`${config}`, test);
    return (await test) ? device : null;
  }

  async #connect(): Promise<GPUDevice | null> {
    if (this.#tries-- === 0) return null;
    try {
      const adapter = await this.#gpu.requestAdapter({ powerPreference: "high-performance" });
      // Without a card some browsers let the processor play one. The engine is faster than that.
      if (adapter?.info?.isFallbackAdapter) return null;
      const device = await adapter?.requestDevice();
      void device?.lost.then(() => {
        this.#device = null;
        this.#tests.clear();
      });
      return device ?? null;
    } catch (error) {
      console.warn("The graphics card cannot be used:", error);
      return null;
    }
  }
}

const configOf = (model: KnownModel): number[] => [...new Uint32Array(configBytes(model).slice().buffer)];

function cardOf(slice: GpuSlice): Card {
  return {
    async run(from, input, asked) {
      try {
        return await slice.run(from, input, asked);
      } catch (error) {
        throw error instanceof GpuLost ? error : new Refused(-1);
      }
    },
    opening: (position) => slice.opening(position),
    state: (position, layer) => slice.state(position, layer),
    close: () => slice.close(),
  };
}
