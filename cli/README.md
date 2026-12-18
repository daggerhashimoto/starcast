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
```

## OpenAI-compatible local proxy (`proxy`)

Point any OpenAI SDK, `curl`, Cursor, or agent loop at `http://127.0.0.1:8080/v1` with any dummy key (`OPENAI_API_KEY=starcast`). The proxy opens one Stellar MPP channel on the first completion (or at startup with `--eager-open`), streams tokens across turns at zero gas per token, enforces the Secret and PII Guard before forwarding, and stops accepting turns on shutdown (`Ctrl+C`) or `POST /v1/mpp/close`. When `--provider-wallet` is supplied, shutdown submits `cooperative_close` on-chain; against an external provider, shutdown stops the local proxy and reports `pending_provider_close` with the channel ID and `expiry_ledger` for `emergency_refund` recovery if the provider never settles.

```bash
curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer starcast" \
  -d '{"model":"starcast","stream":true,"messages":[{"role":"user","content":"Explain Soroban payment channels."}]}'
```

Management endpoints on the same local port:

- `GET /v1/models` returns the registered model slot and its anchored Poseidon2 weights root.
- `GET /v1/mpp/status` returns the live channel ID, lifecycle and settlement state, usage and settled XLM totals, remaining XLM, voucher sequence, and recorded turn trace roots.
- `POST /v1/mpp/topup` adds XLM (`{"extra_xlm": 2}`) on-chain, reads back the confirmed channel deposit, and syncs the gateway (or carries the updated balance into Turn 1 before the first turn). Pass `{"sync_only": true}` to retry only gateway synchronization after a confirmed on-chain top-up.
- `POST /v1/mpp/dispute` checks for an actual Poseidon2 trace discrepancy on the latest tampered turn (or `{"turn_index": N}`), returns a no-discrepancy result with zero contract calls if all 48 layer hashes match, and otherwise runs 5-round bisection and fraud resolution.
- `POST /v1/mpp/close` waits for any active turn to finish, blocks new turns, and runs `cooperative_close` when `--provider-wallet` is configured or reports `pending_provider_close` with `expiry_ledger` recovery details otherwise.

## Privacy guard

Before transmitting any prompt to an Open Tier host, `starcast` scans locally for Stellar `S...` secret seeds, API keys (`sk-...`, `ghp_...`, `AKIA...`), PEM private keys, SSNs, and email addresses. If a secret is detected, the CLI exits with code 2 without echoing the raw secret. Pass `--allow-sensitive` only if you intentionally override the block.
