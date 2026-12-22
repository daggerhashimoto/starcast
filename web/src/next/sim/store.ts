import { useMemo, useSyncExternalStore } from "react";
import { createSigner, sha256, voucherPayload, ZERO, type Signer } from "./crypto";
import { costOf, estimate, USD } from "./money";
import { model } from "./models";
import { agentWork, scriptFor, tokenize } from "./scripts";
import { bisect, computeTrace, type Trace } from "./trace";
import type { Budget, Entry, Phase, Reply, SimState, Tamper, Units, Usage, Voucher } from "./types";

/** What a challenger puts down, and what the provider has staked. Both are $1 on Testnet. */
export const BOND: Units = USD;
export const STAKE: Units = USD;
/** 240 ledgers of about five seconds. */
export const WINDOW_MS = 240 * 5_000;
/** The browser signs a new total every eight tokens, as the live app does. */
const CADENCE = 8;
const TICK = 50;
/** Nobody has measured the wait for the first token, so every model gets the same one. */
const FIRST_TOKEN = 400;
/** Paces a model with no measured speed. Never show this number. */
const FALLBACK_SPEED = 60;

const HOUR = 3_600_000;
const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type AgentKind = keyof typeof agentWork;
interface AgentRun {
  kind: AgentKind;
  step: number;
  progress: number;
  paid: Units;
}
interface Run {
  tokens: string[];
  thinking: number;
  speed: number;
  emitted: number;
  signedAt: number;
  tamper: Tamper | null;
  queue: Promise<unknown>;
}

let epoch = 0;
let agentsOn = false;
let timer: ReturnType<typeof setInterval> | undefined;
let lastTick = 0;
const runs = new Map<string, Run>();
const agents = new Map<string, AgentRun>();
const traces = new Map<string, Trace>();
const signers = new Map<string, Promise<Signer | null>>();
const listeners = new Set<() => void>();
let state: SimState = seed();

function seed(): SimState {
  const now = Date.now();
  const example = (
    id: string,
    name: string,
    kind: AgentKind,
    modelId: string,
    [cap, spent]: [number, number],
    [requests, hours]: [number, number],
    step: number,
  ): Budget => {
    agents.set(id, { kind, step, progress: 0, paid: 0 });
    const createdAt = now - hours * HOUR;
    return {
      id,
      name,
      kind: "agent",
      cap: cap * USD,
      spent: Math.round(spent * USD),
      state: "active",
      modelId,
      task: agentWork[kind][step].task,
      requests,
      // An uneven climb, so the example line does not look drawn with a ruler.
      history: Array.from({ length: 40 }, (_, i) => {
        const f = i / 39;
        const wave = Math.sin(f * 9 + requests) * 0.035 * Math.sin(f * Math.PI);
        return { t: createdAt + f * hours * HOUR, spent: Math.round((f + wave) * spent * USD) };
      }),
      createdAt,
      publicKey: null,
      demo: false,
    };
  };
  const list: Budget[] = [
    {
      id: "chat",
      name: "Chat",
      kind: "you",
      cap: 5 * USD,
      spent: 0,
      state: "active",
      modelId: "qwen3-30b",
      task: null,
      requests: 0,
      history: [{ t: now, spent: 0 }],
      createdAt: now,
      publicKey: null,
      demo: false,
    },
    example("coding", "Coding agent", "coding", "gpt-6.2-sol", [2, 0.41], [38, 3], 0),
    // Close to its cap on purpose, so you can watch it stop.
    example("research", "Research agent", "research", "deepseek-v4-pro", [1, 0.985], [201, 7], 0),
    example("support", "Support agent", "support", "deepseek-flash", [0.5, 0.0312], [164, 5], 1),
  ];
  for (const budget of list) signers.set(budget.id, attachKey(budget.id));
  return {
    budgets: Object.fromEntries(list.map((b) => [b.id, b])),
    budgetOrder: list.map((b) => b.id),
    replies: {},
    entries: list
      .map((b): Entry => ({
        id: newId("e"),
        at: b.createdAt,
        kind: "fund",
        budgetId: b.id,
        amount: b.cap,
      }))
      .sort((a, b) => b.at - a.at),
    wallet: 20 * USD,
  };
}

/** Every budget has its own key, so stopping one agent never touches another. */
async function attachKey(budgetId: string) {
  const signer = await createSigner();
  if (state?.budgets[budgetId]) patchBudget(budgetId, { publicKey: signer?.publicKey ?? null });
  return signer;
}

let queued = false;
function commit(patch: Partial<SimState>) {
  state = { ...state, ...patch };
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    for (const listener of listeners) listener();
  });
}
function patchBudget(id: string, patch: Partial<Budget>) {
  commit({ budgets: { ...state.budgets, [id]: { ...state.budgets[id], ...patch } } });
}
function patchReply(id: string, patch: Partial<Reply>) {
  commit({ replies: { ...state.replies, [id]: { ...state.replies[id], ...patch } } });
}
function record(kind: Entry["kind"], budgetId: string, amount: Units, replyId?: string) {
  const entry: Entry = { id: newId("e"), at: Date.now(), kind, budgetId, amount, replyId };
  commit({ entries: [entry, ...state.entries] });
}

function spend(budgetId: string, delta: Units) {
  const budget = state.budgets[budgetId];
  const spent = budget.spent + delta;
  const now = Date.now();
  const last = budget.history.at(-1);
  const history =
    last && now - last.t < 500 ? budget.history : [...budget.history, { t: now, spent }].slice(-160);
  patchBudget(budgetId, { spent, history });
}

function sign(replyId: string, final?: { root: string }) {
  const run = runs.get(replyId);
  const { text, usage, cost, budgetId, vouchers } = state.replies[replyId];
  const at = epoch;
  const job = async () => {
    const signer = await signers.get(budgetId);
    const voucher: Omit<Voucher, "sig"> = {
      seq: (state.replies[replyId]?.vouchers.length ?? vouchers.length) + 1,
      tokens: usage.input + usage.cached + usage.thinking + usage.output,
      amount: cost.total,
      root: final?.root ?? ZERO,
      responseHash: await sha256(text.trim()),
    };
    const sig = signer ? await signer.sign(voucherPayload(budgetId, replyId, voucher)) : null;
    if (at !== epoch) return;
    patchReply(replyId, {
      vouchers: [...state.replies[replyId].vouchers, { ...voucher, sig }],
      publicKey: signer?.publicKey ?? null,
    });
  };
  if (!run) return job();
  run.queue = run.queue.then(job);
  return run.queue;
}

async function finish(replyId: string, phase: Extract<Phase, "done" | "stopped" | "capped">) {
  const run = runs.get(replyId);
  if (!run) return;
  runs.delete(replyId);
  const { text, modelId, budgetId, cost } = state.replies[replyId];
  const at = epoch;
  patchReply(replyId, { phase, endedAt: Date.now(), text: text.trimEnd() });
  const budget = state.budgets[budgetId];
  patchBudget(budgetId, {
    requests: budget.requests + 1,
    state: phase === "capped" ? "capped" : budget.state,
  });
  await run.queue;
  if (at !== epoch || cost.total === 0) return;
  if (model(modelId).tier === "relay") {
    await sign(replyId, { root: ZERO });
    if (at === epoch) patchReply(replyId, { proof: { state: "signed" } });
    return;
  }
  const trace = await computeTrace(await sha256(text.trim()), run.tamper);
  if (at !== epoch) return;
  traces.set(replyId, trace);
  patchReply(replyId, { layers: trace.claimed });
  await sign(replyId, { root: trace.root });
  if (at === epoch)
    patchReply(replyId, { proof: { state: "open", until: Date.now() + WINDOW_MS } });
}

function stepReply(replyId: string, run: Run, now: number) {
  const reply = state.replies[replyId];
  if (now - reply.startedAt < FIRST_TOKEN) return;
  const priced = model(reply.modelId);
  const firstTokenAt = reply.firstTokenAt ?? now;
  const total = Math.min(run.thinking + run.tokens.length, reply.maxOutput);
  const due = Math.min(total, 1 + Math.floor(((now - firstTokenAt) / 1000) * run.speed));
  const budget = state.budgets[reply.budgetId];
  const left = budget.cap - budget.spent + reply.cost.total;
  let { usage, cost, text } = reply;
  let capped = false;
  while (run.emitted < due) {
    const isThinking = run.emitted < run.thinking;
    const next: Usage = {
      ...usage,
      thinking: usage.thinking + (isThinking ? 1 : 0),
      output: usage.output + (isThinking ? 0 : 1),
    };
    const nextCost = costOf(priced, next);
    if (nextCost.total > left) {
      capped = true;
      break;
    }
    if (!isThinking) text += run.tokens[run.emitted - run.thinking];
    usage = next;
    cost = nextCost;
    run.emitted++;
  }
  spend(reply.budgetId, cost.total - reply.cost.total);
  patchReply(replyId, {
    usage,
    cost,
    text,
    firstTokenAt,
    phase: run.emitted < run.thinking ? "thinking" : "writing",
  });
  if (capped) void finish(replyId, "capped");
  else if (run.emitted >= total) void finish(replyId, "done");
  else if (run.emitted - run.signedAt >= CADENCE) {
    run.signedAt = run.emitted;
    void sign(replyId);
  }
}

function stepAgent(budgetId: string, run: AgentRun, elapsed: number) {
  const budget = state.budgets[budgetId];
  if (budget.state !== "active") return;
  const jobs = agentWork[run.kind];
  const job = jobs[run.step];
  const priced = model(budget.modelId);
  const speed = priced.speed ?? FALLBACK_SPEED;
  run.progress = Math.min(1, run.progress + (elapsed * speed) / 1000 / job.output);
  // The prompt is read first and the reply is written after, so most of the cost comes early.
  const read = Math.min(1, run.progress * 5);
  const cost = costOf(priced, {
    input: job.fresh * read,
    cached: job.context * read,
    thinking: 0,
    output: job.output * run.progress,
  }).total;
  const delta = cost - run.paid;
  if (budget.spent + delta > budget.cap) {
    patchBudget(budgetId, { state: "capped", task: null });
    return;
  }
  run.paid = cost;
  spend(budgetId, delta);
  if (run.progress < 1) return;
  Object.assign(run, { step: (run.step + 1) % jobs.length, progress: 0, paid: 0 });
  patchBudget(budgetId, { requests: budget.requests + 1, task: jobs[run.step].task });
}

function tick() {
  const now = Date.now();
  // A sleeping tab must not wake up and spend an hour at once.
  const elapsed = Math.min(1_000, now - lastTick);
  lastTick = now;
  for (const [id, run] of [...runs]) stepReply(id, run, now);
  if (agentsOn) for (const [id, run] of agents) stepAgent(id, run, elapsed);
  if (!runs.size && !agentsOn) {
    clearInterval(timer);
    timer = undefined;
  }
}
function wake() {
  if (timer) return;
  lastTick = Date.now();
  timer = setInterval(tick, TICK);
}

/** The example agents start spending once someone opens the control room. */
export function startAgents() {
  agentsOn = true;
  wake();
}

export interface SendOptions {
  budgetId: string;
  modelId: string;
  prompt: string;
  /** Most tokens the reply may use, thinking included. */
  maxOutput?: number;
  /** Tokens from earlier in the conversation, sent again with this message. */
  context?: number;
  /** Make the provider publish one wrong number. Only a checkable model can be caught. */
  tamper?: boolean;
}

/** Why this can't be sent, or null when it can. */
export function whyNot({ budgetId, modelId, prompt, context, maxOutput = 4_096 }: SendOptions) {
  const budget = state.budgets[budgetId];
  if (budget.state === "stopped") return "This budget is stopped.";
  if (budget.state === "capped") return "This budget is used up.";
  const { reading } = estimate(model(modelId), { prompt, context, maxOutput });
  return reading >= budget.cap - budget.spent ? "There isn’t enough left to read this." : null;
}

/** Starts a reply and returns its id, or null if `whyNot` has a reason. */
export function send(options: SendOptions): string | null {
  const { budgetId, modelId, prompt, context = 0, maxOutput = 4_096, tamper = false } = options;
  if (whyNot(options)) return null;
  const chosen = model(modelId);
  const { inputTokens, cachedTokens } = estimate(chosen, { prompt, context, maxOutput });
  const { reply, thinking } = scriptFor(prompt);
  const id = newId("r");
  const usage = { input: inputTokens, cached: cachedTokens, thinking: 0, output: 0 };
  runs.set(id, {
    tokens: tokenize(reply),
    thinking: chosen.thinks ? thinking : 0,
    speed: chosen.speed ?? FALLBACK_SPEED,
    emitted: 0,
    signedAt: 0,
    tamper: tamper && chosen.layers ? { layer: 3 + Math.floor(Math.random() * 42) } : null,
    queue: Promise.resolve(),
  });
  const fresh: Reply = {
    id,
    budgetId,
    modelId,
    prompt,
    text: "",
    phase: "reading",
    usage,
    cost: { input: 0, cached: 0, thinking: 0, output: 0, total: 0 },
    startedAt: Date.now(),
    firstTokenAt: null,
    endedAt: null,
    maxOutput,
    vouchers: [],
    layers: [],
    proof: { state: "pending" },
    tampered: tamper && !!chosen.layers,
    publicKey: null,
  };
  commit({ replies: { ...state.replies, [id]: fresh } });
  wake();
  return id;
}

export const stopReply = (id: string) => void finish(id, "stopped");

/**
 * Puts down a $1 bond and searches for the first layer the two sides disagree on. One round per
 * `pace` milliseconds. Watch `reply.proof` for progress. Does nothing once the time to dispute is up.
 */
export async function challenge(replyId: string, pace = 750) {
  const reply = state.replies[replyId];
  const trace = traces.get(replyId);
  if (!trace || reply?.proof.state !== "open" || state.wallet < BOND) return;
  if (Date.now() >= reply.proof.until) return;
  const at = epoch;
  const { budgetId, cost } = reply;
  commit({ wallet: state.wallet - BOND });
  record("challenge", budgetId, BOND, replyId);
  const { rounds } = bisect(trace);
  let lo = 0;
  let hi = trace.claimed.length - 1;
  patchReply(replyId, { proof: { state: "challenged", lo, hi, rounds: [] } });
  for (let i = 0; i < rounds.length; i++) {
    await wait(pace);
    if (at !== epoch) return;
    if (rounds[i].agree) lo = rounds[i].mid + 1;
    else hi = rounds[i].mid;
    patchReply(replyId, {
      proof: { state: "challenged", lo, hi, rounds: rounds.slice(0, i + 1) },
    });
  }
  await wait(pace);
  if (at !== epoch) return;
  const { mismatch } = trace;
  if (!mismatch) {
    patchReply(replyId, { proof: { state: "upheld", rounds, bond: BOND } });
    record("forfeit", budgetId, BOND, replyId);
    return;
  }
  const budget = state.budgets[budgetId];
  patchReply(replyId, {
    proof: { state: "refunded", rounds, mismatch, refund: cost.total, stake: STAKE, bond: BOND },
  });
  spend(budgetId, -cost.total);
  patchBudget(budgetId, { state: budget.state === "capped" ? "active" : budget.state });
  commit({ wallet: state.wallet + STAKE + BOND });
  record("refund", budgetId, cost.total, replyId);
  record("award", budgetId, STAKE, replyId);
}

export function createBudget({
  name,
  cap,
  modelId,
  kind = "agent",
  demo = false,
}: Pick<Budget, "name" | "cap" | "modelId"> & Partial<Pick<Budget, "kind" | "demo">>) {
  if (cap <= 0 || cap > state.wallet) return null;
  const id = newId("b");
  const now = Date.now();
  const budget: Budget = {
    id,
    name,
    kind,
    cap,
    spent: 0,
    state: "active",
    modelId,
    task: kind === "agent" ? agentWork.coding[0].task : null,
    requests: 0,
    history: [{ t: now, spent: 0 }],
    createdAt: now,
    publicKey: null,
    demo,
  };
  commit({
    budgets: { ...state.budgets, [id]: budget },
    budgetOrder: demo ? state.budgetOrder : [...state.budgetOrder, id],
    wallet: state.wallet - cap,
  });
  record("fund", id, cap);
  signers.set(id, attachKey(id));
  if (kind === "agent") agents.set(id, { kind: "coding", step: 0, progress: 0, paid: 0 });
  return id;
}

export function raiseCap(id: string, amount: Units) {
  const budget = state.budgets[id];
  if (amount <= 0 || amount > state.wallet) return;
  const run = agents.get(id);
  commit({ wallet: state.wallet - amount });
  patchBudget(id, {
    cap: budget.cap + amount,
    state: budget.state === "capped" ? "active" : budget.state,
    task: run ? agentWork[run.kind][run.step].task : budget.task,
  });
  record("raise", id, amount);
}

export function stopBudget(id: string) {
  for (const reply of Object.values(state.replies))
    if (reply.budgetId === id) void finish(reply.id, "stopped");
  patchBudget(id, { state: "stopped", task: null });
}
export function resumeBudget(id: string) {
  const { spent, cap } = state.budgets[id];
  const run = agents.get(id);
  if (spent >= cap) return;
  patchBudget(id, {
    state: "active",
    task: run ? agentWork[run.kind][run.step].task : null,
  });
}
/** Stops the budget and moves what is left back to the wallet. */
export function withdraw(id: string) {
  stopBudget(id);
  const { spent, cap } = state.budgets[id];
  if (cap === spent) return;
  commit({ wallet: state.wallet + cap - spent });
  patchBudget(id, { cap: spent });
  record("withdraw", id, cap - spent);
}

export function resetSim() {
  epoch++;
  runs.clear();
  agents.clear();
  traces.clear();
  signers.clear();
  commit(seed());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
/** The selector must return something already in the state, not a new array or object. */
export function useSim<T>(selector: (state: SimState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state));
}
export const getSim = () => state;

export const useBudget = (id: string) => useSim((s) => s.budgets[id]);
export const useReply = (id: string | null) =>
  useSim((s) => (id ? (s.replies[id] ?? null) : null));
/** Oldest first. */
export function useReplies(budgetId: string) {
  const replies = useSim((s) => s.replies);
  return useMemo(
    () => Object.values(replies).filter((r) => r.budgetId === budgetId),
    [replies, budgetId],
  );
}
