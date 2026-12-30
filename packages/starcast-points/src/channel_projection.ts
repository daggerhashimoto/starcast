/** Reconstruct only facts the public channel contract emits. A closed record alone has no spend amount. */

import type { ChannelEvent } from "./ledger_events.js";
import type { CurrentChannel } from "./lifecycle_rpc.js";

export interface ChannelProjection {
  status: "active" | "close_requested" | "settled" | "cancelled" | "timeout_refunded" | "unknown";
  reserved_stroops: string | null;
  released_stroops: string | null;
  unlock_ledger: number | null;
  expiry_ledger: number | null;
  close_requested_ledger: number;
  opened_ledger: number | null;
  highest_seq: string;
  consistent: boolean;
  terminal: boolean;
}

export function projectChannel(events: readonly ChannelEvent[], covered: boolean): ChannelProjection {
  const first = events[0];
  let terminal = false;
  let consistent = !!first;
  let reserve: bigint | null = null;
  let released: bigint | null = null;
  let status: ChannelProjection["status"] = "unknown";
  let opened: number | null = null;
  let expiry: number | null = null;
  let unlock: number | null = null;
  let close = 0;
  let seq = "0";
  for (const event of events) {
    if (terminal || event.seller !== first!.seller || event.buyer !== first!.buyer ||
        event.channel_id !== first!.channel_id) consistent = false;
    switch (event.type) {
      case "channel_opened":
        if (event !== first) consistent = false;
        opened = event.ledger;
        expiry = event.expiry_ledger;
        unlock = Math.min(expiry + 1, 0xffff_ffff);
        reserve = BigInt(event.reserved_stroops);
        status = "active";
        break;
      case "channel_topped_up": {
        const total = BigInt(event.reserved_stroops);
        const added = BigInt(event.added_stroops);
        if (close || (expiry !== null && event.ledger > expiry) || total <= added ||
            (covered && reserve !== null && total !== reserve + added)) consistent = false;
        reserve = total;
        break;
      }
      case "channel_close_requested":
        if (close || (unlock !== null && event.unlock_ledger > unlock)) consistent = false;
        unlock = event.unlock_ledger;
        close = event.ledger;
        status = "close_requested";
        break;
      case "channel_settled":
        terminal = true;
        status = "settled";
        seq = event.seq;
        if (covered && reserve !== null) {
          released = reserve - BigInt(event.spent_stroops);
          if (released < 0n) consistent = false;
        }
        break;
      case "channel_cancelled":
      case "channel_timeout_refunded":
        terminal = true;
        status = event.type === "channel_cancelled" ? "cancelled" : "timeout_refunded";
        if (covered && event.type === "channel_timeout_refunded" && unlock !== null && event.ledger < unlock) consistent = false;
        released = BigInt(event.refunded_stroops);
        if (covered && reserve !== null && reserve !== released) consistent = false;
        break;
    }
  }
  return {
    status: consistent && (covered || terminal) ? status : "unknown",
    reserved_stroops: covered && consistent && reserve !== null ? reserve.toString() : null,
    released_stroops: consistent ? released?.toString() ?? null : null,
    expiry_ledger: expiry, unlock_ledger: unlock, opened_ledger: opened, close_requested_ledger: close,
    highest_seq: seq, consistent, terminal,
  };
}

export function reconcile(
  events: readonly ChannelEvent[],
  projection: ChannelProjection,
  current: CurrentChannel | undefined,
): "matched" | "mismatch" | "unknown" {
  if (!projection.consistent) return "mismatch";
  if (!current || !events.length || projection.status === "unknown") return "unknown";
  const first = events[0]!;
  if (current.channel_id !== first.channel_id || current.buyer !== first.buyer ||
      current.seller !== first.seller || current.highest_seq !== projection.highest_seq ||
      current.status !== (projection.terminal ? 2 : projection.close_requested_ledger ? 1 : 0)) return "mismatch";
  if (projection.reserved_stroops === null) return "unknown";
  return current.reserved_stroops === projection.reserved_stroops &&
    current.expiry_ledger === projection.expiry_ledger && current.opened_ledger === projection.opened_ledger &&
    current.close_requested_ledger === projection.close_requested_ledger ? "matched" : "mismatch";
}
