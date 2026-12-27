import type { DirectoryOffering, OfferingTelemetry } from "../hooks/index.js";
import { isTee, scoreOf } from "./fleet.js";
import { dateTime, gpuName, gpuSpecs, number, percent, rate } from "./format.js";
import { ModelOptic } from "./ModelOptic.js";
import { Capabilities } from "./ModelPicker.js";
import { Icon } from "./StarcastIcon.js";
import { CopyValue, Drawer, Encryption, Gauge } from "./ui.js";

const protocols = { "openai-chat": "OpenAI Chat", "openai-responses": "OpenAI Responses", "anthropic-messages": "Anthropic Messages" };

export function NodeDrawer({ item, probe, onClose, startChat }: {
  item: DirectoryOffering; probe?: OfferingTelemetry; onClose: () => void; startChat: (id: string) => void;
}) {
  const { offering, manifest } = item;
  const pricing = offering.pricing_nusd;
  const long = pricing.long_context;
  const claimsTee = /\bTEE\b/i.test(offering.hardware_hint?.gpu ?? "") && !isTee(item);
  return (
    <Drawer title="Inspect node" onClose={onClose}>
      <section className="drawer-section node-summary">
        <ModelOptic />
        <div className="node-head">
          <Gauge value={scoreOf(item, probe)} label="Secret Shopper score" size={92} />
          <div>
            <h3>{offering.service_id}</h3>
            <p>{gpuName(item)} · {gpuSpecs(item)}</p>
            <div className="badges"><Encryption active={item.supportsE2ee} /><Capabilities item={item} /></div>
          </div>
        </div>
        <button type="button" className="btn primary" disabled={!item.isReachable} onClick={() => startChat(item.id)}>
          Chat on this GPU <Icon name="send" size={16} />
        </button>
      </section>
      <section className="drawer-section">
        <h3>Identity</h3>
        <div className="attest"><Icon name="signature" size={19} /><p><strong>Ed25519 signature verified</strong>
          Your browser checked it against this seller’s key.</p></div>
        <dl className="data-list">
          <div><dt>Seller</dt><dd><CopyValue value={item.sellerAddress} label="seller address" /></dd></div>
          <div><dt>Ed25519 key</dt><dd><CopyValue value={item.sellerPk} label="Ed25519 public key" /></dd></div>
          <div><dt>X25519 E2EE key</dt><dd>
            {manifest.encryption_x25519_pk ? <CopyValue value={manifest.encryption_x25519_pk} label="X25519 public key" /> :
              <span className="warning">None, so it takes plaintext</span>}
          </dd></div>
          <div><dt>Attestation</dt><dd>{isTee(item) && offering.tee_attestation_url ?
            <a className="text-link" href={offering.tee_attestation_url} target="_blank" rel="noreferrer noopener">
              Open report <Icon name="launch" size={13} /></a> : "None published"}</dd></div>
          <div><dt>Signed</dt><dd>{dateTime(manifest.issued_at_unix)}</dd></div>
        </dl>
        {isTee(item) && <p>Starcast links to the attestation but doesn’t check it for you.</p>}
        {claimsTee && <p className="inline warning"><Icon name="attention" size={15} />The seller names TEE hardware but has published no attestation.</p>}
      </section>
      <section className="drawer-section">
        <h3>Secret Shopper</h3>
        <dl className="data-list">
          <div><dt>Pass rate</dt><dd>{probe ? `${percent(probe.passRate)} (${probe.probesPassed}/${probe.probesTotal})` : "—"}</dd></div>
          <div><dt>Uptime</dt><dd>{percent(probe?.uptimeRatio)}</dd></div>
          <div><dt>Time to first token</dt><dd>{number(item.ttftMs)} ms</dd></div>
          <div><dt>Throughput</dt><dd>{number(item.tokensPerSec)} tok/s</dd></div>
          <div><dt>Model fingerprint</dt><dd className={probe?.fingerprintFailed ? "danger" : ""}>
            {!probe ? "—" : probe.fingerprintFailed ? "Doesn’t match" : "No mismatch found"}</dd></div>
          <div><dt>Last failure</dt><dd>{probe ? probe.lastFailure || "None reported" : "—"}</dd></div>
          <div><dt>Last probe</dt><dd>{dateTime(item.lastProbeAtUnix ?? probe?.lastProbeAtUnix ?? null)}</dd></div>
        </dl>
      </section>
      <section className="drawer-section">
        <h3>Signed listing</h3>
        <dl className="data-list">
          <div><dt>Service ID</dt><dd className="mono">{offering.service_id}</dd></div>
          {offering.aliases.length > 0 && <div><dt>Aliases</dt><dd className="mono">{offering.aliases.join(", ")}</dd></div>}
          <div><dt>Protocols</dt><dd>{offering.protocols.map(name => protocols[name]).join(", ")}</dd></div>
          <div><dt>Context window</dt><dd>{number(offering.context_length)} tokens</dd></div>
          <div><dt>Longest reply</dt><dd>{number(offering.max_output_tokens)} tokens</dd></div>
          <div><dt>Quantization</dt><dd>{offering.hardware_hint?.quantization?.toUpperCase() ?? "Not stated"}</dd></div>
        </dl>
        <table className="rates">
          <thead><tr><th>USD per 1M tokens</th><th>Standard</th>
            {long && <th>Over {number(pricing.long_context_threshold)}</th>}</tr></thead>
          <tbody>
            {([["Input", "input"], ["Cache read", "cache_read"], ["Cache write", "cache_write"], ["Output", "output"]] as const)
              .map(([label, key]) => (
                <tr key={key}><th scope="row">{label}</th><td>{rate(pricing[key])}</td>{long && <td>{rate(long[key])}</td>}</tr>
              ))}
          </tbody>
        </table>
      </section>
    </Drawer>
  );
}
