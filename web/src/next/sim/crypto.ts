import type { Voucher } from "./types";

// The simulation signs with its own throwaway keys and its own message format. Nothing signed here
// could pass as a live Starcast voucher, and no real wallet or key is touched.
const encoder = new TextEncoder();
export const ZERO = "0".repeat(64);

export const toHex = (bytes: ArrayBuffer | Uint8Array) =>
  Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
const fromHex = (hex: string) =>
  new Uint8Array((hex.match(/../g) ?? []).map((pair) => parseInt(pair, 16)));

export async function sha256(data: string | Uint8Array<ArrayBuffer>) {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
}

export interface Signer {
  publicKey: string;
  sign(message: string): Promise<string>;
}

/** null when this browser has no Ed25519. Show the signature as unavailable then. */
export async function createSigner(): Promise<Signer | null> {
  try {
    const usages: KeyUsage[] = ["sign", "verify"];
    const pair = (await crypto.subtle.generateKey(
      { name: "Ed25519" },
      false,
      usages,
    )) as CryptoKeyPair;
    return {
      publicKey: toHex(await crypto.subtle.exportKey("raw", pair.publicKey)),
      async sign(message) {
        const data = encoder.encode(message);
        return toHex(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, data));
      },
    };
  } catch {
    return null;
  }
}

export async function verifySignature(message: string, sig: string, publicKey: string) {
  if (!/^[0-9a-f]{128}$/.test(sig) || !/^[0-9a-f]{64}$/.test(publicKey)) return false;
  const algorithm = { name: "Ed25519" };
  const key = await crypto.subtle.importKey("raw", fromHex(publicKey), algorithm, false, [
    "verify",
  ]);
  return crypto.subtle.verify(algorithm, key, fromHex(sig), encoder.encode(message));
}

/** Everything the signature covers. Change any of it and the check fails. */
export const voucherPayload = (budget: string, replyId: string, v: Omit<Voucher, "sig">) =>
  [
    "STARCAST-SIMULATION-1",
    budget,
    replyId,
    v.seq,
    v.tokens,
    v.amount,
    v.root,
    v.responseHash,
  ].join("|");
