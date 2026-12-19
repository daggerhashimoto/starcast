# Starcast CLI

Standalone pay-per-token AI streaming CLI built with `@stellar/stellar-sdk@17.4.0` and Node 22.12+.

## Install and test

```bash
npm install
npm test
```

`npm test` verifies 120-byte `BTSR_MPP_VOUCH_1` preimage parity between Node and Python, tests the client-side Secret and PII Guard, and runs an end-to-end HTTP 402, SSE streaming, Ed25519 voucher, and bait-and-switch dispute test against `ml/colab_qwen30b_vllm_server.py` in local CPU mock mode (`MPP_MOCK_MODE=1`).

## Commands

```bash
# Check provider status and compare weights_root against opml-judge v2 on Stellar Testnet
node dist/index.js info

# Verify 120-byte voucher preimage and Ed25519 signatures locally
node dist/index.js check-voucher

# Stream an honest prompt over a funded Testnet MPP channel (auto-funded via Friendbot if no --wallet)
node dist/index.js stream \
  --budget 2 \
  --max-tokens 128 \
  --prompt "Explain Stellar Protocol 30 payment channels in 3 bullets."

# Simulate a rogue host, bisect 48 layers in 5 rounds, slash 10 XLM on Testnet, and refund 100%
node dist/index.js stream \
  --budget 2 \
  --max-tokens 96 \
  --simulate-fraud \
  --prompt "Audit a Soroban transfer function missing require_auth()."

# Inspect an existing channel on Stellar Testnet
node dist/index.js channel --id 10

# Start a drop-in OpenAI-compatible local MPP proxy backed by 1 Stellar channel
node dist/index.js proxy --budget 5 --port 8080

# Get the deposit of an expired channel back, or finish a close already under way
node dist/index.js refund --id 10
```

## OpenAI-compatible local proxy (`proxy`)

Point any OpenAI SDK, `curl`, or text-chat client at `http://127.0.0.1:8080/v1` with any dummy key (`OPENAI_API_KEY=starcast`). The proxy opens one Stellar MPP channel on the first completion (or at startup with `--eager-open`), streams tokens across turns at zero gas per token, enforces the Secret and PII Guard before forwarding, and stops accepting turns on shutdown (`Ctrl+C`) or `POST /v1/mpp/close`. When `--provider-wallet` is supplied, shutdown submits `cooperative_close` on-chain; against an external provider, shutdown stops the local proxy and reports `pending_provider_close` with the channel ID and `expiry_ledger`. If the provider never settles, `starcast refund --id <n>` returns the full deposit after that ledger.

```bash
curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer starcast" \
  -d '{"model":"starcast","stream":true,"messages":[{"role":"user","content":"Explain Soroban payment channels."}]}'
```

### What clients can send

The model returns text only. Requests with `tools`, `n` above 1, a JSON `response_format`, or image and audio parts get HTTP 400 instead of a billed reply that ignores them, so agent modes that need tool calls do not work. Tool calls and results already in the message history are passed on as text. `max_tokens` above 2048 is capped at 2048. Sampling options such as `temperature`, `top_p`, and `stop` are ignored.

### Who can use the proxy

Every request can spend the channel deposit. The proxy listens on `127.0.0.1` and refuses requests from other websites.

- `--allow-origin https://app.example` lets a web page on that origin call it. Pages on `localhost` are always allowed.
- `--api-key <key>` makes clients send `Authorization: Bearer <key>`. It is required when `--host` is not a loopback address.

### Wallets and secrets

Without `--wallet`, the proxy creates a Testnet wallet, funds it through Friendbot, saves it to `~/.starcast/testnet-wallet.json` (readable only by you), and reuses it on the next run. One proxy at a time can use that wallet; pass `--wallet` to run a second one.

Command-line flags are visible to other users in the process list. Use `STARCAST_WALLET_SECRET`, `STARCAST_PROVIDER_WALLET_SECRET`, and `STARCAST_PROXY_API_KEY` instead of the matching flags.

### Restarts, expiry, and interrupted replies

- A restart with the same wallet, provider, and model continues on the open channel instead of locking another deposit. If a crash left that channel's usage unclear, or the provider has raised its price since, the proxy opens a new one and logs what to do with the old one. `--resume-channel <id>` picks a channel, and `--new-channel` always funds a new one.
- Channels last about 24 hours (`--ttl-ledgers`, about 5 seconds each). Shortly before expiry the proxy stops spending and asks you to close.
- When a reply is cut off, the proxy settles on the gateway's token count if the difference could have been in transit (up to two voucher intervals, at least 16 tokens, shared by all cut-off replies until one completes). A request the gateway rejected adds nothing. Otherwise it stops and waits for `POST /v1/mpp/reconcile`.
- If the gateway restarted and forgot the channel, the proxy continues from the last reply that both sides confirmed. If it had already signed for part of a later reply, that channel can only be closed.
- A provider that sends nothing for 90 seconds is given up on (`--stream-timeout`).

Management endpoints on the same local port:

- `GET /v1/models` returns the registered model slot and its anchored Poseidon2 weights root.
- `GET /v1/mpp/status` returns the live channel ID, lifecycle and settlement state, usage and settled XLM totals, remaining XLM, voucher sequence, and recorded turn trace roots.
- `POST /v1/mpp/topup` adds XLM (`{"extra_xlm": 2}`) on-chain, reads back the confirmed channel deposit, and syncs the gateway (or carries the updated balance into Turn 1 before the first turn). Pass `{"sync_only": true}` to retry only gateway synchronization after a confirmed on-chain top-up. After a failed top-up, repeating the same amount retries it and a different amount adds a new one; send your own `operation_id` to tell the two apart when the amounts match.
- `POST /v1/mpp/dispute` checks for an actual Poseidon2 trace discrepancy on the latest tampered turn (or `{"turn_index": N}`), returns a no-discrepancy result with zero contract calls if all 48 layer hashes match, and otherwise runs 5-round bisection and fraud resolution. Without `--provider-wallet` it only checks locally and answers `"disputed": false, "dry_run": true`. It cannot contest a close that the provider started on-chain.
- `POST /v1/mpp/reconcile` retries settling an interrupted reply and reports both token counts. `{"accept_tokens": N}` sets the channel's total to the amount you agree to pay, which cannot be less than what was already signed for. If the gateway counts a different total, the channel takes no more chats and can only be closed; `close_only_reason` in the status says why.
- `POST /v1/mpp/close` waits for any active turn to finish, blocks new turns, and runs `cooperative_close` when `--provider-wallet` is configured or reports `pending_provider_close` with `expiry_ledger` recovery details otherwise. With `--provider-wallet`, it refuses to pay for a turn flagged as tampered unless you send `{"accept_tampered": true}`; `Ctrl+C` never pays for one.

## Privacy guard

Before transmitting any prompt to an Open Tier host, `starcast` scans locally for Stellar `S...` secret seeds, API keys (`sk-...`, `ghp_...`, `AKIA...`), PEM private keys, SSNs, and email addresses. If a secret is detected, the CLI exits with code 2 without echoing the raw secret. Pass `--allow-sensitive` only if you intentionally override the block.
