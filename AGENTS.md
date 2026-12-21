# Starcast Agent Guide (`AGENTS.md`)

Starcast is a verifiable pay-per-token AI streaming stack on Stellar Protocol 30 ("Bell") and Protocol 25 ("X-Ray", native BN254 Poseidon2).

This file defines project architecture, hard protocol/security invariants, and verification commands for coding agents working in this repository. Where workspace-level AWS rules exist in parent directories, project instructions here govern Starcast code while parent AWS account/Region/spend-limit rules apply to live AWS operations.

---

## 1. Repository Map & Toolchains

| Path | Stack & Toolchain | Role |
| :--- | :--- | :--- |
| `contracts/mpp-stream-channel/` | Rust `no_std`, `soroban-sdk 30.0.0`, `stellar-cli 30.0.1`, `wasm32v1-none` | One-way MPP payment channel contract (`Tier A` OPML-verified + `Tier B` unilateral relay settlement, 184B `BTSR_MPP_VOUCH_2`) |
| `contracts/opml-judge/` | Rust `no_std`, `soroban-sdk 30.0.0`, Protocol 25 BN254 Poseidon2 | Interactive 5–6 round bisection & single-row INT8/INT4/ternary fraud judge with SAC token staking/slashing |
| `crates/starcast-math/` | Rust `no_std`, zero-float | Pure-integer checked linear kernels (`int8`, `int4`, ternary) shared by `opml-judge` |
| `ml/` | Python `3.11–3.12` via `uv`, FastAPI, `cryptography`, `boto3` | Tier A vLLM Qwen3 MPP gateway (`colab_qwen30b_vllm_server.py`), Tier B Amazon Bedrock relay (`bedrock_relay_server.py`, `bedrock_catalog.py`), shared wire/XDR module (`mpp_wire.py`), Poseidon2 reference (`poseidon2_bn254.py`), vLLM worker hook (`bs_vllm_ext.py`) |
| `cli/` | TypeScript, Node `>=22.12`, `@stellar/stellar-sdk 17.4.0` | Standalone `starcast` CLI & local OpenAI-compatible MPP proxy (`index.ts`, `proxy.ts`, `session.ts`, `stream_validator.ts`, `stellar.ts`, `voucher.ts`, `mpp.ts`, `privacy.ts`, `pending_open_store.ts`) |
| `web/` | React 19, Vite 6, TypeScript, Playwright, `@stellar/stellar-sdk 17.4.0`, `@stellar/freighter-api` | Browser chat app, Stellar channel management, reply receipts, OPML dispute & settlement UI |
| `scripts/` | Python 3 | Zero-float WASM bytecode auditor (`audit_wasm_no_floats.py`), Colab L4 GPU gateway supervisor (`colab_qwen3_gateway.py`), Testnet demo runner (`demo_mpp_streaming_testnet.py`) |
| `docs/` | Markdown | Protocol spec (`docs/SPEC.md`) and measured WASM/GPU benchmarks (`docs/BENCHMARKS.md`) |

- **Companion Admin Control Panel (separate private repo):** `../starcast-admin` (`kimbotai1337/starcast-admin`) is an external operator control plane that auto-discovers this repository via `STARCAST_REPO_ROOT` or relative sibling lookup. Keep admin panel code out of this repo.

---

## 2. Deployed Testnet vs. Current `main` Boundary

Do not confuse already-deployed Testnet contract instances with the hardened v2 contract source on `main`:

- **Live Testnet IDs (v1/v2 deployed):**
  - `mpp-stream-channel`: `CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH` (runs v1 120-byte `BTSR_MPP_VOUCH_1`, no `tier` field on `StreamChannel`)
  - `opml-judge` v2: `CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2` (anchored Slot #3 `Qwen3-30B-A3B` and Slot #4 `Huihui-Qwen3-14B`)
  - Native XLM SAC: `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`
- **Hardened v2 Contract Source (`contracts/` on `main`):** Uses atomic `__constructor`, enforces 184-byte `BTSR_MPP_VOUCH_2`, adds `ChannelTier` (`open_relay_channel` / `initiate_relay_close`), real SAC staking in `opml-judge`, `worker_commit_mid(..., mid_layer_proof)`, and `claim_timeout`.
- **Backward Compatibility:** ML gateways default to `MPP_VOUCHER_VERSION=2` and support `MPP_VOUCHER_VERSION=1` for live v1 deployments. CLI, Web, and scripts auto-negotiate `voucher_version` (`1` vs `2`) from `/api/mpp/info` and `402` challenges and default missing XDR `tier` fields to `OpmlVerified`. Preserve this negotiation until v2 contracts replace the live Testnet addresses.

---

## 3. Hard Protocol & Security Invariants

### A. Cross-Layer Wire Parity (Must Stay Bit-for-Bit Identical)
Any change to voucher encoding, `STARCAST_RESP_V2`, `ChannelTier`, or Soroban entrypoints must be updated in lockstep across `contracts/mpp-stream-channel/src/lib.rs`, `ml/mpp_wire.py`, `cli/src/{voucher,stellar}.ts`, `web/src/lib/{mpp,stellar}.ts`, and `docs/SPEC.md`:

- **v2 Voucher Preimage (`BTSR_MPP_VOUCH_2`, 184 bytes BE):**
  `b"BTSR_MPP_VOUCH_2"` (16B) || `network_id` (`SHA-256(network_passphrase)`, 32B) || `channel_contract_id_32` (raw 32B contract hash, 32B) || `channel_id` (`u64`) || `voucher_seq` (`u64`) || `cumulative_tokens` (`u64`) || `cumulative_amount` (`i128`) || `trace_root` (32B) || `response_hash` (32B).
  Verify changes against the canonical Testnet vector in `docs/SPEC.md` and `node cli/dist/index.js check-voucher`.
- **Channel Tiers (`ChannelTier` as `ScVal::U32`):** `OpmlVerified = 0` (Tier A), `UnverifiedRelay = 1` (Tier B).
  - Note the argument order difference: `open_channel(..., model_slot, deposit, price_per_token, ...)` vs. `open_relay_channel(..., deposit, price_per_token, model_slot, ...)`.
  - `initiate_close` is strictly Tier A (`InvalidChannelTier = 29` on Tier B); `initiate_relay_close` is strictly Tier B (`InvalidChannelTier = 29` on Tier A).
- **Canonical Response Hash:** Plain-text turns use `SHA-256(utf8(strip(text)))`. Tool-call turns use `STARCAST_RESP_V2` (`0xff || "STARCAST_RESP_V2" || 0x00 || ...`) as defined in `docs/SPEC.md`.
- **Poseidon2 Empty Leaves:** Sparse BN254 Poseidon2 Merkle trees pad empty slots with `p2_leaf(b"")` (`02a8d438a602afd0b988cb70a66615d71f39540f58a727c2815c3bbccee4acbb`), never 32 zero bytes.

### B. Rust Contracts & `starcast-math`
- **Zero floats, zero `unsafe` on WASM:** `contracts/*` and `crates/starcast-math` must compile with zero float types/opcodes (enforced by `scripts/audit_wasm_no_floats.py` failing closed on imports, `0xFD` SIMD, `0x1C`, and unknown opcodes), `< 128 KiB` WASM size, `overflow-checks = true`, and zero `clippy -D warnings` diagnostics.
- **No silent truncation:** Use checked `i128 -> i32` conversion (`finalize_scaled_i32`) and canonical zero-padding validation in `starcast-math`.
- **Auth, Timelocks, and Anti-Sybil:**
  - Keep atomic `__constructor` on both contracts; never re-introduce callable `init()`.
  - Every `opml-judge` job/dispute entrypoint must enforce `require_auth()` (`worker` or `challenger`), real SAC token balance-delta checks, exact Merkle proof depth (`expected_merkle_depth`) and `< BN254_P` scalar checks, and round timeouts (`claim_timeout`).
  - A failed dispute (`!fraud_proven`) or challenger timeout must return the job to `Pending`, restart its window (`job.created_ledger = sequence`) and forfeit `challenger_bond`; never early-finalize a job on `!fraud_proven`.
  - `mpp-stream-channel::settle_channel` must always enforce `sequence >= close_initiated_ledger + challenge_window_ledgers` for both tiers (never bypass on `JobStatus::Finalized`), and on Tier A count from `job.created_ledger` when that is later.
  - `cooperative_close` must remain allowed on both `Open` and `ClosingPending`; clients using dual-party `cooperative_close` (`cli/src/stellar.ts`, `web/src/lib/stellar.ts`) must re-simulate (`sim2`) after `authorizeEntry` before assembling.

### C. ML Gateways, Bedrock Relay & Colab Supervisor (`ml/`, `scripts/`)
- **Strict Voucher Math:** Both gateways must enforce exact `cumulative_amount_stroops == cumulative_tokens * channel.price_per_token_stroops` on `POST /api/mpp/voucher`, verify `last_voucher_amount` in `wait_for_voucher()`, and verify final voucher `trace_root`, `response_hash`, and `cumulative_tokens` against `state.receipt`.
- **Live-Mode Fail-Closed Admission:** In non-mock mode, keep `SorobanChannelVerifier` (`getLedgerEntries`) active, verify `expected_tier` (`opml_verified` for Tier A, `unverified_relay` for Tier B), enforce `strict_vouchers=True`, clamp `voucher_cadence_tokens`, and verify `/api/mpp/channel/topup` on-chain or via Ed25519 `BTSR_MPP_TOPUP01` signature.
- **DoS & Confinement:** Preserve SSE-safe ASGI 413 `MaxBodySizeMiddleware`, `BoundedRegistry` (LRU/TTL with active-stream pinning), bounded `ThreadPoolExecutor`, strict loopback/`MPP_CORS_ALLOW_ORIGINS` CORS, ARN/account error redaction (`sanitize_public_error`), and `0700` activation directory confinement in `bs_vllm_ext.py`.
- **Tier A Multi-Model & Colab Supervisor:** Support Slot #3 (`48L, d=2048`) and Slot #4 (`40L, d=5120`) via `MPP_MODEL_*` env vars. In `scripts/colab_qwen3_gateway.py`, preserve `--enable-auto-tool-choice --tool-call-parser hermes`, pinned `cloudflared` SHA-256 verification, `mpp_wire.py` in `UPLOAD_FILES`, `0700` tunnel token staging/cleanup, PID-file `SIGTERM`, and atomic weight cache writes.
- **Amazon Bedrock Conventions (`ml/bedrock_*.py`):**
  - Use `BotoConfig(retries={"total_max_attempts": 5, "mode": "adaptive"})`.
  - Always set explicit `inferenceConfig.maxTokens`; drop `topP` when both `temperature` and `top_p` are supplied to Claude 4.5+/5.x; reject trailing assistant prefill on Claude 4.6+; enforce Nova `cache_min_tokens = 1536` and `supports_tool_cache_point = False`.
  - Filter region-mismatched `eu.*` profiles (`STARCAST_BEDROCK_IN_REGION_ONLY` / single-Region compliance).

### D. TypeScript CLI & Local Proxy (`cli/`)
- **Never Trust Provider 402 Contract IDs:** Validate `channel_contract_id`, `opml_judge_id`, and `network_id_hex` strictly against trusted defaults/flags and verify `opml-judge::get_model` on Tier A before funding `open_channel`.
- **No Blind Voucher Signing:** Keep all streaming token/price/deposit/anti-inflation/hash verification routed through `cli/src/stream_validator.ts` for both `session.ts` and `index.ts` (`cmdStream`).
- **Local Proxy Hardening:** Keep `X-Starcast-Allow-Sensitive` blocked unless `--allow-client-privacy-override` is passed, reject wildcard `*.localhost` CORS origins, gate `POST /v1/mpp/topup` behind `--api-key` (or `--allow-unauthenticated-topup`) and `--max-topup-xlm`, disallow HTTP redirects (`redirect: "error"`), and keep `src/test_cli.ts` excluded from production `cli/dist/` (`tsconfig.test.json` + `"!dist/.test"`).

### E. Web Frontend (`web/`)
- **Key & Storage Safety:** Never write plaintext Stellar `S...` seeds to `localStorage` or `sessionStorage`. Keep session/demo keys encrypted with the non-extractable IndexedDB WebCrypto AES-GCM key (`enc.v1.*` in `wallet.ts`) and keep Freighter ephemeral voucher keys strictly in memory.
- **URL Overrides & CSP:** Validate URL query params strictly (`strkey.ts`), keep them memory-only (`saveContractConfigPatch`), gate non-default contracts/endpoints in `FirstMessage.tsx`, preserve strict `script-src 'self'` production CSP with external `public/starcast/polyfills.js`, and keep `@stellar/stellar-sdk` and `@stellar/freighter-api` lazy-loaded via `web/src/lib/stellarSdk.ts`.
- **Settlement & Gateway Continuity:** Keep `lastReceipt`/`canSettle` independent of a failed follow-up turn, keep `emergency_refund` accessible, send `client_ed25519_pk_hex` in `syncMppTopUp` (clearing `syncPending` cleanly on `404`), send `prior_voucher` on Turn 2+, use `POST /api/mpp/dispute-bundle`, and preserve explicit Demo vs. External provider mode checks.

---

## 4. Verification Commands

Run the targeted suite(s) for every layer you modify (use `CARGO_INCREMENTAL=0` for Rust commands to keep `target/` disk usage bounded):

```bash
# Rust contracts, starcast-math, clippy, and zero-float WASM audit
CARGO_INCREMENTAL=0 cargo clippy --all-targets -- -D warnings
CARGO_INCREMENTAL=0 cargo test -- --nocapture
CARGO_INCREMENTAL=0 make audit-wasm

# Python ML gateways, Bedrock relay, Poseidon2 parity, and Colab script syntax
cd ml
uv run --frozen python test_mpp_server.py
uv run --frozen python test_bedrock_relay_server.py
uv run --frozen python poseidon2_bn254.py
python3 -m py_compile ../scripts/colab_qwen3_gateway.py ../scripts/demo_mpp_streaming_testnet.py

# TypeScript CLI typecheck, tests (spawns mock Python gateways), and voucher parity check
cd cli
npm run typecheck
npm test
node dist/index.js check-voucher

# Web frontend typecheck, production CSP build, and Playwright UI suite
cd web
npx tsc --noEmit -p tsconfig.app.json && npx tsc --noEmit -p tsconfig.node.json
npm run build
npm run test:ui

# Full cross-stack verification from repo root
make check-typecheck
make check-all
```

*(First time running `web/` UI tests on a new machine: `cd web && npx playwright install chromium`.)*

---

## 5. Git, Secrets & Workspace Hygiene

- **Never commit or push:** `strategy/`, `bedrock/`, `.stellar/`, `.env*`, `*.key`, `ml/.venv/`, `target/`, `cli/dist/`, `web/dist/`, or local untracked review notes such as `docs/REVIEW.md`.
- **No hardcoded local paths or secrets:** Never commit `/Users/...` paths, Stellar `S...` seeds, AWS credentials/account IDs, Cloudflare tunnel tokens, or `HF_TOKEN`.
- **Prefer `POST /api/mpp/dispute-bundle`:** Avoid putting `stream_id` in query strings or URL paths because `stream_id` authorizes `/stop` and URLs are logged by tunnels/proxies.
- **No unrequested remote writes:** Do not run `git push`, `gh pr merge`, or `stellar contract deploy` unless explicitly asked by the user.
