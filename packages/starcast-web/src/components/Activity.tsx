import { useCallback, useEffect, useRef, useState } from "react";
import type { PointsHook } from "../hooks/index.js";
import type { ActivityAlerts } from "../hooks/useActivityAlerts.js";
import { services } from "../hooks/services.js";
import { HttpError } from "../lib/http.js";
import { usePolling } from "../hooks/usePolling.js";
import { formatStroops } from "../lib/amounts.js";
import type { NetworkActivitySnapshot } from "../lib/lifecycle.js";
import { pointsLink, type Route } from "../lib/navigation.js";
import { AccountChannels, type BuyerActions } from "./AccountChannels.js";
import { ActivityNav } from "./ActivityNav.js";
import { dateTime, number, shorten, weekLabel } from "./format.js";
import { RequestActivity } from "./RequestActivity.js";
import { Icon } from "./StarcastIcon.js";
import { CopyButton, Notice, Spinner } from "./ui.js";
import "../styles/activity.css";

const explanations = {
  requests: "Review requests, charges and receipts on this device.",
  channels: "See how much USDC is held, pay a seller or request a refund.",
  seller: "Check a seller’s public payouts, fees and refunds on Testnet.",
  network: "Track Starcast usage on Stellar Testnet.",
};
const cohorts = { directory_probe: "Directory checks", testnet_demo: "Testnet demos", external_pilot: "Opt-in pilots", unclassified: "Unclassified" };

const kinds = {
  channel_opened: "Channel opened", channel_topped_up: "Funds added", channel_close_requested: "Close requested",
  channel_settled: "Payment settled", channel_cancelled: "Channel cancelled", channel_timeout_refunded: "Refund issued",
};

function RecentActivity({ snapshot }: { snapshot: NetworkActivitySnapshot }) {
  const [all, showAll] = useState(false);
  const rows = snapshot.recent;
  if (!rows) return null;
  const totals = snapshot.cohorts.reduce((sum, c) => ({
    channels: sum.channels + c.channels, paid: sum.paid + c.settled, spent: sum.spent + c.spend,
  }), { channels: 0, paid: 0, spent: 0n });
  return <>
    <dl className="activity-totals network-summary">
      <div><dt>Test USDC paid</dt><dd>{formatStroops(totals.spent)}</dd></div>
      <div><dt>Channels</dt><dd>{number(totals.channels)}</dd></div>
      <div><dt>Paid channels</dt><dd>{number(totals.paid)}</dd></div>
    </dl>
    <section className="network-recent" aria-labelledby="network-recent-title">
      <div className="between">
        <h2 id="network-recent-title">Recent activity</h2>
        {rows.length > 6 && <button type="button" className="text-link" aria-expanded={all}
          aria-controls="network-events" onClick={() => showAll(!all)}>{all ? "Show fewer" : "Show all " + rows.length}</button>}
      </div>
      {rows.length ? <ol id="network-events">
        {rows.slice(0, all ? rows.length : 6).map(row => (
          <li key={row.id}>
            <span className="event-name">
              <Icon name={row.type === "channel_settled" ? "voucher" :
                row.type === "channel_timeout_refunded" || row.type === "channel_cancelled" ? "refund" : "channel"} size={17} />
              {kinds[row.type]}
            </span>
            <time dateTime={new Date(row.time * 1000).toISOString()}>{dateTime(row.time)}</time>
            <span className="event-ledger">Ledger {number(row.ledger)}</span>
            <span className="event-tx"><code title={row.tx}>{shorten(row.tx, 6, 4)}</code>
              <CopyButton value={row.tx} label="transaction hash" /></span>
            <span className="event-amount">{row.amount !== null && <>{formatStroops(row.amount)} <small>USDC</small></>}</span>
          </li>
        ))}
      </ol> : <p>{snapshot.complete ? "No channel activity yet." : "No events in the available history."}</p>}
    </section>
  </>;
}

function NetworkActivity({ points }: { points: PointsHook }) {
  const [snapshot, set] = useState<NetworkActivitySnapshot | "weekly" | null>();
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    request.current?.abort();
    const ctrl = new AbortController();
    request.current = ctrl;
    try {
      const result = await services().index.statistics(ctrl.signal);
      if (ctrl.signal.aborted) return;
      set(result);
      setFailed(false);
    } catch (error) {
      if (ctrl.signal.aborted) return;
      const legacy = error instanceof HttpError && error.status === 404;
      set(last => last || (legacy ? "weekly" : null));
      setFailed(true);
    }
  }, []);
  usePolling(refresh, 30_000);
  useEffect(() => () => request.current?.abort(), []);
  if (snapshot === undefined || (snapshot === "weekly" && points.loading && !points.epochs.length)) {
    return <p className="inline" role="status"><Spinner /> Checking activity…</p>;
  }
  const retry = <button type="button" className="btn" aria-label="Refresh totals" title="Refresh totals" onClick={() => {
    if (snapshot === "weekly") void points.refresh();
    void refresh();
  }}>
    <Icon name="again" size={15} /><span>Refresh totals</span></button>;
  if (snapshot === null || (snapshot === "weekly" && !points.epochs.length)) return <div className="activity-empty">
    <Icon name="network" size={32} />
    <h2><span role="status">Network totals unavailable</span></h2>
    <p>We couldn’t load network activity. Your saved requests are still available.</p>
    <div className="inline">{retry}<a className="text-link" href="#activity/requests">View requests</a></div>
  </div>;
  // Older deployments publish weekly Points counts but no request or settlement breakdown.
  if (snapshot === "weekly") {
    const weeks = points.epochs.slice(0, 4);
    return <>
      <div className="between network-tools"><h2>Weekly activity</h2>{retry}</div>
      <p>Choose a week to see its Points rankings and audit.</p>
      {(!points.health?.ok || points.health.stale || points.error) &&
        <Notice tone="warning">These are the latest counts we have. Recent activity may be missing.</Notice>}
      <div className="public-totals weekly-counts">
        <table aria-label="Weekly Points counts">
          <thead><tr><th>Week (UTC)</th><th>Channels</th><th>Buyers</th><th>Sellers</th></tr></thead>
          <tbody>{weeks.map(week => <tr key={week.epochId}>
            <th scope="row">
              <a href={pointsLink("audit", undefined, week.epochId)} title={week.epochId} className="text-link">{weekLabel(week)}</a>
              {!week.historyComplete && <small className="warning">Partial</small>}
            </th>
            <td>{number(week.channels)}</td><td>{number(week.buyers)}</td><td>{number(week.sellers)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p>Counts can change until the audit is final.
        {weeks.some(w => w.buyers == null || w.sellers == null || w.channels == null) && " A dash means the count isn’t available yet."}
        {points.health?.indexedThroughUnix != null && ` Updated through ${dateTime(points.health.indexedThroughUnix)}.`}</p>
    </>;
  }
  if (!snapshot.indexedAt) return <div className="between network-tools"><p role="status">Syncing ledger activity…</p>{retry}</div>;
  // Stellar records payments, but only the directory or an opt-in client can
  // attribute requests. Don't show a table of zeroes for a ledger-only index.
  const hasSources = snapshot.cohorts.some(row =>
    row.source !== "unclassified" && (row.attempts || row.channels || row.unmatched));
  const sources = <>
    <div className="between network-columns">
      {!snapshot.recent && <h2>By source</h2>}
      <button type="button" className="text-link" aria-expanded={expanded} aria-controls="network-totals"
        onClick={() => setExpanded(!expanded)}>{expanded ? "Fewer metrics" : "All metrics"}</button>
    </div>
    <div className="table-frame public-totals" role="region" tabIndex={0} aria-label="Activity by source"
      id="network-totals" data-expanded={expanded}>
      <table>
        <thead><tr><th>Source</th><th>Attempts</th><th>Successful</th><th>Channels</th><th>Paid channels</th><th>Sellers</th><th>USDC paid</th><th>Unmatched</th></tr></thead>
        <tbody>{snapshot.cohorts.map(row => <tr key={row.source}>
          <th scope="row">{cohorts[row.source]}</th>
          <td data-title="Attempts">{number(row.attempts)}</td><td data-title="Successful">{number(row.success)}</td>
          <td data-title="Channels">{number(row.channels)}</td><td data-title="Paid channels">{number(row.settled)}</td>
          <td data-title="Sellers">{number(row.sellers)}</td><td data-title="USDC paid">{formatStroops(row.spend)}</td>
          <td data-title="Unmatched">{number(row.unmatched)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <p>One payment can cover several requests. A dash means there’s no request count for those channels.</p>
    <dl className="activity-totals network-participants">
      <div><dt>Pilot participants with a confirmed payment</dt><dd>{number(snapshot.participants)}</dd></div>
      <div><dt>Active on multiple UTC days</dt><dd>{number(snapshot.returning)}</dd></div>
    </dl>
    <p>Participant counts cover opt-in pilots. Directory checks and demos are counted separately.</p>
  </>;
  return <>
    {(failed || !snapshot.complete || snapshot.stale) && <Notice tone="warning">{failed ?
      "Couldn’t refresh activity. Showing the last update." :
      "Some activity is missing or out of date. Totals may change."}</Notice>}
    <div className="between network-tools"><p>Updated through {dateTime(snapshot.indexedAt)}</p>{retry}</div>
    <RecentActivity snapshot={snapshot} />
    {snapshot.recent ? <details className="history-ledger network-sources">
      <summary>{hasSources ? "Activity by source" : "How to read this feed"}</summary>
      {hasSources ? sources : <p>Opening a channel sets aside test USDC. Only settled payments count as spending.
        One payment can cover several requests, so Stellar records alone can’t tell us how many requests were made.</p>}
    </details> : sources}
  </>;
}

export function Activity({ route, points, alerts, requestId, openVault, openChat, ...actions }: BuyerActions & {
  requestId?: string;
  route: Route; points: PointsHook; alerts: ActivityAlerts; openVault: () => void; openChat: (chat: string, message: string) => void;
}) {
  const tab = route.activity;
  if (route.view !== "activity") return null;
  return <div className="page-scroll" key={tab}>
      <section className="page activity-page" aria-labelledby="activity-title">
        <div className="page-title">
          <div><h1 id="activity-title">Activity</h1><p>{explanations[tab]}</p></div>
        </div>
        <ActivityNav tab={tab} />
        {tab === "requests" ? <RequestActivity actions={actions} alerts={alerts} requestId={requestId} openChat={openChat} /> : tab === "network" ? <NetworkActivity points={points} /> :
          <AccountChannels role={tab === "seller" ? "seller" : "buyer"} {...actions} openVault={openVault} />}
      </section>
  </div>;
}
