# Starcast security model

This document summarizes the threat model and isolation boundaries across the Starcast contracts, wire encryption, web app, desktop app, CLI proxy, and free relay.

- Contract invariants and error codes: [CONTRACTS.md](CONTRACTS.md)
- `STARCAST_E2EE_V1` cryptography and signed message formats: [SPEC.md](SPEC.md)
- Free relay privacy and search guardrails: [RELAY.md](RELAY.md) and [ml/README.md](../ml/README.md)

---

## 1. Trust boundaries

| Property | Enforcement mechanism | Limit / residual risk |
| :--- | :--- | :--- |
| Buyer funds cannot be stolen by sellers or directories | On-chain Ed25519 signature checks (`starcast-channels`), dual module consent (admin timelock + buyer approval), unconditional `withdraw` and timeout refund (`starcast-deposits`) | Admin controls module admission after timelock; reviewers must verify proposed modules cannot self-upgrade WASM. |
| Buyer pays only verified token counts and agreed prices | `BuyerChannel` verifies manifest signature, receipt signature, `request_hash`, `response_hash`, pricing, and input/output bounds before signing `SpendingAuth` | Hidden reasoning tokens within `max_output_tokens` and up to 4,096 template input tokens are bounded, not independently tokenized. |
| Directory cannot read E2EE prompts, replies, or model choices | `STARCAST_E2EE_V1` (X25519 + HKDF-SHA256 + AES-256-GCM), `e2ee_hash` in signed `RequestAuth`, HMAC pricing/response hashes, 64B event and 2,048B error padding, no plaintext fallback | Directory sees buyer/seller metadata, timing, and padded sizes. |
| Seller runs the advertised model | Directory `SecretShopper` runs paid randomized probes and suspends failing offerings | No cryptographic proof of model weights on v2; a seller always reads decrypted prompts (and hosted sellers forward them upstream). |
| Public chain visibility | Stellar ledger records deposits, channel opens, and final settlements | Wallet addresses and settled totals are public on-chain. |

---

## 2. Web app (`packages/starcast-web`)

### Wallet key handling (`src/lib/wallet.ts`)

- **Demo wallet (Testnet):** generates a Stellar keypair in the browser, encrypts the seed with AES-256-GCM using a non-extractable `CryptoKey` (`extractable = false`) stored in IndexedDB (`database.ts`), and binds the `localStorage` key name as GCM AAD. Cross-tab creation uses an IndexedDB transaction (`claim`) so two tabs do not overwrite each other. No seed is stored in plain text.
- **Freighter:** Freighter signs on-chain transactions. For per-turn request auth and vouchers, the app generates a fresh ephemeral Ed25519 session key in memory for that page load and never stores it; closing the tab discards it.

### Encrypted browser chat history (`src/lib/chat_history.ts`)

- Chat threads are encrypted before hitting `localStorage` using a separate non-extractable AES-256-GCM `CryptoKey` in IndexedDB (`chat-history`), with the storage key bound as AAD.
- Fail-closed behavior: if WebCrypto or IndexedDB is unavailable, chats are kept only in memory for the open page and never written in plain text (`isSaved` becomes `false`).
- JSON chat export (`export_chats.ts`) explicitly enumerates every exported field so wallet or internal state cannot leak into exports.

### Dual-enforced Content Security Policy

Production enforces the same strict CSP in both [packages/starcast-web/index.html](../packages/starcast-web/index.html) and [infra/shims/web-server.mjs](../infra/shims/web-server.mjs) (browsers enforce the intersection of both):

- `default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'`
- `connect-src` restricted to `'self'`, `directory.0ai.run`, `points.0ai.run`, `starcast-gateway.0ai.run`, `soroban-testnet.stellar.org`, `horizon-testnet.stellar.org`, and `friendbot.stellar.org`.
- `referrer` set to `no-referrer`.
- No external CDNs: web fonts, KaTeX assets, highlight.js, and the PDF.js worker are bundled in the app and served with `nosniff`.

### Untrusted web search output (`src/lib/web_search.ts`)

All search titles and links returned by the free relay pass through `readWebSources`:

- Strips ASCII/Unicode control and bidirectional override characters (`plainLine`).
- Accepts only `http://` and `https://` URLs with no embedded credentials, no whitespace/control chars, max 2,048 chars, and a public hostname (rejects private/loopback/reserved IPv4 ranges, IPv6 literals, and `.localhost`/`.local`/`.internal`/`.lan`/`.home`/`.corp`/`.arpa`).
- Drops page snippets and keeps only sanitized `title` and `url`.

---

## 3. Desktop app (`packages/starcast-desktop`)

The desktop app uses Tauri 2 with the OS webview (no Electron) and is currently tested on macOS 15.4+ only. On Linux and Windows, native confirmation dialogs, secret reveal, and file pickers fail closed in `src-tauri/src/other.rs` (always returning false/none).

### Rust-enforced key isolation (`src-tauri/src/keys/`)

- The wallet's Ed25519 key is created and stored in the OS keychain (`keychain.rs` on macOS, `keyring.rs` elsewhere in release builds), zeroized on drop (`aws-lc-rs` / `zeroize`), and never exposed to the webview except through an explicit native confirmation flow (`wallet_show_secret`).
- Every signature request from the webview passes through `keys/rules.rs`, which refuses anything outside five exact formats bound to `TESTNET`:
  - `STARCAST_V2_REQ1` (48 bytes)
  - `STARCAST_V2_RSV1` (208 bytes), network hash + `starcast-channels` contract hash verified
  - `STARCAST_V2_TOP1` (164 bytes), network hash + `starcast-channels` contract hash verified
  - `STARCAST_V2_SPD1` (200 bytes), network hash + `starcast-channels` contract hash verified
  - Stellar transactions (`ENVELOPE_TYPE_TX` prefix `[0, 0, 0, 2]`, non-empty, `<= 132 KiB`) prefixed with the Testnet network hash.

### Zero-host webview and Rust network proxy (`src-tauri/src/network.rs`)

- Build verification (`scripts/page.mjs`) asserts that the compiled desktop page CSP is exactly `connect-src 'self' ipc: http://ipc.localhost`. The webview cannot talk to any remote host directly.
- All network calls go through Rust (`net_open`, `net_read`, `net_cancel`) with strict enforcement:
  - Allowlisted hosts only: `directory.0ai.run`, `points.0ai.run`, `soroban-testnet.stellar.org`, `horizon-testnet.stellar.org`, `friendbot.stellar.org`. The free relay is excluded and unreachable.
  - Only 11 request headers (`accept`, `content-type`, `x-app-*`, `x-client-*`, `x-starcast-*`) and 3 response headers (`content-type`, `retry-after`, `x-starcast-e2ee`) are forwarded.
  - Redirects are rejected (`redirect::Policy::none()`), referrer is disabled, no cookies or origin headers are sent, concurrency is capped at 64 open exchanges, and bodies are capped at 32 MiB.

### Storage and release-build guards

- **Plain-text chat storage:** unlike the web app, the desktop app stores chat history as plain text in its local app storage directory.
- **Test driver blocked in release:** `src-tauri/src/main.rs` fails compilation (`compile_error!`) if the `drive` automation feature is enabled in a release build. `scripts/build.mjs` remaps local compiler paths (`/starcast`, `/src`, `/cargo`, `/target`) and verifies macOS `.app` bundles with `scripts/check-release.mjs`.

---

## 4. CLI proxy (`cli/`)

- **Local binding and origin checks:** `starcast proxy` listens on `127.0.0.1:8377` by default and rejects browser requests unless their origin is explicitly listed via `--cors-origin`. Binding to a non-loopback `--host` requires `--api-key` (recommended via `STARCAST_PROXY_API_KEY`).
- **Prompt secret masking (`cli/src/shared/privacy.ts`):** scans outgoing prompts and tool arguments before they leave the machine for Stellar secret seeds (`S...`), PEM private keys, OpenAI/Anthropic/Stripe/GitHub/AWS/Slack/Google/SendGrid tokens, JWTs, credentials in URLs, and named secret assignments.
  - `--secrets mask` (default): replaces matches with deterministic placeholders before sending and restores original values in the reply.
  - `--secrets block`: rejects requests containing detected secrets.
  - `--secrets off`: disables scanning.
- **Local state and CLI arguments:** wallets, channels, and receipts live in `~/.starcast` (or `STARCAST_STATE_DIR`) with `0600` permissions. Pass secrets through `STARCAST_WALLET_SECRET` and `STARCAST_PROXY_API_KEY` rather than command-line flags so they do not appear in process lists.

---

## 5. Free relay separation (`ml/`)

- Free relay traffic is **not end-to-end encrypted**. The web app labels relay models explicitly, never forwards messages from encrypted seller threads to the relay, and disables web search whenever a file is attached or present in the chat.
- The relay enforces the same file-exclusion rule server-side (`ml/web_search.py`), blocks search queries containing secrets or >= 40-character excerpts from attached files, wraps search results in nonce-fenced `<untrusted_web_results>` blocks, follows no redirects, unconditionally blocks cloud metadata IPs (`169.254.169.254`), and scrubs upstream API keys from all logs and error responses.
