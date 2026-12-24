/** An answer in the pieces in which it came, one for every token. */
import type { Decoder, Tokenizer } from "./models/tokenizer.ts";

/** An answer that says again what it just said has gone in circles after a whole round, and this many tokens. */
const AGAIN = 24;

export class Text {
  pieces: string[] = [];
  readonly #tokenizer: Tokenizer;
  /** Tokens that only end the answer. */
  readonly #stops: ReadonlySet<number>;
  #decoder: Decoder;

  constructor(tokenizer: Tokenizer, stops: ReadonlySet<number>) {
    this.#tokenizer = tokenizer;
    this.#stops = stops;
    this.#decoder = tokenizer.decoder();
  }

  /** Takes the whole answer so far. Its first `same` tokens are the same as last time. */
  write(tokens: readonly number[], same: number): void {
    if (same < this.pieces.length) {
      // A character can be spread over several tokens, so the decoder has to read all of them again.
      this.#decoder = this.#tokenizer.decoder();
      this.pieces = tokens.slice(0, same).map((token) => this.#decoder.push(token));
    }
    for (const token of tokens.slice(this.pieces.length)) {
      if (!this.#stops.has(token)) this.pieces.push(this.#decoder.push(token));
    }
  }

  /**
   * How many tokens are enough, once there are `most` of them or the answer goes in circles, as those of
   * small models often do. It ends with a whole sentence, if there is one.
   */
  enough(most: number): number | undefined {
    const { pieces } = this;
    const circle = circleIn(pieces);
    if (!circle && pieces.length < most) return undefined;
    const { start, round } = circle ?? { start: most, round: 1 };
    // The sentence in which the circle closes is still a new one.
    for (let count = start; count < start + round; count++) if (isWhole(pieces, count)) return count;
    for (let count = start - 1; count > 0; count--) if (isWhole(pieces, count)) return count;
    return start;
  }

  /** Whether a sentence ends here. */
  get isWhole(): boolean {
    return this.pieces.length > 0 && isWhole(this.pieces, this.pieces.length);
  }

  /** There is no more to come. */
  end(): void {
    const rest = this.#decoder.end();
    if (rest) this.pieces.push(rest);
  }

  toString(): string {
    return this.pieces.join("");
  }
}

/** The rounds in which the pieces only say again what they just said, up to the end. */
function circleIn(pieces: readonly string[]): { start: number; round: number } | undefined {
  const count = pieces.length;
  for (let round = 1; round < count; round++) {
    let again = 0;
    while (again < count - round && pieces[count - 1 - again] === pieces[count - 1 - again - round]) again++;
    if (again >= Math.max(AGAIN, round)) return { start: count - again, round };
  }
  return undefined;
}

/** What only starts something: a heading, the number of an item, a line that ends with a colon. */
const START = /(^|\n)(#[^\n]*|\s*\d+\.|[^\n]*[:：][^\p{L}\p{N}\n]*)$/u;

/** Whether a sentence or a line ends after `count` pieces. */
function isWhole(pieces: readonly string[], count: number): boolean {
  const text = pieces.slice(0, count).join("");
  const next = pieces[count] ?? " ";
  if (pieces[count - 1].trim() === "" || START.test(text)) return false;
  const isSentence = /[.!?…][^\p{L}\p{N}\s]*$/u.test(text) && /^\s/.test(next);
  return isSentence || /[。！？]$|\n\s*$/.test(text) || /^ *\n/.test(next);
}
