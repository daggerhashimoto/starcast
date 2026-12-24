/** The worker of a judge. There is one for each matter, so it does not keep the devices from working. */
import { type Posted, Witness, audit } from "./audit.ts";
import { type Wire, connect } from "./calls.ts";
import { Engine } from "./engine.ts";
import { Judge, type Liar, type Matter } from "./judge.ts";
import { loader } from "./loader.ts";

let judge: Judge | null = null;
let witness: Witness;

const own = {
  /** Does the work again. Returns those who were wrong. */
  async open(matter: Matter): Promise<Liar[]> {
    const engine = await Engine.fetch();
    judge = await Judge.open(engine, matter, loader(engine));
    return judge.liars;
  },
  /** Does the work behind an answer to a contract again. Null if nobody was wrong. */
  async audit(posted: Posted): Promise<Liar | null> {
    const engine = await Engine.fetch();
    judge = await audit(engine, posted, loader(engine));
    return judge?.liars[0] ?? null;
  },
  missing: (id: string, lists: Uint8Array) => judge!.missing(id, lists),
  prove: (id: string, lists: Uint8Array, row?: Uint8Array) => judge!.prove(id, lists, row),
  /** Gets ready to answer for the device that did the layers from `lo` on. */
  async defend(posted: Posted, lo: number): Promise<void> {
    const engine = await Engine.fetch();
    witness = await Witness.open(engine, posted, lo, loader(engine));
  },
  show: (...asked: Parameters<Witness["show"]>) => witness.show(...asked),
};
export type JudgeWorker = typeof own;

connect(self as unknown as Wire, own);
