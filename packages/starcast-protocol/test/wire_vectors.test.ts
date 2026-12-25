/** Parity with the Rust contracts. `testdata/v2_wire_vectors.json` is written by `crates/starcast-wire`. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  Ed25519Signer,
  type ReserveAuthFields,
  type SpendingAuthFields,
  type TopUpAuthFields,
  addrXdrHash,
  buildReserveAuthPreimage,
  buildSpendingAuthPreimage,
  buildTopUpAuthPreimage,
  bytesToHex,
  computeChannelId,
  createWireDomain,
  extractContractId32,
  signReserveAuth,
  signSpendingAuth,
  signTopUpAuth,
  verifyReserveAuth,
  verifySpendingAuth,
  verifyTopUpAuth,
} from "../src/index.js";
import { reserveScVal, spendingScVal, topUpScVal } from "../src/settlement_soroban.js";

interface Vector {
  argument_scval_xdr_hex: string;
  inputs: Record<string, string | number>;
  length: number;
  preimage_hex: string;
  signature_hex: string;
}

type Case = Record<string, Vector | string>;

// From `dist/.test/test/` up to the package folder.
const vectors = JSON.parse(
  readFileSync(new URL("../../../testdata/v2_wire_vectors.json", import.meta.url), "utf8"),
);
const domain = createWireDomain(vectors.network_passphrase, vectors.channels_contract_id);
const signer = Ed25519Signer.fromSeedHex(vectors.buyer_signing_key.seed_hex);
const pk = signer.publicKeyHex;
const cases = Object.entries(vectors.cases as Record<string, Case>);

const text = (v: Vector, name: string) => String(v.inputs[name]);
const reserve = (v: Vector, channelSaltHex: string): ReserveAuthFields => ({
  buyer: text(v, "buyer"),
  seller: text(v, "seller"),
  channelIdHex: text(v, "channel_id_hex"),
  channelSaltHex,
  maxAmountStroops: BigInt(text(v, "max_amount_stroops")),
  deadlineLedger: Number(v.inputs.deadline_ledger),
  sessionTtlLedgers: Number(v.inputs.session_ttl_ledgers),
  reserveNonce: BigInt(text(v, "reserve_nonce")),
});
const topUp = (v: Vector): TopUpAuthFields => ({
  channelIdHex: text(v, "channel_id_hex"),
  newReservedStroops: BigInt(text(v, "new_reserved_stroops")),
  deadlineLedger: Number(v.inputs.deadline_ledger),
  seller: text(v, "seller"),
});
const spending = (v: Vector): SpendingAuthFields => ({
  channelIdHex: text(v, "channel_id_hex"),
  seq: BigInt(text(v, "seq")),
  cumulativeAmountStroops: BigInt(text(v, "cumulative_amount_stroops")),
  usageHashHex: text(v, "usage_hash_hex"),
  receiptHashHex: text(v, "receipt_hash_hex"),
});

const formats: Record<
  string,
  (
    v: Vector,
    saltHex: string,
  ) => { preimage: Uint8Array; signature: string; verified: boolean; scVal: Uint8Array }
> = {
  STARCAST_V2_RSV1: (v, saltHex) => {
    const signed = signReserveAuth(signer, domain, reserve(v, saltHex));
    return {
      preimage: buildReserveAuthPreimage(domain, reserve(v, saltHex)),
      signature: signed.signatureHex,
      verified: verifyReserveAuth(pk, domain, { ...signed, signatureHex: v.signature_hex }),
      scVal: reserveScVal(signed).toXDR(),
    };
  },
  STARCAST_V2_TOP1: (v) => {
    const signed = signTopUpAuth(signer, domain, topUp(v));
    return {
      preimage: buildTopUpAuthPreimage(domain, topUp(v)),
      signature: signed.signatureHex,
      verified: verifyTopUpAuth(pk, domain, { ...signed, signatureHex: v.signature_hex }),
      scVal: topUpScVal(signed).toXDR(),
    };
  },
  STARCAST_V2_SPD1: (v) => {
    const signed = signSpendingAuth(signer, domain, spending(v));
    return {
      preimage: buildSpendingAuthPreimage(domain, spending(v)),
      signature: signed.signatureHex,
      verified: verifySpendingAuth(pk, domain, { ...signed, signatureHex: v.signature_hex }),
      scVal: spendingScVal(signed).toXDR(),
    };
  },
};

test("the shared fields match Rust", () => {
  assert.equal(vectors.schema, "starcast-v2-wire-vectors/1");
  assert.equal(domain.networkIdHex, vectors.network_id_hex);
  assert.equal(
    bytesToHex(extractContractId32(vectors.channels_contract_id)),
    vectors.channels_contract_id_32_hex,
  );
  assert.equal(bytesToHex(addrXdrHash(vectors.buyer)), vectors.buyer_xdr_hash_hex);
  assert.equal(pk, vectors.buyer_signing_key.public_key_hex);
  assert.ok(cases.length >= 2);
});

for (const [name, vectorCase] of cases) {
  test(`${name}: every message matches Rust byte for byte`, () => {
    const seller = String(vectorCase.seller);
    assert.equal(bytesToHex(addrXdrHash(seller)), vectorCase.seller_xdr_hash_hex);
    const salt = Buffer.from(String(vectorCase.salt_hex), "hex");
    assert.equal(computeChannelId(pk, seller, salt), vectorCase.channel_id_hex);

    const tags = Object.keys(vectorCase).filter((key) => key.startsWith("STARCAST_"));
    assert.deepEqual(tags.sort(), Object.keys(formats).sort(), "every message kind has a vector");
    for (const tag of tags) {
      const vector = vectorCase[tag] as Vector;
      const actual = formats[tag]!(vector, String(vectorCase.salt_hex));
      assert.equal(actual.preimage.length, vector.length, `${tag} length`);
      assert.equal(bytesToHex(actual.preimage), vector.preimage_hex, `${tag} preimage`);
      assert.equal(actual.signature, vector.signature_hex, `${tag} signature`);
      assert.ok(actual.verified, `${tag} verifies the Rust signature`);
      assert.equal(bytesToHex(actual.scVal), vector.argument_scval_xdr_hex, `${tag} contract argument`);
    }
  });
}
