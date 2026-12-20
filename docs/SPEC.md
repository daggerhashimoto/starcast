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

1. `init(admin, opml_judge)` binds the channel contract to `opml-judge` v2.
2. `open_channel(client, client_ed25519_pk, provider, token, model_slot, deposit, price_per_token, challenge_window_ledgers, ttl_ledgers) -> u64` checks that `model_slot` exists in `opml-judge`, transfers `deposit` via SAC, and emits `ChannelOpened`.
3. `top_up(channel_id, extra_deposit)` lets the client add XLM or USDC to an open channel mid-conversation without closing it.
4. `verify_voucher_readonly(channel_id, voucher_seq, cumulative_tokens, cumulative_amount, trace_root, response_hash, client_sig)` checks the 120-byte voucher preimage, Ed25519 signature, and channel deposit bounds in read-only simulation at zero gas.
5. `cooperative_close(channel_id, voucher_seq, cumulative_tokens, cumulative_amount, trace_root, response_hash, client_sig)` requires authorization from both client and provider, verifies the voucher, pays `cumulative_amount` to the provider, refunds `deposit - cumulative_amount` to the client, and emits `ChannelSettledHonest`.
6. `initiate_close(channel_id, voucher_seq, cumulative_tokens, cumulative_amount, trace_root, response_hash, client_sig, opml_job_id)` requires provider authorization, verifies the client's Ed25519 signature, checks that `opml_judge::get_job(opml_job_id)` matches `(provider, model_slot, trace_root, response_hash)` and is not slashed, and moves the channel to `ClosingPending`.
7. `settle_channel(channel_id) -> ChannelStatus` is permissionless. It reads `opml_judge::get_job(channel.opml_job_id)`:
   - If `JobStatus::Slashed`, it transitions to `VoidedFraudRefund`, pays 0 to the provider, refunds 100% of `deposit` to the client, and emits `ChannelFraudRefunded`.
   - If `JobStatus::Disputed`, it reverts with `DisputeInProgress` so funds stay frozen during bisection.
   - If `JobStatus::Finalized`, or if `JobStatus::Pending` and `challenge_window_ledgers` have elapsed, it transitions to `SettledHonest`, pays `claimed_amount` to the provider, and refunds `deposit - claimed_amount` to the client.
8. `emergency_refund(channel_id)` refunds 100% of `deposit` to the client if the channel is still `Open` at or after `expiry_ledger`.

## Off-chain 120-byte Ed25519 voucher format

Every voucher signed by `client_ed25519_pk` uses big-endian fixed-width binary concatenation verified on-chain via `env.crypto().ed25519_verify`:

```text
Offset   Length   Field               Encoding
0..16    16 B     domain_tag          ASCII "BTSR_MPP_VOUCH_1" (fixed for Testnet compatibility)
16..24    8 B     channel_id          u64 big-endian
24..32    8 B     voucher_seq         u64 big-endian (strictly monotonic: 1, 2, 3, ...)
32..40    8 B     cumulative_tokens   u64 big-endian (total tokens across all turns in channel)
40..56   16 B     cumulative_amount   i128 big-endian (<= deposit and <= cumulative_tokens * price)
56..88   32 B     trace_root          BN254 Poseidon2 commitment of the verified turn
88..120  32 B     response_hash       SHA-256 of the streamed UTF-8 response
```

Interim mid-stream vouchers use 32 zero bytes for `trace_root` and `response_hash`. After each turn finishes, the client signs a turn-final cumulative voucher binding that turn's `trace_root` and `response_hash`. In a multi-turn chat, `cumulative_tokens` and `voucher_seq` keep increasing across turns, while each turn preserves its own Poseidon2 trace so a buyer can dispute any earlier tampered turn.

## Protocol 25 BN254 Poseidon2 fraud judge (`contracts/opml-judge`)

`opml-judge` v2 uses Stellar Protocol 25's native BN254 `poseidon2_permutation` host function (`t = 3`, `d = 5`, 8 full rounds, 56 partial rounds) and the zero-float pure-integer kernels in `crates/starcast-math`.

### Model Slot #3 (`Qwen/Qwen3-30B-A3B-Instruct-2507`)

- `num_layers`: 48
- `d_model`: 2,048 (`q_proj[:2048]`, Attention Heads 0..15)
- `quant_scheme`: `1` (`QUANT_INT8`, symmetric `[-127, +127]`, `eff_scale_q31` right-shift 31)
- `min_stake`: `100,000,000` stroops (`10.0 XLM`)
- `model_weights_root`: `1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87`

### Merkle leaf preimages and depths

- Weight row leaf (depth 17, 98,304 rows padded with 32-byte zero leaves to `2^17 = 131,072`):
  `p2_leaf(u16_le(layer) || u16_le(row) || u16_le(2048) || u8(1) || i32_le(eff_scale_q31) || weight_row_2048_bytes)`
- Input activation hash:
  `p2_leaf(u16_le(layer) || i32_le(input_max_abs_q10) || input_qx_2048_bytes)`
- Output row leaf (depth 11, `2^11 = 2,048` exact power of two):
  `p2_leaf(u16_le(row) || i32_le(y_q10))`
- Trace layer leaf (depth 6, 48 layers padded with 32-byte zero leaves to `2^6 = 64`):
  `p2_leaf(u16_le(layer) || input_hash_32B || output_rows_root_32B)`

### Interactive bisection and single-row check

1. A challenger calls `open_dispute(challenger, job_id)`. The dispute range starts at `[0..47]`.
2. For 5 rounds (`ceil(log2(48))` max 6), the worker commits `worker_commit_mid(job_id, mid_hash)` and the challenger picks the disagreeing half via `challenger_select_half(job_id, agrees_with_mid)`.
3. Once `lo == hi`, the challenger calls `resolve_single_row_fraud` with the quantized input vector, weight row, and all three Merkle proofs.
4. `opml-judge` verifies all three Poseidon2 proofs and runs `starcast_math::int8_linear_single_row`. If `computed_y_q10 != claimed_y_q10`, the contract marks the job `Slashed` and awards the worker's 10 XLM stake to the challenger.

## HTTP 402 and SSE gateway (`ml/colab_qwen30b_vllm_server.py`)

| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/api/mpp/info` | `GET` | Returns provider address, contract IDs, Slot #3 metadata, `weights_root`, token price, voucher cadence, `max_new_tokens_cap`, `max_model_len`, `supports_tools` (true once the model server has accepted a tool request; always true in mock mode), and `privacy_tier`. |
| `/api/mpp/stream` | `POST` | Without `channel_id` and `client_ed25519_pk_hex`, returns `HTTP 402 Payment Required` with `WWW-Authenticate: MPP method="stellar-channel", model_slot="3", price_per_token_stroops="1000"`. With a funded channel, streams SSE events (`meta`, `token` carrying `token_text` and/or `tool_call_delta`, `voucher_ack`, `receipt` carrying canonical `tool_calls` and `prompt_tokens`). Accepts single `prompt` or structured OpenAI `messages[]`, `tools`, `tool_choice`, `parallel_tool_calls`, `temperature`, `top_p`, and `stop`. Returns HTTP `400` (`context_length_exceeded`) when prompt tokens exceed the model window headroom, also to unpaid requests so no deposit is locked for a prompt that cannot be served. Returns HTTP `400` (`tools_unsupported`) when the model server cannot serve tool calls. |
| `/api/mpp/voucher` | `POST` | Verifies the client's 120-byte Ed25519 cumulative voucher off-chain at zero gas and enforces monotonic `voucher_seq`, `cumulative_tokens`, and deposit bounds. |
| `/api/mpp/channel/topup` | `POST` | Synchronizes an increased channel deposit after an on-chain `top_up` transaction. |
| `/api/mpp/channel/{channel_id}` | `GET` | Returns token accounting and the latest voucher when the request is signed with the channel's client key. Unsigned requests only learn whether the channel exists. |
| `/api/mpp/stream/{stream_id}/stop` | `POST` | Stops upstream token generation cleanly while emitting a partial receipt for delivered tokens. |
| `/api/mpp/dispute-bundle/{stream_id}` | `GET` | Exports the 48-layer Poseidon2 trace and single-row Merkle proofs needed to run on-chain bisection and `resolve_single_row_fraud`. |

### Canonical `response_hash` for tool-call turns (`STARCAST_RESP_V2`)

- **Plain-text turns (`tool_calls` empty):** `response_hash = SHA-256(utf8(strip(concat(token_text))))`, unchanged from v1.
- **Tool-call turns (`tool_calls` non-empty):** `response_hash = SHA-256(0xff || "STARCAST_RESP_V2" || 0x00 || u32_be(len(text)) || utf8(text) || u32_be(len(tool_calls)) || for each call: u32_be(len(id)) || utf8(id) || u32_be(len(type)) || utf8(type) || u32_be(len(name)) || utf8(name) || u32_be(len(arguments)) || utf8(arguments))`, where `text` is stripped like v1 and tool-call fields are exact raw UTF-8 strings. The non-UTF-8 `0xff` prefix prevents any valid UTF-8 plain-text response from colliding with a tool-call commitment.
