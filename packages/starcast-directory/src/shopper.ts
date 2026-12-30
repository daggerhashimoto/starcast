/**
 * The secret shopper: buys small replies like any other buyer, through the same channels and with
 * the same headers, and checks what comes back. Its prompts vary, so a seller cannot know them.
 */

import { randomBytes } from "node:crypto";
import {
  BuyerChannel,
  type CanonicalInferRequest,
  type ChannelRecord,
  type Ed25519Signer,
  type OfferingSpec,
  type ProbeFailure,
  ReceiptError,
  type SellerConnection,
  SellerResponseError,
  type SettlementAdapter,
  type SettlementChain,
  SettlementError,
  type SignedOfferingManifest,
  type StreamEvent,
  type ToolSpec,
  type Usage,
  nanodollarsToStroopsCeil,
  readRecord,
  totalInputTokens,
  turnCeilingNanodollars,
} from "@starcast/protocol";
import { type ProbeAccounting, type ProbeChannel, ProbeFunds, PROBE_RETENTION, readProbeAccounting } from "./probe_funds.js";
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
  ledger: Pick<SettlementAdapter, "domain" | "getLedger" | "getBuyer" | "getChannel" | "isModuleApproved">;
  /**
   * Gets back reserves that a seller will not release. Only a channel's own buyer may ask for that,
   * so each identity needs an adapter with its own key. Without one they stay locked.
   */
  refunds?: (buyer: string) => Pick<SettlementAdapter, "requestClose" | "finalizeTimeoutClose"> | undefined;
  /** By `service_id`. Models without an entry only get the generated prompts. */
  references?: Record<string, ReferenceProbe[]>;
  maxTtftMs?: number;
  minTokensPerSec?: number;
  /** For a whole probe: opening the channel, every reply, paying and closing. */
  timeoutMs?: number;
  /** Most one channel may lock. Dearer offerings are not probed. */
  maxReserveStroops?: bigint;
  /** Most that may be paid to one seller in a day (UTC) and be locked with it. */
  maxDailyStroopsPerSeller?: bigint;
  /** The same for all sellers together. */
  maxDailyStroopsTotal?: bigint;
  now?: () => number;
}

/** The shopper itself cannot buy, for example because its deposit ran out. Says nothing about a seller. */
export class ShopperError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShopperError";
  }
}

/** This one seller has used up what the shopper spends on a seller in a day. */
export class SellerBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SellerBudgetError";
  }
}

export interface ShopperHooks {
  /** Puts `SecretShopper.state` on disk. A reserve is only sent out after that. */
  save: () => Promise<void>;
  /** Recheck after asynchronous reads before initiating a close or refund. */
  ownerActive?: () => boolean;
  log: (message: string) => void;
}

const MIN_RESERVE_STROOPS = 200_000n;
const OPEN_WINDOW_LEDGERS = 60;
const SESSION_TTL_LEDGERS = 17_280;
const MAX_OUTPUT_TOKENS = 2_048;
const PROMPT_BYTES = 4_096;
/** Turns of one probe, each of which its channel can pay for in the worst case. */
const TURNS_PER_PROBE = 3n;
/** Everything in a request's body but the text of its prompt. */
const BODY_OVERHEAD_BYTES = 1_024;
/** A token can be empty text or part of a character, but not hundreds of them. */
const UNSEEN_TOKEN_ALLOWANCE = 64;
/** What a chat template, a default system prompt and tool instructions may add to a prompt. */
const TEMPLATE_TOKEN_ALLOWANCE = 1_024;
/**
 * A seller that has restarted needs a moment to publish its new key. One that still refuses the key of
 * its own manifest after this long, which is the lifetime of a node's manifest, serves no buyer.
 */
const KEY_ROTATION_GRACE_MS = 5 * 60_000;
/** After that a seller is most likely gone, and is forgotten. */
const KEEP_KEY_REFUSAL_MS = 24 * 60 * 60_000;
/** An RPC server may be this many ledgers behind. */
const LEDGER_LAG = 12;

const pick = <T>(items: readonly T[]): T => items[Math.floor(Math.random() * items.length)]!;
const between = (min: number, max: number) => min + Math.floor(Math.random() * (max - min + 1));
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "");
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

type ProbeRequest = Omit<CanonicalInferRequest, "request_id" | "service_id" | "max_output_tokens">;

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
  readonly #limits: { maxTtftMs: number; minTokensPerSec: number; timeoutMs: number; maxReserve: bigint };
  readonly #funds: ProbeFunds;
  #probes: ProbeAccounting[] = [];
  /** Channels of probes that are still running. */
  readonly #inUse = new Set<string>();
  /** By seller: since when it has refused the key in its manifest. A probe that gets through ends it. */
  readonly #keyRefusedSince = new Map<string, number>();
  #reclaiming: Promise<void> | null = null;

  constructor(
    private readonly options: ShopperOptions,
    private readonly hooks: ShopperHooks = { save: async () => {}, log: () => {} },
  ) {
    if (options.identities.length === 0) throw new Error("The shopper needs at least one identity");
    const maxReserve = options.maxReserveStroops ?? 10_000_000n;
    const perSeller = options.maxDailyStroopsPerSeller ?? 20_000_000n;
    const total = options.maxDailyStroopsTotal ?? 200_000_000n;
    this.#limits = {
      maxTtftMs: options.maxTtftMs ?? 20_000,
      minTokensPerSec: options.minTokensPerSec ?? 5,
      timeoutMs: options.timeoutMs ?? 120_000,
      // A reserve above a daily limit could never be locked, so it is too dear as well.
      maxReserve: [perSeller, total].reduce((least, limit) => (limit < least ? limit : least), maxReserve),
    };
    this.#funds = new ProbeFunds({ perSeller, total }, options.now ?? Date.now);
  }

  /** Channels whose reserve may still be locked. */
  get openChannels(): number {
    return this.#funds.channels.length;
  }

  /** Spending of today and open channels, as JSON for `restore`. */
  state(): unknown {
    return { ...readRecord(this.#funds.state(), "funds"), probes: this.#probes, domain: this.options.ledger.domain };
  }

  restore(state: unknown): void {
    const raw = readRecord(state, "shopper");
    if (raw.domain !== undefined) {
      const domain = readRecord(raw.domain, "domain");
      const actual = this.options.ledger.domain;
      if (domain.networkIdHex !== actual.networkIdHex || domain.channelsContractId !== actual.channelsContractId) {
        throw new Error("Shopper state belongs to another network or contract");
      }
    }
    this.#funds.restore(state);
    this.#probes = readProbeAccounting(raw.probes ?? []);
  }

  /** Operator-only metadata. Neither public API nor in-stream headers identify probes. */
  probeExport(network: SettlementChain) {
    return {
      version: 1, network, contract: this.options.ledger.domain.channelsContractId, source: "directory_probe",
      // A crash can leave the last voucher unknown. The probe's identity still matters.
      channels: this.#probes,
    };
  }

  lastProbe(sellerId: string, serviceId: string): string | null {
    for (let i = this.#probes.length - 1; i >= 0; i--) {
      const row = this.#probes[i]!;
      if (row.seller_id === sellerId && row.service_id === serviceId && row.owed_stroops !== null) {
        return row.owed_stroops;
      }
    }
    return null;
  }

  /** Whether one probe of it would lock more than the shopper may. */
  isTooDear(offering: OfferingSpec): boolean {
    return this.reserveFor(offering) > this.#limits.maxReserve;
  }

  // --- Probing -------------------------------------------------------------

  /**
   * Opens a channel, tests the offering through it and closes it again, all within one deadline.
   * Throws `ShopperError` or `SellerBudgetError` if the probe could not be made.
   */
  async probe(
    connection: SellerConnection,
    manifest: SignedOfferingManifest,
    offering: OfferingSpec,
  ): Promise<ProbeResult | "busy"> {
    const signal = AbortSignal.timeout(this.#limits.timeoutMs);
    const { channel, held, observation } = await this.#prepareChannel(manifest, offering, signal);
    /** The seller will not close a channel in which a receipt stays unpaid. */
    let refusedBill = false;
    try {
      const buy = async (request: ProbeRequest): Promise<Reply> => {
        // The reserve already recorded the first attempt. Checkpoint each subsequent turn
        // before dispatch so a restart retains the previous checked receipt count.
        if (observation.successful_requests > 0) {
          observation.attempts++;
          try {
            await this.hooks.save();
          } catch (err) {
            observation.attempts--;
            throw new ShopperError(`The next probe attempt could not be recorded: ${errorText(err)}`);
          }
        }
        signal.throwIfAborted();
        // On an open channel nothing but the reply can take time, so the wait for its head counts.
        const startedAt = performance.now();
        const full: CanonicalInferRequest = {
          ...request,
          request_id: randomBytes(12).toString("hex"),
          service_id: offering.service_id,
          max_output_tokens: Math.min(MAX_OUTPUT_TOKENS, offering.max_output_tokens),
        };
        const events = await channel.infer(connection, full, offering.pricing_nusd, signal);
        const reply = await collect(events, startedAt, request, offering);
        observation.successful_requests++;
        return reply;
      };
      const result = await unlessAborted(this.#test(buy, offering), signal);
      this.#keyRefusedSince.delete(held.sellerId);
      return result;
    } catch (err) {
      if (err instanceof ShopperError) throw err;
      const detail = errorText(err);
      if (err instanceof ReceiptError) {
        refusedBill = true;
        return { ...UNREACHABLE, failure: "bad_receipt", detail };
      }
      if (err instanceof SellerResponseError && err.status === 429) return "busy";
      if (err instanceof SellerResponseError && err.code === "encryption_key_rotated") {
        return this.#isKeyOverdue(held.sellerId) ? { ...UNREACHABLE, detail } : "busy";
      }
      if (err instanceof TunnelError && err.code === "too_many_streams") return "busy";
      const timedOut = signal.aborted || (err instanceof TunnelError && err.code === "seller_timeout");
      return { ...UNREACHABLE, timedOut, detail };
    } finally {
      held.owedStroops = channel.voucher?.cumulativeAmountStroops ?? 0n;
      observation.owed_stroops = held.owedStroops.toString();
      if (!refusedBill && !signal.aborted && this.hooks.ownerActive?.() !== false) {
        await this.#close(connection, channel, held, signal);
      }
      this.#inUse.delete(held.channelIdHex);
      await this.#save();
    }
  }

  /** Counts from the first refusal, so that a new manifest with another useless key wins no time. */
  #isKeyOverdue(sellerId: string): boolean {
    const now = (this.options.now ?? Date.now)();
    for (const [id, since] of this.#keyRefusedSince) {
      if (now - since > KEEP_KEY_REFUSAL_MS) this.#keyRefusedSince.delete(id);
    }
    const since = this.#keyRefusedSince.get(sellerId) ?? now;
    this.#keyRefusedSince.set(sellerId, since);
    return now - since > KEY_ROTATION_GRACE_MS;
  }

  async #test(buy: (request: ProbeRequest) => Promise<Reply>, offering: OfferingSpec): Promise<ProbeResult> {
    let score = 0;
    let ttftMs: number | null = null;
    let tokensPerSec: number | null = null;
    const answer = async ({ prompt, expected, min_similarity }: ReferenceProbe): Promise<Reply> => {
      const reply = await buy({
        messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
        temperature: 0,
        seed: 42,
      });
      if (similarity(expected, reply.text) < min_similarity) throw new ProbeFailed("wrong_answer");
      return reply;
    };
    try {
      // The first turn also opens the channel on the ledger, so it says nothing about speed.
      let toolsOk = true;
      if (offering.supports_tools === false) await answer(pick(GENERATED_PROMPTS)());
      else toolsOk = await this.#checkToolCall(buy);

      const references = this.options.references?.[offering.service_id] ?? [];
      const prompts = [pick(GENERATED_PROMPTS)(), ...(references.length > 0 ? [pick(references)] : [])];
      for (const prompt of prompts) {
        const reply = await answer(prompt);
        ttftMs ??= Math.round(reply.ttftMs);
        tokensPerSec ??= Math.round(reply.tokensPerSec * 10) / 10;
      }

      const fast = ttftMs! <= this.#limits.maxTtftMs && tokensPerSec! >= this.#limits.minTokensPerSec;
      score = 0.5 + (toolsOk ? 0.3 : 0) + (fast ? 0.2 : 0);
      if (!toolsOk) throw new ProbeFailed("bad_tool_call");
      if (!fast) throw new ProbeFailed("too_slow");
      return { score: 1, failure: null, ttftMs, tokensPerSec };
    } catch (err) {
      if (!(err instanceof ProbeFailed)) throw err;
      return { score, failure: err.failure, ttftMs, tokensPerSec, detail: err.message };
    }
  }

  async #checkToolCall(buy: (request: ProbeRequest) => Promise<Reply>): Promise<boolean> {
    const order = {
      sku: `${pick(["AX", "BR", "KT", "ZM"])}-${between(1_000, 9_999)}`,
      quantity: between(2, 60),
      express: Math.random() < 0.5,
    };
    const prompt = `A customer wants ${order.quantity} of item ${order.sku} ${order.express ? "with" : "without"} express shipping. Record the order.`;
    const reply = await buy({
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

  // --- Channels ------------------------------------------------------------

  /** Enough for every turn of a probe, whatever its replies turn out to cost. */
  reserveFor(offering: OfferingSpec): bigint {
    const references = this.options.references?.[offering.service_id] ?? [];
    const bodyBytes = references.reduce(
      (most, { prompt }) => Math.max(most, jsonBytes(prompt) + BODY_OVERHEAD_BYTES),
      PROMPT_BYTES,
    );
    const turn = turnCeilingNanodollars(bodyBytes, MAX_OUTPUT_TOKENS, offering.pricing_nusd);
    const wanted = nanodollarsToStroopsCeil(turn * TURNS_PER_PROBE);
    return wanted > MIN_RESERVE_STROOPS ? wanted : MIN_RESERVE_STROOPS;
  }

  /** Signs a reserve and puts it on record. The seller opens the channel with the first request. */
  async #prepareChannel(
    manifest: SignedOfferingManifest,
    offering: OfferingSpec,
    signal: AbortSignal,
  ): Promise<{ channel: BuyerChannel; held: ProbeChannel; observation: ProbeAccounting }> {
    const reserve = this.reserveFor(offering);
    if (reserve > this.#limits.maxReserve) {
      throw new ShopperError(`${offering.service_id} costs more to probe than the shopper may spend`);
    }
    const signer = pick(this.options.identities);
    const buyer = signer.stellarAddress;
    const sellerId = manifest.seller_ed25519_pk;
    const { ledger } = this.options;
    const ask = async () => {
      const approval = ledger.isModuleApproved?.(buyer) ?? true;
      return Promise.all([ledger.getLedger(), ledger.getBuyer(buyer), approval]);
    };
    const [currentLedger, account, approved] = await unlessAborted(ask(), signal).catch((err: unknown) => {
      throw new ShopperError(`The ledger did not answer: ${errorText(err)}`);
    });
    // Checked here, so that a seller who claims the deposit is empty cannot get out of a probe.
    // Probes that run at the same time may still have to lock their part.
    const promised = this.#funds.channels
      .filter((held) => held.buyer === buyer && this.#inUse.has(held.channelIdHex))
      .reduce((sum, held) => sum + held.reserveStroops, 0n);
    if (!account || account.availableStroops < reserve + promised) {
      throw new ShopperError(`Shopper ${buyer} needs a deposit of at least ${reserve + promised} stroops`);
    }
    if (!approved) {
      throw new ShopperError(`Shopper ${buyer} has not approved ${ledger.domain.channelsContractId}`);
    }
    const exhausted = this.#funds.exhausted(sellerId, reserve);
    if (exhausted === "seller") {
      throw new SellerBudgetError("The shopper has spent or locked its daily limit at this seller");
    }
    if (exhausted) throw new ShopperError("The shopper has spent or locked its daily limit");

    const channel = new BuyerChannel({
      signer,
      buyer,
      seller: {
        address: manifest.seller_address,
        ed25519PkHex: sellerId,
        encryptionX25519PkHex: manifest.encryption_x25519_pk,
      },
      domain: ledger.domain,
      maxAmountStroops: reserve,
      deadlineLedger: currentLedger + OPEN_WINDOW_LEDGERS,
      sessionTtlLedgers: SESSION_TTL_LEDGERS,
      reserveNonce: account.reserveNonceFloor,
      ...(this.options.now ? { now: this.options.now } : {}),
    });
    const held: ProbeChannel = {
      channelIdHex: channel.channelIdHex,
      sellerId,
      buyer,
      reserveStroops: reserve,
      owedStroops: reserve,
      deadlineLedger: currentLedger + OPEN_WINDOW_LEDGERS,
    };
    this.#funds.lock(held);
    this.#inUse.add(held.channelIdHex);
    const observation: ProbeAccounting = {
      channel_id: held.channelIdHex, seller_id: sellerId, service_id: offering.service_id,
      started_at_unix: Math.floor((this.options.now ?? Date.now)() / 1000),
      attempts: 1, successful_requests: 0, owed_stroops: null,
    };
    this.#probes.push(observation);
    if (this.#probes.length > PROBE_RETENTION) this.#probes.shift();
    try {
      await this.hooks.save();
    } catch (err) {
      this.#funds.release(held, 0n);
      this.#inUse.delete(held.channelIdHex);
      this.#probes = this.#probes.filter((row) => row !== observation);
      throw new ShopperError(`The channel could not be put on record: ${errorText(err)}`);
    }
    return { channel, held, observation };
  }

  /** What does not work out here is left to `reclaim`. */
  async #close(
    connection: SellerConnection,
    channel: BuyerChannel,
    held: ProbeChannel,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await unlessAborted(channel.close(connection, signal), signal);
      // The seller's word alone does not free the reserve.
      await unlessAborted(this.#look(held), signal);
    } catch (err) {
      this.hooks.log(`Probe channel ${held.channelIdHex} is not closed yet: ${errorText(err)}`);
    }
  }

  /** Reads a channel from the ledger. Returns null and forgets it if it no longer holds any money. */
  async #look(held: ProbeChannel): Promise<{ record: ChannelRecord; ledger: number } | null> {
    const [ledger, record] = await Promise.all([
      this.options.ledger.getLedger(),
      this.options.ledger.getChannel(held.channelIdHex),
    ]);
    if (record && record.status !== "closed") return { record, ledger };
    // A missing channel may only be missing on an RPC server that lags behind.
    if (record || ledger > held.deadlineLedger + LEDGER_LAG) {
      this.#funds.release(held, record && record.highestSeq > 0n ? held.owedStroops : 0n);
    }
    return null;
  }

  /**
   * Gets reserves back from sellers who did not close their channel. That takes more than one call:
   * the first asks for a refund, and the seller then has the close timeout to settle.
   */
  reclaim(): Promise<void> {
    this.#reclaiming ??= this.#reclaimAll().finally(() => {
      this.#reclaiming = null;
    });
    return this.#reclaiming;
  }

  async #reclaimAll(): Promise<void> {
    const abandoned = this.#funds.channels.filter((held) => !this.#inUse.has(held.channelIdHex));
    if (abandoned.length === 0) return;
    for (const held of abandoned) {
      try {
        await this.#reclaimOne(held);
      } catch (err) {
        // The usual refusal: the seller still has time.
        if (err instanceof SettlementError && err.code === "rejected") continue;
        this.hooks.log(`Probe channel ${held.channelIdHex} is not refunded yet: ${errorText(err)}`);
      }
    }
    await this.#save();
  }

  async #reclaimOne(held: ProbeChannel): Promise<void> {
    const open = await this.#look(held);
    if (!open || this.hooks.ownerActive?.() === false) return;
    const account = this.options.refunds?.(held.buyer);
    if (!account?.requestClose || !account.finalizeTimeoutClose) return;
    const { record, ledger } = open;
    if (record.status === "active" && ledger <= record.expiryLedger) {
      await account.requestClose(held.channelIdHex);
      return;
    }
    const { txHash } = await account.finalizeTimeoutClose(held.channelIdHex);
    // The seller settled it at the last moment.
    if (txHash === null) return void (await this.#look(held));
    this.#funds.release(held, 0n);
    this.hooks.log(`Got ${held.reserveStroops} stroops back from probe channel ${held.channelIdHex}`);
  }

  async #save(): Promise<void> {
    await this.hooks.save().catch((err: unknown) => {
      this.hooks.log(`WARNING: the shopper's channels are not on disk: ${errorText(err)}`);
    });
  }
}

/** Rejects as soon as `signal` aborts, also if the work itself does not listen to it. */
async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
  });
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Reads a reply to its end, and checks its bill against what was sent and what came back. */
async function collect(
  events: AsyncIterable<StreamEvent>,
  startedAt: number,
  request: ProbeRequest,
  offering: OfferingSpec,
): Promise<Reply> {
  let firstAt = 0;
  let firstVisibleAt = 0;
  let lastVisibleAt = 0;
  let usage: Usage | null = null;
  let sentChars = 0;
  let reasoningChars = 0;
  let text = "";
  const toolCalls: Reply["toolCalls"] = [];

  for await (const event of events) {
    if (event.type === "delta") {
      const now = performance.now();
      firstAt ||= now;
      if ("reasoning" in event) reasoningChars += event.reasoning.length;
      if ("text" in event || "tool_call" in event) {
        firstVisibleAt ||= now;
        lastVisibleAt = now;
      }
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

  const refuse = (tokens: number, what: string): never => {
    throw new ProbeFailed("bad_receipt", `Billed ${tokens} tokens for ${what}`);
  };
  // Some model servers stream reasoning but do not count it apart, so it is part of the output.
  const unsplitChars = usage.reasoning_tokens === 0 ? reasoningChars : 0;
  if (usage.output_tokens > sentChars + unsplitChars + UNSEEN_TOKEN_ALLOWANCE) {
    refuse(usage.output_tokens, `${sentChars + unsplitChars} characters`);
  }
  if (!offering.supports_reasoning && usage.reasoning_tokens > reasoningChars + UNSEEN_TOKEN_ALLOWANCE) {
    refuse(usage.reasoning_tokens, `${reasoningChars} characters of reasoning, which is not in the manifest`);
  }
  // No tokenizer makes more tokens than there are bytes.
  const promptBytes = jsonBytes(request.messages) + jsonBytes(request.tools);
  if (totalInputTokens(usage) > promptBytes + TEMPLATE_TOKEN_ALLOWANCE) {
    refuse(totalInputTokens(usage), `a prompt of ${promptBytes} bytes`);
  }

  // Only what the buyer can read counts as speed, and only the time in which it came. A server that
  // sends the reply in one piece has no such time to measure, so its whole time counts.
  const streamedMs = lastVisibleAt - firstVisibleAt;
  const generationMs = streamedMs > 50 ? streamedMs : lastVisibleAt - startedAt;
  const visibleShare = unsplitChars > 0 ? sentChars / (sentChars + unsplitChars) : 1;
  const visibleTokens = usage.output_tokens * visibleShare;
  return {
    text,
    toolCalls: toolCalls.filter(Boolean),
    ttftMs: firstAt - startedAt,
    tokensPerSec: lastVisibleAt === 0 ? 0 : (visibleTokens * 1_000) / Math.max(generationMs, 1),
  };
}
