import { useEffect, useState } from "react";
import type { DirectoryHook, PointsHook, SellerView } from "../hooks/index.js";
import { bytesToHex, hexToBytes } from "../lib/bytes.js";
import { STARCAST_CONFIG } from "../lib/config.js";
import { HttpError, browserFetch, requestJson } from "../lib/http.js";
import { manifestExpiresAt, verifyManifest } from "../lib/manifest.js";
import { decodeAccount, encodeAccount, isAccount } from "../lib/strkey.js";
import { readArray, readBoolean, readInteger, readOneOf, readRecord } from "../lib/validate.js";
import { AccountSummary, useAccount } from "./Account.js";
import { shorten } from "./format.js";
import { fixed } from "./sellerEconomics.js";
import { Icon } from "./StarcastIcon.js";
import { Notice, Spinner } from "./ui.js";

const toolStatus = { passed: "Passed", failed: "Failed", untested: "Not tested", unsupported: "Not supported" };
const instant = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : null;
const date = (at?: number | null) => at ? new Date(at * 1000).toLocaleString() : "Unknown";
const amount = (value: unknown) => typeof value === "string" && /^\d{1,39}$/.test(value)
  ? fixed(BigInt(value), 10_000_000n, 7) : "Unknown";

async function sellerStatus(pk: string, signal: AbortSignal) {
  const config = STARCAST_CONFIG;
  const raw = await requestJson(browserFetch, config.directoryUrl, "/v1/sellers/" + pk, { signal });
  const now = Math.floor(Date.now() / 1000);
  const manifest = await verifyManifest(raw.manifest, { nowUnix: now, allowLocalEndpoints: config.allowLocalEndpoints });
  if (manifest.seller_ed25519_pk !== pk || raw.seller_id !== pk || !manifest.settlement_chains.includes(config.chain) ||
      raw.settlement_chain !== config.chain || raw.expires_at_unix !== manifestExpiresAt(manifest)) throw new Error();
  const rows = readArray(raw.offerings, "offers", 64).map(value => {
    const offer = readRecord(value, "offer");
    const spec = manifest.offerings.find(item => item.service_id === offer.service_id);
    if (!spec) throw new Error();
    const evidence = readRecord(offer.evidence, "evidence");
    const lastFailure = offer.last_failure === null ? null :
      typeof offer.last_failure === "string" && /^[a-z_0-9-]{1,48}$/.test(offer.last_failure)
        ? offer.last_failure.replaceAll("_", " ") : "unspecified failure";
    return {
      service: spec.service_id, spec, declaresTools: spec.supports_tools,
      status: readOneOf(offer.status, "status", ["pending", "suspended", "listed"] as const),
      probing: offer.probing === true, busy: evidence.busy === true, overLimit: offer.over_probe_limit === true,
      tools: readOneOf(evidence.tools, "tools", ["passed", "failed", "untested", "unsupported"] as const),
      last: instant(offer.last_probe_at_unix), next: instant(evidence.next_probe_at_unix),
      success: instant(evidence.last_pass_at_unix), until: instant(evidence.fresh_until_unix),
      probes: readInteger(evidence.probes_total, "probes"), failure: lastFailure,
      reserve: amount(offer.probe_max_stroops), cost: amount(offer.last_probe_stroops),
    };
  });
  if (rows.length !== manifest.offerings.length || new Set(rows.map(row => row.service)).size !== rows.length) throw new Error();
  return { rows, manifest, generated: readInteger(raw.generated_at_unix, "generated"), expires: manifestExpiresAt(manifest),
    mode: manifest.endpoint_mode, paused: readBoolean(raw.paused, "paused"), online: readBoolean(raw.online, "online") };
}

type PublicRecord = Awaited<ReturnType<typeof sellerStatus>>;
interface Result { key: string; data?: PublicRecord; missing?: boolean; }

function admission(item: SellerView["offerings"][number] | undefined, data: PublicRecord | undefined,
  row: PublicRecord["rows"][number] | undefined, fresh: boolean, now: number) {
  if (!row || !data) return "Listing status unknown";
  if (!fresh) return "Out of date";
  if (data.paused) return "Paused";
  if (!data.online) return "Offline";
  if (row.status === "suspended") return "Suspended";
  if (row.overLimit) return "Over test budget";
  if (row.busy) return "Busy";
  if (row.status === "pending") return row.probing ? "Testing" : "Pending";
  if (!row.until || row.until <= now || !row.success || row.success > data.generated || row.probes < 1) return "Test results out of date";
  if (row.failure) return "Test failed";
  const signed = item && manifestExpiresAt(item.manifest) > now &&
    item.manifest.endpoint_mode === data.mode && item.manifest.endpoint_url === data.manifest.endpoint_url &&
    item.manifest.encryption_x25519_pk === data.manifest.encryption_x25519_pk &&
    JSON.stringify(row.spec) === JSON.stringify(item.offering);
  return signed ? "Listed" : "Waiting for a signed offer";
}

export function SellerCheck({ directory, points }: { directory: DirectoryHook; points: PointsHook }) {
  const [input, setInput] = useState("");
  const [checked, setChecked] = useState("");
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<Result>();
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const candidates = [...new Set(directory.offerings.map(item => item.sellerAddress))].slice(0, 5);
  const key = isAccount(checked) ? bytesToHex(decodeAccount(checked)) : /^[a-f0-9]{64}$/.test(checked) ? checked : "";
  const address = key ? encodeAccount(hexToBytes(key, 32, "seller")) : "";
  const seller = key ? directory.lookupSeller(key) : null;
  const account = useAccount(points, address);
  useEffect(() => {
    if (!key) { setResult(undefined); return; }
    const controller = new AbortController();
    let active = true;
    const timer = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 5000);
    setNow(Math.floor(Date.now() / 1000));
    void sellerStatus(key, controller.signal).then(
      data => { if (active) setResult({ key, data }); },
      err => { if (active) setResult({ key, missing: err instanceof HttpError && err.status === 404 }); },
    );
    return () => { active = false; clearInterval(timer); controller.abort(); };
  }, [key, retry, directory.fetchedAt]);
  const check = (raw: string) => {
    const value = raw.trim();
    const normalized = value.length === 56 ? value.toUpperCase() : value.toLowerCase();
    if (normalized === checked) { account.retry(); setRetry(n => n + 1); void directory.refresh(); }
    setInput(normalized); setChecked(normalized); setResult(undefined);
  };
  const recent = (value?: number | null) => !!value && now >= value - 15 && now - value < 120;
  const current = result?.key === key ? result : null;
  const data = current?.data;
  const statusFresh = data && recent(data.generated) && data.expires > now;
  const signed = seller?.offerings.filter(item => manifestExpiresAt(item.manifest) > now) ?? [];
  const fresh = !directory.error && recent(directory.generatedAtUnix) && recent((directory.fetchedAt ?? 0) / 1000);
  const checking = directory.loading && !seller;
  const probe = seller?.telemetry[0];
  const listed = signed.filter(item => admission(item, data, data?.rows.find(row => row.service === item.offering.service_id),
    !!statusFresh && fresh, now) === "Listed").length;
  const known = !checking && fresh && (signed.length ? statusFresh : directory.complete);
  const checks: [string, boolean | null, string][] = [
    ["Listed in the directory", known ? listed > 0 : null,
      !fresh ? "Refresh the directory to check" : !known ? "Listing not yet confirmed" :
        listed ? listed + " signed listing" + (listed > 1 ? "s" : "") : "No current listing"],
    ["Encryption key verified", !signed.length ? null : signed.every(item => item.supportsE2ee),
      signed.some(item => item.supportsE2ee) ? "Signed offer includes an encryption key" : "No current key found"],
    ["Passes test requests", !fresh || !probe || seller?.telemetry.some(item => !item.probesTotal || item.passRate === null) ? null :
      !!seller?.telemetry.every(entry => (entry.passRate ?? 0) >= 0.8 && !entry.fingerprintFailed),
      probe ? seller!.telemetry.reduce((sum, item) => sum + item.probesPassed, 0) + " of " +
        seller!.telemetry.reduce((sum, item) => sum + item.probesTotal, 0) + " test requests passed" : "No test results yet"],
    ["Points history", !account.account ? null : account.account.epochs.length > 0,
      account.account ? account.account.epochs.length + (account.account.epochs.length === 1 ? " week" : " weeks") + " on record" :
        account.failed ? "Couldn’t load points" : "Looking up points"],
  ];
  return (
    <section className="seller-check sell-section panel" aria-labelledby="check-title">
      <div>
        <h2 id="check-title">Check your node</h2>
        <p>Look up a seller’s public listings, test results and points.</p>
      </div>
      <form className="search-form" onSubmit={event => { event.preventDefault(); check(input); }}>
        <label className="input-shell">
          <Icon name="search" size={15} />
          <input type="search" id="sell-lookup" className="mono" autoFocus autoCapitalize="off" spellCheck={false}
            autoComplete="off" value={input} maxLength={64} aria-label="Stellar address or seller public key"
            aria-invalid={!!checked && !key} placeholder="Stellar address or public key" onChange={event => { setInput(event.target.value); setChecked(""); }} />
        </label>
        <button className="btn primary" type="submit" disabled={!input.trim()}>Check</button>
      </form>
      {candidates.length > 0 && <div className="seller-chips">
        <span>From the directory</span>
        {candidates.map(id => <button type="button" key={id} onClick={() => check(id)}
          title={id} className="pill mono" aria-pressed={id === address}>{shorten(id, 5, 4)}</button>)}
      </div>}
      {directory.error && <Notice tone="warning">{directory.error}</Notice>}
      {checked && !key ? <p className="warning" role="status">Enter a Stellar address starting with G or a 64-character public key in hex.</p> : key && <>
        <ul className="checks" aria-label="Diagnostics">
          {checks.map(([name, passed, detail]) => (
            <li key={name} data-result={passed === null ? "pending" : passed ? "passed" : "failed"}>
              <span className="check-mark">{passed !== null && <Icon name={passed ? "check" : "close"} size={12} />}</span>
              <strong>{name}<span className="sr-only">{passed === null ? ": not known yet" : passed ? ": passed" : ": failed"}</span></strong>
              <span>{detail}</span>
            </li>
          ))}
        </ul>
        {!current ? <p role="status">Checking which models are listed…</p> :
          current.missing ? <p>No current listing found. The offer may have expired or been removed.</p> :
          !data ? <p>Couldn’t check the current listing. Showing the latest saved results.</p> :
          !statusFresh ? <p className="warning">These results are out of date. Refresh to check the listing.</p> :
          <p>{data.mode === "tunnel" ? "Tunnel" : "Direct endpoint"} · {data.online ? "Connected" : "Offline"} · Checked {date(data.generated)}</p>}
        <div className="seller-result">
          <NodeStatus seller={seller} data={data} fresh={!!statusFresh && fresh} now={now} />
          <div>
            {account.loading && <p role="status" className="inline"><Spinner />Looking up seller points…</p>}
            {account.failed && <Notice>This account’s points couldn’t be loaded.</Notice>}
            {account.account && <AccountSummary account={account.account} sellerOnly />}
          </div>
        </div>
      </>}
    </section>
  );
}

function NodeStatus({ seller, data, fresh, now }: {
  seller: SellerView | null; data?: PublicRecord; fresh: boolean; now: number;
}) {
  const ids = new Set([
    ...data?.rows.map(row => row.service) ?? [], ...seller?.offerings.map(item => item.offering.service_id) ?? [],
    ...seller?.telemetry.map(item => item.serviceId) ?? [],
  ]);
  return <div>{Array.from(ids).map(id => {
    const item = seller?.offerings.find(model => model.offering.service_id === id);
    const probe = seller?.telemetry.find(row => row.serviceId === id);
    const row = data?.rows.find(entry => entry.service === id);
    const label = admission(item, data, row, fresh, now);
    const tools = row?.declaresTools ?? item?.offering.supports_tools;
    return <article className="node-model" key={id}>
      <div className="sell-heading">
        <h3>{id}</h3>
        <strong className={label === "Listed" ? "positive" : ""}>{label}</strong>
      </div>
      <details>
        <summary>Test history and tools</summary>
        <dl className="sell-total">
          <div><dt>Seller offers tool calls</dt><dd>{tools === true ? "Yes" : tools === false ? "No" : "Unknown"}</dd></div>
          <div><dt>Tool test</dt><dd>{row ? toolStatus[row.tools] : "Unknown"}</dd></div>
          <div><dt>Test requests</dt><dd>{row?.probes ?? probe?.probesTotal ?? "Unknown"}</dd></div>
          <div><dt>Last check</dt><dd>{date(row?.last ?? probe?.lastProbeAtUnix)}</dd></div>
          <div><dt>Last pass</dt><dd>{date(row?.success)}</dd></div>
          <div><dt>Next check</dt><dd>{date(row?.next)}</dd></div>
          <div><dt>Test reserve · test USDC</dt><dd>{row?.reserve ?? "Unknown"}</dd></div>
          <div><dt>Last check · test USDC</dt><dd>{row?.cost ?? "Unknown"}</dd></div>
        </dl>
      </details>
      {row?.failure && <p className="warning">Last failure · {row.failure}. Check the model server and try again after the next test.</p>}
      {row?.overLimit && <p>Lower the price or request size, or ask the directory operator to review the test budget.</p>}
    </article>;
  })}</div>;
}
