import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { Icon } from "../../components/Icon";
import { usePhone } from "../race/usePhone";
import { paths } from "../route";
import { models, raceable, rate, usd } from "../sim";
import {
  DAYS,
  presets,
  price,
  sameHabit,
  sorted,
  typical,
  WORDS_PER_TOKEN,
  type Habit,
  type Priced,
  type SortKey,
} from "./usage";
import "./pricing.css";

const Stop = () => <i className="nx-price-dot" aria-hidden="true" />;

/** A number you can type over, sitting in a sentence. */
function Blank({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
}) {
  // While you type, show exactly what you typed. An empty blank counts as zero.
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? Math.round(value).toLocaleString("en-US");
  return (
    <input
      className="nx-price-blank"
      aria-label={label}
      inputMode="numeric"
      autoComplete="off"
      maxLength={7}
      style={{ width: `${Math.max(1, text.length)}ch` }}
      value={text}
      onFocus={(event) => {
        setDraft(String(Math.round(value)));
        const input = event.currentTarget;
        requestAnimationFrame(() => input.select());
      }}
      onBlur={() => setDraft(null)}
      onChange={(event) => {
        const digits = event.target.value.replace(/\D/g, "").replace(/^0+(?=\d)/, "");
        setDraft(digits);
        onChange(Number(digits));
      }}
      onKeyDown={(event) => {
        const step = { ArrowUp: 1, ArrowDown: -1 }[event.key];
        if (event.key === "Enter") event.currentTarget.blur();
        if (!step) return;
        event.preventDefault();
        const now = Math.round(value);
        const size = now >= 1000 ? 100 : now >= 100 ? 10 : now >= 10 ? 5 : 1;
        const next = Math.min(9_999_999, Math.max(0, now + step * size));
        setDraft(String(next));
        onChange(next);
      }}
    />
  );
}

/** Slides rows to their new places when the order changes. */
function useReorder(box: RefObject<HTMLElement | null>, order: string) {
  const tops = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const base = el.getBoundingClientRect().top;
    const next = new Map<string, number>();
    for (const row of el.querySelectorAll<HTMLElement>("[data-row]")) {
      const id = row.dataset.row!;
      const top = row.getBoundingClientRect().top - base;
      next.set(id, top);
      const before = tops.current.get(id);
      if (before === undefined || Math.abs(before - top) < 1 || still) continue;
      row.animate([{ transform: `translateY(${before - top}px)` }, { transform: "none" }], {
        duration: 420,
        easing: "cubic-bezier(0.2, 0.78, 0.2, 1)",
      });
    }
    tops.current = next;
  }, [box, order]);
}

function Bar({ bill, most }: { bill: NonNullable<Priced["bill"]>; most: number }) {
  return (
    <span
      className="nx-price-bar"
      aria-hidden="true"
      style={
        {
          "--of": most ? bill.month / most : 0,
          "--reading": `${bill.reading * 100}%`,
          "--thinking": `${(bill.reading + bill.thinking) * 100}%`,
        } as CSSProperties
      }
    >
      <i />
    </span>
  );
}

const columns: { key: SortKey | null; name: string }[] = [
  { key: "name", name: "Model" },
  { key: null, name: "Can dispute" },
  { key: "input", name: "Read" },
  { key: "cached", name: "From cache" },
  { key: "output", name: "Write" },
];

function Table({
  rows,
  most,
  sort,
  onSort,
  message,
}: {
  rows: Priced[];
  most: number;
  sort: { key: SortKey; down: boolean };
  onSort: (key: SortKey) => void;
  message: string;
}) {
  const body = useRef<HTMLTableSectionElement>(null);
  useReorder(body, rows.map((r) => r.model.id).join());
  const head = (key: SortKey | null, name: ReactNode, className = "") => (
    <th
      key={String(name)}
      scope="col"
      className={className}
      aria-sort={key && sort.key === key ? (sort.down ? "descending" : "ascending") : undefined}
    >
      {key ? (
        <button type="button" onClick={() => onSort(key)}>
          {name}
          <Icon name="arrowDown" size={12} />
        </button>
      ) : (
        name
      )}
    </th>
  );
  return (
    <table className="nx-price-table">
      <caption className="sr-only">Prices for {rows.length} models, and what your messages would cost</caption>
      <thead>
        <tr>
          {columns.map((c) => head(c.key, c.name, c.key && c.key !== "name" ? "is-number" : ""))}
          {head(null, message, "is-number is-first")}
          {head(null, "A day", "is-number")}
          {head("month", "A month", "is-number is-month")}
        </tr>
      </thead>
      <tbody ref={body}>
        {rows.map(({ model, bill }) => (
          <tr key={model.id} data-row={model.id} className={model.tier === "checkable" ? "is-checkable" : ""}>
            <th scope="row">
              {model.name} <small>{model.maker}</small>
            </th>
            <td className="nx-price-dispute">
              {model.tier === "checkable" ? (
                <>
                  <Icon name="proof" size={15} /> Yes
                </>
              ) : (
                "No"
              )}
            </td>
            <td className="is-number">{rate(model.input)}</td>
            <td className="is-number">
              {model.cached === null ? <span className="nx-price-same">same</span> : rate(model.cached)}
            </td>
            <td className="is-number">{rate(model.output)}</td>
            {bill ? (
              <>
                <td className="is-number is-first">{usd(bill.message)}</td>
                <td className="is-number">{usd(bill.day)}</td>
                <td className="is-month">
                  <span>
                    <Bar bill={bill} most={most} />
                    <b>{usd(bill.month)}</b>
                  </span>
                </td>
              </>
            ) : (
              <td colSpan={3} className="nx-price-long">
                These messages are too long for it
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function List({ rows, most, message }: { rows: Priced[]; most: number; message: string }) {
  const box = useRef<HTMLUListElement>(null);
  useReorder(box, rows.map((r) => r.model.id).join());
  return (
    <ul ref={box} className="nx-price-list">
      {rows.map(({ model, bill }) => (
        <li key={model.id} data-row={model.id} className={model.tier === "checkable" ? "is-checkable" : ""}>
          <details>
            <summary>
              <span className="nx-price-name">
                <b>{model.name}</b>
                <small>
                  {model.maker}
                  {model.tier === "checkable" && ", can be disputed"}
                </small>
              </span>
              {bill ? (
                <span className="nx-price-total">
                  <b>{usd(bill.month)}</b>
                  <small>a month</small>
                </span>
              ) : (
                <small className="nx-price-long">Too long for it</small>
              )}
              <Icon name="down" size={14} />
              {bill && <Bar bill={bill} most={most} />}
            </summary>
            <dl>
              {bill && (
                <>
                  <div>
                    <dt>{message}</dt>
                    <dd>{usd(bill.message)}</dd>
                  </div>
                  <div>
                    <dt>A day</dt>
                    <dd>{usd(bill.day)}</dd>
                  </div>
                </>
              )}
              <div>
                <dt>To read 1M tokens</dt>
                <dd>{rate(model.input)}</dd>
              </div>
              <div>
                <dt>From cache</dt>
                <dd>{model.cached === null ? "same" : rate(model.cached)}</dd>
              </div>
              <div>
                <dt>To write 1M tokens</dt>
                <dd>{rate(model.output)}</dd>
              </div>
              <div>
                <dt>Can you dispute it?</dt>
                <dd>{model.tier === "checkable" ? "Yes" : "No, it’s resold"}</dd>
              </div>
            </dl>
          </details>
        </li>
      ))}
    </ul>
  );
}

export default function PricingView() {
  const [habit, setHabit] = useState<Habit>(typical);
  const [unit, setUnit] = useState<"words" | "tokens">("words");
  const [sort, setSort] = useState<{ key: SortKey; down: boolean }>({ key: "month", down: false });
  const priced = useMemo(() => models.map((m) => price(m, habit)), [habit]);
  const rows = useMemo(() => sorted(priced, sort.key, sort.down), [priced, sort]);
  const able = useMemo(() => sorted(priced, "month", false).filter((r) => r.bill), [priced]);
  const [cheap, dear] = [able[0], able.at(-1)];
  const most = dear?.bill?.month ?? 0;
  const isTypical = sameHabit(habit, typical);
  const message = isTypical ? "A typical message" : "Your message";
  const small = usePhone();
  const words = unit === "words";
  const size = (key: "read" | "write" | "hidden" | "again", label: string) => (
    <Blank
      label={`${label}, in ${unit}`}
      value={words ? habit[key] * WORDS_PER_TOKEN : habit[key]}
      onChange={(n) => setHabit({ ...habit, [key]: words ? n / WORDS_PER_TOKEN : n })}
    />
  );

  return (
    <div className="nx-page nx-price">
      <header>
        <h1>
          Fill in the blanks, see your month
          <Stop />
        </h1>
        <p>{models.length} models, paid by the token. Change a number and every price below follows.</p>
      </header>

      <section className="nx-price-ask" aria-label="Your messages">
        <div className="nx-price-tools">
          <div role="group" aria-label="Start from">
            {presets.map((p) => (
              <button
                key={p.name}
                type="button"
                aria-pressed={sameHabit(habit, p.habit)}
                onClick={() => setHabit(p.habit)}
              >
                {p.name}
              </button>
            ))}
          </div>
          <div role="group" aria-label="Count in" className="nx-price-unit">
            {(["words", "tokens"] as const).map((u) => (
              <button key={u} type="button" aria-pressed={unit === u} onClick={() => setUnit(u)}>
                {u === "words" ? "Words" : "Tokens"}
              </button>
            ))}
          </div>
        </div>
        <p className="nx-price-sentence">
          I send{" "}
          <Blank
            label="Messages a day"
            value={habit.messages}
            onChange={(messages) => setHabit({ ...habit, messages })}
          />{" "}
          messages a day, {size("read", "Length of a message")} {unit} each, and get{" "}
          {size("write", "Length of a reply")} {unit} back.
        </p>
        <p className="nx-price-also">
          Models that think first add {size("hidden", "Hidden thinking")} hidden {unit} I pay for but never
          see. Each message sends {size("again", "Earlier conversation sent again")} {unit} of earlier
          conversation again.
        </p>
        <p className="nx-price-answer" role="status">
          {!cheap ? (
            "No model here can take a message that long."
          ) : most === 0 ? (
            "That costs nothing."
          ) : (
            <>
              That is <b>{usd(cheap.bill!.month)}</b> a month with {cheap.model.name}, or{" "}
              <b>{usd(most)}</b> with {dear!.model.name}.
            </>
          )}
        </p>
      </section>

      <div className="nx-price-bar-row">
        <p className="nx-price-legend">
          <span>
            <i className="is-reading" /> Reading
          </span>
          <span>
            <i className="is-hidden" /> Hidden thinking
          </span>
          <span>
            <i className="is-words" /> Writing
          </span>
        </p>
        <p className="nx-price-per">Read, cache and write are dollars per 1M tokens.</p>
        <div className="nx-price-order" role="group" aria-label="Order">
          {(
            [
              ["month", "Cheapest first"],
              ["name", "A to Z"],
            ] as const
          ).map(([key, name]) => (
            <button
              key={key}
              type="button"
              aria-pressed={sort.key === key && !sort.down}
              onClick={() => setSort({ key, down: false })}
            >
              {name}
            </button>
          ))}
        </div>
      </div>
      <p className="nx-price-live">
        <Icon name="info" size={16} />
        <span>
          The live app charges only for the words it sends back. Charging for reading and hidden thinking is new here.
        </span>
      </p>

      {small ? (
        <List rows={rows} most={most} message={message} />
      ) : (
        <Table
          rows={rows}
          most={most}
          message={message}
          sort={sort}
          onSort={(key) => setSort({ key, down: sort.key === key && !sort.down })}
        />
      )}

      <div className="nx-price-notes">
        <p>
          <b>A typical message</b> here is {Math.round(typical.read * WORDS_PER_TOKEN)} words in and{" "}
          {Math.round(typical.write * WORDS_PER_TOKEN)} words back, plus{" "}
          {Math.round(typical.hidden * WORDS_PER_TOKEN)} hidden words on models that think first. That is our
          own example, not an average. Real replies vary.
        </p>
        <p>
          <b>A token</b> is about three quarters of a word. A month is {DAYS} days. “Same” means there is no
          lower price for text the model has just read.
        </p>
        <p>
          <b>Disputes.</b> You can challenge the arithmetic behind a Qwen3 30B reply, and get your money back
          if the provider got it wrong. The other {models.length - 1} models are resold. You sign what you
          paid, but you can’t dispute the reply.
        </p>
        <p>
          <b>Speed</b> has only been measured for {raceable.length} models. <a href={paths.race}>Race them</a>
        </p>
      </div>
    </div>
  );
}
