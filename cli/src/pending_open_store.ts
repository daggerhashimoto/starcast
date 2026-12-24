import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MppDisputeBundle } from "./mpp.js";
import type { SubmittedTxInfo } from "./stellar.js";
import type { OpenCharge } from "./stream_validator.js";

/**
 * Durable cross-process state store for Starcast MPP channel sessions:
 *   - `pending-opens/<txHash>.json`: locally submitted unresolved `open_channel` transactions.
 *   - `channel-leases/.<sha256>.flock` + `<sha256>.lock`: OS kernel-managed `flock(2)` exclusive
 *     lease held for the entire active lifetime of a channel (auto-released by the kernel on
 *     exit or `SIGKILL`, immune to stale-reclamation pathname races), paired with an atomically
 *     published `.lock` metadata file whose unreadable or corrupt contents fail closed.
 *   - `channel-state/<sha256>.json`: versioned (`version: 2`) durable off-chain voucher,
 *     in-flight turn, recorded turns, top-up, dispute, and accounting verification checkpoint.
 *   - `vault-state/<sha256>.json`: leases, latest vouchers, and unconfirmed transactions of one
 *     `mpp-vault`. The wallet's vaults share one `channel-leases` lock.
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

/** The channel is in use by another live Starcast session, as opposed to a broken lock setup. */
export class ChannelLeaseBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelLeaseBusyError";
  }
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
const NON_NEG_INT_RE = /^\d+$/;

// Both helpers ignore terminal signals: Ctrl+C reaches the whole process group, and the lease
// must outlive it until Node has finished settling and closes the pipe.
const PYTHON_FLOCK_SCRIPT = `import fcntl, os, signal, sys
for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
    signal.signal(s, signal.SIG_IGN)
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
$SIG{$_} = 'IGNORE' for qw(INT TERM HUP);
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

function hasHelperExited(flock: KernelFlockHandle): boolean {
  return flock.child.exitCode !== null || flock.child.signalCode !== null;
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
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : String(process.pid);
  return path.join(os.tmpdir(), `starcast-state-${uid}`);
}

export interface SavedWallet {
  secret: string;
  filePath: string;
  created: boolean;
  release: () => void;
  /** The lock helper was killed, so another proxy can take the wallet. */
  isLost: () => boolean;
}

/**
 * Load the saved Testnet wallet, creating it on first use, and lock it for this session.
 * One wallet has one transaction sequence, so two live proxies must not share it.
 */
export async function claimSavedWallet(
  sessionId: string,
  generateSecret: () => string,
): Promise<SavedWallet> {
  if (!process.env.STARCAST_STATE_DIR?.trim() && !os.homedir()) {
    throw new Error("No home directory to save a wallet in. Set STARCAST_STATE_DIR or pass --wallet.");
  }
  const filePath = savedWalletPath();
  const lock = await acquireKernelFlock(`${filePath}.flock`, sessionId, {
    label: "saved Testnet wallet",
    timeoutMs: 250,
    onBusy: (pid) =>
      new Error(
        `The saved Testnet wallet (${filePath}) is in use by another Starcast proxy${pid !== null ? ` (PID ${pid})` : ""}. Pass --wallet to run a second proxy.`,
      ),
  });
  const held = { filePath, release: lock.release, isLost: () => hasHelperExited(lock) };
  try {
    const existing = readSavedWalletSecret();
    if (existing !== null) {
      return { ...held, secret: existing, created: false };
    }
    const secret = generateSecret();
    writeJsonAtomicStrict(filePath, { version: 1, network: "testnet", secret }, "Testnet wallet");
    return { ...held, secret, created: true };
  } catch (err) {
    lock.release();
    throw err;
  }
}

export function savedWalletPath(): string {
  return path.join(resolveStateRootDir(), "testnet-wallet.json");
}

/** Secret of the saved Testnet wallet, or null if none was created yet. */
export function readSavedWalletSecret(): string | null {
  const filePath = savedWalletPath();
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw new Error(`Failed to read saved wallet ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let secret: unknown;
  try {
    secret = (JSON.parse(raw) as { secret?: unknown }).secret;
  } catch {
    secret = undefined;
  }
  if (typeof secret !== "string" || !secret) {
    throw new Error(`Saved wallet ${filePath} is unreadable; move it aside or pass --wallet.`);
  }
  return secret;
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
    let existing: fs.Stats | null = null;
    try {
      existing = fs.lstatSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw err;
      }
    }
    if (existing?.isSymbolicLink()) {
      throw new Error(`ELOOP: refusing to use symlinked state directory ${dir}`);
    }
    if (!existing) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink()) {
      throw new Error(`ELOOP: refusing to use symlinked state directory ${dir}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`ENOTDIR: ${dir} is not a directory`);
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new Error(
        `EACCES: state directory ${dir} is owned by UID ${stat.uid}, expected current UID ${process.getuid()}`,
      );
    }
    if ((stat.mode & 0o077) !== 0) {
      fs.chmodSync(dir, 0o700);
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to persist ${label} in ${dir}: ${detail}`);
  }
}

export function writeJsonAtomicStrict(filePath: string, payload: unknown, label: string): void {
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
      flag: "wx",
    });
    const fd = fs.openSync(tmpPath, "r+");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
    try {
      const dirFd = fs.openSync(dir, "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Directory fsync is best-effort on filesystems that disallow it.
    }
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

/** Fail before any deposit is broadcast if a channel lease could not be taken afterwards. */
export function assertChannelLeasesAvailable(): void {
  ensureDirStrict(resolveChannelLeaseDir(), "channel lease");
  resolveFlockBackend();
}

/**
 * Whether this session's lock helper was killed, which frees the kernel lock while we still run.
 * Another process may have used the channel since, so our view of it can no longer be trusted.
 */
export function isChannelLeaseLost(channelOwnerKey: string, sessionId: string): boolean {
  const flock = LIVE_CHANNEL_FLOCKS.get(channelOwnerKey);
  return flock?.sessionId === sessionId && hasHelperExited(flock);
}

/**
 * Atomically acquire an exclusive cross-process lease for an active on-chain channel ID.
 * Acquires and holds an OS kernel-managed `flock(2)` lock on `<leaseDir>/.<sha256>.flock`
 * for the entire channel lifetime (auto-released by the kernel on exit or `SIGKILL` with no
 * stale pathname reclamation race), then atomically publishes `<sha256>.lock` via complete
 * temp-file `link(2)` or `rename(2)`, failing closed on unreadable or truncated `.lock` files.
 */
export async function claimLiveChannel(
  channelOwnerKey: string,
  sessionId: string,
  channelId: bigint,
  openTxHash: string | null = null,
  label = `Channel #${channelId}`,
): Promise<void> {
  const existingLocal = LIVE_CHANNEL_OWNERS.get(channelOwnerKey);
  if (existingLocal && existingLocal !== sessionId) {
    throw new ChannelLeaseBusyError(`${label} is already owned by another active Starcast session.`);
  }
  const existingFlock = LIVE_CHANNEL_FLOCKS.get(channelOwnerKey);
  if (existingFlock?.sessionId === sessionId && !isChannelLeaseLost(channelOwnerKey, sessionId)) {
    LIVE_CHANNEL_OWNERS.set(channelOwnerKey, sessionId);
    return;
  }

  const leaseDir = resolveChannelLeaseDir();
  ensureDirStrict(leaseDir, "channel lease");
  const lockPath = channelLeaseFilePath(channelOwnerKey);
  const flockPath = channelLeaseFlockFilePath(channelOwnerKey);

  const flockHandle = await acquireKernelFlock(flockPath, sessionId, {
    label: `${label.toLowerCase()} lease`,
    timeoutMs: 250,
    onBusy: (ownerPid) =>
      new ChannelLeaseBusyError(
        ownerPid !== null
          ? `${label} is already owned by active Starcast process PID ${ownerPid}.`
          : `${label} is already owned by another active Starcast process.`,
      ),
  });

  const tmpPath = path.join(
    leaseDir,
    `.${path.basename(lockPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );

  try {
    const recheckLocal = LIVE_CHANNEL_OWNERS.get(channelOwnerKey);
    if (recheckLocal && recheckLocal !== sessionId) {
      throw new ChannelLeaseBusyError(
        `${label} is already owned by another active Starcast session.`,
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
      // We hold the kernel flock, so whoever wrote this file is gone, even if its PID is in use
      // again. Still fail closed on a file we cannot parse.
      readLeaseFromDiskStrict(lockPath);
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
