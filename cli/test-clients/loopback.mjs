/** Preloaded only in SDK child processes. A changed base URL must fail locally. */
const send = globalThis.fetch;
globalThis.fetch = (input, options) => {
  if (new URL(input instanceof Request ? input.url : input).origin !== process.env.SDK_ORIGIN) {
    throw new Error("Only the local Starcast fixture may receive SDK traffic");
  }
  return send(input, { ...options, redirect: "error" });
};
