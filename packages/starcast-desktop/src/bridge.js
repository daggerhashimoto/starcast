/**
 * Runs in the page before any of its own code. It sends every `https:` request through Rust, since the
 * services do not answer to the origin of an app. And it is `window.starcastDesktop`, see
 * `starcast-web/src/desktop/bridge.ts`, which says what each part does.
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

  /** For what the page does not wait for. */
  const tell = (command, args) => void invoke(command, args);
  /** Rust fails with a sentence, and the page expects an error. */
  const ask = (command, args) =>
    invoke(command, args).catch((reason) => {
      throw new Error(String(reason));
    });

  let onCommand;
  window.addEventListener("starcast-command", ({ detail }) => onCommand?.(detail));

  // The window shows as soon as it knows the theme, in the colour of that theme.
  let shownTheme;
  function tellTheme() {
    const isSystemLight = () => window.matchMedia("(prefers-color-scheme: light)").matches;
    const theme = document.documentElement.dataset.theme ?? (isSystemLight() ? "light" : "dark");
    if (theme === shownTheme) return;
    shownTheme = theme;
    tell("page_theme", { isLight: theme === "light" });
  }
  const { document } = window;
  new window.MutationObserver(tellTheme).observe(document, { subtree: true, attributeFilter: ["data-theme"] });
  document.addEventListener("DOMContentLoaded", tellTheme, { once: true });

  window.starcastDesktop = Object.freeze({
    platform: "__PLATFORM__",
    setBusy: (isBusy) => tell("page_busy", { isBusy }),
    setMenu: (state) => tell("menu_state", { state }),
    onCommand(run) {
      const isFirst = !onCommand;
      onCommand = run;
      if (isFirst) tell("commands_ready");
    },
    wallet: Object.freeze({
      publicKey: () => ask("wallet_public_key"),
      create: () => ask("wallet_create"),
      signTransaction: (base) => ask("wallet_sign_transaction", { signatureBase: Array.from(base) }),
      signMessage: (message) => ask("wallet_sign_message", { message: Array.from(message) }),
      showSecret: () => ask("wallet_show_secret"),
      remove: () => ask("wallet_remove"),
    }),
    settings: Object.freeze({
      read: () => ask("settings_read"),
      change: (values) => ask("settings_change", { values }),
    }),
    notify: (title, body) => tell("notify", { title, body }),
    saveFile: (name, text) => ask("save_file", { name, text }),
  });
})();
