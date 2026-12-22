# Starcast Scripts & Live GPU E2E Runbook

Utility scripts for WASM bytecode auditing, Google Colab GPU gateway management, fresh Stellar Testnet stack deployment, and replicable end-to-end live GPU + Testnet verification.

## Files

- `audit_wasm_no_floats.py`: Parses compiled Soroban `wasm32v1-none` binaries directly and fails if any `f32`/`f64` value type or floating-point opcode appears anywhere in the module.
- `deploy_testnet_stack.py`: Deploys fresh `opml_judge`, `mpp_stream_channel`, and `mpp_vault` contracts to Stellar Testnet, registers Model Slot #3 (`Qwen/Qwen3-30B-A3B-Instruct-2507`), funds distinct Testnet buyer & Tier B accounts via Friendbot, and writes non-secret `deployment.json` plus mode-`0600` `secrets.json` / `provider_secret.txt` into `~/.starcast/live-e2e/` (mode `0700`, outside git).
- **Payment token:** deposits, Tier A stakes and challenger bonds are in Circle's Testnet USDC (`--sac-id`, default `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, with `--usdc-asset USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`; the script refuses a pair that does not match). XLM pays only fees and reserves. `deploy_testnet_stack.py` gives the buyer and provider accounts a USDC trustline and buys what they lack from the Testnet XLM/USDC pool in one transaction (`--buyer-usdc`, default 50; `--provider-usdc`, default 10; at most `--max-xlm-per-usdc`, default 5). `--min-stake` and `--challenger-bond` are in units of 0.0000001 USDC (default 1 USDC each). The token is saved in `deployment.json`, and `colab_qwen3_gateway.py` passes it to the gateways as `MPP_ALLOWED_TOKENS`, so they advertise it as `token_contract_id` and serve only channels and vaults funded in it.
- `colab_qwen3_gateway.py`: Provisions a Google Colab GPU (default: NVIDIA L4, `max_model_len=24576` for `vLLM 0.35+` KV-cache headroom), builds the verified Slot #3 / Slot #4 BN254 Poseidon2 cache, stages Cloudflare tunnel and Vault secrets in mode-`0700`/`0600` files scoped strictly to `uvicorn`, boots `vLLM` + gateway + Cloudflare tunnel, supports fast `reload-gateway` (~15s `uvicorn`-only restart without unloading GPU weights), and runs a 45-minute auto-refreshing supervisor.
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

### Hosting the Vault Coordinator on the Same Machine

The web app and CLI need a public Lease Coordinator to pay from a vault. Add `"host_coordinator": true` to `deployment.json`, or pass `--host-coordinator` to `up` or `reload-gateway`, and the gateway serves `/api/vault/*` next to `/api/mpp/*`. This copies the Router signing key to the VM, together with the other Vault secrets. It needs a fixed public URL, so it does not work with `--quick-tunnel`. `up` and `reload-gateway` fail if the public Coordinator does not sign with the key the vault expects. A reload whose settings would switch the Coordinator off is refused; pass `--no-host-coordinator` to do that on purpose.

The lease records live on the VM's disk, one file per vault contract. A reload keeps them. A replaced VM starts empty and does not know which leases are still open, so for about 35 minutes a buyer could withdraw money that a host other than this one has earned but not claimed yet. That is acceptable for test money. For anything else, run the Coordinator where its database survives.

### Keeping a Long-Running Colab Session Alive

Colab reclaims idle kernels after ~25 minutes when booted with `--no-supervise`. To keep a live session online for interactive testing, attach the 45-minute refreshing supervisor in a separate terminal:

```bash
python3 scripts/colab_qwen3_gateway.py supervise \
  --deployment-file ~/.starcast/live-e2e/deployment.json
```

---

## Troubleshooting & Operational Notes

- **Colab L4 `HTTP 503` (temporary capacity):** `colab_qwen3_gateway.py up` automatically retries (`--alloc-retries 2`). If L4 capacity stays unavailable, run `make colab-up COLAB_GPU=A100` (runs the exact same Slot #3 weights & 48-layer Poseidon2 proofs).
- **`vLLM 0.35+` KV cache on 24 GiB L4:** `DEFAULT_MAX_MODEL_LEN` is set to `24576` (~2.25 GiB KV cache within L4's ~3.06 GiB headroom after 15.6 GiB AWQ weights). Override with `--max-model-len 65536` on A100/H100.
- **Soroban Testnet RPC `preflight queue full` (`-32004`):** Both `deploy_testnet_stack.py` and `e2e_live_testnet.py` automatically retry with linear backoff.
- **AWS Bedrock Tier B (`eu-north-1`) on AWS Free Tier:** `e2e_live_testnet.py --tier-b auto` probes Bedrock first; if your AWS project is on the `FREE` plan (`ThrottlingException: Too many tokens` until upgraded in **AWS Settings > Billing**), it automatically keeps full Testnet on-chain verification (`MPP_VERIFY_ONCHAIN=1`, `VAULT_VERIFY_ONCHAIN=1`) and real Tier B Ed25519 release signing while using local mock text for the Tier B reply.

---

## Offline Script Verification

```bash
make check-scripts
```
