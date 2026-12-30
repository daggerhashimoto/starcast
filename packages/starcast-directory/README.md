# Directory reads

Build the package after `starcast-protocol`. Run `npm run typecheck && npm run build && npm test` here. See [Testnet operations](../../infra/OPERATIONS.md) for first install, single-writer recovery, probe accounting and optional local read replicas.

## Traverse a catalog

`GET /v1/offerings` accepts the existing filters and an optional opaque `cursor`. Keep every other filter and the page size identical between requests. A response carries `settlement_chain`, `snapshot_id`, `generated_at_unix`, `expires_at_unix`, `total`, `offset`, `offerings`, `next_cursor` and `complete`. The default page size is 100. The maximum is 1,000. A seller contributes at most 16 rows per page. Deferred rows are still reachable, so a short page can have a successor.

Start without a cursor. Require the same snapshot, network and total throughout, contiguous offsets and a unique pair of seller key and exact service ID for every row. Continue until `complete` is true, the next cursor is null and the number of rows equals the total. A missing snapshot ID means unknown coverage on a legacy server. Do not present a partial result as a global best. On HTTP 409 discard the whole traversal and restart. Keep one backend for a traversal. The snapshot lives for at most 30 seconds and may end earlier when offers or measurement windows expire or a tunnel disconnects.

The directory never signs a ranking. Check each original `manifest` against the selected network, seller and service, including its signature, expiry, prices, capabilities and encryption key. Recheck before spending. `manifest_digest` identifies the complete signed object. `terms_digest` excludes renewal time, TTL, signature, the specific ephemeral key and sibling offerings while retaining encryption availability and signed extensions. A changed key still requires fresh encryption.

- `GET /v1/models` groups exact service IDs, counts seller keys and links to discovery and terms history. Multiple keys do not prove independent organizations.
- `GET /v1/models/history?model=ID` shows signed publications when comparable terms change. Optional `seller_id`, `limit` and `before` select older revisions. Use `next_before` for continuation. The retained window has at most 4,096 revisions or 16 MiB. With `--history-file`, the directory can restore it independently of live listings. An observation proves only that the seller published those terms. It conveys no current availability.
- `GET /v1/sellers/SELLER_KEY` includes the signed manifest, paused and online state, per-service admission, probe costs in stroops, recent samples and timing. `evidence.source` distinguishes directory probes from missing measurements. A hardware declaration or evidence URL never sets `verified`. A failed tool probe disqualifies a tools claim. The published fee and performance data cannot establish the seller's actual provider invoice.
- `GET /v1/telemetry/quality` retains suspended and recently unavailable entries for quality accounting. Its historical window may include earlier terms.
- `POST /v1/withdrawals` accepts only a fresh seller signature over the exact directory audience, seller ID and timestamp used by the seller client. It pauses new inference. Voucher and close traffic can still reach a connected seller. A later signed publication must be newer than the withdrawal.

Only the authoritative directory owns probes, locks and tunnels. Replicas serve discovery and health. Route seller operations, model history and all payment traffic to the owner. No public response identifies a particular probe channel.
