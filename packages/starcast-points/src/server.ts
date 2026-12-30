/**
 * The public, read-only API.
 *
 *   GET /v1/health   always 200: it is the index that is unwell and not this server. Look at `ok`
 *   GET /v1/ready    the same reply, but with 503 while the index is stale
 *   GET /v1/epochs
 *   GET /v1/epochs/:epochId/leaderboard?role=seller|buyer&limit=50
 *   GET /v1/epochs/:epochId/audit
 *   GET /v1/accounts/:address/points
 *   GET /v1/lifecycle/status
 *   GET /v1/activity?network=...&contract=...
 *   GET /v1/channels/:id?network=...&contract=...
 *   GET /v1/accounts/:address/channels?network=...&contract=...&role=buyer|seller
 *   GET /v1/accounts/:address/deposits?network=...&contract=...
 */

import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { CorsPolicy } from "./cors.js";
import type { SyncStatus } from "./engine.js";
import { epochById } from "./epochs.js";
import { ValidationError, readAddress, readInteger, readOneOf, readString } from "./json.js";
import type { LifecycleIndex } from "./lifecycle.js";
import type { PointsStore } from "./store.js";
import type { EpochAudit, EpochRecord, ExclusionReason, ForfeitReason } from "./types.js";

export const DEFAULT_PORT = 8395;
export const NOTICE =
  "Protocol loyalty and reputation score only; no monetary value or redemption guarantee.";

/** A ledger closes every few seconds, so ten minutes without a new one mean that something is broken. */
export const DEFAULT_MAX_STALE_SEC = 600;
/** One failed try says little, as the next one is only seconds away. */
const MAX_SYNC_ERRORS = 3;
const HEALTHY: SyncStatus = { hasTried: true, lastSyncError: null, consecutiveSyncErrors: 0, failedAudits: [] };

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 1_000;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Why some of an account's channels, or its whole epoch as a seller, earned nothing. */
export interface AccountFlag {
  role: "seller" | "buyer";
  reason: ExclusionReason | ForfeitReason;
  /** `forfeited` takes the whole epoch, `excluded` only the channels with this counterparty. */
  effect: "forfeited" | "excluded";
  counterparty: string | null;
  channels: number | null;
}

export interface PointsServerOptions {
  lifecycle?: LifecycleIndex;
  /** How old the newest indexed ledger may be before the service calls itself unhealthy. */
  maxStaleSec?: number;
  /** How the engine that fills the store is doing. */
  status?: () => Readonly<SyncStatus>;
  /** Web apps that may call this server from a browser, such as `https://app.example.com`. */
  corsOrigins?: readonly string[];
  now?: () => number;
  log?: (message: string) => void;
}

export class PointsServer {
  readonly #http: Server;
  readonly #now: () => number;
  readonly #startedAtUnix: number;
  readonly #cors: CorsPolicy;

  constructor(
    private readonly store: PointsStore,
    private readonly options: PointsServerOptions = {},
  ) {
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1_000));
    this.#startedAtUnix = this.#now();
    this.#cors = new CorsPolicy(options.corsOrigins);
    this.#http = createServer({ maxHeaderSize: 8_192, requestTimeout: 10_000, headersTimeout: 10_000 });
    this.#http.keepAliveTimeout = 5_000;
    this.#http.setTimeout(30_000);
    this.#http.on("request", (request, response) => this.#handle(request, response));
    this.#http.on("clientError", (_err, socket) => {
      // Node leaves the socket to us here, and an error nobody hears ends the process.
      socket.on("error", () => socket.destroy());
      if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      else socket.destroy();
    });
  }

  /** Starts listening and returns the local URL. */
  async listen(port = DEFAULT_PORT, host = "127.0.0.1"): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.#http.once("error", reject);
      this.#http.listen(port, host, () => {
        this.#http.off("error", reject);
        resolve();
      });
    });
    const { port: actualPort } = this.#http.address() as AddressInfo;
    return `http://${host.includes(":") ? `[${host}]` : host}:${actualPort}`;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#http.close(() => resolve());
      this.#http.closeAllConnections();
    });
  }

  #handle(request: IncomingMessage, response: ServerResponse): void {
    response.on("error", () => response.destroy());
    if (this.#cors.handle(request, response)) return;
    try {
      const body = this.#route(request, response);
      sendJson(response, response.statusCode, body);
    } catch (err) {
      const error = toHttpError(err);
      if (error.status === 500) {
        this.options.log?.(`Internal error: ${err instanceof Error ? err.stack : String(err)}`);
      }
      if (error.status === 405) response.setHeader("allow", "GET");
      const { status, code, message } = error;
      sendJson(response, status, { error: { code, message, retryable: status >= 500 } });
    }
  }

  /** The reply is sent with 200, unless this sets another status. */
  #route(request: IncomingMessage, response: ServerResponse): unknown {
    if (request.method !== "GET") throw new HttpError(405, "method_not_allowed", "Use GET");
    const [path, query] = (request.url ?? "/").split("?", 2) as [string, string | undefined];
    if (path === "/v1/health") return this.#health();
    if (path === "/v1/ready") {
      const health = this.#health();
      if (health.stale) response.statusCode = 503;
      return health;
    }
    if (path === "/v1/epochs") return this.#epochs();
    const lifecycle = this.options.lifecycle;
    if (lifecycle) {
      if (path === "/v1/lifecycle/status") return lifecycle.status();
      const channel = /^\/v1\/channels\/([^/]+)$/.exec(path);
      const account = /^\/v1\/accounts\/([^/]+)\/(channels|deposits)$/.exec(path);
      if (channel || account || path === "/v1/activity") {
        const params = new URLSearchParams(query);
        const accepted = ["network", "contract", ...(account ? ["after", "limit"] : []),
          ...(account?.[2] === "channels" ? ["role"] : [])];
        for (const name of params.keys()) {
          if (!accepted.includes(name) || params.getAll(name).length !== 1) throw new ValidationError("Invalid lifecycle query");
        }
        const network = readString(params.get("network"), "network");
        const contract = readString(params.get("contract"), "contract");
        if (channel) {
          const record = lifecycle.channel(network, contract, channel[1]!);
          if (!record) throw new HttpError(404, "channel_unknown", "No indexed record. Check the contract directly");
          return record;
        }
        if (account) {
          const address = readAddress(account[1], "address");
          const text = params.get("limit") ?? "100";
          const limit = readInteger(/^[1-9][0-9]{0,2}$/.test(text) ? Number(text) : null, "limit", 1, 100);
          const after = params.get("after") ?? undefined;
          if (account[2] === "deposits") return lifecycle.accountEvents(network, contract, address, limit, after);
          const role = readOneOf(params.get("role") ?? "buyer", "role", ["buyer", "seller"] as const);
          return lifecycle.account(network, contract, address, role, limit, after);
        }
        if (network !== lifecycle.network || lifecycle.archive(contract).source.kind !== "channels") {
          throw new ValidationError("Unexpected activity network or contract");
        }
        try {
          return lifecycle.activity(network, contract);
        } catch {
          throw new HttpError(503, "activity_unavailable", "Local activity sources cannot be reconciled");
        }
      }
    }
    const epochRoute = /^\/v1\/epochs\/([^/]+)\/(leaderboard|audit)$/.exec(path);
    if (epochRoute) {
      const epochId = epochById(epochRoute[1]!).id;
      return epochRoute[2] === "audit"
        ? this.#audit(epochId)
        : this.#leaderboard(epochId, new URLSearchParams(query));
    }
    const accountRoute = /^\/v1\/accounts\/([^/]+)\/points$/.exec(path);
    if (accountRoute) return this.#account(readAddress(accountRoute[1], "The account"));
    throw new HttpError(404, "not_found", "No such route");
  }

  #health() {
    const { maxStaleSec = DEFAULT_MAX_STALE_SEC, status } = this.options;
    const { cursor, indexed_through_unix } = this.store.cursor;
    const sync = status?.() ?? HEALTHY;
    const now = this.#now();
    // After a long stop the index is old until the first round has caught up.
    const isStarting = !sync.hasTried && now - this.#startedAtUnix <= maxStaleSec;
    const isOld = !isStarting && now - indexed_through_unix > maxStaleSec;
    const stale = isOld || sync.consecutiveSyncErrors >= MAX_SYNC_ERRORS;
    const epochs = this.store.epochs();
    const provisional = epochs.filter((epoch) => epoch.status === "provisional");
    const failed = sync.failedAudits.filter((id) => !provisional.some((epoch) => epoch.epoch_id === id));
    return {
      ok: !stale,
      stale,
      last_sync_error: sync.lastSyncError === null ? null : withoutUrls(sync.lastSyncError),
      indexer_cursor: cursor,
      indexed_through_unix,
      indexed_events: this.store.eventCount,
      finalized_epochs: epochs.filter((epoch) => epoch.status === "finalized").length,
      blocked_epochs: [
        ...provisional.map(({ epoch_id, finalization_blocked_reason }) => ({
          epoch_id,
          finalization_blocked_reason,
        })),
        ...failed.map((epoch_id) => ({ epoch_id, finalization_blocked_reason: "audit_failed" })),
      ],
    };
  }

  #epochs() {
    return {
      notice: NOTICE,
      epochs: this.store.epochs().map(({ sellers: _sellers, buyers: _buyers, ...summary }) => summary),
    };
  }

  #leaderboard(epochId: string, params: URLSearchParams) {
    const epoch = this.#requireEpoch(epochId);
    const role = params.get("role") ?? "seller";
    if (role !== "seller" && role !== "buyer") throw new ValidationError("role must be seller or buyer");
    const limitText = params.get("limit") ?? String(DEFAULT_LIMIT);
    const limit = readInteger(/^\d{1,4}$/.test(limitText) ? Number(limitText) : null, "limit", 1, MAX_LIMIT);
    // Scores are stored best first. Accounts without points have no rank.
    const scores: { points: number }[] = role === "seller" ? epoch.sellers : epoch.buyers;
    const ranked = scores.filter((score) => score.points > 0);
    return {
      notice: NOTICE,
      epoch_id: epochId,
      status: epoch.status,
      history_complete: epoch.history_complete,
      audit_hash: epoch.audit_hash,
      role,
      total: ranked.length,
      entries: ranked.slice(0, limit).map((score, i) => ({ rank: i + 1, ...score })),
    };
  }

  #audit(epochId: string) {
    this.#requireEpoch(epochId);
    const { report, auditHashHex } = this.store.audit(epochId)!;
    return { notice: NOTICE, epoch_id: epochId, audit_hash: auditHashHex, report };
  }

  #account(address: string) {
    const epochs = this.store.epochs().flatMap((epoch) => {
      const seller = epoch.sellers.find((score) => score.address === address) ?? null;
      const buyer = epoch.buyers.find((score) => score.address === address) ?? null;
      if (!seller && !buyer) return [];
      const flags = accountFlags(address, this.store.audit(epoch.epoch_id));
      const { epoch_id, status, history_complete } = epoch;
      return [{ epoch_id, status, history_complete, seller, buyer, flags }];
    });
    const totals = (isFinal: boolean) => {
      const counted = epochs.filter((epoch) => (epoch.status === "finalized") === isFinal);
      return {
        seller_points: counted.reduce((total, { seller }) => total + (seller?.points ?? 0), 0),
        buyer_points: counted.reduce((total, { buyer }) => total + (buyer?.points ?? 0), 0),
      };
    };
    return {
      notice: NOTICE,
      address,
      /** Of finalized epochs. */
      cumulative: totals(true),
      /** Of epochs that can still change. */
      provisional: totals(false),
      epochs,
    };
  }

  #requireEpoch(epochId: string): EpochRecord {
    const epoch = this.store.epoch(epochId);
    if (!epoch) throw new HttpError(404, "epoch_not_found", "Nothing is known about this epoch");
    return epoch;
  }
}

function accountFlags(address: string, audit: EpochAudit | undefined): AccountFlag[] {
  if (!audit) return [];
  const forfeits = audit.report.forfeited_sellers
    .filter((entry) => entry.seller === address)
    .map(({ reason }): AccountFlag => ({ role: "seller", reason, effect: "forfeited", counterparty: null, channels: null }));
  const excluded = new Map<string, AccountFlag & { channels: number }>();
  for (const { buyer, seller, reason } of audit.report.excluded_channels) {
    if (buyer !== address && seller !== address) continue;
    const role = seller === address ? "seller" : "buyer";
    const counterparty = role === "seller" ? buyer : seller;
    const key = `${role}:${reason}:${counterparty}`;
    const flag = excluded.get(key) ?? { role, reason, effect: "excluded", counterparty, channels: 0 };
    flag.channels += 1;
    excluded.set(key, flag);
  }
  return [...forfeits, ...excluded.values()];
}

/** The API is public, and the URL of an RPC often has a key in it. */
const withoutUrls = (message: string) => message.replace(/\b[a-z]+:\/\/\S+/gi, "<url>").slice(0, 300);

function toHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  if (err instanceof ValidationError) return new HttpError(400, "invalid_request", err.message);
  return new HttpError(500, "internal_error", "The points service hit an internal error");
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body));
}
