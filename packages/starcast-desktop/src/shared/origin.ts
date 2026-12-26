/**
 * Where the page lives. THIS MUST NEVER CHANGE, not even its case or a port: the browser keeps the
 * wallet, the chats and the channel records per origin, so a new one would lose them all.
 */
export const APP_SCHEME = "app";
export const APP_HOST = "starcast";
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
/** The session that holds that storage. It must not change either. */
export const APP_PARTITION = "persist:starcast";

export const APP_ID = "run.0ai.starcast";

/** The only hosts the page can reach, as in the CSP of `starcast-web/index.html`. A test compares them. */
export const NETWORK_HOSTS = [
  "directory.0ai.run",
  "points.0ai.run",
  "soroban-testnet.stellar.org",
  "horizon-testnet.stellar.org",
  "friendbot.stellar.org",
] as const;
