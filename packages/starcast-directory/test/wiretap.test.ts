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
  AUTH_HEADER,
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
  type RequestAuth,
  ResponseHasher,
  type SellerCandidate,
  SellerResponseError,
  type SignedReceipt,
  type StreamEvent,
  type Usage,
  type X25519KeyPair,
  ZERO_USAGE,
  decodeHeaderJson,
  decryptErrorDetails,
  deriveE2eeKeys,
  encodeE2eeHeader,
  encodeHeaderJson,
  generateX25519KeyPair,
  nanodollarsToStroopsCeil,
  readTextBody,
  receiptHashHex,
  sha256Hex,
  turnNanodollars,
  usageHashHex,
  verifyReceipt,
} from "@starcast/protocol";
import { WebSocket, WebSocketServer } from "ws";
import { type SellerPlugin, StarcastNode, type StarcastNodeOptions } from "../../starcast-node/src/index.js";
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

  /** The requests that were seen, in their order. */
  get requests(): (DirectoryFrame & { type: "request" })[] {
    return this.frames
      .map((text) => JSON.parse(text) as Frame)
      .flatMap((frame) => (frame.type === "request" ? [frame] : []));
  }

  get inferHeaders(): Record<string, string>[] {
    return this.requests.flatMap(({ op, headers }) => (op === "infer" ? [headers] : []));
  }

  /** The body of the node's last answer, as the node sent it. */
  get lastReply(): string {
    const frames = this.frames.map((text) => JSON.parse(text) as Frame);
    const { id } = frames.filter((frame) => frame.type === "response_head").at(-1)!;
    return frames.flatMap((frame) => (frame.type === "response_chunk" && frame.id === id ? [frame.data] : [])).join("");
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
  /** Given to every prompt, in one piece, in place of the usual answer. */
  verdict: string | null = null;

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
    const pieces = this.verdict ? [this.verdict] : answer(prompt).match(/\S+\s*/g)!;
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
async function start(t: TestContext, options: { now?: () => number; node?: Partial<StarcastNodeOptions> } = {}) {
  const now = options.now ? { now: options.now } : {};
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
    ...now,
  });
  tap.directoryUrl = await directory.listen();
  t.after(() => directory.close());

  const model = new Model();
  const signer = Ed25519Signer.random();
  const settlement = ledger.adapterFor(signer.stellarAddress);
  const node = new StarcastNode({ signer, settlement, plugins: [model], directoryUrl: publicUrl, log, ...now, ...options.node });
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
  return { ledger, shopper, tap, logs, directory, node, model, signer, discovery, find, open };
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

/** Lets only the first events of a reply through, and then its regular end. */
function cutAfter(kept: number): (frame: Frame) => Frame {
  let count = 0;
  return (frame) => {
    if (frame.type !== "response_chunk" || !frame.data.startsWith("event: e2ee")) return frame;
    const events = frame.data.split("\n\n").filter(Boolean).filter(() => count++ < kept);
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
    ["request header stripped", withoutHeader("request"), { status: 401, code: "invalid_auth" }],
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
  // Every event that does arrive is genuine, so only the missing receipt tells.
  for (const kept of [1, 3]) {
    const channel = open(seller);
    const received: StreamEvent[] = [];
    tap.change = cutAfter(kept);
    await assert.rejects(async () => {
      for await (const event of await channel.infer(connection, ask("Where do we hide them?"), pricing)) received.push(event);
    }, /The reply ended before a receipt arrived/);
    assert.deepEqual([received.length, channel.voucher], [kept, null]);
  }
  tap.change = honest;
  const last = await readAll(await open(seller).infer(connection, ask("Where do we hide them?"), pricing));
  assert.equal(last.at(-1)!.type, "receipt", "untouched it works");
});

// --- What can still be worked out ----------------------------------------------

/**
 * Tries replies of one piece against the hash in the voucher. All else in the receipt is known to
 * whoever carries the frames, or has only a few possible values. `hashKey` is what they do not have.
 */
function guessReply(tap: Tap, spec: OfferingSpec, sellerPk: string, guesses: string[], hashKey?: Uint8Array) {
  const { requests } = tap;
  const decode = (value: string) => JSON.parse(Buffer.from(value, "base64url").toString());
  const auth = decode(requests.find(({ op }) => op === "infer")!.headers["x-starcast-auth"]!);
  const { voucher } = JSON.parse(requests.find(({ op }) => op === "voucher")!.body);
  const usages = Array.from({ length: 40 * 10 }, (_, i): Usage => ({
    ...ZERO_USAGE,
    input_tokens: i % 40,
    output_tokens: Math.floor(i / 40),
  }));
  const usage = usages.find((candidate) => usageHashHex(candidate) === voucher.usage_hash);
  assert.ok(usage, "the token counts are no secret");
  const cost = turnNanodollars(usage, spec.pricing_nusd);
  const hits: string[] = [];
  const nowUnix = Math.floor(Date.now() / 1_000);
  for (const text of guesses) {
    const hasher = new ResponseHasher(hashKey);
    hasher.add({ type: "delta", text });
    const receipt: SignedReceipt = {
      receipt_version: 1,
      request_id: auth.request_id,
      channel_id: auth.channel_id,
      seller_ed25519_pk: sellerPk,
      service_id: spec.service_id,
      seq: "1",
      usage,
      pricing_nusd: spec.pricing_nusd,
      turn_nusd: String(cost),
      cumulative_nusd: String(cost),
      cumulative_amount_stroops: String(nanodollarsToStroopsCeil(cost)),
      request_hash: auth.request_hash,
      response_hash: hasher.digestHex(),
      finish_reason: "stop",
      issued_at_unix: 0,
      sig: "",
    };
    for (let age = 0; age <= 3; age++) {
      if (receiptHashHex({ ...receipt, issued_at_unix: nowUnix - age }) === voucher.receipt_hash) hits.push(text);
    }
  }
  return hits;
}

test("a short reply cannot be guessed from the voucher that pays for it", async (t) => {
  const { tap, directory, model, signer, discovery, find, open } = await start(t);
  await directory.runDueProbes();
  const seller = (await find())!;
  const connection = discovery.dial(seller);
  const { pricing_nusd: pricing } = offering(MODEL);
  const pins = Array.from({ length: 10_000 }, (_, pin) => String(pin).padStart(4, "0"));

  /** Buys one reply and then plays the directory, which has only the frames and the manifest. */
  const attack = async (secret: string, guesses: string[], encrypts: boolean) => {
    model.verdict = secret;
    tap.frames.length = 0;
    const channel = open(seller, encrypts);
    const prepared = channel.prepareInfer(ask("What is the PIN?"), pricing);
    const events = await readAll(await connection.infer(prepared));
    const last = events.at(-1)!;
    assert.ok(last.type === "receipt");
    channel.acceptReceipt(last.receipt);
    await channel.pay(connection);
    const guess = (hashKey?: Uint8Array) => guessReply(tap, seller.offering, signer.publicKeyHex, guesses, hashKey);
    return { blind: guess(), withKey: prepared.e2ee && guess(prepared.e2ee.keys.hashKey) };
  };

  assert.deepEqual(await attack("7391", pins, false), { blind: ["7391"], withKey: undefined }, "the attack works");
  // With the buyer's key it still does, so all the rest was guessed right and only the key is missing.
  assert.deepEqual(await attack("7391", pins, true), { blind: [], withKey: ["7391"] });
  for (const secret of ["yes", "no"]) {
    assert.deepEqual(await attack(secret, ["yes", "no"], true), { blind: [], withKey: [secret] });
  }
});

test("unpaid receipts do not pass the tunnel in plain text, neither for infer nor for close", async (t) => {
  const { tap, directory, model, discovery, find, open } = await start(t);
  await directory.runDueProbes();
  const seller = (await find())!;
  const connection = discovery.dial(seller);
  const { pricing_nusd: pricing } = offering(MODEL);
  const shows = /"receipts":\[|"service_id"|"response_hash"|"usage"|Secret-/;

  for (const encrypts of [true, false]) {
    model.takeSecrets();
    tap.frames.length = 0;
    const channel = open(seller, encrypts);
    // Four turns are served before the seller wants to be paid.
    for (let i = 0; i < 4; i++) {
      await readAll(await connection.infer(channel.prepareInfer(ask("Where do we hide the orchids?"), pricing)));
    }
    for (const refused of [
      () => connection.infer(channel.prepareInfer(ask("And the roses?"), pricing)),
      () => channel.close(connection),
    ]) {
      if (!encrypts) tap.frames.length = 0;
      await assert.rejects(refused(), (err) => {
        assert.ok(err instanceof SellerResponseError && err.code === "voucher_required");
        assert.equal((err.details.receipts as unknown[]).length, 4, "the buyer gets them");
        return true;
      });
      if (encrypts) assert.doesNotMatch(tap.seen, shows);
      else assert.match(tap.seen, shows, "the tap works");
    }
  }
});

test("a key that the buyer did not sign for gets nothing out of the seller, neither for close nor for infer", async (t) => {
  const sellerKeys = generateX25519KeyPair();
  let derived = 0;
  const e2ee: X25519KeyPair = {
    publicKeyHex: sellerKeys.publicKeyHex,
    deriveSharedSecret(peer) {
      derived += 1;
      return sellerKeys.deriveSharedSecret(peer);
    },
  };
  const { tap, directory, model, signer, discovery, find, open } = await start(t, { node: { e2ee } });
  await directory.runDueProbes();
  const seller = (await find())!;
  const connection = discovery.dial(seller);
  const { pricing_nusd: pricing } = offering(MODEL);
  const honest = tap.change;

  const thief = generateX25519KeyPair();
  const thiefHeader = encodeE2eeHeader(thief.publicKeyHex, sellerKeys.publicKeyHex);
  /** What the thief reads of the seller's last answer. Null if none of it was encrypted for anybody. */
  const loot = (): object | null => {
    const { error } = JSON.parse(tap.lastReply);
    if (!error.e2ee) return null;
    const auth = decodeHeaderJson(tap.requests.at(-1)!.headers[AUTH_HEADER]!, AUTH_HEADER) as RequestAuth;
    const turn = { channelIdHex: auth.channel_id, requestId: auth.request_id };
    const { errKey } = deriveE2eeKeys({
      sharedSecret: thief.deriveSharedSecret(sellerKeys.publicKeyHex),
      buyerPkHex: thief.publicKeyHex,
      sellerPkHex: sellerKeys.publicKeyHex,
      ...turn,
    });
    return decryptErrorDetails(errKey, { ...turn, sellerEd25519Pk: signer.publicKeyHex }, error.code, error.e2ee);
  };

  /** Puts `value` in place of the encryption header, or takes it off, and makes the hash fit if asked to. */
  const meddle = (value: string | undefined, fixesHash: boolean) => (frame: Frame): Frame => {
    if (frame.type !== "request") return frame;
    const { [E2EE_HEADER]: _original, ...headers } = frame.headers;
    if (value !== undefined) headers[E2EE_HEADER] = value;
    if (fixesHash) {
      const { e2ee_hash: _hash, ...auth } = decodeHeaderJson(headers[AUTH_HEADER]!, AUTH_HEADER) as RequestAuth;
      const hash = value === undefined ? {} : { e2ee_hash: sha256Hex(value) };
      headers[AUTH_HEADER] = encodeHeaderJson({ ...auth, ...hash });
    }
    return { ...frame, headers };
  };

  for (const encrypts of [true, false]) {
    const channel = open(seller, encrypts);
    // Four turns are served before the seller wants to be paid, so that a refusal lists their receipts.
    for (let i = 0; i < 4; i++) {
      await readAll(await connection.infer(channel.prepareInfer(ask("Where do we hide the orchids?"), pricing)));
    }
    const close = () => channel.close(connection);
    const infer = () => connection.infer(channel.prepareInfer(ask("And the roses?"), pricing));
    const attacks: [what: string, value: string | undefined][] = encrypts
      ? [["swapped", thiefHeader], ["stripped", undefined]]
      : [["injected", thiefHeader]];
    for (const [what, value] of attacks) {
      for (const fixesHash of [false, true]) {
        for (const call of [close, infer]) {
          const label = `${what} on ${call.name}${fixesHash ? ", and the hash with it" : ""}`;
          const before = [derived, model.requests.length];
          tap.change = meddle(value, fixesHash);
          const refusal = await call().then(() => null, (err: unknown) => err);
          assert.equal(loot(), null, label);
          assert.ok(refusal instanceof SellerResponseError, `${label}: ${refusal}`);
          // Without header and hash, what is left of an encrypted `infer` is a plain one with a bad body.
          const isBadBody = value === undefined && fixesHash && call === infer;
          const expected = isBadBody ? [400, "invalid_request"] : [401, "invalid_auth"];
          assert.deepEqual([refusal.status, refusal.code], expected, label);
          assert.doesNotMatch(tap.lastReply, /receipt|e2ee"/, label);
          assert.deepEqual([derived, model.requests.length], before, `${label}: nothing is decrypted or served`);
        }
      }
    }

    // Left alone, the same call gets the receipts to the buyer, who pays them.
    tap.change = honest;
    await assert.rejects(close(), (err) => {
      assert.ok(err instanceof SellerResponseError && err.code === "voucher_required", String(err));
      const receipts = err.details.receipts as SignedReceipt[];
      assert.equal(receipts.length, 4);
      for (const receipt of receipts) channel.acceptReceipt(receipt);
      return true;
    });
    if (encrypts) assert.throws(loot, E2eeError, "they are not for the thief");
    await channel.pay(connection);
    assert.equal((await close()).status, "settled");
  }
});

test("a seller cannot tell a probe from a buyer by its headers", async (t) => {
  const { tap, directory, find, discovery, open } = await start(t);
  const shapes = () =>
    tap.requests.map((frame) => ({
      op: frame.op,
      fields: Object.keys(frame),
      headers: Object.keys(frame.headers),
      formats: [frame.headers.accept, frame.headers["content-type"]],
    }));
  await directory.runDueProbes();
  const probe = shapes();
  assert.deepEqual(probe.map(({ op }) => op), ["infer", "voucher", "infer", "voucher", "close"]);
  assert.ok(probe.every(({ op, headers }) => op === "voucher" || headers.includes(E2EE_HEADER)));

  const seller = (await find())!;
  const connection = discovery.dial(seller);
  tap.frames.length = 0;
  const channel = open(seller);
  for (const request of [askForTool(), ask("Hello")]) {
    await readAll(await channel.infer(connection, request, offering(MODEL).pricing_nusd));
  }
  await channel.close(connection);
  assert.deepEqual(shapes(), probe);
});

test("a seller that keeps refusing the key it publishes is soon off the list", async (t) => {
  const clock = { now: Date.now() };
  const keys = generateX25519KeyPair();
  let isBroken = false;
  // Once broken, every manifest has a new key, and none of them is the one it then wants.
  const e2ee = {
    get publicKeyHex() {
      return isBroken ? generateX25519KeyPair().publicKeyHex : keys.publicKeyHex;
    },
    deriveSharedSecret: keys.deriveSharedSecret,
  };
  const { directory, node, signer, find } = await start(t, { now: () => clock.now, node: { e2ee } });
  const quality = () => directory.quality.get(signer.publicKeyHex, MODEL);
  await directory.runDueProbes();
  assert.ok(await find(), "listed while its key works");

  isBroken = true;
  const brokenSince = clock.now;
  const { maxIntervalMs, retryMs, maxBusyMs } = directory.quality.policy;
  clock.now += maxIntervalMs;
  const firstRefusal = clock.now;
  const failedAt: number[] = [];
  while (quality().status === "listed" && clock.now - firstRefusal < maxBusyMs) {
    await node.heartbeat();
    await directory.runDueProbes();
    if (quality().lastFailure) failedAt.push((clock.now - firstRefusal) / 60_000);
    clock.now += retryMs;
  }
  assert.deepEqual([quality().status, quality().lastFailure], ["suspended", "unreachable"]);
  assert.deepEqual(failedAt, [6, 8, 10], "minutes since the first refusal: some to publish a new key, and no more");
  assert.ok(clock.now - brokenSince < maxBusyMs);

  // It is let back in once its key works.
  isBroken = false;
  for (let i = 0; i < 2; i++) {
    clock.now += directory.quality.policy.cooldownMs;
    await node.heartbeat();
    await directory.runDueProbes();
  }
  assert.equal(quality().status, "listed");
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
