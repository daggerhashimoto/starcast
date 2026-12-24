/**
 * Calls between the page and its workers. Each side offers an object, and the other side calls the
 * functions in it as if they were its own. Answers come later.
 */
import { type Later, later } from "./later.ts";

/** A worker, or what a worker sees of its page. */
export interface Wire {
  postMessage(message: unknown, transfer: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

/** The functions that the other side offers. */
export type Remote<T> = {
  [K in keyof T]: T[K] extends (...given: infer G) => infer R ? (...given: G) => Promise<Awaited<R>> : never;
};

interface Call {
  call: number;
  name: string;
  given: unknown[];
}

interface Reply {
  reply: number;
  result?: unknown;
  /** What went wrong. */
  error?: string;
}

/** Offers `own` to the other side. Ports that are handed over belong to the other side from then on. */
export function connect<T>(wire: Wire, own: object): Remote<T> {
  const waiting = new Map<number, Later<unknown>>();
  let calls = 0;

  const answer = async ({ call, name, given }: Call) => {
    const reply: Reply = { reply: call };
    try {
      reply.result = await (own as Record<string, (...given: unknown[]) => unknown>)[name](...given);
    } catch (error) {
      reply.error = error instanceof Error ? error.message : String(error);
    }
    wire.postMessage(reply, []);
  };

  wire.addEventListener("message", ({ data }: MessageEvent<Call | Reply>) => {
    if ("call" in data) return void answer(data);
    const { reply, result, error } = data;
    const call = waiting.get(reply);
    waiting.delete(reply);
    if (error === undefined) call?.resolve(result);
    else call?.reject(new Error(error));
  });

  const ask = (name: string, given: unknown[]) => {
    const call = ++calls;
    const answered = later<unknown>();
    waiting.set(call, answered);
    const ports = given.filter((one) => one instanceof MessagePort);
    wire.postMessage({ call, name, given } satisfies Call, ports);
    return answered.promise;
  };
  // Whoever awaits the object itself must not mistake it for a promise.
  const get = (_: object, name: string) =>
    name === "then" ? undefined : (...given: unknown[]) => ask(name, given);
  return new Proxy({}, { get }) as Remote<T>;
}
