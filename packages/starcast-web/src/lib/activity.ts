/** One record per attempted request. No request bodies, response text, files, keys or spending authorizations. */
import { canonicalJson } from "./bytes.js";
import { ACTIVITY_PREFIX } from "./chat_history.js";
import { type PricingNusd, type Usage, readPricing, readUsage } from "./metering.js";
import { type SignedReceipt, readReceipt, readRequestId, receiptHashHex, verifyReceipt } from "./protocol.js";
import type { KeyValueStorage } from "./storage.js";
import type { SettleResult } from "./session.js";
import { Store } from "./store.js";
import { readBoolean, readHex, readInteger, readOneOf, readRecord, readString } from "./validate.js";

export const CLIENTS = ["web", "desktop", "codex", "claude-code", "cursor", "openai", "anthropic", "curl"] as const;
export type Client = typeof CLIENTS[number];
const STAGES = ["submitted", "receiving", "interrupted", "refused", "disputed", "checked", "authorized", "imported", "free"] as const;
type Stage = typeof STAGES[number];
interface Transition { stage: Stage; at: number }
const PREFIX = ACTIVITY_PREFIX + "request.";
const PREFERENCE = ACTIVITY_PREFIX + "keep-proof";
const ALERTS = ACTIVITY_PREFIX + "local-alerts";
const REVIEWED = ACTIVITY_PREFIX + "reviewed.";
const LIMIT = 750;
const digits = (v: unknown) => {
  if (typeof v !== "string" || !/^(0|[1-9][0-9]{0,38})$/.test(v)) throw new Error("Invalid amount");
  return v;
};

export interface Bill {
  usage: Usage;
  pricing: PricingNusd;
  turnNusd: string;
  cumulativeStroops: string;
  seq: string;
  receiptHash: string;
}

export interface Attempt {
  requestId: string;
  threadId?: string;
  messageId?: string;
  startedAt: number;
  client: Client;
  source: "chat" | "tool" | "relay";
  sellerPk?: string;
  channelId?: string;
  serviceId: string;
  processors: string;
  tier?: string;
  encrypted: boolean;
  maxStroops?: string;
  lockedStroops?: string;
  stage: Stage;
  timeline?: Transition[];
  /** A local record of the profile test at import. Does not claim current compatibility. */
  testedProfile?: string;
  reviewed?: Stage;
  partial: boolean;
  responseChecked: boolean;
  bill?: Bill;
  receipt?: SignedReceipt;
}

type Start = Pick<Attempt, "requestId" | "serviceId" | "processors" | "encrypted" | "startedAt" |
  "tier" | "sellerPk" | "channelId" | "maxStroops" | "lockedStroops" | "threadId" | "messageId">;
export type BillingUpdate =
  | ({ stage: "submitted" } & Start)
  | { stage: "receiving" | "interrupted" | "refused" | "disputed" | "authorized" | "free"; requestId: string }
  | { stage: "checked"; requestId: string; receipt: SignedReceipt; responseChecked: boolean };
export type BillingObserver = (update: BillingUpdate) => Promise<void>;

interface History extends KeyValueStorage {
  flush?(): Promise<void>;
  getSnapshot?(): { isSaved: boolean };
}

function readBill(v: unknown): Bill {
  const r = readRecord(v, "charge");
  return { usage: readUsage(r.usage), pricing: readPricing(r.pricing), turnNusd: digits(r.turnNusd),
    cumulativeStroops: digits(r.cumulativeStroops), seq: digits(r.seq), receiptHash: readHex(r.receiptHash, "hash", 32) };
}

/** A missing or damaged optional timeline cannot hide an otherwise readable bill. */
function timeline(raw: unknown, status: unknown): Transition[] | undefined {
  if (!Array.isArray(raw) || !raw.length || raw.length > 16) return;
  try {
    const rows = raw.map(value => {
      const r = readRecord(value, "transition");
      return { stage: readOneOf(r.stage, "transition", STAGES), at: readInteger(r.at, "timestamp", 0, 8_640_000_000_000_000) };
    });
    return rows.at(-1)?.stage === status && !rows.some((v, i) => i && v.at < rows[i - 1]!.at) ? rows : undefined;
  } catch { return; }
}

function readAttempt(v: unknown): Attempt {
  const r = readRecord(v, "attempt");
  return {
    requestId: readRequestId(r.requestId), serviceId: readString(r.serviceId, "model", 256),
    startedAt: readInteger(r.startedAt, "time", 0, 8_640_000_000_000_000),
    client: readOneOf(r.client, "client", CLIENTS), source: readOneOf(r.source, "source", ["chat", "tool", "relay"]),
    processors: readString(r.processors, "processors", 256), encrypted: readBoolean(r.encrypted, "encryption"),
    stage: readOneOf(r.stage, "status", STAGES), partial: readBoolean(r.partial, "partial"),
    timeline: timeline(r.timeline, r.stage),
    ...(r.testedProfile === undefined ? {} : { testedProfile: readHex(r.testedProfile, "tested profile", 16) }),
    responseChecked: readBoolean(r.responseChecked, "responseChecked"),
    ...(r.tier === undefined ? {} : { tier: readString(r.tier, "service tier", 1024) }),
    ...(r.threadId === undefined ? {} : { threadId: readString(r.threadId, "chat", 64) }),
    ...(r.messageId === undefined ? {} : { messageId: readString(r.messageId, "message", 64) }),
    ...(r.sellerPk === undefined ? {} : { sellerPk: readHex(r.sellerPk, "seller", 32) }),
    ...(r.channelId === undefined ? {} : { channelId: readHex(r.channelId, "channel", 32) }),
    ...(r.maxStroops === undefined ? {} : { maxStroops: digits(r.maxStroops) }),
    ...(r.lockedStroops === undefined ? {} : { lockedStroops: digits(r.lockedStroops) }),
    ...(r.bill ? { bill: readBill(r.bill) } : {}), ...(r.receipt ? { receipt: readReceipt(r.receipt) } : {}),
  };
}

async function summary(receipt: SignedReceipt): Promise<Bill> {
  return { usage: receipt.usage, pricing: receipt.pricing_nusd, turnNusd: receipt.turn_nusd,
    cumulativeStroops: receipt.cumulative_amount_stroops, seq: receipt.seq, receiptHash: await receiptHashHex(receipt) };
}

export async function hasMatchingSignature(entry: Attempt): Promise<boolean> {
  const r = entry.receipt;
  return !!(r && entry.bill && r.channel_id === entry.channelId && r.service_id === entry.serviceId &&
    r.seller_ed25519_pk === entry.sellerPk && r.request_id === entry.requestId &&
    canonicalJson(await summary(r)) === canonicalJson(entry.bill) && await verifyReceipt(r));
}

type VerifiedImport = { client: Client; processors: string; tier?: string; receipt: SignedReceipt };

interface ActivityState {
  entries: Attempt[];
  keepProof: boolean;
  alerts: boolean;
  settlementIssues: ReadonlyMap<string, string>;
  saved: boolean;
  unreadable: number;
}

export class ActivityJournal extends Store<ActivityState> {
  readonly #storage: History;
  readonly #client: "web" | "desktop";

  constructor(storage: History, client: "web" | "desktop" = "web") {
    super({ entries: [], keepProof: false, alerts: false, settlementIssues: new Map(), saved: true, unreadable: 0 });
    this.#storage = storage;
    this.#client = client;
  }

  reload(key: string | null = null): void {
    if (key && !key.startsWith(ACTIVITY_PREFIX)) return;
    let unreadable = 0;
    try {
      const entries = this.#storage.keys(PREFIX).flatMap(name => {
        try {
          const entry = readAttempt(JSON.parse(this.#storage.getItem(name) ?? "null"));
          if (PREFIX + entry.requestId !== name) throw new Error("Mismatched entry");
          if (this.#storage.getItem(REVIEWED + entry.requestId) === entry.stage) entry.reviewed = entry.stage;
          return [entry];
        } catch {
          unreadable++;
          return [];
        }
      }).sort((a,b) => b.startedAt - a.startedAt);
      const alerts = this.#storage.getItem(ALERTS) === "yes";
      this.set({ entries, unreadable, alerts, keepProof: this.#storage.getItem(PREFERENCE) === "yes",
        ...(!alerts ? { settlementIssues: new Map() } : {}) });
    } catch { this.set({ saved: false }); }
  }

  async enableAlerts(alerts: boolean) {
    this.set({ alerts, ...(!alerts ? { settlementIssues: new Map() } : {}) });
    await this.#save(() => this.#storage.setItem(ALERTS, alerts ? "yes" : "no"));
  }

  /** A later bill must be visible even if the interruption was dismissed. */
  async review(requestId: string, stage: Stage) {
    const entry = this.state.entries.find(e => e.requestId === requestId);
    if (!entry || entry.stage !== stage || entry.reviewed === stage) return;
    this.set({ entries: this.state.entries.map(e => e === entry ? { ...e, reviewed: stage } : e) });
    // Never overwrite a receipt just written by another tab while dismissing an older warning.
    await this.#save(() => this.#storage.setItem(REVIEWED + requestId, stage));
  }

  /** Failures are session-local. Never store RPC error messages or addresses in notifications. */
  settled(buyer: string, results: readonly SettleResult[]) {
    if (!this.state.alerts) return;
    const issues = new Map(this.state.settlementIssues);
    for (const result of results) {
      if (result.status === "failed" || result.status === "needs_request_close") issues.set(result.channelId, buyer);
      else issues.delete(result.channelId);
    }
    this.set({ settlementIssues: issues });
  }

  resolved(channel: string) {
    if (!this.state.settlementIssues.has(channel)) return;
    const issues = new Map(this.state.settlementIssues);
    issues.delete(channel);
    this.set({ settlementIssues: issues });
  }

  /** Only future receipts are affected. Turning it off removes proofs already kept. */
  async keepProof(keep: boolean): Promise<void> {
    this.set({ keepProof: keep });
    await this.#save(() => {
      this.#storage.setItem(PREFERENCE, keep ? "yes" : "no");
      if (!keep) {
        const entries = this.state.entries.map(entry => {
          if (!entry.receipt) return entry;
          const { receipt: _receipt, ...rest } = entry;
          this.#storage.setItem(PREFIX + entry.requestId, JSON.stringify(rest));
          return rest;
        });
        this.set({ entries });
      }
    });
  }

  async clear(): Promise<void> {
    await this.#save(() => {
      for (const key of this.#storage.keys(PREFIX)) this.#storage.removeItem(key);
      for (const key of this.#storage.keys(REVIEWED)) this.#storage.removeItem(key);
      this.set({ entries: [], unreadable: 0, settlementIssues: new Map() });
    });
  }

  /** A failure to save evidence must never trigger a second purchase. */
  async #save(write: () => void) {
    try {
      write();
      await this.#storage.flush?.();
      this.set({ saved: this.#storage.getSnapshot?.().isSaved ?? true });
    } catch { this.set({ saved: false }); }
  }

  #remove(requestId: string) {
    this.#storage.removeItem(PREFIX + requestId);
    this.#storage.removeItem(REVIEWED + requestId);
  }

  async #put(entry: Attempt) {
    const previous = entry.timeline?.at(-1);
    if (entry.stage === "submitted" && !previous) entry = { ...entry, timeline: [{ stage: entry.stage, at: entry.startedAt }] };
    else if (previous && previous.stage !== entry.stage) {
      const next = { stage: entry.stage, at: Math.max(previous.at, Date.now()) };
      entry = { ...entry, timeline: [...entry.timeline!, next].slice(-16) };
    }
    const entries = [entry, ...this.state.entries.filter(e => e.requestId !== entry.requestId)]
      .sort((a,b) => b.startedAt - a.startedAt);
    const removed = entries.splice(LIMIT);
    this.set({ entries });
    await this.#save(() => {
      this.#storage.setItem(PREFIX + entry.requestId, JSON.stringify(entry));
      for (const old of removed) this.#remove(old.requestId);
    });
  }

  /** Called by the buyer before rendering a receipt, including when it arrives during another turn. */
  readonly observe: BillingObserver = async change => {
    const current = this.state.entries.find(e => e.requestId === change.requestId);
    if (change.stage === "submitted") {
      if (!current) await this.#put({ ...change, client: this.#client, source: change.channelId ? "chat" : "relay",
        responseChecked: false, partial: false });
      return;
    }
    if (!current) return;
    if (change.stage === "checked") {
      const bill = await summary(change.receipt);
      // An erase, dispute or duplicate may have completed while the receipt hash was being calculated.
      const latest = this.state.entries.find(e => e.requestId === change.requestId);
      if (!latest || latest.stage === "disputed" || latest.bill && latest.bill.receiptHash !== bill.receiptHash) return;
      if (latest.serviceId !== change.receipt.service_id || latest.sellerPk !== change.receipt.seller_ed25519_pk ||
          latest.channelId !== change.receipt.channel_id || latest.requestId !== change.receipt.request_id) return;
      await this.#put({ ...latest, bill, stage: latest.stage === "authorized" ? "authorized" : "checked",
        partial: latest.partial || !change.responseChecked || ["cancelled", "error"].includes(change.receipt.finish_reason),
        responseChecked: latest.responseChecked || change.responseChecked,
        ...(this.state.keepProof ? { receipt: change.receipt } : {}) });
      return;
    }
    if (change.stage === "authorized" && !current.bill) return;
    if (current.bill && change.stage !== "authorized" && change.stage !== "disputed") return;
    if (current.stage === "disputed" || change.stage === current.stage) return;
    if (change.stage === "receiving" && current.stage !== "submitted") return;
    await this.#put({ ...current, stage: change.stage, partial: change.stage === "interrupted" || current.partial });
  };

  /** Check the whole selection-matched batch against previous imports before publishing any row. */
  async importProofs(matches: readonly VerifiedImport[], completed = new Map<string, string>()): Promise<number> {
    const bills = await Promise.all(matches.map(({ receipt }) => summary(receipt)));
    const known = new Map(this.state.entries.map(e => [e.requestId, e]));
    const positions = new Set(this.state.entries.flatMap(e => e.channelId && e.bill ? [e.channelId + "/" + e.bill.seq] : []));
    const additions: Attempt[] = [];
    const updated: Attempt[] = [];
    for (const [i, { client, processors, receipt, tier }] of matches.entries()) {
      const bill = bills[i]!;
      const prior = known.get(receipt.request_id);
      const profile = completed.get(receipt.request_id);
      const testedProfile = profile && receipt.request_id.startsWith(`sct_${profile}_${client}_`) ? profile : undefined;
      if (prior) {
        if (!prior.bill || canonicalJson(prior.bill) !== canonicalJson(bill)) throw new Error("Conflicting bills for one request");
        if (prior.source === "tool" && prior.client === client && testedProfile && !prior.testedProfile) {
          const withTest = { ...prior, testedProfile };
          known.set(prior.requestId, withTest);
          updated.push(withTest);
        }
        continue;
      }
      const position = receipt.channel_id + "/" + receipt.seq;
      if (positions.has(position)) throw new Error("Conflicting bills for one channel sequence");
      const entry: Attempt = { requestId: receipt.request_id, serviceId: receipt.service_id, startedAt: receipt.issued_at_unix * 1000,
        client, source: "tool", processors, tier, testedProfile, encrypted: true, sellerPk: receipt.seller_ed25519_pk,
        channelId: receipt.channel_id, stage: "imported", partial: false, responseChecked: false, bill,
        ...(this.state.keepProof ? { receipt } : {}) };
      additions.push(entry);
      positions.add(position);
      known.set(entry.requestId, entry);
    }
    if (!additions.length && !updated.length) return 0;
    const entries = [...known.values()].sort((a, b) => b.startedAt - a.startedAt);
    const removed = entries.splice(LIMIT);
    const kept = new Set(entries);
    this.set({ entries });
    await this.#save(() => {
      for (const row of removed) this.#remove(row.requestId);
      for (const row of [...additions, ...updated]) if (kept.has(row)) this.#storage.setItem(PREFIX + row.requestId, JSON.stringify(row));
    });
    return additions.filter(row => kept.has(row)).length;
  }
}

/** Allowlist on purpose. The default export excludes keys, device/chat IDs, seller addresses and cryptographic material. */
export function exportActivity(entries: readonly Attempt[]) {
  return JSON.stringify({ schema: "starcast-activity-v1", network: "stellar-testnet", requests: entries.map(entry => ({
    date: new Date(entry.startedAt).toISOString(), source: entry.source, client: entry.client,
    service: entry.serviceId, status: entry.stage, partial: entry.partial, checked_response: entry.responseChecked,
    encrypted_to_seller: entry.encrypted, turn_nusd: entry.bill?.turnNusd, usage: entry.bill && readUsage(entry.bill.usage),
  })) }, null, 2);
}

/** The only free-form column is a model ID. Omit arbitrary text and spreadsheet formula prefixes. */
export function exportActivityCsv(entries: readonly Attempt[]) {
  const header = "date_utc,source,client,service,status,partial,checked_response,encrypted_to_seller,turn_nusd,input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,reasoning_tokens";
  return [header, ...entries.map(entry => {
    const usage = entry.bill?.usage;
    const service = /^[a-z0-9][a-z0-9@+._:/-]{0,255}$/i.test(entry.serviceId) ? entry.serviceId : "";
    return [new Date(entry.startedAt).toISOString(), entry.source, entry.client, service, entry.stage, entry.partial,
      entry.responseChecked, entry.encrypted, entry.bill?.turnNusd, usage?.input_tokens, usage?.cache_read_tokens,
      usage?.cache_write_tokens, usage?.output_tokens, usage?.reasoning_tokens].join(",");
  })].join("\r\n") + "\r\n";
}

/** No provider-controlled text, absolute timestamps, message IDs, hashes, account data or signatures. */
export function supportBundle(entry: Attempt) {
  return JSON.stringify({
    schema: "starcast-request-support-v1", network: "stellar-testnet", protocol: "v2.1",
    source: entry.source, client: entry.client, utc_day: new Date(entry.startedAt).toISOString().slice(0, 10),
    encrypted_to_seller: entry.encrypted, status: entry.stage, partial: entry.partial,
    checked_response: entry.responseChecked, signed_bill_saved: !!entry.receipt,
    bill_nusd: entry.bill?.turnNusd, ceiling_stroops: entry.maxStroops,
    events: entry.timeline?.map(row => ({ status: row.stage, seconds: Math.floor((row.at - entry.startedAt) / 1000) })),
  }, null, 2);
}
