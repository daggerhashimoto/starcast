import { useEffect, useRef, useState } from "react";
import { Activity, BadgeInfo, ChevronDown, Search, Wallet } from "lucide-react";
import type { PointsHook } from "../hooks/index.js";
import { AccountSummary, useAccount } from "./Account.js";
import { dateTime, number, pretty, shorten } from "./format.js";
import { CopyButton, CopyValue, Notice, Refresh, Spinner } from "./ui.js";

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

  return (
    <div className="page-scroll">
      <section className="page points-page" aria-labelledby="points-title">
        <div className="page-title">
          <div><h1 id="points-title">Points</h1><p>Track activity across weekly epochs on Stellar Testnet.</p></div>
          <Refresh loading={loading} refresh={points.refresh} />
        </div>
        <div className="points-note"><BadgeInfo size={17} />Starcast Points track loyalty and reputation and have no monetary value.</div>
        {refreshError && (
          <Notice tone={health ? "warning" : "error"}>
            {health ? "Couldn’t refresh points. Showing the last available data." : "Points unavailable."} {refreshError}
          </Notice>
        )}
        <div className="points-top">
          <section className="epoch panel">
            <div className="between">
              <h2>Epoch</h2>
              <div className="inline">
                {epoch && <span className={`badge ${epoch.status === "active" ? "secure" : ""}`}>{pretty(epoch.status)}</span>}
                <label className="epoch-select">
                  <select aria-label="Epoch" value={selection ?? ""} disabled={!epochs.length || loading}
                    onChange={event => {
                      const id = event.target.value || null;
                      setSelection(id);
                      points.selectEpoch(id);
                    }}>
                    <option value="">{epochs[0]?.epochId ?? (loading ? "Loading…" : "No epochs")}</option>
                    {epochs.slice(1).map(e => <option value={e.epochId} key={e.epochId}>{e.epochId}</option>)}
                  </select>
                  <ChevronDown size={14} />
                </label>
              </div>
            </div>
            <p>{epoch ? `${dateTime(epoch.startUnix, false)} – ${dateTime(epoch.endUnix, false)} UTC` :
              loading ? "Loading epoch…" : "No epoch data available."}</p>
            <dl className="metrics">
              <div><dt>Channels</dt><dd>{number(epoch?.channels)}</dd></div>
              <div><dt>Buyers</dt><dd>{number(epoch?.buyers)}</dd></div>
              <div><dt>Sellers</dt><dd>{number(epoch?.sellers)}</dd></div>
            </dl>
            <div className="audit between">
              <span>Audit hash · SHA-256</span>
              {epoch?.auditHash ? <CopyValue value={epoch.auditHash} label="audit hash" /> : <span className="badge">Pending</span>}
            </div>
            {epoch && !epoch.historyComplete && <p className="warning">Ledger history is incomplete for this epoch.</p>}
            <div className="indexer inline">
              <Activity size={15} className={!health ? "" : health.ok && !health.stale && !refreshError ? "positive" : "warning"} />
              {!health ? (loading ? "Checking indexer…" : "Indexer status unavailable") : (
                <span>Indexer {refreshError ? "status unknown" : health.stale ? "behind" : health.ok ? "healthy" : "unavailable"}
                  {health.indexedThroughUnix !== null && ` · Indexed through ${dateTime(health.indexedThroughUnix)}`}</span>
              )}
            </div>
          </section>
          <section className="lookup panel">
            <div className="between">
              <h2>Account lookup</h2>
              {address && <button className="text-link" onClick={() => search(address)}><Wallet size={14} />My Wallet</button>}
            </div>
            <p>Enter a Stellar address or select one from the leaderboard.</p>
            <form className="search-form" onSubmit={e => { e.preventDefault(); search(input); }}>
              <label className="input-shell">
                <Search size={16} />
                <input ref={field} type="search" className="mono" autoComplete="off" autoCapitalize="off" spellCheck={false}
                  aria-label="Stellar address" placeholder="G… Stellar address" value={input} onChange={event => {
                    const value = event.target.value;
                    setInput(value);
                    if (/^G[A-Z2-7]{55}$/i.test(value.trim())) search(value);
                    else setLookup("");
                  }} />
              </label>
              <button className="btn primary" disabled={!input.trim() || result.loading}>Look up</button>
            </form>
            {result.loading && <p className="inline" role="status"><Spinner />Looking up account…</p>}
            {result.error && <Notice>{result.error}</Notice>}
            {result.account && <AccountSummary account={result.account} />}
            {!lookup && (
              <dl className="points-guide">
                <div><dt>Cumulative</dt><dd>Points from finalized epochs.</dd></div>
                <div><dt>Provisional</dt><dd>Current scores can change until the epoch closes.</dd></div>
              </dl>
            )}
          </section>
        </div>
        <div className="table-title between">
          <h2>Leaderboard</h2>
          <div className="segmented" role="group" aria-label="Leaderboard role">
            {(["seller", "buyer"] as const).map(value => (
              <button key={value} aria-pressed={value === role} onClick={() => points.setRole(value)}>
                {value === "seller" ? "Sellers" : "Buyers"}
              </button>
            ))}
          </div>
        </div>
        {board?.entries.length ? (
          <div className="table-frame">
            <table className="leaderboard" aria-label="Leaderboard">
              <thead><tr>
                <th>Rank</th><th>Stellar address</th><th>Points</th><th>Channels</th>
                <th>Distinct {role === "seller" ? "buyers" : "sellers"}</th><th>Forfeited</th>
              </tr></thead>
              <tbody>
                {board.entries.map(entry => (
                  <tr key={entry.address}>
                    <td>#{entry.rank}</td>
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
                    <td><strong>{number(entry.points)}</strong></td>
                    <td data-title="Channels">{number(entry.channels)}</td>
                    <td data-title={role === "seller" ? "Distinct buyers" : "Distinct sellers"}>{number(entry.distinctCounterparties)}</td>
                    <td data-title="Forfeited" className={entry.forfeited ? "warning" : ""}>{entry.forfeited ? "Yes" : "No"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty-list" role="status">
            {loading ? "Loading leaderboard…" : !board && refreshError ? "Leaderboard unavailable." : `No ranked ${role}s for this epoch.`}
          </div>
        )}
      </section>
    </div>
  );
}
