import type { Attempt } from "./activity.js";
import type { ChatMessage, ChatThread } from "./chat.js";
import { hexToBytes } from "./bytes.js";
import { totalInputTokens, totalOutputTokens } from "./metering.js";
import { encodeAccount } from "./strkey.js";

export const channelEventNames = {
  channel_opened: "Reserved", channel_topped_up: "Added to reserve", channel_close_requested: "Close requested",
  channel_settled: "Seller collected payment", channel_cancelled: "Cancelled", channel_timeout_refunded: "Refund after timeout",
};

export const paymentMatch = {
  matched: "The payment matches this final receipt, its sequence number and the total.",
  earlier: "The seller collected payment using a later receipt. Stellar lists only that final receipt.",
  different: "The final payment differs from this receipt. Check the amount and sequence number.",
  refunded: "The payment history shows a refund. The seller didn’t receive a payment.",
  open: "Stellar still shows this channel as open.",
  unknown: "We couldn’t confirm a matching payment.",
};

export const statuses: Record<Attempt["stage"], string> = {
  submitted: "Submitted", receiving: "Receiving", interrupted: "Interrupted", refused: "Refused", disputed: "Disputed",
  checked: "Bill checked", authorized: "Authorized", imported: "Imported bill", free: "Free reply",
};
export const outcomeText: Record<Attempt["stage"], string> = {
  submitted: "We can’t confirm whether the seller received or billed this request.",
  receiving: "The reply started. We haven’t confirmed the final bill yet.",
  interrupted: "The reply stopped. A receipt may still arrive. Check the payment channel before retrying.",
  refused: "The request didn’t go through. Check the payment channel for any amount still due.",
  disputed: "The bill failed a check. The buyer didn’t approve the disputed charge.",
  checked: "The bill passed its checks. We can’t confirm whether the buyer approved it.",
  authorized: "The buyer approved the running total. Check the channel to see if the seller collected it.",
  imported: "The imported bill matches a profile on this device. This device didn’t see the reply or sign the payment.",
  free: "This reply was free. It didn’t use a payment channel.",
};
export function exactNusd(n: bigint) {
  const absolute = n < 0n ? -n : n;
  const fraction = (absolute % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return (n < 0n ? "−" : "") + String(absolute / 1_000_000_000n) + (fraction ? "." + fraction : "");
}
export const sellerOf = (e: Attempt) => e.sellerPk ? encodeAccount(hexToBytes(e.sellerPk, 32, "seller")) : "";

/** Warnings for paid delivery. The journal alone can never tell us if a channel has settled. */
export function reviewReason(entry: Attempt, now: number, streamingChat: string | null) {
  if (entry.source !== "chat" || entry.stage === entry.reviewed) return null;
  if (entry.stage === "disputed") return "Bill disputed";
  if (entry.stage === "interrupted") return "Delivery stopped before the bill arrived";
  if (streamingChat && entry.threadId === streamingChat) return null;
  if (entry.partial && entry.bill) return "Bill received for an incomplete reply";
  if (now - entry.startedAt < 120_000) return null;
  if (entry.stage === "checked") return "Authorization unconfirmed";
  if (entry.stage === "submitted" || entry.stage === "receiving") return "Delivery unconfirmed";
  return null;
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The current UTC day is included, even just after midnight. */
export function dateRange(days: 7 | 30 | 90, now: number) {
  return { from: utcDay(now - (days - 1) * 86_400_000), to: utcDay(now) };
}

export type UsageDimension = "model" | "seller" | "client" | "day";
export interface BillFilter { by: UsageDimension; key: string }

function billKey(entry: Attempt, by: UsageDimension) {
  switch (by) {
    case "seller": return sellerOf(entry);
    case "model": return entry.serviceId;
    case "client": return entry.client;
    case "day": return utcDay(entry.startedAt);
  }
}

const checkedBill = (entry: Attempt) => entry.stage === "disputed" || entry.source === "relay" ? undefined : entry.bill;

export function filterEntries(entries: Attempt[], filters: { query: string; client: string; source: string; from: string; to: string }, group?: BillFilter) {
  const { query, client, source, from, to } = filters;
  const term = query.trim().toLowerCase();
  return entries.filter(e => {
    if (source && e.source !== source || client && e.client !== client) return false;
    if (group && (!checkedBill(e) || billKey(e, group.by) !== group.key)) return false;
    const date = utcDay(e.startedAt);
    if (from && date < from || to && date > to) return false;
    return !term || [e.serviceId, e.channelId, e.requestId, e.sellerPk, sellerOf(e)].some(s => s?.toLowerCase().includes(term));
  });
}

export function billed(entries: readonly Attempt[]) {
  let sum = 0n, count = 0, pending = 0;
  let input = 0, output = 0, read = 0, write = 0, reasoning = 0;
  for (const e of entries) {
    if (e.stage === "disputed" || e.source !== "relay" && !e.bill && e.stage !== "refused") pending++;
    const bill = checkedBill(e);
    if (!bill) continue;
    count++;
    sum += BigInt(bill.turnNusd);
    input += totalInputTokens(bill.usage);
    output += totalOutputTokens(bill.usage);
    read += bill.usage.cache_read_tokens;
    write += bill.usage.cache_write_tokens;
    reasoning += bill.usage.reasoning_tokens;
  }
  return { sum, count, pending, input, output, read, write, reasoning };
}

/** Match the request list exactly. Never group by a shortened account or a model alias. */
export function billGroups(entries: readonly Attempt[], by: UsageDimension) {
  const groups = new Map<string, Attempt[]>();
  for (const entry of entries) {
    if (!checkedBill(entry)) continue;
    const key = billKey(entry, by);
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  return Array.from(groups, ([key, rows]) => ({ key, by, ...billed(rows) })).sort((a, b) =>
    by === "day" ? b.key.localeCompare(a.key) :
      a.sum === b.sum ? a.key.localeCompare(b.key) : a.sum > b.sum ? -1 : 1);
}

/** Chat-only summaries never enter verified totals, even when saved beside a channel's final receipt. */
export function summaries(chats: ChatThread[], entries: Attempt[]) {
  const ids = new Set(entries.map(e => e.messageId));
  const hashes = new Set(entries.map(e => e.bill?.receiptHash));
  const saved: { threadId: string; message: ChatMessage }[] = [];
  for (const thread of chats) for (const message of thread.messages) {
    if (message.receipt && !ids.has(message.id) && !hashes.has(message.receipt.receiptHash)) saved.push({ threadId: thread.id, message });
  }
  return saved.sort((a, b) => b.message.createdAt - a.message.createdAt);
}
