/** A seller-only projection. No prompts, keys, signatures or buyer addresses are exported. */
import { createHash } from "node:crypto";
import {
  type JsonRecord, nanodollarsToStroopsCeil, readArray, readRecord,
} from "@starcast/protocol";
import type { StarcastNodeOptions } from "./node.js";
import type { ChannelState } from "./store.js";

interface Evidence {
  /** Trusted local export from the configured channels index. */
  ledger?: unknown;
  /** Trusted local export from the directory operator, after the test. */
  probes?: unknown;
  /** Invoices and unknown provider holds from this operator's loopback-only shim. */
  shim?: unknown;
}

const stroops = (value: unknown) => typeof value === "string" && /^\d{1,39}$/.test(value) ? BigInt(value) : null;
const requestRef = (value: string | null) => value ? createHash("sha256").update(value).digest("hex") : null;

/** Rounding happens on the channel. A turn's share is the increase in its rounded total.
 * Keep the protocol fee and net payout on the channel, where they were actually paid. */
function attribution(state: ChannelState) {
  const { issued = [], lastSeq, voucher, final } = state;
  if (BigInt(issued.length) !== lastSeq || (voucher && (voucher.seq < 1n || voucher.seq > lastSeq))) return null;
  const turns: string[] = [];
  const services = new Map<string, { count: number; nusd: bigint; issued: bigint; covered: bigint }>();
  let nusd = 0n, total = 0n;
  for (const row of issued) {
    const seq = BigInt(turns.length + 1);
    const amount = stroops(row.turn_nusd);
    if (row.seq !== String(seq) || amount === null || !row.service_id) return null;
    nusd += amount;
    const next = nanodollarsToStroopsCeil(nusd);
    const increment = next - total;
    if (voucher?.seq === seq && next !== voucher.cumulativeAmountStroops) return null;
    turns.push(String(increment));
    const service = services.get(row.service_id) ?? { count: 0, nusd: 0n, issued: 0n, covered: 0n };
    service.count++;
    service.nusd += amount;
    service.issued += increment;
    if (voucher && seq <= voucher.seq) service.covered += increment;
    services.set(row.service_id, service);
    total = next;
  }
  if (nusd !== state.cumulativeNusd || (final && final.gross_stroops !==
      String(final.status === "settled" ? voucher?.cumulativeAmountStroops : 0n))) return null;
  return { turns, services: [...services].map(([service_id, row]) => {
    const gross = final?.status === "settled" ? row.covered : 0n;
    return {
      service_id, receipt_count: row.count, issued_nusd: String(row.nusd), issued_stroops: String(row.issued),
      voucher_stroops: String(row.covered), gross_settled_stroops: String(gross),
      uncollected_stroops: String(final ? row.issued - gross : 0n),
    };
  }) };
}

function breakdown(state: ChannelState, rows: JsonRecord[]) {
  const missing = { protocol_fee_stroops: null, seller_payout_stroops: null, treasury_deferred: null };
  const { final, voucher } = state;
  if (!final) return missing;
  if (final.status !== "settled") return { ...missing, protocol_fee_stroops: "0", seller_payout_stroops: "0" };
  if (!voucher || rows.length !== 1) return missing;
  const row = rows[0]!;
  if (row.history_complete !== true || row.stale !== false || row.reconciliation !== "matched" ||
      (row.buyer !== undefined && row.buyer !== state.buyer) ||
      (row.status !== undefined && row.status !== "settled") ||
      (row.reserved_stroops !== undefined && row.reserved_stroops !== String(state.reservedStroops)) ||
      (row.released_stroops !== undefined && row.released_stroops !==
        String(state.reservedStroops - voucher.cumulativeAmountStroops))) return missing;
  const history = readArray(row.events, "events", 100_000).map((e) => readRecord(e, "event"));
  if (history.some((e) => e.type === "channel_cancelled" || e.type === "channel_timeout_refunded")) return missing;
  const events = history.filter((e) => e.type === "channel_settled");
  const event = events[0];
  if (!event || typeof event.event_id !== "string" || !event.event_id ||
      typeof event.tx_hash !== "string" || !/^[0-9a-f]{64}$/.test(event.tx_hash) ||
      events.some((e) => JSON.stringify(e) !== JSON.stringify(event)) ||
      (final.tx_hash !== null && final.tx_hash !== event.tx_hash) || event.seq !== String(voucher.seq) ||
      event.spent_stroops !== final.gross_stroops || event.spent_stroops !== String(voucher.cumulativeAmountStroops) ||
      voucher.receiptHashHex !== event.receipt_hash ||
      voucher.usageHashHex !== event.usage_hash) return missing;
  const fee = stroops(event.protocol_fee_stroops);
  const paid = stroops(event.seller_payout_stroops);
  if (fee === null || paid === null || paid + fee !== voucher.cumulativeAmountStroops) return missing;
  return {
    protocol_fee_stroops: String(fee),
    seller_payout_stroops: String(paid),
    treasury_deferred: typeof event.treasury_deferred === "boolean" ? event.treasury_deferred : null,
  };
}

/** A fee estimate is never counted as a payout. Gross is the confirmed cumulative voucher, once. */
export async function sellerEarnings(options: StarcastNodeOptions, evidence: Evidence = {}) {
  const { settlement, signer, store } = options;
  if (!store) throw new Error("A channel store is required");
  const network = settlement.chain;
  const contract = settlement.domain.channelsContractId;
  const check = (value: unknown, probes: boolean) => {
    if (!value) return [];
    const record = readRecord(value, "evidence");
    if (record.network !== network || record.contract !== contract || (probes &&
        (record.version !== 1 || record.source !== "directory_probe"))) {
      throw new Error("Evidence is for another network, contract or source");
    }
    if (!probes && (record.history_complete !== true || record.stale !== false ||
        (record.role !== undefined && record.role !== "seller") ||
        (record.address !== undefined && record.address !== signer.stellarAddress))) return [];
    return readArray(record.channels, "channels", 100_000).map((row) => readRecord(row, "channel"))
      .filter((row) => probes ? row.seller_id === signer.publicKeyHex :
        row.seller === signer.stellarAddress && row.network === network && row.contract === contract);
  };
  const ledger = check(evidence.ledger, false);
  const probes = check(evidence.probes, true);
  const shim = evidence.shim ? shimExpenses(evidence.shim, probes) : undefined;
  const all = new Map<string, ChannelState>();
  for (const current of await store.load()) all.set(current.channelIdHex, current);
  for (const past of (await store.history?.()) ?? []) all.set(past.channelIdHex, past);
  let issued = 0n, receivable = 0n, pending = 0n, settled = 0n, uncollected = 0n, fees = 0n, payout = 0n;
  let unmatched = 0;
  const channels = [...all.values()].map((state) => {
    const { channelIdHex: id, final, voucher } = state;
    const split = breakdown(state, ledger.filter((row) => row.channel_id === id));
    const gross = BigInt(final?.gross_stroops ?? 0);
    const owed = voucher?.cumulativeAmountStroops ?? 0n;
    const billed = nanodollarsToStroopsCeil(state.cumulativeNusd);
    issued += billed;
    const awaitingConfirmation = !final && !!state.settlementAttempts;
    if (awaitingConfirmation) pending += owed;
    else if (!final) receivable += owed;
    settled += gross;
    const lost = final && gross < billed ? billed - gross : 0n;
    uncollected += lost;
    if (final && split.seller_payout_stroops === null) unmatched++;
    else if (final) {
      fees += BigInt(split.protocol_fee_stroops!);
      payout += BigInt(split.seller_payout_stroops!);
    }
    const allocation = attribution(state);
    const receipts = (state.issued ?? []).map(({ request_id, ...row }, index) => ({
      ...row, request_ref: requestRef(request_id), turn_stroops: allocation?.turns[index] ?? null,
      source: probes.some((probe) => probe.channel_id === id && probe.service_id === row.service_id)
        ? "directory_probe" : "unclassified",
      covered: !!voucher && /^[1-9]\d{0,19}$/.test(row.seq) && BigInt(row.seq) <= voucher.seq,
    }));
    return {
      channel_id: id, status: final?.status ?? (state.closing ? "settlement_pending" : "open"),
      expiry_ledger: state.expiryLedger, close_requested_ledger: state.closeRequestedLedger ?? null,
      last_ledger: state.lastLedger ?? null, settlement_attempts: state.settlementAttempts ?? 0,
      last_settlement_failure: state.lastSettlementFailure ?? null,
      reserved_stroops: String(state.reservedStroops), issued_stroops: String(billed),
      voucher_seq: String(voucher?.seq ?? 0n), voucher_stroops: String(owed),
      open_receivable_stroops: String(final || awaitingConfirmation ? 0n : owed),
      pending_settlement_stroops: String(awaitingConfirmation ? owed : 0n), gross_settled_stroops: String(gross),
      released_stroops: final ? String(state.reservedStroops - gross) : null,
      uncollected_stroops: String(lost), unvouchered_stroops: String(billed - owed),
      ...split, tx_hash: final?.tx_hash ?? null,
      attribution_complete: allocation !== null, services: allocation?.services ?? null, receipts,
      unbilled: (state.unbilled ?? []).map(({ request_id, ...row }) => ({ ...row, request_ref: requestRef(request_id) })),
      finalized_at: final?.at || null,
    };
  });
  const deadline = (row: typeof channels[number]) => row.finalized_at || row.status === "refunded"
    ? Number.MAX_SAFE_INTEGER : Math.min(row.expiry_ledger, row.close_requested_ledger ?? Infinity);
  channels.sort((a, b) => deadline(a) - deadline(b));
  const expenses = await Promise.all(options.plugins.filter((plugin) => plugin.budget).map(async (plugin) => {
    const budget = await plugin.budget!.status();
    const { model, provider } = plugin.privateRoute!;
    return {
      provider, model, ...budget,
      attempts: budget.attempts.map(({ request_id, ...row }) => ({
        ...row, request_ref: requestRef(request_id), source: row.channel_id && probes.some((probe) => probe.channel_id === row.channel_id &&
          probe.service_id === model) ? "directory_probe" : row.source,
      })),
    };
  }));
  return {
    version: 1, network, contract, seller: signer.stellarAddress, as_of: new Date().toISOString(),
    coverage: "local_channels", issued_stroops: String(issued),
    open_receivable_stroops: String(receivable), pending_settlement_stroops: String(pending), gross_settled_stroops: String(settled),
    verified_fee_stroops: String(fees), verified_payout_stroops: String(payout), unmatched_settlements: unmatched,
    uncollected_stroops: String(uncollected), pending_opens: (await store.loadOpenings()).length,
    channels, expenses, shim,
  };
}

function shimExpenses(value: unknown, probes: JsonRecord[]) {
  const source = readRecord(value, "shim");
  if (source.version !== 1 || source.source !== "phala") throw new Error("Unsupported shim report");
  const seen = new Set<string>();
  let held = 0n, charged = 0n;
  const attempts = readArray(source.attempts, "attempts", 100_000).map((v) => {
    const a = readRecord(v, "expense");
    const invoice = a.invoice ? readRecord(a.invoice, "invoice") : null;
    const result = a.result ? readRecord(a.result, "result") : null;
    const reserved = stroops(a.held_nusd);
    const cost = stroops(invoice?.nusd);
    if (typeof a.id !== "string" || !/^[0-9a-f-]{36}$/.test(a.id) || seen.has(a.id) ||
        reserved === null || !reserved || (invoice && cost === null) ||
        (a.channel_id !== null && (typeof a.channel_id !== "string" || !/^[a-f0-9]{64}$/.test(a.channel_id))) ||
        (result && !["completed", "failed", "late_error", "cancelled", "meter_failed", "refused"].includes(String(result.outcome)))) {
      throw new Error("Invalid shim expense");
    }
    seen.add(a.id);
    if (cost === null) held += reserved;
    else charged += cost;
    const probe = a.channel_id && probes.some((p) => p.channel_id === a.channel_id);
    return { attempt_id: a.id, channel_id: a.channel_id, outcome: result?.outcome ?? "unknown",
      source: probe ? "directory_probe" : a.source === "local_test" ? "local_test" : "unclassified",
      held_nusd: String(reserved), actual_nusd: cost === null ? null : String(cost) };
  });
  return { provider: "phala", held_nusd: String(held), charged_nusd: String(charged), attempts };
}
