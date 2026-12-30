/** The demo wallet and its secrets, Freighter, and the way from nothing to a wallet that can chat. */

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { Ed25519Signer } from "../src/lib/ed25519.js";
import { DirectoryClient } from "../src/lib/directory.js";
import { StarcastLedger } from "../src/lib/soroban.js";
import { loadStellarSdk } from "../src/lib/stellarSdk.js";
import { hexToBytes, toBase64 } from "../src/lib/bytes.js";
import { encodeAccount } from "../src/lib/strkey.js";
import { VaultController } from "../src/lib/vault_controller.js";
import {
  type ActiveWallet,
  type DemoProvisionStep,
  type DemoWalletDatabase,
  DemoWalletStore,
  WalletError,
  connectFreighter,
  depositAndAuthorize,
  provisionDemoWallet,
} from "../src/lib/wallet.js";
import { WalletController } from "../src/lib/wallet_controller.js";
import { MemoryStorage } from "./support.js";
import { FakeTestnet, config } from "./testnet.js";

/** The real one needs IndexedDB, and is tested in a browser. */
class MemoryDatabase implements DemoWalletDatabase {
  key: CryptoKey | null = null;
  sealed: string | null = null;
  getKey = async () => this.key;
  getOrCreateKey = async () => {
    const candidate = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    return (this.key ??= candidate);
  };
  claim = async (sealed: string) => (this.sealed ??= sealed);
  release = async () => void (this.sealed = null);
}

const failsWith = (code: string) => (err: unknown) => {
  assert.ok(err instanceof WalletError, `expected a WalletError, got ${String(err)}`);
  assert.equal(err.code, code);
  return true;
};

let net: FakeTestnet;
let storage: MemoryStorage;
let database: MemoryDatabase;
let store: DemoWalletStore;
let ledger: StarcastLedger;
let directory: DirectoryClient;

beforeEach(() => {
  net = new FakeTestnet();
  globalThis.fetch = net.fetch as typeof fetch;
  storage = new MemoryStorage();
  database = new MemoryDatabase();
  store = new DemoWalletStore(storage, database);
  ledger = new StarcastLedger(config, { fetch: net.fetch, sleep: async () => {} });
  directory = new DirectoryClient(config, net.fetch);
});

describe("the demo wallet", () => {
  test("is the same one after a page load", async () => {
    assert.equal(store.exists(), false);
    assert.equal(await store.load(), null);
    const { address, session } = await store.loadOrCreate();
    assert.equal(encodeAccount(hexToBytes(session.publicKeyHex, 32, "public key")), address);
    const later = new DemoWalletStore(storage, database);
    assert.equal(later.exists(), true);
    assert.equal((await later.load())!.address, address);
    assert.equal((await later.loadOrCreate()).address, address);
  });

  test("never leaves its seed in the storage in any form that can be read", async () => {
    await store.loadOrCreate();
    const secret = await store.exportSecret();
    assert.match(secret, /^S[A-Z2-7]{55}$/);
    const { decodeSeed } = await import("../src/lib/strkey.js");
    const seed = Buffer.from(decodeSeed(secret));
    const stored = storage.dump();
    for (const form of [secret, seed.toString("hex"), seed.toString("base64"), seed.toString("base64url")]) {
      assert.ok(!stored.includes(form));
    }
    assert.match([...storage.items.values()][0]!, /^enc\.v1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/);
    assert.equal(database.key!.extractable, false);
    await assert.rejects(crypto.subtle.exportKey("raw", database.key!));
  });

  test("exports the seed of the account it shows", async () => {
    const { address } = await store.loadOrCreate();
    assert.equal((await Ed25519Signer.fromStellarSecret(await store.exportSecret())).stellarAddress, address);
  });

  test("is not replaced when this browser has lost its key", async () => {
    await store.loadOrCreate();
    const before = storage.dump();
    database.key = null;
    await assert.rejects(store.load(), failsWith("unreadable"));
    await assert.rejects(store.loadOrCreate(), failsWith("unreadable"));
    await database.getOrCreateKey();
    await assert.rejects(store.loadOrCreate(), failsWith("unreadable"));
    await assert.rejects(store.exportSecret(), failsWith("unreadable"));
    assert.equal(storage.dump(), before);
    await store.clear();
    await store.loadOrCreate();
  });

  test("is not opened after somebody changed the stored text", async () => {
    await store.loadOrCreate();
    const [item, sealed] = [...storage.items][0]!;
    for (const changed of ["garbage", sealed.replace("enc.v1.", "enc.v2."), `${sealed.slice(0, -8)}AAAAAAA=`, "enc.v1."]) {
      storage.setItem(item, changed);
      await assert.rejects(store.load(), failsWith("unreadable"));
    }
  });

  test("is one wallet, also for a tab that does not see yet what another one has stored", async () => {
    const later = new MemoryStorage();
    const [a, b] = await Promise.all([store.loadOrCreate(), new DemoWalletStore(later, database).loadOrCreate()]);
    assert.equal(a.address, b.address);
    assert.equal(later.dump(), storage.dump());
    assert.equal((await store.load())!.address, a.address);
  });

  test("says so if the browser keeps nothing", async () => {
    storage.setItem = () => {
      throw new DOMException("Full", "QuotaExceededError");
    };
    await assert.rejects(store.loadOrCreate(), failsWith("storage_blocked"));
    storage.getItem = () => {
      throw new DOMException("Blocked", "SecurityError");
    };
    assert.throws(() => store.exists(), failsWith("storage_blocked"));
  });
});

/** Freighter with one account in it. It signs whatever it is asked to, unless `refuses` is set. */
class FakeFreighter {
  isInstalled = true;
  refuses = false;
  networkPassphrase: string = config.networkPassphrase;
  windows = 0;
  private constructor(readonly key: Ed25519Signer) {}
  static create = async () => new FakeFreighter(await Ed25519Signer.random());

  isConnected = async () => ({ isConnected: this.isInstalled });
  requestAccess = async () =>
    this.refuses ? { address: "", error: { code: -4, message: "The user rejected this request." } } : { address: this.key.stellarAddress };
  getNetwork = async () => ({ network: "TESTNET", networkPassphrase: this.networkPassphrase });
  signTransaction = async (xdr: string) => {
    this.windows += 1;
    if (this.refuses) {
      return { signedTxXdr: "", signerAddress: "", error: { code: -4, message: "The user rejected this request." } };
    }
    const sdk = await loadStellarSdk();
    const transaction = sdk.TransactionBuilder.fromXDR(xdr, config.networkPassphrase);
    transaction.addSignature(this.key.stellarAddress, toBase64(await this.key.sign(transaction.hash())));
    return { signedTxXdr: transaction.toXDR(), signerAddress: this.key.stellarAddress };
  };
}

describe("Freighter", () => {
  test("gives the account, and a new session key on every connection", async () => {
    const freighter = await FakeFreighter.create();
    const connect = () => connectFreighter(config, async () => freighter as never);
    const [first, second] = [await connect(), await connect()];
    assert.equal(first.mode, "freighter");
    assert.equal(first.address, freighter.key.stellarAddress);
    assert.notEqual(first.session.publicKeyHex, freighter.key.publicKeyHex);
    assert.notEqual(first.session.publicKeyHex, second.session.publicKeyHex);
    assert.equal(freighter.windows, 0);
  });

  test("missing, unwilling or on another network", async () => {
    const freighter = await FakeFreighter.create();
    const connect = () => connectFreighter(config, async () => freighter as never);
    freighter.networkPassphrase = "Public Global Stellar Network ; September 2015";
    await assert.rejects(connect(), failsWith("wrong_network"));
    freighter.refuses = true;
    await assert.rejects(connect(), failsWith("rejected"));
    freighter.isInstalled = false;
    await assert.rejects(connect(), failsWith("not_installed"));
  });

  test("a signature by another account is refused", async () => {
    const freighter = await FakeFreighter.create();
    const wallet = await connectFreighter(config, async () => freighter as never);
    net.fund(wallet.address);
    const other = await Ed25519Signer.random();
    freighter.signTransaction = async (xdr) => ({ signedTxXdr: xdr, signerAddress: other.stellarAddress });
    await assert.rejects(ledger.deposit(wallet, wallet.session.publicKeyHex, 1n), failsWith("wrong_account"));
  });
});

describe("the way to a demo wallet that can chat", () => {
  async function provision(signal?: AbortSignal) {
    const steps: DemoProvisionStep[] = [];
    const result = await provisionDemoWallet({
      store,
      ledger,
      directory,
      config,
      fetch: net.fetch,
      sleep: async () => {},
      onStep: (step) => void steps.push(step),
      ...(signal ? { signal } : {}),
    });
    return { steps, result };
  }

  test("an unresolved deposit blocks retry before the faucet or changes to the signing key", async () => {
    ledger = new StarcastLedger(config, { fetch: net.fetch, transferStorage: storage });
    const wallet = await store.loadOrCreate();
    ledger.transfers!.start(wallet.address, { move: "deposit", hash: "c".repeat(64) });
    const previous = /Check the previous deposit in Wallet/;
    await assert.rejects(provision(), previous);
    await assert.rejects(depositAndAuthorize(ledger, wallet, 500n, () => assert.fail("must stop before signing")), previous);
    assert.deepEqual(net.writes, []);
  });

  test("takes every step once", async () => {
    const { steps, result } = await provision();
    assert.deepEqual(steps, ["creating", "friendbot", "trustline", "faucet", "depositing", "approving", "ready"]);
    assert.deepEqual(net.writes, ["friendbot", "change_trust", "faucet", "deposit", "approve_module"]);
    assert.equal(result.status, "ready");
    const status = await ledger.getVaultStatus(result.wallet.address);
    assert.equal(status.usdcStroops, 500_000n);
    assert.equal(status.account!.availableStroops, 2_000_000n);
    assert.equal(status.account!.signingKeyHex, result.wallet.session.publicKeyHex);
    assert.equal(status.moduleApproved, true);
  });

  test("does nothing the second time", async () => {
    await provision();
    const writes = net.writes.length;
    const { steps, result } = await provision();
    assert.deepEqual(steps, ["creating", "approving", "ready"]);
    assert.equal(result.status, "ready");
    assert.equal(net.writes.length, writes);
  });

  for (const faucet of ["missing", "limited"] as const) {
    test(`asks for USDC by hand if the faucet is ${faucet}, and goes on from there`, async () => {
      net.faucet = faucet;
      const { steps, result } = await provision();
      assert.deepEqual(steps.slice(-2), ["faucet", "needs_manual_faucet"]);
      assert.ok(result.status === "needs_manual_faucet");
      assert.equal(result.faucetUrl, "https://faucet.circle.com");
      assert.ok(result.reason.length > 0);
      net.accounts.get(result.wallet.address)!.usdc = 200_000_000n;
      const again = await provision();
      assert.deepEqual(again.steps, ["creating", "depositing", "approving", "ready"]);
      assert.equal(again.result.wallet.address, result.wallet.address);
    });
  }

  test("a faucet that does not know if it paid is waited for", async () => {
    net.faucet = "unconfirmed";
    assert.equal((await provision()).result.status, "ready");
  });

  test("a directory that is down is the same as no faucet", async () => {
    net.trouble = (call) => (call === "/v1/testnet/faucet" ? "offline" : undefined);
    assert.equal((await provision()).result.status, "needs_manual_faucet");
  });

  test("an account that somebody else has funded in the meantime is fine", async () => {
    const { address } = await store.loadOrCreate();
    net.trouble = (call) => {
      // Friendbot says no, because another tab has just been there.
      if (call !== "/") return undefined;
      net.fund(address, null);
      return new Response("{}", { status: 400 });
    };
    assert.equal((await provision()).result.status, "ready");
  });

  test("an error on the way loses nothing", async () => {
    net.trouble = (call) => (call === "/" ? new Response("{}", { status: 503 }) : undefined);
    await assert.rejects(provision(), { code: "friendbot_failed", retryable: true });
    const { address } = (await store.load())!;
    net.trouble = (call) => (call === "approve_module" ? "offline" : undefined);
    await assert.rejects(provision(), { code: "ledger_unreachable" });
    net.trouble = () => undefined;
    const { steps, result } = await provision();
    assert.deepEqual(steps, ["creating", "approving", "ready"]);
    assert.equal(result.wallet.address, address);
    assert.equal(net.writes.filter((write) => write === "deposit").length, 1);
  });

  test("stops before the next step once it is given up", async () => {
    const abort = new AbortController();
    net.trouble = (call) => {
      if (call === "/v1/testnet/faucet") abort.abort();
      return undefined;
    };
    await assert.rejects(provision(abort.signal), { name: "AbortError" });
    assert.ok(!net.writes.includes("deposit"));
  });
});

describe("what useWallet shows", () => {
  function controller(change: Partial<ConstructorParameters<typeof WalletController>[0]> = {}) {
    const wallet = new WalletController({
      config,
      store: new DemoWalletStore(storage, database),
      ledger,
      directory,
      storage,
      fetch: net.fetch,
      sleep: async () => {},
      watch: async () => () => {},
      ...change,
    });
    const steps = [wallet.getSnapshot().demoProvisionStep];
    wallet.subscribe(() => {
      const { demoProvisionStep } = wallet.getSnapshot();
      if (steps.at(-1) !== demoProvisionStep) steps.push(demoProvisionStep);
    });
    return { wallet, steps };
  }

  test("the whole demo, and the same wallet after a page load", async () => {
    const { wallet, steps } = controller();
    assert.equal(wallet.getSnapshot().mode, "none");
    assert.equal(await wallet.startDemo(), true);
    assert.deepEqual(steps, ["idle", "creating", "friendbot", "trustline", "faucet", "depositing", "approving", "ready"]);
    const { mode, address, sessionPkHex, isConnecting, error, hasDemoWallet } = wallet.getSnapshot();
    assert.deepEqual({ mode, isConnecting, error, hasDemoWallet }, { mode: "demo", isConnecting: false, error: null, hasDemoWallet: true });
    assert.match(sessionPkHex!, /^[0-9a-f]{64}$/);

    const writes = net.writes.length;
    const later = controller().wallet;
    await Promise.all([later.resume(), later.resume()]);
    assert.equal(later.getSnapshot().address, address);
    assert.equal(later.getSnapshot().demoProvisionStep, "ready");
    assert.equal(net.writes.length, writes);
  });

  test("two clicks start it once", async () => {
    const { wallet } = controller();
    assert.deepEqual(await Promise.all([wallet.startDemo(), wallet.startDemo()]), [true, true]);
    assert.deepEqual(net.writes, ["friendbot", "change_trust", "faucet", "deposit", "approve_module"]);
  });

  test("giving up and starting again does not deposit twice", async () => {
    const { wallet } = controller();
    const first = wallet.startDemo();
    while (!net.writes.includes("deposit")) await new Promise((resolve) => setTimeout(resolve, 1));
    wallet.disconnect();
    assert.equal(await wallet.startDemo(), true);
    assert.equal(await first, false);
    assert.equal(net.writes.filter((write) => write === "deposit").length, 1);
  });

  test("the manual faucet comes with a link", async () => {
    net.faucet = "limited";
    const { wallet } = controller();
    assert.equal(await wallet.startDemo(), false);
    const { demoProvisionStep, manualFaucetUrl, address } = wallet.getSnapshot();
    assert.equal(demoProvisionStep, "needs_manual_faucet");
    assert.equal(manualFaucetUrl, "https://faucet.circle.com");
    // After a page load it is there, but not said to be ready.
    const later = controller().wallet;
    await later.resume();
    assert.equal(later.getSnapshot().demoProvisionStep, "idle");
    net.accounts.get(address!)!.usdc = 5_000_000n;
    assert.equal(await later.startDemo(), true);
    assert.equal(later.getSnapshot().manualFaucetUrl, null);
  });

  test("an error is shown, and starting again goes on", async () => {
    net.trouble = (call) => (call === "/" ? "offline" : undefined);
    const { wallet } = controller();
    assert.equal(await wallet.startDemo(), false);
    assert.equal(wallet.getSnapshot().demoProvisionStep, "error");
    assert.match(wallet.getSnapshot().error!, /Friendbot/);
    net.trouble = () => undefined;
    assert.equal(await wallet.startDemo(), true);
    assert.equal(wallet.getSnapshot().error, null);
  });

  test("disconnecting keeps the demo wallet, and deleting it does not", async () => {
    const { wallet } = controller();
    await wallet.startDemo();
    const { address } = wallet.getSnapshot();
    wallet.disconnect();
    assert.equal(wallet.getSnapshot().active, null);
    assert.equal(wallet.getSnapshot().hasDemoWallet, true);
    const later = controller().wallet;
    await later.resume();
    assert.equal(later.getSnapshot().mode, "none");
    await later.startDemo();
    assert.equal(later.getSnapshot().address, address);
    assert.match((await later.exportDemoSecret())!, /^S/);
    assert.equal(await later.clearDemoWallet(), true);
    assert.equal(later.getSnapshot().hasDemoWallet, false);
    assert.equal(later.getSnapshot().mode, "none");
    assert.equal(storage.items.size, 0);
    assert.equal(await later.exportDemoSecret(), null);
  });

  test("a demo wallet that does not open stays until it is cleared, and then a new one starts", async () => {
    const { wallet } = controller();
    await wallet.startDemo();
    const { address } = wallet.getSnapshot();
    assert.equal(wallet.getSnapshot().isDemoUnreadable, false);
    const { key } = database;
    database.key = null;
    const later = controller().wallet;
    await later.resume();
    assert.equal(later.getSnapshot().isDemoUnreadable, true);
    assert.match(later.getSnapshot().error!, /can no longer open/);
    assert.equal(await later.startDemo(), false);
    assert.equal(later.getSnapshot().isDemoUnreadable, true);

    // It may only have been out of reach for a moment.
    database.key = key;
    assert.equal(await later.startDemo(), true);
    assert.equal(later.getSnapshot().address, address);
    assert.equal(later.getSnapshot().isDemoUnreadable, false);

    database.key = null;
    const last = controller().wallet;
    await last.resume();
    assert.equal(await last.clearDemoWallet(), true);
    assert.equal(last.getSnapshot().isDemoUnreadable, false);
    assert.equal(await last.startDemo(), true);
    assert.notEqual(last.getSnapshot().address, address);
  });

  test("Freighter signs for a new session key, and the page signs nothing it was not asked to", async () => {
    const freighter = await FakeFreighter.create();
    const connect = () => connectFreighter(config, async () => freighter as never);
    const { wallet } = controller({ connect });
    net.fund(freighter.key.stellarAddress);
    assert.equal(await wallet.connectFreighter(), true);
    assert.equal(wallet.getSnapshot().mode, "freighter");
    // Nothing to sign for without a deposit.
    assert.equal(freighter.windows, 0);
    const vault = new VaultController(ledger, wallet.getSnapshot().active);
    assert.equal(await vault.deposit("0.5"), true);
    assert.equal(freighter.windows, 2);
    assert.equal(vault.getSnapshot().sessionAuthorized, true);

    // The next page load: the key of the last one is gone.
    const before = storage.dump();
    assert.equal(await wallet.connectFreighter(), true);
    assert.equal(freighter.windows, 3);
    assert.deepEqual(net.writes, ["deposit", "approve_module", "rotate_signing_key"]);
    assert.equal((await ledger.getBuyer(freighter.key.stellarAddress))!.signingKeyHex, wallet.getSnapshot().sessionPkHex);
    assert.equal(storage.dump(), before);
    assert.equal(before, "[]");
  });

  test("a user who refuses to sign stays connected and can be asked again", async () => {
    const freighter = await FakeFreighter.create();
    net.fund(freighter.key.stellarAddress);
    net.ledger.deposit(freighter.key.stellarAddress, "11".repeat(32), 1_000_000n);
    const sign = freighter.signTransaction;
    freighter.signTransaction = async () => ({ signedTxXdr: "", signerAddress: "", error: { code: -4, message: "Rejected" } });
    const { wallet } = controller({ connect: () => connectFreighter(config, async () => freighter as never) });
    assert.equal(await wallet.connectFreighter(), false);
    assert.equal(wallet.getSnapshot().mode, "freighter");
    assert.equal(wallet.getSnapshot().error, "Rejected");
    const vault = new VaultController(ledger, wallet.getSnapshot().active);
    await vault.refresh();
    assert.equal(vault.getSnapshot().sessionAuthorized, false);
    freighter.signTransaction = sign;
    assert.equal(await vault.approveModule(), true);
    assert.equal(vault.getSnapshot().sessionAuthorized, true);
    assert.equal(vault.getSnapshot().moduleApproved, true);
  });

  test("without Freighter the demo wallet stays connected", async () => {
    const freighter = await FakeFreighter.create();
    freighter.isInstalled = false;
    const { wallet } = controller({ connect: () => connectFreighter(config, async () => freighter as never) });
    await wallet.startDemo();
    assert.equal(await wallet.connectFreighter(), false);
    assert.equal(wallet.getSnapshot().mode, "demo");
    assert.match(wallet.getSnapshot().error!, /Can’t find Freighter/);
  });

  test("another account in Freighter ends the connection", async () => {
    const freighter = await FakeFreighter.create();
    let change = () => {};
    let stopped = 0;
    const { wallet } = controller({
      connect: () => connectFreighter(config, async () => freighter as never),
      watch: async (_address, _config, onChange) => {
        change = onChange;
        return () => void (stopped += 1);
      },
    });
    await wallet.connectFreighter();
    change();
    assert.equal(wallet.getSnapshot().mode, "none");
    assert.match(wallet.getSnapshot().error!, /Freighter account or network changed/);
    assert.equal(stopped, 1);
  });
});

describe("what useVault shows", () => {
  async function openVault(): Promise<{ vault: VaultController; wallet: ActiveWallet }> {
    const wallet = await store.loadOrCreate();
    net.fund(wallet.address, 10_000_000n, 5_000_000_000n);
    return { vault: new VaultController(ledger, wallet), wallet };
  }

  test("nothing without a wallet", async () => {
    const vault = new VaultController(ledger, null);
    await vault.refresh();
    assert.equal(vault.getSnapshot().availableUsdc, null);
    assert.equal(await vault.deposit(1), false);
    assert.equal(vault.getSnapshot().error, "Connect a wallet first");
  });

  test("the money moves both ways", async () => {
    const { vault } = await openVault();
    await vault.refresh();
    assert.equal(vault.getSnapshot().walletUsdc, 1);
    assert.equal(vault.getSnapshot().walletXlm, 500);
    assert.equal(vault.getSnapshot().availableUsdc, 0);
    assert.equal(await vault.approveModule(), false);
    assert.match(vault.getSnapshot().error!, /Deposit some USDC first/);
    const deposit = vault.deposit(0.3);
    assert.equal(vault.getSnapshot().pending, "deposit");
    assert.equal(await vault.withdraw(0.1), false);
    assert.equal(await deposit, true);
    assert.equal(await vault.withdraw("0.1"), true);
    const { availableUsdc, lockedUsdc, walletUsdc, moduleApproved, sessionAuthorized, pending, error } = vault.getSnapshot();
    assert.deepEqual(
      { availableUsdc, lockedUsdc, walletUsdc, moduleApproved, sessionAuthorized, pending, error },
      { availableUsdc: 0.2, lockedUsdc: 0, walletUsdc: 0.8, moduleApproved: true, sessionAuthorized: true, pending: null, error: null },
    );
  });

  test("amounts that make no sense go nowhere", async () => {
    const { vault } = await openVault();
    for (const amount of ["", "0", "-1", "1e3", "1,5", "0.00000001", Number.NaN, -1, 0]) {
      assert.equal(await vault.deposit(amount), false, String(amount));
      assert.ok(vault.getSnapshot().error);
    }
    assert.deepEqual(net.writes, []);
  });

  test("an error of a refresh goes away with the next one, and that of an action stays", async () => {
    const { vault } = await openVault();
    net.trouble = () => "offline";
    await vault.refresh();
    assert.match(vault.getSnapshot().error!, /Could not reach/);
    net.trouble = () => undefined;
    await vault.refresh();
    assert.equal(vault.getSnapshot().error, null);
    assert.equal(await vault.withdraw(1), false);
    await vault.refresh();
    assert.match(vault.getSnapshot().error!, /no deposit yet/);
  });
});
