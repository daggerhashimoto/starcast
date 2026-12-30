/**
 * The public index helps find channels and old transactions. Only a read of the configured
 * Stellar contract can authorize a recovery action. Never turn missing history into a zero.
 */
import type { Attempt } from "./activity.js";
import { hexToBytes } from "./bytes.js";
import type { StarcastConfig } from "./config.js";
import { browserFetch, requestJson } from "./http.js";
import type { FetchLike } from "./seller_connection.js";
import type { ChannelRecord } from "./soroban.js";
import { encodeAccount, readAddress } from "./strkey.js";
import { type JsonRecord, readArray, readBoolean, readDecimal, readHex, readInteger, readOneOf, readRecord,
  readString, ValidationError } from "./validate.js";

type Scope = Pick<StarcastConfig, "pointsUrl" | "chain" | "channelsContract" | "depositsContract">;
const PAGE = 25;
const amount = (value: unknown) => readDecimal(value, "USDC amount", (1n << 127n) - 1n);
const digest = (value: unknown) => readHex(value, "hash", 32);
const height = (value: unknown) => readInteger(value, "ledger", 0, 0xffffffff);
const time = (value: unknown) => readInteger(value, "timestamp", 0, 8_640_000_000_000);
const cursor = (id: unknown) => {
  const text = readString(id, "event ID", 40);
  if (!/^\d{1,20}-\d{1,10}$/.test(text)) throw new ValidationError("Invalid event ID");
  return text;
};

function coverage(data: JsonRecord, scope: Scope, contract: string) {
  if (data.network !== scope.chain || data.contract !== contract) throw new ValidationError("Unexpected network or contract");
  return { stale: readBoolean(data.stale, "stale"), complete: readBoolean(data.history_complete, "history_complete") };
}
function header(e: JsonRecord) {
  return { id: cursor(e.event_id), ledger: height(e.ledger), time: time(e.ledger_closed_at_unix), tx: digest(e.tx_hash) };
}

const KINDS = ["channel_opened", "channel_topped_up", "channel_close_requested", "channel_settled",
  "channel_cancelled", "channel_timeout_refunded"] as const;
function eventDetails(e: JsonRecord) {
  const type = readOneOf(e.type, "event", KINDS);
  switch (type) {
    case "channel_opened": return { type, reserved: amount(e.reserved_stroops), expiry: height(e.expiry_ledger) };
    case "channel_topped_up": return { type, reserved: amount(e.reserved_stroops), added: amount(e.added_stroops) };
    case "channel_close_requested": return { type, unlock: height(e.unlock_ledger) };
    case "channel_cancelled":
    case "channel_timeout_refunded": return { type, refunded: amount(e.refunded_stroops) };
    case "channel_settled": {
      const spent = amount(e.spent_stroops), payout = amount(e.seller_payout_stroops), fee = amount(e.protocol_fee_stroops);
      if (spent !== payout + fee) throw new ValidationError("The payment amounts do not add up");
      return { type, spent, payout, fee, seq: readDecimal(e.seq, "sequence", (1n << 64n) - 1n),
        receiptHash: digest(e.receipt_hash), usageHash: digest(e.usage_hash),
        deferred: e.treasury_deferred == null ? null : readBoolean(e.treasury_deferred, "treasury_deferred") };
    }
  }
}
export type ChannelEvent = ReturnType<typeof header> & ReturnType<typeof eventDetails>;

export function readChannel(data: JsonRecord, scope: Scope, expectedId?: string) {
  const meta = coverage(data, scope, scope.channelsContract);
  const id = digest(data.channel_id);
  if (expectedId !== undefined && expectedId !== id) throw new ValidationError("Unexpected channel");
  const indexLedger = height(data.indexed_through_ledger);
  const seen = new Set<string>();
  const events: ChannelEvent[] = [];
  let position = 0;
  let final = false;
  let reserved: bigint | undefined;
  let closing = false;
  for (const raw of readArray(data.events, "events", 4096)) {
    const row = readRecord(raw, "event");
    const e = { ...header(row), ...eventDetails(row) };
    if (seen.has(e.id) || final || e.ledger < position || e.ledger > indexLedger) {
      throw new ValidationError("The event history repeats or conflicts");
    }
    if (meta.complete && !events.length && e.type !== "channel_opened") throw new ValidationError("Missing channel opening");
    switch (e.type) {
      case "channel_opened":
        if (events.length || e.expiry < e.ledger) throw new ValidationError("Unexpected opening");
        reserved = e.reserved;
        break;
      case "channel_topped_up":
        if (closing || reserved !== undefined && e.reserved !== reserved + e.added) throw new ValidationError("Inconsistent top-up");
        reserved = e.reserved;
        break;
      case "channel_close_requested":
        if (closing) throw new ValidationError("Repeated close request");
        closing = true;
        break;
      case "channel_settled":
        if (reserved !== undefined && e.spent > reserved) throw new ValidationError("Payment exceeds reserve");
        final = true;
        break;
      default:
        if (reserved !== undefined && e.refunded !== reserved) throw new ValidationError("Refund differs from reserve");
        final = true;
    }
    events.push(e);
    position = e.ledger;
    seen.add(e.id);
  }
  if (!events.length) throw new ValidationError("Missing channel events");
  return { ...meta, id, buyer: readAddress(data.buyer, "buyer"), seller: readAddress(data.seller, "seller"),
    indexLedger, indexedAt: time(data.indexed_through_unix), latest: height(data.latest_ledger), events, reserved,
    reconciliation: readOneOf(data.reconciliation, "reconciliation", ["matched", "mismatch", "unknown"] as const) };
}
export type IndexedChannel = ReturnType<typeof readChannel>;

/** A payment commits to one final receipt only. It is never evidence for every earlier response. */
export function matchPayment(entry: Attempt, index: IndexedChannel, current: ChannelRecord | null) {
  if (!current || !index.complete || index.stale || index.reconciliation !== "matched" ||
      index.id !== entry.channelId || index.id !== current.channelIdHex ||
      index.buyer !== current.buyer || index.seller !== current.seller ||
      !entry.sellerPk || index.seller !== encodeAccount(hexToBytes(entry.sellerPk, 32, "seller"))) return "unknown";
  const event = index.events.at(-1);
  if (current.status !== "closed") return "open";
  if (event?.type === "channel_timeout_refunded" || event?.type === "channel_cancelled") return "refunded";
  if (event?.type !== "channel_settled" || event.seq !== current.highestSeq || !entry.bill) return "unknown";
  if (event.seq > BigInt(entry.bill.seq)) return "earlier";
  return event.receiptHash === entry.bill.receiptHash && event.seq === BigInt(entry.bill.seq) &&
    event.spent === BigInt(entry.bill.cumulativeStroops) ? "matched" : "different";
}

const DEPOSITS = ["deposited", "withdrawn", "signing_key_rotated", "nonce_floor_bumped", "module_approved", "module_approval_revoked"] as const;
const COHORTS = ["directory_probe", "testnet_demo", "external_pilot", "unclassified"] as const;

function readRecentEvents(value: unknown, indexedAt: number) {
  if (value === undefined) return null; // Earlier servers only publish the aggregate.
  let previous: bigint | undefined;
  return readArray(value, "recent events", 24).map(raw => {
    const row = readRecord(raw, "public event");
    const event = header(row);
    const type = readOneOf(row.type, "event type", KINDS);
    const [position, index] = event.id.split("-").map(BigInt);
    const order = (position! << 32n) + index!;
    if (!event.ledger || position! >> 32n !== BigInt(event.ledger) || index! > 0xffff_ffffn ||
        (previous !== undefined && order >= previous) || !event.time || event.time > indexedAt) {
      throw new ValidationError("Invalid recent activity order or time");
    }
    previous = order;
    if (type === "channel_close_requested" && row.amount_stroops !== null) {
      throw new ValidationError("A close request has no payment amount");
    }
    return { ...event, type, amount: type === "channel_close_requested" ? null : amount(row.amount_stroops) };
  });
}

export type NetworkActivitySnapshot = Awaited<ReturnType<ActivityIndex["statistics"]>>;
export type Role = "seller" | "buyer";
export class ActivityIndex {
  constructor(private readonly scope: Scope, private readonly fetch: FetchLike = browserFetch) {}
  #get(path: string, params: Record<string, string>, signal?: AbortSignal, deposits = false) {
    const { pointsUrl, chain, channelsContract, depositsContract } = this.scope;
    const search = new URLSearchParams({ network: chain, contract: deposits ? depositsContract : channelsContract, ...params });
    return requestJson(this.fetch, pointsUrl, `/v1/${path}?${search}`, { signal });
  }

  async channel(id: string, signal?: AbortSignal) {
    return readChannel(await this.#get("channels/" + digest(id), {}, signal), this.scope, id);
  }

  async channels(address: string, role: Role, after?: string, signal?: AbortSignal) {
    const data = await this.#get(`accounts/${readAddress(address, "account")}/channels`,
      { role, limit: String(PAGE), ...(after ? { after: digest(after) } : {}) }, signal);
    const meta = coverage(data, this.scope, this.scope.channelsContract);
    if (data.address !== address || data.role !== role) throw new ValidationError("Unexpected account or role");
    let previous = after ?? "";
    const channels = readArray(data.channels, "channels", PAGE).map(raw => {
      const channel = readChannel(readRecord(raw, "channel"), this.scope);
      if (channel[role] !== address || channel.id <= previous) throw new ValidationError("Unrelated or repeated channel");
      previous = channel.id;
      return channel;
    });
    const next = data.next_after === null ? null : digest(data.next_after);
    if (next && (!channels.length || next !== previous)) throw new ValidationError("Invalid channel cursor");
    return { ...meta, channels, next };
  }

  async deposits(address: string, after?: string, signal?: AbortSignal) {
    const data = await this.#get(`accounts/${readAddress(address, "account")}/deposits`,
      { limit: String(PAGE), ...(after ? { after: cursor(after) } : {}) }, signal, true);
    const meta = coverage(data, this.scope, this.scope.depositsContract);
    if (data.address !== address) throw new ValidationError("Unexpected account");
    const seen = new Set([after]);
    const events = readArray(data.events, "deposits", PAGE).map(raw => {
      const e = readRecord(raw, "deposit");
      const info = header(e);
      if (e.buyer !== address || seen.has(info.id)) throw new ValidationError("Unexpected deposit event");
      seen.add(info.id);
      const type = readOneOf(e.type, "event", DEPOSITS);
      return { ...info, type, amount: type === "withdrawn" || type === "deposited" ? amount(e.amount_stroops) : null,
        module: type.startsWith("module_") ? readAddress(e.channel_mod, "module") : null };
    });
    const next = data.next_after === null ? null : cursor(data.next_after);
    if (next && next !== events.at(-1)?.id) throw new ValidationError("Invalid deposit cursor");
    return { ...meta, events, next };
  }

  async statistics(signal?: AbortSignal) {
    const data = await this.#get("activity", {}, signal);
    const meta = coverage(data, this.scope, this.scope.channelsContract);
    const count = (value: unknown) => readInteger(value, "count");
    const cohorts = readArray(data.cohorts, "cohorts", COHORTS.length).map(value => {
      const row = readRecord(value, "cohort");
      const source = readOneOf(row.source, "source", COHORTS);
      const attempts = row.attempts === null ? null : count(row.attempts);
      const success = row.successful_requests === null ? null : count(row.successful_requests);
      const channels = count(row.channels), settled = count(row.settled_channels);
      if (settled > channels || (source === "unclassified" ? success !== null || attempts !== null :
          success === null || attempts === null || success > attempts)) throw new ValidationError("Invalid cohort counts");
      return { source, attempts, success, channels, settled, sellers: count(row.sellers),
        spend: amount(row.settled_stroops), unmatched: count(row.unmatched_records) };
    });
    if (new Set(cohorts.map(c => c.source)).size !== COHORTS.length) throw new ValidationError("Incomplete cohort set");
    const indexedAt = time(data.indexed_through_unix);
    return { ...meta, cohorts, indexedAt, recent: readRecentEvents(data.recent_events, indexedAt),
      participants: count(data.participants_with_checked_settlement), returning: count(data.participants_on_multiple_utc_days) };
  }
}
