import { animate, Gauge, recall, remember } from "./gauge";
import { LOW, type Part } from "./reading";
import { Sparks } from "./sparks";
import { Track } from "./track";

// The same ribbon seen edge on. It lies flat under the header and turns up at the full end, as the
// picture does. `s` runs from 0 where the bend starts to 1 at the edge of the screen.
export const lift = (s: number) => s ** 4;
/** Room above and below the line for its light. */
const ABOVE = 26;
const BELOW = 30;

const rgb = (c: number[], alpha = 1) => `rgba(${c.join(",")},${alpha})`;
const COOL = { body: [10, 104, 74], bright: [178, 255, 228], glow: [44, 230, 164] };
const WARM = { body: [128, 66, 26], bright: [255, 220, 180], glow: [255, 158, 84] };

interface Piece {
  gauge: Gauge;
  sparks: Sparks;
  track: Track;
  /** Where it starts and ends on the line now, and where it should. */
  span: Span;
  goal: Span;
  /** 1, or less while another budget is picked. */
  alpha: number;
}
type Span = readonly [from: number, to: number];

/** Splits the line by the size of each budget, but keeps small ones big enough to see. */
function split(parts: Part[], width: number) {
  const gap = parts.length > 1 ? 8 : 0;
  const room = width - gap * (parts.length - 1);
  const least = Math.min(width < 700 ? 22 : 40, room / parts.length);
  const spare = room - least * parts.length;
  const total = parts.reduce((sum, p) => sum + p.cap, 0) || 1;
  let x = 0;
  return parts.map((p) => {
    const from = x;
    const to = from + least + (spare * p.cap) / total;
    x = to + gap;
    return [from, to] as const;
  });
}

export function strip(host: HTMLElement, canvas: HTMLCanvasElement, parts: Part[]) {
  const ctx = canvas.getContext("2d")!;
  let width = 0;
  let scale = 1;
  let depth = 5;
  let current = parts;
  let pieces: Piece[] = [];

  let bend = 1;
  const lineY = (x: number) => {
    const rise = host.clientHeight - ABOVE - BELOW;
    return ABOVE + rise - rise * lift(Math.max(0, 1 - (width - x) / bend));
  };

  function trackOf([from, to]: Span) {
    const xs = [from];
    for (let x = from + 12; x < to - 6; x += x > width - bend ? 5 : 40) xs.push(x);
    return new Track([...xs, to].map((x) => ({ x, y: lineY(x), depth })));
  }
  /** `isInstant` puts every piece where it belongs. Otherwise pieces slide there and new ones grow. */
  function build(isInstant: boolean, from?: number) {
    const old = new Map(pieces.map((p) => [p.gauge.key, p]));
    pieces = split(current, width).map((goal, i): Piece => {
      const known = old.get(current[i].key);
      const span: Span = isInstant ? goal : (known?.span ?? [goal[1], goal[1]]);
      return {
        gauge: known?.gauge ?? new Gauge(current[i], from),
        sparks: known?.sparks ?? new Sparks(0.16),
        alpha: known?.alpha ?? 1,
        track: trackOf(span),
        span,
        goal,
      };
    });
  }
  /** Moves a piece towards its place. Returns true until it is there. */
  function slide(piece: Piece, dt: number) {
    const { span, goal } = piece;
    if (span === goal) return false;
    const f = dt ? 1 - Math.exp(-dt / 0.14) : 1;
    const next: Span = [span[0] + (goal[0] - span[0]) * f, span[1] + (goal[1] - span[1]) * f];
    const isThere = Math.abs(next[0] - goal[0]) + Math.abs(next[1] - goal[1]) < 0.5;
    piece.span = isThere ? goal : next;
    piece.track = trackOf(piece.span);
    return !isThere;
  }

  /** Draws the glass between two levels. */
  function glass(piece: Piece, from: number, to: number, isLit: boolean) {
    const { track } = piece;
    if ((to - from) * track.length < 0.3) return;
    const tone = piece.gauge.level < LOW ? WARM : COOL;
    const steps = Math.max(2, Math.ceil(((to - from) * track.length) / 8));
    /** A line at some depth in the glass, or at a depth that changes along the way. */
    const line = (offset: number | ((x: number) => number), width: number, color: string) => {
      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const p = track.at(from + ((to - from) * i) / steps);
        const o = typeof offset === "number" ? offset : offset(p.x);
        ctx.lineTo(p.x + p.nx * o, p.y + p.ny * o);
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
    };
    if (!isLit) {
      line(depth / 2 + 1, depth, "#0b1513");
      line(0.5, 1, "#ffffff2e");
      line(depth + 1, 1, "#ffffff12");
      return;
    }
    ctx.save();
    ctx.shadowColor = rgb(tone.glow, 0.5);
    ctx.shadowBlur = 20 * scale;
    ctx.shadowOffsetY = 5 * scale;
    line(depth / 2 + 1, depth, rgb(tone.body));
    ctx.restore();
    // Two bands of light that twist past each other, as they do in the picture.
    const deep = depth - 1.5;
    line((x) => 1.4 + deep * (0.5 + 0.5 * Math.sin(x / 74)), 1.5, rgb(tone.bright, 0.62));
    line((x) => 1.4 + deep * (0.5 - 0.5 * Math.sin(x / 118 + 1)), 1.1, rgb(tone.glow, 0.7));
    line(depth + 0.5, 1, rgb(tone.glow));
    line(0.6, 1.2, "#f4fffb");
  }

  function draw(dt: number) {
    if (!width) return false;
    ctx.clearRect(0, 0, width, host.clientHeight);
    let isBusy = false;
    for (const [i, piece] of pieces.entries()) {
      isBusy = slide(piece, dt) || isBusy;
      const { gauge, sparks, track } = piece;
      const alpha = current[i]?.isQuiet ? 0.3 : 1;
      piece.alpha = dt ? piece.alpha + (alpha - piece.alpha) * (1 - Math.exp(-dt / 0.09)) : alpha;
      if (Math.abs(piece.alpha - alpha) < 0.01) piece.alpha = alpha;
      else isBusy = true;
      const { level, heat } = gauge;
      const isLow = level < LOW;
      const p = track.at(level);
      glass(piece, level, 1, false);
      ctx.globalAlpha = piece.alpha;
      glass(piece, 0, level, true);
      ctx.globalAlpha = 1;
      // Sparks trail over the spent glass, not down into the page.
      const wind = { ...p, tx: p.tx * 3.4, ty: p.ty * 3.4 };
      if (dt) {
        if (heat) sparks.leave(wind, 34 * heat * piece.alpha, dt, isLow);
        else if (gauge.returning) sparks.arrive(wind, 48, dt);
      }
      isBusy = sparks.draw(ctx, wind, dt) || gauge.isMoving || isBusy;
      if (level <= 0.0005) continue;
      const power = Math.max(heat * 0.7, sparks.flash);
      const [r, g, b] = isLow ? [255, 178, 108] : [122, 255, 208];
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = piece.alpha;
      const y = p.y + 1;
      const radius = (pieces.length > 1 ? 14 : 20) + power * 8;
      const glow = ctx.createRadialGradient(p.x, y, 0, p.x, y, radius);
      glow.addColorStop(0, `rgba(255,255,255,${0.85 + power * 0.15})`);
      glow.addColorStop(0.1, `rgba(${r},${g},${b},${0.62 + power * 0.2})`);
      glow.addColorStop(0.24, `rgba(${r},${g},${b},${0.26 + power * 0.14})`);
      glow.addColorStop(0.55, `rgba(${r},${g},${b},${0.06 + power * 0.07})`);
      glow.addColorStop(1, `rgba(${r},${g},${b},0)`);
      ctx.fillStyle = glow;
      ctx.fillRect(p.x - radius, y - radius, radius * 2, radius * 2);
      const ray = (pieces.length > 1 ? 16 : 34) + power * 26;
      const streak = ctx.createLinearGradient(p.x - ray, 0, p.x + ray, 0);
      streak.addColorStop(0, `rgba(${r},${g},${b},0)`);
      streak.addColorStop(0.5, "#fff");
      streak.addColorStop(1, `rgba(${r},${g},${b},0)`);
      ctx.fillStyle = streak;
      ctx.globalAlpha = (0.6 + power * 0.4) * piece.alpha;
      ctx.fillRect(p.x - ray, y - 0.5, ray * 2, 1);
      ctx.restore();
    }
    if (pieces.length === 1) remember(pieces[0].gauge);
    return isBusy;
  }

  const loop = animate(
    canvas,
    (dt) => {
      for (const { gauge } of pieces) gauge.step(dt);
      return draw(dt);
    },
    () => {
      for (const { gauge, sparks } of pieces) {
        gauge.settle();
        sparks.clear();
      }
      draw(0);
    },
  );
  function resize() {
    width = host.clientWidth;
    if (!width) return;
    depth = width < 700 ? 4 : 5;
    bend = parseFloat(getComputedStyle(host).getPropertyValue("--bend"));
    scale = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(host.clientHeight * scale);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    build(true, current.length === 1 ? recall() : undefined);
    draw(0);
    loop.wake();
  }
  const resized = new ResizeObserver(resize);
  resized.observe(host);
  return {
    read(next: Part[]) {
      const isSplit = (next.length === 1) !== (current.length === 1);
      const hasMoved =
        next.length > 1 && next.some((p, i) => p.key !== current[i]?.key || p.cap !== current[i].cap);
      current = next;
      if (isSplit) {
        // One line becoming several can't slide, so it fades across instead.
        build(true, next.length === 1 ? recall() : undefined);
        if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
          canvas.animate({ opacity: [0, 1] }, { duration: 320, easing: "ease-out" });
      } else {
        if (hasMoved) build(false);
        next.forEach((part, i) => pieces[i]?.gauge.read(part));
      }
      if (width) loop.wake();
    },
    destroy() {
      resized.disconnect();
      loop.destroy();
    },
  };
}
