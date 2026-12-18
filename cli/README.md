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
```

## Privacy guard

Before transmitting any prompt to an Open Tier host, `starcast` scans locally for Stellar `S...` secret seeds, API keys (`sk-...`, `ghp_...`, `AKIA...`), PEM private keys, SSNs, and email addresses. If a secret is detected, the CLI exits with code 2 without echoing the raw secret. Pass `--allow-sensitive` only if you intentionally override the block.
