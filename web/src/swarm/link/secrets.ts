/**
 * Private notes on a public board.
 *
 * Whoever waits for others has a door: a key pair that lives only in the memory of its page. Anybody who
 * knows the door's key can knock. The caller makes a key pair for this one meeting, and only the two of
 * them can work out what both pairs have in common.
 */
import { join } from "../engine.ts";
import { NoLink } from "./why.ts";

export interface KeyPair {
  /** The public part, 32 bytes. */
  readonly key: Uint8Array;
  readonly secret: CryptoKey;
}

/** What only the two sides of one meeting know. */
export interface Secrets {
  /** Seals the caller's note. */
  readonly call: CryptoKey;
  /** Seals the answer. */
  readonly answer: CryptoKey;
  /** Each side shows its proof on the finished connection. */
  readonly callerProof: Uint8Array;
  readonly hostProof: Uint8Array;
}

const text = new TextEncoder();
const IV = 12;

export async function newKeyPair(): Promise<KeyPair> {
  if (globalThis.isSecureContext === false) throw new NoLink("insecure");
  try {
    const pair = (await crypto.subtle.generateKey("X25519", false, ["deriveBits"])) as CryptoKeyPair;
    return { key: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)), secret: pair.privateKey };
  } catch (error) {
    throw new NoLink("browser", error);
  }
}

/** `own` is one of the two pairs and `other` the public key of the other one. */
export async function secretsOf(
  own: KeyPair,
  other: Uint8Array,
  door: Uint8Array,
  caller: Uint8Array,
): Promise<Secrets> {
  const publicKey = await crypto.subtle.importKey("raw", other, "X25519", false, []);
  const shared = await crypto.subtle.deriveBits({ name: "X25519", public: publicKey }, own.secret, 256);
  const seed = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  const recipe = { name: "HKDF", hash: "SHA-256", salt: join(door, caller), info: text.encode("starcast-swarm meeting") };
  const bits = new Uint8Array(await crypto.subtle.deriveBits(recipe, seed, 8 * 128));
  const sealer = (at: number) =>
    crypto.subtle.importKey("raw", bits.slice(at, at + 32), "AES-GCM", false, ["encrypt", "decrypt"]);
  return {
    call: await sealer(0),
    answer: await sealer(32),
    callerProof: bits.slice(64, 96),
    hostProof: bits.slice(96, 128),
  };
}

export async function seal(key: CryptoKey, bytes: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV));
  return join(iv, new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, bytes)));
}

/** Null if it was sealed with another key, or changed on the way. */
export async function unseal(key: CryptoKey, sealed: Uint8Array): Promise<Uint8Array | null> {
  try {
    const recipe = { name: "AES-GCM", iv: sealed.slice(0, IV) };
    return new Uint8Array(await crypto.subtle.decrypt(recipe, key, sealed.slice(IV)));
  } catch {
    return null;
  }
}

/** Where notes for a door are posted. It does not give the door's key away. */
export async function addressOf(door: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", join(text.encode("starcast-swarm door"), door)));
}

/** Checks an Ed25519 signature. */
export async function isSigned(key: Uint8Array, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  try {
    const signer = await crypto.subtle.importKey("raw", key, "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", signer, signature, message);
  } catch {
    return false;
  }
}
