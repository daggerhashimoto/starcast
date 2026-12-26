import { useState } from "react";
import { ArrowUpRight, Boxes, LockKeyhole, Search, Server, ShieldCheck } from "lucide-react";
import type { DirectoryHook, DirectoryOffering, OfferingTelemetry } from "../hooks/index.js";
import { dateTime, hardware, number, percent, plural, pretty, rate, shorten } from "./format.js";
import { matches, ModelIcon, type Telemetry } from "./ModelPicker.js";
import { CopyValue, Encryption, Notice, Refresh, Toggle } from "./ui.js";

interface ModelsProps {
  directory: DirectoryHook;
  telemetry: Telemetry;
  startChat: (id: string) => void;
}

export function Models({ directory, telemetry, startChat }: ModelsProps) {
  const [search, setSearch] = useState("");
  const [secure, setSecure] = useState(false);
  const { offerings, health, loading, error, rejected } = directory;
  const rows = offerings.filter(item => (!secure || item.supportsE2ee) && matches(item, search));
  const encrypted = offerings.filter(item => item.supportsE2ee).length;
  const unavailable = offerings.length === 0 && (loading || !!error);
  return (
    <div className="page-scroll">
      <section className="page models-page" aria-labelledby="models-title">
        <div className="page-title">
          <div>
            <h1 id="models-title">Models</h1>
            <p>Compare sellers, response times and prices per million tokens.</p>
          </div>
          <Refresh loading={loading} refresh={directory.refresh} />
        </div>
        <dl className="metrics network-metrics">
          <div><dt><Server size={15} />Online sellers</dt><dd>{number(health?.sellersOnline)}</dd></div>
          <div><dt><Boxes size={15} />Listed models</dt><dd>{unavailable ? "—" : number(offerings.length)}</dd></div>
          <div><dt><LockKeyhole size={15} />E2EE verified</dt>
            <dd>{unavailable ? "—" : <>{encrypted} <span>/ {offerings.length}</span></>}</dd>
          </div>
          <div><dt>Settlement chain</dt>
            <dd className="chain">{health ? (health.chain === "stellar-testnet" ? "Stellar Testnet" : "Stellar Mainnet") : "—"}</dd>
          </div>
        </dl>
        {error && <Notice>{error}{offerings.length > 0 && " · Showing the last verified listings."}</Notice>}
        {health && !health.ok && <Notice tone="warning">The directory reports degraded service.</Notice>}
        <div className="filters">
          <label className="input-shell">
            <Search size={16} />
            <input type="search" placeholder="Find a model or seller" aria-label="Search models, sellers or GPUs"
              value={search} onChange={e => setSearch(e.target.value)} />
          </label>
          <div className="inline">E2EE only<Toggle checked={secure} label="E2EE only" onChange={setSecure} /></div>
        </div>
        {rows.length > 0 ? (
          <div className="table-frame">
            <table className="market-table">
              <thead><tr>
                <th>Model</th><th>Seller</th><th>Secret Shopper</th><th>Speed</th>
                <th>USD / 1M tokens</th><th>Privacy</th><th aria-label="Start a chat" />
              </tr></thead>
              <tbody>
                {rows.map(item => (
                  <OfferingRow key={item.id} item={item} probe={telemetry.get(item.id)} startChat={startChat} />
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty-list" role="status">
            {loading ? "Checking signed listings…" : offerings.length === 0 ? "No verified offerings available." : (
              <>No models match these filters.
                <button className="text-link" onClick={() => { setSearch(""); setSecure(false); }}>Clear filters</button></>
            )}
          </div>
        )}
        <div className="market-footnote">
          <ShieldCheck size={16} />
          <p>Your browser verifies each seller’s signed model listing and prices. Secret Shopper scores and speed
            come from directory probes. A dash means no measurement is available.</p>
        </div>
        {rejected.length > 0 && (
          <details className="rejected">
            <summary>{plural(rejected.length, "seller manifest")} excluded</summary>
            <ul>{rejected.map(({ sellerPk, reason, message }) => (
              <li key={sellerPk}><span className="mono">{shorten(sellerPk)}</span> · {pretty(reason)} · {message}</li>
            ))}</ul>
          </details>
        )}
      </section>
    </div>
  );
}

function OfferingRow({ item, probe, startChat }: {
  item: DirectoryOffering; probe?: OfferingTelemetry; startChat: (id: string) => void;
}) {
  const { offering, sellerAddress, supportsE2ee, isReachable } = item;
  const pricing = offering.pricing_nusd;
  const tier = probe?.verificationTier ?? offering.verification_tier;
  return (
    <tr>
      <td className="model-info">
        <div className="inline"><ModelIcon /><strong>{offering.service_id}</strong></div>
        <small>{hardware(item)}</small>
        <small>{number(offering.context_length)} context{offering.supports_reasoning && " · Reasoning"}
          {offering.supports_tools !== false && " · Tools"}</small>
        {offering.aliases.length > 0 && <small>Aliases · {offering.aliases.join(", ")}</small>}
      </td>
      <td data-title="Seller">
        <CopyValue value={sellerAddress} label="seller address" />
        <small>{tier === "tee_e2ee" ? "TEE + E2EE" : "Community"}</small>
      </td>
      <td data-title="Secret Shopper">
        <strong>{percent(item.qualityScore ?? probe?.qualityScore)} score</strong>
        {probe ? (
          <>
            <small>{percent(probe.passRate)} pass · {probe.probesPassed}/{probe.probesTotal}</small>
            <small>{percent(probe.uptimeRatio)} uptime</small>
            {probe.fingerprintFailed && <small className="danger">Fingerprint failed</small>}
            {probe.lastFailure && <details><summary>Last failure</summary>{probe.lastFailure}</details>}
          </>
        ) : <small>No probe data</small>}
      </td>
      <td data-title="Speed" title={`Last probe · ${dateTime(item.lastProbeAtUnix)}`}>
        <strong>{number(item.tokensPerSec)} tok/s</strong><small>{number(item.ttftMs)} ms TTFT</small>
      </td>
      <td data-title="USD / 1M tokens">
        <strong>{rate(pricing.input)} in</strong><small>{rate(pricing.output)} out</small>
        <small>{rate(pricing.cache_read)} cache read</small>
        {pricing.long_context && (
          <details>
            <summary>Long context</summary>
            <small>Over {number(pricing.long_context_threshold)} tokens</small>
            <small>{rate(pricing.long_context.input)} in · {rate(pricing.long_context.output)} out</small>
            <small>{rate(pricing.long_context.cache_read)} cache read</small>
          </details>
        )}
      </td>
      <td data-title="Privacy">
        <Encryption active={supportsE2ee} />
        {!isReachable && <small className="warning" title="Direct seller blocked by browser policy">Unreachable</small>}
      </td>
      <td className="market-action">
        <button type="button" className="btn secondary compact" disabled={!isReachable}
          onClick={() => startChat(item.id)}>Chat <ArrowUpRight size={14} /></button>
      </td>
    </tr>
  );
}
