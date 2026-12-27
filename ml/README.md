# Starcast relay

A FastAPI gateway in front of hosted models: direct APIs (OpenAI, Anthropic, xAI, DeepSeek, Google Gemini and hosts of open models), your own OpenAI-compatible servers, and Amazon Bedrock. The web app's free replies and web search come from it.

**The relay is not end-to-end encrypted.** It reads every prompt and passes it on to the provider of the model. Requests that only the seller can read go through a directory to a seller node, in `packages/`.

## Files

- `bedrock_relay_server.py`: The relay. `tier_b_relay_server.py` starts it under a name that does not say Bedrock.
- `relay_upstreams.py`: Hardened `httpx.AsyncClient` SSE streaming adapters (`OpenAIResponsesUpstream`, `OpenAICompatUpstream`, and `AnthropicMessagesUpstream`), SSRF/redirect URL validation, and secret-scrubbing error translation.
- `bedrock_catalog.py`: Curated allowlist and USDC margin pricing for direct first-party lab presets (OpenAI, Anthropic, xAI, DeepSeek, Gemini), custom OpenAI-compatible models, and verified `eu-north-1` Bedrock models (`on_demand` + `eu.*`), with env-key auto-discovery and JSON override support.
- `free_tier.py`: Free replies: daily counts for guests and wallets, spending caps, and the reply stream itself, which has no channel, lease or voucher.
- `web_search.py`: Web search for free replies: the `web_search` tool, the guard that keeps secrets and attached files out of queries, the client of the `starcast-search` service, and the checks on what the service sends back.
- `mpp_wire.py`: What the relay needs besides models: signed messages, reply hashes, Ed25519, reads from the ledger, size limits, CORS and the cleaning of error texts.
- `test_mpp_wire.py`: Offline tests for `mpp_wire.py`.
- `test_bedrock_relay_server.py`: Offline unit and integration tests for the relay.
- `test_relay_upstreams.py`: Offline unit and live local HTTP/SSE integration test suite for direct-API upstreams (OpenAI-compat, Anthropic `2026-10-21`, mixed-lab Unified Vault leases, SSRF/redirect/secret hardening).
- `test_final_charge.py`: Offline tests for the relay's final charge (input and hidden thinking), in channel and vault mode, using the vectors in `testdata/final-charge-vectors.json`.
- `test_free_tier.py`: Offline tests for free replies.
- `test_web_search.py`: Offline tests for the search client, its error handling, the query guard, tool-call parsing, search limits and costs, and prompt-injection stripping.
- `vault_test_kit.py`: A made-up vault and buyer that several of these tests share.

## Run the tests

They need no GPU, API key or AWS account. From the repository root, `make check-ml` runs all of them.

```bash
uv sync
uv run python test_mpp_wire.py
uv run python test_bedrock_relay_server.py
uv run python test_relay_upstreams.py
uv run python test_final_charge.py
uv run python test_free_tier.py
uv run python test_web_search.py
```

## Run the relay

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
- `MPP_FINAL_CHARGE`: whether replies end with a charge for input and hidden thinking. `off` (default), `optional` (only apps that agree to it pay it), or `required` (older apps are asked to update). Needs per-model prices, so a flat `MPP_PRICE_PER_TOKEN_STROOPS` keeps it off. See `docs/RELAY.md`.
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

With a search service set up, the relay offers the model a `web_search` tool on free replies (`tool_choice: "auto"`), as long as the caller has searches left for the day, sent no `tools` of their own, and no message of the user holds an attached file (`--- Attached file: ... ---`), however short and also earlier in the chat. Paid turns never get the tool, so their byte-bound receipts stay untouched.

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

## Paid replies

The relay can also be paid by the token, with the channels and vault leases of Starcast v1. The v2 apps do not pay that way: their paid requests go to seller nodes. The contracts, the clients and the Lease Coordinator for it are at the git tag `v1-final`, with their documentation.

| Variable | Purpose |
| :--- | :--- |
| `STARCAST_FREE_ONLY` | `1` refuses paid replies. Set it on a relay for the v2 apps. |
| `MPP_PROVIDER_ADDRESS` | The Stellar account that is paid. |
| `MPP_ALLOWED_TOKENS` | Comma-separated token contracts that a channel or vault may hold (default: Testnet USDC). The first is shown as `token_contract_id`. |
| `VAULT_CONTRACT_ID`, `VAULT_LEASE_SIGNER_PK_HEX` | Turn vault leases on. Until both are set, a live relay reports `supports_vault: false`. |
| `VAULT_PREV_LEASE_SIGNER_PK_HEX` | Also accept leases signed before the Coordinator's key changed. |
| `VAULT_PROVIDER_SIGNER_SECRET_HEX` | Key that signs lease releases. For a `G...` account it must be that account's key. |
| `VAULT_COORDINATOR_TOKEN` | Lets the Coordinator ask for releases. |

- **Totals live in memory.** Run one relay process per account. After a restart, a buyer goes on by sending `prior_voucher`.
- **The relay does not settle.** It keeps the last voucher of each lease only in memory (`VAULT_LEASES`), and its operator has to claim on the ledger in time.
