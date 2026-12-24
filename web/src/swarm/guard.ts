/**
 * Answers for the devices of this page. Anybody can accuse a device in the contract, and then it has to
 * show its work. If it stays silent, it loses its stake.
 */
import { type Posted, readPosted } from "./audit.ts";
import type { Chain, DisputeRecord } from "./chain/chain.ts";
import { isQuestion } from "./chain/dares.ts";
import type { Happened } from "./chain/events.ts";
import { Refusal } from "./chain/sender.ts";
import type { Crew, OwnDevice } from "./crew.ts";
import { sessionBytes } from "./engine.ts";
import type { JudgeWorker } from "./judge.worker.ts";
import { MODELS, modelBytes } from "./models/catalog.ts";
import { hex } from "./protocol.ts";

/** Before another look at a dispute, or another try to send something, in ms. */
const AGAIN = 2_000;

type Asked = Extract<Happened, { name: "accused" | "pointed" }>;

interface Open {
  dispute: bigint;
  device: string;
  /** What the contract wants to see. Null if it is the accuser's turn. */
  asked: Asked | null;
  /** The last ledger for whoever's turn it is. */
  deadline: number;
  /** Nothing more can be done until something happens in the contract. */
  isDone: boolean;
}

/** Which row of its work a device has to show. */
type Row = { layer: number; place: number };

/** Somebody who can do the work behind an answer to a contract again. `end` lets go of it. */
export interface Helper {
  worker: {
    defend(posted: Posted, lo: number): Promise<void>;
    show(...asked: Parameters<JudgeWorker["show"]>): Promise<ReturnType<JudgeWorker["show"]>>;
  };
  end(): void;
}

/**
 * Starts to listen. Returns what ends it. `help` is for work that a device does not remember, for example
 * because the page was loaded again.
 */
export function guard(chain: Chain, crew: Pick<Crew, "get">, help: () => Helper): () => void {
  const disputes = new Map<bigint, Open>();
  let isBusy = false;
  let isOver = false;

  /**
   * Takes one step after the other, the most urgent one first. The contract gives a device more time the
   * more disputes are open, so whoever answers in this order is never late.
   */
  async function work(): Promise<void> {
    if (isBusy) return;
    isBusy = true;
    while (disputes.size > 0 && !isOver) {
      const open = [...disputes.values()].filter(({ isDone }) => !isDone).sort((a, b) => a.deadline - b.deadline);
      const isLate = ({ deadline }: Open) => chain.ledger > deadline;
      // Whoever accused a device and does not go on loses the bond to it, but somebody has to say so.
      const next = open.find((one) => one.asked && !isLate(one)) ?? open.find((one) => !one.asked && isLate(one));
      const device = next && crew.get(next.device);
      if (!next) await chain.sleep(AGAIN);
      else if (!device) disputes.delete(next.dispute);
      else if (await (next.asked ? answer(chain, next.asked, device, help) : end(chain, next.dispute))) next.isDone = true;
      else await chain.sleep(AGAIN);
    }
    isBusy = false;
  }

  const stop = chain.watch((event) => {
    if (!("device" in event) || !("dispute" in event)) return;
    const { dispute, name } = event;
    const device = hex(event.device);
    if (!crew.get(device)) return;
    if (name === "closed") {
      disputes.delete(dispute);
      if (![...disputes.values()].some((other) => other.device === device)) void crew.get(device)?.worker.rest();
    } else {
      const asked = name === "shown" ? null : event;
      disputes.set(dispute, { dispute, device, asked, deadline: event.deadline, isDone: false });
      void work();
    }
  });
  return () => {
    isOver = true;
    stop();
  };
}

/** Shows the contract what it wants to see. False if that has to be tried again. */
async function answer(chain: Chain, asked: Asked, { worker }: OwnDevice, help: () => Helper): Promise<boolean> {
  try {
    const found = await chain.dispute(asked.dispute);
    if (!found) return true;
    const { lo, hi, position, work, session: id } = found;
    const session = sessionBytes({ network: chain.networkId, contract: chain.contractId, id });
    const entry = asked.name === "pointed" ? { layer: asked.layer, place: asked.place } : undefined;
    const shown = (await worker.explain({ session, lo, hi, position, work }, entry)) ?? (await redo(chain, found, help, entry));
    if (shown) await chain.show(asked.dispute, shown);
    else console.warn("This device cannot show what it did in dispute", asked.dispute);
    return true;
  } catch (error) {
    console.warn("An answer in dispute", asked.dispute, "did not get through:", error);
    // Anybody may answer for a device, so somebody else may have been first.
    return error instanceof Refusal;
  }
}

/** Works out again what a device should have done for a contract. Null if this is not about a contract, or if it did something else. */
async function redo(chain: Chain, { device, lo, position, session, work }: DisputeRecord, help: () => Helper, entry?: Row) {
  const found = isQuestion(session) ? await chain.session(session) : null;
  const model = found?.model && MODELS.find(({ id }) => id === hex(found.model!));
  const posted = model && (await readPosted(chain, session, modelBytes(model)));
  if (!posted) return null;
  const { worker, end } = help();
  try {
    await worker.defend(posted, lo);
    return await worker.show({ device, position, work }, entry);
  } finally {
    end();
  }
}

/** Ends a dispute that the accuser gave up, so the device gets the bond. False if that has to be tried again. */
async function end(chain: Chain, dispute: bigint): Promise<boolean> {
  try {
    if (await chain.dispute(dispute)) await chain.late(dispute);
    return true;
  } catch (error) {
    console.warn("Dispute", dispute, "could not be ended:", error);
    return error instanceof Refusal;
  }
}
