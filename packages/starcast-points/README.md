# Points and ledger history

Run `npm run typecheck && npm run build && npm test` here. This package uses the Stellar SDK directly. The lifecycle projection has no dependency on other Starcast packages and cannot alter the points audit. It has no payment signer. See [Testnet operations](../../infra/OPERATIONS.md) for initialization, state backup, archive replay and alerts.

## Public reads

Enable `--lifecycle` on the existing points host. Supply the channels and deposits contracts as trusted settings. For the routes below, pass `network=stellar-testnet` and `contract=CONTRACT_ID` in the query, except for the status route. The server rejects unconfigured contracts, wrong networks and malformed or repeated query parameters.

| GET path | Response |
|---|---|
| `/v1/lifecycle/status` | Per-contract source window, cursor and processed ledger, gaps, freshness, storage lifetimes and alerts |
| `/v1/channels/CHANNEL_ID` | Ordered opened, top-up, close-requested, settled, cancelled and timeout-refunded events for a 64-character lowercase hex channel ID |
| `/v1/accounts/ADDRESS/channels` | Matching channels. `role` is `buyer` by default or `seller`. Use `limit` from 1 to 100 and `after` from `next_after`. |
| `/v1/accounts/ADDRESS/deposits` | Deposits, withdrawals and buyer control events from the selected deposits contract. Same pagination with an event ID cursor. |
| `/v1/activity` | Aggregate attempts, checked requests, channels, seller keys and settled stroops by evidence source, plus the latest 24 public channel events |

`recent_events` lists public events in descending ledger order. It includes the event ID, event type, ledger, close time, transaction hash and a decimal `amount_stroops`. The amount is the opening reserve, added funds, settled amount or refund for that event. A close request has a null amount. Only settlements count as spending. The feed excludes wallet addresses, channel IDs, private labels and request details. The `history_complete` and `stale` flags apply to the whole snapshot.

A channel response distinguishes `history_complete`, `stale` and `reconciliation` (`matched`, `mismatch` or `unknown`). Inspect the source ledger and event hashes. A 404 means no record was indexed. A missing transaction in an RPC window cannot disprove a payment. Before an action read the current contract record through an independently trusted RPC. Ledger amounts are integer decimal strings. The last cumulative settlement counts once. `treasury_deferred` is true when the corresponding deposits event is present, false with complete negative coverage and null when the relevant history is missing.

## Private activity inputs

Use repeatable `--activity-source` arguments naming trusted local JSON files. Each document has `version` equal to 1, `network`, `contract`, `source` and a `channels` array. Accepted sources are `directory_probe`, `testnet_demo` and `external_pilot`. Every row requires `channel_id`, the seller's hexadecimal `seller_id`, `attempts`, `successful_requests` and the checked cumulative `owed_stroops` string. Only `directory_probe` permits `owed_stroops: null` while the final voucher amount is unknown. A demo requires explicit evidence. Unlabelled public channels stay unclassified and have unknown request counts.

The directory's private `--probe-export` file retains up to 10,000 recent probes. It records an attempt before dispatch and saves checked requests at the next checkpoint. An interrupted turn can leave fewer durable successes than a later settlement proves. Keep the synthetic label and use the indexed ledger amount for settled totals. A channel present in two sources makes the aggregate unavailable until the duplicate is resolved.

An external pilot also needs `opted_in` true and a private random 32-byte lowercase hex `participant_id` independent of wallet or contact information. Removing the row withdraws attribution on the next read. Never include prompts, identities, credentials or signatures. The API emits aggregate counts only. A returning participant requires matching positive checked settlements on distinct UTC settlement days. Multiple openings, wallet keys, failed attempts or probes alone cannot qualify. These figures describe the available opt-in records. They cannot establish overall user adoption.
