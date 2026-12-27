# Starcast CLI

Standalone pay-per-token AI streaming CLI built with `@stellar/stellar-sdk@17.4.0` and Node 22.12+.

## Install and test

```bash
npm install
npm test
```

`npm test` verifies v1 (120-byte `BTSR_MPP_VOUCH_1`) and v2 (184-byte network/contract domain-separated `BTSR_MPP_VOUCH_2`) preimage parity between Node, Soroban, and Python, tests the client-side Secret and PII Guard, and runs end-to-end HTTP 402, SSE streaming, Ed25519 voucher, Tier B relay settlement, and bait-and-switch dispute suites against `ml/colab_qwen30b_vllm_server.py` and `ml/bedrock_relay_server.py` in local CPU mock mode (`MPP_MOCK_MODE=1`). The vault suite brings its own contract, Coordinator, and gateways, and checks every message against `contracts/mpp-vault/testdata/vault-vectors.json`.

`npm run test:v2` runs only the tests of `init`, `sell`, `proxy` and `vault`. One of them compares the CLI's copy of the v2 protocol with `@starcast/protocol`, so run `npm install && npm run build` in `packages/starcast-protocol` first. The CLI itself does not need that package.

## Quick start

Both commands work on Stellar Testnet, with test money, and can be run again: what is done already is left alone.

```bash
# Buy: makes a wallet, gets test XLM, adds the USDC trustline, deposits up to 5 test USDC, and prints
# the commands that point Claude Code, Cursor, Codex or an OpenAI SDK at the local encrypted proxy
starcast init

# Sell: finds Ollama, LM Studio, vLLM or SGLang on this machine, makes a seller key, writes the config
# and starts the seller node. No port has to be open
starcast sell
```

- **Wallet:** `init` uses `--wallet`, `STARCAST_WALLET_SECRET`, `~/.starcast/client.key` or `~/.starcast/testnet-wallet.json`, in that order, and makes `client.key` (readable only by you) if there is none. `vault` and `proxy` use the same one. No secret key is ever printed.
- **Test USDC:** if the directory has no faucet, `init` shows your address and a link to Circle's. Get some there and run it again.
- **Deposit:** `--deposit <usdc>` deposits exactly that much, each time it is passed. Without it, `init` deposits only if there is no deposit yet.
- **Selling an API:** `starcast sell --backend openai-compat --base-url <url> --api-key-env <NAME> --model <id> --price-in <nusd> --price-out <nusd>`. Prices are in nanodollars per token, so 100 is $0.10 per million. The config holds the variable's name, not the key.
- **The seller node** is a package of its own, `@starcast/node`. `starcast sell` runs the one it finds in this repository or on the `PATH`, and never downloads it. In a checkout, build it first with `npm install && npm run build` in `packages/starcast-protocol`, `packages/starcast-directory` and `packages/starcast-node`, in that order.
- **Look first:** `starcast sell --dry-run` prints the config and does nothing else. `--write-only` writes the files and prepares the account, but does not start. `--non-interactive` asks nothing, in both commands.
- **Mainnet:** `--chain stellar-mainnet` never sends or deposits anything. `starcast sell` keeps a key of its own for it in `~/.starcast/node/seller-mainnet.secret`, and starts a saved Mainnet config only with this option or after a yes. `vault` and `proxy` do not run there yet.

## `proxy` and `vault`

`starcast proxy` takes OpenAI (`/v1/chat/completions`, `/v1/responses`) and Anthropic (`/v1/messages`) requests on `http://127.0.0.1:8377` and picks a seller from a directory for each one. All sellers are paid from one deposit, which `starcast vault` manages. `starcast init` sets up both and prints the full `proxy` command.

```bash
starcast vault deposit 5      # USDC; also lets the channels contract reserve parts of it for sellers
starcast vault status         # the deposit and the open channels
starcast proxy --directory https://directory.0ai.run --channels-contract C... --mode cheapest
starcast vault close          # ask the sellers to settle now
starcast vault withdraw       # take back what is not reserved
```

`starcast --help` lists all options. These two commands were called `v2-proxy` and `v2-vault` until they became the default, and the old names still work. The commands that were called `proxy` and `vault` before are now `v1-proxy` and `v1-vault`; if an old command line is used with the new names, the CLI says so and does nothing.

## V1 commands

These pay one provider per payment channel, or many from the first vault contract.

```bash
# Check provider status and compare weights_root against opml-judge v2 on Stellar Testnet
node dist/index.js info

# Verify v1 (120B), v2 (184B) & vault preimages and Ed25519 signatures locally
node dist/index.js check-voucher

# Stream an honest prompt over a Testnet MPP channel funded with 2 USDC
# (without --wallet: a new wallet gets test XLM from Friendbot and swaps it for 50 USDC)
node dist/index.js stream \
  --budget 2 \
  --max-tokens 128 \
  --prompt "Explain Stellar Protocol 30 payment channels in 3 bullets."

# Simulate a rogue host, bisect 48 layers in 5 rounds, slash a 10 USDC stake on Testnet, and refund 100%
node dist/index.js stream \
  --budget 2 \
  --max-tokens 96 \
  --simulate-fraud \
  --prompt "Audit a Soroban transfer function missing require_auth()."

# Stream via a Tier B Amazon Bedrock multi-model relay (`UNVERIFIED_RELAY`)
node dist/index.js stream \
  --provider http://127.0.0.1:8090 \
  --model claude-sonnet-4-6 \
  --budget 2 \
  --max-tokens 128 \
  --prompt "Summarize Stellar Protocol 30 MPP channels."

# Inspect an existing channel on Stellar Testnet
node dist/index.js channel --id 10

# Start a drop-in OpenAI-compatible local MPP proxy backed by 1 Stellar channel
node dist/index.js v1-proxy --budget 5 --port 8080

# Same, but pay any number of Tier A and Tier B hosts from 1 vault balance
node dist/index.js v1-proxy --vault --budget 5 \
  --provider https://tier-a.example,https://tier-b.example

# Get the deposit of an expired channel back, or finish a close already under way
node dist/index.js refund --id 10
```

## OpenAI-compatible local proxy (`v1-proxy`)

Point stock OpenCode (`v2.6.4`), any OpenAI SDK, or `curl` at `http://127.0.0.1:8080/v1` (no API key required on loopback, or pass `OPENAI_API_KEY=starcast`). The proxy opens one Stellar MPP channel on the first completion (or at startup with `--eager-open`), streams text and OpenAI `tool_calls` across turns at zero gas per token, enforces the Secret and PII Guard before forwarding, and stops accepting turns on shutdown (`Ctrl+C`) or `POST /v1/mpp/close`. When `--provider-wallet` is supplied, shutdown submits `cooperative_close` on-chain; against an external provider, shutdown stops the local proxy and reports `pending_provider_close` with the channel ID and `expiry_ledger`. If the provider never settles, `starcast refund --id <n>` returns the full deposit after that ledger.

```bash
curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer starcast" \
  -d '{"model":"starcast","stream":true,"messages":[{"role":"user","content":"Explain Soroban payment channels."}]}'
```

### Stock OpenCode (`v2.6.4`) setup

Drop this `opencode.json` into your project directory (or `~/.config/opencode/opencode.json`), start `starcast v1-proxy --budget 5 --port 8080` in one pane, and run `opencode` in another (legacy v1 `provider` / `npm: "@ai-sdk/openai-compatible"` / `options` configs also work):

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

For a reasoning model, add `"reasoning": { "supported": true, "effort": ["low", "medium", "high", "xhigh"] }` to its `capabilities`. OpenCode then offers each effort as a variant, for example `starcast/gpt-6.2-sol#high`.

### What clients can send

- **Supported:** `system`/`developer`, `user`, `assistant` (including `content: null` + `tool_calls`), `tool` (`tool_call_id`, string or multipart text), `tools` (`type: "function"`), `tool_choice` (`"auto"`, `"none"`, `"required"`, or named function), `parallel_tool_calls`, `temperature`, `top_p`, `stop` (1 to 4 sequences), `reasoning_effort` (`low`, `medium`, `high`, `xhigh` or `max`; `auto` leaves it to the model), `stream` (JSON and SSE with `delta.tool_calls` and `stream_options.include_usage`), and `max_tokens` / `max_completion_tokens` clamped to the provider's advertised cap (`4096` by default on Tier A, `128000` on the Tier B relay) and to each model's own `max_output_tokens`.
- **Thinking:** A Tier B model's thinking arrives as `reasoning_content` (`delta.reasoning_content` when streaming), apart from the answer in `content`. It is billed like the rest of the reply, and the receipt's `response_hash` covers both.
- **Input and hidden thinking:** A relay may add one final charge to a reply for its input, cached input and the thinking it does not show (`docs/SPEC.md`, "Final charge for relay replies"). The proxy agrees only to the rates the relay published, works the charge out again from its own numbers, and logs one `[charge]` line per reply. A reply you stop, or whose connection drops, still owes this charge. If anything does not add up, it pays for the text that arrived and stops using that host. `--max-price` limits the output rate, and no published input rate may be above it, except that a very long prompt can have rates up to 10 times higher. `starcast stream` never pays a final charge.
- **Refused without billing:** legacy `functions`/`function_call`, `n` above 1, non-`"text"` `response_format`, and image/audio content parts return HTTP `400`. Request bodies above `8 MiB` return HTTP `413` (`payload_too_large`). Prompts exceeding the model context window return HTTP `400` (`context_length_exceeded`) before SSE headers are sent so OpenCode auto-compaction triggers cleanly.
- **Anti-cheating guarantees:** The proxy rejects empty billed frames, whitespace-only padding floods, token counts above streamed UTF-8 bytes, malformed tool deltas, and `receipt.response_hash` mismatches against streamed text and canonical `tool_calls` (`\xffSTARCAST_RESP_V2\x00`), and halts mid-stream before final settlement if 1-character alphabetic word splitting is detected.

### Who can use the proxy

Every request can spend the channel deposit, and `POST /v1/mpp/topup` can spend USDC directly from the wallet. The proxy listens on `127.0.0.1` and refuses cross-origin requests from other websites (including arbitrary `localhost:*` ports and `*.localhost` subdomains) by default.

- `--cors-origin https://app.example` (alias: `--allow-origin`) explicitly allows a web origin to call the proxy. Exact same-origin requests are always allowed; with `--api-key`, strict loopback origins (`localhost`, `127.0.0.1`, `::1`, no `*.localhost`) are also allowed once authenticated.
- `--api-key <key>` makes clients send `Authorization: Bearer <key>`. It is required when `--host` is not a loopback address, and enables `POST /v1/mpp/topup`.
- `--allow-unauthenticated-topup` explicitly enables `POST /v1/mpp/topup` without `--api-key` on loopback; `--max-topup-usdc <usdc>` caps each top-up request (default `10` USDC). The old `--max-topup-xlm` flag is refused rather than read as USDC.
- `--max-price <units>` refuses providers advertising a higher per-token price (in units of 0.0000001 USDC; `10` is $1 per 1M tokens) before locking any deposit.
- `--allow-client-privacy-override` explicitly permits clients to bypass the Secret/PII Guard per request via `X-Starcast-Allow-Sensitive: true` (blocked by default).

### Tier B Amazon Bedrock multi-model relays (`UNVERIFIED_RELAY`)

When pointed at `ml/bedrock_relay_server.py`, `starcast info`, `starcast stream --model <alias>`, and `starcast v1-proxy --model <alias>` automatically discover the allowlisted Bedrock catalog (`GET /v1/models`), negotiate `voucher_version` (`2` 184B `BTSR_MPP_VOUCH_2` vs legacy `1` 120B `BTSR_MPP_VOUCH_1`), open `ChannelTier::UnverifiedRelay` channels via `open_relay_channel` (pass `--legacy-v1-contract` only for legacy v1 contracts), route per-request `model` fields over a single MPP channel, enforce per-model `max_output_tokens`, `price_per_token_stroops`, and `supports_tools`, support unilateral settlement via `--unilateral-relay` / `POST /v1/mpp/close {"unilateral_relay": true}` (`initiate_relay_close` -> `settle_channel`), surface `usage.prompt_tokens_details.cached_tokens`, skip `opml-judge` weight checks, and refuse `--simulate-fraud` and `POST /v1/mpp/dispute` cleanly.

### Wallets and secrets

All deposits, prices, stakes and bonds are in USDC (Circle's Testnet USDC, contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`). XLM pays only network fees and reserves. Wire fields such as `price_per_token_stroops` keep their names and count units of 0.0000001 USDC. Override the token with `--token-contract` (or `STARCAST_TOKEN_CONTRACT_ID`) together with `STARCAST_ASSET_CODE` and `STARCAST_ASSET_ISSUER`; the CLI checks that the contract is that asset's.

Before locking anything, the CLI compares the host's advertised `token_contract_id` (from `/api/mpp/info`, the 402 challenge, or the Coordinator's `/api/vault/info`) with its own token. A host in another token, or one that advertises none (an older gateway that charges in XLM), is refused and nothing is deposited.

Without `--wallet`, the proxy creates a Testnet wallet, funds it with test XLM through Friendbot, adds a USDC trustline and swaps XLM for 50 USDC in one transaction (paying at most 5 XLM per USDC), saves it to `~/.starcast/testnet-wallet.json` (readable only by you), and reuses it on the next run. Before each deposit it buys only what is missing. One proxy at a time can use that wallet; pass `--wallet` to run a second one.

Stakes and challenger bonds on `opml-judge` are USDC too: before staking or opening a dispute, the CLI refuses a judge whose `get_config` names another stake token and checks that the wallet holds the stake or bond.

A `--wallet` is never swapped for. It needs a USDC trustline and enough USDC; otherwise the CLI stops before opening or topping up and says how much is needed. On Testnet, swap test XLM for USDC on the Stellar DEX or use Circle's faucet.

Command-line flags are visible to other users in the process list. Use `STARCAST_WALLET_SECRET`, `STARCAST_PROVIDER_WALLET_SECRET`, and `STARCAST_PROXY_API_KEY` instead of the matching flags.

### Restarts, expiry, and interrupted replies

- A restart with the same wallet, provider, and model continues on the open channel instead of locking another deposit. If a crash left that channel's usage unclear, or the provider has raised its price since, the proxy opens a new one and logs what to do with the old one. `--resume-channel <id>` picks a channel, and `--new-channel` always funds a new one.
- Channels last about 24 hours (`--ttl-ledgers`, about 5 seconds each). Shortly before expiry the proxy stops spending and asks you to close.
- When a reply is cut off, the proxy settles on the gateway's token count if the difference could have been in transit (up to two voucher intervals, at least 16 tokens, shared by all cut-off replies until one completes). A request the gateway rejected adds nothing. Otherwise it stops and waits for `POST /v1/mpp/reconcile`.
- If the gateway restarted and forgot the channel, the proxy continues from the last reply that both sides confirmed. If it had already signed for part of a later reply, that channel can only be closed.
- A provider that sends nothing for 90 seconds is given up on (`--stream-timeout`). Keep it at 45 or more for relays with a final charge: they can take that long to answer while they bill a reply that was stopped.
- `Ctrl+C` gives a running reply 5 more seconds, then stops it and waits for what it costs. A relay with a final charge can take 45 seconds to say, and closing a channel whose relay has stopped answering can take over two minutes. A second `Ctrl+C` quits at once.

Management endpoints on the same local port:

- `GET /v1/models` returns the registered model slot and its anchored Poseidon2 weights root.
- `GET /v1/mpp/status` returns the live channel ID, lifecycle and settlement state, usage and settled USDC totals, remaining USDC, voucher sequence, and recorded turn trace roots.
- `POST /v1/mpp/topup` adds USDC (`{"extra_usdc": 2}`) on-chain, reads back the confirmed channel deposit, and syncs the gateway (or carries the updated balance into Turn 1 before the first turn). Pass `{"sync_only": true}` to retry only gateway synchronization after a confirmed on-chain top-up. After a failed top-up, repeating the same amount retries it and a different amount adds a new one; send your own `operation_id` to tell the two apart when the amounts match.
- `POST /v1/mpp/dispute` checks for an actual Poseidon2 trace discrepancy on the latest tampered turn (or `{"turn_index": N}`), returns a no-discrepancy result with zero contract calls if all layer hashes match, and otherwise runs interactive bisection and fraud resolution. When a provider has already initiated a `ClosingPending` close with an on-chain `opml_job_id`, the buyer can execute live `open_dispute`, `challenger_select_half`, `claim_timeout`, `resolve_single_row_fraud`, and `settle_channel` steps without `--provider-wallet` (returning `"awaiting_provider_commit": true` while waiting for the provider's `worker_commit_mid`). When the channel is still `Open` and `--provider-wallet` is omitted, it checks locally and answers `"disputed": false, "dry_run": true`.
- `POST /v1/mpp/reconcile` retries settling an interrupted reply and reports both token counts. `{"accept_tokens": N}` sets the channel's total to the amount you agree to pay, which cannot be less than what was already signed for. If the gateway counts a different total, the channel takes no more chats and can only be closed; `close_only_reason` in the status says why.
- `POST /v1/mpp/close` waits for any active turn to finish, blocks new turns, and runs `cooperative_close` when `--provider-wallet` is configured (or unilateral `initiate_relay_close` + `settle_channel` on Tier B when `{"unilateral_relay": true}` is passed), or reports `pending_provider_close` with `expiry_ledger` recovery details otherwise. With `--provider-wallet`, it refuses to pay for a turn flagged as tampered unless you send `{"accept_tampered": true}`; `Ctrl+C` never pays for one.

## One vault for many hosts (`v1-vault`, `v1-proxy --vault`)

A payment channel is tied to one provider. A vault (`contracts/mpp-vault`) holds one balance that pays any number of Tier A and Tier B hosts. A Lease Coordinator sets part of it aside for each host in a signed lease (0.5 USDC by default), and the CLI pays the host with vouchers against that lease. Moving to another host, or renewing a lease, sends no transaction.

```bash
# Only for your own vault: set both. Without these, the CLI uses the public Testnet vault and its Coordinator.
export VAULT_CONTRACT_ID=C...                                # or --vault-contract
export VAULT_COORDINATOR_URL=https://coordinator.example     # or --coordinator

starcast v1-vault open --budget 5                  # 5 USDC; prints the vault ID
starcast v1-vault status --vault-id 1
starcast v1-vault topup --vault-id 1 --amount 2    # USDC
starcast v1-vault withdraw --vault-id 1 --amount 1 # without --amount: everything that is free
starcast v1-vault exit --vault-id 1                # needs no Coordinator; cannot be undone
starcast v1-vault exit --vault-id 1 --finalize     # about 35 minutes later: collect the balance
```

`starcast v1-proxy --vault` reuses the wallet's open vault, or opens one with `--budget` on the first message. `--vault-id <id>` picks a vault. `--provider` takes a comma-separated list, and each request goes to the first host that has the requested `model`. The checks on clients, prompts, tokens, prices, and receipts are the same as in channel mode. Options that only apply to a channel, such as `--simulate-fraud`, are refused.

- **What it trusts:** The vault contract ID comes from the built-in default or from you, never from a host. The CLI reads the Coordinator's key from that contract and checks every lease and withdrawal ticket against it. A host with another vault contract, judge, network, or Tier A weights is refused at startup.
- **Renewal:** A lease is renewed when a fifth of it is left, when the host suggests it, when it is about to expire, or when it cannot cover a full-length reply. If that fails, the old lease is used up first.
- **Hosts that misbehave:** A host whose totals or receipt do not add up gets no signature for that message and is not paid again until you restart. A host that keeps refusing leases can tie up at most three mostly unused ones.
- **Withdrawing:** A full withdrawal first asks each host to give up its lease. What a host has earned stays locked until its claim deadline, and so does the whole lease of a host that is offline. The CLI lists both with the ledger at which they unlock.
- **Without the Coordinator:** A running lease keeps working. `v1-vault withdraw` fails and tells you how to exit. Exiting is final, so it only starts by itself if you pass `--exit-if-unreachable`, and then only when the Coordinator gives no answer twice. A refusal or a missing `--coordinator` never starts it.
- **Restarts:** Leases and the latest vouchers are saved in `~/.starcast/vault-state/` (readable only by you) before each voucher is sent. One process at a time can use a wallet's vault.

| Proxy route | What it does |
| :--- | :--- |
| `GET /v1/mpp/vault` | Balance, hosts, leases, and what can be withdrawn now |
| `POST /v1/mpp/vault/topup` | `{"extra_usdc": 2}`. Needs `--api-key` or `--allow-unauthenticated-topup`; capped by `--max-topup-usdc` |
| `POST /v1/mpp/vault/withdraw` | `{"amount_usdc": 1}`, or `{}` for everything. Needs `--api-key` or `--allow-unauthenticated-withdraw`. `"exit_if_unreachable": true` works like the flag |

## Privacy guard

Before transmitting any prompt to an Open Tier host, `starcast` scans locally for Stellar `S...` secret seeds, API keys (`sk-...`, `ghp_...`, `AKIA...`), PEM private keys, SSNs, and email addresses across messages, `tool_calls` arguments, and `role: "tool"` outputs. All `HIGH` severity secrets are blocked across every role; `MEDIUM` findings (email addresses) are blocked in `user` prompts and logged as a non-blocking warning in `system`, `assistant`, and `tool` outputs so git logs or `package.json` metadata do not stall coding agents. Pass `--allow-sensitive` only on non-sensitive public repos containing test fixtures.
