/** A bounded history of public changes in advertised terms. Never consulted for admission. */

import {
  type SettlementChain,
  type SignedOfferingManifest,
  ValidationError,
  canonicalHashHex,
  manifestExpiresAt,
  readArray,
  readHex,
  readInteger,
  readRecord,
  readString,
  verifyManifest,
} from "@starcast/protocol";
import { type SellerEntry, termsDigest } from "./registry.js";
import { StateFile } from "./state_file.js";

const MAX_REVISIONS = 4096;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;

interface Revision {
  revision: number;
  observed_at_unix: number;
  changed: string[];
  manifest: SignedOfferingManifest;
}

interface Saved extends Revision {
  size: number;
  digest: string;
}

export class OfferHistory {
  readonly #records: Saved[] = [];
  readonly #latest = new Map<string, Saved>();
  readonly #file?: StateFile;
  #size = 0;
  #truncated = false;

  constructor(
    private readonly chain: SettlementChain,
    private readonly log: (message: string) => void,
    path?: string,
    allowLocalEndpoints = false,
  ) {
    if (!path) return;
    const value = StateFile.read(path);
    if (value !== null) {
      const saved = readRecord(value, "model history");
      if (saved.version !== 1 || saved.settlement_chain !== chain || typeof saved.truncated !== "boolean" ||
          saved.digest !== canonicalHashHex(saved.revisions)) throw new Error("Damaged or incompatible model history");
      this.#truncated = saved.truncated;
      for (const item of readArray(saved.revisions, "revisions", MAX_REVISIONS)) {
        const row = readRecord(item, "model history row");
        const revision = readInteger(row.revision, "revision", 1);
        if (this.#records.length && revision !== this.#records.at(-1)!.revision + 1) throw new Error("Missing revision");
        const observed_at_unix = readInteger(row.observed_at_unix, "observation time");
        // Verify at the time observed. Nothing in this file is put back in the live registry.
        const signed = verifyManifest(row.manifest, { nowUnix: observed_at_unix, allowLocalEndpoints });
        if (!signed.settlement_chains.includes(chain)) throw new Error("Wrong history network");
        const ids = new Set(signed.offerings.map((o) => o.service_id));
        const changed = readArray(row.changed, "terms changes", ids.size).map((id) => readString(id, "service_id"));
        if (!changed.length || !changed.every((id) => ids.has(id))) throw new Error("Missing historical offering");
        this.#append({ revision, observed_at_unix, changed, manifest: row.manifest as SignedOfferingManifest });
      }
    }
    this.#file = new StateFile(path, () => {
      const revisions = this.#records.map(({ size, digest, ...row }) => row);
      return { version: 1, settlement_chain: chain, truncated: this.#truncated, digest: canonicalHashHex(revisions), revisions };
    }, { value });
  }

  claim(): void {
    this.#file?.claim();
  }

  release(): void {
    this.#file?.release();
  }

  async flush(): Promise<void> {
    if (this.#file?.active()) await this.#file.save().catch(() => this.log("Model history could not be saved"));
  }

  record(seller: SellerEntry, observed_at_unix: number): void {
    const previous = this.#latest.get(seller.sellerId)?.manifest;
    const old = new Map(previous?.offerings.map((o) => [o.service_id, termsDigest(previous, o)]));
    const changed = [...seller.terms].filter(([id, digest]) => old.get(id) !== digest).map(([id]) => id);
    if (!changed.length) return;
    this.#append({ revision: (this.#records.at(-1)?.revision ?? 0) + 1, observed_at_unix, changed, manifest: seller.raw });
    void this.flush();
  }

  #append(row: Revision): void {
    const saved = { ...row, digest: canonicalHashHex(row.manifest), size: Buffer.byteLength(JSON.stringify(row)) };
    this.#records.push(saved);
    this.#size += saved.size;
    this.#latest.set(row.manifest.seller_ed25519_pk, saved);
    while (this.#records.length > MAX_REVISIONS || this.#size > MAX_BYTES) {
      this.#truncated = true;
      const old = this.#records.shift()!;
      this.#size -= old.size;
      const id = old.manifest.seller_ed25519_pk;
      if (this.#latest.get(id) === old) this.#latest.delete(id);
    }
  }

  read(params: URLSearchParams, now: number) {
    for (const key of params.keys()) {
      if (!["model", "seller_id", "before", "limit"].includes(key) || params.getAll(key).length !== 1) {
        throw new ValidationError("Unexpected history query");
      }
    }
    const service_id = readString(params.get("model"), "model");
    const seller = params.has("seller_id") ? readHex(params.get("seller_id"), "seller_id", 32) : null;
    const decimal = (key: string, maximum: number, fallback: number) => {
      const value = params.get(key);
      if (value === null) return fallback;
      return readInteger(/^[1-9][0-9]*$/.test(value) ? Number(value) : null, key, 1, maximum);
    };
    const limit = decimal("limit", 100, 25);
    const before = decimal("before", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    const observations = [];
    let bytes = 0;
    let more = false;
    for (let i = this.#records.length - 1; i >= 0; i--) {
      const row = this.#records[i]!;
      if (row.revision >= before || !row.changed.includes(service_id)) continue;
      const manifest = row.manifest;
      const seller_id = manifest.seller_ed25519_pk;
      if (seller && seller_id !== seller) continue;
      if (observations.length >= limit || (observations.length && bytes + row.size > MAX_RESPONSE_BYTES)) {
        more = true;
        break;
      }
      const offering = manifest.offerings.find((item) => item.service_id === service_id)!;
      observations.push({
        revision: row.revision, observed_at_unix: row.observed_at_unix, service_id, seller_id,
        terms_digest: termsDigest(manifest, offering), manifest_digest: row.digest, manifest,
        issued_at_unix: manifest.issued_at_unix, expires_at_unix: manifestExpiresAt(manifest),
      });
      bytes += row.size;
    }
    return {
      settlement_chain: this.chain, generated_at_unix: now, service_id, source: "signed_publications",
      truncated: this.#truncated, next_before: more ? observations.at(-1)!.revision : null, observations,
    };
  }
}
