/**
 * Shows the numbers behind signed work. What a device keeps of its work is nearly all that it takes: then one
 * position through one layer brings back any number. If something does not fit, all of the work is done again.
 */
import type { Card, Place } from "./device.ts";
import { MISSING, Refused, type Slice, openingIn, sameBytes } from "./engine.ts";
import { LAST_NORM, LAYERS, TURNS, WORDS_IN, WORDS_OUT, sectionsFor } from "./parts.ts";
import { type Signed, type Trail, firstGap, standing } from "./trail.ts";
import { breathe } from "./turns.ts";

/** So many positions are taken over at once. */
const TOGETHER = 32;

/** What somebody can want to know about a position. The last two want a case about it, for the contract. */
export type Question =
  | { type: "open"; position: number }
  | { type: "show"; position: number; layer: number; place: number }
  | { type: "accuse"; position: number; body: Uint8Array }
  | { type: "confirm"; position: number; layer: number; place: number; index: number; body: Uint8Array };

/** What the job adds whose work is in question, if it is not over. */
export interface Help {
  /** The graphics card that did the work, and still has it. It knows the rows between the layers. */
  card?: Card | null;
  /** Ends when nobody needs the answer any more. */
  signal?: AbortSignal;
}

/** A slice that has some work once more, and maybe no part of the model. */
interface Again {
  slice: Slice;
  /** The messages that it has. */
  log: Signed[];
  /** How many of the trail's lies it was told. */
  lies: number;
  /** When somebody asked about it the last time. */
  used: number;
}

export class Explainer {
  readonly #place: Pick<Place, "engine" | "key" | "load">;
  /** One for each trail that somebody asks about, or many questions would fill the memory. */
  readonly #slices = new Map<Trail, Again>();

  constructor(place: Pick<Place, "engine" | "key" | "load">) {
    this.#place = place;
  }

  /**
   * Answers a question about work that was signed on this `way`. Without a graphics card that still has the
   * work, it also takes all layers before the one in question.
   */
  async answer(trail: Trail, way: Signed[], question: Question, help: Help = {}): Promise<Uint8Array> {
    const slice = await this.#again(trail, way, question.position, help.signal);
    const known = tell(slice, question);
    if (known) return known;
    await this.#equip(slice, trail.model, question, help);
    const found = tell(slice, question);
    if (found) return found;
    console.warn("What is left of some work does not fit together, so all of it is done again.");
    for (const message of way) message.kept = null;
    this.#close(trail);
    return ask(await this.#again(trail, way, question.position, help.signal), question);
  }

  /**
   * A slice with all work of a trail and all parts of the model, to go on with. It belongs to the caller. Fails
   * if `signal` ends before that.
   */
  async whole(trail: Trail, signal: AbortSignal): Promise<Slice> {
    const slice = await this.#again(trail, standing(trail.log), Infinity, signal);
    await this.#place.load(slice, trail.model, { signal });
    const { lies } = this.#slices.get(trail)!;
    for (const cheat of trail.lies.slice(lies)) slice.cheat(cheat);
    this.#slices.delete(trail);
    return slice;
  }

  /** Whether there are slices that nobody has asked about for so many ms. */
  hasOld(ms: number): boolean {
    return this.#old(ms).length > 0;
  }

  /** Lets go of them. */
  forget(ms: number): void {
    for (const trail of this.#old(ms)) this.#close(trail);
  }

  #old(ms: number): Trail[] {
    const now = performance.now();
    return [...this.#slices].filter(([, { used }]) => now - used >= ms).map(([trail]) => trail);
  }

  /** Has a slice take over signed work up to a position, or do it again if nothing is left of it. */
  async #again(trail: Trail, way: Signed[], position: number, signal?: AbortSignal): Promise<Slice> {
    const again = this.#sliceFor(trail, way, position);
    const { slice, log } = again;
    const first = firstGap(way, log, position);
    if (first >= 0) log.length = first;
    for (const message of way.slice(log.length)) {
      while (again.lies < message.lies) slice.cheat(trail.lies[again.lies++]);
      if (!(await this.#recalls(slice, message))) {
        await this.#place.load(slice, trail.model, { signal });
        slice.run(message.from, message.input, message.asked);
      }
      log.push(message);
      await breathe();
      signal?.throwIfAborted();
    }
    again.used = performance.now();
    return slice;
  }

  #sliceFor(trail: Trail, way: Signed[], position: number): Again {
    const known = this.#slices.get(trail);
    if (known) {
      const gap = way[firstGap(way, known.log, position)];
      // A slice cannot forget a lie. Work from before that needs a new one.
      if (!known.slice.isLost && (!gap || gap.lies >= known.lies)) return known;
      this.#close(trail);
    }
    const slice = this.#place.engine.open(trail.model, trail.lo, trail.hi);
    const again = { slice, log: [], lies: 0, used: performance.now() };
    this.#slices.set(trail, again);
    return again;
  }

  /** Whether a slice could take over what is left of some work, and has exactly what was signed now. */
  async #recalls(slice: Slice, { from, input, kept, works }: Signed): Promise<boolean> {
    if (!kept) return false;
    const width = input.length / kept.length;
    try {
      for (let at = 0; at < kept.length; at += TOGETHER) {
        const some = kept.slice(at, at + TOGETHER);
        slice.recall(from + at, input.subarray(at * width, (at + some.length) * width), some);
        await breathe();
      }
      if (sameBytes(slice.works(from, this.#place.key), works)) return true;
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
    }
    console.warn("What is left of some work is not what was signed, so it is done again.");
    return false;
  }

  /** Brings a slice what it is missing to answer a question. */
  async #equip(slice: Slice, model: Uint8Array, question: Question, { card, signal }: Help): Promise<void> {
    const { layer, sections } = needs(slice, question);
    const isKnown = card && (await startsAt(slice, question.position, layer, card));
    const before = isKnown ? [] : sectionsFor(model, slice.lo, layer);
    await this.#place.load(slice, model, { sections: [...before, ...sections], signal });
  }

  #close(trail: Trail): void {
    this.#slices.get(trail)?.slice.close();
    this.#slices.delete(trail);
  }
}

/** Answers a question about a position that a slice has. Null if it needs more of the model for that. */
function tell(slice: Slice, question: Question): Uint8Array | null {
  try {
    return ask(slice, question);
  } catch (error) {
    if (error instanceof Refused && error.code === MISSING) return null;
    throw error;
  }
}

/** Has a slice answer a question. */
export function ask(slice: Slice, question: Question): Uint8Array {
  const { position } = question;
  switch (question.type) {
    case "open":
      return slice.opening(position);
    case "show":
      return slice.shown(position, question.layer, question.place);
    case "accuse":
      return slice.accuse(position, question.body);
    case "confirm":
      return slice.askAbout(position, question.layer, question.place, question.index, question.body);
  }
}

/** The layer that a question is about, and the parts of the model that it takes once the row that enters it is known. */
function needs(slice: Slice, question: Question): { layer: number; sections: number[] } {
  const inside = (layer: number) => ({ layer, sections: [TURNS, LAYERS + layer] });
  if (question.type === "show" || question.type === "confirm") return inside(question.layer);
  if (question.type === "accuse") {
    const found = slice.difference(question.position, openingIn(question.body));
    if (found.kind === "entry") return inside(found.layer);
    if (found.kind === "word") return { layer: slice.lo, sections: [WORDS_IN] };
    if (found.kind === "next") return { layer: slice.hi, sections: [LAST_NORM, WORDS_OUT] };
  }
  return { layer: slice.lo, sections: [] };
}

/** Has a slice start at a layer, with the row that a graphics card knows. False if that does not work. */
async function startsAt(slice: Slice, position: number, layer: number, card: Card): Promise<boolean> {
  try {
    slice.startAt(position, layer, await card.state(position, layer));
    return true;
  } catch (error) {
    console.warn("The processor works out what enters this layer:", error);
    return false;
  }
}
