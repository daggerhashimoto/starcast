/**
 * The real seller of `starcast-node` on a ledger in memory, reached through a `fetch` that stands in
 * for the directory. A test can put itself in between and change what goes by.
 */

import {
  Ed25519Signer as NodeSigner,
  InMemoryLedger,
  type OfferingSpec,
  type PluginEvent,
  type SignedOfferingManifest,
  type X25519KeyPair,
  createWireDomain as nodeWireDomain,
  generateX25519KeyPair as nodeX25519KeyPair,
  signManifest,
  tunnelIdFor,
} from "@starcast/protocol";
import { ChannelBook, DEFAULT_SELLER_POLICY, type SellerPolicy } from "../../starcast-node/src/channel_book.js";
import { PluginError, type SellerPlugin } from "../../starcast-node/src/plugin.js";
import { SellerHandler } from "../../starcast-node/src/seller_handler.js";
import { MemoryChannelStore } from "../../starcast-node/src/store.js";
import { bytesToHex, randomBytes } from "../src/lib/bytes.js";
import {
  BrowserBuyerChannel,
  type BrowserBuyerChannelOptions,
  type ReserveTerms,
  type TurnEvent,
  type TurnRequest,
} from "../src/lib/channel.js";
import { Ed25519Signer } from "../src/lib/ed25519.js";
import { verifyManifest } from "../src/lib/manifest.js";
import type { FetchLike } from "../src/lib/seller_connection.js";
import { type WireDomain, createWireDomain } from "../src/lib/wire.js";

export const PASSPHRASE = "Test SDF Network ; September 2015";
export const CHANNELS_CONTRACT = "CDYN742LIOAUQW7VYQTE7SJS5EWTAW7GUJMT2MPUCI7VW5Y5VNQF5WDA";
export const DIRECTORY = "https://directory.test";
export const MODEL = "Qwen/Qwen3-8B";

export const offering: OfferingSpec = {
  service_id: MODEL,
  aliases: ["qwen3-8b"],
  protocols: ["openai-chat"],
  modality: "text",
  verification_tier: "community",
  context_length: 32_768,
  max_output_tokens: 8_192,
  pricing_nusd: { input: 80, cache_read: 10, cache_write: 80, output: 240, long_context_threshold: 0 },
  supports_reasoning: true,
  tee_attestation_url: null,
};

export type Behaviour = "good" | "hangs" | "down" | "breaks_off" | "overbills" | "reasons";

const usage = (input: number, output: number, reasoning = 0): PluginEvent => ({
  type: "usage",
  input_tokens: input,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  output_tokens: output,
  reasoning_tokens: reasoning,
});

/** Echoes the last message, one word at a time. */
export class EchoModel implements SellerPlugin {
  readonly name = "echo";
  behaviour: Behaviour = "good";
  /** The last message of each request that arrived. */
  readonly prompts: string[] = [];
  /** How long each of them asked to think, null where it did not say. */
  readonly efforts: (string | null)[] = [];

  async health() {
    return { ok: true, queue_depth: 0 };
  }

  async offerings() {
    return [offering];
  }

  async *infer(request: Parameters<SellerPlugin["infer"]>[0], signal: AbortSignal): AsyncGenerator<PluginEvent> {
    const last = request.messages.at(-1)!.content[0]!;
    const prompt = last.type === "text" ? last.text : "";
    this.prompts.push(prompt);
    this.efforts.push(request.reasoning_effort ?? null);
    if (this.behaviour === "down") throw new PluginError("The model server is out of memory", true);
    const input = prompt.split(/\s+/).length;
    if (this.behaviour === "reasons") {
      yield { type: "delta", reasoning: "Let me think. " };
      yield usage(input, 0, 4);
    }
    let sent = 0;
    for (const piece of `You said: ${prompt}`.match(/\S+\s*/g)!) {
      yield { type: "delta", text: piece };
      sent += 1;
      yield usage(input, sent, this.behaviour === "reasons" ? 4 : 0);
      if (this.behaviour === "breaks_off" && sent === 2) return;
      if (this.behaviour === "hangs" && sent === 2) {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        return;
      }
    }
    if (this.behaviour === "overbills") yield usage(input, sent + 1_500);
    yield { type: "done", finish_reason: "stop" };
  }
}

export interface SellerOptions {
  /** False for a seller that publishes no encryption key. */
  encrypts?: boolean;
  policy?: Partial<SellerPolicy>;
}

type Next = (url: string, init: RequestInit) => Promise<Response>;

export class TestSeller {
  readonly signer = NodeSigner.random();
  readonly model = new EchoModel();
  readonly book: ChannelBook;
  offered: OfferingSpec = offering;
  e2ee: X25519KeyPair | undefined;
  handler: SellerHandler;
  readonly #startedAt = Date.now();
  /** Stands still unless a test moves it: when a bill is overdue must not depend on how fast the test runs. */
  now = () => this.#startedAt;
  /** Every request that reached the seller, as it was on the wire. */
  readonly requests: { op: string; headers: Record<string, string>; body: string }[] = [];

  constructor(
    readonly ledger: InMemoryLedger,
    { encrypts = true, policy = {} }: SellerOptions = {},
  ) {
    this.e2ee = encrypts ? nodeX25519KeyPair() : undefined;
    this.book = new ChannelBook({
      signer: this.signer,
      settlement: ledger.adapterFor(this.signer.stellarAddress),
      store: new MemoryChannelStore(),
      policy: { ...DEFAULT_SELLER_POLICY, unpaidGraceSec: 0, cancelDrainTimeoutMs: 50, ...policy },
      now: () => this.now(),
      log: () => {},
    });
    this.handler = this.#newHandler();
  }

  #newHandler(): SellerHandler {
    return new SellerHandler({
      book: this.book,
      domain: this.ledger.domain,
      sellerEd25519PkHex: this.signer.publicKeyHex,
      ...(this.e2ee ? { e2ee: this.e2ee } : {}),
      offerings: () => new Map([[this.offered.service_id, { offering: this.offered, plugin: this.model }]]),
      keepAliveMs: 1_000,
      cancelDrainTimeoutMs: 50,
      now: () => this.now(),
      log: () => {},
    });
  }

  /** What a restart does to the key that buyers encrypt to. */
  rotateEncryptionKey(key: X25519KeyPair | undefined = nodeX25519KeyPair()): void {
    this.e2ee = key;
    this.handler = this.#newHandler();
  }

  manifest(change: Partial<SignedOfferingManifest> = {}): SignedOfferingManifest {
    return signManifest(this.signer, {
      manifest_version: 2,
      seller_address: this.signer.stellarAddress,
      seller_ed25519_pk: this.signer.publicKeyHex,
      settlement_chains: ["stellar-testnet"],
      endpoint_mode: "tunnel",
      tunnel_id: tunnelIdFor(this.signer.publicKeyHex),
      endpoint_url: null,
      ...(this.e2ee ? { encryption_x25519_pk: this.e2ee.publicKeyHex } : {}),
      offerings: [this.offered],
      issued_at_unix: Math.floor(this.now() / 1000),
      ttl_sec: 300,
      ...change,
    });
  }

  /** Answers like the directory's `/v1/route/<seller>/<op>`. */
  async respond(url: string, init: RequestInit): Promise<Response> {
    const op = url.split("/").at(-1) as "infer" | "voucher" | "close";
    const headers = Object.fromEntries(new Headers(init.headers));
    const body = init.body as string;
    this.requests.push({ op, headers, body });
    const left = new AbortController();
    init.signal?.addEventListener("abort", () => left.abort(), { once: true });
    const response = await this.handler.request(op, { headers, body, signal: left.signal });
    init.signal?.throwIfAborted();
    return new Response(toStream(response.body, init.signal ?? undefined, () => left.abort()), {
      status: response.status,
      headers: response.headers,
    });
  }
}

function toStream(body: AsyncIterable<string>, signal: AbortSignal | undefined, onLeave: () => void) {
  const encoder = new TextEncoder();
  const iterator = body[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener("abort", () => {
        try {
          controller.error(new DOMException("Aborted", "AbortError"));
        } catch {
          // It is over already.
        }
      });
    },
    async pull(controller) {
      const { done, value } = await iterator.next();
      try {
        if (done) controller.close();
        else controller.enqueue(encoder.encode(value));
      } catch {
        // The reader left while this piece was on its way.
      }
    },
    cancel: onLeave,
  });
}

export function createLedger(): InMemoryLedger {
  return new InMemoryLedger({ domain: nodeWireDomain(PASSPHRASE, CHANNELS_CONTRACT) });
}

export interface Shop {
  ledger: InMemoryLedger;
  seller: TestSeller;
  buyer: Ed25519Signer;
  domain: WireDomain;
  /** Stands between the buyer and the seller. By default it passes everything on. */
  intercept: (url: string, init: RequestInit, next: Next) => Promise<Response>;
  fetch: FetchLike;
  channel(options?: Partial<BrowserBuyerChannelOptions>, terms?: Partial<ReserveTerms>): Promise<BrowserBuyerChannel>;
}

/** One buyer with a deposit and one seller. */
export async function openShop(options: SellerOptions & { depositStroops?: bigint } = {}): Promise<Shop> {
  const ledger = createLedger();
  const seller = new TestSeller(ledger, options);
  const buyer = await Ed25519Signer.random();
  ledger.deposit(buyer.stellarAddress, buyer.publicKeyHex, options.depositStroops ?? 2_000_000n);
  const domain = await createWireDomain(PASSPHRASE, CHANNELS_CONTRACT);
  const shop: Shop = {
    ledger,
    seller,
    buyer,
    domain,
    intercept: (url, init, next) => next(url, init),
    fetch: (url, init = {}) => shop.intercept(url, init, (u, i) => seller.respond(u, i)),
    async channel(change = {}, terms = {}) {
      return BrowserBuyerChannel.create(
        {
          signer: buyer,
          buyer: buyer.stellarAddress,
          manifest: await verifyManifest(seller.manifest(), { nowUnix: Math.floor(seller.now() / 1000) }),
          domain,
          directoryUrl: DIRECTORY,
          fetchManifest: async () => seller.manifest(),
          funding: {
            latestLedger: async () => ledger.sequence,
            availableStroops: async () => ledger.getBuyer(buyer.stellarAddress)!.availableStroops,
          },
          fetch: shop.fetch,
          now: () => seller.now(),
          ...change,
        },
        {
          maxAmountStroops: 500_000n,
          deadlineLedger: ledger.sequence + 60,
          sessionTtlLedgers: 5_000,
          reserveNonce: 0n,
          ...terms,
        },
      );
    },
  };
  return shop;
}

export function ask(text: string, change: Partial<TurnRequest> = {}): TurnRequest {
  return {
    service_id: MODEL,
    messages: [{ role: "user", content: [{ type: "text", text }] }],
    max_output_tokens: 256,
    ...change,
  };
}

export async function readAll(events: AsyncIterable<TurnEvent>) {
  const all: TurnEvent[] = [];
  for await (const event of events) all.push(event);
  const text = all.map((event) => (event.type === "delta" && "text" in event ? event.text : "")).join("");
  const reasoning = all.map((event) => (event.type === "delta" && "reasoning" in event ? event.reasoning : "")).join("");
  const receipt = all.flatMap((event) => (event.type === "receipt" ? [event.receipt] : []))[0];
  return { all, text, reasoning, receipt: receipt!, types: all.map((event) => event.type) };
}

/** Splits a reply into its server-sent events, lets `change` edit the list, and puts it together again. */
export async function editEvents(response: Response, change: (events: string[]) => string[]): Promise<Response> {
  const events = (await response.text()).split("\n\n").filter((event) => event.startsWith("event:"));
  return new Response(change(events).map((event) => `${event}\n\n`).join(""), {
    status: response.status,
    headers: response.headers,
  });
}

export function jsonError(status: number, error: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } });
}

export async function waitFor(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const giveUpAt = Date.now() + 5_000;
  while (!(await condition())) {
    if (Date.now() > giveUpAt) throw new Error(`Waited too long until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export const randomHex = (bytes: number): string => bytesToHex(randomBytes(bytes));

export class MemoryStorage {
  readonly items = new Map<string, string>();
  getItem = (key: string): string | null => this.items.get(key) ?? null;
  setItem = (key: string, value: string): void => void this.items.set(key, value);
  removeItem = (key: string): void => void this.items.delete(key);
  keys = (prefix: string): string[] => [...this.items.keys()].filter((key) => key.startsWith(prefix));
  /** Everything that a later page load could read. */
  dump = (): string => JSON.stringify([...this.items]);
}
