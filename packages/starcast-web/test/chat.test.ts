/** Chats over the real session and seller: streaming, receipts, what is stored, and what goes wrong. */

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { ChannelRecords } from "../src/lib/channel_records.js";
import { ChatEngine, type ChatMessage, buildRequest, toChatError } from "../src/lib/chat.js";
import { DirectoryClient, type DirectoryOffering } from "../src/lib/directory.js";
import { Ed25519Signer } from "../src/lib/ed25519.js";
import { InsufficientFundsError, NetworkError, WalletSetupError } from "../src/lib/errors.js";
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
    assert.equal(active().offeringId, "another/model");
    assert.equal(new ChatEngine({ storage }).getSnapshot().threads[0]!.offeringId, "another/model");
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
