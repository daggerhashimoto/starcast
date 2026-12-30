import { useEffect, useRef, useState } from "react";
import type { PointsEpoch, PointsHook } from "../hooks/index.js";
import { pointsLink, type Route } from "../lib/navigation.js";
import { isAccount } from "../lib/strkey.js";
import { AccountSummary, useAccount } from "./Account.js";
import { duration, useNow } from "./clock.js";
import { dateTime, number, percent, shorten, weekLabel } from "./format.js";
import { Icon } from "./StarcastIcon.js";
import { CopyButton, Notice, Refresh, Spinner } from "./ui.js";

/** Where the week stands. Epochs run from Monday to Sunday, UTC. */
function EpochTimeline({ epoch, now }: { epoch: PointsEpoch; now: number }) {
  const length = epoch.endUnix - epoch.startUnix;
  const elapsed = Math.min(1, Math.max(0, length > 0 ? (now - epoch.startUnix) / length : 1));
  const remaining = epoch.status === "finalized" ? "Finalized" : elapsed >= 1 ? "Week complete" :
    elapsed <= 0 ? "Not started" : `${duration(epoch.endUnix - now)} remaining`;
  return (
    <div className="timeline">
      <div className="between">
        <strong>{remaining}</strong>
        <span>{percent(Math.floor(elapsed * 1000) / 1000)} elapsed</span>
      </div>
      <div className="timeline-track bar" role="progressbar" aria-label="Week progress" aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={Math.floor(elapsed * 100)}>
        <span style={{ width: `${elapsed * 100}%` }} />
      </div>
    </div>
  );
}

const mechanics = [
  ["meter", "Seller reliability", "Sellers must pass at least 80% of Starcast’s checks each week to earn points."],
  ["credits", "How payments count", "Points depend on fees paid when channels close. Sellers earn more from several independent buyers than from one large buyer."],
  ["guard", "What doesn’t count", "Channels below 0.005 USDC, circular payments and payments between linked wallets earn no points."],
] as const;

function WeekSummary({ points, epoch }: { points: PointsHook; epoch?: PointsEpoch }) {
  const { loading, epochs, health, role, error } = points;
  const now = useNow(30_000) / 1000;
  if (!epochs.length) return (
    <div className="between points-unavailable">
      <p className="inline" role="status">{loading ? <><Spinner />Checking this week’s rankings…</> :
        error ? "Weekly rankings are unavailable." : "No weekly rankings yet."}</p>
      <Refresh loading={loading} refresh={points.refresh} />
    </div>
  );
  if (!epoch) return (
    <Notice>Rankings for this week aren’t available.{" "}
      <a className="text-link" href={pointsLink("overview", role)}>Show the latest week</a>
    </Notice>
  );
  const final = epoch.status === "finalized";
  const active = epoch.status === "active" && now >= epoch.startUnix && now < epoch.endUnix;
  const delayed = !health || !health.ok || health.stale || error;
  const weekStatus = active ? "Active" : final ? "Final" : now >= epoch.endUnix ? "In review" : "Upcoming";
  return (
    <section className="epoch glass" aria-label="Weekly summary">
      <div className="week-tools">
        <label className="select-shell epoch-select">
          <select aria-label="Week" title="Week, UTC" value={epoch.epochId} disabled={loading}
            onChange={event => { location.hash = pointsLink("overview", role, event.target.value); }}>
            {epochs.map(e => <option value={e.epochId} key={e.epochId}>{weekLabel(e)}</option>)}
          </select>
          <Icon name="down" size={14} />
        </label>
        <span className={active ? "positive" : ""}>{weekStatus}</span>
        <EpochTimeline epoch={epoch} now={now} />
        <Refresh loading={loading} refresh={points.refresh} />
      </div>
      <dl className="epoch-metrics">
        <div><dt>Buyer points</dt><dd>{number(epoch.buyerPoints)}</dd></div>
        <div><dt>Seller points</dt><dd>{number(epoch.sellerPoints)}</dd></div>
        <div><dt>Buyers</dt><dd>{number(epoch.buyers)}</dd></div>
        <div><dt>Sellers</dt><dd>{number(epoch.sellers)}</dd></div>
        <div><dt>Channels</dt><dd>{number(epoch.channels)}</dd></div>
      </dl>
      <details className="epoch-audit">
        <summary id="points-audit">
          <strong>{final ? "Final audit" : "Score review"}</strong>
          <span className={delayed || !epoch.historyComplete ? "warning" : ""}>
            {!epoch.historyComplete ? "Partial history" : delayed ? "Updates delayed" :
              health.indexedThroughUnix != null ? "Updated " + dateTime(health.indexedThroughUnix) : "Up to date"}
          </span>
          <Icon name="down" size={15} />
        </summary>
        <div className="audit-content">
          <div>
            {!final && <p>Scores may change until the week is final.</p>}
            {!epoch.historyComplete && <p>This week’s totals may be missing some Stellar transactions.</p>}
            {epoch.auditHash ? <div className="audit-hash">
              <span>Audit hash (SHA-256)</span><code>{epoch.auditHash}</code>
              <CopyButton value={epoch.auditHash} label="audit hash" />
            </div> : <p>Verification details will appear when the review is complete.</p>}
          </div>
          <CopyButton label="audit link" text="Copy audit link" value={location.origin + location.pathname +
            pointsLink("audit", role, epoch.epochId)} />
        </div>
      </details>
    </section>
  );
}

function Leaderboard({ points, epoch, selection, pick }: {
  points: PointsHook; epoch: PointsEpoch; selection?: string; pick: (address: string) => void;
}) {
  const { role, leaderboard, loading } = points;
  const board = leaderboard?.role === role && leaderboard.epochId === epoch.epochId ? leaderboard : null;
  return (
    <section className="board" aria-labelledby="board-title">
      <div className="between">
        <h2 id="board-title" tabIndex={-1}>Leaderboard</h2>
        <div className="segmented" role="group" aria-label="Leaderboard role">
          {(["buyer", "seller"] as const).map(value => (
            <button key={value} aria-pressed={value === role} onClick={() => { location.hash = pointsLink("rankings", value, selection); }}>
              {value === "seller" ? "Sellers" : "Buyers"}
            </button>
          ))}
        </div>
      </div>
      {board && points.leaderboardError && <Notice>Couldn’t refresh rankings. Showing the last update.</Notice>}
      {board?.entries.length ? (
        <div className="table-frame">
          <table className="leaderboard" aria-label="Leaderboard">
            <thead><tr>
              <th>Rank</th><th>Stellar address</th><th>Points</th><th>Channels</th>
              <th>{role === "seller" ? "Buyers" : "Sellers"}</th>{role === "seller" && <th>Standing</th>}
            </tr></thead>
            <tbody>
              {board.entries.map(entry => (
                <tr key={entry.address}>
                  <td><span className="rank" data-rank={entry.rank}>{entry.rank}</span></td>
                  <td>
                    <div className="copy-value">
                      <button type="button" className="text-link mono" title={entry.address}
                        onClick={() => pick(entry.address)}>{shorten(entry.address, 10, 7)}</button>
                      <CopyButton value={entry.address} label="Stellar address" />
                    </div>
                  </td>
                  <td data-unit={entry.points === 1 ? "pt" : "pts"}><strong>{number(entry.points)}</strong></td>
                  <td data-title={entry.channels === 1 ? "Channel" : "Channels"}>{number(entry.channels)}</td>
                  <td data-title={(role === "seller" ? "Buyer" : "Seller") + (entry.distinctCounterparties === 1 ? "" : "s")}>
                    {number(entry.distinctCounterparties)}
                  </td>
                  {role === "seller" && <td data-title="Standing">
                    {entry.forfeited ? <span className="badge failed">Forfeited</span> : "Eligible"}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="empty-list panel" role="status">
          {loading ? <span className="inline"><Spinner />Loading leaderboard…</span> :
            !board && (points.error || points.leaderboardError) ? "Leaderboard unavailable." :
            epoch.status === "finalized" ? <>
              <strong>No {role}s ranked for this week</strong>
              {epoch.epochId !== points.epochs[0]?.epochId &&
                <p><a className="text-link" href={pointsLink("overview", role)}>View latest week</a></p>}
            </> : (
            <><strong>No {role}s ranked yet</strong>
              <p>{epoch.channels && epoch.channels === epoch.excludedChannels ? "No channels qualified for points this week." :
                "Rankings appear after the first qualifying payment."} {role === "seller" ?
                <a className="text-link" href="#sell">Start selling</a> : <a className="text-link" href="#chat">Start a chat</a>}</p></>
          )}
        </div>
      )}
    </section>
  );
}

export function Points({ route, points, address }: { route: Route; points: PointsHook; address: string | null }) {
  const { epoch: selection, pointsSection: section = "overview" } = route;
  const epoch = selection ? points.epochs.find(e => e.epochId === selection) : points.epochs[0];
  const visible = route.view === "points";
  const [input, setInput] = useState("");
  const [lookup, setLookup] = useState("");
  const valid = isAccount(input.trim().toUpperCase());
  const field = useRef<HTMLInputElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const result = useAccount(points, lookup);
  // Legacy links and the navigation gallery point into the same page. Wait for
  // the first week to load before jumping past the summary on a narrow screen.
  const waiting = points.loading && !points.epochs.length;
  useEffect(() => {
    const container = page.current;
    if (!visible || !container || waiting) return;
    const jump = () => {
      if (section === "overview") {
        container.scrollTop = 0;
        return;
      }
      const target = section === "wallet" ? field.current :
        container.querySelector<HTMLElement>(section === "rankings" ? "#board-title" : "#points-" + section);
      if (!target) return;
      if (section === "audit") target.closest("details")!.open = true;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "start" });
    };
    // Leave focus on the role switch when using it inside the leaderboard.
    if (section !== "rankings" || !document.activeElement?.closest(".board")) jump();
    // A second click on the same shortcut does not fire hashchange.
    const revisit = (event: MouseEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.target instanceof Element && event.target.closest("a")?.href === location.href) jump();
    };
    document.addEventListener("click", revisit);
    return () => document.removeEventListener("click", revisit);
  }, [visible, section, waiting, route.role, selection]);
  if (!visible) return null;

  function search(raw: string) {
    const value = raw.trim().toUpperCase();
    if (lookup === value) result.retry();
    setInput(value);
    setLookup(value);
  }

  function pick(value: string) {
    search(value);
    field.current?.focus({ preventScroll: true });
    field.current?.scrollIntoView({ block: "center" });
  }

  return (
    <div className="page-scroll" ref={page}>
      <section className="page points-page" aria-labelledby="points-title">
        <div className="page-title">
          <div><h1 id="points-title">Points</h1><p>Weekly scores for buyers and sellers.</p></div>
        </div>
        {points.error && points.epochs.length > 0 && <Notice>Couldn’t refresh points. Showing the last update.</Notice>}
        <WeekSummary points={points} epoch={epoch} />
        <div className="points-columns">
          {epoch && <Leaderboard points={points} epoch={epoch} selection={selection} pick={pick} />}
          <section className="lookup" aria-labelledby="lookup-title">
            <div className="between">
              <h2 id="lookup-title">Wallet lookup</h2>
              {address && <button className="text-link" onClick={() => search(address)}>My wallet</button>}
            </div>
            <form className="search-form" onSubmit={e => { e.preventDefault(); if (valid) search(input); }}>
              <label className="input-shell">
                <Icon name="search" size={16} />
                <input ref={field} type="search" className="mono" autoComplete="off" autoCapitalize="off" spellCheck={false}
                  aria-label="Stellar address" placeholder="Stellar address" value={input} aria-invalid={!!input.trim() && !valid}
                  aria-describedby={input.trim() && !valid ? "points-address-error" : undefined} onChange={event => {
                    const value = event.target.value;
                    setInput(value);
                    if (isAccount(value.trim().toUpperCase())) search(value);
                    else setLookup("");
                  }} />
              </label>
              <button className="btn" disabled={!valid || result.loading}>Look up</button>
            </form>
            {result.loading && <p className="inline" role="status"><Spinner />Looking up account…</p>}
            {result.failed && <Notice>This account’s points couldn’t be loaded.</Notice>}
            {result.account && <AccountSummary account={result.account} />}
            {input.trim() && !valid ? <p id="points-address-error" className="warning">Enter a public Stellar account address starting with G.</p> :
              !lookup && <p>Paste a Stellar address{points.leaderboard?.entries.length ? " or pick one from the leaderboard" : ""}.</p>}
          </section>
        </div>
        <section className="points-guide" aria-labelledby="points-rules">
          <h2 id="points-rules" tabIndex={-1}>How points work</h2>
          <div className="mechanics">
            {mechanics.map(([icon, name, text]) => (
              <div key={name}><h3><Icon name={icon} />{name}</h3><p>{text}</p></div>
            ))}
          </div>
        </section>
        <p className="fine-print">Points track activity and have no cash value.{" "}
          <a className="text-link" href="#activity/requests">View requests</a></p>
      </section>
    </div>
  );
}
