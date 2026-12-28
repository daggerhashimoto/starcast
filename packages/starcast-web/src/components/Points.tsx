import { useEffect, useRef, useState } from "react";
import type { PointsEpoch, PointsHook } from "../hooks/index.js";
import { AccountSummary, useAccount } from "./Account.js";
import { duration, useNow } from "./clock.js";
import { dateTime, number, percent, pretty, shorten } from "./format.js";
import { Icon } from "./StarcastIcon.js";
import { CopyButton, CopyValue, Notice, Refresh, Spinner } from "./ui.js";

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
      <div className="timeline-track bar" role="progressbar" aria-label="Epoch progress" aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={Math.floor(elapsed * 100)}>
        <span style={{ width: `${elapsed * 100}%` }} />
      </div>
    </div>
  );
}

const mechanics = [
  ["Verified uptime", "The directory tests sellers around the clock. Below an 80% pass rate a seller earns nothing, and a steady record earns more."],
  ["Honest volume", "Points follow the protocol fees of channels that settled on Stellar. Many independent buyers count for more than one large one."],
  ["Guards against wash trading", "Tiny channels, money that goes in a circle and buyers who share a funding source with the seller are left out."],
] as const;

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
  return (
    <div className="page-scroll">
      <section className="page points-page" aria-labelledby="points-title">
        <div className="page-title">
          <div><h1 id="points-title">Points</h1>
            <p>Reputation earned from real, settled inference. Each weekly epoch closes with a public audit hash.</p></div>
          <Refresh loading={loading} refresh={points.refresh} />
        </div>
        {refreshError && (
          <Notice tone={health ? "warning" : "error"}>
            {health ? "Couldn’t refresh points. Showing the last available data." : "Points unavailable."} {refreshError}
          </Notice>
        )}
        <section className="epoch panel" aria-label="Epoch overview">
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
            <h3>Audit hash (SHA-256)</h3>
            {epoch?.auditHash ? <CopyValue value={epoch.auditHash} label="audit hash" full /> :
              <p>Published once the epoch’s audit report is ready.</p>}
            {epoch && !epoch.historyComplete && <p className="warning">Ledger history is incomplete for this epoch.</p>}
            <p className="indexer">
              <span className={`dot ${!health ? "off" : health.ok && !health.stale && !refreshError ? "" : "caution"}`} />
              <span>{indexer}{health?.indexedThroughUnix != null && `, read through ${dateTime(health.indexedThroughUnix)}`}</span>
            </p>
          </div>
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
          <div className="table-frame">
            <table className="leaderboard" aria-label="Leaderboard">
              <thead><tr>
                <th>Rank</th><th>Stellar address</th><th>Points</th><th>Channels</th>
                <th>{role === "seller" ? "Buyers" : "Sellers"}</th>{role === "seller" && <th>Standing</th>}
              </tr></thead>
              <tbody>
                {board.entries.map(entry => (
                  <tr key={entry.address}>
                    <td>{entry.rank}</td>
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
                    <td data-title={role === "seller" ? "Buyers" : "Sellers"}>{number(entry.distinctCounterparties)}</td>
                    {role === "seller" && <td data-title="Standing">
                      {entry.forfeited ? <span className="badge failed">Forfeited</span> : "Eligible"}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty-list panel" role="status">
            {loading ? <span className="inline"><Spinner />Loading leaderboard…</span> : !board && refreshError ? "Leaderboard unavailable." : (
              <><strong>No {role}s ranked yet</strong>
                <p>Scores appear once this epoch’s first channels settle. {role === "seller" ?
                  <a className="text-link" href="#sell">Sell your GPU</a> : <a className="text-link" href="#chat">Start a chat</a>} to
                  be on the board.</p></>
            )}
          </div>
        )}
        </section>
        <section className="lookup" aria-labelledby="lookup-title">
          <div className="between">
            <h2 id="lookup-title">Look up an account</h2>
            {address && <button className="text-link" onClick={() => search(address)}>My wallet</button>}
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
            <button className="btn" disabled={!input.trim() || result.loading}>Look up</button>
          </form>
          {result.loading && <p className="inline" role="status"><Spinner />Looking up account…</p>}
          {result.failed && <Notice>This account’s points couldn’t be loaded.</Notice>}
          {result.account && <AccountSummary account={result.account} />}
          {!lookup && <p>Paste a Stellar address or choose one from the leaderboard. You will see its points in each epoch
            and why any of its channels didn’t count. Points of the running epoch can still change.</p>}
        </section>
        </div>
        <section className="mechanics" aria-label="How points work">
          {mechanics.map(([name, text]) => <div key={name}><h3>{name}</h3><p>{text}</p></div>)}
        </section>
        <p className="fine-print">Starcast Points track loyalty and reputation and have no monetary value.</p>
      </section>
    </div>
  );
}
