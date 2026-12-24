/** Brings the numbers of a model into an engine. */
import type { Loading } from "./device.ts";
import { type Engine, type Slice, sameBytes } from "./engine.ts";
import { type KnownModel, MODELS, modelBytes } from "./models/catalog.ts";
import { type Network, type Progress, bring, load } from "./models/source.ts";
import { hex } from "./protocol.ts";

const models = MODELS.map((known) => ({ known, bytes: modelBytes(known) }));

/** Folders with converted models: next to the page, and for a page that is built, also on our site. */
const USUAL = import.meta.env?.PROD ? "/models/ https://starcast.0ai.run/models/" : "/models/";
/** Others can be named when the page is built, with a space between two, or none. */
const given: string = import.meta.env?.VITE_SWARM_MIRRORS ?? USUAL;
const mirrors = given.split(" ").filter(Boolean);

/** Where this page looks for a model before it asks the maker. The tiny one always comes with the page. */
export const network = ({ weights }: KnownModel): Network => ({
  mirrors: weights ? mirrors : ["/models/", ...mirrors],
});

/** The name of a model, by its fingerprint. */
export const nameOf = (id: Uint8Array): string => models.find(({ known }) => known.id === hex(id))?.known.name ?? "";

/** The model with this config and these roots. */
function find(model: Uint8Array): KnownModel {
  const found = models.find(({ bytes }) => sameBytes(bytes, model));
  if (!found) throw new Error("This device does not know the model.");
  return found.known;
}

/** What `Place.load` needs: a function that brings a slice of `engine` everything that it is missing. */
export function loader(engine: Engine) {
  return async (slice: Slice, model: Uint8Array, { sections, signal, onprogress }: Loading): Promise<void> => {
    const known = find(model);
    const tell = ({ loaded, total, waiting }: Progress) => onprogress?.(loaded, total, waiting);
    await load(slice, known, { ...network(known), engine, sections, signal, onprogress: tell });
  };
}

/**
 * Brings sections of a model to somebody who keeps them outside of the engine, one after the other. The
 * engine checks them on the way. `all` are those that will be asked for.
 */
export function supplier(engine: Engine, model: Uint8Array, all: readonly number[], options: Loading) {
  const known = find(model);
  const { signal, onprogress } = options;
  const total = all.reduce((sum, section) => sum + engine.size(model, section), 0);
  /** Places that did not have a section, or a wrong one. */
  const avoid = new Set<string>();
  let done = 0;
  return async (section: number): Promise<Uint8Array> => {
    const tell = ({ loaded, waiting }: Progress) => onprogress?.(done + loaded, total, waiting);
    const take = async (pieces: AsyncIterable<Uint8Array>) => {
      const checker = engine.checker(model, section);
      const content = new Uint8Array(engine.size(model, section));
      let at = 0;
      for await (const piece of pieces) {
        checker.take(piece);
        content.set(piece, at);
        at += piece.length;
      }
      checker.end();
      return content;
    };
    const content = await bring(known, section, { ...network(known), engine, signal, onprogress: tell }, take, avoid);
    done += content.length;
    return content;
  };
}
