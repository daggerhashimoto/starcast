/** What the pickers, the menu and the details say about a model. */

import { gpuName, number, percent, providerSource, shorten } from "../components/format.js";
import type { DirectoryOffering, OfferingTelemetry } from "../lib/directory.js";
import { exclusion, restrictions } from "../lib/market.js";

export const SORTS = ["Price", "Speed", "Checks"] as const;
export type Sort = (typeof SORTS)[number];

/** `Qwen/Qwen3-8B` to `Qwen3-8B`. */
export const modelName = (serviceId: string): string => serviceId.slice(serviceId.lastIndexOf("/") + 1) || serviceId;

export interface ModelRow {
  id: string;
  name: string;
  service: string;
  seller: string;
  /** GPU, speed and checks, as far as they are known. */
  facts: string;
  outputNusd: number;
  inputNusd: number;
  /** Why it cannot be chosen, or null. */
  blocked: string | null;
  isEncrypted: boolean;
  speed: number;
  passRate: number;
  searchText: string;
}

export interface Facts {
  gpu: string;
  speed: string | null;
  checks: string | null;
}

export function factsOf(item: DirectoryOffering, telemetry: OfferingTelemetry | undefined): Facts {
  const passRate = telemetry?.passRate ?? null;
  return {
    gpu: item.offering.hardware_hint ? `${gpuName(item)}${item.offering.tee_attestation_url ? ", unverified link" : ""}` : "Not named",
    speed: item.tokensPerSec === null ? null : `${number(Math.round(item.tokensPerSec))} tokens/s`,
    checks: passRate === null ? null : percent(passRate),
  };
}

export function modelRows(
  offerings: readonly DirectoryOffering[],
  telemetry: readonly OfferingTelemetry[],
  sort: Sort,
  requireE2ee: boolean,
): ModelRow[] {
  const probes = new Map(telemetry.map((probe) => [probe.id, probe]));
  const now = Date.now();
  const rows = offerings.map((item): ModelRow => {
    const { offering, supportsE2ee, isReachable, sellerAddress, sellerPk } = item;
    const { gpu, speed, checks } = factsOf(item, probes.get(item.id));
    const reason = item.manifest && restrictions(item, { encrypted: requireE2ee }, now)[0];
    return {
      id: item.id,
      name: modelName(offering.service_id),
      service: offering.service_id,
      seller: sellerAddress,
      facts: [
        providerSource(item) ?? (offering.hardware_hint ? gpu : null),
        speed,
        checks && `passes ${checks} of checks`,
      ].filter(Boolean).join(" · "),
      outputNusd: offering.pricing_nusd.output,
      inputNusd: offering.pricing_nusd.input,
      blocked: !isReachable ? "Can’t be reached from this app"
        : requireE2ee && !supportsE2ee ? exclusion.transport : reason ? exclusion[reason] : null,
      isEncrypted: supportsE2ee,
      speed: item.tokensPerSec ?? 0,
      passRate: probes.get(item.id)?.passRate ?? 0,
      searchText: [offering.service_id, ...offering.aliases, gpu, sellerAddress, sellerPk].join(" ").toLowerCase(),
    };
  });
  const rank: Record<Sort, (row: ModelRow) => number> = {
    Price: (row) => row.outputNusd,
    Speed: (row) => -row.speed,
    Checks: (row) => -row.passRate,
  };
  return rows.sort((a, b) => Number(a.blocked !== null) - Number(b.blocked !== null) || rank[sort](a) - rank[sort](b)
    || a.outputNusd - b.outputNusd || a.inputNusd - b.inputNusd);
}

export function searchModels(rows: readonly ModelRow[], query: string): ModelRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((row) => words.every((word) => row.searchText.includes(word)));
}

/** For the menu, which has only names: two sellers of one model get their GPU beside it. */
export function menuModels(rows: readonly ModelRow[]): { id: string; label: string }[] {
  const usable = rows.filter((row) => row.blocked === null).slice(0, 20);
  return usable.map(({ id, name, facts, seller }) => {
    const others = usable.filter(other => other.id !== id && other.name === name);
    const hint = facts.split(" · ")[0];
    const unique = hint && !others.some(other => other.facts.split(" · ")[0] === hint);
    return { id, label: others.length ? `${name} (${unique ? hint : shorten(seller)})` : name };
  });
}
