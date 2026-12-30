/** Browser fixtures observe the in-memory ledger only after it accepts a real signed operation. */
import { InMemoryLedger, type SignedReserveAuth, type SignedSpendingAuth, type SignedTopUpAuth } from "@starcast/protocol";
import { STARCAST_CONFIG as config } from "../src/lib/config.js";

export class IndexedLedger extends InMemoryLedger {
  readonly events = new Map<string, object[]>();
  readonly deposits: { buyer: string; type: string; ledger: number; amount_stroops: string }[] = [];
  stale = false;
  complete = true;

  #event(id: string, tx: string, details: object) {
    const events = this.events.get(id) ?? [];
    events.push({ ledger: this.sequence, event_id: `${this.sequence}-${events.length + 1}`,
      ledger_closed_at_unix: Math.floor(Date.now() / 1000), tx_hash: tx, ...details });
    this.events.set(id, events);
    return tx;
  }
  override deposit(buyer: string, key: string, amount: bigint) {
    super.deposit(buyer, key, amount);
    this.deposits.push({ buyer, type: "deposited", ledger: this.sequence, amount_stroops: String(amount) });
  }
  override withdraw(buyer: string, amount: bigint) {
    super.withdraw(buyer, amount);
    this.deposits.push({ buyer, type: "withdrawn", ledger: this.sequence, amount_stroops: String(amount) });
  }
  override openChannel(caller: string, reserve: SignedReserveAuth) {
    const tx = super.openChannel(caller, reserve);
    const channel = this.getChannel(reserve.channelIdHex)!;
    return this.#event(reserve.channelIdHex, tx, { type: "channel_opened",
      reserved_stroops: String(channel.reservedStroops), expiry_ledger: channel.expiryLedger });
  }
  override topUpChannel(caller: string, top: SignedTopUpAuth) {
    const old = this.getChannel(top.channelIdHex)?.reservedStroops ?? 0n;
    const tx = super.topUpChannel(caller, top);
    return this.#event(top.channelIdHex, tx, { type: "channel_topped_up",
      reserved_stroops: String(top.newReservedStroops), added_stroops: String(top.newReservedStroops - old) });
  }
  override closeChannel(caller: string, spending: SignedSpendingAuth) {
    const previous = this.treasury;
    const tx = super.closeChannel(caller, spending);
    const fee = this.treasury - previous;
    const spent = spending.cumulativeAmountStroops;
    return this.#event(spending.channelIdHex, tx, { type: "channel_settled", spent_stroops: String(spent),
      seller_payout_stroops: String(spent - fee), protocol_fee_stroops: String(fee), usage_hash: spending.usageHashHex,
      receipt_hash: spending.receiptHashHex, seq: String(spending.seq), treasury_deferred: false });
  }
  override requestClose(buyer: string, id: string) {
    const tx = super.requestClose(buyer, id);
    return this.#event(id, tx, { type: "channel_close_requested",
      unlock_ledger: Math.min(this.sequence + 180, this.getChannel(id)!.expiryLedger + 1) });
  }
  override finalizeTimeoutClose(id: string) {
    const tx = super.finalizeTimeoutClose(id);
    return this.#event(id, tx, { type: "channel_timeout_refunded", refunded_stroops: String(this.getChannel(id)!.reservedStroops) });
  }
  override cancelChannel(caller: string, id: string) {
    const tx = super.cancelChannel(caller, id);
    return this.#event(id, tx, { type: "channel_cancelled", refunded_stroops: String(this.getChannel(id)!.reservedStroops) });
  }

  history(url: URL) {
    const path = url.pathname;
    const deposits = path.endsWith("/deposits");
    const meta = { network: config.chain, contract: deposits ? config.depositsContract : config.channelsContract,
      history_complete: this.complete, stale: this.stale };
    const now = Math.floor(Date.now() / 1000);
    const channel = (id: string) => {
      const record = this.getChannel(id)!;
      return { ...meta, buyer: record.buyer, seller: record.seller, channel_id: id, reconciliation: "matched",
        indexed_through_ledger: this.sequence, indexed_through_unix: now, latest_ledger: this.sequence, events: this.events.get(id) };
    };
    const id = /^\/v1\/channels\/([0-9a-f]{64})$/.exec(path)?.[1];
    if (id) return this.events.has(id) ? Response.json(channel(id)) : Response.json({}, { status: 404 });
    const address = /^\/v1\/accounts\/([GC][A-Z2-7]{55})\/(channels|deposits)$/.exec(path)?.[1];
    if (address && deposits) {
      const events = this.deposits.filter(e => e.buyer === address).map((e,i) =>
        ({ ...e, ledger_closed_at_unix: now, event_id: `${e.ledger}-${i + 1}`, tx_hash: "bb".repeat(32) }));
      return Response.json({ ...meta, address, events, next_after: null });
    }
    if (address) {
      const role = url.searchParams.get("role") === "seller" ? "seller" : "buyer";
      const channels = [...this.events.keys()].sort().map(channel).filter(c => c[role] === address);
      return Response.json({ ...meta, address, role, channels, next_after: null });
    }
    if (path === "/v1/activity") {
      return Response.json({ ...meta, indexed_through_unix: now, participants_with_checked_settlement: 0, participants_on_multiple_utc_days: 0,
        cohorts: ["directory_probe", "testnet_demo", "external_pilot", "unclassified"].map(source => ({
          source, channels: 0, settled_channels: 0, sellers: 0, settled_stroops: "0", attempts: source === "unclassified" ? null : 0,
          successful_requests: source === "unclassified" ? null : 0, unmatched_records: 0,
        })) });
    }
    return null;
  }
}
