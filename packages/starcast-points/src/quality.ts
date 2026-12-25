/** What a seller's points owe to the directory's measurements. */

import { canonicalHashHex, canonicalJson, compareText } from "./json.js";
import { ONE_PPM, type SellerQuality, type SellerQualityEntry, type SellerQualitySample } from "./types.js";

/** 80%. Below it a seller loses the epoch. */
export const MIN_PASS_RATE_PPM = 800_000;
/** For a seller that the directory never measured, in an epoch in which it measured others. */
export const UNMEASURED_QUALITY_PPM = 200_000;

const toPpm = (ratio: number) => Math.round(ratio * ONE_PPM);

/** Means over the epoch, so that one bad probe does not cost a seller the week. */
export function summarizeQuality(samples: Iterable<SellerQualitySample>): Map<string, SellerQuality> {
  const bySeller = new Map<string, SellerQualitySample[]>();
  for (const sample of samples) {
    const known = bySeller.get(sample.seller);
    if (known) known.push(sample);
    else bySeller.set(sample.seller, [sample]);
  }
  // Summed as integers, so that the order of the samples cannot change the mean.
  const mean = (ratios: number[]) =>
    Math.round(ratios.reduce((total, ratio) => total + toPpm(ratio), 0) / ratios.length);
  return new Map(
    [...bySeller].map(([seller, own]) => {
      const uptimes = own.map((sample) => sample.uptimeRatio).filter((uptime) => uptime !== null);
      return [
        seller,
        {
          samples: own.length,
          passRatePpm: mean(own.map((sample) => sample.passRate)),
          qualityScorePpm: mean(own.map((sample) => sample.qualityScore)),
          uptimePpm: uptimes.length > 0 ? mean(uptimes) : null,
          fingerprintFailed: own.some((sample) => sample.fingerprintFailed),
          // A seller with offerings of both kinds gets no bonus, as the chain does not say which was used.
          verificationTier: own.every((sample) => sample.verificationTier === "tee_e2ee")
            ? "tee_e2ee"
            : "community",
        },
      ];
    }),
  );
}

/**
 *   wrong model, or pass rate below 80%   0
 *   80% to 95%                            0.2 to 0.8, in a straight line
 *   95% and up                            1.0, or 0.8 + 0.4 x quality x uptime once uptime is measured
 */
export function qualityMultiplierPpm(quality: SellerQuality): number {
  const { passRatePpm, qualityScorePpm, uptimePpm, fingerprintFailed } = quality;
  if (fingerprintFailed || passRatePpm < MIN_PASS_RATE_PPM) return 0;
  // 0.6 over a range of 0.15 is a slope of 4.
  if (passRatePpm < 950_000) return 200_000 + (passRatePpm - MIN_PASS_RATE_PPM) * 4;
  if (uptimePpm === null) return ONE_PPM;
  return 800_000 + Math.floor((400_000 * Math.floor((qualityScorePpm * uptimePpm) / ONE_PPM)) / ONE_PPM);
}

/** `measured` is about every seller that the directory measured in the epoch. */
export function qualityEntry(seller: string, measured: ReadonlyMap<string, SellerQuality>): SellerQualityEntry {
  const quality = measured.get(seller);
  // If the directory measured nobody, that says nothing about anybody.
  const unmeasuredPpm = measured.size > 0 ? UNMEASURED_QUALITY_PPM : ONE_PPM;
  return {
    seller,
    samples: quality?.samples ?? 0,
    pass_rate_ppm: quality?.passRatePpm ?? null,
    quality_score_ppm: quality?.qualityScorePpm ?? null,
    uptime_ppm: quality?.uptimePpm ?? null,
    fingerprint_failed: quality?.fingerprintFailed ?? false,
    verification_tier: quality?.verificationTier ?? null,
    multiplier_ppm: quality ? qualityMultiplierPpm(quality) : unmeasuredPpm,
  };
}

/** Over all samples in any order. Shares are in millionths, because canonical JSON has no fractions. */
export function qualityHashHex(samples: readonly SellerQualitySample[]): string {
  const entries = samples.map((sample) => ({
    seller: sample.seller,
    service_id: sample.serviceId,
    timestamp_unix: sample.timestampUnix,
    status: sample.status,
    probes_total: sample.probesTotal,
    probes_passed: sample.probesPassed,
    quality_score_ppm: toPpm(sample.qualityScore),
    pass_rate_ppm: toPpm(sample.passRate),
    uptime_ppm: sample.uptimeRatio === null ? null : toPpm(sample.uptimeRatio),
    fingerprint_failed: sample.fingerprintFailed,
    verification_tier: sample.verificationTier,
  }));
  return canonicalHashHex(entries.sort((a, b) => compareText(canonicalJson(a), canonicalJson(b))));
}
