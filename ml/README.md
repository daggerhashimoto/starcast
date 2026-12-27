# Starcast ML gateway

FastAPI streaming gateways for:
- **Tier A (`OPEN_TIER`, verifiable):** vLLM activation capture extension and Protocol 25 BN254 Poseidon2 prover for Model Slot #3 (`Qwen/Qwen3-30B-A3B-Instruct-2507`).
- **Tier B (`UNVERIFIED_RELAY`, multi-model):** Multi-provider relay serving direct first-party frontier lab APIs (OpenAI, Anthropic, xAI, DeepSeek, Google Gemini), custom self-hosted OpenAI-compatible GPU servers, and/or Amazon Bedrock ConverseStream over the same Stellar Protocol 30 MPP payment channel and Unified Vault wire protocol (without `opml-judge` fraud proofs).

## Files

- `colab_qwen30b_vllm_server.py`: Tier A HTTP 402 and SSE MPP gateway supporting multi-turn chat, channel-scoped cumulative Ed25519 vouchers, mid-chat top-ups, early stop, and 48-layer Poseidon2 dispute bundles.
- `bedrock_relay_server.py` (and launcher alias `tier_b_relay_server.py`): Tier B (`UNVERIFIED_RELAY`) multi-provider MPP & Unified Vault gateway supporting direct lab APIs, custom OpenAI-compatible servers, and Amazon Bedrock ConverseStream.
- `relay_upstreams.py`: Hardened `httpx.AsyncClient` SSE streaming adapters (`OpenAIResponsesUpstream`, `OpenAICompatUpstream`, and `AnthropicMessagesUpstream`), SSRF/redirect URL validation, and secret-scrubbing error translation.
- `bedrock_catalog.py`: Curated allowlist and USDC margin pricing for direct first-party lab presets (OpenAI, Anthropic, xAI, DeepSeek, Gemini), custom OpenAI-compatible models, and verified `eu-north-1` Bedrock models (`on_demand` + `eu.*`), with env-key auto-discovery and JSON override support.
- `free_tier.py`: Free replies on the Tier B relay: daily counts for guests and wallets, spending caps, and the reply stream itself, which has no channel, lease or voucher.
- `web_search.py`: Web search for free replies: the `web_search` tool, the guard that keeps secrets and attached files out of queries, the client of the `starcast-search` service, and the checks on what the service sends back.
- `mpp_wire.py`: Shared pure-Python Starcast MPP wire helpers (voucher preimages, `STARCAST_RESP_V2` hashing, Ed25519, Soroban RPC reads), plus the vault wire formats and the lease rules both gateways share.
- `vault_coordinator.py`: Lease Coordinator for the unified vault (`mpp-vault`). Splits one on-chain vault into small per-host leases and signs instant withdrawals.
- `bs_vllm_ext.py`: vLLM worker extension (`--worker-extension-cls bs_vllm_ext.BitSorobanHookExtension`) that runs a 1-pass causal trace on live GPU weights via `/collective_rpc` to extract exact 2,048-dim layer inputs.
- `poseidon2_bn254.py`: Reference BN254 Poseidon2 hash and Merkle verifier matching `contracts/opml-judge` bit for bit.
- `test_mpp_server.py`: Local CPU integration test suite for Tier A (`MPP_MOCK_MODE=1`).
- `test_bedrock_relay_server.py`: Offline unit and integration test suite for Tier B Amazon Bedrock relay.
- `test_relay_upstreams.py`: Offline unit and live local HTTP/SSE integration test suite for direct-API upstreams (OpenAI-compat, Anthropic `2026-10-21`, mixed-lab Unified Vault leases, SSRF/redirect/secret hardening).
- `test_final_charge.py`: Offline tests for the relay's final charge (input and hidden thinking), in channel and vault mode, using the vectors in `testdata/final-charge-vectors.json`.
- `test_free_tier.py`: Offline tests for free replies.
- `test_web_search.py`: Offline tests for the search client, its error handling, the query guard, tool-call parsing, search limits and costs, and prompt-injection stripping.
- `test_vault_coordinator.py`: Offline tests for the vault wire formats and Coordinator, and the vault scenario that both gateway suites run.
- `verify_qwen_mpp_chat.py`: Live multi-turn gateway verification script for a running GPU provider URL.

## Run local CPU tests

No GPU, model weights, or live API/AWS calls are required.

```bash
uv sync
uv run python test_mpp_server.py
uv run python test_bedrock_relay_server.py
uv run python test_relay_upstreams.py
uv run python test_vault_coordinator.py
uv run python test_final_charge.py
uv run python test_free_tier.py
uv run python test_web_search.py
```

## Run the Tier B multi-provider relay (Direct APIs & Bedrock)

Offline mock mode:

```bash
MPP_MOCK_MODE=1 uv run python tier_b_relay_server.py --host 127.0.0.1 --port 8090
```

Live direct first-party lab APIs (zero AWS setup required — export whichever lab keys you have):

```bash
OPENAI_API_KEY=sk-... \
ANTHROPIC_API_KEY=sk-ant-... \
XAI_API_KEY=xai-... \
DEEPSEEK_API_KEY=sk-... \
GEMINI_API_KEY=AIza... \
  uv run python tier_b_relay_server.py --host 127.0.0.1 --port 8090
```

Live custom self-hosted OpenAI-compatible GPU server (vLLM / SGLang / Modal / RunPod):

```bash
STARCAST_CUSTOM_OPENAI_BASE_URL=https://my-gpu.example.com/v1 \
STARCAST_CUSTOM_OPENAI_MODELS="qwen3-coder=Qwen/Qwen3-Coder-Next" \
STARCAST_CUSTOM_OPENAI_API_KEY=optional-token \
  uv run python tier_b_relay_server.py --host 127.0.0.1 --port 8090
```

Live AWS Bedrock (`eu-north-1`, using `aws login` profile `starcast`):

```bash
AWS_PROFILE=starcast STARCAST_BEDROCK_REGION=eu-north-1 \
  uv run python bedrock_relay_server.py --host 127.0.0.1 --port 8090
```

Optional environment variables:
- `STARCAST_DIRECT_PROVIDERS`: comma-separated subset (`openai,anthropic,xai,deepseek,gemini,open-models,custom`), `all` (auto-detect from API keys), or `none` (disable direct-API auto-discovery)
- `STARCAST_BEDROCK_ENABLED`: `1` (hybrid mode alongside direct APIs), `0` (disable Bedrock), or `auto` (default: include Bedrock only when no direct API keys are active)
- `STARCAST_RELAY_DEFAULT_MODEL` / `STARCAST_BEDROCK_DEFAULT_MODEL`: default alias or upstream model ID
- `STARCAST_RELAY_MODELS` / `STARCAST_BEDROCK_MODELS`: comma-separated subset of allowlisted aliases/IDs
- `STARCAST_RELAY_MODELS_FILE` / `STARCAST_BEDROCK_MODELS_FILE`: JSON file overriding the curated catalog (use `api_key_env`, never raw `api_key`)
- `STARCAST_BEDROCK_PROMPT_CACHING=1`: opt-in prompt caching (`cachePoint` on Bedrock, `cache_control` on Anthropic)
- `STARCAST_ALLOW_LOCAL_UPSTREAMS=1`: opt-in to allow `127.0.0.1`/`localhost`/LAN custom OpenAI-compatible endpoints (cloud metadata hosts like `169.254.169.254` remain unconditionally blocked)
- `MPP_FINAL_CHARGE`: whether replies end with a charge for input and hidden thinking. `off` (default), `optional` (only apps that agree to it pay it), or `required` (older apps are asked to update). Needs per-model prices, so a flat `MPP_PRICE_PER_TOKEN_STROOPS` keeps it off. See `docs/SPEC.md`.
- `MPP_STOP_WAIT_SEC`: how long to read on for the provider's usage after a buyer stops or drops a reply that ends with a charge (default `30`, at most `40`, as apps give up on an answer after 45; anything but a number of 0 or more means the default). They owe the charge if the provider ends in that time. A longer wait covers longer replies, but you pay the provider for the text the buyer never gets.
- `ANTHROPIC_API_VERSION`: Anthropic Messages API version header (default `2026-10-21`; set `2023-06-01` for legacy `x-api-key` + sampling params)

## Offer free replies

A relay can give away a few replies a day, which its operator pays for. This is off unless you turn it on, and then only for models whose catalog entry has `free` limits. The seven hosted open models have them:

```bash
FEATHERLESS_API_KEY=rc_... \
STARCAST_FREE_TIER_ENABLED=1 \
STARCAST_CLIENT_IP_HEADER=cf-connecting-ip \
MPP_CORS_ALLOW_ORIGINS=https://your-starcast-domain \
  uv run python tier_b_relay_server.py --host 127.0.0.1 --port 8090
```

A visitor starts as a guest, counted by address. Signing a message with a wallet key moves them to a higher allowance, counted by key. The same models can still be paid for as usual. To try it offline, add `MPP_MOCK_MODE=1`.

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `STARCAST_FREE_TIER_ENABLED` | off | `1` turns free replies on. |
| `STARCAST_FREE_ONLY` | off | `1` turns free replies on and paid ones off, and lists only models with `free` limits. The daily cap then covers everything the relay can spend. Use it on Testnet, where anyone can get the test USDC that pays for replies. |
| `STARCAST_CLIENT_IP_HEADER` | none | The header in which your proxy or tunnel passes on the visitor's address, such as `cf-connecting-ip`. **Set it behind any proxy.** Without it all visitors share the proxy's address and one guest allowance. Name only a header that your proxy always sets itself, as visitors can send any other. |
| `STARCAST_FREE_DAILY_USD_CAP` | `3.00` | The most that all free replies of a UTC day may cost you. |
| `STARCAST_FREE_GUEST_DAILY_USD_CAP`, `STARCAST_FREE_WALLET_DAILY_USD_CAP` | `0.03`, `0.12` | The same for one guest or wallet, over all models. |
| `STARCAST_FREE_GUEST_DAILY_TURNS`, `STARCAST_FREE_WALLET_DAILY_TURNS` | per model | Replies a day per model, instead of the catalog's own numbers. |
| `STARCAST_FREE_GUEST_MAX_TOKENS`, `STARCAST_FREE_WALLET_MAX_TOKENS` | per model | Longest free reply, from 64 to 16384 tokens. |
| `STARCAST_FREE_RPM_PER_IP` | `12` | Free replies a minute from one address, wallets included. |
| `STARCAST_TURNSTILE_SECRET_KEY` | none | Ask Cloudflare Turnstile about guests. The web app has no Turnstile widget yet, so its guests would be refused. |

In a JSON catalog, add all four limits to a direct-API model: `"free": {"guest_daily_turns": 10, "guest_max_tokens": 1536, "wallet_daily_turns": 50, "wallet_max_tokens": 3072}`.

Limits to plan for:

- **The daily cap covers free replies only.** Paid ones cost you money at the provider too, and Testnet payments are worth nothing. Set `STARCAST_FREE_ONLY=1` if that isn't what you want.
- **The daily cap is the real limit.** Making a new wallet key costs nothing, so the wallet allowance keeps honest people in bounds but not determined ones. Those are held back only by the rate per address and the daily cap.
- **A proof names no relay.** A relay that receives one can use up that key’s free replies at other relays until the day ends. It can’t do anything else with it.
- **Counts live in memory.** Updating or restarting the relay process resets every guest/wallet daily reply count, daily search count, and the global daily USD spending cap (`STARCAST_FREE_DAILY_USD_CAP`) (active streams also disconnect). A mid-day restart therefore allows up to another full daily cap until midnight UTC. Run one relay process and schedule deploys during low-traffic windows.
- **Costs come from the catalog's prices.** Before a reply starts, its highest estimated cost is set aside, so replies at the same time can't overshoot a cap. It is replaced by the usage that the provider reports. Keep the prices current, and set a limit at the provider too.

### Web search for free replies

With a search service set up, the relay offers the model a `web_search` tool on free replies (`tool_choice: "auto"`), as long as the caller has searches left for the day and sent no `tools` of their own. Paid turns never get the tool, so their byte-bound receipts stay untouched.

- If the model answers directly, the reply streams as usual. No search runs and none is counted.
- If the model calls the tool (native OpenAI/Bedrock `tool_calls`, Gemma-4 `call:web_search{...}` or Hermes `<tool_call>`), the relay checks the queries, sends `event: status` while the search runs and `event: sources` when it is done, and asks the model again with the results in a nonce-fenced `<untrusted_web_results>` block. The model may search once more if searches are free.
- If the search fails or the searches run out, the model answers from what it knows.

Before a query leaves the relay, a guard refuses it if it holds a Stellar seed, an API key, a token, an email address, a card number, one of the relay's own secrets, or 40 or more characters copied from an attached file.

The searching itself is done by [`starcast-search`](https://github.com/kimbotai1337/starcast-search), which has its own repository, SearXNG setup and provider keys. The relay talks to it over HTTP (`POST /v1/search/stream` and `GET /v1/info`):

```bash
STARCAST_FREE_TIER_ENABLED=1 \
STARCAST_SEARCH_URL=http://127.0.0.1:8890 \
STARCAST_SEARCH_AUTH_TOKEN=<token of the search service> \
  uv run python tier_b_relay_server.py --host 127.0.0.1 --port 8090
```

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `STARCAST_SEARCH_URL` | unset (off) | Address of the search service. `STARCAST_SEARCH_SERVICE_URL` works too. Private addresses other than loopback need `STARCAST_ALLOW_LOCAL_UPSTREAMS=1`, and plain `http://` to them `STARCAST_ALLOW_INSECURE_HTTP_UPSTREAMS=1`. |
| `STARCAST_WEB_SEARCH_ENABLED` | unset | `1` turns search on without an address, at `http://127.0.0.1:8890`. `0` turns it off whatever else is set. |
| `STARCAST_SEARCH_AUTH_TOKEN` | none | Token that the search service expects. Never sent to browsers, and scrubbed from error text. |
| `STARCAST_SEARCH_SERVICE_MODE` | `agentic` | How thorough a search is: `fast`, `agentic` or `deep`. |
| `STARCAST_WEB_SEARCH_MAX_HOPS` | `2` | Most searches per reply, `1` or `2`. Always `1` if searches cost money. |
| `STARCAST_WEB_SEARCH_COST_USD` | `0` | Cost of one search in USD, counted toward `STARCAST_FREE_DAILY_USD_CAP` and the guest and wallet caps. Results that the service had cached cost nothing. The cost of a finished search is not refunded, even if the model fails afterwards. |
| `STARCAST_FREE_GUEST_DAILY_SEARCHES`, `STARCAST_FREE_WALLET_DAILY_SEARCHES` | `5`, `20` | Searches per guest and per wallet each day. Chat without search keeps working when they run out. |
| `STARCAST_WEB_SEARCH_MAX_RESULTS`, `STARCAST_WEB_SEARCH_MAX_CONTEXT_CHARS` | `5`, `10000` | Most sources (`1..8`), and most characters of them that the model gets (`500..16000`). |
| `STARCAST_WEB_SEARCH_PROVIDER_NAME`, `STARCAST_WEB_SEARCH_PRIVACY_URL` | from the service | Name and privacy policy that apps show. |

The relay no longer searches on its own. `STARCAST_WEB_SEARCH_PROVIDERS`, `STARCAST_SEARXNG_URL` and the Tavily, Exa and Brave keys now belong to the search service, and do not turn search on here.

## Accept unified vault payments

With a vault, a buyer deposits once and pays any host from it. The Coordinator signs a small lease for one host, and the buyer then streams on that lease across any number of chats. Both gateways accept a lease (`vault_lease`) or a channel (`channel_id`) on the same endpoints. `docs/VAULT_SPEC.md` has the full protocol.

Try it offline:

```bash
VAULT_MOCK_MODE=1 uv run python vault_coordinator.py --port 8095
# Copy lease_signer_pk_hex from http://127.0.0.1:8095/api/vault/info, then:
MPP_MOCK_MODE=1 VAULT_LEASE_SIGNER_PK_HEX=<pk> uv run python bedrock_relay_server.py --port 8090
```

In mock mode, `POST /api/vault/mock/register` with `{vault_id, client_ed25519_pk_hex, deposit_stroops}` stands in for `open_vault`.

### Coordinator settings

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `VAULT_CONTRACT_ID` | none | `mpp-vault` contract. Required live. |
| `VAULT_LEASE_SIGNER_SECRET_HEX` | none | Router key, as 64 hex characters or `S...`. Required live, random in mock mode. |
| `VAULT_PREV_LEASE_SIGNER_PK_HEX` | none | Previous Router public key, during a rotation. |
| `VAULT_JUDGE_CHALLENGE_WINDOW_LEDGERS` | none | Challenge window of the deployed `opml-judge`. Live Tier A leases are refused until it is set. |
| `VAULT_DEFAULT_LEASE_STROOPS`, `VAULT_MAX_LEASE_STROOPS` | `5000000`, same | Lease size when none is requested, and the largest allowed. |
| `VAULT_MAX_LEASE_TTL_LEDGERS`, `VAULT_CLAIM_GRACE_LEDGERS` | `360`, `60` | Must equal the contract's own configuration. |
| `VAULT_TRUSTED_PROVIDERS` | none | Hosts whose releases free headroom early: `G...`, or `C...=<public key hex>`. |
| `VAULT_PROVIDER_URLS` | none | `ADDRESS=https://...` for trusted hosts to call during a withdrawal. |
| `VAULT_COORDINATOR_TOKEN` | none | Bearer token for those calls. Set the same value on the gateways. |
| `MPP_ALLOWED_TOKENS` (older name `VAULT_ALLOWED_TOKENS`) | Testnet USDC contract | Comma-separated token contracts a channel or vault may hold; the first is advertised as `token_contract_id`. The gateways read it too. |
| `VAULT_MAX_CHALLENGE_WINDOW_LEDGERS` | `17280` | Longest vault challenge window hosts will wait out. |
| `STARCAST_VAULT_COORDINATOR_DB` | `~/.starcast/vault-coordinator.db` | SQLite file. Mock mode uses a temporary one. |
| `VAULT_CORS_ALLOW_ORIGINS` | localhost | Browser origins allowed to call the Coordinator. |

`OPML_JUDGE_ID`, `MPP_NETWORK_PASSPHRASE`, and `MPP_SOROBAN_RPC_URL` work as they do on the gateways.

### Gateway settings

| Variable | Purpose |
| :--- | :--- |
| `VAULT_CONTRACT_ID`, `VAULT_LEASE_SIGNER_PK_HEX` | Turn vault mode on. Until both are set, a live gateway reports `supports_vault: false`. |
| `VAULT_LEASE_SIGNER_SECRET_HEX` | Tier A gateway only: also serve the Coordinator (`/api/vault/*`) from this process, with the Coordinator settings above. |
| `VAULT_PREV_LEASE_SIGNER_PK_HEX` | Also accept leases signed before a Router key rotation. |
| `VAULT_PROVIDER_SIGNER_SECRET_HEX` | Key that signs lease releases. For a `G...` provider it must be that account's key. Without it, a live gateway cannot release leases early. |
| `VAULT_COORDINATOR_TOKEN` | Lets the Coordinator request releases. |

The token, challenge window, and claim grace settings above apply to gateways too. Live gateways and Coordinators always check vaults on-chain, even with `MPP_VERIFY_ONCHAIN=0`. In mock mode, `VAULT_VERIFY_ONCHAIN=1` turns the check on.

### Limits to plan for

- **A release is a promise, not a contract rule.** A host that released a lease can still claim up to its cap on-chain. Only list hosts you would trust with that in `VAULT_TRUSTED_PROVIDERS`.
- **Lease totals live in gateway memory.** Run one gateway process per provider address. After a restart, a buyer resumes by sending `prior_voucher`. Without it the gateway counts that lease from zero, and it also forgets which leases it released.
- **Back up the Coordinator database.** It is the only record of open leases. If it is lost, wait until every old lease has passed its claim deadline (about 35 minutes by default) before starting a new one.
- **Hosts still settle themselves.** The provider must claim on-chain before `expiry_ledger + claim_grace_ledgers`. The gateway does not do this yet. It keeps each lease's final voucher only in memory (`VAULT_LEASES`), and no endpoint exports it.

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
