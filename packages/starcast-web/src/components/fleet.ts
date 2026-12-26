/** What all verified listings add up to. Everything here comes from signed manifests and directory probes. */

import type { DirectoryOffering, OfferingTelemetry } from "../hooks/index.js";

export type Telemetry = ReadonlyMap<string, OfferingTelemetry>;

export const scoreOf = (item: DirectoryOffering, probe?: OfferingTelemetry) => item.qualityScore ?? probe?.qualityScore ?? null;

/** A TEE counts only with an attestation in the signed listing, whatever the seller calls its GPU. */
export const isTee = (item: DirectoryOffering) => item.offering.verification_tier === "tee_e2ee";

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

const present = (value: number | null): value is number => value !== null;

/** Round steps from 0 to at least `highest`, four at most. */
export function axisTicks(highest: number): number[] {
  if (!(highest > 0)) return [0, 1];
  const magnitude = 10 ** Math.floor(Math.log10(highest / 4));
  const step = [1, 2, 2.5, 5, 10].map(factor => factor * magnitude).find(size => size * 4 >= highest)!;
  return Array.from({ length: Math.ceil(highest / step) + 1 }, (_, i) => Number((i * step).toPrecision(12)));
}

export function fleetStats(offerings: readonly DirectoryOffering[]) {
  const speeds = offerings.map(item => item.tokensPerSec).filter(present);
  return {
    models: offerings.length,
    /** Sellers with a verified listing. A seller may list several models on one GPU. */
    sellers: new Set(offerings.map(item => item.sellerPk)).size,
    encrypted: offerings.filter(item => item.supportsE2ee).length,
    tee: offerings.filter(isTee).length,
    /** Each listing's probed speed, added up. */
    throughput: speeds.length ? speeds.reduce((sum, speed) => sum + speed, 0) : null,
    fastest: speeds.length ? Math.max(...speeds) : null,
    medianTtft: median(offerings.map(item => item.ttftMs).filter(present)),
    highestOutputPrice: Math.max(0, ...offerings.map(item => item.offering.pricing_nusd.output)),
    highestInputPrice: Math.max(0, ...offerings.map(item => item.offering.pricing_nusd.input)),
  };
}
