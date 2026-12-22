import { useId, useState } from "react";
import { Icon } from "../../components/Icon";
import { estimate, model, rate, usd, type Model, type Units } from "../sim";
import "./cost.css";

export interface CostPreviewProps {
  modelId: string;
  prompt: string;
  /** Tokens from earlier in the conversation that get sent again. */
  context?: number;
  maxOutput: number;
  /** What is left in the budget. */
  left: Units;
  /** Lets people change the reply limit. Without it the breakdown is read-only. */
  onMaxOutput?: (tokens: number) => void;
  /** Drops the earlier messages, so they are not paid for again. */
  onFresh?: () => void;
  /** The way out when the budget is too small, such as "Add $1.00". */
  fix?: { label: string; run: () => void };
  /** Something else stops this message. Shown instead of the budget warnings. "" shows nothing. */
  blocked?: string | null;
}

const whole = (n: number) => n.toLocaleString("en-US");
const words = (tokens: number) => {
  const n = tokens * 0.75;
  const step = n < 1_000 ? 50 : n < 10_000 ? 500 : 1_000;
  return whole(Math.round(n / step) * step);
};
/** Each step doubles the last, because the useful limits run from 256 to 128,000. */
const limits = (m: Model) => {
  const steps = [];
  for (let n = 256; n < m.maxOutput; n *= 2) steps.push(n);
  return [...steps, m.maxOutput];
};

/** What this message costs to read, and the most the reply can cost, before you send it. */
export function CostPreview({
  modelId,
  prompt,
  context = 0,
  maxOutput,
  left,
  onMaxOutput,
  onFresh,
  fix,
  blocked,
}: CostPreviewProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const m = model(modelId);
  const e = estimate(m, { prompt, context, maxOutput });
  const mine = estimate(m, { prompt, maxOutput });
  const again = e.reading - mine.reading;
  const nothing = !prompt.trim() && !context;
  const free = m.input === 0 && !m.cached;

  const steps = limits(m);
  const at = Math.max(0, steps.filter((n) => n <= maxOutput).length - 1);
  const affordable = m.output ? Math.floor((left - e.reading) / (m.output * 10)) : maxOutput;
  const lower = steps.filter((n) => n <= affordable && n < maxOutput).at(-1);

  const tooDear = blocked == null && !nothing && e.reading > 0 && e.reading >= left;
  const mayStop = blocked == null && !tooDear && left > 0 && e.most > left;
  const warning =
    blocked ??
    (tooDear
      ? `This costs ${usd(e.reading)} just to read, and you have ${usd(left)} left.`
      : mayStop
        ? `Your ${usd(left)} covers about ${whole(affordable)} of those ${whole(maxOutput)} tokens. Then the reply stops.`
        : null);

  // Reading is often a sliver next to the ceiling, so keep it wide enough to see.
  const share = (units: Units) => (units > 0 ? Math.max(0.012, units / Math.max(1, e.most)) : 0);

  return (
    <div className={`nx-cost${open ? " is-open" : ""}${warning ? " is-warning" : ""}`}>
      <button
        type="button"
        className="nx-cost-line"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <span className="nx-cost-tape" aria-hidden="true">
          <i className="is-reading" style={{ transform: `scaleX(${share(e.reading)})` }} />
          <i className="is-again" style={{ transform: `scaleX(${share(again)})` }} />
        </span>
        <span className="nx-cost-read">
          {free ? (
            "Free to read"
          ) : nothing ? (
            "Type to see what it costs to read"
          ) : (
            <>
              <b className="nx-money">{usd(e.reading)}</b> to read
              {again > 0 && (
                <small>
                  <span>, </span>
                  {again * 2 > e.reading ? "mostly" : "with"} earlier messages
                </small>
              )}
            </>
          )}
        </span>
        <span className="nx-cost-write">
          up to <b className="nx-money">{usd(e.writing)}</b> to answer
          <Icon name="down" size={13} />
        </span>
      </button>

      {/* The amounts change with every key, so a screen reader gets words that don't. */}
      <p className="sr-only" role="status">
        {blocked ||
          (tooDear
            ? "There isn’t enough left to read this."
            : mayStop
              ? "The budget may run out before the reply ends."
              : "")}
      </p>
      {warning && (
        <div className="nx-cost-warning">
          <p>{warning}</p>
          {tooDear && onFresh && mine.reading < left && (
            <button type="button" onClick={onFresh}>
              Start a new chat
            </button>
          )}
          {mayStop && onMaxOutput && lower && (
            <button type="button" onClick={() => onMaxOutput(lower)}>
              Limit it to {whole(lower)}
            </button>
          )}
          {fix && (
            <button type="button" onClick={fix.run}>
              {fix.label}
            </button>
          )}
        </div>
      )}

      <div id={id} className="nx-cost-more" hidden={!open}>
        <dl>
          <Row
            swatch="is-reading"
            label="Your message"
            detail={`${whole(mine.inputTokens)} tokens at ${rate(m.input)}`}
            amount={m.input === 0 ? "Free" : usd(mine.reading)}
          />
          {context > 0 && (
            <Row
              swatch="is-again"
              label="Earlier messages, sent again"
              detail={`${whole(context)} tokens at ${rate(e.cachedTokens ? (m.cached ?? m.input) : m.input)}`}
              amount={free ? "Free" : usd(again)}
            >
              The model starts from nothing each time, so the whole chat goes with every message.
              {m.cached !== null && m.cached < m.input && (
                <>
                  {" "}
                  {e.cachedTokens
                    ? `${m.name} charges less for that part.`
                    : `${m.name} charges less for that part once it reaches ${whole(m.cacheMin ?? 0)} tokens.`}
                </>
              )}
              {onFresh && !free && (
                <button type="button" onClick={onFresh}>
                  Start a new chat to drop them
                </button>
              )}
            </Row>
          )}
          <Row
            swatch="is-writing"
            label="The reply"
            detail={`up to ${whole(maxOutput)} tokens at ${rate(m.output)}`}
            amount={usd(e.writing)}
          >
            {onMaxOutput && (
              <span className="nx-cost-limit">
                <input
                  type="range"
                  min={0}
                  max={steps.length - 1}
                  step={1}
                  value={at}
                  aria-label="Reply limit"
                  aria-valuetext={`${whole(maxOutput)} tokens, about ${words(maxOutput)} words`}
                  style={{ ["--at" as string]: steps.length > 1 ? at / (steps.length - 1) : 1 }}
                  onChange={(event) => onMaxOutput(steps[Number(event.target.value)])}
                />
                <span>
                  {whole(maxOutput)} tokens, about {words(maxOutput)} words
                </span>
              </span>
            )}
            {m.thinks ? "Thinking counts too. " : ""}If the reply ends sooner, you pay less.
          </Row>
        </dl>
        <p className="nx-cost-most">
          <span>At most</span>
          <b className="nx-money">{usd(e.most)}</b>
        </p>
        <p className="nx-cost-foot">Prices are per 1M tokens. A token is about four letters.</p>
      </div>
    </div>
  );
}

function Row({
  swatch,
  label,
  detail,
  amount,
  children,
}: {
  swatch: string;
  label: string;
  detail: string;
  amount: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="nx-cost-row">
      <dt>
        <i className={swatch} aria-hidden="true" />
        {label}
      </dt>
      <dd className="nx-cost-detail">{detail}</dd>
      <dd className="nx-money">{amount}</dd>
      {children && <dd className="nx-cost-note">{children}</dd>}
    </div>
  );
}
