/**
 * The secret shopper: buys small replies like any other buyer, through the same channels and with
 * the same headers, and checks what comes back. Its prompts vary, so a seller cannot know them.
 */

import { randomBytes } from "node:crypto";
import {
  BuyerChannel,
  type CanonicalInferRequest,
  type Ed25519Signer,
  type OfferingSpec,
  type ProbeFailure,
  ReceiptError,
  type SellerConnection,
  SellerResponseError,
  type SettlementAdapter,
  type SignedOfferingManifest,
  type StreamEvent,
  type ToolSpec,
  type Usage,
  nanodollarsToStroopsCeil,
  turnCeilingNanodollars,
} from "@starcast/protocol";
import { type ProbeResult, UNREACHABLE } from "./quality.js";
import { TunnelError } from "./tunnel_broker.js";

/** A prompt whose answer at temperature 0 is known from a trusted copy of the model. */
export interface ReferenceProbe {
  prompt: string;
  expected: string;
  /** Share of words that must match, 0 to 1. */
  min_similarity: number;
}

export interface ShopperOptions {
  /** Funded buyer accounts. Several make the shopper harder to recognise. */
  identities: Ed25519Signer[];
  ledger: Pick<SettlementAdapter, "domain" | "getLedger" | "getBuyer">;
  /** By `service_id`. Models without an entry only get the generated prompts. */
  references?: Record<string, ReferenceProbe[]>;
  maxTtftMs?: number;
  minTokensPerSec?: number;
  timeoutMs?: number;
  /** Most one channel may lock. Dearer offerings are not probed. */
  maxReserveStroops?: bigint;
  now?: () => number;
}

/** The shopper itself cannot buy, for example because its deposit ran out. Says nothing about a seller. */
export class ShopperError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShopperError";
  }
}

const MIN_RESERVE_STROOPS = 200_000n;
const OPEN_WINDOW_LEDGERS = 60;
const SESSION_TTL_LEDGERS = 17_280;
const MAX_OUTPUT_TOKENS = 2_048;
const PROMPT_BYTES = 4_096;
/** Turns that a new channel can pay for in the worst case. */
const TURNS_PER_CHANNEL = 4n;
/** A token can be empty text or part of a character, but not hundreds of them. */
const UNSEEN_TOKEN_ALLOWANCE = 64;

const pick = <T>(items: readonly T[]): T => items[Math.floor(Math.random() * items.length)]!;
const between = (min: number, max: number) => min + Math.floor(Math.random() * (max - min + 1));
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const words = (text: string) => text.trim().split(/\s+/);

const NOUNS = ["river", "lantern", "engine", "orchard", "compass", "marble", "harbor", "violin", "glacier", "walnut"];

/** Prompts with one right answer that also run long enough to measure speed. */
const GENERATED_PROMPTS: (() => ReferenceProbe)[] = [
  () => {
    const start = between(100, 5_000);
    const numbers = Array.from({ length: 40 }, (_, i) => start + i);
    return {
      prompt: `Write the whole numbers from ${start} to ${start + 39} in order, with one space between them. Write nothing else.`,
      expected: numbers.join(" "),
      min_similarity: 0.95,
    };
  },
  () => {
    const start = between(200, 5_000);
    const numbers = Array.from({ length: 40 }, (_, i) => start - i);
    return {
      prompt: `Count down from ${start} to ${start - 39}, with one space between the numbers. Reply with the numbers only.`,
      expected: numbers.join(" "),
      min_similarity: 0.95,
    };
  },
  () => {
    const sentence = `The ${pick(NOUNS)} near the ${pick(NOUNS)} is number ${between(10, 999)}.`;
    return {
      prompt: `Repeat this sentence exactly 8 times, one per line, and write nothing else:\n${sentence}`,
      expected: Array.from({ length: 8 }, () => sentence).join("\n"),
      min_similarity: 0.95,
    };
  },
];

/** Share of words that are the same and in the same place. */
export function similarity(expected: string, actual: string): number {
  const want = words(expected);
  const got = words(actual);
  const same = want.filter((word, i) => word === got[i]).length;
  return same / Math.max(want.length, got.length);
}

const ORDER_TOOL: ToolSpec = {
  name: "record_order",
  description: "Records one customer order.",
  parameters: {
    type: "object",
    properties: {
      sku: { type: "string", description: "Item code" },
      quantity: { type: "integer" },
      express: { type: "boolean", description: "Whether express shipping was asked for" },
    },
    required: ["sku", "quantity", "express"],
    additionalProperties: false,
  },
};

interface Reply {
  text: string;
  toolCalls: { name: string; arguments: string }[];
  ttftMs: number;
  tokensPerSec: number;
}

/** The seller answered, but wrongly. */
class ProbeFailed extends Error {
  constructor(
    readonly failure: ProbeFailure,
    detail = "",
  ) {
    super(detail);
  }
}

export class SecretShopper {
  /** By seller. Reused until the seller closes it or its reserve runs out. */
  readonly #channels = new Map<string, BuyerChannel>();
  readonly #limits: { maxTtftMs: number; minTokensPerSec: number; timeoutMs: number; maxReserve: bigint };

  constructor(private readonly options: ShopperOptions) {
    if (options.identities.length === 0) throw new Error("The shopper needs at least one identity");
    this.#limits = {
      maxTtftMs: options.maxTtftMs ?? 20_000,
      minTokensPerSec: options.minTokensPerSec ?? 5,
      timeoutMs: options.timeoutMs ?? 120_000,
      maxReserve: options.maxReserveStroops ?? 10_000_000n,
    };
  }

  /** Throws `ShopperError` if the probe could not be made. */
  async probe(
    connection: SellerConnection,
    manifest: SignedOfferingManifest,
    offering: OfferingSpec,
  ): Promise<ProbeResult | "busy"> {
    const run = (request: Omit<CanonicalInferRequest, "request_id" | "service_id" | "max_output_tokens">) =>
      this.#buy(connection, manifest, offering, request);
    let score = 0;
    let ttftMs: number | null = null;
    let tokensPerSec: number | null = null;
    try {
      // First, because opening the channel must not count towards the time to the first token.
      const toolsOk = offering.supports_tools === false || (await this.#checkToolCall(run));

      const references = this.options.references?.[offering.service_id] ?? [];
      const prompts = [pick(GENERATED_PROMPTS)(), ...(references.length > 0 ? [pick(references)] : [])];
      for (const { prompt, expected, min_similarity } of prompts) {
        const reply = await run({
          messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
          temperature: 0,
          seed: 42,
        });
        if (similarity(expected, reply.text) < min_similarity) throw new ProbeFailed("wrong_answer");
        ttftMs ??= Math.round(reply.ttftMs);
        tokensPerSec ??= Math.round(reply.tokensPerSec * 10) / 10;
      }

      const fast = ttftMs! <= this.#limits.maxTtftMs && tokensPerSec! >= this.#limits.minTokensPerSec;
      score = 0.5 + (toolsOk ? 0.3 : 0) + (fast ? 0.2 : 0);
      if (!toolsOk) throw new ProbeFailed("bad_tool_call");
      if (!fast) throw new ProbeFailed("too_slow");
      return { score: 1, failure: null, ttftMs, tokensPerSec };
    } catch (err) {
      if (err instanceof ShopperError) throw err;
      if (err instanceof ProbeFailed) {
        return { score, failure: err.failure, ttftMs, tokensPerSec, detail: err.message };
      }
      if (err instanceof ReceiptError) {
        // Its running totals can no longer be trusted.
        this.#channels.delete(manifest.seller_ed25519_pk);
        return { score: 0, failure: "bad_receipt", ttftMs, tokensPerSec, detail: err.message };
      }
      if (err instanceof SellerResponseError && err.status === 429) return "busy";
      if (err instanceof TunnelError && err.code === "too_many_streams") return "busy";
      return { ...UNREACHABLE, detail: errorText(err) };
    }
  }

  async #checkToolCall(
    run: (request: Pick<CanonicalInferRequest, "messages" | "tools" | "tool_choice" | "temperature" | "seed">) => Promise<Reply>,
  ): Promise<boolean> {
    const order = {
      sku: `${pick(["AX", "BR", "KT", "ZM"])}-${between(1_000, 9_999)}`,
      quantity: between(2, 60),
      express: Math.random() < 0.5,
    };
    const prompt = `A customer wants ${order.quantity} of item ${order.sku} ${order.express ? "with" : "without"} express shipping. Record the order.`;
    const reply = await run({
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      tools: [ORDER_TOOL],
      tool_choice: { name: ORDER_TOOL.name },
      temperature: 0,
      seed: 42,
    });
    const [call, ...extra] = reply.toolCalls;
    if (!call || extra.length > 0 || call.name !== ORDER_TOOL.name) return false;
    try {
      const args = JSON.parse(call.arguments) as Record<string, unknown>;
      return (
        Object.keys(args).length === 3 &&
        args.sku === order.sku &&
        args.quantity === order.quantity &&
        args.express === order.express
      );
    } catch {
      return false;
    }
  }

  async #buy(
    connection: SellerConnection,
    manifest: SignedOfferingManifest,
    offering: OfferingSpec,
    request: Omit<CanonicalInferRequest, "request_id" | "service_id" | "max_output_tokens">,
  ): Promise<Reply> {
    const full = (): CanonicalInferRequest => ({
      ...request,
      request_id: randomBytes(12).toString("hex"),
      service_id: offering.service_id,
      max_output_tokens: Math.min(MAX_OUTPUT_TOKENS, offering.max_output_tokens),
    });
    const signal = AbortSignal.timeout(this.#limits.timeoutMs);
    const sellerId = manifest.seller_ed25519_pk;
    const known = this.#channels.get(sellerId);
    if (known) {
      try {
        return await collect(await known.infer(connection, full(), offering.pricing_nusd, signal));
      } catch (err) {
        const spent = ["channel_closed", "reserve_required", "top_up_required"];
        if (!(err instanceof SellerResponseError) || !spent.includes(err.code)) throw err;
        this.#channels.delete(sellerId);
      }
    }
    const channel = await this.#openChannel(manifest, offering);
    const events = await channel.infer(connection, full(), offering.pricing_nusd, signal);
    this.#channels.set(sellerId, channel);
    return collect(events);
  }

  async #openChannel(manifest: SignedOfferingManifest, offering: OfferingSpec): Promise<BuyerChannel> {
    const turn = turnCeilingNanodollars(PROMPT_BYTES, MAX_OUTPUT_TOKENS, offering.pricing_nusd);
    const wanted = nanodollarsToStroopsCeil(turn * TURNS_PER_CHANNEL);
    const reserve = wanted > MIN_RESERVE_STROOPS ? wanted : MIN_RESERVE_STROOPS;
    if (reserve > this.#limits.maxReserve) {
      throw new ShopperError(`${offering.service_id} costs more to probe than the shopper may spend`);
    }
    const signer = pick(this.options.identities);
    const buyer = signer.stellarAddress;
    const { ledger } = this.options;
    let currentLedger: number;
    let account: Awaited<ReturnType<typeof ledger.getBuyer>>;
    try {
      [currentLedger, account] = await Promise.all([ledger.getLedger(), ledger.getBuyer(buyer)]);
    } catch (err) {
      throw new ShopperError(`The ledger did not answer: ${errorText(err)}`);
    }
    // Checked here, so that a seller who claims the deposit is empty cannot get out of a probe.
    if (!account || account.availableStroops < reserve) {
      throw new ShopperError(`Shopper ${buyer} needs a deposit of at least ${reserve} stroops`);
    }
    return new BuyerChannel({
      signer,
      buyer,
      seller: { address: manifest.seller_address, ed25519PkHex: manifest.seller_ed25519_pk },
      domain: ledger.domain,
      maxAmountStroops: reserve,
      deadlineLedger: currentLedger + OPEN_WINDOW_LEDGERS,
      sessionTtlLedgers: SESSION_TTL_LEDGERS,
      reserveNonce: account.reserveNonceFloor,
      ...(this.options.now ? { now: this.options.now } : {}),
    });
  }
}

async function collect(events: AsyncIterable<StreamEvent>): Promise<Reply> {
  const startedAt = performance.now();
  let firstAt = 0;
  let lastAt = 0;
  let usage: Usage | null = null;
  let sentChars = 0;
  let text = "";
  const toolCalls: Reply["toolCalls"] = [];

  for await (const event of events) {
    if (event.type === "delta") {
      lastAt = performance.now();
      firstAt ||= lastAt;
      if ("text" in event) {
        text += event.text;
        sentChars += event.text.length;
      } else if ("tool_call" in event) {
        const { index, name, arguments: args = "" } = event.tool_call;
        const call = (toolCalls[index] ??= { name: "", arguments: "" });
        if (name) call.name = name;
        call.arguments += args;
        sentChars += args.length + (name?.length ?? 0);
      }
    } else if (event.type === "receipt") {
      usage = event.receipt.usage;
    } else if (event.type === "error") {
      throw new ProbeFailed("unreachable", event.error.message);
    }
  }
  if (!usage || firstAt === 0) throw new ProbeFailed("unreachable", "The reply was empty or cut off");
  // Reasoning may be hidden, so only the visible part can be held against the text.
  if (usage.output_tokens > sentChars + UNSEEN_TOKEN_ALLOWANCE) {
    throw new ProbeFailed("bad_receipt", `Billed ${usage.output_tokens} tokens for ${sentChars} characters`);
  }

  const ttftMs = firstAt - startedAt;
  // A server that sends the reply in one piece has no gap to measure, so its whole time counts.
  const streamedMs = lastAt - firstAt;
  const generationMs = streamedMs > 50 ? streamedMs : lastAt - startedAt;
  const tokens = usage.output_tokens + usage.reasoning_tokens;
  return {
    text,
    toolCalls: toolCalls.filter(Boolean),
    ttftMs,
    tokensPerSec: (tokens * 1_000) / Math.max(generationMs, 1),
  };
}
