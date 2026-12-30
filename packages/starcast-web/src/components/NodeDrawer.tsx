import type { DirectoryOffering, OfferingTelemetry } from "../hooks/index.js";
import { useState } from "react";
import { exactUsdc, type MarketRow, offerTerms } from "../lib/market.js";
import { manifestExpiresAt } from "../lib/manifest.js";
import { type MarketLink, publicLink } from "../lib/navigation.js";
import { useOfferTime } from "./clock.js";
import { hasTeeLink, scoreOf } from "./fleet.js";
import { dateTime, number, percent, providerSource, rate } from "./format.js";
import { Capabilities } from "./ModelPicker.js";
import { OfferHistory } from "./PriceHistory.js";
import { Icon } from "./StarcastIcon.js";
import { CopyButton, CopyValue, Drawer, DrawerDetails, Encryption, Notice } from "./ui.js";

const protocols = { "openai-chat": "OpenAI Chat", "openai-responses": "OpenAI Responses", "anthropic-messages": "Anthropic Messages" };

export function NodeDrawer({ item, probe, onClose, startChat, choice, quote, unavailable, useTools }: {
  item: DirectoryOffering; probe?: OfferingTelemetry; onClose: () => void; startChat?: (id: string) => void;
  choice?: MarketLink; quote?: MarketRow["quote"]; unavailable?: boolean; useTools?: () => void;
}) {
  const { offering, manifest } = item;
  const provider = providerSource(item);
  const { hardware_hint: hardware } = offering;
  const pricing = offering.pricing_nusd;
  const long = pricing.long_context;
  const claimsTee = /\bTEE\b/i.test(offering.hardware_hint?.gpu ?? "") && !hasTeeLink(item);
  const [accepted, setAccepted] = useState(() => offerTerms(item));
  const changed = accepted !== offerTerms(item);
  const now = useOfferTime([item]);
  const expired = manifestExpiresAt(manifest) * 1_000 <= now;
  const disabled = changed || unavailable || !item.isReachable || expired;
  const shared = choice ?? { model: offering.service_id, seller: item.sellerPk };
  return (
    <Drawer title="Model details" onClose={onClose}>
      <section className="drawer-section offer-head">
        <h3 className="node-name">{offering.service_id} <CopyButton label="model ID" value={offering.service_id} /></h3>
        <div className="model-actions">
          <span>Seller <CopyValue value={item.sellerAddress} label="selected seller" /></span>
          <CopyButton label="offer link" text="Copy offer link" value={publicLink(shared, location)} />
        </div>
        <div className="badges"><Encryption active={item.supportsE2ee} /><Capabilities item={item} /></div>
        {expired && <p className="warning">This offer expired. Refresh the market for current prices.</p>}
        {quote && !disabled && <dl className="data-list offer-price">
          <div><dt>Estimated cost</dt><dd>{exactUsdc(quote.expectedStroops)} test USDC</dd></div>
          {quote.cold !== quote.expected && <div><dt>Without a cache discount</dt><dd>{exactUsdc(quote.coldStroops)} test USDC</dd></div>}
          <div><dt>Output limit</dt><dd>{number(choice?.outputLimit)} tokens</dd></div>
        </dl>}
        {changed && !unavailable && !expired && <Notice tone="warning">The seller changed this offer.{" "}
          {startChat ? <button className="text-link" onClick={() => setAccepted(offerTerms(item))}>Accept changes</button> :
            "Review the new terms in Chat."}</Notice>}
        {unavailable && !expired && <p className="warning">This offer is unavailable. Refresh the market to check again.</p>}
        {startChat && <div className="offer-buttons">
          <button type="button" className="btn primary" disabled={disabled} onClick={() => startChat(item.id)}>Chat with this seller</button>
          {useTools && item.supportsE2ee && <button type="button" className="btn" disabled={disabled} onClick={useTools}>Use in tools</button>}
        </div>}
        {startChat && <p className="fine-print">If this seller goes offline, your chat pauses. It won’t switch sellers automatically.</p>}
        {!item.isReachable && <p className="warning">This browser can’t reach the seller.</p>}
        {claimsTee && <p>The seller lists secure hardware without a report.</p>}
      </section>
      {!expired && !unavailable && <section className="drawer-section">
        <h3>Prices</h3>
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
      </section>}
      <DrawerDetails title="Performance tests">
        <p>The score averages recent tests of this model from this seller. Speeds can change.</p>
        <dl className="data-list">
          <div><dt>Test score</dt><dd>{percent(scoreOf(item, probe))}</dd></div>
          <div><dt>Tests passed</dt><dd>{probe ? `${percent(probe.passRate)} (${probe.probesPassed}/${probe.probesTotal})` : "—"}</dd></div>
          <div><dt>Uptime</dt><dd>{percent(probe?.uptimeRatio)}</dd></div>
          <div><dt>Time to first token</dt><dd>{item.ttftMs == null ? "—" : `${number(item.ttftMs)} ms`}</dd></div>
          <div><dt>Speed</dt><dd>{item.tokensPerSec == null ? "—" : `${number(item.tokensPerSec)} tok/s`}</dd></div>
          <div><dt>Model check</dt><dd className={probe?.fingerprintFailed ? "danger" : ""}>
            {!probe ? "—" : probe.fingerprintFailed ? "Reply didn’t match" : "No mismatch found"}</dd></div>
          <div><dt>Last failure</dt><dd>{probe ? probe.lastFailure || "None reported" : "—"}</dd></div>
          <div><dt>Last test</dt><dd>{dateTime(item.lastProbeAtUnix ?? probe?.lastProbeAtUnix ?? null)}</dd></div>
          <div><dt>Tool test</dt><dd>{item.evidence?.tools ?? "Unknown"}</dd></div>
          <div><dt>Results valid until</dt><dd>{dateTime(item.evidence?.fresh_until_unix ?? null)}</dd></div>
          <div><dt>Next test</dt><dd>{dateTime(item.evidence?.next_probe_at_unix ?? null)}</dd></div>
        </dl>
      </DrawerDetails>
      <DrawerDetails title="Model limits and hardware">
        <dl className="data-list">
          {offering.aliases.length > 0 && <div><dt>Also called</dt><dd className="mono">{offering.aliases.join(", ")}</dd></div>}
          <div><dt>APIs</dt><dd>{offering.protocols.map(name => protocols[name]).join(", ")}</dd></div>
          <div><dt>Context window</dt><dd>{number(offering.context_length)} tokens</dd></div>
          <div><dt>Longest reply</dt><dd>{number(offering.max_output_tokens)} tokens</dd></div>
          {provider && <div><dt>Provider</dt><dd>{provider}</dd></div>}
          {hardware && <div><dt>GPU listed by seller</dt><dd>{hardware.gpu} · {hardware.vram_gb} GB</dd></div>}
          {hardware?.quantization && <div><dt>Quantization</dt><dd>{hardware.quantization.toUpperCase()}</dd></div>}
        </dl>
      </DrawerDetails>
      <DrawerDetails title="Seller identity and verification">
        <p>Your browser verified that this seller signed the offer.</p>
        <dl className="data-list">
          <div><dt>Seller</dt><dd><CopyValue value={item.sellerAddress} label="seller address" /></dd></div>
          <div><dt>Ed25519 key</dt><dd><CopyValue value={item.sellerPk} label="Ed25519 public key" /></dd></div>
          {manifest.encryption_x25519_pk && <div><dt>X25519 encryption key</dt><dd>
            <CopyValue value={manifest.encryption_x25519_pk} label="X25519 public key" />
          </dd></div>}
          {hasTeeLink(item) && offering.tee_attestation_url && <div><dt>Hardware report</dt><dd>
            <a className="text-link" href={offering.tee_attestation_url} target="_blank" rel="noreferrer noopener">
              Open report <Icon name="launch" size={13} /></a></dd></div>}
          <div><dt>Signed</dt><dd>{dateTime(manifest.issued_at_unix)}</dd></div>
          <div><dt>Price expires</dt><dd>{dateTime(manifestExpiresAt(manifest))}</dd></div>
        </dl>
        {hasTeeLink(item) && <p>The seller supplied this report. Starcast checks the offer signature only.</p>}
      </DrawerDetails>
      <OfferHistory key={item.id} model={offering.service_id} seller={item.sellerPk} />
    </Drawer>
  );
}
