/**
 * The state folder (`~/.starcast`, or `STARCAST_STATE_DIR`) that every part of the CLI shares:
 * files that are written whole or not at all, the saved Testnet wallet, and locks that one process
 * holds at a time.
 *
 * A lock is an OS kernel `flock(2)`, so the kernel frees it when the process exits or is killed.
 * `channel-leases/.<sha256>.flock` holds it, and `<sha256>.lock` next to it says who does. If that
 * file cannot be read, the lock is refused.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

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

export function ensureDirStrict(dir: string, label: string): void {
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

export function deleteFileIgnoreMissing(filePath: string | null): void {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore ENOENT
  }
}

export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Kernel locks
// ---------------------------------------------------------------------------

interface FlockOwnerMeta {
  pid: number;
  sessionId: string;
  acquiredAtMs: number;
}

export interface KernelFlockHandle {
  flockPath: string;
  sessionId: string;
  child: ChildProcess;
  release: () => void;
}

type FlockBackend = { bin: string; argsPrefix: string[] };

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
export async function acquireKernelFlock(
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

// ---------------------------------------------------------------------------
// Saved Testnet wallet
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Leases
// ---------------------------------------------------------------------------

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

export function resolveChannelLeaseDir(): string {
  return path.join(resolveStateRootDir(), "channel-leases");
}

function channelLeaseFilePath(channelOwnerKey: string): string {
  return path.join(resolveChannelLeaseDir(), `${sha256Hex(channelOwnerKey)}.lock`);
}

function channelLeaseFlockFilePath(channelOwnerKey: string): string {
  return path.join(resolveChannelLeaseDir(), `.${sha256Hex(channelOwnerKey)}.flock`);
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
