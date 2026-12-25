/** v2 wire formats against the vectors of the Rust `starcast-wire` crate, and exact metering. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import {
  type ReserveAuthFields,
  type SpendingAuthFields,
  type TopUpAuthFields,
  ChannelMeter,
  Ed25519Signer,
  MAX_I128,
  MAX_U64,
  type PricingNusd,
  RESERVE_AUTH_LEN,
  SPENDING_AUTH_LEN,
  TOP_UP_AUTH_LEN,
  WrongDomainError,
  ZERO_USAGE,
  addrXdrHash,
  buildReserveAuthPreimage,
  buildSpendingAuthPreimage,
  buildTopUpAuthPreimage,
  canonicalJson,
  computeChannelId,
  createWireDomain,
  extractContractId32,
  fromHex,
  nanodollarsToStroopsCeil,
  readPricing,
  reserveAuthFromJson,
  reserveAuthToJson,
  signReserveAuth,
  signSpendingAuth,
  signTopUpAuth,
  spendingAuthFromJson,
  spendingAuthToJson,
  topUpAuthFromJson,
  topUpAuthToJson,
  turnCeilingNanodollars,
  turnNanodollars,
  verifyEd25519,
  verifyReserveAuth,
  verifySpendingAuth,
  verifyTopUpAuth,
} from "../v2_wire.js";
import { reserveScVal, spendingScVal, topUpScVal } from "../v2_settlement.js";
import { V2_WIRE_VECTORS as V } from "./vectors.js";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const domain = createWireDomain(V.network_passphrase, V.channels_contract_id);
const signer = Ed25519Signer.fromSeedHex(V.buyer_signing_key.seed_hex);

test("the shared values match the Rust vectors", () => {
  assert.equal(V.schema, "starcast-v2-wire-vectors/1");
  assert.equal(domain.networkIdHex, V.network_id_hex);
  assert.equal(hex(extractContractId32(V.channels_contract_id)), V.channels_contract_id_32_hex);
  assert.equal(hex(addrXdrHash(V.buyer)), V.buyer_xdr_hash_hex);
  assert.equal(signer.publicKeyHex, V.buyer_signing_key.public_key_hex);
  assert.throws(() => extractContractId32(V.buyer), /not a contract address/);
});

for (const [name, vector] of Object.entries(V.cases)) {
  const reserve: ReserveAuthFields = {
    buyer: vector.STARCAST_V2_RSV1.inputs.buyer,
    seller: vector.STARCAST_V2_RSV1.inputs.seller,
    channelIdHex: vector.STARCAST_V2_RSV1.inputs.channel_id_hex,
    channelSaltHex: vector.salt_hex,
    maxAmountStroops: BigInt(vector.STARCAST_V2_RSV1.inputs.max_amount_stroops),
    deadlineLedger: vector.STARCAST_V2_RSV1.inputs.deadline_ledger,
    sessionTtlLedgers: vector.STARCAST_V2_RSV1.inputs.session_ttl_ledgers,
    reserveNonce: BigInt(vector.STARCAST_V2_RSV1.inputs.reserve_nonce),
  };
  const topUp: TopUpAuthFields = {
    channelIdHex: vector.STARCAST_V2_TOP1.inputs.channel_id_hex,
    newReservedStroops: BigInt(vector.STARCAST_V2_TOP1.inputs.new_reserved_stroops),
    deadlineLedger: vector.STARCAST_V2_TOP1.inputs.deadline_ledger,
    seller: vector.STARCAST_V2_TOP1.inputs.seller,
  };
  const spending: SpendingAuthFields = {
    channelIdHex: vector.STARCAST_V2_SPD1.inputs.channel_id_hex,
    seq: BigInt(vector.STARCAST_V2_SPD1.inputs.seq),
    cumulativeAmountStroops: BigInt(vector.STARCAST_V2_SPD1.inputs.cumulative_amount_stroops),
    usageHashHex: vector.STARCAST_V2_SPD1.inputs.usage_hash_hex,
    receiptHashHex: vector.STARCAST_V2_SPD1.inputs.receipt_hash_hex,
  };

  test(`${name}: IDs, preimages, signatures and contract arguments match Rust bit for bit`, () => {
    assert.equal(hex(addrXdrHash(vector.seller)), vector.seller_xdr_hash_hex);
    assert.equal(
      computeChannelId(signer.publicKeyHex, vector.seller, fromHex(vector.salt_hex, 16, "salt")),
      vector.channel_id_hex,
    );

    const checks = [
      {
        want: vector.STARCAST_V2_RSV1,
        length: RESERVE_AUTH_LEN,
        preimage: buildReserveAuthPreimage(domain, reserve),
        signature: signReserveAuth(signer, domain, reserve).signatureHex,
        argument: reserveScVal(reserve),
      },
      {
        want: vector.STARCAST_V2_TOP1,
        length: TOP_UP_AUTH_LEN,
        preimage: buildTopUpAuthPreimage(domain, topUp),
        signature: signTopUpAuth(signer, domain, topUp).signatureHex,
        argument: topUpScVal(topUp),
      },
      {
        want: vector.STARCAST_V2_SPD1,
        length: SPENDING_AUTH_LEN,
        preimage: buildSpendingAuthPreimage(domain, spending),
        signature: signSpendingAuth(signer, domain, spending).signatureHex,
        argument: spendingScVal(spending),
      },
    ];
    for (const check of checks) {
      assert.equal(check.preimage.length, check.length);
      assert.equal(check.want.length, check.length);
      assert.equal(hex(check.preimage), check.want.preimage_hex);
      assert.equal(check.signature, check.want.signature_hex);
      assert.equal(hex(check.argument.toXDR()), check.want.argument_scval_xdr_hex);
    }
  });

  test(`${name}: signatures survive their JSON form and hold for nothing else`, () => {
    const pk = signer.publicKeyHex;
    const wire = <T>(value: T): unknown => JSON.parse(JSON.stringify(value));

    const signedReserve = signReserveAuth(signer, domain, reserve);
    const signedTopUp = signTopUpAuth(signer, domain, topUp);
    const signedSpending = signSpendingAuth(signer, domain, spending);
    const reserveJson = wire(reserveAuthToJson(domain, signedReserve));
    assert.deepEqual(reserveAuthFromJson(domain, reserveJson), signedReserve);
    assert.deepEqual(
      topUpAuthFromJson(domain, wire(topUpAuthToJson(domain, signedTopUp))),
      signedTopUp,
    );
    assert.deepEqual(
      spendingAuthFromJson(domain, wire(spendingAuthToJson(domain, signedSpending))),
      signedSpending,
    );

    assert.ok(verifyReserveAuth(pk, domain, signedReserve));
    assert.ok(verifyTopUpAuth(pk, domain, signedTopUp));
    assert.ok(verifySpendingAuth(pk, domain, signedSpending));

    const more = <T extends bigint>(value: T) => value + 1n;
    assert.ok(
      !verifyReserveAuth(pk, domain, {
        ...signedReserve,
        maxAmountStroops: more(signedReserve.maxAmountStroops),
      }),
    );
    assert.ok(
      !verifyTopUpAuth(pk, domain, {
        ...signedTopUp,
        newReservedStroops: more(signedTopUp.newReservedStroops),
      }),
    );
    assert.ok(
      !verifySpendingAuth(pk, domain, {
        ...signedSpending,
        cumulativeAmountStroops: more(signedSpending.cumulativeAmountStroops),
      }),
    );
    assert.ok(!verifySpendingAuth(Ed25519Signer.random().publicKeyHex, domain, signedSpending));

    const mainnet = createWireDomain(
      "Public Global Stellar Network ; September 2015",
      V.channels_contract_id,
    );
    assert.ok(!verifyReserveAuth(pk, mainnet, signedReserve));
    assert.throws(() => reserveAuthFromJson(mainnet, reserveJson), WrongDomainError);
  });
}

const RESERVE_INPUTS = V.cases.account_seller.STARCAST_V2_RSV1.inputs;
const RESERVE = signReserveAuth(signer, domain, {
  buyer: RESERVE_INPUTS.buyer,
  seller: RESERVE_INPUTS.seller,
  channelIdHex: RESERVE_INPUTS.channel_id_hex,
  channelSaltHex: V.cases.account_seller.salt_hex,
  maxAmountStroops: 5_000_000n,
  deadlineLedger: 1,
  sessionTtlLedgers: 1,
  reserveNonce: 0n,
});

test("a reserve carries the salt of its channel ID beside the signature, not under it", () => {
  const json = reserveAuthToJson(domain, RESERVE);
  assert.equal(json.channel_salt, V.cases.account_seller.salt_hex);
  const read = reserveAuthFromJson(domain, json);
  const salt = fromHex(read.channelSaltHex, 16, "salt");
  assert.equal(computeChannelId(signer.publicKeyHex, read.seller, salt), read.channelIdHex);

  const other = { ...RESERVE, channelSaltHex: "00".repeat(16) };
  assert.deepEqual(buildReserveAuthPreimage(domain, other), buildReserveAuthPreimage(domain, RESERVE));
  assert.ok(verifyReserveAuth(signer.publicKeyHex, domain, other));
  for (const bad of [undefined, "", "a0".repeat(15), "a0".repeat(17), "A0".repeat(16), "zz".repeat(16)]) {
    assert.throws(() => reserveAuthFromJson(domain, { ...json, channel_salt: bad }), /reserve\.channel_salt/);
  }
});

test("only accounts and contracts can be a buyer or a seller", () => {
  const json = reserveAuthToJson(domain, RESERVE);
  const key = Buffer.alloc(32, 7);
  const contract = StrKey.encodeContract(key);
  assert.equal(reserveAuthFromJson(domain, { ...json, seller: contract }).seller, contract);
  const others = [
    StrKey.encodeLiquidityPool(key),
    StrKey.encodeClaimableBalance(Buffer.concat([Buffer.from([0]), key])),
    StrKey.encodeMed25519PublicKey(Buffer.alloc(40, 7)),
    StrKey.encodeEd25519SecretSeed(key),
    RESERVE.seller.slice(0, -1),
    "",
  ];
  assert.deepEqual(others.map((address) => address.charAt(0)).slice(0, 4), ["L", "B", "M", "S"]);
  const topUp = topUpAuthToJson(
    domain,
    signTopUpAuth(signer, domain, {
      channelIdHex: RESERVE.channelIdHex,
      newReservedStroops: 1n,
      deadlineLedger: 1,
      seller: RESERVE.seller,
    }),
  );
  for (const address of others) {
    assert.throws(() => reserveAuthFromJson(domain, { ...json, buyer: address }), /reserve\.buyer/, address);
    assert.throws(() => reserveAuthFromJson(domain, { ...json, seller: address }), /reserve\.seller/, address);
    assert.throws(() => topUpAuthFromJson(domain, { ...topUp, seller: address }), /topup\.seller/, address);
  }
});

test("integers out of range are refused, not truncated", () => {
  const base: SpendingAuthFields = {
    channelIdHex: "00".repeat(32),
    seq: MAX_U64,
    cumulativeAmountStroops: MAX_I128,
    usageHashHex: "00".repeat(32),
    receiptHashHex: "00".repeat(32),
  };
  const preimage = buildSpendingAuthPreimage(domain, base);
  assert.equal(hex(preimage.subarray(112, 136)), `${"ff".repeat(8)}7f${"ff".repeat(15)}`);
  assert.throws(() => buildSpendingAuthPreimage(domain, { ...base, seq: MAX_U64 + 1n }), RangeError);
  assert.throws(
    () => buildSpendingAuthPreimage(domain, { ...base, cumulativeAmountStroops: MAX_I128 + 1n }),
    RangeError,
  );
  assert.throws(
    () => buildSpendingAuthPreimage(domain, { ...base, channelIdHex: "00".repeat(31) }),
    RangeError,
  );
});

test("keys of small order never verify", () => {
  const identity = `01${"00".repeat(31)}`;
  // R = identity and s = 0 satisfy the plain verification equation for every message.
  const forged = `${identity}${"00".repeat(32)}`;
  assert.equal(verifyEd25519(identity, Buffer.from("any message"), forged), false);
  assert.equal(verifyEd25519("not hex", Buffer.from("x"), forged), false);
});

test("canonical JSON sorts keys, drops undefined and refuses fractions", () => {
  assert.equal(
    canonicalJson({ b: [1, { z: null, a: "é\n" }], a: true, skipped: undefined }),
    '{"a":true,"b":[1,{"a":"é\\n","z":null}]}',
  );
  assert.throws(() => canonicalJson({ rate: 0.5 }), TypeError);
  assert.throws(() => canonicalJson({ amount: 1n }), TypeError);
});

const PRICING: PricingNusd = {
  input: 60,
  cache_read: 3,
  cache_write: 75,
  output: 360,
  long_context_threshold: 0,
};

test("turns are metered in exact nanodollars, each token once", () => {
  const usage = {
    input_tokens: 1_000,
    cache_read_tokens: 50_000,
    cache_write_tokens: 200,
    output_tokens: 300,
    reasoning_tokens: 100,
  };
  assert.equal(turnNanodollars(usage, PRICING), 60_000n + 150_000n + 15_000n + 144_000n);
  // Far above 2^53, where floating point would lose units.
  const huge = { ...ZERO_USAGE, output_tokens: 999_999_999 };
  assert.equal(
    turnNanodollars(huge, { ...PRICING, output: 999_999_999 }),
    999_999_999n * 999_999_999n,
  );
});

test("long-context rates apply to the whole turn, and only above the threshold", () => {
  const pricing = readPricing({
    ...PRICING,
    long_context_threshold: 1_000,
    long_context: { input: 120, cache_read: 6, cache_write: 150, output: 540 },
  });
  const at = { ...ZERO_USAGE, input_tokens: 600, cache_read_tokens: 400, output_tokens: 10 };
  assert.equal(turnNanodollars(at, pricing), 600n * 60n + 400n * 3n + 10n * 360n);
  const above = { ...at, cache_read_tokens: 401 };
  assert.equal(turnNanodollars(above, pricing), 600n * 120n + 401n * 6n + 10n * 540n);
  assert.throws(() => readPricing({ ...PRICING, long_context_threshold: 1_000 }), /long_context/);
  assert.throws(() => readPricing({ ...PRICING, input: 0.5 }), /integer/);
});

test("a channel rounds its running total up once, never each turn", () => {
  assert.equal(nanodollarsToStroopsCeil(0n), 0n);
  assert.equal(nanodollarsToStroopsCeil(1n), 1n);
  assert.equal(nanodollarsToStroopsCeil(100n), 1n);
  assert.equal(nanodollarsToStroopsCeil(101n), 2n);
  assert.throws(() => nanodollarsToStroopsCeil(-1n), RangeError);

  const meter = new ChannelMeter();
  const tiny = { ...ZERO_USAGE, cache_read_tokens: 1 };
  for (let i = 0; i < 1_000; i += 1) assert.equal(meter.addTurn(tiny, PRICING), 3n);
  assert.equal(meter.cumulativeNusd, 3_000n);
  // Rounding each turn up would have cost 1,000 stroops.
  assert.equal(meter.cumulativeStroops, 30n);
  assert.equal(new ChannelMeter(3_001n).cumulativeStroops, 31n);
});

test("the worst case of a turn covers its prompt at the dearest input rate", () => {
  assert.equal(turnCeilingNanodollars(300, 10, PRICING), 100n * 75n + 10n * 360n);
  assert.equal(turnCeilingNanodollars(301, 0, PRICING), 101n * 75n);
});
