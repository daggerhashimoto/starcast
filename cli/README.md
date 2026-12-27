# Starcast CLI

Buy and sell AI inference by the token, paid in USDC on Stellar. Needs Node 22.12 or newer. Its only dependency is `@stellar/stellar-sdk` 17.4.0.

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

`starcast --help` lists all options. `v2-proxy` and `v2-vault` are older names for these two commands and do the same.

### Encryption and secrets

- **End to end:** a request is encrypted for the seller if the seller supports it (`STARCAST_E2EE_V1`), so the directory in between cannot read it. `--require-e2ee` uses only such sellers. The seller itself always reads the prompt, as its model has to.
- **Secrets in prompts:** the proxy looks for API keys, private keys, passwords and Stellar secret keys before a request leaves this machine. By default (`--secrets mask`) it sends a placeholder and puts the secret back into the reply. `--secrets block` refuses such a prompt and `--secrets off` sends it as it is.
- **Keys on the command line** are visible to other users in the process list. Use `STARCAST_WALLET_SECRET` and `STARCAST_PROXY_API_KEY` instead of `--wallet` and `--api-key`.

### Who can use the proxy

Every request spends from the deposit. So the proxy listens on `127.0.0.1` and refuses requests from websites.

- `--cors-origin <urls>` lets the web pages of these origins call it.
- `--api-key <key>` asks clients for this key. It is needed when `--host` is not a loopback address.

### Money

Deposits and prices are in USDC. XLM pays only network fees and reserves. The default is Circle's Testnet USDC; `--token-contract` (or `STARCAST_TOKEN_CONTRACT_ID`) picks another token, together with `STARCAST_ASSET_CODE` and `STARCAST_ASSET_ISSUER`.

Wallets, open channels and the latest signed receipts are kept in `~/.starcast` (or `STARCAST_STATE_DIR`), readable only by you.

## Build and test

```bash
npm ci
npm run typecheck
npm test
npm pack --dry-run
```

One of the tests compares the CLI's copy of the v2 protocol with `@starcast/protocol`, so run `npm install && npm run build` in `packages/starcast-protocol` first. The CLI itself does not need that package.

## The first version

The commands for v1 payment channels and vaults (`stream`, `channel`, `refund`, `check-voucher` and the old `proxy` and `vault`) are gone. If you still have test money in a v1 channel or vault, get it out with the CLI at the git tag `v1-final`.
