# Starcast agent guide (`AGENTS.md`)

Starcast is a verifiable pay-per-token AI streaming stack on Stellar Protocol 30 ("Bell") and Protocol 25 ("X-Ray", native BN254 Poseidon2). It supports single-provider payment channels (`mpp-stream-channel`) and the multi-provider Unified Vault (`mpp-vault`).

This file defines repository layout, protocol and security invariants, offline verification commands, and the replicable live GPU plus Stellar Testnet end-to-end process for coding agents. Where workspace-level AWS rules exist in parent directories, project instructions here govern Starcast code while parent AWS project, Region, and spend-limit rules apply to live AWS operations.

---

## 1. Repository map and toolchains

| Path | Stack and toolchain | Role |
| :--- | :--- | :--- |
| `contracts/mpp-stream-channel/` | Rust `no_std`, `soroban-sdk 30.0.0`, `stellar-cli 30.0.1`, `wasm32v1-none` | One-way MPP payment channel contract (`Tier A` OPML-verified + `Tier B` unilateral relay settlement, 184B `BTSR_MPP_VOUCH_2`) |
| `contracts/mpp-vault/` | Rust `no_std`, `soroban-sdk 30.0.0`, `wasm32v1-none` | Multi-provider Unified Vault contract with Router-signed leases (`STARCAST_VLT_LS1`), buyer vouchers (`STARCAST_VLT_VC1`), instant withdrawals (`STARCAST_VLT_WD1`), off-chain provider releases (`STARCAST_VLT_RL1`), and trustless exit hatch. Canonical test vectors live in `contracts/mpp-vault/testdata/vault-vectors.json`. |
| `contracts/opml-judge/` | Rust `no_std`, `soroban-sdk 30.0.0`, Protocol 25 BN254 Poseidon2 | Interactive 5-6 round bisection and single-row INT8/INT4/ternary fraud judge with SAC token staking and slashing |
| `crates/starcast-math/` | Rust `no_std`, zero-float | Pure-integer checked linear kernels (`int8`, `int4`, ternary) shared by `opml-judge` |
| `ml/` | Python `3.11-3.12` via `uv`, FastAPI, `httpx`, `cryptography`, `boto3` | Tier A vLLM Qwen3 MPP gateway (`colab_qwen30b_vllm_server.py`), Tier B multi-provider relay (`bedrock_relay_server.py`, `tier_b_relay_server.py`, `relay_upstreams.py`, `bedrock_catalog.py`) supporting direct lab APIs (OpenAI, Anthropic, xAI, DeepSeek, Gemini), custom OpenAI-compatible servers, and Amazon Bedrock, SQLite-backed Unified Vault Lease Coordinator (`vault_coordinator.py`, `test_vault_coordinator.py`), shared channel and vault wire/XDR module (`mpp_wire.py`), Poseidon2 reference (`poseidon2_bn254.py`), vLLM worker hook (`bs_vllm_ext.py`) |
| `cli/` | TypeScript, Node `>=22.12`, `@stellar/stellar-sdk 17.4.0` | Standalone `starcast` CLI. V2 (`init`, `sell`, `proxy`, `vault`): `v2_*.ts`. V1 (`v1-proxy`, `v1-vault`, `stream`, `info`, `channel`, `refund`): `proxy.ts`, `session.ts`, `stream_validator.ts`, `stellar.ts`, `voucher.ts`, `vault.ts`, `vault_vectors.ts`, `mpp.ts`, `config.ts`, `pending_open_store.ts`. Both build on `shared/` (Soroban client, wallet, state files and locks, privacy guard, HTTP helpers); `index.ts` picks the command |
| `web/` | React 19, Vite 6, TypeScript, Playwright, `@stellar/stellar-sdk 17.4.0`, `@stellar/freighter-api` | Browser chat app, Stellar channel and Unified Vault management (`lib/vault.ts`, `lib/vaultChat.ts`, `lib/vaultDispute.ts`, `lib/useVault.ts`, `components/chat/VaultPanels.tsx`), USDC wallet setup and balance checks (`lib/payment.ts`), reply receipts, OPML dispute and settlement UI |
| `scripts/` | Python 3, Node `>=22.12` | Zero-float WASM bytecode auditor (`audit_wasm_no_floats.py`), Colab GPU gateway supervisor (`colab_qwen3_gateway.py`), fresh Testnet stack deployer (`deploy_testnet_stack.py`), live GPU plus Testnet E2E runner (`e2e_live_testnet.py`, `soroban_multiauth.mjs`), script unit tests (`test_live_scripts.py`), legacy channel demo (`demo_mpp_streaming_testnet.py`) |
| `docs/` | Markdown | Channel and OPML spec (`docs/SPEC.md`), Unified Vault spec (`docs/VAULT_SPEC.md`), measured WASM and GPU benchmarks (`docs/BENCHMARKS.md`) |

- **Companion Admin Control Panel (separate private repo).** `../starcast-admin` (`kimbotai1337/starcast-admin`) is an external operator control plane that discovers this repository via `STARCAST_REPO_ROOT` or relative sibling lookup. Keep admin panel code out of this repo.

---

## 2. Deployed Testnet vs. current source boundary

The public Testnet contracts were deployed from the current source in `contracts/` on 2026-12-22 and pay in USDC. Contracts deployed before that are retired:

- **Public Testnet IDs (built-in defaults):**
  - `mpp-stream-channel`: `CCS4YM2WB4MY3Q6HICSYKR6FQNZRNIBCPWY3RSDZY5Y6Y7PMWN74ZGNZ`
  - `opml-judge`: `CBBLMFOS4RBM6EQLGM5FFHCVUIXERIVB4TEQDA2EDODOHPGU2OXLKRGD` (anchored Slot #3 `Qwen3-30B-A3B` and Slot #4 `Huihui-Qwen3-14B`)
  - `mpp-vault`: `CDNXN6XYTAI4HCBGFPIP26IGDESYDWHJ4UUKXZTO6XMZFHZS7FBMNWLN` (the web app pays from it by default; its Coordinator runs on the public host, `https://starcast-gateway.0ai.run/api/vault/*`)
  - Payment token (USDC SAC): `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`
- **Retired Testnet IDs (native XLM, v1 vouchers):** channel `CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH` and judge `CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2`. Current clients pay only in USDC (see §3A) and refuse hosts that still charge in XLM. The web app replaces these two IDs in saved settings. They remain in test vectors as fixed inputs; do not change them there.
- **Current contract source (`contracts/`):** Uses atomic `__constructor` on all three contracts, enforces 184-byte `BTSR_MPP_VOUCH_2`, adds `ChannelTier` (`open_relay_channel` and `initiate_relay_close`), real SAC staking in `opml-judge`, `worker_commit_mid(..., mid_layer_proof)`, `claim_timeout`, and the `mpp-vault` contract.
- **Backward compatibility:** ML gateways default to `MPP_VOUCHER_VERSION=2` and support `MPP_VOUCHER_VERSION=1` for live v1 deployments. CLI, Web, and scripts auto-negotiate `voucher_version` (`1` vs `2`) from `/api/mpp/info` and `402` challenges and default missing XDR `tier` fields to `OpmlVerified`. The public defaults are v2 since 2026-12-22; keep the negotiation so chats opened on the retired v1 contracts can still settle.
- **Ephemeral live E2E deployments:** `make deploy-testnet` deploys fresh `opml-judge`, `mpp-stream-channel`, and `mpp-vault` instances and writes their IDs to `~/.starcast/live-e2e/deployment.json` (outside git). Never hardcode ephemeral test contract IDs into committed defaults.

---

## 3. Hard protocol and security invariants

### A. Cross-layer wire parity (must stay bit-for-bit identical)
Update channel wire changes in lockstep across `contracts/mpp-stream-channel/src/lib.rs`, `ml/mpp_wire.py`, `cli/src/{voucher,stellar}.ts`, `web/src/lib/{mpp,stellar}.ts`, `../starcast-admin/shared/stellarCli.ts`, and `docs/SPEC.md`. Update vault wire changes in lockstep across `contracts/mpp-vault/src/lib.rs`, `contracts/mpp-vault/testdata/vault-vectors.json`, `ml/mpp_wire.py`, `ml/vault_coordinator.py`, `cli/src/{vault,vault_vectors}.ts`, `web/src/lib/vault.ts`, `../starcast-admin/shared/stellarCli.ts`, and `docs/VAULT_SPEC.md`.

- **v2 channel voucher preimage (`BTSR_MPP_VOUCH_2`, 184 bytes BE):**
  `b"BTSR_MPP_VOUCH_2"` (16B) || `network_id` (`SHA-256(network_passphrase)`, 32B) || `channel_contract_id_32` (raw 32B contract hash, 32B) || `channel_id` (`u64`) || `voucher_seq` (`u64`) || `cumulative_tokens` (`u64`) || `cumulative_amount` (`i128`) || `trace_root` (32B) || `response_hash` (32B).
- **Unified Vault wire preimages (big-endian, verified against `contracts/mpp-vault/testdata/vault-vectors.json`):**
  - `STARCAST_VLT_LS1` (152 bytes): Router-signed lease ticket binding vault, provider XDR hash, `lease_id`, `tier`, `cap_stroops`, and `expiry_ledger`.
  - `STARCAST_VLT_VC1` (224 bytes): Buyer-signed cumulative vault voucher binding lease, `voucher_seq`, `cumulative_tokens`, `cumulative_amount`, `model_slot`, `trace_root`, and `response_hash`.
  - `STARCAST_VLT_WD1` (116 bytes): Router-signed instant-withdraw ticket.
  - `STARCAST_VLT_RL1` (144 bytes): Off-chain provider lease release signed by the provider to unlock unused headroom immediately.
  - `STARCAST_VLT_AUTH1`: HTTP authentication signature sent by clients to Coordinator `/api/vault/*` endpoints.
  - Verify all channel and vault vectors with `cargo test`, `uv run --frozen python test_vault_coordinator.py`, and `node cli/dist/index.js check-voucher`.
- **Channel tiers (`ChannelTier` as `ScVal::U32`):** `OpmlVerified = 0` (Tier A), `UnverifiedRelay = 1` (Tier B).
  - Note the argument order difference: `open_channel(..., model_slot, deposit, price_per_token, ...)` vs. `open_relay_channel(..., deposit, price_per_token, model_slot, ...)`.
  - `initiate_close` is strictly Tier A (`InvalidChannelTier = 29` on Tier B); `initiate_relay_close` is strictly Tier B (`InvalidChannelTier = 29` on Tier A).
- **Canonical response hash:** Plain-text turns use `SHA-256(utf8(strip(text)))`. Tool-call turns use `STARCAST_RESP_V2` (`0xff || "STARCAST_RESP_V2" || 0x00 || ...`) as defined in `docs/SPEC.md`.
- **Payment token (USDC):** Deposits, prices, budgets, Tier A stakes and challenger bonds are in Circle's Testnet USDC (SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, asset `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`); XLM only pays network fees and reserves. Amount fields keep their `_stroops` names and count units of 0.0000001 USDC. Hosts and clients must check the payment token before serving or depositing: gateways and the Vault Coordinator advertise `token_contract_id` (and `asset_code`) in `/api/mpp/info`, 402 challenges and `/api/vault/info`, and admit only channels and vaults funded in a token from `MPP_ALLOWED_TOKENS`; the CLI and web app refuse a host whose advertised token differs from theirs, or that advertises none, before any open, top-up, vault deposit, stake or bond, and `e2e_live_testnet.py` asserts the advertised token before opening channels. Override the client token only together with its classic asset (CLI `--token-contract` or `STARCAST_TOKEN_CONTRACT_ID` with `STARCAST_ASSET_CODE` and `STARCAST_ASSET_ISSUER`; web Settings; `deploy_testnet_stack.py --sac-id` with `--usdc-asset`).
- **Poseidon2 empty leaves:** Sparse BN254 Poseidon2 Merkle trees pad empty slots with `p2_leaf(b"")` (`02a8d438a602afd0b988cb70a66615d71f39540f58a727c2815c3bbccee4acbb`), never 32 zero bytes.

### B. Rust contracts and `starcast-math`
- **Zero floats, zero `unsafe` on WASM:** `contracts/*` and `crates/starcast-math` must compile with zero float types or opcodes (enforced by `scripts/audit_wasm_no_floats.py` failing closed on imports, `0xFD` SIMD, `0x1C`, and unknown opcodes), `< 128 KiB` WASM size per contract, `overflow-checks = true`, and zero `clippy -D warnings` diagnostics.
- **No silent truncation:** Use checked `i128 -> i32` conversion (`finalize_scaled_i32`) and canonical zero-padding validation in `starcast-math`.
- **Auth, timelocks, and anti-Sybil (`opml-judge` and `mpp-stream-channel`):**
  - Keep atomic `__constructor` on every contract; never re-introduce callable `init()`.
  - Every `opml-judge` job and dispute entrypoint must enforce `require_auth()` (`worker` or `challenger`), real SAC token balance-delta checks, exact Merkle proof depth (`expected_merkle_depth`) and `< BN254_P` scalar checks, and round timeouts (`claim_timeout`).
  - A failed dispute (`!fraud_proven`) or challenger timeout must return the job to `Pending`, restart its window (`job.created_ledger = sequence`), and forfeit `challenger_bond`; never early-finalize a job on `!fraud_proven`.
  - `mpp-stream-channel::settle_channel` must enforce `sequence >= close_initiated_ledger + challenge_window_ledgers` for both tiers (never bypass on `JobStatus::Finalized`), and on Tier A count from `job.created_ledger` when that is later.
  - `cooperative_close` must stay allowed on both `Open` and `ClosingPending`; clients using dual-party `cooperative_close` (`cli/src/stellar.ts`, `web/src/lib/stellar.ts`, `scripts/soroban_multiauth.mjs`) must rebuild the invoke op and re-simulate after `authorizeEntry` before assembling.
  - `mpp-stream-channel` must pay each side of a `SettledHonest` channel independently: a share the token refuses with a contract-type error (e.g. no trustline) is recorded for permissionless `claim_unpaid_payout`, and any other transfer failure must revert the whole settlement.
- **Unified Vault contract invariants (`contracts/mpp-vault/`):**
  - Enforce the solvency invariant `total_deposited == available_balance + total_pending + total_settled + total_withdrawn` inside `save_vault` on every state mutation.
  - Pass `router_signer_pk` immediately before `router_sig` on all 5 Router-signed entrypoints (`verify_lease_voucher_readonly`, `cooperative_lease_settle`, `initiate_opml_lease_claim`, `initiate_relay_lease_claim`, `withdraw_instant`) and validate `router_signer_pk` against the active or grace signer before calling `ed25519_verify` so key rotation returns a typed error instead of trapping.
  - Keep all Soroban entrypoint names at or under 32 characters (`verify_lease_voucher_readonly` is 29 characters).
  - On Tier A `initiate_opml_lease_claim`, require `job.created_ledger + judge_window >= now + vault.challenge_window_ledgers`. In `verify_lease_voucher_readonly`, require `vault.challenge_window_ledgers <= judge_window / 2`.
  - On Tier A `settle_lease_claim`, count the challenge window from `max(claim.close_initiated_ledger, job.created_ledger) + vault.challenge_window_ledgers` to block friendly-challenger stalls, while keeping immediate `VoidedFraudRefund` whenever the judge job is `Slashed` or `judge.is_trace_slashed(...)` returns true.
  - Preserve trustless user recovery (`request_exit`, `finalize_exit`, `reclaim_stalled_claim`) so neither an unreachable Coordinator nor a stalled provider can trap buyer funds.

### C. ML gateways, Vault Coordinator, Bedrock relay, and Colab supervisor (`ml/`, `scripts/`)
- **Strict voucher math:** Both gateways must enforce exact `cumulative_amount_stroops == cumulative_tokens * price_per_token_stroops` on `POST /api/mpp/voucher`, verify `last_voucher_amount` in `wait_for_voucher()`, and verify final voucher `trace_root`, `response_hash`, and `cumulative_tokens` against `state.receipt` in both channel mode and vault mode.
- **Final charge (Tier B relays only, `MPP_FINAL_CHARGE`, off by default):** Follow `docs/SPEC.md`, "Final charge for relay replies", and keep the relay, `cli/src/stream_validator.ts` and the web app passing `ml/testdata/final-charge-vectors.json`. The charge is offered, not delivered: count it only when a final voucher for the full total arrives, accept the streamed total as a decline, store it with the receipt before the last piece is sent, keep reading for `MPP_STOP_WAIT_SEC` when a buyer stops or drops a reply so they still owe it, require the signed `x-mpp-*` headers for it in channel mode, and never add it on a Tier A gateway or without the client's `usage_rates`. Clients must recompute it from their own numbers before signing.
- **Live-mode fail-closed admission:** In non-mock mode, keep `SorobanChannelVerifier` and vault on-chain checks (`getLedgerEntries`) active, verify `expected_tier` (`opml_verified` for Tier A, `unverified_relay` for Tier B), enforce `strict_vouchers=True`, clamp `voucher_cadence_tokens`, and verify `/api/mpp/channel/topup` on-chain or via Ed25519 `BTSR_MPP_TOPUP01` signature.
- **Vault Coordinator and gateway lease endpoints:**
  - `ml/vault_coordinator.py` serves `/api/vault/info`, `/api/vault/lease`, `/api/vault/lease/release`, and `/api/vault/prepare-withdraw`. It enforces `STARCAST_VLT_AUTH1` client auth, persists lease counters, active leases, and withdrawal pauses in SQLite (`STARCAST_VAULT_COORDINATOR_DB`) inside an exclusive write transaction before returning any signed ticket, refuses Tier A leases unless `VAULT_JUDGE_CHALLENGE_WINDOW_LEDGERS` is set, and runs `check_vault_spendable` (`ml/mpp_wire.py`) enforcing `vault.challenge_window_ledgers <= judge_window / 2` for Tier A.
  - A Tier A gateway started with `VAULT_LEASE_SIGNER_SECRET_HEX` also serves the Coordinator routes in its own process. `colab_qwen3_gateway.py` sets this up only when asked (`--host-coordinator`, or `"host_coordinator": true` in `deployment.json`), stages the Router key with the other Vault secrets, and fails `up` and `reload-gateway` if the public Coordinator does not sign with the key the vault expects. Its lease database (one file per vault contract) is lost when Colab replaces the VM; new lease IDs then start above the old ones, but leases still open at other providers are forgotten, so a withdrawal can overtake their claims for up to `max_lease_ttl + claim_grace` ledgers. This is accepted for Testnet only.
  - Both Tier A and Tier B gateways expose `POST /api/mpp/lease/release` (returning a provider-signed `STARCAST_VLT_RL1` release) and set `lease_renew_suggested` in voucher receipts at 80% of lease cap so clients rotate leases before hitting the cap.
- **Cloudflare WAF `User-Agent` requirement:** Stellar Testnet RPC (`soroban-testnet.stellar.org`), Friendbot (`friendbot.stellar.org`), and Cloudflare-tunneled gateways block default `Python-urllib/*` requests with `HTTP 403`. Always set an explicit `User-Agent` header on Python HTTP requests in `ml/mpp_wire.py`, `ml/vault_coordinator.py`, and `scripts/`.
- **DoS and confinement:** Preserve SSE-safe ASGI 413 `MaxBodySizeMiddleware`, `BoundedRegistry` (LRU/TTL with active-stream pinning), bounded `ThreadPoolExecutor`, strict loopback or `MPP_CORS_ALLOW_ORIGINS` / `VAULT_CORS_ALLOW_ORIGINS` CORS, ARN/project error redaction (`sanitize_public_error`), and `0700` activation directory confinement in `bs_vllm_ext.py`.
- **Tier A multi-model and Colab supervisor (`scripts/colab_qwen3_gateway.py`):**
  - Support Slot #3 (`48L, d=2048`) and Slot #4 (`40L, d=5120`) via `MPP_MODEL_*` env vars.
  - Keep `DEFAULT_MAX_MODEL_LEN = 24576` for 24 GiB NVIDIA L4 GPUs under `vLLM 0.35+` (uses ~2.25 GiB KV cache inside ~3.06 GiB remaining VRAM after 15.6 GiB AWQ weights). Only override to `65536` on A100 or H100 GPUs.
  - Stage Vault secrets on Colab in mode-`0600` `/tmp/starcast_cf/vault.secrets.json` inside mode-`0700` `/tmp/starcast_cf` and pass them only to `uvicorn` (never to `vLLM`, CLI argv, or cell source).
  - Preserve `--enable-auto-tool-choice --tool-call-parser hermes`, pinned `cloudflared` SHA-256 verification, `mpp_wire.py` in `UPLOAD_FILES`, `0700` tunnel token staging/cleanup, PID-file `SIGTERM`, atomic weight cache writes, `--alloc-retries` on Colab 503s, and `reload-gateway` (~15s `uvicorn`-only restart keeping `vLLM` weights loaded).
  - Never set `COLAB_CLI_PUBLIC_API=1` when driving `colab exec` (causes websocket disconnects and lacks `/v1beta/runtimes` OAuth scope).
- **Tier B multi-provider & Amazon Bedrock conventions (`ml/bedrock_*.py`, `ml/relay_upstreams.py`):**
  - Direct-API adapters (`openai_responses`, `openai_compat`, and `anthropic`) read secrets strictly via `api_key_env` (never allow raw `api_key` in JSON catalogs), scrub keys from error responses (`sanitize_upstream_error`), enforce `follow_redirects=False`, unconditionally block cloud IMDS/link-local targets (`169.254.169.254`, `fd00:ec2::254`, `metadata.google.internal`), and require `STARCAST_ALLOW_LOCAL_UPSTREAMS=1` for loopback/LAN custom endpoints.
  - OpenAI GPT-6 models (`gpt-6.2-sol`, `gpt-6.3-astra`, `gpt-6-luna`) use `openai_responses` (`POST /v1/responses` with `store: false`, flattened `strict: false` tools, and reasoning intact during tool calling); Anthropic direct defaults to `anthropic-version: 2026-10-21` with `Authorization: Bearer` and omits `temperature`/`top_p` (which `2026-10-21` rejects with HTTP 400).
  - Bedrock uses `BotoConfig(retries={"total_max_attempts": 5, "mode": "adaptive"})`, sets explicit `inferenceConfig.maxTokens`, drops `topP` when both `temperature` and `top_p` are supplied to Claude 4.5+/5.x, rejects trailing assistant prefill on Claude 4.6+, enforces Nova `cache_min_tokens = 1536` and `supports_tool_cache_point = False`, and filters region-mismatched `eu.*` profiles (`STARCAST_BEDROCK_IN_REGION_ONLY` / single-Region compliance).

### D. TypeScript CLI and local proxy (`cli/`)
- **Never trust provider 402 contract IDs:** Validate `channel_contract_id`, `vault_contract_id`, `opml_judge_id`, and `network_id_hex` strictly against trusted defaults or flags, verify `opml-judge::get_model` on Tier A before funding `open_channel`, and verify Coordinator signer keys against on-chain `mpp-vault::get_config()`.
- **No blind voucher signing:** Keep all streaming token, price, deposit, anti-inflation, and hash checks routed through `cli/src/stream_validator.ts` for channels and vaults alike.
- **V2 by default, V1 apart:** `proxy` and `vault` are v2, with `v2-proxy` and `v2-vault` as aliases; the v1 commands are `v1-proxy` and `v1-vault`. `v2_*.ts` and `shared/*.ts` must import no v1 module (`v2_tests/commands.test.ts`). The CLI keeps its own copy of the v2 protocol because `@starcast/protocol` is private: change both together, and keep `v2_tests/parity.test.ts` passing.
- **V1 vault CLI and multi-provider proxy:** Preserve `starcast v1-vault open|status|topup|withdraw|exit`, `starcast v1-proxy --vault` (0-tx switching across comma-separated Tier A and Tier B providers), and `node dist/index.js check-voucher` (validates v1, v2, and all `contracts/mpp-vault/testdata/vault-vectors.json` vectors).
- **Local proxy hardening:** Keep `X-Starcast-Allow-Sensitive` blocked unless `--allow-client-privacy-override` is passed, reject wildcard `*.localhost` CORS origins, gate `POST /v1/mpp/topup` behind `--api-key` (or `--allow-unauthenticated-topup`) and `--max-topup-usdc` (the old `--max-topup-xlm` is refused), disallow HTTP redirects (`redirect: "error"`), and keep `src/test_cli.ts` excluded from production `cli/dist/` (`tsconfig.test.json` + `"!dist/.test"`).

### E. Web frontend (`web/`)
- **Key and storage safety:** Never write plaintext Stellar `S...` seeds to `localStorage` or `sessionStorage`. Keep session and demo keys encrypted with the non-extractable IndexedDB WebCrypto AES-GCM key (`enc.v1.*` in `wallet.ts`) and keep Freighter ephemeral voucher keys strictly in memory.
- **URL overrides and CSP:** Validate URL query params strictly (`strkey.ts`), keep them memory-only (`saveContractConfigPatch`), gate non-default contracts and endpoints (including `mppVaultId` and `vaultCoordinatorUrl`) behind the confirmation guard in `FirstMessage.tsx`, preserve strict `script-src 'self'` production CSP with external `public/starcast/polyfills.js`, and keep `@stellar/stellar-sdk` and `@stellar/freighter-api` lazy-loaded via `web/src/lib/stellarSdk.ts`.
- **Vault by default:** New chats are paid from the public vault when the host accepts it (`supports_vault` with the same `vault_contract_id`), and from a channel per chat otherwise. Demo channels pay an account in the browser, which a live host refuses, so `openChatChannel` must keep refusing a live host whose `provider_address` is not the account being paid before any deposit.
- **Settlement, vault UX, and gateway continuity:** Keep `lastReceipt`/`canSettle` independent of a failed follow-up turn, keep `emergency_refund` accessible, send `client_ed25519_pk_hex` in `syncMppTopUp` (clearing `syncPending` cleanly on `404`), send `prior_voucher` on Turn 2+, use `POST /api/mpp/dispute-bundle`, keep 1-click Vault funding/withdrawal (`useVault.ts`, `VaultPanels.tsx`) and lease disputes (`vaultDispute.ts`) working cleanly, and preserve explicit Demo vs. External provider mode checks.

---

## 4. Offline verification commands

Run the targeted suite(s) for every layer you modify (use `CARGO_INCREMENTAL=0` for Rust commands to keep `target/` disk usage bounded):

```bash
# Rust contracts (mpp-stream-channel, opml-judge, mpp-vault), starcast-math, clippy, and 0-float WASM audit
CARGO_INCREMENTAL=0 cargo clippy --all-targets -- -D warnings
CARGO_INCREMENTAL=0 cargo test -- --nocapture
CARGO_INCREMENTAL=0 make audit-wasm

# Python ML gateways, Vault Coordinator, Bedrock relay, and Poseidon2 parity
make check-ml
cd ml && uv run --frozen python poseidon2_bn254.py

# Deployment, Colab, and live E2E script syntax + offline unit tests
make check-scripts

# TypeScript CLI typecheck, tests (spawns mock Python gateways), and channel + vault vector parity check
# (first build packages/starcast-protocol, which the v2 parity test compares with: npm install && npm run build)
cd cli
npm run typecheck
npm test
node dist/index.js check-voucher

# Web frontend typecheck, production CSP build, and Playwright UI suite
cd web
npx tsc --noEmit -p tsconfig.app.json && npx tsc --noEmit -p tsconfig.node.json
npm run build
npm run test:ui

# Full offline cross-stack verification from repo root
make check-typecheck
make check-all
```

*(First time running `web/` UI tests on a new machine: `cd web && npx playwright install chromium`.)*

---

## 5. Replicable live GPU + Stellar Testnet E2E process

Use the `Makefile` workflow (documented in detail in `scripts/README.md`) whenever validating real Colab GPU inference, live 48-layer BN254 Poseidon2 fraud proofs, Unified Vault flows, headless Chromium Web UI, and `../starcast-admin` end to end on Stellar Testnet.

### Standard 4-step run

```bash
# 1. Build and audit all 3 zero-float WASMs, deploy fresh Testnet contracts,
#    register Slot #3, and save state outside git under ~/.starcast/live-e2e/
make deploy-testnet

# 2. Provision Colab NVIDIA L4 (Qwen3-30B-A3B, 24k context, Unified Vault + Cloudflare tunnel auto-wired)
make colab-up
# If Colab L4 capacity returns HTTP 503 after retries, override to A100 (same Slot #3 weights & proofs):
#   make colab-up COLAB_GPU=A100

# 3. Run the full live E2E suite (writes ~/.starcast/live-e2e/e2e_report.json)
make e2e-live
# Or target specific phases (gateway, channels, vault, web, admin, rotation):
#   make e2e-live E2E_PHASES=gateway,vault,web

# 4. Stop the Colab GPU VM immediately when finished to end compute-unit billing
make colab-stop
```

### Fast iteration loop (keep `vLLM` GPU weights warm)

When editing `ml/*.py` or re-deploying Testnet contracts while the Colab VM is already running, reload only `uvicorn` (~15 seconds instead of reloading 15.6 GiB of weights):

```bash
make deploy-testnet   # only needed when contracts changed
make colab-reload
make e2e-live
```

### Live Testnet operational rules and gotchas

- **State and secrets stay outside git:** `~/.starcast/live-e2e/` is created mode `0700` with non-secret `deployment.json`, mode-`0600` `secrets.json` and `provider_secret.txt`, and `e2e_report.json`. Never copy those files into the repository.
- **Transient Soroban RPC congestion (`-32004 preflight queue full`):** Testnet RPC occasionally rejects rapid back-to-back dispute transactions; `deploy_testnet_stack.py`, `e2e_live_testnet.py`, and `soroban_multiauth.mjs` retry with backoff automatically.
- **AWS Bedrock Tier B on Free Tier projects:** In `eu-north-1`, an AWS project with `accountPlanType: "FREE"` receives `ThrottlingException: Too many tokens` on Bedrock until upgraded in **AWS Settings > Billing**. `E2E_TIER_B=auto` (default) probes Bedrock first and falls back to local reply text while keeping full Testnet on-chain verification (`MPP_VERIFY_ONCHAIN=1`, `VAULT_VERIFY_ONCHAIN=1`) and real Tier B Ed25519 lease releases.
- **Companion daemon cleanup:** `e2e_live_testnet.py` spawns and tears down its own local Lease Coordinator, Tier B relay, Vite dev server, and isolated `../starcast-admin` server (with a temporary `STARCAST_ADMIN_DATA_DIR`). Always finish with `make colab-stop` so no remote GPU assignment keeps burning compute units.

---

## 6. Git, secrets, and workspace hygiene

- **Never commit or push:** `strategy/`, `bedrock/`, `.stellar/`, `.env*`, `*.key`, `ml/.venv/`, `target/`, `cli/dist/`, `web/dist/`, `~/.starcast/live-e2e/`, or local untracked review notes such as `docs/REVIEW.md`.
- **No hardcoded local paths or secrets:** Never commit `/Users/...` paths, Stellar `S...` seeds, Vault lease signer secrets, AWS credentials or project IDs, Cloudflare tunnel tokens, or `HF_TOKEN`.
- **Prefer `POST /api/mpp/dispute-bundle`:** Avoid putting `stream_id` in query strings or URL paths because `stream_id` authorizes `/stop` and URLs are logged by tunnels and proxies.
- **No unrequested remote writes:** Do not run `git push`, `gh pr merge`, or `stellar contract deploy` unless explicitly asked by the user.
