/** What a browser keeps of the chats: only ciphertext, only if wanted, and what an export holds. */

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import type { ChatThread } from "../src/lib/chat.js";
import { ChatHistory, type ChatKeys } from "../src/lib/chat_history.js";
import { exportChats } from "../src/lib/export_chats.js";
import { MemoryStorage } from "./support.js";

class MemoryKeys implements ChatKeys {
  key: CryptoKey | null = null;
  made = 0;
  isBlocked = false;
  async get() {
    if (this.isBlocked) throw new Error("No database");
    return this.key;
  }
  async getOrCreate() {
    if (this.isBlocked) throw new Error("No database");
    if (!this.key) {
      this.made += 1;
      this.key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    }
    return this.key;
  }
}

const A = "starcast.v2.chat.a";
const B = "starcast.v2.chat.b";
let storage: MemoryStorage;
let keys: MemoryKeys;
beforeEach(() => {
  storage = new MemoryStorage();
  keys = new MemoryKeys();
});
const open = async () => {
  const history = new ChatHistory(storage, keys);
  await history.open();
  return history;
};

describe("saved chats", () => {
  test("are ciphertext in the storage, and come back with the key", async () => {
    const history = await open();
    // Nothing is made for a visitor who only looks.
    assert.equal(keys.made, 0);
    history.setItem(A, "a secret");
    assert.equal(history.getItem(A), "a secret");
    assert.equal(storage.getItem(A), null);
    await history.flush();
    const first = storage.getItem(A)!;
    assert.match(first, /^enc\.chat\.v1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/);
    assert.equal((await open()).getItem(A), "a secret");
    history.setItem(A, "a secret");
    await history.flush();
    assert.notEqual(storage.getItem(A), first);
    history.removeItem(A);
    assert.deepEqual([history.getItem(A), storage.getItem(A)], [null, null]);
  });

  test("cannot trade places, be changed, or be read with another key", async () => {
    const history = await open();
    history.setItem(A, "one");
    history.setItem(B, "two");
    await history.flush();
    const [a, b] = [storage.getItem(A)!, storage.getItem(B)!];
    storage.setItem(A, b);
    storage.setItem(B, `${b.slice(0, -6)}AAAA==`);
    assert.deepEqual((await open()).keys("starcast."), []);
    storage.setItem(A, a);
    keys.key = null;
    const lost = await open();
    assert.equal(lost.getItem(A), null);
    // It may be readable again some day, so it is not thrown away.
    assert.equal(storage.getItem(A), a);
  });

  test("from before there was encryption are read, and sealed at once", async () => {
    storage.setItem(A, "from last week");
    const history = await open();
    assert.equal(history.getItem(A), "from last week");
    await history.flush();
    assert.match(storage.getItem(A)!, /^enc\.chat\.v1\./);
  });

  test("are never written in plain text, also if nothing can be sealed", async () => {
    keys.isBlocked = true;
    const history = await open();
    history.setItem(A, "a secret");
    await history.flush();
    assert.equal(history.getSnapshot().isSaved, false);
    assert.equal(history.getItem(A), "a secret");
    assert.equal(storage.getItem(A), null);
    keys.isBlocked = false;
    // The next change takes the last one along.
    history.setItem(B, "more");
    await history.flush();
    assert.equal(history.getSnapshot().isSaved, true);
    assert.deepEqual((await open()).keys("starcast.").sort(), [A, B]);
  });

  test("a chat that is deleted while it is sealed stays deleted", async () => {
    const history = await open();
    history.setItem(A, "x".repeat(100_000));
    history.removeItem(A);
    await history.flush();
    assert.equal(storage.getItem(A), null);
  });
});

describe("the switch", () => {
  test("off removes what was saved and keeps what is open, on saves it again", async () => {
    const history = await open();
    history.setItem(A, "one");
    await history.flush();
    history.setEnabled(false);
    assert.equal(storage.getItem(A), null);
    assert.equal(history.getItem(A), "one");
    history.setItem(B, "two");
    await history.flush();
    assert.deepEqual([storage.getItem(B), history.getItem(B), history.getSnapshot().isSaved], [null, "two", true]);
    const later = await open();
    assert.deepEqual([later.getSnapshot().isEnabled, later.keys("starcast.")], [false, []]);
    history.setEnabled(true);
    await history.flush();
    assert.deepEqual((await open()).keys("starcast.").sort(), [A, B]);
  });

  test("reaches another tab, which keeps its open chats", async () => {
    const [here, there] = [await open(), await open()];
    here.setItem(A, "one");
    await here.flush();
    assert.equal(await there.onStorage(A), A);
    assert.equal(there.getItem(A), "one");
    here.setEnabled(false);
    assert.equal(await there.onStorage("starcast.v2.history"), undefined);
    assert.equal(await there.onStorage(A), undefined);
    assert.deepEqual([there.getSnapshot().isEnabled, there.getItem(A)], [false, "one"]);
    here.setEnabled(true);
    await here.flush();
    await there.onStorage("starcast.v2.history");
    here.removeItem(A);
    assert.equal(await there.onStorage(A), A);
    assert.equal(there.getItem(A), null);
    assert.equal(await there.onStorage(null), null);
    assert.equal(await there.onStorage("something.else"), undefined);
  });
});

test("an export has what was said and paid, and nothing that was added to a chat unseen", () => {
  const message = {
    id: "m", role: "assistant", text: "Yes [1]", reasoning: "", createdAt: 0, status: "complete", finishReason: "stop", error: null,
    receipt: {
      turnCostUsdc: 0.001, receiptHash: "ab", channelId: "cd", sellerAddress: "GABC",
      usage: { input_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 2, reasoning_tokens: 0 },
    },
    encrypted: true, model: "Qwen/Qwen3-8B", omittedMessages: 0,
    sources: [{ index: 1, title: "One", url: "https://one.example/", domain: "one.example" }],
  };
  const question = {
    ...message, role: "user", text: "Is it?", receipt: null, sources: undefined,
    attachments: [{ name: "a.pdf", kind: "pdf", text: "the text of the file", pages: 3, blankPages: [2] }], sessionSecret: "SECRET",
  };
  const thread = {
    id: "t", title: "Is it?", createdAt: 0, updatedAt: 1_000, offeringId: "x/y", effort: null, messages: [question, message], seed: "SECRET",
  } as unknown as ChatThread;
  const text = exportChats([thread], 2_000);
  assert.ok(!text.includes("SECRET") && !text.includes("the text of the file"));
  const file = JSON.parse(text);
  assert.deepEqual([file.format, file.version, file.exported_at], ["starcast-chats", 1, "1970-01-01T00:00:02.000Z"]);
  const [asked, answered] = file.chats[0].messages;
  assert.deepEqual(asked.attachments, [{ name: "a.pdf", kind: "pdf", characters: 20, pages: 3, blank_pages: [2] }]);
  assert.equal(answered.sent_as, "end_to_end_encrypted");
  assert.deepEqual(answered.sources, [{ index: 1, title: "One", url: "https://one.example/" }]);
  assert.equal(answered.receipt.cost_usdc, 0.001);
  assert.deepEqual(Object.keys(answered), ["role", "model", "created_at", "status", "sent_as", "text", "sources", "receipt"]);
});
