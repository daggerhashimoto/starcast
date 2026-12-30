/** Local disk, one host. A live writer is never displaced by a timeout. */
import { randomBytes } from "node:crypto";
import { link, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

export async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function writePrivate(path: string, text: string): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    if (process.platform !== "win32") {
      const parent = await open(directory, "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    }
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

function exited(owner: string): boolean {
  const { pid, host } = JSON.parse(owner);
  if (!Number.isSafeInteger(pid) || pid <= 0 || host !== hostname()) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
  return false;
}

export interface Writer {
  check(): Promise<void>;
  release(): Promise<void>;
}

/** Link only complete ownership records. Serialize recovery of a confirmed dead local process. */
export async function acquireWriter(directory: string, name: string): Promise<Writer> {
  const path = join(directory, name + ".lock");
  const token = randomBytes(16).toString("hex");
  const temporary = path + "." + token;
  const me = JSON.stringify({ pid: process.pid, host: hostname(), token });
  await writePrivate(temporary, me);
  try {
    try {
      await link(temporary, path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const previous = await readText(path);
      if (!previous || !exited(previous)) throw new Error(`Another writer owns the ${name} state`);
      const recovery = path + ".recovery";
      await link(temporary, recovery);
      try {
        if ((await readText(path)) !== previous) throw new Error("Writer changed during recovery");
        await unlink(path);
        await link(temporary, path);
      } finally {
        await unlink(recovery);
      }
    }
  } finally {
    await unlink(temporary);
  }
  const check = async () => {
    if ((await readText(path)) !== me) throw new Error(`The ${name} writer lost ownership`);
  };
  return { check, release: async () => { await check(); await unlink(path); } };
}

/** In-process callers queue. Another process is refused immediately. */
const queues = new Map<string, Promise<void>>();
export async function withWriter<T>(dir: string, name: string, work: () => Promise<T>): Promise<T> {
  const key = join(dir, name);
  const next = (queues.get(key) ?? Promise.resolve()).then(async () => {
    const owner = await acquireWriter(dir, name);
    try {
      return await work();
    } finally {
      await owner.release();
    }
  });
  const done = next.then(() => {}, () => {});
  queues.set(key, done);
  try {
    return await next;
  } finally {
    if (queues.get(key) === done) queues.delete(key);
  }
}
