import { useEffect, useRef, useState } from "react";
import type { PointsEpoch, PointsHook } from "../hooks/index.js";
import { AccountSummary, AccountUnavailable, useAccount } from "./Account.js";
import { duration, useNow } from "./clock.js";
import { dateTime, number, percent, pretty, shorten } from "./format.js";
import { Icon } from "./StarcastIcon.js";
import { Bar, CopyButton, Kite, Notice, Refresh, Spinner, Wake } from "./ui.js";

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** Where the week stands. Epochs run from Monday to Sunday, UTC. */
function EpochTimeline({ epoch }: { epoch: PointsEpoch }) {
  const now = useNow(30_000) / 1000;
  const length = epoch.endUnix - epoch.startUnix;
  const elapsed = Math.min(1, Math.max(0, length > 0 ? (now - epoch.startUnix) / length : 1));
  const remaining = epoch.status === "finalized" ? "Finalized" : elapsed >= 1 ? "Closed, waiting for the final audit" :
    elapsed <= 0 ? "Not started" : `${duration(epoch.endUnix - now)} remaining`;
  return (
    <div className="timeline">
      <div className="between">
        <strong>{remaining}</strong>
        <span>{percent(Math.floor(elapsed * 1000) / 1000)} elapsed</span>
      </div>
      <div className="timeline-track" role="progressbar" aria-label="Epoch progress" aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={Math.floor(elapsed * 100)}>
        <span style={{ width: `${elapsed * 100}%` }} />
      </div>
      <ol className="timeline-days" aria-hidden="true">{weekdays.map(day => <li key={day}>{day}</li>)}</ol>
    </div>
  );
}

/** All 64 digits, as bars for the eye and as text to compare. */
function AuditHash({ hash }: { hash: string }) {
  return (
    <div className="audit-hash">
      <svg viewBox="0 0 256 34" preserveAspectRatio="none" aria-hidden="true">
        {[...hash].slice(0, 64).map((digit, i) => {
          const height = 3 + (parseInt(digit, 16) || 0) * 2;
          return <rect key={i} x={i * 4} y={34 - height} width="2.4" height={height} />;
        })}
      </svg>
      <code title={hash}>{hash.match(/.{1,16}/g)?.map(part => <span key={part + hash.indexOf(part)}>{part}</span>)}</code>
      <CopyButton value={hash} label="audit hash" text />
    </div>
  );
}

const mechanics = [
  {
    name: "Verified Uptime",
    text: "Secret Shopper probes sellers around the clock. Below an 80% pass rate a seller earns nothing, and a steady record earns more.",
    drawing: <>{[1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1].map((up, i) =>
      <rect key={i} x={i * 14 + 2} y={up ? 10 : 30} width="8" height={up ? 34 : 14} className={up ? "" : "amber"} />)}</>,
  },
  {
    name: "Honest Metered Volume",
    text: "Points follow the protocol fees of channels that settled on Soroban. Many independent buyers count for more than one large one.",
    drawing: <>{[14, 30, 46, 22, 38].map((y, i) => <path key={i} d={`M8 ${y}C60 ${y} 70 30 118 30`} />)}
      {[14, 30, 46, 22, 38].map((y, i) => <circle key={i} cx="8" cy={y} r="3.5" />)}<circle cx="128" cy="30" r="10" /></>,
  },
  {
    name: "Anti-Sybil & Wash-Trade Guards",
    text: "Tiny channels, money that goes in a circle and buyers who share a funding source with the seller are left out.",
    drawing: <><circle cx="38" cy="30" r="18" className="ring amber" /><path d="m33 7 8 5-7 6" className="amber" />
      <path d="M76 6V54" className="gate" /><path d="M92 30H160M150 23l10 7-10 7" /></>,
  },
];

export function Points({ visible, points, address }: { visible: boolean; points: PointsHook; address: string | null }) {
  const { epochs, health, loading, role, leaderboard } = points;
  const [selection, setSelection] = useState<string | null>(null);
  const epoch = selection ? epochs.find(e => e.epochId === selection) : epochs[0];
  const [input, setInput] = useState("");
  const [lookup, setLookup] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const result = useAccount(points, lookup);
  const board = leaderboard?.role === role && leaderboard.epochId === epoch?.epochId ? leaderboard : null;

  // Account lookups share the hook's error field. Only a successful refresh clears a stale board.
  const refreshing = useRef(loading);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  useEffect(() => {
    if (refreshing.current && !loading) setRefreshError(points.error);
    refreshing.current = loading;
  }, [loading, points.error]);
  if (!visible) return null;

  function search(raw: string) {
    const value = raw.trim().toUpperCase();
    if (!value) return;
    if (lookup === value) result.retry();
    setInput(value);
    setLookup(value);
  }

  const indexer = !health ? (loading ? "Checking the indexer" : "Indexer status unavailable") :
    `Indexer ${refreshError ? "status unknown" : health.stale ? "behind" : health.ok ? "healthy" : "unavailable"}`;
  const top = Math.max(1, ...(board?.entries.map(entry => entry.points) ?? []));
  return (
    <div className="page-scroll">
      <section className="page points-page" aria-labelledby="points-title">
        <div className="page-title">
          <div><h1 id="points-title">Points explorer<Kite /></h1>
            <p>Reputation earned from real, settled inference. Each weekly epoch closes with a public audit hash.</p></div>
          <Refresh loading={loading} refresh={points.refresh} />
        </div>
        {refreshError && (
          <Notice tone={health ? "warning" : "error"}>
            {health ? "Couldn’t refresh points. Showing the last available data." : "Points unavailable."} {refreshError}
          </Notice>
        )}
        <section className="epoch plate" aria-label="Epoch overview">
          <div className="epoch-main">
            <div className="between">
              <div className="inline">
                <label className="select-shell epoch-select">
                  <select aria-label="Epoch" value={selection ?? ""} disabled={!epochs.length || loading}
                    onChange={event => {
                      const id = event.target.value || null;
                      setSelection(id);
                      points.selectEpoch(id);
                    }}>
                    <option value="">{epochs[0]?.epochId ?? (loading ? "Loading…" : "No epochs")}</option>
                    {epochs.slice(1).map(e => <option value={e.epochId} key={e.epochId}>{e.epochId}</option>)}
                  </select>
                  <Icon name="down" size={14} />
                </label>
                {epoch && <span className={`badge ${epoch.status === "active" ? "secure" : ""}`}>{pretty(epoch.status)}</span>}
              </div>
              <span className="epoch-dates">{epoch ? `${dateTime(epoch.startUnix, false)} – ${dateTime(epoch.endUnix, false)} UTC` :
                loading ? "Loading epoch…" : "No epoch data available."}</span>
            </div>
            {epoch && <EpochTimeline epoch={epoch} />}
            <dl className="epoch-metrics">
              <div><dt>Channels</dt><dd>{number(epoch?.channels)}</dd></div>
              <div><dt>Buyers</dt><dd>{number(epoch?.buyers)}</dd></div>
              <div><dt>Sellers</dt><dd>{number(epoch?.sellers)}</dd></div>
              <div><dt>Seller points</dt><dd>{number(epoch?.sellerPoints)}</dd></div>
              <div><dt>Buyer points</dt><dd>{number(epoch?.buyerPoints)}</dd></div>
            </dl>
          </div>
          <div className="epoch-audit">
            <h3>SHA-256 audit hash</h3>
            {epoch?.auditHash ? <AuditHash key={epoch.auditHash} hash={epoch.auditHash} /> :
              <p>Published once the epoch’s audit report is ready.</p>}
            {epoch && !epoch.historyComplete && <p className="warning">Ledger history is incomplete for this epoch.</p>}
            <p className="indexer">
              <span className={`dot ${!health ? "off" : health.ok && !health.stale && !refreshError ? "live" : "caution"}`} />
              <span>{indexer}{health?.indexedThroughUnix != null && `, read through ${dateTime(health.indexedThroughUnix)}`}</span>
            </p>
          </div>
        </section>
        <section className="mechanics plate" aria-label="How Points Work">
          {mechanics.map(({ name, text, drawing }) => (
            <div key={name}>
              <svg width="170" height="60" viewBox="0 0 170 60" aria-hidden="true">{drawing}</svg>
              <h3>{name}</h3><p>{text}</p>
            </div>
          ))}
        </section>
        <div className="points-columns">
        <section className="board" aria-labelledby="board-title">
        <div className="between">
          <h2 id="board-title">Leaderboard</h2>
          <div className="segmented" role="group" aria-label="Leaderboard role">
            {(["seller", "buyer"] as const).map(value => (
              <button key={value} aria-pressed={value === role} onClick={() => points.setRole(value)}>
                {value === "seller" ? "Sellers" : "Buyers"}
              </button>
            ))}
          </div>
        </div>
        {board?.entries.length ? (
          <div className="plate"><div className="table-frame">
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
                          onClick={() => {
                            search(entry.address);
                            field.current?.focus({ preventScroll: true });
                            field.current?.scrollIntoView({ block: "center" });
                          }}>{shorten(entry.address, 10, 7)}</button>
                        <CopyButton value={entry.address} label="Stellar address" />
                      </div>
                    </td>
                    <td><strong>{number(entry.points)}</strong><Bar share={entry.points / top} /></td>
                    <td data-title="Channels">{number(entry.channels)}</td>
                    <td data-title={role === "seller" ? "Buyers" : "Sellers"}>{number(entry.distinctCounterparties)}</td>
                    {role === "seller" && <td data-title="Standing">
                      <span className={entry.forfeited ? "badge failed" : "badge secure"}>{entry.forfeited ? "Forfeited" : "Eligible"}</span></td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div></div>
        ) : (
          <div className="empty-list plate" role="status">
            {loading ? <><Wake />Loading leaderboard…</> : !board && refreshError ? "Leaderboard unavailable." : (
              <><strong>No {role}s ranked yet</strong>
                <p>Scores appear once this epoch’s first channels settle. {role === "seller" ?
                  <a className="text-link" href="#connect">Sell your GPU</a> : <a className="text-link" href="#chat">Start a chat</a>} to
                  be on the board.</p></>
            )}
          </div>
        )}
        </section>
        <section className="lookup plate" aria-labelledby="lookup-title">
          <div className="between">
            <h2 id="lookup-title">Look up an account</h2>
            {address && <button className="text-link" onClick={() => search(address)}><Icon name="wallet" size={15} />My Wallet</button>}
          </div>
          <form className="search-form" onSubmit={e => { e.preventDefault(); search(input); }}>
            <label className="input-shell">
              <Icon name="search" size={16} />
              <input ref={field} type="search" className="mono" autoComplete="off" autoCapitalize="off" spellCheck={false}
                aria-label="Stellar address" placeholder="G… address" value={input} onChange={event => {
                  const value = event.target.value;
                  setInput(value);
                  if (/^G[A-Z2-7]{55}$/i.test(value.trim())) search(value);
                  else setLookup("");
                }} />
            </label>
            <button className="btn secondary" disabled={!input.trim() || result.loading}>Look up</button>
          </form>
          {result.loading && <p className="inline" role="status"><Spinner />Looking up account…</p>}
          {result.failed && <AccountUnavailable points={points} address={lookup} />}
          {result.account && <AccountSummary account={result.account} />}
          {!lookup && <p>Paste a Stellar address or choose one from the leaderboard. You will see its points in each epoch
            and why any of its channels didn’t count. Points of the running epoch can still change.</p>}
        </section>
        </div>
        <p className="points-legal">Starcast Points track loyalty and reputation and have no monetary value.</p>
      </section>
    </div>
  );
}
