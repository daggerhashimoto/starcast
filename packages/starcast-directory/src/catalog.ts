/** Bounded read snapshots. They never authorize a request or change what the seller signed. */

import { randomBytes } from "node:crypto";
import { type OfferingFilter, type SettlementChain, manifestExpiresAt } from "@starcast/protocol";
import { type CatalogEntry, catalogPages } from "./registry.js";

const SNAPSHOT_SEC = 30;
const MAX_SNAPSHOTS = 64;
const MAX_CACHED_ROWS = 128_000;

export class CursorError extends Error {
  constructor(readonly code: "snapshot_expired" | "invalid_cursor") {
    super("Restart discovery from the first page");
  }
}

interface Snapshot {
  id: string;
  generated: number;
  expires: number;
  query: string;
  total: number;
  pages: { offset: number; offerings: CatalogEntry[] }[];
}

export class Catalog {
  readonly #snapshots = new Map<string, Snapshot>();
  #rows = 0;

  constructor(
    private readonly network: SettlementChain,
    private readonly now: () => number,
  ) {}

  /** Invalidate outstanding cursors on withdrawal, owner loss or a material health failure. */
  invalidate(): void {
    this.#snapshots.clear();
    this.#rows = 0;
  }

  read(filter: OfferingFilter, cursor: string | null, entries: () => CatalogEntry[]) {
    const now = Math.floor(this.now() / 1000);
    const query = JSON.stringify(filter);
    for (const snapshot of this.#snapshots.values()) {
      if (snapshot.expires <= now) this.#forget(snapshot);
    }
    let page = 0;
    let snapshot: Snapshot;
    if (cursor !== null) {
      const match = /^([0-9a-f]{32})\.([1-9][0-9]{0,8})$/.exec(cursor);
      if (!match) throw new CursorError("invalid_cursor");
      const saved = this.#snapshots.get(match[1]!);
      if (!saved || saved.generated > now) throw new CursorError("snapshot_expired");
      page = Number(match[2]);
      if (saved.query !== query || !saved.pages[page]) throw new CursorError("invalid_cursor");
      snapshot = saved;
    } else {
      let total = 0;
      let expires = now + SNAPSHOT_SEC;
      const pages = catalogPages(entries(), filter).map((offerings) => {
        for (const row of offerings) {
          expires = Math.min(expires, manifestExpiresAt(row.manifest), row.evidence.fresh_until_unix ?? Infinity);
        }
        const offset = total;
        total += offerings.length;
        return { offset, offerings };
      });
      const id = randomBytes(16).toString("hex");
      snapshot = { id, generated: now, expires, query, total, pages };
      if (pages.length > 1) {
        while (this.#snapshots.size > 0 &&
          (this.#snapshots.size >= MAX_SNAPSHOTS || this.#rows + total > MAX_CACHED_ROWS)) {
          this.#forget(this.#snapshots.values().next().value!);
        }
        this.#snapshots.set(id, snapshot);
        this.#rows += total;
      }
    }
    const complete = page + 1 === snapshot.pages.length;
    return {
      settlement_chain: this.network,
      snapshot_id: snapshot.id,
      generated_at_unix: snapshot.generated,
      expires_at_unix: snapshot.expires,
      total: snapshot.total,
      ...snapshot.pages[page]!,
      complete,
      next_cursor: complete ? null : `${snapshot.id}.${page + 1}`,
    };
  }

  #forget(snapshot: Snapshot): void {
    this.#snapshots.delete(snapshot.id);
    this.#rows -= snapshot.total;
  }
}

/** Advisory aggregation only. Distinct addresses do not imply independent operators. */
export function models(entries: CatalogEntry[]) {
  const offers = new Map<string, CatalogEntry[]>();
  for (const entry of entries) {
    const { service_id } = entry.offering;
    const rows = offers.get(service_id) ?? [];
    rows.push(entry);
    offers.set(service_id, rows);
  }
  return [...offers.keys()].sort().map((service_id) => {
    const rows = offers.get(service_id)!;
    return {
      service_id,
      offers: rows.length,
      seller_keys: new Set(rows.map((row) => row.seller_id)).size,
      discovery: "/v1/offerings?model=" + encodeURIComponent(service_id),
      history: "/v1/models/history?model=" + encodeURIComponent(service_id),
      terms: rows.map(({ seller_id, terms_digest, manifest_digest }) => ({
        seller_id, terms_digest, manifest_digest,
      })),
    };
  });
}
