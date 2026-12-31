import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DirectoryHook, DirectoryOffering, FreeRelayHook, RelayModel } from "../hooks/index.js";
import { services } from "../hooks/services.js";
import { ACTIVITY_PREFIX } from "../lib/chat_history.js";
import { byModel, evaluateMarket, exactUsdc, exclusion, type MarketRow, pricePlan, providerName,
  restrictions, SHORT_CHAT } from "../lib/market.js";
import { filterMainnetModels, MAINNET_ONLY_MODELS, type MainnetOnlyModel } from "../lib/mainnet_catalog.js";
import { FILTERS, MARKET_SOURCES, type Filter, type MarketLink, type Route, marketLink, publicLink, rulesFor } from "../lib/navigation.js";
import { CostEstimator, editPlan, readPlan } from "./CostEstimator.js";
import { useOfferTime } from "./clock.js";
import { fleetStats, scoreOf, type Telemetry } from "./fleet.js";
import { compact, dateTime, filterLabel, number, percent, plural, pretty, rate, shorten } from "./format.js";
import { matches, relayMatches } from "./ModelPicker.js";
import { NodeDrawer } from "./NodeDrawer.js";
import { PriceSpeed } from "./PriceSpeed.js";
import { freeChoices } from "./relayWords.js";
import { FreeModelRow, freeSavedId, isUncensoredOffering, SaveModel, UncensoredBadge } from "./RelayModels.js";
import { Icon } from "./StarcastIcon.js";
import { CopyButton, Notice, Refresh, SearchField, Spinner } from "./ui.js";

interface ModelsProps {
  route: Route;
  switchSection: (link: string) => void;
  relay: FreeRelayHook;
  directory: DirectoryHook;
  telemetry: Telemetry;
  selected?: string;
  requireE2ee: boolean;
  startChat: (id: string, outputLimit?: number, filters?: Filter[]) => void;
  useTools: (item: DirectoryOffering, choice: MarketLink) => void;
}

const SAVED = ACTIVITY_PREFIX + "watch";
const PAGE = 50;
const COLUMNS = ["Model", "Est. cost", "Context", "Input", "Output", "First token", "Speed"] as const;
type Column = typeof COLUMNS[number] | "Test score";
type List = NonNullable<Route["source"]>;
type Order = { column: Column | "Default"; reversed: boolean };
const defaultOrder: Order = { column: "Default", reversed: false };

function listLink(route: Route) {
  if (route.front) return "#buy";
  const link = marketLink(route);
  return route.source ? link + (link.includes("?") ? "&" : "?") + "section=" + route.source : link;
}

const supportsRelay = (f: Filter) => f === "Tools" || f === "Reasoning";
const ascending = (column: Order["column"]) => !["Context", "Speed", "Test score"].includes(column);
const sortDirection = (order: Order) => ascending(order.column) === order.reversed ? "descending" : "ascending";

function rowPricing({ quote, item }: Pick<MarketRow, "quote" | "item">) {
  const pricing = item.offering.pricing_nusd;
  return (quote.long && pricing.long_context) || pricing;
}

// Preserve the revision at the end of a long model ID. Never collapse two choices to the same label.
function modelLabels(models: Iterable<string>) {
  const owners = new Map<string, string | null>();
  for (const id of models) {
    const label = shorten(id, 20, 12);
    if (label !== id) owners.set(label, owners.has(label) ? null : id);
  }
  return (id: string) => {
    const label = shorten(id, 20, 12);
    return owners.get(label) === id ? label : id;
  };
}

type Listing = MarketRow | RelayModel;

// A legacy response has no snapshot total. Use health from the same refresh only for
// this notice, never to certify a complete snapshot or infer that a seller is absent.
function coverageNotice({ complete, total, health, received, offerings, rejected }: DirectoryHook) {
  if (complete || health?.ok === false) return null;
  const expected = total ?? health?.offeringsListed;
  if (expected !== undefined && expected > offerings.length) {
    return `Loaded ${number(offerings.length)} of ${plural(expected, "offer")}.`;
  }
  if (total === null && expected === received && received === offerings.length && !rejected.length) return null;
  return "Some offers may be missing.";
}

function sorted(rows: Listing[], order: Order, telemetry: Telemetry, bySeller: boolean) {
  // The default keeps seller quotes together. Explicit sorts compare the whole catalog.
  if (order.column === "Default") return rows;
  const column = order.column;
  const value = (row: Listing) => {
    if (!("item" in row)) {
      switch (column) {
        case "Model": return row.name.toLowerCase();
        case "Est. cost": return 0n;
        case "Context": return row.contextTokens;
        default: return null;
      }
    }
    const { item, quote } = row;
    switch (column) {
      case "Model": return bySeller ? item.sellerAddress : item.offering.service_id.toLowerCase();
      case "Est. cost": return quote.expected;
      case "Input": return rowPricing({ item, quote }).input;
      case "Output": return rowPricing({ item, quote }).output;
      case "First token": return item.ttftMs;
      case "Speed": return item.tokensPerSec;
      case "Test score": return scoreOf(item, telemetry.get(item.id));
      case "Context": return item.offering.context_length;
    }
  };
  const sign = sortDirection(order) === "ascending" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const [x, y] = [value(a), value(b)];
    if (x === null || y === null) return Number(x === null) - Number(y === null);
    return x === y ? 0 : x < y ? -sign : sign;
  });
}

function readSaved() {
  try {
    const items: unknown = JSON.parse(services().history.getItem(SAVED) ?? "[]");
    return Array.isArray(items) ? items.filter((value): value is string => typeof value === "string" && (value.length <= 128 || (value.startsWith("@relay:") && value.length <= 135))) : [];
  } catch { return []; }
}

/** Keep filters, the selected quote, scroll position and keyboard target when the buyer comes back. */
export function Models({ route, switchSection, relay, directory, telemetry, selected, requireE2ee, startChat, useTools }: ModelsProps) {
  const visible = route.view === "market";
  const model = visible ? route.model : undefined;
  const [fields, change] = useState(() => editPlan(SHORT_CHAT));
  const [wanted, setWanted] = useState<Filter[]>([]);
  const [search, setSearch] = useState("");
  const [list, showList] = useState<List>("all");
  const [showFilters, setShowFilters] = useState(false);
  const [showRates, setShowRates] = useState(false);
  const [order, setOrder] = useState<Order>(defaultOrder);
  const [pagination, paginate] = useState<{ key: string; limit: number }>();
  const pageKey = JSON.stringify([search, list, wanted, order]);
  const limit = pagination?.key === pageKey ? pagination.limit : PAGE;
  const showMore = () => paginate({ key: pageKey, limit: limit + PAGE });
  const [saved, setSaved] = useState<string[]>([]);
  const now = useOfferTime(visible ? directory.offerings : []);
  const scroll = useRef(0);
  const manual = useRef<{
    fields: typeof fields; wanted: Filter[]; search: string; list: List; order: Order;
    showFilters: boolean; showRates: boolean; scroll: number; pagination: typeof pagination;
  } | null>(null);
  const page = useRef<HTMLDivElement>(null);
  const allModels = useRef<HTMLButtonElement>(null);
  const lastRoute = useRef<Route | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const origin = useRef<{ scroll: number; focus: HTMLElement | null; id: string; href: string } | null>(null);
  const [inspected, inspect] = useState<string>();
  const [notice, setNotice] = useState("");
  const { offerings, health, loading, error, rejected } = directory;
  const { plan, outputLimit } = useMemo(() => readPlan(fields), [fields]);
  const free = list === "free" && !model;
  const includeFree = !model && list !== "paid" && !route.invalid;
  const front = route.front && (list === "paid" || list === "all");
  const noSaved = !model && list === "saved" && !saved.length;
  const rateSort = ["Input", "Output", "First token"].includes(order.column);
  const visibleSearch = model ? "" : search;
  const rules = rulesFor(wanted, requireE2ee);

  useLayoutEffect(() => {
    const previous = lastRoute.current;
    lastRoute.current = route;
    if (!visible) return;
    const from = origin.current;
    const returning = !model && from?.href === listLink(route);
    const linked = route.front || route.plan || route.outputLimit || route.filters || route.source || route.invalid || model;
    if (model && from) {
      // A drill-down keeps the current list, filters and scroll target for Back.
      if (route.plan) change(editPlan(route.plan, route.outputLimit));
    } else if (returning) {
      const original = from.focus?.isConnected ? from.focus :
        Array.from(page.current?.querySelectorAll<HTMLButtonElement>("[data-market-model]") ?? [])
          .find(b => b.dataset.marketModel === from.id);
      (original ?? heading.current)?.focus({ preventScroll: true });
      scroll.current = from.scroll;
    } else if (route.source && previous?.source && marketLink(route) === marketLink(previous)) {
      showList(route.source);
    } else if (linked) {
      // Shared comparisons have their own token counts and requirements. A private search never travels with them.
      manual.current ??= { fields, wanted, search, list, order, showFilters, showRates, pagination, scroll: scroll.current };
      change(editPlan(route.plan ?? SHORT_CHAT, route.outputLimit));
      setWanted(route.filters ?? []);
      setSearch("");
      showList(route.source ?? (route.front ? "paid" : "all"));
      setOrder(defaultOrder);
      paginate(undefined);
      setShowFilters(false);
      setShowRates(false);
      scroll.current = 0;
    } else if (manual.current) {
      const saved = manual.current;
      change(saved.fields);
      setWanted(saved.wanted);
      setSearch(saved.search);
      showList(saved.list);
      setOrder(saved.order);
      paginate(saved.pagination);
      setShowFilters(saved.showFilters);
      setShowRates(saved.showRates);
      scroll.current = saved.scroll;
      manual.current = null;
    }
    if (model) heading.current?.focus({ preventScroll: true });
    else origin.current = null;
    setNotice("");
    inspect(route.model && route.seller ? `${route.seller}/${route.model}` : undefined);
  }, [visible, model, route]);
  // Restoring filters or pagination can grow the list after the first layout.
  useLayoutEffect(() => {
    if (visible && page.current) page.current.scrollTop = model ? 0 : scroll.current;
  }, [visible, model, route, fields, limit]);
  useEffect(() => {
    if (!visible) return;
    const refreshSaved = () => setSaved(readSaved());
    refreshSaved();
    // Activity reloads after the history key is ready and after other tabs update the sealed value.
    const unsubscribe = services().activity.subscribe(refreshSaved);
    return unsubscribe;
  }, [visible]);

  const scope = useMemo(() => offerings.filter(item => model ? item.offering.service_id === model :
    matches(item, visibleSearch) && (list !== "saved" || saved.includes(item.offering.service_id))),
    [offerings, model, visibleSearch, list, saved]);
  const book = useMemo(() => {
    if (!visible || !plan || !outputLimit || free || error || route.invalid) return { eligible: [], excluded: [] };
    return evaluateMarket(scope, rulesFor(wanted, requireE2ee), plan, now, outputLimit);
  }, [visible, plan, outputLimit, free, error, route.invalid, scope, wanted, requireE2ee, now]);
  if (!visible) return null;
  const groups = byModel(book.eligible);
  const modelLabel = modelLabels(groups.keys());
  const measured = book.eligible.filter(row => row.item.tokensPerSec != null);
  const paidRows = model ? book.eligible : Array.from(groups.values(), group => group[0]!);
  const chosen = !model && selected ? book.eligible.find(row => row.item.id === selected) : undefined;
  const separateChoice = chosen && groups.get(chosen.item.offering.service_id)?.[0]?.item.id !== selected ? chosen : null;
  // Seller-only requirements exclude relay entries in a combined comparison.
  const capabilities: readonly Filter[] = free ? FILTERS.filter(supportsRelay) : FILTERS;
  const required = capabilities.filter(f => wanted.includes(f) && !(f === "Encrypted" && requireE2ee));
  const freeRows = includeFree && (free || wanted.every(supportsRelay))
    ? freeChoices(relay).filter(item => relayMatches(item, visibleSearch) &&
      (list !== "saved" || saved.includes(freeSavedId(item))) &&
      (!wanted.includes("Reasoning") || item.takesEffort) && (!wanted.includes("Tools") || item.takesTools))
    : [];
  const showMainnet = !model && !free && !error && !route.invalid && (list === "all" || list === "paid") &&
    (paidRows.length > 0 || freeRows.length > 0) && !!plan;
  const mainnetRows = showMainnet ? filterMainnetModels(MAINNET_ONLY_MODELS, visibleSearch, wanted) : [];
  const rows = sorted([...paidRows, ...freeRows], order, telemetry, !!model);
  const busy = (!free && loading) || (includeFree && relay.loading);
  const onlyFreeRows = free || (freeRows.length > 0 && !paidRows.length);
  const coverage = !free && !loading && !error && coverageNotice(directory);
  const columns = onlyFreeRows ? COLUMNS.slice(0, 3) : COLUMNS;
  const sortOptions = onlyFreeRows ? ["Default", ...columns] :
    [...(freeRows.length ? ["Default"] : []), ...columns, "Test score"];
  const currentColumn = sortOptions.includes(order.column) ? order.column : onlyFreeRows ? "Default" : "Est. cost";
  const fleet = fleetStats(book.eligible.map(r => r.item));
  const node = scope.find(item => item.id === inspected);
  const active = book.eligible.find(row => row.item.id === inspected);
  const choice: MarketLink = { ...(plan && outputLimit ? { plan, outputLimit } : {}), filters: wanted };
  const paused = !!error || route.invalid || !plan || !outputLimit;
  const details = (item: DirectoryOffering): MarketLink => ({ ...choice, model: item.offering.service_id, seller: item.sellerPk });
  function ready(item: DirectoryOffering) {
    if (paused || !plan || !outputLimit || !book.eligible.some(r => r.item.id === item.id)) return false;
    if (restrictions(item, rules, Date.now(), { ...plan, output: outputLimit }).length) {
      setNotice("This offer changed or expired. Refresh to see the latest price and terms.");
      return false;
    }
    return true;
  }
  function chat(item: DirectoryOffering) {
    if (ready(item)) startChat(item.id, outputLimit!, wanted);
  }
  function showModel(item: DirectoryOffering) {
    if (model) { inspect(item.id); return; }
    origin.current = { scroll: page.current?.scrollTop ?? 0, focus: document.activeElement as HTMLElement,
      id: item.offering.service_id, href: listLink(route) };
    location.hash = marketLink({ ...choice, model: item.offering.service_id });
  }
  function selectList(source: List) {
    if (!route.source) {
      showList(source);
      return;
    }
    switchSection(listLink({ ...route, source }));
  }
  function toggleSaved(id: string) {
    const next = saved.includes(id) ? saved.filter(value => value !== id) : [id, ...saved].slice(0, 200);
    setSaved(next);
    services().history.setItem(SAVED, JSON.stringify(next));
  }
  function toggle(filter: Filter) {
    setWanted(old => old.includes(filter) ? old.filter(f => f !== filter) : [...old, filter]);
  }
  const reset = () => {
    setSearch("");
    setWanted([]);
    change(editPlan(SHORT_CHAT));
    if (route.filters || route.plan || route.outputLimit) location.replace(front ? "#buy" : marketLink({ model }));
  };
  const freshness = directory.fetchedAt ? `Updated ${dateTime(Math.floor(directory.fetchedAt / 1000))}` : "Loading offers…";
  const example = paused ? undefined : book.eligible[0];

  return (
    <div className="page-scroll" ref={page} onScroll={event => { if (!model) scroll.current = event.currentTarget.scrollTop; }}>
      <section className="page models-page" aria-labelledby="models-title" data-rates={showRates || rateSort}>
        {model && <a href={origin.current?.href ?? "#market"} className="text-link market-back"><Icon name="send" size={15} />Back to market</a>}
        <div className="page-title">
          <div>
            <h1 id="models-title" ref={heading} tabIndex={-1} data-long={model && modelLabel(model) !== model}>
              {model ?? (front ? <>Price a <em>request</em></> : "Market")}
            </h1>
            {model ? <div className="model-actions">
              <button className="btn compact" type="button" aria-pressed={saved.includes(model)} onClick={() => toggleSaved(model)}>
                {saved.includes(model) ? "Remove from saved" : "Save model"}
              </button>
              <CopyButton text="Copy ID" label="ID" value={model} />
              {plan && <CopyButton text="Copy link" label="link" value={publicLink({ ...choice, model }, location)} />}
            </div> : front ? (
              <p className="market-quote">{example ?
                <><strong>{exactUsdc(example.quote.expectedStroops)} test USDC</strong> on{" "}
                  <span title={example.item.offering.service_id}>{modelLabel(example.item.offering.service_id)}</span></> :
                loading ? "Checking prices…" : !plan ? "Check the token counts for an estimate." :
                  paused ? "Pricing unavailable." : "No matching offer for this request."}</p>
            ) : <p>Compare models, prices and daily limits.</p>}
          </div>
        </div>
        {route.invalid && <Notice>This link doesn’t include a valid offer. <a className="text-link" href="#market" onClick={reset}>Start a new comparison</a></Notice>}
        {notice && <Notice tone="warning">{notice}</Notice>}
        {!free && error && <Notice>{error} {offerings.length > 0 && "These offers may be out of date. Refresh before choosing."}
          <button type="button" className="text-link" disabled={loading} onClick={() => void directory.refresh()}>Try again</button>
        </Notice>}
        {!free && health && !health.ok && <Notice tone="warning">The seller directory is having trouble. Some offers may be missing.</Notice>}
        {front && !error && !route.invalid && <div className="market-example">
          <button className="btn primary" type="button" disabled={!example}
            onClick={() => { if (example && ready(example.item)) showModel(example.item); }}>
            Compare sellers<Icon name="send" size={15} />
          </button>
          <button type="button" className="text-link" disabled={!example?.item.supportsE2ee}
            onClick={() => { if (example?.item.supportsE2ee && ready(example.item)) useTools(example.item, details(example.item)); }}>Set up an API client</button>
          <details>
            <summary>How pricing works<Icon name="down" size={13} /></summary>
            <p>You can compare prices without a wallet. {example && plan ?
              <>This estimate uses {number(plan.total_input)} input and {number(plan.output)} output tokens at this seller’s rates.
                Without a cache discount, you’d pay {exactUsdc(example.quote.coldStroops)} test USDC.</> :
              "Adjust the token counts or filters to find a seller."}
              {" "}Before you send, you can check the maximum charge and how much USDC will be held.</p>
            <p><a className="text-link" href="#activity/network">See network activity</a></p>
          </details>
        </div>}
        {!model && <div className="page-tabs market-tabs" role="group" aria-label="Market sources">
          {MARKET_SOURCES.map(source =>
            <button key={source} type="button" ref={source === "all" ? allModels : undefined}
              aria-pressed={list === source} onClick={() => selectList(source)}>
              {source === "all" ? "All" : source === "paid" ? "Paid" : source === "free" ? "Free" : `Saved (${saved.length})`}
            </button>)}
        </div>}
        <div className="market-bar">
          {!model && <SearchField label="Search models, sellers or GPUs"
            placeholder="Search models" value={search} onChange={setSearch} />}
          {!free && <CostEstimator fields={fields} change={change} compactView />}
          <div className="filters">
            <button type="button" className="btn show-market-filters" aria-expanded={showFilters} aria-controls="market-options"
              onClick={() => setShowFilters(!showFilters)}>
              <Icon name="tune" size={15} />Sort &amp; filter{required.length > 0 && ` (${required.length})`}
            </button>
            <Refresh loading={busy} refresh={async () => {
              await Promise.all([!free && directory.refresh(), includeFree && relay.refresh()]);
            }} />
          </div>
          <div id="market-options" hidden={!showFilters}>
            <div className="filter-pills" role="group" aria-label="Required capabilities">
              {capabilities.map(f => f === "Encrypted" && requireE2ee ?
                <span className="inline encrypted-rule" key={f}><Icon name="guard" size={15} />{includeFree ? "Encrypted sellers only" : "Encrypted only"}</span> :
                <button className="pill" type="button" key={f} aria-pressed={required.includes(f)} onClick={() => toggle(f)}>
                  {required.includes(f) && <Icon name="check" size={13} />}{filterLabel(f)}
                </button>)}
            </div>
            <div className="market-sort">
              <span>Sort by</span>
              <label className="select-shell">
                <select aria-label="Sort models by" value={currentColumn} onChange={e => setOrder({ column: e.target.value as Order["column"], reversed: false })}>
                  {sortOptions.map(column => <option key={column} value={column}>{model && column === "Model" ? "Seller" : column}</option>)}
                </select>
                <Icon name="down" size={14} />
              </label>
              {currentColumn !== "Default" && <button type="button" className="icon-btn" aria-label={sortDirection(order) === "ascending" ? "Sort descending" : "Sort ascending"}
                onClick={() => setOrder({ column: currentColumn, reversed: !order.reversed })}><Icon name="up" size={16} className={sortDirection(order)} /></button>}
              {!free && !rateSort && <button className="pill show-rates" type="button" aria-pressed={showRates} onClick={() => setShowRates(!showRates)}>
                {showRates && <Icon name="check" size={12} />}All metrics
              </button>}
            </div>
          </div>
        </div>
        {noSaved ? <div className="empty-list" role="status">
          <h2>No saved models yet</h2>
          <p>Use the bookmark next to a model to save it here.</p>
          <button type="button" className="btn" onClick={() => {
            selectList("all"); allModels.current?.focus();
          }}>Browse all models</button>
        </div> : <>
          {(free || freeRows.length > 0 || !error || offerings.length > 0) && <div className="market-summary">
            <span role="status">{busy && !rows.length ? <span className="inline"><Spinner />Loading models…</span> :
              <>{!model && plural(rows.length, "model")}
                {!free && !freeRows.length && <>{!model && " · "}{plural(fleet.sellers, "seller")}</>}
                {!!freeRows.length && !!paidRows.length && <> · {freeRows.length} free</>}
                {book.excluded.length > 0 && <> · {book.excluded.length} excluded</>}</>}</span>
            {coverage && <span className="coverage warning">{coverage}</span>}
            {paidRows.length > 0 && <span>Estimates in test USDC<span className="rate-unit"> · USD per 1M tokens</span></span>}
          </div>}
          {!busy && (free || !error) && !rows.length && <div className="empty-list" role="status">
            {free ? relay.globalCapReached ? "No free replies left today." :
              !relay.models.length ? "No free models available right now." : <>
                No free models match.
                <button type="button" className="text-link" onClick={() => {
                  setSearch(""); setWanted(old => old.filter(f => !capabilities.includes(f)));
                }}>Clear search and filters</button>
              </> :
              model && !scope.length ? <>This model is no longer listed.
              <a className="text-link" href="#market">Browse paid offers</a></> :
              !model && !scope.length && search ? <>No matches for “{search}”.
                <button type="button" className="text-link" onClick={() => setSearch("")}>Clear search</button></> :
              !scope.length ? <>No {list === "saved" ? "saved models" : "offers"} listed right now.
                <button type="button" className="text-link" onClick={() => void directory.refresh()}>Try again</button></> :
              wanted.includes("Verified TEE") ? <>Starcast can’t verify sellers’ hardware yet. Remove this filter to see offers.
                <button type="button" className="text-link" onClick={() => toggle("Verified TEE")}>Remove hardware filter</button></> :
              <>{!plan ? "Check the token counts to compare offers." : "No offers fit this request."}
                <button type="button" className="text-link" onClick={reset}>Reset filters and tokens</button></>}
          </div>}
          {separateChoice && <button type="button" className="selected-offer" onClick={() => inspect(separateChoice.item.id)}
            aria-haspopup="dialog" title={separateChoice.item.sellerAddress}>
            <span><Icon name="check" size={14} />Selected in Chat</span>
            <span>{modelLabel(separateChoice.item.offering.service_id)} · {shorten(separateChoice.item.sellerAddress)}</span>
            <strong>{exactUsdc(separateChoice.quote.expectedStroops)} test USDC</strong><Icon name="down" size={14} />
          </button>}
          {rows.length > 0 && <table className="market-table" aria-label={model ? "Offers" : "Models"}>
            <thead><tr>
              {columns.map(column => {
                const current = currentColumn === column;
                return (
                  <th key={column} scope="col" aria-sort={current ? sortDirection(order) : undefined}>
                    <button type="button" onClick={() => setOrder({ column, reversed: current && !order.reversed })}>
                      {column === "Model" && model ? "Seller" : column}{current && <Icon name="down" size={12} />}
                    </button>
                  </th>
                );
              })}
              {onlyFreeRows && <th scope="col" colSpan={4}>Limits and features</th>}
              <th aria-label="Actions" scope="col" />
            </tr></thead>
            <tbody>
              {rows.slice(0, limit).map(row => !("item" in row) ?
                <FreeModelRow key={row.id} model={row} relay={relay} chosen={selected === row.id}
                  saved={saved.includes(freeSavedId(row))} toggle={() => toggleSaved(freeSavedId(row))} startChat={startChat} /> :
                <Row key={row.item.id} row={row} paused={paused} detail={!!model} now={now}
                  modelLabel={modelLabel(row.item.offering.service_id)}
                  count={groups.get(row.item.offering.service_id)!.length} chosen={row.item.id === selected}
                  saved={saved.includes(row.item.offering.service_id)} toggle={() => toggleSaved(row.item.offering.service_id)}
                  open={() => showModel(row.item)} chat={() => chat(row.item)} />)}
            </tbody>
          </table>}
          {rows.length > limit && <button className="btn more-rows" onClick={showMore}>
            Show {Math.min(PAGE, rows.length - limit)} more</button>}
          {mainnetRows.length > 0 && plan && <section className="mainnet-section" aria-labelledby="mainnet-only-title">
            <div className="mainnet-head">
              <h2 id="mainnet-only-title">Mainnet only</h2>
              <span>Locked until Mainnet launches · USDC per 1M tokens</span>
            </div>
            <table className="mainnet-table" aria-label="Mainnet only catalog">
              <thead><tr>
                <th scope="col">Model</th>
                <th scope="col">Est. cost</th>
                <th scope="col">Context</th>
                <th scope="col">Input</th>
                <th scope="col">Output</th>
                <th scope="col">Capabilities</th>
                <th aria-label="Status" scope="col" />
              </tr></thead>
              <tbody>
                {mainnetRows.map(item => <MainnetRow key={item.service_id} item={item}
                  quote={pricePlan(plan, item.pricing_nusd)} />)}
              </tbody>
            </table>
          </section>}
          {model && example && <p className="model-fit">
            {rows.length === 1 ? "Only one seller matches. If they go offline, your request stops." :
              "Each chat stays with one seller. Tools can switch to other sellers you approve. Some sellers share equipment or an owner."}
          </p>}
          <div className="more-tools">
            {book.excluded.length > 0 && <details className="more panel">
              <summary><Icon name="info" size={17} />Why we left out {plural(book.excluded.length, "offer")}<Icon name="down" size={14} /></summary>
              <ul className="exclusions">
                {book.excluded.slice(0, limit).map(({ item, reasons }) => <li key={item.id}>
                  <button type="button" className="text-link" onClick={() => inspect(item.id)}>
                    {item.offering.service_id} · {shorten(item.sellerAddress)}</button>
                  <span>{reasons.map(code => exclusion[code]).join(" · ")}</span>
                </li>)}
                {book.excluded.length > limit && <li><button type="button" className="text-link" onClick={showMore}>Show more offers</button></li>}
              </ul>
            </details>}
            {measured.length > 1 && <details className="more panel">
              <summary><Icon name="benchmarks" size={17} />Compare speed and price<Icon name="down" size={14} /></summary>
              <PriceSpeed offerings={measured.slice(0, limit).map(row => row.item)} inspect={inspect} />
              {measured.length > limit && <button type="button" className="text-link" onClick={showMore}>
                Showing {limit} of {measured.length} measured offers · Show {Math.min(PAGE, measured.length - limit)} more
              </button>}
            </details>}
          </div>
          {!onlyFreeRows && !!directory.fetchedAt && <details className="fine-print market-data">
            <summary>About these offers · {freshness}<Icon name="down" size={13} /></summary>
            <p>Offers as of {dateTime(directory.generatedAtUnix)}. {model ? "Each row shows one seller." :
              "Paid models show the seller with the lowest estimated cost."}</p>
            <p>Starcast tests how quickly sellers reply. Sellers tell us what hardware and providers they use.
              We count each signing key as one seller. One person can have several keys.</p>
            <a className="text-link" href="#sell">Sell access to a model</a>
          </details>}
          {!!inspected && !node && !loading && <Notice tone="warning">This seller is no longer listed for the selected model. Choose an offer to continue.</Notice>}
          {!onlyFreeRows && rejected.length > 0 && <details className="rejected fine-print">
            <summary>{plural(rejected.length, "seller listing")} rejected</summary>
            <ul>{rejected.map(({ sellerPk, reason, message }) =>
              <li key={sellerPk}><span className="mono">{shorten(sellerPk)}</span> · {pretty(reason)} · {message}</li>)}</ul>
          </details>}
        </>}
      </section>
      {visible && node && !free && <NodeDrawer item={node} probe={telemetry.get(node.id)}
        onClose={() => {
          inspect(undefined);
          if (route.seller) location.replace(marketLink({ ...choice, model }));
        }}
        choice={details(node)} quote={active?.quote}
        unavailable={paused || !active}
        startChat={() => chat(node)}
        useTools={() => { if (ready(node)) useTools(node, details(node)); }} />}
    </div>
  );
}

function MainnetRow({ item, quote }: { item: MainnetOnlyModel; quote: ReturnType<typeof pricePlan> }) {
  return (
    <tr className="mainnet-row" aria-disabled="true">
      <th scope="row">
        <span className="mainnet-name">{item.service_id}{item.is_uncensored && <UncensoredBadge />}</span>
        <small>Paid tier · Mainnet only</small>
      </th>
      <td data-title="Est. cost" className="mainnet-price">{exactUsdc(quote.expectedStroops)}</td>
      <td data-title="Context">{compact(item.context_length)}</td>
      <td data-title="Input">{rate(item.pricing_nusd.input)}</td>
      <td data-title="Output">{rate(item.pricing_nusd.output)}</td>
      <td data-title="Capabilities" className="mainnet-caps">
        <div>
          {item.supports_tools && <span className="badge">Tools</span>}
          {item.supports_reasoning && <span className="badge">Reasoning</span>}
        </div>
      </td>
      <td className="row-action">
        <button type="button" className="btn compact" disabled>Mainnet only</button>
      </td>
    </tr>
  );
}

function Row({ row: { item, quote }, modelLabel, count, chosen, detail, paused, now, open, chat, saved, toggle }: {
  row: MarketRow; modelLabel: string; count: number; chosen: boolean; detail: boolean; paused: boolean; now: number;
  open: () => void; chat: () => void; saved: boolean; toggle: () => void;
}) {
  const { offering } = item;
  const price = rowPricing({ item, quote });
  const measured = item.lastProbeAtUnix;
  const minutes = measured == null ? null : Math.max(0, Math.floor((now / 1000 - measured) / 60));
  const freshness = minutes == null ? "Not tested" : minutes < 1 ? "Just tested" : `Tested ${minutes}m ago`;
  const stale = !measured || (item.evidence?.fresh_until_unix ?? measured + 300) * 1000 <= now;
  const label = detail ? shorten(item.sellerAddress, 9, 7) : modelLabel;
  const summary = detail ? [item.supportsE2ee && "Encrypted", providerName(offering)].filter(Boolean).join(" · ") : plural(count, "seller");
  return (
    <tr data-chosen={chosen}>
      <th scope="row">
        <button type="button" className="row-open" data-market-model={detail ? undefined : offering.service_id}
          title={!detail && label !== offering.service_id ? offering.service_id : undefined}
          aria-label={detail ? `Details of seller ${label}` : `Details of ${offering.service_id}`}
          aria-description={detail ? item.sellerAddress : undefined}
          aria-current={chosen} onClick={open}>{label}{chosen && <Icon name="check" size={14} />}<Icon name="down" size={13} className="row-chevron" /></button>
        {isUncensoredOffering(offering) && <UncensoredBadge />}
        {summary && <small>{summary}{stale && <span className="mobile-freshness warning"> · {freshness}</span>}</small>}
      </th>
      <td data-title="Est. cost" className="task-price">{exactUsdc(quote.expectedStroops)}
        {quote.cold !== quote.expected && <small>No cache {exactUsdc(quote.coldStroops)}</small>}</td>
      <td data-title="Context">{compact(offering.context_length)}</td>
      <td data-title="Input">{rate(price.input)}</td>
      <td data-title="Output">{rate(price.output)}</td>
      <td data-title="First token" title={dateTime(measured)}>{item.ttftMs == null ? "—" : `${number(item.ttftMs)} ms`}
        <small className={stale ? "warning" : ""}>{freshness}</small></td>
      <td data-title="Speed">{item.tokensPerSec == null ? "—" : `${number(item.tokensPerSec)} tok/s`}
        <small className="test-score">{item.qualityScore != null ? `Test score ${percent(item.qualityScore)}` : "No score yet"}</small></td>
      <td className="row-action">
        {!detail && <SaveModel name={offering.service_id} saved={saved} toggle={toggle} />}
        <button type="button" className="btn compact primary" disabled={paused} aria-label={`Chat with ${offering.service_id} on ${shorten(item.sellerAddress)}`}
          onClick={chat}>Chat<Icon name="send" size={14} /></button>
      </td>
    </tr>
  );
}
