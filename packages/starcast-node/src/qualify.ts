/** Self-operated compatibility checks. The backend does real work, the payment ledger is in memory. */
import { randomBytes } from "node:crypto";
import {
  BuyerChannel, type CanonicalInferRequest, Ed25519Signer, InMemoryLedger, type OfferingSpec,
  SellerConnection, type WireDomain, generateX25519KeyPair, totalInputTokens, totalOutputTokens,
} from "@starcast/protocol";
import { ChannelBook, DEFAULT_SELLER_POLICY } from "./channel_book.js";
import type { StarcastNodeOptions } from "./node.js";
import type { SellerPlugin } from "./plugin.js";
import { SellerHandler } from "./seller_handler.js";
import { MemoryChannelStore } from "./store.js";

const short = "Reply with the word ORBIT.";
const repository = "In this repository, src/rate.ts exports function fee(n) { return n * 2; }. What does fee(14) return? Reply with the number.";
const tool = "Use record_order once. A customer wants 4 of item A7 without express shipping.";
const call = {
  name: "record_order",
  parameters: {
    type: "object", properties: { sku: { type: "string" }, quantity: { type: "integer" }, express: { type: "boolean" } },
    required: ["sku", "quantity", "express"], additionalProperties: false,
  },
};

const request = (offer: OfferingSpec, question: string): CanonicalInferRequest => ({
  service_id: offer.service_id, request_id: randomBytes(12).toString("hex"),
  messages: [{ role: "user", content: [{ type: "text", text: question }] }],
  max_output_tokens: Math.min(128, offer.max_output_tokens),
});

export interface Qualification {
  service_id: string;
  checked_at: string;
  source: "local_test";
  encrypted: boolean;
  streaming: boolean;
  meter: boolean;
  repository: boolean;
  repeated: boolean;
  cancelled: boolean;
  tools: "passed" | "failed" | "not_requested";
  passed: boolean;
  simulated_stroops: string;
  measured_requests: number;
  output_tokens_per_second: number | null;
}

/** Always uses disposable local identities. Neither a wallet nor the real settlement adapter is touched. */
export async function qualifyLocal(plugin: SellerPlugin, offer: OfferingSpec, domain: WireDomain): Promise<Qualification> {
  if (plugin.privateRoute || plugin.budget) throw new Error("A paid route cannot use local diagnostics");
  const seller = Ed25519Signer.random();
  const buyer = Ed25519Signer.random();
  const ledger = new InMemoryLedger({ domain });
  const limit = 1_000_000_000_000n;
  ledger.deposit(buyer.stellarAddress, buyer.publicKeyHex, limit);
  const book = new ChannelBook({
    signer: seller, settlement: ledger.adapterFor(seller.stellarAddress), store: new MemoryChannelStore(),
    policy: DEFAULT_SELLER_POLICY, now: Date.now, log: () => {},
  });
  const e2ee = generateX25519KeyPair();
  const handler = new SellerHandler({
    book, domain, sellerEd25519PkHex: seller.publicKeyHex, e2ee,
    offerings: () => new Map([[offer.service_id, { offering: offer, plugin }]]),
    keepAliveMs: 10_000, cancelDrainTimeoutMs: 250, now: Date.now, log: () => {},
  });
  const connection = new SellerConnection(handler);
  const channel = new BuyerChannel({
    signer: buyer, buyer: buyer.stellarAddress, domain, reserveNonce: 0n, maxAmountStroops: limit,
    sessionTtlLedgers: 5_000, deadlineLedger: ledger.sequence + 60,
    seller: { address: seller.stellarAddress, ed25519PkHex: seller.publicKeyHex, encryptionX25519PkHex: e2ee.publicKeyHex },
  });
  const results: Qualification = {
    service_id: offer.service_id, checked_at: new Date().toISOString(), source: "local_test",
    encrypted: false, streaming: false, meter: false, repository: false, repeated: false, cancelled: false,
    tools: offer.supports_tools === true ? "failed" : "not_requested", passed: false,
    measured_requests: 0, output_tokens_per_second: null, simulated_stroops: "0",
  };
  let duration = 0, output = 0;
  const trial = async (turn: CanonicalInferRequest) => {
    const signal = AbortSignal.timeout(45_000);
    const start = performance.now();
    let text = "", name = "", args = "", id = "";
    let metered = false, complete = false;
    for await (const event of await channel.infer(connection, turn, offer.pricing_nusd, signal)) {
      if (event.type === "error") throw new Error("Backend failed");
      if (event.type === "delta") {
        if ("text" in event) text += event.text;
        if ("tool_call" in event) {
          if (event.tool_call.index !== 0) throw new Error("Unexpected parallel tool calls");
          name += event.tool_call.name ?? "";
          args += event.tool_call.arguments;
          id += event.tool_call.id ?? "";
        }
        metered = false;
      }
      if (event.type === "usage") metered = totalInputTokens(event) > 0 && totalOutputTokens(event) > 0 &&
        totalOutputTokens(event) <= turn.max_output_tokens;
      if (event.type === "done") complete = metered && (event.finish_reason === "stop" || event.finish_reason === "tool_calls");
      if (event.type === "receipt") {
        if (!complete || !(text.trim() || name)) throw new Error("Missing final measured usage");
        duration += performance.now() - start;
        output += totalOutputTokens(event.receipt.usage);
        results.measured_requests++;
        results.simulated_stroops = event.receipt.cumulative_amount_stroops;
      }
    }
    if (!complete || !channel.voucher) throw new Error("Incomplete encrypted response");
    return { text: text.trim(), name, args, id };
  };
  try {
    const first = await trial(request(offer, short));
    results.encrypted = true;
    results.streaming = /\bORBIT\b/i.test(first.text);
    results.meter = true;
    results.repository = /\b28\b/.test((await trial(request(offer, repository))).text);
    results.repeated = /\bORBIT\b/i.test((await trial(request(offer, short))).text);
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(45_000)]);
    const interrupt = request(offer, "Count in words from one to fifty.");
    try {
      for await (const event of plugin.infer(interrupt, signal, { source: "local_test" })) {
        if (event.type === "delta") {
          stop.abort();
          break;
        }
      }
    } catch (error) {
      if (!stop.signal.aborted || !(error instanceof Error) || error.name !== "AbortError") throw error;
    }
    results.cancelled = stop.signal.aborted;
    results.passed = results.streaming && results.repository && results.repeated && results.cancelled;
    if (offer.supports_tools === true) {
      const firstTurn = { ...request(offer, tool), tools: [call], tool_choice: { name: call.name } };
      const reply = await trial(firstTurn);
      const value = JSON.parse(reply.args);
      if (reply.name === call.name && reply.id && value?.quantity === 4 && value.sku === "A7" &&
          value.express === false && Object.keys(value).length === 3) {
        const next = request(offer, "Reply with only the returned order code.");
        next.messages.unshift(...firstTurn.messages,
          { role: "assistant", content: [{ type: "tool_call", id: reply.id, name: reply.name, arguments: reply.args }] },
          { role: "tool", content: [{ type: "tool_result", tool_call_id: reply.id, content: "ORD-314" }] });
        if (/\bORD-314\b/.test((await trial(next)).text)) results.tools = "passed";
      }
    }
  } catch {
    // A failed optional tool round trip withholds tools only. Never print arbitrary model output.
  } finally {
    await handler.drain(0);
  }
  results.output_tokens_per_second = duration > 0 ? Math.round(output * 10_000 / duration) / 10 : null;
  return results;
}

/** Freeze qualification for the process lifetime. A returning plugin cannot add an untested model. */
export async function qualifyGenerated(options: StarcastNodeOptions): Promise<Qualification[]> {
  const results: Qualification[] = [];
  for (const plugin of options.plugins) {
    const passed = new Map<string, Qualification>();
    if ((await plugin.health()).ok) {
      for (const offer of await plugin.offerings()) {
        const report = await qualifyLocal(plugin, offer, options.settlement.domain);
        results.push(report);
        if (report.passed) passed.set(offer.service_id, report);
      }
    }
    const original = plugin.offerings.bind(plugin);
    plugin.offerings = async () => (await original()).flatMap((offer) => {
      const result = passed.get(offer.service_id);
      return result ? [{ ...offer, supports_tools: offer.supports_tools === true && result.tools === "passed" }] : [];
    });
  }
  return results;
}
