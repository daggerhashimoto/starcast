/** Starcast Points: a score of loyalty and reputation. It has no monetary value. */

import type { StarcastConfig } from "./config.js";
import { browserFetch, requestJson } from "./http.js";
import type { FetchLike } from "./seller_connection.js";
import { isAccount } from "./strkey.js";
import {
  type JsonRecord,
  ValidationError,
  optional,
  readArray,
  readBoolean,
  readFinite,
  readInteger,
  readOneOf,
  readRecord,
  readString,
} from "./validate.js";

export type PointsRole = "seller" | "buyer";

export interface PointsHealth {
  ok: boolean;
  /** The indexer is behind the ledger, so scores may be old. */
  stale: boolean;
  indexedThroughUnix: number | null;
  indexedEvents: number;
  finalizedEpochs: number;
}

export interface PointsEpoch {
  /** ISO week, such as `2026-W52`. */
  epochId: string;
  startUnix: number;
  endUnix: number;
  status: string;
  historyComplete: boolean;
  auditHash: string | null;
  /** The index can return a week before it publishes the counts. */
  channels: number | null;
  excludedChannels: number | null;
  buyers: number | null;
  sellers: number | null;
  /** Null before the epoch was first computed. */
  sellerPoints: number | null;
  buyerPoints: number | null;
}

export interface LeaderboardEntry {
  rank: number;
  address: string;
  points: number;
  channels: number;
  /** Different accounts on the other side. */
  distinctCounterparties: number;
  /** Sellers only: they broke a rule and get nothing for this epoch. */
  forfeited: boolean;
}

export interface Leaderboard {
  epochId: string;
  role: PointsRole;
  status: string;
  total: number;
  entries: LeaderboardEntry[];
}

export interface AccountEpochPoints {
  epochId: string;
  status: string;
  sellerPoints: number;
  buyerPoints: number;
  flags: PointsFlag[];
}

/** Why some channels do not count, or a whole epoch. */
export interface PointsFlag {
  role: PointsRole;
  reason: string;
  effect: string;
  /** Null for a rule that takes the whole epoch, as a forfeit does, and not a number of channels. */
  channels: number | null;
}

export interface AccountPoints {
  address: string;
  /** Of finished epochs. */
  sellerPoints: number;
  buyerPoints: number;
  /** Of the running epoch. These can still change. */
  provisionalSellerPoints: number;
  provisionalBuyerPoints: number;
  epochs: AccountEpochPoints[];
}

const EPOCH_ID = /^\d{4}-W\d{2}$/;
const ROLES = ["seller", "buyer"] as const;

export class PointsClient {
  constructor(
    private readonly config: Pick<StarcastConfig, "pointsUrl">,
    private readonly fetch: FetchLike = browserFetch,
  ) {}

  async getHealth(signal?: AbortSignal): Promise<PointsHealth> {
    const raw = await this.#get("/v1/health", signal);
    return {
      ok: raw.ok === true,
      stale: raw.stale === true,
      indexedThroughUnix: optional(raw.indexed_through_unix, (v) => readInteger(v, "indexed_through_unix")) ?? null,
      indexedEvents: readInteger(raw.indexed_events, "indexed_events"),
      finalizedEpochs: readInteger(raw.finalized_epochs, "finalized_epochs"),
    };
  }

  /** As the service sorts them, which is newest first. */
  async getEpochs(signal?: AbortSignal): Promise<PointsEpoch[]> {
    const raw = await this.#get("/v1/epochs", signal);
    return readArray(raw.epochs, "epochs", 10_000).map((value) => {
      const epoch = readRecord(value, "epoch");
      const summary = optional(epoch.summary, (v) => readRecord(v, "epoch.summary")) ?? {};
      const count = (name: string) => optional(summary[name], (v) => readInteger(v, `epoch.summary.${name}`));
      return {
        epochId: readEpochId(epoch.epoch_id),
        startUnix: readInteger(epoch.start_unix, "epoch.start_unix"),
        endUnix: readInteger(epoch.end_unix, "epoch.end_unix"),
        status: readString(epoch.status, "epoch.status", 32),
        historyComplete: readBoolean(epoch.history_complete, "epoch.history_complete"),
        auditHash: optional(epoch.audit_hash, (v) => readString(v, "epoch.audit_hash", 128)) ?? null,
        channels: count("channels") ?? null,
        excludedChannels: count("excluded_channels") ?? null,
        buyers: count("buyers") ?? null,
        sellers: count("sellers") ?? null,
        sellerPoints: count("seller_points") ?? null,
        buyerPoints: count("buyer_points") ?? null,
      };
    });
  }

  async getLeaderboard(epochId: string, role: PointsRole, limit = 50, signal?: AbortSignal): Promise<Leaderboard> {
    const raw = await this.#get(`/v1/epochs/${readEpochId(epochId)}/leaderboard?role=${role}&limit=${limit}`, signal);
    if (raw.epoch_id !== epochId || readOneOf(raw.role, "leaderboard.role", ROLES) !== role) {
      throw new ValidationError("Rankings don’t match the selected week or role.");
    }
    return {
      epochId,
      role,
      status: readString(raw.status, "leaderboard.status", 32),
      total: readInteger(raw.total, "leaderboard.total"),
      entries: readArray(raw.entries, "leaderboard.entries", 10_000).map((value) => {
        const entry = readRecord(value, "leaderboard.entry");
        const counterparties = role === "seller" ? entry.distinct_buyers : entry.distinct_sellers;
        return {
          rank: readInteger(entry.rank, "entry.rank", 1),
          address: readString(entry.address, "entry.address", 64),
          points: readPoints(entry.points),
          channels: readInteger(entry.channels, "entry.channels"),
          distinctCounterparties: readInteger(counterparties, "entry.distinct_counterparties"),
          forfeited: entry.forfeited === true,
        };
      }),
    };
  }

  async getAccount(address: string, signal?: AbortSignal): Promise<AccountPoints> {
    if (!isAccount(address)) throw new ValidationError("Enter a Stellar address starting with G.");
    const raw = await this.#get(`/v1/accounts/${address}/points`, signal);
    const cumulative = readRecord(raw.cumulative, "cumulative");
    const provisional = readRecord(raw.provisional, "provisional");
    return {
      address,
      sellerPoints: readPoints(cumulative.seller_points),
      buyerPoints: readPoints(cumulative.buyer_points),
      provisionalSellerPoints: readPoints(provisional.seller_points),
      provisionalBuyerPoints: readPoints(provisional.buyer_points),
      epochs: readArray(raw.epochs, "epochs", 10_000).map((value) => {
        const epoch = readRecord(value, "epoch");
        const pointsOf = (score: unknown) => optional(score, (v) => readPoints(readRecord(v, "score").points)) ?? 0;
        return {
          epochId: readEpochId(epoch.epoch_id),
          status: readString(epoch.status, "epoch.status", 32),
          sellerPoints: pointsOf(epoch.seller),
          buyerPoints: pointsOf(epoch.buyer),
          flags: readArray(epoch.flags, "epoch.flags", 10_000).map((flagValue) => {
            const flag = readRecord(flagValue, "flag");
            return {
              role: readOneOf(flag.role, "flag.role", ROLES),
              reason: readString(flag.reason, "flag.reason", 128),
              effect: readString(flag.effect, "flag.effect", 64),
              channels: flag.channels === null ? null : readInteger(flag.channels, "flag.channels"),
            };
          }),
        };
      }),
    };
  }

  #get(path: string, signal?: AbortSignal): Promise<JsonRecord> {
    return requestJson(this.fetch, this.config.pointsUrl, path, signal ? { signal } : {});
  }
}

function readEpochId(value: unknown): string {
  if (typeof value !== "string" || !EPOCH_ID.test(value)) {
    throw new ValidationError("Enter a week in the format 2026-W52.");
  }
  return value;
}

function readPoints(value: unknown): number {
  return readFinite(value, "points", 0, Number.MAX_SAFE_INTEGER);
}
