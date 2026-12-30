/** Local authority storage. One SQLite transaction admits every applicable scope or none.
 * Secrets live outside SQLite. Public exports are projections, never a copy of the database. */
import {
  createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual,
} from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { ensureDirStrict, resolveStateRootDir } from "./shared/state.js";

const SCHEMA = `
  CREATE TABLE authority(
    version INTEGER PRIMARY KEY CHECK(version=1), id TEXT NOT NULL, key_check TEXT NOT NULL,
    latest_day TEXT NOT NULL, gateway INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE projects(
    id TEXT PRIMARY KEY, daily TEXT NOT NULL, ceiling TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE members(
    project TEXT NOT NULL REFERENCES projects, name TEXT NOT NULL, role TEXT NOT NULL,
    verifier TEXT NOT NULL UNIQUE, status TEXT NOT NULL, expires INTEGER NOT NULL,
    PRIMARY KEY(project,name)
  ) STRICT;
  CREATE TABLE tools(
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects, owner TEXT NOT NULL, label TEXT NOT NULL,
    verifier TEXT NOT NULL UNIQUE, suffix TEXT NOT NULL, profile TEXT NOT NULL, client TEXT NOT NULL,
    daily TEXT NOT NULL, rpm INTEGER NOT NULL, concurrent INTEGER NOT NULL, expires INTEGER NOT NULL,
    created INTEGER NOT NULL, revoked INTEGER, used INTEGER, generation INTEGER NOT NULL DEFAULT 1
  ) STRICT;
  CREATE TABLE attempts(
    id TEXT PRIMARY KEY, tool TEXT NOT NULL REFERENCES tools, project TEXT NOT NULL REFERENCES projects,
    logical_id TEXT NOT NULL, fingerprint TEXT NOT NULL, day TEXT NOT NULL, started INTEGER NOT NULL,
    seller TEXT NOT NULL, service TEXT NOT NULL, client TEXT NOT NULL, profile_id TEXT NOT NULL,
    maximum TEXT NOT NULL, estimate_nusd TEXT NOT NULL, input_bound INTEGER NOT NULL, output_bound INTEGER NOT NULL,
    trace TEXT NOT NULL, billing TEXT NOT NULL CHECK(billing IN ('held','unresolved','checked','released')),
    delivery TEXT NOT NULL, reason TEXT, channel TEXT, seq TEXT, sent INTEGER, first_delta INTEGER,
    finished INTEGER, actual TEXT, turn_nusd TEXT, cumulative TEXT, usage TEXT, rates TEXT,
    increment TEXT, reserved TEXT, proof TEXT, test INTEGER NOT NULL, verified INTEGER,
    retain_proof INTEGER NOT NULL, bill_digest TEXT, generation INTEGER NOT NULL,
    UNIQUE(channel,seq)
  ) STRICT;
  CREATE INDEX attempts_day ON attempts(day);
  CREATE INDEX attempts_state ON attempts(billing);
  CREATE INDEX attempts_project ON attempts(project,started);
  CREATE INDEX attempts_tool ON attempts(tool,started);
  CREATE INDEX attempts_replay ON attempts(tool,logical_id);
  CREATE TABLE audit(
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, project TEXT NOT NULL, actor TEXT NOT NULL,
    kind TEXT NOT NULL, ref TEXT, reason TEXT
  ) STRICT;
  CREATE INDEX audit_project ON audit(project,id);
  CREATE TABLE hooks(
    project TEXT PRIMARY KEY REFERENCES projects, url TEXT NOT NULL, secret TEXT NOT NULL,
    previous TEXT, overlap_until INTEGER, enabled INTEGER NOT NULL, since_id INTEGER NOT NULL,
    scope TEXT NOT NULL, sequence INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE alerts(
    project TEXT NOT NULL REFERENCES projects, tool TEXT NOT NULL REFERENCES tools, kind TEXT NOT NULL,
    opened INTEGER NOT NULL, required TEXT, PRIMARY KEY(project,tool,kind)
  ) STRICT;
  CREATE TABLE outbox(
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES hooks, body TEXT NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL, status TEXT NOT NULL
  ) STRICT;
  CREATE INDEX outbox_pending ON outbox(status,retry_at);
  CREATE TABLE inbox(
    scope TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(scope,id), UNIQUE(scope,seq)
  ) STRICT;
  CREATE TABLE setups(
    path_digest TEXT PRIMARY KEY, expected TEXT NOT NULL, previous TEXT, mode INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE previews(
    tool TEXT PRIMARY KEY REFERENCES tools, digest TEXT NOT NULL, expires INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE benchmarks(
    campaign TEXT NOT NULL, selection TEXT NOT NULL, trial INTEGER NOT NULL, turn INTEGER NOT NULL,
    request_id TEXT NOT NULL UNIQUE REFERENCES attempts, PRIMARY KEY(campaign,selection,trial,turn)
  ) STRICT;
`;

export class MarketError extends Error {
  constructor(readonly code: string, message: string, readonly status = 403) {
    super(message);
    this.name = "MarketError";
  }
}

export const randomHex = (bytes = 16) => randomBytes(bytes).toString("hex");
export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function sameDigest(actual: string, expected: string): boolean {
  return /^[0-9a-f]{64}$/.test(actual) && /^[0-9a-f]{64}$/.test(expected) &&
    timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

export function writePrivateFile(file: string, text: string): void {
  try { fs.writeFileSync(file, text, { flag: "wx", mode: 0o600, flush: true }); }
  catch { throw new Error("Cannot create private output. Choose a new file in a writable directory."); }
}

function privateFile(stat: fs.Stats): boolean {
  return stat.isFile() && stat.nlink === 1 && (!process.getuid ||
    (stat.uid === process.getuid() && (stat.mode & 0o077) === 0));
}

export function readPrivateFile(file: string, max = 512): string {
  let handle: number | undefined;
  try {
    handle = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(handle);
    if (!privateFile(stat) || stat.size > max) throw new Error();
    return fs.readFileSync(handle, "utf8").trim();
  } catch {
    throw new Error("Cannot read private file. Check ownership and file permissions (0600).");
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

const damaged = () => new MarketError("state_unavailable",
  "The local authority store is missing or damaged. Restore the database and its journal key before buying.", 503);

export class MarketStore {
  readonly #db: DatabaseSync;
  readonly #key: Buffer;
  readonly #identity: fs.Stats;
  readonly #file: string;
  readonly id: string;
  readonly gateway: boolean;

  static exists(root = resolveStateRootDir()): boolean {
    return fs.existsSync(path.join(root, "market-v1")) || fs.existsSync(path.join(root, "market-v1.key"));
  }

  /** Passing initializeFor creates state only the very first time. A half-created store is an error. */
  constructor(options: { root?: string; initializeFor?: string; gateway?: boolean; now?: number } = {}) {
    let sqlite: typeof import("node:sqlite");
    try { sqlite = createRequire(import.meta.url)("node:sqlite"); }
    catch { throw new Error("Enable node:sqlite on Node 22.x from 22.13.0 onward, or Node 24 or later."); }
    const root = options.root ?? resolveStateRootDir();
    const directory = path.join(root, "market-v1");
    const secret = path.join(root, "market-v1.key");
    const file = path.join(directory, "authority.sqlite");
    const initialize = Boolean(options.initializeFor) && !MarketStore.exists(root);
    let db: DatabaseSync | undefined;
    try {
      if (initialize) {
        ensureDirStrict(root, "local authority");
        fs.mkdirSync(directory, { mode: 0o700 });
        writePrivateFile(secret, randomHex(32));
        writePrivateFile(file, "");
      }
      if (!fs.lstatSync(directory).isDirectory()) throw damaged();
      const hex = readPrivateFile(secret);
      if (!/^[a-f0-9]{64}$/.test(hex)) throw damaged();
      this.#key = Buffer.from(hex, "hex");
      this.#file = file;
      this.#identity = fs.lstatSync(file);
      if (!privateFile(this.#identity) || !initialize && this.#identity.size === 0) throw damaged();
      this.#db = db = new sqlite.DatabaseSync(file);
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;");
      if (initialize) {
        db.exec("BEGIN IMMEDIATE");
        db.exec(SCHEMA);
        db.prepare("INSERT INTO authority VALUES (1,?,?,?,?)").run(
          options.initializeFor!, this.digest("binding", options.initializeFor!), dayOf(options.now ?? Date.now()),
          Number(options.gateway ?? false),
        );
        if (!options.gateway) db.exec("INSERT INTO projects(id,daily,ceiling) VALUES('personal','profile','profile')");
        db.exec("COMMIT");
      }
      const state = db.prepare("SELECT * FROM authority WHERE version=1").get();
      if (!state || typeof state.id !== "string" ||
          !sameDigest(String(state.key_check), this.digest("binding", state.id)) ||
          db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" ||
          db.prepare("PRAGMA foreign_key_check").get()) throw damaged();
      this.id = state.id;
      this.gateway = state.gateway === 1;
    } catch {
      db?.close();
      throw damaged();
    }
    if ((options.initializeFor && options.initializeFor !== this.id) ||
        (options.gateway !== undefined && options.gateway !== this.gateway)) {
      this.close();
      throw new MarketError("wrong_authority", "This journal belongs to another wallet, contract or gateway. Use its original state directory.");
    }
  }

  close(): void { this.#db.close(); }

  /** A removed/replaced database must never keep serving its previous writer. */
  #checkIdentity(): void {
    try {
      const stat = fs.lstatSync(this.#file);
      if (!privateFile(stat) || stat.dev !== this.#identity.dev || stat.ino !== this.#identity.ino ||
          !sameDigest(readPrivateFile(path.join(path.dirname(this.#file), "..", "market-v1.key")), this.#key.toString("hex"))) {
        throw damaged();
      }
    } catch { throw damaged(); }
  }

  /** Synchronous by design. Never perform remote work inside this callback. */
  transaction<T>(fn: () => T): T {
    this.#checkIdentity();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      if (result instanceof Promise) throw new TypeError("Asynchronous transaction");
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.#db.exec("ROLLBACK"); } catch { throw damaged(); }
      throw error;
    }
  }

  one<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.#db.prepare(sql).get(...args) as T | undefined;
  }
  rows<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.#db.prepare(sql).all(...args) as T[];
  }
  run(sql: string, ...args: SQLInputValue[]): number {
    return Number(this.#db.prepare(sql).run(...args).changes);
  }

  digest(purpose: string, data: string): string {
    return createHmac("sha256", this.#key).update(purpose + "\0").update(data).digest("hex");
  }

  seal(label: string, plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(this.digest("derive", "encryption-v1"), "hex"), iv);
    cipher.setAAD(Buffer.from(label));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
  }

  unseal(label: string, encoded: string): string {
    const buf = Buffer.from(encoded, "base64");
    if (buf.length < 28) throw damaged();
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(this.digest("derive", "encryption-v1"), "hex"), buf.subarray(0, 12));
    decipher.setAAD(Buffer.from(label));
    decipher.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
  }

  audit(project: string, actor: string, kind: string, ref?: string, reason?: string, now = Date.now()): void {
    this.run("INSERT INTO audit (at,project,actor,kind,ref,reason) VALUES (?,?,?,?,?,?)",
      now, project, actor, kind, ref ?? null, reason ?? null);
  }

  /** Persist changes only. Polling an ongoing incident should never create repeated alerts. */
  alert(project: string, tool: string, kind: string, active: boolean, now: number, required?: bigint): void {
    const changed = active
      ? this.run("INSERT OR IGNORE INTO alerts VALUES (?,?,?,?,?)", project, tool, kind, now, required?.toString() ?? null)
      : this.run("DELETE FROM alerts WHERE project=? AND tool=? AND kind=?", project, tool, kind);
    if (changed) this.audit(project, tool, (active ? "opened_" : "resolved_") + kind, undefined, undefined, now);
    if (!changed && active && required !== undefined) {
      this.run("UPDATE alerts SET required=? WHERE project=? AND tool=? AND kind=?", required.toString(), project, tool, kind);
    }
  }
}
