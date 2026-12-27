# Starcast

An open market for AI inference. Pay by the token in USDC on Stellar, with no account and no subscription, and talk to a seller whose server is the only one that can read your messages.

- **Buyers** put a few USDC into a contract and use any model on offer, from the web app, the desktop app, or any tool that speaks the OpenAI or Anthropic API. What is not spent can be taken back at any time.
- **Sellers** run one command next to vLLM, Ollama, LM Studio or SGLang, or in front of a hosted API. No port has to be open.

Everything runs on Stellar **Testnet**, with test money.

## Try it

**In the browser:** [app.0ai.run](https://app.0ai.run). It starts with a demo wallet, or connects to Freighter.

**From your tools**, with the CLI in this repository (Node 22.12 or newer):

```bash
cd cli && npm ci && npm run build && npm link
starcast init     # makes a wallet, gets test money, and prints what to start next
```

The local proxy that `init` sets up then answers Claude Code, Cursor, Codex and the OpenAI SDKs. See [cli/README.md](cli/README.md).

**Sell** a model that runs on this machine:

```bash
npm --prefix packages/starcast-protocol ci
npm --prefix packages/starcast-directory ci
npm --prefix packages/starcast-node ci
starcast sell --dry-run     # shows what it found and what it would do
starcast sell
```

## How a reply is paid

```text
1. deposit   The buyer puts USDC into starcast-deposits, and lets starcast-channels reserve parts of it.
2. find      The buyer asks a directory for a model, and checks the seller's signed offer.
3. open      With the first request, the buyer signs a permission to lock an amount for this seller.
             The seller opens the channel on Stellar.
4. talk      Request and reply are encrypted between the two. The seller ends with a signed receipt.
5. pay       The buyer checks the receipt and signs for the total so far. This costs no fee.
6. settle    The seller cashes in the last signature. The rest goes back to the buyer.
```

If the seller disappears, the buyer asks for the channel to be closed and gets everything back once a timeout is over. The full protocol is in [docs/SPEC.md](docs/SPEC.md).

## Who can read what

| | Seller through a directory | Free relay |
| :--- | :--- | :--- |
| Costs | USDC per token | Nothing, within daily limits |
| Encrypted from you to the seller | Yes, for sellers that support it (`STARCAST_E2EE_V1`). The web app marks them | **No. The relay reads your messages and passes them on to the provider of the model** |
| Web search | No, as a server would have to read your messages | Yes, but not while a file is attached, so that nothing in it gets into a search |
| Where | Web app, desktop app, CLI | Web app only |

- **The seller itself always reads your prompt**, because its model has to. Payments and addresses are public on Stellar.
- **Nothing proves which model answered.** The directory tests sellers with small paid requests and lists those that pass.
- **Your chats stay with you.** The web app saves them in your browser, encrypted with a key that no script can read out, and exports them as JSON. The desktop app keeps them on your computer, without encryption of its own.

More on the relay: [docs/RELAY.md](docs/RELAY.md).

## Contracts on Testnet

Version 2.1, in Rust, without floating-point instructions:

| Contract | ID |
| :--- | :--- |
| `starcast-deposits` holds buyers' USDC | [`CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO`](https://lab.stellar.org/r/testnet/contract/CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO) |
| `starcast-channels` checks signatures and deadlines | [`CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S`](https://lab.stellar.org/r/testnet/contract/CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S) |

Payments are in [Circle's Testnet USDC](https://faucet.circle.com). XLM pays only network fees and reserves.

## What is in here

```text
contracts/
  starcast-deposits/    Holds the USDC of all buyers
  starcast-channels/    Payment channels between a buyer and a seller
crates/
  starcast-wire/        The exact bytes that a buyer signs
packages/
  starcast-protocol/    Formats, encryption, metering, receipts and settlement
  starcast-directory/   Lists and tests sellers, and tunnels to those without an open port
  starcast-points/      Weekly points for buyers and sellers. They have no monetary value
  starcast-node/        The seller
  starcast-web/         The web app
  starcast-desktop/     The desktop app: Tauri 2, with keys in the system's keychain
cli/                    init, sell, vault and proxy
ml/                     The relay for free replies and web search
infra/                  What runs on our server, and how it is deployed
scripts/                Contract deployment, a seller on a Colab GPU, and the float audit
docs/                   The protocol, and the relay
```

## Build and test

You need Node 22.12 or newer, Rust with the target `wasm32v1-none`, `stellar-cli` 30.0.1, and Python 3.11 or 3.12 with [uv](https://docs.astral.sh/uv/).

```bash
(cd ml && uv sync --frozen)
make check-all
```

This runs every offline check: contracts, packages, web app, CLI, relay and scripts. Each has a target of its own, such as `make check-cli`. Two are not part of it:

```bash
(cd packages/starcast-web && npx playwright install chromium)
make check-web-browser    # the web app and the desktop page in Chromium
make check-desktop        # the desktop app, which needs what Tauri needs
```

To work on the web app, start it with `npm run dev` in `packages/starcast-web`. To build the desktop app, run `npm ci && npm run build` in `packages/starcast-desktop`, after `npm ci` in `packages/starcast-web`.

[AGENTS.md](AGENTS.md) has the rules that changes must keep, for people as well as for coding agents.

## Starcast v1

The first version had verified model weights with fraud proofs, and a vault shared by several providers. Its contracts, web app, CLI commands and documents are at the git tag `v1-final`:

```bash
git checkout v1-final
```
