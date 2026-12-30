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
  MAX_OFFERINGS,
  type OfferingSpec,
  OFFERING_STATUSES,
  type OfferingStatus,
  type ProbeFailure,
  VERIFICATION_TIERS,
  type VerificationTier,
  optional,
  readArray,
  readBoolean,
  readFinite,
  readHex,
  readInteger,
  readOneOf,
  readRecord,
  readString,
} from "@starcast/protocol";
import { StrKey } from "@stellar/stellar-sdk";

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
  /** Offerings remembered of one seller. A full manifest has to fit in. */
  maxTracksPerSeller: number;
  /** Offerings taken over from an earlier run. */
  maxTracks: number;
}

const PROBE_FAILURES: readonly ProbeFailure[] = [
  "unreachable",
  "wrong_answer",
  "bad_tool_call",
  "bad_receipt",
  "too_slow",
];

const MINUTE = 60_000;
/** How long an offering is remembered after a seller last offered it. */
const KEEP_MS = 24 * 60 * MINUTE;
/** The same if it was never probed. A seller can make up any number of those for free. */
const KEEP_UNPROBED_MS = 15 * MINUTE;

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
  maxTracksPerSeller: 4 * MAX_OFFERINGS,
  maxTracks: 1_000_000,
};

export interface OfferingQuality {
  status: OfferingStatus;
  score: number | null;
  ttftMs: number | null;
  tokensPerSec: number | null;
  lastProbeAtUnix: number | null;
  lastFailure: ProbeFailure | null;
}

/** Unsigned measurements. A hardware description or URL never establishes verified execution. */
export interface OfferEvidence {
  hardware: "linked" | "declared" | "unknown";
  verified: false;
  source: "directory_probe" | "none";
  tools: "passed" | "failed" | "unsupported" | "untested";
  probes_total: number;
  last_pass_at_unix: number | null;
  fresh_until_unix: number | null;
  next_probe_at_unix: number | null;
  busy: boolean;
}

/** One offering in `GET /v1/telemetry/quality`. All numbers cover the last `window` probes. */
export interface OfferingTelemetry {
  seller_id: string;
  /** The same key as a Stellar account (`G...`). */
  seller_address: string;
  service_id: string;
  verification_tier: VerificationTier;
  status: OfferingStatus;
  /** Mean score, 0 to 1. */
  quality_score: number;
  probes_total: number;
  probes_passed: number;
  /** `probes_passed / probes_total`, not rounded. */
  pass_rate: number;
  /** Share of the probes that reached the seller, not rounded. */
  uptime_ratio: number;
  /** Whether any of the probes got a wrong answer or a bad receipt. */
  fingerprint_failed: boolean;
  /** Null if the last probe passed. */
  last_failure: ProbeFailure | null;
  last_probe_at_unix: number;
}

interface ProbeOutcome {
  score: number;
  passed: boolean;
  /** Also null for a failure of unknown kind, from a state file that did not say. */
  failure: ProbeFailure | null;
  at?: number;
  ttftMs?: number | null;
  tokensPerSec?: number | null;
}

interface Track {
  termsDigest: string | null;
  lastPassAt: number | null;
  toolFailure: boolean;
  status: OfferingStatus;
  verificationTier: VerificationTier;
  /** What the listing is based on. Starts over when the offering drops off the list. */
  scores: number[];
  /** What telemetry is based on. Never starts over, or a seller could clear its record by a dear price. */
  outcomes: ProbeOutcome[];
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
  /** Its last turn, also if the probe could then not be made. */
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
  /** By seller, and then by `service_id`. */
  readonly #tracks = new Map<string, Map<string, Track>>();
  readonly #sellers = new Map<string, SellerPace>();

  constructor(private readonly options: QualityTrackerOptions) {
    this.policy = { ...DEFAULT_QUALITY_POLICY, ...options.policy };
  }

  /** Offerings that something is remembered of. */
  get size(): number {
    return [...this.#tracks.values()].reduce((total, tracks) => total + tracks.size, 0);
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
    return {
      status: track.status,
      score: track.scores.length > 0 ? meanScore(track.scores) : null,
      ttftMs: track.ttftMs,
      tokensPerSec: track.tokensPerSec,
      lastProbeAtUnix: track.lastProbeAt === null ? null : Math.floor(track.lastProbeAt / 1_000),
      lastFailure: track.lastFailure,
    };
  }

  isDue(sellerId: string, serviceId: string): boolean {
    return this.dueAt(sellerId, serviceId) <= this.options.now();
  }

  /** The circuit breaker tolerates transient faults. Stale passes and broken tool claims still
   * disqualify the offer for publication, including when the shopper itself is down. */
  admissible(sellerId: string, offering: OfferingSpec): boolean {
    const track = this.#find(sellerId, offering.service_id);
    if (track?.lastFailure) return false;
    if (track?.toolFailure && offering.supports_tools !== false) return false;
    if (track?.lastPassAt != null && this.options.now() >= track.lastPassAt + this.policy.maxScoreAgeMs) return false;
    return (track?.status ?? this.options.initialStatus) === "listed";
  }

  evidence(sellerId: string, offering: OfferingSpec, probing: boolean): OfferEvidence {
    const track = this.#find(sellerId, offering.service_id);
    const passed = track?.lastPassAt ?? null;
    const freshUntil = passed === null ? null : passed + this.policy.maxScoreAgeMs;
    const fresh = freshUntil !== null && freshUntil > this.options.now();
    return {
      hardware: offering.tee_attestation_url ? "linked" : offering.hardware_hint ? "declared" : "unknown",
      verified: false,
      source: track?.lastProbeAt == null ? "none" : "directory_probe",
      tools: offering.supports_tools === false ? "unsupported" :
        track?.toolFailure ? "failed" : fresh ? "passed" : "untested",
      probes_total: track?.outcomes.length ?? 0,
      last_pass_at_unix: passed === null ? null : Math.floor(passed / 1000),
      fresh_until_unix: freshUntil === null ? null : Math.ceil(freshUntil / 1000),
      next_probe_at_unix: !probing ? null : Math.ceil(
        Math.max(track?.nextProbeAt ?? this.options.now(), this.#sellers.get(sellerId)?.restsUntil ?? 0) / 1000),
      busy: track?.busySince != null,
    };
  }

  samples(sellerId: string, serviceId: string) {
    return (this.#find(sellerId, serviceId)?.outcomes ?? []).map((outcome) => ({
      at_unix: outcome.at === undefined ? null : Math.floor(outcome.at / 1000),
      passed: outcome.passed, failure: outcome.failure,
      ttft_ms: outcome.ttftMs ?? null, tokens_per_sec: outcome.tokensPerSec ?? null,
    }));
  }

  /** When the next probe is due. */
  dueAt(sellerId: string, serviceId: string): number {
    return this.#track(sellerId, serviceId).nextProbeAt;
  }

  /** Whether it is on the list and will soon drop off it, unless it passes a probe before that. */
  isExpiring(sellerId: string, serviceId: string): boolean {
    const track = this.#find(sellerId, serviceId);
    if (track?.status !== "listed" || track.freshUntil === null) return false;
    return track.freshUntil - this.options.now() <= this.policy.maxScoreAgeMs / 4;
  }

  /** Whether the seller is left alone for now, because its last probe timed out. */
  isResting(sellerId: string): boolean {
    return (this.#sellers.get(sellerId)?.restsUntil ?? 0) > this.options.now();
  }

  /** When it was last this seller's turn, for any of its offerings. 0 if it never was. */
  sellerProbedAt(sellerId: string): number {
    return this.#sellers.get(sellerId)?.lastProbeAt ?? 0;
  }

  /** Every offering that a probe is remembered of, whatever its status and whether or not it is still offered. */
  telemetrySnapshot(): OfferingTelemetry[] {
    return [...this.#tracks]
      .filter(([sellerId]) => SELLER_ID.test(sellerId))
      .sort(byKey)
      .flatMap(([sellerId, tracks]) => {
        const address = StrKey.encodeEd25519PublicKey(Buffer.from(sellerId, "hex"));
        return [...tracks].sort(byKey).flatMap(([serviceId, track]): OfferingTelemetry[] => {
          const { outcomes, lastProbeAt } = track;
          if (lastProbeAt === null || outcomes.length === 0) return [];
          this.#expire(track);
          const share = (matches: (outcome: ProbeOutcome) => boolean) =>
            outcomes.filter(matches).length / outcomes.length;
          return [
            {
              seller_id: sellerId,
              seller_address: address,
              service_id: serviceId,
              verification_tier: track.verificationTier,
              status: track.status,
              quality_score: meanScore(outcomes.map(({ score }) => score)),
              probes_total: outcomes.length,
              probes_passed: outcomes.filter(({ passed }) => passed).length,
              pass_rate: share(({ passed }) => passed),
              uptime_ratio: share(({ failure }) => failure !== "unreachable"),
              fingerprint_failed: outcomes.some(
                ({ failure }) => failure === "wrong_answer" || failure === "bad_receipt",
              ),
              last_failure: track.lastFailure,
              last_probe_at_unix: Math.floor(lastProbeAt / 1_000),
            },
          ];
        });
      })
      .slice(0, this.policy.maxTracks);
  }

  record(sellerId: string, serviceId: string, result: ProbeResult, tier?: VerificationTier): void {
    const { policy } = this;
    const track = this.#track(sellerId, serviceId);
    const now = this.options.now();
    track.lastProbeAt = now;
    track.lastSeenAt = now;
    track.busySince = null;
    track.verificationTier = tier ?? track.verificationTier;
    track.scores = [...track.scores, result.score].slice(-policy.window);
    const { score, failure } = result;
    track.outcomes = [...track.outcomes, {
      score, passed: failure === null, failure, at: now, ttftMs: result.ttftMs, tokensPerSec: result.tokensPerSec,
    }].slice(-policy.window);
    track.lastFailure = failure;
    this.#paceSeller(sellerId, result.timedOut ?? false);

    if (result.failure === null) {
      track.toolFailure = false;
      track.lastPassAt = now;
      track.ttftMs = result.ttftMs;
      track.tokensPerSec = result.tokensPerSec;
      track.failuresInRow = 0;
      track.passesInRow += 1;
      track.freshUntil = now + policy.maxScoreAgeMs;
      if (track.status === "pending" || track.passesInRow >= policy.passesToRecover) {
        track.status = "listed";
      }
    } else {
      if (result.failure === "bad_tool_call") track.toolFailure = true;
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
    const now = this.options.now();
    track.busySince = null;
    track.nextProbeAt = now + this.policy.retryMs;
    // It had its turn. Otherwise all its offerings would come before those of the next seller.
    const pace = this.#sellers.get(sellerId) ?? { timeoutsInRow: 0, restsUntil: 0 };
    this.#sellers.set(sellerId, { ...pace, lastProbeAt: now });
  }

  /**
   * The probe could not be made, for reasons that have nothing to do with the seller. The shopper
   * cannot buy from the others either, so nobody's last pass gets too old because of it.
   */
  postpone(sellerId: string, serviceId: string): void {
    this.skip(sellerId, serviceId);
    const freshUntil = this.options.now() + this.policy.maxScoreAgeMs;
    for (const tracks of this.#tracks.values()) {
      for (const track of tracks.values()) {
        this.#expire(track);
        if (track.freshUntil !== null) track.freshUntil = freshUntil;
      }
    }
  }

  /** It cannot be probed as it is offered now, so what earlier probes said no longer counts. */
  unlist(sellerId: string, serviceId: string): void {
    const track = this.#find(sellerId, serviceId);
    if (track?.status !== "listed") return;
    this.#startOver(track);
    track.nextProbeAt = this.options.now();
  }

  /** A restored quality file can outlive its tunnel and even the in-memory manifest. Keep the audit
   * window and suspension, but never let a new socket inherit the old socket's qualification. */
  requalifySeller(sellerId: string): void {
    for (const track of this.#tracks.get(sellerId)?.values() ?? []) {
      track.lastPassAt = null;
      if (track.status === "suspended") continue;
      this.#startOver(track);
      track.nextProbeAt = this.options.now();
    }
  }

  /** Notes that a seller still offers it, so that `prune` keeps what is known about it. */
  seen(sellerId: string, serviceId: string, tier?: VerificationTier, termsDigest?: string): void {
    const track = termsDigest ? this.#track(sellerId, serviceId) : this.#tracks.get(sellerId)?.get(serviceId);
    if (!track) return;
    if (termsDigest && termsDigest !== track.termsDigest) {
      // Preserve the telemetry window and any suspension across price or capability changes.
      if (track.status !== "suspended" && track.lastProbeAt !== null) {
        this.#startOver(track);
        track.nextProbeAt = this.options.now();
      }
      track.termsDigest = termsDigest;
      track.lastPassAt = null;
      track.passesInRow = 0;
    }
    track.lastSeenAt = this.options.now();
    track.verificationTier = tier ?? track.verificationTier;
  }

  /**
   * Drops offerings that no seller has offered for a day, or for minutes if they were never probed.
   * If they return, they start over.
   */
  prune(): void {
    const now = this.options.now();
    for (const [sellerId, tracks] of this.#tracks) {
      for (const [serviceId, track] of tracks) {
        const keepMs = track.lastProbeAt === null ? KEEP_UNPROBED_MS : KEEP_MS;
        if (track.lastSeenAt < now - keepMs) tracks.delete(serviceId);
      }
      if (tracks.size === 0) this.#tracks.delete(sellerId);
    }
    for (const [sellerId, pace] of this.#sellers) {
      if (pace.lastProbeAt < now - KEEP_MS) this.#sellers.delete(sellerId);
    }
  }

  /** Everything that probes have shown about the offerings, as JSON for `restore`. */
  state(): unknown {
    return [...this.#tracks].flatMap(([sellerId, tracks]) =>
      [...tracks]
        .filter(([, track]) => track.lastProbeAt !== null)
        .map(([serviceId, track]) => ({ key: `${sellerId}/${serviceId}`, ...track })),
    );
  }

  /**
   * While the directory was away no seller could show itself, so each has a day to do so. Of too many
   * entries it takes the latest, because a directory that does not start helps nobody.
   */
  restore(state: unknown): void {
    const saved = readArray(state, "quality", Number.POSITIVE_INFINITY)
      .map((value, i) => readTrack(value, `quality[${i}]`))
      .filter(({ track }) => track.lastProbeAt !== null)
      .sort((a, b) => byWorth(a.track, b.track));
    // In this order, so that a seller with too many loses its oldest as well.
    for (const { sellerId, serviceId, track } of saved.slice(-this.policy.maxTracks)) {
      // Without a pass it had the status that new offerings get, which may be another one by now.
      if (track.freshUntil === null && track.status !== "suspended") track.status = this.options.initialStatus;
      const outcomes = track.outcomes.slice(-this.policy.window);
      this.#add(sellerId, serviceId, { ...track, outcomes, lastSeenAt: this.options.now() });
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
    const track = this.#tracks.get(sellerId)?.get(serviceId);
    if (track) this.#expire(track);
    return track;
  }

  /** Makes room for it if the seller has too many. */
  #add(sellerId: string, serviceId: string, track: Track): void {
    const tracks = this.#tracks.get(sellerId) ?? new Map<string, Track>();
    this.#tracks.set(sellerId, tracks);
    if (!tracks.has(serviceId) && tracks.size >= this.policy.maxTracksPerSeller) {
      const [least] = [...tracks].reduce((a, b) => (byWorth(b[1], a[1]) < 0 ? b : a));
      tracks.delete(least);
    }
    tracks.set(serviceId, track);
  }

  #track(sellerId: string, serviceId: string): Track {
    let track = this.#find(sellerId, serviceId);
    if (!track) {
      track = {
        termsDigest: null,
        lastPassAt: null,
        toolFailure: false,
        status: this.options.initialStatus,
        verificationTier: "community",
        scores: [],
        outcomes: [],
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
      this.#add(sellerId, serviceId, track);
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

/** Only such an ID has a Stellar address. */
const SELLER_ID = /^[0-9a-f]{64}$/;

/** The same order on every machine, unlike `localeCompare`. */
const byKey = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : a > b ? 1 : 0);

const meanScore = (scores: number[]) =>
  Math.round((scores.reduce((total, score) => total + score, 0) / scores.length) * 1_000) / 1_000;

/**
 * What to forget first: offerings that were never probed, and then those not seen for longest.
 * Suspended ones come last, or a seller could end a suspension by offering many other names.
 */
function byWorth(a: Track, b: Track): number {
  const rank = ({ status, lastProbeAt }: Track) => (lastProbeAt === null ? 0 : status === "suspended" ? 2 : 1);
  return rank(a) - rank(b) || a.lastSeenAt - b.lastSeenAt;
}

function readTrack(value: unknown, label: string): { sellerId: string; serviceId: string; track: Track } {
  const raw = readRecord(value, label);
  const number = (name: string) => readFinite(raw[name], `${label}.${name}`, 0, Number.MAX_SAFE_INTEGER);
  const maybe = (name: string) => optional(raw[name], () => number(name)) ?? null;
  // Only the part after the first slash may contain more of them.
  const [sellerId, ...rest] = readString(raw.key, `${label}.key`, 256).split("/");
  const failure = (value: unknown, name: string) =>
    optional(value, (v) => readOneOf(v, `${label}.${name}`, PROBE_FAILURES)) ?? null;
  const scores = readArray(raw.scores, `${label}.scores`, 10_000).map((score) =>
    readFinite(score, `${label}.scores`, 0, 1),
  );
  const lastFailure = failure(raw.lastFailure, "lastFailure");
  const outcomes = optional(raw.outcomes, (value) =>
    readArray(value, `${label}.outcomes`, 10_000).map((entry): ProbeOutcome => {
      const outcome = readRecord(entry, `${label}.outcomes`);
      const measure = (name: string) => optional(outcome[name], (v) =>
        readFinite(v, `${label}.outcomes.${name}`, 0, Number.MAX_SAFE_INTEGER));
      return {
        score: readFinite(outcome.score, `${label}.outcomes.score`, 0, 1),
        passed: readBoolean(outcome.passed, `${label}.outcomes.passed`),
        failure: failure(outcome.failure, "outcomes.failure"),
        at: measure("at"),
        ttftMs: measure("ttftMs") ?? null,
        tokensPerSec: measure("tokensPerSec") ?? null,
      };
    }),
  );
  return {
    sellerId: sellerId!,
    serviceId: rest.join("/"),
    track: {
      termsDigest: optional(raw.termsDigest, (v) => readHex(v, "termsDigest", 32)) ?? null,
      lastPassAt: maybe("lastPassAt"),
      toolFailure: optional(raw.toolFailure, (v) => readBoolean(v, "toolFailure")) ?? lastFailure === "bad_tool_call",
      status: readOneOf(raw.status, `${label}.status`, OFFERING_STATUSES),
      verificationTier:
        optional(raw.verificationTier, (v) => readOneOf(v, `${label}.verificationTier`, VERIFICATION_TIERS)) ??
        "community",
      scores,
      outcomes: outcomes ?? outcomesFromScores(scores, lastFailure),
      failuresInRow: readInteger(raw.failuresInRow, `${label}.failuresInRow`),
      passesInRow: readInteger(raw.passesInRow, `${label}.passesInRow`),
      ttftMs: maybe("ttftMs"),
      tokensPerSec: maybe("tokensPerSec"),
      lastFailure,
      lastProbeAt: maybe("lastProbeAt"),
      busySince: maybe("busySince"),
      freshUntil: maybe("freshUntil"),
      lastSeenAt: number("lastSeenAt"),
      nextProbeAt: number("nextProbeAt"),
    },
  };
}

/** For state files from before outcomes were kept. They only say how the last probe failed. */
function outcomesFromScores(scores: number[], lastFailure: ProbeFailure | null): ProbeOutcome[] {
  return scores.map((score, i) => {
    const passed = score >= 1;
    return { score, passed, failure: !passed && i === scores.length - 1 ? lastFailure : null };
  });
}
