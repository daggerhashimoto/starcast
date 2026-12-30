import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { services } from "../hooks/services.js";
import type { ActivityAlerts } from "../hooks/useActivityAlerts.js";
import { type Attempt, CLIENTS, exportActivity, exportActivityCsv, hasMatchingSignature, supportBundle } from "../lib/activity.js";
import { type BillFilter, billed, exactNusd, filterEntries, outcomeText, sellerOf, statuses, summaries } from "../lib/activity_views.js";
import { exactUsdc, receiptProvider } from "../lib/market.js";
import type { BuyerActions } from "./AccountChannels.js";
import { ActiveBillFilter, BillUsage, DateShortcuts, clientName } from "./BillUsage.js";
import { ChannelInspector } from "./ChannelInspector.js";
import { ComparePrices } from "./PriceHistory.js";
import { downloadCsv, downloadJson } from "./download.js";
import { amount, dateTime, number, plural, rate, shorten } from "./format.js";
import { Icon } from "./StarcastIcon.js";
import { CopyValue, Drawer, Notice, SearchField, Toggle } from "./ui.js";

type OpenChat = (chat: string, message: string) => void;
const PAGE = 10;
const DEFAULTS = { query: "", source: "", client: "", from: "", to: "" };
const shortDate = (ms: number) => dateTime(ms / 1000);
const exact = (value: string) => exactUsdc(BigInt(value)) + " USDC";

function Inspector({ entry, actions, openChat }: { entry: Attempt; actions: BuyerActions; openChat: OpenChat }) {
  const { bill, receipt, channelId, threadId, messageId } = entry;
  const [lookup, allowLookup] = useState<string>();
  const imported = entry.source === "tool";
  const provider = receiptProvider(entry.processors);
  const [valid, set] = useState<boolean>();
  useEffect(() => {
    let active = true;
    set(undefined);
    if (receipt) void hasMatchingSignature(entry).then(v => { if (active) set(v); }, () => { if (active) set(false); });
    return () => { active = false; };
  }, [entry, receipt]);
  const message = threadId && messageId && actions.chat.chats.find(c => c.id === threadId)?.messages.find(m => m.id === messageId);
  const usage = bill?.usage;
  return <>
    <section className="drawer-section request-detail">
      <div className="request-heading">
        <h3>{entry.serviceId}</h3>
        <p>{shortDate(entry.startedAt)} · {clientName(entry.client)} · {statuses[entry.stage]}</p>
      </div>
      <p className="big-amount">{bill ? <>{exactNusd(BigInt(bill.turnNusd))} <span>USDC</span></> : entry.source === "relay" ? "Free" : "Bill unavailable"}</p>
      <p>{outcomeText[entry.stage]}</p>
      {entry.partial && <Notice tone="warning">The reply was cut short. You may still owe for tokens already used.</Notice>}
      {message && <button type="button" className="btn reply-link" onClick={() => openChat(threadId!, message.id)}>
        <Icon name="chat" size={16} />Open this reply</button>}
      <dl className="data-list">
        <div><dt>Request ID</dt><dd><CopyValue label="request ID" value={entry.requestId} /></dd></div>
        {entry.source === "tool" && entry.testedProfile && <div><dt>Profile at import</dt><dd>
          <CopyValue label="tested profile" value={entry.testedProfile} /></dd></div>}
        {entry.sellerPk && <div><dt>Seller</dt><dd><CopyValue label="seller address" value={sellerOf(entry)} /></dd></div>}
        {entry.encrypted && !imported && <div><dt>Messages</dt><dd className="positive">Encrypted</dd></div>}
        {provider && <div><dt>{imported ? "Provider when selected" : "Provider"}</dt><dd>{provider}</dd></div>}
        {entry.maxStroops !== undefined && <div><dt>Request limit</dt><dd>{exact(entry.maxStroops)}</dd></div>}
        {entry.lockedStroops !== undefined && <div><dt>Held when sent</dt><dd>{exact(entry.lockedStroops)}</dd></div>}
      </dl>
      {entry.timeline?.length ? <details className="request-trace">
        <summary>Request timeline</summary>
        <ol aria-label="Local request events">{entry.timeline.map(({ stage, at }, i) => <li key={i}>
          <strong>{statuses[stage]}</strong>
          <time dateTime={new Date(at).toISOString()}>{shortDate(at)}</time>
        </li>)}</ol>
        <p>These times come from this device. Check the channel for payment times on Stellar.</p>
      </details> : entry.source === "tool" && <p>Imported from the CLI. This device didn’t see the original request.</p>}
    </section>
    {bill && <section className="drawer-section request-detail">
      <h3>Seller bill</h3>
      <dl className="data-list">
        <div><dt>Sequence</dt><dd>{bill.seq}</dd></div>
        <div><dt>Running channel total</dt><dd>{exact(bill.cumulativeStroops)}</dd></div>
        <div><dt>Reply hash</dt><dd>{entry.responseChecked ? "Matched when received" : "Not checked here"}</dd></div>
        <div><dt>Seller signature</dt><dd>{!receipt ? "Summary only" : valid === undefined ? "Checking…" : valid ? "Verified" : "Mismatch"}</dd></div>
      </dl>
      {valid === false && <Notice>Couldn’t verify this saved receipt. Compare it with the original export.</Notice>}
    </section>}
    {channelId && (imported && lookup !== entry.requestId ?
      <section className="drawer-section">
        <h3>Channel on Stellar</h3>
        <CopyValue label="channel ID" value={channelId} />
        <p>To check payment, we send the public channel ID to Stellar Testnet and Starcast’s activity service.
          Only your CLI wallet can approve payments.</p>
        <button type="button" className="btn" onClick={() => allowLookup(entry.requestId)}>Check channel on Testnet</button>
      </section> :
      <ChannelInspector key={channelId} {...actions} id={channelId} focus={entry} />)}
    <section className="drawer-section request-detail">
      {bill && usage && <>
        <h3>Usage and pricing</h3>
        <p>We add up the exact charges, then round the channel total up to the nearest 0.0000001 USDC.</p>
        <details className="history-ledger">
          <summary>Token breakdown</summary>
          <dl className="data-list">
            <div><dt>Input tokens</dt><dd>{number(usage.input_tokens)}</dd></div>
            <div><dt>Cache read</dt><dd>{number(usage.cache_read_tokens)}</dd></div>
            <div><dt>Cache write</dt><dd>{number(usage.cache_write_tokens)}</dd></div>
            <div><dt>Output tokens</dt><dd>{number(usage.output_tokens)}</dd></div>
            <div><dt>Reasoning tokens</dt><dd>{number(usage.reasoning_tokens)}</dd></div>
          </dl>
        </details>
        <details className="history-ledger">
          <summary>Rates per million tokens</summary>
          {[bill.pricing, ...(bill.pricing.long_context ? [bill.pricing.long_context] : [])].map((rates, i) =>
            <dl className="data-list" key={i}>
              {i !== 0 && <div><dt>Above</dt><dd>{number(bill.pricing.long_context_threshold)} input tokens</dd></div>}
              <div><dt>Input</dt><dd>{rate(rates.input)}</dd></div>
              <div><dt>Cache read / write</dt><dd>{rate(rates.cache_read)} / {rate(rates.cache_write)}</dd></div>
              <div><dt>Output and reasoning</dt><dd>{rate(rates.output)}</dd></div>
            </dl>)}
        </details>
        <details className="history-ledger">
          <summary>Receipt hashes</summary>
          <dl className="data-list">
            <div><dt>Receipt SHA-256</dt><dd><CopyValue label="receipt hash" value={bill.receiptHash} /></dd></div>
            {receipt && valid && <>
              <div><dt>Request SHA-256</dt><dd><CopyValue label="request hash" value={receipt.request_hash} /></dd></div>
              <div><dt>Reply SHA-256</dt><dd><CopyValue label="reply hash" value={receipt.response_hash} /></dd></div>
            </>}
          </dl>
        </details>
      </>}
      <details className="request-trace">
        <summary>Preview support report</summary>
        <p>Review the times and amounts before sharing. The report includes only the fields below.</p>
        <pre>{supportBundle(entry)}</pre>
        <button type="button" className="text-link" onClick={() => downloadJson("starcast-support.json", supportBundle(entry))}>
          Download support report</button>
      </details>
    </section>
  </>;
}

function EvidenceControls({ busy }: { busy: boolean }) {
  const { activity, history } = services();
  const local = useSyncExternalStore(history.subscribe, history.getSnapshot);
  const { alerts, keepProof, entries } = useSyncExternalStore(activity.subscribe, activity.getSnapshot);
  const [confirmation, ask] = useState<"clear" | "remove">();
  const [working, set] = useState(false);
  async function erase() {
    set(true);
    if (confirmation === "clear") await activity.clear();
    else if (confirmation === "remove") await activity.keepProof(false);
    ask(undefined);
    set(false);
  }
  return <details className="history-ledger evidence-settings">
    <summary>Receipt privacy and storage</summary>
    <p>{local.isEnabled ? "This browser encrypts your request summaries and profiles along with your chats."
      : "History is off. Closing this tab clears requests and profiles."} Starcast keeps up to 750 requests and 32 profiles. Payment recovery records are stored separately.</p>
    <div className="between">
      <span>Keep signed receipts for future requests</span>
      <Toggle checked={keepProof} label="Keep signed receipts" onChange={keep => {
        if (keep) void activity.keepProof(true);
        else ask("remove");
      }} />
    </div>
    <p>Signed receipts include public IDs, token counts, prices and hashes. They leave out messages and payment approvals.</p>
    <div className="between">
      <span>Show billing alerts in Activity</span>
      <Toggle checked={alerts} label="Show billing alerts" onChange={on => void activity.enableAlerts(on)} />
    </div>
    <p>Get in-app alerts about incomplete bills, payment issues and channels that may still be open.</p>
    {!confirmation ? <button className="text-link" type="button" onClick={() => ask("clear")} disabled={!entries.length || busy}>Clear request activity</button> :
      <div className="review-action">
        <p>{confirmation === "clear" ? "Erase all requests and signed receipts on this device? You’ll keep chat summaries, profiles and payment recovery records." :
          "Stop saving signatures and remove existing ones? You’ll keep the request summaries."}</p>
        <div className="inline"><button className="btn" type="button" disabled={working || busy} onClick={() => void erase()}>
          {confirmation === "clear" ? "Erase request records" : "Remove signatures"}</button>
          <button className="btn" type="button" onClick={() => ask(undefined)}>Cancel</button></div>
      </div>}
  </details>;
}

function ReviewList({ alerts, actions, show }: { alerts: ActivityAlerts; actions: BuyerActions; show: (id: string) => void }) {
  const { activity } = services();
  const [channel, open] = useState<string>();
  const [more, expand] = useState(false);
  const { requests, channels, oldReserve, count } = alerts;
  return <>
    {count > 0 && <section className="billing-alerts" aria-label="Billing alerts">
      <h2>Needs review ({count})</h2>
      {channels.map(id => <div key={id}>
        <button type="button" className="text-link" onClick={() => open(id)}>Check payment · {shorten(id)}</button>
        <button type="button" className="text-link" onClick={() => activity.resolved(id)}>Dismiss</button>
      </div>)}
      {oldReserve && <p>Some USDC is still held. A channel on this device is over 15 minutes old.
        {" "}<a className="text-link" href="#activity/channels">Check open channels</a></p>}
      {requests.slice(0, more ? requests.length : 3).map(({ reason, entry }) => <div key={entry.requestId}>
        <button type="button" className="text-link" onClick={() => show(entry.requestId)}>
          {reason} · {entry.serviceId} · {shortDate(entry.startedAt)}</button>
        <button type="button" className="text-link" onClick={() => void activity.review(entry.requestId, entry.stage)}>Dismiss</button>
      </div>)}
      {requests.length > 3 && <button type="button" className="text-link" onClick={() => expand(!more)}>
        {more ? "Show fewer" : "Review all alerts"}</button>}
    </section>}
    {channel && <Drawer title="Channel" onClose={() => open(undefined)}><ChannelInspector id={channel} {...actions} /></Drawer>}
  </>;
}

export function RequestActivity({ actions, openChat, alerts, requestId }: {
  actions: BuyerActions; openChat: OpenChat; alerts: ActivityAlerts; requestId?: string;
}) {
  const { activity } = services();
  const { entries, saved, unreadable } = useSyncExternalStore(activity.subscribe, activity.getSnapshot);
  const [selection, choose] = useState(requestId);
  const [fields, edit] = useState(DEFAULTS);
  const [group, select] = useState<BillFilter>();
  const [showFilters, expand] = useState(false);
  const filters = useRef<HTMLDivElement>(null);
  const [limit, show] = useState(PAGE);
  const apply = (key: keyof typeof fields, value: string) => { edit(old => ({ ...old, [key]: value })); show(PAGE); };
  const selected = entries.find(e => e.requestId === selection);
  const chatOnly = useMemo(() => summaries(actions.chat.chats, entries), [actions.chat.chats, entries]);
  const filtered = useMemo(() => filterEntries(entries, fields, group), [entries, fields, group]);
  const totals = billed(filtered);
  const invalid = !!(fields.to && fields.from && fields.to < fields.from);
  const filterCount = [fields.client, fields.source, fields.from || fields.to].filter(Boolean).length;
  const client = CLIENTS.find(id => id === fields.client);
  const source = fields.source === "chat" ? "Chat" : fields.source === "relay" ? "Free chat" : fields.source === "tool" ? "Tools" : "";
  const active = [source, client && clientName(client), fields.from && "From " + fields.from, fields.to && "To " + fields.to].filter(Boolean);
  return <>
    {(!saved || !actions.chat.isSaved) && <Notice tone="warning">Some activity couldn’t be saved. Keep this tab open to view it.</Notice>}
    {!actions.chat.keepsHistory && <Notice tone="info">Saving is off. Activity is available in this tab only.</Notice>}
    {unreadable > 0 && <Notice tone="warning">Couldn’t read {plural(unreadable, "record")}. They are excluded from totals.</Notice>}
    <ReviewList alerts={alerts} actions={actions} show={choose} />
    {!entries.length ? <div className="activity-empty">
      <Icon name="ledger" size={32} />
      <h2>No requests on this device</h2>
      <p>Start a chat or import a signed test receipt in Developers to see usage and charges here.</p>
      <div className="inline">
        <a href="#chat" className="btn primary"><Icon name="chat" size={16} />Start a chat</a>
        <a className="text-link" href="#developers">Connect a tool</a>
      </div>
    </div> : <>
      <dl className="activity-totals">
        <div><dt>Total billed</dt><dd>{exactNusd(totals.sum)} <span>USDC</span></dd></div>
        <div><dt>Requests</dt><dd>{number(filtered.length)}</dd></div>
        <div><dt>With a bill</dt><dd>{number(totals.count)}</dd></div>
        <div><dt>Unresolved</dt><dd className={totals.pending ? "warning" : undefined}>{number(totals.pending)}</dd></div>
      </dl>
      <p>This total excludes free requests and disputed bills. <a className="text-link" href="#activity/channels">Check payments in Channels</a></p>
      <div className="activity-filters" role="group" aria-label="Request filters" ref={filters} tabIndex={-1}>
        <div className="activity-toolbar">
          <SearchField label="Search requests" placeholder="Search" value={fields.query} onChange={value => apply("query", value)} />
          <button className="btn filter-requests" type="button" aria-controls="request-options" aria-expanded={showFilters} onClick={() => expand(!showFilters)}>
            <Icon name="tune" size={15} />Filters{filterCount > 0 && ` (${filterCount})`}</button>
          <DateShortcuts dates={fields} change={range => { edit(old => ({ ...old, ...range })); show(PAGE); }} />
          <button className="text-link export-requests" type="button" aria-label="Export metadata" disabled={!filtered.length}
            title="Includes model names, dates, usage and charges. Excludes account IDs, keys, prompts, files and signatures."
            onClick={() => downloadJson("starcast-activity.json", exportActivity(filtered))}>
            <Icon name="download" size={16} /><span>Export metadata</span></button>
        </div>
        <div className="request-options" id="request-options" hidden={!showFilters}>
          <span className="select-shell">
            <select value={fields.source} onChange={e => apply("source", e.target.value)} aria-label="Source">
              <option value="">All sources</option><option value="chat">Chat</option>
              <option value="relay">Free chat</option><option value="tool">Tools</option>
            </select><Icon name="down" size={14} />
          </span>
          <span className="select-shell">
            <select value={fields.client} onChange={e => apply("client", e.target.value)} aria-label="Client">
              <option value="">All clients</option>{CLIENTS.map(id => <option value={id} key={id}>{clientName(id)}</option>)}
            </select><Icon name="down" size={14} />
          </span>
          <label className="input-shell">From<input type="date" aria-label="From UTC" value={fields.from} onChange={e => apply("from", e.target.value)} /></label>
          <label className="input-shell">To<input type="date" aria-label="To UTC" value={fields.to} onChange={e => apply("to", e.target.value)} /></label>
        </div>
        {(group || fields.query || filterCount > 0) && <div className="active-filters">
          <span aria-live="polite" className={invalid ? "warning" : undefined}>
            {invalid ? "Choose an end date on or after the start." :
              [`${filtered.length} of ${entries.length}`, ...(showFilters ? [] : active), "UTC"].join(" · ")}
          </span>
          <button type="button" className="text-link"
            onClick={() => { edit(DEFAULTS); select(undefined); show(PAGE); filters.current?.focus(); }}>Reset filters</button>
        </div>}
        {group && <ActiveBillFilter group={group} clear={() => { select(undefined); show(PAGE); filters.current?.focus(); }} />}
      </div>
      {!filtered.length ? <p className="request-empty">No matching requests.</p> : <>
        <div className="request-head" aria-hidden="true">
          <span>Model</span><span>Client and seller</span><span>Status</span><span>Charge</span>
        </div>
        <ol className="request-list" aria-label="Request history">
          {filtered.slice(0, limit).map(entry => <li key={entry.requestId}>
            <button type="button" aria-haspopup="dialog" onClick={() => choose(entry.requestId)}>
              <span><strong>{entry.serviceId}</strong><small>{shortDate(entry.startedAt)}{entry.bill ? ` · #${entry.bill.seq}` : ""}</small></span>
              <span>{clientName(entry.client)}<small>{entry.sellerPk ? shorten(sellerOf(entry)) : "Free chat"}</small></span>
              <span>{statuses[entry.stage]}{entry.partial ? " · partial" : ""}
                {entry.encrypted && entry.source !== "tool" && <small>Encrypted</small>}</span>
              <span className="request-charge">{entry.bill ? exactNusd(BigInt(entry.bill.turnNusd)) + " USDC" : entry.source === "relay" ? "Free" : "—"}</span>
              <Icon name="down" className="forward" size={15} />
            </button>
          </li>)}
        </ol>
        {filtered.length > limit && <button type="button" className="text-link more-requests" onClick={() => show(limit + PAGE)}>
          Load more requests ({number(filtered.length - limit)} left)</button>}
      </>}
      {totals.count > 0 && <BillUsage entries={filtered} totals={totals} select={focus => { select(focus); show(PAGE); filters.current?.focus(); }} />}
      <ComparePrices entries={filtered} />
      {filtered.length > 0 && <details className="history-ledger">
        <summary>Export fields and CSV</summary>
        <p>Both formats include UTC time, source, client, model, status, delivery and encryption flags,
          token counts and cost in nanodollars for {plural(filtered.length, "request")}.
          They exclude prompts, replies, attachments, keys, account IDs and signatures.</p>
        <button type="button" className="text-link" onClick={() => downloadCsv("starcast-activity.csv", exportActivityCsv(filtered))}>
          Download CSV</button>
      </details>}
    </>}
    {!!chatOnly.length && <details className="history-ledger">
      <summary>Chat summaries without activity records ({chatOnly.length})</summary>
      <p>These chats have no matching bill in Activity, so we left them out of the totals.</p>
      {chatOnly.map(({ threadId, message }) => <button type="button" key={message.id} className="text-link"
        onClick={() => openChat(threadId, message.id)}>{message.model} · {shortDate(message.createdAt)} · {amount(message.receipt!.turnCostUsdc)} USDC · Summary only</button>)}
    </details>}
    <EvidenceControls busy={actions.chat.isStreaming || actions.chat.isSettling} />
    {selected && <Drawer title="Request details" onClose={() => choose(undefined)}>
      <Inspector entry={selected} actions={actions} openChat={openChat} />
    </Drawer>}
  </>;
}
