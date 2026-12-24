/** Puts a whole model into the browser's cache, for devices that will need it later. */
import type { Engine } from "../engine.ts";
import { cacheKey, openCache } from "./cache.ts";
import { type KnownModel, modelBytes, sectionBytes } from "./catalog.ts";
import { type Network, type Progress, bring, loadFile } from "./source.ts";

export interface Stocking extends Omit<Network, "onprogress"> {
  /** It checks every number, and converts those that come from the maker. */
  engine: Engine;
  /** Tells how many bytes of the converted model are here. */
  ontell?(bytes: number): void;
  /** Asked before every piece. It goes on when this ends. The maker's numbers come in whole sections, so there it stops later. */
  hold?(): Promise<void> | undefined;
  /** Whether to stop before the next section. One that has begun is finished, because a device may wait for it. */
  isOver?(): boolean;
}

/**
 * Nothing of it stays in the memory, and what the cache has already is not fetched again. Returns whether
 * all of it is here now. If not, the browser has no room for the rest, or `isOver` has stopped it.
 */
export async function stockUp(model: KnownModel, options: Stocking): Promise<boolean> {
  const { engine, ontell, hold, isOver } = options;
  const cache = await openCache();
  if (!cache) return false;
  await hold?.();
  if (model.tokenizer) await loadFile(model, model.tokenizer, options);
  const bytes = modelBytes(model);
  /** Places that did not have a section, or a wrong one. */
  const avoid = new Set<string>();
  let done = 0;
  for (const [section, hash] of model.roots.entries()) {
    if (isOver?.()) return false;
    const key = cacheKey(hash);
    const onprogress = ({ loaded }: Progress) => ontell?.(done + loaded);
    const check = async (pieces: AsyncIterable<Uint8Array>) => {
      const checker = engine.checker(bytes, section);
      for await (const piece of pieces) {
        checker.take(piece);
        await hold?.();
      }
      checker.end();
    };
    if (!(await cache.match(key))) {
      await bring(model, section, { ...options, onprogress }, check, avoid);
      if (!(await cache.match(key))) return false;
    }
    done += sectionBytes(model, section);
    ontell?.(done);
  }
  return true;
}
