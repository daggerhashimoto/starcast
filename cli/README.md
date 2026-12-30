# Starcast CLI

Buy and sell AI inference by the token, paid in USDC on Stellar. This branch and its installer support Node 22.x from 22.13.0 onward, or Node 24 or later, with `node:sqlite` enabled. Legacy commands still run on Node 22.12. The only runtime dependency is `@stellar/stellar-sdk` 17.4.0.

## Quick start

See the [market walkthrough](MARKET.md) for the local installer, six client profiles, spending limits, gateway and recovery. From this directory, build the CLI and inspect its commands without an account.

```bash
npm ci
npm run build
node dist/index.js --help
node dist/index.js sell --discover --json
```

In these examples `starcast` means the installed command, or `node dist/index.js` from here. To buy, select a model and approve its sellers in the web app. Save the exported profile as `starcast-selection.json`. Review the model, rates, processors and limits locally. Running `starcast init --profile ./starcast-selection.json` sets up a Testnet identity, XLM, USDC trustline and a deposit of up to 5 test USDC. No browser or desktop signing key is needed.

- **Wallet.** `init` uses `--wallet`, `STARCAST_WALLET_SECRET`, `~/.starcast/client.key` or `~/.starcast/testnet-wallet.json`, in that order, and makes `client.key` (readable only by you) if there is none. `vault` and `proxy` use the same one. No secret key is printed.
- **Test USDC.** If the directory has no faucet, `init` shows your address and a link to Circle's. Get some there and run it again.
- **Deposit.** `--deposit <usdc>` deposits exactly that much each time it is passed. Without it, `init` deposits only if there is no deposit yet.

## Sell from this machine

`starcast sell` prepares a draft. Check exact local IDs with `sell --discover --json` and replace the sample model. Prices are whole nanodollars per token. For example, 100 means $0.10 per million tokens.

```bash
starcast sell --backend ollama --model qwen3:8b --price-in 80 --price-out 240 --dry-run --json
```

The node lives in `@starcast/node`. In a checkout, run `npm ci && npm run build` in `packages/starcast-protocol`, `packages/starcast-directory` and `packages/starcast-node`, in order. The CLI runs the node from the repository or `PATH`. It never downloads one. After checking the right to serve this model, the costs and the processor disclosure, run local qualification. This sends a fixed workload to the configured backend. Hosted APIs can charge real money.

```bash
starcast sell --backend ollama --model qwen3:8b --price-in 80 --price-out 240 --test-local --confirm-rights --json
```

`--tools` requests a tool check. `--write-only` writes the seller config and prepares the Testnet account. Publishing reruns local qualification and starts the seller. Use the final line from the repository root to inspect the separate local management commands.

```bash
starcast sell --backend ollama --model qwen3:8b --price-in 80 --price-out 240 --write-only
starcast sell --publish --confirm-rights
node packages/starcast-node/dist/cli.js manage --help
```

For a hosted draft, use `starcast sell --backend openai-compat --base-url <url> --api-key-env <NAME> --model <id> --price-in <nusd> --price-out <nusd>`. The config stores only the variable's name. `--non-interactive` suppresses prompts. `--chain stellar-mainnet` never deposits anything. The seller keeps a separate Mainnet key in `~/.starcast/node/seller-mainnet.secret`. Buyer `vault` and `proxy` operations run on Testnet only.

## `proxy` and `vault`

`starcast proxy --profile ./starcast-selection.json` uses port 8787, requires encryption, and authorizes only the selected model, approved sellers and selected client protocol. The supported protocols are OpenAI Chat Completions (`/v1/chat/completions`), OpenAI Responses (`/v1/responses`) and Anthropic Messages (`/v1/messages`). All sellers are paid from one deposit, which `starcast vault` manages.

The following commands show the legacy configuration. A bare proxy uses port 8377, automatic encryption and optional shared authentication. Legacy routing may fall back or lower output limits and has no scoped budget. A local placeholder key offers no access control.

```bash
starcast vault deposit 5 --testnet  # Deposit 5 test USDC and approve the channels module
starcast vault status --testnet     # Inspect funds and open channels
starcast proxy --directory https://directory.0ai.run --channels-contract CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S --mode cheapest
starcast vault close --testnet      # Ask sellers to settle after stopping the proxy
starcast vault withdraw --testnet   # Take back what is available
```

`starcast --help` lists all options. `v2-proxy` and `v2-vault` are older names for these two commands and do the same.

### Encryption and secrets

- **End to end** means a request is encrypted for the seller if the seller supports it (`STARCAST_E2EE_V1`), so the directory in between cannot read it. `--require-e2ee` uses only such sellers. The seller and any upstream providers it uses can read the prompt. A hosted seller can publish an alias such as `starcast/hosted/<provider>/<model>` to identify its route.
- **Secrets in prompts.** The proxy looks for API keys, private keys, passwords and Stellar secret keys before a request leaves this machine. By default (`--secrets mask`) it sends a placeholder and puts the secret back into the reply. `--secrets block` refuses such a prompt. Only legacy mode accepts `--secrets off`.
- **Keys on the command line** are visible to other users in the process list. Use `STARCAST_WALLET_SECRET` and `STARCAST_PROXY_API_KEY` instead of `--wallet` and `--api-key`.

### Who can use the proxy

Inference can spend the deposit. The proxy listens on `127.0.0.1` and checks browser origins.

- `--cors-origin <urls>` lets the web pages of these origins call it.
- In legacy mode `--api-key <key>` asks clients for this shared key. It is needed when `--host` is not a loopback address.

### Money

Deposits and prices are in USDC. XLM pays network fees and reserves. Market profiles, gateways and the public `vault --testnet` shortcut require Circle's Testnet USDC. Legacy custom deployments can select another token with `--token-contract` (or `STARCAST_TOKEN_CONTRACT_ID`), `STARCAST_ASSET_CODE` and `STARCAST_ASSET_ISSUER`.

Wallets, open channels and the latest signed receipts are kept in `~/.starcast` (or `STARCAST_STATE_DIR`), readable only by you.

## Build and test

```bash
npm ci
npm run typecheck
npm test
npm run test:install
npm pack --dry-run
```

One of the tests compares the CLI's copy of the v2 protocol with `@starcast/protocol`, so run `npm install && npm run build` in `packages/starcast-protocol` first. The CLI itself does not need that package.

## The first version

The commands for v1 payment channels and vaults (`stream`, `channel`, `refund`, `check-voucher` and the old `proxy` and `vault`) are gone. If you still have test money in a v1 channel or vault, get it out with the CLI at the git tag `v1-final`.
