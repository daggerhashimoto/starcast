# Starcast scripts

Utility scripts for bytecode auditing and live Stellar Testnet verification.

- `audit_wasm_no_floats.py`: Parses compiled Soroban `wasm32v1-none` binaries directly and fails if any `f32`/`f64` value type or floating-point opcode appears anywhere in the module.
- `demo_mpp_streaming_testnet.py`: Runs both live Stellar Testnet proofs against a running `Qwen3-30B-A3B` gateway: honest cooperative close (Channel Flow 1) and 5-round Protocol 25 Poseidon2 bait-and-switch slashing with 100% deposit refund (Channel Flow 2).

## Usage

```bash
# Audit compiled WASM contracts
make audit-wasm

# Run live Testnet end-to-end demo (requires configured stellar CLI identity)
python3 scripts/demo_mpp_streaming_testnet.py --worker https://<provider-url>
```
