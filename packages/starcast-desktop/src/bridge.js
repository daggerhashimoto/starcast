/**
 * Runs in the page before any of its own code. It sends every `https:` request through Rust, since the
 * services do not answer to the origin of an app, and tells Rust when the page must not be closed.
 *
 * The page pulls a reply piece by piece. So the pieces stay in order, and a server that sends faster
 * than the page reads is slowed down as in a browser.
 */
(() => {
  const { invoke } = window.__TAURI_INTERNALS__;
  const nativeFetch = window.fetch.bind(window);
  /** Read ahead this much, so that a short answer that nobody reads does not keep its connection. */
  const READ_AHEAD_BYTES = 1024 * 1024;
  const NO_BODY = [204, 205, 304];
  let lastId = 0;

  async function fetchThroughRust(input, init) {
    const request = new Request(input, init);
    if (new URL(request.url).protocol !== "https:") return nativeFetch(input, init);
    // Not `request.signal`: that one only follows it.
    const signal = init?.signal ?? request.signal;
    signal.throwIfAborted();
    const body = request.method === "GET" ? null : await request.text();
    signal.throwIfAborted();

    const id = ++lastId;
    let controller;
    let isOver = false;
    let stop;
    const end = () => {
      isOver = true;
      signal.removeEventListener("abort", stop);
    };
    const cancel = () => {
      if (isOver) return;
      end();
      void invoke("net_cancel", { id });
    };
    const stopped = new Promise((_, reject) => {
      stop = () => {
        cancel();
        controller?.error(signal.reason);
        reject(signal.reason);
      };
      signal.addEventListener("abort", stop, { once: true });
    });
    stopped.catch(() => {});

    let head;
    try {
      head = await Promise.race([
        invoke("net_open", { id, request: { url: request.url, method: request.method, headers: [...request.headers], body } }),
        stopped,
      ]);
    } catch (error) {
      signal.throwIfAborted();
      end();
      throw new TypeError(String(error));
    }
    const { status, headers } = head;
    if (NO_BODY.includes(status)) {
      cancel();
      return new Response(null, { status, headers });
    }
    const stream = new ReadableStream(
      {
        start(c) {
          controller = c;
        },
        async pull() {
          try {
            const piece = new Uint8Array(await invoke("net_read", { id }));
            if (isOver) return;
            if (piece.length > 0) return controller.enqueue(piece);
            end();
            controller.close();
          } catch (error) {
            if (isOver) return;
            end();
            controller.error(new TypeError(String(error)));
          }
        },
        cancel,
      },
      { highWaterMark: READ_AHEAD_BYTES, size: (piece) => piece.length },
    );
    return new Response(stream, { status, headers });
  }

  window.fetch = fetchThroughRust;
  window.starcastDesktop = Object.freeze({
    /** While it is true, closing the window or quitting waits: a reply or a payment is on its way. */
    setBusy: (isBusy) => void invoke("page_busy", { isBusy }),
  });
})();
