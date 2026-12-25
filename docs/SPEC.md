# Starcast protocol specification

This document specifies the Soroban contracts, the v2 184-byte network- and contract-domain-separated off-chain voucher format (`BTSR_MPP_VOUCH_2`), Tier A (`OpmlVerified`) vs. Tier B (`UnverifiedRelay`) channel settlement, the HTTP 402 and SSE wire protocol, and the Protocol 25 BN254 Poseidon2 fraud-proof layout.

## Target network and SDK versions

- Network: Stellar Protocol 30 ("Bell") and Protocol 25 ("X-Ray", `CAP-0075` BN254 Poseidon2)
- Tooling: `stellar-cli 30.0.1`, `soroban-sdk 30.0.0`, `@stellar/stellar-sdk 17.4.0`, Node 22.12 or later
- Deployed Testnet contracts:
  - `mpp-stream-channel`: `CCS4YM2WB4MY3Q6HICSYKR6FQNZRNIBCPWY3RSDZY5Y6Y7PMWN74ZGNZ`
  - `opml-judge`: `CBBLMFOS4RBM6EQLGM5FFHCVUIXERIVB4TEQDA2EDODOHPGU2OXLKRGD`
  - `mpp-vault`: `CDNXN6XYTAI4HCBGFPIP26IGDESYDWHJ4UUKXZTO6XMZFHZS7FBMNWLN`
  - USDC SAC: `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`

## Payment token

- Deposits, prices, Tier A stakes and challenger bonds are in Circle's Testnet USDC: SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, classic asset `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`. XLM pays only network fees and reserves.
- USDC has 7 decimals. Every amount field keeps its name (`price_per_token_stroops`, `cap_stroops`, `cumulative_amount_stroops`, ...) and counts units of 0.0000001 USDC. Voucher preimages and entrypoints are unchanged; the contracts take the token per channel or vault and the judge takes its stake token at construction.
- Hosts add `token_contract_id` and `asset_code` to `/api/mpp/info`, the 402 `mpp_challenge` and the Coordinator's `/api/vault/info`, and admit only channels and vaults funded in a token from `MPP_ALLOWED_TOKENS` (default: the USDC SAC).
- Clients refuse a host before any deposit when its advertised token differs from their own, or when it advertises none (an older host that charges in XLM).

## Payment channel contract (`contracts/mpp-stream-channel`)

### Channel tiers and states

```rust
#[repr(u32)]
pub enum ChannelTier {
    OpmlVerified = 0,     // Tier A: OPML-verified inference settled via initiate_close + opml-judge
    UnverifiedRelay = 1,  // Tier B: Unverified external LLM relay (e.g. Bedrock) via initiate_relay_close
}

#[repr(u32)]
pub enum ChannelStatus {
    Open = 0,               // Active channel; buyer streams tokens and signs off-chain vouchers
    ClosingPending = 1,     // Provider submitted final voucher (with opml_job_id for Tier A, 0 for Tier B)
    SettledHonest = 2,      // Cooperative close or challenge window passed; provider paid
    VoidedFraudRefund = 3,  // opml-judge proved fraud; 0 paid to provider, 100% refunded to client
    ExpiredRefunded = 4,    // Channel passed expiry_ledger while Open (or missing Tier A judge record); 100% refunded
}
```

### Channel record

Each `StreamChannel` record stores 19 fields (serialized in Soroban XDR as `ScVal::Map` sorted lexicographically by symbol key; `status` and `tier` encode as `ScVal::U32`): `channel_id`, `client`, `client_ed25519_pk: BytesN<32>`, `provider`, `token`, `model_slot`, `tier: ChannelTier`, `deposit`, `price_per_token`, `challenge_window_ledgers`, `expiry_ledger`, `opened_at_ms`, `status`, `claimed_tokens`, `claimed_amount`, `voucher_seq`, `opml_job_id`, `close_initiated_ledger`, and `closed_at_ms`.

Timestamps store `env.ledger().timestamp() * 1000` to match `soroban-sdk 30.0.0`. Off-chain SSE frames meter millisecond latency and tokens per second directly.

### Entrypoints

1. `__constructor(admin, opml_judge)` atomically binds the channel contract to `opml-judge` at deployment time (eliminating post-deploy `init()` front-running).
2. `open_channel(client, client_ed25519_pk, provider, token, model_slot, deposit, price_per_token, challenge_window_ledgers, ttl_ledgers) -> u64` creates a **Tier A (`ChannelTier::OpmlVerified`)** channel. It rejects `client == provider`, checks that `model_slot` exists in `opml-judge`, requires `challenge_window_ledgers` to be at most half of `opml-judge`'s own window (`InvalidWindow = 5`, so the provider always has time to submit a job and close), transfers `deposit` via SAC with exact balance-delta verification (blocking fee-on-transfer insolvency), extends persistent TTL to cover `ttl_ledgers` (clamped to network `max_ttl`), and emits `ChannelOpened` (including `tier`).
3. `open_relay_channel(client, client_ed25519_pk, provider, token, deposit, price_per_token, model_slot, challenge_window_ledgers, ttl_ledgers) -> u64` creates a **Tier B (`ChannelTier::UnverifiedRelay`)** channel for external relays (e.g., AWS Bedrock) without requiring an anchored `opml-judge` model slot. Note the argument order (`deposit`, `price_per_token`, `model_slot`). Enforces `client.require_auth()`, `client != provider`, positive deposit/price/windows, exact SAC balance-delta verification, persistent TTL extension, and emits `ChannelOpened`.
4. `top_up(channel_id, extra_deposit)` lets the client add the channel's token (USDC) to an open, non-expired (`sequence < expiry_ledger`) channel mid-conversation without closing it, verifying exact SAC balance delta.
5. `verify_voucher_readonly(channel_id, voucher_seq, cumulative_tokens, cumulative_amount, trace_root, response_hash, client_sig)` checks the 184-byte v2 voucher preimage (`BTSR_MPP_VOUCH_2`), channel status/deposit bounds, and Ed25519 signature in read-only simulation at zero gas. Returns `Ok(false)` on non-`Open` status or bounds failure; note that an invalid Ed25519 signature aborts/traps the Soroban host (`env.crypto().ed25519_verify`) rather than returning `Ok(false)`.
6. `cooperative_close(channel_id, voucher_seq, cumulative_tokens, cumulative_amount, trace_root, response_hash, client_sig)` is accepted on **both `Open` and `ClosingPending`** channels (both tiers) so buyer and provider can settle early without waiting out the challenge window. It requires authorization from both client and provider, enforces `voucher_seq > channel.voucher_seq` on `Open` and `voucher_seq >= channel.voucher_seq` (and `!= 0`) on `ClosingPending`, verifies the v2 voucher signature, pays `cumulative_amount` to the provider, refunds `deposit - cumulative_amount` to the client (each on its own, see [Unpaid payouts](#unpaid-payouts)), and emits `ChannelSettledHonest` (`cooperative: true`).
7. `initiate_close(channel_id, voucher_seq, cumulative_tokens, cumulative_amount, trace_root, response_hash, client_sig, opml_job_id)` is restricted strictly to **Tier A (`OpmlVerified`)** channels (rejects `UnverifiedRelay` with `InvalidChannelTier = 29`). It requires provider authorization while `sequence < expiry_ledger`, rejects all-zero `trace_root` or `response_hash`, verifies the client's 184-byte v2 Ed25519 signature, enforces 1:1 `opml_job_id -> channel_id` binding (`UsedJob`), checks that `opml_judge::get_job(opml_job_id)` matches `(provider, model_slot, trace_root, response_hash)` and is neither `Slashed` nor already `Finalized` (and `is_trace_slashed == false`), requires `job.created_ledger + opml_judge.challenge_window_ledgers >= now + channel.challenge_window_ledgers` (`JobWindowTooShort = 31` otherwise) so the job cannot be finalized before the client's challenge window ends, and moves the channel to `ClosingPending`. A provider that gets `JobWindowTooShort` submits a fresh job and retries.
8. `initiate_relay_close(channel_id, voucher_seq, cumulative_tokens, cumulative_amount, trace_root, response_hash, client_ed25519_sig)` is restricted strictly to **Tier B (`UnverifiedRelay`)** channels (rejects `OpmlVerified` with `InvalidChannelTier = 29`). It requires `provider.require_auth()` while `sequence < expiry_ledger`, rejects all-zero `response_hash` (while permitting all-zero `trace_root` since Tier B relays produce no OPML trace), verifies voucher bounds and the 184-byte v2 Ed25519 signature, sets `status = ClosingPending`, `opml_job_id = 0`, `close_initiated_ledger = now` (checked against `challenge_window_ledgers` overflow), and emits `ChannelCloseInitiated`.
9. `settle_channel(channel_id) -> StreamChannel` is permissionless and enforces `sequence >= close_initiated_ledger + challenge_window_ledgers` for **both** tiers:
   - **Tier B (`UnverifiedRelay`)**: once the challenge window has elapsed, transitions directly to `SettledHonest` without calling `opml-judge`, pays `claimed_amount` to the provider, and refunds `deposit - claimed_amount` to the client.
   - **Tier A (`OpmlVerified`)**: reads `opml_judge::get_job(channel.opml_job_id)` and `is_trace_slashed`:
     - If `JobStatus::Slashed` (or `is_trace_slashed == true`), transitions to `VoidedFraudRefund`, pays 0 to the provider, refunds 100% of `deposit` to the client, and emits `ChannelFraudRefunded`.
     - If `JobStatus::Disputed`, reverts with `DisputeInProgress` so funds stay frozen during bisection.
     - If `JobStatus::Pending` or `JobStatus::Finalized`, **always** enforces `sequence >= max(close_initiated_ledger, job.created_ledger) + challenge_window_ledgers` (never skipping the channel's challenge window on `JobStatus::Finalized`), then transitions to `SettledHonest`.
   - `SettledHonest` pays the two sides independently on both tiers (see [Unpaid payouts](#unpaid-payouts)).
10. `emergency_refund(channel_id)` is permissionless and refunds 100% of `deposit` to the client if the channel (either tier) is still `Open` at or after `expiry_ledger` (`ExpiredRefunded`), or if a Tier A `ClosingPending` channel is stuck past both `expiry_ledger` and `close_initiated_ledger + challenge_window_ledgers` due to a missing/archived judge record, slashed job, or stalled worker past `dispute.turn_deadline_ledger` (`VoidedFraudRefund` / `ExpiredRefunded`). Honest settleable `ClosingPending` channels — including all Tier B `UnverifiedRelay` `ClosingPending` channels — reject `emergency_refund` with `InvalidChannelStatus` and must use permissionless `settle_channel`.
11. `claim_unpaid_payout(channel_id, payee) -> i128` is permissionless. It pays `payee` the share of a settled channel that the token refused earlier and returns the amount. It removes the record before the transfer, reverts (keeping the record) while the token still refuses, and returns `NoUnpaidPayout = 32` when nothing is owed to that payee.
12. `get_unpaid_payout(channel_id, payee) -> i128` returns the amount `claim_unpaid_payout` would pay, or `0`.

### Unpaid payouts

A classic Stellar account can only receive USDC through an authorized trustline with room for the amount. If one side of a channel cannot receive it, by accident or on purpose, that must not hold up the other side. So when `settle_channel` (both tiers) or `cooperative_close` moves a channel to `SettledHonest`, the provider's payout and the client's refund are separate transfers:

- **The token refuses a payee.** Only an explicit contract error from the token counts. The Stellar asset contract returns `Error(Contract, #13)` without a trustline, `#11` for a deauthorized one and `#10` for a full one. The contract keeps that share, records it under `UnpaidPayout(channel_id, payee)`, emits `UnpaidPayoutRecorded` (`channel_id`, `payee`, `amount`) and settles the rest as usual. Once the payee can receive the token, anyone may call `claim_unpaid_payout`, which emits `UnpaidPayoutClaimed` with the same fields.
- **The transfer fails for any other reason.** The whole settlement reverts with `TokenTransferFailed = 33`. A caller can provoke such host-level failures, for example by calling near the call-depth limit, so they must never count as a refusal.

`ChannelSettledHonest` and the channel record always show the full `provider_payout` and `client_refund` or `claimed_amount`, even when a share is still unpaid. Read `get_unpaid_payout` to know whether a side was really paid. The two paths that refund only the client (the fraud refund in `settle_channel`, and `emergency_refund`) still use one plain transfer: nobody else is waiting on them, and a refused refund can be retried.

## Off-chain 184-byte v2 Ed25519 voucher format (`BTSR_MPP_VOUCH_2`)

Every v2 voucher signed by `client_ed25519_pk` uses big-endian fixed-width binary concatenation verified on-chain via `env.crypto().ed25519_verify`, binding both the Stellar network ID and the executing channel contract's raw 32-byte hash to prevent cross-network (`Testnet` vs. `Mainnet`) and cross-contract replay:

```text
Offset    Length   Field                    Encoding
0..16     16 B     domain_tag               ASCII "BTSR_MPP_VOUCH_2"
16..48    32 B     network_id               env.ledger().network_id() == SHA-256(network_passphrase)
48..80    32 B     channel_contract_id_32   32B raw contract hash (StrKey.decodeContract / XDR ScVal::Address[8..40])
80..88     8 B     channel_id               u64 big-endian
88..96     8 B     voucher_seq              u64 big-endian (>= 1, strictly increasing on Open; gaps are allowed)
96..104    8 B     cumulative_tokens        u64 big-endian (total tokens across all turns in channel)
104..120  16 B     cumulative_amount        i128 big-endian (<= deposit and <= cumulative_tokens * price)
120..152  32 B     trace_root               BN254 Poseidon2 commitment (or 32 zero bytes for Tier B / interim vouchers)
152..184  32 B     response_hash            SHA-256 of the streamed UTF-8 response (or STARCAST_RESP_V2)
```

On-chain, `channel_contract_id_32` is extracted from `env.current_contract_address().to_xdr(&env)` after asserting the exact 40-byte `ScVal::Address(ScAddress::Contract)` prefix `[0, 0, 0, 18, 0, 0, 0, 1]` (otherwise failing closed with `InvalidContractAddress = 30`).

Interim mid-stream vouchers use 32 zero bytes for `trace_root` and `response_hash` (accepted only for off-chain streaming liveness; rejected by `initiate_close` and `initiate_relay_close`). After each turn finishes, the client signs a turn-final cumulative voucher binding that turn's non-zero `response_hash` (and non-zero `trace_root` on Tier A).

- **Canonical Testnet v2 test vector:**
  - `network_passphrase`: `"Test SDF Network ; September 2015"` -> `network_id = cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472`
  - `channel_contract`: `CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH` -> `channel_contract_id_32 = a7809101bc78cf174cc9905fe27ffeb0bd61fc3f19a0a0d34a9720550b1b5b77`
  - Inputs `(channel_id=7, voucher_seq=42, cumulative_tokens=128, cumulative_amount=25600000, trace_root=0xaa*32, response_hash=0x55*32)` produce exact 184-byte hex:
    `425453525f4d50505f564f5543485f32cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472a7809101bc78cf174cc9905fe27ffeb0bd61fc3f19a0a0d34a9720550b1b5b770000000000000007000000000000002a00000000000000800000000000000000000000000186a000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa5555555555555555555555555555555555555555555555555555555555555555`
- **Multi-turn scope note:** `StreamChannel` binds one `opml_job_id` corresponding to the latest settled Tier A turn's `(trace_root, response_hash)`. Buyers should verify each turn's Poseidon2 trace (or dispute any tampered turn before signing a subsequent turn's cumulative voucher) until a cumulative multi-turn commitment accumulator is deployed.

## Protocol 25 BN254 Poseidon2 fraud judge (`contracts/opml-judge`)

`opml-judge` uses Stellar Protocol 25's native BN254 `poseidon2_permutation` host function (`t = 3`, `d = 5`, 8 full rounds, 56 partial rounds) and the zero-float pure-integer kernels in `crates/starcast-math` (checked `i128 -> i32` conversion with zero silent truncation, canonical zero padding checks, `#![forbid(unsafe_code)]` on WASM).

- **Atomic constructor & real SAC staking:** `__constructor(admin, stake_token, challenge_window_ledgers, round_timeout_ledgers, challenger_bond)` configures the immutable SAC bond token, minimum `finalize_honest` challenge window, per-turn bisection timeout, and anti-griefing challenger bond, and rejects zero windows, timeouts or bonds (`InvalidConfig = 3`). `submit_inference` escrows real `stake` tokens from `worker` (`worker.require_auth()`), `open_dispute` escrows `challenger_bond` from `challenger` (`challenger.require_auth()`, rejecting `challenger == worker`), `finalize_honest` enforces `sequence >= job.created_ledger + challenge_window_ledgers` before returning `worker`'s stake (a failed dispute resets `job.created_ledger` to the current ledger, restarting the window), and slashing transfers `job.stake + challenger_bond` directly to `challenger`.
- **Immutable model slots & slashed-trace deduplication:** `register_model` (`admin.require_auth()`) rejects overwriting an existing `model_slot` so in-flight jobs and channels cannot be retroactively invalidated. Slashed `(model_slot, trace_root)` pairs are recorded in `SlashedTrace` and rejected on re-submission (`is_trace_slashed`).

### Model Slot #3 (`Qwen/Qwen3-30B-A3B-Instruct-2507`)

- `num_layers`: 48
- `d_model`: 2,048 (`q_proj[:2048]`, Attention Heads 0..15)
- `quant_scheme`: `1` (`QUANT_INT8`, symmetric `[-127, +127]`, `eff_scale_q31` right-shift 31)
- `min_stake`: `10,000,000` units of the judge's stake token (1 USDC, the `make deploy-testnet` default for `--min-stake`)
- `model_weights_root`: `1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87`

### Merkle leaf preimages and depths

Empty/padding leaves in sparse Poseidon2 trees use the canonical empty-payload leaf hash `p2_leaf(b"") = 02a8d438a602afd0b988cb70a66615d71f39540f58a727c2815c3bbccee4acbb` (matching `ml/poseidon2_bn254.py` and Soroban test vectors). On-chain verification (`verify_p2_merkle_proof_u256`) strictly enforces `siblings.len() == expected_merkle_depth(leaf_count)` and rejects non-canonical scalars `>= BN254_P` cleanly as `false`.

- Weight row leaf (depth 17, 98,304 rows padded with `p2_leaf(b"")` to `2^17 = 131,072`):
  `p2_leaf(u16_le(layer) || u16_le(row) || u16_le(2048) || u8(1) || i32_le(eff_scale_q31) || weight_row_2048_bytes)`
- Input activation hash:
  `p2_leaf(u16_le(layer) || i32_le(input_max_abs_q10) || input_qx_2048_bytes)`
- Output row leaf (depth 11, `2^11 = 2,048` exact power of two):
  `p2_leaf(u16_le(row) || i32_le(y_q10))`
- Trace layer leaf (depth 6, 48 layers padded with `p2_leaf(b"")` to `2^6 = 64`):
  `p2_leaf(u16_le(layer) || input_hash_32B || output_rows_root_32B)`

### Interactive bisection, timeouts, and single-row check

1. A challenger (`challenger != job.worker`, `challenger.require_auth()`) calls `open_dispute(challenger, job_id)`, locking `challenger_bond`. The dispute range starts at `[0..47]` with `turn_deadline_ledger = sequence + round_timeout_ledgers`.
2. Over 5–6 rounds (`ceil(log2(48)) = 6`, 16 layers converge in 5 rounds and 32 layers in 6 rounds), the worker (`job.worker.require_auth()`) commits `worker_commit_mid(job_id, mid_hash, mid_layer_proof)` — verified on-chain against `job.trace_root` at exact depth `ceil(log2(num_layers))` — and the challenger (`challenger.require_auth()`) picks the disagreeing half via `challenger_select_half(job_id, agrees_with_mid)`.
3. Once `lo == hi`, the challenger (`challenger.require_auth()`) calls `resolve_single_row_fraud` with the quantized input vector, weight row, and all three exact-depth Merkle proofs.
4. `opml-judge` verifies all three Poseidon2 proofs and runs `starcast_math::int8_linear_single_row` (or ternary/INT4 kernel).
   - If `computed_y_q10 != claimed_y_q10`, the contract marks the job `Slashed`, records `(model_slot, trace_root)` in `SlashedTrace`, and transfers `job.stake + challenger_bond` via SAC to the challenger.
   - If `computed_y_q10 == claimed_y_q10`, the contract forfeits `challenger_bond` to the worker and returns the job to `Pending` with a fresh challenge window (never early-finalizing, preventing Sybil self-dispute exoneration).
5. If either party misses `turn_deadline_ledger`, anyone may call permissionless `claim_timeout(job_id)`: worker default slashes `job.stake` and pays `job.stake + challenger_bond` to the challenger; challenger default forfeits `challenger_bond` to the worker and returns the job to `Pending` with a fresh challenge window.

Only one dispute can run at a time, so a challenger working with the worker could otherwise hold the job until every window had passed. Because each failed dispute restarts both the judge's window and the one `settle_channel` waits for, the provider is only paid after the job has been open to dispute for one full, uninterrupted channel window.

> **Verifier scope note:** Single-row verification proves exact integer matmul correctness `W_L[row] · x_L == y_L[row]` for the committed per-layer inputs and outputs; full end-to-end prompt-to-response and cross-layer attention/MLP continuity remain off-chain / future-work extensions beyond Soroban's single-tx WASM budget.

## HTTP 402 and SSE gateway (`ml/colab_qwen30b_vllm_server.py`)

| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/api/mpp/info` | `GET` | Returns provider address, contract IDs, Slot #3 metadata, `weights_root`, token price, voucher cadence, `max_new_tokens_cap`, `max_model_len`, `supports_tools` (true once the model server has accepted a tool request; always true in mock mode), and `privacy_tier`. |
| `/api/mpp/stream` | `POST` | Without `channel_id` and `client_ed25519_pk_hex`, returns `HTTP 402 Payment Required` with `WWW-Authenticate: MPP method="stellar-channel", model_slot="3", price_per_token_stroops="1"` (1 unit of 0.0000001 USDC per token, $0.10 per million) and a JSON `mpp_challenge` that includes `token_contract_id` and `asset_code`. With a funded channel, streams SSE events (`meta`, `token` carrying `token_text` and/or `tool_call_delta`, `voucher_ack`, `receipt` carrying canonical `tool_calls` and `prompt_tokens`). Accepts single `prompt` or structured OpenAI `messages[]`, `tools`, `tool_choice`, `parallel_tool_calls`, `temperature`, `top_p`, and `stop`. Returns HTTP `400` (`context_length_exceeded`) when prompt tokens exceed the model window headroom, also to unpaid requests so no deposit is locked for a prompt that cannot be served. Returns HTTP `400` (`tools_unsupported`) when the model server cannot serve tool calls. |
| `/api/mpp/voucher` | `POST` | Verifies the client's 184-byte v2 (`BTSR_MPP_VOUCH_2`) Ed25519 cumulative voucher off-chain at zero gas and enforces monotonic `voucher_seq`, `cumulative_tokens`, exact price math, and deposit bounds. |
| `/api/mpp/channel/topup` | `POST` | Synchronizes an increased channel deposit after an on-chain `top_up` transaction. |
| `/api/mpp/channel/{channel_id}` | `GET` | Returns token accounting and the latest voucher when the request is signed with the channel's client key. Unsigned requests only learn whether the channel exists. |
| `/api/mpp/stream/{stream_id}/stop` | `POST` | Stops upstream token generation cleanly while emitting a partial receipt for delivered tokens. |
| `/api/mpp/dispute-bundle` (preferred) / `/api/mpp/dispute-bundle/{stream_id}` (legacy) | `POST` / `GET` | Exports the 48-layer Poseidon2 trace and single-row Merkle proofs needed to run on-chain bisection and `resolve_single_row_fraud`. `worker_layer_proofs[i]` is the proof of `worker_layer_hashes[i]` against `worker_trace_root`, passed as `mid_layer_proof` when bisection lands on layer `i`. Clients send it only when the dispute state has `turn_deadline_ledger`, because the older deployed judge takes no proof. Prefer `POST` with JSON `{"stream_id": "..."}` so `stream_id` is not logged in proxy/tunnel URLs. |

### Canonical `response_hash` for tool-call turns (`STARCAST_RESP_V2`)

- **Plain-text turns (`tool_calls` empty):** `response_hash = SHA-256(utf8(strip(concat(token_text))))`, unchanged from v1.
- **Tool-call turns (`tool_calls` non-empty):** `response_hash = SHA-256(0xff || "STARCAST_RESP_V2" || 0x00 || u32_be(len(text)) || utf8(text) || u32_be(len(tool_calls)) || for each call: u32_be(len(id)) || utf8(id) || u32_be(len(type)) || utf8(type) || u32_be(len(name)) || utf8(name) || u32_be(len(arguments)) || utf8(arguments))`, where `text` is stripped like v1 and tool-call fields are exact raw UTF-8 strings. The non-UTF-8 `0xff` prefix prevents any valid UTF-8 plain-text response from colliding with a tool-call commitment.

## Free replies (Tier B, optional)

A relay may give away replies to models that it lists with `free_tier_enabled: true` in `/api/mpp/info` and `/v1/models`, next to `guest_daily_turns`, `guest_max_tokens`, `wallet_daily_turns` and `wallet_max_tokens`. `free_tier.enabled` in `/api/mpp/info` says whether it does so at all, and `free_tier.only` whether it sells no replies. No channel, lease, voucher or charge is involved, and nothing about a free reply counts toward a paid one.

- **Asking:** `POST /api/mpp/stream` with `free_tier: true` and without `channel_id` or `vault_lease`. A request that names either is a paid one. The frames are the usual ones with `free_tier: true`, `free_tier_mode` (`guest` or `wallet`), `channel_id: 0`, a price of 0 and no voucher requests. `meta`, `receipt` and `error` carry `free_quota`, what is left afterwards.
- **Wallet proof:** `free_wallet_pk_hex`, `free_wallet_day` (`YYYY-MM-DD`, UTC) and `free_wallet_sig_hex`, an Ed25519 signature over 65 bytes: `"STARCAST_FREE_QUOTA_V1" || 0x00 || public key (32) || day (10, ASCII)`. It authorizes no payment. The relay takes another day's proof only within 5 minutes of midnight.
- **What is left:** `POST /api/mpp/free/quota` with `model` and, for a wallet, the same three proof fields.
- **Refusals:** `402` with `free_tier_unavailable`, `free_guest_quota_exceeded`, `free_wallet_quota_exceeded` or `free_global_cap_reached`, each with the usual `mpp_challenge` so that the client can pay instead. `429` with `rate_limited` or `free_concurrent_limit`. All but the first carry `free_quota`. A relay with `free_tier.only` lists only models with free replies, answers `429` in place of `402` and without a challenge, and refuses every request for a paid reply with `403` `free_replies_only`.
- **Counting:** a reply that fails before its first piece is given back. One that its reader stops or leaves is not, as the provider bills for it.

## Final charge for relay replies (Tier B)

A relay pays its provider for input, cached input and thinking the buyer never sees, but streamed vouchers cover only the pieces of text that arrive. The final charge closes that gap: one extra amount at the end of a reply, equal to its full cost minus what was already paid while streaming. It is counted in whole output-token units, so voucher preimages, the exact `amount == tokens * price` math and the contracts are unchanged. Verified hosts (Tier A) never send one, and clients refuse one from them.

`P` below is the turn's `price_per_token_stroops`. All arithmetic is on integers. `ml/testdata/final-charge-vectors.json` holds the shared test vectors for the relay, CLI and web app.

### Published rates

A relay publishes `usage_rates` on every model in `/api/mpp/info` and `/v1/models`, and for the requested model in the 402 `mpp_challenge`. Each rate is `ceil(usd_per_1m * margin * 10_000_000)`: units of 0.0000001 USDC per million tokens, margin included.

```json
{
  "input_stroops_per_1m": 22000000,
  "cache_read_stroops_per_1m": 1100000,
  "cache_write_stroops_per_1m": 27500000,
  "output_stroops_per_1m": 110000000,
  "long_prompt": { "over_tokens": 272000, "input_stroops_per_1m": 44000000, "cache_read_stroops_per_1m": 2200000, "cache_write_stroops_per_1m": 55000000, "output_stroops_per_1m": 165000000 }
}
```

`long_prompt` is `null` or replaces all four rates for the whole request when its total input is more than `over_tokens`. Thinking is charged at the output rate.

`/api/mpp/info` and the challenge also carry `final_charge`, set by `MPP_FINAL_CHARGE`: `off` (default), `optional`, or `required`. It is always `off` when a flat price is set or per-model pricing is off.

### Agreeing to it

The client sends `usage_rates` in `POST /api/mpp/stream`: the exact object it read before the request. That both opts in and fixes the rates.

| Request | Relay | Result |
| :--- | :--- | :--- |
| No `usage_rates` | `off` or `optional` | The buyer pays for streamed units only. |
| No `usage_rates` | `required` | `402` `app_update_required`. |
| `usage_rates` | `off` | Ignored. The receipt has no `final_charge`. |
| Differ from the current rates | `optional` or `required` | `402` `usage_rates_changed`, with the current ones in the challenge. Nothing is streamed. |
| Equal | `optional` or `required` | `meta.usage_rates` repeats them. |

**On a channel, agreeing takes a signature.** Channel ids and client keys are public on-chain, so without one anybody could run up a debt for somebody else's key. A `channel_id` request with `usage_rates` carries the same `x-mpp-client-pk`, `x-mpp-timestamp` and `x-mpp-signature` headers as `GET /api/mpp/channel/{id}`, signed for that channel. The relay answers `400` or `401` without them. A vault request needs none: only the vault's own key can get a lease ticket.

Before opting in, a client checks that the rates are in proportion to the price it accepted: the base output rate is at most `P * 1_000_000`, no input-side rate is above the output rate of its tier, and no long-prompt rate is above 10 times its base rate.

### Setting input aside

The relay keeps room for the input before it starts, so input and output both fit in what is left:

- `reserve_tokens = ceil(utf8_bytes(JSON of messages and tools) / 3)`
- `reserve = ceil(reserve_tokens * max(input rate, cache write rate) / 1_000_000)`, with the long-prompt rates when `reserve_tokens > over_tokens`
- The reply limit is at most `(remaining - reserve) * 1_000_000 // max(P * 1_000_000, output rate)`. Below 1, the relay answers `402` `lease_exhausted` (vault) or `insufficient_deposit` (channel).

`meta.max_new_tokens` is the resulting limit. Clients add the same reserve when they size a lease.

### The charge

A relay adds the charge only when the provider ended the reply by itself, with a stop event, and reported both input and output tokens. For a reply that failed at the provider or at the relay, the buyer pays for what arrived, and the relay logs its likely loss. A finish reason that says the generation was interrupted, such as DeepSeek's `aborted`, is a failure too. That holds on every relay, also without a final charge: the reply ends with an `error` event (`stream_failed`) instead of a receipt.

**Leaving early doesn't waive it.** A buyer leaves by calling `/stop`, dropping the connection, withholding a voucher that is due, asking for the release of the lease, or asking for the receipt of the running reply (`POST /api/mpp/receipt`). The relay then sends no more text, but it goes on reading from the provider for up to `MPP_STOP_WAIT_SEC` (30 by default, at most 40), because providers report their usage only at the end.

- If the provider ends in that time, the receipt has `stopped: true` and carries the charge like any other. After a dropped connection or a withheld voucher the client finds out from `final_charge_unpaid`, as described under "Unpaid charges".
- The buyer doesn't pay for text that came after they left. The relay takes it out of `output_tokens`: `hidden thinking + floor(visible output * bytes sent / all bytes)`, counting the UTF-8 bytes of the visible text and tool calls, also of what the provider wrote past the reply limit. Thinking counts as visible only from a provider that streams it in full, like DeepSeek. OpenAI, Anthropic, xAI and Google stream a summary at most, so theirs is hidden and counts up to the provider's end. A client can only bound this count, not check it.
- If the provider takes longer, the relay cuts it off. There is no charge, and the buyer pays for what arrived. So leaving with more than that much of the reply still to come does avoid the charge, at the price of that part of the reply.
- To keep room for other buyers, the relay reads on for at most 4 replies per key and 16 in all at a time (half of its Bedrock workers, if that is less). It cuts off any others at once, without a charge. It also sends nothing to the provider for a buyer who left while the request was still waiting for a free connection.
- Until then the reply still occupies its lease or channel. A new request from the same key and `POST /api/mpp/receipt` wait for it, and `POST /api/mpp/lease/release` answers `409` `lease_busy`.
- Clients give up on an answer after 45 seconds, so a new request waits for at most 40 in all. After that it gets `402` `final_charge_unpaid` if a charge is open, or `409` `final_charge_pending` if an earlier reply is still being billed. On that `409` the client asks again later, and keeps its lease and what it saved.

A client that stops a reply therefore keeps the stream open and signs nothing final until the receipt arrives. A client from before this rule declines a charge on a stopped reply, so relays and clients have to be updated together.

**The last piece settles it.** In a reply with `usage_rates`, the relay holds the newest piece back until the next one arrives or the provider finishes. It therefore stores the receipt and the charge before it sends the last piece, and nothing after that changes them: not `/stop`, a missing voucher, a lost connection or a lease release. The whole answer can even be lost, `meta` included. Clients therefore save what they need to check the charge before they send the request, on a channel as well as on a lease, and take the stream id from `meta` or from the refusal that names it. Several requests in a row can go without an answer, and the relay may have run any of them. So a client keeps the numbers of each and pays a bill that fits one. An honest bill always does, which is why one that fits none counts as a failed check. A receipt that names another channel or lease says nothing about these requests: the client signs nothing for it and doesn't blame the relay. A new reply on a lease or channel settles everything asked there before it. So does a final voucher that the relay accepts, since it takes none for a reply that another one has followed. Neither says anything about the relay's other leases, where an earlier reply can still be running. A browser may even send the request twice by itself when its connection drops. The answer to the second copy is then a `final_charge_unpaid` for the first, so that refusal must not discard what was saved. If the relay hasn't seen yet that the first connection broke, it waits up to a second for that, even if both copies had to wait for an earlier reply before. Then it answers `409` (`lease_busy` on a lease), which must not discard anything either: the first copy can still be running and be billed. If the provider goes on for more than 10 seconds past the reply limit (on Bedrock: at all), the relay cuts it off and there is no charge.

- `output_tokens = min(reported output including thinking, meta.max_new_tokens)`
- `cost = ceil((input * input rate + cache_read * cache read rate + cache_write * cache write rate + output_tokens * output rate) / 1_000_000)`
- `units = max(0, ceil((cost - turn_tokens * P) / P))`, but never more than the lease or deposit still covers

Thinking that was already streamed is part of both `cost` and `turn_tokens`, so it is not charged twice.

The receipt keeps `turn_tokens` as the streamed units. `turn_amount_stroops` and every cumulative total, `tokens_streamed` among them, include the charge. It is itemised in `final_charge`, which the relay's `trace_root` covers:

```json
{
  "units": 2963,
  "amount_stroops": 325930,
  "cost_stroops": 330258,
  "streamed_cumulative_tokens": 40,
  "streamed_cumulative_amount_stroops": 4400,
  "usage": { "input_tokens": 11, "cache_read_tokens": 14, "cache_write_tokens": 0, "output_tokens": 3000, "hidden_thinking_tokens": 2960 },
  "usage_rates": { "...": "as agreed" },
  "long_prompt_applied": false
}
```

The three input counts never overlap, and `output_tokens` is the count after the `min` above. `hidden_thinking_tokens` is the part of it that was not streamed, as the provider reports it; it only explains the bill and never changes it. `final_charge` is absent when none applies, and its `units` can be 0. With units but no visible text, `turn_tokens` is 0 and the final voucher is still due.

### What the client checks

The client recomputes the charge from its own numbers and pays it only if all of these hold:

1. It sent `usage_rates` to a relay, and `final_charge.usage_rates` equals them.
2. `input_tokens + cache_read_tokens + cache_write_tokens` is at most the UTF-8 bytes of the messages and tools it sent, as compact JSON, plus 1,024.
3. `output_tokens` is at most the `max_new_tokens` it asked for, and `hidden_thinking_tokens` is at most `output_tokens`.
4. `long_prompt_applied` and `cost_stroops` match its own calculation, `units` is at most its own result, and `amount_stroops == units * P`.
5. The streamed totals match what it counted, the receipt's totals are those plus the charge, and the full total fits the lease or deposit.

The hidden thinking count cannot be verified, only bounded, so clients label it "reported by the provider". Check 2 bounds the input loosely, since a token is usually several bytes.

A relay's `weights_root` is only a hash of its model list. It changes when the operator adds a model and proves nothing, so clients don't compare it from one request to the next. `model_slot` has to match.

If a check fails, or a verified host or a turn without `usage_rates` carries a `final_charge`, the client declines.

### Paying or declining

The charge is offered, not delivered. The relay's delivered total (channel status, `expected_prior_*`, interim vouchers) stays at the streamed total until a final voucher for the full total arrives, and then moves up to it.

For a receipt with a charge, the relay accepts a final voucher bound to its `trace_root` and `response_hash` for either total:

- **Full total:** the reply is paid.
- **Streamed total:** the buyer declined. The voucher settles like any other. The client still shows the reply and stops using that host. On a fresh lease with nothing streamed that total is zero, which no vault voucher can carry, so the client declines by signing nothing. It also signs nothing when it declines a bill for a request that got no answer. Even the piece count is then only the relay's word, and it may be a reply that was declined, and signed for, before.

### Unpaid charges

From the moment a receipt with `units > 0` exists until its full voucher arrives, the client key owes the charge. The relay refuses new replies to that key, on any lease or channel, with `402` `final_charge_unpaid` (`unpaid_amount_stroops`, and `unpaid_stream_id` when the request came with a lease ticket or the signed headers).

- **Parallel chats:** the relay waits up to 10 seconds for a voucher in flight before it refuses. If the connection broke before there was a receipt, it refuses at once until the client has asked for that receipt.
- **Lost voucher:** a request whose `prior_voucher` is the full final voucher of the unpaid reply pays it. The relay applies it before it compares `expected_prior_*` totals.
- **Lost receipt:** `POST /api/mpp/receipt` with `{"stream_id": "..."}` returns the receipt of a finished reply, so a client whose connection dropped can check and pay it. `404` when there is none. A reply with `usage_rates` that is still running ends first, as after `/stop`: asking for its receipt means that the client has lost it, even if the relay hasn't seen the connection break yet. The stream id works as the key to it, as it does for `/stop`, so clients keep it private. The client may have fewer pieces than `turn_tokens`. It accepts the difference if the text and tool calls it has are the beginning of the receipt's, and `turn_tokens` is at most `meta.max_new_tokens` and at most the UTF-8 bytes of the receipt's text and tool calls plus 64. It then checks the charge as usual and can show the full reply.
- **Signed once:** when a client has signed a final voucher for a reply, that total is fixed. If the relay still calls the reply unpaid, the client sends that same voucher again. It never signs another total for it, whatever receipt the relay then serves.
- **Leaving:** a client that closes a channel or exits a vault first tries to pay what it owes. A relay that cannot be reached must not hold up the exit. It leaves out replies that another open tab or process still has, because asking for the receipt of a running reply ends it.
- **Late payment:** the relay accepts the full voucher at any time, even when the lease or channel can no longer be claimed on-chain. The key works again, and the relay has lost that charge.
- **Limits:** debts are kept in memory, so a restart forgets them. Replies running at the same time on several leases can each end unpaid before the first refusal.
