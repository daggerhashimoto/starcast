# Fixed-price document jobs

This isolated experiment covers G06 and G07. It runs one typed, asynchronous operation against a **local simulation**. The demo also signs and verifies Stellar Testnet USDC payment envelopes offline. Nothing is broadcast. No wallet, provider account, CLI build, relay, directory or v2 payment channel is used.

Use Node 22.13 or newer from the repository root with the CLI dependencies already installed. The rehearsal uses the SDK pinned in `cli/package.json`. Some Node versions print an experimental SQLite warning.

~~~sh
node experiments/operations/demo.mjs
node --test experiments/operations/*.test.mjs
~~~

The demo generates disposable buyer, seller and clearing identities, creates a private temporary directory and discards it afterward. It loses the confirmation of a completed settlement, reopens the databases, reconciles and submits the original request again. It prints the verified order and transaction hashes, a single provider execution and these local movements in integer stroops.

| Movement | Amount |
| --- | ---: |
| Buyer-approved hold | 2,000 |
| Fixed charge | 1,250 |
| Unused amount returned to the buyer | 750 |

These are fixture units without monetary value. Transaction envelopes include a base fee. No fee is paid.

## What the Testnet rehearsal proves

[The adapter](./testnet.mjs) derives the Stellar Asset Contract ID from the pinned USDC issuer, asset code and Testnet passphrase and checks it against the signed capability. The same disposable buyer and seller public keys identify the order and the Stellar accounts. Each transaction has a synthetic source sequence, bounded time window and memo hash committing to the experiment, job, signed quote and purchase. The final memo also commits to the first transaction hash.

1. The buyer signs one payment of the approved hold to a disposable clearing account. The time window ends before the quote expires.
2. After success, the clearing key signs one transaction containing the seller payment and any excess returned to the buyer. With an exact hold there is only a seller payment. Cancellation or failure produces a full return to the buyer. The final envelope has its own 60-second window.
3. The simulator saves each signed XDR envelope alongside the corresponding local transfers in one SQLite transaction. On recovery it checks the network-bound signature, reconstructs the complete expected transaction, compares hashes and reconciles every amount. A missing, conflicting or invalid envelope requires review. Replaying an order does not issue a replacement transaction, even after its time bounds elapse.

**The clearing account is trusted.** A classic payment transfers control to its recipient. A refund depends on that account cooperating. No contract enforces escrow, job completion or a refund. The hashes in `payment.evidence` establish signed transaction contents only. No account, balance, trustline, fee, sequence, transaction inclusion or finality has been checked on Stellar. SQLite is authoritative only inside this simulation.

The demonstration reopens the databases while the disposable keys remain in memory. Dropping or changing the fixture binding prevents reopening. The process-exit tests use the standalone simulator. They do not establish key recovery for a real payment system.

## Operation and authorization

The sole capability is `document.statistics/1`. One document contains one to eight nonempty UTF-8 text pages, at most 4,096 bytes each. The local adapter counts Unicode code points, whitespace-separated words and lines per page. Unknown fields, remote URLs as routing parameters, custom headers, credentials, generic provider requests and token-priced operations are unsupported. Raw page contents are processed locally and omitted from both databases. A document hash and per-page statistics can still reveal information. Use synthetic text only.

1. `initialize` creates a fresh simulation, assigning a single test balance and an independent ledger ID. Keep the trusted seller and ledger IDs for the experiment. A second installation cannot accept this installation's orders.
2. `discover` returns an illustrative 402 payment requirement, capability and seller identity. This is an in-process value. No HTTP service or x402 wire compatibility is provided.
3. `offer` signs the processor, operation, unit, bounds, exact document digest, page count, price, expiry, buyer, seller, ledger ID, Testnet domain and nonce. The job ID is derived from the scheme, ledger, seller, buyer and nonce. Reusing a job ID with another order is an error. Persist the original quote, authorization and ID across retries. A fresh nonce represents a new purchase.
4. `authorize` checks all terms against local expectations and the supplied document. The buyer explicitly approves a hold and a maximum. The fixed charge is 1,250 stroops. The hold must cover the charge and cannot exceed the signed maximum or the capability ceiling of 5,000. Admission ends 60 seconds after issue. Completion must occur before 300 seconds after issue.
5. `submit` durably records the signed order before attempting a reserve. `status` and `cancel` require separate, short-lived buyer signatures bound to the exact job and order. A read ticket cannot authorize a cancellation. Status shows the last confirmed hold and deadline. Results remain unavailable until the final transfer is confirmed.
6. A trusted local worker calls `dispatch` with the original document, then `complete` to simulate a provider response. An operator can call `recover` after restart. These worker methods have no network interface.

The operation messages have their own signature domain. The optional XDR envelopes use Stellar's Testnet signing domain. Use only the generated fixture keys. The jobs do not change token accounting, buyer-signed v2 messages, reserve authorizations or streaming settlement.

## Failure and refund rules

`jobs.sqlite` records the order, ownership, phase, final result and payment evidence. `simulator.sqlite` independently records account balances, holds, uniquely keyed transfers and provider outcomes. Each write uses an immediate SQLite transaction and full synchronization. A worker commits intent before the corresponding external effect. If the external transaction commits and its reply disappears, the worker can observe the independently committed effect on restart.

| State or event | Recovery behavior |
| --- | --- |
| Unfunded or expired admission | Decline before dispatch. A reservation already confirmed by the asset adapter remains accountable. |
| Reserved, waiting for dispatch | Keep the hold. The worker needs the original digest-matching document. Cancellation or expiry returns it in full. |
| Uncertain dispatch | Query the provider by the stable job ID. An accepted request resumes. Only authoritative absence permits requeuing. A lookup error or lost history after acceptance needs review. |
| Completion versus cancellation | A complete, valid result recorded before the deadline wins even if its reply was lost. A confirmed cancellation first prevents completion. |
| Failure, invalid result, cancellation or expiry | Refund the entire hold once. Late completion cannot reopen the job. |
| Success | Pay the fixed price and return excess in the same local transaction. A buyer cannot pay twice for the same order. |
| Uncertain settlement or refund | Leave confirmation unknown until the asset record is matched. A repeated delivery cannot add another transfer. |
| Missing or mismatched database | Refuse startup. Restore a consistent pair and reconcile before operating. Never replace lost funds history with a new allocation. |

The tests exercise altered terms, cross-ledger replay, duplicate and conflicting jobs, insufficient funds, status ownership, cancellation races, abnormal process exits at three independent commit boundaries, missing evidence and concurrent processes. The local fixture deliberately supports authoritative lookup, permanent job identity and atomic transfer plus refund. Those guarantees must be established separately for any proposed remote adapter.

## Evidence needed before any deployment

This experiment does not validate demand, model output quality, external processor permissions, remote execution, x402 interoperability, chain finality or Testnet availability. The fixture is single-host, trusts its worker and clock, and relies on intact private storage. It cannot detect an operator restoring an entire installation to a previously consistent older snapshot. It is unsuitable for custody or untrusted users.

Before a live Testnet trial, identify a real repeated workload and approved operator, establish processor consent and retention, review the unit and refund policy, and specify an independently authenticated start, status, cancellation and result protocol. Pin the approved chain and asset, isolate the signing domain, implement bounded payment authorization, and verify authoritative ledger events and amounts after aborted submissions, overpayment, duplicate delivery and refund. Test rollback-resistant storage, concurrent ownership, signer recovery, cancellation deadlines and settlement under failure. Obtain explicit authorization for all real calls and transactions.

Mainnet would require separate protocol and security review, independently verified settlement and refund protections, operating limits, monitoring, economic and compliance review, incident procedures and explicit release approval. Metered v2 streaming remains a separate product path.
