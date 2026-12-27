// gradients.sh presets tuned for the obsidian and mint chat surface.
export const presets = {
  mercury: {
    kind: "chrome", colors: ["#7d918a", "#eafff7", "#36554e"],
    seed: 30, speed: 0.2, seconds: 30, scale: 0.6, warp: 0.9, blur: 0.2, grain: 0.06,
  },
  "petal-arc": {
    kind: "spectrum", colors: ["#149984", "#98f7d5", "#eafff7"],
    seed: 9, speed: 0.5, seconds: 20, scale: 1, warp: 0.6, blur: 0.55, grain: 0.08,
  },
  refraction: {
    kind: "spectrum", colors: ["#126c72", "#48bfac", "#eafff7", "#98f7d5", "#35ac78"],
    seed: 3, speed: 0.38, seconds: 20, scale: 1, warp: 0.5, blur: 0.45, grain: 0.08,
  },
  "spectral-sea": {
    kind: "grain", colors: ["#d5ffef", "#5de7cc", "#086a65", "#10271f"],
    seed: 88, speed: 1.28, seconds: 11, scale: 0.9, warp: 0.6, blur: 0.7, grain: 0.6,
  },
  "static-sunset": {
    kind: "grain", colors: ["#eafff7", "#98f7d5", "#36ad7b", "#15362d"],
    seed: 7, speed: 1.06, seconds: 12, scale: 0.9, warp: 0.6, blur: 0.7, grain: 0.6,
  },
} as const;

export type Preset = keyof typeof presets;
const names = Object.keys(presets) as Preset[];
const key = "starcast.v2.background";

export function nextPreset(): Preset {
  let recent: Preset[] = [];
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? "[]");
    if (Array.isArray(saved) && saved.length <= names.length && saved.every(name => names.includes(name))) {
      recent = saved;
    }
  } catch { /* Storage is optional. */ }

  const fresh = recent.length === names.length;
  const choices = names.filter(name => fresh ? name !== recent.at(-1) : !recent.includes(name));
  const selected = choices[Math.floor(Math.random() * choices.length)]!;
  try {
    sessionStorage.setItem(key, JSON.stringify(fresh ? [selected] : [...recent, selected]));
  } catch { /* A private window can still show a random background. */ }
  return selected;
}
