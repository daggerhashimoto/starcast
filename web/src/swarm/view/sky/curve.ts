// Where the stars stand, and the line that light follows from one to the next.
//
// The devices that run the model stand on an open ring around Stellar. The opening faces the text: a
// question goes in on one side and the word comes out on the other. Places are kept as an angle and a
// reach (1 is on the ring), so a line between two stars bends around the middle like an orbit.

export interface Point {
  x: number;
  y: number;
}
export interface Place {
  angle: number;
  reach: number;
}
export interface Ring {
  /** The middle, in pixels of the page. */
  x: number;
  y: number;
  /** Half the width and half the height. */
  rx: number;
  ry: number;
  /** How far the light reaches outwards from the ring. */
  light: number;
  /** The direction of the text. */
  opening: number;
}

const TURN = Math.PI * 2;
const GAP = TURN * 0.21;
/** A ring that is less wide than this, from its middle, has little room for names. In pixels. */
const SMALL = 200;

/** Fits the ring, and the light around it, into a part of the page. */
export function fitRing(left: number, top: number, width: number, height: number, down: boolean): Ring {
  // The light only goes outwards where the ring is closed, so the open side needs less room.
  const light = Math.min(width, height) * 0.15;
  const ry = (height - light * (down ? 1.5 : 2)) / 2.06;
  const rx = Math.min((width - light * (down ? 2 : 1.35)) / 2.06, ry * 1.12);
  return {
    x: left + width / 2 - (down ? 0 : light * 0.33),
    y: top + height / 2 + (down ? light * 0.25 : 0),
    rx,
    ry,
    light,
    opening: down ? TURN / 4 : TURN / 2,
  };
}

/** The length of the part of the ring that has stars on it, in pixels. */
export const lengthOf = ({ rx, ry }: Ring) => ((rx + ry) / 2) * (TURN - GAP);

/** A number from 0 to 1 that is always the same for the same device. */
export function chance(id: string, salt: number): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  h ^= h >>> 15;
  return ((Math.imul(h, 2246822519) >>> 0) % 4096) / 4096;
}

/** From one star to the next. A few keep together, opposite the opening. From six on, they fill the whole ring. */
const stepOf = (count: number) => (Math.min(1, 0.3 + 0.125 * count) * (TURN - GAP)) / Math.max(1, count - 1);

/** The place of a running device: `index` of `count`, clockwise from one side of the opening. */
export function onRing(id: string, index: number, count: number, opening: number): Place {
  const shift = ((chance(id, 1) - 0.5) * 0.18 * (TURN - GAP)) / Math.max(count, 5);
  return {
    angle: opening + TURN / 2 + (index - (count - 1) / 2) * stepOf(count) + shift,
    reach: 0.9 + chance(id, 2) * 0.17,
  };
}

/** Devices that wait stand in the opening, a little further in, away from the text. */
export function inOpening(index: number, count: number, { opening, rx }: Ring): Place {
  // If there are only two, there is more room for their names. Side by side in a small ring, they find it
  // closer to the middle.
  const isTight = count === 2 && rx < SMALL && opening < TURN / 2;
  return { angle: opening + (index - (count - 1) / 2) * (count === 2 ? 0.6 : 0.42), reach: isTight ? 0.65 : 0.88 };
}

/** Who only checks walks an inner circle. */
export const inside = (angle: number, { rx }: Ring): Place => ({ angle, reach: rx < SMALL ? 0.28 : 0.5 });

/** It stops between the star it looks at and the next one, because the star's name stands right below the star. */
export const besideStar = (count: number) => Math.min(0.7, stepOf(count) / 2);

/**
 * Who was caught waits outside of the ring, on the far side from the opening. The page has room there.
 * If one of the `count` stars on the ring stands in that direction, it goes next to it.
 */
export function outside(index: number, count: number, opening: number): Place {
  const beside = count % 2 ? 0.36 : 0;
  const further = Math.ceil(index / 2) * (index % 2 ? -0.72 : 0.72);
  return { angle: opening + TURN / 2 + beside + further, reach: 1.2 };
}

/** The angle that points the same way as `to`, on the shorter way around from `from`. */
export const nearest = (from: number, to: number) =>
  from + Math.atan2(Math.sin(to - from), Math.cos(to - from));

export function toPoint({ angle, reach }: Place, { rx, ry }: Ring): Point {
  return { x: Math.cos(angle) * reach * rx, y: Math.sin(angle) * reach * ry };
}

/** The point at `s`, from 0 to 1, on the line between two places. */
export function between(a: Place, b: Place, s: number, ring: Ring): Point {
  const ease = s * s * (3 - 2 * s);
  return toPoint(
    { angle: a.angle + (b.angle - a.angle) * s, reach: a.reach + (b.reach - a.reach) * ease },
    ring,
  );
}

/** The direction of the line at `s`, as the distance it covers from 0 to 1. */
export function along(a: Place, b: Place, s: number, ring: Ring): Point {
  const from = between(a, b, s - 0.002, ring);
  const to = between(a, b, s + 0.002, ring);
  return { x: (to.x - from.x) / 0.004, y: (to.y - from.y) / 0.004 };
}
