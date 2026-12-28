import { type ReactNode, useState } from "react";
import type { DirectoryHook, DirectoryOffering, FreeRelayHook, RelayModel } from "../hooks/index.js";
import { CostEstimator } from "./CostEstimator.js";
import { fleetStats, isTee, scoreOf, type Telemetry } from "./fleet.js";
import { compact, gpuName, gpuSpecs, number, percent, plural, pretty, rate, shorten } from "./format.js";
import { matches, relayMatches } from "./ModelPicker.js";
import { NodeDrawer } from "./NodeDrawer.js";
import { PriceSpeed } from "./PriceSpeed.js";
import { RelayModels } from "./RelayModels.js";
import { Icon, type IconName } from "./StarcastIcon.js";
import { Encryption, Notice, Refresh, Spinner } from "./ui.js";

interface ModelsProps {
  relay: FreeRelayHook;
  directory: DirectoryHook;
  telemetry: Telemetry;
  /** The model in use in the chat. */
  selected?: string;
  startChat: (id: string) => void;
}

interface Filter {
  paid: (item: DirectoryOffering) => boolean;
  free: (model: RelayModel) => boolean;
}
const FREE = "Free";
const filters: Record<string, Filter> = {
  Encrypted: { paid: item => item.supportsE2ee, free: () => false },
  TEE: { paid: isTee, free: () => false },
  Reasoning: { paid: item => item.offering.supports_reasoning === true, free: model => model.takesEffort },
  Tools: { paid: item => item.offering.supports_tools !== false, free: model => model.takesTools },
  [FREE]: { paid: () => false, free: () => true },
};

type Column = "Model" | "Input" | "Output" | "Speed" | "Score" | "Context";
/** What each column sorts by, best first. Null always comes last. */
const columns: Record<Column, { best: "ascending" | "descending"; note?: string; value: (item: DirectoryOffering, telemetry: Telemetry) => string | number | null }> = {
  Model: { best: "ascending", value: item => item.offering.service_id.toLowerCase() },
  Input: { best: "ascending", note: "USD per 1M tokens", value: item => item.offering.pricing_nusd.input },
  Output: { best: "ascending", note: "USD per 1M tokens", value: item => item.offering.pricing_nusd.output },
  Speed: { best: "descending", note: "Tokens per second, measured by the directory", value: item => item.tokensPerSec },
  Score: { best: "descending", note: "Share of the directory’s test requests that it passed", value: (item, telemetry) => scoreOf(item, telemetry.get(item.id)) },
  Context: { best: "descending", note: "Tokens that fit into one chat", value: item => item.offering.context_length },
};
interface Order {
  column: Column;
  isReversed: boolean;
}

function sorted(items: DirectoryOffering[], { column, isReversed }: Order, telemetry: Telemetry) {
  const { best, value } = columns[column];
  const sign = (best === "ascending") === isReversed ? -1 : 1;
  return [...items].sort((a, b) => {
    const [x, y] = [value(a, telemetry), value(b, telemetry)];
    if (x === null || y === null) return Number(x === null) - Number(y === null);
    return x === y ? 0 : x < y ? -sign : sign;
  });
}

export function Models({ relay, directory, telemetry, selected, startChat }: ModelsProps) {
  const [search, setSearch] = useState("");
  const [wanted, setWanted] = useState<string[]>([]);
  const [order, setOrder] = useState<Order>({ column: "Output", isReversed: false });
  const [inspected, setInspected] = useState<string>();
  const { offerings, health, loading, error, rejected } = directory;
  const rows = sorted(offerings.filter(item => wanted.every(name => filters[name]!.paid(item)) && matches(item, search)), order, telemetry);
  const free = relay.models.filter(model => wanted.every(name => filters[name]!.free(model)) && relayMatches(model, search));
  const onlyFree = rows.length === 0 && free.length > 0 && (wanted.length > 0 || search !== "");
  const fleet = fleetStats(offerings);
  const node = offerings.find(item => item.id === inspected);
  return (
    <div className="page-scroll">
      <section className="page models-page" aria-labelledby="models-title">
        <div className="page-title">
          <div>
            <h1 id="models-title">Models</h1>
            <p>{offerings.length > 0 && <span className="market-count">
              {plural(fleet.models, "model")} from {plural(fleet.sellers, "seller")}, {fleet.encrypted === fleet.models ? "all" : fleet.encrypted} encrypted.
            </span>}
              Every listing is signed by its seller and checked in your browser.</p>
          </div>
        </div>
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
          <Refresh loading={loading || relay.loading} refresh={async () => { await Promise.all([directory.refresh(), relay.refresh()]); }} />
        </div>
        {!onlyFree && (rows.length === 0 ? (
          <div className="empty-list" role="status">
            {loading ? <span className="inline"><Spinner />Checking signed listings…</span> : offerings.length === 0 ? "No verified offerings available." : (
              <>No models match these filters.
                <button className="text-link" onClick={() => { setSearch(""); setWanted([]); }}>Clear filters</button></>
            )}
          </div>
        ) : (
          <table className="market-table" aria-label="Models">
            <thead><tr>
              {(Object.keys(columns) as Column[]).map(column => {
                const { best, note } = columns[column];
                const isSorted = order.column === column;
                const direction = order.isReversed === (best === "ascending") ? "descending" : "ascending";
                return (
                  <th key={column} scope="col" aria-sort={isSorted ? direction : undefined}>
                    <button type="button" title={note} onClick={() => setOrder({ column, isReversed: isSorted && !order.isReversed })}>
                      {column}{isSorted && <Icon name="down" size={12} />}
                    </button>
                  </th>
                );
              })}
              <th scope="col">Privacy</th><th aria-label="Actions" />
            </tr></thead>
            <tbody>
              {rows.map(item => <Row key={item.id} item={item} score={scoreOf(item, telemetry.get(item.id))}
                hasFailed={telemetry.get(item.id)?.fingerprintFailed ?? false} chosen={item.id === selected} startChat={startChat} inspect={setInspected} />)}
            </tbody>
          </table>
        ))}
        {free.length > 0 && <RelayModels relay={relay} models={free} selected={selected} startChat={startChat} />}
        {!onlyFree && (
          <div className="more-tools">
            <More title="What would it cost?" icon="meter"><CostEstimator offerings={offerings.filter(item => item.isReachable)} /></More>
            {rows.length > 1 && <More title="Compare speed and price" icon="benchmarks"><PriceSpeed offerings={rows} inspect={setInspected} /></More>}
          </div>
        )}
        <p className="fine-print">Prices are USD per 1M tokens. Scores and speed come from test requests that the directory sends to every
          seller. Hardware is what the seller states. A dash means nobody has measured it yet.</p>
        {rejected.length > 0 && (
          <details className="rejected fine-print">
            <summary>{plural(rejected.length, "seller manifest")} excluded</summary>
            <ul>{rejected.map(({ sellerPk, reason, message }) => (
              <li key={sellerPk}><span className="mono">{shorten(sellerPk)}</span> · {pretty(reason)} · {message}</li>
            ))}</ul>
          </details>
        )}
      </section>
      {node && (
        <NodeDrawer item={node} probe={telemetry.get(node.id)} onClose={() => setInspected(undefined)} startChat={startChat} />
      )}
    </div>
  );
}

/** Something that few need, folded away until they do. */
function More({ title, icon, children }: { title: string; icon: IconName; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="more panel" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary><Icon name={icon} size={17} />{title}<Icon name="down" size={14} /></summary>
      {open && children}
    </details>
  );
}

function Row({ item, score, hasFailed, chosen, startChat, inspect }: {
  item: DirectoryOffering; score: number | null; hasFailed: boolean; chosen: boolean;
  startChat: (id: string) => void; inspect: (id: string) => void;
}) {
  const { offering } = item;
  const pricing = offering.pricing_nusd;
  return (
    <tr data-chosen={chosen}>
      <th scope="row">
        {/* It covers the whole row. */}
        <button type="button" className="row-open" aria-label={`Details of ${offering.service_id}`} onClick={() => inspect(item.id)}>{offering.service_id}</button>
        <small>{offering.hardware_hint ? `${gpuName(item)} · ${gpuSpecs(item)}` : `Seller ${shorten(item.sellerAddress)}`}</small>
      </th>
      <td data-title="Input">{rate(pricing.input)}</td>
      <td data-title="Output">{rate(pricing.output)}</td>
      <td data-title="Speed">{number(item.tokensPerSec)}<small> tok/s</small></td>
      <td data-title="Score" className={hasFailed ? "danger" : score !== null && score < 0.8 ? "warning" : ""}
        title={hasFailed ? "A test request got replies that don’t match the listed model" : undefined}>{hasFailed ? "Mismatch" : percent(score)}</td>
      <td data-title="Context">{compact(offering.context_length)}</td>
      <td className="row-privacy">
        <Encryption active={item.supportsE2ee} />
        {isTee(item) && <span className="badge secure" title="The listing links to an attestation">TEE</span>}
      </td>
      <td className="row-action">
        <button type="button" className="btn compact" disabled={!item.isReachable} aria-label={`Chat with ${offering.service_id}`}
          title={item.isReachable ? undefined : "This browser can’t call the seller directly"} onClick={() => startChat(item.id)}>
          Chat<Icon name="send" size={14} />
        </button>
      </td>
    </tr>
  );
}
