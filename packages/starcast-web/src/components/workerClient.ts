const onError = (reject: () => void) => (event: Event) => {
  event.preventDefault();
  reject();
};

/** One lazy worker per renderer. Only the active job owns an execution deadline. */
export function createWorkerClient<Input, Reply extends { id: number; ok: boolean }>(create: () => Worker) {
  type Job = { key: string; input: Input; done?: (result: Reply | null) => void };
  const pending = new Set<Job>();
  const failed = new Set<string>();
  let worker: Worker | undefined;
  let sequence = 0;
  let busy = false;

  function rememberFailure(key: string) {
    if (failed.size >= 64) failed.delete(failed.values().next().value!);
    failed.add(key);
  }

  async function run(job: Job): Promise<Reply | null> {
    let timer: number | undefined;
    try {
      if (!worker) {
        const loading = worker = create();
        await new Promise<void>((resolve, reject) => {
          loading.onmessage = ({ data }) => {
            if (data?.type === "ready") resolve();
          };
          loading.onerror = loading.onmessageerror = onError(reject);
          timer = window.setTimeout(reject, 10_000);
        });
        window.clearTimeout(timer);
      }
      // A newer stream frame may have replaced this job during the download.
      if (!job.done) return null;
      const current = worker;
      const id = ++sequence;
      const result = await new Promise<Reply>((resolve, reject) => {
        current.onmessage = ({ data }: MessageEvent<Reply>) => {
          if (data?.id === id) resolve(data);
        };
        current.onerror = current.onmessageerror = onError(reject);
        current.postMessage({ ...job.input, id });
        timer = window.setTimeout(() => {
          rememberFailure(job.key);
          reject();
        }, 1_500);
      });
      if (result.ok === false) rememberFailure(job.key);
      return result;
    } catch {
      // A hung worker cannot process cancellation. Transport and load failures are retryable.
      worker?.terminate();
      worker = undefined;
      return null;
    } finally {
      window.clearTimeout(timer);
      if (worker) worker.onmessage = worker.onerror = worker.onmessageerror = null;
    }
  }

  async function drain() {
    if (busy) return;
    busy = true;
    for (const job of pending) {
      pending.delete(job);
      const result = failed.has(job.key) ? null : await run(job);
      job.done?.(result);
    }
    busy = false;
  }

  return (key: string, input: Input, done: (result: Reply | null) => void) => {
    const job: Job = { key, input, done };
    pending.add(job);
    void drain();
    // Discard obsolete queued frames and ignore active results after unmount.
    return () => {
      pending.delete(job);
      job.done = undefined;
    };
  };
}
