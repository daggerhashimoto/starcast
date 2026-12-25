/**
 * What the directory gets to see. Every frame between the tunnel broker and a real node passes a tap
 * that keeps it, and that can change it as a hostile directory or proxy would.
 */

import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import {
  BuyerChannel,
  type CanonicalInferRequest,
  DirectoryDiscoveryAdapter,
  type DirectoryFrame,
  E2EE_HEADER,
  E2eeError,
  Ed25519Signer,
  type NodeFrame,
  type OfferingSpec,
  type PluginEvent,
  type SellerCandidate,
  type StreamEvent,
  generateX25519KeyPair,
  readTextBody,
  verifyReceipt,
} from "@starcast/protocol";
import { WebSocket, WebSocketServer } from "ws";
import { type SellerPlugin, StarcastNode } from "../../starcast-node/src/index.js";
import { DirectoryServer, SecretShopper } from "../src/index.js";
import { domain, fundedShopper, manifest, offering, sleep } from "./support.js";

type Frame = DirectoryFrame | NodeFrame;

/** Stands between node and directory. Each takes it for the other. */
class Tap {
  readonly frames: string[] = [];
  /** What is passed on in place of a frame. */
  change: (frame: Frame) => Frame = (frame) => frame;
  directoryUrl = "";
  readonly #http = createServer(async (request, response) => {
    // Manifests are public and signed, so they only pass through.
    const init = { method: request.method!, headers: { "content-type": "application/json" } };
    const reply = await fetch(this.directoryUrl + request.url, { ...init, body: await readTextBody(request, 1e6) });
    response.writeHead(reply.status, { "content-type": "application/json" });
    response.end(await reply.text());
  });
  readonly #sockets = new WebSocketServer({ server: this.#http });

  constructor() {
    this.#sockets.on("connection", (node, { url }) => {
      const directory = new WebSocket(`${this.directoryUrl.replace("http", "ws")}${url}`);
      for (const [from, to] of [[node, directory], [directory, node]] as const) {
        from.on("message", (data) => {
          const text = data.toString();
          this.frames.push(text);
          to.send(JSON.stringify(this.change(JSON.parse(text))));
        });
        from.on("close", () => to.terminate());
        from.on("error", () => to.terminate());
      }
    });
  }

  async listen(t: TestContext): Promise<string> {
    this.#http.listen(0, "127.0.0.1");
    await once(this.#http, "listening");
    t.after(() => {
      for (const client of this.#sockets.clients) client.terminate();
      this.#http.closeAllConnections();
      this.#http.close();
    });
    return `http://127.0.0.1:${(this.#http.address() as AddressInfo).port}`;
  }

  /** The requests for a reply that were seen. */
  get inferHeaders(): Record<string, string>[] {
    return this.frames
      .map((text) => JSON.parse(text) as Frame)
      .flatMap((frame) => (frame.type === "request" && frame.op === "infer" ? [frame.headers] : []));
  }

  /** All frames as they were, and again with their bodies unpacked and their headers decoded. */
  get seen(): string {
    const unpacked = this.frames.flatMap((text) => {
      const { headers = {}, body = "", data = "" } = JSON.parse(text);
      const decoded = Object.values<string>(headers).map((value) => Buffer.from(value, "base64url").toString());
      return [body, data, ...decoded];
    });
    return [...this.frames, ...unpacked].join("\n");
  }
}

const MODEL = "Secret-Org/Secret-Model-8B";

/** Passes every probe, and answers anything else with the prompt and one more word. */
class Model implements SellerPlugin {
  readonly name = "model";
  readonly requests: CanonicalInferRequest[] = [];
  /** Each piece of text and all tool arguments that were sent. */
  readonly sent: string[] = [];

  async health() {
    return { ok: true, queue_depth: 0 };
  }

  async offerings(): Promise<OfferingSpec[]> {
    return [offering(MODEL)];
  }

  async *infer(request: CanonicalInferRequest): AsyncGenerator<PluginEvent> {
    this.requests.push(request);
    const usage = { input_tokens: 9, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 };
    const prompt = promptOf(request);
    const [tool] = request.tools ?? [];
    if (tool) {
      const [, quantity, sku, express] = /wants (\d+) of item (\S+) (without|with) /.exec(prompt)!;
      const args = JSON.stringify({ sku, quantity: Number(quantity), express: express === "with" });
      this.sent.push(args);
      yield { type: "delta", tool_call: { index: 0, id: "call_1", name: tool.name, arguments: args } };
      yield { type: "usage", ...usage, output_tokens: 20 };
      yield { type: "done", finish_reason: "tool_calls" };
      return;
    }
    const pieces = answer(prompt).match(/\S+\s*/g)!;
    this.sent.push(...pieces);
    for (const text of pieces) yield { type: "delta", text };
    yield { type: "usage", ...usage, output_tokens: pieces.length };
    yield { type: "done", finish_reason: "stop" };
  }

  /** Everything between buyer and model since the last call, as it would look in JSON. */
  takeSecrets(): string[] {
    const requests = this.requests.splice(0);
    const tools = requests.flatMap((request) => request.tools ?? []);
    const texts = [
      ...requests.map(promptOf),
      ...tools.flatMap(({ name, description = name }) => [name, description]),
      ...this.sent.splice(0),
    ];
    return [MODEL, ...new Set(texts.map((text) => JSON.stringify(text)))];
  }
}

function promptOf(request: CanonicalInferRequest): string {
  const block = request.messages.at(-1)!.content[0]!;
  return block.type === "text" ? block.text : "";
}

function answer(prompt: string): string {
  if (prompt.startsWith("Repeat this sentence")) return Array(8).fill(prompt.split("\n")[1]).join("\n");
  const [from, to] = [...prompt.matchAll(/\d+/g)].map(Number);
  if (from === undefined || to === undefined) return `${prompt} Persimmon.`;
  return Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => from + (from < to ? i : -i)).join(" ");
}

/** A directory that probes, a node behind its tunnel, and the tap between them. */
async function start(t: TestContext) {
  const { ledger, options: shopper } = fundedShopper();
  const tap = new Tap();
  // The node signs the name it dials, so the directory has to go by the name of the tap.
  const publicUrl = await tap.listen(t);
  const logs: string[] = [];
  const log = (line: string) => void logs.push(line);
  const directory = new DirectoryServer({
    chain: "stellar-testnet",
    publicUrl,
    probeTickMs: 0,
    reclaimTickMs: 0,
    shopper,
    log,
  });
  tap.directoryUrl = await directory.listen();
  t.after(() => directory.close());

  const model = new Model();
  const signer = Ed25519Signer.random();
  const settlement = ledger.adapterFor(signer.stellarAddress);
  const node = new StarcastNode({ signer, settlement, plugins: [model], directoryUrl: publicUrl, log });
  await node.start();
  t.after(() => node.stop({ settle: false, drainMs: 0 }));
  for (let waits = 0; !logs.some((line) => line.includes("in the directory")); waits++) {
    assert.ok(waits < 1_000, logs.join("\n"));
    await sleep(5);
  }
  // An offering is due from the first time it is looked up, which must not be during `runDueProbes`.
  directory.quality.dueAt(signer.publicKeyHex, MODEL);

  const discovery = new DirectoryDiscoveryAdapter(tap.directoryUrl);
  const find = async (): Promise<SellerCandidate | undefined> => (await discovery.query({ model: MODEL }))[0];
  const open = ({ manifest: { seller_address: address, encryption_x25519_pk }, seller_id }: SellerCandidate, encrypts = true) => {
    const buyer = Ed25519Signer.random();
    ledger.deposit(buyer.stellarAddress, buyer.publicKeyHex, 50_000_000n);
    return new BuyerChannel({
      signer: buyer,
      buyer: buyer.stellarAddress,
      seller: { address, ed25519PkHex: seller_id, encryptionX25519PkHex: encrypts ? encryption_x25519_pk : undefined },
      domain,
      maxAmountStroops: 1_000_000n,
      deadlineLedger: ledger.sequence + 60,
      sessionTtlLedgers: 5_000,
      reserveNonce: 0n,
    });
  };
  return { ledger, shopper, tap, logs, directory, model, signer, discovery, find, open };
}

let nextRequest = 0;
const ask = (text: string, change: Partial<CanonicalInferRequest> = {}): CanonicalInferRequest => ({
  request_id: `wiretap-${nextRequest++}`,
  service_id: MODEL,
  messages: [{ role: "user", content: [{ type: "text", text }] }],
  max_output_tokens: 256,
  ...change,
});
const askForTool = () =>
  ask("A customer wants 7 of item ORCHID-GAMMA with express shipping.", {
    tools: [{ name: "reserve_orchids", description: "Sets flowers aside.", parameters: { type: "object" } }],
  });

async function readAll(events: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const all: StreamEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

test("the tunnel carries probes and whole paid turns without showing prompt, reply, tools or model", async (t) => {
  const { ledger, tap, logs, directory, model, signer, discovery, find, open } = await start(t);
  const { pricing_nusd: pricing } = offering(MODEL);
  const hidden = () => {
    const secrets = model.takeSecrets();
    const { seen } = tap;
    return { secrets, shown: secrets.filter((secret) => seen.includes(secret)) };
  };

  // The admission probe is a buyer like any other.
  assert.equal(await find(), undefined, "not listed before its probe");
  await directory.runDueProbes();
  assert.equal(directory.quality.get(signer.publicKeyHex, MODEL).score, 1, logs.join("\n"));
  const seller = (await find())!;
  assert.match(seller.manifest.encryption_x25519_pk!, /^[0-9a-f]{64}$/);
  assert.equal(model.requests.length, 2);
  const probe = hidden();
  assert.ok(probe.secrets.includes('"record_order"') && probe.secrets.length > 10);
  assert.deepEqual(probe.shown, []);

  // And so is everybody else.
  const connection = discovery.dial(seller);
  const buyAll = async (channel: BuyerChannel) => {
    const chat = await readAll(await channel.infer(connection, ask("Where do we hide the orchids?"), pricing));
    const call = await readAll(await channel.infer(connection, askForTool(), pricing));
    const receipts = [chat, call].map((events) => events.at(-1)!);
    for (const event of receipts) assert.ok(event.type === "receipt" && verifyReceipt(event.receipt));
    const text = chat.map((event) => (event.type === "delta" && "text" in event ? event.text : "")).join("");
    assert.equal(text, "Where do we hide the orchids? Persimmon.");
    assert.ok(call.some((event) => event.type === "delta" && "tool_call" in event && event.tool_call.arguments?.includes("ORCHID-GAMMA")));
    const { cumulativeAmountStroops: owed, seq } = channel.voucher!;
    const { status, spent_stroops } = await channel.close(connection);
    assert.deepEqual([seq, status, spent_stroops], [2n, "settled", String(owed)]);
    assert.equal(ledger.getChannel(channel.channelIdHex)!.status, "closed");
  };
  await buyAll(open(seller));
  const turns = hidden();
  assert.ok(turns.secrets.includes('"Persimmon."') && turns.secrets.includes('"reserve_orchids"'));
  assert.deepEqual(turns.shown, []);
  assert.doesNotMatch(tap.seen, /orchid|persimmon|secret-/i);
  assert.equal(tap.inferHeaders.length, 4);
  assert.ok(tap.inferHeaders.every((headers) => headers[E2EE_HEADER]));

  // The tap works: without encryption the same turns show all of it.
  tap.frames.length = 0;
  await buyAll(open(seller, false));
  const plain = hidden();
  assert.deepEqual(plain.shown, plain.secrets);
});

/** Changes the n-th event of a reply, counted from 0, or takes it out. */
function onEvent(nth: number, change: (event: { ct: string }) => object | null): (frame: Frame) => Frame {
  let count = 0;
  return (frame) => {
    if (frame.type !== "response_chunk" || !frame.data.startsWith("event: e2ee")) return frame;
    const events = frame.data.split("\n\n").filter(Boolean).flatMap((text) => {
      if (count++ !== nth) return [text];
      const changed = change(JSON.parse(text.split("\ndata: ")[1]!));
      return changed ? [`event: e2ee\ndata: ${JSON.stringify(changed)}`] : [];
    });
    return { ...frame, data: events.map((text) => `${text}\n\n`).join("") };
  };
}

function withoutHeader(type: "request" | "response_head"): (frame: Frame) => Frame {
  return (frame) => {
    if (frame.type !== type) return frame;
    const { [E2EE_HEADER]: _stripped, ...headers } = frame.headers;
    return { ...frame, headers };
  };
}

function flipBit(ct: string): string {
  const raw = Buffer.from(ct, "base64");
  raw[0]! ^= 1;
  return raw.toString("base64");
}

test("whatever is changed on the way, the buyer notices and pays nothing, and the seller is not listed", async (t) => {
  const { tap, directory, model, signer, discovery, find, open } = await start(t);
  const { pricing_nusd: pricing } = offering(MODEL);
  const honest = tap.change;

  tap.change = withoutHeader("response_head");
  await directory.runDueProbes();
  const { status, score } = directory.quality.get(signer.publicKeyHex, MODEL);
  assert.deepEqual([status, score, await find()], ["pending", 0, undefined], "the shopper is no softer than a buyer");
  tap.change = honest;
  directory.quality.record(signer.publicKeyHex, MODEL, { score: 1, failure: null, ttftMs: 1, tokensPerSec: 50 });
  const seller = (await find())!;
  const connection = discovery.dial(seller);

  const cases: [string, (frame: Frame) => Frame, object | typeof E2eeError][] = [
    ["reply header stripped", withoutHeader("response_head"), E2eeError],
    ["first event changed", onEvent(0, (event) => ({ ...event, ct: flipBit(event.ct) })), E2eeError],
    ["later event changed", onEvent(3, (event) => ({ ...event, ct: flipBit(event.ct) })), E2eeError],
    ["event taken out", onEvent(1, () => null), E2eeError],
    ["event replaced by plain text", onEvent(2, () => ({ type: "delta", text: "Buy now" })), E2eeError],
    ["request header stripped", withoutHeader("request"), { status: 400, code: "invalid_request" }],
  ];
  for (const [what, change, error] of cases) {
    const channel = open(seller);
    const before = model.requests.length;
    const received: StreamEvent[] = [];
    tap.change = change;
    await assert.rejects(async () => {
      for await (const event of await channel.infer(connection, ask("Where do we hide them?"), pricing)) received.push(event);
    }, error, what);
    assert.equal(channel.voucher, null, what);
    assert.ok(!JSON.stringify(received).includes("Buy now"), what);
    assert.equal(model.requests.length - before, what === "request header stripped" ? 0 : 1, what);
  }
  tap.change = honest;
  const last = await readAll(await open(seller).infer(connection, ask("Where do we hide them?"), pricing));
  assert.equal(last.at(-1)!.type, "receipt", "untouched it works");
});

test("a manifest from before the seller's last start is no failed probe", async (t) => {
  const { shopper, signer, model, discovery, directory, find } = await start(t);
  await directory.runDueProbes();
  const connection = discovery.dial((await find())!);
  const stale = manifest(signer, [offering(MODEL)], { encryption_x25519_pk: generateX25519KeyPair().publicKeyHex });
  const before = model.requests.length;
  assert.equal(await new SecretShopper(shopper).probe(connection, stale, offering(MODEL)), "busy");
  assert.equal(model.requests.length, before);
});
