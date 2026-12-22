import catalog from "./catalog.json";
import type { Model } from "./types";

// Speeds come from real runs: Qwen3 30B from the recorded Testnet run, the others from live relay
// replies on 2026-12-22. Leave the rest out until someone measures them.
const measured: Record<string, number> = {
  "qwen3-30b": 68,
  "gpt-6.2-sol": 53,
  "deepseek-v4-pro": 100,
  "deepseek-flash": 240,
};

export const models: Model[] = [
  {
    id: "qwen3-30b",
    name: "Qwen3 30B",
    maker: "Qwen",
    tier: "checkable",
    input: 0,
    output: 1,
    cached: 0,
    cacheMin: 0,
    context: 24_576,
    maxOutput: 4_096,
    speed: measured["qwen3-30b"],
    thinks: false,
    layers: 48,
  },
  ...catalog.map(
    (m): Model => ({ ...m, tier: "relay", speed: measured[m.id] ?? null, layers: null }),
  ),
];

const byId = new Map(models.map((m) => [m.id, m]));
export function model(id: string): Model {
  const found = byId.get(id);
  if (!found) throw new Error(`Unknown model ${id}`);
  return found;
}

/** Only these can race, because only these have a real speed. */
export const raceable = models.filter((m) => m.speed !== null);
