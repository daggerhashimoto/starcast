import { animate, recall, remember, Gauge } from "./gauge";
import { depthAt, edgeAt, loadPlate, PLATE, type Layers } from "./plate";
import { LOW, type Part } from "./reading";
import { Sparks } from "./sparks";
import { Track, type Spot } from "./track";

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

interface Layout {
  width: number;
  height: number;
  /** Size and position of the picture. */
  k: number;
  ox: number;
  oy: number;
  track: Track;
  /** The part of the scene that changes. Everything else is drawn once. */
  box: { x: number; y: number; width: number; height: number };
}

/** Places the picture so the curve runs from the bottom edge to the right edge of this screen. */
function place(width: number, height: number): Layout {
  const isPhone = width < 700;
  // On a phone the text above needs about 470 px, so a short screen gets a shorter curve.
  const rise = Math.max(130, height - Math.max(470, height * 0.64));
  const bottomX = isPhone
    ? Math.max(width * 0.03, width - rise / 0.73)
    : width * (width < 1100 ? 0.46 : 0.528);
  const span = width - bottomX;
  const smallest = span / (PLATE.width - 5 - edgeAt(940));
  const k = Math.max(
    smallest,
    isPhone ? smallest * 1.12 : Math.max(width * 0.934, height * 1.15) / PLATE.width,
  );
  const ox = bottomX - edgeAt(940) * k;
  const oy = height - 940 * k;
  const points = [];
  // Empty sits a little above the bottom edge, so the last few percent are still easy to see.
  const lowest = 940 - (isPhone ? 14 : 30) / k;
  for (let y = lowest; y >= 60; y -= 10) {
    const x = ox + edgeAt(y) * k;
    points.push({ x: Math.min(x, width), y: oy + y * k, depth: depthAt(y) * k });
    if (x >= width) break;
  }
  const track = new Track(points);
  const margin = isPhone ? 100 : 170;
  const x = Math.max(0, Math.floor(bottomX - margin));
  const y = Math.max(0, Math.floor(track.at(1).y - margin));
  return {
    width,
    height,
    k,
    ox,
    oy,
    track,
    box: { x, y, width: width - x, height: height - y },
  };
}
const gapOf = (l: Layout) => (l.width < 700 ? 12 : 20);
/** The stretch of the curve where the figure fits beside the front without leaving the screen. */
function room(l: Layout, figure: HTMLElement): [number, number] {
  const pad = l.width < 700 ? 14 : 28;
  const corner = (t: number) => {
    const p = l.track.at(t);
    const gap = p.depth + gapOf(l);
    return { x: p.x + p.nx * gap, y: p.y + p.ny * gap };
  };
  let from = 0;
  while (from < 1 && corner(from).y + figure.offsetHeight > l.height - pad) from += 0.01;
  let to = 1;
  while (to > from && corner(to).x + figure.offsetWidth > l.width - pad) to -= 0.01;
  return [from, to];
}

function size(canvas: HTMLCanvasElement, box: Layout["box"], scale: number) {
  canvas.width = Math.round(box.width * scale);
  canvas.height = Math.round(box.height * scale);
  Object.assign(canvas.style, {
    left: `${box.x}px`,
    top: `${box.y}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
  });
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(scale, 0, 0, scale, -box.x * scale, -box.y * scale);
  return ctx;
}

/** The dust above the curve and the marks of the scale. Neither moves. */
function drawStill(ctx: CanvasRenderingContext2D, { width, height, k, ox, oy, track }: Layout) {
  let seed = 18437;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const across = PLATE.width * k;
  const down = PLATE.height * k;
  const count = 24_000 * Math.min(1.6, (across * down) / 1_200_000);
  for (let i = 0; i < count; i++) {
    const h = random();
    const u = random();
    const isFar = i < count * 0.17;
    const shine = random();
    const tint = random();
    const from = isFar ? random() * across : u ** 2.55 * across * 0.36 + random() * 12 - 5;
    const x = ox + edgeAt(h * PLATE.height) * k - from;
    const y = oy + h * down;
    if (x < 0 || x > width || y < 0 || y > height) continue;
    const gain =
      (isFar ? 0.6 : 1 - 0.47 * u) *
      Math.min(1, 0.09 + h * 1.85) *
      clamp((x / width - 0.3) * 3.2, 0.1, 1);
    ctx.globalAlpha = gain * (0.12 + random() * 0.5) * (shine > 0.6 ? 1 : 0.7);
    ctx.fillStyle = tint < 0.8 ? "#f3fffa" : tint < 0.96 ? "#a0ffdf" : "#76f3fb";
    const dot = 0.25 + shine ** 3.9 * (width < 900 ? 1.25 : 1.45);
    ctx.fillRect(x, y, dot, dot);
  }
  ctx.strokeStyle = "#c9f5e6";
  ctx.lineWidth = 1;
  const isSmall = width < 700;
  const away = isSmall ? 17 : 34;
  ctx.globalAlpha = 0.2;
  ctx.beginPath();
  for (let i = 0; i <= 100; i++) {
    const p = track.at(i / 100);
    ctx.lineTo(p.x - p.nx * away, p.y - p.ny * away);
  }
  ctx.stroke();
  for (let i = 0; i <= 40; i++) {
    const p = track.at(i / 40);
    const isMain = i % 10 === 0;
    const end = away - (isMain ? 11 : 5) * (isSmall ? 0.7 : 1);
    ctx.globalAlpha = isMain ? 0.7 : 0.34;
    ctx.beginPath();
    ctx.moveTo(p.x - p.nx * away, p.y - p.ny * away);
    ctx.lineTo(p.x - p.nx * end, p.y - p.ny * end);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

/** The bright end of what is left. `power` is 1 at rest and higher while money moves. */
function drawFront(
  ctx: CanvasRenderingContext2D,
  p: Spot,
  { power, isLow, reach }: { power: number; isLow: boolean; reach: number },
) {
  const [r, g, b] = isLow ? [255, 178, 108] : [122, 255, 208];
  const color = (alpha: number) => `rgba(${r},${g},${b},${alpha})`;
  const mid = { x: p.x + p.nx * p.depth * 0.45, y: p.y + p.ny * p.depth * 0.45 };
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  const radius = p.depth * (1.35 + power * 0.35);
  const bloom = ctx.createRadialGradient(mid.x, mid.y, 0, mid.x, mid.y, radius);
  bloom.addColorStop(0, color(0.2 + power * 0.16));
  bloom.addColorStop(0.45, color(0.08 + power * 0.05));
  bloom.addColorStop(1, color(0));
  ctx.fillStyle = bloom;
  ctx.fillRect(mid.x - radius, mid.y - radius, radius * 2, radius * 2);
  // The surface of the light: a shallow curve across the glass, brightest at the edge.
  const bulge = p.depth * 0.13;
  const surface = ctx.createLinearGradient(
    p.x,
    p.y,
    p.x + p.nx * p.depth,
    p.y + p.ny * p.depth,
  );
  surface.addColorStop(0, "#fff");
  surface.addColorStop(0.55, color(0.75));
  surface.addColorStop(1, color(0.1));
  ctx.strokeStyle = surface;
  for (const [width, alpha] of [
    [1.5, 0.95],
    [5, 0.3],
    [13, 0.12 + power * 0.06],
  ]) {
    ctx.lineWidth = width * Math.max(0.55, reach);
    ctx.globalAlpha = Math.min(1, alpha * (0.75 + power * 0.25));
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.quadraticCurveTo(
      mid.x + p.tx * bulge * 2,
      mid.y + p.ty * bulge * 2,
      p.x + p.nx * p.depth,
      p.y + p.ny * p.depth,
    );
    ctx.stroke();
  }
  // The star from the picture, riding on the edge.
  const ray = (92 + power * 46) * reach;
  const star = (dx: number, dy: number, thick: number, alpha: number) => {
    const line = ctx.createLinearGradient(p.x - dx, p.y - dy, p.x + dx, p.y + dy);
    line.addColorStop(0, color(0));
    line.addColorStop(0.4, color(0.35));
    line.addColorStop(0.5, "#fff");
    line.addColorStop(0.6, color(0.35));
    line.addColorStop(1, color(0));
    ctx.globalAlpha = Math.min(1, alpha);
    ctx.strokeStyle = line;
    ctx.lineWidth = thick;
    ctx.beginPath();
    ctx.moveTo(p.x - dx, p.y - dy);
    ctx.lineTo(p.x + dx, p.y + dy);
    ctx.stroke();
  };
  star(ray, 0, 1.1, 0.55 + power * 0.35);
  star(0, ray * 0.24, 1, 0.5 + power * 0.3);
  const glow = 17 * reach + power * 9 * reach;
  const core = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, glow);
  core.addColorStop(0, "#fff");
  core.addColorStop(0.16, "#ffffffe0");
  core.addColorStop(0.34, color(0.42));
  core.addColorStop(1, color(0));
  ctx.globalAlpha = Math.min(1, 0.7 + power * 0.3);
  ctx.fillStyle = core;
  ctx.fillRect(p.x - glow, p.y - glow, glow * 2, glow * 2);
  ctx.restore();
}

export interface SceneParts {
  host: HTMLElement;
  light: HTMLCanvasElement;
  dust: HTMLCanvasElement;
  glass: HTMLCanvasElement;
  front: HTMLCanvasElement;
  figure: HTMLElement;
}

export function scene({ host, light, dust, glass, front, figure }: SceneParts, first: Part) {
  // The very first time, the glass fills up once, which shows what it is.
  const gauge = new Gauge(first, recall() ?? 0);
  const work = document.createElement("canvas");
  let layers: Layers | null = null;
  let layout: Layout | null = null;
  let glassCtx: CanvasRenderingContext2D;
  let workCtx: CanvasRenderingContext2D;
  let frontCtx: CanvasRenderingContext2D;
  let sparks = new Sparks(1);
  let drawn = { level: -1, warmth: -1, glow: -1 };
  let time = 0;
  let beside: [number, number] = [0, 1];

  const warmthOf = (level: number) => clamp((LOW + 0.02 - level) / 0.04, 0, 1);
  const reachOf = (l: Layout) => (l.width < 700 ? 0.5 : clamp(l.k / 0.8, 0.8, 1.3));

  function drawGlass(level: number) {
    const { track, box, k, ox, oy } = layout!;
    const warmth = warmthOf(level);
    // The very last of it goes out, instead of leaving a lit stump at the bottom.
    const glow = clamp(level / 0.006, 0, 1);
    if (drawn.level === level && drawn.warmth === warmth) return;
    const soft = 7 * reachOf(layout!);
    let { x, y, width, height } = box;
    if (drawn.level >= 0 && drawn.warmth === warmth && drawn.glow === glow) {
      // Only the stretch between the last front and this one has changed.
      const lo = Math.min(drawn.level, level) - (soft + 3) / track.length;
      const hi = Math.max(drawn.level, level) + (soft + 3) / track.length;
      const xs: number[] = [];
      const ys: number[] = [];
      for (let i = 0; i <= 12; i++) {
        const p = track.at(lo + ((hi - lo) * i) / 12);
        for (const d of [-150 * k, p.depth + 24 * k]) {
          xs.push(p.x + p.nx * d);
          ys.push(p.y + p.ny * d);
        }
      }
      x = Math.max(box.x, Math.floor(Math.min(...xs)) - 2);
      y = Math.max(box.y, Math.floor(Math.min(...ys)) - 2);
      width = Math.min(box.x + box.width, Math.ceil(Math.max(...xs)) + 2) - x;
      height = Math.min(box.y + box.height, Math.ceil(Math.max(...ys)) + 2) - y;
    }
    drawn = { level, warmth, glow };
    if (width <= 0 || height <= 0) return;
    const p = track.at(level);
    const picture = [ox, oy, PLATE.width * k, PLATE.height * k] as const;
    for (const ctx of [workCtx, glassCtx]) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, width, height);
      ctx.clip();
      ctx.clearRect(x, y, width, height);
    }
    if (level > 0) {
      if (warmth < 1) workCtx.drawImage(layers!.full, ...picture);
      if (warmth > 0) {
        workCtx.globalAlpha = warmth;
        workCtx.drawImage(layers!.low, ...picture);
        workCtx.globalAlpha = 1;
      }
      // Cut the light off at the front. At full there is no cut.
      if (level < 1) {
        const cut = workCtx.createLinearGradient(
          p.x - p.tx * soft,
          p.y - p.ty * soft,
          p.x + p.tx * soft,
          p.y + p.ty * soft,
        );
        cut.addColorStop(0, "#000");
        cut.addColorStop(1, "#0000");
        workCtx.globalCompositeOperation = "destination-in";
        workCtx.fillStyle = cut;
        workCtx.fillRect(x, y, width, height);
      }
    }
    glassCtx.drawImage(layers!.empty, ...picture);
    glassCtx.setTransform(1, 0, 0, 1, 0, 0);
    glassCtx.globalAlpha = glow;
    glassCtx.drawImage(work, 0, 0);
    workCtx.restore();
    glassCtx.restore();
  }

  function draw(dt: number) {
    if (!layout) return false;
    time += dt;
    const { level, heat } = gauge;
    const { track, box } = layout;
    const reach = reachOf(layout);
    drawGlass(level);
    light.style.opacity = String(0.1 + 0.9 * level ** 0.8);
    frontCtx.clearRect(box.x, box.y, box.width, box.height);
    const p = track.at(level);
    const isLow = level < LOW;
    if (dt) {
      if (heat) sparks.leave(p, 150 * heat * (reach < 0.7 ? 0.6 : 1), dt, isLow);
      else if (gauge.returning) sparks.arrive(p, 230 * (reach < 0.7 ? 0.6 : 1), dt);
    }
    // Light runs through the glass towards the front while money leaves it.
    if (heat > 0.05 && level > 0.02) {
      frontCtx.save();
      frontCtx.globalCompositeOperation = "lighter";
      const tint = isLow ? "255,184,122" : "142,255,214";
      const count = Math.max(1, Math.round(level * 4));
      for (let i = 0; i < count; i++) {
        const u = (time * (0.32 / Math.max(0.3, level)) + i / count) % 1;
        const to = track.at(u * level);
        const tail = track.at(Math.max(0, u * level - 0.09));
        const [x0, y0] = [tail.x + tail.nx * tail.depth * 0.45, tail.y + tail.ny * tail.depth * 0.45];
        const [x1, y1] = [to.x + to.nx * to.depth * 0.45, to.y + to.ny * to.depth * 0.45];
        const run = frontCtx.createLinearGradient(x0, y0, x1, y1);
        const strength = heat * Math.sin(u * Math.PI);
        run.addColorStop(0, `rgba(${tint},0)`);
        run.addColorStop(0.7, `rgba(${tint},${0.13 * strength})`);
        run.addColorStop(1, `rgba(${tint},0)`);
        frontCtx.strokeStyle = run;
        for (const w of [0.52, 0.34, 0.16]) {
          frontCtx.lineWidth = to.depth * w;
          frontCtx.beginPath();
          frontCtx.moveTo(x0, y0);
          frontCtx.lineTo(x1, y1);
          frontCtx.stroke();
        }
      }
      frontCtx.restore();
    }
    const isBusy = sparks.draw(frontCtx, p, dt);
    // At zero the light goes out. All that is left is dark glass.
    if (level > 0.0005) {
      const power = Math.max(heat * 0.7, sparks.flash);
      drawFront(frontCtx, p, { power, isLow, reach });
    }
    const at = track.at(clamp(level, ...beside));
    const gap = at.depth + gapOf(layout);
    figure.style.transform = `translate(${(at.x + at.nx * gap).toFixed(1)}px, ${(at.y + at.ny * gap).toFixed(1)}px)`;
    remember(gauge);
    return isBusy || gauge.isMoving;
  }

  const loop = animate(
    host,
    (dt) => {
      gauge.step(dt);
      return draw(dt);
    },
    () => {
      gauge.settle();
      sparks.clear();
      draw(0);
    },
  );

  function resize() {
    if (!layers) return;
    const { clientWidth: width, clientHeight: height } = host;
    if (!width || !height) return;
    layout = place(width, height);
    beside = room(layout, figure);
    const scale = Math.min(devicePixelRatio || 1, 2);
    const { box, k, ox, oy } = layout;
    const all = { x: 0, y: 0, width, height };
    size(light, all, 0.5).drawImage(
      layers.light,
      ox,
      oy,
      PLATE.width * k,
      PLATE.height * k,
    );
    drawStill(size(dust, all, scale), layout);
    glassCtx = size(glass, box, scale);
    workCtx = size(work, box, scale);
    frontCtx = size(front, box, Math.min(scale, 1.5));
    sparks = new Sparks(reachOf(layout));
    drawn = { level: -1, warmth: -1, glow: -1 };
    draw(0);
    loop.wake();
  }
  const resized = new ResizeObserver(resize);
  let isGone = false;
  void loadPlate().then((loaded) => {
    if (isGone || !loaded) return;
    layers = loaded;
    resized.observe(host);
    host.dataset.ready = "";
  });
  return {
    read(part: Part) {
      // Another budget has another name, which may need more room.
      if (layout && part.key !== gauge.key) beside = room(layout, figure);
      gauge.read(part);
      loop.wake();
    },
    destroy() {
      isGone = true;
      resized.disconnect();
      loop.destroy();
    },
  };
}
