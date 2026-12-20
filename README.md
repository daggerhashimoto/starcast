# Starcast

Verifiable pay-per-token AI streaming on Stellar.

Starcast pairs Stellar Protocol 30 ("Bell") one-way MPP payment channels with Protocol 25 ("X-Ray") native BN254 Poseidon2 fraud proofs. A buyer or autonomous agent locks XLM in a Soroban channel, streams tokens from a 30.5B open-weight model (`Qwen/Qwen3-30B-A3B-Instruct-2507`), signs off-chain Ed25519 vouchers at zero gas per token, and settles exact usage in one transaction with an automatic refund of every unspent stroop. If an untrusted GPU host substitutes a weaker model, 5 rounds of interactive bisection and one Soroban single-row Poseidon2 check slash the host's 10 XLM bond and refund 100% of the buyer's deposit.

## Why this exists

Pay-per-token AI streaming over payment channels fails in practice without verification.

1. Buyers without US credit cards, and autonomous CLI agents, want to fund a $1 to $5 Stellar balance, stream tokens with no API account or monthly subscription, and get unspent funds back immediately.
2. Independent GPU operators want to sell open-weight inference directly for XLM or USDC without card fees, payout holds, or marketplace cuts.
3. Without on-chain verification, an untrusted GPU host can advertise a 30B model, silently route prompts to a cheap 1B model, collect the buyer's signed off-chain vouchers, and withdraw the channel balance.

Starcast binds channel settlement directly to `contracts/opml-judge`. The payment channel contract refuses to pay a provider whose Poseidon2 trace fails verification and refunds the buyer in full.

## Live Stellar Testnet deployment

Both Soroban contracts are compiled to `wasm32v1-none` with `soroban-sdk 30.0.0` and `stellar-cli 30.0.1`. Both pass bytecode inspection with zero floating-point types and zero floating-point opcodes.

| Component | Binary | Live Testnet ID | Verified proof |
| :--- | :--- | :--- | :--- |
| `mpp-stream-channel` | `20,931 B` (`20.4 KiB`), 0 floats | [`CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH`](https://lab.stellar.org/r/testnet/contract/CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH) | Honest close [`42a62bef...b4328b7`](https://stellar.expert/explorer/testnet/tx/42a62bef19e89ed424a4d5721b4f6cef44cbd3d3a4b1f821da2ea9f1bb4328b7) (53 tokens at 68.39 tok/s, 1.9947 XLM auto-refunded). Fraud refund [`c7f4d08a...8b8958c2`](https://stellar.expert/explorer/testnet/tx/c7f4d08a3bd83d8df8f566a3c94f042302ed33011fe99d89d749e69a8b8958c2) (0 to rogue host, 100% of 2.0 XLM refunded). |
| `opml-judge` v2 | `28,328 B` (`27.7 KiB`), 0 floats | [`CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2`](https://lab.stellar.org/r/testnet/contract/CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2) | Model Slot #3 registration [`ac54e4e9...9c78a0b7`](https://stellar.expert/explorer/testnet/tx/ac54e4e919ac58c24648cd4cb94bccc777fb0f332750094a1969796d9c78a0b7) (48 layers, `d=2048`, 98,304 INT8 rows, root `1682f280...560b87`). Live slash [`e687dcf6...127788c`](https://stellar.expert/explorer/testnet/tx/e687dcf65ae98965ff59fc6a590964cc259fdfd087b3fb55674947dcf127788c) (10.0 XLM bond slashed at L29 R412). |
| Native XLM SAC | Stellar Testnet asset | [`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`](https://lab.stellar.org/r/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC) | Token settlement for `open_channel`, `top_up`, `cooperative_close`, `settle_channel`, and `emergency_refund`. |

## How it works

```text
Buyer (Starcast web app, CLI or autonomous agent)
  1. Probes POST /api/mpp/stream -> receives HTTP 402 Payment Required challenge
  2. Calls mpp-stream-channel::open_channel on Stellar Testnet (locks XLM deposit)
  3. Streams Qwen3-30B-A3B tokens and OpenAI tool calls via SSE across 1 or more turns (up to 4,096 tok/turn, 64K L4 FP8 KV context)
  4. Signs 120-byte Ed25519 cumulative vouchers every 8 tokens off-chain (0 gas per token)
  5. Can call top_up on-chain to extend the deposit without closing the channel
         |
         +--> Honest session:
         |      cooperative_close (or settle_channel) pays exact tokens * price to provider
         |      and refunds deposit - spent to buyer in 1 transaction.
         |
         +--> Bait-and-switch host:
                5-round bisection on opml-judge v2 narrows 48 layers to 1 layer.
                resolve_single_row_fraud verifies depth-17 weight, depth-6 trace, and
                depth-11 output BN254 Poseidon2 proofs plus a 2,048-weight INT8 dot product.
                opml-judge slashes the host's 10 XLM bond.
                mpp-stream-channel::settle_channel voids the voucher and refunds 100% of deposit.
```

## Measured performance

- Every `mpp-stream-channel` entrypoint runs under 2.0% of Stellar's 100M CPU instruction limit (`open_channel` 1.30%, `top_up` 0.81%, `verify_voucher_readonly` 1.27%, `initiate_close` 1.97%, `settle_channel` 1.51%, `cooperative_close` 1.80%, `emergency_refund` 0.81%).
- `Qwen/Qwen3-30B-A3B-Instruct-2507` (30.5B total, 3.3B active MoE) runs on `vLLM 0.35.0` Marlin INT4 on one NVIDIA L4 (`15.6 GiB` VRAM) at 52 to 81.4 tok/s.
- The pure-integer Soroban INT8 verifier matches live GPU Marlin `qkv_proj` outputs with `0.99973` cosine similarity.
- Full numbers, binary sizes, and transaction links live in [docs/BENCHMARKS.md](docs/BENCHMARKS.md). Protocol byte layouts and contract states live in [docs/SPEC.md](docs/SPEC.md).

## Web app

Start the [Starcast web app](web/README.md) from the repository root with Node 22.12 or later.

```bash
cd web
npm ci
npm run dev
```

Open the URL printed by Vite. Select **Stellar Testnet** to connect a [Qwen3 gateway](ml/README.md) if the default provider is offline. The first message opens a Testnet payment channel after you confirm the deposit. Settle open channels before closing or reloading the tab.

For local checks, install Chromium once with `npx playwright install chromium` in `web/`. Run `make check-web` from the repository root to build and test the app with simulated payments. This check also runs as part of `make check-all`.

## Quickstart

### 1. Run the Rust tests and zero-float WASM audit

Requires Rust with `wasm32v1-none` and `stellar-cli 30.0.1`.

```bash
make test
make audit-wasm
```

### 2. Run the CLI (`cli/`)

Requires Node 22.12 or later (`@stellar/stellar-sdk@17.4.0`).

```bash
cd cli
npm install
npm test

# Inspect provider pricing and verify Slot #3 weights_root on Stellar Testnet
node dist/index.js info

# Open a Testnet channel (auto-funded via Friendbot), stream tokens, and settle in 1 tx
node dist/index.js stream \
  --budget 2 \
  --max-tokens 128 \
  --prompt "Explain how Stellar payment channels remove per-token gas fees in 3 bullets."

# Simulate a bait-and-switch host, run 5-round Poseidon2 bisection, slash 10 XLM, and refund 100%
node dist/index.js stream \
  --budget 2 \
  --max-tokens 96 \
  --simulate-fraud \
  --prompt "Audit a Soroban withdraw function that omits require_auth()."

# Start a drop-in OpenAI-compatible local proxy backed by 1 Stellar MPP channel
node dist/index.js proxy --budget 5 --port 8080

# Point OpenCode, the Python openai SDK, or curl at http://127.0.0.1:8080/v1
# (OpenCode opencode.json setup, access rules, wallets, and refunds: cli/README.md)
curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer starcast" \
  -d '{"model":"starcast","stream":true,"messages":[{"role":"user","content":"Explain Stellar MPP channels."}]}'
```

### Use with stock OpenCode (`v2.6.4`)

Run `starcast proxy --budget 5 --port 8080` in one pane, add `opencode.json` in your project root, and run unmodified `opencode` in a second pane:

```json
{
  "providers": {
    "starcast": {
      "name": "Starcast Stellar MPP",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:8080/v1" },
      "models": {
        "Qwen/Qwen3-30B-A3B-Instruct-2507": {
          "name": "Qwen3-30B-A3B (Stellar MPP)",
          "capabilities": { "tools": true },
          "limit": { "context": 65536, "output": 4096 }
        }
      }
    }
  }
}
```

### 3. Run the gateway test suites on CPU (`ml/`)

No GPU or live AWS credentials are required to run the Tier A (vLLM Qwen3) and Tier B (Amazon Bedrock) gateway tests.

```bash
cd ml
uv sync
uv run python test_mpp_server.py
uv run python test_bedrock_relay_server.py
```

#### Amazon Bedrock Tier B multi-model relay (`UNVERIFIED_RELAY`)

Starcast also includes an opt-in Tier B multi-model relay (`ml/bedrock_relay_server.py`) backed by Amazon Bedrock ConverseStream (`eu-north-1`) over the same Stellar Protocol 30 MPP payment channel wire protocol. Unlike Tier A self-hosted GPUs, Tier B providers explicitly advertise `UNVERIFIED_RELAY` (`supports_opml_dispute: false`) and refuse `--simulate-fraud` and `/v1/mpp/dispute` because closed API weights cannot be proven via `opml-judge`.

```bash
# Run Tier B Bedrock relay locally in offline mock mode (26 allowlisted models)
cd ml && MPP_MOCK_MODE=1 uv run python bedrock_relay_server.py --host 127.0.0.1 --port 8090

# Point starcast CLI or proxy at the Tier B relay and switch models on 1 channel
cd cli
node dist/index.js info --provider http://127.0.0.1:8090
node dist/index.js stream --provider http://127.0.0.1:8090 --model deepseek-v3.2 --no-onchain --prompt "Hello"
node dist/index.js proxy --provider http://127.0.0.1:8090 --budget 5 --port 8080
```

#### Colab L4 GPU gateway supervisor (`scripts/colab_qwen3_gateway.py`)

For standing Tier A Colab L4 sessions behind a Cloudflare Named Tunnel (`https://starcast-gateway.0ai.run`):

```bash
python3 scripts/colab_qwen3_gateway.py up
python3 scripts/colab_qwen3_gateway.py stop
```

## Repository layout

```text
contracts/
  mpp-stream-channel/   Protocol 30 MPP payment channel contract (20.4 KiB WASM, 0 floats)
  opml-judge/           Protocol 25 BN254 Poseidon2 fraud-proof judge (27.7 KiB WASM, 0 floats)
crates/
  starcast-math/        no_std zero-float INT8, INT4, and ternary single-row linear verifiers
ml/
  colab_qwen30b_vllm_server.py  Tier A vLLM Marlin MoE MPP streaming gateway (+ CPU mock mode)
  bedrock_relay_server.py       Tier B (UNVERIFIED_RELAY) Amazon Bedrock ConverseStream multi-model relay
  bedrock_catalog.py            Curated eu-north-1 Bedrock model catalog & alias resolver
  mpp_wire.py                   Shared 120-byte voucher, Ed25519, and STARCAST_RESP_V2 wire helpers
  bs_vllm_ext.py                vLLM worker extension capturing 48-layer GPU activations
  poseidon2_bn254.py            Reference BN254 Poseidon2 implementation matching Soroban
  test_mpp_server.py            Local CPU Tier A gateway test suite
  test_bedrock_relay_server.py  Offline Tier B Bedrock relay test suite
  verify_qwen_mpp_chat.py       Live multi-turn gateway verifier
cli/                    Standalone `starcast` CLI (@stellar/stellar-sdk 17.4.0)
web/                    Starcast chat, payment channels, reply receipts and settlement
scripts/
  audit_wasm_no_floats.py       WASM binary parser enforcing 0 float types and 0 float opcodes
  colab_qwen3_gateway.py        Colab L4 Qwen3 gateway provisioning and Named Tunnel supervisor
  demo_mpp_streaming_testnet.py End-to-end Stellar Testnet honest + fraud-slashing runner
docs/
  SPEC.md               Protocol, contract, and 120-byte voucher specification
  BENCHMARKS.md         Measured WASM CPU, GPU throughput, and live Testnet tx proofs
```

## Privacy boundary and current limits

Starcast separates ledger privacy from GPU host privacy and states both plainly.

- **On-chain privacy.** Prompts and completions never go on Stellar. Contracts store only 32-byte Poseidon2 or SHA-256 hashes, channel deposits, and settlement totals. Even during a fraud dispute, Soroban checks one 2,048-byte quantized internal activation vector, never prompt text.
- **Host privacy (Open Tier).** On commodity GPUs such as Colab L4 or RTX 4090, the host sees prompt plaintext in VRAM. Use the Open Tier for non-sensitive workloads such as open-source code, public Soroban contract audits, and public documentation. The CLI runs a client-side secret and PII check before sending prompts. Sensitive workloads require GPU hardware enclaves (NVIDIA H100 or B200 Confidential Computing), which are not deployed in this Testnet prototype.
- **Verification scope.** `opml-judge` v2 commits and verifies all `48 x 2,048 = 98,304` INT8 rows of `q_proj[:2048]` across all 48 layers of `Qwen3-30B-A3B`. Covering full attention K/V projections, MoE router gates, and MLP blocks uses the same bisection protocol with deeper Merkle indices and remains future work.
- **Wire compatibility.** The 120-byte off-chain voucher preimage keeps the 16-byte domain tag `BTSR_MPP_VOUCH_1` so this repository stays compatible with the live Stellar Testnet contracts deployed at `CCTYBEIB...XO3NH`.

## License

MIT
