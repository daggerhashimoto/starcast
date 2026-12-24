// Streaks of light between the stars and the words: a word that falls out of the last star, and the one
// that goes back in to become the next.

import type { Point } from "./curve";
import { Shape, type Painter } from "./painter";

export const FALL = 0.3;
/** How long the place where a word has landed keeps glowing. */
const GLOW = 0.6;
/** More than this many at once are dimmed. Otherwise a fast answer would be nothing but white. */
const MANY = 40;

/** The middle of a star, or of a word that is this wide. */
export interface Place extends Point {
  width?: number;
}

interface Fall {
  /** Null if there is nothing any more, and then nothing falls. */
  from: () => Place | null;
  to: () => Place | null;
  start: number;
  tint: readonly number[];
  power: number;
  /** The end of it keeps glowing for a moment. */
  glows?: boolean;
}

export function createFalls() {
  let falls: Fall[] = [];
  return {
    add: (fall: Fall) => void falls.push(fall),

    draw(painter: Painter, now: number) {
      falls = falls.filter((fall) => now < fall.start + FALL + GLOW);
      const dim = Math.min(1, Math.sqrt(MANY / falls.length));
      for (const { from, to, start, tint, power, glows } of falls) {
        const age = (now - start) / FALL;
        if (age < 0 || (age > 1.3 && !glows)) continue;
        const b = to();
        if (!b) continue;
        const glow = 1 - (now - start - FALL) / GLOW;
        if (glows && glow <= 1) painter.shape(Shape.glow, b.x, b.y, b.width! * 0.7 + 26, 34, 0, tint, glow * glow * 0.42 * dim);
        if (age > 1.3) continue;
        const a = from();
        if (!a) continue;
        const head = curve(a, b, Math.min(1, age));
        const tail = curve(a, b, Math.min(1, Math.max(0, age - 0.3)));
        const x = head.x - tail.x;
        const y = head.y - tail.y;
        painter.shape(
          Shape.streak,
          (head.x + tail.x) / 2,
          (head.y + tail.y) / 2,
          Math.hypot(x, y) / 2 + 6,
          7,
          Math.atan2(y, x),
          tint,
          power * dim * Math.min(1, Math.max(0, (1.3 - age) / 0.3)),
        );
      }
    },
  };
}

/** A bow that gets faster, like something that falls. */
function curve(a: Point, b: Point, t: number): Point {
  const u = Math.pow(t, 1.5);
  const v = 1 - u;
  const bend = { x: (a.x + b.x) / 2 - (b.y - a.y) * 0.22, y: (a.y + b.y) / 2 + (b.x - a.x) * 0.22 };
  return {
    x: v * v * a.x + 2 * u * v * bend.x + u * u * b.x,
    y: v * v * a.y + 2 * u * v * bend.y + u * u * b.y,
  };
}
