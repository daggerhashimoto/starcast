/** A model that answers like a real one, a ledger in memory, and buyers with money on it. */

import type { TestContext } from "node:test";
import { DirectoryServer, type DirectoryOptions } from "@starcast/directory";
import {
  BuyerChannel,
  type CanonicalInferRequest,
  DirectoryDiscoveryAdapter,
  Ed25519Signer,
  HttpSellerTransport,
  InMemoryLedger,
  type OfferingSpec,
  type PluginEvent,
  SellerConnection,
  type StreamEvent,
  createWireDomain,
} from "@starcast/protocol";
import { type PluginHealth, PluginError, type SellerPlugin, StarcastNode, type StarcastNodeOptions } from "../src/index.js";

export const MODEL = "Qwen/Qwen3-30B-A3B";
export const domain = createWireDomain(
  "Test SDF Network ; September 2015",
  "CDYN742LIOAUQW7VYQTE7SJS5EWTAW7GUJMT2MPUCI7VW5Y5VNQF5WDA",
);

export const offering: OfferingSpec = {
  service_id: MODEL,
  aliases: ["qwen3-30b"],
  protocols: ["openai-chat", "anthropic-messages"],
  modality: "text",
  verification_tier: "community",
  context_length: 32_768,
  max_output_tokens: 8_192,
  pricing_nusd: { input: 100, cache_read: 20, cache_write: 100, output: 400, long_context_threshold: 0 },
  tee_attestation_url: null,
};

export type Behaviour =
  | "good"
  | "wrong"
  | "bad_tools"
  | "down"
  | "overbills"
  | "no_usage"
  | "hangs"
  /** Counts its tokens only at the end, as most servers do. */
  | "counts_late"
  /** The same, but the end never comes. */
  | "hangs_uncounted";

const words = (text: string) => text.split(/\s+/).length;

/** Solves the shopper's prompts the way a working model would, and echoes everything else. */
function solve(prompt: string): string {
  const [from = 0, to = 0] = [...prompt.matchAll(/\d+/g)].map(Number);
  if (/^Write the whole numbers|^Count down/.test(prompt)) {
    const step = from < to ? 1 : -1;
    return Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => from + i * step).join(" ");
  }
  if (prompt.startsWith("Repeat this sentence")) {
    return Array.from({ length: 8 }, () => prompt.split("\n")[1]).join("\n");
  }
  return `You said: ${prompt}`;
}

export class MockModel implements SellerPlugin {
  readonly name = "mock";
  behaviour: Behaviour = "good";
  offered: OfferingSpec[] = [offering];
  readonly requests: CanonicalInferRequest[] = [];
  aborted = 0;
  /** Milliseconds after each piece of text. */
  pieceDelayMs = 0;

  async health(): Promise<PluginHealth> {
    return { ok: true, queue_depth: 0 };
  }

  async offerings(): Promise<OfferingSpec[]> {
    return this.offered;
  }

  async *infer(request: CanonicalInferRequest, signal: AbortSignal): AsyncGenerator<PluginEvent> {
    this.requests.push(request);
    if (this.behaviour === "down") throw new PluginError("The model server is out of memory", true);
    const first = request.messages.at(-1)!.content[0]!;
    const prompt = first.type === "text" ? first.text : "";
    const usage = { input_tokens: words(prompt), cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 };

    if (request.tools) {
      const [, quantity, sku, express] = /wants (\d+) of item (\S+) (without|with) /.exec(prompt)!;
      const args = JSON.stringify({
        sku,
        // A common mistake of badly quantised models: the wrong type.
        quantity: this.behaviour === "bad_tools" ? quantity : Number(quantity),
        express: express === "with",
      });
      yield { type: "delta", tool_call: { index: 0, id: "call_1", name: request.tools[0]!.name, arguments: "" } };
      yield { type: "delta", tool_call: { index: 0, arguments: args.slice(0, 9) } };
      yield { type: "delta", tool_call: { index: 0, arguments: args.slice(9) } };
      yield { type: "usage", ...usage, output_tokens: 20 };
      yield { type: "done", finish_reason: "tool_calls" };
      return;
    }

    const text = this.behaviour === "wrong" ? "I am a much smaller model." : solve(prompt);
    const countsEachPiece = !["no_usage", "counts_late", "hangs_uncounted"].includes(this.behaviour);
    const hangs = this.behaviour === "hangs" || this.behaviour === "hangs_uncounted";
    let sent = 0;
    for (const piece of text.match(/\S+\s*/g) ?? []) {
      yield { type: "delta", text: piece };
      sent += 1;
      if (countsEachPiece) yield { type: "usage", ...usage, output_tokens: sent };
      if (this.pieceDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.pieceDelayMs));
      if (hangs && sent === 2) {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
        this.aborted += 1;
        return;
      }
    }
    if (this.behaviour === "counts_late") yield { type: "usage", ...usage, output_tokens: sent };
    if (this.behaviour === "overbills") yield { type: "usage", ...usage, output_tokens: sent + 1_500 };
    yield { type: "done", finish_reason: "stop" };
  }
}

export function createLedger(): InMemoryLedger {
  return new InMemoryLedger({ domain });
}

export function fundedBuyer(ledger: InMemoryLedger, stroops = 50_000_000n): Ed25519Signer {
  const signer = Ed25519Signer.random();
  ledger.deposit(signer.stellarAddress, signer.publicKeyHex, stroops);
  return signer;
}

export function openBuyerChannel(
  ledger: InMemoryLedger,
  buyer: Ed25519Signer,
  sellerPkHex: string,
  sellerAddress: string,
  change: Partial<ConstructorParameters<typeof BuyerChannel>[0]> = {},
): BuyerChannel {
  return new BuyerChannel({
    signer: buyer,
    buyer: buyer.stellarAddress,
    seller: { address: sellerAddress, ed25519PkHex: sellerPkHex },
    domain,
    maxAmountStroops: 1_000_000n,
    deadlineLedger: ledger.sequence + 60,
    sessionTtlLedgers: 5_000,
    reserveNonce: 0n,
    ...change,
  });
}

let nextRequest = 0;
export function ask(text: string, change: Partial<CanonicalInferRequest> = {}): CanonicalInferRequest {
  nextRequest += 1;
  return {
    request_id: `request-${nextRequest.toString().padStart(6, "0")}`,
    service_id: MODEL,
    messages: [{ role: "user", content: [{ type: "text", text }] }],
    max_output_tokens: 256,
    ...change,
  };
}

export async function readAll(events: AsyncIterable<StreamEvent>) {
  const all: StreamEvent[] = [];
  for await (const event of events) all.push(event);
  const text = all.map((event) => (event.type === "delta" && "text" in event ? event.text : "")).join("");
  const receipt = all.flatMap((event) => (event.type === "receipt" ? [event.receipt] : []))[0];
  return { all, text, receipt, types: all.map((event) => event.type) };
}

export async function waitFor(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const giveUpAt = Date.now() + 5_000;
  while (!(await condition())) {
    if (Date.now() > giveUpAt) throw new Error(`Waited too long until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export interface Market {
  ledger: InMemoryLedger;
  clock: { now: number };
  directory: DirectoryServer;
  directoryUrl: string;
  discovery: DirectoryDiscoveryAdapter;
  model: MockModel;
  node: StarcastNode;
  seller: Ed25519Signer;
  logs: string[];
  connection: SellerConnection;
}

/** A directory and one seller node behind its tunnel, all on the loopback interface. */
export async function startMarket(
  t: TestContext,
  options: { directory?: Partial<DirectoryOptions>; node?: Partial<StarcastNodeOptions>; ledger?: InMemoryLedger } = {},
): Promise<Market> {
  const ledger = options.ledger ?? createLedger();
  const clock = { now: Date.now() };
  const now = () => clock.now;
  const logs: string[] = [];
  const log = (message: string) => void logs.push(message);
  const directory = new DirectoryServer({
    chain: "stellar-testnet",
    allowUnprobed: true,
    allowLocalEndpoints: true,
    probeTickMs: 0,
    now,
    log,
    ...options.directory,
  });
  const directoryUrl = await directory.listen();
  const seller = Ed25519Signer.random();
  const model = new MockModel();
  const node = new StarcastNode({
    signer: seller,
    settlement: ledger.adapterFor(seller.stellarAddress),
    plugins: [model],
    directoryUrl,
    now,
    log,
    ...options.node,
  });
  await node.start();
  t.after(async () => {
    await node.stop({ settle: false, drainMs: 0 });
    await directory.close();
  });
  const discovery = new DirectoryDiscoveryAdapter(directoryUrl, { allowLocalEndpoints: true, now });
  await waitFor(() => logs.some((line) => line.includes("in the directory")), "the manifest is published");
  const connection = new SellerConnection(
    new HttpSellerTransport(node.publicUrl ? `${node.publicUrl}/v1` : `${directoryUrl}/v1/route/${node.sellerId}`),
  );
  return { ledger, clock, directory, directoryUrl, discovery, model, node, seller, logs, connection };
}
