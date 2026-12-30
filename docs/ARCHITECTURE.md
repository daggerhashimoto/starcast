# Starcast system architecture

This document covers how the Starcast v2 components connect, how NAT-traversal tunnels and secret-shopper probes operate, and how buyers and sellers handle concurrency, disconnects, lost vouchers, and shutdown.

- Smart contract internals: [CONTRACTS.md](CONTRACTS.md)
- Wire bytes, cryptography, and metering: [SPEC.md](SPEC.md)
- Free relay protocol: [RELAY.md](RELAY.md)
- VPS deployment and shims: [infra/README.md](../infra/README.md)

---

## 1. System topology

```mermaid
flowchart TD
    subgraph Clients["Buyer clients"]
        Web["Web app (app.0ai.run)"]
        Desktop["Desktop app (Tauri 2)"]
        CLI["CLI proxy (127.0.0.1:8377)"]
    end

    Relay["Free relay (not E2EE)"]
    Dir["Directory: registry, tunnel broker, prober"]

    subgraph Sellers["Seller nodes"]
        Node["starcast-node (NAT tunnel or HTTPS)"]
        Backend["vLLM, Ollama, LM Studio, SGLang, or API"]
    end

    subgraph Stellar["Stellar Soroban"]
        Deposits["starcast-deposits (USDC custody)"]
        Channels["starcast-channels (vouchers, deadlines)"]
        Points["Points indexer (points.0ai.run)"]
    end

    Web -.->|"opt-in free chat"| Relay
    Clients -->|"offers + E2EE infer/voucher"| Dir
    CLI -.->|"direct HTTPS"| Node
    Node -->|"outbound WSS /v1/tunnel"| Dir
    Node --> Backend

    Clients -->|"deposit, approve, withdraw"| Deposits
    Clients -->|"request_close, refund"| Channels
    Node -->|"open, top_up, close, cancel"| Channels
    Channels -->|"lock, settle, release"| Deposits
    Points -->|"indexes ChannelSettled"| Channels
```

Key trust and isolation boundaries:

- **Custody vs settlement.** Only `starcast-deposits` holds USDC. `starcast-channels` holds no tokens.
- **Directory blindness.** For E2EE sellers, the directory routes encrypted requests and replies without reading prompts, responses, or model IDs, and buyers verify signed manifests locally so the directory cannot alter prices or payout addresses.
- **Desktop isolation.** The desktop webview has `connect-src 'self' ipc: http://ipc.localhost` and makes zero direct network calls; Rust performs all HTTP calls against an explicit host allowlist (which excludes the free relay) and guards every signature in `keys/rules.rs` with keys held in the OS keychain.
- **Free relay separation.** The free relay is reachable only from the web app, never receives messages from encrypted seller threads, and disables web search whenever a file is attached or present in the conversation history.

---

## 2. End-to-end turn sequence

```mermaid
sequenceDiagram
    participant B as Buyer
    participant D as Directory
    participant S as Seller
    participant C as Stellar

    B->>C: deposit(USDC) + approve_module
    S->>D: POST /v1/manifests + WSS /v1/tunnel
    B->>D: GET /v1/offerings
    D-->>B: Signed manifests + telemetry
    B->>B: Verify manifest, derive E2EE keys

    B->>D: POST /v1/route/:seller/infer (auth, reserve, e2ee)
    D->>S: tunnel request frame
    S->>C: open_channel(ReserveAuth, salt, sig)
    C-->>S: ChannelOpened
    S-->>D: SSE encrypted deltas + signed receipt
    D-->>B: SSE stream
    B->>B: Decrypt, hash, check receipt
    B->>D: POST /v1/route/:seller/voucher (SpendingAuth)
    D->>S: tunnel request frame
    S-->>B: VoucherAck

    Note over S,C: Idle timeout, close request, or before expiry
    S->>C: close_channel(latest SpendingAuth, sig)
    C-->>S: Payout minus fee, unspent reserve to buyer
```

---

## 3. Directory and NAT tunnel

### HTTP and WebSocket surface (`packages/starcast-directory`)

| Endpoint | Purpose |
| :--- | :--- |
| `POST /v1/manifests` | Accepts signed seller manifests (max 64 KiB). |
| `GET /v1/offerings` | Lists verified offerings with filtering (`chain`, `model`, `tier`, `max_price`, etc.) and sorting. |
| `GET /v1/telemetry/quality` | Publishes probe scores, pass rates, uptime ratios, and failure flags across the rolling probe window. |
| `GET /v1/health` | Liveness and online seller summary. |
| `WSS /v1/tunnel` | Outbound multiplexed tunnel from sellers behind NAT. |
| `POST /v1/route/:sellerId/{infer,voucher,close}` | Forwards buyer requests over the seller's tunnel; forwards only `content-type` (`application/json` or `text/event-stream`), `retry-after`, and `x-starcast-e2ee` response headers. |
| `POST /v1/testnet/faucet` | Optional Testnet USDC faucet (rate-limited by trusted proxy IP header when enabled). |

### Tunnel framing (`packages/starcast-protocol/src/tunnel.ts`)

Sellers without a public port connect outbound to `/v1/tunnel`. Multiple concurrent buyer requests multiplex on one WebSocket by integer stream `id`.

1. Directory sends `{"type":"challenge","nonce":"<32B hex>"}`.
2. Within 10 seconds, seller replies with `HelloFrame`: `{ type: "hello", seller_ed25519_pk, nonce, audience, issued_at_unix, sig }`, signed under `STARCAST_V2_TUN1`. `audience` is the `host[:port]` the node dialed, preventing a hostile directory from relaying a seller's `hello` to another directory.
3. Directory replies with `{"type":"welcome","tunnel_id":"node_<16 hex>","max_streams":...,"ping_interval_ms":...}`.
4. Request flow:
   - Directory -> node: `request` (`id`, `op`, `headers`, `body`) and `cancel` (`id`).
   - Node -> directory: `response_head` (`id`, `status`, `headers`), `response_chunk` (`id`, `data`), `response_end` (`id`), or `response_error` (`id`, `message`).

Safety limits:

- Frame size caps: 40 MiB directory -> node (`MAX_DIRECTORY_FRAME_BYTES`), 9 MiB node -> directory (`MAX_NODE_FRAME_BYTES`). Senders check frame sizes before writing because an oversized frame drops the WebSocket for all streams.
- Custom close codes: `4400` (`PROTOCOL_ERROR`), `4401` (`UNAUTHORIZED`), `4409` (`REPLACED`, when another socket connects for the same seller key). Nodes do not auto-reconnect after `4401` or `4409`.
- Tunnel failures map to HTTP statuses for buyers: `413 body_too_large`, `429 too_many_streams`, `502 tunnel_error`, `503 seller_offline`, `504 seller_timeout`.

---

## 4. Secret-shopper probing and circuit breaker

Because nothing on-chain proves which model produced a reply, the directory runs a `SecretShopper` that acts as an ordinary funded buyer using one or more rotated buyer identities, opening real channels and sending randomized prompts.

### Probe checks

- **Generated and reference prompts.** Uses parameterized deterministic prompts (counting up/down, exact sentence repetition) plus optional per-model temperature-0 reference probes checked for word similarity (default threshold 0.95 on generated prompts).
- **Protocol and billing checks.** Verifies `STARCAST_E2EE_V1` (when advertised), signed receipt math, token plausibility against output text length and template overhead (`UNSEEN_TOKEN_ALLOWANCE = 64`, `TEMPLATE_TOKEN_ALLOWANCE = 1,024`), tool-call formatting (when `supports_tools` is not `false`), TTFT, and tokens/sec.
- **Spend guards.** Enforces `maxReserveStroops` per probe channel (skipping offerings that exceed it), `maxDailyStroopsPerSeller`, and `maxDailyStroopsTotal` (UTC day), persists shopper state to disk before sending any `ReserveAuth`, and periodically reclaims stuck reserves via `request_close` and `finalize_timeout_close` if a seller fails to settle.

### Offering status circuit breaker (`packages/starcast-directory/src/quality.ts`)

Each `(seller, service_id)` track moves through three states (surviving manifest refreshes so a seller cannot clear its history by republishing):

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> listed: 1 passing probe
    listed --> suspended: 3 consecutive failures
    suspended --> listed: 2 consecutive passes
    listed --> pending: no pass for 120 min (stale)
```

Default policy (`DEFAULT_QUALITY_POLICY`):

| Parameter | Default | Role |
| :--- | :--- | :--- |
| `window` | `20` | Rolling probe count used for `quality_score`, `pass_rate`, `uptime_ratio` |
| `failuresToSuspend` / `passesToRecover` | `3` / `2` | Circuit-breaker thresholds |
| `minIntervalMs` / `maxIntervalMs` | `15 min` / `30 min` | Randomized probe cadence for listed offerings |
| `retryMs` / `cooldownMs` | `2 min` / `10 min` | Backoff after a failure vs after suspension |
| `maxBusyMs` / `maxScoreAgeMs` | `120 min` / `120 min` | Busy-overload failure cap and listing staleness expiry |
| `maxSellerRestMs` | `30 min` | Exponential backoff ceiling across all offerings of a timing-out seller |
| `KEY_ROTATION_GRACE_MS` | `5 min` | Grace period after seller restart before `encryption_key_rotated` counts as a failure |

Failure taxonomy reported in `/v1/telemetry/quality`: `unreachable`, `wrong_answer`, `bad_tool_call`, `bad_receipt`, `too_slow`. `fingerprint_failed` is flagged if any probe in the window returned `wrong_answer` or `bad_receipt`.

---

## 5. Concurrency, failure modes, and recovery

### Seller channel defaults (`DEFAULT_SELLER_POLICY`)

| Policy setting | Default | Purpose |
| :--- | :--- | :--- |
| `minReserveStroops` | `100,000` (0.01 USDC) | Minimum channel open reserve |
| `minSessionTtlLedgers` | `720` (~1 hr) | Rejects channels too short to settle safely |
| `expiryMarginLedgers` | `360` (~30 min) | Proactive settlement margin before `expiry_ledger` |
| `idleCloseMs` | `10 min` | Settle idle open channels automatically |
| `maxOpenTurnsPerChannel` | `4` | Concurrent running or unpaid turns on one channel |
| `maxConcurrentTurns` | `32` | Node-wide concurrent turns |
| `maxOpenChannels` | `100` | Fits settlement within the ~180-ledger close timeout at ~1 tx/ledger |
| `unpaidGraceSec` | `10 s` | Grace window for a buyer to pay a recent receipt before `402 voucher_required` |
| `maxWaitingOpens` | `10` | Concurrent pending on-chain channel opens |
| `cancelDrainTimeoutMs` | `4,000 ms` | How long the seller keeps reading upstream after a buyer disconnects to collect final usage |
| `maxUncountedTurns` | `5` | Consecutive uncounted buyer aborts before a 10-minute `429 too_many_cancellations` cooldown |

### Specific recovery flows

- **Single-flight open and top-up.** Parallel first requests on a new `channel_id` share one `open_channel` submission (`Opening` queue). If every waiting buyer disconnects before the transaction submits, the seller aborts the open so no funds are locked needlessly. Top-ups are serialized one at a time per channel, and sellers hint `top_up_suggested: true` in `VoucherAck` once 80% of `reserved_stroops` is spent.
- **Out-of-order concurrent receipts.** Up to 4 turns may run concurrently on one channel. If turn `seq = 2` finishes before `seq = 1`, `BuyerChannel` verifies turn 2 against its own records, buffers it in `#waiting`, and signs cumulative vouchers in strict `seq` order once turn 1 arrives.
- **Lost vouchers and unpaid receipts.** If a buyer's `POST /voucher` is dropped or arrives late, the seller returns `402 voucher_required` on the next `infer` (after the 10-second `unpaidGraceSec` window) with the unpaid `SignedReceipt` array. For encrypted turns, those receipts travel inside `error.e2ee` and are never exposed to plaintext requests. `BuyerChannel` verifies the returned receipts, submits the updated voucher, and retries the original `request_id` automatically.
- **Buyer disconnect mid-stream.** When a buyer closes the stream early, the seller continues reading from the model server for up to `cancelDrainTimeoutMs` (4 seconds) to capture exact token counts and issue a billable receipt (payable before the next turn or on close). If the model does not report usage in time, the turn is marked uncounted; 5 consecutive uncounted turns trigger a 10-minute cooldown.
- **Seller persistence and graceful shutdown.** Each seller stores open channels, accepted vouchers, unpaid receipts, and unconfirmed opens under `<data_dir>/<channels_contract>/<seller_address>` (`FileChannelStore`). On shutdown, `SellerHandler.drain` stops accepting new turns, waits for active turns to finish (up to the drain window), waits up to `unpaidGraceSec` for final vouchers, sweeps any unconfirmed channel opens against the ledger, and settles all open channels before exiting.
- **Unresponsive seller exit.** If a seller goes offline with an open channel, the buyer calls `request_close` on `starcast-channels` and, after `close_timeout_ledgers` (15 minutes default) or `expiry_ledger`, anyone calls `finalize_timeout_close` to return the full lock to `starcast-deposits.available`.
