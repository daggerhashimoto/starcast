/**
 * What a device says about itself in the public lobby: what it can offer, until when that counts, and the
 * key of its door. Signed by the device. Nothing in it says where the device is.
 */
import { join, u32 } from "../engine.ts";
import { cut } from "../protocol.ts";
import { HERE, type Me } from "./meet.ts";
import { isSigned } from "./secrets.ts";

export interface Offer {
  kind: "phone" | "tablet" | "laptop" | "computer";
  /** Memory it can spare right now, in MB. A device that is busy, or about to leave, says 0. */
  memory: number;
  /** Million weights per second. */
  speed: number;
  /** The least that it works for. See `Place.wants`. */
  wants: number;
  gpu: boolean;
  /** The sections of models that it has already, by the model's id. Only the first eight models are told. */
  holds: { model: Uint8Array; sections: number[] }[];
}

export interface Device {
  /** Its Ed25519 key. */
  readonly key: Uint8Array;
  readonly offer: Offer;
  /** Ledger time in seconds after which the announcement no longer counts. */
  readonly until: number;
  /** The key of its door. */
  readonly door: Uint8Array;
}

const TAG = new TextEncoder().encode("starcast-swarm-a");
const KINDS = ["phone", "tablet", "laptop", "computer"] as const;
const MOST_MODELS = 8;
const MOST_SECTIONS = 2_040;

/** One byte of flags, three numbers, and for every model its id, the length of a list of bits, and the list. */
function packOffer({ kind, memory, speed, wants, gpu, holds }: Offer): Uint8Array {
  const models = holds.slice(0, MOST_MODELS).map(({ model, sections }) => {
    const count = Math.max(0, ...sections.map((section) => section + 1));
    if (count > MOST_SECTIONS) throw new RangeError("This model has too many sections.");
    const bits = new Uint8Array(Math.ceil(count / 8));
    for (const section of sections) bits[section >> 3] |= 1 << (section & 7);
    return join(model, Uint8Array.of(bits.length), bits);
  });
  const flags = KINDS.indexOf(kind) + (gpu ? 4 : 0);
  return join(Uint8Array.of(flags), u32(memory, speed, wants), ...models);
}

/** Throws if the bytes make no sense. They come from a stranger. */
function unpackOffer(bytes: Uint8Array): Offer {
  const [[flags], numbers, models] = cut(bytes, 1, 12, null);
  const [memory, speed, wants] = new Uint32Array(numbers.buffer);
  const holds: Offer["holds"] = [];
  for (let rest = models; rest.length > 0; ) {
    if (holds.length === MOST_MODELS) throw new RangeError("Too many models.");
    const [model, [length], after] = cut(rest, 32, 1, null);
    const [bits, next] = cut(after, length, null);
    const sections = Array.from({ length: 8 * length }, (_, i) => i).filter((i) => bits[i >> 3] & (1 << (i & 7)));
    holds.push({ model, sections });
    rest = next;
  }
  return { kind: KINDS[flags & 3], memory, speed, wants, gpu: (flags & 4) > 0, holds };
}

export async function writeAnnouncement(me: Me, device: Omit<Device, "key">): Promise<Uint8Array> {
  const said = join(u32(device.until), device.door, packOffer(device.offer));
  return join(Uint8Array.of(HERE), me.key, await me.sign(join(TAG, said)), said);
}

/** Null if it makes no sense. Whether the device has signed it is still to be checked. */
export function readAnnouncement(data: Uint8Array): { device: Device; isGenuine(): Promise<boolean> } | null {
  try {
    const [, key, signature, said] = cut(data, 1, 32, 64, null);
    const [until, door, offer] = cut(said, 4, 32, null);
    const device = { key, door, until: new Uint32Array(until.buffer)[0], offer: unpackOffer(offer) };
    return { device, isGenuine: () => isSigned(key, join(TAG, said), signature) };
  } catch {
    return null;
  }
}
