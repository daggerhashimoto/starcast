# Starcast

An open market for AI inference on Stellar Testnet. Buyers pay sellers per token in Circle's test USDC, with no account and no subscription. XLM covers only network fees and reserves.

![Starcast web app](docs/screenshot.png)

## What you can do

**Chat in the browser** at [app.0ai.run](https://app.0ai.run). Start with a one-click browser demo wallet funded on Testnet, connect Freighter, or try free relay replies without a wallet.

**Use it from Claude Code, Cursor, Codex, or an OpenAI or Anthropic SDK** through the local CLI proxy. This needs Node 22.12 or newer:

```bash
cd cli && npm ci && npm run build && npm link
starcast init
```

`starcast init` creates a wallet, gets test funds, deposits USDC, and prints the `starcast proxy` command. The proxy listens on `127.0.0.1` and masks detected API keys, passwords, and private keys before prompts leave your machine. See [cli/README.md](cli/README.md).

**Sell a model** from vLLM, Ollama, LM Studio, SGLang, or a hosted API. After linking `starcast` above, build the packages and run:

```bash
make build-packages
starcast sell --dry-run
starcast sell
```

You do not need an open port. Sellers behind NAT receive requests through a WebSocket tunnel to the directory. See [docs/SELLERS.md](docs/SELLERS.md) for node configuration and custom HTTP plugins, or [scripts/README.md](scripts/README.md) to run a seller on a Google Colab GPU.

## How a reply is paid

1. **Deposit.** The buyer puts USDC into `starcast-deposits` and approves `starcast-channels` to lock parts of it. Buyers can withdraw unreserved USDC at any time.
2. **Find.** The buyer fetches signed seller offers from a directory and checks prices locally.
3. **Open.** With the first request, the buyer signs a `ReserveAuth` to cap how much this seller may lock. The seller opens the channel on Stellar.
4. **Talk.** Request and reply stream encrypted between buyer and seller where the seller supports `STARCAST_E2EE_V1` (X25519, AES-256-GCM, 64-byte padded chunks). The seller ends with a signed receipt.
5. **Pay.** The buyer checks token counts, prices, and hashes against what it sent and received, then signs a cumulative `SpendingAuth` voucher for the total so far. This stays off-chain and costs no Stellar transaction fee. If anything is off, the buyer signs nothing.
6. **Settle.** The seller submits the latest voucher to close the channel, paying a 2.5% default protocol fee capped at 5% in the contract. Any unspent reserve returns to the buyer.

If a seller disappears, the buyer calls `request_close` and gets the full lock back after the close timeout (15 minutes by default) or after the channel lifetime expires (24 hours by default). Full wire formats and encryption are in [docs/SPEC.md](docs/SPEC.md). System topology, NAT tunneling, probing, and recovery are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Who can read what

| | Paid seller | Free relay |
| :--- | :--- | :--- |
| Cost | Test USDC per token, priced in nanodollars and rounded once per channel | Free within daily limits |
| Encrypted to the seller | Yes, where supported, marked in the app | **No. The relay reads your messages and sends them to its model provider** |
| Web search | No, because search requires a server to read the query | Yes, turned off whenever a file is attached or part of the chat |
| Clients | Web app, desktop app, CLI proxy | Web app only |

- **The seller always reads your prompt** so its model can answer. A seller backed by a hosted API passes it on to that provider. Wallet addresses and settlements are public on Stellar.
- **Nothing on the ledger proves which model answered.** The directory runs small paid test requests and lists sellers that pass.
- **Storage depends on the app.** The web app saves chats in your browser encrypted with a non-extractable key and exports plain JSON on request. The desktop app keeps keys in the OS keychain and blocks all webview network access, but saves chats as plain text on disk.

Threat model and client isolation: [docs/SECURITY.md](docs/SECURITY.md). Free relay details: [docs/RELAY.md](docs/RELAY.md).

## Live on Testnet

| Service or contract | Link |
| :--- | :--- |
| Web app | [app.0ai.run](https://app.0ai.run) |
| Seller directory | [directory.0ai.run/v1/health](https://directory.0ai.run/v1/health), [offerings](https://directory.0ai.run/v1/offerings) |
| Points API, no monetary value ([docs](docs/POINTS.md)) | [points.0ai.run/v1/health](https://points.0ai.run/v1/health) |
| Free relay | [starcast-gateway.0ai.run/api/mpp/info](https://starcast-gateway.0ai.run/api/mpp/info) |
| `starcast-deposits` v2.1 | [`CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO`](https://lab.stellar.org/r/testnet/contract/CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO) |
| `starcast-channels` v2.1 | [`CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S`](https://lab.stellar.org/r/testnet/contract/CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S) |
| Circle Testnet USDC, [faucet](https://faucet.circle.com) | [`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`](https://lab.stellar.org/r/testnet/contract/CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA) |

Both contracts are `no_std` Rust on `soroban-sdk` 30.0.0. `starcast-channels` holds no funds, adding a new channel module takes both an admin timelock and buyer approval, and CI checks the compiled WASM for floating-point instructions. Storage layout, entrypoints, state transitions, and error codes are in [docs/CONTRACTS.md](docs/CONTRACTS.md).

## What is in here

```text
contracts/
  starcast-deposits/    USDC custody and module admission
  starcast-channels/    Payment channels
crates/
  starcast-wire/        Buyer-signed byte formats shared by contracts and clients
packages/
  starcast-protocol/    Wire codecs, encryption, metering, receipts, and settlement
  starcast-directory/   Seller listings, prober, and tunnel broker
  starcast-points/      Weekly points from settled protocol fees
  starcast-node/        Seller daemon
  starcast-web/         React 19 web app and desktop page
  starcast-desktop/     Tauri 2 desktop app, tested on macOS 15.4+ only
cli/                    init, sell, vault, and proxy
ml/                     FastAPI relay for free replies and web search
infra/                  VPS systemd units, shims, and deploy script
scripts/                Contract deployment, Colab GPU seller, and float audit
docs/                   ARCHITECTURE, CONTRACTS, POINTS, RELAY, SECURITY, SELLERS, SPEC, and screenshot.png
```

## Build and test

For the full offline suite, also install Rust with `rustup target add wasm32v1-none`, `stellar-cli` (`cargo install --locked stellar-cli --version 30.0.1`), and Python 3.11 or 3.12 with [uv](https://docs.astral.sh/uv/).

```bash
(cd ml && uv sync --frozen)
make check-all
```

`make check-all` checks the Rust contracts, packages, web app, CLI, relay, and scripts with no wallet or network needed. With Node alone, run `make check-packages check-web check-cli`.

Browser and desktop checks run separately:

```bash
(cd packages/starcast-web && npx playwright install chromium)
make check-web-browser
make check-desktop
```

Run the web app locally with `cd packages/starcast-web && npm ci && npm run dev`. Build the desktop app with `cd packages/starcast-desktop && npm ci && npm run build` after `npm ci` in `packages/starcast-web`.

[AGENTS.md](AGENTS.md) lists the invariants and checks for changes.

## Earlier version

The git tag `v1-final` holds Starcast v1, which used verified model weights with fraud proofs and a shared vault across providers:

```bash
git checkout v1-final
```

## License

GNU General Public License v3.0. See [LICENSE](LICENSE).
