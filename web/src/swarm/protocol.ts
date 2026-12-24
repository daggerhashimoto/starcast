/**
 * What the person asking and the devices say to each other.
 *
 * A message is a small header of named fields and some bytes. Everything that comes in was written by
 * a stranger, so `decode` only lets through what has the right shape.
 */
import { join, u32 } from "./engine.ts";

export const VERSION = 2;
/** The most devices in one list that pays them. The contract does not take more. */
export const MOST_LISTED = 64;

const FIELDS = {
  count: (value: unknown): value is number =>
    Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0xffffffff,
  flag: (value: unknown): value is boolean => typeof value === "boolean",
  text: (value: unknown): value is string => typeof value === "string" && value.length <= 100,
};

/** The fields of every message. `id` ties a reply to its request. */
const SHAPES = {
  // From a device.
  /** Bytes: its key. `memory` in MB, `speed` in million weights per second. */
  hello: { version: "count", kind: "text", memory: "count", speed: "count", canLie: "flag" },
  /** How much of a job's weights has arrived, in bytes. `stalled` while there is no connection. */
  loading: { job: "count", loaded: "count", bytes: "count", stalled: "flag" },
  ready: { job: "count" },
  /** Bytes: the rows to pass on, or the next tokens. `spent` in microseconds. */
  rows: { id: "count", spent: "count" },
  /** Bytes: the signature, then `in`, `out` and body of every position. */
  work: { id: "count", until: "count" },
  /** Bytes: whatever was asked for. */
  shown: { id: "count" },
  /** Bytes: the verdict and the case. */
  evidence: { id: "count" },
  /** It cannot or will not do what was asked. */
  refused: { id: "count", why: "text" },
  /** A job came to an end on the device's side. */
  failed: { job: "count", why: "text" },

  // From the person asking.
  /**
   * Bytes: the session (72), the key that signs payments (32), its signature over `hiring` (64), the model's
   * config and roots. `isAnswer` if a contract asked and will act on the answer.
   */
  job: { job: "count", lo: "count", hi: "count", price: "count", isAnswer: "flag" },
  drop: { job: "count" },
  /** Bytes: tokens or rows. `asked` is the first position whose next token is wanted. */
  run: { id: "count", job: "count", from: "count", asked: "count" },
  /** Show the bytes behind the work hash of a position. */
  open: { id: "count", job: "count", position: "count" },
  /** Show the bytes behind an entry of a layer. */
  show: { id: "count", job: "count", position: "count", layer: "count", place: "count" },
  /** Build the case against another device. Bytes: see `accusation` in `engine.ts`. */
  accuse: { id: "count", job: "count", position: "count" },
  /** Build a case about one number that is right. Bytes: see `claimBytes` in `engine.ts`. */
  confirm: {
    id: "count",
    job: "count",
    position: "count",
    layer: "count",
    place: "count",
    index: "count",
  },
  /** Bytes: the signature (64) and the list that pays every device. */
  paid: { number: "count" },
  /** Lie from now on, to show that it is noticed. A device does this only for its owner. */
  lie: { how: "text" },
  /** Bytes: tokens. After this position, name these as the next ones, whatever comes out. Also a lie. */
  say: { job: "count", from: "count" },
} as const satisfies Record<string, Record<string, keyof typeof FIELDS>>;

type Shapes = typeof SHAPES;
type Values = { count: number; flag: boolean; text: string };
export type Kind = keyof Shapes;

export type Message<K extends Kind = Kind> = {
  [T in K]: { type: T; body: Uint8Array } & {
    -readonly [F in keyof Shapes[T]]: Values[Shapes[T][F] & keyof Values];
  };
}[K];

export class BadMessage extends Error {
  constructor(why: string) {
    super(`A message that makes no sense: ${why}`);
    this.name = "BadMessage";
  }
}

const text = new TextEncoder();
const untext = new TextDecoder("utf-8", { fatal: true });

export function encode<K extends Kind>(
  type: K,
  fields: Omit<Message<K>, "type" | "body">,
  body: Uint8Array = new Uint8Array(),
): Uint8Array {
  const header = text.encode(JSON.stringify({ type, ...fields }));
  return join(u32(header.length), header, body);
}

export function decode(bytes: Uint8Array): Message {
  if (bytes.length < 4) throw new BadMessage("too short");
  const length = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
  if (length > 1000 || length > bytes.length - 4) throw new BadMessage("bad header");
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(untext.decode(bytes.subarray(4, 4 + length))) as Record<string, unknown>;
  } catch {
    throw new BadMessage("unreadable header");
  }
  const type = header?.type;
  if (typeof type !== "string" || !Object.hasOwn(SHAPES, type)) throw new BadMessage("unknown type");
  const message: Record<string, unknown> = { type, body: bytes.slice(4 + length) };
  for (const [field, kind] of Object.entries(SHAPES[type as Kind])) {
    if (!FIELDS[kind as keyof typeof FIELDS](header[field])) throw new BadMessage(`${type}.${field}`);
    message[field] = header[field];
  }
  return message as Message;
}

const HIRING = text.encode("starcast-swarm-j");

/**
 * What the key that pays for a session signs to hire a device. Both stand in the contract, so anybody could
 * name them. The signature counts for all jobs of this session at this device, and nowhere else.
 */
export const hiring = (session: Uint8Array, device: Uint8Array): Uint8Array => join(HIRING, session, device);

/** Numbers that arrived as bytes. */
export function u32s(bytes: Uint8Array): Uint32Array {
  if (bytes.length % 4 !== 0) throw new BadMessage("not whole numbers");
  return new Uint32Array(bytes.slice().buffer);
}

export function i32s(bytes: Uint8Array): Int32Array {
  return new Int32Array(u32s(bytes).buffer);
}

/** Cuts bytes into parts of fixed length. The last part takes the rest if its length is `null`. */
export function cut(bytes: Uint8Array, ...lengths: (number | null)[]): Uint8Array[] {
  let at = 0;
  const parts = lengths.map((length) => {
    const end = length === null ? bytes.length : at + length;
    if (end > bytes.length) throw new BadMessage("too short");
    const part = bytes.slice(at, end);
    at = end;
    return part;
  });
  if (at !== bytes.length) throw new BadMessage("too long");
  return parts;
}

export const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Reads a list that pays devices, whatever it says. `engine.payment` writes it. */
export function readList(list: Uint8Array) {
  const [, session, number, , items] = cut(list, 16, 72, 8, 4, null);
  const totals = [];
  for (let at = 0; at + 48 <= items.length; at += 48) {
    const [low, high] = new BigUint64Array(items.slice(at + 32, at + 48).buffer);
    totals.push({ device: items.slice(at, at + 32), total: BigInt.asIntN(128, (high << 64n) | low) });
  }
  return { session, number: new BigUint64Array(number.buffer)[0], totals };
}
