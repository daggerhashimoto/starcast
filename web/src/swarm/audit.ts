/**
 * Does the work behind an answer to a contract again. Everybody can: the question, the words and what the
 * devices signed are on the ledger. So a wrong answer falls as soon as one honest page looks at it, and a
 * device that was right can be defended by anybody.
 */
import type { Chain } from "./chain/chain.ts";
import { type Engine, type Session, type Slice, type Statement, bytesOf, join, sameBytes } from "./engine.ts";
import { Judge, type Load } from "./judge.ts";
import type { Input } from "./member.ts";
import { cut, hex, u32s } from "./protocol.ts";

/** An answer as the contract keeps it until nobody can take it back. */
export interface Posted {
  /** The model's config and roots. */
  model: Uint8Array;
  session: Session;
  prompt: readonly number[];
  words: readonly number[];
  /** From the first layer to the last. */
  parts: readonly PostedPart[];
}

/** What one device signed: its layers at every position. */
export interface PostedPart extends Pick<Statement, "until" | "device" | "signature"> {
  lo: number;
  hi: number;
  /** The work hash of every position. */
  works: Uint8Array[];
}

/**
 * Reads what it takes to do the work behind an answer again. `model` is the config and the roots of the model
 * that was asked. Null if there is no answer, or if nobody can take it back any more.
 */
export async function readPosted(chain: Chain, question: bigint, model: Uint8Array): Promise<Posted | null> {
  const [asked, answer] = await Promise.all([chain.question(question), chain.answerTo(question)]);
  if (!asked || !answer || answer.paid) return null;
  const signed = await Promise.all(answer.shares.map((_, part) => chain.signed(question, part)));
  const parts = signed.filter((bytes) => bytes !== null).map(partFrom);
  if (parts.length < answer.shares.length) return null;
  const session = { network: chain.networkId, contract: chain.contractId, id: question };
  return { model, session, prompt: asked.prompt, words: answer.tokens, parts };
}

/** What the contract keeps of a part of an answer. It has the form of an accusation about the first position. */
function partFrom(bytes: Uint8Array): PostedPart {
  const [, numbers, device, signature, , works] = cut(bytes, 8, 16, 32, 64, 36, null);
  const [lo, hi, , until] = u32s(numbers);
  return { lo, hi, until, device, signature, works: hashesIn(works) };
}

const hashesIn = (bytes: Uint8Array) =>
  Array.from({ length: bytes.length / 32 }, (_, i) => bytes.slice(32 * i, 32 * i + 32));

/** Positions that a slice works out at once. */
const TOGETHER = 16;

/** Finds the first device that was wrong. What comes after it may only be wrong because of that. Null if all is right. */
export async function audit(engine: Engine, posted: Posted, load: Load): Promise<Judge | null> {
  const { model, session, prompt, words } = posted;
  const t = prompt.length + words.length - 2;
  for await (const { part, slice } of retrace(engine, posted, load)) {
    const { until, device, signature, works } = part;
    const suspect = { id: hex(device), key: device, statement: { session, t, until, device, signature }, works };
    const judge = new Judge(engine, { model, suspects: [suspect] }, slice);
    if (judge.liars.length > 0) return judge;
    slice.close();
  }
  return null;
}

/** Shows the work of a device in a dispute, if that was right. */
export class Witness {
  readonly #engine: Engine;
  readonly #slice: Slice;

  private constructor(engine: Engine, slice: Slice) {
    this.#engine = engine;
    this.#slice = slice;
  }

  static async open(engine: Engine, posted: Posted, lo: number, load: Load): Promise<Witness> {
    for await (const { part, slice } of retrace(engine, posted, load)) {
      if (part.lo === lo) return new Witness(engine, slice);
      slice.close();
    }
    throw new Error("The answer has no such part.");
  }

  /** `work` is the work hash that the device signed. Null if it should have signed another one. */
  show(
    { device, position, work }: { device: Uint8Array; position: number; work: Uint8Array },
    entry?: { layer: number; place: number },
  ): Uint8Array | null {
    const own = this.#slice.works(position, device).subarray(0, 96);
    if (!sameBytes(this.#engine.digest(own), work)) return null;
    return entry ? this.#slice.shown(position, entry.layer, entry.place) : this.#slice.opening(position);
  }
}

/** Does what each device should have done, one after the other. Whoever gets a slice has to close it. */
async function* retrace(
  engine: Engine,
  { model, prompt, words, parts }: Posted,
  load: Load,
): AsyncGenerator<{ part: PostedPart; slice: Slice }> {
  const text = [...prompt, ...words.slice(0, -1)];
  let input: Input = Uint32Array.from(text);
  for (const part of parts) {
    const slice = engine.open(model, part.lo, part.hi);
    await load(slice, model, {});
    const width = input.length / text.length;
    const passed: Int32Array[] = [];
    for (let from = 0; from < text.length; from += TOGETHER) {
      const rows = input.slice(width * from, width * (from + TOGETHER));
      passed.push(slice.run(from, rows, prompt.length - 1));
    }
    yield { part, slice };
    input = new Int32Array(join(...passed.map(bytesOf)).buffer);
  }
}
