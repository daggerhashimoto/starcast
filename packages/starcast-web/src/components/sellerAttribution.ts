import { nanodollarsToStroopsCeil } from "../lib/metering.js";
import { type JsonRecord, readArray, readRecord } from "../lib/validate.js";
import { publicId } from "./sellerDraft.js";

interface ModelAmount {
  model: string;
  count: number;
  issued: bigint;
  billed: bigint;
  covered: bigint;
  gross: bigint;
}

/** Locally reconcile the export's arithmetic. The actual fee and payout apply to the whole channel. */
export function sellerAttribution(channel: JsonRecord, receipts: JsonRecord[]): ModelAmount[] | null {
  if (channel.attribution_complete !== true || !Array.isArray(channel.services)) return null;
  const rows = readArray(channel.services, "services", 100_000);
  const paid = channel.status === "settled";
  const final = paid || channel.status === "cancelled" || channel.status === "refunded";
  const groups = new Map<string, ModelAmount>();
  let total = 0n, issued = 0n, covered = 0n, seq = 0;
  for (const [i, r] of receipts.entries()) {
    if (!publicId(r.service_id) || r.seq !== String(i + 1) || typeof r.turn_nusd !== "string" ||
        !/^\d{1,40}$/.test(r.turn_nusd) || typeof r.covered !== "boolean") return null;
    const amount = BigInt(r.turn_nusd);
    total += amount;
    const next = nanodollarsToStroopsCeil(total);
    const turn = next - issued;
    if (r.turn_stroops !== String(turn)) return null;
    const entry = groups.get(r.service_id) ?? { model: r.service_id, count: 0, issued: 0n, billed: 0n, covered: 0n, gross: 0n };
    entry.count++;
    entry.billed += amount;
    entry.issued += turn;
    if (r.covered) {
      if (seq !== i) return null;
      seq++;
      covered = next;
      entry.covered += turn;
      if (paid) entry.gross += turn;
    }
    groups.set(entry.model, entry);
    issued = next;
  }
  const settled = paid ? covered : 0n;
  if ((paid && seq === 0) || groups.size !== rows.length || channel.issued_stroops !== String(issued) ||
      channel.unvouchered_stroops !== String(issued - covered) || channel.voucher_seq !== String(seq) ||
      channel.voucher_stroops !== String(covered) || channel.gross_settled_stroops !== String(settled) ||
      channel.uncollected_stroops !== String(final ? issued - settled : 0n)) return null;
  const seen = new Set<string>();
  for (const raw of rows) {
    const row = readRecord(raw, "service");
    const entry = publicId(row.service_id) ? groups.get(row.service_id) : undefined;
    if (!entry || seen.has(entry.model) || row.receipt_count !== entry.count || row.issued_nusd !== String(entry.billed) ||
        row.issued_stroops !== String(entry.issued) || row.voucher_stroops !== String(entry.covered) ||
        row.gross_settled_stroops !== String(entry.gross) ||
        row.uncollected_stroops !== String(final ? entry.issued - entry.gross : 0n)) return null;
    seen.add(entry.model);
  }
  return [...groups.values()];
}
