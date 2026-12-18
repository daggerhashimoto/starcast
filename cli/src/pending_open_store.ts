import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SubmittedTxInfo } from "./stellar.js";

/**
 * Durable cross-process state store for Starcast MPP channel sessions:
 *   - `pending-opens/<txHash>.json`: locally submitted unresolved `open_channel` transactions.
 *   - `channel-leases/<sha256>.lock`: atomic O_CREAT|O_EXCL exclusive lease held for the full
 *     active lifetime of an open channel across processes.
 *   - `channel-state/<sha256>.json`: durable off-chain voucher & accounting checkpoint so a
 *     resumed paid channel never settles at zero or loses monotonic voucher state.
 *
 * Disk is the single source of truth across processes (no stale in-memory mirror), and
 * persistence failures surface before any transaction is broadcast.
 */

export interface PersistedPendingOpenRecord {
  version: 1;
  registryKey: string;
  txHash: string;
  txXdr: string | null;
  maxTimeUnix: number | null;
  preBroadcastLedger: number | null;
  submittedAtUnix: number;
  sourceAddress: string | null;
  sequence: string | null;
  ownerPid: number;
  ownerSessionId: string;
  released: boolean;
  updatedAtMs: number;
}

export interface PersistedChannelLease {
  version: 1;
  channelOwnerKey: string;
  channelId: string;
  openTxHash: string | null;
  ownerPid: number;
  ownerSessionId: string;
  acquiredAtMs: number;
}

export interface PersistedSignedVoucher {
  streamId: string;
  channelId: string;
  voucherSeq: string;
  cumulativeTokens: string;
  cumulativeAmountStroops: string;
  traceRootHex: string;
  responseHashHex: string;
  signatureHex: string;
}

export interface PersistedRecordedTurn {
  turnIndex: number;
  streamId: string;
  turnTokens: number;
  cumulativeTokens: number;
  finishReason: "stop" | "length";
  traceRoot: string;
  responseHash: string;
  tokPerSec: number;
  tampered: boolean;
  tamperedLayer: number | null;
  tamperedRow: number | null;
}

export interface PersistedChannelCheckpoint {
  version: 1;
  channelOwnerKey: string;
  channelId: string;
  openTxHash: string | null;
  clientAddress: string;
  providerAddress: string;
  tokenContractId: string;
  modelSlot: number;
  pricePerTokenStroops: string;
  depositStroops: string;
  voucherSeq: string;
  cumulativeTokens: string;
  cumulativeAmountStroops: string;
  latestFinalVoucher: PersistedSignedVoucher | null;
  pendingFinalVoucherCandidate: {
    voucher: PersistedSignedVoucher;
    turn: PersistedRecordedTurn;
  } | null;
  turnsCount: number;
  updatedAtMs: number;
}

const TX_HASH_RE = /^[0-9a-f]{64}$/;

/** Live in-process exclusive owner for each opening transaction hash (`txHash -> sessionId`). */
const LIVE_OPEN_TX_OWNERS = new Map<string, string>();

/** Live in-process exclusive owner for each active channel (`channelOwnerKey -> sessionId`). */
const LIVE_CHANNEL_OWNERS = new Map<string, string>();

function normalizeTxHash(txHash: string): string {
  return txHash.trim().toLowerCase();
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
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

export function resolveStateRootDir(): string {
  const override = process.env.STARCAST_STATE_DIR?.trim();
  if (override) {
    return override;
  }
  const home = os.homedir();
  if (home) {
    return path.join(home, ".starcast");
  }
  return path.join(os.tmpdir(), "starcast-state");
}

export function resolvePendingOpenDir(): string {
  return path.join(resolveStateRootDir(), "pending-opens");
}

export function resolveChannelLeaseDir(): string {
  return path.join(resolveStateRootDir(), "channel-leases");
}

export function resolveChannelStateDir(): string {
  return path.join(resolveStateRootDir(), "channel-state");
}

function pendingOpenFilePath(txHash: string): string | null {
  const clean = normalizeTxHash(txHash);
  if (!TX_HASH_RE.test(clean)) {
    return null;
  }
  return path.join(resolvePendingOpenDir(), `${clean}.json`);
}

function channelLeaseFilePath(channelOwnerKey: string): string {
  return path.join(resolveChannelLeaseDir(), `${sha256Hex(channelOwnerKey)}.lock`);
}

function channelStateFilePath(channelOwnerKey: string): string {
  return path.join(resolveChannelStateDir(), `${sha256Hex(channelOwnerKey)}.json`);
}

function ensureDirStrict(dir: string, label: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) {
      throw new Error(`ENOTDIR: ${dir} is not a directory`);
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to persist ${label} in ${dir}: ${detail}`);
  }
}

function writeJsonAtomicStrict(filePath: string, payload: unknown, label: string): void {
  const dir = path.dirname(filePath);
  ensureDirStrict(dir, label);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(payload), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to persist ${label} in ${dir}: ${detail}`);
  }
}

function readPendingRecordFromDisk(filePath: string): PersistedPendingOpenRecord | null {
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
      preBroadcastLedger:
        typeof parsed.preBroadcastLedger === "number" && Number.isFinite(parsed.preBroadcastLedger)
          ? parsed.preBroadcastLedger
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

function readPendingRecordByHash(txHash: string): PersistedPendingOpenRecord | null {
  const filePath = pendingOpenFilePath(txHash);
  if (!filePath) return null;
  return readPendingRecordFromDisk(filePath);
}

function deleteFileIgnoreMissing(filePath: string | null): void {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore ENOENT
  }
}

function listPendingRecordsFromDiskStrict(): PersistedPendingOpenRecord[] {
  const dir = resolvePendingOpenDir();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return [];
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to access pending-opens state directory ${dir}: ${detail}`);
  }
  const records: PersistedPendingOpenRecord[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
    const rec = readPendingRecordFromDisk(path.join(dir, entry));
    if (rec) {
      records.push(rec);
    }
  }
  return records;
}

function isPendingRecordOwnedByActiveOwner(
  record: PersistedPendingOpenRecord,
  requestingSessionId: string,
): boolean {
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
    preBroadcastLedger: record.preBroadcastLedger,
    submittedAtUnix: record.submittedAtUnix,
    sourceAddress: record.sourceAddress,
    sequence: record.sequence,
  };
}

/**
 * Strictly persist an active locally-submitted opening transaction BEFORE broadcast.
 * Throws if durable storage is unavailable so no unpersisted open tx is ever sent.
 */
export function recordOwnedPendingOpen(
  registryKey: string,
  sessionId: string,
  tx: SubmittedTxInfo,
): void {
  const clean = normalizeTxHash(tx.txHash);
  const filePath = pendingOpenFilePath(clean);
  if (!filePath) {
    // Non-64-hex synthetic mock tx hash: still track in-process live owner.
    LIVE_OPEN_TX_OWNERS.set(clean, sessionId);
    return;
  }
  const payload: PersistedPendingOpenRecord = {
    version: 1,
    registryKey,
    txHash: clean,
    txXdr: tx.txXdr,
    maxTimeUnix: tx.maxTimeUnix,
    preBroadcastLedger: tx.preBroadcastLedger,
    submittedAtUnix: tx.submittedAtUnix,
    sourceAddress: tx.sourceAddress,
    sequence: tx.sequence,
    ownerPid: process.pid,
    ownerSessionId: sessionId,
    released: false,
    updatedAtMs: Date.now(),
  };
  writeJsonAtomicStrict(filePath, payload, "pending opening record");
  LIVE_OPEN_TX_OWNERS.set(clean, sessionId);
}

/**
 * Release ownership of a locally persisted pending opening transaction when startup fails
 * or shuts down unresolved. Only updates an existing persisted record (or writes when
 * `persistIfMissing` is true for a locally submitted tx), NEVER creating a record for an
 * unverified explicit `--resume-open-tx` argument.
 */
export function releaseOwnedPendingOpen(
  registryKey: string,
  sessionId: string,
  tx: SubmittedTxInfo,
  opts: { persistIfMissing?: boolean } = {},
): void {
  const clean = normalizeTxHash(tx.txHash);
  if (LIVE_OPEN_TX_OWNERS.get(clean) === sessionId) {
    LIVE_OPEN_TX_OWNERS.delete(clean);
  }
  const filePath = pendingOpenFilePath(clean);
  if (!filePath) return;

  const existing = readPendingRecordFromDisk(filePath);
  if (!existing && !opts.persistIfMissing) {
    return;
  }
  if (existing && isPendingRecordOwnedByActiveOwner(existing, sessionId)) {
    return;
  }
  const nextRecord: PersistedPendingOpenRecord = {
    version: 1,
    registryKey: existing?.registryKey || registryKey,
    txHash: clean,
    txXdr: tx.txXdr ?? existing?.txXdr ?? null,
    maxTimeUnix: tx.maxTimeUnix ?? existing?.maxTimeUnix ?? null,
    preBroadcastLedger: tx.preBroadcastLedger ?? existing?.preBroadcastLedger ?? null,
    submittedAtUnix:
      tx.submittedAtUnix ?? existing?.submittedAtUnix ?? Math.floor(Date.now() / 1000),
    sourceAddress: tx.sourceAddress ?? existing?.sourceAddress ?? null,
    sequence: tx.sequence ?? existing?.sequence ?? null,
    ownerPid: process.pid,
    ownerSessionId: sessionId,
    released: true,
    updatedAtMs: Date.now(),
  };
  try {
    writeJsonAtomicStrict(filePath, nextRecord, "pending opening release");
  } catch {
    // Best effort during error unwind/shutdown
  }
}

/**
 * Permanently clear an opening transaction record after confirmation, definitive failure,
 * terminal channel status, or proven expired non-inclusion.
 */
export function clearOwnedPendingOpen(sessionId: string, txHash: string): void {
  const clean = normalizeTxHash(txHash);
  if (LIVE_OPEN_TX_OWNERS.get(clean) === sessionId) {
    LIVE_OPEN_TX_OWNERS.delete(clean);
  }
  const existing = readPendingRecordByHash(clean);
  if (existing && isPendingRecordOwnedByActiveOwner(existing, sessionId)) {
    return;
  }
  deleteFileIgnoreMissing(pendingOpenFilePath(clean));
}

/**
 * Release only the live claim on `txHash`, restoring `released: true` on an existing
 * persisted record (without modifying its original `registryKey` and without creating a
 * new file if none existed).
 */
export function releaseLiveOpenClaimOnly(sessionId: string, txHash: string): void {
  const clean = normalizeTxHash(txHash);
  if (LIVE_OPEN_TX_OWNERS.get(clean) === sessionId) {
    LIVE_OPEN_TX_OWNERS.delete(clean);
  }
  const filePath = pendingOpenFilePath(clean);
  if (!filePath) return;
  const existing = readPendingRecordFromDisk(filePath);
  if (!existing) return;
  if (existing.ownerPid === process.pid && existing.ownerSessionId === sessionId) {
    try {
      writeJsonAtomicStrict(
        filePath,
        {
          ...existing,
          released: true,
          updatedAtMs: Date.now(),
        },
        "pending opening release",
      );
    } catch {
      // Best effort
    }
  }
}

/**
 * Claim an adoptable (released or dead-owner) pending open matching `registryKey` from disk.
 * Never reads a stale in-memory copy and never steals an active session's opening transaction.
 */
export function claimAdoptablePendingOpen(
  registryKey: string,
  sessionId: string,
): SubmittedTxInfo | null {
  const candidates = listPendingRecordsFromDiskStrict()
    .filter(
      (rec) =>
        rec.registryKey === registryKey && !isPendingRecordOwnedByActiveOwner(rec, sessionId),
    )
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

  const chosen = candidates[0];
  if (!chosen) {
    return null;
  }

  const filePath = pendingOpenFilePath(chosen.txHash);
  if (!filePath) return null;

  const updated: PersistedPendingOpenRecord = {
    ...chosen,
    ownerPid: process.pid,
    ownerSessionId: sessionId,
    released: false,
    updatedAtMs: Date.now(),
  };
  writeJsonAtomicStrict(filePath, updated, "pending opening claim");
  LIVE_OPEN_TX_OWNERS.set(chosen.txHash, sessionId);
  return recordToSubmittedTxInfo(updated);
}

/**
 * Claim exclusive ownership of an explicitly supplied `resumeOpenTxHash`.
 * Throws if another live session or active process already owns it.
 * Does NOT create a new persisted record in `pending-opens/` if none existed on disk.
 */
export function claimExplicitPendingOpen(
  txHash: string,
  sessionId: string,
): { tx: SubmittedTxInfo; backedByLocalPendingFile: boolean } {
  const clean = normalizeTxHash(txHash);
  const existing = readPendingRecordByHash(clean);
  const liveOwner = LIVE_OPEN_TX_OWNERS.get(clean);
  if (liveOwner && liveOwner !== sessionId) {
    throw new Error(
      `Opening transaction ${clean} is already owned by another active Starcast session.`,
    );
  }
  if (existing && isPendingRecordOwnedByActiveOwner(existing, sessionId)) {
    throw new Error(
      `Opening transaction ${clean} is already owned by active process PID ${existing.ownerPid}.`,
    );
  }

  if (existing) {
    const filePath = pendingOpenFilePath(clean);
    if (filePath) {
      writeJsonAtomicStrict(
        filePath,
        {
          ...existing,
          ownerPid: process.pid,
          ownerSessionId: sessionId,
          released: false,
          updatedAtMs: Date.now(),
        },
        "explicit pending opening claim",
      );
    }
    LIVE_OPEN_TX_OWNERS.set(clean, sessionId);
    return {
      tx: recordToSubmittedTxInfo(existing),
      backedByLocalPendingFile: true,
    };
  }

  LIVE_OPEN_TX_OWNERS.set(clean, sessionId);
  return {
    tx: {
      txHash: clean,
      txXdr: null,
      maxTimeUnix: null,
      preBroadcastLedger: null,
      submittedAtUnix: Math.floor(Date.now() / 1000),
      sourceAddress: null,
      sequence: null,
    },
    backedByLocalPendingFile: false,
  };
}

function readLeaseFromDisk(lockPath: string): PersistedChannelLease | null {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedChannelLease>;
    if (
      parsed.version !== 1 ||
      typeof parsed.channelOwnerKey !== "string" ||
      typeof parsed.ownerPid !== "number" ||
      typeof parsed.ownerSessionId !== "string"
    ) {
      return null;
    }
    return {
      version: 1,
      channelOwnerKey: parsed.channelOwnerKey,
      channelId: typeof parsed.channelId === "string" ? parsed.channelId : "",
      openTxHash: typeof parsed.openTxHash === "string" ? parsed.openTxHash : null,
      ownerPid: parsed.ownerPid,
      ownerSessionId: parsed.ownerSessionId,
      acquiredAtMs:
        typeof parsed.acquiredAtMs === "number" && Number.isFinite(parsed.acquiredAtMs)
          ? parsed.acquiredAtMs
          : Date.now(),
    };
  } catch {
    return null;
  }
}

/**
 * Atomically acquire an exclusive cross-process lease for an active on-chain channel ID
 * using `O_CREAT | O_EXCL` (`wx`) so two live processes or two sessions can never own or
 * settle the same channel concurrently. Reclaims stale leases left behind by dead PIDs.
 */
export function claimLiveChannel(
  channelOwnerKey: string,
  sessionId: string,
  channelId: bigint,
  openTxHash: string | null = null,
): void {
  const existingLocal = LIVE_CHANNEL_OWNERS.get(channelOwnerKey);
  if (existingLocal && existingLocal !== sessionId) {
    throw new Error(
      `Channel #${channelId} is already owned by another active Starcast session.`,
    );
  }

  const leaseDir = resolveChannelLeaseDir();
  ensureDirStrict(leaseDir, "channel lease");
  const lockPath = channelLeaseFilePath(channelOwnerKey);
  const payload: PersistedChannelLease = {
    version: 1,
    channelOwnerKey,
    channelId: channelId.toString(),
    openTxHash,
    ownerPid: process.pid,
    ownerSessionId: sessionId,
    acquiredAtMs: Date.now(),
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      LIVE_CHANNEL_OWNERS.set(channelOwnerKey, sessionId);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to persist channel lease in ${leaseDir}: ${detail}`);
      }

      const existing = readLeaseFromDisk(lockPath);
      if (existing) {
        if (existing.ownerPid === process.pid && existing.ownerSessionId === sessionId) {
          LIVE_CHANNEL_OWNERS.set(channelOwnerKey, sessionId);
          return;
        }
        const sameProcessAlive =
          existing.ownerPid === process.pid &&
          LIVE_CHANNEL_OWNERS.get(channelOwnerKey) === existing.ownerSessionId;
        const externalProcessAlive =
          existing.ownerPid !== process.pid && isProcessAlive(existing.ownerPid);
        if (sameProcessAlive || externalProcessAlive) {
          throw new Error(
            `Channel #${channelId} is already owned by active Starcast process PID ${existing.ownerPid}.`,
          );
        }
      }

      // Stale lease from a dead process or discarded session: unlink and retry atomic create.
      deleteFileIgnoreMissing(lockPath);
    }
  }

  throw new Error(`Channel #${channelId} lease contention; retry once competing process settles.`);
}

/**
 * Release the exclusive channel lease when the owning session closes or shuts down.
 */
export function releaseLiveChannel(channelOwnerKey: string, sessionId: string): void {
  if (LIVE_CHANNEL_OWNERS.get(channelOwnerKey) === sessionId) {
    LIVE_CHANNEL_OWNERS.delete(channelOwnerKey);
  }
  const lockPath = channelLeaseFilePath(channelOwnerKey);
  const existing = readLeaseFromDisk(lockPath);
  if (
    existing &&
    existing.ownerPid === process.pid &&
    existing.ownerSessionId === sessionId
  ) {
    deleteFileIgnoreMissing(lockPath);
  }
}

/**
 * Atomically persist the off-chain voucher & accounting checkpoint for an active channel.
 */
export function saveChannelCheckpoint(checkpoint: PersistedChannelCheckpoint): void {
  const filePath = channelStateFilePath(checkpoint.channelOwnerKey);
  writeJsonAtomicStrict(filePath, checkpoint, "channel voucher checkpoint");
}

/**
 * Load a previously persisted off-chain voucher & accounting checkpoint from disk.
 */
export function loadChannelCheckpoint(channelOwnerKey: string): PersistedChannelCheckpoint | null {
  const filePath = channelStateFilePath(channelOwnerKey);
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedChannelCheckpoint>;
    if (
      parsed.version !== 1 ||
      parsed.channelOwnerKey !== channelOwnerKey ||
      typeof parsed.channelId !== "string" ||
      typeof parsed.voucherSeq !== "string" ||
      typeof parsed.cumulativeTokens !== "string" ||
      typeof parsed.cumulativeAmountStroops !== "string"
    ) {
      return null;
    }
    return parsed as PersistedChannelCheckpoint;
  } catch {
    return null;
  }
}

/**
 * Remove the persisted voucher checkpoint after terminal on-chain settlement.
 */
export function deleteChannelCheckpoint(channelOwnerKey: string): void {
  deleteFileIgnoreMissing(channelStateFilePath(channelOwnerKey));
}
