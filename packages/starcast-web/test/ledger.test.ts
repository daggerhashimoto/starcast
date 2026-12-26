/** The ledger client against a fake Testnet that checks signatures and sequence numbers like the real one. */

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { type StellarSdk, loadStellarSdk } from "../src/lib/stellarSdk.js";
import { toBase64 } from "../src/lib/bytes.js";
import { Ed25519Signer } from "../src/lib/ed25519.js";
import { LedgerError, StarcastLedger, type TransactionSigner } from "../src/lib/soroban.js";
import { FakeTestnet, config } from "./testnet.js";
import { ask, readAll } from "./support.js";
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
    const id = await openChannel();
    const first = await ledger.reclaimChannel(signer, id);
    assert.equal(first.status, "waiting");
    assert.ok(first.status === "waiting" && first.secondsLeft > 800 && first.secondsLeft <= 900);
    // Too early: it signs nothing.
    const writes = net.writes.length;
    assert.equal((await ledger.reclaimChannel(signer, id)).status, "waiting");
    assert.equal(net.writes.length, writes);
    net.ledger.sequence = first.status === "waiting" ? first.unlockLedger : 0;
    assert.deepEqual(await ledger.reclaimChannel(signer, id), { status: "returned" });
    assert.equal((await ledger.getBuyer(signer.address))!.availableStroops, 2_000_000n);
    // Again is harmless.
    assert.deepEqual(await ledger.reclaimChannel(signer, id), { status: "returned" });
  });

  test("a channel that was never opened has nothing to return", async () => {
    assert.deepEqual(await ledger.reclaimChannel(signer, "cd".repeat(32)), { status: "returned" });
  });

  test("an early finalize is refused by its name", async () => {
    const id = await openChannel();
    await assert.rejects(ledger.finalizeTimeoutClose(signer, id), failsWith("close_timeout_active"));
  });
});
