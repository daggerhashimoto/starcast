# Starcast developer walkthrough

This checkout runs the v2 CLI on Stellar Testnet. The buyer runs on your computer or a separate customer-operated gateway. The seller and its declared upstream readers can see prompts. A gateway also reads requests from its clients before encrypting them to the seller. The directory sees routing metadata. A processor declaration does not verify a machine, region, provider account or retention practice.

## Install or run the checkout

Use Node 22.x from 22.13.0 onward, or Node 24 or later, with `node:sqlite` enabled. This is the supported runtime for the branch and its POSIX installer. Legacy commands still run on Node 22.12. Node may log an experimental SQLite warning to stderr. It leaves JSON on stdout intact. Start at the repository root. The **Developers** guide uses this isolated installation from a trusted copy of the branch.

```bash
node cli/scripts/installer.mjs from-source "$HOME/starcast-0.1.0"
export PATH="$HOME/starcast-0.1.0/node_modules/.bin:$PATH" && command -v starcast && starcast --version
```

The installer builds a temporary archive, checks its local digest, installs to a new folder and verifies the version. The digest identifies this build. Only the reviewed checkout establishes its origin. Repeat the PATH command in each terminal. If reusing an installed CLI, check its path and version. To change the destination, use the same new directory in the install, PATH and uninstall commands. Neither installation nor removal writes your shell startup files.

For a source-only build, run the following from the repository root.

```bash
cd cli
npm ci
npm run build
node dist/index.js --help
```

You can replace `starcast` below with `node dist/index.js` in this directory, or `node cli/dist/index.js` at the repository root. To separately package and install a versioned archive built from this checkout, run these commands from `cli/`. Choose a new prefix.

```bash
node scripts/installer.mjs pack ./dist/packages
cat ./dist/packages/starcast-0.1.0.tgz.sha256
```

The packer uses an isolated source copy, `npm ci` and `npm pack`, and ships the npm dependency lock. For your own build, compare the digest with the one printed by the packer. To use an archive produced elsewhere, obtain its SHA-256 independently from a trusted builder. A checksum delivered with an untrusted archive cannot establish its origin. Set `TRUSTED_SHA256` to the reviewed digest. Installation checks the digest and version, disables dependency install scripts and leaves the global npm prefix and your startup files alone.

```bash
node scripts/installer.mjs install ./dist/packages/starcast-0.1.0.tgz "$TRUSTED_SHA256" "$HOME/starcast-0.1.0"
export PATH="$HOME/starcast-0.1.0/node_modules/.bin:$PATH"
starcast --version
```

Repeat the PATH setting in each new shell. To uninstall, close clients and the proxy and run `node scripts/installer.mjs uninstall "$HOME/starcast-0.1.0"` from `cli/`. Your wallet, settlement records, tool keys and private files remain under your control. Revoke keys and restore any managed setup separately. The archived installer has no public release or publisher certification. To exercise the complete installation and removal in a temporary prefix, run `npm run test:install`. With dependencies cached, set `npm_config_offline=true`.

## Review a buyer profile and diagnose

Select a model and client in the market. Save its exported `starcast-selection-v1` JSON as `starcast-selection.json` in a private directory outside source control. Run the following examples from that directory with the installed CLI. This example uses curl. For an agent, export for that agent first, then use the corresponding client name consistently.

```bash
umask 077
starcast diagnose --profile ./starcast-selection.json --client curl
```

The first report may exit 1 if you have no running listener, funds or compatible seller. Diagnosis reads public offers and this CLI wallet's Testnet state. It sends no inference request, creates no wallet and transfers no money. Inspect the signer location, available and locked amounts, approval, protocol, estimated and worst-case price, channel reserve, credential scopes and exclusion counts. Directory coverage marked `legacy` has no guarantee that every offer was returned. A historical probe is separate from a fresh signed listing.

A profile contains public terms and buyer choices. Review the exact case-sensitive service ID, protocol, required tools or reasoning, output limit, rate ceilings, per-request cap, UTC daily allowance, expiry, seller IDs, endpoint mode and processor path before using it. A file alone grants no authority. Obtain profiles from a trusted session. Keep unknown readers in mind when reviewing a seller without a declaration. Hardware text and attestation links cannot satisfy a verified-execution requirement.

## Fund and start a personal buyer

Run `init` only when you intend to create or reuse the CLI Testnet buyer, obtain test funds and authorize a deposit. This can send Testnet transactions. The normal deposit is up to 5 test USDC if the account has no deposit yet. An explicit `--deposit` adds that much on **each** invocation. An existing browser or desktop balance does not fund a different CLI buyer.

```bash
starcast init --profile ./starcast-selection.json
starcast proxy --profile ./starcast-selection.json --port 8787 --require-e2ee
```

Leave that terminal open. A scoped proxy listens on loopback and requires a local tool key. It masks recognized secrets in the prompt. Choose `--secrets block` to reject recognized secrets. No automatic scanner can recognize every private value. Content already sent to a client or tool can be logged by that client. Do not pass a wallet secret or seller API key to an agent.

Open a second terminal in the same private directory. If port 8787 is occupied, choose another port in the proxy command. The CLI challenges the live process to discover its actual endpoint. Use `--port <number>` on diagnose, tools issue, setup and test when multiple listeners are running.

```bash
umask 077
starcast diagnose --profile ./starcast-selection.json --client curl
starcast tools preview --profile ./starcast-selection.json --client curl
starcast tools issue --profile ./starcast-selection.json --client curl --label local-smoke --out ./agent.key
starcast diagnose --client curl --key-file ./agent.key
starcast setup --client curl --key-file ./agent.key --out ./starcast-client
starcast run --config ./starcast-client
```

For curl this last command lists models. The key is in a new owner-only file. Keep it local. The local database holds a verifier and a short suffix. Diagnose with `--key-file` to check that particular credential. Inspect `tool_key_checked`, `ready_for_planned_workload` and `last_verified` separately. The planned workload is an estimate. Every real request faces a fresh eligibility, funding and maximum charge check.

The descriptor contains the key file location, endpoint, model, version and client, and never the secret. Setup writes a separate file. To replace an existing regular setup file explicitly, add `--replace`. The previous bytes are encrypted locally before replacement. Editing a managed file prevents automatic overwrite or restoration. Rerun setup after a version or port change.

## Preview and verify a priced test

The following preview shows the exact fixed payload, output limit, estimated test cost, worst-case amount, incremental lock and total channel reserve. For a tool profile it includes an inert two-turn check. Only a bounded tool ID and a fixed response are passed back. No model-suggested code executes.

```bash
starcast test --client curl --key-file ./agent.key
```

Review the quote first. Repeat within five minutes with `--approve` only if you approve spending test USDC. A changed listener, changed terms or a larger lock requires another review. Keep ordinary work off the same channel during the two-turn check. An interleaved bill can prevent verification. An incomplete test can still incur a checked charge.

```bash
starcast test --client curl --key-file ./agent.key --approve
starcast diagnose --client curl --key-file ./agent.key
selection_id=$(node -p 'require("./starcast-selection.json").selection_id')
starcast activity export --proof --selection-id "$selection_id" --client curl > starcast-receipts.json
```

The verified state requires a successful protocol reply and locally checked signed receipts. A successful status flag or an open port cannot set it. The CLI reports request IDs, amounts, timing and the recipient. Import the private proof file on the device that exported the profile. The browser checks its stored selection, signed bill, route, timing, usage and price. A tool test needs adjacent tool and final receipts on one channel. Narrow a large export with `--selection-id <32-hex-id>` or a time range. The browser accepts up to 1,000 receipts and 2 MB.

The proof file includes signed bills, hashes, pricing, usage and public identifiers. Share it only with the intended verifier. Keep prompts, tool secrets, account seeds, live authorizations, attached files, raw logs and the database out of handoffs.

## Client compatibility

All six profiles have local streaming and terminal usage fixtures. Tool-required profiles also exercise a tool call and continuation. Version detection records the locally installed version when available. Compatibility is labelled `protocol_only`. The bundled test validates the proxy protocol and receipts. The optional client suites below exercise specific CLI and library versions. A successful fixture run does not qualify the user's own installation or a live route. Keep existing settings until you have tested your client.

| Client flag | API and base | What `run --config` does |
| --- | --- | --- |
| `curl` | Chat Completions at `/v1` | Lists models. `--send` reads one prompt from stdin. |
| `openai` | Chat Completions at `/v1` | Uses the `openai` package already installed in the caller's project. Lists models, or sends a prompt with `--send`. |
| `anthropic` | Messages at the HTTP root | Uses the caller's `@anthropic-ai/sdk`. Lists models, or sends a prompt with `--send`. |
| `codex` | Responses at `/v1` | Launches `codex` with a process-local provider, scoped key and the exact model. Turns off hosted search, automatic retries, reasoning summaries and multi-agent tools. Requires tools. |
| `claude-code` | Messages at the HTTP root | Launches `claude` in [bare mode](https://code.claude.com/docs/en/cli-reference), with scoped environment settings and the selected output limit. Turns off nonessential traffic, experimental betas and title generation. Requires tools. |
| `cursor` | Chat Completions at `/v1` | Prints the manual settings. Requires tools. No editor settings are modified. |

For profiles with more than one approved seller, the first seller in the file is the primary choice. For coding clients, key previews, issuance, model lists, diagnostics, tests and paid traffic all use that seller. The proxy pins it even if the editor sends no custom headers and refuses an attempt to change it. `starcast run` also sends `X-Starcast-Seller` on every Codex and Claude Code turn. To switch a coding client, review a new primary seller and issue a new key. Other clients may use alternatives for new requests. Repeat the original seller header on follow-ups.

For Cursor, check that the installed client supports a custom OpenAI-compatible base URL, exact model and a locally supplied key. Configure only if you trust how the client handles that key. The URL usually ends in `:8787/v1`. A cloud extension may be unable to reach loopback or may itself receive prompts and credentials. Do not open the spending proxy to the public internet. Restore your prior editor settings manually when done.

Strict profiles reject vendor settings they cannot preserve, including stored responses, hosted search, reasoning summaries, numeric thinking budgets and unknown stream options. Supported explicit effort levels are `low`, `medium`, `high` and `max`. An incompatible request stops before paid dispatch. Check the client's settings and declared seller capabilities before retrying.

To send an intentional paid curl or SDK call after setup, use `printf '%s' 'Reply with one word.' | starcast run --config ./starcast-client --send`. Launching coding tools may start work that consumes their allowed budget. Keep the key out of shell history and command arguments. A trusted SDK application can read its own key with `readFileSync("./agent.key", "utf8").trim()` and supply it to its SDK constructor. Use the detected base URL and exact service ID. Chat and Messages requests use `max_tokens`. Responses uses `max_output_tokens`. A request that exceeds the profile or seller limit is refused. Configure the client to send the intended limit.

For an agent handoff, provide only the public service ID, protocol, minimum capabilities, processor restrictions, rate ceilings, total cap, install instructions and a placeholder for a locally obtained credential. Check Activity before any retry. Use a stable `Idempotency-Key` for one request. Never silently replay a partial or ambiguous turn.

### Reproduce the coding client checks

The [isolated test](scripts/verify-agent-clients.mjs) passed with Codex 0.180.0 and Claude Code 2.1.358 on macOS. Install the two local executables and the CLI dependencies first. Run from `cli/`.

~~~sh
npm run test:agents
~~~

This opt-in check needs the macOS sandbox and stops if it cannot launch the local binaries there. Each process gets a temporary home and can connect only to the test proxy. The proxy uses a disposable identity, two synthetic encrypted sellers and a simulated ledger. The primary seller receives both turns. The alternative receives no traffic or reservation. The test uses [Codex exec](https://developers.openai.com/codex/noninteractive/) and Claude Code print mode with the same provider settings as the interactive launcher. Codex queries the goal of a new local thread. Claude Code reads a temporary text file. Each client must send back the actual tool result and receive a final reply. Both signed bills, terminal usage, the 1,024-token output bound and payment are checked per client. This measures command-line interoperability. Interactive menus, user extensions, Cursor and remote editor transports need their own checks.

Tool schemas, client instructions, earlier messages and tool results can be much larger than the typed prompt. Each request must fit the context and the worst-case charge under the chosen profile. A client omitting an output limit gets the profile limit. A client explicitly exceeding it is refused. Check the denial before increasing any budget.

The Responses adapter represents grouped functions using unique flat names for the seller and restores the original group and function for the client. Undeclared groups, ambiguous names and unsupported tools stop dispatch. Codex installation and session labels and its cache key stay out of the seller request. The proxy makes no cache promise. The Claude launcher uses [per-process settings](https://code.claude.com/docs/en/env-vars) to avoid a numeric thinking budget. Requesting reasoning selects high effort for Claude Code and medium for Codex. Check the selected model’s capabilities first.

### Reproduce the SDK checks

These four versions passed the published web copy examples on loopback using Node 22.22.3 and Python 3.12.12. The fixtures use an in-memory ledger and an encrypted synthetic seller. They do not establish availability or behavior for a live provider, editor or a different SDK version.

| API | TypeScript package | Python package |
| --- | --- | --- |
| Chat Completions | `openai@7.82.1` | `openai==3.76.1` |
| Messages | `@anthropic-ai/sdk@1.25.0` | `anthropic==2.25.0` |

From `cli/` in this checkout, run the following optional check after `npm ci`. It needs Python 3.12 on PATH as `python3.12`, `uv`, npm and a free `127.0.0.1:8787`. It downloads pinned public dependencies into a temporary directory, leaves the production dependencies alone and removes its temporary setup on exit. Keep the usual offline `npm test` independent of it.

```bash
npm run test:clients
```

For each API, the suite runs the published key issuance and setup commands, discovers the synthetic model through the actual Node SDK, and restores the setup afterwards. Each language runs the web example verbatim with the scoped key file and an output limit of 256. It then streams a required tool call, reconstructs the arguments and streams the follow-up with an inert tool result. Each of the 12 synthetic receipts must have a valid signature. Each terminal usage report must agree with the fixture's 10 input and 5 output tokens. No real wallet, provider key or live payment is involved.

## Access, limits and recovery

```bash
starcast tools list
printf 'Enter the tool ID to rotate and revoke below '
read -r tool_id
starcast tools rotate --id "$tool_id" --out ./replacement.key
starcast setup --client curl --key-file ./replacement.key --out ./starcast-client
starcast diagnose --client curl --key-file ./replacement.key
```

When you are done with that tool, revoke it and restore the previous configuration.

```bash
starcast tools revoke --id "$tool_id"
starcast setup restore --out ./starcast-client
```

Rotation invalidates the old token immediately while preserving spend and open holds. Revocation blocks new admissions and queued work before dispatch. A running request can still return a valid bill. Use `--daily-stroops`, `--expires-at-unix`, `--rpm` and `--concurrent` at issuance to tighten a profile. One stroop is 0.0000001 USDC. A rate is integer nanodollars per token.

- A tool buys only the profile's exact service, approved processors, seller set and protocol. It cannot provision, sign directly, fund or withdraw. The maximum uses the serialized input bound and applicable input, cache read, cache write, long-context and output prices. Reasoning counts toward the output limit.
- Holding the maximum at admission prevents simultaneous requests from each spending the same allowance. A checked charge replaces the hold with the difference of cumulative channel ceilings. Channel reserves are a separate Testnet lock. These limits apply to this authority's journal. Other wallets, separate devices and unprofiled commands can spend independently.
- A pinned route stops if it disappears. Multiple sellers permit a switch only for an approved fresh request before execution, including an authenticated refusal. For subsequent history send `X-Starcast-Seller` with the original seller ID. The proxy will not select a new reader for that history. Changed services, processors or material terms require a fresh review.
- A lost connection or cancellation can precede a bill. Interrupted delivery and settlement evidence remain distinct. An unresolved amount stays held past a restart and across midnight. It is attributed to its original UTC window when checked. Missing ledger history cannot release it.

```bash
starcast activity
starcast activity --billing unresolved
starcast activity audit
starcast activity support
starcast activity export --format csv > local-activity.csv
starcast events status
starcast activity reconcile
```

Filter by `--id`, `--tool`, `--client`, `--model`, `--seller`, `--billing`, `--delivery`, inclusive `--from-ms` or exclusive `--until-ms`. Activity metadata includes request, tool, project and public route IDs, delivery and billing status, timing, estimate, maximum, measured charge, locks, usage and pricing. CSV keeps the scalar IDs, UTC day, status, timing, amounts and token bounds. The support view omits identifiers, exact timestamps, charges and receipt contents. Preview before sharing.

Close the proxy before running a channel operation with the same wallet. On the public Starcast deployment, `starcast vault status --testnet` inspects funds. `starcast vault close --testnet` asks sellers to settle outstanding channels and can recover late receipts. Use `starcast vault finalize --testnet` after the ledger's refund conditions are met. Available funds remain withdrawable with `starcast vault withdraw --testnet`. For a private Testnet deployment, use its original contract flags instead of `--testnet`.

Review `activity reconcile`, then pass `--consent` to release only abandoned pre-dispatch holds recovered under the buyer lease or unresolved turns on a ledger-confirmed closed channel with a known final voucher or zero settlement. Missing, open or conflicting records remain pending.

The private state root defaults to `~/.starcast`. `STARCAST_STATE_DIR` selects a different authority. Back up the stopped service's entire state privately. Losing its database or journal key prevents new scoped spending. Optional proof evidence is encrypted with a locally protected key in a separate file. A user who controls both files can decrypt it. Failure to encrypt preserves accounting metadata alone. `proxy --profile <file> --evidence metadata` skips signed proof storage and disables setup verification. `activity forget --before-ms <time> --consent` removes old optional proof, usage and rate details from checked evidence. Required accounting, unresolved requests, audit, channel exits and your own exports remain.

## Customer-operated team gateway

A customer-controlled gateway is an additional processor and signer. Use an isolated OS account, a dedicated new state directory, a trusted administrative shell, and private backups. Unset personal wallet and contract overrides first. `gateway init` creates a new local Testnet key. `gateway fund` prepares its account and deposits the explicit amount on every invocation. Review and authorize funding separately.

```bash
umask 077
gateway_dir="$HOME/team-gateway"
starcast gateway init --state-dir "$gateway_dir"
starcast gateway fund --state-dir "$gateway_dir" --deposit 1
starcast gateway vault status --state-dir "$gateway_dir"
starcast gateway workspace create --state-dir "$gateway_dir" --project build --owner alex --daily-stroops 100000 --out ./owner.invite
starcast gateway workspace accept --state-dir "$gateway_dir" --invite-file ./owner.invite --out ./owner.member
starcast gateway start --state-dir "$gateway_dir" --profile ./starcast-selection.json --port 8787
```

Keep the service running. In a second authorized operator terminal set `gateway_dir` again and run the following commands. For remote CI, put the loopback service behind the customer's authenticated TLS terminator on a private network. Forward the loopback Host header and Authorization header, disable caching, request-body logging and proxy retries, and allow only required inference routes to jobs. Restrict `/v1/workspace/` to a separate management path. The local proxy does not terminate public TLS.

```bash
gateway_dir="$HOME/team-gateway"
starcast gateway tools issue --state-dir "$gateway_dir" --project build --owner alex --profile ./starcast-selection.json --client curl --out ./build.key
starcast gateway workspace invite --state-dir "$gateway_dir" --member-file ./owner.member --name pat --role developer --out ./pat.invite
starcast gateway activity export --state-dir "$gateway_dir" --project build
starcast gateway activity audit --state-dir "$gateway_dir" --project build
```

Use `--project` for trusted host operator actions or `--member-file` to apply member permissions. Do not give a member OS access to the gateway state. For membership self-service, use the management API behind the protected boundary. Send a single bearer credential in Authorization, and JSON for POST operations. Keep credentials and responses out of logs. Project identity always comes from the authenticated member.

| Path under `/v1/workspace/` | Method | Fields or result |
| --- | --- | --- |
| `accept`, `decline` | POST | Invitation token, empty JSON object. Acceptance returns a member token once. |
| `status` | GET | Member, project, active profile and processor disclosure. |
| `members`, `tools`, `activity`, `audit` | GET | Role-filtered metadata. |
| `invite` | POST | Owner supplies `name` and `role`. The returned invite expires after 24 hours. |
| `remove` | POST | Owner supplies `name` and optionally `transfer_to`. Transfer is required to remove the last owner. |
| `budget` | POST | Owner or finance sets `daily_stroops` as a decimal string within the operator ceiling. |
| `tools/issue` | POST | Supply the current `selection_id` and `client`, optionally `label`, `owner`, `daily_stroops`, `rpm`, `concurrent` and `expires_at_unix`. |
| `tools/rotate`, `tools/revoke` | POST | Supply `id`. A new token is returned only on rotation. |

Developers can provision and review only their own tools. Owners can manage members and project tools. Finance, analysts and support can read scoped metadata. Seller operations use separate credentials and processes. Removing a member revokes that member's keys, including admission to queued work. A dispatched request can still be billed. `gateway workspace archive --state-dir "$gateway_dir" --project build --consent` revokes the project's keys, stops event delivery and preserves recovery.

Project activity exports in JSON and CSV omit shared channel IDs, sequence numbers, reserves and cumulative charges. The host operator can inspect those in `gateway activity`. Keep `activity export --proof` private to the operator because signed receipts include cross-project channel totals. Local accounts and private histories have no implicit migration.

### Run as a Linux service

The package includes [a systemd unit](examples/starcast-gateway.service) for one customer gateway. A trusted operator should review the unit and its processor disclosure before connecting clients. Keep the listener on loopback. The gateway reads plaintext and signs payments for every project.

1. Install the supported Node runtime and `starcast` in the system service search path, outside home directories and writable only by the administrator. Provide Python 3 or Perl for the kernel file lock. Use a dedicated non-login user and group named `starcast-gateway`. The unit drops capabilities, uses a private temporary directory and permits writes to its own state directory.
2. Create the unit's `starcast-gateway` system state directory with mode `0700` and the service user as owner. Run operator commands there as that user with `umask 077`. For this setup set `gateway_dir=./buyer` in the provisioning commands above. Initialize once, approve Testnet funding separately, verify the buyer with `gateway vault status` and create the projects. Put the reviewed, unexpired selection in `./starcast-selection.json`. Keep credentials out of the unit and service environment.
3. Install the unit as a system service. Use the service manager to start the gateway in place of the manual `gateway start` command. Run the following as the host administrator. Only enable boot startup after the service and project policies have been checked.

```bash
systemctl daemon-reload
systemctl start starcast-gateway.service
systemctl status starcast-gateway.service
```

From the state directory, as the service user, confirm the signer, eligible sellers, required encryption and budget for each job before issuing scoped keys. Match `--client` to the selected protocol.

```bash
starcast gateway diagnose --state-dir ./buyer --profile ./starcast-selection.json --client curl --port 8787
starcast gateway vault status --state-dir ./buyer
starcast gateway activity export --state-dir ./buyer --project build
starcast gateway activity reconcile --state-dir ./buyer --project build
```

**Stop and recover.** Pause new jobs first. Use `systemctl stop starcast-gateway.service` for maintenance or `systemctl restart starcast-gateway.service` to reload a reviewed selection. SIGTERM lets the CLI finish shutdown while it owns the signing lease. Open channels remain available on restart. Recheck the same buyer, activity and budgets before resuming jobs. A changed profile requires new scoped keys. Never rerun funding as a restart step.

Back up the complete stopped state directory and the selection together using encrypted storage. Preserve owner permissions, wallet, channel records, SQLite files and the separate journal key. Run only one instance. If state is damaged, stop the service and restore a consistent, current copy. A stale backup can lose revocations, holds and signed charges. Keep spending disabled until every discrepancy is resolved. Review each project's reconciliation preview before using `--consent` for eligible holds. Keep uncertain charges pending. Channel settlement and returns use the operator's separate `gateway vault close` and `gateway vault finalize` commands.

### Rehearse without a funded account

From the checkout's `cli/` directory with dependencies already installed, run the following offline test. It also runs in the normal CLI suite.

```bash
./node_modules/.bin/tsc -p tsconfig.test.json
node --test dist/.test/v2_tests/gateway_rehearsal.test.js
```

The rehearsal launches the compiled CLI using the unit's start options, a temporary state directory, an ephemeral loopback port, a local directory and an in-memory ledger. Two projects exercise concurrent budgets, member removal, encrypted streams, signed receipts, restart, a crash before dispatch and recovery. It checks project exports and a loopback consumer handling signed retries, replay, rotation and out-of-order delivery. Payments and seller outputs are synthetic. The test exercises the CLI process and its shutdown signal. Linux service management, a real TLS terminator and public HTTPS delivery require separate deployment checks.

## Signed notifications

Local alerts are available through `events status`. Outbound delivery is disabled until explicitly authorized. For a gateway, prefix commands with `starcast gateway` and add `--state-dir <dir> --project <id>`. Use only a public HTTPS receiver you control with a DNS name, standard port, no URL credentials, query or fragment. The service rejects redirects and private or metadata addresses. The payload has only `schema`, `id`, an opaque `scope`, `sequence`, `at_ms` and `kind`. Review the destination and fields before enabling delivery.

```bash
printf 'Enter your authorized HTTPS receiver URL '
read -r receiver_url
starcast events enable --url "$receiver_url" --out ./receiver.key --consent
starcast events test
starcast events deliver
starcast events status
printf 'Enter the delivered or failed event ID to replay '
read -r event_id
starcast events replay --id "$event_id"
starcast events rotate --out ./receiver-next.key
starcast events disable
```

Deliver the private signing secret through a separate trusted channel. A running scoped proxy polls enabled destinations every 30 seconds. A delivery can be repeated. A non-2xx response schedules retries beginning at 15 seconds with exponential backoff. Six failed attempts leave an item in the failure queue. Replay preserves its ID. Sent entries are retained for 30 days, and disabling clears the queue and the stored signing material. Rotation signs with both keys for five minutes.

For a receiver, verify `Starcast-Signature` over the exact raw body before parsing JSON. Split `t=<unix-seconds>,v1=<hex>`, allow a second `v1` during rotation, reject timestamps outside five minutes and compare HMAC-SHA256 over `t` followed by a literal dot and the body, using the UTF-8 signing secret without its file newline. Use a constant-time comparison. Deduplicate by scope and event ID. Delayed events can enter history while only increasing sequence numbers advance current state. The reference consumer `starcast events receive --secret-file ./receiver.key --signature "$HEADER" --input ./raw-body` persists its deduplication index locally.

## Experimental bounded comparison

Use two separately reviewed, pinned profiles for the same seller, declared processors, endpoint, protocol, capabilities, output limit and workload. The model IDs must differ. A missing listing, an unknown reader or a tool mismatch blocks measurement. The command never migrates active history. It compares a fixed harmless task, offers no automatic routing and makes no quality claim beyond that task.

```bash
starcast compare --profile ./a.json --alternative ./b.json --client curl --key-file ./a.key --dry-run
starcast compare --profile ./a.json --alternative ./b.json --client curl --key-file ./a.key --approve
```

The dry run previews three independent tests on the active profile only. The key needs three requests left in the current minute and sufficient remaining budget. Approval spends test USDC and immediately supersedes the previous measurements for this side. An interruption or truncated task leaves that side incomplete. Review the result before authorizing another set of trials.

After finishing other work, deliberately stop that listener, start the other profile, issue its own key, and repeat both commands with `./b.key`. Keep the two profile arguments in their original order. `starcast compare --profile ./a.json --alternative ./b.json --client curl --report` returns stored results without sending work. The report requires three completed trials per side and distinguishes measured task cost from the cold-cache estimate for the planned workload.
