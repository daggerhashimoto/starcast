# Starcast on Prism

This checkout uses Stellar Testnet and the existing v2.1 contracts. Test USDC has no cash value. A hosted provider can charge an operator real money even for a failed request.

The [buyer CLI](../cli/MARKET.md), [seller guide](SELLERS.md), [desktop guide](../packages/starcast-desktop/README.md) and [operations runbook](../infra/OPERATIONS.md) cover each environment in detail.

## Start locally

Use Node 24 or newer, or a 22.x release from 22.13 onward, with SQLite enabled. Start the web app from the repository root.

~~~sh
(cd packages/starcast-web && npm ci && npm run dev)
~~~

The Vite server prints its local address. The default browser configuration reads the public Testnet services. Local development does **not** isolate wallet actions, inference, free relay usage or seller publication. For a completely isolated rehearsal, use the checks at the end of this guide. They intercept external service calls or supply loopback fixtures.

| Destination on that origin | Purpose |
| --- | --- |
| `/buy` or `/#buy` | Price an example from the current signed offers before connecting a wallet. |
| `/` or `/#chat` | Resume Chat. Opening the page does not start a purchase. |
| `/#market` | Browse paid and free models together. `#models` still works. |
| `/#developers` | Prepare a local buyer, check a tool or inspect a diagnostic. `#connect` still works. |
| `/#sell` | Plan, test, publish, manage and reconcile an offer using the seller CLI. |
| `/#activity/requests` | Inspect local attempts and bills, including zero-point requests. `#receipts` still works. |
| `/#activity/channels` | Find reserves, settle one seller or claim a timeout refund. `#channels` still works. |
| `/#activity/seller` | Look up public payouts for a Stellar address. |
| `/#activity/points` | Review the week, role, scoring and audit. `#points` still works. |
| `/#activity/network` | Check activity by source, sample coverage and age. |

Use Command-K or Control-K for search and commands. The header keeps Chat, Market, Developers, Sell and Activity visible on phones. In a short landscape window, open the menu for navigation. Switching pages keeps the current draft and any running stream. The initial backdrop stops drawing at idle and respects reduced motion.

## From comparison to a checked bill

Market opens on **All**. **Paid**, **Free** and **Saved** filter the same list and keep your search. Bookmark either kind of model to find it in **Saved** on this device. Free rows show daily limits. Select **Chat** on a free row to start a separate chat.

To compare paid offers, follow these steps.

1. On **Market**, search for a model, seller or GPU. Use **Edit tokens** to adjust the estimate. Total input includes cache reads and writes. Expected output includes reasoning. The output limit bounds the reply and must fit alongside the input. Use **Sort & filter** to require capabilities or change the ranking. On narrow screens, **All metrics** adds input and output rates and first-token latency. Open the exclusions to see why an offer was left out.
2. Open the model ID or choose **Compare sellers** on `/buy`. Each row is one seller. Open a seller to see the estimate, the cost without a cache discount and the signed rates. Expand its performance, limits and identity sections as needed. **Load price history** asks the directory for past signed listings. If history is unavailable, the current offer stays visible. Partial coverage limits any price claim to the offers returned. A second seller key alone cannot establish a second operator or a second machine.
3. Open the seller. Copying the model link preserves a comparison. Copying the offer link pins the public seller too. Links can carry workload and constraints, never signing authority. The app checks signed prices again. A shared link cannot set a different network, payment contract or remote API endpoint.
4. Choose **Chat with this seller**. Review the actual draft and its attachments. The buyer counts the context being sent, estimates the cost and checks a conservative maximum against signed rates and output bounds. Opening or growing a channel may lock more than this request will cost. Changing recipients starts a fresh conversation. A change to a queued request requires another review. When history is enabled, reopening the chat restores its last reviewed terms, strict filters and explicit output limit. If a seller loses a required capability, choose another offer. A price change alone requires reviewing the new terms.
5. Use a local demo wallet or connect Freighter on Testnet. In **Wallet**, check the available balance, reserved funds and wallet balance. Expand **Account and permissions** for the full address, session key and approvals. Check the trustline before depositing. Deposit and approval may need separate signatures. A successful deposit followed by a declined approval only needs the remaining approval. A suspended module can block new reserves while existing money remains recoverable.
6. Open **Activity → Requests** after a turn. Inspect delivery, seller billing, local authorization and channel evidence separately. The signed running amount rounds up once across the channel in units of 0.0000001 USDC. A final settlement identifies the last voucher. Earlier turns are part of that total, without independent on-chain verification of each reply.

**Compare speed and price** plots measured offers that pass the current filters. The horizontal axis is the output price per million tokens. The table’s task estimate also uses the input, cache mix and expected reply. Sellers with identical speeds and prices share a point. Each has a separate row below the chart. Use the row to check the model and Stellar address, especially when points are close together.

### Chat options

**Encrypted** means the app encrypts messages between your device and the seller. When an offer names a hosted provider, its name appears beside the seller. Starcast leaves out missing provider details. The seller signs the offer, but the signature alone cannot verify how or where the model runs.

**Free** starts a separate chat with its own daily limit. The relay processes these requests separately from paid chats. Using a wallet for a higher limit shares its public address with the relay. Web search pauses when the conversation includes files. Switching to Free keeps earlier messages in the paid chat. Free models are available in the browser.

### What would make a strict route eligible

Starcast can’t verify hardware, processing location or how long a seller keeps messages. The **Verified hardware** filter excludes unverified claims, even if a seller advertises a trusted execution environment (TEE). The desktop app shows unverified claims and offers no verified mode. The CLI rejects unknown selection fields, including unsupported location or retention requirements. The customer gateway uses the same checked profiles. A local declaration describes the seller’s stated path only.

Keep strict dispatch blocked until an independently reviewed verifier can answer all of the following for each requested property.

| Check | Evidence required before enabling a positive result |
| --- | --- |
| Issuer | A verifier trusted by the buyer for that specific claim, with documented provenance and a supported evidence format. A seller-chosen URL is insufficient. |
| Scope | Match the network, signed seller, active encryption recipient, exact model and revision, endpoint, processors and specific property. Verify every relevant processor, including any broker. A hardware statement alone gives no retention or location assurance. |
| Lifetime | Verify the issue time, expiry and revocation status using a trusted clock. Use the earliest expiry of the listing, authorization and evidence. Treat unavailable status as unknown. |
| Dispatch | Recheck on reserve, top-up, request, retry or seller change. Treat key rotation, changed processors and a new revision as new evidence requirements. Preserve the draft and ask for review before loosening a constraint. |
| Conformance | Replay missing, expired, revoked, unreadable, wrong-recipient and wrong-model cases on web, desktop and CLI through the gateway. Require zero new signatures, locks or upstream requests for rejected attempts. A rejection leaves recovery available. |

### When something stops

| Symptom | Safe next step |
| --- | --- |
| A quote expires or a seller changes terms | Refresh Market, review the new terms and check the draft. No automatic switch to a new recipient. |
| A stream stops | Check the request timeline before repeating the task. A later checked bill can still arrive. An unknown charge stays unresolved. |
| The first response never arrives | Review the full potential lock. A retry checks the same channel against the ledger. A larger request may need to wait until that reserve is confirmed or expires. Stopping before dispatch releases the local draft reserve. |
| A transfer has no confirmation | Reopen Wallet with the same account. **Check status** [looks up the existing hash](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getTransaction) and checks the returned transaction. No result can mean an RPC outage or missing history. Clear a reminder manually only after checking the transaction independently. A pending deposit does not block a withdrawal. |
| The device cannot save a transaction reminder | Before signing, check the full public wallet, transaction ID and exact amount. Cancel or save the ID yourself and explicitly continue. A temporary reminder disappears when you close or reload. |
| Wallet setup was interrupted | Use **Check deposit** in Chat or open Wallet. Verify the first transfer before resuming setup. A successful check needs no signature. Finish any remaining approval separately. Connecting Freighter always leaves the draft for manual sending. |
| A payment has no matching indexed event | Inspect the individual channel on Stellar. Gaps, delays, conflicting totals and missing events remain visible. Use a known channel ID if address history is unavailable. |
| The seller disappears | Select the channel and choose **Request closure**. Wait for the displayed ledger, refresh and choose **Claim refund** if the channel is still open. The seller may collect payment first. Check the channel history before trying again. |
| A wallet or signing session changes | Check the original wallet’s open channels. A replacement signer controls future reserves. Old vouchers and the buyer’s right to exit survive. Keep access to the wallet. |

## Evidence, export and deletion

**Activity → Network** shows reported requests and settlements by source. On narrow screens, **All metrics** expands the counts for each source. If an older index has no breakdown, the page shows up to four weeks of public Points counts. Select a week to inspect its audit. A dash marks a missing count. Weekly channels cannot tell you how many requests a seller served.

**Activity → Requests** starts with local bills. Use **Filters** to narrow by source, client, seller or request identifier and inclusive UTC dates. Receipt privacy and storage controls future retention of signed receipts and optional local billing alerts. Alerts do not send network messages. Dismissal of an interruption cannot suppress a later bill. A channel warning points to a check, never an automatic withdrawal.

The browser seals chat history, local Activity, saved models and selection records under a local non-exportable key when saving works. A failure to encrypt leaves new records in memory. Turning history off clears saved copies. Recovery records for channels and unresolved wallet transfers are separate. They contain public identifiers. Keep exported files private. The desktop app keeps chat and request history in local **plaintext**. Its signing keys stay in the system keychain through Rust.

| Export | Intended use |
| --- | --- |
| Activity JSON or CSV | Filtered request metadata, token counts, charges and statuses. Excludes message and file content, keys, signatures and account identifiers. |
| Support report | A preview of one request’s billing stages, coarse time, flags and amounts. Inspect the exact fields before sharing. |
| Price comparison | Matched and excluded counts, amounts, difference and public reference versions. Percentages use the sum of matching reference costs. Zero or missing baselines produce no percentage. |
| Chat export | Plaintext conversations. Includes conversation content. Treat it differently from metadata. |
| CLI proof | Signed bills with public identifiers. Verify locally against the originally saved profile. Only **Check channel on Testnet** sends an imported channel ID to the RPC and event index. Never import credentials, wallet files or a database. |

Open **Spending and token usage** for checked bills on this device, including imports. Pick 7, 30 or 90 days through today in UTC, or set either date yourself. Group by model, seller, client or UTC day. Selecting a group filters both the request list and the JSON and CSV exports. **Clear group** keeps your other filters. **Reset filters** clears them all. Reads and writes are part of total input. Reasoning is part of output. The journal holds up to 750 attempts, so older records may have expired within a selected period.

**Compare billed usage** fetches public model history only on request. The calculation matches service ID, tier, time window and token mix. Another seller may have had different availability or cache behavior. This is a historical cost comparison. It does not guarantee that the same work could have been routed elsewhere.

## Connect a tool or run a gateway

Use **Developers** to choose the exact model, seller, client, workload and budgets. Inspect any additional permitted sellers. The strict proxy requires encryption and a local credential. Port 8787 is the default. Change the port in the guide before copying commands if it is occupied. This choice resets on page reload.

Expand **Token estimate** to check the maximum cost and the space available for a formatted request. For each approved seller the browser checks its context and worst applicable prices at the output limit. The smallest request size across those sellers governs the preview. The CLI allows one possible input token per encoded byte plus 4,096 tokens for formatting. A cap below the plan maximum or a limit with no room for input stops the download. Actual dispatch checks the complete request and the available budget again.

For Codex, Claude Code and Cursor, the selected seller is primary. Diagnosis and the paid sample use that seller. Only its signed receipts qualify the coding client test. The proxy binds the coding key to the primary seller even if the editor drops custom headers. A missing primary stops issuance and dispatch. To change sellers, review a new selection and issue a new key.

Follow [the setup sequence](../cli/MARKET.md#review-a-buyer-profile-and-diagnose) in a private directory. Diagnosis sends no inference. Funding, tool creation and a priced test are separate choices. A diagnostic can explain an incompatible model, missing funds or a wrong listener. Only matching signed receipts can establish a checked test bill. Keep the selection on the browser profile that exported it for local verification.

The guide distinguishes [tested command-line versions](../cli/MARKET.md#reproduce-the-coding-client-checks) from protocol checks. An editor can add thousands of tokens of instructions, history and tool definitions. If the full request would exceed the profile, reduce the workload or review the limit before trying again.

After testing, use the profile and client export in **Developers**. For just the sample window, use the `inspect` command printed by the approved test. The browser accepts the two receipts of a tool check in either order within one file. It reports a lone final receipt as partial. Reimporting the pair completes the check without duplicating the earlier row. The paid sample needs rate and spending capacity for both calls at preview time.

The CLI wallet is independent from the browser and desktop wallets. The [customer-operated gateway](../cli/MARKET.md#customer-operated-team-gateway) uses its own signer, project roles and spend journal. The gateway also sees plaintext. Do not place the personal proxy on a public interface. The [managed assessment](../infra/MANAGED.md) cannot authorize provisioning or movement of funds.

## Supply and release

**Sell → Create an offer** has four steps. Choose a model, set your rates, test locally and review publication on Testnet. The page prepares local commands and reads reports you choose. **Manage a node** handles changes to existing offers. **Check listing** shows what buyers can see. Review your rights, processing path and real costs before local qualification. A local test can run inference. Saving a draft never proves a listing is live. Publishing is explicit. Public directory data gives no permission to manage a node. A returned owner report shows qualification by model. The earnings view checks the cumulative voucher and the per-model amounts. A pending settlement is separate from open receivables and confirmed payments. Fees and payouts apply to the whole channel.

To test redundancy, run the [two-seller rehearsal](../scripts/rehearse_sellers.mjs). It uses real node, directory and proxy code with simulated backends and a local ledger. Independent operators, approval to resell, actual provider invoices and live failover require external evidence. [Fixed-price jobs](../experiments/operations/README.md) sign and check Testnet USDC payment envelopes offline. A local fixture returns unused funds or refunds the full hold. The experiment has no access to a v2 channel and establishes no on-chain payment or escrow guarantee.

Before any release, inspect [compatibility, backup, takeover and rollback](../infra/OPERATIONS.md). The new inventory and state controls require a coordinated migration for older deployments. Keep existing claims, old voucher readers and withdrawal paths available. A passing Testnet rehearsal grants no production permission.

## Reproduce the checks

~~~sh
make check-all
make check-web-browser
make check-market-browser
make check-desktop
~~~

The browser loads the release build from the [static server](../infra/shims/web-server.mjs) on loopback, including the response headers and the `/buy` entry point. The [combined check](../scripts/market_browser.test.mjs) runs real directory, tunnel, seller, buyer proxy and browser code. It uses disposable CLI and browser wallets, simulated upstreams and an in-memory ledger. There is no broadcast. The desktop page uses a test bridge. The native checks deliberately omit a write to the system keychain.

The [accessibility test](../packages/starcast-web/test/browser/wcag.test.ts) loads axe-core in the test browser only. It reports checks that need human review, including contrast over gradients. Before release, check both themes on a phone and with a screen reader. Verify the shown seller address matches the spoken control, the full address is available, the usage filters announce their state and the contract status updates without moving focus.

To repeat the web journeys in WebKit and Firefox, run these commands in Bash or Zsh after `make check-web-browser`. Both engines use a disposable clipboard in the page. Chromium uses the browser clipboard. The [touch test](../packages/starcast-web/test/browser/touch.test.ts) taps through a 390 × 844 viewport with simulated touch input. Use physical devices for release checks.

~~~sh
cd packages/starcast-web
npx playwright install webkit firefox
for engine in webkit firefox; do
  STARCAST_TEST_BROWSER="$engine" node --test --test-concurrency=1 \
    .test-build/starcast-web/test/browser/{accessibility,activity,demo,developers,freighter,market,page,prices,seller,surfaces,touch,unify,wcag}.test.js || break
done
~~~

The Firefox harness reports two known diagnostics. One records the explicit release of the backdrop’s graphics context at the matching line of the built app. The other records Firefox changing the order of microtasks when the PDF worker runs. See [Mozilla issue 2093538](https://bugzilla.mozilla.org/show_bug.cgi?id=2093538). Uncaught page errors still fail the run.

See the [root setup instructions](../README.md#build-and-test) for toolchains. To repeat the offline supply, operations and recovery exercises separately, run `make check-market`. Use the [installer and SDK checks](../cli/MARKET.md#reproduce-the-sdk-checks) for their pinned environments. Browser tests use a temporary profile and simulated services. The [gateway restart test](../cli/src/v2_tests/gateway_rehearsal.test.ts) runs under `make check-cli`. It starts real CLI processes with disposable identities, a simulated Testnet ledger and a loopback notification receiver. The [directory failover test](../packages/starcast-directory/test/owner_replica.integration.mjs) runs under `make check-market`. It exercises a local owner and a read replica on the same machine. A passing protocol test cannot certify an external editor release.
