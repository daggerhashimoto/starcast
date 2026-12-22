import { useEffect, useState, useSyncExternalStore } from "react";
import {
  BOND,
  challenge,
  createBudget,
  encodeReceipt,
  getSim,
  receiptOf,
  resetSim,
  scripts,
  send,
  withdraw,
  type Reply,
  type Units,
} from "../sim";
import { paths } from "../route";

/** The wrong row depends on the reply, so a new question puts it somewhere else. */
const questions = [scripts[0].prompt, scripts[1].prompt];
/** $0.0005, so one short reply visibly drains the ribbon. */
const CAP: Units = 5_000;
const PACE = 900;

interface Run {
  budgetId: string;
  replyId: string;
  /** The person has moved on from the evidence to the money. */
  settled: boolean;
}

// Kept outside React so opening the receipt and coming back finds the demo where it was.
let run: Run | null = null;
const listeners = new Set<() => void>();
function set(next: Run | null) {
  run = next;
  for (const listener of listeners) listener();
}
export const useRun = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => run,
  );

export type Act = "idle" | "writing" | "open" | "search" | "result" | "money" | "dead";

/** Read off the simulation every time, so the page can't disagree with what happened. */
export function actOf(run: Run | null, reply: Reply | null): Act {
  if (!run || !reply) return "idle";
  const { state } = reply.proof;
  if (state === "open") return "open";
  if (state === "challenged") return "search";
  if (state === "refunded" || state === "upheld") return run.settled ? "money" : "result";
  return reply.phase === "stopped" && reply.cost.total === 0 ? "dead" : "writing";
}

export const canRun = (wallet: Units) => wallet >= BOND + CAP;
export const canChallenge = (wallet: Units) => wallet >= BOND;

function tidy() {
  if (!run) return;
  const { budgets, replies } = getSim();
  if (budgets[run.budgetId] && replies[run.replyId]?.proof.state !== "challenged")
    withdraw(run.budgetId);
}

export function startRun(tamper: boolean, sameQuestion = false) {
  const asked = questions.indexOf(getSim().replies[run?.replyId ?? ""]?.prompt);
  const prompt = questions[sameQuestion ? Math.max(0, asked) : (asked + 1) % questions.length];
  tidy();
  const budgetId = createBudget({
    name: "Demo",
    kind: "you",
    cap: CAP,
    modelId: "qwen3-30b",
    demo: true,
  });
  const replyId =
    budgetId && send({ budgetId, modelId: "qwen3-30b", prompt, tamper });
  set(budgetId && replyId ? { budgetId, replyId, settled: false } : null);
}
export const challengeRun = () => run && void challenge(run.replyId, PACE);
export const settleRun = () => run && set({ ...run, settled: true });
export function leaveRun() {
  tidy();
  set(null);
}
export function startOver() {
  resetSim();
  set(null);
}

/** null until it is ready, or for good if this browser can't sign. */
export function useReceiptLink(reply: Reply | null, wanted: boolean) {
  const [link, setLink] = useState<string | null>(null);
  useEffect(() => {
    // The demo's question and answer are scripted, so there is nothing private to leave out.
    const data = wanted && reply ? receiptOf(reply, { prompt: true, text: true }) : null;
    if (!data) return;
    let current = true;
    void encodeReceipt(data).then((encoded) => current && setLink(paths.receipt(encoded)));
    return () => {
      current = false;
      setLink(null);
    };
  }, [reply, wanted]);
  return link;
}

/** Seconds until `until`, ticking. */
export function useSecondsLeft(until: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  return Math.max(0, Math.ceil((until - now) / 1_000));
}

const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
/** Counts 0 to `total`, one every `ms`. Starts at the end when motion is reduced. */
export function useSteps(total: number, ms: number) {
  const [step, setStep] = useState(() => (still() ? total : 0));
  useEffect(() => {
    if (step >= total) return;
    const timer = setTimeout(() => setStep(step + 1), ms);
    return () => clearTimeout(timer);
  }, [step, total, ms]);
  return step;
}
