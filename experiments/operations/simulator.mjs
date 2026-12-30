/** No network or wallet code. Atomic effects are independent from the worker's SQLite transaction. */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CAPABILITY, checkDocument, checkTime, digest, requireThat, verifyOrder } from "./terms.mjs";

export function transaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function connect(dir, name, creating) {
  const path = join(dir, name + ".sqlite");
  requireThat(creating || existsSync(path), "Missing offline state — restore both databases");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
  return db;
}

function store(dir, name, seller, testnet, instance) {
  const db = connect(dir, name, !!instance);
  try {
    const domain = digest(testnet ? [CAPABILITY, seller, name, testnet.binding] : [CAPABILITY, seller, name]);
    if (instance) {
      db.exec("CREATE TABLE identity (instance TEXT PRIMARY KEY, domain TEXT NOT NULL) STRICT");
      db.prepare("INSERT INTO identity VALUES (?, ?)").run(instance, domain);
    }
    const scope = db.prepare("SELECT * FROM identity").get();
    requireThat(scope?.domain === domain, "Wrong seller, asset, capability or database");
    return { db, instance: scope.instance };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Fresh private directory only. Reopening never mints a second balance or clears a payment. */
export function initialize(dir, { buyer, seller, balance = 10_000, testnet }) {
  requireThat([buyer, seller].every(id => typeof id === "string" && /^[\w-]{43}$/.test(id)) &&
    buyer !== seller && Number.isSafeInteger(balance) && balance >= 0 && balance <= 1_000_000_000,
  "Invalid fixture allocation");
  if (testnet) requireThat(testnet.binding.buyer === buyer && testnet.binding.seller === seller,
    "Wrong Testnet rehearsal parties");
  mkdirSync(dir, { mode: 0o700 });
  const instance = randomUUID();
  const { db: jobs } = store(dir, "jobs", seller, testnet, instance);
  try {
    jobs.exec("CREATE TABLE jobs (job_id TEXT PRIMARY KEY, record TEXT NOT NULL) STRICT");
  } finally { jobs.close(); }

  const { db } = store(dir, "simulator", seller, testnet, instance);
  try {
    transaction(db, () => {
      db.exec(`
        CREATE TABLE accounts (id TEXT PRIMARY KEY, balance INTEGER NOT NULL CHECK(balance >= 0)) STRICT;
        CREATE TABLE payments (
          job_id TEXT PRIMARY KEY, order_hash TEXT NOT NULL, buyer TEXT NOT NULL REFERENCES accounts(id),
          held INTEGER NOT NULL CHECK(held BETWEEN 1 AND 5000), charged INTEGER, returned INTEGER,
          accepted INTEGER NOT NULL DEFAULT 0 CHECK(accepted IN (0, 1)),
          CHECK((charged IS NULL AND returned IS NULL) OR
            (charged IS NOT NULL AND returned IS NOT NULL AND charged >= 0 AND returned >= 0 AND charged + returned = held))
        ) STRICT;
        CREATE TABLE transfers (
          job_id TEXT NOT NULL REFERENCES payments(job_id), kind TEXT NOT NULL CHECK(kind IN ('hold', 'settle', 'refund')),
          stroops INTEGER NOT NULL CHECK(stroops > 0), PRIMARY KEY(job_id, kind)
        ) STRICT;
        CREATE TABLE provider (
          job_id TEXT PRIMARY KEY REFERENCES payments(job_id), order_hash TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('running', 'completed', 'failed', 'cancelled')),
          completed_at INTEGER, result TEXT
        ) STRICT;
      `);
      testnet?.initialize(db);
      db.prepare("INSERT INTO accounts VALUES (?, ?), (?, 0)").run(buyer, balance, seller);
    });
  } finally { db.close(); }
  return instance;
}

export function reopen(dir, seller, testnet) {
  const jobs = store(dir, "jobs", seller, testnet);
  let other;
  try {
    other = store(dir, "simulator", seller, testnet);
    requireThat(jobs.instance === other.instance, "Databases belong to different offline experiments");
    return { jobs: jobs.db, simulator: new Simulator(other.db, seller, jobs.instance, testnet) };
  } catch (error) {
    jobs.db.close();
    other?.db.close();
    throw error;
  }
}

function stats(page) {
  return {
    characters: [...page].length,
    words: (page.match(/\S+/gu) ?? []).length,
    lines: page.split(/\r\n?|\n/u).length,
  };
}

class Simulator {
  constructor(db, seller, ledger, testnet) {
    this.db = db;
    this.seller = seller;
    this.ledger = ledger;
    this.testnet = testnet;
  }

  payment(order) {
    const row = this.db.prepare("SELECT * FROM payments WHERE job_id = ?").get(order.quote.fields.job_id);
    requireThat(!row || row.order_hash === digest(order), "Conflicting payment");
    if (row && this.testnet) row.evidence = this.testnet.verify(this.db, order, row);
    return row;
  }

  reserve(order, now) {
    return transaction(this.db, () => {
      const q = verifyOrder(order, this.seller, this.ledger);
      const existing = this.payment(order);
      if (existing) return existing;
      checkTime(q, now);
      const hold = Number(order.authorization.fields.hold_stroops);
      const changed = this.db.prepare("UPDATE accounts SET balance = balance - ? WHERE id = ? AND balance >= ?")
        .run(hold, q.buyer, hold);
      if (!changed.changes) return null;
      this.db.prepare("INSERT INTO payments (job_id, order_hash, buyer, held) VALUES (?, ?, ?, ?)").run(q.job_id, digest(order), q.buyer, hold);
      this.db.prepare("INSERT INTO transfers VALUES (?, 'hold', ?)").run(q.job_id, hold);
      this.testnet?.record(this.db, order, now);
      return this.payment(order);
    });
  }

  /** A single transfer decision atomically pays the fixed price and returns any excess. */
  finalize(order, success, now) {
    return transaction(this.db, () => {
      const q = verifyOrder(order, this.seller, this.ledger);
      const payment = this.payment(order);
      const charge = success ? Number(q.fixed_stroops) : 0;
      requireThat(payment && (payment.charged === null || payment.charged === charge), "Conflicting final transfer");
      if (payment.charged !== null) return payment;
      const returned = payment.held - charge;
      this.db.prepare("UPDATE payments SET charged = ?, returned = ? WHERE job_id = ?").run(charge, returned, q.job_id);
      for (const [account, kind, value] of [[this.seller, "settle", charge], [q.buyer, "refund", returned]]) {
        if (!value) continue;
        this.db.prepare("UPDATE accounts SET balance = balance + ? WHERE id = ?").run(value, account);
        this.db.prepare("INSERT INTO transfers VALUES (?, ?, ?)").run(q.job_id, kind, value);
      }
      this.testnet?.record(this.db, order, now, charge, payment.evidence.hold_hash);
      return this.payment(order);
    });
  }

  provider(order) {
    const row = this.db.prepare("SELECT * FROM provider WHERE job_id = ?").get(order.quote.fields.job_id);
    requireThat(Number(!!row) === this.payment(order)?.accepted, "Lost provider history");
    requireThat(!row || row.order_hash === digest(order), "Conflicting provider operation");
    return row;
  }

  /** The fixture accepts a document once, retains statistics only and completes on a later tick. */
  dispatch(order, document) {
    return transaction(this.db, () => {
      const q = verifyOrder(order, this.seller, this.ledger);
      checkDocument(q, document);
      requireThat(this.payment(order)?.charged === null, "Work requires a live hold");
      if (!this.provider(order)) {
        const result = { request_hash: q.request_hash, statistics: document.pages.map(stats) };
        this.db.prepare("INSERT INTO provider VALUES (?, ?, 'running', NULL, ?)").run(q.job_id, digest(order), JSON.stringify(result));
        this.db.prepare("UPDATE payments SET accepted = 1 WHERE job_id = ?").run(q.job_id);
      }
    });
  }

  finish(order, state, now) {
    requireThat(["completed", "cancelled", "failed"].includes(state), "Unsupported completion");
    return transaction(this.db, () => {
      const row = this.provider(order);
      if (row?.state === "running") {
        this.db.prepare("UPDATE provider SET state = ?, completed_at = ?, result = ? WHERE job_id = ?")
          .run(state, now, state === "completed" ? row.result : null, row.job_id);
      }
      return this.provider(order);
    });
  }

  audit() {
    return transaction(this.db, () => ({
      accounts: Object.fromEntries(this.db.prepare("SELECT * FROM accounts").all().map(row => [row.id, row.balance])),
      transfers: this.db.prepare("SELECT * FROM transfers ORDER BY rowid").all().map(row => ({ ...row })),
      outstanding: this.db.prepare("SELECT coalesce(sum(held), 0) AS amount FROM payments WHERE charged IS NULL").get().amount,
      provider_jobs: this.db.prepare("SELECT count(*) AS n FROM provider").get().n,
    }));
  }
}
