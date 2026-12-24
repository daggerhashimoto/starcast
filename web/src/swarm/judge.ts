/**
 * Does the work of other devices again, to find out which of them was wrong and to prove it. The key of a
 * device is part of what it signs, and everybody knows it. So whoever did the work can tell what an honest
 * device would have signed.
 */
import type { Loading } from "./device.ts";
import {
  type Engine,
  type Slice,
  type Statement,
  type Verdict,
  WORK,
  accusation,
  claimBytes,
  join,
  judged,
  sameBytes,
} from "./engine.ts";
import type { Input } from "./member.ts";

/** Two devices signed different results for the same work, and not every wrong one was proven wrong. */
export interface Matter {
  /** The model's config and roots. */
  model: Uint8Array;
  lo: number;
  hi: number;
  /** The first position at which they differ. */
  position: number;
  /** All that went into the slice up to there. */
  messages: { from: number; input: Input; asked: number }[];
  suspects: Suspect[];
}

export interface Suspect {
  id: string;
  key: Uint8Array;
  statement: Statement;
  /** The work hash that it signed for every position. */
  works: Uint8Array[];
}

/** A device that signed something wrong. */
export interface Liar {
  id: string;
  /** The first position at which it did that. The others may have noticed later. */
  position: number;
  /** What the contract needs to make it show its work there. */
  claim: Uint8Array;
}

/** Brings a slice everything that it is missing. */
export type Load = (slice: Slice, model: Uint8Array, options: Loading) => Promise<void>;

export class Judge {
  readonly #suspects: readonly Suspect[];
  readonly #slice: Slice;
  readonly liars: Liar[];

  /** `slice` has done the work that all of them should have done. */
  constructor(engine: Engine, { model, suspects }: Pick<Matter, "model" | "suspects">, slice: Slice) {
    this.#suspects = suspects;
    this.#slice = slice;
    this.liars = suspects.flatMap(({ id, key, statement, works }) => {
      const right = slice.works(0, key);
      const position = works.findIndex((work, t) => {
        const own = right.subarray(WORK * t, WORK * t + 96);
        return own.length > 0 && !sameBytes(work, engine.digest(own));
      });
      if (position < 0) return [];
      const start = slice.claim(position, claimBytes(statement, works.slice(position)));
      return { id, position, claim: join(start, model) };
    });
  }

  static async open(engine: Engine, matter: Matter, load: Load): Promise<Judge> {
    const slice = engine.open(matter.model, matter.lo, matter.hi);
    await load(slice, matter.model, {});
    for (const { from, input, asked } of matter.messages) slice.run(from, input, asked);
    return new Judge(engine, matter, slice);
  }

  /** Which row a liar has to show, once it has shown its lists. Null if the lists alone prove it wrong. */
  missing(id: string, lists: Uint8Array): { layer: number; place: number } | null {
    const found = this.#slice.difference(this.#positionOf(id), lists);
    return "layer" in found ? { layer: found.layer, place: found.place } : null;
  }

  /** Builds the case against a liar from what it has shown. */
  prove(id: string, lists: Uint8Array, row?: Uint8Array): { verdict: Verdict; evidence: Uint8Array; row: Uint8Array | null } {
    const position = this.#positionOf(id);
    const { statement, works } = this.#suspects.find((suspect) => suspect.id === id)!;
    const against = accusation(statement, works.slice(position), lists, row);
    const { verdict, evidence } = judged(this.#slice.accuse(position, against));
    const entry = this.missing(id, lists);
    return { verdict, evidence, row: entry && this.#slice.shown(position, entry.layer, entry.place) };
  }

  #positionOf(id: string): number {
    return this.liars.find((liar) => liar.id === id)!.position;
  }
}
