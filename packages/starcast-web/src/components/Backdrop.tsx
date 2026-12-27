import { useEffect, useRef } from "react";
import { nextPreset } from "./gradients/presets.js";

// One choice per document, including StrictMode mounts and returning to New chat.
const preset = nextPreset();

export function Backdrop({ paused }: { paused: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const sync = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    const node = canvas.current!;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)");
    let scene: ReturnType<typeof import("./gradients/render.js").createScene>;
    let disposed = false;
    let loading = false;
    let failed = false;
    let frame = 0;
    let time = 0;
    let last = 0;
    function draw(now: number) {
      if (!scene) return;
      if (now - last >= 32) {
        time += Math.min(100, now - last) / 1000;
        scene.draw(time);
        node.style.opacity = "1";
        last = now;
      }
      frame = requestAnimationFrame(draw);
    }
    function resize() {
      if (!scene || !node.clientWidth || !node.clientHeight) return;
      scene.resize(node.clientWidth, node.clientHeight);
      scene.draw(time);
    }
    function refresh() {
      cancelAnimationFrame(frame);
      if (reduce.matches) node.style.opacity = "0";
      if (disposed || failed || reduce.matches || document.hidden || node.parentElement?.dataset.paused === "true") return;
      if (scene) {
        last = performance.now();
        frame = requestAnimationFrame(draw);
      } else if (!loading) {
        loading = true;
        import("./gradients/render.js").then(({ createScene }) => {
          if (disposed) return;
          scene = createScene(node, preset);
          if (scene) {
            resize();
            refresh();
          }
        }).catch(() => { node.style.opacity = "0"; });
      }
    }
    function lost() {
      failed = true;
      node.style.opacity = "0";
      cancelAnimationFrame(frame);
    }
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    node.addEventListener("webglcontextlost", lost);
    document.addEventListener("visibilitychange", refresh);
    reduce.addEventListener("change", refresh);
    sync.current = refresh;
    return () => {
      disposed = true;
      sync.current = undefined;
      cancelAnimationFrame(frame);
      scene?.destroy();
      observer.disconnect();
      node.removeEventListener("webglcontextlost", lost);
      document.removeEventListener("visibilitychange", refresh);
      reduce.removeEventListener("change", refresh);
    };
  }, []);
  useEffect(() => sync.current?.(), [paused]);

  return (
    <div className="sc-rim" data-preset={preset} data-paused={paused} aria-hidden="true">
      <img src={`/starcast/gradients/${preset}.webp`} alt="" />
      <canvas ref={canvas} />
    </div>
  );
}
