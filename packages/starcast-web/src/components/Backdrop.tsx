import { useEffect, useRef } from "react";
import { plateScale, ribbonLight, showRibbon } from "./ribbonLight.js";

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
] as const;
function edgeAt(h: number) {
  const j = rim.findIndex(([v]) => v >= h);
  if (j <= 0) return rim[0][1];
  const [a, b] = rim[j - 1]!,
    [c, d] = rim[j]!;
  return b + ((d - b) * (h - a)) / (c - a);
}

/** Draw the fine grain once per size. The glint and interactive light are separate layers. */
function stardust(base: HTMLCanvasElement) {
  const still = base.getContext("2d");
  if (!still) return;
  let width = 0, height = 0, scale = 1;
  function resize() {
    const nextScale = plateScale(base);
    if (width === base.clientWidth && height === base.clientHeight && scale === nextScale) return;
    scale = nextScale;
    width = base.clientWidth;
    height = base.clientHeight;
    base.width = Math.round(width * scale);
    base.height = Math.round(height * scale);
    if (!width || !height) return;
    const ctx = still!;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    let seed = 18437;
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
    const area = Math.min(1.6, (width * height) / 1200000);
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
      if (x < width * 0.45 || h > 0.75) continue;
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
      ctx.globalAlpha = opacity;
      ctx.fillStyle = color;
      ctx.fillRect(x, y, size, size);
      if (shine > 0.993 && opacity > 0.56) {
        ctx.fillRect(x - 2, y + 0.5, size + 4, 0.65);
        ctx.fillRect(x + 0.5, y - 2, 0.65, size + 4);
      }
    }
  }
  const observer = new ResizeObserver(resize);
  observer.observe(base);
  return () => observer.disconnect();
}

/** The glass rim behind an empty chat, with dust in its light. `paused` while something covers it. */
export function Backdrop({ paused }: { paused: boolean }) {
  const base = useRef<HTMLCanvasElement>(null);
  const glass = useRef<HTMLCanvasElement>(null);
  const plate = useRef<HTMLImageElement>(null);
  const light = useRef<ReturnType<typeof ribbonLight>>(undefined);
  useEffect(() => {
    const ribbon = ribbonLight(glass.current!, plate.current!, edgeAt);
    light.current = ribbon;
    const stopDust = stardust(base.current!);
    showRibbon(ribbon);
    return () => {
      showRibbon(undefined);
      stopDust?.();
      ribbon.destroy();
    };
  }, []);
  useEffect(() => light.current?.pause(paused), [paused]);
  return (
    <div className="sc-backdrop" aria-hidden="true">
      <div className="sc-rim" data-paused={paused}>
        <img ref={plate} src="/starcast/arc.png" alt="" fetchPriority="high" />
        <canvas ref={glass} hidden />
        <canvas ref={base} className="sc-grain" />
        <div className="sc-glint" />
      </div>
    </div>
  );
}
