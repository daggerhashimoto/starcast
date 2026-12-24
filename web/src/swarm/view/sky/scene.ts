// The whole picture. The page tells it what is true (`sync`), what just happened (`flash`) and where to
// look (`look`), and it keeps drawing on its own, without React.

import { chain, newest as newestText, type Catch, type Device, type Flash, type State, type Units } from "../../state";
import { inSight, isCalled, timeToObject } from "../calls";
import { claimInSight, onTheWall } from "../dares";
import { isCalling, isJoining, isLens } from "../words";
import { flight, onScreen, type View } from "./camera";
import { along, between, nearest, toPoint, type Point, type Ring } from "./curve";
import { FALL, createFalls, type Place } from "./falls";
import { dice } from "./flow";
import { createLines, type Line, type Link } from "./lines";
import { NEAR, Shape, type CloseUp, type Painter } from "./painter";
import { createStars, ease, GOLD, radiusOf, RED, scaleOf, type Star } from "./stars";
import { createStrangers, type Room } from "./strangers";

const WHITE = [0.88, 1, 0.96];
const MINT = [0.56, 0.97, 0.82];
/** How wide one number is in the close-up, in pixels. */
export const COLUMN = 58;
/** A shorter row than this has its place on a line of this many. Otherwise its ground would look bent. */
const LONG = 1000;
/** Light that is further behind than this many seconds catches up. */
const LATEST = 1.2;
/** Money goes out from Stellar like a ring on water. Not for every word, or it would never be calm. */
const WAVE = 1.1;
const PAUSE = 2;
/** Without motion, a new picture has at least this many seconds. */
const CALM = 0.2;
/** The circle that shows how long people can object to a claim, in pixels. The words in it fit just so. */
const CLOCK = 68;
const SMALL_CLOCK = 62;
/** How many lights bring a prize, and the seconds between two of them. */
const COINS = 14;
const APART = 0.07;
/** Around the QR code, the ring is at least this large. In pixels, from its middle. */
const AROUND = 174;

export type Target =
  /** `calm` leaves the middle to words, and `wide` leaves it to the QR code. */
  | { view: "sky"; calm?: boolean; wide?: boolean }
  /** `words` leaves room for them below the star. */
  | { view: "star"; id: string; words?: boolean }
  | { view: "number"; found: Catch };

export type Scene = ReturnType<typeof createScene>;

/** The sky that is on screen now, if this browser can draw one. */
export const sky = { scene: null as Scene | null };

/** How far from the top a star stands when there are words below it. The styles know this too. */
const starTop = (height: number) => (height < 520 ? 84 : Math.max(120, Math.min(height * 0.31, height - 600)));

/** Where the text begins in this picture. Many words need it at once, and it is slow to ask the page. */
const corners = new Map<Element, DOMRect>();
function cornerOf(text: Element): DOMRect {
  const corner = corners.get(text) ?? text.getBoundingClientRect();
  corners.set(text, corner);
  return corner;
}

/** Long words come in pieces. With the last of them, all of the word can move to the next line. */
const canMove = (piece: Element) => !piece.nextElementSibling?.nextElementSibling?.nextElementSibling;

/**
 * Follows the middle of a word. It has its place in the text, but the text moves on. Null as soon as the word
 * is gone: it can be taken back, or somebody opens something else.
 */
function placeOf(word: Element): () => Place | null {
  const text = word.closest(".sw-answer");
  let at: Place | null = null;
  return () => {
    if (!text || !word.isConnected) return null;
    const corner = cornerOf(text);
    if (!at || canMove(word)) {
      const { left, top, width, height } = word.getBoundingClientRect();
      at = { x: left - corner.left + width / 2, y: top - corner.top + height / 2, width };
    }
    return { x: corner.left + at.x, y: corner.top + at.y, width: at.width };
  };
}

const smooth = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/**
 * Far stars, on a long exposure. They circle around Stellar, the one thing in this sky that stays. The
 * contract there holds the prizes, so these are golden and stay close: the more money, the longer the trail.
 */
function farStars(prizes: readonly Units[]): Float32Array {
  const chance = dice(7);
  const count = 460;
  const data = new Float32Array((count + prizes.length) * 6);
  prizes.forEach((prize, i) => {
    const length = Math.min(2, 0.5 + 0.28 * Math.log2(1 + prize / 1e7));
    data.set([0.36 + 0.02 * (i % 5), 2.4 * i, length, 0.9, 0.8, IS_GOLD], (count + i) * 6);
  });
  for (let i = 0; i < count; i++) {
    const bright = Math.pow(chance(), 5);
    const reach = 0.13 + Math.sqrt(chance()) * 3.1;
    data.set(
      [reach, chance() * Math.PI * 2, 0.2, 0.16 + bright * 0.5, 0.07 + bright * 0.42, chance()],
      i * 6,
    );
  }
  return data;
}

/** In the place of a tint. See `trailFragment`. */
const IS_GOLD = 2;

export function createScene(painter: Painter, still: boolean) {
  const stars = createStars(still);
  const strangers = createStrangers(still);
  const lines = createLines();
  const falls = createFalls();
  /** For every word on its way: when its light may leave the star that it reached. */
  const clock = new Map<number, number>();
  let state: State | null = null;
  let ring: Ring = { x: 0, y: 0, rx: 1, ry: 1, light: 1, opening: Math.PI };
  let size = { width: 0, height: 0 };
  let view: View = { x: 0, y: 0, left: 0, top: 0, zoom: 1, turn: 0 };
  let target: Target = { view: "sky" };
  let trip: { from: View; start: number; seconds: number } | null = null;
  let close: (CloseUp & { on: Line; s: number; end: number }) | null = null;
  let work = 0;
  let calm = 0;
  /** How bright Stellar's star is. It goes out while the view is on another one. */
  let pole = 0;
  let turned = 0;
  let last = 0;
  let frame = 0;
  let changed = true;
  /** The newest word on the page. */
  let newest: Element | null = null;
  /** The ring that goes out from Stellar: golden when everybody is paid, red when a claim was wrong. */
  let wave = { start: -Infinity, tint: GOLD };
  /** When light last went anywhere. */
  let lit = -Infinity;
  /** The prizes that circle around Stellar. */
  let shown: readonly Units[] = [];

  painter.setTrails(farStars(shown));

  const seconds = () => performance.now() / 1000;
  const starOnScreen = (id: string): Point => {
    const star = stars.get(id);
    return star ? onScreen(view, toPoint(star.at, ring)) : { x: view.left, y: view.top };
  };

  function placeStars() {
    if (!state) return;
    const devices = inSight(state);
    const { open, lobby, doubt, catches } = state;
    stars.doubt(doubt?.devices ?? null);
    strangers.wait(lobby?.devices ?? 0, isCalling(state));
    stars.place(devices, catches.filter(isCalled), ring, seconds(), () => (open ? strangers.leave() : undefined));
    lines.follow(linksOf(chain(devices), state), stars.get);
  }

  function linksOf(order: Device[], { invited, model }: State): Link[] {
    if (invited && order.length === 1) return linksThrough(order[0], model?.layers ?? 0);
    return order.slice(1).map((device, i) => {
      const [a, b] = [stars.get(order[i].id)!, stars.get(device.id)!];
      return { from: order[i].id, to: device.id, a: a.at, b: b.at, start: Math.max(a.born, b.born) + 0.2 };
    });
  }

  /** A page that came to help knows nobody else. Rows come to its star from one side and leave on the other. */
  function linksThrough({ id, layers, step }: Device, all: number): Link[] {
    if (step !== "ready") return [];
    const { at, to } = stars.get(id)!;
    const beside = (turn: number) => ({ angle: to.angle + turn, reach: to.reach });
    const start = seconds();
    return [
      ...(layers![0] > 0 ? [{ from: "", to: id, a: beside(-1), b: at, start }] : []),
      ...(layers![1] < all ? [{ from: id, to: "", a: at, b: beside(1), start }] : []),
    ];
  }

  /** Nobody tells such a page about light. But whenever its device has worked on a word, some has passed. */
  function passThrough(id: string) {
    lit = seconds();
    stars.flare(id);
    if (still || document.hidden) return;
    const seed = Math.floor(lit * 1000);
    lines.send("", lines.send(id, lit, seed) ?? lit, seed);
  }

  function skyView(zoom = 1): View {
    return { x: 0, y: 0, left: ring.x, top: ring.y, zoom, turn: 0 };
  }

  function viewOf(wanted: Target): View {
    if (wanted.view === "star") {
      const star = stars.get(wanted.id);
      if (!star) return view;
      const top = wanted.words && ring.opening === Math.PI ? starTop(size.height) : ring.y;
      const zoom = wanted.words ? Math.min(2.5, closest(star, top)) : 2.5;
      // It stands upright: its light goes up, and the dark below it has room for words.
      return { ...toPoint(star.at, ring), left: ring.x, top, zoom, turn: -Math.PI / 2 - star.at.angle };
    }
    if (wanted.view === "number") return closeView() ?? skyView();
    return skyView(wanted.wide ? Math.max(1, AROUND / Math.min(ring.rx, ring.ry)) : 1);
  }

  /** A star must not reach the words below it. The one that a lens looks at has to fit above it. */
  function closest(star: Star, top: number): number {
    if (isLens(star.device)) return (top - 84) / (ring.ry * (1 - star.to.reach));
    return (ring.opening === Math.PI ? 88 : 54) / radiusOf(star, scaleOf(skyView(), ring));
  }

  function closeView(): View | null {
    if (!close) return null;
    const { a, b } = close.on;
    const way = along(a, b, close.s, ring);
    return {
      ...between(a, b, close.s, ring),
      left: ring.x,
      top: size.height * 0.63,
      zoom: (COLUMN * close.columns) / Math.hypot(way.x, way.y),
      turn: -Math.atan2(way.y, way.x),
    };
  }

  /** The view stays on what it looks at, also when a star gets its slice and moves to its place. */
  function follow(now: number) {
    const t = trip ? Math.min(1, Math.max(0, (now - trip.start) / trip.seconds)) : 1;
    const goal = viewOf(target);
    goal.turn = nearest(view.turn, goal.turn);
    view = trip ? flight(trip.from, goal, smooth(t)) : goal;
    if (t === 1) trip = null;
  }

  /** How high the light reaches. In the close-up the columns get most of the page. */
  function liftAt(zoom: number): number {
    const deep = Math.max(0, Math.min(1, Math.log(zoom) / Math.log(80)));
    return ring.light + (Math.min(size.height * 0.36, 330) - ring.light) * deep;
  }

  /** Builds the row with the wrong number, so that there is something to dive into. */
  function openCloseUp(found: Catch) {
    if (close) lines.close(close.on);
    const angle = stars.get(found.device)?.to.angle ?? ring.opening + Math.PI;
    const [a, b] = [0, 0.8].map((turn) => ({ angle: angle + turn, reach: 1 }));
    const on = lines.open({ from: found.device, to: "", a, b, start: 0 });
    if (!on) return;
    on.grown = 1;
    on.broken = "a";
    const count = Math.min(found.near.length, NEAR);
    const near = Array.from({ length: count }, (_, i) =>
      Math.abs(found.nearFrom + i === found.index ? found.said : found.near[i]),
    );
    const largest = Math.log(2 + Math.max(...near));
    const heights = new Float32Array(NEAR);
    near.forEach((n, i) => (heights[i] = 0.1 + 0.74 * Math.pow(Math.log(1 + n) / largest, 2)));
    const columns = Math.max(LONG, found.row);
    const s = (found.index + 0.5) / columns;
    lines.mark(on, s);
    close = {
      line: on.slot,
      columns,
      bad: found.index,
      from: found.nearFrom,
      heights,
      count,
      on,
      s,
      end: found.row / columns,
    };
  }

  function draw(ms: number) {
    const now = ms / 1000;
    // Without motion everything gets to its end at once, as if a lot of time had passed.
    const passed = still ? 9 : Math.min(0.05, Math.max(0, now - last));
    last = now;
    const looked = target.view === "star" ? target.id : null;
    stars.move(now, passed, work, looked);
    strangers.move(now, passed);
    follow(now);
    if (close && !trip && target.view !== "number") {
      lines.close(close.on);
      close = null;
    }

    // Somebody else's question is not in `turns`, but its light passes here too.
    const works = (state && newestText(state)?.step === "writing") || now - lit < 0.5;
    work = ease(work, works ? 1 : 0, passed, works ? 4 : 1.2);
    calm = ease(calm, target.view === "star" || (target.view === "sky" && target.calm) ? 1 : 0, passed, 6);
    pole = ease(pole, target.view === "star" ? 0 : state?.stellar === "connected" ? 1 : 0.22, passed, 5);
    if (!still) turned += passed * (0.006 + work * 0.012);
    lines.move(now, passed, 0.17 + 0.05 * Math.sin(now * 0.7) + work * 0.22, close?.on ?? null);

    const lift = liftAt(view.zoom);
    const near = Math.min(1, Math.log(Math.max(1, view.zoom)) / 2.4);
    const middle = onScreen(view, { x: 0, y: 0 });
    painter.begin(size.width, size.height, Math.min(devicePixelRatio || 1, 2));
    painter.shape(
      Shape.glow,
      ring.x,
      ring.y,
      ring.rx * 2.1,
      ring.ry * 2.1,
      0,
      [0.1, 0.42, 0.33],
      (0.09 + work * 0.07) * (1 - near * 0.6),
    );
    lines.draw(painter, view, ring, lift, close, {
      kept: Math.min(1, near * 2),
      others: close ? Math.max(0, 1 - near * 1.4) : 1,
    });
    const arms = ring.ry * 0.17 * Math.min(view.zoom, 2);
    painter.shape(
      Shape.pole,
      middle.x,
      middle.y,
      arms,
      arms,
      0,
      WHITE,
      Math.max(0, 1 - near * 2.6) * pole * (0.92 + 0.08 * Math.sin(now * 0.9)),
    );
    const out = (now - wave.start) / WAVE;
    if (out < 1 && !still) {
      const wide = Math.min(ring.rx, ring.ry) * view.zoom * (1 - Math.pow(1 - out, 2));
      painter.shape(Shape.circle, middle.x, middle.y, wide, wide, 0, wave.tint, (1 - out) * 0.36 * (1 - near), 0, 1.5, 1);
    }
    if (near + calm < 1) {
      strangers.draw(painter, view, ring, now, 1 - near - calm);
      drawClaim(middle, 1 - near - calm);
    }
    stars.draw(painter, view, ring, now, work, calm, looked, state?.me ?? null);
    corners.clear();
    falls.draw(painter, now);
    painter.end(
      now,
      lift,
      {
        ...middle,
        reach: ring.ry * Math.pow(view.zoom, 0.7),
        spin: turned + view.turn,
        power: 1 - near,
        // The prizes would shine through words in the middle.
        gold: (1 - near) * (1 - 0.8 * calm),
      },
      close,
    );
    for (const [word, at] of clock) if (now - at > 3) clock.delete(word);
  }

  const isSmall = () => ring.ry < 200;

  /** They make room for the clock of a claim and, in a small ring, for the name of a new device. */
  function showPrizes() {
    const isFull = state && (claimInSight(state) || (isSmall() && state.devices.some(isJoining)));
    const prizes = !state || isFull ? [] : onTheWall(state).map(({ prize }) => prize);
    if (String(prizes) === String(shown)) return;
    painter.setTrails(farStars(prizes));
    shown = prizes;
  }

  /** Until this circle around Stellar has run empty, everybody can object. Then the prize is paid. */
  function drawClaim({ x, y }: Point, power: number) {
    const claim = state && claimInSight(state);
    const time = claim && timeToObject(claim);
    if (!time) return;
    const radius = Math.min(isSmall() ? SMALL_CLOCK : CLOCK, ring.ry * 0.62) * view.zoom;
    const tint = claim.objection?.step === "asking" ? RED : GOLD;
    painter.shape(Shape.circle, x, y, radius, radius, 0, tint, power * 0.2, 0, 1, 1);
    painter.shape(Shape.circle, x, y, radius, radius, 0, tint, power * 0.9, 0, 2.6, time.left / time.all);
  }

  /** The end of a claim is one for everybody to see. If it is won here, the prize comes flying. */
  function endClaims(next: State) {
    for (const { id, step, mine } of next.claims) {
      if (!state?.claims.some((claim) => claim.id === id && claim.step !== step)) continue;
      const now = seconds();
      if (step === "wrong") wave = { start: now, tint: RED };
      if (step !== "won" || !mine || !next.me || still || document.hidden) continue;
      const from = () => onScreen(view, { x: 0, y: 0 });
      const to = () => ({ ...starOnScreen(next.me!), width: 40 });
      for (let i = 0; i < COINS; i++) falls.add({ from, to, start: now + i * APART, tint: GOLD, power: 1, glows: true });
      stars.flare(next.me);
    }
  }

  function loop(ms: number) {
    // Without motion there is a new picture only when there is something new to see, or every second while
    // the time of a star or of a claim runs out.
    const passed = ms / 1000 - last;
    const isCounting = stars.isCounting() || (state !== null && claimInSight(state) !== undefined);
    if (!still || (changed && passed > CALM) || (isCounting && passed > 1)) {
      changed = false;
      draw(ms);
    }
    frame = requestAnimationFrame(loop);
  }

  return {
    sync(next: State) {
      const parts = ["devices", "me", "doubt", "catches", "lobby", "open"] as const;
      const moved = parts.some((part) => state?.[part] !== next[part]);
      const [mine, before] = [next, state].map((s) => s?.devices.find((d) => d.id === next.me));
      endClaims(next);
      state = next;
      showPrizes();
      if (moved) placeStars();
      if (next.invited && mine && before && mine.words > before.words) passThrough(mine.id);
      changed = true;
    },

    flash(flash: Flash) {
      const now = seconds();
      if (flash.type === "check") stars.check(flash.by, flash.of, flash.right, now);
      if (flash.type === "paid" && now > wave.start + PAUSE) wave = { start: now, tint: GOLD };
      if (flash.type !== "light" || still || document.hidden) return;
      const { word, from, to, row } = flash;
      lit = now;
      if (to) stars.flare(to);
      const due = clock.get(word) ?? 0;
      const start = due - now > LATEST ? now : Math.max(now, due);
      if (from && to) {
        const arrives = lines.send(to, start, word * 31, row);
        if (!arrives) return;
        clock.set(word, arrives);
      } else if (to) {
        const last = newest;
        if (last) falls.add({ from: placeOf(last), to: () => starOnScreen(to), start, tint: MINT, power: 0.35 });
        clock.set(word, start + FALL * 0.4);
      }
    },

    /** A word falls out of the last star onto its place on the page. Returns in how many ms it lands. */
    fall(word: number, element: Element, isGold: boolean): number {
      const from = state && chain(state.devices).at(-1)?.id;
      if (still || document.hidden || !from) return 0;
      const now = seconds();
      const start = Math.min(now + 0.9, Math.max(now, clock.get(word) ?? 0));
      newest = element;
      const tint = isGold ? GOLD : WHITE;
      falls.add({ from: () => starOnScreen(from), to: placeOf(element), start, tint, power: 1, glows: true });
      return (start - now + FALL) * 1000;
    },

    /** `room` is where strangers' stars can be. */
    resize(width: number, height: number, next: Ring, room: Room) {
      size = { width, height };
      ring = next;
      strangers.fit(ring, room);
      showPrizes();
      placeStars();
      view = viewOf(target);
      trip = null;
      changed = true;
    },

    look(wanted: Target, duration: number) {
      if (wanted.view === "number") openCloseUp(wanted.found);
      target = wanted;
      trip = still || !duration ? null : { from: view, start: seconds(), seconds: duration };
      changed = true;
    },

    /** Where a star stands when the whole sky is in view. Without a device: Stellar. */
    where(id: string | null): Point {
      const star = id ? stars.get(id) : undefined;
      return onScreen(skyView(), star ? toPoint(star.to, ring) : { x: 0, y: 0 });
    },

    /** The foot of the wrong number's column in the close-up, and how tall it is. */
    column(): { x: number; y: number; height: number } | null {
      const at = closeView();
      if (!at || !close) return null;
      return { x: at.left, y: at.top, height: close.heights[close.bad - close.from] * liftAt(at.zoom) };
    },

    start() {
      frame = requestAnimationFrame(loop);
    },
    stop() {
      cancelAnimationFrame(frame);
    },
  };
}
