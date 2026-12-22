import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { formatUsdcMeter as usdc } from "../../config/contracts";
import { Icon } from "../Icon";

const COUNT_MS = 400;
const STROKES = 44;

const large = new Intl.NumberFormat("en-US", {
  notation: "compact",
  compactDisplay: "long",
  maximumFractionDigits: 1,
});

/** A token count as people say it: `49999880n` -> `49.9 million`. Never rounds up. */
export function tokenCount(tokens: bigint): string {
  if (tokens < 1_000_000n) return tokens.toLocaleString("en-US");
  let step = 100_000n;
  while (tokens / step >= 10_000n) step *= 1000n;
  return large.format(tokens - (tokens % step));
}

/** Counts from the last amount to the new one, so money is seen to arrive or leave. */
export function useCount(value: bigint, from = value): bigint {
  const [shown, setShown] = useState(from);
  const at = useRef(from);
  useLayoutEffect(() => {
    const start = at.current;
    const show = (next: bigint) => {
      at.current = next;
      setShown(next);
    };
    if (start === value) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return show(value);
    const began = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      const t = Math.min(1, Math.max(0, now - began) / COUNT_MS);
      if (t === 1) return show(value);
      const next = start + ((value - start) * BigInt(Math.round((1 - (1 - t) ** 3) * 1000))) / 1000n;
      // Four decimals on the way keep the width steady. The last step is always exact.
      show(next - (next % 1000n));
      frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [value]);
  return shown;
}

/** The number that leads a money screen. Its accessible text is always the exact amount. */
export function BigAmount({
  value,
  from,
  unit = "USDC",
  format = usdc,
  note,
}: {
  value: bigint;
  /** Where to start counting when the amount first appears. */
  from?: bigint;
  unit?: string;
  format?: (value: bigint) => string;
  note?: ReactNode;
}) {
  const shown = useCount(value, from);
  const exact = format(value);
  return (
    <div className="sc-sum" style={{ "--len": exact.length + unit.length * 0.55 } as CSSProperties}>
      <h3>
        {shown === value ? (
          exact
        ) : (
          <>
            <span className="sr-only">{exact}</span>
            <span aria-hidden="true">{format(shown)}</span>
          </>
        )}{" "}
        <small>{unit}</small>
      </h3>
      {note}
    </div>
  );
}

type Level = "free" | "held" | "spent";

/** One stroke of the ribbon, used as the key to a reservoir. */
export function Stroke({ kind }: { kind: Level }) {
  return <i className="sc-stroke" data-level={kind} aria-hidden="true" />;
}

/** How many of `of` strokes each amount lights. Anything above zero lights at least one. */
export function strokes(amounts: bigint[], full: bigint, of: number): number[] {
  if (full <= 0n) return amounts.map(() => 0);
  const share = (n: bigint) => (Number(n) / Number(full)) * of;
  const [free, ...rest] = amounts;
  const others = rest.map((n) => (n > 0n ? Math.max(1, Math.round(share(n))) : 0));
  const total = Math.min(of, Math.round(share(amounts.reduce((sum, n) => sum + n, 0n))));
  const lit = total - others.reduce((sum, n) => sum + n, 0);
  return [free > 0n ? Math.max(1, lit) : 0, ...others];
}

/** Money drawn as light: bright is yours to use, dim is held for a provider, grey is spent. */
export function Reservoir({
  free,
  held = 0n,
  spent = 0n,
  full,
  from,
  ...aria
}: {
  free: bigint;
  held?: bigint;
  spent?: bigint;
  full: bigint;
  from?: bigint;
  role: "img" | "progressbar";
  "aria-label": string;
  "aria-valuenow"?: number;
  "aria-valuemax"?: number;
  "aria-valuetext"?: string;
}) {
  const parts = [useCount(free, from), useCount(held, from), useCount(spent, from)];
  const [a, b, c] = strokes(parts, full, STROKES);
  return (
    <div className="sc-reservoir" {...aria}>
      {Array.from({ length: STROKES }, (_, i) => (
        <i
          key={i}
          className="sc-stroke"
          data-level={i < a ? "free" : i < a + b ? "held" : i < a + b + c ? "spent" : undefined}
        />
      ))}
    </div>
  );
}

/** A large, editable amount on a glass plate, with the usual choices one tap away. */
export function AmountPlate({
  title,
  field,
  value,
  choices,
  chosen,
  onChange,
  children,
}: {
  title?: string;
  field: ReactNode;
  value: string;
  choices: number[];
  chosen: bigint;
  onChange: (value: string) => void;
  children?: ReactNode;
}) {
  return (
    <div className="sc-plate">
      <div className="sc-plate-in">
        {title && <h3>{title}</h3>}
        <label
          className="sc-plate-field"
          style={{ "--len": Math.max(1, value.length) } as CSSProperties}
        >
          {field}
          <span>test USDC</span>
        </label>
        <div className="sc-plate-choices">
          {choices.map((n) => (
            <button
              key={n}
              type="button"
              aria-pressed={chosen === BigInt(n) * 10_000_000n}
              onClick={() => onChange(String(n))}
            >
              {n} USDC
            </button>
          ))}
        </div>
        {children}
      </div>
    </div>
  );
}

/** "Covers up to 50 million tokens at $0.10 / 1M tokens", which only ever breaks before "at". */
export function Covers({ tokens, price }: { tokens: bigint; price: string }) {
  return (
    <p className="sc-plate-note" aria-live="polite">
      Covers up to {tokenCount(tokens)} tokens <span className="sc-together">at {price}</span>
    </p>
  );
}

/** The promise behind every deposit. */
export function Assurance({ children, detail }: { children: ReactNode; detail?: ReactNode }) {
  return (
    <div className="sc-promise">
      <Icon name="returned" size={22} />
      <p>
        <strong>{children}</strong>
        {detail && <span>{detail}</span>}
      </p>
    </div>
  );
}

export function TechnicalDetails({
  children,
  open,
}: {
  children: ReactNode;
  open?: boolean;
}) {
  return (
    <details className="sc-disclosure sc-tech" open={open}>
      <summary>
        Technical details
        <Icon name="down" size={15} />
      </summary>
      <dl>{children}</dl>
    </details>
  );
}
