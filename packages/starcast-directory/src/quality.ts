/**
 * What the probes say about each offering, and the circuit breaker built on it.
 *
 *   pending   --first pass-->                 listed
 *   listed    --3 failures in a row-->        suspended
 *   suspended --2 passes in a row-->          listed
 *   listed    --no pass for too long-->       pending
 *
 * Results belong to seller and model, so sending a new manifest does not wipe them.
 */

import {
  OFFERING_STATUSES,
  type OfferingStatus,
  type ProbeFailure,
  optional,
  readArray,
  readFinite,
  readInteger,
  readOneOf,
  readRecord,
  readString,
} from "@starcast/protocol";

export interface ProbeResult {
  /** 0 to 1. */
  score: number;
  /** Null when the probe passed. */
  failure: ProbeFailure | null;
  ttftMs: number | null;
  tokensPerSec: number | null;
  /** The seller used up all the time the probe had. */
  timedOut?: boolean;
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
  /** A seller that has been too busy for every probe during this time fails one. */
  maxBusyMs: number;
  /** An offering that has not passed a probe for this long is no longer listed until it does. */
  maxScoreAgeMs: number;
  /**
   * Longest rest of a seller whose probes time out. It starts at `retryMs`, doubles each time, and
   * covers all its offerings, so that a hanging seller cannot keep the shopper from the others.
   */
  maxSellerRestMs: number;
}

const PROBE_FAILURES: readonly ProbeFailure[] = [
  "unreachable",
  "wrong_answer",
  "bad_tool_call",
  "bad_receipt",
  "too_slow",
];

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
  maxBusyMs: 120 * MINUTE,
  maxScoreAgeMs: 120 * MINUTE,
  maxSellerRestMs: 30 * MINUTE,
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
  /** Since when the seller has been too busy for every probe. */
  busySince: number | null;
  /** Until when its last pass counts. Null if it has none. */
  freshUntil: number | null;
  lastSeenAt: number;
  nextProbeAt: number;
}

/** How a seller as a whole responds, whichever offering was probed. */
interface SellerPace {
  lastProbeAt: number;
  timeoutsInRow: number;
  restsUntil: number;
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
  readonly #sellers = new Map<string, SellerPace>();

  constructor(private readonly options: QualityTrackerOptions) {
    this.policy = { ...DEFAULT_QUALITY_POLICY, ...options.policy };
  }

  get(sellerId: string, serviceId: string): OfferingQuality {
    const track = this.#find(sellerId, serviceId);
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
    return this.dueAt(sellerId, serviceId) <= this.options.now();
  }

  /** When the next probe is due. The oldest comes first, whoever offers it. */
  dueAt(sellerId: string, serviceId: string): number {
    return this.#track(sellerId, serviceId).nextProbeAt;
  }

  /** Whether the seller is left alone for now, because its last probe timed out. */
  isResting(sellerId: string): boolean {
    return (this.#sellers.get(sellerId)?.restsUntil ?? 0) > this.options.now();
  }

  /** When any offering of this seller was last probed. 0 if none ever was. */
  sellerProbedAt(sellerId: string): number {
    return this.#sellers.get(sellerId)?.lastProbeAt ?? 0;
  }

  record(sellerId: string, serviceId: string, result: ProbeResult): void {
    const { policy } = this;
    const track = this.#track(sellerId, serviceId);
    const now = this.options.now();
    track.lastProbeAt = now;
    track.lastSeenAt = now;
    track.busySince = null;
    track.scores = [...track.scores, result.score].slice(-policy.window);
    track.lastFailure = result.failure;
    this.#paceSeller(sellerId, result.timedOut ?? false);

    if (result.failure === null) {
      track.ttftMs = result.ttftMs;
      track.tokensPerSec = result.tokensPerSec;
      track.failuresInRow = 0;
      track.passesInRow += 1;
      track.freshUntil = now + policy.maxScoreAgeMs;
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
    track.busySince ??= now;
    if (now - track.busySince > this.policy.maxBusyMs) {
      this.record(sellerId, serviceId, UNREACHABLE);
    } else {
      track.nextProbeAt = now + this.policy.retryMs;
      this.#paceSeller(sellerId, false);
    }
  }

  /** The probe could not be made because this seller has used up what the shopper spends on it. */
  skip(sellerId: string, serviceId: string): void {
    const track = this.#track(sellerId, serviceId);
    track.busySince = null;
    track.nextProbeAt = this.options.now() + this.policy.retryMs;
  }

  /**
   * The probe could not be made, for reasons that have nothing to do with the seller. The shopper
   * cannot buy from the others either, so nobody's last pass gets too old because of it.
   */
  postpone(sellerId: string, serviceId: string): void {
    this.skip(sellerId, serviceId);
    const freshUntil = this.options.now() + this.policy.maxScoreAgeMs;
    for (const track of this.#tracks.values()) {
      this.#expire(track);
      if (track.freshUntil !== null) track.freshUntil = freshUntil;
    }
  }

  /** It cannot be probed as it is offered now, so what earlier probes said no longer counts. */
  unlist(sellerId: string, serviceId: string): void {
    const track = this.#find(sellerId, serviceId);
    if (track?.status !== "listed") return;
    this.#startOver(track);
    track.nextProbeAt = this.options.now();
  }

  /** Notes that a seller still offers it, so that `prune` keeps what is known about it. */
  seen(sellerId: string, serviceId: string): void {
    const track = this.#tracks.get(trackKey(sellerId, serviceId));
    if (track) track.lastSeenAt = this.options.now();
  }

  /** Drops offerings that no seller has offered for a day. If they return, they start over. */
  prune(): void {
    const oldest = this.options.now() - KEEP_MS;
    for (const [key, track] of this.#tracks) {
      if (track.lastSeenAt < oldest) this.#tracks.delete(key);
    }
    for (const [sellerId, pace] of this.#sellers) {
      if (pace.lastProbeAt < oldest) this.#sellers.delete(sellerId);
    }
  }

  /** Everything known about the offerings, as JSON for `restore`. */
  state(): unknown {
    return [...this.#tracks].map(([key, track]) => ({ key, ...track }));
  }

  /** While the directory was away no seller could show itself, so each has a day to do so. */
  restore(state: unknown): void {
    for (const [i, value] of readArray(state, "quality", 1_000_000).entries()) {
      const { key, track } = readTrack(value, `quality[${i}]`);
      // Without a pass it had the status that new offerings get, which may be another one by now.
      if (track.freshUntil === null && track.status !== "suspended") track.status = this.options.initialStatus;
      this.#tracks.set(key, { ...track, lastSeenAt: this.options.now() });
    }
  }

  #paceSeller(sellerId: string, timedOut: boolean): void {
    const now = this.options.now();
    const { retryMs, maxSellerRestMs } = this.policy;
    const timeoutsInRow = timedOut ? (this.#sellers.get(sellerId)?.timeoutsInRow ?? 0) + 1 : 0;
    const rest = timedOut ? Math.min(retryMs * 2 ** (timeoutsInRow - 1), maxSellerRestMs) : 0;
    this.#sellers.set(sellerId, { lastProbeAt: now, timeoutsInRow, restsUntil: now + rest });
  }

  /** Takes an offering off the list whose last pass is too old to say anything. */
  #expire(track: Track): void {
    const isStale = track.freshUntil !== null && this.options.now() > track.freshUntil;
    if (track.status === "listed" && isStale) this.#startOver(track);
  }

  /** As before its first pass. Failures in a row still count towards a suspension. */
  #startOver(track: Track): void {
    track.status = this.options.initialStatus;
    track.scores = [];
    track.passesInRow = 0;
    track.ttftMs = null;
    track.tokensPerSec = null;
    track.freshUntil = null;
  }

  #find(sellerId: string, serviceId: string): Track | undefined {
    const track = this.#tracks.get(trackKey(sellerId, serviceId));
    if (track) this.#expire(track);
    return track;
  }

  #track(sellerId: string, serviceId: string): Track {
    let track = this.#find(sellerId, serviceId);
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
        busySince: null,
        freshUntil: null,
        lastSeenAt: this.options.now(),
        nextProbeAt: this.options.now(),
      };
      this.#tracks.set(trackKey(sellerId, serviceId), track);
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

function readTrack(value: unknown, label: string): { key: string; track: Track } {
  const raw = readRecord(value, label);
  const number = (name: string) => readFinite(raw[name], `${label}.${name}`, 0, Number.MAX_SAFE_INTEGER);
  const maybe = (name: string) => optional(raw[name], () => number(name)) ?? null;
  return {
    key: readString(raw.key, `${label}.key`, 256),
    track: {
      status: readOneOf(raw.status, `${label}.status`, OFFERING_STATUSES),
      scores: readArray(raw.scores, `${label}.scores`, 10_000).map((score) =>
        readFinite(score, `${label}.scores`, 0, 1),
      ),
      failuresInRow: readInteger(raw.failuresInRow, `${label}.failuresInRow`),
      passesInRow: readInteger(raw.passesInRow, `${label}.passesInRow`),
      ttftMs: maybe("ttftMs"),
      tokensPerSec: maybe("tokensPerSec"),
      lastFailure:
        optional(raw.lastFailure, (v) => readOneOf(v, `${label}.lastFailure`, PROBE_FAILURES)) ?? null,
      lastProbeAt: maybe("lastProbeAt"),
      busySince: maybe("busySince"),
      freshUntil: maybe("freshUntil"),
      lastSeenAt: number("lastSeenAt"),
      nextProbeAt: number("nextProbeAt"),
    },
  };
}
