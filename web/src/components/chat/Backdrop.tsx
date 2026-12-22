import { useEffect, useRef } from "react";
import { ribbonLight, showRibbon } from "./ribbonLight";

// Coordinates of the bright rim in the original 1672 × 941 glass plate.
const rim = [
  [0, 1.005],
  [0.08, 0.998],
  [0.18, 0.981],
  [0.27, 0.96],
  [0.36, 0.93],
  [0.45, 0.886],
  [0.545, 0.823],
  [0.63, 0.747],
  [0.74, 0.636],
  [0.83, 0.547],
  [0.91, 0.488],
  [1, 0.422],
];
function edgeAt(h: number) {
  const j = rim.findIndex(([v]) => v >= h);
  if (j <= 0) return rim[0][1];
  const [a, b] = rim[j - 1],
    [c, d] = rim[j];
  return b + ((d - b) * (h - a)) / (c - a);
}

interface Mote {
  x: number;
  y: number;
  size: number;
  color: string;
  opacity: number;
  phase: number;
  rate: number;
  travel: number;
}

function stardust(
  base: HTMLCanvasElement,
  moving: HTMLCanvasElement,
  ribbon: ReturnType<typeof ribbonLight>,
) {
  const still = base.getContext("2d"),
    lights = moving.getContext("2d");
  if (!still || !lights) return;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  let width = 0,
    height = 0,
    scale = 1;
  let visible = false,
    paused = false,
    frame = 0,
    last = 0,
    lastLight = 0,
    time = 0;
  const motes: Mote[] = [];
  function draw() {
    lights!.clearRect(0, 0, width, height);
    for (const m of motes) {
      const phase = m.phase + m.rate * time,
        pulse = (1 + Math.sin(phase * 2.3)) * 0.5;
      const x = m.x + Math.sin(phase * 0.37) * m.travel,
        y = m.y - Math.cos(phase * 0.37) * m.travel * 0.79;
      const size = m.size * (0.72 + pulse * 0.44);
      lights!.globalAlpha = Math.min(1, m.opacity * (0.31 + pulse * 1.5));
      lights!.fillStyle = m.color;
      lights!.fillRect(x, y, size, size);
      if (pulse > 0.87 && size > 1.85 && m.opacity > 0.55) {
        lights!.globalAlpha = (pulse - 0.87) * 2;
        lights!.fillRect(x - 3, y + 0.5, size + 6, 0.65);
        lights!.fillRect(x + 0.5, y - 2, 0.65, size + 4);
      }
    }
  }
  function resize() {
    const nextScale = Math.min(devicePixelRatio || 1, 2);
    if (width === base.clientWidth && height === base.clientHeight && scale === nextScale) return;
    scale = nextScale;
    width = base.clientWidth;
    height = base.clientHeight;
    for (const canvas of [base, moving]) {
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      canvas.getContext("2d")!.setTransform(scale, 0, 0, scale, 0, 0);
    }
    let seed = 18437;
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
    const area = Math.min(1.6, (width * height) / 1200000);
    motes.length = 0;
    const ctx = still!;
    ctx.fillStyle = "#fff";
    for (let i = 0; i < 45500 * area; i++) {
      ctx.globalAlpha = 0.012 + random() * 0.036;
      ctx.fillRect(random() * width, random() * height, 0.84, 0.84);
    }
    const count = 25800 * area;
    for (let i = 0; i < count; i++) {
      const h = random(),
        u = random(),
        far = i < count * 0.17;
      const x =
        width * edgeAt(h) -
        (far ? random() * width : Math.pow(u, 2.55) * width * 0.36 + random() * 12 - 5);
      if (x < 0) continue;
      const y = h * height,
        shine = random(),
        tint = random();
      const size = 0.25 + Math.pow(shine, 3.9) * (width < 900 ? 1.32 : 1.5);
      const gain =
        (far ? 0.63 : 1 - 0.47 * u) *
        Math.min(1, 0.09 + h * 1.85) *
        Math.max(0.17, Math.min(1, (x / width - 0.28) * 4.7));
      const opacity = gain * (0.16 + random() * 0.58) * (shine > 0.6 ? 1 : 0.74);
      const color = tint < 0.8 ? "#f3fffa" : tint < 0.96 ? "#a0ffdf" : "#76f3fb";
      if (i % 10 === 0 || shine > 0.96) {
        motes.push({
          x,
          y,
          size,
          color,
          opacity,
          phase: random() * Math.PI * 2,
          rate: random() * 0.96 + 0.28,
          travel: 6 + random() * 25,
        });
      } else {
        ctx.globalAlpha = opacity;
        ctx.fillStyle = color;
        ctx.fillRect(x, y, size, size);
      }
    }
    draw();
  }
  function tick(now: number) {
    if (now - lastLight >= 1000 / 60 - 1) {
      ribbon.draw(Math.min(now - lastLight, 100) / 1000);
      lastLight = now;
    }
    // Sample at 30 fps, allowing for rounding on 60 Hz and 120 Hz displays.
    if (now - last >= 1000 / 30 - 1) {
      time += Math.min(now - last, 100) / 1000;
      draw();
      last = now;
    }
    frame = requestAnimationFrame(tick);
  }
  function sync() {
    cancelAnimationFrame(frame);
    if (
      visible &&
      !paused &&
      !document.hidden &&
      !reduce.matches &&
      !document.querySelector("dialog:modal")
    ) {
      last = lastLight = performance.now();
      frame = requestAnimationFrame(tick);
    }
  }
  function onDialogToggle(event: Event) {
    // React can detach a closed dialog before its queued toggle reaches the document.
    // Listen while it is connected, then check the final modal state after the commit.
    if (event.target instanceof HTMLDialogElement) queueMicrotask(sync);
  }
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(base);
  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  });
  visibility.observe(base);
  reduce.addEventListener("change", sync);
  document.addEventListener("visibilitychange", sync);
  document.addEventListener("beforetoggle", onDialogToggle, true);
  resize();
  return {
    pause(value: boolean) {
      paused = value;
      sync();
    },
    destroy() {
      visible = false;
      cancelAnimationFrame(frame);
      visibility.disconnect();
      resizeObserver.disconnect();
      document.removeEventListener("visibilitychange", sync);
      document.removeEventListener("beforetoggle", onDialogToggle, true);
      reduce.removeEventListener("change", sync);
    },
  };
}

export function Backdrop({ suspended = false }: { suspended?: boolean }) {
  const base = useRef<HTMLCanvasElement>(null);
  const moving = useRef<HTMLCanvasElement>(null);
  const glass = useRef<HTMLCanvasElement>(null);
  const plate = useRef<HTMLImageElement>(null);
  const dust = useRef<ReturnType<typeof stardust>>(undefined);
  useEffect(() => {
    const ribbon = ribbonLight(glass.current!, plate.current!);
    dust.current = stardust(base.current!, moving.current!, ribbon);
    showRibbon(ribbon);
    return () => {
      showRibbon(undefined);
      dust.current?.destroy();
      ribbon.destroy();
    };
  }, []);
  useEffect(() => dust.current?.pause(suspended), [suspended]);
  return (
    <div className="sc-rim" aria-hidden="true">
      <img ref={plate} src="/starcast/arc.png" alt="" fetchPriority="high" />
      <canvas ref={glass} hidden />
      <canvas ref={base} className="sc-grain" />
      <canvas ref={moving} className="sc-stardust" />
      <div className="sc-glint" />
    </div>
  );
}
