import fs from "node:fs";
import path from "node:path";
import type { MppDisputeBundle } from "./mpp.js";
import {
  type KernelFlockHandle,
  acquireKernelFlock,
  deleteFileIgnoreMissing,
  resolveStateRootDir,
  sha256Hex,
  writeJsonAtomicStrict,
} from "./shared/state.js";
import type { SubmittedTxInfo } from "./shared/stellar.js";
import type { OpenCharge } from "./stream_validator.js";

export {
  ChannelLeaseBusyError,
  type PersistedChannelLease,
  type SavedWallet,
  assertChannelLeasesAvailable,
  claimLiveChannel,
  claimSavedWallet,
  isChannelLeaseLost,
  readSavedWalletSecret,
  releaseLiveChannel,
  resolveChannelLeaseDir,
  resolveStateRootDir,
  savedWalletPath,
  writeJsonAtomicStrict,
} from "./shared/state.js";

/**
 * Durable cross-process state store for Starcast MPP channel sessions:
 *   - `pending-opens/<txHash>.json`: locally submitted unresolved `open_channel` transactions.
 *   - `channel-state/<sha256>.json`: versioned (`version: 2`) durable off-chain voucher,
 *     in-flight turn, recorded turns, top-up, dispute, and accounting verification checkpoint.
 *   - `vault-state/<sha256>.json`: leases, latest vouchers, and unconfirmed transactions of one
 *     `mpp-vault`. The wallet's vaults share one `channel-leases` lock.
 *
 * The locks and the saved wallet are in `shared/state.ts`.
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
  finishReason: "stop" | "length" | "tool_calls";
  traceRoot: string;
  responseHash: string;
  tokPerSec: number;
  tampered: boolean;
  tamperedLayer: number | null;
  tamperedRow: number | null;
  disputeBundle?: MppDisputeBundle;
}

export interface PersistedRecordedTurnFull extends PersistedRecordedTurn {
  cumulativeAmountStroops: string;
  elapsedMs: number;
  stopped: boolean;
  finalVoucher: PersistedSignedVoucher;
}

export interface PersistedInFlightTurn {
  startedAtMs: number;
  priorCumulativeTokens: string;
  priorVoucherSeq: string;
  highestInterimVoucherSeq: string | null;
  highestInterimTokens: string | null;
  highestInterimAmountStroops: string | null;
}

export interface PersistedPendingTopUp {
  operationId?: string | null;
  txHash: string | null;
  submittedTx: SubmittedTxInfo | null;
  extraStroops?: string;
  expectedMinDepositStroops: string;
  txConfirmed: boolean;
  txSubmittedViaRpc: boolean;
  ledgerConfirmedReadback: boolean;
  gatewaySynced: boolean;
}

export interface PersistedCompletedTopUp {
  txHash: string | null;
  extraStroops: string;
  newDepositStroops: string;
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

export interface BisectionState {
  lo: number;
  hi: number;
  round: number;
  awaitChallenger: boolean;
  /** The judge verifies a Merkle proof on `worker_commit_mid`; kept so a resume need not guess. */
  needsMidProof?: boolean;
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
  bisectionState: BisectionState | null;
  slashed: boolean;
  slashTxHash?: string;
  verdict?: PersistedOpmlFraudVerdict;
}

export type PersistedSessionLifecycle = "open" | "disputing" | "closing" | "closed";

export interface PersistedChannelCheckpoint {
  version: 1 | 2;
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
  inFlightTurn?: PersistedInFlightTurn | null;
  turnsCount: number;
  accountingVerified?: boolean;
  unreconciledReason?: string | null;
  pendingTopUpReconciliation?: PersistedPendingTopUp | null;
  completedTopUpOperations?: Record<string, PersistedCompletedTopUp>;
  turns?: PersistedRecordedTurnFull[];
  activeDispute?: PersistedActiveDispute | null;
  lifecycle?: PersistedSessionLifecycle;
  /** Set when the user's chosen total differs from the gateway's: no more chats, only a close. */
  closeOnlyReason?: string | null;
  /** Highest channel total in any voucher we signed, interim ones included. */
  highestSignedTokens?: string;
  /** A reply whose final charge may still be owed. */
  openCharge?: OpenCharge | null;
  /** Requests that got no answer, one of which may be owed as well. */
  unanswered?: OpenCharge[];
  updatedAtMs: number;
}

const TX_HASH_RE = /^[0-9a-f]{64}$/;
const NON_NEG_INT_RE = /^\d+$/;

/** Live in-process exclusive owner for each opening transaction hash (`txHash -> sessionId`). */
const LIVE_OPEN_TX_OWNERS = new Map<string, string>();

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
  return path.join(resolveStateRootDir(), "pending-opens");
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

function channelStateFilePath(channelOwnerKey: string): string {
  return path.join(resolveChannelStateDir(), `${sha256Hex(channelOwnerKey)}.json`);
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

/**
 * Whether another session still has first claim on a pending open. A live PID only counts until
 * the transaction's `maxTime`: after that the number may belong to an unrelated process, the
 * transaction can no longer land, and the channel's kernel lease decides who owns the result.
 */
function isPendingRecordClaimedElsewhere(
  record: PersistedPendingOpenRecord,
  requestingSessionId: string,
): boolean {
  if (!isPendingRecordOwnedByActiveOwner(record, requestingSessionId)) return false;
  if (record.ownerPid === process.pid || record.maxTimeUnix === null) return true;
  return Date.now() / 1000 <= record.maxTimeUnix;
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
  // Same wallet, contract, token, provider, and model with a different budget or price: still
  // our unfinished open. Recovery adopts the on-chain deposit and price.
  if (parts.length === 8 && parts.slice(0, 6).join("|") === matchKey.canonicalKey.split("|").slice(0, 6).join("|")) {
    return 0.5;
  }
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
 * Serialized across processes with a kernel `flock(2)` lock, adopts legacy 7-field registry
 * keys without overwriting them prior to on-chain verification, and throws on unreadable or
 * corrupt pending records instead of skipping them.
 */
export async function claimAdoptablePendingOpen(
  matchKey: string | PendingOpenMatchKey,
  sessionId: string,
): Promise<SubmittedTxInfo | null> {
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

  const claimFlockPath = path.join(dir, ".claim.flock");
  const lockHandle = await acquireKernelFlock(claimFlockPath, sessionId, {
    label: "pending opening claim lock",
    timeoutMs: 2000,
    onBusy: (pid) =>
      new Error(
        pid !== null
          ? `Pending opening state is held by active Starcast process PID ${pid}.`
          : "Pending opening state contention; retry once competing process settles.",
      ),
  });

  try {
    const scored = listPendingRecordsFromDiskStrict()
      .map((rec) => ({ rec, score: pendingOpenMatchScore(rec, matchKey) }))
      .filter(({ rec, score }) => score > 0 && !isPendingRecordClaimedElsewhere(rec, sessionId))
      .sort((a, b) => b.score - a.score || b.rec.updatedAtMs - a.rec.updatedAtMs);

    const chosen = scored[0]?.rec;
    if (!chosen) {
      return null;
    }

    const filePath = pendingOpenFilePath(chosen.txHash);
    if (!filePath) return null;

    // Preserve original registryKey until on-chain token verification confirms recovery.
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
  } finally {
    lockHandle.release();
  }
}

/**
 * Claim exclusive ownership of an explicitly supplied `resumeOpenTxHash`.
 * Throws if another live session or active process already owns it, or if an existing local
 * pending-open file for `txHash` is unreadable or corrupt.
 * Does NOT create a new persisted record in `pending-opens/` if none existed on disk.
 */
/** Unfinished opens of this wallet and provider that no live session is working on. */
export function listAdoptablePendingOpens(
  matchKey: Parameters<typeof pendingOpenMatchScore>[1],
  sessionId: string,
): SubmittedTxInfo[] {
  return listPendingRecordsFromDiskStrict()
    .filter((rec) => pendingOpenMatchScore(rec, matchKey) > 0 && !isPendingRecordClaimedElsewhere(rec, sessionId))
    .map(recordToSubmittedTxInfo);
}

/**
 * Stop offering an open for recovery, but keep its record: it may be the only local trace of a
 * deposit. Returns where the record is now.
 */
export function setAsidePendingOpen(txHash: string): string {
  const filePath = pendingOpenFilePath(txHash);
  if (!filePath) throw new Error(`Invalid transaction hash ${txHash}`);
  const kept = `${filePath}.unresolved`;
  fs.renameSync(filePath, kept);
  return kept;
}

export async function claimExplicitPendingOpen(
  txHash: string,
  sessionId: string,
): Promise<{ tx: SubmittedTxInfo; backedByLocalPendingFile: boolean }> {
  const clean = normalizeTxHash(txHash);
  const dir = resolvePendingOpenDir();
  let lockHandle: KernelFlockHandle | null = null;
  let dirExists = false;
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Failed to access pending-opens state directory ${dir}: not a valid directory`);
    }
    dirExists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      throw err;
    }
  }

  if (dirExists) {
    lockHandle = await acquireKernelFlock(path.join(dir, ".claim.flock"), sessionId, {
      label: "explicit pending opening claim lock",
      timeoutMs: 2000,
      onBusy: (pid) =>
        new Error(
          pid !== null
            ? `Pending opening state is held by active Starcast process PID ${pid}.`
            : "Pending opening state contention; retry once competing process settles.",
        ),
    });
  }

  try {
    const existing = readPendingRecordByHashStrict(clean);
    const liveOwner = LIVE_OPEN_TX_OWNERS.get(clean);
    if (liveOwner && liveOwner !== sessionId) {
      throw new Error(
        `Opening transaction ${clean} is already owned by another active Starcast session.`,
      );
    }
    if (existing && isPendingRecordClaimedElsewhere(existing, sessionId)) {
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
  } finally {
    lockHandle?.release();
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
 * Accepts both legacy `version: 1` and current `version: 2` schemas, returns `null` ONLY on
 * `ENOENT`, and THROWS on permission errors, truncated JSON, or invalid schema.
 */
export function loadChannelCheckpoint(channelOwnerKey: string): PersistedChannelCheckpoint | null {
  const checkpoint = readCheckpointFile(channelStateFilePath(channelOwnerKey));
  if (checkpoint && checkpoint.channelOwnerKey !== channelOwnerKey) {
    throw new Error(
      `Invalid channel voucher checkpoint schema in ${channelStateFilePath(channelOwnerKey)}.`,
    );
  }
  return checkpoint;
}

/** Every saved channel checkpoint, newest first. Throws on an unreadable file. */
export function listChannelCheckpoints(): PersistedChannelCheckpoint[] {
  const dir = resolveChannelStateDir();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return [];
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to access channel-state directory ${dir}: ${detail}`);
  }
  return entries
    .filter((name) => name.endsWith(".json") && !name.startsWith("."))
    .map((name) => readCheckpointFile(path.join(dir, name)))
    .filter((cp): cp is PersistedChannelCheckpoint => cp !== null)
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

function readCheckpointFile(filePath: string): PersistedChannelCheckpoint | null {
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
    (parsed.version !== 1 && parsed.version !== 2) ||
    typeof parsed.channelOwnerKey !== "string" ||
    typeof parsed.channelId !== "string" ||
    !NON_NEG_INT_RE.test(parsed.channelId) ||
    typeof parsed.voucherSeq !== "string" ||
    !NON_NEG_INT_RE.test(parsed.voucherSeq) ||
    typeof parsed.cumulativeTokens !== "string" ||
    !NON_NEG_INT_RE.test(parsed.cumulativeTokens) ||
    typeof parsed.cumulativeAmountStroops !== "string" ||
    !NON_NEG_INT_RE.test(parsed.cumulativeAmountStroops) ||
    (parsed.depositStroops !== undefined &&
      (typeof parsed.depositStroops !== "string" || !NON_NEG_INT_RE.test(parsed.depositStroops))) ||
    (parsed.pricePerTokenStroops !== undefined &&
      (typeof parsed.pricePerTokenStroops !== "string" ||
        !NON_NEG_INT_RE.test(parsed.pricePerTokenStroops))) ||
    (parsed.accountingVerified !== undefined && typeof parsed.accountingVerified !== "boolean") ||
    (parsed.highestSignedTokens !== undefined &&
      (typeof parsed.highestSignedTokens !== "string" ||
        !NON_NEG_INT_RE.test(parsed.highestSignedTokens))) ||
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

// ---------------------------------------------------------------------------
// `mpp-vault` checkpoints
// ---------------------------------------------------------------------------

export interface PersistedVaultVoucher {
  voucherSeq: string;
  cumulativeTokens: string;
  cumulativeAmountStroops: string;
  traceRootHex: string;
  responseHashHex: string;
  signatureHex: string;
}

export interface PersistedVaultLease {
  providerUrl: string;
  provider: string;
  tier: 0 | 1;
  modelSlot: number;
  leaseId: string;
  capStroops: string;
  expiryLedger: number;
  /** First ledger at which the provider can no longer claim against this lease. */
  unlockLedger: number;
  routerSignerPkHex: string;
  routerSigHex: string;
  /** Highest voucher sequence ever signed. Written before the voucher is sent. */
  voucherSeq: string;
  cumulativeTokens: string;
  spentStroops: string;
  finalVoucher: PersistedVaultVoucher | null;
  /** No new turns use it. The provider can still claim it until `unlockLedger`. */
  retired: boolean;
  /** The Coordinator already returned its unused part to the vault. */
  freed: boolean;
  /** A reply on this lease whose final charge may still be owed. */
  openCharge?: OpenCharge | null;
  /** Requests on this lease that got no answer, one of which may be owed as well. */
  unanswered?: OpenCharge[];
}

export interface PersistedVaultCheckpoint {
  version: 1;
  /** Network, vault contract, and wallet. */
  ownerKey: string;
  /** Null while the `open_vault` transaction in `pendingOpen` is unconfirmed. */
  vaultId: string | null;
  pendingOpen: SubmittedTxInfo | null;
  pendingTopUp: { extraStroops: string; tx: SubmittedTxInfo } | null;
  usageStroops: string;
  leases: PersistedVaultLease[];
  updatedAtMs: number;
}

export function resolveVaultStateDir(): string {
  return path.join(resolveStateRootDir(), "vault-state");
}

function vaultStateFilePath(ownerKey: string, vaultId: string | null): string {
  return path.join(resolveVaultStateDir(), `${sha256Hex(`${ownerKey}|${vaultId ?? "opening"}`)}.json`);
}

export function saveVaultCheckpoint(checkpoint: PersistedVaultCheckpoint): void {
  writeJsonAtomicStrict(
    vaultStateFilePath(checkpoint.ownerKey, checkpoint.vaultId),
    checkpoint,
    "vault checkpoint",
  );
}

export function deleteVaultCheckpoint(ownerKey: string, vaultId: string | null): void {
  deleteFileIgnoreMissing(vaultStateFilePath(ownerKey, vaultId));
}

/** Every saved vault of `ownerKey`, newest first. Throws on an unreadable or malformed file. */
export function listVaultCheckpoints(ownerKey: string): PersistedVaultCheckpoint[] {
  const dir = resolveVaultStateDir();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return [];
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to access vault-state directory ${dir}: ${detail}`);
  }
  return entries
    .filter((name) => name.endsWith(".json") && !name.startsWith("."))
    .map((name) => readVaultCheckpointFile(path.join(dir, name)))
    .filter((cp) => cp.ownerKey === ownerKey)
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

function readVaultCheckpointFile(filePath: string): PersistedVaultCheckpoint {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Corrupt vault checkpoint ${filePath}: ${detail}`);
  }
  if (!isVaultCheckpoint(parsed)) {
    throw new Error(`Invalid vault checkpoint schema in ${filePath}.`);
  }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDecimal(value: unknown): value is string {
  return typeof value === "string" && NON_NEG_INT_RE.test(value);
}

function isHexOfBytes(value: unknown, bytes: number): value is string {
  return typeof value === "string" && value.length === bytes * 2 && /^[0-9a-f]+$/.test(value);
}

function isSubmittedTx(value: unknown): value is SubmittedTxInfo {
  return isRecord(value) && isHexOfBytes(value.txHash, 32) && Number.isInteger(value.submittedAtUnix);
}

function isVaultVoucher(value: unknown): value is PersistedVaultVoucher {
  return (
    isRecord(value) &&
    isDecimal(value.voucherSeq) &&
    isDecimal(value.cumulativeTokens) &&
    isDecimal(value.cumulativeAmountStroops) &&
    isHexOfBytes(value.traceRootHex, 32) &&
    isHexOfBytes(value.responseHashHex, 32) &&
    isHexOfBytes(value.signatureHex, 64)
  );
}

function isVaultLease(value: unknown): value is PersistedVaultLease {
  return (
    isRecord(value) &&
    typeof value.providerUrl === "string" &&
    typeof value.provider === "string" &&
    (value.tier === 0 || value.tier === 1) &&
    Number.isInteger(value.modelSlot) &&
    isDecimal(value.leaseId) &&
    isDecimal(value.capStroops) &&
    Number.isInteger(value.expiryLedger) &&
    Number.isInteger(value.unlockLedger) &&
    isHexOfBytes(value.routerSignerPkHex, 32) &&
    isHexOfBytes(value.routerSigHex, 64) &&
    isDecimal(value.voucherSeq) &&
    isDecimal(value.cumulativeTokens) &&
    isDecimal(value.spentStroops) &&
    (value.finalVoucher === null || isVaultVoucher(value.finalVoucher)) &&
    typeof value.retired === "boolean" &&
    typeof value.freed === "boolean"
  );
}

function isVaultCheckpoint(value: unknown): value is PersistedVaultCheckpoint {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.ownerKey === "string" &&
    (value.vaultId === null || isDecimal(value.vaultId)) &&
    (value.pendingOpen === null || isSubmittedTx(value.pendingOpen)) &&
    (value.pendingTopUp === null ||
      (isRecord(value.pendingTopUp) &&
        isDecimal(value.pendingTopUp.extraStroops) &&
        isSubmittedTx(value.pendingTopUp.tx))) &&
    isDecimal(value.usageStroops) &&
    Array.isArray(value.leases) &&
    value.leases.every(isVaultLease) &&
    Number.isInteger(value.updatedAtMs)
  );
}
