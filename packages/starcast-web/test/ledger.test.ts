/** The ledger client against a fake Testnet that checks signatures and sequence numbers like the real one. */

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { type StellarSdk, loadStellarSdk } from "../src/lib/stellarSdk.js";
import { toBase64 } from "../src/lib/bytes.js";
import { Ed25519Signer } from "../src/lib/ed25519.js";
import { LedgerError, StarcastLedger, type TransactionSigner } from "../src/lib/soroban.js";
import { FakeTestnet, config } from "./testnet.js";
import { ask, MemoryStorage, readAll } from "./support.js";
import { BrowserBuyerChannel } from "../src/lib/channel.js";
import { verifyManifest } from "../src/lib/manifest.js";
import { createWireDomain } from "../src/lib/wire.js";

let net: FakeTestnet;
let ledger: StarcastLedger;
let key: Ed25519Signer;
let signer: TransactionSigner;
let sdk: StellarSdk;

function signerOf(session: Ed25519Signer): TransactionSigner {
  return {
    address: session.stellarAddress,
    async signTransaction(xdr) {
      const transaction = sdk.TransactionBuilder.fromXDR(xdr, config.networkPassphrase);
      transaction.addSignature(session.stellarAddress, toBase64(await session.sign(transaction.hash())));
      return transaction.toXDR();
    },
  };
}

const failsWith = (code: string, retryable?: boolean) => (err: unknown) => {
  assert.ok(err instanceof LedgerError, `expected a LedgerError, got ${String(err)}`);
  assert.equal(err.code, code);
  if (retryable !== undefined) assert.equal(err.retryable, retryable);
  return true;
};

beforeEach(async () => {
  sdk = await loadStellarSdk();
  net = new FakeTestnet();
  globalThis.fetch = net.fetch as typeof fetch;
  ledger = new StarcastLedger(config, { fetch: net.fetch, sleep: async () => {} });
  key = await Ed25519Signer.random();
  signer = signerOf(key);
});

describe("reading", () => {
  test("an account that does not exist has nothing", async () => {
    assert.deepEqual(await ledger.getVaultStatus(signer.address), {
      exists: false,
      xlmStroops: 0n,
      usdcStroops: null,
      account: null,
      moduleApproved: false,
      moduleFrozen: false,
    });
  });

  test("balances are those of Circle's USDC, not of another token with that name", async () => {
    net.fund(signer.address, 12_345_678n, 99_000_000n);
    assert.deepEqual(await ledger.getBalances(signer.address), {
      exists: true,
      xlmStroops: 99_000_000n,
      usdcStroops: 12_345_678n,
    });
    net.fund(signer.address, null);
    assert.equal((await ledger.getBalances(signer.address)).usdcStroops, null);
  });

  test("the latest ledger comes with a small answer", async () => {
    net.ledger.sequence = 4_321;
    assert.equal(await ledger.latestLedger(), 4_321);
  });

  test("a server that is down is a retryable error, and not an empty account", async () => {
    net.fund(signer.address);
    net.trouble = () => "offline";
    await assert.rejects(ledger.getVaultStatus(signer.address), failsWith("ledger_unreachable", true));
    net.trouble = () => new Response("busy", { status: 503 });
    await assert.rejects(ledger.getBalances(signer.address), failsWith("ledger_unreachable", true));
  });
});

describe("the vault", () => {
  test("a later freeze or a permission outage stops new locks without hiding funds or preventing an exit", async () => {
    net.fund(signer.address, 10_000_000n);
    await ledger.deposit(signer, key.publicKeyHex, 2_000_000n);
    await ledger.approveModule(signer);
    net.moduleFrozen = true;
    const status = await ledger.getVaultStatus(signer.address);
    assert.equal(status.moduleApproved, true);
    assert.equal(status.moduleFrozen, true);
    await assert.rejects(ledger.checkNewLocks(), failsWith("module_frozen"));
    await assert.rejects(ledger.deposit(signer, key.publicKeyHex, 2_000_000n), failsWith("module_frozen"));
    await ledger.withdraw(signer, 1_000_000n);
    net.trouble = call => ["is_module_frozen", "is_module_approved"].includes(call) ? "offline" : undefined;
    const uncertain = await ledger.getVaultStatus(signer.address);
    assert.equal(uncertain.moduleApproved, null);
    assert.equal(uncertain.moduleFrozen, null);
    assert.equal(uncertain.account?.availableStroops, 1_000_000n);
    await assert.rejects(ledger.checkNewLocks());
    await ledger.withdraw(signer, 1_000_000n);
    assert.equal((await ledger.getBuyer(signer.address))!.availableStroops, 0n);
    assert.deepEqual(net.writes, ["deposit", "approve_module", "withdraw", "withdraw"]);
  });

  test("deposit, approve, withdraw and bump the nonce", async () => {
    net.fund(signer.address, 10_000_000n);
    assert.match(await ledger.deposit(signer, key.publicKeyHex, 2_000_000n), /^[0-9a-f]{64}$/);
    assert.equal((await ledger.getVaultStatus(signer.address)).moduleApproved, false);
    await ledger.approveModule(signer);
    await ledger.withdraw(signer, 500_000n);
    await ledger.bumpNonce(signer, 7n);
    assert.deepEqual(await ledger.getVaultStatus(signer.address), {
      exists: true,
      xlmStroops: 100_000_000_000n,
      usdcStroops: 8_500_000n,
      moduleApproved: true,
      moduleFrozen: false,
      account: {
        address: signer.address,
        signingKeyHex: key.publicKeyHex,
        availableStroops: 1_500_000n,
        lockedStroops: 0n,
        activeChannels: 0,
        reserveNonceFloor: 7n,
      },
    });
    assert.deepEqual(net.writes, ["deposit", "approve_module", "withdraw", "bump_nonce_floor"]);
  });

  test("another key can take over", async () => {
    net.fund(signer.address);
    const next = await Ed25519Signer.random();
    await ledger.deposit(signer, key.publicKeyHex, 1_000_000n);
    await ledger.rotateSigningKey(signer, next.publicKeyHex);
    const account = (await ledger.getBuyer(signer.address))!;
    assert.equal(account.signingKeyHex, next.publicKeyHex);
    assert.equal(account.reserveNonceFloor, 1n);
  });

  test("a refusal of the contract has a name, and nothing is signed for it", async () => {
    let signatures = 0;
    const counting = { ...signer, signTransaction: (xdr: string) => (signatures++, signer.signTransaction(xdr)) };
    net.fund(signer.address, 1_000n);
    await assert.rejects(ledger.withdraw(counting, 1n), failsWith("buyer_not_found"));
    await assert.rejects(ledger.deposit(counting, key.publicKeyHex, 5_000n), failsWith("transfer_refused"));
    await assert.rejects(ledger.finalizeTimeoutClose(counting, "ab".repeat(32)), failsWith("channel_not_found"));
    assert.equal(signatures, 0);
    await ledger.deposit(counting, key.publicKeyHex, 1_000n);
    await assert.rejects(ledger.withdraw(counting, 1_001n), failsWith("insufficient_available"));
    assert.equal(signatures, 1);
  });

  test("an account without XLM is told so", async () => {
    await assert.rejects(ledger.deposit(signer, key.publicKeyHex, 1n), failsWith("account_missing"));
    net.fund(signer.address);
    net.trouble = (call) => (call === "getLedgerEntries" ? "offline" : undefined);
    await assert.rejects(ledger.deposit(signer, key.publicKeyHex, 1n), failsWith("ledger_unreachable", true));
  });

  test("no money goes to contracts that do not belong together", async () => {
    net.fund(signer.address);
    net.tokenContract = config.channelsContract;
    await assert.rejects(ledger.deposit(signer, key.publicKeyHex, 1_000_000n), failsWith("wrong_contracts"));
    assert.deepEqual(net.writes, []);
  });
});

describe("sending", () => {
  beforeEach(() => void net.fund(signer.address, 10_000_000n));

  test("two transactions at once do not take the same sequence number", async () => {
    await Promise.all([
      ledger.deposit(signer, key.publicKeyHex, 1_000_000n),
      ledger.deposit(signer, key.publicKeyHex, 2_000_000n),
      new StarcastLedger(config, { fetch: net.fetch, sleep: async () => {} }).approveModule(signer),
    ]);
    assert.equal((await ledger.getBuyer(signer.address))!.availableStroops, 3_000_000n);
  });

  test("a server that lags behind is asked again", async () => {
    net.staleReads = 1;
    await ledger.deposit(signer, key.publicKeyHex, 1_000_000n);
    assert.deepEqual(net.writes, ["deposit"]);
  });

  test("if the answer to a deposit gets lost, it is looked up and not repeated", async () => {
    net.losesSendReplies = true;
    await ledger.deposit(signer, key.publicKeyHex, 1_000_000n);
    assert.deepEqual(net.writes, ["deposit"]);
    assert.equal((await ledger.getBuyer(signer.address))!.availableStroops, 1_000_000n);
  });

  test("a deposit whose fate is unknown is no error to retry", async () => {
    net.trouble = (call) => (call === "sendTransaction" || call === "getTransaction" ? "offline" : undefined);
    await assert.rejects(ledger.deposit(signer, key.publicKeyHex, 1_000_000n), failsWith("unconfirmed", false));
  });

  test("a lost confirmation survives reload and can be checked without a second signature or blocking a withdrawal", async () => {
    const storage = new MemoryStorage();
    const make = () => new StarcastLedger(config, { fetch: net.fetch, sleep: async () => {}, transferStorage: storage });
    const first = make();
    net.trouble = call => call === "getTransaction" ? "offline" : undefined;
    await assert.rejects(first.deposit(signer, key.publicKeyHex, 1_000_000n), failsWith("unconfirmed", false));
    const next = make();
    const [missing] = next.transfers!.list(signer.address);
    assert.ok(missing);
    assert.match(missing.hash, /^[0-9a-f]{64}$/);
    assert.equal(missing.move, "deposit");
    assert.equal(await next.checkTransfer(signer.address, missing), "unknown");
    assert.equal(await next.checkTransfer("another-buyer", missing), "unknown");
    const counting = { address: signer.address, signTransaction: async () => assert.fail("unexpected signature") };
    await assert.rejects(next.deposit(counting, key.publicKeyHex, 1_000_000n), failsWith("unconfirmed", false));
    net.trouble = () => undefined;
    await next.withdraw(signer, 500_000n);
    assert.deepEqual(net.writes, ["deposit", "withdraw"]);
    assert.deepEqual(next.transfers!.list(signer.address), [missing]);
    assert.equal(await next.checkTransfer(signer.address, missing), "confirmed");
    assert.deepEqual(first.transfers!.list(signer.address), []);
    assert.equal((await ledger.getBuyer(signer.address))!.availableStroops, 500_000n);
    assert.deepEqual(net.writes, ["deposit", "withdraw"]);
    assert.equal(storage.keys("starcast.v2.transfer.").length, 0);
  });

  for (const failure of ["ignored", "quota", "unavailable"] as const) {
    test(`reminder storage (${failure}) requires approval before signing and permits withdrawal`, async () => {
      const storage = new MemoryStorage();
      if (failure === "unavailable") storage.getItem = () => { throw new Error("denied"); };
      storage.setItem = () => {
        if (failure !== "ignored") throw new Error("full");
      };
      let approved = false;
      let reviewedHash = "";
      const tracked = new StarcastLedger(config, {
        fetch: net.fetch, sleep: async () => {}, transferStorage: storage,
        confirmTemporaryTransfer: async ({ buyer, amount, transfer }) => {
          assert.equal(buyer, signer.address);
          assert.equal(amount, 123_456n);
          assert.equal(transfer.move, "withdraw");
          assert.match(transfer.hash, /^[0-9a-f]{64}$/);
          reviewedHash = transfer.hash;
          return approved;
        },
      });
      const neverSign = { address: signer.address, signTransaction: async () => assert.fail("unexpected signature") };
      await ledger.deposit(signer, key.publicKeyHex, 1_000_000n);
      await assert.rejects(tracked.withdraw(neverSign, 123_456n), failsWith("reminder_unavailable"));
      assert.deepEqual(net.writes, ["deposit"]);
      assert.deepEqual(tracked.transfers!.list(signer.address), []);
      approved = true;
      net.trouble = call => call === "getTransaction" ? "offline" : undefined;
      await assert.rejects(tracked.withdraw(signer, 123_456n), failsWith("unconfirmed"));
      const row = { hash: reviewedHash, move: "withdraw" as const, temporary: true };
      assert.deepEqual(tracked.transfers!.list(signer.address), [row]);
      await assert.rejects(tracked.withdraw(neverSign, 123_456n), failsWith("unconfirmed"));
      net.trouble = () => undefined;
      assert.equal(await tracked.checkTransfer(signer.address, row), "confirmed");
      assert.deepEqual(tracked.transfers!.list(signer.address), []);
      assert.deepEqual(net.writes, ["deposit", "withdraw"]);
      assert.equal((await tracked.getBuyer(signer.address))!.availableStroops, 876_544n);
      assert.equal(await tracked.withdraw(signer, 123_456n), reviewedHash);
    });
  }

  test("a different public reminder arriving during review stops the pending signature", async () => {
    const storage = new MemoryStorage();
    let pendingKey = "";
    storage.setItem = key => { pendingKey = key; };
    const tracked = new StarcastLedger(config, {
      transferStorage: storage, fetch: net.fetch, sleep: async () => {},
      confirmTemporaryTransfer: async () => {
        storage.items.set(pendingKey, "b".repeat(64));
        return true;
      },
    });
    const neverSign = { address: signer.address, signTransaction: async () => assert.fail("unexpected signature") };
    await assert.rejects(tracked.deposit(neverSign, key.publicKeyHex, 1_000_000n), failsWith("reminder_changed"));
    assert.deepEqual(net.writes, []);
    assert.deepEqual(tracked.transfers!.list(signer.address), [{ hash: "b".repeat(64), move: "deposit" }]);
    assert.equal(storage.items.get(pendingKey), "b".repeat(64));
  });

  test("unrelated and inconsistent RPC confirmations leave the correct reminder in place", async () => {
    const tracked = new StarcastLedger(config, { transferStorage: new MemoryStorage(), sleep: async () => {} });
    const deposit = await tracked.deposit(signer, key.publicKeyHex, 1_000_000n);
    const read = async (hash: string) => (await net.fetch(config.rpcUrl, { method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: { hash } }),
    })).json() as Promise<{ result: { status: string } }>;
    const earlier = await read(deposit);
    net.trouble = call => call === "getTransaction" ? Response.json(earlier) : undefined;
    await assert.rejects(tracked.withdraw(signer, 250_000n), failsWith("unconfirmed"));
    const [pending] = tracked.transfers!.list(signer.address);
    assert.ok(pending);
    assert.notEqual(pending.hash, deposit);
    assert.equal(await tracked.checkTransfer(signer.address, pending), "unknown");
    net.trouble = () => undefined;
    const actual = await read(pending.hash);
    for (const status of ["FAILED", "OTHER"]) {
      net.trouble = call => call === "getTransaction"
        ? Response.json({ ...actual, result: { ...actual.result, status } }) : undefined;
      assert.equal(await tracked.checkTransfer(signer.address, pending), "unknown");
      assert.deepEqual(tracked.transfers!.list(signer.address), [pending]);
    }
    net.trouble = () => undefined;
    assert.equal(await tracked.checkTransfer(signer.address, pending), "confirmed");
    assert.deepEqual(tracked.transfers!.list(signer.address), []);
    const wrong = { move: "withdraw" as const, hash: deposit };
    tracked.transfers!.start(signer.address, wrong);
    assert.equal(await tracked.checkTransfer(signer.address, wrong), "unknown");
    assert.deepEqual(tracked.transfers!.list(signer.address), [wrong]);
    assert.deepEqual(net.writes, ["deposit", "withdraw"]);
  });

  test("an unknown transaction remains unresolved until independently checked and stale checks cannot erase a later hash", async () => {
    const store = new MemoryStorage();
    const tracked = new StarcastLedger(config, { transferStorage: store });
    const a = { move: "withdraw" as const, hash: "a".repeat(64) };
    const b = { ...a, hash: "b".repeat(64) };
    tracked.transfers!.start(signer.address, a);
    assert.equal(await tracked.checkTransfer(signer.address, a), "unknown");
    assert.deepEqual(tracked.transfers!.list(signer.address), [a]);
    tracked.transfers!.remove(signer.address, a);
    tracked.transfers!.start(signer.address, b);
    tracked.transfers!.remove(signer.address, a);
    assert.deepEqual(tracked.transfers!.list(signer.address), [b]);
    const scoped = new StarcastLedger({ ...config, depositsContract: config.channelsContract }, { transferStorage: store });
    assert.deepEqual(scoped.transfers!.list(signer.address), []);
  });

  test("a wallet cannot swap the transaction for another one", async () => {
    const other = signerOf(key);
    let first: string | undefined;
    const swapping: TransactionSigner = {
      address: signer.address,
      signTransaction: (xdr) => other.signTransaction((first ??= xdr)),
    };
    await ledger.deposit(swapping, key.publicKeyHex, 1_000_000n);
    await assert.rejects(ledger.withdraw(swapping, 1n), failsWith("wallet_changed_transaction"));
    assert.deepEqual(net.writes, ["deposit"]);
  });

  test("the user says no", async () => {
    const refusing = { ...signer, signTransaction: () => Promise.reject(new Error("User declined")) };
    await assert.rejects(ledger.deposit(refusing, key.publicKeyHex, 1n), /User declined/);
    // The queue goes on after it.
    await ledger.deposit(signer, key.publicKeyHex, 1n);
  });

  test("the trustline goes through Horizon", async () => {
    net.fund(signer.address, null);
    await ledger.addUsdcTrustline(signer);
    assert.equal((await ledger.getBalances(signer.address)).usdcStroops, 0n);
    net.trouble = (call) => (call === "/transactions" ? new Response("{}", { status: 400 }) : undefined);
    await assert.rejects(ledger.addUsdcTrustline(signer), failsWith("trustline_failed"));
  });
});

describe("a seller that is gone", () => {
  /** Opens a channel with one paid turn, and never closes it. */
  async function openChannel(): Promise<string> {
    net.fund(signer.address, 10_000_000n);
    await ledger.deposit(signer, key.publicKeyHex, 2_000_000n);
    await ledger.approveModule(signer);
    const seller = net.addSeller();
    const channel = await BrowserBuyerChannel.create(
      {
        signer: key,
        buyer: signer.address,
        manifest: await verifyManifest(seller.manifest(), { nowUnix: Math.floor(Date.now() / 1000) }),
        domain: await createWireDomain(config.networkPassphrase, config.channelsContract),
        directoryUrl: config.directoryUrl,
        fetchManifest: async () => seller.manifest(),
        funding: { latestLedger: () => ledger.latestLedger(), availableStroops: async () => 0n },
        fetch: net.fetch,
      },
      { maxAmountStroops: 500_000n, deadlineLedger: net.ledger.sequence + 60, sessionTtlLedgers: 5_000, reserveNonce: 0n },
    );
    await readAll(channel.infer(ask("hello")));
    return channel.channelIdHex;
  }

  test("its channel is on the ledger with everything that was signed", async () => {
    const id = await openChannel();
    const channel = (await ledger.getChannel(id))!;
    assert.equal(channel.status, "active");
    assert.equal(channel.buyer, signer.address);
    assert.equal(channel.signingKeyHex, key.publicKeyHex);
    assert.equal(channel.seller, net.sellers[0]!.signer.stellarAddress);
    assert.equal(channel.reservedStroops, 500_000n);
    assert.equal(channel.closeRequestedLedger, 0);
  });

  test("the reserve comes back in two calls, with the waiting time in between", async () => {
    const channelId = await openChannel();
    const refund = { channelId, action: "refund", reservedStroops: 500_000n } as const;
    const first = await ledger.reclaimChannel(signer, { ...refund, action: "close" });
    assert.equal(first.status, "waiting");
    assert.ok(first.status === "waiting" && first.secondsLeft > 800 && first.secondsLeft <= 900);
    // Too early: it signs nothing.
    const writes = net.writes.length;
    assert.equal((await ledger.reclaimChannel(signer, refund)).status, "waiting");
    assert.equal(net.writes.length, writes);
    net.ledger.sequence = first.status === "waiting" ? first.unlockLedger : 0;
    assert.deepEqual(await ledger.reclaimChannel(signer, refund), { status: "returned" });
    assert.equal((await ledger.getBuyer(signer.address))!.availableStroops, 2_000_000n);
    // A second attempt cannot claim to have made the refund.
    assert.deepEqual(await ledger.reclaimChannel(signer, refund), { status: "closed" });
  });

  test("a channel that was never opened has nothing to return", async () => {
    const intent = { channelId: "cd".repeat(32), action: "close", reservedStroops: 500_000n } as const;
    assert.deepEqual(await ledger.reclaimChannel(signer, intent), { status: "absent" });
  });

  test("rejects another wallet before signing and refunds an expired active lock in one transaction", async () => {
    const channelId = await openChannel();
    const refund = { channelId, action: "refund", reservedStroops: 500_000n } as const;
    const writes = net.writes.length;
    await assert.rejects(ledger.reclaimChannel({ ...signer, address: net.sellers[0]!.signer.stellarAddress }, refund), failsWith("wrong_buyer"));
    assert.equal(net.writes.length, writes);
    net.ledger.sequence = (await ledger.getChannel(channelId))!.expiryLedger + 1;
    assert.deepEqual(await ledger.reclaimChannel(signer, refund), { status: "returned" });
    assert.equal(net.writes.length, writes + 1);
    assert.equal((await ledger.getBuyer(signer.address))!.lockedStroops, 0n);
  });

  test("an outdated reserve or operation returns to review without asking the wallet to sign", async () => {
    const channelId = await openChannel();
    const close = { channelId, action: "close", reservedStroops: 500_000n } as const;
    const refused = { ...signer, signTransaction: async () => assert.fail("unexpected signature") };
    const writes = net.writes.length;
    assert.deepEqual(await ledger.reclaimChannel(refused, { ...close, reservedStroops: 400_000n }), { status: "changed" });
    assert.deepEqual(await ledger.reclaimChannel(refused, { ...close, action: "refund" }), { status: "changed" });
    net.ledger.sequence = (await ledger.getChannel(channelId))!.expiryLedger + 1;
    assert.deepEqual(await ledger.reclaimChannel(refused, close), { status: "changed" });
    assert.deepEqual(await ledger.reclaimChannel(refused, { ...close, action: "refund", reservedStroops: 400_000n }), { status: "changed" });
    assert.equal(net.writes.length, writes);
    assert.equal(net.ledger.getChannel(channelId)!.status, "active");
  });

  test("a close landing at expiry never signs a refund on the buyer’s behalf", async () => {
    const channelId = await openChannel();
    const close = { channelId, action: "close", reservedStroops: 500_000n } as const;
    const expiry = (await ledger.getChannel(channelId))!.expiryLedger;
    net.ledger.sequence = expiry;
    const writes = net.writes.length;
    let signatures = 0;
    const counting = { ...signer, signTransaction: (xdr: string) => { signatures++; return signer.signTransaction(xdr); } };
    assert.deepEqual(await ledger.reclaimChannel(counting, close), { status: "waiting", unlockLedger: expiry + 1, secondsLeft: 0 });
    assert.equal(signatures, 1);
    assert.deepEqual(net.writes.slice(writes), ["request_close"]);
    assert.equal(net.ledger.getChannel(channelId)!.status, "close_requested");
    assert.equal(net.ledger.getBuyer(signer.address)!.lockedStroops, 500_000n);
    assert.deepEqual(await ledger.reclaimChannel(counting, { ...close, action: "refund" }), { status: "returned" });
    assert.equal(signatures, 2);
    assert.deepEqual(net.writes.slice(writes), ["request_close", "finalize_timeout_close"]);
  });

  test("an early finalize is refused by its name", async () => {
    const id = await openChannel();
    await assert.rejects(ledger.finalizeTimeoutClose(signer, id), failsWith("close_timeout_active"));
  });
});
