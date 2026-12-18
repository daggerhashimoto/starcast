# Starcast scripts

Utility scripts for bytecode auditing and live Stellar Testnet verification.

- `audit_wasm_no_floats.py`: Parses compiled Soroban `wasm32v1-none` binaries directly and fails if any `f32`/`f64` value type or floating-point opcode appears anywhere in the module.
- `colab_qwen3_gateway.py`: Provisions a Google Colab L4 GPU via `colab` CLI, installs `vLLM`, builds the verified Slot #3 Poseidon2 cache, starts the `Qwen3-30B-A3B` MPP gateway behind a Cloudflare Named Tunnel (or `--quick-tunnel`), and runs a 45-minute auto-refreshing in-kernel supervisor so Colab does not reclaim the runtime as idle.
- `demo_mpp_streaming_testnet.py`: Runs both live Stellar Testnet proofs against a running `Qwen3-30B-A3B` gateway: honest cooperative close (Channel Flow 1) and 5-round Protocol 25 Poseidon2 bait-and-switch slashing with 100% deposit refund (Channel Flow 2).

## Usage

```bash
# Audit compiled WASM contracts
make audit-wasm

# Boot and supervise Qwen3-30B-A3B on Colab L4 behind the Cloudflare Named Tunnel
python3 scripts/colab_qwen3_gateway.py up

# Stop the Colab GPU session when finished testing
python3 scripts/colab_qwen3_gateway.py stop

# Run live Testnet end-to-end demo (requires configured stellar CLI identity)
python3 scripts/demo_mpp_streaming_testnet.py --worker https://<provider-url>
```
