/** One fixed priced diagnostic. For coding clients a second turn returns an inert tool result.
 * A reply can supply a bounded call ID only. No executable code or model-selected tool runs. */
import { type Flags } from "./v2_cli.js";
import { parseAnthropicRequest, parseChatRequest, parseResponsesRequest } from "./v2_codecs.js";
import { effectiveWallet, previewLock, requestedPort, reviewCatalog, scopedRuntime, selectedClient } from "./v2_diagnose.js";
import { BudgetJournal, testPrefix } from "./v2_journal.js";
import { ENDPOINTS, type Selection, checkClient, effectiveProfile, evaluate, quote } from "./v2_market.js";
import { MarketError, MarketStore, randomHex, readPrivateFile } from "./v2_market_store.js";
import { type CanonicalInferRequest, type SignedReceipt } from "./v2_protocol.js";
import { type Runtime, localBase, localProof } from "./v2_runtime.js";
import { type Principal } from "./v2_workspace.js";
import { type JsonRecord, readArray, readRecord, readString } from "./v2_wire.js";

const CHECK = "starcast_check";
const TEST_MESSAGE = "Reply with the word ready.";
const TOOL_MESSAGE = "Call starcast_check once with no arguments, then reply with the result.";
const SCHEMA = { type: "object", properties: {}, additionalProperties: false };
const FUNCTION = { name: CHECK, parameters: SCHEMA };
const MAX_CALL_ID = 64;

export function sampleRequest(profile: Selection, callId?: string): JsonRecord {
  const tools = profile.required.tools;
  const model = profile.service_id;
  const maximum = Math.min(profile.max_output_tokens, 64);
  const first = { role: "user", content: tools ? TOOL_MESSAGE : TEST_MESSAGE };
  switch (profile.protocol) {
    case "openai-chat":
      return {
        model, max_tokens: maximum, messages: [first, ...(callId ? [
          { role: "assistant", content: null, tool_calls: [
            { id: callId, type: "function", function: { name: CHECK, arguments: "{}" } },
          ] },
          { role: "tool", tool_call_id: callId, content: "ready" },
        ] : [])],
        ...(tools ? {
          tools: [{ type: "function", function: FUNCTION }],
          tool_choice: callId ? "none" : { type: "function", function: { name: CHECK } },
        } : {}),
      };
    case "openai-responses":
      return {
        model, max_output_tokens: maximum, store: false, input: [first, ...(callId ? [
          { type: "function_call", call_id: callId, name: CHECK, arguments: "{}" },
          { type: "function_call_output", call_id: callId, output: "ready" },
        ] : [])],
        ...(tools ? {
          tools: [{ type: "function", ...FUNCTION }],
          tool_choice: callId ? "none" : { type: "function", name: CHECK },
        } : {}),
      };
    case "anthropic-messages":
      return {
        model, max_tokens: maximum, messages: [first, ...(callId ? [
          { role: "assistant", content: [{ type: "tool_use", id: callId, name: CHECK, input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: "ready" }] },
        ] : [])],
        ...(tools ? {
          tools: [{ name: CHECK, input_schema: SCHEMA }],
          tool_choice: callId ? { type: "none" } : { type: "tool", name: CHECK },
        } : {}),
      };
  }
}

function parseTool(reply: unknown, profile: Selection): string {
  const row = readRecord(reply, "reply");
  let id: unknown, name: unknown, input: unknown;
  if (profile.protocol === "openai-chat") {
    const choice = readRecord(readArray(row.choices, "choices", 1)[0], "choice");
    const message = readRecord(choice.message, "message");
    const call = readRecord(readArray(message.tool_calls, "tool_calls", 1)[0], "tool_call");
    const fn = readRecord(call.function, "function");
    id = call.id; name = fn.name; input = JSON.parse(readString(fn.arguments, "arguments"));
  } else if (profile.protocol === "openai-responses") {
    const calls = readArray(row.output, "output", 32).map((b) => readRecord(b, "block"))
      .filter((b) => b.type === "function_call");
    if (calls.length !== 1) throw new Error();
    id = calls[0].call_id; name = calls[0].name; input = JSON.parse(readString(calls[0].arguments, "arguments"));
  } else {
    const calls = readArray(row.content, "content", 32).map((b) => readRecord(b, "block"))
      .filter((b) => b.type === "tool_use");
    if (calls.length !== 1) throw new Error();
    id = calls[0].id; name = calls[0].name; input = calls[0].input;
  }
  if (name !== CHECK || typeof id !== "string" || id.length > MAX_CALL_ID || !/^[a-zA-Z0-9._:-]+$/.test(id) ||
      Object.keys(readRecord(input, "input")).length !== 0) throw new Error();
  return id;
}

function hasText(reply: unknown, profile: Selection, exact = false): boolean {
  const valid = (text: unknown) => typeof text === "string" &&
    (exact ? /^ready[.!]?$/i.test(text.trim()) : Boolean(text.trim()));
  const row = readRecord(reply, "reply");
  if (row.model !== profile.service_id || !row.usage) return false;
  if (profile.protocol === "openai-chat") {
    const choice = readRecord(readArray(row.choices, "choices", 1)[0], "choice");
    const message = readRecord(choice.message, "message");
    return !message.tool_calls && valid(message.content);
  }
  const content = profile.protocol === "anthropic-messages" ? row.content
    : readArray(row.output, "output", 32).map((b) => readRecord(b, "output block"))
      .filter((b) => b.type === "message").flatMap((b) => readArray(b.content, "content", 32));
  const chunks = readArray(content, "content", 32).flatMap((b) => {
    const item = readRecord(b, "content");
    return ["text", "output_text"].includes(String(item.type)) && typeof item.text === "string" ? [item.text] : [];
  });
  return valid(chunks.join(""));
}

function canonical(principal: Principal, body: JsonRecord): CanonicalInferRequest {
  const { profile, client } = principal.tool;
  const parse = profile.protocol === "openai-chat" ? parseChatRequest :
    profile.protocol === "openai-responses" ? parseResponsesRequest : parseAnthropicRequest;
  const request = parse(body);
  return {
    request_id: testPrefix(profile, client) + "0".repeat(14),
    service_id: profile.service_id, ...request.prompt, max_output_tokens: request.maxOutputTokens!,
  };
}

export async function samplePreview(
  flags: Flags, listener: Runtime & { profile: Selection }, journal: BudgetJournal, principal: Principal,
) {
  const { profile } = listener;
  if (listener.evidence !== "encrypted") {
    throw new MarketError("proof_disabled", "Test verification needs signed evidence. Review --evidence encrypted first.");
  }
  const buyer = effectiveWallet(flags, listener);
  const [account, approved, catalog] = await Promise.all([
    buyer.getBuyerAccount(), buyer.isModuleApproved(), reviewCatalog(listener, principal.tool.client),
  ]);
  if (!account || !approved || account.buyerPkHex !== buyer.signerPkHex) {
    throw new MarketError("funding_required", "Check the Testnet deposit, signer and approval with diagnose.");
  }
  const bodies = [sampleRequest(profile)];
  if (profile.required.tools) bodies.push(sampleRequest(profile, "x".repeat(MAX_CALL_ID)));
  // Rechecked on approval. Each actual turn still has to pass atomic admission.
  if (journal.remainingCalls(principal.tool) < bodies.length) {
    throw new MarketError("rate_limited", principal.tool.rpm < bodies.length
      ? "This two-turn test needs a key allowing at least two requests per minute."
      : "Too few requests remain this minute for the full test. Wait a minute and preview again.", 429);
  }
  const requests = bodies.map((body) => canonical(principal, body));
  const candidates = catalog.rows.filter(r => !r.excluded.length).sort((a, b) =>
    a.expected < b.expected ? -1 : a.expected > b.expected ? 1 : a.candidate.seller_id.localeCompare(b.candidate.seller_id));
  const limits = journal.balances(principal.tool);
  for (const { candidate } of candidates) {
    const rows = requests.map((r) => evaluate(candidate, effectiveProfile(profile, listener), r));
    if (rows.some((r) => r.excluded.length)) continue;
    const maximum = rows.reduce((sum, r) => sum + r.maximum, 0n);
    if (Object.values(limits).some((scope) => scope.remaining < maximum)) {
      throw new MarketError("daily_budget", "The full test exceeds a remaining UTC allowance.");
    }
    const lock = previewLock(buyer, account, candidate.seller_id, maximum, listener);
    if (!lock.sufficient) throw new MarketError("funding_required", "The available deposit cannot cover this test.");
    const terms = profile.sellers.find((s) => s.seller_id === candidate.seller_id)!;
    const estimate = requests.reduce((sum, r) => sum + quote({
      total_input: Math.ceil(Buffer.byteLength(JSON.stringify(r)) / 4), output: Math.min(16, r.max_output_tokens),
      cached_included: 0, cache_write: 0,
    }, terms.offering.pricing_nusd).expected, 0n);
    return {
      schema: "starcast-test-preview-v1", network: profile.network, selection_id: profile.selection_id,
      client: principal.tool.client, seller_id: terms.seller_id, processors: terms.processors,
      buyer: buyer.address.slice(0, 6) + "…" + buyer.address.slice(-5),
      endpoint: localBase(listener) + ENDPOINTS[profile.protocol], estimated_nusd: estimate.toString(),
      estimate_assumptions: "Four request bytes per input token, up to 16 expected output tokens, cold cache.",
      maximum_stroops: maximum.toString(), channel: lock, requests: bodies,
      continuation: profile.required.tools ? "The second request uses the returned tool ID (up to 64 characters)." : null,
    };
  }
  throw new MarketError("no_coverage", "No approved seller can complete the entire test. Run diagnose.");
}

export async function paidSample(
  flags: Flags, approve: boolean, keyFile: string, comparison?: { probeKey: string; verifier: string },
) {
  const listener = await scopedRuntime(requestedPort(flags));
  const client = selectedClient(flags);
  const { profile } = listener;
  checkClient(profile, client);
  const db = new MarketStore();
  try {
    const journal = new BudgetJournal(db, profile);
    const secret = readPrivateFile(keyFile);
    const principal = journal.workspace.authenticate(secret, profile);
    const { tool } = principal;
    if (comparison && (listener.probeKey !== comparison.probeKey || principal.verifier !== comparison.verifier)) {
      throw new MarketError("comparison_blocked", "The reviewed listener or tool key changed.");
    }
    if (tool.client !== client) throw new MarketError("client_mismatch", "Use a key issued for this client.");
    const preview = await samplePreview(flags, listener, journal, principal);
    const digest = db.digest(comparison ? "trial" : "sample", JSON.stringify([listener.probeKey, principal.verifier, preview]));
    if (!approve) {
      db.transaction(() => db.run("INSERT OR REPLACE INTO previews VALUES (?,?,?)", tool.id, digest, Date.now() + 300_000));
      return { ...preview, sent: false as const, next: "Review the quote. Repeat with --approve within five minutes to spend test USDC." };
    }
    const consumed = db.transaction(() => db.run(
      "DELETE FROM previews WHERE tool=? AND digest=? AND expires>?", tool.id, digest, Date.now()));
    if (consumed !== 1) throw new MarketError("preview_required", "Run without --approve to review the current test and limits.");
    const ids: string[] = [];
    const send = async (body: JsonRecord) => {
      const encoded = JSON.stringify(body);
      const idempotency = randomHex();
      const total = preview.channel.estimated_total_stroops;
      const used = ids.length
        ? db.one<{ increment: string }>("SELECT increment FROM attempts WHERE id=?", ids[0])!.increment : "0";
      const increment = (BigInt(preview.channel.estimated_increment_stroops) - BigInt(used)).toString();
      const proof = localProof(listener.probeKey, "test", JSON.stringify([
        tool.id, preview.seller_id, idempotency, increment, total, body,
      ]));
      const response = await fetch(preview.endpoint, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(180_000), body: encoded,
        headers: {
          "content-type": "application/json", authorization: "Bearer " + secret, "idempotency-key": idempotency,
          "x-starcast-seller": preview.seller_id,
          "x-starcast-test": [increment, total, proof].join("."),
        },
      });
      const id = response.headers.get("x-starcast-request");
      if (!response.ok || !id || response.headers.get("x-starcast-e2ee") !== "1" ||
          response.headers.get("x-starcast-seller") !== preview.seller_id) {
        await response.body?.cancel();
        throw new Error();
      }
      ids.push(id);
      return response.json();
    };
    let receipts: SignedReceipt[];
    try {
      let reply = await send(sampleRequest(profile));
      if (profile.required.tools) reply = await send(sampleRequest(profile, parseTool(reply, profile)));
      if (!hasText(reply, profile, Boolean(comparison))) throw new Error();
      receipts = db.transaction(() => {
        const checked = ids.map((id) => journal.verifyTest(principal, id));
        const [first, second] = checked;
        if (first.seller_ed25519_pk !== preview.seller_id ||
            !["stop", "length"].includes(checked.at(-1)!.finish_reason) ||
            (profile.required.tools && (!second || first.finish_reason !== "tool_calls" ||
             first.channel_id !== second.channel_id || first.seller_ed25519_pk !== second.seller_ed25519_pk ||
             BigInt(first.seq) + 1n !== BigInt(second.seq) ||
             BigInt(first.cumulative_nusd) + BigInt(second.turn_nusd) !== BigInt(second.cumulative_nusd)))) throw new Error();
        return checked;
      });
    } catch {
      throw new MarketError("test_incomplete", "Test incomplete. Inspect Activity for checked charges and unresolved holds before retrying.");
    }
    const timings = receipts.map((r) => db.one<{ started: number; first_delta: number | null; finished: number }>(
      "SELECT started,first_delta,finished FROM attempts WHERE id=?", r.request_id)!);
    return {
      schema: "starcast-test-result-v1", sent: true as const, client, endpoint: preview.endpoint, protocol: profile.protocol,
      verification: "checked_local_receipt", external_client_certified: false,
      model: profile.service_id, seller_id: preview.seller_id, policy_version: profile.policy_version,
      turns: receipts.map((r, i) => {
        const timing = timings[i];
        return {
          request_id: r.request_id, turn_nusd: r.turn_nusd, seq: r.seq,
          time_to_first_token_ms: timing.first_delta === null ? null : timing.first_delta - timing.started,
          duration_ms: timing.finished - timing.started,
        };
      }),
      inspect: `starcast activity export --proof --selection-id ${profile.selection_id} --client ${client}` +
        ` --from-ms ${timings[0].started} --until-ms ${timings.at(-1)!.started + 1}`,
    };
  } finally { db.close(); }
}
