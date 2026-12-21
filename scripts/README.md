# Starcast Scripts & Live GPU E2E Runbook

Utility scripts for WASM bytecode auditing, Google Colab GPU gateway management, fresh Stellar Testnet stack deployment, and replicable end-to-end live GPU + Testnet verification.

## Files

- `audit_wasm_no_floats.py`: Parses compiled Soroban `wasm32v1-none` binaries directly and fails if any `f32`/`f64` value type or floating-point opcode appears anywhere in the module.
- `deploy_testnet_stack.py`: Deploys fresh `opml_judge`, `mpp_stream_channel`, and `mpp_vault` contracts to Stellar Testnet, registers Model Slot #3 (`Qwen/Qwen3-30B-A3B-Instruct-2507`), funds distinct Testnet buyer & Tier B accounts via Friendbot, and writes non-secret `deployment.json` plus mode-`0600` `secrets.json` / `provider_secret.txt` into `~/.starcast/live-e2e/` (mode `0700`, outside git).
- `colab_qwen3_gateway.py`: Provisions a Google Colab GPU (default: NVIDIA L4, `max_model_len=24576` for Slot #3/#4 and `16384` + `--kv-cache-dtype fp8` for Slot #5 `GLM-4.7-Flash`), builds the verified Slot #3 / Slot #4 / Slot #5 BN254 Poseidon2 cache, stages Cloudflare tunnel and Vault secrets in mode-`0700`/`0600` files scoped strictly to `uvicorn`, boots `vLLM` + gateway + Cloudflare tunnel, supports fast `reload-gateway` (~15s `uvicorn`-only restart without unloading GPU weights), and runs a 45-minute auto-refreshing supervisor.
- `e2e_live_testnet.py` & `soroban_multiauth.mjs`: Runs the full live GPU + Stellar Testnet verification suite across selectable phases (`gateway`, `channels`, `vault`, `web`, `admin`, `rotation`), managing and tearing down local companion daemons (Lease Coordinator, Tier B relay, Vite Web, isolated `starcast-admin`) automatically.
- `demo_mpp_streaming_testnet.py`: Standalone legacy Channel Flow 1 (honest cooperative close) and Flow 2 (5-round Poseidon2 slash + 100% refund) demo script.
- `test_live_scripts.py`: Offline unit tests for script CLI flags, secret isolation, canonical phase ordering, and generated Colab script compilation.

---

## Replicable Live GPU + Stellar Testnet E2E Process

### Prerequisites
- `stellar` CLI configured with a funded Testnet identity (default: `bitsoroban-deployer`, fundable via Friendbot).
- `colab` CLI (`uv tool install google-colab-cli`) signed into a Colab account with GPU compute units.
- Cloudflare Named Tunnel credentials (`CLOUDFLARE_TUNNEL_TOKEN`, `CLOUDFLARE_API_TOKEN`, or local Wrangler OAuth config) — or pass `--quick-tunnel` to `colab_qwen3_gateway.py up`.
- Local dependencies installed (`cd ml && uv sync`, `cd cli && npm ci && npm run build`, `cd web && npm ci`).

### 4-Step End-to-End Run

```bash
# 1. Build & audit 0-float WASMs, deploy fresh 3-contract Testnet stack -> ~/.starcast/live-e2e/deployment.json
make deploy-testnet

# 2. Provision Colab L4 (Qwen3-30B-A3B, 24k context, Unified Vault + Named Tunnel auto-wired)
make colab-up
# Optional: boot Slot #5 (zai-org/GLM-4.7-Flash via cyankiwi/GLM-4.7-Flash-AWQ-4bit, 47L d=2048 MLA-MoE):
#   python3 scripts/colab_qwen3_gateway.py up --model-slot 5 -s glm47flash --quick-tunnel --no-supervise
#   # Or via Makefile once Slot #5 weights_root is registered in deployment.json:
#   make colab-up COLAB_SLOT=5 COLAB_SESSION=glm47flash
# Optional: if Colab L4 capacity returns HTTP 503, override GPU tier:
#   make colab-up COLAB_GPU=A100

# 3. Run the complete live E2E suite (writes structured JSON report to ~/.starcast/live-e2e/e2e_report.json)
make e2e-live
# Or run specific phases:
#   make e2e-live E2E_PHASES=gateway,vault,web

# 4. Stop the Colab GPU VM when finished to end compute-unit billing
make colab-stop
```

### Fast Iteration Loop (Keep GPU Weights Warm)

When you edit `ml/*.py` or re-deploy Testnet contracts while the Colab L4 VM is already running:

```bash
make deploy-testnet   # (only if contracts changed)
make colab-reload     # ~15s: re-uploads ml/*.py + vault config, restarts ONLY uvicorn (vLLM stays warm)
make e2e-live
```

### Keeping a Long-Running Colab Session Alive

Colab reclaims idle kernels after ~25 minutes when booted with `--no-supervise`. To keep a live session online for interactive testing, attach the 45-minute refreshing supervisor in a separate terminal:

```bash
python3 scripts/colab_qwen3_gateway.py supervise \
  --deployment-file ~/.starcast/live-e2e/deployment.json
```

---

## Troubleshooting & Operational Notes

- **Colab L4 `HTTP 503` (temporary capacity):** `colab_qwen3_gateway.py up` automatically retries (`--alloc-retries 2`). If L4 capacity stays unavailable, run `make colab-up COLAB_GPU=A100` (runs the exact same Slot #3 weights & 48-layer Poseidon2 proofs).
- **`vLLM 0.35+` KV cache on 24 GiB L4:** `DEFAULT_MAX_MODEL_LEN` is set to `24576` for Slot #3/#4 (~2.25 GiB KV cache within L4's ~3.06 GiB headroom after 15.6 GiB AWQ weights). Slot #5 (`cyankiwi/GLM-4.7-Flash-AWQ-4bit`, 18.8 GiB W4A16 weights) defaults to `--max-model-len 16384 --gpu-memory-utilization 0.92 --max-num-seqs 2 --kv-cache-dtype fp8 --tool-call-parser glm47 --reasoning-parser glm45` (pass `--enforce-eager` if a specific L4 runtime is tight on CUDA graph headroom). Override `--max-model-len 65536` on A100/H100.
- **Soroban Testnet RPC `preflight queue full` (`-32004`):** Both `deploy_testnet_stack.py` and `e2e_live_testnet.py` automatically retry with linear backoff.
- **AWS Bedrock Tier B (`eu-north-1`) on AWS Free Tier:** `e2e_live_testnet.py --tier-b auto` probes Bedrock first; if your AWS project is on the `FREE` plan (`ThrottlingException: Too many tokens` until upgraded in **AWS Settings > Billing**), it automatically keeps full Testnet on-chain verification (`MPP_VERIFY_ONCHAIN=1`, `VAULT_VERIFY_ONCHAIN=1`) and real Tier B Ed25519 release signing while using local mock text for the Tier B reply.

---

## Offline Script Verification

```bash
make check-scripts
```
