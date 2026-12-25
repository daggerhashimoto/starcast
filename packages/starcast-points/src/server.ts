/**
 * The public, read-only API.
 *
 *   GET /v1/health
 *   GET /v1/epochs
 *   GET /v1/epochs/:epochId/leaderboard?role=seller|buyer&limit=50
 *   GET /v1/epochs/:epochId/audit
 *   GET /v1/accounts/:address/points
 */

import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { epochById } from "./epochs.js";
import { ValidationError, readAddress, readInteger } from "./json.js";
import type { PointsStore } from "./store.js";
import type { EpochAudit, EpochRecord, ExclusionReason, ForfeitReason } from "./types.js";

export const DEFAULT_PORT = 8395;
export const NOTICE =
  "Protocol loyalty and reputation score only; no monetary value or redemption guarantee.";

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

export class PointsServer {
  readonly #http: Server;

  constructor(
    private readonly store: PointsStore,
    private readonly log: (message: string) => void = () => {},
  ) {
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
    try {
      sendJson(response, 200, this.#route(request));
    } catch (err) {
      const error = toHttpError(err);
      if (error.status === 500) this.log(`Internal error: ${err instanceof Error ? err.stack : String(err)}`);
      if (error.status === 405) response.setHeader("allow", "GET");
      const { status, code, message } = error;
      sendJson(response, status, { error: { code, message, retryable: status >= 500 } });
    }
  }

  #route(request: IncomingMessage): unknown {
    if (request.method !== "GET") throw new HttpError(405, "method_not_allowed", "Use GET");
    const [path, query] = (request.url ?? "/").split("?", 2) as [string, string | undefined];
    if (path === "/v1/health") return this.#health();
    if (path === "/v1/epochs") return this.#epochs();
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
    const { cursor, indexed_through_unix } = this.store.cursor;
    return {
      ok: true,
      indexer_cursor: cursor,
      indexed_through_unix,
      indexed_events: this.store.eventCount,
      finalized_epochs: this.store.epochs().filter((epoch) => epoch.status === "finalized").length,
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
      return [{ epoch_id: epoch.epoch_id, status: epoch.status, seller, buyer, flags }];
    });
    const totals = (status: EpochRecord["status"]) => {
      const counted = epochs.filter((epoch) => epoch.status === status);
      return {
        seller_points: counted.reduce((total, { seller }) => total + (seller?.points ?? 0), 0),
        buyer_points: counted.reduce((total, { buyer }) => total + (buyer?.points ?? 0), 0),
      };
    };
    return {
      notice: NOTICE,
      address,
      /** Of finalized epochs. */
      cumulative: totals("finalized"),
      /** Of epochs that can still change. */
      provisional: totals("active"),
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
