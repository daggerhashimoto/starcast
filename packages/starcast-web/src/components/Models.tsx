import { type ReactNode, useMemo, useState } from "react";
import type { DirectoryHook, DirectoryOffering, FreeRelayHook, OfferingTelemetry, RelayModel } from "../hooks/index.js";
import { CostEstimator } from "./CostEstimator.js";
import { fleetStats, isTee, scoreOf, type Telemetry } from "./fleet.js";
import { amount, compact, dateTime, gpuName, gpuSpecs, number, percent, plural, pretty, rate, shorten } from "./format.js";
import { ModelOptic } from "./ModelOptic.js";
import { Capabilities, matches, relayMatches } from "./ModelPicker.js";
import { NodeDrawer } from "./NodeDrawer.js";
import { usePreference } from "./preference.js";
import { PriceAxis, PriceRibbon } from "./PriceRibbon.js";
import { outputTokens, type PriceScale, priceScale } from "./prices.js";
import { PriceSpeed } from "./PriceSpeed.js";
import { RelayModels } from "./RelayModels.js";
import { Icon } from "./StarcastIcon.js";
import { Bar, CopyValue, Encryption, Kite, Notice, Refresh, Wake } from "./ui.js";

interface ModelsProps {
  relay: FreeRelayHook;
  directory: DirectoryHook;
  telemetry: Telemetry;
  /** What the vault holds, or null without a wallet. */
  balance: number | null;
  /** The model in use in the chat. */
  selected?: string;
  startChat: (id: string) => void;
}

/** What a demo wallet starts out with, in USDC. */
const DEMO_DEPOSIT = 0.2;

interface Filter {
  paid: (item: DirectoryOffering) => boolean;
  free: (model: RelayModel) => boolean;
}
const FREE = "Free";
const filters: Record<string, Filter> = {
  E2EE: { paid: item => item.supportsE2ee, free: () => false },
  TEE: { paid: isTee, free: () => false },
  Reasoning: { paid: item => item.offering.supports_reasoning === true, free: model => model.takesEffort },
  Tools: { paid: item => item.offering.supports_tools !== false, free: model => model.takesTools },
  [FREE]: { paid: () => false, free: () => true },
};

export function Models({ relay, directory, telemetry, balance, selected, startChat }: ModelsProps) {
  const [search, setSearch] = useState("");
  const [wanted, setWanted] = useState<string[]>([]);
  const [layout, setLayout] = usePreference("models", ["cards", "matrix"]);
  const [inspected, setInspected] = useState<string>();
  const { offerings, health, loading, error, rejected } = directory;
  const rows = offerings.filter(item => wanted.every(name => filters[name]!.paid(item)) && matches(item, search));
  const free = relay.models.filter(model => wanted.every(name => filters[name]!.free(model)) && relayMatches(model, search));
  const onlyFree = rows.length === 0 && free.length > 0 && (wanted.length > 0 || search !== "");
  const fleet = fleetStats(offerings);
  const unknown = offerings.length === 0 && (loading || !!error);
  const node = offerings.find(item => item.id === inspected);
  const scale = useMemo(() => priceScale(offerings.map(({ offering }) => offering.pricing_nusd.output)), [offerings]);
  const listProps = { rows, telemetry, scale, selected, startChat, inspect: setInspected };
  return (
    <div className="page-scroll">
      <section className="page models-page" aria-labelledby="models-title">
        <ModelOptic />
        <div className="page-title">
          <div>
            <h1 id="models-title">Models &amp; pricing<Kite /></h1>
            <p>Every listing is signed by its seller and checked in your browser. Secret Shopper measures the rest.</p>
          </div>
        </div>
        <dl className="readouts">
          <div className="lead"><dt>Fleet throughput</dt><dd>{number(fleet.throughput)} <span>tok/s</span></dd></div>
          <div><dt>Sellers online</dt><dd>{number(health?.sellersOnline)}</dd></div>
          <div><dt>Listed models</dt><dd>{unknown ? "—" : number(fleet.models)}</dd></div>
          <div><dt>Median first token</dt><dd>{number(fleet.medianTtft)} <span>ms</span></dd></div>
          <div><dt>E2EE coverage</dt><dd>{unknown ? "—" : <>{fleet.encrypted}<span>/{fleet.models}</span></>}</dd></div>
          <div><dt>TEE attestations</dt><dd>{unknown ? "—" : <>{fleet.tee}<span>/{fleet.models}</span></>}</dd></div>
          <div><dt>Settles on</dt><dd className="chain">
            {health ? (health.chain === "stellar-testnet" ? "Stellar Testnet" : "Stellar Mainnet") : "—"}</dd></div>
        </dl>
        {error && <Notice>{error}{offerings.length > 0 && " · Showing the last verified listings."}</Notice>}
        {health && !health.ok && <Notice tone="warning">The directory reports degraded service.</Notice>}
        <div className="filters">
          <label className="input-shell">
            <Icon name="search" size={16} />
            <input type="search" placeholder="Model, seller or GPU" aria-label="Search models, sellers or GPUs"
              value={search} onChange={e => setSearch(e.target.value)} />
          </label>
          <div className="filter-pills" role="group" aria-label="Required capabilities">
            {Object.keys(filters).filter(name => name !== FREE || relay.models.length > 0 || wanted.includes(FREE)).map(name => (
              <button type="button" className="pill" key={name} aria-pressed={wanted.includes(name)}
                onClick={() => setWanted(wanted.includes(name) ? wanted.filter(other => other !== name) : [...wanted, name])}>
                {name}
              </button>
            ))}
          </div>
          <div className="segmented" role="group" aria-label="Layout">
            <button type="button" aria-pressed={layout === "cards"} onClick={() => setLayout("cards")}><Icon name="ledger" size={15} />Cards</button>
            <button type="button" aria-pressed={layout === "matrix"} onClick={() => setLayout("matrix")}><Icon name="benchmarks" size={15} />Matrix</button>
          </div>
          <Refresh loading={loading || relay.loading} refresh={async () => { await Promise.all([directory.refresh(), relay.refresh()]); }} />
        </div>
        <div className="observatory" data-layout={layout}>
          <div className="listings">
            {!onlyFree && (rows.length === 0 ? (
              <div className="empty-list plate" role="status">
                {loading ? <><Wake />Checking signed listings…</> : offerings.length === 0 ? "No verified offerings available." : (
                  <>No models match these filters.
                    <button className="text-link" onClick={() => { setSearch(""); setWanted([]); }}>Clear filters</button></>
                )}
              </div>
            ) : layout === "cards" ? <Cards {...listProps} fastest={fleet.fastest} budget={balance || DEMO_DEPOSIT} /> : <Matrix {...listProps} />)}
            {free.length > 0 && <RelayModels relay={relay} models={free} selected={selected} startChat={startChat} />}
            {!onlyFree && layout === "cards" && <PriceSpeed offerings={rows} inspect={setInspected} />}
            <div className="market-footnote">
              <Icon name="proof" size={17} />
              <p>Scores, uptime and speed come from the directory’s own probes. Hardware is what the seller states.
                A dash means nobody has measured it yet.</p>
            </div>
            {rejected.length > 0 && (
              <details className="rejected">
                <summary>{plural(rejected.length, "seller manifest")} excluded</summary>
                <ul>{rejected.map(({ sellerPk, reason, message }) => (
                  <li key={sellerPk}><span className="mono">{shorten(sellerPk)}</span> · {pretty(reason)} · {message}</li>
                ))}</ul>
              </details>
            )}
          </div>
          <CostEstimator offerings={offerings.filter(item => item.isReachable)} />
        </div>
      </section>
      {node && (
        <NodeDrawer item={node} probe={telemetry.get(node.id)} onClose={() => setInspected(undefined)} startChat={startChat} />
      )}
    </div>
  );
}

interface ListProps {
  rows: DirectoryOffering[];
  telemetry: Telemetry;
  scale: PriceScale;
  selected?: string;
  startChat: (id: string) => void;
  inspect: (id: string) => void;
}

function Cards({ rows, telemetry, scale, selected, startChat, inspect, fastest, budget }: ListProps & {
  fastest: number | null; budget: number;
}) {
  const [pointed, setPointed] = useState<string>();
  return (
    <>
      <PriceAxis offerings={rows} scale={scale} active={pointed ?? selected} />
      <ul className="rate-cards" aria-label="Models">
        {rows.map(item => (
          <RateCard key={item.id} item={item} probe={telemetry.get(item.id)} scale={scale} chosen={item.id === selected} fastest={fastest}
            budget={budget} startChat={startChat} inspect={inspect} point={on => setPointed(on ? item.id : undefined)} />
        ))}
      </ul>
    </>
  );
}

/** What a listing costs, first of all, and what the directory measured. */
function RateCard({ item, probe, scale, chosen, fastest, budget, startChat, inspect, point }: {
  item: DirectoryOffering; probe?: OfferingTelemetry; scale: PriceScale; chosen: boolean; fastest: number | null; budget: number;
  startChat: (id: string) => void; inspect: (id: string) => void; point: (on: boolean) => void;
}) {
  const { offering, isReachable } = item;
  const pricing = offering.pricing_nusd;
  const score = scoreOf(item, probe);
  const buys = outputTokens(budget, pricing.output);
  return (
    <li className="rate-card cut" data-chosen={chosen} onPointerEnter={() => point(true)} onPointerLeave={() => point(false)}
      onFocus={() => point(true)} onBlur={() => point(false)}>
      <h2>{offering.service_id}</h2>
      <p className="rate-price"><strong>{rate(pricing.output)}</strong> / 1M</p>
      <p className="rate-led" data-ready={isReachable}>
        <span>{isReachable ? "Online" : "Unreachable from a browser"}</span>
        <span>{score === null ? "Not probed yet" : `${percent(score)} Secret Shopper`}</span>
        <span>{number(item.tokensPerSec)} tok/s</span><span>{number(item.ttftMs)} ms TTFT</span>
      </p>
      <p className="rate-hardware"><strong>{gpuName(item)}</strong> · {gpuSpecs(item)}</p>
      <PriceRibbon nusd={pricing.output} scale={scale} />
      <dl className="rates-row">
        <div><dt>Input</dt><dd className="mono">{rate(pricing.input)}</dd></div>
        <div><dt>Output</dt><dd className="mono">{rate(pricing.output)}</dd></div>
        <div><dt>Cached input</dt><dd className="mono">{rate(pricing.cache_read)}</dd></div>
        <div><dt>Context</dt><dd className="mono">{compact(offering.context_length)}</dd></div>
      </dl>
      <div className="micro-bars">
        <div title="Next to the fastest listing"><span>Speed</span><Bar share={(item.tokensPerSec ?? 0) / (fastest || 1)} /></div>
        <div role="img" aria-label={`Secret Shopper score: ${score === null ? "not measured" : percent(score)}`}
          title={probe && `${probe.probesPassed} of ${plural(probe.probesTotal, "probe")} passed`}>
          <span>Reliability</span><Bar share={score ?? 0} tone={score !== null && score < 0.8 ? "amber" : ""} />
        </div>
      </div>
      <div className="badges">
        <Encryption active={item.supportsE2ee} /><Capabilities item={item} />
        {probe?.fingerprintFailed && <span className="badge failed">Fingerprint mismatch</span>}
      </div>
      <p className="rate-budget">{amount(budget)} USDC buys up to <strong>{number(buys)}</strong> output tokens</p>
      <div className="rate-foot">
        <CopyValue value={item.sellerAddress} label="seller address" />
        <button type="button" className="btn secondary compact" onClick={() => inspect(item.id)}
          aria-label={`Inspect node ${offering.service_id}`}><Icon name="proof" size={15} />Inspect Node</button>
        <button type="button" className="btn primary compact" disabled={!isReachable} onClick={() => startChat(item.id)}>
          Chat on this GPU</button>
      </div>
    </li>
  );
}

function Matrix({ rows, telemetry, scale, selected, startChat, inspect }: ListProps) {
  return (
    <div className="plate">
      <div className="table-frame" tabIndex={0} role="region" aria-label="Model comparison">
        <table className="market-table">
          <thead><tr>
            <th>Model</th><th>Seller</th><th>Score</th><th>Uptime</th><th>First token</th><th>Speed</th><th>Context</th>
            <th>Input</th><th>Cached</th><th>Output</th><th>Privacy</th><th aria-label="Actions" />
          </tr></thead>
          <tbody>
            {rows.map(item => <Row key={item.id} item={item} probe={telemetry.get(item.id)} chosen={item.id === selected}
              ribbon={<PriceRibbon nusd={item.offering.pricing_nusd.output} scale={scale} />} startChat={startChat} inspect={inspect} />)}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Row({ item, probe, chosen, ribbon, startChat, inspect }: {
  item: DirectoryOffering; probe?: OfferingTelemetry; chosen: boolean; ribbon: ReactNode;
  startChat: (id: string) => void; inspect: (id: string) => void;
}) {
  const { offering } = item;
  const pricing = offering.pricing_nusd;
  return (
    <tr data-chosen={chosen}>
      <td className="model-info">
        <span className="inline"><Icon name="model" size={19} /><strong>{offering.service_id}</strong></span>
        <small>{gpuName(item)} · {gpuSpecs(item)}</small>
      </td>
      <td data-title="Seller"><CopyValue value={item.sellerAddress} label="seller address" /></td>
      <td data-title="Score">{percent(scoreOf(item, probe))}
        {probe && <small>{probe.probesPassed}/{probe.probesTotal} passed</small>}</td>
      <td data-title="Uptime">{percent(probe?.uptimeRatio)}</td>
      <td data-title="First token" title={`Last probe · ${dateTime(item.lastProbeAtUnix)}`}>{number(item.ttftMs)} ms</td>
      <td data-title="Speed">{number(item.tokensPerSec)} tok/s</td>
      <td data-title="Context">{compact(offering.context_length)}</td>
      <td data-title="Input / 1M">{rate(pricing.input)}</td>
      <td data-title="Cached / 1M">{rate(pricing.cache_read)}</td>
      <td data-title="Output / 1M" data-chosen={chosen}><strong>{rate(pricing.output)}</strong>{ribbon}
        {pricing.long_context && <small>{rate(pricing.long_context.output)} over {compact(pricing.long_context_threshold)}</small>}</td>
      <td data-title="Privacy">
        <span className="inline">
          <Encryption active={item.supportsE2ee} />
          {isTee(item) && <span className="badge secure" title="The listing links to an attestation">TEE</span>}
        </span>
      </td>
      <td className="market-action">
        <button type="button" className="icon-btn" aria-label={`Inspect node ${offering.service_id}`} title="Inspect Node"
          onClick={() => inspect(item.id)}><Icon name="proof" size={17} /></button>
        <button type="button" className="btn secondary compact" disabled={!item.isReachable}
          onClick={() => startChat(item.id)}>Chat <Icon name="launch" size={13} /></button>
      </td>
    </tr>
  );
}
