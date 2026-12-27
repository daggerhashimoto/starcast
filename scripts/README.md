# Starcast scripts

| File | What it does |
| :--- | :--- |
| `audit_wasm_no_floats.py` | Fails if a compiled contract holds a floating-point type or instruction. Without arguments it audits `starcast_deposits.wasm` and `starcast_channels.wasm` in `target/`. |
| `deploy_testnet_v2.py` | Builds, audits and deploys both contracts on Stellar Testnet, or on Mainnet with `--network mainnet`, and lets `starcast-deposits` admit `starcast-channels`. |
| `colab_v2_node.py` | Rents a Google Colab GPU, runs vLLM and a seller node on it, and keeps them running. |
| `stellar_cli.py`, `colab_cli.py` | How those two call the `stellar` and `colab` command-line tools. |
| `test_v2_scripts.py` | Offline tests for all of it. `make check-scripts` runs them. |

Each script explains itself with `--help`. None of them prints a secret key or takes one as an option.

## Deploy the contracts

Needs the `stellar` CLI with a funded identity (`--identity`, or `STELLAR_IDENTITY`).

```bash
python3 scripts/deploy_testnet_v2.py --with-seller
```

This writes `deployment_v2.json` (contract IDs and settings, nothing secret) and `secrets_v2.json` (the seller's key, mode `0600`) to `~/.starcast/live-e2e-v2/`. Both stay out of git. An existing seller key is always kept, and so is the manifest of the deployment before.

A module that was proposed can be activated for about a day once its timelock is over. `--resume` finishes a deployment that was interrupted, and proposes the module again if that day was missed.

**This spends money on Mainnet.** It needs `--network mainnet`, an RPC server, and a timelock of about a day or more (`--pending-module-delay`).

## Sell from a Colab GPU

Needs the `colab` CLI (`uv tool install google-colab-cli`), signed in to an account with compute units.

```bash
export STARCAST_NODE_SECRET_FILE=~/seller.secret     # the seller's Stellar secret key, readable only by you
python3 scripts/colab_v2_node.py --directory-url https://directory.0ai.run

python3 scripts/colab_v2_node.py --status
python3 scripts/colab_v2_node.py --stop
```

- **The seller's account** needs a USDC trustline and some XLM.
- **Contracts:** without other options, it uses the live Testnet contracts, as all buyers do. `--deployment-file ~/.starcast/live-e2e-v2/deployment_v2.json` takes the contracts and the seller of a deployment of your own instead. Then only buyers that use those contracts can pay it, so give it a directory of your own too.

- **Always end with `--stop`.** It lets the node settle its channels before the VM goes away, and ends the billing for the GPU. Receipts that were not settled are lost with the VM's disk. While a channel is left, it keeps the VM and says so.
- **No L4 free:** pass another `--gpu`, such as `A100`.
- **Context length:** the default of 24576 tokens fits the 24 GB of an L4 next to the model. Raise `--max-model-len` on a larger GPU.
