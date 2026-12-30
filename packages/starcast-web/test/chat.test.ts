/** Chats over the real session and seller: streaming, receipts, what is stored, and what goes wrong. */

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { ChannelRecords } from "../src/lib/channel_records.js";
import { ChatHistory } from "../src/lib/chat_history.js";
import { ChatEngine, type ChatMessage, type FreeTurnOptions, buildRequest, toChatError } from "../src/lib/chat.js";
import { DirectoryClient, type DirectoryOffering } from "../src/lib/directory.js";
import { Ed25519Signer } from "../src/lib/ed25519.js";
import { E2eeError } from "../src/lib/e2ee.js";
import { InsufficientFundsError, NetworkError, WalletSetupError } from "../src/lib/errors.js";
import { FreeRelay, type RelayModel } from "../src/lib/free_relay.js";
import { BuyerSession } from "../src/lib/session.js";
import { StarcastLedger } from "../src/lib/soroban.js";
import { MODEL, MemoryStorage, type TestSeller, jsonError, offering, waitFor } from "./support.js";
import { FakeTestnet, config } from "./testnet.js";

let net: FakeTestnet;
let storage: MemoryStorage;
let seller: TestSeller;
let target: DirectoryOffering;
let session: BuyerSession;
let chats: ChatEngine;

beforeEach(async () => {
  net = new FakeTestnet();
  globalThis.fetch = net.fetch as typeof fetch;
  storage = new MemoryStorage();
  const directory = new DirectoryClient(config, net.fetch);
  const ledger = new StarcastLedger(config, { fetch: net.fetch, sleep: async () => {} });
  const signer = await Ed25519Signer.random();
  const address = signer.stellarAddress;
  net.fund(address);
  net.ledger.deposit(address, signer.publicKeyHex, 2_000_000n);
  net.ledger.approveModule(address);
  seller = net.addSeller();
  target = (await directory.getOfferings()).offerings[0]!;
  const records = new ChannelRecords(storage);
  session = new BuyerSession({ config, address, signer, ledger, directory, records, fetch: net.fetch });
  chats = new ChatEngine({ storage });
});

let chatKey: Promise<CryptoKey> | undefined;
/** The same key each time, as in the database of one browser. */
async function memoryKeys() {
  chatKey ??= crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const key = await chatKey;
  return { get: async () => key, getOrCreate: async () => key };
}

const active = () => chats.getSnapshot().threads.find((t) => t.id === chats.getSnapshot().activeThreadId)!;
const last = () => active().messages.at(-1)!;
const send = (text: string) => chats.sendMessage(session, target, text);

describe("a turn", () => {
  test("ends with the whole reply and its paid receipt", async () => {
    await send("  hello there  ");
    const [question, reply] = active().messages;
    assert.equal(question!.text, "hello there");
    assert.equal(question!.role, "user");
    assert.equal(reply!.text, "You said: hello there");
    assert.equal(reply!.status, "complete");
    assert.equal(reply!.finishReason, "stop");
    assert.equal(reply!.encrypted, true);
    assert.equal(reply!.model, MODEL);
    const { receipt } = reply!;
    // 2 tokens in at 80 and 4 out at 240 nanodollars.
    assert.equal(receipt!.turnCostUsdc, 0.00000112);
    assert.equal(receipt!.usage.output_tokens, 4);
    assert.equal(receipt!.sellerAddress, seller.signer.stellarAddress);
    assert.match(receipt!.receiptHash, /^[0-9a-f]{64}$/);
    assert.equal(net.ledger.getChannel(receipt!.channelId)!.status, "active");
    assert.equal(chats.getSnapshot().streamingThreadId, null);
  });

  test("shows the reply while it grows, and thoughts apart from it", async () => {
    seller.model.behaviour = "reasons";
    const seen: ChatMessage[] = [];
    chats.subscribe(() => {
      if (chats.getSnapshot().activeThreadId) seen.push(last());
    });
    await send("hello");
    assert.equal(seen[0]!.status, "streaming");
    assert.equal(seen[0]!.text, "");
    assert.equal(last().reasoning, "Let me think. ");
    assert.equal(last().text, "You said: hello");
  });

  test("remembers what was said before", async () => {
    await send("one");
    await send("two");
    const { request } = buildRequest(offering, active().messages, "three");
    assert.deepEqual(
      request.messages.map((m) => [m.role, m.content[0]!.text]),
      [
        ["user", "one"],
        ["assistant", "You said: one"],
        ["user", "two"],
        ["assistant", "You said: two"],
        ["user", "three"],
      ],
    );
    assert.deepEqual(seller.model.prompts, ["one", "two"]);
  });

  test("can be stopped, and the next one pays for it", async () => {
    seller.model.behaviour = "hangs";
    const turn = send("tell me more");
    await waitFor(() => last()?.text !== undefined && last().text.length > 0, "the reply began");
    assert.equal(chats.getSnapshot().streamingThreadId, active().id);
    // One at a time.
    await send("too early");
    assert.equal(active().messages.length, 2);
    chats.stopGeneration();
    await turn;
    assert.equal(last().status, "stopped");
    assert.equal(last().receipt, null);
    assert.equal(last().error, null);
    seller.model.behaviour = "good";
    await send("again");
    assert.equal(last().status, "complete");
  });

  test("nothing is sent for an empty message", async () => {
    await send("   ");
    assert.equal(chats.getSnapshot().threads.length, 0);
  });
});

describe("what goes wrong", () => {
  test("is kept with the reply, and that question is not asked again", async () => {
    seller.model.behaviour = "down";
    await send("one");
    assert.equal(last().status, "error");
    assert.ok(last().error!.message.length > 0);
    assert.equal(last().error!.retryable, true);
    seller.model.behaviour = "good";
    await send("two");
    assert.equal(last().status, "complete");
    assert.equal(buildRequest(offering, active().messages.slice(0, 2), "x").request.messages.length, 1);
  });

  test("a reply that breaks off is an error that keeps its text", async () => {
    seller.model.behaviour = "breaks_off";
    await send("one two three");
    assert.notEqual(last().status, "complete");
    assert.ok(last().text.startsWith("You said:"));
  });

  test("a refusal has the seller's own code", async () => {
    seller.respond = async () => jsonError(503, { code: "overloaded", message: "Busy", retryable: true });
    await send("hello");
    assert.deepEqual(last().error, { code: "overloaded", message: "Busy", retryable: true });
  });

  test("errors of the wallet have codes of their own", () => {
    assert.equal(toChatError(new WalletSetupError("no_deposit", "x")).code, "no_deposit");
    assert.equal(toChatError(new InsufficientFundsError("x", 2n, 1n)).code, "insufficient_funds");
    assert.deepEqual(toChatError(new NetworkError("x")), { code: "offline", message: "x", retryable: true });
    for (const reason of ["bad_key", "bad_message", "downgraded"] as const) {
      const error = toChatError(new E2eeError(reason, "internal detail"));
      assert.equal(error.code, "encryption_refused");
      assert.equal(error.retryable, false);
      assert.match(error.message, /another model/);
      assert.doesNotMatch(error.message, /internal detail/);
    }
    assert.equal(toChatError("odd").message, "odd");
  });
});

describe("the room a model has", () => {
  const small = { ...offering, context_length: 1_500, max_output_tokens: 500 };
  const said = (role: "user" | "assistant", text: string) => ({ role, text }) as ChatMessage;

  test("the oldest messages make place for the new one", () => {
    const history = [1, 2, 3].flatMap((i) => [said("user", `q${i}`), said("assistant", `${i}`.repeat(1_200))]);
    const { request, omitted } = buildRequest(small, history, "now");
    assert.equal(omitted, 4);
    assert.deepEqual(request.messages.map((m) => m.content[0]!.text.slice(0, 2)), ["q3", "33", "no"]);
    assert.equal(request.max_output_tokens, 500);
  });

  test("a message that does not fit at all is not sent", async () => {
    assert.throws(() => buildRequest(small, [], "x".repeat(10_000)), { code: "message_too_long" });
    await chats.sendMessage(session, { ...target, offering: small }, "x".repeat(10_000));
    assert.equal(last().error!.code, "message_too_long");
    assert.equal(seller.requests.length, 0);
  });

  test("a reply is never longer than the reserve can bear", () => {
    assert.equal(buildRequest({ ...offering, max_output_tokens: 100_000 }, [], "hi").request.max_output_tokens, 4_096);
  });

  test("a model that is to think longer has more room, and one that cannot is not told", () => {
    const thinker = { ...offering, context_length: 262_144, max_output_tokens: 100_000 };
    const ask = (model: typeof offering, effort: Parameters<typeof buildRequest>[3]) => {
      const { reasoning_effort, max_output_tokens } = buildRequest(model, [], "hi", effort).request;
      return [reasoning_effort, max_output_tokens];
    };
    assert.deepEqual(ask(thinker, null), [undefined, 4_096]);
    assert.deepEqual(ask(thinker, "low"), ["low", 4_096]);
    assert.deepEqual(ask(thinker, "medium"), ["medium", 4_096]);
    assert.deepEqual(ask(thinker, "high"), ["high", 8_192]);
    assert.deepEqual(ask(thinker, "max"), ["max", 16_384]);
    assert.deepEqual(ask({ ...thinker, max_output_tokens: 6_000 }, "max"), ["max", 6_000]);
    assert.deepEqual(ask({ ...thinker, supports_reasoning: false }, "max"), [undefined, 4_096]);
    assert.ok(!("reasoning_effort" in buildRequest(thinker, [], "hi").request));
  });
});

describe("what is stored", () => {
  test("chats come back after a page load, with everything that was shown", async () => {
    await send("hello");
    const before = chats.getSnapshot().threads;
    assert.deepEqual(new ChatEngine({ storage }).getSnapshot().threads, before);
  });

  test("messages and public facts only", async () => {
    await send("hello");
    const [item] = storage.keys("starcast.v2.chat.");
    const stored = JSON.parse(storage.getItem(item!)!) as { messages: object[] };
    assert.deepEqual(Object.keys(stored).sort(), ["createdAt", "effort", "id", "messages", "offeringId", "title", "updatedAt"]);
    assert.deepEqual(Object.keys(stored.messages[0]!).sort(), [
      "createdAt",
      "encrypted",
      "error",
      "finishReason",
      "id",
      "model",
      "omittedMessages",
      "reasoning",
      "receipt",
      "recipient",
      "role",
      "status",
      "text",
    ]);
    const { channelId } = last().receipt!;
    assert.deepEqual(storage.keys("").sort(), [`starcast.v2.channel.${channelId}`, `starcast.v2.chat.${active().id}`]);
  });

  test("a reply that a page load cut off is a stopped one", async () => {
    seller.model.behaviour = "hangs";
    const turn = send("hello");
    await waitFor(() => storage.dump().includes("streaming"), "it was stored");
    const later = new ChatEngine({ storage });
    assert.equal(later.getSnapshot().threads[0]!.messages[1]!.status, "stopped");
    chats.stopGeneration();
    await turn;
  });

  test("chats that cannot be read do not take the others along", async () => {
    await send("hello");
    const thread = JSON.parse(storage.getItem(storage.keys("starcast.v2.chat.")[0]!)!) as object;
    for (const [id, stored] of Object.entries({
      a: "{broken",
      b: "null",
      c: JSON.stringify({ ...thread, id: "c", messages: [{}] }),
      d: JSON.stringify(thread),
    })) {
      storage.setItem(`starcast.v2.chat.${id}`, stored);
    }
    assert.deepEqual(new ChatEngine({ storage }).getSnapshot().threads, chats.getSnapshot().threads);
  });

  test("two tabs do not undo each other's chats", async () => {
    const other = new ChatEngine({ storage });
    await send("from the first");
    await other.sendMessage(session, target, "from the second");
    assert.equal(new ChatEngine({ storage }).getSnapshot().threads.length, 2);
    const { activeThreadId: second } = other.getSnapshot();
    chats.reload("starcast.v2.demo_state");
    assert.equal(chats.getSnapshot().threads.length, 1);
    chats.reload(`starcast.v2.chat.${second}`);
    assert.equal(chats.getSnapshot().threads.length, 2);
    chats.deleteChat(second!);
    await send("more from the first");
    other.reload(`starcast.v2.chat.${second}`);
    assert.equal(other.getSnapshot().activeThreadId, null);
    other.reload();
    assert.deepEqual(other.getSnapshot().threads.map((t) => [t.title, t.messages.length]), [["from the first", 4]]);
  });

  test("a full storage is reported, and the chat goes on", async () => {
    const { setItem } = storage;
    storage.setItem = () => {
      throw new DOMException("Full", "QuotaExceededError");
    };
    await send("hello");
    assert.equal(last().status, "complete");
    assert.equal(chats.getSnapshot().isSaved, false);
    storage.setItem = setItem;
    await send("again");
    assert.equal(chats.getSnapshot().isSaved, true);
  });
});

describe("files on a message", () => {
  const notes = { name: "notes.md", kind: "text", text: "the plan" } as const;

  test("reach the seller inside the sealed message, now and with later ones", async () => {
    await chats.sendMessage(session, target, "Sum up", { attachments: [notes] });
    const [question] = active().messages;
    assert.deepEqual([question!.text, question!.attachments], ["Sum up", [notes]]);
    assert.equal(seller.model.prompts[0], "Sum up\n\n--- Attached file: notes.md ---\nthe plan\n--- End of notes.md ---");
    assert.equal(last().encrypted, true);
    const { request } = buildRequest(offering, active().messages, "next");
    assert.match(request.messages[0]!.content[0]!.text, /the plan/);
    assert.deepEqual(new ChatEngine({ storage }).getSnapshot().threads, chats.getSnapshot().threads);
  });

  test("of a PDF still say which pages were blank once they were stored", async () => {
    const scan = { name: "a.pdf", kind: "pdf", text: "[Page 1]\nOne\n\n[Page 2: no selectable text]", pages: 2, blankPages: [2] } as const;
    const history = new ChatHistory(storage, await memoryKeys());
    await history.open();
    chats = new ChatEngine({ storage: history });
    await chats.sendMessage(session, target, "Sum up", { attachments: [{ ...scan, blankPages: [2] }] });
    const written = JSON.stringify(chats.getSnapshot().threads);
    const again = new ChatHistory(storage, await memoryKeys());
    await waitFor(async () => {
      await again.open();
      return JSON.stringify(new ChatEngine({ storage: again }).getSnapshot().threads) === written;
    }, "the sealed chat comes back");
    assert.deepEqual(new ChatEngine({ storage: again }).getSnapshot().threads[0]!.messages[0]!.attachments, [scan]);
    assert.match(storage.dump(), /enc\.chat\.v1\./);
    assert.doesNotMatch(storage.dump(), /blankPages|no selectable text/);
  });

  test("can go without a word, and then name the chat", async () => {
    await chats.sendMessage(session, target, " ", { attachments: [notes] });
    assert.equal(active().title, "notes.md");
    assert.equal(last().status, "complete");
  });
});

describe("a seller without encryption", () => {
  let open: TestSeller;
  let openTarget: DirectoryOffering;
  beforeEach(async () => {
    open = net.addSeller({ encrypts: false });
    const { offerings } = await new DirectoryClient(config, net.fetch).getOfferings();
    openTarget = offerings.find(({ supportsE2ee }) => !supportsE2ee)!;
  });
  const sendOpen = (text: string) => chats.sendMessage(session, openTarget, text, { requireE2ee: false });
  const onTheWire = () => JSON.stringify(open.requests);

  test("never gets what was encrypted for another, nor its files, and the reply says so", async () => {
    await chats.sendMessage(session, target, "a private matter", { attachments: [{ name: "a.txt", kind: "text", text: "the secret plan" }] });
    await sendOpen("something else");
    assert.deepEqual([last().status, last().encrypted, last().withheldMessages, last().omittedMessages], ["complete", false, 2, 0]);
    assert.match(onTheWire(), /something else/);
    assert.doesNotMatch(onTheWire(), /private matter|secret plan/);
    // Its own turns are known to it already.
    await sendOpen("go on");
    const request = JSON.parse(open.requests.filter(({ body }) => body.includes("go on")).at(-1)!.body) as { messages?: unknown };
    assert.match(JSON.stringify(request), /something else[^]*You said: something else[^]*go on/);
    assert.doesNotMatch(onTheWire(), /private matter|secret plan/);
    assert.equal(last().withheldMessages, 2);
    assert.deepEqual(new ChatEngine({ storage }).getSnapshot().threads, chats.getSnapshot().threads);
  });

  test("withholds the other seller’s messages even on a return to encrypted chat", async () => {
    await send("one");
    await sendOpen("two");
    await send("three");
    assert.deepEqual([last().encrypted, last().withheldMessages], [true, 2]);
    assert.equal(buildRequest(offering, active().messages, "next").request.messages.length, 7);
  });
});

describe("a free turn", () => {
  let relay: FreeRelay;
  let model: RelayModel;
  beforeEach(async () => {
    net.relay.isOn = true;
    relay = new FreeRelay(config, net.fetch);
    model = (await relay.getInfo()).models[0]!;
  });
  const sendFree = (text: string, options: FreeTurnOptions = {}) => chats.sendFreeMessage(relay, model, text, options);
  const sent = () => net.relay.requests.at(-1)!;

  test("needs no wallet, costs nothing and never counts as encrypted", async () => {
    const quotas: number[] = [];
    await sendFree("hello", { onQuota: ({ turnsLeft }) => quotas.push(turnsLeft) });
    assert.deepEqual([last().status, last().text, last().encrypted, last().receipt], ["complete", "You said: hello", false, null]);
    assert.deepEqual([last().relay!.tokens, last().relay!.tokensPerSec], [3, 62.5]);
    assert.match(last().relay!.responseHash!, /^[0-9a-f]{64}$/);
    assert.deepEqual([active().messages[0]!.encrypted, last().model, active().offeringId], [false, model.name, model.id]);
    assert.deepEqual(quotas, [24, 24]);
    assert.deepEqual([sent().free_tier, sent().max_new_tokens, sent().free_wallet_pk_hex], [true, 2_048, undefined]);
    assert.deepEqual(net.writes, []);
    // It comes back as it was, and somebody who edits the storage cannot make it look encrypted.
    assert.deepEqual(new ChatEngine({ storage }).getSnapshot().threads, chats.getSnapshot().threads);
    const [key] = storage.keys("starcast.v2.chat.");
    storage.setItem(key!, storage.getItem(key!)!.replaceAll('"encrypted":false', '"encrypted":true'));
    assert.equal(new ChatEngine({ storage }).getSnapshot().threads[0]!.messages[1]!.encrypted, false);
  });

  test("does not pass on what was encrypted for a seller, and says so", async () => {
    await send("a private matter");
    await sendFree("something else");
    assert.deepEqual(sent().messages, [{ role: "user", content: "something else" }]);
    assert.equal(last().withheldMessages, 2);
    await sendFree("go on");
    assert.deepEqual(sent().messages.map(({ content }) => content), ["something else", "You said: something else", "go on"]);
    assert.equal(last().withheldMessages, 2);
    // The other way round there is nothing to hide.
    const { request } = buildRequest(offering, active().messages, "next");
    assert.equal(request.messages.length, 7);
  });

  test("searches only if asked to, and never in a chat with files", async () => {
    const searches = () => !sent().tools;
    await sendFree("one");
    assert.equal(searches(), false);
    await sendFree("two", { search: true });
    assert.equal(searches(), true);
    await sendFree("three", { search: true, attachments: [{ name: "a.txt", kind: "text", text: "secret" }] });
    assert.equal(searches(), false);
    assert.match(sent().messages.at(-1)!.content, /--- Attached file: a\.txt ---\nsecret/);
    // The file goes along with each later question too.
    await sendFree("four", { search: true });
    assert.match(sent().messages.at(-3)!.content, /secret/);
    assert.equal(searches(), false);
  });

  test("does not search either once a file no longer fits into what is sent", async () => {
    await sendFree("one", { attachments: [{ name: "a.txt", kind: "text", text: `the secret ${"word ".repeat(2_000)}` }] });
    model = { ...model, contextTokens: 4_096 };
    await sendFree("two", { search: true });
    assert.equal(last().omittedMessages, 2);
    assert.doesNotMatch(JSON.stringify(sent().messages), /the secret/);
    assert.notEqual(sent().tools, undefined);
    // A file that went encrypted to a seller never reached the relay, and stops nothing.
    chats.newChat();
    await chats.sendMessage(session, target, "private", { attachments: [{ name: "b.txt", kind: "text", text: "sealed" }] });
    await sendFree("three", { search: true });
    assert.equal(sent().tools, undefined);
  });

  test("shows each step of a search, and keeps only the sources", async () => {
    const sources = [{ index: 1, title: "One", url: "https://one.example/" }];
    net.relay.answer = () => ({ tokens: ["It is so [1]."], steps: [{ stage: "searching", queries: ["x"] }], sources });
    await sendFree("look it up", { search: true });
    assert.deepEqual(last().sources, [{ ...sources[0]!, domain: "one.example" }]);
    assert.ok(!("search" in last()));
  });

  test("keeps thoughts apart, also those between tags", async () => {
    net.relay.answer = () => ({ thoughts: ["Let me see."], tokens: ["Done"] });
    await sendFree("one");
    assert.deepEqual([last().reasoning, last().text], ["Let me see.", "Done"]);
    net.relay.answer = () => ({ tokens: ["<think>", "Hm", "</think>", "\n\n", "Done"] });
    await sendFree("two");
    assert.deepEqual([last().reasoning, last().text], ["Hm", "Done"]);
    net.relay.answer = () => ({ tokens: ["Write <think> like this"] });
    await sendFree("three");
    assert.deepEqual([last().reasoning, last().text], ["", "Write <think> like this"]);
  });

  test("a refusal is an error on the reply, and nothing is paid in its place", async () => {
    net.relay.used.set(`guest ${model.model}`, 25);
    await sendFree("hello");
    assert.deepEqual([last().status, last().error!.code, last().encrypted], ["error", "free_guest_quota_exceeded", false]);
    await chats.sendFreeMessage(relay, { ...model, guest: null }, "hello");
    assert.equal(last().error!.code, "wallet_needed");
    assert.deepEqual([net.writes, seller.model.prompts], [[], []]);
  });
});

describe("the list of chats", () => {
  test("new, select and delete", async () => {
    await send("first");
    const first = active().id;
    chats.newChat();
    assert.equal(chats.getSnapshot().activeThreadId, null);
    await send(`second ${"long ".repeat(30)}`);
    assert.deepEqual(chats.getSnapshot().threads.length, 2);
    assert.equal(active().title.length, 60);
    chats.selectChat(first);
    assert.equal(active().title, "first");
    chats.selectChat("nobody");
    assert.equal(active().id, first);
    chats.deleteChat(first);
    assert.equal(chats.getSnapshot().activeThreadId, null);
    assert.equal(new ChatEngine({ storage }).getSnapshot().threads.length, 1);
  });

  test("deleting the chat that is being written to stops the reply", async () => {
    seller.model.behaviour = "hangs";
    const turn = send("hello");
    await waitFor(() => last()?.text !== "", "the reply began");
    chats.deleteChat(active().id);
    await turn;
    assert.equal(chats.getSnapshot().streamingThreadId, null);
    assert.deepEqual(storage.keys("starcast.v2.chat."), []);
  });

  test("a model picked before the first message is the chat's own", async () => {
    chats.selectOffering("some/model");
    assert.equal(chats.getSnapshot().newChatOfferingId, "some/model");
    await send("hello");
    assert.equal(active().offeringId, target.id);
    chats.selectOffering("another/model");
    assert.equal(chats.getSnapshot().activeThreadId, null);
    assert.equal(chats.getSnapshot().newChatOfferingId, "another/model");
    assert.equal(new ChatEngine({ storage }).getSnapshot().threads[0]!.offeringId, target.id);
  });

  test("the effort belongs to the chat, reaches the seller and is kept", async () => {
    await send("one");
    chats.selectEffort("high");
    await send("two");
    chats.newChat();
    assert.equal(chats.getSnapshot().newChatEffort, "high");
    chats.selectEffort("low");
    await send("three");
    assert.deepEqual(seller.model.efforts, [null, "high", "low"]);
    const efforts = () => new ChatEngine({ storage }).getSnapshot().threads.map((t) => [t.title, t.effort]).sort();
    assert.deepEqual(efforts(), [["one", "high"], ["three", "low"]]);
    chats.selectEffort(null);
    await send("four");
    assert.equal(seller.model.efforts.at(-1), null);
    assert.deepEqual(efforts(), [["one", "high"], ["three", null]]);
  });

  test("a chat from before there was an effort still opens", async () => {
    await send("hello");
    const [key] = storage.keys("starcast.v2.chat.");
    const { effort, ...old } = JSON.parse(storage.getItem(key!)!) as Record<string, unknown>;
    assert.equal(effort, null);
    storage.setItem(key!, JSON.stringify(old));
    assert.equal(new ChatEngine({ storage }).getSnapshot().threads[0]!.effort, null);
  });

  test("settling stops a reply first", async () => {
    await send("one");
    seller.model.behaviour = "hangs";
    const turn = send("two");
    await waitFor(() => last()?.text !== "", "the reply began");
    const results = await chats.settleOpenChannels(session);
    await turn;
    assert.equal(last().status, "stopped");
    assert.deepEqual(results.map((r) => r.status), ["settled"]);
    assert.equal(chats.getSnapshot().isSettling, false);
  });
});
