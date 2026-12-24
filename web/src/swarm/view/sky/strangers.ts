// Strangers' devices that wait to help. They stand far out, and come in when somebody calls them.

import { onScreen, type View } from "./camera";
import { toPoint, type Place, type Ring } from "./curve";
import { Shape, type Painter } from "./painter";
import { ease, MINT, scaleOf, WHITE } from "./stars";

/** Seconds that a call takes to get out to them, and until the next one. */
const WAVE = 1.4;
const AGAIN = 3.2;
/** There can be thousands of them. At most this many have a star, and the words say how many there are. */
const MOST = 40;

/** The part of the page that belongs to the sky, in pixels. */
export interface Room {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function createStrangers(still: boolean) {
  /** `here` says how much of it can be seen, from 0 to 1. */
  let all: { at: Place; here: number }[] = [];
  let waiting = 0;
  let calls = false;
  let called = -Infinity;

  return {
    fit(ring: Ring, room: Room) {
      all = placesFor(ring, room).map((at, i) => ({ at, here: all[i]?.here ?? 0 }));
    },

    /** `count` of them wait. `isCalled` says that somebody needs them, and none has come yet. */
    wait(count: number, isCalled: boolean) {
      waiting = count;
      calls = isCalled && count > 0 && !still;
    },

    /** One of them sets off. Returns where it stood. */
    leave(): Place | undefined {
      const one = still ? undefined : [...all].reverse().find(({ here }) => here > 0.5);
      if (one) one.here = 0;
      return one && { ...one.at };
    },

    move(now: number, seconds: number) {
      if (calls && now > called + AGAIN) called = now;
      for (const [i, one] of all.entries()) one.here = ease(one.here, i < waiting ? 1 : 0, seconds, 1.6);
    },

    draw(painter: Painter, view: View, ring: Ring, now: number, power: number) {
      const wave = Math.min(1, (now - called) / WAVE);
      const reach = 1.5 * wave;
      if (wave < 1) {
        const [wide, high] = [ring.rx * reach, ring.ry * reach];
        painter.shape(Shape.circle, view.left, view.top, wide, high, 0, WHITE, power * 0.7 * (1 - wave), 0, 1.6, 1);
      }
      for (const [i, { at, here }] of all.entries()) {
        const { x, y } = onScreen(view, toPoint(at, ring));
        const blinks = still ? 1 : 0.78 + 0.22 * Math.sin(now * 1.7 + i * 2.4);
        // It flares up when the call gets there.
        const hears = wave < 1 ? Math.exp(-60 * (reach - at.reach) ** 2) : 0;
        const radius = (12 + 5 * ((i * 0.618) % 1)) * scaleOf(view, ring) * (1 + hears);
        const light = power * here * (blinks + hears);
        painter.shape(Shape.glow, x, y, radius * 3, radius * 3, 0, MINT, 0.13 * light);
        painter.shape(Shape.star, x, y, radius, radius, at.angle, MINT, 0.8 * light, i, 4, 4, -1, 0.3);
      }
    },
  };
}

/** One next to the other on an outer circle, wherever there is room. The first ones are opposite the text. */
function placesFor(ring: Ring, room: Room): Place[] {
  const wide = Math.min(1.33, (room.right - ring.x) / ring.rx);
  return Array.from({ length: MOST }, (_, i) => {
    const beside = Math.ceil(i / 2) * (i % 2 ? -0.155 : 0.155) + 0.06 * Math.sin(i * 2.4);
    return { angle: ring.opening + Math.PI + beside, reach: wide - 0.05 * ((i * 0.618) % 1) };
  }).filter((place) => {
    const { x, y } = toPoint(place, ring);
    return ring.x + x > room.left && ring.y + y > room.top && ring.y + y < room.bottom;
  });
}
