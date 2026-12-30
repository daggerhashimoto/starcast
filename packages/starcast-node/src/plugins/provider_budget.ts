/** Private operator expenses. All amounts are integer millionths of a real USD. */
import { createHash, randomBytes } from "node:crypto";
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { readText, withWriter, writePrivate } from "../local_state.js";
import { PluginError } from "../plugin.js";

export type ExpenseSource = "local_test" | "private_trial" | "unclassified";
export type ExpenseOutcome = "completed" | "refused" | "cancelled" | "failed" | "meter_failed" | "late_error";

export interface Charge {
  outcome: ExpenseOutcome;
  actual_micro: string | null;
  upstream_id: string | null;
  finished_at: string;
}

export interface Expense {
  attempt_id: string;
  started_at: string;
  source: ExpenseSource;
  channel_id: string | null;
  request_id: string | null;
  held_micro: string;
  charge?: Charge;
  resolution?: { actual_micro: string; evidence: string; reconciled_at: string };
}

interface Ledger {
  version: 1;
  /** Total reserved by an older installation before there was a journal. */
  legacy: Record<string, string>;
  attempts: Expense[];
}

export interface BudgetStatus {
  utc_day: string;
  reset_at: string;
  limit_micro: string;
  committed_micro: string;
  held_micro: string;
  available_micro: string;
  probe_limit_micro: string;
  probe_used_micro: string;
  unresolved: number;
  requires_review: number;
  attempts: Expense[];
}

export interface ExpenseContext {
  source?: ExpenseSource;
  channelId?: string;
  requestId?: string;
}

const active = new Set<string>();
const dayOf = (iso: string) => iso.slice(0, 10);
const amount = (value: string) => {
  if (typeof value !== "string" || !/^\d{1,40}$/.test(value)) throw new Error("Invalid provider spend total");
  return BigInt(value);
};
const charged = (attempt: Expense) => attempt.resolution?.actual_micro ?? attempt.charge?.actual_micro ?? null;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** One durable authority per provider. The previous .micro files remain conservative cross-checks. */
export class ProviderBudget {
  #initialized = false;

  constructor(
    readonly directory: string,
    private readonly limit: bigint,
    private readonly probeLimit = 0n,
    private readonly now: () => number = Date.now,
  ) {
    if (limit <= 0n || probeLimit < 0n || probeLimit > limit) throw new Error("Invalid provider budget");
  }

  #date(): string {
    return new Date(this.now()).toISOString();
  }

  /** Provision a new budget only as part of a deliberate first start. */
  async initialize(): Promise<void> {
    await withWriter(this.directory, "budget", async () => {
      const ledger = await this.#read();
      if (await readText(join(this.directory, "attempts.json")) === null) {
        await writePrivate(join(this.directory, "attempts.json"), JSON.stringify(ledger));
      }
      await writePrivate(join(this.directory, "initialized"), "1");
      this.#initialized = true;
    });
  }

  async requireState(): Promise<void> {
    const file = await stat(join(this.directory, "attempts.json")).catch(() => null);
    if (!file?.isFile() || !file.size || await readText(join(this.directory, "initialized")) !== "1") {
      throw new Error("Missing provider journal. Check the data mount and restore the seller backup.");
    }
    this.#initialized = true;
  }

  async #read(): Promise<Ledger> {
    const saved = await readText(join(this.directory, "attempts.json"));
    const marker = await readText(join(this.directory, "initialized"));
    if ((marker !== null && marker !== "1") || (this.#initialized && marker === null)) {
      throw new Error("Missing or invalid provider initialization marker");
    }
    const pendingPath = join(this.directory, "pending.json");
    const raw = await readText(pendingPath);
    const pending = raw === null ? null : JSON.parse(raw);
    if (raw !== null && (pending?.version !== 1 || !/^\d{4}-\d\d-\d\d$/.test(pending.day) ||
        !/^[0-9a-f]{64}$/.test(pending.digest))) throw new Error("Invalid provider journal transition");
    const files = (await readdir(this.directory)).filter((name) => /^\d{4}-\d\d-\d\d\.micro$/.test(name));
    const previous: Record<string, string> = {};
    for (const file of files) previous[dayOf(file)] = amount((await readText(join(this.directory, file)))!).toString();
    if (saved === null) {
      if (marker !== null) throw new Error("Missing provider journal");
      return { version: 1, legacy: previous, attempts: [] };
    }
    const data: Ledger = JSON.parse(saved);
    if (data.version !== 1 || !Array.isArray(data.attempts) || !data.legacy) throw new Error("Invalid provider journal");
    const totals = new Map(Object.entries(data.legacy).map(([day, value]) => [day, amount(value)]));
    const ids = new Set<string>();
    for (const row of data.attempts) {
      if (!/^[a-f0-9]{32}$/.test(row.attempt_id) || ids.has(row.attempt_id) ||
          new Date(row.started_at).toISOString() !== row.started_at ||
          !["unclassified", "local_test", "private_trial"].includes(row.source)) throw new Error("Invalid provider attempt");
      ids.add(row.attempt_id);
      const day = dayOf(row.started_at);
      const value = charged(row);
      if (amount(row.held_micro) === 0n) throw new Error("Invalid provider hold");
      totals.set(day, (totals.get(day) ?? 0n) + amount(value ?? row.held_micro));
    }
    // The primary journal was durably replaced, but the process may have stopped before
    // updating its daily cross-check. Repair exactly the day named in this transition.
    if (pending && pending.digest === digest(saved)) {
      const day = pending.day as string;
      const sum = totals.get(day);
      if (sum === undefined) throw new Error("Invalid provider journal transition");
      await writePrivate(join(this.directory, day + ".micro"), String(sum));
      previous[day] = String(sum);
      if (marker === null) await writePrivate(join(this.directory, "initialized"), "1");
    }
    if (totals.size !== Object.keys(previous).length || [...totals].some(([day, sum]) => previous[day] !== String(sum))) {
      throw new Error("Provider journal discrepancy. Reconcile the original window before spending.");
    }
    if (pending) await unlink(pendingPath);
    return data;
  }

  #summary(ledger: Ledger, day: string): BudgetStatus {
    let committed = amount(ledger.legacy[day] ?? "0");
    let held = 0n;
    let probes = 0n;
    let unresolved = 0;
    let review = 0;
    for (const row of ledger.attempts) {
      const actual = charged(row);
      const hold = amount(row.held_micro);
      if (actual === null) unresolved++;
      if (!row.resolution && (
        (actual === null && !active.has(row.attempt_id)) ||
        (actual !== null && amount(actual) > hold) ||
        row.charge?.outcome === "meter_failed" || row.charge?.outcome === "late_error"
      )) review++;
      if (dayOf(row.started_at) !== day) continue;
      if (actual === null) held += hold;
      else committed += amount(actual);
      if (row.source === "local_test") probes += amount(actual ?? row.held_micro);
    }
    const remaining = this.limit - committed - held;
    const tomorrow = new Date(day + "T00:00:00.000Z");
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    return {
      utc_day: day, reset_at: tomorrow.toISOString(),
      limit_micro: String(this.limit), committed_micro: String(committed), held_micro: String(held),
      available_micro: String(review || remaining < 0n ? 0n : remaining),
      probe_limit_micro: String(this.probeLimit), probe_used_micro: String(probes),
      unresolved, requires_review: review, attempts: ledger.attempts,
    };
  }

  async #save(ledger: Ledger, day: string): Promise<void> {
    const report = this.#summary(ledger, day);
    const saved = JSON.stringify(ledger);
    const pending = join(this.directory, "pending.json");
    await writePrivate(pending, JSON.stringify({ version: 1, day, digest: digest(saved) }));
    await writePrivate(join(this.directory, "attempts.json"), saved);
    await writePrivate(join(this.directory, day + ".micro"), String(BigInt(report.committed_micro) + BigInt(report.held_micro)));
    await writePrivate(join(this.directory, "initialized"), "1");
    this.#initialized = true;
    await unlink(pending);
  }

  status(): Promise<BudgetStatus> {
    return withWriter(this.directory, "budget", async () => this.#summary(await this.#read(), dayOf(this.#date())));
  }

  async canHold(value: bigint): Promise<boolean> {
    return value > 0n && value <= BigInt((await this.status()).available_micro);
  }

  /** Record before dispatch. A stop without a terminal charge leaves the original amount reserved. */
  async hold(value: bigint, context: ExpenseContext = {}) {
    const id = randomBytes(16).toString("hex");
    await withWriter(this.directory, "budget", async () => {
      const ledger = await this.#read();
      const started = this.#date();
      const day = dayOf(started);
      const status = this.#summary(ledger, day);
      if (value <= 0n || value > BigInt(status.available_micro)) {
        throw new PluginError("The seller's daily budget is full or needs reconciliation", false);
      }
      if (context.source === "local_test" && value + BigInt(status.probe_used_micro) > this.probeLimit) {
        throw new PluginError("No approved probe budget remains", false);
      }
      ledger.attempts.push({
        attempt_id: id, started_at: started, held_micro: String(value),
        source: context.source ?? "unclassified", request_id: context.requestId ?? null,
        channel_id: context.channelId ?? null,
      });
      await this.#save(ledger, day);
      active.add(id);
    });
    const finish = async (actual: bigint | null, outcome: ExpenseOutcome = "completed", upstreamId: string | null = null) => {
      try {
        await withWriter(this.directory, "budget", async () => {
          const ledger = await this.#read();
          const row = ledger.attempts.find((attempt) => attempt.attempt_id === id);
          if (!row || row.resolution || row.charge) throw new Error("Unknown or already finalized provider attempt");
          if (actual !== null && actual < 0n) throw new Error("Invalid provider charge");
          row.charge = {
            actual_micro: actual?.toString() ?? null, outcome, finished_at: this.#date(),
            upstream_id: upstreamId && /^[A-Za-z0-9-]{8,80}$/.test(upstreamId) ? upstreamId : null,
          };
          await this.#save(ledger, dayOf(row.started_at));
        });
      } finally {
        active.delete(id);
      }
    };
    return { id, finish };
  }

  /** The original charge is retained even when a later invoice corrects it. */
  async reconcile(id: string, actual: bigint, evidence: string): Promise<void> {
    if (actual < 0n || !/^[A-Za-z0-9._-]{3,48}$/.test(evidence)) throw new Error("Supply an invoice reference and integer cost");
    await withWriter(this.directory, "budget", async () => {
      const ledger = await this.#read();
      const row = ledger.attempts.find((attempt) => attempt.attempt_id === id);
      if (!row || row.resolution || active.has(id)) throw new Error("Unknown, active or already reconciled attempt");
      row.resolution = { actual_micro: String(actual), evidence, reconciled_at: this.#date() };
      await this.#save(ledger, dayOf(row.started_at));
    });
  }
}
