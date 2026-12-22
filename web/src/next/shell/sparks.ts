import type { Spot } from "./track";

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  age: number;
  life: number;
  color: string;
  /** Set on the way in: how far across the glass it lands. */
  into: number | null;
  bend: number;
}

const COOL = ["#f3fffa", "#f3fffa", "#a0ffdf", "#76f3d0"];
const WARM = ["#fff4e8", "#ffd9ad", "#ffc18b", "#ff9d55"];
const pick = (list: string[]) => list[Math.floor(Math.random() * list.length)];

/** Money leaving the front of the glass, and coming back to it. */
export class Sparks {
  private list: Spark[] = [];
  private owed = 0;
  /** Jumps when something lands. The front uses it to flare. */
  flash = 0;
  /** `reach` scales distances: 1 for the big scene. */
  constructor(private reach: number) {}

  leave(front: Spot, rate: number, dt: number, isLow: boolean) {
    this.owed += rate * dt;
    for (; this.owed >= 1; this.owed--) {
      const across = Math.random() * front.depth * 0.8;
      const out = (30 + Math.random() ** 2 * 170) * this.reach;
      const along = (Math.random() * 90 - 18) * this.reach;
      this.list.push({
        x: front.x + front.nx * across,
        y: front.y + front.ny * across,
        vx: -front.nx * out + front.tx * along,
        vy: -front.ny * out + front.ty * along,
        size: 0.8 + Math.random() ** 2 * 2.1,
        age: 0,
        life: 0.7 + Math.random() * 1.1,
        color: pick(isLow ? WARM : COOL),
        into: null,
        bend: 0,
      });
    }
  }
  arrive(front: Spot, rate: number, dt: number) {
    this.owed += rate * dt;
    for (; this.owed >= 1; this.owed--) {
      const out = (90 + Math.random() * 230) * this.reach;
      const along = (Math.random() * 420 - 150) * this.reach;
      this.list.push({
        x: front.x - front.nx * out + front.tx * along,
        y: front.y - front.ny * out + front.ty * along,
        vx: 0,
        vy: 0,
        size: 0.9 + Math.random() ** 2 * 2.1,
        age: 0,
        life: 0.55 + Math.random() * 0.55,
        color: pick(COOL),
        into: Math.random() * 0.8,
        bend: (Math.random() - 0.5) * 120 * this.reach,
      });
    }
  }
  /** Moves and draws everything. Returns true while there is something to draw. */
  draw(ctx: CanvasRenderingContext2D, front: Spot, dt: number) {
    this.flash *= Math.exp(-dt / 0.22);
    if (this.flash < 0.01) this.flash = 0;
    const slow = Math.exp(-dt * 1.7);
    this.list = this.list.filter((s) => {
      s.age += dt;
      const p = s.age / s.life;
      if (p >= 1) {
        if (s.into !== null) this.flash = Math.min(1, this.flash + 0.14);
        return false;
      }
      let { x, y } = s;
      let alpha: number;
      if (s.into === null) {
        s.vx *= slow;
        s.vy *= slow;
        x = s.x += s.vx * dt;
        y = s.y += s.vy * dt;
        alpha = Math.min(1, p * 9) * (1 - p) ** 1.3;
      } else {
        const e = p * p * (2.2 - 1.2 * p);
        const curve = Math.sin(p * Math.PI) * s.bend;
        const across = s.into * front.depth;
        x += (front.x + front.nx * across - x) * e + front.tx * curve;
        y += (front.y + front.ny * across - y) * e + front.ty * curve;
        alpha = Math.min(1, p * 4);
      }
      ctx.globalAlpha = alpha;
      ctx.fillStyle = s.color;
      ctx.fillRect(x - s.size / 2, y - s.size / 2, s.size, s.size);
      if (s.size > 1.9) {
        ctx.globalAlpha = alpha * 0.45;
        ctx.fillRect(x - s.size * 2, y - 0.3, s.size * 4, 0.6);
        ctx.fillRect(x - 0.3, y - s.size * 1.4, 0.6, s.size * 2.8);
      }
      return true;
    });
    ctx.globalAlpha = 1;
    if (!this.list.length) this.owed = 0;
    return this.list.length > 0 || this.flash > 0;
  }
  clear() {
    this.list = [];
    this.owed = this.flash = 0;
  }
}
