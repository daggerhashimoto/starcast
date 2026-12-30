# Starcast agent guide

Starcast is an open market for AI inference. Buyers pay sellers by the token, in USDC on Stellar, and requests are encrypted between the two. This file tells coding agents what is where, what must not break, and how to check it. `CLAUDE.md` is a symlink to it: edit `AGENTS.md`.

This is Starcast v2. **Everything of v1 lives at the git tag `v1-final`** (`git checkout v1-final`): the contracts `mpp-stream-channel`, `mpp-vault` and `opml-judge`, the fraud proofs, the first web app, the v1 CLI commands and their scripts. Do not bring any of it back, and do not build on it.

---

## 1. What is where

| Path | Made with | What it is |
| :--- | :--- | :--- |
| `contracts/starcast-deposits/` | Rust `no_std`, `soroban-sdk` 30.0.0 | Holds the USDC of all buyers. Only admitted and approved channel modules can lock it |
| `contracts/starcast-channels/` | The same | Payment channels: checks buyers' signatures and deadlines, holds no money |
| `crates/starcast-wire/` | The same | The exact bytes that a buyer signs. Both contracts use it |
| `packages/starcast-protocol/` | TypeScript, Node 22.12+ | Wire formats, encryption, metering, signed offers and receipts, settlement |
| `packages/starcast-directory/` | TypeScript | Server that lists sellers, tests them, and tunnels to those without an open port |
| `packages/starcast-points/` | TypeScript | Weekly points from protocol fees paid on the ledger, with an audit. Uses no other package |
| `packages/starcast-node/` | TypeScript | The seller: runs in front of vLLM, Ollama, LM Studio, SGLang or a hosted API |
| `packages/starcast-web/` | React 19, Vite, Playwright | The web app, `app.0ai.run`. Also builds the page of the desktop app |
| `packages/starcast-desktop/` | Tauri 2, Rust | The desktop app. A Cargo workspace of its own |
| `cli/` | TypeScript | `starcast init`, `sell`, `vault` and `proxy`. The proxy speaks the OpenAI and Anthropic APIs |
| `ml/` | Python 3.11 or 3.12, FastAPI, `uv` | The relay: free replies and web search. **Not end-to-end encrypted** |
| `infra/` | systemd, Node, Bash | What runs on the VPS: units, shims, and `deploy-vps.sh`. No secrets |
| `scripts/` | Python 3, no packages | Contract deployment, a seller on Colab, and the float audit |
| `docs/` | Markdown | [ARCHITECTURE.md](docs/ARCHITECTURE.md), [CONTRACTS.md](docs/CONTRACTS.md), [POINTS.md](docs/POINTS.md), [RELAY.md](docs/RELAY.md), [SECURITY.md](docs/SECURITY.md), [SELLERS.md](docs/SELLERS.md), and [SPEC.md](docs/SPEC.md) |

The packages build in this order: protocol, directory, node. Each links to the built files of the one before.

**Repositories next to this one**, all under `kimbotai1337/`. Do not copy their code here:

| Repository | What it is |
| :--- | :--- |
| `starcast-search` | The search service that the relay asks |
| `starcast-admin` | Control panel for operators |
| `solstice` | Research: a model that runs in the browsers of its users, paid and checked on Stellar |
| `bitsoroban-archive` | Archive of the experiments before Starcast |
| `starcast-notes-archive` | Archive of research notes and old patches |

### Live on Testnet

| Contract (v2.1) | ID |
| :--- | :--- |
| `starcast-deposits` | `CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO` |
| `starcast-channels` | `CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S` |
| USDC (Circle) | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |

Services: `directory.0ai.run`, `points.0ai.run`, `app.0ai.run`, and the relay at `starcast-gateway.0ai.run`. Contract IDs of a test deployment of your own never go into the defaults.

---

## 2. What must not break

### Bytes that several parts share

The same formats are written out in more than one place. Change all of them in one commit:

| What | Where |
| :--- | :--- |
| Buyer-signed messages | `crates/starcast-wire/src/lib.rs`, `packages/starcast-protocol/src/wire.ts`, `packages/starcast-web/src/lib/wire.ts`, `cli/src/v2_wire.ts`, `packages/starcast-desktop/src-tauri/src/keys/rules.rs` |
| Encryption (`STARCAST_E2EE_V1`) | `e2ee.ts` in the protocol package and in `packages/starcast-web/src/lib/`, and `cli/src/v2_e2ee.ts` |
| The page's bridge to Rust | `packages/starcast-web/src/desktop/bridge.ts`, `packages/starcast-desktop/src/bridge.js`, `src-tauri/src/commands.rs` |
| Seller config from `sell` | `packages/starcast-node/src/sell.ts`, `cli/src/v2_sell.ts` |

- `packages/starcast-protocol/testdata/v2_wire_vectors.json` holds the vectors that all of them are tested against. Do not edit a vector to make a test pass.
- The CLI has its own copy of the protocol, so that `@stellar/stellar-sdk` stays its only dependency. `cli/src/v2_tests/parity.test.ts` compares the two.

### Contracts

- **No floats, no `unsafe`** in what is compiled to WASM, `overflow-checks = true`, and no Clippy warnings. `scripts/audit_wasm_no_floats.py` fails on anything it does not know.
- **Set up in `__constructor` only.** Never add an `init()` that somebody else could call first.
- **Buyers can always leave.** Nothing may stop `withdraw` of the available balance, nor the refund after `request_close` or a channel's expiry.
- **A module needs both** the admin's admission, after the timelock, and the buyer's approval. A freeze or a revoked approval stops new locks and never touches those that exist.
- **Channel records are never deleted.** The ID is what stops a `ReserveAuth` from being used twice.
- **The seller is paid even if the treasury cannot be.** The fee then waits in `starcast-deposits`.

### Money

- Amounts are in stroops of USDC (0.0000001), prices in whole nanodollars per token. Integers only.
- **A buyer signs only what it has checked** against its own counts: prices, tokens, the total, and the hashes of request and reply. If anything is off, it signs nothing.
- Contract IDs, the network and the token come from trusted settings, never from what a server says.
- A seller settles before the channel ends. After a refund its voucher is worth nothing.

### Privacy

- **A reply to an encrypted request has to be encrypted.** No fallback to plain text, and no option that hides one.
- **The relay reads everything.** Whatever comes from it is labelled "Not end-to-end encrypted", it answers only where the user picked it, and messages that were encrypted for a seller are never sent to it.
- **Attached files never reach web search.** The web app asks for no search while a file is attached or part of the chat that is sent (`sendFreeMessage` in `lib/chat.ts`), and the relay cuts files out of queries (`ml/web_search.py`). Keep both.
- **Links and text from searches are untrusted.** They go through `lib/web_search.ts`, which lets out plain text and public links only.
- **The CLI's proxy masks secrets** in prompts before they leave the machine. Requests from websites are refused unless their origin was allowed.

### Web app

- **No key in plain text.** The demo wallet's seed is encrypted with an AES key in IndexedDB that no script can read. The key that signs for Freighter users is never stored.
- **Chats are saved encrypted**, the same way (`lib/chat_history.ts`). If the browser cannot encrypt, they are not saved. The JSON export names each field it writes, so nothing gets in by accident.
- **Strict policy:** `script-src 'self'`, and a list of hosts it may connect to. No CDN: fonts, formulas and the PDF worker come from the app itself. The policy is in `packages/starcast-web/index.html` *and* in `infra/shims/web-server.mjs`. Browsers apply both, so change both.
- `@stellar/stellar-sdk` and the Freighter API are loaded when needed, through `lib/stellarSdk.ts`.

### Desktop app

- **No Electron.** Tauri 2 with the system's web view, small and quick to start.
- **Keys stay in Rust**, in the system's keychain. The page asks for signatures and never sees a key. `keys/rules.rs` decides what may be signed: add a new kind of message there, never a way around it.
- **The page talks to no host.** Rust does, and only to those in `network.rs`: the web app's hosts without the relay. A test compares the two lists.
- Chats are stored as plain text in the app's own storage. Say so if you describe the app's privacy.
- The `drive` feature hands the page to a test driver. It must never be in a release build.

### Relay (`ml/`)

- Provider keys come from environment variables only (`api_key_env` in a model file, never `api_key`), and are cut out of every error text (`sanitize_upstream_error`, `sanitize_public_error`).
- No redirects to follow, no cloud metadata addresses ever, and local addresses only with `STARCAST_ALLOW_LOCAL_UPSTREAMS=1`.
- Always send an explicit `User-Agent`. Friendbot and Cloudflare refuse Python's own.
- Keep the limits on body size, memory and threads, the CORS list (`MPP_CORS_ALLOW_ORIGINS`), and the daily caps on free replies.
- **Providers differ, and the adapters know how.** Keep their rules, in `relay_upstreams.py` and `bedrock_relay_server.py`, when you add a model:
  - OpenAI: the Responses API with `store: false` and `strict: false` tools.
  - Anthropic: version `2026-10-21` refuses `temperature` and `top_p`, so they are left out.
  - Bedrock: always an explicit `maxTokens`, never `temperature` and `topP` together for newer Claude models, no assistant message at the end where the model refuses it, and adaptive retries.
- **Paid replies** still work through v1 channels and vaults. No v2 app uses them, but the code is live, so its tests stay. A voucher has to be exactly tokens times price, a live relay checks channels and vaults on the ledger and refuses what it cannot check, and the final charge follows [docs/RELAY.md](docs/RELAY.md).

---

## 3. Checks

Run those of every part you change, and `make check-all` before you call a larger change done. They need no key and no network once the packages are installed.

| Command | What it checks |
| :--- | :--- |
| `make check-all` | All of the following up to `check-scripts` |
| `make check-rust` | Clippy, both WASM builds, the float audit, and all contract tests, also those of the compiled contracts |
| `make check-wasm` | Only the builds and the audit |
| `make check-packages` | Protocol, directory, points, node: types, build, tests |
| `make check-web` | Web app: types, build, unit tests |
| `make check-cli` | CLI: types, build, tests, and what would be published |
| `make check-ml` | Relay |
| `make check-scripts` | Scripts, with the real node and directory |
| `make check-web-browser` | The web app and the desktop page in Chromium (Playwright) |
| `make check-desktop` | Desktop app: page, Node tests, Rust check and tests |

One package alone: `npm run typecheck && npm run build && npm test` in its folder. One relay test: `cd ml && uv run python test_free_tier.py`.

**Set up once:**

```bash
rustup target add wasm32v1-none
cargo install --locked stellar-cli --version 30.0.1
(cd ml && uv sync --frozen)
(cd packages/starcast-web && npx playwright install chromium)
```

- **Python:** `make` uses `ml/.venv` if it is there, and `python3` if not. `PYTHON=/path/to/python` picks another.
- **Disk:** the two Rust build folders take a few GB. `make clean` deletes both. `CARGO_INCREMENTAL=0` keeps them smaller.
- **A busy machine:** the browser suite `rendering` and the protocol suite `settlement_soroban` have time limits. `npm run test:browser` therefore runs `rendering` after the others. If one fails while other heavy jobs run, run it again alone before you look for a bug. Do not raise the limits.
- **CI** (`.github/workflows/ci.yml`) runs the same `make` targets. The browser and desktop checks are not part of it.

---

## 4. Deploying

Only when the user asks for it.

- **Services:** `infra/deploy-vps.sh`, described in [infra/README.md](infra/README.md). `web-server.mjs`, the other shims and the relay are not part of it and are copied by hand.
- **Contracts:** `scripts/deploy_testnet_v2.py`. It writes to `~/.starcast/live-e2e-v2/`, outside of git.
- **A seller on a Colab GPU:** `scripts/colab_v2_node.py`. Always end with `--stop`, or the GPU goes on costing money.

---

## 5. Git and secrets

- **Never commit** `strategy/`, `bedrock/`, `.stellar/`, `.env*`, `*.key`, `ml/.venv/`, `target/`, `dist/`, `node_modules/`, anything from `~/.starcast/`, or `docs/REVIEW.md`.
- **No secrets and no local paths** in code, tests, docs or commit messages: Stellar `S...` keys, API keys, tunnel tokens, `HF_TOKEN`, AWS credentials or account IDs, `/Users/...`.
- **Never print a secret**, not in logs and not in errors. `redactSecrets` is there for text that may hold one.
- **No remote writes unless the user asks:** no `git push`, no `gh pr merge`, no `stellar contract deploy`.
