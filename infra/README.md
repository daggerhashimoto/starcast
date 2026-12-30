# Starcast production infrastructure

The original VPS inventory came from 2026-12-27 at `0ae01b6662a4fc5941e861c91ce595c94cbc83cf`.
The templates here have since changed. See [the Testnet runbook](OPERATIONS.md) for the current release checks,
offline initialization, seller opt-in, backup, recovery and alarms. No production network is approved by these checks.

**There are no secrets in this folder.** Credentials live only in root-owned files under `/etc/starcast-*` on the host.
This page names each file and variable and shows placeholders, never values. Variables are listed in tables rather than
as assignments, so that a secret scan of this folder stays at zero matches.

## Layout

| Path here | Path on the host |
|---|---|
| `deploy-vps.sh` | Not installed. Run it from a checkout, see [Deploying a commit](#deploying-a-commit) |
| `release.mjs`, `release-formats.json` | Offline release inventory, Testnet configuration checks and rollback compatibility |
| `state.mjs` | Offline service backup and isolated restore from a built checkout |
| `managed-readiness.mjs` | [Local evidence review](MANAGED.md) for a possible hosted service. It grants no access or funding. |
| `shims/modal-shim.mjs` | `/opt/starcast-directory/modal-shim.mjs` |
| `shims/phala-shim.mjs` | `/opt/starcast-directory/phala-shim.mjs` |
| `shims/web-server.mjs` | `/opt/starcast-directory/web-server.mjs` |
| `systemd/*.service` | `/etc/systemd/system/*.service` |

Also on the host, and not copied here:

| Path | What it is |
|---|---|
| `/opt/starcast-directory/node22/` | Node 22 runtime used by every v2 service (v22.14.0) |
| `/opt/starcast-directory/app/packages/starcast-{protocol,directory,points,node}/` | Built packages: `dist/`, `package.json`, lockfile, `node_modules/` |
| `/opt/starcast-directory/app/web-dist/` | Built `packages/starcast-web` |
| `/opt/starcast-directory/app/COMMIT` | Full hash of the deployed commit |
| `/opt/starcast-directory/app/RELEASE.json` | Verified package and web hashes, installed and expected service files, client versions, network policies and storage compatibility |
| `/opt/starcast-directory/app/.previous/` | The version before, which `deploy-vps.sh` keeps until the next deployment |
| `/opt/starcast-relay/app/ml`, `/opt/starcast-relay/venv` | Relay code and its Python environment |
| `/opt/starcast-search/` | Search service, from the separate `starcast-search` repository |
| `/usr/local/bin/cloudflared` | Tunnel client |
| `/var/lib/starcast-directory/state.json` | Directory state |
| `/var/lib/starcast-directory/history.json`, `probes.json` | Signed terms history and a separate private probe export |
| `/var/lib/starcast-points/` | Points index, cursor and audits |
| `/var/lib/starcast-points/lifecycle/` | Independently replayable channel and deposit event archive |
| `/var/lib/starcast-node-modal/`, `/var/lib/starcast-node-phala/` | State of each seller node |
| `/var/lib/starcast-phala-shim/` | Provider journal and initialization marker used by the shim unit |

## Shims

| Script | Listens on | What it does |
|---|---|---|
| `modal-shim.mjs` | `127.0.0.1:8398` | Sits between the Modal seller node and a scale-to-zero vLLM endpoint on Modal. Answers `/v1/models` and `/health` itself, so heartbeats never wake the GPU. Forwards only `POST /v1/chat/completions`, and retries while Modal wakes up. |
| `phala-shim.mjs` | `127.0.0.1:8399` | Answers `/v1/models` and `/health` locally. Persists holds, results and invoice evidence across restarts. Paid dispatch requires a positive provider cap and remaining local headroom. |
| `web-server.mjs` | `127.0.0.1:8392` | Static server for `app.0ai.run`. Sends the security headers and Content-Security-Policy, and returns 404 for missing assets instead of the app page. |

Both shims exit with code 2 at startup if a required variable is missing or its URL has the wrong form. `phala-shim.mjs` also
does if a limit or price is set to anything but a number of 0 or more, such as `0,25` or nothing at all.

### Differences from the live files

The following comparisons describe the original host snapshot. Recheck the actual installation before every rollout.
Directory and points now require existing state. The Phala shim checks for durable storage and each seller requires
its own approval. Copying a service template grants no right to publish.

- **`web-server.mjs`** lets the web app connect to `https://starcast-gateway.0ai.run`, the free relay, as the policy in
  `packages/starcast-web/index.html` does. A browser applies both policies, so without this the relay's models never
  show. It also knows `.ttf`, next to the `.woff2`, `.woff` and `.mjs` that it had: formulas use fonts from the app
  itself, and PDFs a worker from the app itself, and `nosniff` has the browser refuse a worker of the wrong type. It closes
  the file of a download that the browser gives up. The live one keeps each of them open.
- **Both shims** have a header comment, an `AUTH_SCHEME` constant, and an `authorization` line that uses it. The header they
  send is the same. The live files held no secret either; the wording changed only so that a scan for bearer credentials
  finds nothing.
- **Both shims** no longer log the whole upstream URL when they start. `modal-shim.mjs` logs `[configured]`, as the address of
  the Modal endpoint is private, and `phala-shim.mjs` logs the host.
- **`phala-shim.mjs`** refuses to start with a limit or price that is not a number. The live one starts without that limit. It
  also counts all the output tokens that a request asks for, not 32,768 at most, and 32,768 if a request names no limit.
- **`modal-shim.mjs`** accepts only a plain `MODAL_BASE_URL`: no user name, password, port or path other than `/v1`. Node
  repeats a URL with credentials in its error text, which is logged.

`deploy-vps.sh` touches none of the three. To update one, copy it to its path on the host and restart its unit, such as
`starcast-web` or `starcast-modal-shim`. Restarting a shim restarts its seller node too. Copy `web-server.mjs` before
deploying a web app whose policy names a new host, and add the web app to `MPP_CORS_ALLOW_ORIGINS` of the relay, see
[`relay.env`](#etcstarcast-relayrelayenv). The old start-up lines of the shims stay in the journal until it rotates.

| Original file | SHA-256 in the 2026-12-27 inventory |
|---|---|
| `modal-shim.mjs` | `8a0b4d802a144ee1c08252dc2dbd609f28715fd2d8caf4c8984440450e6c1453` |
| `phala-shim.mjs` | `680d1612da2561d934a984132d8e9abc609d2ae204e33cfb93bb433d5e23a68d` |
| `web-server.mjs` | `b481858c08c980851d2864ab1c41c6bc15358ee8deb1c81f6610d2fc80ad2cb1` |

## Services

| Unit | Purpose | Port | Runs as | Reads |
|---|---|---|---|---|
| `starcast-web` | Static server for `app.0ai.run` | 8392 | dynamic user | none |
| `starcast-directory` | Seller directory, prober and Testnet faucet, `directory.0ai.run` | 8390 | root | `shopper.env`, `faucet.secret` |
| `starcast-points` | Points indexer and API, `points.0ai.run` | 8395 | root | none |
| `starcast-modal-shim` | Runs `modal-shim.mjs` | 8398 | root | `/etc/starcast-node-modal/env` |
| `starcast-node-modal` | Seller node for `Qwen/Qwen3-8B` | none | root | `config.json`, `seller.secret`, `release.env` |
| `starcast-phala-shim` | Runs `phala-shim.mjs` | 8399 | root | `/etc/starcast-node-phala/env` |
| `starcast-node-phala` | Seller node for `qwen/qwen4-35b-a3b` | none | root | `config.json`, `seller.secret`, `release.env` |
| `starcast-directory-named-tunnel` | Cloudflare tunnel for the v2 services | none | root | `/etc/starcast-directory/cloudflared.env` |
| `starcast-directory-quick-tunnel` | Temporary tunnel without an account. **Disabled and inactive; kept for reference** | none | root | none |
| `starcast-relay` | Free-reply relay, `starcast-gateway.0ai.run` | 8787 | `starcast-relay` | `relay.env`, `search.env`, `key.env` |
| `starcast-relay-tunnel` | Cloudflare tunnel for the relay | none | dynamic user | `/etc/starcast-relay/cloudflared.env` |
| `starcast-search` | Search service for the relay | 8890 | `starcast-relay` | `search.env` |

- There are no `cloudflared*.service` files on the host. Both named tunnels run through the `starcast-*-tunnel` units.
- Tunnel routes (which hostname goes to which port) are configured in Cloudflare, not on the host.
- Each seller node has `Requires=` on its shim, so stopping or restarting a shim does the same to its node.
- The points service gives up on a round after `--round-timeout-sec` (180) and starts the next one. If no round ends for
  `--stall-exit-sec` (at least 300), it exits, and systemd starts it again. Raise the first if an audit needs longer.
- The relay, its tunnel and the search service start only if their env files exist (`ConditionPathExists`).
- The `C...` and `G...` values in the directory and points units are public Testnet contract and account addresses.
- SearXNG runs in Docker on `127.0.0.1:8888`, from `deploy/searxng/` in the `starcast-search` repository.

## Required files and variables

Env files and `.secret` files are `root:root` with mode `0600`. The two `config.json` files are `0640`.

### `/etc/starcast-directory/cloudflared.env`

| Variable | Description | Placeholder |
|---|---|---|
| `TUNNEL_TOKEN` | Cloudflare token of the v2 tunnel | `<CLOUDFLARE_TUNNEL_TOKEN>` |

### `/etc/starcast-directory/shopper.env`

| Variable | Description | Placeholder |
|---|---|---|
| `STARCAST_SHOPPER_SECRETS` | Secret seeds of the funded Testnet accounts that test sellers, separated by commas | `<STELLAR_SECRET_SEED>,<STELLAR_SECRET_SEED>` |

### `/etc/starcast-directory/faucet.secret`

Not an env file. It holds one line: the secret seed of the Testnet account that pays the faucet, `<STELLAR_SECRET_SEED>`.
The directory reads it through `--testnet-faucet-secret-file`.

### `/etc/starcast-node-modal/env`

The file name has no `.env` ending.

| Variable | Required | Description | Placeholder |
|---|---|---|---|
| `MODAL_BASE_URL` | yes | Private URL of the Modal endpoint, on `modal.run` or `modal.direct`, with or without `/v1` | `https://<MODAL_ENDPOINT_HOST>` |
| `VLLM_API_KEY` | yes | Key that the vLLM server on Modal expects | `<VLLM_API_KEY>` |
| `SHIM_HOST`, `SHIM_PORT` | no | Listen address | `127.0.0.1`, `8398` |
| `SHIM_MODEL_ID` | no | Model name to report | `Qwen/Qwen3-8B` |
| `SHIM_MAX_MODEL_LEN` | no | Context length to report | `16384` |
| `SHIM_WAKE_RETRY_MS` | no | How long to retry while Modal wakes up | `95000` |

### `/etc/starcast-node-phala/env`

The file name has no `.env` ending. The unit itself sets the port, model and limits.

| Variable | Required | Description | Placeholder |
|---|---|---|---|
| `PHALA_AI_API_KEY` | yes | Phala inference key | `<PHALA_AI_API_KEY>` |
| `PHALA_BASE_URL` | no | One of the two public API addresses the shim accepts | `https://inference.phala.com/v1` |
| `SHIM_HOST`, `SHIM_PORT` | no | Listen address | `127.0.0.1`, `8399` |
| `SHIM_MODEL_ID`, `SHIM_MAX_MODEL_LEN` | no | Model name and context length to report | `qwen/qwen4-35b-a3b`, `262144` |
| `SHIM_MAX_DAILY_REQUESTS` | no | Requests allowed per UTC day | `250` |
| `SHIM_MAX_DAILY_USD` | no | Estimated spend allowed per UTC day | `0.25` |
| `SHIM_PROVIDER_DAILY_USD` | for paid requests | Operator confirmation of the enforced upstream cap. Missing or zero leaves paid dispatch off. The lower of this and the local cap applies | `<ENFORCED_USD_CAP>` |
| `SHIM_STATE_DIR` | no | The isolated journal directory. The standalone shim defaults to `~/.starcast/phala-shim` | `/var/lib/starcast-phala-shim` |
| `SHIM_PAUSED` | no | Set to `1` to halt new forwarding while investigating charges | `0` |
| `SHIM_INPUT_USD_PER_TOKEN`, `SHIM_OUTPUT_USD_PER_TOKEN` | no | Prices used for the estimate | `0.00000006`, `0.00000036` |

### `/etc/starcast-node-modal/` and `/etc/starcast-node-phala/`: node files

| File | Description |
|---|---|
| `seller.secret` | One line: the seller's secret seed, `<STELLAR_SECRET_SEED>`. The unit passes its path in `STARCAST_NODE_SECRET_FILE` |
| `config.json` | Node settings: `directory_url`, `chain`, `rpc_url`, `channels_contract`, `deposits_contract`, `data_dir`, `endpoint.mode`, and `plugins[]` with `plugin`, `base_url` (the shim on this machine), `allow_local`, `continuous_usage` and `offerings[]`. Holds no key |
| `release.env` | Seller-controlled publication approval. Only after reviewing rights and costs may that seller supply `STARCAST_SELLER_RELEASE_FLAGS` with the value `--publish --confirm-rights`. Without both flags the directory-backed process stops. |

### `/etc/starcast-relay/key.env`

| Variable | Description | Placeholder |
|---|---|---|
| `FEATHERLESS_API_KEY` | Key for the hosted open models that the relay serves | `<FEATHERLESS_API_KEY>` |

### `/etc/starcast-relay/search.env`

Read by both the relay and the search service.

| Variable | Description | Placeholder |
|---|---|---|
| `STARCAST_SEARCH_AUTH_TOKEN` | Shared token between the relay and the search service | `<RANDOM_TOKEN>` |
| `STARCAST_SEARXNG_URL` | SearXNG address | `http://127.0.0.1:8888` |
| `STARCAST_SEARCH_HOST`, `STARCAST_SEARCH_PORT` | Listen address of the search service | `127.0.0.1`, `8890` |

### `/etc/starcast-relay/relay.env`

Settings, not credentials. The placeholders are examples; check the host for the values in use.

| Variable | Description | Placeholder |
|---|---|---|
| `STARCAST_FREE_ONLY` | Serve free replies only | `1` |
| `STARCAST_FREE_DAILY_USD_CAP` | Most that all free replies of a UTC day may cost | `3.00` |
| `STARCAST_CLIENT_IP_HEADER` | Header in which the proxy puts the visitor's IP | `cf-connecting-ip` |
| `STARCAST_DIRECT_PROVIDERS` | Providers to enable, separated by commas | `open-models` |
| `MPP_CORS_ALLOW_ORIGINS` | Web apps that may call the relay from a browser, separated by commas. It has to name `https://app.0ai.run`, or the browser refuses the relay's answers there. Restart `starcast-relay` after a change | `https://app.0ai.run` |
| `STARCAST_RELAY_MODELS` | Models to serve, separated by commas | `<MODEL_ALIAS>,<MODEL_ALIAS>` |
| `STARCAST_RELAY_DEFAULT_MODEL` | Model used when a request names none | `<MODEL_ALIAS>` |
| `STARCAST_SEARCH_URL` | Address of the search service. The host has it under the older name `STARCAST_SEARCH_SERVICE_URL`, which still works | `http://127.0.0.1:8890` |
| `STARCAST_SEARCH_SERVICE_MODE` | Search mode. Unknown values fall back to `agentic` | `agentic` |
| `STARCAST_WEB_SEARCH_MAX_HOPS` | Search rounds per reply, 1 or 2 | `2` |

The host also sets `STARCAST_SEARXNG_URL` and `STARCAST_WEB_SEARCH_PROVIDERS` here. The relay used them to ask SearXNG itself
when the search service was down. It no longer does: a reply then goes without sources. They can go once the relay is
updated. The search service reads its own `STARCAST_SEARXNG_URL` from `search.env`.

### `/etc/starcast-relay/cloudflared.env`

| Variable | Description | Placeholder |
|---|---|---|
| `TUNNEL_TOKEN` | Cloudflare token of the relay tunnel | `<CLOUDFLARE_TUNNEL_TOKEN>` |

### Set inside the units

| Variable | Unit | Description |
|---|---|---|
| `WEB_HOST`, `WEB_PORT`, `WEB_ROOT` | `starcast-web` | Listen address and folder to serve |
| `STARCAST_NODE_SECRET_FILE` | both seller nodes | Path of `seller.secret` |
| `PATH` | directory, points, nodes | Puts Node 22 first |
| `PYTHONDONTWRITEBYTECODE`, `PYTHONUNBUFFERED` | relay, search | Python runtime settings |

## Deploying a commit

`deploy-vps.sh` deploys the five v2 packages on Testnet. First follow [the runbook](OPERATIONS.md) to prepare the service
templates, exact approved commit, storage and verified rollback baseline. On the authorized host, preview the actions with

```sh
REF="$REVIEWED_COMMIT" infra/deploy-vps.sh --dry-run
```

It never reads the env files or secrets, and does not deploy the relay, the search service, the shims, or the units. In order, it:

1. Checks systemd's loaded fragments, drop-ins and pending reloads. Exports the commit from git into `/opt/starcast-directory/.build`.
   CLI and desktop sources are included for inventory checks only.
2. Builds `starcast-protocol`, `starcast-directory`, `starcast-points`, `starcast-node` and `starcast-web`.
3. Prepares them in `app/.next`, checks the live files against their reviewed templates, verifies the CSP over loopback,
   writes `RELEASE.json` and checks that the previous release has compatible state and network settings.
4. Rechecks systemd and records which seller nodes are active. An unstable service state stops rollout. Swaps the packages in one by one,
   keeps the version before in `app/.previous`, writes the full hash to `app/COMMIT` and verifies all staged assets again.
5. Restarts `starcast-web`, `starcast-directory`, `starcast-points` and only the previously active seller nodes.
   The shims and tunnels keep running. A node may take up to 90 seconds to stop.
6. Waits until the web app serves the new version, the directory and the points service answer, and all selected units are active.
   If they don't within a minute, it puts the version before back.
7. Waits until the points service has read the chain past the moment of the restart, for up to 5 minutes. If it doesn't,
   the new version stays, as this also depends on the chain.

| Exit code | Meaning |
|---|---|
| 0 | All is well |
| 1 | Nothing was changed, or the version before is back |
| 2 | Bad usage |
| 3 | The new version is live, but a last check failed |
| 4 | Restoration failed. Inspect the installed files, `app/.previous` and service status before another attempt |

All settings are optional variables, and `--help` lists them. The most useful ones are `REPO_DIR` and `REF`, to deploy
another checkout or commit, and `PUBLIC_WEB_URL`, `PUBLIC_DIRECTORY_URL` and `PUBLIC_POINTS_URL`, to check the public
addresses as well. To go back to an earlier version, run it again with `REF` set to that commit. A build needs about 1 GB
on disk. The host has 8 GB of memory and runs other work, so each build step gets 2 GB at most (`BUILD_MEMORY_MB`).

Afterwards, check that `directory.0ai.run/v1/health` shows the expected connected sellers.
Check each intentionally published service separately. A connected tunnel alone says nothing about its last probe.

### Health of the points service

| Address | Answers | For |
|---|---|---|
| `/v1/health` | Always 200 while the process runs. Read `ok` and `stale` in the body | People, dashboards |
| `/v1/ready` | The same body, with 503 when the index is stale. 200 for a short time after a start, while the first round runs | Monitors, `deploy-vps.sh` |
| `/v1/lifecycle/status` | Per-contract cursor, source window, processed ledger, missing ranges, reconciliation, storage lifetimes and alerts | Payment and archive operators |
| `/v1/activity?network=...&contract=...` | Request and settlement counts by evidence source. Unclassified request counts are unknown | Operators and public activity reports |

After changing a unit file, run `systemctl daemon-reload` before the restart.

## Host settings

- `/swapfile`: 4 GB, listed in `/etc/fstab`.
- `/etc/sysctl.d/99-starcast-swap.conf`: sets `vm.swappiness` to 10.
