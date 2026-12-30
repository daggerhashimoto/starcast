# Testnet operations and recovery

Use a reviewed checkout and Node 24 or newer, or a 22.x release from 22.13 onward, with SQLite enabled for the CLI and experiments. All drills use generated identities, temporary directories, an in-memory Testnet-domain ledger and loopback HTTP. They spend no funds. They do not prove live capacity, distribution rights, customer demand or production readiness.

## Rehearse offline

```sh
make check-packages
make check-scripts
make check-market
node infra/release.mjs readiness --source .
bash -n infra/deploy-vps.sh
bash infra/deploy-vps.sh --dry-run
```

`make check-scripts` rebuilds the four service packages and runs the script tests. `make check-market` builds the packages and CLI and runs the seller, replica, operations and infrastructure drills. After `make build-packages`, select just the recovery, release, backup and local evidence checks with `node --test --test-concurrency=1 infra/*.test.mjs`. Run the Phala tests alone with `node --test infra/shims/phala-shim.test.mjs`.

The release check derives the USDC contract from the configured Testnet issuer and compares the web, CLI and service network settings. It checks the declared storage and exchange formats, the directory probe export path, the points lifecycle flag, supervised startup guards and seller opt-in. It reports `mainnet_allowed: false`. A production launch needs a separate decision. The release tools here have no command to enable it.

## Prepare one authority per state directory

Use local persistent storage, private directories with mode `0700`, and service files with mode `0600`. Keep credentials in the separately managed files in [the inventory](README.md). Check the mount and available space before starting a service. Never point two processes or hosts at copies of the same spending authority. Fence the old host, including its access to credentials, before failover.

1. Disable new paid admission. Keep voucher, close and withdrawal paths available. Save the running revision and an offline copy before migrating any existing state.
2. For a **new** directory, use its reviewed unit arguments with `--initialize-state` in place of `--require-state`. Provide the approved shopper identities through the service environment. For an existing directory, add `--initialize-state` to the same arguments **including** `--require-state`. This reads and validates the old file, records its network and shopper domain and exits. Check those pins against the original settings before migrating legacy files. No listener, payment or probe is started.
3. For points, use the same contract arguments as its unit, including historical contracts. On a first install replace `--require-state` with `--initialize-state` and keep `--lifecycle`. To add lifecycle indexing to a pre-existing points store, keep `--require-state` too. This initializes the new projection without changing a saved points cursor. If a prior checkpoint is missing, restore it. Initialization is never a way to recover history.
4. Inspect the seller's trusted network, identity, plugins, terms and budgets. With authorized connectivity, run `node dist/cli.js --config "$CONFIG" --check` in the seller package. A configured provider check may read account and catalog data. For a new data location run `node dist/cli.js manage initialize --config "$CONFIG" --apply` offline. The supervised units require a version 2 identity marker. [Upgrade an older marker](#back-up-and-restore) before restarting. An authorized seller may supply `--publish --confirm-rights` as the value of `STARCAST_SELLER_RELEASE_FLAGS` in their own private `release.env` after review. Keep approval absent when a draft, supplier rights or billing is unresolved. Never inject these flags during rollout.
5. Provision the Phala journal once with `node infra/shims/phala-shim.mjs initialize --apply` and the reviewed service environment, including the unit's exact `SHIM_STATE_DIR`. Existing journals must be restored. The unit checks the marker and journal before startup. A positive `SHIM_PROVIDER_DAILY_USD` attests the actual enforced provider cap. The lower of that cap and `SHIM_MAX_DAILY_USD` applies. Missing or zero leaves dispatch disabled. Use `SHIM_PAUSED` with value `1` for incident containment.
6. Start the authoritative directory before points and any approved seller. Confirm owner, network, funding domain and open holds first. Bring up optional readers last. A seller that reconnects needs fresh qualification. Validate reported coverage, each published service and local funding before resuming admission.

The directory and points writers link a complete PID, host and generation record into place. Seller and provider writers use their own local owner records. A live owner, foreign host, malformed marker or ambiguous takeover must be investigated. A stale time alone never proves that a process has stopped. Do not delete a lock to bypass ownership. Stop the service and its automatic restart first. The owning package can recover only a confirmed dead local process. Preserve the original directory if manual repair is needed.

### Read capacity and seller failure

Use `--replicate-to "$PRIVATE_RUNTIME/catalog.json"` on the authoritative directory only when needed. Put the short-lived projection outside durable state. Run a same-host reader with `--read-replica "$PRIVATE_RUNTIME/catalog.json"`, a separate port and no shopper, faucet, state or publication settings. Route only `GET /v1/offerings`, `GET /v1/models` and reader health to it. Keep all pages of one discovery traversal on one backend. Restart at the first page on 409. Direct history, telemetry, seller status, publication, probes and all encrypted streams to the single owner.

The reader needs read access to the runtime file and its `.writer` marker and permission to check the owner's PID in the same process namespace. Keep both files private. The projection refreshes every five seconds and expires after fifteen. A missing owner PID, mismatched generation or stale file returns 503. A new valid generation invalidates existing cursors. A live publisher checks its state and runtime ownership on requests and refreshes. Once it detects ownership loss it fences itself until restart and relinquishes any runtime marker it still owns. Remove a fenced process from routing and stop it before recovery.

A lost tunnel lease or a failing probe invalidates discovery. A new socket fences the previous generation. A broken stream remains incomplete and is never replayed by the directory. Restart a funded shopper with the same identities and durable state. Confirm the replacement owner reconciles outstanding reserves against the ledger. Unresolved reserves continue to count against spending limits. Keep an incident visible until the seller reconnects and the affected model qualifies again. This is local read scaling. Multi-host ownership needs an external fencing mechanism before either host can sign or dispatch.

After `make build-packages`, run `node --test packages/starcast-directory/test/owner_replica.integration.mjs` for an isolated rehearsal. It cuts ownership during a delayed signed publication and a settlement response, then restarts from durable state. It checks that concurrent probe ticks and repeated ledger pages cannot double-count work. The ledger and event envelopes are synthetic. No external seller or RPC is contacted.

Give the points process read access to the private `--probe-export` file via `--activity-source`. For a staged rollout, update points before starting the new directory writer. Older readers reject a null `owed_stroops` in version 1 metadata and can temporarily lose the activity aggregate.

The directory records attempts before dispatch. An interrupted probe can retain a null voucher amount and only the checked requests saved before the interruption. Its channel remains synthetic even if the ledger shows a settlement. The export retains up to 10,000 probes. Keep older evidence private if longer attribution is needed, and avoid overlapping channel IDs between files. Missing labels leave activity unclassified.

## Back up and restore

Stop the service and prevent automatic restarts. Drain streams first, record the last observed ledger and active claims, and allow time for any provider responses to finish. Back up each data directory separately into a **new** sibling location on a private encrypted volume. The tool acquires the actual writer locks, rejects unrelated files and symlinks, checks both copies, and returns a fingerprint and aggregate claim counts. The backup contains signed payment evidence. Keep it private and encrypt off-host copies. Keep the fingerprint separately in the incident record. A locally recomputed checksum alone cannot establish who supplied a backup.

**Older seller volumes.** Trusted archives with a version 1 `seller-state.json` restore unchanged. That marker cannot identify a missing provider folder. Before a new backup or restart, retain an untouched offline copy and locate the original reviewed configuration, including all private routes. In the seller package, run `node dist/cli.js manage initialize --config "$CONFIG"` with the seller stopped. Verify the mounted volume, seller, network, contract and every proposed journal path against the original records. If the existing marker is absent, stop and restore it.

For version 1, repeat the command with `--upgrade --apply` to check the existing journals and record their paths without provisioning any new allowance. Pin the reviewed Testnet target with `--chain stellar-testnet --seller-address "$SELLER_ADDRESS" --channels-contract "$CHANNELS"`. Immediately make and rehearse a new backup. Version 2 preserves the last directory timestamp and lists all required journals, including an empty list for sellers without provider budgets. Missing or extra folders block backup. Never downgrade the marker by hand.

```sh
CHANNELS=CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S
node infra/state.mjs backup --kind directory --network stellar-testnet --contract "$CHANNELS" \
  --source "$DIRECTORY_DATA" --destination "$NEW_BACKUP"
node infra/state.mjs restore --kind directory --network stellar-testnet --contract "$CHANNELS" \
  --source "$NEW_BACKUP" --digest "$TRUSTED_FINGERPRINT" --destination "$ISOLATED_COPY"
```

Use the same kind and identity on backup and restore. Restoration refuses an existing target, validates every file and publishes the new directory only after the claims match. Keep it disconnected until the old owner is fenced and the retained records agree with current contract state. Never overwrite a live store with a historical copy to reverse a software change.

| Kind | Source and arguments | Reconcile before reactivation |
|---|---|---|
| `directory` | Unit state directory with `state.json`, optional `history.json` and `probes.json`. Supply network and channels contract. | Check every open probe buyer, deadline, total reserve, maximum owed and daily spend. The configured refund identities must still cover every lock. A missing probe result cannot release a reserve. |
| `points` | Points data root including `lifecycle/`. Supply network and channels contract. | Verify cursor, epochs, audit hashes and each lifecycle checkpoint, content-addressed XDR batch and gap range. If a source has never completed a page, finish initialization before calling the backup complete. |
| `seller` | The exact `data_dir/contract/seller` folder with `seller-state.json`. Supply network, channels contract and `--seller "$SELLER_ADDRESS"`. The tool also locks and copies nested `providers/provider/model` journals. | Match pending openings, unpaid receipts, highest verified cumulative voucher per channel, archived outcomes and earliest expiry. Inspect every recovery overlap against the ledger. Compare `provider_journals` in sorted folder order against the configured routes before starting. |
| `provider` | Individual provider budget folder with `attempts.json`, `initialized`, UTC `.micro` totals and any `pending.json` transition. No wallet parameters. | Check known charges, prior daily totals and every outstanding hold. Recovery rehearses a pending transition on a disposable copy. Confirm the same totals on the restored journal before dispatch. Keep admission blocked on any discrepancy. |
| `phala` | Shim state folder with `initialized` and `costs.ndjson`. No wallet parameters. | Check holds and provider invoices, including cancellations and late errors. Missing evidence leaves the amount reserved. |

Use a complete seller backup for a private pilot so vouchers and every provider journal share a recovery point. A standalone provider copy covers only that folder. Backup format 2 adds counts for local tests, cancellations, late errors and unreviewed overruns, plus the total of legacy provider reserves. A trusted format 1 backup can still be restored. The tool verifies the original claims and recomputes the extra fields from the same journal bytes. Neither a UTC date change nor a restore clears an unresolved overrun.

For Phala, inspect `node infra/shims/phala-shim.mjs report` privately. Preview an adjustment with `node infra/shims/phala-shim.mjs reconcile --attempt "$ATTEMPT" --cost-micro "$AMOUNT" --evidence "$INVOICE_REF"`. Use `--apply` only after checking the invoice and stopping the writer. An invoice above the hold also needs a separate incident review. See [the seller guide](../docs/SELLERS.md) for node configuration and reconciliation context. A loopback plugin may use `local_expenses: true` for private reconciliation. Never send channel IDs upstream. The Testnet demo faucet has separate process-local limits. During a restart, verify its actual account history and remaining allowance before re-enabling it.

### Protect client recovery separately

The service backup command never imports signing keys or customer databases. Stop each [CLI or gateway](../cli/MARKET.md) and back up its own private state root with its wallet, `v2-channels/`, `market-v1/authority.sqlite`, any SQLite sidecars and the corresponding `market-v1.key` under separately protected custody. A gateway also needs `gateway-v1.json` and its own dedicated wallet. Restore the matching set on one isolated host. Check the bound wallet, project limits, unsettled requests, pending holds and recipient permissions before reconnecting. Never use a personal wallet to replace a missing gateway identity.

The browser keeps the demo wallet and history keys in the original profile's `starcast-v2` IndexedDB, currently version 2. Encrypted chat and activity history require those keys. Desktop signing stays in the system keychain. Desktop chats and activity use plaintext app storage. Preserve the original profile or app data and protect it accordingly. A metadata export cannot restore a wallet or spending authority. Check channels directly on the configured contract when local history is incomplete.

Keep wallet transfer reminders and the desktop wallet’s `starcast.desktop.kept.` records with that profile. Format 2 stores the prior balance during a withdrawal and the decisions that pause automatic deposits. This client reads original balances and upgrades them on the next write. Unknown versions require manual review and remain untouched on disk. Before a desktop downgrade, reconcile any interrupted transfers and preserve these records. Older clients may ignore the pause.

## Watch ledger progress

Read `GET /v1/lifecycle/status` separately from points readiness. Record the source window, indexed ledger, close time, missing ranges, age of any outage and last successful recovery interval for each contract. The Testnet unit pins the creation ledgers below in contract argument order. Each successful creation transaction both created the contract instance and returned its address. Use the same ledgers for offline initialization, restart and replay. An RPC window that starts later still needs an archive to fill the gap.

| Contract | First ledger | Testnet creation transaction |
|---|---:|---|
| Channels | 6438480 | `f1dc741ddf3cdc7368c2dc012f9207ae27404a310bdf68e5b720640607de1280` |
| Deposits | 6438478 | `a65a9184015a28f3bf206b35db9928ba7f9f1cb4b94d840818410fc415f152ab` |
| Original v2 deposits | 6424237 | `da59cb2e2210bca152b14a89394d73a0220d8550ea78a735f839e1758afd3a27` |

When upgrading Points ahead of the directory, omit `--activity-source` until the directory publishes its private probe export. Public settlements and channel events remain available. Unlabelled channels contribute no inferred request counts.

| Signal | Operator response |
|---|---|
| `ledger_lag`, `recovery_delayed` | Check the RPC network and freshness. A trusted `--lifecycle-fallback-rpc` can supply a longer window. Record incident duration. A ten-minute outage raises the recovery alert. Keep monetary actions pending while state is unknown. |
| `history_gap`, `unknown_event` | Retain raw event bytes, restore missing ranges from an independently trusted archive and investigate new versions. Never treat an absent event as evidence of failure. |
| `expiry_near`, `ttl_unknown` | Inspect instance, WASM and persistent entry lifetimes directly. Alert at or below 17,280 remaining ledgers. Rehearse extension or restore with an independently reviewed budget. This process neither signs nor submits those transactions. Never delete a permanent channel record. |
| `late_close`, `unresolved_hold`, `state_mismatch` | Read the direct contract record and local authority, verify the highest voucher, spend and unlock ledger. Prioritize the earliest deadline and prevent new spend on uncertain state. A close request alone does not refund a buyer. |

To repair a known gap, stop points and retain an untouched backup. Use matching network and contract arguments and the trusted **lifecycle folder** as the replay source.

```sh
node packages/starcast-points/dist/cli.js --data-dir "$POINTS_COPY" \
  --channels-contract "$CHANNELS" --deposits-contract "$DEPOSITS" \
  --lifecycle-replay "$TRUSTED_COPY/lifecycle"
```

Repeat the contract arguments for all versions previously tracked, with their original deployment ledgers if pinned. The command is offline. It merges validated events and fully scanned ranges while retaining the live cursor. Check the resulting gaps, then resume RPC reads and compare against contract records. A missing opening, unknown event or mismatched current state must remain explicit. The archive is separate from the weekly points index. Replaying it cannot edit a finalized audit.

Run `node --test infra/state.test.mjs` for an isolated rehearsal. It restores a copy with a missing opening, runs the CLI twice on the same XDR archive, checks the recovered amount and verifies that the live ledger and weekly points cursors both stay unchanged.

### Preserve exits during incidents

- **Seller disappears.** Check each channel separately on the configured contract. Withdraw the available balance independently. Request close on the affected channel and check the unlock ledger. Until a refund is finalized the seller may still settle. Re-read immediately before acting and reconcile whichever terminal event wins.
- **Key rotated or module frozen.** Stop new admission. A channel retains its opening signing key, so protect already signed vouchers. A freeze or revoked approval stops new locks. It must leave settlement, timeout close and available withdrawal intact.
- **RPC outage or lost session.** Retain the transaction hash, reservation and latest receipt privately. Compare current contract state and trusted historical transactions when the RPC recovers. Do not resubmit an uncertain payment. Restore the appropriate local authority before promising token or receipt detail.
- **Provider or treasury unavailable.** Keep provider costs held until reconciled. Report the seller payout, protocol fee and any deferred treasury event independently. A later aggregate treasury claim cannot identify one channel's payment.

## Release and rollback

`infra/deploy-vps.sh` targets the installed Testnet services. It inventories shim, unit and relay source hashes and checks the active service templates and shims against the reviewed commit. Before building and again before activation, it checks systemd's loaded unit paths, drop-ins and daemon reload status for the managed services and their shims. A different fragment, untracked override or pending daemon reload stops rollout. Review and incorporate required overrides into the versioned templates and run `systemctl daemon-reload` on the authorized host before retrying. Confirm separately installed shims and relay processes have actually restarted after changes. Credential files, environment contents and the separate search repository stay out of the release.

The inventory tests the web response policy on loopback and checks the desktop page's local IPC policy, Rust host allowlist, capability list and test-driver build guard. It records client versions, dependency locks, storage code hashes and web-to-CLI exchange generations. The CLI and desktop sources enter the inventory only. Neither client is installed or updated by this script. Validate the separately built desktop release with its own release checks.

For a prepared payload, use the checkout of its exact commit. The payload contains the four service packages under `packages/` and the built web app under `web-dist/`. The inventory command writes a new `RELEASE.json` only. Omit all three installed paths when rehearsing with just source files. The observed inventory then stays null.

```sh
node infra/release.mjs record --source "$SOURCE" --payload "$CANDIDATE" --revision "$REVISION" \
  --units "$UNIT_DIR" --shims "$SHIM_DIR" --relay "$RELAY_DIR"
node infra/release.mjs verify --payload "$CANDIDATE" --revision "$REVISION"
node infra/release.mjs rollback-check --payload "$CANDIDATE" --revision "$REVISION" --previous "$CURRENT"
```

A deployment with a previous `COMMIT` needs its matching inventory. For the first migration from a legacy release without compatible arguments or a manifest, retain the complete previous application, original units and shims, and a verified state backup. Rehearse the coordinated transition on isolated paths before switching the service root. Never label old bytes with the new version's schema. Bump [release formats](release-formats.json) for incompatible changes. A mismatch requires a coordinated migration instead of automatic rollback.

After explicit Testnet authorization, the command for an ordinary compatible update is `REF="$REVIEWED_COMMIT" infra/deploy-vps.sh` on the prepared host. The script swaps application files and verifies the restored inventory before restarting the previous version after a failed startup. It includes only sellers active just before activation and keeps that set during rollback. Avoid concurrent service changes during this window. A stopped seller needs a separate operator start after publication approval.

Separately installed units, shims, desktop releases and relay remain under their own release control. Check every expected unit, each operator's publication choice, current balances and open claims after either direction. A public-network readiness failure alone leaves the new version in place and requires investigation. Exit 4 means restoration failed. Inspect both application directories and running services, preserve durable state and keep paid admission paused until recovery is verified. The offline drill `node --test infra/release.test.mjs` exercises file activation and the actual rollback trap with simulated service restarts and health responses.

**Production remains blocked.** Before a separate launch decision, independently review contracts, custody, losses and obligations, qualify the exact network and asset, remove Testnet faucet and demo assumptions, confirm provider rights and enforce real exposure limits. Assign incident owners and prove recovery of the selected wallets, sellers and production storage. Offline drills do not satisfy that review.
