/** Read scaling on the same host. The writer owns every tunnel and the only probe scheduler.
 * No keys, probe identities, stream frames or authorizations cross this boundary. */

import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import {
  type SettlementChain, type SignedOfferingManifest,
  canonicalHashHex, manifestExpiresAt, readInteger, verifyManifest,
} from "@starcast/protocol";
import { type CatalogEntry, termsDigest } from "./registry.js";
import { StateOwner } from "./state_owner.js";

type Row = Omit<CatalogEntry, "manifest" | "offering"> & { service_id: string };
type Seller = { manifest: SignedOfferingManifest; rows: Row[] };
interface Copy {
  network: SettlementChain;
  at: number;
  owner: string;
  revision: number;
  sellers: Seller[];
}

export const REPLICA_REFRESH_MS = 5_000;
const STALE_MS = 3 * REPLICA_REFRESH_MS;

/** Small, unprivileged projection. A missed refresh is safer than serving through a lost lease. */
export class ReplicaPublisher {
  readonly #owner: StateOwner;
  #revision = 0;

  constructor(private readonly path: string) {
    this.#owner = new StateOwner(path + ".writer");
  }

  active(): boolean {
    return this.#owner.active();
  }

  withdraw(): void {
    this.#revision++;
    if (this.#owner.active()) rmSync(this.path, { force: true });
  }

  publish(network: SettlementChain, at: number, entries: CatalogEntry[]): void {
    this.#owner.assertCurrent();
    const sellers = new Map<string, Seller>();
    for (const { manifest, offering, ...metrics } of entries) {
      const seller = sellers.get(metrics.seller_id) ?? { manifest, rows: [] };
      seller.rows.push({ ...metrics, service_id: offering.service_id });
      sellers.set(metrics.seller_id, seller);
    }
    const data: Copy = { network, at, revision: this.#revision, owner: this.#owner.generation, sellers: [...sellers.values()] };
    const staging = this.path + "." + randomBytes(8).toString("hex") + ".tmp";
    writeFileSync(staging, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    try {
      this.#owner.assertCurrent();
      renameSync(staging, this.path);
    } finally {
      rmSync(staging, { force: true });
    }
  }

  close(): void {
    this.#owner.release();
  }
}

export class ReadReplica {
  #copy: { file: string; revision: string; rows: CatalogEntry[]; at: number; owner: string } | undefined;

  constructor(
    private readonly path: string,
    private readonly network: SettlementChain,
    private readonly allowLocal: boolean,
  ) {}

  read(now: number) {
    const lock = readFileSync(this.path + ".writer", "utf8");
    const { pid, host, generation } = JSON.parse(lock);
    if (host !== hostname() || !Number.isSafeInteger(pid) || pid < 1 || !/^[a-f0-9]{32}$/.test(generation)) {
      throw new Error("Invalid or remote owner");
    }
    process.kill(pid, 0);
    const info = statSync(this.path, { bigint: true });
    const file = [info.ino, info.mtimeNs, info.size].join("/");
    if (this.#copy?.file !== file) {
      const data = JSON.parse(readFileSync(this.path, "utf8")) as Copy;
      if (data.network !== this.network || data.owner !== generation) throw new Error("Wrong source");
      const at = readInteger(data.at, "timestamp");
      const rows = data.sellers.flatMap(({ manifest, rows }) => {
        const signed = verifyManifest(manifest, { nowUnix: Math.floor(at / 1000), allowLocalEndpoints: this.allowLocal });
        if (!signed.settlement_chains.includes(this.network)) throw new Error("Wrong network");
        const digest = canonicalHashHex(manifest);
        return rows.map(({ service_id, ...metrics }) => {
          const offering = signed.offerings.find((item) => item.service_id === service_id);
          const raw = manifest.offerings.find((item) => item.service_id === service_id);
          if (!offering || !raw || offering.verification_tier !== "community" ||
              metrics.seller_id !== signed.seller_ed25519_pk || metrics.manifest_digest !== digest ||
              metrics.terms_digest !== termsDigest(manifest, raw) || metrics.evidence.verified !== false) {
            throw new Error("Replica entry does not match its seller");
          }
          return { ...metrics, manifest, offering };
        });
      });
      this.#copy = { file, revision: generation + "/" + readInteger(data.revision, "revision"), rows, at, owner: generation };
    }
    const { owner, at, rows, revision } = this.#copy;
    if (owner !== generation || now < at || now - at >= STALE_MS || lock !== readFileSync(this.path + ".writer", "utf8")) {
      throw new Error("Stale replica");
    }
    const unix = Math.floor(now / 1000);
    return {
      at, revision,
      rows: rows.filter((row) => unix < manifestExpiresAt(row.manifest) && unix < (row.evidence.fresh_until_unix ?? Infinity)),
    };
  }
}
