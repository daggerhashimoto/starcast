# Starcast seller node and plugin guide

`packages/starcast-node` (`starcast-node`) runs in front of a local model server or hosted inference API, advertises signed offers to a directory, handles `STARCAST_E2EE_V1` decryption and receipt signing, and settles channels on Stellar.

- Protocol wire formats and metering: [SPEC.md](SPEC.md)
- Directory tunnel framing and default seller policy: [ARCHITECTURE.md](ARCHITECTURE.md)
- Contract settlement rules: [CONTRACTS.md](CONTRACTS.md)
- Interactive setup via CLI: [cli/README.md](../cli/README.md)

---

## 1. Secrets and configuration

The seller's Stellar secret key (`S...`) never goes in the config file. `readSellerSecret` reads `STARCAST_NODE_SECRET` first, then `STARCAST_NODE_SECRET_FILE` (which must be a private file readable only by the owner). `readNodeConfig` rejects any top-level key matching `secret`, `private_key`, or `seed`, and `createPlugin` rejects any plugin entry containing `api_key` (use `api_key_env` instead).

### `config.json` schema

```json
{
  "chain": "stellar-testnet",
  "rpc_url": "https://soroban-testnet.stellar.org",
  "fallback_rpc_urls": [],
  "channels_contract": "CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S",
  "deposits_contract": "CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO",
  "directory_url": "https://directory.0ai.run",
  "allow_local_directory": false,
  "data_dir": "~/.starcast/node",
  "endpoint": { "mode": "tunnel" },
  "policy": {
    "min_reserve_stroops": "100000",
    "idle_close_sec": 600,
    "max_concurrent_turns": 32,
    "max_open_channels": 100,
    "max_waiting_opens": 10,
    "cancel_drain_ms": 4000,
    "max_uncounted_turns": 5
  },
  "plugins": [
    {
      "plugin": "vllm",
      "base_url": "http://127.0.0.1:8000/v1",
      "offerings": [
        {
          "service_id": "Qwen/Qwen3-8B",
          "pricing_nusd": { "input": 100, "cache_read": 20, "cache_write": 100, "output": 300 }
        }
      ]
    }
  ]
}
```

| Field | Required | Default / bounds | Notes |
| :--- | :--- | :--- | :--- |
| `chain` | no | `"stellar-testnet"` | `"stellar-testnet"` or `"stellar-mainnet"` |
| `rpc_url` | mainnet only | Testnet SDF RPC | Required when `chain == "stellar-mainnet"` |
| `fallback_rpc_urls` | no | none | Up to 8 backup Soroban RPC URLs |
| `channels_contract` | yes | | `C...` address of `starcast-channels` |
| `deposits_contract` | yes | | `C...` address of `starcast-deposits` |
| `directory_url` | no | none | Omit for private direct-only testing |
| `allow_local_directory` | no | `false` | Allows loopback/private `directory_url` |
| `data_dir` | no | `~/.starcast/node` | Channel state base directory |
| `endpoint` | no | `{ "mode": "tunnel" }` | Or `{ "mode": "direct", "host": "127.0.0.1", "port": 8391, "public_url": "https://..." }` |
| `policy.min_reserve_stroops` | no | `"100000"` | Decimal string (`i128`) |
| `policy.idle_close_sec` | no | `600` | `30..=86400` seconds |
| `policy.max_concurrent_turns` | no | `32` | `1..=10000` |
| `policy.max_open_channels` | no | `100` | `1..=720` (capped by max contract close timeout) |
| `policy.max_waiting_opens` | no | `10` | `1..=100` |
| `policy.cancel_drain_ms` | no | `4000` | `0..=60000` ms |
| `policy.max_uncounted_turns` | no | `5` | `1..=1000` |
| `plugins` | yes | | 1 to 32 plugin entries |

---

## 2. Built-in plugins

Every built-in plugin targets a public inference protocol (`packages/starcast-node/src/plugins/index.ts`):

| `plugin` | Local allowed by default | Health check | Queue metric (`/metrics`) | Lists models (`/models`) | Wire dialect |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `vllm` | yes | `GET /health` | `vllm:num_requests_waiting` | yes | OpenAI Chat (`continuous_usage` default `true`) |
| `sglang` | yes | `GET /health` | `sglang:num_queue_reqs` | yes | OpenAI Chat |
| `ollama` | yes | `GET /api/version` | none | yes | OpenAI Chat |
| `openai-compat` | no (`allow_local` required) | `GET <base_url>/models` | none | no | `api: "chat"` (default) or `"responses"` |
| `anthropic-compat` | no (`allow_local` required) | `GET <base_url>/models` | none | no | Anthropic Messages (`anthropic_version`, default `2026-10-21`) |
| `external-http` | yes | `GET <base_url>/plugin/health` | reported by plugin | `GET /plugin/manifest` | Starcast external plugin HTTP contract |

### Plugin options and offering fields

- Common plugin fields: `base_url` (max 512 chars), `api_key_env` (optional env var name), `auth_header` (`"bearer"` default or `"x-api-key"`), `allow_local` (also enabled globally by `STARCAST_ALLOW_LOCAL_UPSTREAMS=1`).
- `openai-compat` options: `api` (`"chat"` or `"responses"`), `max_tokens_field` (`"max_tokens"` default or `"max_completion_tokens"`), `continuous_usage` (`boolean`).
- `anthropic-compat` option: `anthropic_version` (sent as `anthropic-version` header).
- Each entry in `offerings` (up to 64 per plugin):
  - Required: `service_id`, `pricing_nusd` (`input`, `cache_read`, `cache_write`, `output`, plus optional `long_context_threshold` and `long_context`).
  - Optional: `upstream_model` (defaults to `service_id`), `aliases` (up to 16), `protocols` (defaults to all three buyer protocols), `context_length` (required when the server does not report `max_model_len`), `max_output_tokens` (defaults to `min(16384, context_length)`), `supports_tools`, `supports_reasoning`, `hardware_hint` (`gpu`, `vram_gb`, `quantization`).
- Local GPU detection: when `base_url` resolves to a local host, `ModelServerPlugin` queries `nvidia-smi` (5-second timeout) to populate default `hardware_hint` and `vram_free_mb`.

### Upstream HTTP safety (`packages/starcast-node/src/plugins/upstream.ts`)

- All upstream requests use `redirect: "error"` and send `user-agent: starcast-node/0.1`. Status probes time out after 5 seconds.
- Private/loopback hosts are rejected for `openai-compat` and `anthropic-compat` unless `allow_local: true` or `STARCAST_ALLOW_LOCAL_UPSTREAMS=1` is set; cloud metadata addresses are never allowed.
- Error messages are scrubbed of the configured API key and common secret patterns (`Bearer ...`, `sk-...`, `xai-...`, `AIza...`) and truncated to 300 characters before logging. Only `400`, `413`, and `422` validation errors are returned to buyers; `429` returns `"The model server is busy"` (retryable), and other upstream errors return a generic failure message.

---

## 3. External HTTP plugin contract (`external-http`)

Any process in any language can plug into `starcast-node` by serving three HTTP endpoints under `base_url`:

### `GET /plugin/manifest`

Returns `200 application/json`:

```json
{
  "plugin_version": "1",
  "offerings": [
    {
      "service_id": "my-model",
      "aliases": [],
      "protocols": ["openai-chat", "openai-responses", "anthropic-messages"],
      "modality": "text",
      "verification_tier": "community",
      "context_length": 32768,
      "max_output_tokens": 8192,
      "pricing_nusd": { "input": 100, "cache_read": 20, "cache_write": 100, "output": 300, "long_context_threshold": 0 },
      "tee_attestation_url": null
    }
  ]
}
```

Up to 64 offerings, each validated against the manifest `OfferingSpec` rules in [SPEC.md](SPEC.md).

### `GET /plugin/health`

Returns `200 application/json`:

```json
{ "ok": true, "queue_depth": 0, "vram_free_mb": 16384 }
```

`vram_free_mb` is optional.

### `POST /plugin/infer`

Accepts a `CanonicalInferRequest` JSON body (max 16 MiB) and streams `PluginEvent` JSON objects as either `application/x-ndjson` or `text/event-stream`:

1. Zero or more `delta` events (`text`, `reasoning`, `reasoning_signature`, or `tool_call`).
2. One or more monotonic `usage` events (`input_tokens`, `cache_read_tokens`, `cache_write_tokens`, `output_tokens`, `reasoning_tokens`).
3. Terminal `done` event (`finish_reason`, optional `enclave_sig`).

If generation fails before `done`, send `{"type":"error","error":{"message":"...","retryable":true}}` and end the stream. Ending the stream without `done` or emitting malformed events is treated as a retryable plugin error and produces no bill.

Authentication: set `api_key_env` on the plugin config so `starcast-node` sends `Authorization: Bearer <token>` (or `x-api-key` if `auth_header: "x-api-key"`). TypeScript plugins can wrap any `SellerPlugin` with `createPluginServer(plugin, { token })`, which compares bearer tokens in constant time using `timingSafeEqual(sha256(header), sha256("Bearer " + token))`.

---

## 4. Channel persistence on disk

`FileChannelStore` (`packages/starcast-node/src/store.ts`) isolates state per contract and seller identity under:

```text
<data_dir>/<channels_contract_id>/<seller_stellar_address>/
```

- Directory permissions are forced to `0700`; every file is written to a random `.tmp` path with mode `0600`, `fsync`'d, and atomically renamed into place. Writes for a given `channel_id` are serialized in order.
- `<channel_id>.opening.json`: persisted **before** submitting `open_channel` on-chain so an interrupted open is still discovered and settled on restart.
- `<channel_id>.json`: active channel state (`buyer`, `buyerPkHex`, `reservedStroops`, `expiryLedger`, `cumulativeNusd`, `lastSeq`, `unpaid` receipts with their `encrypted` flag, latest `voucher`, `recentRequests`, `lastUsedAt`, `closing`).
- `<channel_id>.refunded.json`: archived record when a channel was refunded on-chain before settlement; excluded from future active loads.
