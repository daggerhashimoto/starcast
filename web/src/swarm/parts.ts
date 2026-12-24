/** The numbers of a model's sections, and how big they are. Section 3 of `docs/SWARM.md`. */
import type { Engine } from "./engine.ts";
import type { Parts } from "./plan.ts";

export const WORDS_IN = 0;
export const WORDS_OUT = 1;
export const TURNS = 2;
export const LAST_NORM = 3;
/** The first layer. The others follow. */
export const LAYERS = 4;

/** Number of layers. `model` is a model's config and roots. */
export const layersIn = (model: Uint8Array) => new Uint32Array(model.slice(4, 8).buffer)[0];

/** The sections that a device needs for the layers `lo` to `hi - 1`. */
export function sectionsFor(model: Uint8Array, lo: number, hi: number): number[] {
  const layers = Array.from({ length: hi - lo }, (_, i) => LAYERS + lo + i);
  const first = lo === 0 ? [WORDS_IN] : [];
  const last = hi === layersIn(model) ? [WORDS_OUT, LAST_NORM] : [];
  return [...first, TURNS, ...layers, ...last];
}

/** The bytes that these layers work through for every word. */
export function workFor(engine: Engine, model: Uint8Array, lo: number, hi: number): number {
  const own = sectionsFor(model, lo, hi).filter((section) => section >= LAYERS || section === WORDS_OUT);
  return own.reduce((sum, section) => sum + engine.size(model, section), 0);
}

/** How big the parts of a model are. */
export function partsOf(engine: Engine, model: Uint8Array): Parts {
  const size = (section: number) => engine.size(model, section);
  const layers = Array.from({ length: layersIn(model) }, (_, i) => size(LAYERS + i));
  return { layers, first: size(WORDS_IN), last: size(WORDS_OUT) };
}
