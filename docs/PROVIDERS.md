# Starcast with single providers

This is the first version of Starcast, where one provider serves a whole model. The [front page](../README.md) describes the swarm.

Verifiable pay-per-token AI streaming on Stellar.

Starcast pairs Stellar Protocol 30 ("Bell") one-way MPP payment channels with Protocol 25 ("X-Ray") native BN254 Poseidon2 fraud proofs. A buyer or autonomous agent locks USDC (Circle's Testnet USDC) in a Soroban channel, streams tokens from a 30.5B open-weight model (`Qwen/Qwen3-30B-A3B-Instruct-2507`), signs off-chain Ed25519 vouchers at zero gas per token, and settles exact usage in one transaction with an automatic refund of every unspent unit. If an untrusted GPU host substitutes a weaker model, 5 rounds of interactive bisection and one Soroban single-row Poseidon2 check slash the host's USDC stake and refund 100% of the buyer's deposit.

## Why this exists

Pay-per-token AI streaming over payment channels fails in practice without verification.

1. Buyers without US credit cards, and autonomous CLI agents, want to fund a $1 to $5 Stellar balance, stream tokens with no API account or monthly subscription, and get unspent funds back immediately.
2. Independent GPU operators want to sell open-weight inference directly for USDC without card fees, payout holds, or marketplace cuts.
3. Without on-chain verification, an untrusted GPU host can advertise a 30B model, silently route prompts to a cheap 1B model, collect the buyer's signed off-chain vouchers, and withdraw the channel balance.

Starcast binds channel settlement directly to `contracts/opml-judge`. The payment channel contract refuses to pay a provider whose Poseidon2 trace fails verification and refunds the buyer in full.

## Live Stellar Testnet deployment

All three Soroban contracts are compiled to `wasm32v1-none` with `soroban-sdk 30.0.0` and `stellar-cli 30.0.1`. All three pass bytecode inspection with zero floating-point types and zero floating-point opcodes.

| Component | Binary | Live Testnet ID | Verified proof |
| :--- | :--- | :--- | :--- |
| `mpp-stream-channel` | `31,908 B` (`31.2 KiB`), 0 floats | [`CCS4YM2WB4MY3Q6HICSYKR6FQNZRNIBCPWY3RSDZY5Y6Y7PMWN74ZGNZ`](https://lab.stellar.org/r/testnet/contract/CCS4YM2WB4MY3Q6HICSYKR6FQNZRNIBCPWY3RSDZY5Y6Y7PMWN74ZGNZ) | Two-turn chat with the live GPU host, closed cooperatively: [`e01ccd09...03ff4c3f`](https://stellar.expert/explorer/testnet/tx/e01ccd093acd48450efde983a68ec5b674f77194d8c71ab8d0fdf67c03ff4c3f) (0.000011 USDC paid, the rest of the deposit refunded in the same transaction). |
| `opml-judge` | `37,389 B` (`36.5 KiB`), 0 floats | [`CBBLMFOS4RBM6EQLGM5FFHCVUIXERIVB4TEQDA2EDODOHPGU2OXLKRGD`](https://lab.stellar.org/r/testnet/contract/CBBLMFOS4RBM6EQLGM5FFHCVUIXERIVB4TEQDA2EDODOHPGU2OXLKRGD) | Slot #3 (48 layers, `d=2048`, root `1682f280...560b87`) and Slot #4 registered. Jobs #1 (channel #5) and #2 (a vault lease) were each proven fraudulent in 5 rounds; the host's 1 USDC stake was slashed and the buyer got the full deposit back. |
| `mpp-vault` | `35,897 B` (`35.1 KiB`), 0 floats | [`CDNXN6XYTAI4HCBGFPIP26IGDESYDWHJ4UUKXZTO6XMZFHZS7FBMNWLN`](https://lab.stellar.org/r/testnet/contract/CDNXN6XYTAI4HCBGFPIP26IGDESYDWHJ4UUKXZTO6XMZFHZS7FBMNWLN) | Vault #1 paid several chats with no on-chain transaction per chat, then settled: [`9468d9eb...a4446396`](https://stellar.expert/explorer/testnet/tx/9468d9eb0092b9d585f8691d1c444af3731955f6af18e7d06e23abd3a4446396). The web app and CLI use this vault by default; its Coordinator runs on the public Qwen3 host. |
| USDC (Circle, Testnet) | Stellar Asset Contract | [`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`](https://lab.stellar.org/r/testnet/contract/CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA) | Every deposit, payout, stake and bond. |

These contracts were deployed from this repository on 2026-12-22 and pay only in USDC. They replace the earlier native XLM contracts, whose recorded runs are in [docs/BENCHMARKS.md](BENCHMARKS.md). Current clients refuse a host that charges in another token or names none.

## Payment token

Every deposit, price, budget, stake and bond is in Circle's Testnet USDC: token contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, classic asset `USDC` issued by `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`. XLM pays only network fees and account reserves (a USDC trustline reserves 0.5 XLM). USDC has 7 decimals like XLM, so wire fields such as `price_per_token_stroops`, `cap_stroops` and `cumulative_amount_stroops` keep their names and now count units of 0.0000001 USDC. The default gateway rate is 1 unit per token, $0.10 per million output tokens.

Hosts advertise the token they charge in as `token_contract_id` (with `asset_code`) in `/api/mpp/info`, the HTTP 402 challenge and the Coordinator's `/api/vault/info`, and serve only channels and vaults funded in a token they accept (`MPP_ALLOWED_TOKENS`). Clients compare it with their own token before any deposit. A wallet a client creates gets test XLM from Friendbot, then a USDC trustline and USDC bought from the Testnet DEX in one transaction. A wallet the user brings is only checked, and the user is told what it needs. You can also get test USDC from [Circle's faucet](https://faucet.circle.com).

## How it works

```text
Buyer (Starcast web app, CLI or autonomous agent)
  1. Probes POST /api/mpp/stream -> receives HTTP 402 Payment Required challenge
  2. Calls mpp-stream-channel::open_channel (Tier A) or open_relay_channel (Tier B) on Stellar Testnet
  3. Streams Qwen3-30B-A3B (Slot #3), Qwen3-14B (Slot #4), or Bedrock tokens and OpenAI tool calls via SSE across 1 or more turns (up to 4,096 tok/turn, 64K L4 FP8 KV context)
  4. Signs 184-byte BTSR_MPP_VOUCH_2 network+contract domain-separated Ed25519 cumulative vouchers every 32 tokens off-chain (0 gas per token; auto-negotiates legacy 120B BTSR_MPP_VOUCH_1 on older gateways)
  5. Can call top_up on-chain to extend the deposit without closing the channel
         |
         +--> Honest session:
         |      cooperative_close (Open or ClosingPending) or settle_channel (Tier A via opml-judge /
         |      Tier B via initiate_relay_close + settle_channel) pays exact tokens * price to provider
         |      and refunds deposit - spent to buyer in 1 transaction.
         |
         +--> Bait-and-switch host:
                5-round bisection on opml-judge v2 narrows 48 layers to 1 layer.
                resolve_single_row_fraud verifies depth-17 weight, depth-6 trace, and
                depth-11 output BN254 Poseidon2 proofs plus a 2,048-weight INT8 dot product.
                opml-judge slashes the host's USDC stake.
                mpp-stream-channel::settle_channel voids the voucher and refunds 100% of deposit.
```

## Measured performance

- Every v2 `mpp-stream-channel` entrypoint takes at most 3.2% of Stellar's 100M CPU instruction limit (`open_channel` 2.04%, `open_relay_channel` 0.97%, `top_up` 0.99%, `verify_voucher_readonly` 1.32%, `initiate_close` 3.20%, `initiate_relay_close` 1.52%, `settle_channel` Tier A 2.17% / Tier B 1.07%, `cooperative_close` 1.89%, `claim_unpaid_payout` 0.77%, `emergency_refund` 0.87%).
- `Qwen/Qwen3-30B-A3B-Instruct-2507` (30.5B total, 3.3B active MoE) runs on `vLLM 0.35.0` Marlin INT4 on one NVIDIA L4 (`15.6 GiB` VRAM) at 52 to 81.4 tok/s.
- The pure-integer Soroban INT8 verifier matches live GPU Marlin `qkv_proj` outputs with `0.99973` cosine similarity.
- Full numbers, binary sizes, and transaction links live in [docs/BENCHMARKS.md](BENCHMARKS.md). Protocol byte layouts and contract states live in [docs/SPEC.md](SPEC.md).

## Web app

Start the [Starcast web app](../web/README.md) from the repository root with Node 22.12 or later.

```bash
cd web
npm ci
npm run dev
```

Open the URL printed by Vite. Select **Stellar Testnet** to connect a [Qwen3 gateway](../ml/README.md) if the default provider is offline. The first message funds your vault after you confirm the deposit, and later chats are paid from it without another approval. Open **Vault** to withdraw what is left. A provider that does not accept the vault is paid from a channel for that chat instead; settle open channels before closing or reloading the tab.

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

# Simulate a bait-and-switch host, run 5-round Poseidon2 bisection, slash the host's stake, and refund 100%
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

Starcast also includes an opt-in Tier B multi-model relay (`ml/bedrock_relay_server.py`) backed by Amazon Bedrock ConverseStream (`eu-north-1`) over the same Stellar Protocol 30 MPP payment channel wire protocol. Tier B providers advertise `UNVERIFIED_RELAY` (`channel_tier: "unverified_relay"`, `settlement_mode: "unilateral_relay_v2"`, `supports_opml_dispute: false`), open `ChannelTier::UnverifiedRelay` channels via `open_relay_channel`, support unilateral settlement via `initiate_relay_close` + `settle_channel` (without requiring an `opml-judge` job), and refuse `--simulate-fraud` and `/v1/mpp/dispute` because closed API weights cannot be proven via `opml-judge`.

```bash
# Run Tier B Bedrock relay locally in offline mock mode (26 allowlisted models, v2 184B vouchers)
cd ml && MPP_MOCK_MODE=1 uv run python bedrock_relay_server.py --host 127.0.0.1 --port 8090

# Point starcast CLI or proxy at the Tier B relay and switch models on 1 channel
cd cli
node dist/index.js info --provider http://127.0.0.1:8090
node dist/index.js stream --provider http://127.0.0.1:8090 --model glm-5 --no-onchain --prompt "Hello"
node dist/index.js proxy --provider http://127.0.0.1:8090 --model glm-5 --budget 5 --port 8080
```

#### Tier A multi-model slots & Colab L4 GPU gateway supervisor (`scripts/colab_qwen3_gateway.py`)

Tier A gateways (`ml/colab_qwen30b_vllm_server.py` and `scripts/colab_qwen3_gateway.py`) include built-in presets for **Slot #3** (`Qwen/Qwen3-30B-A3B-Instruct-2507`, 48L, `d=2048`) and **Slot #4** (`huihui-ai/Huihui-Qwen3-14B-abliterated-v2`, 40L, `d=5120`), configurable via `MPP_MODEL_SLOT`, `MPP_MODEL_ID`, `MPP_NUM_LAYERS`, `MPP_D_MODEL`, `MPP_QUANT_SCHEME`, `MPP_WEIGHTS_ROOT`, `MPP_VOUCHER_VERSION` (`2` default, `1` legacy), and `MPP_NETWORK_PASSPHRASE`.

For standing Tier A Colab L4 sessions behind a Cloudflare Named Tunnel (`https://starcast-gateway.0ai.run`):

```bash
python3 scripts/colab_qwen3_gateway.py up --model-slot 3
python3 scripts/colab_qwen3_gateway.py up --model-slot 4
python3 scripts/colab_qwen3_gateway.py stop
```

## Repository layout

```text
contracts/
  mpp-stream-channel/   Protocol 30 MPP payment channel contract (v2: 31.2 KiB WASM, 0 floats; Tier A + Tier B)
  opml-judge/           Protocol 25 BN254 Poseidon2 fraud-proof judge (v2: 36.5 KiB WASM, 0 floats)
crates/
  starcast-math/        no_std zero-float INT8, INT4, and ternary single-row linear verifiers
ml/
  colab_qwen30b_vllm_server.py  Tier A vLLM Marlin MoE MPP streaming gateway (Slot #3/#4 + CPU mock mode)
  bedrock_relay_server.py       Tier B (UNVERIFIED_RELAY) Amazon Bedrock ConverseStream multi-model relay
  bedrock_catalog.py            Curated eu-north-1 Bedrock model catalog & alias resolver (26 models)
  mpp_wire.py                   Shared v1 (120B) & v2 (184B) voucher, Ed25519, XDR, and STARCAST_RESP_V2 wire helpers
  bs_vllm_ext.py                vLLM worker extension capturing multi-layer GPU activations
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
  SPEC.md               Protocol, contract, and v1/v2 voucher specification
  BENCHMARKS.md         Measured WASM CPU, GPU throughput, and live Testnet tx proofs
```

## Privacy boundary and current limits

Starcast separates ledger privacy from GPU host privacy and states both plainly.

- **On-chain privacy.** Prompts and completions never go on Stellar. Contracts store only 32-byte Poseidon2 or SHA-256 hashes, channel deposits, and settlement totals. Even during a fraud dispute, Soroban checks one quantized internal activation vector, never prompt text.
- **Host privacy (Open Tier).** On commodity GPUs such as Colab L4 or RTX 4090, the host sees prompt plaintext in VRAM. Use the Open Tier for non-sensitive workloads such as open-source code, public Soroban contract audits, and public documentation. The CLI runs a client-side secret and PII check before sending prompts. Sensitive workloads require GPU hardware enclaves (NVIDIA H100 or B200 Confidential Computing), which are not deployed in this Testnet prototype.
- **Verification scope.** `opml-judge` v2 commits and verifies all `48 x 2,048 = 98,304` INT8 rows of `q_proj[:2048]` across all 48 layers of `Qwen3-30B-A3B` (Slot #3) and `40 x 5,120` rows for Slot #4. Covering full attention K/V projections, MoE router gates, and MLP blocks uses the same bisection protocol with deeper Merkle indices and remains future work.
- **Voucher wire versions.** Hardened v2 contracts and gateways default to the 184-byte network- and contract-domain-separated `BTSR_MPP_VOUCH_2` preimage (binding `sha256(network_passphrase)` and the 32-byte `mpp-stream-channel` contract hash to prevent cross-network/cross-contract replay). Clients automatically negotiate `voucher_version` (`1` vs `2`) from `/api/mpp/info` and `402` challenges so the CLI, web app, and scripts remain backward-compatible with live v1 Testnet deployments (`CCTYBEIB...XO3NH`, 120-byte `BTSR_MPP_VOUCH_1`).

## License

MIT
