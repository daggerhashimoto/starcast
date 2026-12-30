# Starcast points indexer and audit

`packages/starcast-points` (`starcast-points`) indexes settled payment channels from Stellar, runs a deterministic anti-wash-trading audit for each weekly epoch, computes seller and buyer points, and serves a read-only HTTP API (`points.0ai.run`).

Points are a protocol loyalty and reputation score only. They have no monetary value and no redemption guarantee.

- On-chain `ChannelSettled` event format: [CONTRACTS.md](CONTRACTS.md)
- Directory quality telemetry source: [ARCHITECTURE.md](ARCHITECTURE.md)
- VPS service configuration: [infra/README.md](../infra/README.md)

---

## 1. Epochs and indexing loop

- **Epoch schedule (`src/epochs.ts`):** ISO 8601 weeks (`YYYY-Www`, such as `2026-W52`), Monday `00:00:00` UTC through Sunday `23:59:59` UTC (`604,800` seconds).
- **Indexing (`src/engine.ts`, `src/indexer.ts`):** each round polls Soroban RPC for `ChannelSettled` events across all configured `--channels-contract` addresses (default every 15 seconds), polls `--directory-url/v1/telemetry/quality` every 5 minutes, and re-audits the active epoch every 15 minutes (`--audit-interval-sec 900`).
- **Finalization safety:** once an epoch ends (plus `finalizeDelaySec` so Horizon catches up), the engine runs the final audit and locks the epoch as `finalized`. If settlement history has gaps or no seller quality samples were collected, the epoch stays `provisional` with a `finalization_blocked_reason` unless `--allow-incomplete-finalization` is set.
- **Liveness watchdog (`src/watchdog.ts`):** uses a monotonic clock (`performance.now()`) and exits with code `1` (triggering a systemd restart) if no indexing round completes within `max(300s, 2 * maxStaleSec, pollSec + 2 * roundTimeoutSec)`. Individual RPC, Horizon, and directory calls are bounded by `callTimeoutMs`, and whole rounds are bounded by `--round-timeout-sec` (default `180` seconds).

---

## 2. Anti-wash-trading audit (`src/audit.ts`)

Every epoch audit inspects USDC transfers during `[epoch.startUnix, epoch.endUnix]` via Horizon to detect buyers and sellers acting as the same operator. Transfer timestamps inside the epoch are ignored so pre-funding before spending and repayment after settlement are caught equally.

### Transfer graph collection

1. Collects all USDC transfers involving participating buyers and sellers (skipping accounts that only participated in micro-channels `< $0.005`, and excluding exempt addresses).
2. Follows one additional hop for edges meeting `minLinkStroops` (who funded any participant, and whom any seller paid), covering all 1-hop and 2-hop paths.
3. **Exempt addresses:** `--exchange-allowlist` (exchanges, Circle, faucets, liquidity pools), all configured `--deposits-contract` addresses, and `--treasury`. No link path may start at or pass through an exempt address.

### Thresholds and exclusion rules

To prevent dust-transfer framing attacks, every hop along a link path must carry at least:

```text
min_hop = max(minLinkStroops, ceil(pair_spent_stroops * minLinkShareBps / 10_000))
```

Defaults: `minLinkStroops = 10,000,000` ($1.00), `minLinkShareBps = 1,000` (10%), `WASH_LOOP_SHARE_BPS = 5,000` (50%), `MIN_CHANNEL_STROOPS = 50,000` ($0.005).

Rules apply in strict priority order:

| Priority | Reason | Trigger | Effect |
| ---: | :--- | :--- | :--- |
| 1 | `circular_wash_loop` | `seller -> buyer` for `>= 50%` of pair spend, or 2-hop `seller -> X -> buyer` with every hop `>= min_hop` | Pair excluded; **seller forfeits the entire epoch** |
| 2 | `direct_transfer_link` | Direct `buyer -> seller` transfer outside protocol (`>= min_hop`), or `seller -> buyer` below 50% | Pair excluded |
| 3 | `common_funder_link` | Non-exempt funder reaches both buyer and seller within 2 hops (`>= min_hop` per hop) | Pair excluded |
| 4 | `transfer_history_too_busy` | Buyer or seller exceeded Horizon pagination cap (`--horizon-max-pages`, default 200 pages of 200 payments) | Pair excluded |
| 5 | `unreadable_transfer_history` | Buyer or seller is a contract wallet (`C...`), or was funded by one (`>= min_hop`) | Pair excluded |
| per-channel | `micro_channel_spam` | Individual channel settled for `< 50,000` stroops ($0.005) | Channel excluded |

### Seller forfeiture and buyer protection

A seller forfeits all points for the epoch (`points = 0`) if any of three conditions hold:

- `circular_wash_loop` with any buyer in the epoch.
- `fingerprint_failed` in any directory quality sample during the epoch.
- `quality_below_minimum`: mean epoch `pass_rate_ppm < 800,000` (below 80%).

Honest buyers who paid a seller that later forfeited keep their buyer points for those channels.

### Reproducible audit report

`auditEpoch` produces a canonical JSON `EpochAuditReport` (`report_version: 2`) containing the exact rule parameters, `events_hash`, `transfers_hash`, `quality_hash`, `unreadable_addresses`, `too_busy_addresses`, `seller_quality`, `forfeited_sellers`, `excluded_pairs`, `excluded_channels`, and `summary`, along with `audit_hash = SHA-256(canonicalJson(report))`. Anyone with the same ledger events, transfers, and quality samples reproduces the identical `audit_hash` and scores.

---

## 3. Deterministic scoring math (`src/scoring.ts`, `src/quality.ts`)

Points are earned strictly from protocol fees paid on qualifying settled channels (`1,000` fee stroops = `1` base point, or `10,000` points per $1 of protocol fees). All multipliers use integer millionths (`ONE_PPM = 1,000,000`), multiplied before a single integer floor division at the end.

### Seller score

```text
seller_points = floor(credited_fee_stroops * quality_ppm * diversity_ppm * tier_ppm / (1_000 * 1_000_000^3))
```

1. **Per-buyer pair cap (`PAIR_CAP_PERCENT = 15%`).**
   - With `>= 7` qualifying paying buyers, computes the largest integer `c` satisfying `c = floor(0.15 * sum(min(fee_i, c)))`, guaranteeing no single buyer contributes more than 15% of credited fees.
   - With `< 7` buyers (`6 * 15% < 100%`), caps each buyer at `floor(0.15 * sum(all_fees))`.
2. **Quality multiplier (`quality_ppm`).**
   - `0` if `fingerprint_failed` or mean `pass_rate < 80%`.
   - `80%..95%` pass rate: linear ramp from `0.2x` (`200,000`) to `0.8x` (`800,000`).
   - `>= 95%` pass rate: `1.0x` (`1,000,000`), or `0.8 + 0.4 * quality_score * uptime` once uptime is measured (up to `1.2x`).
   - Unmeasured seller: `0.2x` (`200,000`) if the directory measured other sellers during the epoch; `1.0x` if nobody was measured.
3. **Buyer diversity multiplier (`diversity_ppm`).**
   - Effective buyer count (inverse Herfindahl): `effective = (sum(pair_fees))^2 / sum(pair_fees^2)`.
   - `<= 1` effective buyer: `0.2x`; `1..10`: logarithmic `0.2 + 0.8 * log10(effective)` up to `1.0x`; `10..50`: logarithmic `1.0 + 0.5 * log(effective / 10) / log(5)` up to `1.5x`; `>= 50`: `1.5x`.
4. **Tier bonus (`tier_ppm`).**
   - `1.25x` (`1,250,000`) only when every qualifying channel and quality sample for the seller is `tee_e2ee`; otherwise `1.0x`.

### Buyer score

```text
buyer_points = floor(protocol_fee_stroops * multiplier_ppm / (1_000 * 1_000_000))
```

- `multiplier_ppm = 1,500,000` (`1.5x`) when the buyer settled qualifying channels with at least 2 distinct sellers in the epoch; `1,000,000` (`1.0x`) for 1 seller.

---

## 4. Public HTTP API (`src/server.ts`)

Read-only (`GET` only, default port `8395`, `cache-control: no-store`, `x-content-type-options: nosniff`). Non-GET requests return `405` with `allow: GET`.

| Route | Status | Response |
| :--- | :--- | :--- |
| `GET /v1/health` | Always `200` | `{ ok, stale, last_sync_error, indexer_cursor, indexed_through_unix, indexed_events, finalized_epochs, blocked_epochs }`. URLs are stripped from `last_sync_error` so RPC keys never leak. |
| `GET /v1/ready` | `200` or `503` | Same body as `/v1/health`; returns `503` when `indexed_through_unix` lags `maxStaleSec` (default 600s) or `consecutiveSyncErrors >= 3`. |
| `GET /v1/epochs` | `200` | Notice + summary list of all indexed epochs (`provisional` and `finalized`). |
| `GET /v1/epochs/:epochId/leaderboard` | `200` | Query params: `role=seller\|buyer` (default `seller`), `limit=1..1000` (default `50`). Ranked entries with `points > 0` plus `audit_hash`. |
| `GET /v1/epochs/:epochId/audit` | `200` | Full `EpochAuditReport` and `audit_hash`. |
| `GET /v1/accounts/:address/points` | `200` | Finalized (`cumulative`) and `provisional` totals, per-epoch seller/buyer scores, and any exclusion or forfeiture `flags`. |
