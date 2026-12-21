/**
 * Vault wire vectors, copied from `contracts/mpp-vault/testdata/vault-vectors.json` so that
 * `starcast check-voucher` works in an installed package. Test 22 fails if the two differ.
 */

import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET_DEFAULTS } from "./config.js";
import {
  buildVaultLeasePreimage,
  buildVaultReleasePreimage,
  buildVaultVoucherPreimage,
  buildVaultWithdrawPreimage,
  bytesToHex,
  networkIdHexFromPassphrase,
  signVaultAuthHeaders,
  signVaultPreimage,
  verifyVaultPreimage,
} from "./voucher.js";

const ACCOUNT = "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV";
const CONTRACT = "CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2";
const DOMAIN = {
  networkId: networkIdHexFromPassphrase(TESTNET_DEFAULTS.networkPassphrase),
  vaultContractId: "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH",
  vaultId: 42n,
};

const ACCOUNT_HASH = "dffde9c9dd07c3797a006e6f79748ef6fa91377365a35d81fedde2aa83d3c459";
const CONTRACT_HASH = "743a0281f8b2b40373519c8195cf4a6eac98a94eb50e7f10ded810737ead39f2";
/** network_id || vault contract || vault_id */
const SCOPE =
  "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472" +
  "a7809101bc78cf174cc9905fe27ffeb0bd61fc3f19a0a0d34a9720550b1b5b77" +
  "000000000000002a";

/** Public test-only keys. */
export const VAULT_VECTOR_SEEDS = {
  client: "22".repeat(32),
  router: "11".repeat(32),
  provider: "33".repeat(32),
};

export const VAULT_VECTORS: readonly {
  name: string;
  signer: keyof typeof VAULT_VECTOR_SEEDS;
  build: () => Uint8Array;
  preimageHex: string;
  signatureHex: string;
}[] = [
  {
    name: "LS1 (G... provider)",
    signer: "router",
    build: () => buildVaultLeasePreimage({
      ...DOMAIN,
      provider: ACCOUNT,
      leaseId: 7n,
      tier: 0,
      capStroops: 5000000n,
      expiryLedger: 1200300,
    }),
    preimageHex:
      "53544152434153545f564c545f4c5331" +
      SCOPE +
      ACCOUNT_HASH +
      "000000000000000700000000000000000000000000000000004c4b40001250ac",
    signatureHex:
      "ede82ba3807ad5747fe84e334b26a5a7499bb6303d8cab1482a72059799a8d0e6abf6550a9c65566c78de614b466d2c7d0abc97bc576b1fe292a1938dbf6c409",
  },
  {
    name: "VC1 (G... provider)",
    signer: "client",
    build: () => buildVaultVoucherPreimage({
      ...DOMAIN,
      provider: ACCOUNT,
      leaseId: 7n,
      tier: 0,
      modelSlot: 3,
      voucherSeq: 12n,
      cumulativeAmount: 1234567n,
      traceRootHex: "aa".repeat(32),
      responseHashHex: "55".repeat(32),
    }),
    preimageHex:
      "53544152434153545f564c545f564331" +
      SCOPE +
      ACCOUNT_HASH +
      "00000000000000070000000000000003000000000000000c0000000000000000000000000012d687" +
      "aa".repeat(32) +
      "55".repeat(32),
    signatureHex:
      "5b6da5226c3808caee97b8d1102d2448274f80097299b5f5c816563b0cd42ae1a9808021e4087239623f2f2c17a91ee7cc435c3a2eceeb664d1f9414d219b700",
  },
  {
    name: "WD1",
    signer: "router",
    build: () => buildVaultWithdrawPreimage({
      ...DOMAIN,
      withdrawNonce: 5n,
      maxWithdrawAmount: 30000000n,
      expiryLedger: 1200024,
    }),
    preimageHex:
      "53544152434153545f564c545f574431" +
      SCOPE +
      "000000000000000500000000000000000000000001c9c38000124f98",
    signatureHex:
      "943dd3e680a95c155f78e53d2f8cfe2115a6df9ffea68ff19d32a736ffaa3a6a07861b61623cc4f40b2b0a260a95b854af2a1d96eec1acf06e5be26059fa960a",
  },
  {
    name: "RL1 (G... provider)",
    signer: "provider",
    build: () => buildVaultReleasePreimage({
      ...DOMAIN,
      provider: ACCOUNT,
      leaseId: 7n,
      finalAmountStroops: 1234567n,
    }),
    preimageHex:
      "53544152434153545f564c545f524c31" +
      SCOPE +
      ACCOUNT_HASH +
      "00000000000000070000000000000000000000000012d687",
    signatureHex:
      "34fe20e6032e53359c6157d8e79ec584f682d2930c59d50b4eca8a1d0805e961618099eb0a532a814cbfa99bb492015748673fca1a9416e893b86d150f271603",
  },
  {
    name: "LS1 (C... provider)",
    signer: "router",
    build: () => buildVaultLeasePreimage({
      ...DOMAIN,
      provider: CONTRACT,
      leaseId: 8n,
      tier: 1,
      capStroops: 5000000n,
      expiryLedger: 1200300,
    }),
    preimageHex:
      "53544152434153545f564c545f4c5331" +
      SCOPE +
      CONTRACT_HASH +
      "000000000000000800000001000000000000000000000000004c4b40001250ac",
    signatureHex:
      "1f7d5c051fe57176e2f5d17c1179c7d87a626f45ad3444a9d05ad02b5c163337f47a58586e9ed7e8b093f553e914f224dd84970f269522727724e44b222a8c0c",
  },
  {
    name: "VC1 (C... provider)",
    signer: "client",
    build: () => buildVaultVoucherPreimage({
      ...DOMAIN,
      provider: CONTRACT,
      leaseId: 8n,
      tier: 1,
      modelSlot: 17,
      voucherSeq: 12n,
      cumulativeAmount: 1234567n,
      traceRootHex: "00".repeat(32),
      responseHashHex: "55".repeat(32),
    }),
    preimageHex:
      "53544152434153545f564c545f564331" +
      SCOPE +
      CONTRACT_HASH +
      "00000000000000080000000100000011000000000000000c0000000000000000000000000012d687" +
      "00".repeat(32) +
      "55".repeat(32),
    signatureHex:
      "fd781ef0484bf060c66185ff5af33a0772e95b1b69e460deaff282d5c11d975fd8b7aafb2ef4cb94e18410a7e9badb1c1fb2ea3e98eef7bd6771561bdaa81a0b",
  },
  {
    name: "RL1 (C... provider)",
    signer: "provider",
    build: () => buildVaultReleasePreimage({
      ...DOMAIN,
      provider: CONTRACT,
      leaseId: 8n,
      finalAmountStroops: 1234567n,
    }),
    preimageHex:
      "53544152434153545f564c545f524c31" +
      SCOPE +
      CONTRACT_HASH +
      "00000000000000080000000000000000000000000012d687",
    signatureHex:
      "0bb2a4786dfb929f0fe2d1b494664d2a0008b327f904d1dffa830d025f05965ec83266e47d10f955893151395b5faea53b633bb57975b830a8819f9953ed940f",
  },
];

/** `STARCAST_VLT_AUTH1` never reaches the contract, so its file has no vector for it. */
export const VAULT_AUTH_VECTOR = {
  method: "POST",
  path: "/api/vault/lease",
  body: '{"vault_id":42}',
  timestamp: 1_800_000_000,
  signatureHex:
    "57483d8dc88989b44608770e9ebe3cf77de9345adad99bc335669c8435437d879d75339cfd25c5ff396af874be27a16ce68b726070b2ed4ce0a79484a7bb2e0b",
};

/** Throw unless this client encodes and signs every vault message exactly as the contract does. */
export function checkVaultVectors(): void {
  for (const { name, signer, build, preimageHex, signatureHex } of VAULT_VECTORS) {
    const preimage = build();
    if (bytesToHex(preimage) !== preimageHex) {
      throw new Error(`Vault ${name} preimage mismatch: got ${bytesToHex(preimage)}`);
    }
    const keypair = Keypair.fromRawEd25519Seed(Buffer.from(VAULT_VECTOR_SEEDS[signer], "hex"));
    if (signVaultPreimage(keypair, preimage) !== signatureHex) {
      throw new Error(`Vault ${name} signature mismatch.`);
    }
    const tampered = Uint8Array.from(preimage);
    tampered[tampered.length - 1] ^= 1;
    if (
      !verifyVaultPreimage(keypair.publicKey(), preimage, signatureHex) ||
      verifyVaultPreimage(keypair.publicKey(), tampered, signatureHex)
    ) {
      throw new Error(`Vault ${name} signature check failed.`);
    }
  }

  const client = Keypair.fromRawEd25519Seed(Buffer.from(VAULT_VECTOR_SEEDS.client, "hex"));
  const { method, path, body, timestamp, signatureHex } = VAULT_AUTH_VECTOR;
  const headers = signVaultAuthHeaders(client, method, path, body, timestamp);
  if (
    headers["X-Vault-Client-Pk"] !== bytesToHex(client.rawPublicKey()) ||
    headers["X-Vault-Timestamp"] !== String(timestamp) ||
    headers["X-Vault-Signature"] !== signatureHex
  ) {
    throw new Error("Vault request signature mismatch.");
  }
}
