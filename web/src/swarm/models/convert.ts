/**
 * Turns a section of a published model into whole numbers, inside the engine.
 *
 * The other side is `crates/whole-ai-engine/src/wasm_convert.rs`.
 */
import type { Engine } from "../engine.ts";

const KINDS = ["BF16", "F16", "F32", "Q8_0"] as const;

/** How a file stores numbers. In `Q8_0`, they have one byte each, and 32 of them share a scale. */
export type Kind = (typeof KINDS)[number];

/** Bytes of a row. */
export function rowBytes(kind: Kind, columns: number): number {
  if (kind === "Q8_0") return (columns / 32) * 34;
  return columns * (kind === "F32" ? 4 : 2);
}

interface Exports {
  convert(section: number, theta: number): number;
  convert_rows(part: number, first: number, kind: number): number;
  convert_end(): number;
  convert_end_as_words(): number;
  room_piece(at: number, bytes: number): number;
}

/** A section that is being converted. The engine can work on one at a time. */
export class Conversion {
  readonly #engine: Engine;
  readonly #section: number;

  /** The engine's room must have the size of the section. `Slice.add` and `Engine.room` make it. */
  constructor(engine: Engine, config: Uint8Array, theta: number, section: number) {
    this.#engine = engine;
    this.#section = section;
    this.#call((e) => e.convert(section, theta), config);
  }

  /** Takes whole rows of a part, from row `first` of the file on. They may come in any order, and twice. */
  rows(part: number, first: number, kind: Kind, bytes: Uint8Array): void {
    this.#call((e) => e.convert_rows(part, first, KINDS.indexOf(kind)), bytes);
  }

  /**
   * Completes the section, once all rows came. If a model has the same table at both ends, section 1 can
   * be completed as section 0 too, before or after.
   */
  finish(section = this.#section): void {
    this.#call((e) => (section === this.#section ? e.convert_end() : e.convert_end_as_words()));
  }

  /** A piece of the section, which must be complete. */
  piece(at: number, bytes: number): Uint8Array {
    return this.#call((e) => e.room_piece(at, bytes));
  }

  #call(work: (e: Exports) => number, input?: Uint8Array): Uint8Array {
    return this.#engine.call((e) => work(e as unknown as Exports), input);
  }
}
