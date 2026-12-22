export interface Spot {
  x: number;
  y: number;
  /** Along the curve, towards full. */
  tx: number;
  ty: number;
  /** Across the glass, away from the bright edge. */
  nx: number;
  ny: number;
  depth: number;
}

/** A curve you can walk along by distance. 0 is empty and 1 is full. */
export class Track {
  private lengths = [0];
  readonly length: number;
  constructor(private points: { x: number; y: number; depth: number }[]) {
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      this.lengths.push(this.lengths[i - 1] + Math.hypot(b.x - a.x, b.y - a.y));
    }
    this.length = this.lengths.at(-1)!;
  }
  at(t: number): Spot {
    const { points, lengths } = this;
    const want = t * this.length;
    let i = 1;
    while (i < lengths.length - 1 && lengths[i] < want) i++;
    const a = points[i - 1];
    const b = points[i];
    const span = lengths[i] - lengths[i - 1] || 1;
    const f = (want - lengths[i - 1]) / span;
    // Blend the direction with its neighbours, or the front would tick round at every joint.
    const before = points[Math.max(0, i - 2)];
    const after = points[Math.min(points.length - 1, i + 1)];
    const g = Math.max(0, Math.min(1, f));
    let tx = (b.x - before.x) * (1 - g) + (after.x - a.x) * g;
    let ty = (b.y - before.y) * (1 - g) + (after.y - a.y) * g;
    const size = Math.hypot(tx, ty) || 1;
    tx /= size;
    ty /= size;
    return {
      x: a.x + (b.x - a.x) * f,
      y: a.y + (b.y - a.y) * f,
      tx,
      ty,
      nx: -ty,
      ny: tx,
      depth: a.depth + (b.depth - a.depth) * g,
    };
  }
}
