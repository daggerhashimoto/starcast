/**
 * Runs some layers of a whole-number model on a graphics card, by the rules of docs/SWARM.md.
 *
 * Every number is a whole number from start to end, so the result is the same to the last bit on
 * every device. All numbers stay on the graphics card from the first layer to the last, and it also
 * works out their hashes. Only those, and the rows for the next device or the next tokens, come back.
 */

import { type Kept, bytesOf, join } from "../engine.ts";
import { blockOf, fitting, runOf, type Layout } from "./layout.ts";
import { Holdings, load, missingFor, type Manifest, type Ready, type Source } from "./load.ts";
import type { Call, Own, Program, Step } from "./program.ts";
import { links } from "./sha256.ts";
import { GpuLost, guarded } from "./shared.ts";

export { GpuLost, type Manifest };

export interface Work {
  /**
   * The rows to pass on, `d` numbers per position. From the slice with the last layer: the next
   * token after every position from `asked` on.
   */
  rows: Int32Array;
  /** `in`, `out`, body and sum of every position, `WORK` bytes each. They are ready a moment later. */
  works: Promise<Uint8Array>;
  /**
   * What is left of every position, ready with the works. It is in normal memory, so it can still be had when
   * the graphics card is lost. With it the processor goes on without doing the work again.
   */
  kept: Promise<Kept[]>;
}

/** What comes back of a batch with its hashes. */
interface Done {
  works: Uint8Array;
  kept: Kept[];
}

/** Numbers of 4 bytes that follow each other in a buffer. */
type Stretch = [from: GPUBuffer, at: number, count: number];

/**
 * After how many steps the work so far is handed over. The first portion is small, so that the
 * graphics card starts early. Many positions at once take long, so there the portions stay small,
 * about a layer each: the page wants to be drawn in between.
 */
const cutsOf = (steps: number, count: number) =>
  (count > 4 ? Array.from({ length: steps / 8 }, (_, k) => 4 + 8 * k) : [4, 40]).filter((n) => n + 4 <= steps);

/**
 * WebKit gives up on the graphics card when work is not done three seconds after it was handed over,
 * even if it only had to wait for other work. So few batches are under way at once, and on a slow
 * graphics card they get smaller, so that each one is done after about this many milliseconds.
 */
const PATIENCE = 500;

const ignore = () => undefined;

export class GpuSlice {
  readonly #device: GPUDevice;
  readonly #held: Holdings;
  readonly #layout: Layout;
  readonly #lo: number;
  readonly #isFirst: boolean;
  readonly #isLast: boolean;
  readonly #own: Own;
  readonly #program: Program;
  readonly #key: Uint32Array;

  /** What went into every position so far, and the bytes behind its work hash, once its hashes are back. */
  readonly #inputs: (Uint32Array | Int32Array)[] = [];
  readonly #openings: Uint8Array[] = [];
  /** The first position that was not run yet. */
  #end = 0;
  /** The chains to go on from after going back. They are sent with the next run. */
  #chains: Int32Array = new Int32Array();
  /** How often work was handed over, and what the receipt says once all of it is done. */
  #runs = 0;
  #due = 0;

  #turn: Promise<unknown> = Promise.resolve();
  /** The hashes of the last batch. They come after those of the batches before it. */
  #last: Promise<unknown> = Promise.resolve();
  /** How long the last batch took, in milliseconds for each position. A cautious guess at first. */
  #pace = PATIENCE / 8;
  /** Why this slice has ended, and whom to tell when it does. */
  #over: Error | null = null;
  readonly #waiting = new Set<(why: Error) => void>();
  readonly #unwatch: () => void;
  /** Buffers that bring results back. Each one has room for the largest of them. */
  readonly #spare: GPUBuffer[] = [];

  private constructor(device: GPUDevice, held: Holdings, ready: Ready, lo: number, key: Uint8Array) {
    const { layout, isFirst, isLast, own, program } = ready;
    this.#device = device;
    this.#held = held;
    this.#layout = layout;
    this.#lo = lo;
    this.#isFirst = isFirst;
    this.#isLast = isLast;
    this.#own = own;
    this.#program = program;
    this.#key = new Uint32Array(new Uint8Array(key).buffer);
    this.#unwatch = held.shared.watch((lost) => this.#stop(lost));
  }

  /**
   * Loads layers `lo` to `hi - 1`. Slices of the same model on the same device share their
   * sections, so `section` is only asked for the bytes of those that are `missing`. `key` is the
   * public key that signs the work.
   */
  static async create(
    device: GPUDevice,
    manifest: Manifest,
    lo: number,
    hi: number,
    section: Source,
    key: Uint8Array,
  ): Promise<GpuSlice> {
    if (key.length !== 32) throw new Error("The key of a device has 32 bytes.");
    const held = new Holdings(device);
    try {
      const slice = new GpuSlice(device, held, await load(held, device, manifest, [lo, hi], section), lo, key);
      if (slice.#over) throw slice.#over;
      return slice;
    } catch (error) {
      held.free();
      throw held.shared.lost ?? error;
    }
  }

  /** The sections that `create` would ask for right now. */
  static missing(device: GPUDevice, manifest: Manifest, lo: number, hi: number): number[] {
    return missingFor(device, manifest, lo, hi);
  }

  /**
   * Runs positions `from`, `from + 1`, ... on tokens for the slice that starts at layer 0, and on
   * rows otherwise. Everything from `from` on that was there before is forgotten.
   *
   * What comes back is right. If the graphics card is lost or drops some work, the runs under way
   * and all later ones fail with `GpuLost`, and nothing of them may be signed. The slice is of no
   * use then: close it, and start again from the inputs.
   */
  async run(from: number, input: Uint32Array | Int32Array, asked = 0): Promise<Work> {
    const own = input.slice(); // the caller may need the memory again before it is this run's turn
    const started = this.#turn.then(() => this.#start(from, own, asked));
    this.#turn = started.catch(ignore);
    const { rows, works, kept } = await started;
    for (const later of [works, kept]) later.catch(ignore); // whoever waits for the hashes will see the error
    return { rows: await rows, works, kept };
  }

  /** `in`, `out`, base and the layer lists of a position whose hashes are done: what is behind its work hash. */
  opening(position: number): Uint8Array {
    if (!this.#openings[position]) throw new Error(`Position ${position} has no hashes yet.`);
    return this.#openings[position].slice();
  }

  /** The layer lists of a position whose hashes are done, 32 bytes for each entry of each layer. */
  lists(position: number): Uint8Array {
    return this.opening(position).slice(96);
  }

  /**
   * The row that enters a layer at a position whose hashes are done, or the one that leaves the slice if
   * `layer` is its end. The same input goes through the layers once more, which changes nothing.
   */
  async state(position: number, layer: number): Promise<Int32Array> {
    const slot = layer - this.#lo;
    if (!(slot >= 0 && slot <= this.#layout.layers)) throw new Error(`Layer ${layer} is not in this slice.`);
    const started = this.#turn.then(async () => {
      if (this.#over) throw this.#over;
      const input = this.#inputs[position];
      if (!input) throw new Error(`Position ${position} has no hashes yet.`);
      await this.#enterCard();
      const row = this.#through(position, input, 1, 1, [this.#rowOf(slot, 0)]);
      row.catch(ignore).then(() => this.#held.shared.leave());
      return { row };
    });
    this.#turn = started.catch(ignore);
    return (await started).row;
  }

  /** Frees all memory at once, except for sections that another slice still uses. Runs under way fail. */
  close(): void {
    this.#stop(new Error("This slice is closed."));
    this.#unwatch();
    this.#held.free();
    this.#spare.length = 0;
    this.#inputs.length = 0;
    this.#openings.length = 0;
  }

  /** Nothing runs any more from now on. */
  #stop(why: Error): void {
    this.#over ??= why;
    for (const tell of this.#waiting) tell(this.#over);
  }

  /** What some work brings, unless this slice ends before that. Work that fails ends the slice. */
  #need<T>(work: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.#waiting.add(reject);
      guarded(this.#device, work)
        .then(resolve, (error: Error) => this.#stop(new GpuLost(error.message)))
        .finally(() => this.#waiting.delete(reject));
    });
  }

  async #start(from: number, input: Uint32Array | Int32Array, asked: number) {
    const { d, positions, vocab } = this.#layout.shape;
    const width = this.#isFirst ? 1 : d;
    const count = input.length / width;
    if (this.#over) throw this.#over;
    if (!Number.isInteger(count) || count === 0) throw new Error("The input has the wrong length.");
    if (!Number.isInteger(from) || from < 0 || from > this.#end) throw new Error(`Position ${this.#end} is missing.`);
    if (from + count > positions) throw new Error("The conversation is too long for this model.");
    const isToken = (token: number) => token >= 0 && token < vocab;
    if (this.#isFirst && !input.every(isToken)) throw new Error("The model has no such token.");
    if (from < this.#end) await this.#goBack(from);

    const parts: { rows: Promise<Int32Array>; done: Promise<Done> }[] = [];
    for (let done = 0; done < count; ) {
      await this.#enterCard();
      const most = 4 * Math.ceil(PATIENCE / this.#pace / 4); // in whole fours, see `fitting`
      const now = fitting(this.#layout, from + done, Math.min(count - done, most));
      parts.push(this.#hand(from + done, input.subarray(done * width, (done + now) * width), now, asked));
      done += now;
      this.#end = from + done;
    }
    const all = Promise.all(parts.map(({ done }) => done));
    return {
      rows: Promise.all(parts.map(({ rows }) => rows)).then((some) => new Int32Array(join(...some.map(bytesOf)).buffer)),
      works: all.then((some) => join(...some.map(({ works }) => works))),
      kept: all.then((some) => some.flatMap(({ kept }) => kept)),
    };
  }

  /** Waits until the graphics card has room for one more batch. */
  async #enterCard(): Promise<void> {
    const { shared } = this.#held;
    await shared.enter();
    if (!this.#over) return;
    shared.leave();
    throw this.#over;
  }

  /** Forgets everything from `from` on. The chains go on from the position before it. */
  async #goBack(from: number): Promise<void> {
    await this.#last;
    if (this.#over) throw this.#over;
    const { shape, layers } = this.#layout;
    const chains = new Uint8Array(32 * layers * links(shape));
    for (let layer = 0; from > 0 && layer < layers; layer++) {
      const at = 96 + 32 * layer * shape.entries;
      chains.set(this.#openings[from - 1].subarray(at, at + 32 * links(shape)), 32 * layer * links(shape));
    }
    this.#chains = new Int32Array(chains.buffer);
    this.#inputs.length = from;
    this.#openings.length = from;
    this.#end = from;
  }

  /** Hands one batch to the graphics card: first the layers, then the hashes. */
  #hand(from: number, input: Uint32Array | Int32Array, count: number, asked: number) {
    const { hashing, caches } = this.#program;
    const { results, result, shape } = this.#layout;
    const first = this.#isLast ? Math.min(Math.max(asked - from, 0), count) : count;
    const start = performance.now();

    // Some browsers let a result wait for everything that was handed over before somebody asked for
    // it, so the rows have to be asked for before the hashes are handed over.
    const rows = this.#through(from, input, count, first, this.#leaving(count, first));
    const hashes = this.#need(() => {
      const encoder = this.#device.createCommandEncoder();
      this.#compute(encoder, hashing.map((call) => [call, count]));
      const memory = caches.map((cache): Stretch => [cache, from * shape.grouped, count * shape.grouped]);
      return this.#fetch(encoder, [[this.#own.data, results, count * result], ...memory]);
    });
    const done = Promise.all([rows, hashes, this.#last]).then(([next, found]) => {
      this.#pace = (performance.now() - start) / count;
      return this.#collect(from, input, first, next, found);
    });
    done.catch(ignore).then(() => this.#held.shared.leave());
    rows.catch(ignore); // whoever waits for them will see the error
    this.#last = done;
    return { rows, done };
  }

  /**
   * Hands the layers for one batch to the graphics card, and brings some numbers back. The positions from
   * `first` on, counted from the start of the batch, also get their next token.
   */
  #through(from: number, input: Uint32Array | Int32Array, count: number, first: number, wanted: Stretch[]) {
    const { layers, reading } = this.#program;
    const form = (steps: Step[], n: number) => steps.map((step): [Call, number] => [n === 1 ? step.one : step.many, n]);
    const work = [...form(layers, count), ...(first < count ? form(reading, count - first) : [])];
    this.#runs++;
    const run = runOf(this.#layout, this.#key, this.#runs, from, count, first);
    return this.#need(() => {
      let encoder = this.#device.createCommandEncoder();
      this.#enter(encoder, run, input, count);
      let done = 0;
      for (const until of cutsOf(work.length, count)) {
        this.#compute(encoder, work.slice(done, until));
        this.#device.queue.submit([encoder.finish()]);
        encoder = this.#device.createCommandEncoder();
        done = until;
      }
      this.#compute(encoder, work.slice(done));
      return this.#fetch(encoder, wanted);
    }).then((bytes) => new Int32Array(bytes));
  }

  /**
   * Brings everything that a run needs to the graphics card in one piece, and from there to its
   * places. So either all of it arrives, or the receipt will be wrong.
   */
  #enter(encoder: GPUCommandEncoder, run: number[], input: Uint32Array | Int32Array, count: number): void {
    const { shape, tokens } = this.#layout;
    const { size, xo } = blockOf(shape);
    const { data, mail } = this.#own;
    const letters: [numbers: ArrayLike<number>, to: GPUBuffer, at: number][] = [
      [run, this.#own.run, 0],
      [this.#chains, this.#own.chains, 0],
    ];
    this.#chains = new Int32Array();
    if (this.#isFirst) letters.push([input, data, tokens]);
    for (let i = 0; i < count && !this.#isFirst; i++) {
      letters.push([input.subarray(i * shape.d, (i + 1) * shape.d), data, i * size + xo]);
    }

    const all = new Int32Array(letters.reduce((sum, [numbers]) => sum + numbers.length, 0));
    let from = 0;
    for (const [numbers, to, at] of letters) {
      if (numbers.length === 0) continue;
      all.set(numbers, from);
      encoder.copyBufferToBuffer(mail, 4 * from, to, 4 * at, 4 * numbers.length);
      from += numbers.length;
    }
    this.#device.queue.writeBuffer(mail, 0, all);
  }

  /** A pass over some work. The receipt goes last. */
  #compute(encoder: GPUCommandEncoder, work: [Call, number][]): void {
    const pass = encoder.beginComputePass();
    for (const [{ shader, buffers, size }, count] of [...work, [this.#program.receipt, 1] as const]) {
      pass.setPipeline(shader);
      pass.setBindGroup(0, buffers);
      pass.dispatchWorkgroups(...size(count));
    }
    pass.end();
    this.#due = (this.#due + this.#runs) >>> 0;
  }

  /** Where the numbers are that the next device or the person asking waits for. */
  #leaving(count: number, first: number): Stretch[] {
    if (this.#isLast) return [[this.#own.next, first, count - first]];
    return Array.from({ length: count }, (_, i) => this.#rowOf(this.#layout.layers, i));
  }

  /** Where the row is that leaves a layer. Slot 0 stands for what enters the slice. */
  #rowOf(slot: number, i: number): Stretch {
    const { shape, batch } = this.#layout;
    const { size, xo } = blockOf(shape);
    return [this.#own.data, (slot * batch + i) * size + xo, shape.d];
  }

  /** Hands over all that `encoder` holds, and brings back some numbers. */
  async #fetch(encoder: GPUCommandEncoder, wanted: Stretch[]): Promise<ArrayBuffer> {
    const { shape, layers, batch, receipt, result } = this.#layout;
    const { MAP_READ, COPY_DST } = GPUBufferUsage;
    const room = 4 + 4 * batch * Math.max(shape.d, result + layers * shape.grouped);
    const to = this.#spare.pop() ?? this.#held.buffers.empty(room, MAP_READ | COPY_DST);
    let size = 4;
    for (const [from, at, count] of wanted) {
      if (count > 0) encoder.copyBufferToBuffer(from, 4 * at, to, size, 4 * count);
      size += 4 * count;
    }
    // The receipt goes to the front. It has to be the one that is due after everything so far.
    encoder.copyBufferToBuffer(this.#own.data, 4 * receipt, to, 0, 4);
    const due = this.#due;
    this.#device.queue.submit([encoder.finish()]);
    await to.mapAsync(GPUMapMode.READ, 0, size);
    const found = to.getMappedRange(0, size).slice(0);
    to.unmap();
    this.#spare.push(to);
    if (new Uint32Array(found)[0] !== due) throw new Error("It left out some work.");
    return found.slice(4);
  }

  /** Puts `in`, `out`, body and sum of every position together, and what is behind them. */
  #collect(
    from: number,
    input: Uint32Array | Int32Array,
    first: number,
    next: Int32Array,
    found: ArrayBuffer,
  ): Done {
    const { shape, layers, result, lists } = this.#layout;
    const width = this.#isFirst ? 1 : shape.d;
    const count = input.length / width;
    const memory = new Uint8Array(found, 4 * count * result);
    const row = 4 * shape.grouped;
    const [works, kept]: [Uint8Array[], Kept[]] = [[], []];
    for (let i = 0; i < count; i++) {
      const all = new Uint8Array(found, 4 * i * result, 4 * result);
      const [token, base] = [all.subarray(0, 32), all.subarray(32, 64)];
      const bodyAndSum = all.subarray(4 * lists - 64, 4 * lists);
      const into = this.#isFirst ? token : base;
      let out = all.subarray(4 * result - 32); // the last entry of the last list is XO
      if (this.#isLast) {
        out = new Uint8Array(32);
        if (i >= first) {
          out[0] = 1;
          new DataView(out.buffer).setUint32(28, next[i - first], true);
        }
      }
      works.push(into, out, bodyAndSum);
      const opening = join(into, out, base, all.subarray(4 * lists));
      const rows = Array.from({ length: layers }, (_, layer) => (layer * count + i) * row);
      kept.push({ opening, memory: join(...rows.map((at) => memory.subarray(at, at + row))) });
      this.#inputs[from + i] = input.subarray(i * width, (i + 1) * width);
      this.#openings[from + i] = opening;
    }
    return { works: join(...works), kept };
  }
}
