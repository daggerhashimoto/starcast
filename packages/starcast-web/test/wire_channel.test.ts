/**
 * Bytes: every signed form equals the reference implementation's and the contract's own vectors.
 * Behaviour: `BrowserBuyerChannel` against the real seller, and against someone hostile in between.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import * as reference from "@starcast/protocol";
import { bytesToHex, canonicalJson, hexToBytes, sha256Hex } from "../src/lib/bytes.js";
import { BrowserBuyerChannel } from "../src/lib/channel.js";
import { E2eeError } from "../src/lib/e2ee.js";
import { Ed25519Signer, verifyEd25519 } from "../src/lib/ed25519.js";
import { InsufficientFundsError, NetworkError, ReceiptError, ReplyError, SellerResponseError } from "../src/lib/errors.js";
import { decodeHeaderJson, encodeHeaderJson } from "../src/lib/headers.js";
import { ManifestError, signManifest, verifyManifest } from "../src/lib/manifest.js";
import { maxBillableInputTokens, nanodollarsToStroopsCeil, turnCeilingNanodollars, turnNanodollars } from "../src/lib/metering.js";
import { requestBudget } from "../src/lib/turn_budget.js";
import { ActivityJournal } from "../src/lib/activity.js";
import { MemoryStorage } from "./support.js";
import {
  ResponseHasher,
  pricingHashHex,
  readReceipt,
  receiptHashHex,
  signReceipt,
  signRequestAuth,
  usageHashHex,
  verifyReceipt,
  verifyRequestAuth,
} from "../src/lib/protocol.js";
import { addressScValXdr, decodeAccount, decodeSeed, encodeAccount, encodeContract, encodeSeed } from "../src/lib/strkey.js";
import * as wire from "../src/lib/wire.js";
import { MODEL, type Shop, TestSeller, ask, createLedger, editEvents, jsonError, offering, openShop, randomHex, readAll, waitFor } from "./support.js";

interface Vector {
  length: number;
  preimage_hex: string;
  signature_hex: string;
  inputs: Record<string, string | number>;
}
const vectors = JSON.parse(
  readFileSync(new URL("../../../../starcast-protocol/testdata/v2_wire_vectors.json", import.meta.url), "utf8"),
) as {
  buyer: string;
  buyer_xdr_hash_hex: string;
  buyer_signing_key: { seed_hex: string; public_key_hex: string };
  channels_contract_id: string;
  channels_contract_id_32_hex: string;
  network_id_hex: string;
  network_passphrase: string;
  cases: Record<
    string,
    {
      channel_id_hex: string;
      salt_hex: string;
      seller: string;
      seller_xdr_hash_hex: string;
      STARCAST_V2_RSV1: Vector;
      STARCAST_V2_TOP1: Vector;
      STARCAST_V2_SPD1: Vector;
    }
  >;
};

const SEED = "42".repeat(32);

describe("signed bytes", () => {
  test("reserve, top-up and voucher equal the contract's vectors, signatures included", async () => {
    const domain = await wire.createWireDomain(vectors.network_passphrase, vectors.channels_contract_id);
    assert.equal(domain.networkIdHex, vectors.network_id_hex);
    const signer = await Ed25519Signer.fromSeedHex(vectors.buyer_signing_key.seed_hex);
    assert.equal(signer.publicKeyHex, vectors.buyer_signing_key.public_key_hex);
    assert.equal(bytesToHex(await wire.addrXdrHash(vectors.buyer)), vectors.buyer_xdr_hash_hex);
    assert.equal(Object.keys(vectors.cases).length, 2);

    for (const [name, v] of Object.entries(vectors.cases)) {
      const salt = hexToBytes(v.salt_hex, 16, "salt");
      assert.equal(bytesToHex(await wire.addrXdrHash(v.seller)), v.seller_xdr_hash_hex, name);
      assert.equal(await wire.computeChannelId(signer.publicKeyHex, v.seller, salt), v.channel_id_hex, name);

      const r = v.STARCAST_V2_RSV1;
      const reserve: wire.ReserveAuthFields = {
        buyer: String(r.inputs.buyer),
        seller: String(r.inputs.seller),
        channelIdHex: String(r.inputs.channel_id_hex),
        channelSaltHex: v.salt_hex,
        maxAmountStroops: BigInt(r.inputs.max_amount_stroops!),
        deadlineLedger: Number(r.inputs.deadline_ledger),
        sessionTtlLedgers: Number(r.inputs.session_ttl_ledgers),
        reserveNonce: BigInt(r.inputs.reserve_nonce!),
      };
      const t = v.STARCAST_V2_TOP1;
      const topUp: wire.TopUpAuthFields = {
        channelIdHex: String(t.inputs.channel_id_hex),
        newReservedStroops: BigInt(t.inputs.new_reserved_stroops!),
        deadlineLedger: Number(t.inputs.deadline_ledger),
        seller: String(t.inputs.seller),
      };
      const s = v.STARCAST_V2_SPD1;
      const spending: wire.SpendingAuthFields = {
        channelIdHex: String(s.inputs.channel_id_hex),
        seq: BigInt(s.inputs.seq!),
        cumulativeAmountStroops: BigInt(s.inputs.cumulative_amount_stroops!),
        usageHashHex: String(s.inputs.usage_hash_hex),
        receiptHashHex: String(s.inputs.receipt_hash_hex),
      };
      const built = [
        [r, await wire.buildReserveAuthPreimage(domain, reserve), await wire.signReserveAuth(signer, domain, reserve)],
        [t, await wire.buildTopUpAuthPreimage(domain, topUp), await wire.signTopUpAuth(signer, domain, topUp)],
        [s, wire.buildSpendingAuthPreimage(domain, spending), await wire.signSpendingAuth(signer, domain, spending)],
      ] as const;
      for (const [vector, preimage, signed] of built) {
        assert.equal(preimage.length, vector.length, name);
        assert.equal(bytesToHex(preimage), vector.preimage_hex, name);
        assert.equal(signed.signatureHex, vector.signature_hex, name);
      }
    }
  });

  test("payment messages in JSON are read by the reference, and the other way round", async () => {
    const domain = await wire.createWireDomain(vectors.network_passphrase, vectors.channels_contract_id);
    const theirDomain = reference.createWireDomain(vectors.network_passphrase, vectors.channels_contract_id);
    const signer = await Ed25519Signer.random();
    const seller = reference.Ed25519Signer.random().stellarAddress;
    const id = await wire.newChannelId(signer.publicKeyHex, seller);
    const reserve = await wire.signReserveAuth(signer, domain, {
      ...id,
      buyer: signer.stellarAddress,
      seller,
      maxAmountStroops: 2n ** 100n,
      deadlineLedger: 4_294_967_295,
      sessionTtlLedgers: 720,
      reserveNonce: 2n ** 64n - 1n,
    });
    const reserveJson = JSON.parse(JSON.stringify(wire.reserveAuthToJson(domain, reserve))) as unknown;
    const theirs = reference.reserveAuthFromJson(theirDomain, reserveJson);
    assert.deepEqual({ ...theirs }, { ...reserve });
    assert.deepEqual(wire.reserveAuthFromJson(domain, reserveJson), reserve);
    assert.ok(reference.verifyReserveAuth(signer.publicKeyHex, theirDomain, theirs));
    assert.ok(reference.hasOwnChannelId(signer.publicKeyHex, theirs));
    assert.ok(await wire.verifyReserveAuth(signer.publicKeyHex, domain, reserve));
    assert.ok(!(await wire.verifyReserveAuth(signer.publicKeyHex, domain, { ...reserve, maxAmountStroops: 1n })));

    const topUp = await wire.signTopUpAuth(signer, domain, {
      channelIdHex: id.channelIdHex,
      newReservedStroops: 9n,
      deadlineLedger: 5,
      seller,
    });
    const theirTopUp = reference.topUpAuthFromJson(theirDomain, wire.topUpAuthToJson(domain, topUp));
    assert.ok(reference.verifyTopUpAuth(signer.publicKeyHex, theirDomain, theirTopUp));
    assert.ok(await wire.verifyTopUpAuth(signer.publicKeyHex, domain, topUp));

    const voucher = await wire.signSpendingAuth(signer, domain, {
      channelIdHex: id.channelIdHex,
      seq: 3n,
      cumulativeAmountStroops: 77n,
      usageHashHex: randomHex(32),
      receiptHashHex: randomHex(32),
    });
    const voucherJson = wire.spendingAuthToJson(domain, voucher);
    const theirVoucher = reference.spendingAuthFromJson(theirDomain, voucherJson);
    assert.ok(reference.verifySpendingAuth(signer.publicKeyHex, theirDomain, theirVoucher));
    assert.deepEqual(wire.spendingAuthFromJson(domain, voucherJson), voucher);
    assert.ok(await wire.verifySpendingAuth(signer.publicKeyHex, domain, voucher));
    assert.throws(() => wire.spendingAuthFromJson({ ...domain, networkIdHex: "00".repeat(32) }, voucherJson));
  });

  test("request signature, receipt and hashes equal the reference", async () => {
    const ours = await Ed25519Signer.fromSeedHex(SEED);
    const theirs = reference.Ed25519Signer.fromSeedHex(SEED);
    assert.equal(ours.publicKeyHex, theirs.publicKeyHex);
    assert.equal(ours.stellarAddress, theirs.stellarAddress);

    for (const extra of [{}, { pricing_hash: randomHex(32) }, { pricing_hash: randomHex(32), e2ee_hash: randomHex(32) }]) {
      const auth = {
        op: "infer" as const,
        channel_id: randomHex(32),
        request_id: "request_0001",
        request_hash: randomHex(32),
        ...extra,
        issued_at_unix: 1_798_242_296,
      };
      const signed = await signRequestAuth(ours, auth);
      assert.deepEqual(signed, reference.signRequestAuth(theirs, auth));
      assert.ok(reference.verifyRequestAuth(ours.publicKeyHex, signed));
      assert.ok(await verifyRequestAuth(ours.publicKeyHex, signed));
      assert.ok(!(await verifyRequestAuth(ours.publicKeyHex, { ...signed, op: "close" })));
    }

    const usage = { input_tokens: 5, cache_read_tokens: 1, cache_write_tokens: 2, output_tokens: 7, reasoning_tokens: 3 };
    const receipt = {
      receipt_version: 1 as const,
      request_id: "request_0001",
      channel_id: randomHex(32),
      seller_ed25519_pk: ours.publicKeyHex,
      service_id: MODEL,
      seq: "1",
      usage,
      pricing_nusd: offering.pricing_nusd,
      turn_nusd: "2970",
      cumulative_nusd: "2970",
      cumulative_amount_stroops: "30",
      request_hash: randomHex(32),
      response_hash: randomHex(32),
      finish_reason: "stop" as const,
      issued_at_unix: 1_798_242_296,
    };
    const signed = await signReceipt(ours, receipt);
    assert.deepEqual(signed, reference.signReceipt(theirs, receipt));
    assert.equal(await receiptHashHex(signed), reference.receiptHashHex(signed));
    assert.equal(await usageHashHex(usage), reference.usageHashHex(usage));
    assert.ok(reference.verifyReceipt(signed));
    assert.ok(await verifyReceipt(readReceipt(JSON.parse(JSON.stringify(signed)))));
    assert.ok(!(await verifyReceipt({ ...signed, turn_nusd: "1" })));

    const key = hexToBytes(randomHex(32), 32, "key");
    for (const hashKey of [undefined, key]) {
      assert.equal(
        await pricingHashHex(offering.pricing_nusd, hashKey),
        reference.pricingHashHex(offering.pricing_nusd, hashKey && Buffer.from(hashKey)),
      );
      const a = new ResponseHasher(hashKey);
      const b = new reference.ResponseHasher(hashKey && Buffer.from(hashKey));
      const deltas = [
        { type: "delta" as const, text: "Grüße 🌍" },
        { type: "delta" as const, reasoning: 'a "quote"\n' },
        { type: "delta" as const, tool_call: { index: 0, id: "c1", name: "f", arguments: "{}" } },
      ];
      for (const delta of deltas) {
        a.add(delta);
        b.add(delta);
      }
      assert.equal(await a.digestHex(), b.digestHex());
    }
  });

  test("metering equals the reference, long context included", () => {
    const pricing = {
      ...offering.pricing_nusd,
      long_context_threshold: 100,
      long_context: { input: 160, cache_read: 20, cache_write: 160, output: 480 },
    };
    for (const [input, cached, output] of [[100, 0, 1], [99, 2, 50], [0, 0, 0], [5_000, 123, 9]] as const) {
      const usage = {
        input_tokens: input,
        cache_read_tokens: cached,
        cache_write_tokens: 0,
        output_tokens: output,
        reasoning_tokens: 2,
      };
      assert.equal(turnNanodollars(usage, pricing), reference.turnNanodollars(usage, pricing));
      assert.equal(turnCeilingNanodollars(input, output, pricing), reference.turnCeilingNanodollars(input, output, pricing));
      assert.equal(maxBillableInputTokens(input), reference.maxBillableInputTokens(input));
    }
  });

  test("addresses: strkey and XDR equal the reference, and a typing mistake is noticed", async () => {
    const signer = await Ed25519Signer.random();
    const raw = hexToBytes(signer.publicKeyHex, 32, "key");
    assert.equal(encodeAccount(raw), signer.stellarAddress);
    assert.deepEqual(decodeAccount(signer.stellarAddress), raw);
    assert.equal(addressScValXdr(signer.stellarAddress).length, 44);
    assert.equal(addressScValXdr(encodeContract(raw)).length, 40);
    assert.deepEqual(decodeSeed(encodeSeed(raw)), raw);
    const at = 20;
    const wrong = signer.stellarAddress[at] === "A" ? "B" : "A";
    const typo = signer.stellarAddress.slice(0, at) + wrong + signer.stellarAddress.slice(at + 1);
    assert.throws(() => decodeAccount(typo));
    const secret = encodeSeed(raw);
    assert.throws(
      () => decodeSeed(`${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`),
      (err: Error) => !err.message.includes(secret.slice(0, 10)),
    );
  });

  test("refuses signatures under keys of small order", async () => {
    const identity = `01${"00".repeat(31)}`;
    // Holds for every message under the identity key, unless such keys are refused.
    const forged = `${identity}${"00".repeat(32)}`;
    assert.equal(await verifyEd25519(identity, new Uint8Array(3), forged), false);
    assert.equal(await verifyEd25519("zz", new Uint8Array(3), forged), false);
  });

  test("canonical JSON equals the reference and refuses what has no one form", () => {
    const value = { b: [1, null, true, "ü\u2028"], a: { z: 1, Z: undefined, "10": 2, "9": 3 }, "\u{1f600}": 1, "\ufb33": 2 };
    assert.equal(canonicalJson(value), reference.canonicalJson(value));
    for (const bad of [1.5, NaN, 2 ** 53, undefined, 1n]) assert.throws(() => canonicalJson(bad), TypeError);
  });

  test("headers are base64url JSON that the reference reads", () => {
    const value = { a: "Grüße?>~", b: [1, 2, 3] };
    assert.equal(encodeHeaderJson(value), reference.encodeHeaderJson(value));
    assert.deepEqual(reference.decodeHeaderJson(encodeHeaderJson(value), "x"), value);
    assert.deepEqual(decodeHeaderJson(encodeHeaderJson(value), "x"), value);
    for (const bad of ["", "a b", "====", "e30=", "x".repeat(4_097)]) assert.throws(() => decodeHeaderJson(bad, "x"));
  });
});

describe("manifest", () => {
  const nowUnix = 1_798_242_300;
  const make = (change: Partial<reference.OfferingManifest> = {}) => {
    const seller = new TestSeller(createLedger());
    seller.now = () => nowUnix * 1_000;
    return seller.manifest(change as Partial<reference.SignedOfferingManifest>);
  };
  const rejects = async (value: unknown, reason: ManifestError["reason"], label?: string) =>
    assert.rejects(
      verifyManifest(value, { nowUnix }),
      (err: unknown) => err instanceof ManifestError && err.reason === reason,
      label,
    );

  test("accepts what the reference signs, and signs the same bytes", async () => {
    const manifest = make();
    const read = await verifyManifest(JSON.parse(JSON.stringify(manifest)), { nowUnix });
    assert.deepEqual(read, reference.verifyManifest(manifest, { nowUnix }));
    const signer = await Ed25519Signer.fromSeedHex(SEED);
    const theirs = reference.Ed25519Signer.fromSeedHex(SEED);
    const { sig: _sig, ...unsigned } = manifest;
    assert.equal((await signManifest(signer, unsigned)).sig, reference.signManifest(theirs, unsigned).sig);
  });

  test("a manifest captured from the live directory verifies", async () => {
    const live = JSON.parse(
      readFileSync(new URL("../../../testdata/live_manifest.json", import.meta.url), "utf8"),
    ) as reference.SignedOfferingManifest;
    const read = await verifyManifest(live, { nowUnix: live.issued_at_unix + 1 });
    assert.equal(read.seller_ed25519_pk, live.seller_ed25519_pk);
    assert.ok(read.encryption_x25519_pk);
  });

  test("a field of a newer version stays signed but is left out", async () => {
    const manifest = make({ future: 1 } as object);
    assert.ok(!("future" in (await verifyManifest(manifest, { nowUnix }))));
    await rejects({ ...manifest, future: 2 }, "bad_signature");
  });

  test("refuses changed, stale and malformed ones", async () => {
    const manifest = make();
    await rejects({ ...manifest, ttl_sec: 301 }, "bad_signature");
    const { encryption_x25519_pk: _key, ...stripped } = manifest;
    await rejects(stripped, "bad_signature", "without its encryption key");
    await rejects({ ...manifest, encryption_x25519_pk: null }, "invalid");
    await rejects(make({ encryption_x25519_pk: "00".repeat(32) }), "invalid");
    await rejects(make({ issued_at_unix: nowUnix - 301 }), "expired");
    await rejects(make({ issued_at_unix: nowUnix + 61 }), "from_the_future");
    await rejects(make({ seller_address: reference.Ed25519Signer.random().stellarAddress }), "invalid");
    await rejects(make({ offerings: [offering, offering] }), "invalid");
    await rejects(make({ offerings: [] }), "invalid");
    await rejects(make({ tunnel_id: "node_0000000000000000" }), "invalid");
    await rejects(null, "invalid");
  });

  test("a direct endpoint must be a public https host", async () => {
    const direct = (endpoint_url: string) => make({ endpoint_mode: "direct", tunnel_id: null, endpoint_url });
    const bad = [
      "http://seller.example",
      "https://127.0.0.1",
      "https://[::1]",
      "https://[::ffff:10.0.0.1]",
      "https://169.254.169.254",
      "https://metadata.google.internal",
      "https://localhost",
      "https://user:pw@seller.example",
      "https://seller.example/?a=1",
      "javascript:alert(1)",
    ];
    for (const url of bad) await rejects(direct(url), "invalid", url);
    for (const url of ["https://seller.example", "https://8.8.8.8:8443/base"]) {
      assert.equal((await verifyManifest(direct(url), { nowUnix })).endpoint_url, url);
    }
    const local = await verifyManifest(direct("http://127.0.0.1:9000"), { nowUnix, allowLocalEndpoints: true });
    assert.equal(local.endpoint_url, "http://127.0.0.1:9000");
  });
});

const e2eeError = (reason: E2eeError["reason"]) => (err: unknown) => err instanceof E2eeError && err.reason === reason;
const sellerError = (code: string) => (err: unknown) => err instanceof SellerResponseError && err.code === code;
const replyError = (code: string) => (err: unknown) => err instanceof ReplyError && err.code === code;

describe("channel", () => {
  test("an encrypted turn: opens, answers, bills and pays", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    const { text, receipt, types } = await readAll(channel.infer(ask("a secret question")));
    assert.equal(text, "You said: a secret question");
    assert.equal(types.at(-1), "receipt");
    assert.equal(types.at(-2), "done");
    assert.deepEqual(shop.seller.model.prompts, ["a secret question"]);

    const [first, paid] = shop.seller.requests;
    assert.equal(first!.op, "infer");
    assert.deepEqual(Object.keys(JSON.parse(first!.body) as object).sort(), ["ct", "v"]);
    assert.ok(first!.headers["x-starcast-reserve"]);
    const auth = decodeHeaderJson(first!.headers["x-starcast-auth"]!, "auth") as reference.SignedRequestAuth;
    assert.equal(auth.e2ee_hash, await sha256Hex(first!.headers["x-starcast-e2ee"]!));
    assert.equal(auth.request_hash, await sha256Hex(first!.body));
    assert.notEqual(auth.pricing_hash, await pricingHashHex(offering.pricing_nusd), "the plain hash names the model");
    for (const { headers, body } of shop.seller.requests) {
      const seen = body + Object.values(headers).map((v) => Buffer.from(v, "base64url").toString()).join("");
      assert.ok(!seen.includes("secret") && !seen.includes(MODEL), "nothing on the way shows the prompt or the model");
    }

    assert.equal(paid!.op, "voucher");
    assert.equal(channel.voucher!.seq, 1n);
    assert.equal(channel.cumulativeNusd, BigInt(receipt.turn_nusd));
    assert.equal(shop.seller.book.find(channel.channelIdHex)!.state.voucher!.seq, 1n);
    assert.equal(shop.ledger.getChannel(channel.channelIdHex)!.status, "active");
  });

  test("later turns use the same channel, and closing settles exactly the total", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    for (const text of ["one", "two two", "three three three"]) await readAll(channel.infer(ask(text)));
    assert.equal(shop.seller.requests.filter((r) => r.headers["x-starcast-reserve"]).length, 1);
    assert.equal(channel.voucher!.seq, 3n);

    const spent = channel.voucher!.cumulativeAmountStroops;
    assert.equal(spent, (channel.cumulativeNusd + 99n) / 100n);
    const ack = await channel.close();
    assert.equal(ack!.status, "settled");
    assert.equal(ack!.spentStroops, spent);
    assert.equal(shop.ledger.getChannel(channel.channelIdHex)!.status, "closed");
    const account = shop.ledger.getBuyer(shop.buyer.stellarAddress)!;
    assert.equal(account.lockedStroops, 0n);
    assert.equal(account.availableStroops, 2_000_000n - spent);
    assert.ok(!channel.isUsable && !channel.mayBeOpen);
    assert.equal(await channel.close(), null);
    await assert.rejects(readAll(channel.infer(ask("late"))), sellerError("channel_closed"));
    assert.ok(shop.seller.requests.at(-1)!.headers["x-starcast-e2ee"], "the close request is encrypted to as well");
  });

  test("nothing is sent, signed or locked before the first turn", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    assert.equal(channel.mayBeOpen, false);
    assert.equal(await channel.close(), null);
    assert.equal(shop.seller.requests.length, 0);
  });

  test("reasoning comes apart from the answer", async () => {
    const shop = await openShop();
    shop.seller.model.behaviour = "reasons";
    const { text, reasoning, receipt } = await readAll((await shop.channel()).infer(ask("why")));
    assert.equal(reasoning, "Let me think. ");
    assert.equal(text, "You said: why");
    assert.equal(receipt.usage.reasoning_tokens, 4);
  });

  test("turns at the same time are billed one after another", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    const replies = await Promise.all(["a", "b", "c"].map((text) => readAll(channel.infer(ask(text)))));
    assert.deepEqual(replies.map((r) => r.text), ["You said: a", "You said: b", "You said: c"]);
    assert.equal(channel.voucher!.seq, 3n);
    assert.equal((await channel.close())!.status, "settled");
  });

  /** Stops a reply after its second word and waits until the seller has written the bill. */
  async function stopEarly(shop: Shop, channel: BrowserBuyerChannel) {
    shop.seller.model.behaviour = "hangs";
    const stop = new AbortController();
    let deltas = 0;
    await assert.rejects(
      async () => {
        for await (const event of channel.infer(ask("a long story please"), { signal: stop.signal })) {
          if (event.type === "delta") deltas += 1;
          if (deltas === 2) stop.abort();
        }
      },
      (err: Error) => err.name === "AbortError",
    );
    assert.equal(channel.isBusy, false);
    assert.equal(channel.voucher, null);
    await waitFor(() => shop.seller.book.find(channel.channelIdHex)!.state.unpaid.length === 1, "the bill is there");
    shop.seller.model.behaviour = "good";
  }

  test("a stopped reply is billed with a later request, and paid", async () => {
    const shop = await openShop();
    const journal = new ActivityJournal(new MemoryStorage());
    const channel = await shop.channel({ observe: journal.observe });
    await stopEarly(shop, channel);
    const first = journal.getSnapshot().entries[0]!;
    assert.equal(first.stage, "interrupted");
    assert.equal(first.bill, undefined);
    // Until then the seller waits for the voucher without asking.
    shop.seller.now = () => Date.now() + 11_000;
    const { text } = await readAll(channel.infer(ask("next")));
    assert.equal(text, "You said: next");
    assert.equal(channel.voucher!.seq, 2n);
    const infers = shop.seller.requests.filter((r) => r.op === "infer");
    const ids = infers.map((r) => (decodeHeaderJson(r.headers["x-starcast-auth"]!, "auth") as { request_id: string }).request_id);
    assert.equal(ids.length, 3);
    assert.equal(ids[1], ids[2], "the same request, so that the seller cannot bill it twice");
    const { entries } = journal.getSnapshot();
    assert.equal(entries.length, 2, "a repeated request ID is a single attempt");
    const late = entries.find(entry => entry.requestId === first.requestId)!;
    assert.equal(late.stage, "authorized");
    assert.equal(late.partial, true);
    assert.equal(late.responseChecked, false);
    assert.equal(late.bill!.seq, "1");
    assert.equal(entries.find(entry => entry.requestId !== first.requestId)!.bill!.seq, "2");
    assert.equal((await channel.close())!.spentStroops, channel.voucher!.cumulativeAmountStroops);
  });

  test("a bill that overtakes an earlier one waits for it, and closing pays both", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    await stopEarly(shop, channel);
    await readAll(channel.infer(ask("next")));
    assert.equal(channel.voucher, null, "the second bill cannot be signed before the first is known");
    assert.equal((await channel.close())!.spentStroops, channel.voucher!.cumulativeAmountStroops);
    assert.equal(channel.voucher!.seq, 2n);
  });

  test("closing pays for a reply that was stopped just before", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    shop.seller.model.behaviour = "hangs";
    const stop = new AbortController();
    await assert.rejects(async () => {
      for await (const event of channel.infer(ask("a long story please"), { signal: stop.signal })) {
        if (event.type === "usage") stop.abort();
      }
    });
    const ack = await channel.close();
    assert.equal(ack!.status, "settled");
    assert.ok(ack!.spentStroops > 0n);
  });

  test("a voucher that gets lost does not spoil the reply, and comes with the next request", async () => {
    const shop = await openShop({ policy: { unpaidGraceSec: 5 } });
    const channel = await shop.channel();
    shop.intercept = (url, init, next) =>
      url.endsWith("/voucher") ? Promise.reject(new TypeError("Failed to fetch")) : next(url, init);
    assert.equal((await readAll(channel.infer(ask("one")))).text, "You said: one");
    assert.equal((await readAll(channel.infer(ask("two")))).text, "You said: two");
    assert.ok(shop.seller.requests[1]!.headers["x-starcast-voucher"]);
    shop.intercept = (url, init, next) => next(url, init);
    assert.equal((await channel.close())!.spentStroops, channel.voucher!.cumulativeAmountStroops);
  });

  test("raises the reserve before a turn that it does not cover", async () => {
    const shop = await openShop();
    const channel = await shop.channel({}, { maxAmountStroops: 100_000n });
    await readAll(channel.infer(ask("small")));
    // Each holds 8,192 tokens at 240 nUSD, so 19,661 stroops. Four of them fit.
    const big = ask("big", { max_output_tokens: 8_192 });
    await Promise.all([1, 2, 3, 4].map(() => readAll(channel.infer(big))));
    assert.equal(channel.reservedStroops, 100_000n);
    shop.seller.offered = { ...offering, pricing_nusd: { ...offering.pricing_nusd, output: 2_400 } };
    const dear = await shop.channel({}, { maxAmountStroops: 100_000n });
    await readAll(dear.infer(ask("small")));
    const required = nanodollarsToStroopsCeil(dear.cumulativeNusd + requestBudget(big, shop.seller.offered.pricing_nusd).maxNusd);
    assert.ok(required > 200_000n, "even a template or cache write must fit");
    await readAll(dear.infer(big));
    assert.equal(dear.reservedStroops, required);
    assert.equal(shop.ledger.getChannel(dear.channelIdHex)!.reservedStroops, required);
  });

  test("tops up when the seller asks for it, within the buyer's own limit", async () => {
    const shop = await openShop();
    const channel = await shop.channel({ maxReserveStroops: 600_000n });
    await readAll(channel.infer(ask("one")));
    let asked = 0;
    const refuseOnce = (required: string) => {
      asked = 0;
      shop.intercept = (url, init, next) =>
        url.endsWith("/infer") && asked++ === 0
          ? Promise.resolve(
              jsonError(402, { code: "top_up_required", message: "More", retryable: false, required_reserved_stroops: required }),
            )
          : next(url, init);
    };
    refuseOnce("550000");
    await readAll(channel.infer(ask("two")));
    assert.equal(channel.reservedStroops, 600_000n);
    refuseOnce("999999999");
    await assert.rejects(readAll(channel.infer(ask("three"))), InsufficientFundsError);
    assert.equal(channel.reservedStroops, 600_000n);
  });

  test("the public topUp raises the reserve on the ledger", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    await readAll(channel.infer(ask("one")));
    const ack = await channel.topUp(700_000n, shop.ledger.sequence + 100);
    assert.equal(ack.reservedStroops, 700_000n);
    assert.equal(shop.ledger.getChannel(channel.channelIdHex)!.reservedStroops, 700_000n);
  });

  test("a refusal is read from its encrypted part", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    await assert.rejects(readAll(channel.infer(ask("x", { max_output_tokens: 8_193 }))), (err: unknown) => {
      assert.ok(err instanceof SellerResponseError);
      assert.equal(err.code, "invalid_request");
      assert.match(err.message, /at most 8192/);
      return true;
    });
    shop.seller.offered = { ...offering, pricing_nusd: { ...offering.pricing_nusd, input: 81 } };
    await assert.rejects(readAll(channel.infer(ask("x"))), sellerError("price_changed"));
  });

  test("a model that fails costs nothing", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    for (const behaviour of ["down", "breaks_off"] as const) {
      shop.seller.model.behaviour = behaviour;
      await assert.rejects(readAll(channel.infer(ask("x y z"))), replyError("upstream_error"));
    }
    shop.seller.model.behaviour = "good";
    await readAll(channel.infer(ask("x")));
    assert.equal(channel.voucher!.seq, 1n);
  });

  test("a channel of an earlier page load can be closed with its key", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    await readAll(channel.infer(ask("one")));
    const manifest = await verifyManifest(shop.seller.manifest(), { nowUnix: Math.floor(Date.now() / 1000) });
    const resumed = BrowserBuyerChannel.resume(
      {
        signer: shop.buyer,
        buyer: shop.buyer.stellarAddress,
        manifest,
        domain: shop.domain,
        directoryUrl: "https://directory.test",
        fetchManifest: async () => shop.seller.manifest(),
        funding: { latestLedger: async () => 0, availableStroops: async () => 0n },
        fetch: shop.fetch,
      },
      channel.channelIdHex,
    );
    assert.equal(resumed.isUsable, false);
    assert.equal((await resumed.close())!.spentStroops, channel.voucher!.cumulativeAmountStroops);
  });
});

describe("encryption cannot be taken away", () => {
  test("a seller without a key is refused before anything is sent, unless the buyer allows it", async () => {
    const shop = await openShop({ encrypts: false });
    const channel = await shop.channel();
    await assert.rejects(readAll(channel.infer(ask("hello"))), e2eeError("downgraded"));
    assert.equal(shop.seller.requests.length, 0);

    const { text } = await readAll(channel.infer(ask("hello"), { requireE2ee: false }));
    assert.equal(text, "You said: hello");
    assert.equal(channel.isEncrypted, false);
    assert.equal(shop.seller.requests[0]!.headers["x-starcast-e2ee"], undefined);
  });

  test("a seller with a key gets ciphertext even if the buyer does not insist", async () => {
    const shop = await openShop();
    const channel = await shop.channel({ requireE2ee: false });
    await readAll(channel.infer(ask("private"), { requireE2ee: false }));
    assert.ok(!shop.seller.requests[0]!.body.includes("private"));
  });

  test("a reply without the encryption header is refused", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    for (const value of [undefined, "0", "2"]) {
      shop.intercept = async (url, init, next) => {
        const response = await next(url, init);
        const headers = new Headers(response.headers);
        headers.delete("x-starcast-e2ee");
        if (value) headers.set("x-starcast-e2ee", value);
        return new Response(response.body, { status: response.status, headers });
      };
      await assert.rejects(readAll(channel.infer(ask("x"))), e2eeError("downgraded"));
    }
    assert.equal(channel.voucher, null);
  });

  test("a plain event in an encrypted reply is refused, whatever its type", async () => {
    const plain = [
      { type: "delta", text: "injected" },
      { type: "done", finish_reason: "stop" },
      { type: "error", error: { code: "x", message: "y", retryable: true } },
      { type: "usage", input_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0, reasoning_tokens: 0 },
    ];
    for (const event of plain) {
      const shop = await openShop();
      const channel = await shop.channel();
      shop.intercept = async (url, init, next) => {
        const response = await next(url, init);
        if (!url.endsWith("/infer")) return response;
        const line = `event: ${event.type}\ndata: ${JSON.stringify(event)}`;
        return editEvents(response, (events) => [events[0]!, line, ...events.slice(1)]);
      };
      await assert.rejects(readAll(channel.infer(ask("x"))), e2eeError("downgraded"), event.type);
      assert.equal(channel.voucher, null);
    }
  });

  test("a changed, dropped, swapped or repeated event is refused, and nothing is paid", async () => {
    const edits: Record<string, (events: string[]) => string[]> = {
      dropped: ([a, _b, ...rest]) => [a!, ...rest],
      swapped: ([a, b, ...rest]) => [b!, a!, ...rest],
      repeated: ([a, ...rest]) => [a!, a!, ...rest],
      changed: ([a, ...rest]) => [a!.replace(/"ct":"(.)/, (_, c: string) => `"ct":"${c === "A" ? "B" : "A"}`), ...rest],
    };
    for (const [name, edit] of Object.entries(edits)) {
      const shop = await openShop();
      const channel = await shop.channel();
      shop.intercept = async (url, init, next) => {
        const response = await next(url, init);
        return url.endsWith("/infer") ? editEvents(response, edit) : response;
      };
      await assert.rejects(readAll(channel.infer(ask("x y"))), e2eeError("bad_message"), name);
      assert.equal(channel.voucher, null, name);
    }
  });

  test("a reply cut anywhere before its receipt throws", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    let now = Date.now();
    shop.seller.now = () => now;
    for (const keep of [0, 1, 3, -1]) {
      shop.intercept = async (url, init, next) => {
        const response = await next(url, init);
        return url.endsWith("/infer") && response.ok ? editEvents(response, (events) => events.slice(0, keep)) : response;
      };
      await assert.rejects(readAll(channel.infer(ask("x y z"))), replyError("cut_off"), `first ${keep}`);
    }
    // The bills for them are real, and get paid like those of stopped replies, once they are overdue.
    now += 5_000;
    shop.intercept = (url, init, next) => next(url, init);
    await readAll(channel.infer(ask("x")));
    assert.equal(channel.voucher!.seq, 5n);
  });

  test("tampered error details throw instead of being believed", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    shop.intercept = async (url, init, next) => {
      const { error } = (await (await next(url, init)).json()) as { error: { e2ee: { ct: string } } };
      error.e2ee.ct = `${error.e2ee.ct[0] === "A" ? "B" : "A"}${error.e2ee.ct.slice(1)}`;
      return jsonError(400, error);
    };
    await assert.rejects(readAll(channel.infer(ask("x", { max_output_tokens: 9_999 }))), e2eeError("bad_message"));
  });
});

describe("a new encryption key of the seller", () => {
  test("is taken from a newer manifest, with one retry under a new request ID", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    await readAll(channel.infer(ask("one")));
    shop.seller.rotateEncryptionKey();
    const { text } = await readAll(channel.infer(ask("two")));
    assert.equal(text, "You said: two");
    const infers = shop.seller.requests.filter((r) => r.op === "infer");
    assert.equal(infers.length, 3);
    const ids = infers.map((r) => (decodeHeaderJson(r.headers["x-starcast-auth"]!, "auth") as { request_id: string }).request_id);
    assert.equal(new Set(ids).size, 3);
    assert.equal((await channel.close())!.status, "settled");
  });

  test("is not given up for an older manifest, one without a key or another seller's", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    const { issued_at_unix: now } = shop.seller.manifest();
    const older = shop.seller.manifest({ issued_at_unix: now - 1 });
    shop.seller.rotateEncryptionKey();
    const current = shop.seller.manifest();
    const { encryption_x25519_pk: key, sig: _sig, ...withoutKey } = current;
    channel.adopt(current);
    channel.adopt(older);
    channel.adopt(reference.signManifest(shop.seller.signer, { ...withoutKey, issued_at_unix: now + 1 }));
    channel.adopt(new TestSeller(shop.ledger).manifest({ issued_at_unix: now + 1 }));
    await readAll(channel.infer(ask("one")));
    const [first, ...retries] = shop.seller.requests.filter((r) => r.op === "infer");
    assert.equal(reference.readE2eeHeader(first!.headers["x-starcast-e2ee"]!).seller_x25519_pk, key);
    assert.deepEqual(retries, []);
  });

  test("also works for the first request and for closing", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    shop.seller.rotateEncryptionKey();
    await readAll(channel.infer(ask("one")));
    shop.seller.rotateEncryptionKey();
    assert.equal((await channel.close())!.status, "settled");
  });

  test("is not tried a second time", async () => {
    const shop = await openShop();
    const channel = await shop.channel({
      fetchManifest: async () => {
        const manifest = shop.seller.manifest();
        shop.seller.rotateEncryptionKey();
        return manifest;
      },
    });
    shop.seller.rotateEncryptionKey();
    await assert.rejects(readAll(channel.infer(ask("one"))), sellerError("encryption_key_rotated"));
    assert.equal(shop.seller.requests.length, 2);
    assert.deepEqual(shop.seller.model.prompts, []);
  });

  test("never comes from a manifest that lacks a key, is old, unchanged, forged or someone else's", async () => {
    const shop = await openShop();
    const other = new TestSeller(shop.ledger);
    const nowUnix = Math.floor(Date.now() / 1000);
    const cases: [string, () => unknown, (err: unknown) => boolean][] = [
      ["unchanged", () => unchanged, sellerError("encryption_key_rotated")],
      ["replayed", () => shop.seller.manifest({ issued_at_unix: nowUnix - 100 }), sellerError("encryption_key_rotated")],
      ["other seller", () => other.manifest(), e2eeError("bad_key")],
      [
        "forged",
        () => ({ ...shop.seller.manifest(), encryption_x25519_pk: other.e2ee!.publicKeyHex }),
        (err) => err instanceof ManifestError && err.reason === "bad_signature",
      ],
      [
        "no key",
        () => {
          const { encryption_x25519_pk: _key, sig: _sig, ...rest } = shop.seller.manifest();
          return reference.signManifest(shop.seller.signer, rest);
        },
        e2eeError("downgraded"),
      ],
      [
        "dearer",
        () => shop.seller.manifest({ offerings: [{ ...offering, pricing_nusd: { ...offering.pricing_nusd, input: 999 } }] }),
        sellerError("price_changed"),
      ],
    ];
    const unchanged = shop.seller.manifest();
    for (const [name, fetchManifest, expected] of cases) {
      const channel = await shop.channel({ fetchManifest: async () => fetchManifest() });
      const key = shop.seller.e2ee;
      shop.seller.rotateEncryptionKey();
      await assert.rejects(readAll(channel.infer(ask("secret"))), expected, name);
      shop.seller.rotateEncryptionKey(key);
    }
    assert.deepEqual(shop.seller.model.prompts, []);
    assert.ok(shop.seller.requests.every((r) => r.headers["x-starcast-e2ee"] && !r.body.includes("secret")));
  });
});

describe("wrong bills are not paid", () => {
  /** A seller in plain text, whose receipt is changed and signed again, as only the seller could. */
  async function withReceipt(change: (receipt: reference.SignedReceipt) => Partial<reference.SignedReceipt>, resign = true) {
    const shop = await openShop({ encrypts: false });
    const channel = await shop.channel({ requireE2ee: false });
    shop.intercept = async (url, init, next) => {
      const response = await next(url, init);
      if (!url.endsWith("/infer")) return response;
      return editEvents(response, (events) =>
        events.map((event) => {
          if (!event.startsWith("event: receipt")) return event;
          const { receipt } = JSON.parse(event.split("data: ")[1]!) as { receipt: reference.SignedReceipt };
          const changed = { ...receipt, ...change(receipt) };
          const signed = resign ? reference.signReceipt(shop.seller.signer, changed) : changed;
          return `event: receipt\ndata: ${JSON.stringify({ type: "receipt", receipt: signed })}`;
        }),
      );
    };
    const result = readAll(channel.infer(ask("one two three")));
    return { channel, result };
  }

  const cases: Record<string, (r: reference.SignedReceipt) => Partial<reference.SignedReceipt>> = {
    "a higher price": (r) => ({ pricing_nusd: { ...r.pricing_nusd, input: 8_000 } }),
    "a higher cost": (r) => ({ turn_nusd: String(BigInt(r.turn_nusd) + 1n) }),
    "a higher running total": (r) => ({ cumulative_nusd: String(BigInt(r.cumulative_nusd) + 100n) }),
    "a higher amount": (r) => ({ cumulative_amount_stroops: String(BigInt(r.cumulative_amount_stroops) + 1n) }),
    "another reply": () => ({ response_hash: "11".repeat(32) }),
    "another request": () => ({ request_hash: "11".repeat(32) }),
    "another model": () => ({ service_id: "other/model" }),
    "another channel": () => ({ channel_id: "11".repeat(32) }),
    "another request ID": () => ({ request_id: "request_other" }),
    "more output than asked for": (r) => billed(r, { output_tokens: 257 }),
    "more input than sent": (r) => billed(r, { input_tokens: 1_000_000 }),
    "output that never came": (r) => billed(r, { output_tokens: 200 }),
  };
  function billed(r: reference.SignedReceipt, change: Partial<reference.Usage>): Partial<reference.SignedReceipt> {
    const usage = { ...r.usage, ...change };
    const nusd = reference.turnNanodollars(usage, r.pricing_nusd);
    return {
      usage,
      turn_nusd: String(nusd),
      cumulative_nusd: String(nusd),
      cumulative_amount_stroops: String((nusd + 99n) / 100n),
    };
  }
  for (const [name, change] of Object.entries(cases)) {
    test(name, async () => {
      const { channel, result } = await withReceipt(change);
      await assert.rejects(result, ReceiptError);
      assert.equal(channel.voucher, null);
      assert.equal(channel.isUsable, false, "a seller that sent a wrong bill gets no further request");
    });
  }

  test("a receipt that someone on the way changed", async () => {
    const { channel, result } = await withReceipt((r) => ({ finish_reason: r.finish_reason, issued_at_unix: 1 }), false);
    await assert.rejects(result, ReceiptError);
    assert.equal(channel.voucher, null);
  });

  test("the unchanged receipt passes, so the cases above fail for their own reason", async () => {
    const { channel, result } = await withReceipt(() => ({}));
    await result;
    assert.equal(channel.voucher!.seq, 1n);
  });

  test("a model server that counts tokens nobody received", async () => {
    const shop = await openShop();
    shop.seller.model.behaviour = "overbills";
    const channel = await shop.channel();
    await assert.rejects(readAll(channel.infer(ask("x", { max_output_tokens: 4_096 }))), ReceiptError);
    assert.equal(channel.voucher, null);
  });
});

describe("the connection", () => {
  test("a seller that cannot be reached is a NetworkError, and the same channel works later", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    shop.intercept = () => Promise.reject(new TypeError("Failed to fetch"));
    await assert.rejects(readAll(channel.infer(ask("x"))), NetworkError);
    shop.intercept = (url, init, next) => next(url, init);
    assert.equal((await readAll(channel.infer(ask("x")))).text, "You said: x");
  });

  test("an error page that is not JSON is still an error with a status", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    shop.intercept = async () => new Response("<html>Bad gateway</html>", { status: 502 });
    await assert.rejects(readAll(channel.infer(ask("x"))), (err: unknown) => {
      return err instanceof SellerResponseError && err.status === 502 && err.code === "unknown" && err.retryable;
    });
  });

  test("requests carry no cookies, no referrer and follow no redirect", async () => {
    const shop = await openShop();
    const channel = await shop.channel();
    let seen: RequestInit | undefined;
    let seenUrl = "";
    shop.intercept = (url, init, next) => {
      if (url.endsWith("/infer")) [seen, seenUrl] = [init, url];
      return next(url, init);
    };
    await readAll(channel.infer(ask("x")));
    assert.equal(seenUrl, `https://directory.test/v1/route/${shop.seller.signer.publicKeyHex}/infer`);
    assert.equal(seen!.credentials, "omit");
    assert.equal(seen!.redirect, "error");
    assert.equal(seen!.referrerPolicy, "no-referrer");
  });
});
