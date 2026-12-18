import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MppDisputeBundle } from "./mpp.js";
import type { SubmittedTxInfo } from "./stellar.js";

/**
 * Durable cross-process state store for Starcast MPP channel sessions:
 *   - `pending-opens/<txHash>.json`: locally submitted unresolved `open_channel` transactions.
 *   - `channel-leases/.<sha256>.flock` + `<sha256>.lock`: OS kernel-managed `flock(2)` exclusive
 *     lease held for the entire active lifetime of a channel (auto-released by the kernel on
 *     exit or `SIGKILL`, immune to stale-reclamation pathname races), paired with an atomically
 *     published `.lock` metadata file whose unreadable or corrupt contents fail closed.
 *   - `channel-state/<sha256>.json`: versioned (`version: 2`) durable off-chain voucher,
 *     in-flight turn, recorded turns, top-up, dispute, and accounting verification checkpoint.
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
  updatedAtMs: number;
}

interface FlockOwnerMeta {
  pid: number;
  sessionId: string;
  acquiredAtMs: number;
}

interface KernelFlockHandle {
  flockPath: string;
  sessionId: string;
  child: ChildProcess;
  release: () => void;
}

type FlockBackend = { bin: string; argsPrefix: string[] };

const TX_HASH_RE = /^[0-9a-f]{64}$/;

const PYTHON_FLOCK_SCRIPT = `import fcntl, os, sys
p, m = sys.argv[1], sys.argv[2]
while True:
    fd = os.open(p, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        sys.exit(42)
    try:
        s1, s2 = os.fstat(fd), os.stat(p)
        if s1.st_ino == s2.st_ino and s1.st_dev == s2.st_dev:
            break
    except FileNotFoundError:
        pass
    os.close(fd)
os.ftruncate(fd, 0)
os.lseek(fd, 0, os.SEEK_SET)
os.write(fd, (m + "\\n").encode("utf-8"))
sys.stdout.write("OK\\n")
sys.stdout.flush()
try:
    sys.stdin.read()
except Exception:
    pass
`;

const PERL_FLOCK_SCRIPT = `use strict;
use Fcntl qw(:DEFAULT :flock SEEK_SET);
my ($p, $m) = @ARGV;
my $fh;
while (1) {
    sysopen($fh, $p, O_CREAT | O_RDWR, 0600) or die $!;
    if (!flock($fh, LOCK_EX | LOCK_NB)) { close($fh); exit(42); }
    my @s1 = stat($fh);
    my @s2 = stat($p);
    last if (@s1 && @s2 && $s1[0] == $s2[0] && $s1[1] == $s2[1]);
    close($fh);
}
truncate($fh, 0);
seek($fh, 0, SEEK_SET);
syswrite($fh, "$m\\n");
select(STDOUT); $| = 1;
print "OK\\n";
my $buf;
while (sysread(STDIN, $buf, 64)) {}
`;

let cachedFlockBackend: FlockBackend | null | undefined;
let exitHookRegistered = false;

/** Live in-process exclusive owner for each opening transaction hash (`txHash -> sessionId`). */
const LIVE_OPEN_TX_OWNERS = new Map<string, string>();

/** Live in-process exclusive owner for each active channel (`channelOwnerKey -> sessionId`). */
const LIVE_CHANNEL_OWNERS = new Map<string, string>();

/** Held OS kernel `flock(2)` handles keyed by `channelOwnerKey`. */
const LIVE_CHANNEL_FLOCKS = new Map<string, KernelFlockHandle>();

/** All currently active kernel `flock(2)` handles in this process (for clean exit teardown). */
const ALL_ACTIVE_FLOCKS = new Set<KernelFlockHandle>();

function registerExitCleanupOnce(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const handle of [...ALL_ACTIVE_FLOCKS]) {
      handle.release();
    }
  });
}

function resolveFlockBackend(): FlockBackend {
  if (cachedFlockBackend !== undefined) {
    if (cachedFlockBackend === null) {
      throw new Error(
        "Unable to locate python3 or perl for OS kernel flock(2) channel lease locking.",
      );
    }
    return cachedFlockBackend;
  }

  const pyCandidates = [
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
    "/usr/bin/python3",
    "python3",
  ];
  for (const bin of pyCandidates) {
    try {
      const r = spawnSync(bin, ["-c", "import fcntl, os, sys"], {
        stdio: "ignore",
        timeout: 3000,
      });
      if (r.status === 0 && !r.error) {
        cachedFlockBackend = { bin, argsPrefix: ["-u", "-c", PYTHON_FLOCK_SCRIPT] };
        return cachedFlockBackend;
      }
    } catch {
      // Try next candidate
    }
  }

  const perlCandidates = ["/usr/bin/perl", "/usr/local/bin/perl", "perl"];
  for (const bin of perlCandidates) {
    try {
      const r = spawnSync(bin, ["-MFcntl=:flock", "-e", "1"], {
        stdio: "ignore",
        timeout: 3000,
      });
      if (r.status === 0 && !r.error) {
        cachedFlockBackend = { bin, argsPrefix: ["-e", PERL_FLOCK_SCRIPT] };
        return cachedFlockBackend;
      }
    } catch {
      // Try next candidate
    }
  }

  cachedFlockBackend = null;
  throw new Error("Unable to locate python3 or perl for OS kernel flock(2) channel lease locking.");
}

function readFlockOwnerPid(flockPath: string): number | null {
  try {
    const raw = fs.readFileSync(flockPath, "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<FlockOwnerMeta>;
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return parsed.pid;
    }
    return null;
  } catch {
    return null;
  }
}

function spawnFlockAttempt(
  backend: FlockBackend,
  flockPath: string,
  metaJson: string,
  sessionId: string,
): Promise<{ ok: true; handle: KernelFlockHandle } | { ok: false; busy: boolean; detail: string }> {
  return new Promise((resolve) => {
    const child = spawn(backend.bin, [...backend.argsPrefix, flockPath, metaJson], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let settled = false;
    let stdoutBuf = "";
    let stderrBuf = "";

    const finish = (
      result: { ok: true; handle: KernelFlockHandle } | { ok: false; busy: boolean; detail: string },
    ) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const makeHandle = (): KernelFlockHandle => {
      let released = false;
      const handle: KernelFlockHandle = {
        flockPath,
        sessionId,
        child,
        release: () => {
          if (released) return;
          released = true;
          ALL_ACTIVE_FLOCKS.delete(handle);
          try {
            child.stdin?.end();
          } catch {
            // Ignore
          }
          try {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
          } catch {
            // Ignore
          }
        },
      };
      registerExitCleanupOnce();
      ALL_ACTIVE_FLOCKS.add(handle);
      child.once("exit", () => {
        ALL_ACTIVE_FLOCKS.delete(handle);
      });
      child.unref();
      (child.stdin as { unref?: () => void } | null)?.unref?.();
      (child.stdout as { unref?: () => void } | null)?.unref?.();
      (child.stderr as { unref?: () => void } | null)?.unref?.();
      return handle;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      if (stdoutBuf.includes("OK")) {
        finish({ ok: true, handle: makeHandle() });
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      finish({ ok: false, busy: false, detail: err.message });
    });
    child.once("exit", (code, signal) => {
      if (code === 42) {
        finish({ ok: false, busy: true, detail: "EWOULDBLOCK" });
      } else {
        finish({
          ok: false,
          busy: false,
          detail: stderrBuf.trim() || `flock helper exited (${code ?? signal ?? "unknown"})`,
        });
      }
    });
  });
}

/**
 * Acquire an OS kernel-managed `flock(2)` exclusive lock on `flockPath`.
 * The lock is held by an open kernel file description until `handle.release()` is called or
 * the owning Node process exits or is `SIGKILL`ed (at which point the pipe EOF closes the
 * helper immediately and the kernel releases `flock(2)` with zero stale-pathname reclamation).
 */
async function acquireKernelFlock(
  flockPath: string,
  sessionId: string,
  opts: {
    label: string;
    timeoutMs: number;
    onBusy: (ownerPid: number | null) => Error;
  },
): Promise<KernelFlockHandle> {
  const parentDir = path.dirname(flockPath);
  ensureDirStrict(parentDir, opts.label);
  const backend = resolveFlockBackend();
  const metaJson = JSON.stringify({
    pid: process.pid,
    sessionId,
    acquiredAtMs: Date.now(),
  } satisfies FlockOwnerMeta);
  const deadline = Date.now() + opts.timeoutMs;

  for (;;) {
    const attempt = await spawnFlockAttempt(backend, flockPath, metaJson, sessionId);
    if (attempt.ok) {
      return attempt.handle;
    }
    if (!attempt.busy) {
      throw new Error(`Failed to persist ${opts.label} in ${parentDir}: ${attempt.detail}`);
    }
    const ownerPid = readFlockOwnerPid(flockPath);
    if (Date.now() >= deadline) {
      throw opts.onBusy(ownerPid);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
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

function channelLeaseFlockFilePath(channelOwnerKey: string): string {
  return path.join(resolveChannelLeaseDir(), `.${sha256Hex(channelOwnerKey)}.flock`);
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
      .filter(({ rec, score }) => score > 0 && !isPendingRecordOwnedByActiveOwner(rec, sessionId))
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

/**
 * Strictly read an existing `.lock` lease metadata file: returns `null` ONLY on `ENOENT`,
 * and THROWS on `EACCES`, truncated JSON (`SyntaxError`), or invalid schema so an unreadable
 * or tampered lease file is never silently treated as abandoned.
 */
function readLeaseFromDiskStrict(lockPath: string): PersistedChannelLease | null {
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return null;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read channel lease ${lockPath}: ${detail}`);
  }

  let parsed: Partial<PersistedChannelLease>;
  try {
    parsed = JSON.parse(raw) as Partial<PersistedChannelLease>;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Corrupt channel lease ${lockPath}: ${detail}`);
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.version !== 1 ||
    typeof parsed.channelOwnerKey !== "string" ||
    typeof parsed.ownerPid !== "number" ||
    !Number.isInteger(parsed.ownerPid) ||
    parsed.ownerPid <= 0 ||
    typeof parsed.ownerSessionId !== "string"
  ) {
    throw new Error(`Invalid channel lease schema in ${lockPath}.`);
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
}

function readLeaseBestEffort(lockPath: string): PersistedChannelLease | null {
  try {
    return readLeaseFromDiskStrict(lockPath);
  } catch {
    return null;
  }
}

/**
 * Atomically acquire an exclusive cross-process lease for an active on-chain channel ID.
 * Acquires and holds an OS kernel-managed `flock(2)` lock on `<leaseDir>/.<sha256>.flock`
 * for the entire channel lifetime (auto-released by the kernel on exit or `SIGKILL` with no
 * stale pathname reclamation race), then atomically publishes `<sha256>.lock` via complete
 * temp-file `link(2)` or `rename(2)` after verifying any pre-existing `.lock` belongs to a
 * dead process (failing closed on unreadable or truncated `.lock` files).
 */
export async function claimLiveChannel(
  channelOwnerKey: string,
  sessionId: string,
  channelId: bigint,
  openTxHash: string | null = null,
): Promise<void> {
  const existingLocal = LIVE_CHANNEL_OWNERS.get(channelOwnerKey);
  if (existingLocal && existingLocal !== sessionId) {
    throw new Error(
      `Channel #${channelId} is already owned by another active Starcast session.`,
    );
  }
  const existingFlock = LIVE_CHANNEL_FLOCKS.get(channelOwnerKey);
  if (existingFlock && existingFlock.sessionId === sessionId) {
    LIVE_CHANNEL_OWNERS.set(channelOwnerKey, sessionId);
    return;
  }

  const leaseDir = resolveChannelLeaseDir();
  ensureDirStrict(leaseDir, "channel lease");
  const lockPath = channelLeaseFilePath(channelOwnerKey);
  const flockPath = channelLeaseFlockFilePath(channelOwnerKey);

  const flockHandle = await acquireKernelFlock(flockPath, sessionId, {
    label: `channel #${channelId} lease`,
    timeoutMs: 250,
    onBusy: (ownerPid) =>
      new Error(
        ownerPid !== null
          ? `Channel #${channelId} is already owned by active Starcast process PID ${ownerPid}.`
          : `Channel #${channelId} is already owned by another active Starcast process.`,
      ),
  });

  const tmpPath = path.join(
    leaseDir,
    `.${path.basename(lockPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );

  try {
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

    fs.writeFileSync(tmpPath, JSON.stringify(payload), {
      encoding: "utf8",
      mode: 0o600,
    });

    let linked = false;
    try {
      fs.linkSync(tmpPath, lockPath);
      linked = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to persist channel lease in ${leaseDir}: ${detail}`);
      }
    }

    if (!linked) {
      const existing = readLeaseFromDiskStrict(lockPath);
      if (existing) {
        if (existing.ownerPid === process.pid && existing.ownerSessionId === sessionId) {
          LIVE_CHANNEL_FLOCKS.set(channelOwnerKey, flockHandle);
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
      // Verified dead-PID lease while holding kernel flock: atomically replace .lock.
      fs.renameSync(tmpPath, lockPath);
    }

    LIVE_CHANNEL_FLOCKS.set(channelOwnerKey, flockHandle);
    LIVE_CHANNEL_OWNERS.set(channelOwnerKey, sessionId);
  } catch (err) {
    flockHandle.release();
    throw err;
  } finally {
    deleteFileIgnoreMissing(tmpPath);
  }
}

/**
 * Release the exclusive channel lease and its held kernel `flock(2)` when closing or shutting down.
 */
export function releaseLiveChannel(channelOwnerKey: string, sessionId: string): void {
  if (LIVE_CHANNEL_OWNERS.get(channelOwnerKey) === sessionId) {
    LIVE_CHANNEL_OWNERS.delete(channelOwnerKey);
  }
  const flockHandle = LIVE_CHANNEL_FLOCKS.get(channelOwnerKey);
  const ownedFlock = flockHandle !== undefined && flockHandle.sessionId === sessionId;
  if (ownedFlock) {
    LIVE_CHANNEL_FLOCKS.delete(channelOwnerKey);
  }

  const lockPath = channelLeaseFilePath(channelOwnerKey);
  if (ownedFlock) {
    const existing = readLeaseBestEffort(lockPath);
    if (
      existing &&
      existing.ownerPid === process.pid &&
      existing.ownerSessionId === sessionId
    ) {
      deleteFileIgnoreMissing(lockPath);
    }
    flockHandle.release();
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
    (parsed.version !== 1 && parsed.version !== 2) ||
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
