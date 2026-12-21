# Starcast ML gateway

FastAPI streaming gateways for:
- **Tier A (`OPEN_TIER`, verifiable):** vLLM activation capture extension and Protocol 25 BN254 Poseidon2 prover for Model Slot #3 (`Qwen/Qwen3-30B-A3B-Instruct-2507`).
- **Tier B (`UNVERIFIED_RELAY`, multi-model):** Amazon Bedrock ConverseStream relay serving allowlisted models in the project's selected Region (`eu-north-1`) over the same Stellar Protocol 30 MPP payment channel wire protocol (without `opml-judge` fraud proofs).

## Files

- `colab_qwen30b_vllm_server.py`: Tier A HTTP 402 and SSE MPP gateway supporting multi-turn chat, channel-scoped cumulative Ed25519 vouchers, mid-chat top-ups, early stop, and 48-layer Poseidon2 dispute bundles.
- `bedrock_relay_server.py`: Tier B (`UNVERIFIED_RELAY`) Amazon Bedrock ConverseStream multi-model MPP gateway (`eu-north-1`).
- `bedrock_catalog.py`: Curated allowlist of verified `eu-north-1` ON_DEMAND foundation models and `eu.*` cross-Region inference profiles, with alias/ID resolution and env/JSON override support.
- `mpp_wire.py`: Shared pure-Python Starcast MPP wire helpers (120-byte `BTSR_MPP_VOUCH_1` preimage, `STARCAST_RESP_V2` hashing, Ed25519 verification).
- `bs_vllm_ext.py`: vLLM worker extension (`--worker-extension-cls bs_vllm_ext.BitSorobanHookExtension`) that runs a 1-pass causal trace on live GPU weights via `/collective_rpc` to extract exact 2,048-dim layer inputs.
- `poseidon2_bn254.py`: Reference BN254 Poseidon2 hash and Merkle verifier matching `contracts/opml-judge` bit for bit.
- `test_mpp_server.py`: Local CPU integration test suite for Tier A (`MPP_MOCK_MODE=1`).
- `test_bedrock_relay_server.py`: Offline unit and integration test suite for Tier B Amazon Bedrock relay.
- `verify_qwen_mpp_chat.py`: Live multi-turn gateway verification script for a running GPU provider URL.

## Run local CPU tests

No GPU, model weights, or live AWS calls are required.

```bash
uv sync
uv run python test_mpp_server.py
uv run python test_bedrock_relay_server.py
```

## Run the Amazon Bedrock Tier B relay

Offline mock mode:

```bash
MPP_MOCK_MODE=1 uv run python bedrock_relay_server.py --host 127.0.0.1 --port 8090
```

Live AWS Bedrock (`eu-north-1`, using `aws login` profile `starcast`):

```bash
AWS_PROFILE=starcast STARCAST_BEDROCK_REGION=eu-north-1 \
  uv run python bedrock_relay_server.py --host 127.0.0.1 --port 8090
```

Optional environment variables:
- `STARCAST_BEDROCK_DEFAULT_MODEL`: default alias or Bedrock model ID (default: `gpt-oss-120b`)
- `STARCAST_BEDROCK_MODELS`: comma-separated subset of allowlisted aliases/IDs
- `STARCAST_BEDROCK_MODELS_FILE`: JSON file overriding the curated model catalog
- `STARCAST_BEDROCK_PROMPT_CACHING=1`: opt-in Bedrock `cachePoint` insertion on supported models above minimum prefix token thresholds

## Start vLLM for a live gateway

Tool calling needs two vLLM flags. Without them vLLM answers HTTP 400 to requests that carry `tools`, unless `tool_choice` is `"none"`.

```bash
PYTHONPATH=. VLLM_SERVER_DEV_MODE=1 vllm serve stelterlab/Qwen3-30B-A3B-Instruct-2507-AWQ \
  --max-model-len 65536 \
  --enable-prefix-caching \
  --worker-extension-cls bs_vllm_ext.BitSorobanHookExtension \
  --enable-auto-tool-choice \
  --tool-call-parser hermes
```

- `--enable-auto-tool-choice --tool-call-parser hermes` turns on tool calling.
- `VLLM_SERVER_DEV_MODE=1` exposes `/collective_rpc`, which the gateway uses to capture activations.

The gateway sends vLLM a small tool request at startup and reports the result as `supports_tools` in `/api/mpp/info`. While that fails, it refuses tool requests with HTTP 400 (`tools_unsupported`) before any payment and tries again at most every 10 seconds.

## Verify a live GPU gateway

```bash
uv run python verify_qwen_mpp_chat.py https://<your-provider-url>
```
