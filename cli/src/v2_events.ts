/** Opt-in gateway notifications. Queue a narrow projection of local transitions and send it
 * outside the transaction. A delivery never contains a prompt, key, account or channel ID. */
import { createHmac } from "node:crypto";
import { lookup } from "node:dns";
import { request } from "node:https";
import { isIP } from "node:net";
import { BudgetJournal } from "./v2_journal.js";
import { MarketError, MarketStore, randomHex, sameDigest } from "./v2_market_store.js";
import { classifyHost, readBaseUrl } from "./v2_protocol.js";
import { type Actor, type Deliver, localOperator } from "./v2_workspace.js";
import { readHex, readInteger, readRecord } from "./v2_wire.js";

const REMEDY = {
  unknown_charge: "Inspect Activity and reconcile any late receipts before retrying.",
  no_coverage: "Run diagnose and review current terms for the selected sellers.",
  expiring_key: "Issue a replacement before expiry, test it, then revoke the old key.",
  budget_blocked: "Check available UTC limits and outstanding requests before retrying.",
};
type Reason = keyof typeof REMEDY;
interface Alert { project: string; tool: string; kind: Reason; opened: number; required: string | null }
interface Hook {
  project: string; scope: string; url: string; secret: string;
  previous: string | null; overlap_until: number | null; since_id: number; sequence: number;
}
interface Queued { id: string; project: string; body: string; tries: number; retry_at: number; status: string }
interface Update { id: number; kind: string; at: number }
const kinds = new Set(["hook_test", "key_issued", "key_rotated", "key_revoked", "budget_changed",
  "member_removed", "ownership_transferred", ...Object.keys(REMEDY).flatMap((r) => ["opened_" + r, "resolved_" + r])]);
const invalid = () => new MarketError("invalid_event", "Check the event signature, timestamp, body and scope.");
const WINDOW_MS = 5 * 60_000;
const MAX_ATTEMPTS = 6;
export type Poster = (url: string, body: string, signature: string) => Promise<boolean>;

function endpoint(raw: string): URL {
  readBaseUrl(raw, "--url", { allowLocal: false });
  const url = new URL(raw);
  if (isIP(url.hostname) || url.hostname.startsWith("[") || url.port || raw.length > 1024) {
    throw new MarketError("invalid_target", "Use HTTPS with a public DNS name and the standard port.");
  }
  return url;
}

/** Resolve inside the HTTPS connection. Reject mixed public/private answers, keep TLS hostname
 * checks, do not follow redirects, do not read or forward remote failure text. */
export const postEvent: Poster = (raw, body, signature) => new Promise((resolve) => {
  const req = request(endpoint(raw), {
    method: "POST", agent: false, signal: AbortSignal.timeout(8_000),
    headers: {
      "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
      "User-Agent": "Starcast-Events/1", "Starcast-Signature": signature,
    },
    lookup(hostname, options, done) {
      lookup(hostname, { all: true }, (error, addresses) => {
        if (error || !addresses.length || addresses.some((a) => classifyHost(a.address) !== "public")) {
          done(error ?? new Error("Public HTTPS host required."), "", 0);
        } else if (options.all) done(null, addresses);
        else done(null, addresses[0].address, addresses[0].family);
      });
    },
  }, (response) => {
    const status = response.statusCode ?? 0;
    response.destroy();
    resolve(status >= 200 && status < 300);
  });
  req.on("error", () => resolve(false));
  req.end(body);
});

function mac(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(String(timestamp)).update(".").update(body).digest("hex");
}

/** A reference consumer. Verify the original bytes before parsing JSON, commit each event ID
 * once, and never replace a newer view with an older delivery. Delayed events stay in history. */
export function receiveEvent(db: MarketStore, secret: string, body: string, signature: string, now = Date.now()) {
  const fields = /^t=([0-9]{1,12}),v1=([a-f0-9]{64})(?:,v1=([a-f0-9]{64}))?$/.exec(signature);
  if (!fields || !/^sch_[a-f0-9]{64}$/.test(secret) || Buffer.byteLength(body) > 1024) throw invalid();
  const timestamp = Number(fields[1]);
  const expected = mac(secret, timestamp, body);
  if (Math.abs(now - timestamp * 1000) > WINDOW_MS ||
      (!sameDigest(fields[2], expected) && !sameDigest(fields[3] ?? "", expected))) throw invalid();
  const event = readRecord(JSON.parse(body), "event");
  const id = readHex(event.id, "id", 16);
  const scope = readHex(event.scope, "scope", 16);
  const seq = readInteger(event.sequence, "sequence", 1);
  const at_ms = readInteger(event.at_ms, "at_ms", 0);
  const { kind } = event;
  if (event.schema !== "starcast-event-v1" || Object.keys(event).length !== 6 ||
      typeof kind !== "string" || !kinds.has(kind)) throw invalid();
  return db.transaction(() => {
    const digest = db.digest("event", body);
    const seen = db.one<{ digest: string }>("SELECT digest FROM inbox WHERE scope=? AND (id=? OR seq=?)", scope, id, seq);
    if (seen && !sameDigest(seen.digest, digest)) throw invalid();
    const latest = db.one<{ seq: number }>("SELECT MAX(seq) AS seq FROM inbox WHERE scope=?", scope)?.seq ?? 0;
    if (!seen) db.run("INSERT INTO inbox VALUES (?,?,?,?)", scope, id, seq, digest);
    return { id, kind, at_ms, scope, sequence: seq, duplicate: Boolean(seen), advances: !seen && seq > latest };
  });
}

export class Notifications {
  readonly #journal: BudgetJournal;
  constructor(private readonly db: MarketStore, private readonly now: () => number = Date.now, private readonly post: Poster = postEvent) {
    this.#journal = new BudgetJournal(db, null, now);
  }

  #owner(actor: Actor): void {
    this.#journal.workspace.assert(actor, ["owner"]);
  }

  #hook(project: string): Hook {
    const hook = this.db.one<Hook>("SELECT * FROM hooks WHERE project=? AND enabled=1", project);
    if (!hook) throw new MarketError("events_disabled", "Review and enable a delivery destination first.");
    return hook;
  }

  enable(actor: Actor, raw: string, consent: boolean, deliver: Deliver): void {
    if (!consent) throw new MarketError("consent_required", "Review the destination and event fields. Use --consent to enable.");
    const url = endpoint(raw).href;
    const { project } = actor;
    this.db.transaction(() => {
      this.#owner(actor);
      if (this.db.one("SELECT 1 FROM hooks WHERE project=?", project)) {
        throw new MarketError("already_enabled", "Disable the previous event destination before replacing it.");
      }
      const key = "sch_" + randomHex(32);
      this.db.audit(project, actor.name, "events_enabled", undefined, undefined, this.now());
      this.db.run(`INSERT INTO hooks (project,url,secret,enabled,since_id,scope)
        VALUES (?,?,?,1,(SELECT MAX(id) FROM audit WHERE project=?),?)`, project,
        this.db.seal("event-url/" + project, url), this.db.seal("event-key/" + project, key), project, randomHex());
      deliver(key);
    });
  }

  rotate(actor: Actor, deliver: Deliver): number {
    return this.db.transaction(() => {
      this.#owner(actor);
      const { project } = actor;
      const hook = this.#hook(project);
      const now = this.now();
      if ((hook.overlap_until ?? 0) > now) throw new MarketError("overlap_active", "Wait for the current rotation window to end.");
      const key = "sch_" + randomHex(32);
      this.db.run("UPDATE hooks SET previous=secret,overlap_until=?,secret=? WHERE project=?",
        now + WINDOW_MS, this.db.seal("event-key/" + project, key), project);
      this.db.audit(project, actor.name, "events_rotated", undefined, undefined, now);
      deliver(key);
      return now + WINDOW_MS;
    });
  }

  disable(actor: Actor): void {
    this.db.transaction(() => {
      this.#owner(actor);
      this.db.run("DELETE FROM outbox WHERE project=?", actor.project);
      this.db.run("DELETE FROM hooks WHERE project=?", actor.project);
      this.db.audit(actor.project, actor.name, "events_disabled", undefined, undefined, this.now());
    });
  }

  test(actor: Actor): void {
    this.db.transaction(() => {
      this.#owner(actor);
      this.#hook(actor.project);
      this.db.audit(actor.project, actor.name, "hook_test", undefined, undefined, this.now());
    });
  }

  replay(actor: Actor, id: string): void {
    this.db.transaction(() => {
      this.#owner(actor);
      this.#hook(actor.project);
      const ok = this.db.run(`UPDATE outbox SET status='pending',tries=0,retry_at=?
        WHERE project=? AND id=? AND status IN ('sent','failed')`, this.now(), actor.project, id);
      if (!ok) throw new MarketError("not_redeliverable", "Choose an existing delivered or failed event.");
      this.db.audit(actor.project, actor.name, "event_replayed", id, undefined, this.now());
    });
  }

  #refresh(project: string): void {
    const now = this.now();
    const blocked = new Map(this.db.rows<Alert>("SELECT * FROM alerts WHERE project=? AND kind='budget_blocked'", project)
      .map((a) => [a.tool, BigInt(a.required ?? "0")]));
    for (const tool of this.#journal.workspace.list(localOperator(project))) {
      const active = tool.revoked === null && tool.expires > now;
      this.db.alert(project, tool.id, "expiring_key", active && tool.expires - now <= 86_400_000, now);
      if (!active) this.db.alert(project, tool.id, "no_coverage", false, now);
      const required = blocked.get(tool.id);
      if (required !== undefined) {
        const stillBlocked = active && Object.values(this.#journal.balances(tool, now)).some((s) => s.remaining < required);
        this.db.alert(project, tool.id, "budget_blocked", stillBlocked, now);
      }
    }
  }

  /** Per-destination sequence numbers never reveal another tenant's audit stream. */
  #queue(project: string): void {
    this.#refresh(project);
    const hook = this.db.one<Hook>("SELECT * FROM hooks WHERE project=? AND enabled=1", project);
    if (!hook) return;
    const now = this.now();
    if (hook.previous && (hook.overlap_until ?? 0) <= now) {
      this.db.run("UPDATE hooks SET previous=NULL,overlap_until=NULL WHERE project=?", project);
    }
    const updates = this.db.rows<Update>("SELECT id,at,kind FROM audit WHERE project=? AND id>? ORDER BY id LIMIT 500",
      project, hook.since_id);
    for (const update of updates) {
      if (!kinds.has(update.kind)) continue;
      const id = randomHex();
      const body = JSON.stringify({
        schema: "starcast-event-v1", id, scope: hook.scope, sequence: ++hook.sequence, at_ms: update.at, kind: update.kind,
      });
      this.db.run("INSERT INTO outbox (id,project,body,retry_at,status) VALUES (?,?,?,?,'pending')", id, project, body, now);
    }
    if (updates.length) this.db.run("UPDATE hooks SET since_id=?,sequence=? WHERE project=?",
      updates.at(-1)!.id, hook.sequence, project);
    this.db.run("DELETE FROM outbox WHERE project=? AND status='sent' AND retry_at<?", project, now - 30 * 86_400_000);
  }

  status(actor: Actor) {
    return this.db.transaction(() => {
      const { project } = actor;
      this.#journal.workspace.assert(actor, ["owner", "finance", "support", "analyst"]);
      this.#queue(project);
      const hook = this.db.one<Hook>("SELECT * FROM hooks WHERE project=?", project);
      const alerts = this.db.rows<Alert>("SELECT * FROM alerts WHERE project=? ORDER BY opened DESC", project);
      const queue = this.db.rows<Omit<Queued, "body">>(`SELECT id,tries,retry_at,status FROM outbox
        WHERE project=? ORDER BY retry_at DESC LIMIT 200`, project);
      return {
        enabled: Boolean(hook), scope: hook?.scope, previous_key_until_ms: hook?.overlap_until,
        alerts: alerts.map(({ tool, opened, kind }) => ({ tool, opened_at_ms: opened, kind, remedy: REMEDY[kind] })),
        queue,
      };
    });
  }

  async pump(actor: Actor, stopped = () => false): Promise<number> {
    const { project } = actor;
    this.db.transaction(() => { this.#owner(actor); this.#queue(project); });
    let sent = 0;
    for (let i = 0; i < 24 && !stopped(); i++) {
      const task = this.db.transaction(() => {
        const now = this.now();
        const item = this.db.one<Queued>(`SELECT * FROM outbox WHERE project=? AND status='pending'
          AND retry_at<=? ORDER BY retry_at,rowid LIMIT 1`, project, now);
        if (!item) return;
        const hook = this.#hook(project);
        const timestamp = Math.floor(now / 1000);
        const keys = [hook.secret];
        if (hook.previous && now < (hook.overlap_until ?? 0)) keys.push(hook.previous);
        const signature = ["t=" + timestamp, ...keys.map((sealed) =>
          "v1=" + mac(this.db.unseal("event-key/" + project, sealed), timestamp, item.body))].join(",");
        // A short lease avoids competing deliveries. A crash can repeat the same ID after timeout.
        this.db.run("UPDATE outbox SET retry_at=?,tries=tries+1 WHERE id=?", now + 60_000, item.id);
        return { item, url: this.db.unseal("event-url/" + project, hook.url), signature };
      });
      if (!task) break;
      const { item, url, signature } = task;
      const ok = await this.post(url, item.body, signature).catch(() => false);
      this.db.transaction(() => {
        const status = ok ? "sent" : item.tries + 1 >= MAX_ATTEMPTS ? "failed" : "pending";
        const next = this.now() + (status === "pending" ? 15_000 * 2 ** item.tries : 0);
        this.db.run("UPDATE outbox SET status=?,retry_at=? WHERE id=? AND tries=?", status, next, item.id, item.tries + 1);
      });
      if (ok) sent++;
    }
    return sent;
  }
}

/** Only explicitly enabled destinations are polled. Shutdown waits for the current POST. */
export function startNotifications(db: MarketStore, log: (line: string) => void) {
  const events = new Notifications(db);
  let stopping = false;
  let running: Promise<void> | undefined;
  const tick = async () => {
    const projects = db.rows<{ project: string }>("SELECT project FROM hooks WHERE enabled=1");
    for (let offset = 0; offset < projects.length && !stopping; offset += 4) {
      const batch = projects.slice(offset, offset + 4);
      const results = await Promise.allSettled(batch.map(({ project }) => events.pump(localOperator(project), () => stopping)));
      if (results.some((r) => r.status === "rejected")) log("Some events need review. Check events status.");
    }
  };
  const timer = setInterval(() => {
    if (running || stopping) return;
    running = tick().catch(() => { log("Event delivery paused. Inspect events status and the local authority."); })
      .finally(() => { running = undefined; });
  }, 30_000);
  timer.unref();
  return async () => {
    stopping = true;
    clearInterval(timer);
    await running;
  };
}
