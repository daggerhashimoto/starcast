import { share, type Part } from "./reading";

/** The part of the gauge that moves. The drawing code reads it and never sets it. */
export class Gauge {
  key = "";
  target = 0;
  level = 0;
  private velocity = 0;
  private speed = 5;
  private hold = 0;
  private left = 0;
  private cap = 0;
  /** 0 to 1: how busily money is leaving. Fades on its own once it stops. */
  heat = 0;
  /** Share of the budget that has just come back and has not been drawn yet. */
  returning = 0;

  constructor(part: Part, from?: number) {
    this.read(part);
    if (from === undefined) this.settle();
    else this.level = from;
  }

  /** Takes a new reading. Only money moving in the same budget counts as spending or a refill. */
  read(part: Part) {
    const sameBudget = part.key === this.key;
    const change = part.left - this.left;
    const isWithdrawal = part.cap < this.cap;
    this.target = share(part);
    if (!sameBudget) {
      this.speed = 5;
      this.hold = 0;
      this.heat = 0;
      this.returning = 0;
    } else if (change < 0) {
      this.speed = isWithdrawal ? 3.6 : 9;
      this.hold = 0;
      // A reply can cost a millionth of the budget, so this follows the spending, not the level.
      const size = Math.log10(-change / Math.max(1, this.cap)) / 5 + 1.4;
      this.heat = isWithdrawal ? 1 : Math.max(this.heat, Math.min(1, Math.max(0.5, size)));
    } else if (change > 0) {
      this.speed = 3.4;
      // Let the first of it arrive before the level starts to rise.
      if (!this.returning) this.hold = 0.3;
      this.returning = 1;
      this.heat = 0;
    }
    this.key = part.key;
    this.left = part.left;
    this.cap = part.cap;
  }

  /** Critically damped, so it never overshoots and can change its mind halfway without a jump. */
  step(dt: number) {
    this.heat *= Math.exp(-dt / 0.45);
    if (this.heat < 0.02) this.heat = 0;
    this.returning = Math.max(0, this.returning - dt / 0.95);
    this.hold -= dt;
    if (this.hold > 0) return;
    const offset = this.level - this.target;
    const c = this.velocity + this.speed * offset;
    const fade = Math.exp(-this.speed * dt);
    this.level = this.target + (offset + c * dt) * fade;
    this.velocity = (this.velocity - this.speed * c * dt) * fade;
    if (Math.abs(this.level - this.target) < 0.00005 && Math.abs(this.velocity) < 0.0005) {
      this.level = this.target;
      this.velocity = 0;
    }
  }
  settle() {
    this.level = this.target;
    this.velocity = this.heat = this.returning = this.hold = 0;
  }
  get isMoving() {
    return this.level !== this.target || this.heat > 0 || this.returning > 0;
  }
}

/** Carries the level from one drawing to the next, so changing page does not reset the gauge. */
let last: { key: string; level: number } | null = null;
export const remember = (gauge: Gauge) => void (last = { key: gauge.key, level: gauge.level });
export const recall = () => last?.level;

/**
 * Runs `frame` at 30 fps at most, and only while it returns true. Stops when the element is off
 * screen, the tab is hidden or a dialog covers the page. `still` draws the finished state instead
 * when the person asked for less motion.
 */
export function animate(el: Element, frame: (dt: number) => boolean, still: () => void) {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  let isVisible = false;
  let id = 0;
  let last = 0;
  const canRun = () => isVisible && !document.hidden && !document.querySelector("dialog:modal");
  function tick(now: number) {
    id = 0;
    // Allows for rounding on 60 Hz and 120 Hz displays.
    if (now - last < 1000 / 30 - 1) {
      id = requestAnimationFrame(tick);
      return;
    }
    const dt = Math.min(now - last, 100) / 1000;
    last = now;
    if (frame(dt)) id = requestAnimationFrame(tick);
  }
  function wake() {
    if (reduce.matches) {
      cancelAnimationFrame(id);
      id = 0;
      still();
    } else if (canRun() && !id) {
      last = performance.now() - 34;
      id = requestAnimationFrame(tick);
    }
  }
  function sync() {
    if (!canRun()) {
      cancelAnimationFrame(id);
      id = 0;
    }
    if (canRun() || reduce.matches) wake();
  }
  // React can detach a closed dialog before its toggle event arrives, so check after the commit.
  const onDialog = (event: Event) => {
    if (event.target instanceof HTMLDialogElement) queueMicrotask(sync);
  };
  const seen = new IntersectionObserver(([entry]) => {
    isVisible = entry.isIntersecting;
    sync();
  });
  seen.observe(el);
  reduce.addEventListener("change", sync);
  document.addEventListener("visibilitychange", sync);
  document.addEventListener("beforetoggle", onDialog, true);
  return {
    wake,
    destroy() {
      cancelAnimationFrame(id);
      seen.disconnect();
      reduce.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
      document.removeEventListener("beforetoggle", onDialog, true);
    },
  };
}
