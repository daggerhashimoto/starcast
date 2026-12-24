/**
 * Brings a model into the browser: from the browser's own cache, from a mirror that has it converted,
 * or from its maker, whose numbers are converted here.
 *
 * No place is trusted. Everything is known by its hash, and when what arrives is refused, the next
 * place is asked.
 */
import { type Engine, Refused, type Slice, join } from "../engine.ts";
import { Copy, Turn, cacheKey, cached, openCache, store } from "./cache.ts";
import { type KnownModel, type PublishedFile, configBytes, partsOf, sectionBytes } from "./catalog.ts";
import { Conversion, type Kind } from "./convert.ts";
import { Missing, Unreachable, download, either } from "./download.ts";

export { CACHE } from "./cache.ts";
export { Missing, Unreachable } from "./download.ts";

/** Mirrors hold a section in files `<section>-<n>.bin` of this size. The last one is shorter. */
export const CHUNK = 20_000_000;
/** Rows are converted in blocks of up to this many bytes. */
const BLOCK = 1 << 20;
/** The maker is asked for the parts of a section side by side, but not for less than this many bytes. */
const STRETCH = 2 * BLOCK;
const LANES = 6;
/** A place is given up when nothing has come from it for this long, in milliseconds. */
const PATIENCE = 60_000;
/** If there is another place to ask, or if another worker has just lost its patience, ours is so much shorter. */
const HURRY = 12;
/** Bytes per millisecond. If a place brings less, the next one may do better, and is tried out. */
const SLOW = 1000;

/** How to reach the places that may have a model. */
export interface Network {
  signal?: AbortSignal;
  onprogress?: (progress: Progress) => void;
  /** Folders with converted models, each in a folder of its own. By default only the maker is asked. */
  mirrors?: readonly string[];
  /** Where the makers publish. */
  hub?: string;
  /** A place is given up when nothing has come from it for this long, in milliseconds. */
  patience?: number;
}

export interface Options extends Network {
  /** The engine of the slice. It converts what comes from the maker. */
  engine: Engine;
  /** Only these sections. Otherwise all that the slice is missing. */
  sections?: readonly number[];
}

export interface Progress {
  /** How much is there, and how much there will be, in bytes of the converted model. */
  loaded: number;
  total: number;
  /** What another worker of this browser fetches at the moment counts as cache. */
  from: Place["kind"];
  /** The connection broke, and there will be another try. */
  waiting: boolean;
}

/** Tells how many bytes are there, and whether the connection is broken. */
export type Report = (loaded: number, waiting?: boolean) => void;

export interface Place {
  kind: "cache" | "mirror" | "maker";
  /** Different for every place. */
  address: string;
  /** After a broken connection it goes on where it stopped, unless its patience is over. */
  read(report: Report, patience: number): AsyncGenerator<Uint8Array>;
  /** Whether it would bring everything in so many milliseconds. It fetches a little to find out. */
  manages?(ms: number, patience: number): Promise<boolean>;
}

/** Something that is known by its hash. */
interface Wanted {
  name: string;
  hash: string;
  bytes: number;
  /** Names the download that it is made from. */
  turn: string;
  /** Where it may be, apart from the cache, in the order in which to ask. */
  places: Place[];
}

/** Mirrors that do not have a model. They are not asked again if there is somebody else to ask. */
const without = new Set<string>();

/** Loads everything that a slice is missing. */
export async function load(slice: Slice, model: KnownModel, options: Options): Promise<void> {
  const sections = slice.missing().filter((section) => options.sections?.includes(section) ?? true);
  const total = sections.reduce((sum, section) => sum + sectionBytes(model, section), 0);
  const avoid = new Set<string>();
  let done = 0;
  for (const section of sections) {
    options.signal?.throwIfAborted();
    const wanted = wantSection(model, section, options);
    const onprogress = (p: Progress) => options.onprogress?.({ ...p, loaded: done + p.loaded, total });
    await deliver(wanted, { ...options, onprogress }, avoid, (pieces) => slice.add(section, pieces));
    done += wanted.bytes;
  }
}

/**
 * Brings one section to `take`, which throws `Refused` if it is not the right one. Then the next place is
 * asked, and `take` is called again. It may keep the pieces. Places in `avoid` are not asked, and those
 * that fail get into it, so all sections of a slice should share one.
 *
 * `take` runs inside `engine.oneByOne`, and the maker's numbers are converted in the engine's room. So it
 * must use neither, nor `Slice.add`, which needs both.
 */
export function bring<T>(
  model: KnownModel,
  section: number,
  options: Options,
  take: (pieces: AsyncGenerator<Uint8Array>) => Promise<T>,
  avoid = new Set<string>(),
): Promise<T> {
  const { engine } = options;
  const wanted = wantSection(model, section, options, (bytes) => engine.room(bytes));
  return engine.oneByOne(() => deliver(wanted, options, avoid, take).finally(() => engine.room(0)));
}

/** Loads a file of the maker, such as the tokenizer. */
export async function loadFile(model: KnownModel, file: PublishedFile, options: Network = {}): Promise<Uint8Array> {
  const name = file.path.slice(file.path.lastIndexOf("/") + 1);
  const place = (kind: Place["kind"], address: string): Place => ({
    kind,
    address,
    async *read(report, patience) {
      let at = 0;
      const wait = { patience, signal: options.signal, onwait: () => report(at, true) };
      const stream = download(address, at, file.bytes, file.bytes, wait);
      for await (const piece of stream) {
        report((at += piece.length));
        yield piece;
      }
    },
  });
  const version = file.sha256.slice(0, 8);
  const places = mirrorsOf(model, options).map((folder) => place("mirror", `${folder}${name}?${version}`));
  places.push(place("maker", makerUrl(file, options)));
  const wanted = { name: `${name} of ${model.name}`, hash: file.sha256, bytes: file.bytes, turn: file.sha256, places };
  return deliver(wanted, options, new Set(), async (pieces) => {
    const parts = [];
    for await (const piece of pieces) parts.push(piece);
    const bytes = join(...parts);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
    if (hex(hash) !== file.sha256) throw new Refused(-4);
    return bytes;
  });
}

/** `room` makes room in the engine, if nobody else has done it. */
function wantSection(model: KnownModel, section: number, options: Options, room?: (bytes: number) => void): Wanted {
  const places = mirrorsOf(model, options).map((folder) => mirror(model, section, folder, options));
  if (model.weights) places.push(maker(model, section, options, room));
  const [name, bytes] = [`part ${section} of ${model.name}`, sectionBytes(model, section)];
  const turn = model.roots[isTied(model, section) ? 0 : section];
  return { name, hash: model.roots[section], bytes, turn, places };
}

/** Some models have one table for the words that come in and for those that go out: sections 0 and 1. */
const isTied = (model: KnownModel, section: number) => section <= 1 && !!model.weights?.tied;

/** Hands what is wanted to `take`. If a place breaks off, or lies, all starts again with the next one. */
async function deliver<T>(
  wanted: Wanted,
  network: Network,
  avoid: Set<string>,
  take: (pieces: AsyncGenerator<Uint8Array>) => Promise<T>,
): Promise<T> {
  let problem: Error | null = null;
  for (;;) {
    const source = { address: "" };
    try {
      return await take(read(wanted, network, avoid, source));
    } catch (error) {
      network.signal?.throwIfAborted();
      if (error instanceof Missing && problem) throw problem;
      const isTheirs = [Refused, Unreachable, Missing].some((kind) => error instanceof kind);
      if (!isTheirs || !source.address) throw error;
      problem = error as Error;
      avoid.add(source.address);
      if (error instanceof Refused) await (await openCache())?.delete(cacheKey(wanted.hash));
    }
  }
}

/**
 * Reads everything from the first place that has what is wanted, and notes its address in `source`. What
 * comes from the network goes into the cache too, but stays only if all of it arrives. Places that do not
 * have it, or cannot be reached, are added to `avoid`.
 */
async function* read(
  { name, hash, bytes, turn: turnName, places }: Wanted,
  { signal, onprogress, patience = PATIENCE }: Network,
  avoid: Set<string>,
  source: { address: string },
): AsyncGenerator<Uint8Array> {
  const cache = await openCache();
  const own = cache && cached(cache, hash, bytes);
  const turn = own && new Turn(turnName, own, signal);
  let copy: Copy | null = null;
  let problem: unknown = new Missing(name);
  try {
    for (const place of own && turn ? [own, turn, ...places] : places) {
      const isLast = place === places.at(-1);
      if (avoid.has(place.address) || (without.has(place.address) && !isLast)) continue;
      const isRemote = place.kind !== "cache";
      let last = { loaded: -Infinity, waiting: false };
      const report: Report = (loaded, waiting = false) => {
        const isNews = loaded === bytes || loaded >= last.loaded + bytes / 100 || waiting !== last.waiting;
        if (!isNews) return;
        last = { loaded, waiting };
        onprogress?.({ loaded, total: bytes, from: place.kind, waiting });
        if (isRemote) turn?.tell(loaded, waiting);
      };
      const others = places.slice(places.indexOf(place) + 1);
      const next = others.find(({ address }) => !avoid.has(address) && !without.has(address));
      try {
        const isHopeful = isLast && !turn?.wasBroken;
        const pieces = place.read(report, isHopeful ? patience : patience / HURRY);
        for await (const piece of isRemote && next ? compared(pieces, bytes, place, next, patience) : pieces) {
          source.address = place.address;
          if (cache && isRemote) copy ??= new Copy(cache, hash);
          await copy?.add(piece);
          yield piece;
        }
        await copy?.keep();
        return;
      } catch (error) {
        signal?.throwIfAborted();
        if (source.address) throw error;
        if (isRemote) avoid.add(place.address);
        if (!(error instanceof Missing)) problem = error;
        else if (place.kind === "mirror") without.add(place.address);
      }
    }
    throw problem;
  } finally {
    await copy?.drop();
    turn?.end();
  }
}

/** When a slow place was last compared with the next one. */
let lastCompared = -Infinity;

/** Passes on what a place sends. If that takes long, and the next place would be done sooner, it stops. */
async function* compared(
  pieces: AsyncIterable<Uint8Array>,
  bytes: number,
  { address }: Place,
  next: Place,
  patience: number,
): AsyncGenerator<Uint8Array> {
  let [came, waited, since] = [0, 0, performance.now()];
  for await (const piece of pieces) {
    came += piece.length;
    // What we do with a piece takes time too, but that is not the fault of the place.
    waited += performance.now() - since;
    const isSlow = waited > patience / HURRY && came < SLOW * waited;
    if (isSlow && performance.now() > lastCompared + patience) {
      lastCompared = performance.now();
      const left = ((bytes - came) * waited) / came;
      if (await next.manages?.(left, patience / HURRY)) throw new Unreachable(address, 0);
    }
    yield piece;
    since = performance.now();
  }
}

/** Whether the bytes `start` to `end - 1` of a file arrive in so many milliseconds. */
async function arrives(
  [url, start, end, size]: [url: string, start: number, end: number, size: number],
  ms: number,
  patience: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const wait = { patience, signal: either(AbortSignal.timeout(Math.ceil(ms)), signal), onwait: () => {} };
  try {
    for await (const _ of download(url, start, end, size, wait));
    return true;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

// ---------------------------------------------------------------- mirrors

/** The folders in which the mirrors hold a model. */
function mirrorsOf(model: KnownModel, { mirrors = [] }: Network): string[] {
  const site = globalThis.origin;
  const folders = mirrors.map((mirror) => `${mirror}${model.folder}/`).filter((folder) => URL.canParse(folder, site));
  // Two names can stand for the same place.
  return [...new Set(folders.map((folder) => new URL(folder, site).href))];
}

function mirror(model: KnownModel, section: number, folder: string, { signal }: Network): Place {
  const total = sectionBytes(model, section);
  // Whatever keeps copies on the way must not mix up two versions of a model.
  const file = (n: number) => `${folder}${section}-${n}.bin?${model.id.slice(0, 8)}`;
  return {
    kind: "mirror",
    address: folder,
    async *read(report, patience) {
      let at = 0;
      const wait = { patience, signal, onwait: () => report(at, true) };
      while (at < total) {
        const n = Math.floor(at / CHUNK);
        const size = Math.min(CHUNK, total - n * CHUNK);
        for await (const piece of download(file(n), at - n * CHUNK, size, size, wait)) {
          report((at += piece.length));
          yield piece;
        }
      }
    },
    manages(ms, patience) {
      const little = Math.min(BLOCK, total);
      return arrives([file(0), 0, little, Math.min(CHUNK, total)], (ms * little) / total, patience, signal);
    },
  };
}

// ---------------------------------------------------------------- the maker

function makerUrl({ repository, commit, path }: PublishedFile, { hub = "https://huggingface.co" }: Network): string {
  return `${hub}/${repository}/resolve/${commit}/${path}`;
}

/** Whole rows of a part, and where they are in the maker's file. */
interface Block {
  part: number;
  kind: Kind;
  first: number;
  start: number;
  end: number;
}

/** All rows that a section is made from, as stretches of blocks that follow each other in the file. */
function stretchesOf(model: KnownModel, section: number): Block[][] {
  const stretches: Block[][] = [];
  const parts = partsOf(model, section).map((table, part) => ({ ...table, part }));
  const all = parts.reduce((sum, { rows, width }) => sum + rows * width, 0);
  const most = Math.max(STRETCH, all / LANES + BLOCK);
  for (const { part, kind, rows, width, start } of parts.sort((a, b) => a.start - b.start)) {
    const many = Math.max(1, Math.floor(BLOCK / width));
    for (let first = 0; first < rows; first += many) {
      const end = start + Math.min(first + many, rows) * width;
      const block = { part, kind, first, start: start + first * width, end };
      const last = stretches.at(-1);
      const goesOn = last?.at(-1)?.end === block.start && end - last[0].start <= most;
      if (goesOn) last.push(block);
      else stretches.push([block]);
    }
  }
  return stretches;
}

function maker(model: KnownModel, section: number, options: Options, room?: (bytes: number) => void): Place {
  const weights = model.weights!;
  const url = makerUrl(weights, options);
  const source = isTied(model, section) ? 1 : section;
  const stretches = stretchesOf(model, source);
  const wanted = stretches.flat().reduce((sum, { start, end }) => sum + end - start, 0);
  return {
    kind: "maker",
    address: url,
    async *read(report, patience) {
      const total = sectionBytes(model, section);
      room?.(total);
      const conversion = new Conversion(options.engine, configBytes(model), weights.theta, source);
      const todo = [...stretches];
      const failed = new AbortController();
      const signal = either(failed.signal, options.signal);
      let arrived = 0;
      const tell = (waiting: boolean) => report(Math.floor((total * arrived) / wanted), waiting);
      const wait = { patience, signal, onwait: () => tell(true) };

      async function* arriving(blocks: Block[]) {
        const [start, end] = [blocks[0].start, blocks[blocks.length - 1].end];
        for await (const piece of download(url, start, end, weights.bytes, wait)) {
          arrived += piece.length;
          tell(false);
          yield piece;
        }
      }
      const lane = async () => {
        for (let blocks; (blocks = todo.shift()); ) {
          for await (const [block, bytes] of cut(arriving(blocks), blocks)) {
            conversion.rows(block.part, block.first, block.kind, bytes);
          }
        }
      };
      const lanes = Array.from({ length: LANES }, lane);
      try {
        await Promise.all(lanes);
      } catch (error) {
        // The engine converts one section at a time, so no rows of this one may come later.
        failed.abort();
        await Promise.allSettled(lanes);
        throw error;
      }
      function* made(end: number) {
        conversion.finish(end);
        for (let at = 0; at < total; at += BLOCK) yield conversion.piece(at, Math.min(BLOCK, total - at));
      }
      // The other end has the same length. Whoever needs it finds it in the cache.
      const cache = isTied(model, section) ? await openCache() : null;
      if (cache) await store(cache, model.roots[1 - section], made(1 - section));
      report(total);
      yield* made(section);
    },
    async manages(ms, patience) {
      // Section 2 is calculated from nothing.
      if (wanted === 0) return true;
      const [{ start }] = stretches[0];
      const end = Math.min(start + BLOCK, stretches[0].at(-1)!.end);
      const { signal } = options;
      return arrives([url, start, end, weights.bytes], (ms * (end - start)) / wanted, patience, signal);
    },
  };
}

/** Cuts a stream into its blocks. The bytes of a block are only valid until the next one. */
async function* cut(
  stream: AsyncIterable<Uint8Array>,
  blocks: Block[],
): AsyncGenerator<[block: Block, bytes: Uint8Array]> {
  const buffer = new Uint8Array(Math.max(...blocks.map(({ start, end }) => end - start)));
  let [next, filled] = [0, 0];
  for await (const piece of stream) {
    for (let at = 0; at < piece.length; ) {
      const block = blocks[next];
      const size = block.end - block.start;
      const part = piece.subarray(at, at + size - filled);
      buffer.set(part, filled);
      filled += part.length;
      at += part.length;
      if (filled < size) continue;
      yield [block, buffer.subarray(0, size)];
      next += 1;
      filled = 0;
    }
    free(piece);
  }
}

/** Gives memory back at once. Browsers take their time, and hundreds of megabytes come by here. */
function free({ buffer, byteLength }: Uint8Array): void {
  // In Node, a piece can share its buffer with others. Older browsers cannot do this.
  if (buffer.byteLength === byteLength) (buffer as { transfer?(bytes: number): unknown }).transfer?.(0);
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
