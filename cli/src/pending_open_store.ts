import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MppDisputeBundle } from "./mpp.js";
import type { SubmittedTxInfo } from "./stellar.js";

/**
 * Durable cross-process state store for Starcast MPP channel sessions:
 *   - `pending-opens/<txHash>.json`: locally submitted unresolved `open_channel` transactions.
 *   - `channel-leases/<sha256>.lock`: serialized atomic exclusive lease held for the full
 *     active lifetime of an open channel across processes (never visible before payload write,
 *     never unlinked without holding the per-channel atomic directory mutex).
 *   - `channel-state/<sha256>.json`: durable off-chain voucher, turn, top-up, dispute, and
 *     accounting verification checkpoint so a resumed paid channel never settles at zero,
 *     never double-funds a top-up, and never forgets an active dispute.
 *
 * Disk is the single source of truth across processes (no stale in-memory mirror), and
 * unreadable or corrupt state fails closed before any transaction is broadcast.
 */

export interface PendingOpenMatchKey {
  canonicalKey: string;
  rpcUrl: string;
  mppChannelId: string;
  clientAddress: string;
  providerAddress: string;
  modelSlot: number;
  depositStroops: string;
  pricePerTokenStroops: string;
}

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

export interface PersistedRecordedTurnFull extends PersistedRecordedTurn {
  cumulativeAmountStroops: string;
  elapsedMs: number;
  stopped: boolean;
  finalVoucher: PersistedSignedVoucher;
}

export interface PersistedPendingTopUp {
  txHash: string | null;
  submittedTx: SubmittedTxInfo | null;
  expectedMinDepositStroops: string;
  txConfirmed: boolean;
  txSubmittedViaRpc: boolean;
  ledgerConfirmedReadback: boolean;
  gatewaySynced: boolean;
}

export interface PersistedOpmlFraudVerdict {
  jobId: string;
  layerIdx: number;
  rowIdx: number;
  claimedYQ10: number;
  computedYQ10: number;
  fraudProven: boolean;
  slashedStake: string;
}

export interface PersistedActiveDispute {
  turnIndex: number;
  streamId: string;
  bundle: MppDisputeBundle;
  submitTxHash: string | null;
  submitTx: SubmittedTxInfo | null;
  submitViaRpc: boolean;
  jobId: string | null;
  closeInitiated: boolean;
  disputeOpened: boolean;
  bisectionState: { lo: number; hi: number; round: number; awaitChallenger: boolean } | null;
  slashed: boolean;
  slashTxHash?: string;
  verdict?: PersistedOpmlFraudVerdict;
}

export type PersistedSessionLifecycle = "open" | "disputing" | "closing" | "closed";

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
  accountingVerified?: boolean;
  unreconciledReason?: string | null;
  pendingTopUpReconciliation?: PersistedPendingTopUp | null;
  turns?: PersistedRecordedTurnFull[];
  activeDispute?: PersistedActiveDispute | null;
  lifecycle?: PersistedSessionLifecycle;
  updatedAtMs: number;
}

interface DirMutexOwner {
  pid: number;
  sessionId: string;
  acquiredAtMs: number;
}

const TX_HASH_RE = /^[0-9a-f]{64}$/;
const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

/** Live in-process exclusive owner for each opening transaction hash (`txHash -> sessionId`). */
const LIVE_OPEN_TX_OWNERS = new Map<string, string>();

/** Live in-process exclusive owner for each active channel (`channelOwnerKey -> sessionId`). */
const LIVE_CHANNEL_OWNERS = new Map<string, string>();

/** In-process mutexes currently held by this PID (`mtxDir -> sessionId`). */
const ACTIVE_LOCAL_MUTEXES = new Map<string, string>();

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_VIEW, 0, 0, ms);
}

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

function channelLeaseMutexDirPath(channelOwnerKey: string): string {
  return path.join(resolveChannelLeaseDir(), `.${sha256Hex(channelOwnerKey)}.mtx`);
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

function readMutexOwner(mtxDir: string): DirMutexOwner | null {
  try {
    const raw = fs.readFileSync(path.join(mtxDir, "owner.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<DirMutexOwner>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.sessionId === "string"
    ) {
      return {
        pid: parsed.pid,
        sessionId: parsed.sessionId,
        acquiredAtMs:
          typeof parsed.acquiredAtMs === "number" && Number.isFinite(parsed.acquiredAtMs)
            ? parsed.acquiredAtMs
            : Date.now(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function isMutexOwnerLive(mtxDir: string, owner: DirMutexOwner): boolean {
  if (owner.pid === process.pid) {
    return ACTIVE_LOCAL_MUTEXES.get(mtxDir) === owner.sessionId;
  }
  return isProcessAlive(owner.pid);
}

function releaseDirMutex(mtxDir: string, sessionId: string, allowUnwrittenOwner = false): void {
  ACTIVE_LOCAL_MUTEXES.delete(mtxDir);
  const currentOwner = readMutexOwner(mtxDir);
  if (currentOwner) {
    if (currentOwner.pid !== process.pid || currentOwner.sessionId !== sessionId) {
      return;
    }
  } else if (!allowUnwrittenOwner) {
    return;
  }
  const relDir = `${mtxDir}.rel.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.renameSync(mtxDir, relDir);
    fs.rmSync(relDir, { recursive: true, force: true });
  } catch {
    try {
      fs.rmSync(mtxDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}

/**
 * Serialize cross-process critical sections using an atomic `mkdir(2)` directory mutex
 * with atomic `owner.json` publication and atomic `rename(2)` release/stale-reclamation.
 */
function withDirMutex<T>(
  mtxDir: string,
  sessionId: string,
  opts: {
    label: string;
    timeoutMs: number;
    onLiveConflict?: (ownerPid: number) => Error;
  },
  fn: () => T,
): T {
  const parentDir = path.dirname(mtxDir);
  ensureDirStrict(parentDir, opts.label);
  const deadline = Date.now() + opts.timeoutMs;
  let lastLivePid: number | null = null;

  for (;;) {
    try {
      fs.mkdirSync(mtxDir, { mode: 0o700 });
      const ownerPayload: DirMutexOwner = {
        pid: process.pid,
        sessionId,
        acquiredAtMs: Date.now(),
      };
      const tmpOwner = path.join(
        mtxDir,
        `.owner.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
      );
      try {
        fs.writeFileSync(tmpOwner, JSON.stringify(ownerPayload), {
          encoding: "utf8",
          mode: 0o600,
        });
        fs.renameSync(tmpOwner, path.join(mtxDir, "owner.json"));
      } catch (writeErr) {
        releaseDirMutex(mtxDir, sessionId, true);
        const detail = writeErr instanceof Error ? writeErr.message : String(writeErr);
        throw new Error(`Failed to persist ${opts.label} in ${parentDir}: ${detail}`);
      }
      ACTIVE_LOCAL_MUTEXES.set(mtxDir, sessionId);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to acquire ${opts.label} in ${parentDir}: ${detail}`);
      }

      let dirStat: fs.Stats | null = null;
      try {
        dirStat = fs.statSync(mtxDir);
      } catch (statErr) {
        const statCode = (statErr as NodeJS.ErrnoException | undefined)?.code;
        if (statCode === "ENOENT") {
          continue;
        }
        throw statErr;
      }

      const owner = readMutexOwner(mtxDir);
      if (owner && isMutexOwnerLive(mtxDir, owner)) {
        lastLivePid = owner.pid;
        if (Date.now() >= deadline) {
          throw opts.onLiveConflict
            ? opts.onLiveConflict(owner.pid)
            : new Error(`${opts.label} is held by active process PID ${owner.pid}.`);
        }
        sleepSyncMs(15);
        continue;
      }

      if (!owner) {
        // Owner may be in the microsecond window between mkdirSync and owner.json rename.
        const ageMs = Date.now() - dirStat.mtimeMs;
        if (ageMs < 5000) {
          if (Date.now() >= deadline) {
            throw opts.onLiveConflict && lastLivePid !== null
              ? opts.onLiveConflict(lastLivePid)
              : new Error(`${opts.label} contention; retry once competing process settles.`);
          }
          sleepSyncMs(15);
          continue;
        }
      }

      // Dead owner or abandoned empty mutex directory: re-verify inode stability, then atomically reclaim.
      const observedIno = dirStat.ino;
      sleepSyncMs(10);
      try {
        const recheckStat = fs.statSync(mtxDir);
        if (recheckStat.ino !== observedIno) {
          continue;
        }
        const recheckOwner = readMutexOwner(mtxDir);
        if (recheckOwner && isMutexOwnerLive(mtxDir, recheckOwner)) {
          lastLivePid = recheckOwner.pid;
          continue;
        }
        const reclaimDir = `${mtxDir}.reclaim.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
        fs.renameSync(mtxDir, reclaimDir);
        fs.rmSync(reclaimDir, { recursive: true, force: true });
      } catch {
        // Another reclaimer won or mutex disappeared; retry mkdirSync.
      }
    }
  }

  try {
    return fn();
  } finally {
    releaseDirMutex(mtxDir, sessionId);
  }
}

function parsePendingRecordPayload(raw: string, filePath: string): PersistedPendingOpenRecord {
  let parsed: Partial<PersistedPendingOpenRecord>;
  try {
    parsed = JSON.parse(raw) as Partial<PersistedPendingOpenRecord>;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Corrupt pending opening record ${filePath}: ${detail}`);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.version !== 1 ||
    typeof parsed.txHash !== "string" ||
    !TX_HASH_RE.test(normalizeTxHash(parsed.txHash)) ||
    typeof parsed.registryKey !== "string" ||
    parsed.registryKey.length === 0 ||
    typeof parsed.ownerSessionId !== "string" ||
    typeof parsed.ownerPid !== "number" ||
    !Number.isFinite(parsed.ownerPid)
  ) {
    throw new Error(`Invalid pending opening record schema in ${filePath}.`);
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
}

/**
 * Strictly read a pending opening record: returns `null` ONLY on `ENOENT` (absent/consumed),
 * and THROWS on permission errors (`EACCES`), truncated/corrupt JSON (`SyntaxError`), or
 * invalid schema so automatic funding never silently opens a duplicate channel.
 */
function readPendingRecordFromDiskStrict(filePath: string): PersistedPendingOpenRecord | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return null;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read pending opening record ${filePath}: ${detail}`);
  }
  return parsePendingRecordPayload(raw, filePath);
}

function readPendingRecordBestEffort(filePath: string): PersistedPendingOpenRecord | null {
  try {
    return readPendingRecordFromDiskStrict(filePath);
  } catch {
    return null;
  }
}

function readPendingRecordByHashStrict(txHash: string): PersistedPendingOpenRecord | null {
  const filePath = pendingOpenFilePath(txHash);
  if (!filePath) return null;
  return readPendingRecordFromDiskStrict(filePath);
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
    const rec = readPendingRecordFromDiskStrict(path.join(dir, entry));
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
 * Match a persisted pending-open record against either the current 8-field canonical key
 * (`networkPassphrase|mppChannelId|tokenContractId|client|provider|modelSlot|deposit|price`)
 * or a legacy 7-field pre-upgrade key (`rpcUrl|mppChannelId|client|provider|modelSlot|deposit|price`).
 * Returns a match priority score (`3` exact canonical, `2` legacy same-RPC, `1` legacy other-RPC, `0` no match).
 */
function pendingOpenMatchScore(
  record: PersistedPendingOpenRecord,
  matchKey: string | PendingOpenMatchKey,
): number {
  if (typeof matchKey === "string") {
    return record.registryKey === matchKey ? 3 : 0;
  }
  if (record.registryKey === matchKey.canonicalKey) {
    return 3;
  }
  const parts = record.registryKey.split("|");
  if (parts.length === 7) {
    const [recRpcUrl, recContract, recClient, recProvider, recSlot, recDeposit, recPrice] = parts;
    if (
      recContract === matchKey.mppChannelId &&
      recClient === matchKey.clientAddress &&
      recProvider === matchKey.providerAddress &&
      recSlot === String(matchKey.modelSlot) &&
      recDeposit === matchKey.depositStroops &&
      recPrice === matchKey.pricePerTokenStroops
    ) {
      return recRpcUrl === matchKey.rpcUrl ? 2 : 1;
    }
  }
  return 0;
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

  const existing = readPendingRecordBestEffort(filePath);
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
  const filePath = pendingOpenFilePath(clean);
  if (!filePath) return;
  const existing = readPendingRecordBestEffort(filePath);
  if (existing && isPendingRecordOwnedByActiveOwner(existing, sessionId)) {
    return;
  }
  deleteFileIgnoreMissing(filePath);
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
  const existing = readPendingRecordBestEffort(filePath);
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
 * Claim an adoptable (released or dead-owner) pending open matching `matchKey` from disk.
 * Serialized across processes with a directory mutex, migrates legacy 7-field registry keys
 * on adoption, and throws on unreadable or corrupt pending records instead of skipping them.
 */
export function claimAdoptablePendingOpen(
  matchKey: string | PendingOpenMatchKey,
  sessionId: string,
): SubmittedTxInfo | null {
  const dir = resolvePendingOpenDir();
  try {
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) {
      throw new Error(`ENOTDIR: ${dir} is not a directory`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return null;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to access pending-opens state directory ${dir}: ${detail}`);
  }

  const claimMtxDir = path.join(dir, ".claim.mtx");

  return withDirMutex(
    claimMtxDir,
    sessionId,
    { label: "pending opening claim mutex", timeoutMs: 2000 },
    () => {
      const scored = listPendingRecordsFromDiskStrict()
        .map((rec) => ({ rec, score: pendingOpenMatchScore(rec, matchKey) }))
        .filter(
          ({ rec, score }) => score > 0 && !isPendingRecordOwnedByActiveOwner(rec, sessionId),
        )
        .sort((a, b) => b.score - a.score || b.rec.updatedAtMs - a.rec.updatedAtMs);

      const chosen = scored[0]?.rec;
      if (!chosen) {
        return null;
      }

      const filePath = pendingOpenFilePath(chosen.txHash);
      if (!filePath) return null;

      // Preserve the record's original registryKey until on-chain token verification confirms
      // recovery (so a mismatched-token retry never corrupts a legacy 7-field pending record).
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
    },
  );
}

/**
 * Claim exclusive ownership of an explicitly supplied `resumeOpenTxHash`.
 * Throws if another live session or active process already owns it, or if an existing local
 * pending-open file for `txHash` is unreadable or corrupt.
 * Does NOT create a new persisted record in `pending-opens/` if none existed on disk.
 */
export function claimExplicitPendingOpen(
  txHash: string,
  sessionId: string,
): { tx: SubmittedTxInfo; backedByLocalPendingFile: boolean } {
  const clean = normalizeTxHash(txHash);
  const existing = readPendingRecordByHashStrict(clean);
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
 * Atomically acquire an exclusive cross-process lease for an active on-chain channel ID.
 * Serializes creation and dead-PID stale reclamation under a per-channel atomic directory
 * mutex, and publishes the `.lock` file only via complete temp-file write + atomic `link(2)`
 * or `rename(2)` so a partial/empty lock is never visible and a live owner's lock can never
 * be unlinked by a racing process.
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
  const mtxDir = channelLeaseMutexDirPath(channelOwnerKey);

  withDirMutex(
    mtxDir,
    sessionId,
    {
      label: `channel #${channelId} lease mutex`,
      timeoutMs: 350,
      onLiveConflict: (ownerPid) =>
        new Error(
          `Channel #${channelId} is already owned by active Starcast process PID ${ownerPid}.`,
        ),
    },
    () => {
      const recheckLocal = LIVE_CHANNEL_OWNERS.get(channelOwnerKey);
      if (recheckLocal && recheckLocal !== sessionId) {
        throw new Error(
          `Channel #${channelId} is already owned by another active Starcast session.`,
        );
      }

      const payload: PersistedChannelLease = {
        version: 1,
        channelOwnerKey,
        channelId: channelId.toString(),
        openTxHash,
        ownerPid: process.pid,
        ownerSessionId: sessionId,
        acquiredAtMs: Date.now(),
      };

      const tmpPath = path.join(
        leaseDir,
        `.${path.basename(lockPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
      );
      try {
        fs.writeFileSync(tmpPath, JSON.stringify(payload), {
          encoding: "utf8",
          mode: 0o600,
        });

        try {
          fs.linkSync(tmpPath, lockPath);
          LIVE_CHANNEL_OWNERS.set(channelOwnerKey, sessionId);
          return;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code !== "EEXIST") {
            const detail = err instanceof Error ? err.message : String(err);
            throw new Error(`Failed to persist channel lease in ${leaseDir}: ${detail}`);
          }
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

        // Stale lease from a dead process or discarded session: atomically replace while holding mutex.
        fs.renameSync(tmpPath, lockPath);
        LIVE_CHANNEL_OWNERS.set(channelOwnerKey, sessionId);
      } finally {
        deleteFileIgnoreMissing(tmpPath);
      }
    },
  );
}

/**
 * Release the exclusive channel lease when the owning session closes or shuts down.
 */
export function releaseLiveChannel(channelOwnerKey: string, sessionId: string): void {
  if (LIVE_CHANNEL_OWNERS.get(channelOwnerKey) === sessionId) {
    LIVE_CHANNEL_OWNERS.delete(channelOwnerKey);
  }
  const leaseDir = resolveChannelLeaseDir();
  if (!fs.existsSync(leaseDir)) {
    return;
  }
  const lockPath = channelLeaseFilePath(channelOwnerKey);
  const mtxDir = channelLeaseMutexDirPath(channelOwnerKey);
  try {
    withDirMutex(
      mtxDir,
      sessionId,
      { label: "channel lease release mutex", timeoutMs: 1000 },
      () => {
        const existing = readLeaseFromDisk(lockPath);
        if (
          existing &&
          existing.ownerPid === process.pid &&
          existing.ownerSessionId === sessionId
        ) {
          deleteFileIgnoreMissing(lockPath);
        }
      },
    );
  } catch {
    // Best-effort during shutdown if storage became unavailable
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
 * Strictly load a previously persisted off-chain voucher & accounting checkpoint from disk.
 * Returns `null` ONLY when no checkpoint exists (`ENOENT`), and THROWS on permission errors,
 * truncated JSON, or invalid schema so corrupted accounting state is never silently treated
 * as a clean zero-token channel.
 */
export function loadChannelCheckpoint(channelOwnerKey: string): PersistedChannelCheckpoint | null {
  const filePath = channelStateFilePath(channelOwnerKey);
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return null;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read channel voucher checkpoint ${filePath}: ${detail}`);
  }

  let parsed: Partial<PersistedChannelCheckpoint>;
  try {
    parsed = JSON.parse(raw) as Partial<PersistedChannelCheckpoint>;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Corrupt channel voucher checkpoint ${filePath}: ${detail}`);
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.version !== 1 ||
    parsed.channelOwnerKey !== channelOwnerKey ||
    typeof parsed.channelId !== "string" ||
    typeof parsed.voucherSeq !== "string" ||
    typeof parsed.cumulativeTokens !== "string" ||
    typeof parsed.cumulativeAmountStroops !== "string" ||
    (parsed.accountingVerified !== undefined && typeof parsed.accountingVerified !== "boolean") ||
    (parsed.turns !== undefined && !Array.isArray(parsed.turns))
  ) {
    throw new Error(`Invalid channel voucher checkpoint schema in ${filePath}.`);
  }
  return parsed as PersistedChannelCheckpoint;
}

/**
 * Remove the persisted voucher checkpoint after terminal on-chain settlement.
 */
export function deleteChannelCheckpoint(channelOwnerKey: string): void {
  deleteFileIgnoreMissing(channelStateFilePath(channelOwnerKey));
}
