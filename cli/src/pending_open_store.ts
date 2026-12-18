import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SubmittedTxInfo } from "./stellar.js";

/**
 * Durable pending-open ownership store shared across restarts on the same machine,
 * paired with in-process live-owner tables so two concurrent sessions never share
 * or settle the same opening transaction or Stellar channel ID.
 */

export interface PersistedPendingOpenRecord {
  version: 1;
  registryKey: string;
  txHash: string;
  txXdr: string | null;
  maxTimeUnix: number | null;
  submittedAtUnix: number;
  sourceAddress: string | null;
  sequence: string | null;
  ownerPid: number;
  ownerSessionId: string;
  released: boolean;
  updatedAtMs: number;
}

const TX_HASH_RE = /^[0-9a-f]{64}$/;

/** Live in-process exclusive owner for each opening transaction hash (`txHash -> sessionId`). */
const LIVE_OPEN_TX_OWNERS = new Map<string, string>();

/** Live in-process exclusive owner for each active channel (`channelOwnerKey -> sessionId`). */
const LIVE_CHANNEL_OWNERS = new Map<string, string>();

/** In-memory mirror so environments with read-only filesystems still recover released opens. */
const MEMORY_PENDING_RECORDS = new Map<string, PersistedPendingOpenRecord>();

function normalizeTxHash(txHash: string): string {
  return txHash.trim().toLowerCase();
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  if (pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

export function resolvePendingOpenDir(): string {
  const override = process.env.STARCAST_STATE_DIR?.trim();
  if (override) {
    return path.join(override, "pending-opens");
  }
  const home = os.homedir();
  if (home) {
    return path.join(home, ".starcast", "pending-opens");
  }
  return path.join(os.tmpdir(), "starcast-pending-opens");
}

function recordFilePath(txHash: string): string | null {
  const clean = normalizeTxHash(txHash);
  if (!TX_HASH_RE.test(clean)) {
    return null;
  }
  return path.join(resolvePendingOpenDir(), `${clean}.json`);
}

function writeRecordAtomic(record: PersistedPendingOpenRecord): void {
  const clean = normalizeTxHash(record.txHash);
  MEMORY_PENDING_RECORDS.set(clean, { ...record, txHash: clean });

  const filePath = recordFilePath(clean);
  if (!filePath) return;

  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(
      dir,
      `.${clean}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
    );
    fs.writeFileSync(tmpPath, JSON.stringify({ ...record, txHash: clean }), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Fall back to in-memory tracking if filesystem is unavailable or read-only.
  }
}

function readRecordFromDisk(filePath: string): PersistedPendingOpenRecord | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedPendingOpenRecord>;
    if (
      parsed.version !== 1 ||
      typeof parsed.txHash !== "string" ||
      typeof parsed.registryKey !== "string" ||
      typeof parsed.ownerSessionId !== "string" ||
      typeof parsed.ownerPid !== "number"
    ) {
      return null;
    }
    return {
      version: 1,
      registryKey: parsed.registryKey,
      txHash: normalizeTxHash(parsed.txHash),
      txXdr: typeof parsed.txXdr === "string" ? parsed.txXdr : null,
      maxTimeUnix:
        typeof parsed.maxTimeUnix === "number" && Number.isFinite(parsed.maxTimeUnix)
          ? parsed.maxTimeUnix
          : null,
      submittedAtUnix:
        typeof parsed.submittedAtUnix === "number" && Number.isFinite(parsed.submittedAtUnix)
          ? parsed.submittedAtUnix
          : Math.floor(Date.now() / 1000),
      sourceAddress: typeof parsed.sourceAddress === "string" ? parsed.sourceAddress : null,
      sequence: typeof parsed.sequence === "string" ? parsed.sequence : null,
      ownerPid: parsed.ownerPid,
      ownerSessionId: parsed.ownerSessionId,
      released: Boolean(parsed.released),
      updatedAtMs:
        typeof parsed.updatedAtMs === "number" && Number.isFinite(parsed.updatedAtMs)
          ? parsed.updatedAtMs
          : Date.now(),
    };
  } catch {
    return null;
  }
}

function readRecordByHash(txHash: string): PersistedPendingOpenRecord | null {
  const clean = normalizeTxHash(txHash);
  const filePath = recordFilePath(clean);
  if (filePath) {
    const disk = readRecordFromDisk(filePath);
    if (disk) {
      MEMORY_PENDING_RECORDS.set(clean, disk);
      return disk;
    }
  }
  return MEMORY_PENDING_RECORDS.get(clean) ?? null;
}

function deleteRecordByHash(txHash: string): void {
  const clean = normalizeTxHash(txHash);
  MEMORY_PENDING_RECORDS.delete(clean);
  const filePath = recordFilePath(clean);
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore ENOENT or permission error
  }
}

function listAllPersistedRecords(): PersistedPendingOpenRecord[] {
  const byHash = new Map<string, PersistedPendingOpenRecord>();
  for (const [hash, rec] of MEMORY_PENDING_RECORDS.entries()) {
    byHash.set(hash, rec);
  }
  const dir = resolvePendingOpenDir();
  try {
    const entries = fs.readdirSync(dir);
    for (const entry of entries) {
      if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
      const rec = readRecordFromDisk(path.join(dir, entry));
      if (rec) {
        byHash.set(rec.txHash, rec);
      }
    }
  } catch {
    // Directory may not exist yet
  }
  return [...byHash.values()];
}

function isOwnedByActiveOwner(record: PersistedPendingOpenRecord, requestingSessionId: string): boolean {
  const liveLocal = LIVE_OPEN_TX_OWNERS.get(record.txHash);
  if (liveLocal && liveLocal !== requestingSessionId) {
    return true;
  }
  if (record.released) {
    return false;
  }
  if (record.ownerPid === process.pid) {
    return liveLocal === record.ownerSessionId && record.ownerSessionId !== requestingSessionId;
  }
  return isProcessAlive(record.ownerPid);
}

function recordToSubmittedTxInfo(record: PersistedPendingOpenRecord): SubmittedTxInfo {
  return {
    txHash: record.txHash,
    txXdr: record.txXdr,
    maxTimeUnix: record.maxTimeUnix,
    submittedAtUnix: record.submittedAtUnix,
    sourceAddress: record.sourceAddress,
    sequence: record.sequence,
  };
}

/**
 * Record an active opening transaction owned exclusively by `sessionId`.
 */
export function recordOwnedPendingOpen(
  registryKey: string,
  sessionId: string,
  tx: SubmittedTxInfo,
): void {
  const clean = normalizeTxHash(tx.txHash);
  LIVE_OPEN_TX_OWNERS.set(clean, sessionId);
  writeRecordAtomic({
    version: 1,
    registryKey,
    txHash: clean,
    txXdr: tx.txXdr,
    maxTimeUnix: tx.maxTimeUnix,
    submittedAtUnix: tx.submittedAtUnix,
    sourceAddress: tx.sourceAddress,
    sequence: tx.sequence,
    ownerPid: process.pid,
    ownerSessionId: sessionId,
    released: false,
    updatedAtMs: Date.now(),
  });
}

/**
 * Release ownership of an unconfirmed opening transaction when a session abandons startup
 * or shuts down unresolved so a subsequent retry or fresh CLI process can adopt it.
 */
export function releaseOwnedPendingOpen(
  registryKey: string,
  sessionId: string,
  tx: SubmittedTxInfo,
): void {
  const clean = normalizeTxHash(tx.txHash);
  if (LIVE_OPEN_TX_OWNERS.get(clean) === sessionId) {
    LIVE_OPEN_TX_OWNERS.delete(clean);
  }
  const existing = readRecordByHash(clean);
  if (existing && existing.ownerSessionId !== sessionId && existing.ownerPid === process.pid) {
    return;
  }
  writeRecordAtomic({
    version: 1,
    registryKey: existing?.registryKey || registryKey,
    txHash: clean,
    txXdr: tx.txXdr ?? existing?.txXdr ?? null,
    maxTimeUnix: tx.maxTimeUnix ?? existing?.maxTimeUnix ?? null,
    submittedAtUnix: tx.submittedAtUnix ?? existing?.submittedAtUnix ?? Math.floor(Date.now() / 1000),
    sourceAddress: tx.sourceAddress ?? existing?.sourceAddress ?? null,
    sequence: tx.sequence ?? existing?.sequence ?? null,
    ownerPid: process.pid,
    ownerSessionId: sessionId,
    released: true,
    updatedAtMs: Date.now(),
  });
}

/**
 * Permanently clear an opening transaction after confirmation, definitive failure,
 * or proven expired non-inclusion.
 */
export function clearOwnedPendingOpen(sessionId: string, txHash: string): void {
  const clean = normalizeTxHash(txHash);
  if (LIVE_OPEN_TX_OWNERS.get(clean) === sessionId) {
    LIVE_OPEN_TX_OWNERS.delete(clean);
  }
  const existing = readRecordByHash(clean);
  if (existing && isOwnedByActiveOwner(existing, sessionId)) {
    return;
  }
  deleteRecordByHash(clean);
}

/**
 * Release only the in-process live claim for `txHash` without deleting a persisted record
 * belonging to another configuration (for example, when explicit resume validation rejects).
 */
export function releaseLiveOpenClaimOnly(sessionId: string, txHash: string): void {
  const clean = normalizeTxHash(txHash);
  if (LIVE_OPEN_TX_OWNERS.get(clean) === sessionId) {
    LIVE_OPEN_TX_OWNERS.delete(clean);
  }
}

/**
 * Claim an adoptable (released or dead-owner) pending open matching `registryKey`.
 * Never steals an opening transaction owned by an active session or live process.
 */
export function claimAdoptablePendingOpen(
  registryKey: string,
  sessionId: string,
): SubmittedTxInfo | null {
  const candidates = listAllPersistedRecords()
    .filter((rec) => rec.registryKey === registryKey && !isOwnedByActiveOwner(rec, sessionId))
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

  const chosen = candidates[0];
  if (!chosen) {
    return null;
  }

  LIVE_OPEN_TX_OWNERS.set(chosen.txHash, sessionId);
  writeRecordAtomic({
    ...chosen,
    ownerPid: process.pid,
    ownerSessionId: sessionId,
    released: false,
    updatedAtMs: Date.now(),
  });
  return recordToSubmittedTxInfo(chosen);
}

/**
 * Claim exclusive ownership of an explicitly supplied `resumeOpenTxHash`.
 * Throws a conflict error if another live session or active process already owns it.
 */
export function claimExplicitPendingOpen(
  txHash: string,
  sessionId: string,
  registryKey: string,
): SubmittedTxInfo {
  const clean = normalizeTxHash(txHash);
  const existing = readRecordByHash(clean);
  const liveOwner = LIVE_OPEN_TX_OWNERS.get(clean);
  if (liveOwner && liveOwner !== sessionId) {
    throw new Error(
      `Opening transaction ${clean} is already owned by another active Starcast session.`,
    );
  }
  if (existing && isOwnedByActiveOwner(existing, sessionId)) {
    throw new Error(
      `Opening transaction ${clean} is already owned by active process PID ${existing.ownerPid}.`,
    );
  }

  LIVE_OPEN_TX_OWNERS.set(clean, sessionId);
  if (existing) {
    writeRecordAtomic({
      ...existing,
      ownerPid: process.pid,
      ownerSessionId: sessionId,
      released: false,
      updatedAtMs: Date.now(),
    });
    return recordToSubmittedTxInfo(existing);
  }

  return {
    txHash: clean,
    txXdr: null,
    maxTimeUnix: null,
    submittedAtUnix: Math.floor(Date.now() / 1000),
    sourceAddress: null,
    sequence: null,
  };
}

/**
 * Claim exclusive in-process ownership of a live on-chain channel ID.
 */
export function claimLiveChannel(channelOwnerKey: string, sessionId: string): void {
  const existing = LIVE_CHANNEL_OWNERS.get(channelOwnerKey);
  if (existing && existing !== sessionId) {
    throw new Error(
      `Channel ${channelOwnerKey} is already owned by another active Starcast session.`,
    );
  }
  LIVE_CHANNEL_OWNERS.set(channelOwnerKey, sessionId);
}

/**
 * Release in-process ownership of a channel ID once the session closes or shuts down.
 */
export function releaseLiveChannel(channelOwnerKey: string, sessionId: string): void {
  if (LIVE_CHANNEL_OWNERS.get(channelOwnerKey) === sessionId) {
    LIVE_CHANNEL_OWNERS.delete(channelOwnerKey);
  }
}
