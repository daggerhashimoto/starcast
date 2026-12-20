# Starcast protocol specification

This document specifies the Soroban contracts, the 120-byte off-chain voucher format, the HTTP 402 and SSE wire protocol, and the Protocol 25 BN254 Poseidon2 fraud-proof layout.

## Target network and SDK versions

- Network: Stellar Protocol 30 ("Bell") and Protocol 25 ("X-Ray", `CAP-0075` BN254 Poseidon2)
- Tooling: `stellar-cli 30.0.1`, `soroban-sdk 30.0.0`, `@stellar/stellar-sdk 17.4.0`, Node 22.12 or later
- Deployed Testnet contracts:
  - `mpp-stream-channel`: `CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH`
  - `opml-judge` v2: `CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2`
  - Native XLM SAC: `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`

## Payment channel contract (`contracts/mpp-stream-channel`)

### Channel states

```rust
#[repr(u32)]
pub enum ChannelStatus {
    Open = 0,               // Active channel; buyer streams tokens and signs off-chain vouchers
    ClosingPending = 1,     // Provider submitted final voucher and bound opml_job_id
    SettledHonest = 2,      // Cooperative close or challenge window passed; provider paid
    VoidedFraudRefund = 3,  // opml-judge proved fraud; 0 paid to provider, 100% refunded to client
    ExpiredRefunded = 4,    // Channel passed expiry_ledger while Open; 100% refunded to client
}
```

### Channel record

Each channel stores `channel_id`, `client`, `client_ed25519_pk: BytesN<32>`, `provider`, `token`, `model_slot`, `deposit`, `price_per_token`, `challenge_window_ledgers`, `expiry_ledger`, `opened_at_ms`, `status`, `claimed_tokens`, `claimed_amount`, `voucher_seq`, `opml_job_id`, `close_initiated_ledger`, and `closed_at_ms`.

Timestamps store `env.ledger().timestamp() * 1000` to match `soroban-sdk 30.0.0`. Off-chain SSE frames meter millisecond latency and tokens per second directly.

### Entrypoints

1. `__constructor(admin, opml_judge)` atomically binds the channel contract to `opml-judge` at deployment time (eliminating post-deploy `init()` front-running).
2. `open_channel(client, client_ed25519_pk, provider, token, model_slot, deposit, price_per_token, challenge_window_ledgers, ttl_ledgers) -> u64` rejects `client == provider`, checks that `model_slot` exists in `opml-judge`, transfers `deposit` via SAC with exact balance-delta verification (blocking fee-on-transfer insolvency), extends persistent TTL to cover `ttl_ledgers` (clamped to network `max_ttl`), and emits `ChannelOpened`.
3. `top_up(channel_id, extra_deposit)` lets the client add XLM or USDC to an open, non-expired (`sequence < expiry_ledger`) channel mid-conversation without closing it, verifying exact SAC balance delta.
4. `verify_voucher_readonly(channel_id, voucher_seq, cumulative_tokens, cumulative_amount, trace_root, response_hash, client_sig)` checks the 120-byte voucher preimage, channel status/deposit bounds, and Ed25519 signature in read-only simulation at zero gas. Returns `Ok(false)` on non-`Open` status or bounds failure; note that an invalid Ed25519 signature aborts/traps the Soroban host (`env.crypto().ed25519_verify`) rather than returning `Ok(false)`.
5. `cooperative_close(channel_id, voucher_seq, cumulative_tokens, cumulative_amount, trace_root, response_hash, client_sig)` requires authorization from both client and provider, verifies the voucher, pays `cumulative_amount` to the provider, refunds `deposit - cumulative_amount` to the client, and emits `ChannelSettledHonest`.
6. `initiate_close(channel_id, voucher_seq, cumulative_tokens, cumulative_amount, trace_root, response_hash, client_sig, opml_job_id)` requires provider authorization while `sequence < expiry_ledger`, rejects all-zero `trace_root` / `response_hash` (preventing unilateral close on interim mid-stream vouchers), verifies the client's Ed25519 signature, enforces 1:1 `opml_job_id -> channel_id` binding (`UsedJob`), checks that `opml_judge::get_job(opml_job_id)` matches `(provider, model_slot, trace_root, response_hash)` and is neither `Slashed` nor already `Finalized` (and `is_trace_slashed == false`), and moves the channel to `ClosingPending`.
7. `settle_channel(channel_id) -> StreamChannel` is permissionless. It reads `opml_judge::get_job(channel.opml_job_id)` and `is_trace_slashed`:
   - If `JobStatus::Slashed` (or `is_trace_slashed == true`), it transitions to `VoidedFraudRefund`, pays 0 to the provider, refunds 100% of `deposit` to the client, and emits `ChannelFraudRefunded`.
   - If `JobStatus::Disputed`, it reverts with `DisputeInProgress` so funds stay frozen during bisection.
   - If `JobStatus::Pending` or `JobStatus::Finalized`, it **always** enforces `sequence >= close_initiated_ledger + challenge_window_ledgers` (never skipping the channel's challenge window on `JobStatus::Finalized`), then transitions to `SettledHonest`, pays `claimed_amount` to the provider, and refunds `deposit - claimed_amount` to the client.
8. `emergency_refund(channel_id)` is permissionless and refunds 100% of `deposit` to the client if the channel is still `Open` at or after `expiry_ledger` (`ExpiredRefunded`), or if a `ClosingPending` channel is stuck past both `expiry_ledger` and `close_initiated_ledger + challenge_window_ledgers` due to a missing/archived judge record, slashed job, or stalled worker past `dispute.turn_deadline_ledger` (`VoidedFraudRefund` / `ExpiredRefunded`). Honest settleable `ClosingPending` channels must use `settle_channel`.

## Off-chain 120-byte Ed25519 voucher format

Every voucher signed by `client_ed25519_pk` uses big-endian fixed-width binary concatenation verified on-chain via `env.crypto().ed25519_verify`:

```text
Offset   Length   Field               Encoding
0..16    16 B     domain_tag          ASCII "BTSR_MPP_VOUCH_1" (fixed for Testnet wire compatibility)
16..24    8 B     channel_id          u64 big-endian
24..32    8 B     voucher_seq         u64 big-endian (strictly monotonic: 1, 2, 3, ...)
32..40    8 B     cumulative_tokens   u64 big-endian (total tokens across all turns in channel)
40..56   16 B     cumulative_amount   i128 big-endian (<= deposit and <= cumulative_tokens * price)
56..88   32 B     trace_root          BN254 Poseidon2 commitment of the verified turn
88..120  32 B     response_hash       SHA-256 of the streamed UTF-8 response
```

Interim mid-stream vouchers use 32 zero bytes for `trace_root` and `response_hash` (accepted only for off-chain streaming liveness; rejected by on-chain `initiate_close`). After each turn finishes, the client signs a turn-final cumulative voucher binding that turn's non-zero `trace_root` and `response_hash`.

- **Multi-turn scope note:** In v1, `StreamChannel` binds one `opml_job_id` corresponding to the latest settled turn's `(trace_root, response_hash)`. Buyers should verify each turn's Poseidon2 trace (or dispute any tampered turn before signing a subsequent turn's cumulative voucher) until a v2 cumulative turn-commitment accumulator is deployed.
- **Planned v2 domain separation (Mainnet):** To isolate signatures across Stellar networks (`Testnet` vs `Mainnet`), contract deployments, and providers when users reuse Ed25519 keys, v2 vouchers will replace the static 16-byte tag with a 32-byte domain hash `SHA-256("STARCAST_MPP_VOUCH_2" || env.ledger().network_id() || env.current_contract_address() || provider || token)`. v1 retains `BTSR_MPP_VOUCH_1` (120 bytes) for deployed Testnet wire compatibility.

## Protocol 25 BN254 Poseidon2 fraud judge (`contracts/opml-judge`)

`opml-judge` uses Stellar Protocol 25's native BN254 `poseidon2_permutation` host function (`t = 3`, `d = 5`, 8 full rounds, 56 partial rounds) and the zero-float pure-integer kernels in `crates/starcast-math` (checked `i128 -> i32` conversion with zero silent truncation, canonical zero padding checks, `#![forbid(unsafe_code)]` on WASM).

- **Atomic constructor & real SAC staking:** `__constructor(admin, stake_token, challenge_window_ledgers, round_timeout_ledgers, challenger_bond)` configures the immutable SAC bond token, minimum `finalize_honest` challenge window, per-turn bisection timeout, and anti-griefing challenger bond. `submit_inference` escrows real `stake` tokens from `worker` (`worker.require_auth()`), `open_dispute` escrows `challenger_bond` from `challenger` (`challenger.require_auth()`, rejecting `challenger == worker`), `finalize_honest` enforces `sequence >= job.created_ledger + challenge_window_ledgers` before returning `worker`'s stake, and slashing transfers `job.stake + challenger_bond` directly to `challenger`.
- **Immutable model slots & slashed-trace deduplication:** `register_model` (`admin.require_auth()`) rejects overwriting an existing `model_slot` so in-flight jobs and channels cannot be retroactively invalidated. Slashed `(model_slot, trace_root)` pairs are recorded in `SlashedTrace` and rejected on re-submission (`is_trace_slashed`).

### Model Slot #3 (`Qwen/Qwen3-30B-A3B-Instruct-2507`)

- `num_layers`: 48
- `d_model`: 2,048 (`q_proj[:2048]`, Attention Heads 0..15)
- `quant_scheme`: `1` (`QUANT_INT8`, symmetric `[-127, +127]`, `eff_scale_q31` right-shift 31)
- `min_stake`: `100,000,000` stroops (`10.0 XLM`)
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
   - If `computed_y_q10 == claimed_y_q10`, the contract forfeits `challenger_bond` to the worker and returns the job to `Pending` (never early-finalizing, preventing Sybil self-dispute exoneration).
5. If either party misses `turn_deadline_ledger`, anyone may call permissionless `claim_timeout(job_id)`: worker default slashes `job.stake` and pays `job.stake + challenger_bond` to the challenger; challenger default forfeits `challenger_bond` to the worker and returns the job to `Pending`.

> **Verifier scope note:** Single-row verification proves exact integer matmul correctness `W_L[row] · x_L == y_L[row]` for the committed per-layer inputs and outputs; full end-to-end prompt-to-response and cross-layer attention/MLP continuity remain off-chain / future-work extensions beyond Soroban's single-tx WASM budget.

## HTTP 402 and SSE gateway (`ml/colab_qwen30b_vllm_server.py`)

| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/api/mpp/info` | `GET` | Returns provider address, contract IDs, Slot #3 metadata, `weights_root`, token price, voucher cadence, `max_new_tokens_cap`, `max_model_len`, `supports_tools` (true once the model server has accepted a tool request; always true in mock mode), and `privacy_tier`. |
| `/api/mpp/stream` | `POST` | Without `channel_id` and `client_ed25519_pk_hex`, returns `HTTP 402 Payment Required` with `WWW-Authenticate: MPP method="stellar-channel", model_slot="3", price_per_token_stroops="1000"`. With a funded channel, streams SSE events (`meta`, `token` carrying `token_text` and/or `tool_call_delta`, `voucher_ack`, `receipt` carrying canonical `tool_calls` and `prompt_tokens`). Accepts single `prompt` or structured OpenAI `messages[]`, `tools`, `tool_choice`, `parallel_tool_calls`, `temperature`, `top_p`, and `stop`. Returns HTTP `400` (`context_length_exceeded`) when prompt tokens exceed the model window headroom, also to unpaid requests so no deposit is locked for a prompt that cannot be served. Returns HTTP `400` (`tools_unsupported`) when the model server cannot serve tool calls. |
| `/api/mpp/voucher` | `POST` | Verifies the client's 120-byte Ed25519 cumulative voucher off-chain at zero gas and enforces monotonic `voucher_seq`, `cumulative_tokens`, exact price math, and deposit bounds. |
| `/api/mpp/channel/topup` | `POST` | Synchronizes an increased channel deposit after an on-chain `top_up` transaction. |
| `/api/mpp/channel/{channel_id}` | `GET` | Returns token accounting and the latest voucher when the request is signed with the channel's client key. Unsigned requests only learn whether the channel exists. |
| `/api/mpp/stream/{stream_id}/stop` | `POST` | Stops upstream token generation cleanly while emitting a partial receipt for delivered tokens. |
| `/api/mpp/dispute-bundle` (preferred) / `/api/mpp/dispute-bundle/{stream_id}` (legacy) | `POST` / `GET` | Exports the 48-layer Poseidon2 trace and single-row Merkle proofs needed to run on-chain bisection and `resolve_single_row_fraud`. Prefer `POST` with JSON `{"stream_id": "..."}` so `stream_id` is not logged in proxy/tunnel URLs. |

### Canonical `response_hash` for tool-call turns (`STARCAST_RESP_V2`)

- **Plain-text turns (`tool_calls` empty):** `response_hash = SHA-256(utf8(strip(concat(token_text))))`, unchanged from v1.
- **Tool-call turns (`tool_calls` non-empty):** `response_hash = SHA-256(0xff || "STARCAST_RESP_V2" || 0x00 || u32_be(len(text)) || utf8(text) || u32_be(len(tool_calls)) || for each call: u32_be(len(id)) || utf8(id) || u32_be(len(type)) || utf8(type) || u32_be(len(name)) || utf8(name) || u32_be(len(arguments)) || utf8(arguments))`, where `text` is stripped like v1 and tool-call fields are exact raw UTF-8 strings. The non-UTF-8 `0xff` prefix prevents any valid UTF-8 plain-text response from colliding with a tool-call commitment.
