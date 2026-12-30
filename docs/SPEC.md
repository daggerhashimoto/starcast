# Starcast v2 protocol specification

This document specifies the Starcast v2 wire formats, cryptographic bindings, end-to-end encryption (`STARCAST_E2EE_V1`), HTTP/streaming exchanges, and exact integer metering.

- On-chain contract state machines, storage, and entrypoints: [CONTRACTS.md](CONTRACTS.md)
- System topology, NAT tunnel framing, probing, and recovery: [ARCHITECTURE.md](ARCHITECTURE.md)
- Free-tier relay protocol (not end-to-end encrypted): [RELAY.md](RELAY.md)
- Starcast v1 (model-weight fraud proofs and shared vault): git tag `v1-final`

Shared test vectors in [v2_wire_vectors.json](../packages/starcast-protocol/testdata/v2_wire_vectors.json) are checked against five independent implementations: `crates/starcast-wire`, `packages/starcast-protocol/src/wire.ts`, `packages/starcast-web/src/lib/wire.ts`, `cli/src/v2_wire.ts`, and `packages/starcast-desktop/src-tauri/src/keys/rules.rs`.

---

## 1. Domain separation and canonical encodings

### Ed25519 signature domain tags

Every signature in Starcast v2 begins with an exact 16-byte ASCII domain tag so signatures from one message class cannot verify as another:

| Tag | Signer | Signed payload | Purpose |
| :--- | :--- | :--- | :--- |
| `STARCAST_V2_RSV1` | Buyer | 208-byte binary preimage | `ReserveAuth` (open channel) |
| `STARCAST_V2_TOP1` | Buyer | 164-byte binary preimage | `TopUpAuth` (raise channel lock) |
| `STARCAST_V2_SPD1` | Buyer | 200-byte binary preimage | `SpendingAuth` (cumulative voucher) |
| `STARCAST_V2_MAN1` | Seller | `tag \|\| SHA-256(canonicalJson(manifest without "sig"))` | `SignedOfferingManifest` |
| `STARCAST_V2_REQ1` | Buyer | `tag \|\| SHA-256(canonicalJson(auth without "sig"))` | `SignedRequestAuth` (`infer` / `close`) |
| `STARCAST_V2_RCP1` | Seller | `tag \|\| SHA-256(canonicalJson(receipt without "sig"))` | `SignedReceipt` |
| `STARCAST_V2_TUN1` | Seller | `tag \|\| SHA-256(canonicalJson(hello without "sig"))` | Tunnel `HelloFrame` |

### Canonical JSON

All signed or hashed JSON objects use a strict integer subset matching RFC 8785 (JCS):

- UTF-8 with no insignificant whitespace.
- Object keys sorted lexicographically by UTF-16 code unit; keys with `undefined` values omitted.
- Numbers must be safe integers (`Number.isSafeInteger`); floating-point fractions are rejected. `u64` and `i128` amounts travel as base-10 decimal strings.

### Address hashing and channel ID derivation

Both Stellar accounts (`G...`, 44-byte XDR) and contracts (`C...`, 40-byte XDR) are hashed identically via Soroban `ScVal` XDR:

```text
addr_xdr_hash(addr) = SHA-256(ScVal::Address(addr).to_xdr())
```

Contract addresses must match the exact 40-byte XDR layout `00000012 00000001 || contract_hash (32B)`.

A channel ID commits to the buyer's Ed25519 key, the seller address, and a 16-byte random salt so no third party can front-run or squat on an ID:

```text
channel_id = SHA-256(buyer_ed25519_pk (32B) || addr_xdr_hash(seller) (32B) || channel_salt (16B))
```

---

## 2. Ledger preimages (buyer-signed)

All three on-chain messages are fixed-width, big-endian byte arrays signed directly with Ed25519. Each starts with the same 80-byte `WireDomain` header binding the signature to one message type, one Stellar network, and one `starcast-channels` deployment:

```text
[0..16]   tag (16B ASCII)
[16..48]  network_id = SHA-256(network_passphrase) (32B)
[48..80]  channels_contract_id_32 (raw 32B contract hash)
```

### `ReserveAuth` (`STARCAST_V2_RSV1`, 208 bytes)

| Offset | Length | Type | Field |
| ---: | ---: | :--- | :--- |
| 0 | 80 | bytes | `WireDomain` header (`STARCAST_V2_RSV1`) |
| 80 | 32 | bytes | `addr_xdr_hash(buyer)` |
| 112 | 32 | bytes | `addr_xdr_hash(seller)` |
| 144 | 32 | bytes | `channel_id` |
| 176 | 16 | `i128` BE | `max_amount_stroops` |
| 192 | 4 | `u32` BE | `deadline_ledger` (inclusive) |
| 196 | 4 | `u32` BE | `session_ttl_ledgers` |
| 200 | 8 | `u64` BE | `reserve_nonce` |

`channel_salt` (16 bytes) is sent alongside `ReserveAuth` in JSON and passed to `open_channel`; the contract recomputes `channel_id` from it.

### `TopUpAuth` (`STARCAST_V2_TOP1`, 164 bytes)

| Offset | Length | Type | Field |
| ---: | ---: | :--- | :--- |
| 0 | 80 | bytes | `WireDomain` header (`STARCAST_V2_TOP1`) |
| 80 | 32 | bytes | `channel_id` |
| 112 | 16 | `i128` BE | `new_reserved_stroops` (new total, not delta) |
| 128 | 4 | `u32` BE | `deadline_ledger` (inclusive) |
| 132 | 32 | bytes | `addr_xdr_hash(seller)` |

### `SpendingAuth` (`STARCAST_V2_SPD1`, 200 bytes)

| Offset | Length | Type | Field |
| ---: | ---: | :--- | :--- |
| 0 | 80 | bytes | `WireDomain` header (`STARCAST_V2_SPD1`) |
| 80 | 32 | bytes | `channel_id` |
| 112 | 8 | `u64` BE | `seq` (starts at 1, strictly monotonic) |
| 120 | 16 | `i128` BE | `cumulative_amount_stroops` (total spent since channel open) |
| 136 | 32 | bytes | `usage_hash = SHA-256(canonicalJson(usage))` |
| 168 | 32 | bytes | `receipt_hash = SHA-256(canonicalJson(receipt without "sig"))` |

Because `cumulative_amount_stroops` is cumulative across the channel, each voucher supersedes all previous ones and the seller only submits the latest voucher on-chain.

### JSON wire form

When carried in HTTP headers or JSON bodies, each ledger auth object includes `network_id` (64-char hex) and `channels_contract_id` (`C...`), encodes `u64` and `i128` fields as decimal strings, and includes `sig` (128-char hex). Receivers validate `network_id` and `channels_contract_id` against their own trusted `WireDomain` and reject mismatches with `403 wrong_domain`.

---

## 3. Signed offering manifests

Sellers publish `SignedOfferingManifest` (`manifest_version: 2`) to `POST /v1/manifests`:

- `seller_address` (`G...`) must match `seller_ed25519_pk` (64-char hex), proving the signer receives payouts.
- `settlement_chains`: subset of `["stellar-mainnet", "stellar-testnet"]`.
- `endpoint_mode`: `"tunnel"` (requires `tunnel_id == "node_" + seller_ed25519_pk.slice(0, 16)`) or `"direct"` (requires public `https://` `endpoint_url`).
- `encryption_x25519_pk` (optional, 64-char non-zero hex): seller's ephemeral process X25519 public key. Omitted (never `null`) if the seller does not support E2EE.
- `offerings` (1 to 64 entries, unique `service_id`): `service_id`, `aliases` (up to 16), `protocols` (`openai-chat`, `openai-responses`, `anthropic-messages`), `modality: "text"`, `verification_tier` (`community` or `tee_e2ee` with required `https://` `tee_attestation_url`), `context_length`, `max_output_tokens`, `pricing_nusd`, optional `supports_tools`, `supports_reasoning`, and `hardware_hint` (`gpu`, `vram_gb`, `quantization`).
- `issued_at_unix` (at most 60 seconds in the future) and `ttl_sec` (`30..=900` seconds).
- Forward compatibility: unknown fields present in the raw object stay inside the hashed bytes for `sig` verification so older buyers can verify manifests from newer sellers, then are stripped from parsed output.

---

## 4. End-to-end encryption (`STARCAST_E2EE_V1`)

Encrypts `infer` requests, streaming replies, and error details between buyer and seller so directories and proxies observe only ciphertext, timing, and padded sizes.

### Key exchange and derivation

1. The buyer generates a fresh ephemeral X25519 key pair for every request (including retries) and computes `sharedSecret = X25519(buyer_sk, seller_x25519_pk)`. Small-order / all-zero outputs are rejected (`E2eeError`).
2. Salt binds both X25519 public keys:

```text
salt = SHA-256(buyer_x25519_pk (32B) || seller_x25519_pk (32B))
```

3. HKDF-SHA256 derives four 32-byte keys bound to `channel_id` and `request_id`:

```text
okm     = HKDF-SHA256(ikm=sharedSecret, salt=salt, info="STARCAST_E2EE_V1|" + channelIdHex + "|" + requestId, len=64)
reqKey  = okm[0..32]
resKey  = okm[32..64]
hashKey = HKDF-SHA256(ikm=sharedSecret, salt=salt, info="STARCAST_E2EE_V1|hash|" + channelIdHex + "|" + requestId, len=32)
errKey  = HKDF-SHA256(ikm=sharedSecret, salt=salt, info="STARCAST_E2EE_V1|err|"  + channelIdHex + "|" + requestId, len=32)
```

### Ciphertext, nonces, AAD, and padding

All encryption uses AES-256-GCM with 12-byte nonces and 16-byte authentication tags (`ct = base64(ciphertext || tag)` with strict canonical base64 decoding and fatal UTF-8 validation on decrypt).

| Message | Key | Nonce (12 bytes) | AAD (UTF-8) | Wire wrapper | Padding |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Request body | `reqKey` | `0` (12 zero bytes) | `STARCAST_E2EE_V1:req:<chan>:<reqId>:<sellerPk>` | `{"v":1,"ct":"..."}` | None (max plaintext `12,582,884` bytes to fit 16 MiB wire body) |
| Reply stream event `n` | `resKey` | `0x00000000 \|\| u64_be(n)` (`n = 0, 1, ...`) | `STARCAST_E2EE_V1:res:<chan>:<reqId>:<sellerPk>:<n>` | `{"type":"e2ee","seq":n,"ct":"..."}` | Trailing JSON spaces to a multiple of `64` bytes |
| Refusal `error.e2ee` | `errKey` | 12 random bytes (`nonce` in base64) | `STARCAST_E2EE_V1:err:<chan>:<reqId>:<sellerPk>:<code>` | `{"v":1,"nonce":"...","ct":"..."}` | Trailing JSON spaces to a multiple of `2,048` bytes |

### Header binding and key rotation

- The buyer sends `x-starcast-e2ee: base64url({"v":1,"buyer_x25519_pk":"...","seller_x25519_pk":"..."})` and includes `e2ee_hash = SHA-256(x-starcast-e2ee)` inside `SignedRequestAuth`. An intermediary cannot strip, swap, or inject an encryption header without invalidating the buyer's signature.
- Every encrypted reply must carry `x-starcast-e2ee: 1`, and every event in the stream must be `{"type":"e2ee",...}` with contiguous `seq = 0, 1, 2, ...`. Any plaintext event or missing/reordered `seq` fails immediately with no fallback.
- For encrypted turns, `pricing_hash` in `RequestAuth` and `response_hash` in `ResponseReceipt` switch from plain SHA-256 to HMAC-SHA256 keyed with `hashKey`, preventing observers from dictionary-guessing model prices or short answers from public headers and vouchers.
- If a seller restarts and generates a new X25519 key, requests using the old `seller_x25519_pk` fail with `409 encryption_key_rotated`. Because that refusal is unauthenticated (the seller cannot derive `errKey` without the old private key), the buyer refreshes the manifest, verifies the newer signed key, and retries with a new `request_id`.

### What `STARCAST_E2EE_V1` does not hide

- The seller decrypts and reads every prompt (and a hosted seller forwards it to its upstream API).
- Wallet addresses, channel IDs, and settlement amounts are public on Stellar; intermediaries see traffic timing and padded sizes.
- The seller's X25519 key lives for the lifetime of its process (no forward secrecy against compromise of a live seller process key).

---

## 5. Inference, receipt, and payment exchanges

Three operations (`infer`, `voucher`, `close`) share identical headers and JSON bodies whether sent directly to a seller (`POST /v1/<op>`) or proxied through a directory (`POST /v1/route/<seller_pk>/<op>`). Maximum HTTP body size is 16 MiB (`16,777,216` bytes).

### Payment headers

All custom headers carry unpadded `base64url(JSON)` (at most 4,096 characters):

| Header | Required on | Contents |
| :--- | :--- | :--- |
| `x-starcast-auth` | `infer`, `close` | `SignedRequestAuth`: `{ op, channel_id, request_id, request_hash, pricing_hash?, e2ee_hash?, issued_at_unix, sig }`. Age must be within 120 seconds (`MAX_REQUEST_AGE_SEC`). `request_hash` is `SHA-256(exact wire body bytes)`. |
| `x-starcast-reserve` | First `infer` on a channel | `ReserveAuthJson` |
| `x-starcast-topup` | Optional on `infer` | `TopUpAuthJson` |
| `x-starcast-e2ee` | Encrypted `infer`, `close` | `E2eeHeader` (`v`, `buyer_x25519_pk`, `seller_x25519_pk`) |
| `x-starcast-voucher` | Optional header or body on `voucher` | `SpendingAuthJson` |

### Canonical inference request and stream events

`CanonicalInferRequest` fields:

- Required: `request_id` (`[A-Za-z0-9_-]{8,64}`, unique per channel), `service_id`, `messages` (roles `system | user | assistant | tool`; content blocks `text`, base64 `image` only, `reasoning`, `tool_call`, `tool_result`, with optional `cache_breakpoint: true`), `max_output_tokens` (`1..=10_000_000`).
- Optional: `tools`, `tool_choice` (`auto | none | required | { name }`), `parallel_tool_calls`, `response_format` (`text | json_object | json_schema`), `reasoning_effort` (`low | medium | high | max`), `temperature` (`0..=2`), `top_p` (`0..=1`), `seed`, `stop` (up to 16).

The seller streams SSE (`text/event-stream`) or NDJSON events:

- `{"type":"delta", ...}` with exactly one of `text`, `reasoning`, `reasoning_signature`, or `tool_call` (`{ index, id?, name?, arguments? }`).
- `{"type":"usage", input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens}` (monotonic cumulative counts for the turn).
- `{"type":"done", "finish_reason": "stop|length|tool_calls|content_filter|cancelled|error", "enclave_sig"?: "..."}`
- `{"type":"receipt", "receipt": SignedReceipt}`
- `{"type":"error", "error": { code, message, retryable }}` (replaces `done`/`receipt` on mid-stream failure; no bill is issued).

### Response hashing

Both buyer and seller feed every `delta` event in arrival order into `ResponseHasher`:

```text
stream_bytes = concat(canonicalJson(delta_event) + "\n" for each delta)
response_hash = HMAC-SHA256(hashKey, stream_bytes)   // if encrypted
              | SHA-256(stream_bytes)                // if plaintext
```

### Signed receipts and buyer verification

A `SignedReceipt` (`receipt_version: 1`) carries `request_id`, `channel_id`, `seller_ed25519_pk`, `service_id`, `seq`, `usage`, `pricing_nusd`, `turn_nusd`, `cumulative_nusd`, `cumulative_amount_stroops`, `request_hash`, `response_hash`, `finish_reason`, `issued_at_unix`, and `sig`.

Before signing a `SpendingAuth` voucher, the buyer checks every condition below and throws `ReceiptError` (signing nothing) if any check fails:

1. `seller_ed25519_pk` matches the seller and `STARCAST_V2_RCP1` signature verifies.
2. `channel_id` and `service_id` match the active turn.
3. `request_hash` matches the exact wire body sent for `request_id`.
4. `response_hash` matches the buyer's `ResponseHasher` digest (for complete replies).
5. `canonicalJson(pricing_nusd)` matches the signed manifest pricing agreed to before sending.
6. `turn_nusd == turnNanodollars(usage, pricing_nusd)`.
7. `output_tokens + reasoning_tokens <= request.max_output_tokens`.
8. `input_tokens + cache_read_tokens + cache_write_tokens <= utf8_bytes(plaintext_request) + 4,096`.
9. Once all earlier sequence numbers have arrived, `cumulative_nusd` equals the buyer's running total plus `turn_nusd`, `cumulative_amount_stroops == ceil(cumulative_nusd / 100)`, and `cumulative_amount_stroops <= reserved_stroops`.

### Voucher and close acknowledgments

- `POST /voucher` accepts `{ voucher?: SpendingAuthJson, topup?: TopUpAuthJson }` and returns `VoucherAck`: `{ type: "voucher_ack", channel_id, accepted_seq, accepted_amount_stroops, reserved_stroops, unpaid_receipts, top_up_suggested }`. `top_up_suggested` turns `true` once `accepted_amount_stroops * 100 >= reserved_stroops * 80`.
- `POST /close` carries `{"channel_id":"..."}` signed with `x-starcast-auth` (`op: "close"`) and returns `CloseAck`: `{ type: "close_ack", channel_id, status: "settled" | "cancelled", spent_stroops, tx_hash }`.

### Seller error codes

All failures return `{"error": {"code", "message", "retryable", ...}}`. Once the seller derives `e2ee` keys, `message` becomes a generic code-only string and all specific details move into `error.e2ee` (padded to 2,048 bytes).

| HTTP | Codes |
| ---: | :--- |
| 400 | `invalid_request` |
| 401 | `invalid_auth` |
| 402 | `reserve_required`, `reserve_rejected`, `voucher_required`, `voucher_rejected`, `top_up_required`, `top_up_rejected` |
| 403 | `wrong_domain` |
| 404 | `unknown_service`, `unknown_channel` |
| 409 | `price_changed`, `duplicate_request`, `encryption_key_rotated` (retryable), `channel_closed`, `turns_in_flight` |
| 429 | `overloaded`, `too_many_channels`, `too_many_cancellations` (all retryable, with `retry-after`) |
| 500 | `internal_error` (retryable) |
| 503 | `settlement_unavailable` (retryable) |

---

## 6. Exact integer metering

All prices are non-negative integers in nanodollars per token (`1 nUSD/token = $0.001 / 1M tokens`, max `1,000,000,000 nUSD/token = $1/token`). `100 nUSD = 1 stroop` (`0.0000001 USDC`).

### Usage accounting

Each token is counted once across five non-overlapping fields (max `1,000,000,000` per turn):

- Input side: `input_tokens` (uncached fresh input), `cache_read_tokens`, `cache_write_tokens`.
- Output side: `output_tokens` (visible text and tool calls), `reasoning_tokens` (billed at the `output` rate).

### Turn cost and channel rounding

```text
total_input = input_tokens + cache_read_tokens + cache_write_tokens
rates = pricing.long_context
        if pricing.long_context_threshold > 0 and total_input > pricing.long_context_threshold
        else pricing

turn_nusd = input_tokens       * rates.input
          + cache_read_tokens  * rates.cache_read
          + cache_write_tokens * rates.cache_write
          + (output_tokens + reasoning_tokens) * rates.output

cumulative_nusd   += turn_nusd
cumulative_stroops = ceil(cumulative_nusd / 100) = (cumulative_nusd + 99) / 100
```

Rounding applies only to the channel's cumulative total, never per turn, so integer rounding costs at most 99 nanodollars (under 1 stroop) over the entire channel.

### Reserve holds and seller waivers

- **Pre-turn reserve hold (`turnCeilingNanodollars`).** Before starting inference, the seller estimates the turn ceiling using `tokens = ceil(plaintext_body_bytes / 3)` and `max_output_tokens`, taking the larger of pricing those input tokens as fresh `input` or `cache_write`. The seller rejects the turn with `402 top_up_required` if remaining unspent reserve cannot cover all in-flight ceilings.
- **Buyer billable input cap (`maxBillableInputTokens`).** Buyers refuse any receipt whose `total_input > plaintext_body_bytes + 4,096` (4,096 tokens allow for chat templates and tool preambles) or whose `output_tokens + reasoning_tokens > max_output_tokens`.
- **Seller waiver (`limitUsage`).** If an upstream model reports counts exceeding `maxBillableInputTokens`, `max_output_tokens`, or the remaining channel reserve in nanodollars, the seller waives excess tokens before signing the receipt (trimming output/reasoning, then input/cache, then highest-cost remaining buckets until `turn_nusd` fits the reserve).
