import type { CSSProperties } from "react";
import { LAYERS, usd, type Mismatch, type Proof, type Reply, type Round } from "../sim";
import { useSteps } from "./run";

const num = (n: number) => (n < 0 ? "−" : "") + Math.abs(n).toLocaleString("en-US");

/** The scripts only use paragraphs and bold. */
export function Prose({ text }: { text: string }) {
  return text.split("\n\n").map((paragraph, i) => (
    <p key={i}>
      {paragraph
        .split("**")
        .map((part, j) => (j % 2 ? <strong key={j}>{part}</strong> : part))}
    </p>
  ));
}

export function ReplyText({ reply, writing }: { reply: Reply; writing: boolean }) {
  return (
    <div className="nx-home-reply">
      <p className="nx-home-asked">{reply.prompt}</p>
      <div className={writing ? "is-writing" : undefined} aria-busy={writing}>
        <Prose text={reply.text} />
      </div>
    </div>
  );
}

const pct = (layers: number) => `${(layers / LAYERS) * 100}%`;

/** Every check so far. Each row keeps about half of the one above it. */
export function Funnel({ rounds }: { rounds: Round[] }) {
  const rows = Array.from({ length: 6 }, (_, i) => rounds[i] ?? null);
  return (
    <ol className="nx-home-funnel">
      {rows.map((round, i) => {
        if (!round) return <li key={i} aria-hidden="true" />;
        const { lo, hi, mid, agree } = round;
        const from = agree ? Math.min(mid + 1, hi) : lo;
        const to = agree ? hi : mid;
        return (
          <li key={i} className={agree ? "is-same" : "is-different"}>
            <span>Layer {mid}</span>
            <i
              aria-hidden="true"
              style={{ "--was": pct(lo), "--wide": pct(hi - lo + 1) } as CSSProperties}
            >
              <u style={{ left: pct(from), width: pct(to - from + 1) }} />
              <s style={{ left: pct(mid + 0.5) }} />
            </i>
            <em>{agree ? "matches" : "differs"}</em>
          </li>
        );
      })}
    </ol>
  );
}

/** The row, added up again. The last line is what the provider signed off on. */
export function Tape({ mismatch }: { mismatch: Mismatch }) {
  const { terms, termCount, claimed, computed } = mismatch;
  const products = terms.map(({ w, x }) => w * x);
  const rest = computed - products.reduce((a, b) => a + b, 0);
  const lines = [...products, rest];
  const step = useSteps(lines.length + 2, 260);
  const sum = lines.slice(0, step).reduce((a, b) => a + b, 0);
  const shown = step > lines.length;
  return (
    <div className="nx-home-tape">
      <dl>
        {lines.map((value, i) => (
          <div key={i} className={i < step ? "is-in" : undefined}>
            <dt>
              {i < terms.length
                ? `${num(terms[i].w)} × ${num(terms[i].x)}`
                : `${termCount - terms.length} more like these`}
            </dt>
            <dd>{num(value)}</dd>
          </div>
        ))}
      </dl>
      <dl className="nx-home-verdict">
        <div>
          <dt>The sum is</dt>
          <dd aria-label={num(computed)}>{num(sum)}</dd>
        </div>
        <div className={`is-claim${shown ? " is-in" : ""}`}>
          <dt>The provider said</dt>
          <dd>
            <del>{num(claimed)}</del>
          </dd>
        </div>
      </dl>
    </div>
  );
}

type Settled = Extract<Proof, { state: "refunded" | "upheld" }>;

/** What went in and what came back, to scale. */
export function Money({ proof, cost }: { proof: Settled; cost: number }) {
  const won = proof.state === "refunded";
  const back = won ? proof.refund + proof.bond + proof.stake : 0;
  return (
    <div className="nx-home-money">
      <div className="nx-home-bars">
        <p>
          You put in <b>{usd(cost + proof.bond)}</b>
        </p>
        <div>
          <i className="is-hair" />
          <i />
        </div>
        <p>
          You got back <b>{usd(back)}</b>
        </p>
        <div className={won ? "is-back" : "is-gone"}>
          {won && (
            <>
              <i className="is-hair" />
              <i />
              <i className="is-theirs" />
            </>
          )}
        </div>
      </div>
      <dl>
        <div>
          <dt>{won ? "The reply, back in your budget" : "The reply, paid for as usual"}</dt>
          <dd>{won ? usd(proof.refund) : `−${usd(cost)}`}</dd>
        </div>
        <div>
          <dt>{won ? "Your deposit, back in your wallet" : "Your deposit, now the provider’s"}</dt>
          <dd>{won ? usd(proof.bond) : `−${usd(proof.bond)}`}</dd>
        </div>
        {won && (
          <div className="is-theirs">
            <dt>The provider’s own deposit, now yours</dt>
            <dd>{usd(proof.stake)}</dd>
          </div>
        )}
      </dl>
      <p className="nx-home-fine">
        To scale, except the hairline. That’s the reply.
      </p>
    </div>
  );
}
