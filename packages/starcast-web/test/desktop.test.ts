/** The logic of the desktop app's page that needs no window. `browser/desktop.test.ts` has the rest. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { ChannelRecords } from "../src/lib/channel_records.js";
import type { ChatMessage, ChatThread } from "../src/lib/chat.js";
import { STARCAST_CONFIG } from "../src/lib/config.js";
import type { DirectoryOffering, OfferingTelemetry } from "../src/lib/directory.js";
import { DirectoryClient } from "../src/lib/directory.js";
import { StarcastLedger } from "../src/lib/soroban.js";
import { WalletController } from "../src/lib/wallet_controller.js";
import type { DesktopKeys } from "../src/desktop/bridge.js";
import { byDay, untilTomorrow } from "../src/desktop/days.js";
import { chatAsMarkdown, fileName, receiptsAsJson } from "../src/desktop/files.js";
import { KeychainWallet } from "../src/desktop/keychain.js";
import { menuModels, modelRows, searchModels } from "../src/desktop/models.js";
import { KeptMoney, type MoneyState, exact, nextMove, short } from "../src/desktop/money.js";
import { type Situation, obstacleTo, replyProblem } from "../src/desktop/words.js";
import { MemoryStorage, offering, randomHex } from "./support.js";
import { FakeTestnet } from "./testnet.js";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** A keychain in memory. It signs whatever it is given: the browser tests have the strict one. */
class Keys implements DesktopKeys {
  key: Keypair | null = null;
  isLocked = false;
  asked = 0;
  async publicKey() {
    this.asked += 1;
    if (this.isLocked) throw new Error("locked");
    return this.key && hex(this.key.rawPublicKey());
  }
  create = async () => hex((this.key ??= Keypair.random()).rawPublicKey());
  signMessage = async (message: Uint8Array) => hex(this.key!.sign(Buffer.from(message)));
  async signTransaction(base: Uint8Array) {
    const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(base));
    return hex(this.key!.sign(Buffer.from(hash)));
  }
  showSecret = async () => {};
  async remove() {
    this.key = null;
    return true;
  }
}

describe("the wallet in the keychain", () => {
  const open = (keys: Keys, storage = new MemoryStorage(), net = new FakeTestnet()) => {
    const config = STARCAST_CONFIG;
    // The Stellar SDK takes no other.
    globalThis.fetch = net.fetch as typeof fetch;
    const store = new KeychainWallet(keys, config.networkPassphrase, storage);
    const ledger = new StarcastLedger(config, { fetch: net.fetch, sleep: async () => {} });
    const directory = new DirectoryClient(config, net.fetch);
    const wallet = new WalletController({
      config, ledger, directory, store, storage: store.progress, fetch: net.fetch, sleep: async () => {},
    });
    return { store, wallet, ledger, net };
  };

  test("pays with signatures that the keychain makes, and is there again after a restart", async () => {
    const keys = new Keys();
    const storage = new MemoryStorage();
    const { store, wallet, net } = open(keys, storage);
    await store.look();
    assert.equal(store.exists(), false);
    assert.equal(await wallet.startDemo(), true);
    assert.deepEqual(net.writes, ["friendbot", "change_trust", "faucet", "deposit", "approve_module"]);
    const { address } = wallet.getSnapshot();
    assert.equal(address, keys.key!.publicKey());

    const later = open(keys, storage, net);
    await later.store.look();
    await later.wallet.resume();
    assert.equal(later.wallet.getSnapshot().address, address);
    assert.equal(later.wallet.getSnapshot().demoProvisionStep, "ready");
    assert.doesNotMatch(storage.dump(), /S[A-Z2-7]{55}/);
  });

  test("takes nothing from what an earlier version left in the storage", async () => {
    const storage = new MemoryStorage();
    storage.setItem("starcast.v2.demo_state", "ready");
    storage.setItem("starcast.v2.demo_wallet", "enc.v1.old");
    const before = storage.dump();
    const keys = new Keys();
    const { store, wallet } = open(keys, storage);
    await store.look();
    await wallet.resume();
    assert.equal(wallet.getSnapshot().hasDemoWallet, false);
    await keys.create();
    const later = open(keys, storage);
    await later.store.look();
    await later.wallet.resume();
    // A key that was made and never set up is not ready, whatever the old item says.
    assert.equal(later.wallet.getSnapshot().demoProvisionStep, "idle");
    assert.equal(storage.dump(), before);
  });

  test("asks the keychain once, and again only when the user wants that", async () => {
    const keys = new Keys();
    await keys.create();
    keys.isLocked = true;
    const { store, wallet } = open(keys);
    await store.look();
    await wallet.resume();
    await wallet.resume();
    assert.equal(keys.asked, 1);
    assert.equal(wallet.getSnapshot().isDemoUnreadable, true);
    assert.equal(await wallet.startDemo(), false);
    keys.isLocked = false;
    store.retry();
    assert.equal(await wallet.startDemo(), true);
    assert.equal(keys.asked, 2);
    assert.equal(wallet.getSnapshot().isDemoUnreadable, false);
  });

  test("leaves the payment records of another key alone", () => {
    const storage = new MemoryStorage();
    const records = new ChannelRecords(storage);
    const [mine, other] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
    const record = (buyer: string) => ({
      channelIdHex: randomHex(32), buyer, signingKeyHex: randomHex(32), sellerPk: randomHex(32),
      sellerAddress: Keypair.random().publicKey(), deadlineLedger: 5, createdAtUnix: 1,
    });
    records.add(record(other));
    const own = record(mine);
    records.add(own);
    assert.deepEqual(records.list(mine), [own]);
    assert.equal(records.list(other).length, 1);
  });
});

describe("one balance", () => {
  const account = {
    address: "", signingKeyHex: "", availableStroops: 1n, lockedStroops: 0n, activeChannels: 0, reserveNonceFloor: 0n,
  };
  const state = (change: Partial<MoneyState> & { inAccount?: bigint | null; hasDeposit?: boolean } = {}): MoneyState => {
    const { inAccount = 2_500_000n, hasDeposit = true, ...rest } = change;
    return {
      status: { exists: true, xlmStroops: 1n, usdcStroops: inAccount, account: hasDeposit ? account : null,
        moduleApproved: true, moduleFrozen: false },
      step: "ready", isConnecting: false, isPending: false, isSettling: false, keptStroops: 0n, triedAtStroops: null, ...rest,
    };
  };

  test("takes in what arrives", () => {
    assert.deepEqual(nextMove(state()), { type: "deposit", stroops: 2_500_000n });
    assert.equal(nextMove(state({ inAccount: 0n })), null);
    assert.equal(nextMove(state({ inAccount: 9_999n })), null, "too little for a transaction");
    assert.equal(nextMove(state({ inAccount: null })), null, "no trustline");
    assert.equal(nextMove({ ...state(), status: null }), null, "nothing was read yet");
  });

  test("waits for whatever else is going on", () => {
    for (const busy of [{ isPending: true }, { isConnecting: true }, { isSettling: true }]) assert.equal(nextMove(state(busy)), null);
  });

  test("tries an amount once, and again when it has changed", () => {
    assert.equal(nextMove(state({ triedAtStroops: 2_500_000n })), null);
    assert.deepEqual(nextMove(state({ inAccount: 3_000_000n, triedAtStroops: 2_500_000n })), { type: "deposit", stroops: 3_000_000n });
  });

  test("leaves what the user withdrew", () => {
    assert.equal(nextMove(state({ keptStroops: 2_500_000n })), null);
    assert.equal(nextMove(state({ keptStroops: 9_000_000n })), null, "the withdrawal does not show yet");
    assert.deepEqual(nextMove(state({ inAccount: 3_500_000n, keptStroops: 2_500_000n })), { type: "deposit", stroops: 1_000_000n });
  });

  test("goes on with the setup once there is enough", () => {
    const waiting = { step: "needs_manual_faucet", hasDeposit: false } as const;
    assert.equal(nextMove(state({ ...waiting, inAccount: 1_999_999n })), null);
    assert.deepEqual(nextMove(state({ ...waiting, inAccount: 2_000_000n })), { type: "finish-setup" });
    assert.deepEqual(nextMove(state({ step: "idle", inAccount: 0n })), { type: "finish-setup" }, "there is a deposit already");
    assert.equal(nextMove(state({ step: "error", hasDeposit: false })), null, "the user has to try again");
  });

  test("remembers what is kept by account, and lowers it once that has gone elsewhere", () => {
    let now = 1_000;
    const storage = new MemoryStorage();
    const kept = new KeptMoney(storage, () => now);
    kept.set("A", 500n);
    assert.equal(kept.read("A"), 500n);
    assert.equal(kept.read("B"), 0n);
    kept.lowerTo("A", 0n);
    assert.equal(kept.read("A"), 500n, "the ledger may be a moment behind");
    now += 121_000;
    kept.lowerTo("A", 200n);
    assert.equal(kept.read("A"), 200n);
    kept.set("A", 0n);
    assert.equal(storage.items.size, 0);
    storage.setItem("starcast.desktop.kept.A", "{");
    assert.equal(kept.read("A"), 0n);
  });

  test("never shows more than there is", () => {
    assert.equal(short(1_500_000n), "0.15");
    assert.equal(short(1_499_982n), "0.1499");
    assert.equal(short(0n), "0.00");
    assert.equal(short(10_000_000n), "1.00");
    assert.equal(exact(1_499_982n), "0.1499982");
    assert.equal(exact(20_000_000n), "2.00");
  });
});

describe("words", () => {
  const fine: Situation = {
    blockedBy: null, step: "ready", isSettingUp: false, isUnreadable: false, isEmpty: false, isAdding: false,
    isLoadingModels: false, hasDirectoryError: false, hasModels: true, isReplyElsewhere: false,
  };
  test("every reason not to send has a sentence and, where there is one, a way on", () => {
    const remedy = (change: Partial<Situation>) => obstacleTo({ ...fine, ...change })?.remedy?.does ?? null;
    assert.equal(obstacleTo(fine), null);
    assert.equal(remedy({ blockedBy: "no_deposit", step: "needs_manual_faucet" }), "add-funds");
    assert.equal(remedy({ blockedBy: "no_wallet", step: "idle" }), "finish-setup");
    assert.equal(remedy({ isUnreadable: true, step: "idle" }), "finish-setup");
    assert.equal(remedy({ blockedBy: "no_deposit" }), "add-funds");
    assert.equal(remedy({ blockedBy: "not_approved" }), "allow-payments");
    assert.equal(remedy({ blockedBy: "no_model" }), "choose-model");
    assert.equal(remedy({ blockedBy: "no_model", hasModels: false, hasDirectoryError: true }), "reload-models");
    assert.equal(obstacleTo({ ...fine, blockedBy: "no_model", hasModels: false, isLoadingModels: true }), null);
    assert.equal(remedy({ blockedBy: "seller_unreachable" }), "choose-model");
    assert.equal(remedy({ blockedBy: "e2ee_unavailable" }), "choose-model");
    assert.equal(remedy({ isEmpty: true }), "add-funds");
    assert.match(obstacleTo({ ...fine, isEmpty: true, isAdding: true })!.text, /Adding/);
    assert.match(obstacleTo({ ...fine, blockedBy: "settling" })!.text, /Finishing payments/);
    assert.equal(obstacleTo({ ...fine, blockedBy: "streaming" }), null);
    assert.equal(remedy({ blockedBy: "streaming", isReplyElsewhere: true }), "show-reply");
  });

  test("failed replies say what to do, in the words of the app", () => {
    const of = (code: string, text = "Something the library says") => replyProblem({ code, message: text, retryable: false });
    assert.equal(of("insufficient_funds").remedy?.does, "add-funds");
    assert.equal(of("module_not_approved").remedy?.does, "allow-payments");
    assert.equal(of("wrong_bill").remedy?.does, "choose-model");
    assert.equal(of("unknown").text, "Something the library says.");
    for (const code of ["no_deposit", "session_key_not_authorized", "price_changed", "offline"]) {
      assert.doesNotMatch(of(code).text, /vault|channel|deposit|session/i);
    }
  });
});

describe("chats", () => {
  const at = (year: number, month: number, day: number, hour = 12) => new Date(year, month - 1, day, hour).getTime();
  test("stand under their day", () => {
    const now = at(2026, 12, 27, 9);
    const chats = [at(2026, 12, 27, 0), at(2026, 12, 26, 23), at(2026, 12, 26, 0), at(2026, 12, 21), at(2026, 12, 1), at(2026, 10, 3), at(2025, 10, 3)];
    assert.deepEqual(
      byDay(chats.map((updatedAt) => ({ updatedAt })), now).map(({ day, chats }) => [day, chats.length]),
      [["Today", 1], ["Yesterday", 2], ["Previous 7 Days", 1], ["Previous 30 Days", 1], ["October 2026", 1], ["October 2025", 1]],
    );
    assert.equal(untilTomorrow(now), 15 * 3_600_000);
  });

  const message = (change: Partial<ChatMessage>): ChatMessage => ({
    id: "1", role: "user", text: "Hi", reasoning: "", createdAt: 0, status: "complete", finishReason: null, error: null,
    receipt: null, encrypted: true, model: "Qwen/Qwen3-8B", omittedMessages: 0, ...change,
  });
  const chat: ChatThread = {
    id: "c", title: "A/B: what\u0007?", createdAt: 0, updatedAt: 0, offeringId: null, effort: null,
    messages: [
      message({ text: "A secret question" }),
      message({
        role: "assistant", text: "An **answer**\n",
        receipt: {
          turnCostUsdc: 0.00006032, receiptHash: "ab".repeat(32), sellerAddress: "GSELLER", channelId: "cd".repeat(32),
          usage: { input_tokens: 3, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 5, reasoning_tokens: 0 },
        },
      }),
      message({ role: "assistant", status: "error" , text: "" }),
    ],
  };
  test("can be saved to read, and their receipts without a word of them", () => {
    assert.equal(chatAsMarkdown(chat), "# A/B: what\u0007?\n\n**You**\n\nA secret question\n\n**Qwen3-8B**\n\nAn **answer**\n");
    const { network, receipts } = JSON.parse(receiptsAsJson(chat));
    assert.equal(network, "stellar-testnet");
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].cost_usdc, "0.000060320");
    assert.doesNotMatch(receiptsAsJson(chat), /secret|answer|A\/B/);
  });
  test("get file names that every system takes", () => {
    assert.equal(fileName(chat.title, ".md"), "A B what.md");
    assert.equal(fileName("../../etc/passwd", ".md"), "etc passwd.md");
    assert.equal(fileName("???", ".json"), "Chat.json");
    assert.equal(fileName("Long title that was cut…", ".md"), "Long title that was cut.md");
  });
});

describe("models", () => {
  const item = (id: string, change: Partial<DirectoryOffering> = {}, output = 240, gpu = "NVIDIA L4") => ({
    id, sellerPk: "aa", sellerAddress: "GAA", supportsE2ee: true, isReachable: true, tokensPerSec: 30, qualityScore: null,
    ttftMs: null, lastProbeAtUnix: null,
    offering: { ...offering, pricing_nusd: { ...offering.pricing_nusd, output }, hardware_hint: { gpu, vram_gb: 24 } }, ...change,
  }) as unknown as DirectoryOffering;
  const probes = [{ id: "a", passRate: 1 }, { id: "b", passRate: 0.5 }] as OfferingTelemetry[];
  const offerings = [
    item("b", { tokensPerSec: 80 }, 450, "H100"), item("a"), item("open", { supportsE2ee: false }, 1), item("far", { isReachable: false }, 1),
  ];

  test("are sorted, with those that cannot be used at the end", () => {
    const ids = (sort: "Price" | "Speed" | "Checks") => modelRows(offerings, probes, sort, true).map(({ id }) => id);
    assert.deepEqual(ids("Price"), ["a", "b", "open", "far"]);
    assert.deepEqual(ids("Speed").slice(0, 2), ["b", "a"]);
    assert.deepEqual(ids("Checks").slice(0, 2), ["a", "b"]);
    assert.equal(modelRows(offerings, probes, "Price", false)[0]!.id, "open");
    assert.equal(modelRows(offerings, probes, "Price", false)[0]!.isEncrypted, false);
    assert.doesNotMatch(modelRows(offerings, probes, "Price", false)[0]!.facts, /encrypt/i);
  });

  test("say what is known of them, and are found by it", () => {
    const rows = modelRows(offerings, probes, "Price", true);
    assert.equal(rows[0]!.name, "Qwen3-8B");
    assert.equal(rows[0]!.facts, "L4 · 30 tokens/s · passes 100% of checks");
    assert.deepEqual(searchModels(rows, "qwen h100").map(({ id }) => id), ["b"]);
    assert.equal(searchModels(rows, "nothing").length, 0);
  });

  test("have names of their own in the menu", () => {
    assert.deepEqual(menuModels(modelRows(offerings, probes, "Price", true)), [
      { id: "a", label: "Qwen3-8B (L4)" }, { id: "b", label: "Qwen3-8B (H100)" },
    ]);
  });
});
