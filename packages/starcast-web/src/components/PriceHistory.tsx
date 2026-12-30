import { useEffect, useMemo, useRef, useState } from "react";
import { services } from "../hooks/services.js";
import type { Attempt } from "../lib/activity.js";
import { exactNusd } from "../lib/activity_views.js";
import { HttpError } from "../lib/http.js";
import { providerName } from "../lib/market.js";
import { type PriceHistory, compareBills, exportComparison } from "../lib/price_history.js";
import { downloadJson } from "./download.js";
import { dateTime, number, rate, shorten } from "./format.js";
import { CopyValue, Notice } from "./ui.js";
import "../styles/price-history.css";

/** Public reads are explicit. Opening Activity never sends its list of models to a server. */
function usePublicPrices(model: string, seller?: string) {
  const [history, setHistory] = useState<PriceHistory>();
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  async function load() {
    active.current?.abort();
    const request = active.current = new AbortController();
    setHistory(undefined);
    setFailure("");
    setBusy(true);
    try {
      const data = await services().directory.getHistory(model, seller, request.signal);
      if (!request.signal.aborted) setHistory(data);
    } catch (error) {
      if (!request.signal.aborted) setFailure(error instanceof HttpError && error.status === 404 ?
        "Price history unavailable. No past prices were returned for this model." :
        "We couldn’t verify past prices. Try again later.");
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }
  return { history, control: <>
    <button type="button" className="text-link" disabled={busy} onClick={() => void load()}>
      {busy ? "Checking signatures…" : history || failure ? "Refresh price history" : "Load price history"}
    </button>
    {failure && <Notice tone="warning">{failure}</Notice>}
    {history && !history.rows.length && <p role="status">No past offers for this model.</p>}
    {history && (history.truncated || history.more) && <p className="warning">Some older offers may be missing.</p>}
  </> };
}

export function OfferHistory({ model, seller }: { model: string; seller: string }) {
  const { history, control } = usePublicPrices(model, seller);
  return <section className="drawer-section price-history">
    <h3>Past listings</h3>
    <p>Repeated offers at the same price may be hidden.</p>
    {control}
    {history && history.rows.length > 0 && <ol aria-label="Signed price history">
      {history.rows.map(row => {
        const o = row.offering;
        const rates = o.pricing_nusd;
        const long = rates.long_context;
        const details = [row.encrypted && "Encrypted", providerName(o)].filter(Boolean).join(" · ");
        return <li key={row.revision}>
          <strong>{dateTime(row.observed)} · #{row.revision}</strong>
          {details && <p>{details}</p>}
          <p>{rate(rates.input)} in · {rate(rates.output)} out per 1M</p>
          <details>
            <summary>Limits and rates</summary>
            <p>{number(o.context_length)} context · {number(o.max_output_tokens)} max output</p>
            <p>Cache reads {rate(rates.cache_read)} · writes {rate(rates.cache_write)} per 1M</p>
            {long && <p>Above {number(rates.long_context_threshold)} input tokens, {rate(long.input)} in,
              {" "}{rate(long.output)} out, {rate(long.cache_read)} read and {rate(long.cache_write)} write per 1M.</p>}
            <p>Signed {dateTime(row.issued)} · Valid until {dateTime(row.expires)}</p>
            <CopyValue label="offer hash" value={row.version} />
          </details>
        </li>;
      })}
    </ol>}
  </section>;
}

const reasons = {
  same_seller: "Same seller", missing_tier: "Missing seller or service details",
  other_tier: "Different service tier", no_rate: "No valid price at the time",
  overlap: "Overlapping prices", zero: "Comparison price was zero",
} as const;

function RateComparison({ entries, model }: { entries: Attempt[]; model: string }) {
  const { history, control } = usePublicPrices(model);
  const [seller, pick] = useState("");
  const sellers = useMemo(() => new Map(history?.rows.map(row => [row.sellerPk, row.sellerAddress])), [history]);
  const comparison = useMemo(() => history && sellers.has(seller) ? compareBills(entries, history, seller) : null,
    [entries, history, seller, sellers]);
  const points = comparison?.basisPoints;
  const distance = points == null ? 0n : points < 0n ? -points : points;
  const percentage = distance ? ` (${distance / 100n}.${String(distance % 100n).padStart(2, "0")}%)` : "";
  return <>
    {control}
    {!!sellers.size && <label>Compare with seller
      <span className="select-shell">
        <select aria-label="Comparison seller" value={sellers.has(seller) ? seller : ""} onChange={e => pick(e.target.value)}>
          <option value="">Choose a seller</option>
          {[...sellers].map(([key, address]) => <option value={key} key={key}>{shorten(address, 12, 10)}</option>)}
        </select>
      </span>
    </label>}
    {history && comparison && <div aria-live="polite" className="price-comparison">
      <CopyValue label="reference seller" value={sellers.get(seller)!} />
      <p>Matched {comparison.matched} of {comparison.total} bills · Prices as of {dateTime(history.observedAt)}</p>
      {comparison.total > comparison.matched && <details>
        <summary>Excluded bills ({comparison.total - comparison.matched})</summary>
        <ul>{(Object.keys(reasons) as (keyof typeof reasons)[]).map(key =>
          comparison.excluded[key] ? <li key={key}>{reasons[key]} · {comparison.excluded[key]}</li> : null)}</ul>
      </details>}
      {points == null ? <p>No comparable price for these requests.</p> : <>
        <strong>{comparison.difference === 0n ? "Same cost" :
          `${exactNusd(comparison.difference < 0n ? -comparison.difference : comparison.difference)} USDC ${comparison.difference > 0n ? "less" : "more"}${percentage}`}</strong>
        <p>Billed {exactNusd(comparison.actual)} · Other seller {exactNusd(comparison.baseline)} USDC</p>
        <p>The percentage compares your total with the other seller’s total. That seller may have been offline or offered different cache discounts.</p>
      </>}
      {!!comparison.rates.length && <details>
        <summary>Prices used</summary>
        <ol>{comparison.rates.map(r => <li key={r.version + r.validFrom}>
          <p>{dateTime(r.validFrom / 1000)} – {dateTime(r.validUntil / 1000)}</p>
          <CopyValue label="reference hash" value={r.version} />
        </li>)}</ol>
      </details>}
      <button type="button" className="text-link" onClick={() => downloadJson("starcast-comparison.json",
        exportComparison(history, comparison))}>Export comparison</button>
    </div>}
  </>;
}

export function ComparePrices({ entries }: { entries: Attempt[] }) {
  const [choice, set] = useState("");
  const names = useMemo(() => [...new Set(entries.filter(e => e.bill && e.stage !== "disputed").map(e => e.serviceId))].sort(), [entries]);
  const model = names.includes(choice) ? choice : names.length === 1 ? names[0] : "";
  if (!names.length) return null;
  return <details className="history-ledger price-history">
    <summary>Compare billed usage</summary>
    <p>See what another seller would have charged for the same tokens and service at the time. We send only the model ID to the directory.</p>
    <p>We skip bills when the provider is unknown, the seller is the same, or the comparison price is missing, expired or zero.</p>
    <label>Model
      <span className="select-shell">
        <select aria-label="Comparison model" value={model} onChange={e => set(e.target.value)}>
          {names.length > 1 && <option value="">Choose a model</option>}
          {names.map(name => <option key={name}>{name}</option>)}
        </select>
      </span>
    </label>
    {model && <RateComparison key={model} entries={entries} model={model} />}
  </details>;
}
