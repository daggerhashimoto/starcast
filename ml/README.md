# Starcast ML gateway

FastAPI streaming gateway, vLLM activation capture extension, and Protocol 25 BN254 Poseidon2 prover for Model Slot #3 (`Qwen/Qwen3-30B-A3B-Instruct-2507`).

## Files

- `colab_qwen30b_vllm_server.py`: HTTP 402 and SSE MPP gateway supporting multi-turn chat, channel-scoped cumulative Ed25519 vouchers, mid-chat top-ups, early stop, and 48-layer Poseidon2 dispute bundles.
- `bs_vllm_ext.py`: vLLM worker extension (`--worker-extension-cls bs_vllm_ext.BitSorobanHookExtension`) that runs a 1-pass causal trace on live GPU weights via `/collective_rpc` to extract exact 2,048-dim layer inputs.
- `poseidon2_bn254.py`: Reference BN254 Poseidon2 hash and Merkle verifier matching `contracts/opml-judge` bit for bit.
- `test_mpp_server.py`: Local CPU integration test suite (`MPP_MOCK_MODE=1`).
- `verify_qwen_mpp_chat.py`: Live multi-turn gateway verification script for a running GPU provider URL.

## Run local CPU tests

No GPU or model weights are required.

```bash
uv sync
uv run python test_mpp_server.py
```

## Verify a live GPU gateway

```bash
uv run python verify_qwen_mpp_chat.py https://<your-provider-url>
```
