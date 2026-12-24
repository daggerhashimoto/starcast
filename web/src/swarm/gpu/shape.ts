/** The shape of a model, section 2 of docs/SWARM.md, with the sizes that follow from it. */
export interface Shape {
  d: number;
  layers: number;
  heads: number;
  groups: number;
  head: number;
  ff: number;
  vocab: number;
  positions: number;
  ms: number;
  /** Numbers in a row of queries, and in a row of keys. */
  inner: number;
  grouped: number;
  /** Parts in which the values of a group are hashed, and hashes in a layer's list. */
  parts: number;
  entries: number;
}

const LIMITS = [16384, 128, 256, 256, 512, 24575, 2 ** 20, 4096, 2 ** 20];

/** Reads a model's config. Refuses what the rules do not allow, and shapes the shaders cannot handle. */
export function shapeOf(config: number[]): Shape {
  const [d, layers, heads, groups, head, ff, vocab, positions, ms] = config;
  const valid =
    config.length === LIMITS.length &&
    config.every((n, i) => Number.isInteger(n) && n >= 1 && n <= LIMITS[i]) &&
    heads % groups === 0 &&
    heads * head <= 16384 &&
    head * ms <= 2 ** 27;
  if (!valid) throw new Error("The model's config breaks a limit of the rules.");
  if (d % 4 || ff % 4 || head % 8) {
    throw new Error("The graphics card needs a model whose d and ff are multiples of 4, and its head one of 8.");
  }
  const parts = Math.ceil(head / 32);
  return {
    d, layers, heads, groups, head, ff, vocab, positions, ms,
    inner: heads * head,
    grouped: groups * head,
    parts,
    entries: groups * (1 + parts) + heads + 6,
  };
}
