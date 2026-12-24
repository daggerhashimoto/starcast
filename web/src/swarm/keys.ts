/** The secret keys of this page. Every tab has its own, and gets the same ones back when it is reloaded. */
import { getOrCreateWrapKey, sealSecret, unsealSecret } from "../lib/sealed.ts";
import { hex } from "./protocol.ts";

export interface Secret {
  /** 32 bytes. */
  seed: Uint8Array;
  /** Forgets the key and makes a new one. */
  renew(): Promise<void>;
}

/** A place in the storage that belongs to this tab for as long as it is open. */
async function claim(name: string): Promise<string> {
  for (let n = 0; ; n++) {
    const place = `starcast.swarm.${name}.${n}`;
    const isFree = await new Promise<boolean>((resolve) => {
      void navigator.locks.request(place, { ifAvailable: true }, (lock) => {
        resolve(lock !== null);
        return lock && new Promise(() => undefined);
      });
    });
    if (isFree) return place;
  }
}

async function read(place: string, key: CryptoKey): Promise<Uint8Array | null> {
  const kept = localStorage.getItem(place);
  const secret = kept && (await unsealSecret(kept, place, key).catch(() => null));
  return secret ? Uint8Array.from(secret.match(/../g)!, (byte) => parseInt(byte, 16)) : null;
}

/** The next secret of this name that no other tab uses. Encrypted before it is stored. */
export async function secretOf(name: string): Promise<Secret> {
  const fresh = () => crypto.getRandomValues(new Uint8Array(32));
  try {
    const [place, key] = await Promise.all([claim(name), getOrCreateWrapKey()]);
    const keep = async (seed: Uint8Array) => localStorage.setItem(place, await sealSecret(hex(seed), place, key));
    const kept = await read(place, key);
    const secret: Secret = {
      seed: kept ?? fresh(),
      async renew() {
        secret.seed = fresh();
        await keep(secret.seed);
      },
    };
    if (!kept) await keep(secret.seed);
    return secret;
  } catch (error) {
    console.warn("This browser cannot keep keys:", error);
    const secret = { seed: fresh(), renew: async () => void (secret.seed = fresh()) };
    return secret;
  }
}
