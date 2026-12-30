/** Activity belongs to this installation. Channel controls remain available after a chat or receipt is removed. */
import { useEffect, useState, useSyncExternalStore } from "react";
import { dateTime, number, plural, shorten } from "../components/format.js";
import type { ChatThread } from "../lib/chat.js";
import { type Attempt, exportActivity, hasMatchingSignature } from "../lib/activity.js";
import { billed, exactNusd, filterEntries, outcomeText, sellerOf, statuses } from "../lib/activity_views.js";
import { receiptProvider } from "../lib/market.js";
import { ActivityIndex } from "../lib/lifecycle.js";
import { host } from "./host.js";
import { Ic } from "./icons.js";
import { modelName } from "./models.js";
import { exact } from "./money.js";
import { Facts, Sheet } from "./parts.js";
import { Rates } from "./Price.js";
import { Recovery, type RecoveryProps } from "./Recovery.js";
import { services } from "./services.js";

type View = "requests" | "channels";

export interface ActivityStart {
  view: View;
  messageId?: string;
  channelId?: string;
}

interface ActivityProps extends RecoveryProps {
  start: ActivityStart;
  chats: ChatThread[];
  onOpen: (id: string, messageId?: string) => void;
  onClose: () => void;
}

function charge(entry: Attempt) {
  if (entry.stage === "disputed") return "Disputed";
  return entry.bill ? `${exactNusd(BigInt(entry.bill.turnNusd))} USDC` : "Unconfirmed";
}

function Request({ entry, thread, onOpen }: { entry: Attempt; thread: ChatThread | undefined; onOpen: ActivityProps["onOpen"] }) {
  const { bill, receipt, stage } = entry;
  const provider = receiptProvider(entry.processors);
  const [proof, setProof] = useState("");
  useEffect(() => {
    let done = false;
    setProof("");
    if (receipt) void hasMatchingSignature(entry).catch(() => false).then(ok => {
      if (!done) setProof(ok ? "Seller signature verified" : "Receipt failed verification");
    });
    return () => { done = true; };
  }, [receipt, entry]);
  return (
    <section aria-label="Request details">
      <div className="section-title">
        <h3>{statuses[stage]}{entry.partial && " · Partial reply"}</h3>
        {thread && <button type="button" className="link" onClick={() => onOpen(thread.id, entry.messageId)}>Open Chat</button>}
      </div>
      <p className={stage === "disputed" ? "warn" : "hint"}>{outcomeText[stage]}</p>
      <Facts rows={[
        ["Requested", dateTime(entry.startedAt / 1000)],
        ["Request", <span className="mono">{entry.requestId}</span>],
        ["Model", entry.serviceId],
        ["Seller", <span className="mono">{sellerOf(entry)}</span>],
        !!provider && ["Provider", provider],
        entry.encrypted && entry.source !== "tool" && ["Messages", "Encrypted"],
        ["Response checked", entry.responseChecked ? "Yes" : "No"],
        !!entry.maxStroops && ["Maximum charge", `${exact(BigInt(entry.maxStroops!))} USDC`],
        !!entry.lockedStroops && ["Reserved when sent", `${exact(BigInt(entry.lockedStroops!))} USDC`],
        ["Request charge", charge(entry)],
      ]} />
      {bill && <>
        <h3>Bill on this device</h3>
        <Facts rows={[
          ["Fresh input / output", `${number(bill.usage.input_tokens)} / ${number(bill.usage.output_tokens)}`],
          ["Cache read / write", `${number(bill.usage.cache_read_tokens)} / ${number(bill.usage.cache_write_tokens)}`],
          ["Reasoning", number(bill.usage.reasoning_tokens)],
          ["Running total after this reply", `${exact(BigInt(bill.cumulativeStroops))} USDC`],
          ["Sequence", bill.seq],
          ["Receipt hash", <span className="mono">{bill.receiptHash}</span>],
          ["Proof", receipt ? proof || "Checking…" : "Summary only"],
        ]} />
        <Rates pricing={bill.pricing} />
      </>}
    </section>
  );
}

export function Activity({ start, chats, onOpen, onClose, ...recovery }: ActivityProps) {
  const { activity, records, config } = services();
  const { entries, saved, unreadable } = useSyncExternalStore(activity.subscribe, activity.getSnapshot);
  const [view, setView] = useState(start.view);
  const [query, setQuery] = useState("");
  const [requestId, selectRequest] = useState(() => entries.find(e => e.messageId && e.messageId === start.messageId)?.requestId);
  const [channelId, selectChannel] = useState(start.channelId);
  const [saveError, setSaveError] = useState(false);
  // Keep the inspected channel in view when settling it removes its recovery record.
  const [local] = useState(() => recovery.buyer ? records.list(recovery.buyer).reverse() : []);
  const [history, setHistory] = useState<{
    rows: [string, string][]; next?: string | null; partial?: boolean; failed?: boolean; loading?: boolean;
  }>({ rows: [] });
  async function findChannels() {
    if (!recovery.buyer || history.loading) return;
    setHistory({ ...history, loading: true, failed: false });
    try {
      const page = await new ActivityIndex(config).channels(recovery.buyer, "buyer", history.next ?? undefined);
      setHistory({ rows: [...history.rows, ...page.channels.map((c): [string, string] => [c.id, c.seller])],
        next: page.next, partial: !!history.partial || !page.complete || page.stale });
    } catch { setHistory({ ...history, failed: true }); }
  }
  const requests = filterEntries(entries, { client: "desktop", source: "chat", from: "", to: "", query });
  const current = requests.find(e => e.requestId === requestId) ?? requests[0];
  const thread = current?.threadId ? chats.find(t => t.id === current.threadId) : undefined;
  const totals = billed(requests);

  const channels = new Map<string, string>();
  for (const row of local) channels.set(row.channelIdHex, row.sellerAddress);
  for (const [key, address] of history.rows) if (!channels.has(key)) channels.set(key, address);
  // A receipt can outlive a local channel record. A typed ID can also recover a channel from another installation.
  if (start.channelId && !channels.has(start.channelId)) channels.set(start.channelId, "");
  const term = query.trim().toLowerCase();
  if (/^[a-f0-9]{64}$/.test(term) && !channels.has(term)) channels.set(term, "");
  const matches = [...channels].filter(([id, seller]) => id.includes(term) || seller.toLowerCase().includes(term));
  const channel = matches.find(([id]) => id === channelId) ?? matches[0];
  const id = view === "requests" ? current?.channelId : channel?.[0];
  const seller = view === "requests" && current ? sellerOf(current) : channel?.[1] ?? "";

  async function save() {
    setSaveError(false);
    try {
      await host.saveFile("Starcast Activity.json", exportActivity(requests));
    } catch {
      setSaveError(true);
    }
  }

  return (
    <Sheet label="Activity" className="activity review" onClose={onClose}>
      <header>
        <h2>Activity</h2>
        <div className="seg" role="group" aria-label="Activity view">
          {(["requests", "channels"] as const).map(option =>
            <button key={option} type="button" aria-pressed={view === option} onClick={() => { setQuery(""); setView(option); }}>
              {option === "requests" ? "Requests" : "Channels"}
            </button>)}
        </div>
        <button type="button" className="btn" onClick={onClose}>Done</button>
      </header>
      <div className="activity-body">
        <nav aria-label={view === "requests" ? "Requests" : "Channels"}>
          <label className="find">
            <Ic name="search" size={13} />
            <input type="search" value={query} aria-label="Search activity" spellCheck={false}
              placeholder={view === "requests" ? "Model, seller or ID" : "Seller or channel ID"} onChange={e => setQuery(e.target.value)} />
          </label>
          {view === "requests" ? <>
            <p className="label num">{plural(requests.length, "request")} · {exactNusd(totals.sum)} USDC billed
              {totals.pending > 0 && ` · ${totals.pending} unresolved`}</p>
            {requests.map(e =>
              <button type="button" key={e.requestId} className="entry" aria-current={current === e} onClick={() => selectRequest(e.requestId)}>
                <span>{modelName(e.serviceId)}</span><b className="num">{charge(e)}</b>
                <small>{statuses[e.stage]}{e.partial && " · Partial"} · {shorten(e.requestId, 5, 4)}</small>
              </button>)}
            {!requests.length && <p className="label">{query ? "No matches." : "Your requests will appear here."}</p>}
          </> : <>
            <p className="label">{history.rows.length ? "Channels on this device and Stellar" : "This wallet’s channels on this device"}</p>
            {matches.map(([key, address]) =>
              <button type="button" className="entry" aria-label={`Inspect channel ${key}`} aria-current={id === key} key={key} onClick={() => selectChannel(key)}>
                <span className="mono">{shorten(key, 12, 8)}</span><small>{address ? shorten(address, 10, 8) : "Check on Stellar"}</small>
              </button>)}
            <p className="label">You can also paste a 64-character channel ID to check it on Stellar.</p>
            {recovery.buyer && history.next !== null && <>
              <button type="button" className="link" disabled={history.loading} onClick={() => void findChannels()}>
                {history.loading ? "Looking…" : history.next ? "Load More Channels" : "Find My Channels"}
              </button>
              <p className="label">Starcast looks up payments using your public wallet address.</p>
            </>}
            {history.next === null && !history.rows.length && <p className="label">No channels found in public records.</p>}
            {(history.failed || history.partial) && <p className="label warn">Some public records may be missing. Check the channel ID on Stellar.</p>}
          </>}
        </nav>
        <div className="activity-detail" key={view === "requests" ? current?.requestId : id}>
          {!saved && <p className="warn" role="alert">Some activity couldn’t be saved.</p>}
          {unreadable > 0 && <p className="warn" role="alert">{plural(unreadable, "record")} couldn’t be read.</p>}
          {view === "requests" && current && <Request entry={current} thread={thread} onOpen={onOpen} />}
          {id ? <Recovery key={id} id={id} expectedSeller={seller} attempt={view === "requests" ? current : undefined} {...recovery} />
            : <section><p className="hint">{current && view === "requests" ? "No channel was recorded for this request." :
              "Choose a request or look up a channel to check reserved funds and refund options."}</p></section>}
        </div>
      </div>
      <footer>
        <p className="hint" role={saveError ? "alert" : undefined}>
          {saveError && view === "requests" ? "Couldn’t save the file." : view === "channels" ?
            "Starcast uses public records to find payments and checks Stellar Testnet directly before a refund." :
            "The export leaves out chat text, IDs, keys and signatures."}
        </p>
        {view === "requests" && <button type="button" className="btn" disabled={!requests.length} onClick={() => void save()}>Save Activity…</button>}
      </footer>
    </Sheet>
  );
}
