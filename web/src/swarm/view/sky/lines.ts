// The lines between the stars, and the northern lights that stand on them.

import { isLost } from "../words";
import { onScreen, type View } from "./camera";
import { along, between, type Place, type Ring } from "./curve";
import { createFlow } from "./flow";
import { LINES, type Painter } from "./painter";
import { ease, type Star } from "./stars";

/** The time light takes from one star to the next. Real devices are faster than the eye. */
const HOP = 0.07;

/** Where a line belongs. An end without a star has no name. */
export interface Link {
  from: string;
  to: string;
  a: Place;
  b: Place;
  /** When it may start to grow. */
  start: number;
}

export interface Line extends Link {
  slot: number;
  grown: number;
  here: number;
  /** The end at which it broke, and how much of it is gone since then. */
  broken: "a" | "b" | null;
  gone: number;
}

export function createLines() {
  const flow = createFlow();
  let lines: Line[] = [];
  /** Everything that said where the light stands when it was last placed. */
  let placed: number[] = [];

  function open(link: Link): Line | null {
    const used = new Set(lines.map((line) => line.slot));
    let slot = 0;
    while (used.has(slot)) slot++;
    if (slot >= LINES) return null;
    flow.open(slot, slot * 977 + 13);
    const line: Line = { ...link, slot, grown: 0, here: 1, broken: null, gone: 0 };
    lines.push(line);
    return line;
  }

  return {
    open,

    /** New links get a line. A line without a link breaks, at the end where the star is lost. */
    follow(links: Link[], star: (id: string) => Star | undefined) {
      const same = (one: Link) => (other: Link) => one.from === other.from && one.to === other.to;
      for (const line of lines) {
        if (line.broken || links.some(same(line))) continue;
        const end = star(line.to);
        line.broken = end && isLost(end.device) ? "b" : "a";
        line.a = { ...line.a };
        line.b = { ...line.b };
      }
      const whole = lines.filter((line) => !line.broken);
      for (const link of links) if (!whole.some(same(link))) open(link);
    },

    /**
     * Sends the light of a word along the line that leads to a device, and returns when it arrives. Who
     * sent the row does not matter: it can be a device that ran the same slice again and was faster.
     */
    send(to: string, start: number, seed: number, row?: ArrayLike<number>): number | null {
      const line = lines.find((line) => !line.broken && line.to === to);
      if (!line) return null;
      flow.send(line.slot, start, start + HOP, seed + line.slot, row);
      return start + HOP;
    },

    mark: (line: Line, place: number) => flow.mark(line.slot, place, 1),

    close(line: Line) {
      lines = lines.filter((other) => other !== line);
    },

    /** `kept` is the line of a close-up. It stays as long as somebody looks at it. */
    move(now: number, seconds: number, calm: number, kept: Line | null) {
      for (const line of lines) {
        if (now > line.start) line.grown = Math.min(1, line.grown + seconds * 2.4);
        if (!line.broken || line === kept) continue;
        line.gone = Math.min(1, line.gone + seconds * 0.9);
        line.here = ease(line.here, 0, seconds, 1.6);
      }
      lines = lines.filter((line) => line.here > 0.01);
      flow.step(now, seconds, lines, calm);
    },

    /** `kept` is seen from so close that only the part around `s` is drawn. Its row stops at `end`. */
    draw(
      painter: Painter,
      view: View,
      ring: Ring,
      lift: number,
      kept: { on: Line; s: number; end: number } | null,
      power: { kept: number; others: number },
    ) {
      const places = [...Object.values(view), ring.rx, ring.ry, lift, kept?.s ?? -1, power.kept, power.others];
      for (const { slot, a, b, here, grown, gone } of lines)
        places.push(slot, a.angle, a.reach, b.angle, b.reach, here, grown, gone);
      if (places.length === placed.length && places.every((n, i) => n === placed[i])) return;
      placed = places;
      painter.moveLights();
      for (const line of lines) {
        const near = line === kept?.on;
        const way = along(line.a, line.b, near ? kept!.s : 0.5, ring);
        const cut = line.broken ? 0.1 + line.gone * 0.9 : 0;
        let s0 = line.broken === "a" ? cut : 0;
        let s1 = line.broken === "b" ? 1 - cut : line.grown;
        if (near) {
          const reach = (innerWidth + innerHeight) / (Math.hypot(way.x, way.y) * view.zoom);
          s0 = Math.max(0, kept!.s - reach);
          s1 = Math.min(kept!.end, kept!.s + reach);
        }
        if (s1 <= s0) continue;
        painter.lights(
          line.slot,
          line.here * (near ? power.kept : power.others),
          Math.hypot(way.x, way.y) * view.zoom,
          lift,
          s0,
          s1,
          (s, out) => trace(line, s, view, ring, out),
        );
      }
    },
  };
}

/** The point on screen at `s`, and the direction away from the middle, where the light goes. */
function trace({ a, b }: Line, s: number, view: View, ring: Ring, out: Float32Array) {
  const point = onScreen(view, between(a, b, s, ring));
  const way = along(a, b, s, ring);
  const length = Math.hypot(way.x, way.y) || 1;
  const cos = Math.cos(view.turn);
  const sin = Math.sin(view.turn);
  const right = way.y / length;
  const down = -way.x / length;
  out[0] = point.x;
  out[1] = point.y;
  out[2] = right * cos - down * sin;
  out[3] = right * sin + down * cos;
}
