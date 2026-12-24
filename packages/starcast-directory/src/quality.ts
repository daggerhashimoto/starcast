/**
 * What the probes say about each offering, and the circuit breaker built on it.
 *
 *   pending   --first pass-->                 listed
 *   listed    --3 failures in a row-->        suspended
 *   suspended --2 passes in a row-->          listed
 *
 * Results belong to seller and model, so sending a new manifest does not wipe them.
 */

import type { OfferingStatus, ProbeFailure } from "@starcast/protocol";

export interface ProbeResult {
  /** 0 to 1. */
  score: number;
  /** Null when the probe passed. */
  failure: ProbeFailure | null;
  ttftMs: number | null;
  tokensPerSec: number | null;
  /** More about a failure, for the directory's own log. */
  detail?: string;
}

export interface QualityPolicy {
  /** How many recent probes the score is the mean of. */
  window: number;
  failuresToSuspend: number;
  passesToRecover: number;
  /** Listed offerings are probed at a random moment within this range after the last probe. */
  minIntervalMs: number;
  maxIntervalMs: number;
  /** Wait after a failure of an offering that is not suspended. */
  retryMs: number;
  /** Wait before a suspended offering is tried again. */
  cooldownMs: number;
  /** A seller that is always too busy to be probed fails after this long. */
  maxUnprobedMs: number;
}

const MINUTE = 60_000;
const KEEP_MS = 24 * 60 * MINUTE;

export const DEFAULT_QUALITY_POLICY: QualityPolicy = {
  window: 20,
  failuresToSuspend: 3,
  passesToRecover: 2,
  minIntervalMs: 15 * MINUTE,
  maxIntervalMs: 30 * MINUTE,
  retryMs: 2 * MINUTE,
  cooldownMs: 10 * MINUTE,
  maxUnprobedMs: 120 * MINUTE,
};

export interface OfferingQuality {
  status: OfferingStatus;
  score: number | null;
  ttftMs: number | null;
  tokensPerSec: number | null;
  lastProbeAtUnix: number | null;
  lastFailure: ProbeFailure | null;
}

interface Track {
  status: OfferingStatus;
  scores: number[];
  failuresInRow: number;
  passesInRow: number;
  ttftMs: number | null;
  tokensPerSec: number | null;
  lastFailure: ProbeFailure | null;
  lastProbeAt: number | null;
  firstSeenAt: number;
  nextProbeAt: number;
}

export interface QualityTrackerOptions {
  policy?: Partial<QualityPolicy>;
  /** Status of an offering before its first probe. */
  initialStatus: OfferingStatus;
  now: () => number;
  random?: () => number;
}

export class QualityTracker {
  readonly policy: QualityPolicy;
  readonly #tracks = new Map<string, Track>();

  constructor(private readonly options: QualityTrackerOptions) {
    this.policy = { ...DEFAULT_QUALITY_POLICY, ...options.policy };
  }

  get(sellerId: string, serviceId: string): OfferingQuality {
    const track = this.#tracks.get(trackKey(sellerId, serviceId));
    if (!track) {
      return {
        status: this.options.initialStatus,
        score: null,
        ttftMs: null,
        tokensPerSec: null,
        lastProbeAtUnix: null,
        lastFailure: null,
      };
    }
    const sum = track.scores.reduce((total, score) => total + score, 0);
    return {
      status: track.status,
      score: track.scores.length > 0 ? Math.round((sum / track.scores.length) * 1_000) / 1_000 : null,
      ttftMs: track.ttftMs,
      tokensPerSec: track.tokensPerSec,
      lastProbeAtUnix: track.lastProbeAt === null ? null : Math.floor(track.lastProbeAt / 1_000),
      lastFailure: track.lastFailure,
    };
  }

  isDue(sellerId: string, serviceId: string): boolean {
    return this.#track(sellerId, serviceId).nextProbeAt <= this.options.now();
  }

  record(sellerId: string, serviceId: string, result: ProbeResult): void {
    const { policy } = this;
    const track = this.#track(sellerId, serviceId);
    const now = this.options.now();
    track.lastProbeAt = now;
    track.scores = [...track.scores, result.score].slice(-policy.window);
    track.lastFailure = result.failure;

    if (result.failure === null) {
      track.ttftMs = result.ttftMs;
      track.tokensPerSec = result.tokensPerSec;
      track.failuresInRow = 0;
      track.passesInRow += 1;
      if (track.status === "pending" || track.passesInRow >= policy.passesToRecover) {
        track.status = "listed";
      }
    } else {
      track.passesInRow = 0;
      track.failuresInRow += 1;
      if (track.failuresInRow >= policy.failuresToSuspend) track.status = "suspended";
    }

    if (track.status === "suspended" && result.failure !== null) {
      track.nextProbeAt = now + policy.cooldownMs;
    } else if (track.status === "suspended" || result.failure !== null) {
      track.nextProbeAt = now + policy.retryMs;
    } else {
      track.nextProbeAt = now + this.#randomInterval();
    }
  }

  /** The seller was busy. That is no failure, unless it goes on for hours. */
  recordBusy(sellerId: string, serviceId: string): void {
    const track = this.#track(sellerId, serviceId);
    const now = this.options.now();
    if (now - (track.lastProbeAt ?? track.firstSeenAt) > this.policy.maxUnprobedMs) {
      this.record(sellerId, serviceId, UNREACHABLE);
    } else {
      track.nextProbeAt = now + this.policy.retryMs;
    }
  }

  /** Drops offerings that have not been probed for a day. If they return, they start over. */
  prune(): void {
    const oldest = this.options.now() - KEEP_MS;
    for (const [key, track] of this.#tracks) {
      if ((track.lastProbeAt ?? track.firstSeenAt) < oldest) this.#tracks.delete(key);
    }
  }

  #track(sellerId: string, serviceId: string): Track {
    const key = trackKey(sellerId, serviceId);
    let track = this.#tracks.get(key);
    if (!track) {
      track = {
        status: this.options.initialStatus,
        scores: [],
        failuresInRow: 0,
        passesInRow: 0,
        ttftMs: null,
        tokensPerSec: null,
        lastFailure: null,
        lastProbeAt: null,
        firstSeenAt: this.options.now(),
        nextProbeAt: 0,
      };
      this.#tracks.set(key, track);
    }
    return track;
  }

  #randomInterval(): number {
    const { minIntervalMs, maxIntervalMs } = this.policy;
    return minIntervalMs + (this.options.random ?? Math.random)() * (maxIntervalMs - minIntervalMs);
  }
}

export const UNREACHABLE: ProbeResult = {
  score: 0,
  failure: "unreachable",
  ttftMs: null,
  tokensPerSec: null,
};

const trackKey = (sellerId: string, serviceId: string) => `${sellerId}/${serviceId}`;
