/** Local, consented attribution. Never infer a person, private request, or model from a public wallet. */

import { readFileSync, statSync } from "node:fs";
import { StrKey } from "@stellar/stellar-sdk";
import { projectChannel } from "./channel_projection.js";
import {
  MAX_I128, ValidationError, readArray, readDecimal, readHex32, readInteger, readOneOf, readRecord,
} from "./json.js";
import type { LedgerArchive } from "./ledger_archive.js";
import type { ChannelEvent } from "./ledger_events.js";

const LABELS = ["directory_probe", "testnet_demo", "external_pilot"] as const;
type Label = (typeof LABELS)[number];

interface Attribution {
  source: Label;
  participant: string | null;
  seller: string;
  attempts: number;
  checked: number;
  owed: string | null;
}

/** Read the files on each refresh so that removing consent also removes the attribution. */
export function readAttribution(
  files: readonly string[], network: string, contract: string, configured: readonly string[] = [contract],
) {
  const result = new Map<string, Attribution>();
  for (const path of files) {
    let parsed: unknown;
    try {
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error();
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw new ValidationError("Private activity metadata unavailable");
    }
    const data = readRecord(parsed, "activity source");
    if (data.version !== 1 || data.network !== network || typeof data.contract !== "string" || !configured.includes(data.contract)) {
      throw new ValidationError("Activity metadata belongs to another network, version or contract");
    }
    if (data.contract !== contract) continue;
    const source = readOneOf(data.source, "activity source", LABELS);
    if (source === "testnet_demo" && network !== "stellar-testnet") throw new ValidationError("Wrong demo network");
    for (const value of readArray(data.channels, "channels")) {
      const row = readRecord(value, "channel metadata");
      if (source === "external_pilot" && row.opted_in !== true) continue;
      const id = readHex32(row.channel_id, "channel_id");
      const attempts = readInteger(row.attempts, "attempts", 0, 1_000_000);
      if (result.has(id)) throw new ValidationError("A channel was attributed twice");
      result.set(id, {
        source, attempts, checked: readInteger(row.successful_requests, "checked", 0, attempts),
        seller: StrKey.encodeEd25519PublicKey(Buffer.from(readHex32(row.seller_id, "seller"), "hex")),
        // Interrupted probes are still known synthetic traffic. Only the ledger can show what settled.
        owed: source === "directory_probe" && row.owed_stroops === null ? null :
          readDecimal(row.owed_stroops, "owed_stroops", MAX_I128).toString(),
        participant: source === "external_pilot" ? readHex32(row.participant_id, "participant_id") : null,
      });
    }
  }
  return result;
}

/** Public ledger fields only. Never join an individual event to private attribution. */
function recentEvent(event: ChannelEvent) {
  const { event_id, type, ledger, ledger_closed_at_unix, tx_hash } = event;
  const amount = () => {
    switch (event.type) {
      case "channel_opened": return event.reserved_stroops;
      case "channel_topped_up": return event.added_stroops;
      case "channel_close_requested": return null;
      case "channel_cancelled":
      case "channel_timeout_refunded": return event.refunded_stroops;
      case "channel_settled": return event.spent_stroops;
    }
  };
  return { event_id, type, ledger, ledger_closed_at_unix, tx_hash, amount_stroops: amount() };
}

export function activity(
  archive: LedgerArchive,
  attribution: ReadonlyMap<string, Attribution>,
  verified: (events: readonly ChannelEvent[]) => boolean,
) {
  const rows = new Map([...LABELS, "unclassified"].map((name) => [name, {
    attempts: 0, successful_requests: 0, channels: 0, settled_channels: 0,
    settled_stroops: 0n, sellers: new Set<string>(), unmatched_records: 0,
  }]));
  const participants = new Map<string, Set<number>>();
  for (const [id, record] of attribution) {
    const row = rows.get(record.source)!;
    row.attempts += record.attempts;
    row.successful_requests += record.checked;
    if (!archive.channels.has(id)) row.unmatched_records++;
  }
  for (const [id, events] of archive.channels) {
    const first = events[0]!;
    const final = events.at(-1)!;
    const evidence = attribution.get(id);
    if (evidence && evidence.seller !== first.seller) throw new ValidationError("Wrong seller for activity metadata");
    const row = rows.get(evidence?.source ?? "unclassified")!;
    row.channels++;
    row.sellers.add(first.seller);
    const complete = first.type === "channel_opened" && archive.covers(first.ledger, final.ledger);
    if (final.type !== "channel_settled" || !projectChannel(events, complete).consistent) continue;
    row.settled_channels++;
    row.settled_stroops += BigInt(final.spent_stroops);
    if (complete && evidence?.participant && verified(events) && evidence.checked > 0 && evidence.owed === final.spent_stroops &&
        BigInt(final.spent_stroops) > 0n && BigInt(evidence.checked) === BigInt(final.seq)) {
      const days = participants.get(evidence.participant) ?? new Set<number>();
      days.add(Math.floor(final.ledger_closed_at_unix / 86_400));
      participants.set(evidence.participant, days);
    }
  }
  const anonymous = rows.get("unclassified")!;
  return {
    basis: "Indexed channel events and local opt-in metadata. Requests without metadata are unknown.",
    recent_events: archive.recentChannelEvents.map(recentEvent),
    participants_with_checked_settlement: participants.size,
    participants_on_multiple_utc_days: [...participants.values()].filter((days) => days.size > 1).length,
    cohorts: [...rows].map(([source, row]) => ({
      source, ...row, attempts: row === anonymous ? null : row.attempts,
      successful_requests: row === anonymous ? null : row.successful_requests,
      sellers: row.sellers.size, settled_stroops: row.settled_stroops.toString(),
    })),
  };
}
