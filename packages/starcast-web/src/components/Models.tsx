import { useState } from "react";
import { ArrowUpRight, LayoutList, ScanSearch, Search, ShieldCheck, Table2 } from "lucide-react";
import type { DirectoryHook, DirectoryOffering, OfferingTelemetry } from "../hooks/index.js";
import { CostEstimator } from "./CostEstimator.js";
import { fleetStats, isTee, scoreOf, type Telemetry } from "./fleet.js";
import { compact, dateTime, gpuName, gpuSpecs, number, percent, plural, pretty, rate, shorten } from "./format.js";
import { Capabilities, matches, ModelIcon } from "./ModelPicker.js";
import { NodeDrawer } from "./NodeDrawer.js";
import { usePreference } from "./preference.js";
import { PriceSpeed } from "./PriceSpeed.js";
import { Bar, CopyValue, Encryption, Gauge, Kite, Notice, Refresh } from "./ui.js";

interface ModelsProps {
  directory: DirectoryHook;
  telemetry: Telemetry;
  startChat: (id: string) => void;
}

const filters: Record<string, (item: DirectoryOffering) => boolean> = {
  E2EE: item => item.supportsE2ee,
  TEE: isTee,
  Reasoning: item => item.offering.supports_reasoning === true,
  Tools: item => item.offering.supports_tools !== false,
};

export function Models({ directory, telemetry, startChat }: ModelsProps) {
  const [search, setSearch] = useState("");
  const [wanted, setWanted] = useState<string[]>([]);
  const [layout, setLayout] = usePreference("models", ["cards", "matrix"]);
  const [inspected, setInspected] = useState<string>();
  const { offerings, health, loading, error, rejected } = directory;
  const rows = offerings.filter(item => wanted.every(name => filters[name]!(item)) && matches(item, search));
  const fleet = fleetStats(offerings);
  const unknown = offerings.length === 0 && (loading || !!error);
  const node = offerings.find(item => item.id === inspected);
  const listProps = { rows, telemetry, startChat, inspect: setInspected };
  return (
    <div className="page-scroll">
      <section className="page models-page" aria-labelledby="models-title">
        <div className="page-title">
          <div>
            <h1 id="models-title">GPU observatory<Kite /></h1>
            <p>Every listing is signed by its seller and checked in your browser. Secret Shopper measures the rest.</p>
          </div>
          <Refresh loading={loading} refresh={directory.refresh} />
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
            <Search size={16} />
            <input type="search" placeholder="Model, seller or GPU" aria-label="Search models, sellers or GPUs"
              value={search} onChange={e => setSearch(e.target.value)} />
          </label>
          <div className="filter-pills" role="group" aria-label="Required capabilities">
            {Object.keys(filters).map(name => (
              <button type="button" className="pill" key={name} aria-pressed={wanted.includes(name)}
                onClick={() => setWanted(wanted.includes(name) ? wanted.filter(other => other !== name) : [...wanted, name])}>
                {name}
              </button>
            ))}
          </div>
          <div className="segmented" role="group" aria-label="Layout">
            <button type="button" aria-pressed={layout === "cards"} onClick={() => setLayout("cards")}><LayoutList size={14} />Cards</button>
            <button type="button" aria-pressed={layout === "matrix"} onClick={() => setLayout("matrix")}><Table2 size={14} />Matrix</button>
          </div>
        </div>
        <div className="observatory" data-layout={layout}>
          <div className="listings">
            {rows.length === 0 ? (
              <div className="empty-list plate" role="status">
                {loading ? "Checking signed listings…" : offerings.length === 0 ? "No verified offerings available." : (
                  <>No models match these filters.
                    <button className="text-link" onClick={() => { setSearch(""); setWanted([]); }}>Clear filters</button></>
                )}
              </div>
            ) : layout === "cards" ? <Cards {...listProps} fleet={fleet} /> : <Matrix {...listProps} />}
            {layout === "cards" && <PriceSpeed offerings={rows} inspect={setInspected} />}
            <div className="market-footnote">
              <ShieldCheck size={16} />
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
  startChat: (id: string) => void;
  inspect: (id: string) => void;
}

function Cards({ rows, telemetry, startChat, inspect, fleet }: ListProps & { fleet: ReturnType<typeof fleetStats> }) {
  return (
    <ul className="nodes" aria-label="Models">
      {rows.map(item => {
        const { offering, isReachable } = item;
        const pricing = offering.pricing_nusd;
        const probe = telemetry.get(item.id);
        const comparisons: [string, string, number, "" | "amber"][] = [
          ["Speed", `${number(item.tokensPerSec)} tok/s`, (item.tokensPerSec ?? 0) / (fleet.fastest ?? 1), ""],
          ["Input", rate(pricing.input), pricing.input / (fleet.highestInputPrice || 1), "amber"],
          ["Output", rate(pricing.output), pricing.output / (fleet.highestOutputPrice || 1), "amber"],
        ];
        return (
          <li key={item.id} className="node-card plate" data-tee={isTee(item)}>
            <div className="node-score">
              <Gauge value={scoreOf(item, probe)} label="Secret Shopper score" size={116} />
              <small>{probe ? `${probe.probesPassed}/${probe.probesTotal} probes` : "Not probed yet"}</small>
            </div>
            <div className="node-body">
              <div className="node-gpu"><strong>{gpuName(item)}</strong><span>{gpuSpecs(item)}</span></div>
              <h2>{offering.service_id}</h2>
              <div className="badges">
                <Encryption active={item.supportsE2ee} /><Capabilities item={item} />
                {!isReachable && <span className="badge warning">Unreachable from a browser</span>}
                {probe?.fingerprintFailed && <span className="badge failed">Fingerprint mismatch</span>}
              </div>
              <dl className="node-facts">
                <div><dt>Context</dt><dd>{compact(offering.context_length)}</dd></div>
                <div><dt>First token</dt><dd>{number(item.ttftMs)} ms</dd></div>
                <div><dt>Uptime</dt><dd>{percent(probe?.uptimeRatio)}</dd></div>
                <div><dt>Seller</dt><dd><CopyValue value={item.sellerAddress} label="seller address" /></dd></div>
              </dl>
            </div>
            <div className="node-side">
              <dl className="comparisons" title="Next to the fastest and the most expensive listing">
                {comparisons.map(([name, value, share, tone]) => (
                  <div key={name}><dt>{name}</dt><dd><span>{value}</span><Bar share={share} tone={tone} /></dd></div>
                ))}
              </dl>
              <div className="node-actions">
                <button type="button" className="btn secondary compact" onClick={() => inspect(item.id)}
                  aria-label={`Inspect node ${offering.service_id}`}><ScanSearch size={14} />Inspect Node</button>
                <button type="button" className="btn primary compact" disabled={!isReachable} onClick={() => startChat(item.id)}>
                  Chat on this GPU</button>
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function Matrix({ rows, telemetry, startChat, inspect }: ListProps) {
  return (
    <div className="table-frame plate" tabIndex={0} role="region" aria-label="Model comparison">
      <table className="market-table">
        <thead><tr>
          <th>Model</th><th>Seller</th><th>Score</th><th>Uptime</th><th>First token</th><th>Speed</th><th>Context</th>
          <th>Input</th><th>Cached</th><th>Output</th><th>Privacy</th><th aria-label="Actions" />
        </tr></thead>
        <tbody>
          {rows.map(item => <Row key={item.id} item={item} probe={telemetry.get(item.id)} startChat={startChat} inspect={inspect} />)}
        </tbody>
      </table>
    </div>
  );
}

function Row({ item, probe, startChat, inspect }: {
  item: DirectoryOffering; probe?: OfferingTelemetry; startChat: (id: string) => void; inspect: (id: string) => void;
}) {
  const { offering } = item;
  const pricing = offering.pricing_nusd;
  return (
    <tr>
      <td className="model-info">
        <span className="inline"><ModelIcon /><strong>{offering.service_id}</strong></span>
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
      <td data-title="Output / 1M">{rate(pricing.output)}
        {pricing.long_context && <small>{rate(pricing.long_context.output)} over {compact(pricing.long_context_threshold)}</small>}</td>
      <td data-title="Privacy">
        <span className="inline">
          <Encryption active={item.supportsE2ee} />
          {isTee(item) && <span className="badge secure" title="The listing links to an attestation">TEE</span>}
        </span>
      </td>
      <td className="market-action">
        <button type="button" className="icon-btn" aria-label={`Inspect node ${offering.service_id}`} title="Inspect Node"
          onClick={() => inspect(item.id)}><ScanSearch size={16} /></button>
        <button type="button" className="btn secondary compact" disabled={!item.isReachable}
          onClick={() => startChat(item.id)}>Chat <ArrowUpRight size={14} /></button>
      </td>
    </tr>
  );
}
