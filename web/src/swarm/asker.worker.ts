/** The worker of the person who asks. */
import type { Task } from "./asker.ts";
import { type Wire, connect } from "./calls.ts";
import type { Rules, Wish } from "./dares/rules.ts";
import { Desk, type Office, type Played } from "./desk.ts";
import { Engine, type Session } from "./engine.ts";
import type { Offer } from "./link/announcement.ts";
import { network } from "./loader.ts";
import { MODELS } from "./models/catalog.ts";
import type { Lie } from "./state.ts";

let engine: Engine;
let desk: Desk;
let ledger = 0;

/** What the page can call. `begin` comes first. */
const own = {
  /** `seed` are the 32 secret bytes of the key that signs payments. Returns the public key. */
  async begin(seed: Uint8Array): Promise<Uint8Array> {
    engine = await Engine.fetch();
    const payer = engine.becomeDevice(seed);
    // Without money only the page's own devices work, and nobody has to answer for anything.
    const session = { network: new Uint8Array(32), contract: new Uint8Array(32), id: 0n };
    const time = { ledger: () => 0, window: 0, turn: 0 };
    desk = new Desk(engine, payer, { session, deposit: 0, time }, office);
    return payer;
  },
  sign: (message: Uint8Array) => engine.sign(message),
  tick: (newest: number) => void (ledger = newest),
  /** The contract counts time in `window` and `turn`. `lists` were signed for this session before. */
  fund(session: Session, deposit: number, window: number, turn: number, lists: Uint8Array[]) {
    desk.fund({ session, deposit, time: { ledger: () => ledger, window, turn } }, lists);
  },
  /** All models of the catalog. Nothing of them is loaded before it is needed. */
  learn(): void {
    for (const known of MODELS) desk.learn(known, network(known));
  },
  tell: () => desk.tell(),
  join: (port: MessagePort, key: Uint8Array, isOwn: boolean) => desk.join(port, key, isOwn),
  pick: (others: Pick<Offer, "memory" | "speed">[]) => desk.pick(others),
  ask: (question: string) => desk.ask(question),
  stop: () => desk.stop(),
  lie: (device: string, how: Lie) => desk.lie(device, how),
  forgive: (device: string) => desk.forgive(device),
  play: (played: Played | null) => desk.play(played),
  check: (typed: string) => desk.check(typed),
  read: (model: string, rules: Rules) => desk.read(model, rules),
  make: (wish: Wish) => desk.make(wish),
  spell: (model: string, tokens: readonly number[]) => desk.spell(model, tokens),
  tryAt: (turn: number) => desk.tryAt(turn),
  signers: (model: string) => desk.signers(model),
  solve: (model: string, task: Task, say?: readonly number[]) => desk.solve(model, task, say),
  close: () => desk.close(),
};
export type AskerWorker = typeof own;

const office = connect<Office>(self as unknown as Wire, own);
