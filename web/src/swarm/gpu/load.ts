/** Brings the parts of a slice to the graphics card. */

import { LAST_NORM, LAYERS, TURNS, WORDS_IN, WORDS_OUT } from "../parts.ts";
import { layoutOf, type Layout } from "./layout.ts";
import { ownSizes, programOf, shadersFor, type Own, type Program, type Sections } from "./program.ts";
import { shapeOf } from "./shape.ts";
import { Buffers, Shared, guarded, limitOf } from "./shared.ts";
import { Loader, sectionsOf, sizeOf } from "./weights.ts";

export interface Manifest {
  name: string;
  id: string;
  config: number[];
  chunk: number;
  roots: string[];
}

/** Gives the bytes of a section of the converted model. */
export type Source = (index: number) => Promise<Uint8Array>;

/** Two models can have a section in common, but only with the same shape it looks the same here. */
const nameOf = ({ config, roots }: Manifest, index: number) => `${index} ${roots[index]} ${config}`;

/** The sections that no slice on this graphics card has yet. */
export function missingFor(device: GPUDevice, manifest: Manifest, lo: number, hi: number): number[] {
  const shared = Shared.on(device);
  return sectionsOf(shapeOf(manifest.config), lo, hi).filter((index) => !shared.has(nameOf(manifest, index)));
}

/** What a slice holds on the graphics card: buffers of its own, and a share in every section it needs. */
export class Holdings {
  readonly shared: Shared;
  readonly buffers: Buffers;
  readonly #sections: string[] = [];

  constructor(device: GPUDevice) {
    this.shared = Shared.on(device);
    this.buffers = new Buffers(device);
  }

  async section<T>(name: string, load: (buffers: Buffers) => Promise<T>): Promise<T> {
    const content = await this.shared.take(name, load);
    this.#sections.push(name);
    return content;
  }

  /** Does nothing the second time. */
  free(): void {
    this.buffers.free();
    for (const name of this.#sections.splice(0)) this.shared.give(name);
  }
}

/** A slice that is ready to run. */
export interface Ready {
  layout: Layout;
  isFirst: boolean;
  isLast: boolean;
  own: Own;
  program: Program;
}

export async function load(
  held: Holdings,
  device: GPUDevice,
  manifest: Manifest,
  [lo, hi]: [number, number],
  source: Source,
): Promise<Ready> {
  const shape = shapeOf(manifest.config);
  if (!(lo >= 0 && lo < hi && hi <= shape.layers)) throw new Error("The model has no such layers.");
  const [isFirst, isLast] = [lo === 0, hi === shape.layers];
  const layout = layoutOf(shape, hi - lo, limitOf(device));
  const compiling = shadersFor(held.shared, shape, isFirst, isLast);
  compiling.catch(() => undefined); // its error shows up below

  const take = <T>(index: number, put: (loader: Loader, bytes: Uint8Array) => T) =>
    held.section(nameOf(manifest, index), async (buffers) => {
      const bytes = await source(index);
      if (bytes.length !== sizeOf(shape, index)) throw new Error("A part of the model has the wrong length.");
      return guarded(device, () => put(new Loader(buffers, limitOf(device)), bytes));
    });
  const words = isFirst ? await take(WORDS_IN, (loader, bytes) => loader.table(shape, bytes)) : undefined;
  const turns = await take(TURNS, (loader, bytes) => loader.turns(bytes));
  const layers: Sections["layers"] = [];
  for (let l = lo; l < hi; l++) layers.push(await take(LAYERS + l, (loader, bytes) => loader.layer(shape, bytes)));
  const last = isLast
    ? {
        table: await take(WORDS_OUT, (loader, bytes) => loader.table(shape, bytes)),
        norm: await take(LAST_NORM, (loader, bytes) => loader.norm(bytes)),
      }
    : undefined;

  const shaders = await compiling;
  return guarded(device, () => {
    const { STORAGE, UNIFORM, COPY_SRC, COPY_DST } = GPUBufferUsage;
    const { cache: _, ...sizes } = ownSizes(layout);
    const own = Object.fromEntries(
      Object.entries(sizes).map(([name, size]) => {
        const kind = name === "run" ? UNIFORM : STORAGE;
        return [name, held.buffers.empty(size, kind | COPY_SRC | COPY_DST)];
      }),
    ) as Own;
    const program = programOf(layout, shaders, { turns, words, layers, last }, own, device, held.buffers);
    return { layout, isFirst, isLast, own, program };
  });
}
