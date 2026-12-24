// The devices as stars: where each one stands, how it moves there, and what it looks like.

import { chain, type Catch, type Device, type Doubt } from "../../state";
import { timeLeft } from "../calls";
import { isJoining, isLens, isLost } from "../words";
import { onScreen, type View } from "./camera";
import { besideStar, inOpening, inside, nearest, onRing, outside, toPoint, type Place, type Point, type Ring } from "./curve";
import { Shape, type Painter } from "./painter";

export const MINT = [0.56, 0.97, 0.82];
export const WHITE = [0.88, 1, 0.96];
const GREY = [0.46, 0.66, 0.6];
export const RED = [1, 0.27, 0.19];
const ICE = [0.74, 0.92, 1];
const BLUE = [0.3, 0.78, 0.95];
export const GOLD = [1, 0.7, 0.42];
/** Seconds between two stars that are born together, and how long a birth takes. */
const APART = 0.13;
const BIRTH = 1.1;
const LIE_SHOWN = 2.6;

export interface Star {
  device: Device;
  /** `at` follows `to`. */
  at: Place;
  to: Place;
  /** The angle between a lens and the star it looks at. Several can look at the same one. */
  beside: number;
  born: number;
  /** From 0 to 1: how much of it is there, how red it is, and how it flares up when light arrives. */
  here: number;
  red: number;
  shine: number;
  size: number;
  /** It flies past others to its place. Until it is there, its name would cover theirs. */
  passes: boolean;
  /** How many of its rays are lit: one for every layer that has arrived. */
  lit: number;
  /** Makes its rays look like no others. */
  seed: number;
}

/** The middle of a star, the direction in which its label is, how far, and whether it can be seen. */
type Spot = readonly [x: number, y: number, right: number, down: number, clear: number, named: number];

/** A device ran the work of another one again. */
interface Check {
  of: string;
  since: number;
  right: boolean;
  power: number;
}

/** One step on the way from `now` to `to`. The last one really gets there, so that a sky at rest is at rest. */
export const ease = (now: number, to: number, seconds: number, rate: number) =>
  Math.abs(to - now) < 1e-5 ? to : now + (to - now) * (1 - Math.exp(-seconds * rate));

/** Elements of the page that stay on top of a star, by device. */
export const labels = new Map<string, HTMLElement>();
/** Where they were last put, or null for one that is hidden. */
const hung = new WeakMap<HTMLElement, Spot | null>();

/** One ray for every layer. */
const raysOf = ({ layers }: Device) => (layers ? layers[1] - layers[0] : 6);
/** A lens stands next to the star it looks at. As long as it has nothing to look with, it waits with the others. */
const looks = (device: Device) => isLens(device) && device.step === "ready";
/** A star has at least this many. Those without a layer are dim. */
const LEAST = 4;
/** A star is at its place when it is as close as this. */
const CLOSE = 0.1;
/** Seconds until a new star has a name. The others have to make room for it first. */
const SHY = 0.7;
/** From a graphics card to the fan around it. */
const FAN = 9;
/** Seconds between two knocks of Stellar at a star that hides its work. */
const KNOCK = 1.9;
/** Seconds between two rings that a star sends out while it waits for somebody. */
const OFFER = 2.8;

export function createStars(still: boolean) {
  const stars = new Map<string, Star>();
  const checks = new Map<string, Check>();
  /** The stars that have to show their work, by device. */
  let calls = new Map<string, Catch>();
  /** Two stars that got different numbers, and how bright the light between them is. */
  let rivals: Doubt["devices"] | null = null;
  let quarrel = 0;
  let lastBorn = 0;
  let lensSize = 1;
  /** How far the fans of graphics cards have turned. */
  let fan = 0;

  function placeOf(device: Device, all: readonly Device[], order: Device[], ring: Ring, beside: number): Place {
    const { opening } = ring;
    const old = stars.get(device.id)?.to;
    if (device.step === "caught") {
      const { angle, reach } = outside(all.filter((d) => d.step === "caught").indexOf(device), order.length, opening);
      return { angle: nearest(old?.angle ?? angle, angle), reach };
    }
    // One that left drifts away from its place while it goes out.
    if (device.step === "gone") return { angle: old?.angle ?? opening, reach: Math.max(old?.reach ?? 0, 1.2) };
    const index = order.indexOf(device);
    if (index >= 0) return onRing(device.id, index, order.length, opening);
    if (device.step === "waiting") return onRing(device.id, 0, 1, opening);
    if (looks(device)) {
      const looksAt = stars.get(device.checks[0])?.to.angle;
      if (looksAt === undefined) return old ?? inside(opening + Math.PI + beside, ring);
      return inside(nearest(old?.angle ?? looksAt, looksAt + beside), ring);
    }
    const waiting = all.filter((d) => !order.includes(d) && !looks(d) && !isLost(d));
    return inOpening(waiting.indexOf(device), waiting.length, ring);
  }

  /** How far a lens stands from the star it looks at. Several share the room there. */
  function besideOf(device: Device, lenses: readonly Device[], count: number): number {
    if (!looks(device)) return 0;
    const same = lenses.filter((d) => d.checks[0] === device.checks[0]);
    return besideStar(count) + (same.indexOf(device) - (same.length - 1) / 2) * Math.min(0.3, 0.6 / same.length);
  }

  return {
    get: (id: string) => stars.get(id),
    isCounting: () => calls.size > 0,

    /** `comesFrom` is asked where somebody else's new device was before. */
    place(
      devices: readonly Device[],
      called: readonly Catch[],
      ring: Ring,
      now: number,
      comesFrom: () => Place | undefined,
    ) {
      const before = calls;
      calls = new Map(called.map((call) => [call.device, call]));
      const order = chain(devices);
      const lenses = devices.filter((d) => looks(d) && !isLost(d));
      lensSize = Math.max(0.45, 1 - lenses.length * 0.045);
      // A lens stands next to a star, so the stars get their places first.
      for (const device of [...devices.filter((d) => !lenses.includes(d)), ...lenses]) {
        const beside = besideOf(device, lenses, order.length);
        const to = placeOf(device, devices, order, ring, beside);
        const star = stars.get(device.id);
        if (star) Object.assign(star, { device, to, beside });
        // The list still has devices that have left when their stars are long gone.
        else if (device.step !== "gone") {
          lastBorn = Math.max(now, lastBorn + APART);
          const born = still ? -BIRTH : lastBorn;
          const from = device.here ? undefined : comesFrom();
          const at = from ? { angle: nearest(to.angle, from.angle), reach: from.reach } : { ...to };
          const seed = parseInt(device.id.slice(0, 4), 16) % 97;
          const fresh = { here: 0, red: 0, shine: 1, size: 0.4, passes: false, lit: 0 };
          stars.set(device.id, { device, at, to, beside, born, seed, ...fresh });
        }
      }
      const all = [...stars.values()];
      const way = ({ at, to }: Star) => Math.abs(to.angle - at.angle);
      /** Of two that change sides, only the one with the longer way hides its name. */
      const passes = (star: Star) =>
        all.some((o) => (star.at.angle - o.at.angle) * (star.to.angle - o.to.angle) < 0 && way(star) >= way(o));
      for (const [id, star] of stars) {
        star.passes ||= passes(star);
        if (!devices.some((d) => d.id === id)) star.device = { ...star.device, step: "gone" };
        // It never answered. It flares up for the last time.
        if (before.has(id) && star.device.step === "gone") star.shine = 1;
      }
    },

    /** Two stars got different numbers. Null: it is settled. */
    doubt(devices: Doubt["devices"] | null) {
      if (devices && !rivals) quarrel = 0;
      rivals = devices;
    },

    flare(id: string) {
      const star = stars.get(id);
      if (star) star.shine = 1;
    },

    check(by: string, of: string, right: boolean, now: number) {
      const old = checks.get(by);
      // A lie stays in view, and a lens needs a moment before it turns to the next star.
      const held = old && now - old.since < (old.right ? 0.55 : LIE_SHOWN);
      if (held && right && (!old.right || old.of !== of)) return;
      checks.set(by, { of, right, since: now, power: old?.power ?? 0 });
    },

    /** `looked` is the one that the view is on. */
    move(now: number, seconds: number, work: number, looked: string | null) {
      if (!still) fan += seconds * (0.3 + work * 5);
      for (const [id, star] of stars) {
        if (now < star.born) continue;
        const { device } = star;
        const rays = raysOf(device);
        const lens = id === looked ? 1 : lensSize;
        const size = isLens(device) ? lens : device.job === "spare" ? 0.7 : 0.82 + Math.sqrt(rays) * 0.1;
        star.at.angle = ease(star.at.angle, star.to.angle, seconds, 3.4);
        star.at.reach = ease(star.at.reach, star.to.reach, seconds, 3.4);
        star.size = ease(star.size, isLost(device) ? 0.62 : size, seconds, 4);
        star.here = ease(star.here, device.step === "gone" ? 0 : 1, seconds, 3);
        const lit = calls.has(id) ? 0 : device.step === "ready" || isLost(device) ? rays : rays * device.loaded;
        star.lit = ease(star.lit, lit, seconds, 7);
        star.red = ease(star.red, device.step === "caught" ? 1 : 0, seconds, 9);
        star.shine = ease(star.shine, 0, seconds, 5);
        if (Math.abs(star.to.angle - star.at.angle) < CLOSE) star.passes = false;
        if (device.step === "gone" && star.here < 0.01) stars.delete(id);
      }
      quarrel = ease(quarrel, rivals ? 1 : 0, seconds, 3);
      for (const [by, check] of checks) {
        const lens = stars.get(by);
        const other = stars.get(check.of);
        if (!lens || !other) {
          checks.delete(by);
          continue;
        }
        if (looks(lens.device)) lens.to.angle = nearest(lens.to.angle, other.at.angle + lens.beside);
        check.power = ease(check.power, now - check.since < (check.right ? 0.5 : LIE_SHOWN) ? 1 : 0, seconds, 6);
      }
    },

    /** With `calm` at 1 the lenses in the middle are gone, but not the one that matters right now. */
    draw(
      painter: Painter,
      view: View,
      ring: Ring,
      now: number,
      work: number,
      calm: number,
      looked: string | null,
      me: string | null,
    ) {
      const scale = scaleOf(view, ring);
      const visible = Math.max(0, Math.min(1, 1 - (view.zoom - 6) / 8));
      const shown = (id: string, { device }: Star) =>
        visible * (isLens(device) && id !== looked && checks.get(id)?.right !== false ? 1 - calm : 1);
      if (visible)
        for (const [by, check] of checks) {
          const from = stars.get(by);
          const to = stars.get(check.of);
          if (!from || !to) continue;
          const [a, b] = [from, to].map((star) => onScreen(view, toPoint(star.at, ring)));
          const { right, power } = check;
          // It turns red when it finds a lie.
          drawBeam(painter, a, b, (right ? 16 : 30) * scale, right ? BLUE : RED, (right ? 0.42 : 0.7) * power * shown(by, from));
        }
      const [ran, checked] = (rivals ?? []).map((id) => stars.get(id)).map((s) => s && onScreen(view, toPoint(s.at, ring)));
      if (ran && checked) drawQuarrel(painter, ran, checked, scale, visible * quarrel, still ? 0 : now);
      for (const [id, star] of stars) {
        const p = onScreen(view, toPoint(star.at, ring));
        const radius = radiusOf(star, scale);
        const isBorn = now >= star.born;
        const isNamed = !star.passes && now > star.born + SHY && shown(id, star) > 0.5;
        const call = calls.get(id);
        const hasFan = star.device.hasCard && !isLost(star.device);
        const clear = call ? TIMER * scale + 8 : isJoining(star.device) ? around(radius) : hasFan ? radius + 2 * FAN : radius;
        hang(labels.get(id), isBorn ? spotOf(p, star, ring.opening, clear, isNamed) : null);
        if (!visible || !isBorn) continue;
        const power = star.here * shown(id, star);
        const age = (now - star.born) / BIRTH;
        if (age < 1) {
          const wide = radius * (0.4 + 3 * (1 - Math.pow(1 - age, 3)));
          painter.shape(Shape.circle, p.x, p.y, wide, wide, 0, WHITE, shown(id, star) * (1 - age) * 0.6, 0, 1.4, 1);
        }
        if (isLens(star.device))
          painter.shape(Shape.lens, p.x, p.y, radius, radius, now * 0.25, ICE, power * (1 + star.shine * 0.6));
        else drawStar(painter, star, p, radius, power, now, work, id === me);
        if (id === me && !isLost(star.device))
          painter.shape(Shape.circle, p.x, p.y, radius + 3, radius + 3, 0, WHITE, power * 0.42, 0, 1.1, 1);
        if (isJoining(star.device)) drawProgress(painter, star.device, p, around(radius), power, now);
        else if (hasFan)
          painter.shape(Shape.circle, p.x, p.y, radius + FAN, radius + FAN, fan, MINT, power * 0.6, 0, 6, 1, 36, 0.3);
        if (call) drawCall(painter, call, onScreen(view, { x: 0, y: 0 }), p, scale, power, still ? 0 : now);
        if (star.device.step === "waiting" && !still) drawOffer(painter, p, radius, power, (now % OFFER) / OFFER);
      }
    },
  };
}

/** How large a star is drawn. A small ring has smaller ones, and from close up they do not grow for ever. */
export const scaleOf = ({ zoom }: View, { ry }: Ring) =>
  Math.max(0.62, Math.min(1.12, ry / 270)) * Math.min(zoom, 2.7);

export const radiusOf = ({ device, size }: Star, scale: number) => (isLens(device) ? 25 : 34) * size * scale;

/** The circle around a star that shows how far it is. */
const around = (radius: number) => radius + Math.min(14, radius * 0.4);

function drawProgress(painter: Painter, { step, loaded }: Device, { x, y }: Point, radius: number, power: number, now: number) {
  if (step === "downloading") painter.shape(Shape.circle, x, y, radius, radius, 0, MINT, power, 0, 2, loaded);
  else if (step === "stalled") painter.shape(Shape.circle, x, y, radius, radius, 0, GOLD, power * 0.7, 0, 2, loaded, 24, 0.5);
  else painter.shape(Shape.circle, x, y, radius, radius, now * 0.8, MINT, power * 0.8, 0, 1.6, 1, 24, 0.5);
}

/** A star that waits for somebody sends a ring out again and again. */
function drawOffer(painter: Painter, { x, y }: Point, radius: number, power: number, time: number) {
  const wide = radius * (1 + 3 * (1 - Math.pow(1 - time, 2)));
  painter.shape(Shape.circle, x, y, wide, wide, 0, WHITE, power * 0.5 * (1 - time), 0, 1.2, 1);
}

/** The circle around a star that has to show its work. It gets shorter with the time that is left. */
const TIMER = 32;

/** Stellar looks at a star that hides its work, and knocks again and again. */
function drawCall(painter: Painter, call: Catch, pole: Point, star: Point, scale: number, power: number, now: number) {
  const time = timeLeft(call);
  const left = time ? time.left / time.all : 1;
  const radius = TIMER * scale;
  const tint = RED.map((n, i) => n + (GOLD[i] - n) * left);
  drawBeam(painter, pole, star, 34 * scale, GOLD, power * 0.36);
  painter.shape(Shape.circle, star.x, star.y, radius, radius, 0, tint, power * 0.24, 0, 1, 1);
  painter.shape(Shape.circle, star.x, star.y, radius, radius, 0, tint, power, 0, 3, left);
  if (left && now) drawKnock(painter, pole, star, radius, power, (now % KNOCK) / KNOCK);
}

/** A light goes out to the star. Nobody opens, and all that is left is a ring. */
function drawKnock(painter: Painter, pole: Point, star: Point, radius: number, power: number, time: number) {
  const at = (s: number) => ({ x: pole.x + (star.x - pole.x) * s, y: pole.y + (star.y - pole.y) * s });
  const s = time * 2.4;
  if (s < 1) return drawBeam(painter, at(Math.max(0, s - 0.16)), at(s), radius * 0.7, GOLD, power);
  const echo = (s - 1) / 1.4;
  const wide = radius * (1 + echo * 1.1);
  painter.shape(Shape.circle, star.x, star.y, wide, wide, 0, GOLD, power * 0.6 * (1 - echo), 0, 1.4, 1);
}

/** Two stars that say different things. Where their lights meet goes to and fro, until one of them is wrong. */
function drawQuarrel(painter: Painter, ran: Point, checked: Point, scale: number, power: number, now: number) {
  const s = 0.5 + 0.3 * Math.sin(now * 2.3) * Math.cos(now * 0.9);
  const spot = { x: ran.x + (checked.x - ran.x) * s, y: ran.y + (checked.y - ran.y) * s };
  const flicker = 0.8 + 0.2 * Math.sin(now * 31) * Math.sin(now * 19);
  drawBeam(painter, ran, spot, 30 * scale, MINT, 0.6 * power);
  drawBeam(painter, checked, spot, 30 * scale, BLUE, 0.7 * power);
  painter.shape(Shape.glow, spot.x, spot.y, 70 * scale, 70 * scale, 0, WHITE, 0.4 * power * flicker);
  painter.shape(Shape.star, spot.x, spot.y, 20 * scale, 20 * scale, now * 1.3, WHITE, power * flicker, 5, 9, 9, -1);
}

/** The light by which somebody looks at a star. */
function drawBeam(painter: Painter, from: Point, to: Point, wide: number, tint: readonly number[], power: number) {
  const x = to.x - from.x;
  const y = to.y - from.y;
  const long = Math.hypot(x, y) / 2;
  painter.shape(Shape.beam, (from.x + to.x) / 2, (from.y + to.y) / 2, long, wide, Math.atan2(y, x), tint, power);
}

function drawStar(
  painter: Painter,
  star: Star,
  { x, y }: Point,
  radius: number,
  power: number,
  now: number,
  work: number,
  mine: boolean,
) {
  const { device, red, shine, lit, at, seed } = star;
  const waits = device.job === "spare";
  const rays = raysOf(device);
  const works = work > 0.12 && !waits && !isLost(device);
  const busy = works ? (now * 2.6 * rays + rays * at.angle) % rays : -1;
  const base = waits ? GREY : mine ? WHITE : MINT;
  const tint = base.map((n, i) => n + (RED[i] - n) * red);
  painter.shape(Shape.glow, x, y, radius * 3, radius * 3, 0, tint, power * (0.13 + shine * 0.3) * (waits ? 0.5 : 1));
  painter.shape(
    Shape.star,
    x,
    y,
    radius,
    radius,
    at.angle * 0.35,
    tint,
    power * (waits ? 0.62 : 0.95 + shine * 0.3),
    rays * 3 + seed,
    Math.max(rays, LEAST),
    lit,
    busy,
    rays < LEAST ? 0.3 : 0,
  );
}

/**
 * Where a label goes, `clear` of its star by some pixels. The words stand on the inner side of the ring,
 * where the sky is dark. Those of a lens or a lost star stand above or below it, away from the words in
 * the middle and from the star that takes the lost one's place.
 */
function spotOf({ x, y }: Point, { device, to }: Star, opening: number, clear: number, isNamed: boolean): Spot {
  // One that waits in the opening has its name below it, or above it if the opening is at the bottom.
  const angle = device.job === "run" ? to.angle : (opening === Math.PI ? -1 : 1) * (Math.PI / 2);
  const isApart = isLost(device) || looks(device);
  const [right, down] = isApart ? [0, Math.sin(to.angle) < 0.1 ? -1 : 1] : [-Math.cos(angle), -Math.sin(angle)];
  return [x, y, right, down, clear, isNamed ? 1 : 0];
}

/** Keeps a label at its star. As long as the star rests, nothing is written, so the page can rest too. */
function hang(label: HTMLElement | undefined, spot: Spot | null) {
  const old = label && hung.get(label);
  if (!label || old === spot || (old && spot?.every((n, i) => Math.abs(n - old[i]) < 0.02))) return;
  hung.set(label, spot);
  if (!spot) return void (label.style.cssText = "visibility:hidden");
  const [x, y, right, down, clear, named] = spot;
  label.style.cssText =
    `transform:translate(${x.toFixed(1)}px,${y.toFixed(1)}px);--ix:${right.toFixed(2)};--iy:${down.toFixed(2)};` +
    `--r:${clear.toFixed(0)}px;--named:${named}`;
}
