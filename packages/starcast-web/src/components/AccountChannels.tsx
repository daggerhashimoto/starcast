import { useEffect, useRef, useState } from "react";
import type { V2ChatHook, VaultHook, WalletHook } from "../hooks/index.js";
import { services } from "../hooks/services.js";
import type { ActivityIndex, IndexedChannel, Role } from "../lib/lifecycle.js";
import { exactUsdc } from "../lib/market.js";
import { isAccount, isContract } from "../lib/strkey.js";
import { ChannelInspector } from "./ChannelInspector.js";
import { dateTime, number, plural, shorten } from "./format.js";
import { Icon } from "./StarcastIcon.js";
import { CopyValue, Drawer, Notice, Refresh, Spinner } from "./ui.js";

export interface BuyerActions {
  wallet: WalletHook;
  vault: VaultHook;
  chat: V2ChatHook;
}
type Paid = Awaited<ReturnType<ActivityIndex["channels"]>>;
type Deposits = Awaited<ReturnType<ActivityIndex["deposits"]>>;

const depositLabels: Record<Deposits["events"][number]["type"], string> = {
  deposited: "Deposit",
  withdrawn: "Withdrawal",
  signing_key_rotated: "Signing key changed",
  nonce_floor_bumped: "Older payment approvals invalidated",
  module_approved: "Contract approved",
  module_approval_revoked: "Contract approval revoked",
};

function Treasury({ address }: { address: string }) {
  const [page, set] = useState<Deposits>();
  const [loading, load] = useState(false);
  const [failed, fail] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  async function read(more: boolean) {
    const ctrl = new AbortController();
    active.current?.abort();
    active.current = ctrl;
    load(true);
    fail(false);
    const before = more ? page : undefined;
    try {
      const next = await services().index.deposits(address, before?.next ?? undefined, ctrl.signal);
      if (ctrl.signal.aborted) return;
      const seen = new Set(before?.events.map(event => event.id));
      if (next.events.some(e => seen.has(e.id))) throw new Error();
      set({ ...next, events: [...before?.events ?? [], ...next.events],
        complete: (before?.complete ?? true) && next.complete, stale: !!before?.stale || next.stale });
    } catch { if (!ctrl.signal.aborted) fail(true); }
    finally { if (!ctrl.signal.aborted) load(false); }
  }
  return <details className="history-ledger" onToggle={event => {
    if (event.currentTarget.open && !page && !loading) void read(false);
  }}>
    <summary>Deposits, withdrawals and approvals</summary>
    {failed && <Notice tone="warning">Deposit history unavailable. Check the current balance in Wallet.</Notice>}
    {page && <>
      {(!page.complete || page.stale) && <Notice tone="warning">Some transactions may be missing or out of date.</Notice>}
      <ol className="channel-events">
        {page.events.map(e => <li key={e.id}>
          <div className="between"><strong>{depositLabels[e.type]}</strong>
            {e.amount !== null && <span>{exactUsdc(e.amount)} USDC</span>}
            {e.module && <CopyValue label="module" value={e.module} />}</div>
          <p>{dateTime(e.time)} · Ledger {number(e.ledger)} · <CopyValue label="transaction" value={e.tx} /></p>
        </li>)}
      </ol>
      {!page.events.length && <p>No matching transactions found.</p>}
    </>}
    <button type="button" className="text-link" disabled={loading} onClick={() => void read(!!page?.next)}>
      {loading ? "Loading…" : page?.next ? "More events" : "Refresh events"}</button>
  </details>;
}

function status(channel: IndexedChannel | undefined) {
  if (!channel) return "Check on Stellar";
  if (channel.stale || !channel.complete || channel.reconciliation === "mismatch") return "Check history";
  const e = channel.events.at(-1);
  switch (e?.type) {
    case "channel_opened":
    case "channel_topped_up": return "Open";
    case "channel_close_requested": return "Close requested";
    case "channel_settled": return "Paid";
    case "channel_cancelled": return "Cancelled";
    case "channel_timeout_refunded": return "Refunded";
    default: return "Unknown";
  }
}

function ChannelList({ address, role, ...actions }: BuyerActions & { address: string; role: Role }) {
  const [page, set] = useState<Paid>();
  const [failed, fail] = useState(false);
  const [loading, load] = useState(true);
  const [selected, select] = useState<string>();
  const [manual, edit] = useState("");
  const valid = /^[a-fA-F0-9]{64}$/.test(manual.trim());
  const [version, refresh] = useState(0);
  const [cursor, next] = useState<string>();
  const more = useRef(false);
  const seller = role === "seller";
  const records = seller ? [] : services().records.list(address);
  const rows = new Map<string, { id: string; counterparty: string; time: number; item?: IndexedChannel }>();
  for (const record of records) rows.set(record.channelIdHex, { id: record.channelIdHex, counterparty: record.sellerAddress,
    time: record.createdAtUnix });
  let payouts = 0n, fees = 0n, gross = 0n, count = 0;
  for (const item of page?.channels ?? []) {
    rows.set(item.id, { id: item.id, counterparty: seller ? item.buyer : item.seller, time: item.events[0]!.time, item });
    const last = item.events.at(-1);
    if (last?.type === "channel_settled" && !item.stale && item.complete && item.reconciliation === "matched") {
      payouts += last.payout;
      fees += last.fee;
      gross += last.spent;
      count++;
    }
  }
  const ordered = [...rows.values()].sort((a, b) => b.time - a.time || a.id.localeCompare(b.id));
  function reload() {
    next(undefined);
    more.current = false;
    refresh(v => v + 1);
  }

  useEffect(() => {
    const ctrl = new AbortController();
    const append = more.current;
    load(true);
    fail(false);
    services().index.channels(address, role, cursor, ctrl.signal).then(result => {
      if (!ctrl.signal.aborted) set(before => append && before ? { ...result, stale: result.stale || before.stale,
        complete: result.complete && before.complete, channels: [...before.channels, ...result.channels] } : result);
    }, () => { if (!ctrl.signal.aborted) fail(true); }).finally(() => { if (!ctrl.signal.aborted) load(false); });
    return () => ctrl.abort();
  }, [address, role, version, cursor]);

  return <>
    <div className="between wallet-activity">
      <span>{seller ? "Seller" : "Buyer"} <CopyValue value={address} label="account" /></span>
      <Refresh loading={loading} refresh={async () => { reload(); if (!seller) await actions.vault.refresh(); }} />
    </div>
    {failed && <Notice tone="warning">Couldn’t refresh payment history. {seller ? "Payout history may be incomplete." : "You can still check a saved channel or enter its ID."}</Notice>}
    {page && (!page.complete || page.stale) && <Notice tone="warning">This history is {page.stale ? "out of date" : "incomplete"}. Check the channel on Stellar for its current status.</Notice>}
    {seller && page && !!ordered.length && <div className="seller-facts">
      <dl className="activity-totals">
        <div><dt>Seller payout</dt><dd>{exactUsdc(payouts)} <span>USDC</span></dd></div>
        <div><dt>Total paid</dt><dd>{exactUsdc(gross)} <span>USDC</span></dd></div>
        <div><dt>Protocol fees</dt><dd>{exactUsdc(fees)} <span>USDC</span></dd></div>
      </dl>
      <p>Totals include {plural(count, "confirmed payment")} across {plural(page.channels.length, "channel")} shown here, before costs and taxes.</p>
    </div>}
    {!!ordered.length && <>
      <div className="channel-head" aria-hidden="true">
        <span>{seller ? "Buyer" : "Seller"}</span><span>Channel ID</span><span>Last known status</span>
      </div>
      <ul className="account-channels" aria-label={seller ? "Payout history" : "Buyer channels"}>
        {ordered.map(({ id, counterparty, item, time }) => <li key={id}>
          <span><strong title={counterparty}>{shorten(counterparty)}</strong><small>{dateTime(time)}</small></span>
          <span className="mono" title={id}>{shorten(id)}</span>
          <span id={`channel-${id}`}>{status(item)}<span className="sr-only"> · {seller ? "Buyer" : "Seller"} {counterparty}</span></span>
          <button type="button" onClick={() => select(id)} aria-label={`Inspect channel ${id}`}
            aria-describedby={`channel-${id}`} aria-haspopup="dialog" title={`${counterparty} · ${id}`}>
            <Icon name="down" className="forward" size={15} />
          </button>
        </li>)}
      </ul>
    </>}
    {loading ? <p className="inline" role="status"><Spinner /> Loading payment history…</p> : !ordered.length && !failed &&
      <div className="activity-empty compact">
        <h2>No channels found for this account</h2>
        <p>{seller ? "Payouts appear once Stellar confirms payment from a buyer’s channel." :
          "A payment channel holds USDC for one seller. Enter the channel ID from a receipt to check its status."}</p>
        {!seller && <a className="text-link" href="#chat">Start a chat</a>}
      </div>}
    {page?.next && !failed && <button className="text-link" type="button" disabled={loading} onClick={() => {
      more.current = true;
      next(page.next!);
    }}>Load more channels</button>}
    {!seller && <>
      <details className="history-ledger">
        <summary>Recover by channel ID</summary>
        <form className="lookup-channel" onSubmit={event => {
          event.preventDefault();
          if (valid) select(manual.trim().toLowerCase());
        }}>
          <label htmlFor="lookup-channel">Enter the 64-character public channel ID from your receipt.</label>
          <div className="input-shell"><input id="lookup-channel" value={manual} autoComplete="off" spellCheck={false}
            aria-label="Channel ID" aria-invalid={!!manual && !valid} aria-describedby={manual && !valid ? "channel-error" : undefined}
            placeholder="64 hexadecimal characters" onChange={e => edit(e.target.value)} /></div>
          <button type="submit" className="btn" disabled={!valid}>Check channel</button>
        </form>
        {manual && !valid && <p id="channel-error" className="warning">Use 64 characters made up of 0–9 and A–F.</p>}
      </details>
      <Treasury address={address} />
    </>}
    {selected && <Drawer title={seller ? "Payout" : "Channel"} onClose={() => select(undefined)}>
      <ChannelInspector {...actions} key={selected} id={selected} refreshList={reload} />
    </Drawer>}
  </>;
}

export function AccountChannels({ role, openVault, ...actions }: BuyerActions & { role: Role; openVault: () => void }) {
  const [draft, edit] = useState("");
  const [lookup, find] = useState("");
  const seller = role === "seller";
  const address = seller ? lookup : actions.wallet.active?.address;
  const value = draft.trim().toUpperCase();
  const valid = isAccount(value) || isContract(value);
  const status = actions.vault.status;
  return <>
    {seller ? <div className="payout-lookup">
      <form className="lookup-channel" onSubmit={e => { e.preventDefault(); if (valid) find(value); }}>
        <div className="between">
          <label htmlFor="lookup-seller">Payout address</label>
          {actions.wallet.address && <button className="text-link" type="button" onClick={() => {
            edit(actions.wallet.address!); find(actions.wallet.address!);
          }}>Use connected address</button>}
        </div>
        <div className="input-shell"><input id="lookup-seller" value={draft} placeholder="Public G… or C… address"
          aria-invalid={!!draft && !valid} aria-describedby={draft && !valid ? "payout-error" : undefined}
          onChange={e => { edit(e.target.value); find(""); }} autoComplete="off" spellCheck={false} /></div>
        <button type="submit" className="btn primary" disabled={!valid}>View payouts</button>
      </form>
      {draft && !valid && <p id="payout-error" className="warning">Enter a valid public Stellar address starting with G or C.</p>}
      <p>To manage your node or estimate earnings, go to <a className="text-link" href="#sell">Sell</a>.</p>
    </div> : !address ? <div className="activity-empty">
      <Icon name="channel" size={32} />
      <h2>Connect the wallet you paid with</h2>
      <p>Check how much USDC is held or request a refund, even if the seller is offline.</p>
      <div className="inline">
        <button type="button" className="btn primary" onClick={openVault}><Icon name="wallet" size={16} />Connect wallet</button>
        <a className="text-link" href="#activity/requests">View saved requests</a>
      </div>
    </div> : <>
      <dl className="activity-totals">
        <div><dt>Available to withdraw</dt><dd>{status ? exactUsdc(status.account?.availableStroops ?? 0n) : "—"} <span>USDC</span></dd></div>
        <div><dt>Reserved</dt><dd>{status ? exactUsdc(status.account?.lockedStroops ?? 0n) : "—"} <span>USDC</span></dd></div>
        <div><dt>Open channels</dt><dd>{status ? number(actions.vault.activeChannels) : "—"}</dd></div>
      </dl>
      <p>Stellar Testnet balance.
        {" "}<button type="button" className="text-link" onClick={openVault}>Manage balance</button></p>
    </>}
    {address && <ChannelList key={role + address} {...actions} role={role} address={address} />}
  </>;
}
