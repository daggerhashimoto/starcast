/**
 * How two devices that have never met get a connection, with two posts on the board.
 *
 * 1. The caller knows the key of the other one's door, from the lobby or from an invitation. It makes a
 *    key pair for this meeting and posts a call: the public key, and a sealed note that says who it is
 *    and how to reach it.
 * 2. The host, the device behind the door, posts a sealed note of the same kind.
 * 3. Both knock at each other's addresses. Once the connection is open, each side shows a proof that
 *    only the two sides of this meeting can know.
 *
 * Nobody else can read a note or write one that opens, so nobody can put the fingerprint of another
 * certificate into it and sit in the middle. The proofs also rule out that a device passes on somebody
 * else's note as its own, and so connects two devices that both believe they are talking to it.
 *
 * There is a short way for devices in the same network. The host can show how to reach it in a code, and
 * the caller answers that in its call. Then nothing else has to be posted.
 */
import { join, sameBytes } from "../engine.ts";
import { later } from "../later.ts";
import type { Port } from "../port.ts";
import { hex } from "../protocol.ts";
import type { Board } from "./board.ts";
import { type Description, areNear, pack, unpack } from "./describe.ts";
import { Attempt } from "./rtc.ts";
import { type KeyPair, type Secrets, addressOf, isSigned, newKeyPair, seal, secretsOf, unseal } from "./secrets.ts";
import { NoLink, type Reason } from "./why.ts";

/** This device's Ed25519 key. The secret part stays where it lives. */
export interface Me {
  readonly key: Uint8Array;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

export interface Peer {
  /** The other device's Ed25519 key. It has proven that this is its own. */
  readonly key: Uint8Array;
  readonly port: Port;
}

export interface Options {
  /** Ends the waiting. Connections that were handed out before go on. */
  signal?: AbortSignal;
  /** The longest message that may come in or go out, in bytes. 64 MB if nothing else is said. */
  longest?: number;
}

export interface CallOptions extends Options {
  /** How to reach the device behind the door in its own network, if a code has shown that. */
  shown?: Description;
}

/** A connection that waits for somebody who sees its description in a code. */
export interface Shown {
  readonly attempt: Attempt;
  readonly description: Description;
}

export interface HostOptions extends Options {
  /**
   * Whether to answer this caller. Before that it learns nothing, and nothing is posted. In the lobby
   * anybody can call, so better let in only those who have something to lose.
   */
  accept?(key: Uint8Array): boolean | Promise<boolean>;
  /** Called when a caller could not be connected. `whyNot(error)` says why. */
  onfail?(error: unknown): void;
  /** Gives away what a code has shown under this name, but only once. Null if there is nothing left of it. */
  takeShown?(name: string): Shown | null;
}

/** The first byte of a post. */
export const HERE = 1;
const CALL = 2;
const ANSWER = 3;

const text = new TextEncoder();
const untext = new TextDecoder();
/** What the two sides sign: the host its door, and the caller the door and its key for this meeting. */
const HOST_TAG = text.encode("starcast-swarm-d");
const CALLER_TAG = text.encode("starcast-swarm-c");

/** Milliseconds to get ready, to get a post onto the ledger, and for the answer to come. */
const PREPARING = 30_000;
const POSTING = 60_000;
const ANSWERING = 40_000;
/** Milliseconds to knock. The host starts before the caller has seen the answer. */
const CALLER_KNOCKS = 15_000;
const HOST_KNOCKS = 25_000;
/** The short way takes a moment or leads nowhere. Meanwhile the caller waits for an answer. */
const SHORT_KNOCKS = 2_500;
/** Callers that a host deals with at the same time, and calls that it remembers. */
const MOST_CALLS = 100;
const MOST_REMEMBERED = 10_000;

/** What the two sides tell each other: who they are, a signature that proves it, and how to reach them. */
interface Note {
  key: Uint8Array;
  signature: Uint8Array;
  description: Description;
  /** What the caller answers to a description that it has seen in a code, and the name in that one. */
  reply?: { to: string; description: Description };
}

/** The bytes of a key and of a signature. */
const [KEY, SIGNATURE] = [32, 64];

async function write(secret: CryptoKey, { key, signature, description, reply }: Note): Promise<Uint8Array> {
  const own = pack(description);
  const more = reply ? [Uint8Array.of(reply.to.length), text.encode(reply.to), pack(reply.description)] : [];
  return seal(secret, join(key, signature, Uint8Array.of(own.length >> 8, own.length & 255), own, ...more));
}

/** Null if the note is for somebody else, or makes no sense, or `signed` was not signed by its writer. */
async function read(secret: CryptoKey, sealed: Uint8Array, signed: Uint8Array): Promise<Note | null> {
  let rest = await unseal(secret, sealed);
  if (!rest) return null;
  const take = (length: number) => {
    const taken = rest!.slice(0, length);
    rest = rest!.slice(length);
    return taken;
  };
  const [key, signature, [high = 0, low = 0]] = [take(KEY), take(SIGNATURE), take(2)];
  const description = unpack(take(256 * high + low));
  if (!description || !(await isSigned(key, signed, signature))) return null;
  const [length = 0] = take(1);
  const to = untext.decode(take(length));
  const answer = unpack(rest);
  return { key, signature, description, ...(answer && { reply: { to, description: answer } }) };
}

/** Waits for something, but no longer than `ms`, and only until `signal` ends. */
async function within<T>(
  promise: Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
  late: () => Reason,
): Promise<T> {
  const limit = later<never>();
  const timer = setTimeout(() => limit.reject(new NoLink(late())), ms);
  const end = () => limit.reject(signal!.reason);
  if (signal?.aborted) end();
  signal?.addEventListener("abort", end);
  try {
    return await Promise.race([promise, limit.promise]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", end);
  }
}

/** Posts something. Whatever goes wrong with that, there is no connection. */
function post(board: Board, to: Uint8Array, data: Uint8Array): Promise<void> {
  return board.say(to, data).catch((error: unknown) => {
    throw new NoLink("post", error);
  });
}

/** Calls the device behind a door. */
export async function call(board: Board, me: Me, door: Uint8Array, options: CallOptions = {}): Promise<Peer> {
  const { signal, longest, shown } = options;
  signal?.throwIfAborted();
  const own = await newKeyPair();
  const signed = join(HOST_TAG, door);
  const attempt = new Attempt();
  const short = shown ? new Attempt() : null;
  const answered = later<Note>();
  let stop = () => {};
  let isShort = false;
  try {
    const ready = Promise.all([
      secretsOf(own, door, door, own.key),
      addressOf(door),
      me.sign(join(CALLER_TAG, door, own.key)),
      attempt.describe(),
      // If this browser can do nothing with what the code says, there is still the other way.
      short?.describe(shown).catch(() => null),
    ]);
    const [secrets, address, signature, description, answer] = await within(ready, PREPARING, signal, () => "slow");
    const reply = answer && shown ? { to: shown.name, description: answer } : undefined;
    const note = await write(secrets.call, { key: me.key, signature, description, reply });

    stop = board.listen(({ to, data }) => {
      if (data[0] !== ANSWER || !sameBytes(to, own.key)) return;
      const reading = read(secrets.answer, data.slice(1), signed);
      void reading.then((answer) => answer && answered.resolve(answer));
    });
    /** The host has taken the short way. If it does not, this never ends. */
    const met = later<Peer>();
    const meet = async (short: Attempt) => {
      const port = await short.open(secrets.callerProof, secrets.hostProof, longest);
      const key = short.added.slice(0, KEY);
      if (await isSigned(key, signed, short.added.slice(KEY))) met.resolve({ key, port });
      else short.close();
    };
    if (reply) meet(short!).catch(() => undefined);

    const posted = post(board, address, join(Uint8Array.of(CALL), own.key, note));
    // Whatever comes from the host may be here before the board says that the call is out.
    await within(Promise.race([posted, answered.promise, met.promise]), POSTING, signal, () => "post");
    if (reply) short!.knock();
    const first = await within(Promise.race([met.promise, answered.promise]), ANSWERING, signal, () => "silent");
    if ("port" in first) {
      isShort = true;
      return first;
    }
    await attempt.accept(first.description);
    attempt.knock();
    const opened = attempt.open(secrets.callerProof, secrets.hostProof, longest);
    return { key: first.key, port: await within(opened, CALLER_KNOCKS, signal, () => attempt.reason) };
  } catch (error) {
    attempt.close();
    throw error;
  } finally {
    stop();
    if (isShort) attempt.close();
    else short?.close();
  }
}

/** Adds something to a list that forgets the oldest when it gets too long. False if it was there already. */
export function remember(known: Set<string>, id: string, most: number): boolean {
  if (known.has(id)) return false;
  known.add(id);
  if (known.size > most) known.delete(known.values().next().value!);
  return true;
}

/** Answers everybody who calls at a door, until `signal` ends or the loop over the callers is left. */
export async function* answerCalls(
  board: Board,
  me: Me,
  door: KeyPair,
  { signal, longest, accept, onfail, takeShown }: HostOptions = {},
): AsyncGenerator<Peer, void> {
  // If this browser cannot make connections, better say so now than when somebody calls.
  new Attempt().close();
  const [address, signature] = await Promise.all([addressOf(door.key), me.sign(join(HOST_TAG, door.key))]);
  /** Calls that were read. Anybody can post a copy of one, and it gets no second answer. */
  const known = new Set<string>();
  /** The callers that are being connected. Each has one place, and its next call takes it. */
  const calls = new Map<string, { over: AbortController; isWelcome: Promise<boolean> }>();
  const arrived: Peer[] = [];
  let wake = later();
  let isOver = false;

  const receive = async (caller: Uint8Array, sealed: Uint8Array): Promise<void> => {
    const secrets = await secretsOf(door, caller, door.key, caller).catch(() => null);
    const note = secrets && (await read(secrets.call, sealed, join(CALLER_TAG, door.key, caller)));
    if (!note || !remember(known, hex(caller), MOST_REMEMBERED)) return;

    const id = hex(note.key);
    const before = calls.get(id);
    before?.over.abort();
    if (isOver || (!before && calls.size + arrived.length >= MOST_CALLS)) return;
    const over = new AbortController();
    // However often somebody calls, there is only one question about them at a time.
    const isWelcome = before?.isWelcome ?? Promise.resolve(note.key).then(accept ?? (() => true));
    calls.set(id, { over, isWelcome });
    try {
      if (!(await isWelcome) || over.signal.aborted) return;
      const short = await meet(secrets, note, over.signal);
      const port = short ?? (await answer(caller, secrets, note.description, over.signal));
      if (over.signal.aborted) return port.close();
      arrived.push({ key: note.key, port });
      wake.resolve();
    } catch (error) {
      if (!over.signal.aborted) onfail?.(error);
    } finally {
      if (calls.get(id)?.over === over) calls.delete(id);
    }
  };

  /** The short way, without another post. Null if there is none, or if it leads nowhere. */
  const meet = async (secrets: Secrets, { description, reply }: Note, over: AbortSignal): Promise<Port | null> => {
    const shown = reply && takeShown?.(reply.to);
    if (!shown) return null;
    const { attempt } = shown;
    try {
      // From another network, nobody finds the addresses in a code.
      if (!areNear(shown.description, description)) throw new NoLink("apart");
      await attempt.accept(reply.description);
      attempt.knock();
      const opened = attempt.open(join(secrets.hostProof, me.key, signature), secrets.callerProof, longest);
      return await within(opened, SHORT_KNOCKS, over, () => "apart");
    } catch {
      attempt.close();
      return null;
    }
  };

  const answer = async (
    caller: Uint8Array,
    secrets: Secrets,
    theirs: Description,
    over: AbortSignal,
  ): Promise<Port> => {
    const attempt = new Attempt();
    try {
      const description = await attempt.describe(theirs);
      const note = await write(secrets.answer, { key: me.key, signature, description });
      over.throwIfAborted();
      await within(post(board, caller, join(Uint8Array.of(ANSWER), note)), ANSWERING, over, () => "post");
      // Browsers stop knocking after a while, so this side only starts when the caller can see the answer.
      attempt.knock();
      const opened = attempt.open(secrets.hostProof, secrets.callerProof, longest);
      return await within(opened, HOST_KNOCKS, over, () => attempt.reason);
    } catch (error) {
      attempt.close();
      throw error;
    }
  };

  const stop = board.listen(({ to, data, at }) => {
    // Whoever called longer ago does not wait for an answer any more.
    if (data[0] !== CALL || !sameBytes(to, address) || at < board.now() - ANSWERING / 1000) return;
    void receive(data.slice(1, 33), data.slice(33));
  });
  const end = () => {
    if (isOver) return;
    isOver = true;
    stop();
    for (const { over } of calls.values()) over.abort();
    for (const { port } of arrived.splice(0)) port.close();
    wake.resolve();
  };
  signal?.addEventListener("abort", end);
  if (signal?.aborted) end();
  try {
    while (!isOver) {
      const peer = arrived.shift();
      if (peer) {
        yield peer;
        continue;
      }
      await wake.promise;
      wake = later();
    }
  } finally {
    signal?.removeEventListener("abort", end);
    end();
  }
}
