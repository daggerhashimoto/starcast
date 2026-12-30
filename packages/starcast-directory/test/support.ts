/** A directory on the loopback interface, and sellers that follow a script. */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import {
  type CanonicalInferRequest,
  ChannelMeter,
  Ed25519Signer,
  InMemoryLedger,
  type OfferingManifest,
  type OfferingSpec,
  RESERVE_HEADER,
  ResponseHasher,
  SSE_CONTENT_TYPE,
  SellerConnection,
  type SellerOp,
  type SellerRequest,
  type SellerResponse,
  type SellerTransport,
  type SignedSpendingAuth,
  type StreamEvent,
  type Usage,
  ZERO_USAGE,
  createWireDomain,
  decodeHeaderJson,
  formatStreamEvent,
  reserveAuthFromJson,
  sha256Hex,
  signManifest,
  signReceipt,
  spendingAuthFromJson,
  tunnelIdFor,
} from "@starcast/protocol";
import { type DirectoryOptions, DirectoryServer, type ShopperOptions } from "../src/index.js";

export const offering = (serviceId: string, output = 400, extra: Partial<OfferingSpec> = {}): OfferingSpec => ({
  service_id: serviceId,
  aliases: [],
  protocols: ["openai-chat"],
  modality: "text",
  verification_tier: "community",
  context_length: 32_768,
  max_output_tokens: 8_192,
  pricing_nusd: { input: 100, cache_read: 20, cache_write: 100, output, long_context_threshold: 0 },
  tee_attestation_url: null,
  ...extra,
});

export function manifest(signer: Ed25519Signer, offerings: OfferingSpec[], extra: Partial<OfferingManifest> = {}) {
  return signManifest(signer, {
    manifest_version: 2,
    seller_address: signer.stellarAddress,
    seller_ed25519_pk: signer.publicKeyHex,
    settlement_chains: ["stellar-testnet"],
    endpoint_mode: "tunnel",
    tunnel_id: tunnelIdFor(signer.publicKeyHex),
    endpoint_url: null,
    offerings,
    issued_at_unix: Math.floor(Date.now() / 1000),
    ttl_sec: 300,
    ...extra,
  });
}

export const direct = (port: number): Partial<OfferingManifest> => ({
  endpoint_mode: "direct",
  tunnel_id: null,
  endpoint_url: `http://127.0.0.1:${port}`,
});

export async function startDirectory(t: TestContext, options: Partial<DirectoryOptions> = {}) {
  const directory = new DirectoryServer({
    chain: "stellar-testnet",
    allowUnprobed: true,
    allowLocalEndpoints: true,
    ...options,
  });
  const url = await directory.listen();
  t.after(() => directory.close());
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(url + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  const get = async (path: string) => (await (await fetch(url + path)).json()) as any;
  return { directory, url, post, get };
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const domain = createWireDomain(
  "Test SDF Network ; September 2015",
  "CDYN742LIOAUQW7VYQTE7SJS5EWTAW7GUJMT2MPUCI7VW5Y5VNQF5WDA",
);

/** What the shopper locks for one probe of `offering()`. */
export const RESERVE = 200_000n;

/** A shopper with money, and everything it needs to get reserves back. */
export function fundedShopper(stroops = 50_000_000n, change: Partial<ShopperOptions> = {}) {
  const ledger = new InMemoryLedger({ domain });
  const identity = Ed25519Signer.random();
  ledger.deposit(identity.stellarAddress, identity.publicKeyHex, stroops);
  const options: ShopperOptions = {
    identities: [identity],
    ledger: ledger.adapterFor("unused"),
    refunds: (buyer) => ledger.adapterFor(buyer),
    ...change,
  };
  const account = () => ledger.getBuyer(identity.stellarAddress)!;
  return { ledger, identity, options, account };
}

/** Solves the shopper's prompts the way a working model would. */
function solve(prompt: string): string {
  const [from = 0, to = 0] = [...prompt.matchAll(/\d+/g)].map(Number);
  if (prompt.startsWith("Repeat this sentence")) {
    return Array.from({ length: 8 }, () => prompt.split("\n")[1]).join("\n");
  }
  const step = from < to ? 1 : -1;
  return Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => from + i * step).join(" ");
}

const words = (text: string) => text.split(/\s+/).length;

type Step = SellerOp | "open";

/** An honest seller with a working model, except for what a test changes. */
export class ScriptedSeller implements SellerTransport {
  readonly signer = Ed25519Signer.random();
  readonly requests: CanonicalInferRequest[] = [];
  readonly steps: Step[] = [];
  /** Never answers this step. For `open` that is after the channel was opened on the ledger. */
  hangsAt: Step | null = null;
  /** Milliseconds before the head of the reply to the n-th request, from 1. */
  headDelayMs: (nth: number) => number = () => 0;
  /** Milliseconds between two pieces of text. */
  pieceDelayMs = 0;
  /** Sent before the answer, as text the buyer can see. */
  reasoning = "";
  reasoningMs = 0;
  /** What it claims to have counted. */
  bills: (honest: Usage) => Usage = (honest) => honest;
  /** Added to the running total of each receipt. */
  overchargeNusd = 0n;
  /** Says that it closed the channel, but does not. */
  liesAboutClosing = false;
  readonly #meters = new Map<string, { meter: ChannelMeter; seq: number }>();
  readonly #vouchers = new Map<string, SignedSpendingAuth>();

  constructor(private readonly ledger: InMemoryLedger) {}

  get id(): string {
    return this.signer.publicKeyHex;
  }

  get connection(): SellerConnection {
    return new SellerConnection(this);
  }

  /** Serves it at a local address, for a directory that calls it as a direct seller. */
  async listen(t: TestContext): Promise<number> {
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const left = new AbortController();
      response.once("close", () => left.abort());
      const op = request.url!.split("/").at(-1) as SellerOp;
      const headers = request.headers as Record<string, string>;
      const reply = await this.request(op, { headers, body, signal: left.signal }).catch(() => null);
      if (!reply) return void response.destroy();
      response.writeHead(reply.status, reply.headers);
      for await (const chunk of reply.body) response.write(chunk);
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    return (server.address() as AddressInfo).port;
  }

  async request(op: SellerOp, request: SellerRequest): Promise<SellerResponse> {
    await this.#reach(op, request.signal);
    if (op === "infer") return this.#infer(request);
    const json = (body: unknown): SellerResponse => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: (async function* () {
        yield JSON.stringify(body);
      })(),
    });
    const body = JSON.parse(request.body);
    if (op === "voucher") {
      const voucher = spendingAuthFromJson(domain, body.voucher);
      this.#vouchers.set(voucher.channelIdHex, voucher);
      return json({ type: "voucher_ack" });
    }
    const adapter = this.ledger.adapterFor(this.signer.stellarAddress);
    const voucher = this.#vouchers.get(body.channel_id);
    if (!this.liesAboutClosing) {
      await (voucher ? adapter.closeChannel(voucher) : adapter.cancelChannel(body.channel_id));
    }
    return json({ type: "close_ack", channel_id: body.channel_id, status: "settled" });
  }

  async #reach(step: Step, signal?: AbortSignal): Promise<void> {
    this.steps.push(step);
    if (this.hangsAt !== step) return;
    if (!signal) throw new Error("A hanging request needs an abort signal");
    signal.throwIfAborted();
    // Like a real pending socket, keep the event loop alive for the shopper's
    // unrefed abort timer, even when this is the only test running.
    await new Promise<never>((_, reject) => {
      const onAbort = () => { clearTimeout(guard); reject(signal.reason); };
      const guard = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        reject(new Error("The shopper did not stop a hanging request"));
      }, 1_500);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async #infer({ headers, body, signal }: SellerRequest): Promise<SellerResponse> {
    const request = JSON.parse(body) as CanonicalInferRequest;
    this.requests.push(request);
    const auth = decodeHeaderJson(headers["x-starcast-auth"]!, "auth") as { channel_id: string };
    if (headers[RESERVE_HEADER]) {
      const reserve = reserveAuthFromJson(domain, decodeHeaderJson(headers[RESERVE_HEADER], "reserve"));
      await this.ledger.adapterFor(this.signer.stellarAddress).openChannel(reserve);
      await this.#reach("open", signal);
    }
    await sleep(this.headDelayMs(this.requests.length));
    const events = this.#reply(auth.channel_id, request, sha256Hex(body));
    return {
      status: 200,
      headers: { "content-type": SSE_CONTENT_TYPE },
      body: (async function* () {
        for await (const event of events) yield formatStreamEvent(event, SSE_CONTENT_TYPE);
      })(),
    };
  }

  async *#reply(
    channelId: string,
    request: CanonicalInferRequest,
    requestHash: string,
  ): AsyncGenerator<StreamEvent> {
    const hasher = new ResponseHasher();
    const first = request.messages[0]!.content[0]!;
    const prompt = first.type === "text" ? first.text : "";
    const deltas: StreamEvent[] = this.reasoning ? [{ type: "delta", reasoning: this.reasoning }] : [];
    if (request.tools) {
      const [, quantity, sku, express] = /wants (\d+) of item (\S+) (without|with) /.exec(prompt)!;
      const args = JSON.stringify({ sku, quantity: Number(quantity), express: express === "with" });
      const { name } = request.tools[0]!;
      deltas.push({ type: "delta", tool_call: { index: 0, id: "call_1", name, arguments: args } });
    } else {
      for (const piece of solve(prompt).match(/\S+\s*/g) ?? []) deltas.push({ type: "delta", text: piece });
    }
    for (const delta of deltas) {
      if (delta.type === "delta") hasher.add(delta);
      yield delta;
      await sleep("reasoning" in delta ? this.reasoningMs : this.pieceDelayMs);
    }
    yield { type: "done", finish_reason: request.tools ? "tool_calls" : "stop" };

    const usage = this.bills({ ...ZERO_USAGE, input_tokens: words(prompt), output_tokens: deltas.length });
    const pricing = offering(request.service_id).pricing_nusd;
    const state = this.#meters.get(channelId) ?? { meter: new ChannelMeter(), seq: 0 };
    this.#meters.set(channelId, state);
    const before = state.meter.cumulativeNusd;
    state.meter.addTurn(usage, pricing);
    state.seq += 1;
    const cumulative = state.meter.cumulativeNusd + this.overchargeNusd;
    yield {
      type: "receipt",
      receipt: signReceipt(this.signer, {
        receipt_version: 1,
        request_id: request.request_id,
        channel_id: channelId,
        seller_ed25519_pk: this.id,
        service_id: request.service_id,
        seq: String(state.seq),
        usage,
        pricing_nusd: pricing,
        turn_nusd: String(state.meter.cumulativeNusd - before),
        cumulative_nusd: String(cumulative),
        cumulative_amount_stroops: String((cumulative + 99n) / 100n),
        request_hash: requestHash,
        response_hash: hasher.digestHex(),
        finish_reason: request.tools ? "tool_calls" : "stop",
        issued_at_unix: Math.floor(Date.now() / 1000),
      }),
    };
  }
}
