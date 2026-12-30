/** Versioned public handoff to the locally installed CLI. Selection files have no signing authority. */
import type { ActivityJournal } from "./activity.js";
import { bytesToHex, canonicalJson, randomBytes } from "./bytes.js";
import { ACTIVITY_PREFIX } from "./chat_history.js";
import type { DirectoryOffering } from "./directory.js";
import { MAX_E2EE_REQUEST_BYTES } from "./e2ee.js";
import { type BuyerProtocol, type OfferingSpec, readOffering } from "./manifest.js";
import { type Requirements, type TokenPlan, exclusion, planUsage, processorLabel, processorPath, rateCeilings, restrictions, serviceTier } from "./market.js";
import { maxBillableInputTokens, nanodollarsToStroopsCeil, totalInputTokens, totalOutputTokens, turnNanodollars } from "./metering.js";
import { type SignedReceipt, readReceipt, verifyReceipt } from "./protocol.js";
import type { KeyValueStorage } from "./storage.js";
import { Store } from "./store.js";
import { readArray, readDecimal, readHex, readInteger, readOneOf, readRecord, readString } from "./validate.js";

export const TOOLS = {
  codex: { name: "Codex", protocol: "openai-responses", tools: true },
  "claude-code": { name: "Claude Code", protocol: "anthropic-messages", tools: true },
  cursor: { name: "Cursor", protocol: "openai-chat", tools: true },
  openai: { name: "OpenAI SDK", protocol: "openai-chat", tools: false },
  anthropic: { name: "Anthropic SDK", protocol: "anthropic-messages", tools: false },
  curl: { name: "cURL", protocol: "openai-chat", tools: false },
} as const;
export type Tool = keyof typeof TOOLS;
export const TOOL_IDS = Object.keys(TOOLS) as Tool[];
export const PORT = 8787;
export function loopbackOrigin(port: number): string {
  return `http://127.0.0.1:${readInteger(port, "port", 1, 65_535)}`;
}

/** One in-memory preference for Developers and the command palette. Never add it to a profile or link. */
class DeveloperPort extends Store<{ input: string; port: number | null }> {
  change(value: string) {
    const input = /^[0-9]{0,6}$/.test(value) ? value : "";
    const port = /^[1-9][0-9]{0,4}$/.test(input) && Number(input) <= 65_535 ? Number(input) : null;
    this.set({ input, port });
  }
}
export const developerPort = new DeveloperPort({ input: String(PORT), port: PORT });
export const ENDPOINTS: Record<BuyerProtocol, string> = {
  "openai-chat": "/v1/chat/completions", "openai-responses": "/v1/responses", "anthropic-messages": "/v1/messages",
};
const DAY = 86_400;
const MAX_AMOUNT = (1n << 127n) - 1n;
const PREFIX = ACTIVITY_PREFIX + "selection.";
const MAX_SAVED = 32;

export interface Selection {
  schema: "starcast-selection-v1";
  network: "stellar-testnet";
  policy_version: 1;
  selection_id: string;
  service_id: string;
  protocol: BuyerProtocol;
  required: { tools: boolean; reasoning: boolean; encrypted: true; verified_tee: false };
  workload: TokenPlan;
  max_output_tokens: number;
  max_input_nusd_per_token: number;
  max_output_nusd_per_token: number;
  max_turn_stroops: string;
  daily_budget_stroops: string;
  expires_at_unix: number;
  sellers: { seller_id: string; endpoint_mode: "tunnel" | "direct"; endpoint_url: string | null;
    processors: string[]; offering: OfferingSpec }[];
}

export function requirementsFor(client: Tool, requirements: Requirements): Requirements {
  return { ...requirements, encrypted: true, tools: TOOLS[client].tools || !!requirements.tools,
    required_protocol: TOOLS[client].protocol };
}

export interface SelectionInput {
  client: Tool;
  requirements: Requirements;
  sellers: DirectoryOffering[];
  plan: TokenPlan;
  outputLimit: number;
  cap: bigint;
  daily: bigint;
}

/** Mirror the strict CLI's price and context checks. The workload is in tokens.
 * At dispatch the CLI instead bounds input from the complete encoded request. */
export function selectionLimits(sellers: readonly DirectoryOffering[], plan: TokenPlan, output: number, cap: bigint) {
  let planned = 0n, bytes = MAX_E2EE_REQUEST_BYTES;
  for (const { offering } of sellers) {
    const maximum = (input: number) => {
      const rates = rateCeilings(offering.pricing_nusd, input);
      return nanodollarsToStroopsCeil(BigInt(input) * BigInt(rates.input) + BigInt(output) * BigInt(rates.output));
    };
    const price = maximum(plan.total_input);
    if (planned < price) planned = price;
    // Ceilings can jump at a long-context boundary. Find the last affordable
    // byte without using floating-point prices or assuming the short tier.
    let lo = 0, hi = Math.min(bytes, offering.context_length - output - maxBillableInputTokens(0));
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (maximum(maxBillableInputTokens(mid)) <= cap) lo = mid;
      else hi = mid - 1;
    }
    bytes = lo;
  }
  return { planned, bytes };
}

export function selectionFor(input: SelectionInput, now = Date.now()): Selection {
  const { sellers, plan, outputLimit, client, cap, daily } = input;
  const first = sellers[0];
  if (!first || sellers.length > 64 || new Set(sellers.map(item => item.sellerPk)).size !== sellers.length) {
    throw new Error("Choose 1 to 64 different sellers");
  }
  planUsage(plan);
  readInteger(outputLimit, "Output limit", plan.output, 10_000_000);
  if (cap <= 0n || cap > daily || daily > MAX_AMOUNT) throw new Error("Set the daily budget at or above the per-request limit.");
  const rules = requirementsFor(client, { ...input.requirements, service_id: first.offering.service_id });
  let maxInput = 0, maxOutput = 0;
  let readers: string | undefined;
  const accepted = sellers.map(item => {
    const [reason] = restrictions(item, rules, now, { ...plan, output: outputLimit });
    if (reason) throw new Error(exclusion[reason]);
    const { manifest, offering } = item;
    if (manifest.seller_ed25519_pk !== item.sellerPk || !manifest.settlement_chains.includes("stellar-testnet") ||
        !manifest.encryption_x25519_pk || !manifest.offerings.some(o => canonicalJson(o) === canonicalJson(offering))) {
      throw new Error("This offer’s signature is no longer valid on Stellar Testnet.");
    }
    const rates = rateCeilings(offering.pricing_nusd);
    maxInput = Math.max(maxInput, rates.input);
    maxOutput = Math.max(maxOutput, rates.output);
    const processors = processorPath(offering);
    if (readers && readers !== canonicalJson(processors)) throw new Error("Backup sellers must list the same provider details.");
    readers = canonicalJson(processors);
    return { seller_id: item.sellerPk, endpoint_mode: manifest.endpoint_mode, endpoint_url: manifest.endpoint_url, processors, offering };
  });
  const { planned, bytes } = selectionLimits(sellers, plan, outputLimit, cap);
  if (cap < planned) throw new Error("This request could exceed your limit. Use fewer tokens or raise the per-request limit.");
  if (!bytes) throw new Error("No room for input tokens. Lower the output limit or choose a larger context or budget.");
  return {
    schema: "starcast-selection-v1", network: "stellar-testnet", policy_version: 1,
    selection_id: bytesToHex(randomBytes(16)), service_id: first.offering.service_id,
    protocol: TOOLS[client].protocol, required: { tools: !!rules.tools, reasoning: !!rules.reasoning, encrypted: true, verified_tee: false },
    workload: { total_input: plan.total_input, cached_included: plan.cached_included, cache_write: plan.cache_write, output: plan.output },
    max_output_tokens: outputLimit, max_input_nusd_per_token: maxInput, max_output_nusd_per_token: maxOutput,
    max_turn_stroops: cap.toString(), daily_budget_stroops: daily.toString(),
    expires_at_unix: Math.floor(now / 1000) + DAY, sellers: accepted,
  };
}

/** Bound only the public data needed to match a signed test. No imported file can register a selection. */
export function rememberSelection(storage: KeyValueStorage, client: Tool, selection: Selection) {
  const name = PREFIX + selection.selection_id;
  const keys = storage.keys(PREFIX).filter(k => k !== name);
  while (keys.length >= MAX_SAVED) storage.removeItem(keys.shift()!);
  storage.setItem(name, JSON.stringify({ client, selection }));
}

interface MatchedProof {
  client: Tool;
  selectionId: string;
  processors: string;
  tier: string;
  receipt: SignedReceipt;
  needsTool: boolean;
}

export async function checkTestProof(storage: KeyValueStorage, raw: unknown, now = Date.now()): Promise<MatchedProof[]> {
  const envelope = readRecord(raw, "export");
  if (envelope.schema !== "starcast-cli-receipts-v1" || envelope.network !== "stellar-testnet") {
    throw new Error("Choose a Testnet receipt file created with starcast activity export --proof.");
  }
  if (Array.isArray(envelope.receipts) && envelope.receipts.length > 1_000) {
    throw new Error("Choose up to 1,000 receipts. The test result’s inspect command exports a narrower time range.");
  }
  const receipts = readArray(envelope.receipts, "receipts", 1_000);
  const matches = new Map<string, MatchedProof>();
  const channels = new Map<string, string>();
  const pastWindow = new Set<string>();
  for (const value of receipts) {
    const entry = readRecord(value, "proof");
    if (!entry.selection_id) continue;
    const selectionId = readHex(entry.selection_id, "selection_id", 16);
    const stored = storage.getItem(PREFIX + selectionId);
    if (!stored) continue; // A CLI export can contain runs for other machines and other workspaces.
    const binding = readRecord(JSON.parse(stored), "local selection");
    const selection = readRecord(binding.selection, "selection");
    const rules = readRecord(selection.required, "required");
    const client = readOneOf(entry.client, "client", TOOL_IDS);
    const receipt = readReceipt(entry.receipt);
    const id = receipt.request_id;
    if (!id.startsWith("sct_")) continue;
    const prefix = `sct_${selectionId}_${client}_`;
    const expires = readInteger(selection.expires_at_unix, "expiry", 0, 8_640_000_000_000);
    if (selection.schema !== "starcast-selection-v1" || selection.policy_version !== 1 || selection.network !== envelope.network ||
        selection.selection_id !== selectionId || binding.client !== client || TOOLS[client].protocol !== entry.protocol ||
        rules.encrypted !== true || rules.verified_tee !== false || (TOOLS[client].tools && rules.tools !== true) ||
        entry.protocol !== selection.protocol || !id.startsWith(prefix) || !/^[0-9a-f]{14}$/.test(id.slice(prefix.length)) ||
        receipt.service_id !== readString(selection.service_id, "model", 128) ||
        receipt.issued_at_unix < expires - DAY - 60 || receipt.issued_at_unix > expires ||
        receipt.issued_at_unix > now / 1000 + 60) {
      throw new Error("The test’s client, model or date doesn’t match this profile.");
    }
    const sellers = readArray(selection.sellers, "sellers", 64).map(v => readRecord(v, "seller"));
    const seller = sellers.find(s => s.seller_id === receipt.seller_ed25519_pk);
    if (!seller || !await verifyReceipt(receipt)) throw new Error("Couldn’t verify the seller’s signature.");
    if (TOOLS[client].tools && seller !== sellers[0]) {
      throw new Error("Only the primary seller can confirm this coding client test.");
    }
    const offer = readOffering(seller.offering);
    const usage = receipt.usage;
    const cost = BigInt(receipt.turn_nusd);
    const cumulative = BigInt(receipt.cumulative_nusd);
    const rates = rateCeilings(receipt.pricing_nusd);
    const output = totalOutputTokens(usage);
    if (offer.service_id !== receipt.service_id || !offer.protocols.includes(TOOLS[client].protocol) ||
        (rules.tools === true && offer.supports_tools !== true) || (rules.reasoning === true && !offer.supports_reasoning) ||
        canonicalJson(processorPath(offer)) !== canonicalJson(seller.processors) ||
        !["stop", "length", "tool_calls"].includes(receipt.finish_reason) || BigInt(receipt.seq) < 1n ||
        output < 1 || output > readInteger(selection.max_output_tokens, "max_output_tokens", 1) ||
        totalInputTokens(usage) + output > offer.context_length || output > offer.max_output_tokens ||
        canonicalJson(receipt.pricing_nusd) !== canonicalJson(offer.pricing_nusd) ||
        rates.input > readInteger(selection.max_input_nusd_per_token, "input price") ||
        rates.output > readInteger(selection.max_output_nusd_per_token, "output price") ||
        cost !== turnNanodollars(usage, offer.pricing_nusd) || cumulative < cost || (receipt.seq === "1" && cumulative !== cost) ||
        nanodollarsToStroopsCeil(cumulative) !== BigInt(receipt.cumulative_amount_stroops) ||
        nanodollarsToStroopsCeil(cost) > readDecimal(selection.max_turn_stroops, "turn cap", MAX_AMOUNT) ||
        nanodollarsToStroopsCeil(cost) > readDecimal(selection.daily_budget_stroops, "daily budget", MAX_AMOUNT)) {
      throw new Error("A bill doesn’t match your profile or its token counts.");
    }
    const position = receipt.channel_id + "/" + receipt.seq;
    if ((matches.has(id) && matches.get(id)!.receipt.sig !== receipt.sig) ||
        (channels.has(position) && channels.get(position) !== id)) throw new Error("Two bills have the same request ID or channel sequence number.");
    channels.set(position, id);
    matches.set(id, { client, selectionId, processors: processorLabel(offer), tier: serviceTier(offer, true), receipt, needsTool: rules.tools === true });
    if (now / 1000 > expires + 7 * DAY) pastWindow.add(id);
  }
  if (!matches.size) throw new Error("No signed test matches a recent profile on this device.");
  // Older CLI exports may include a previous profile. Validate every matched bill before
  // omitting out-of-window history so it cannot conceal an altered receipt or conflicting sequence.
  for (const id of pastWindow) matches.delete(id);
  if (!matches.size) throw new Error("It’s been more than seven days since this profile expired. You can no longer import its receipts.");
  return [...matches.values()];
}

export function completedTests(matches: readonly MatchedProof[]) {
  return matches.filter(({ receipt, selectionId, client, needsTool }) => {
    if (receipt.finish_reason !== "stop" && receipt.finish_reason !== "length") return false;
    if (!needsTool) return true;
    return matches.some(previous => previous.selectionId === selectionId && previous.client === client &&
      previous.receipt.channel_id === receipt.channel_id && previous.receipt.seller_ed25519_pk === receipt.seller_ed25519_pk &&
      previous.receipt.finish_reason === "tool_calls" && BigInt(previous.receipt.seq) + 1n === BigInt(receipt.seq) &&
      BigInt(previous.receipt.cumulative_nusd) + BigInt(receipt.turn_nusd) === BigInt(receipt.cumulative_nusd));
  });
}

export async function importTests(storage: KeyValueStorage, journal: ActivityJournal, file: File, now = Date.now()) {
  if (file.size > 2_000_000) throw new Error("Choose a receipt file up to 2 MB. Use the test result’s inspect command to export fewer receipts.");
  let value: unknown;
  try { value = JSON.parse(await file.text()); } catch { throw new Error("Choose a valid JSON receipt file."); }
  const verified = await checkTestProof(storage, value, now);
  const completed = completedTests(verified);
  const added = await journal.importProofs(verified, new Map(completed.map(match => [match.receipt.request_id, match.selectionId])));
  return { added, total: verified.length, completed };
}
