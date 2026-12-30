/** Single-host lab. Public calls carry signed buyer messages. Worker operations are process-local. */
import {
  CAPABILITY, checkDocument, checkTicket, checkTime, digest, requireThat, validateResult, verifyOrder,
} from "./terms.mjs";
import { initialize, reopen, transaction } from "./simulator.mjs";

export { initialize };
const terminal = new Set(["paid", "refunded", "declined", "expired", "cancelled"]);
const active = new Set(["reserving", "queued", "dispatching", "running", "stopping", "settling", "refunding"]);
const transferring = phase => phase === "settling" || phase === "refunding";
const summary = job => ({ job_id: job.order.quote.fields.job_id, phase: job.phase });

export class OperationLab {
  #db;
  #sim;
  #seller;
  #now;
  #fault;

  constructor(dir, { seller, now = () => Math.floor(Date.now() / 1000), fault = () => {}, testnet }) {
    const { jobs, simulator } = reopen(dir, seller, testnet);
    this.#db = jobs;
    this.#sim = simulator;
    this.#seller = seller;
    this.#now = now;
    this.#fault = fault;
  }

  close() {
    this.#db.close();
    this.#sim.db.close();
  }

  discover() {
    return { status: 402, simulation: true, capability: CAPABILITY, seller: this.#seller, ledger: this.#sim.ledger };
  }

  #read(id) {
    const row = this.#db.prepare("SELECT record FROM jobs WHERE job_id = ?").get(id);
    requireThat(row, "Unknown job");
    const job = JSON.parse(row.record);
    const q = verifyOrder(job.order, this.#seller, this.#sim.ledger);
    requireThat(q.job_id === id && (terminal.has(job.phase) || active.has(job.phase)), "Invalid stored job");
    if (job.phase === "settling" || job.phase === "paid") validateResult(q, job.result);
    if (job.phase === "paid" || job.phase === "refunded") {
      const paid = this.#sim.payment(job.order);
      requireThat(paid && paid.charged === (job.phase === "paid" ? Number(q.fixed_stroops) : 0) &&
        String(paid.held) === job.payment.held_stroops && String(paid.charged) === job.payment.charged_stroops &&
        String(paid.returned) === job.payment.returned_stroops &&
        JSON.stringify(paid.evidence) === JSON.stringify(job.payment.evidence), "Lost final transfer record");
    }
    return job;
  }

  /** Commit intent separately from effects. Keep each local decision under one SQLite writer. */
  #change(id, update) {
    return transaction(this.#db, () => {
      const job = this.#read(id);
      const previous = JSON.stringify(job);
      update(job, job.order.quote.fields, this.#now());
      const current = JSON.stringify(job);
      if (current !== previous) this.#db.prepare("UPDATE jobs SET record = ? WHERE job_id = ?").run(current, id);
      return job;
    });
  }

  submit(order, document) {
    const q = verifyOrder(order, this.#seller, this.#sim.ledger);
    checkDocument(q, document);
    const created = transaction(this.#db, () => {
      const row = this.#db.prepare("SELECT record FROM jobs WHERE job_id = ?").get(q.job_id);
      if (row) {
        requireThat(digest(JSON.parse(row.record).order) === digest(order), "Idempotency conflict");
        return false;
      }
      checkTime(q, this.#now());
      const job = {
        order, phase: "reserving", reason: null, result: null, payment: null,
        confirmed_hold: null, provider_accepted: false,
      };
      this.#db.prepare("INSERT INTO jobs VALUES (?, ?)").run(q.job_id, JSON.stringify(job));
      return true;
    });
    if (created) this.#fault("reserve_intent");
    return this.reconcile(q.job_id);
  }

  status(request) {
    const job = this.#read(request.fields.job_id);
    checkTicket("status", request, job.order, this.#now());
    // A failed confirmation is unknown. Never describe an unconfirmed payment as zero or paid.
    return {
      ...summary(job), reason: job.reason, payment: job.payment,
      confirmed_hold_stroops: job.confirmed_hold, complete_by: job.order.quote.fields.complete_by,
      result: job.phase === "paid" ? job.result : null,
      result_hash: job.phase === "paid" ? digest([digest(job.order), job.result]) : null,
    };
  }

  cancel(request) {
    const id = request.fields.job_id;
    this.#change(id, (job, _q, now) => {
      checkTicket("cancel", request, job.order, now);
      if (terminal.has(job.phase) || transferring(job.phase) || job.phase === "stopping") return;
      job.phase = "stopping";
      job.reason = "cancelled";
    });
    return this.reconcile(id);
  }

  /** Trusted local worker. An absent dispatch needs the original, digest-checked document. */
  dispatch(id, document) {
    const intent = this.#change(id, (job, q) => {
      checkDocument(q, document);
      if (job.phase === "queued") job.phase = "dispatching";
    });
    if (intent.phase === "dispatching") this.#fault("dispatch_intent");
    return this.#advance(id, document);
  }

  /** Complete a previously accepted fixture task. Real providers require their own trusted status adapter. */
  complete(id, outcome = "completed") {
    requireThat(["completed", "failed"].includes(outcome), "Invalid provider outcome");
    this.#change(id, (job, q, now) => {
      if (job.phase !== "running" || now >= q.complete_by) return;
      this.#sim.finish(job.order, outcome, now);
      this.#fault("provider_completed");
    });
    return this.reconcile(id);
  }

  #step(job, q, now, document) {
    if (terminal.has(job.phase)) return;
    requireThat(Number.isSafeInteger(now) && now >= q.issued_at, "Clock before admission");
    const { order } = job;
    this.#fault("payment_lookup");
    let payment = this.#sim.payment(order);
    if (transferring(job.phase)) {
      const success = job.phase === "settling";
      requireThat(payment, "Missing hold");
      if (payment.charged === null) {
        payment = this.#sim.finalize(order, success, now);
        this.#fault(success ? "settled" : "refunded");
      }
      const held = Number(order.authorization.fields.hold_stroops);
      requireThat(payment.held === held && payment.charged === (success ? Number(q.fixed_stroops) : 0) &&
        payment.returned === held - payment.charged, "Unconfirmed final payment");
      job.phase = success ? "paid" : "refunded";
      job.payment = {
        held_stroops: String(held), charged_stroops: String(payment.charged), returned_stroops: String(payment.returned),
        ...(payment.evidence ? { evidence: payment.evidence } : {}),
      };
      return;
    }
    if (!payment) {
      requireThat(job.confirmed_hold === null && (job.phase === "reserving" || job.phase === "stopping"), "Missing hold");
      if (job.phase === "stopping" || now >= q.expires_at) {
        job.phase = job.phase === "stopping" ? "cancelled" : "expired";
        return;
      }
      payment = this.#sim.reserve(order, now);
      if (!payment) {
        job.phase = "declined";
        job.reason = "insufficient_balance";
        return;
      }
      this.#fault("reserved");
    }
    requireThat(payment.charged === null && String(payment.held) === order.authorization.fields.hold_stroops,
      "Unexpected final transfer or hold");
    job.confirmed_hold = String(payment.held);
    const stopping = job.phase === "stopping" || now >= q.complete_by;
    this.#fault("provider_lookup");
    let provider = this.#sim.provider(order);
    requireThat(provider || !job.provider_accepted, "Lost provider history");
    if (!provider && !stopping && job.phase === "dispatching" && document) {
      this.#sim.dispatch(order, document);
      this.#fault("provider_accepted");
      provider = this.#sim.provider(order);
    }
    if (provider) job.provider_accepted = true;
    if (stopping && provider?.state === "running") {
      provider = this.#sim.finish(order, "cancelled", now);
      this.#fault("provider_cancelled");
    }
    if (!provider && !stopping) {
      job.phase = "queued";
      return;
    }
    if (provider?.state === "running") {
      job.phase = "running";
      return;
    }
    // A completion committed before cancellation/expiry wins even if its reply was lost.
    if (provider?.state === "completed" && Number.isSafeInteger(provider.completed_at) &&
        provider.completed_at >= q.issued_at && provider.completed_at < q.complete_by) {
      try {
        const result = JSON.parse(provider.result);
        validateResult(q, result);
        job.result = result;
        job.phase = "settling";
        job.reason = null;
        return;
      } catch {
        job.reason = "invalid_result";
      }
    } else if (provider?.state === "failed") {
      job.reason = "provider_failed";
    }
    job.phase = "refunding";
    job.reason ??= "expired";
  }

  #advance(id, document) {
    const job = this.#change(id, (record, q, now) => this.#step(record, q, now, document));
    if (!transferring(job.phase)) return summary(job);
    this.#fault(job.phase === "settling" ? "settlement_intent" : "refund_intent");
    return summary(this.#change(id, (record, q, now) => this.#step(record, q, now)));
  }

  reconcile(id) { return this.#advance(id); }

  /** Restart sweep. Failure to observe one job must not strand other buyers' refunds. */
  recover() {
    return this.#db.prepare("SELECT job_id FROM jobs ORDER BY rowid").all().map(({ job_id }) => {
      try { return this.reconcile(job_id); }
      catch { return { job_id, phase: "requires_review" }; }
    });
  }

  audit() { return this.#sim.audit(); }
}
