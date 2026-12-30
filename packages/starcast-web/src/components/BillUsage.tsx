import { useMemo, useRef, useState } from "react";
import { type Attempt, CLIENTS, type Client } from "../lib/activity.js";
import { type BillFilter, type UsageDimension, billed, billGroups, dateRange, exactNusd } from "../lib/activity_views.js";
import { TOOLS } from "../lib/selection.js";
import { number, percent, plural, shorten } from "./format.js";
import { Icon } from "./StarcastIcon.js";

export const clientName = (id: Client) => id === "web" ? "Web" : id === "desktop" ? "Desktop" : TOOLS[id].name;

const dimensions = { model: "Model", seller: "Seller", client: "Client", day: "UTC day" };
function label({ by, key }: BillFilter) {
  if (by === "client") {
    const id = CLIENTS.find(value => value === key);
    if (id) return clientName(id);
  }
  return key || "Unknown seller";
}

type Dates = { from: string; to: string };

export function DateShortcuts({ dates, change }: { dates: Dates; change: (range: Dates) => void }) {
  const now = Date.now();
  return <div className="segmented bill-dates" role="group" aria-label="Request dates">
    {([7, 30, 90] as const).map(days => {
      const { from, to } = dateRange(days, now);
      return <button key={days} type="button" aria-pressed={from === dates.from && to === dates.to}
        aria-label={`Last ${days} days (UTC)`} onClick={() => change(dateRange(days, Date.now()))}>{days} days</button>;
    })}
    <button type="button" aria-pressed={!dates.from && !dates.to}
      onClick={() => change({ from: "", to: "" })}>All dates</button>
  </div>;
}

export function ActiveBillFilter({ group, clear }: { group: BillFilter; clear: () => void }) {
  return <div className="bill-filter">
    <span>Bills only · {dimensions[group.by]} · {label(group)}</span>
    <button type="button" className="text-link" onClick={clear}>Clear group</button>
  </div>;
}

/** Derived from the same device records as the export. Shared channels may have many different bills. */
export function BillUsage({ entries, totals, select }: {
  entries: Attempt[]; totals: ReturnType<typeof billed>; select: (group: BillFilter) => void;
}) {
  const [by, set] = useState<UsageDimension>("model");
  const [limit, show] = useState(8);
  const [open, toggle] = useState(false);
  const section = useRef<HTMLDetailsElement>(null);
  const rows = useMemo(() => open ? billGroups(entries, by) : [], [entries, by, open]);
  const { count, input, read, write, output, reasoning, sum } = totals;
  return <details className="history-ledger bill-usage" ref={section} onToggle={e => toggle(e.currentTarget.open)}>
    <summary>Spending and token usage</summary>
    <div className="usage-tools">
      <div className="segmented" role="group" aria-label="Group bills by">
        {(["model", "seller", "client", "day"] as const).map(key => <button type="button" key={key}
          aria-pressed={by === key} onClick={() => { set(key); show(8); }}>{dimensions[key]}</button>)}
      </div>
      <span role="status">{plural(count, "bill")} · {exactNusd(sum)} USDC</span>
    </div>
    {count === 0 ? <p>No verified bills match these filters.</p> : <>
      <dl className="usage-mix">
        <div><dt>Total input</dt><dd>{number(input)}</dd></div>
        <div><dt>Cache reads</dt><dd>{number(read)}{input > 0 && <span> · {percent(read / input)}</span>}</dd></div>
        <div><dt>Cache writes</dt><dd>{number(write)}</dd></div>
        <div><dt>Total output</dt><dd>{number(output)}</dd></div>
        <div><dt>Reasoning</dt><dd>{number(reasoning)}</dd></div>
      </dl>
      <p>Input includes cache reads and writes. Output includes reasoning. Select a group to see its bills.</p>
      <ol aria-label="Bill groups" className="usage-rows">
        {rows.slice(0, limit).map(row => {
          const name = label(row);
          const share = sum ? Number(row.sum * 10_000n / sum) / 100 : 0;
          return <li key={row.key}>
            <button type="button" onClick={() => {
              if (section.current) section.current.open = false;
              select({ by, key: row.key });
            }}>
              <span className="usage-label">
                <strong>{by === "seller" && row.key ? <><span aria-hidden="true">{shorten(name, 10, 8)}</span>
                  <span className="sr-only">{name}</span></> : name}</strong>
                <span aria-hidden="true" className="usage-share"><span style={{ width: share + "%" }} /></span>
              </span>
              <span>{plural(row.count, "bill")}</span>
              <span>{number(row.input)} in · {number(row.output)} out
                <small>{number(row.read)} cached reads · {number(row.write)} writes</small></span>
              <strong>{exactNusd(row.sum)} USDC</strong>
              <Icon name="down" className="forward" size={14} />
            </button>
          </li>;
        })}
      </ol>
      {rows.length > limit && <button type="button" className="text-link"
        onClick={() => show(limit + 20)}>Show more groups ({number(rows.length - limit)} left)</button>}
      <p>Each bar shows a share of the filtered total. This includes imported bills checked on this device.</p>
    </>}
  </details>;
}
