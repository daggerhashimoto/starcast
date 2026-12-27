# Starcast Unified Vault Specification (`mpp-vault`)

This document specifies **Starcast Unified Vault (`contracts/mpp-vault`)**, the non-custodial multi-chat, multi-model, multi-host payment vault for streaming AI inference over Stellar Protocol 30 ("Bell") and Protocol 25 ("X-Ray").

Unlike `contracts/mpp-stream-channel` (which locks one deposit to one `(client, provider)` pair), `mpp-vault` lets a buyer fund **one on-chain balance once**, stream across unlimited chats, models, and both **Tier A (`OpmlVerified`)** and **Tier B (`UnverifiedRelay`)** hosts with **zero on-chain transactions per chat or model switch**, and withdraw unspent funds cleanly at any time.

---

## 1. Design Goals & Security Boundaries

1. **Best-in-Class Chat UX:** One deposit (`open_vault` / `top_up_vault`) in the app header funds every chat, branch, and model switch instantly (`0` wallet popups per chat, `0` per-chat settlement chores).
2. **100% Non-Custodial:** Only the buyer's Ed25519 key (`client_ed25519_pk`) can authorize spend to a provider; only the buyer's Stellar `Address` (`client.require_auth()`) can withdraw. The Starcast Router never holds buyer funds and cannot forge a voucher.
3. **Double-Spend Safe Across Multiple Hosts:** Hosts only serve up to a short-lived **Router Lease Ticket** (`cap_stroops`, e.g., `0.5 USDC`, `15–30 min` TTL). The Router enforces `sum(active_leases) <= vault.available_balance`, preventing a buyer from promising the same balance to two hosts simultaneously.
4. **Censorship-Resistant Exit Hatch:** In the normal path, the Router signs a short-lived `withdraw_instant` ticket so the buyer withdraws unused funds in **1 transaction (~5s)**. If the Router is offline or unresponsive, the buyer calls `request_exit` (no Router signature) and reclaims 100% of remaining funds after `max_lease_ttl_ledgers + claim_grace_ledgers` (~35 min) via `finalize_exit`. A host claim opened just before the unlock adds at most the vault's own `challenge_window_ledgers`, plus any live Tier A dispute.
5. **Dual-Tier Honesty Preserved:** Both the Router Lease and the Buyer Voucher bind `tier` (`OpmlVerified = 0` or `UnverifiedRelay = 1`). Tier A claims bind strictly to `contracts/opml-judge` (slashing voids the claim and restores funds straight back into the buyer's vault balance); Tier B claims settle unilaterally after `challenge_window_ledgers` without `opml-judge`.
6. **Direct Stroop Metering Inside Leases:** On-chain vouchers commit to `cumulative_amount` (stroops, i.e. units of 0.0000001 USDC, bounded by `lease.cap_stroops`) rather than per-model rate tables. The client verifies exact `input`, `cached_input`, `cache_write`, `reasoning`, and `output` sub-stroop pricing locally before signing every voucher, allowing one rolling lease per host to span all 26 Bedrock models and open-weight slots without contract upgrades.
7. **Companion Contract Isolation:** `contracts/mpp-vault` sits alongside `contracts/mpp-stream-channel` (zero breaking changes to existing 1-to-1 channel deployments or tests) and reuses the hardened `contracts/opml-judge` v2 interface.

---

## 2. System Topology & Lifecycle

```text
Buyer (Web App / CLI / Agent)
  1. One-time fund:  open_vault(client, client_ed25519_pk, token, deposit, challenge_window_ledgers)
                     -> locks USDC once in Soroban `mpp-vault` (1 tx)
  2. Start any chat / switch any model (0 on-chain txs):
     a. Client requests a small rolling tab from Lease Coordinator:
        POST /api/vault/lease -> returns Router-signed `STARCAST_VLT_LS1` (e.g. 0.5 USDC, 20 min TTL)
     b. Client streams tokens on Chat 1, Chat 2, Chat N on that host (Tier A or Tier B):
        Signs pipelined `STARCAST_VLT_VC1` vouchers (cumulative stroops <= lease.cap_stroops)
        Auto-renews lease silently at >= 80% utilization
  3. Background settlement (1 tx per host lease across all chats):
     - Normal: provider settles via `cooperative_lease_settle` (instant) or
       `initiate_opml_lease_claim` / `initiate_relay_lease_claim` -> `settle_lease_claim`
     - Fraud (Tier A): `opml-judge` slashes provider bond -> `settle_lease_claim` marks
       `VoidedFraudRefund` (0 paid to host, claimed amount restored to `vault.available_balance`)
  4. Withdraw unspent balance anytime:
     - Happy path (instant, 1 tx): Router collects host release tickets -> signs `STARCAST_VLT_WD1`
       -> buyer calls `withdraw_instant` -> unused funds return immediately
     - Router offline (trustless): buyer calls `request_exit` -> waits <= max_lease_ttl + grace
       (~35 min) -> `finalize_exit` returns 100% of remaining funds unconditionally
```

---

## 3. Soroban Contract Specification (`contracts/mpp-vault`)

### 3.1 Compiler & Safety Requirements
- `#![no_std]`, `#![cfg_attr(target_family = "wasm", forbid(unsafe_code))]`, `#![cfg_attr(not(target_family = "wasm"), deny(unsafe_code))]`
- Zero floating-point types or opcodes (must pass `scripts/audit_wasm_no_floats.py`)
- `< 128 KiB` optimized WASM binary (target `< 35 KiB`), `overflow-checks = true`, `cargo clippy --all-targets -- -D warnings` clean
- Atomic `__constructor` (no post-deploy `init()`), exact SAC received balance-delta verification on `open_vault` and `top_up_vault`, CEI ordering on all token payouts/withdrawals, persistent TTL extension on all storage writes.

### 3.2 Data Structures

```rust
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultConfig {
    pub admin: Address,
    pub opml_judge: Address,
    pub lease_signer_pk: BytesN<32>,          // Active Router Ed25519 pubkey
    pub prev_lease_signer_pk: BytesN<32>,     // Previous key during zero-downtime rotation (zeros if none)
    pub prev_signer_valid_until: u32,         // Last ledger (inclusive) at which prev key is accepted
    pub max_lease_ttl_ledgers: u32,           // Hard ceiling on lease TTL (e.g. 360 ledgers ~= 30 min)
    pub claim_grace_ledgers: u32,             // Post-expiry settlement grace (e.g. 60 ledgers ~= 5 min)
    pub protocol_fee_bps: u32,                // 0..=1000 (default 0 for launch; ready for Mainnet fee split)
    pub treasury: Address,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum VaultStatus {
    Active = 0,   // Open for leases, top-ups, claims, and instant withdrawals
    Exiting = 1,  // Permissionless exit requested; unlocks at exit_unlock_ledger
    Closed = 2,   // Finalized exit with zero remaining balance
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum LeaseTier {
    OpmlVerified = 0,     // Tier A: requires opml-judge job binding
    UnverifiedRelay = 1,  // Tier B: unilateral settlement without opml-judge
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum LeaseClaimStatus {
    ClosingPending = 0,
    SettledHonest = 1,
    VoidedFraudRefund = 2, // Any voided claim: 0 paid, amount restored (the event says why)
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultAccount {
    pub vault_id: u64,
    pub client: Address,
    pub client_ed25519_pk: BytesN<32>,
    pub token: Address,
    pub total_deposited: i128,       // Cumulative deposits + top-ups
    pub available_balance: i128,     // Spendable / withdrawable = deposited - total_settled - total_pending - total_withdrawn
    pub total_pending: i128,         // Reserved by ClosingPending lease claims
    pub total_settled: i128,         // Paid to providers (+ protocol fee)
    pub total_withdrawn: i128,       // Returned to client
    pub challenge_window_ledgers: u32,
    pub withdraw_nonce: u64,         // Monotonic anti-replay nonce for withdraw_instant
    pub pending_claim_count: u32,    // Number of unresolved ClosingPending claims
    pub status: VaultStatus,
    pub exit_unlock_ledger: u32,     // Non-zero when status == Exiting
    pub opened_at_ms: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LeaseClaim {
    pub vault_id: u64,
    pub provider: Address,
    pub lease_id: u64,
    pub tier: LeaseTier,
    pub model_slot: u32,
    pub cap_stroops: i128,
    pub lease_expiry_ledger: u32,
    pub claimed_amount: i128,
    pub voucher_seq: u64,
    pub opml_job_id: u64,            // Required on Tier A, 0 on Tier B
    pub close_initiated_ledger: u32,
    pub status: LeaseClaimStatus,
}
```

**Storage Keys (`DataKey`):**
- `Instance`: `Config`, `VaultCount`
- `Persistent`: `Vault(u64)`, `LeaseClaim(u64, Address, u64)`, `UsedJob(u64)` (1:1 `opml_job_id -> (vault_id, provider, lease_id)` binding)

**Solvency Invariant (Must Hold After Every Entrypoint):**
`vault.total_deposited == vault.available_balance + vault.total_pending + vault.total_settled + vault.total_withdrawn`, with all four terms `>= 0`. The contract re-checks this on every vault write and fails with `SolvencyViolation`.

**Cross-contract `opml-judge` interface:** `get_job(u64) -> InferenceJob`, `get_dispute(u64) -> DisputeState`, `is_trace_slashed(u32, BytesN<32>) -> bool`, and `get_config() -> JudgeConfig { admin: Address, stake_token: Address, challenge_window_ledgers: u32, round_timeout_ledgers: u32, challenger_bond: i128 }`. Only the judge's explicit `JobNotFound` / `DisputeNotFound` error codes count as a missing record. Any other failure returns `ExternalCallFailed`: a caller can provoke a recoverable host error by invoking the vault near the 100-frame call-depth limit, and must not be able to void an honest claim that way.

---

### 3.3 Domain-Separated Binary Wire Formats

All preimages use big-endian fixed-width binary concatenation and bind:
- `network_id` (`32B`) = `env.ledger().network_id()` = `SHA-256(network_passphrase)`
- `vault_contract_id_32` (`32B`) = raw 32-byte contract hash extracted from `env.current_contract_address().to_xdr(&env)` after asserting the exact 40-byte `ScVal::Address(ScAddress::Contract)` prefix `[0, 0, 0, 18, 0, 0, 0, 1]`
- `provider_xdr_hash` (`32B`) = `SHA-256(provider.to_xdr(&env))` (works identically for standard `G...` Stellar accounts and `C...` smart accounts)

#### A. Router Lease Ticket (`STARCAST_VLT_LS1`, 152 bytes, signed by `lease_signer_pk`)
```text
Offset    Length   Field                    Encoding
0..16     16 B     domain_tag               ASCII "STARCAST_VLT_LS1"
16..48    32 B     network_id               env.ledger().network_id()
48..80    32 B     vault_contract_id_32     32B raw vault contract hash
80..88     8 B     vault_id                 u64 BE
88..120   32 B     provider_xdr_hash        SHA-256(provider.to_xdr(&env))
120..128   8 B     lease_id                 u64 BE (unique per (vault_id, provider))
128..132   4 B     tier                     u32 BE (0 = OpmlVerified, 1 = UnverifiedRelay)
132..148  16 B     cap_stroops              i128 BE (> 0)
148..152   4 B     expiry_ledger            u32 BE
```

#### B. Buyer Vault Voucher (`STARCAST_VLT_VC1`, 224 bytes, signed by `vault.client_ed25519_pk`)
```text
Offset    Length   Field                    Encoding
0..16     16 B     domain_tag               ASCII "STARCAST_VLT_VC1"
16..48    32 B     network_id               env.ledger().network_id()
48..80    32 B     vault_contract_id_32     32B raw vault contract hash
80..88     8 B     vault_id                 u64 BE
88..120   32 B     provider_xdr_hash        SHA-256(provider.to_xdr(&env))
120..128   8 B     lease_id                 u64 BE
128..132   4 B     tier                     u32 BE (must match lease.tier)
132..136   4 B     model_slot               u32 BE (Tier A opml-judge slot; 0 or catalog slot on Tier B)
136..144   8 B     voucher_seq              u64 BE (>= 1, strictly increasing; gaps are allowed)
144..160  16 B     cumulative_amount        i128 BE (> 0, <= lease.cap_stroops)
160..192  32 B     trace_root               BN254 Poseidon2 root (0 on interim or Tier B)
192..224  32 B     response_hash            SHA-256 / STARCAST_RESP_V2 (0 on interim; non-zero on settlement)
```

#### C. Router Instant-Withdraw Ticket (`STARCAST_VLT_WD1`, 116 bytes, signed by `lease_signer_pk`)
```text
Offset    Length   Field                    Encoding
0..16     16 B     domain_tag               ASCII "STARCAST_VLT_WD1"
16..48    32 B     network_id               env.ledger().network_id()
48..80    32 B     vault_contract_id_32     32B raw vault contract hash
80..88     8 B     vault_id                 u64 BE
88..96     8 B     withdraw_nonce           u64 BE (must equal vault.withdraw_nonce)
96..112   16 B     max_withdraw_amount      i128 BE (> 0)
112..116   4 B     expiry_ledger            u32 BE (short TTL, e.g. +24 ledgers ~= 2 min)
```

#### D. Off-Chain Provider Lease Release (`STARCAST_VLT_RL1`, 144 bytes, signed by Provider for Router)
Used off-chain between Provider and Lease Coordinator to release unused lease headroom immediately:
```text
Offset    Length   Field                    Encoding
0..16     16 B     domain_tag               ASCII "STARCAST_VLT_RL1"
16..48    32 B     network_id               SHA-256(network_passphrase)
48..80    32 B     vault_contract_id_32     32B raw vault contract hash
80..88     8 B     vault_id                 u64 BE
88..120   32 B     provider_xdr_hash        SHA-256(provider.to_xdr(&env))
120..128   8 B     lease_id                 u64 BE
128..144  16 B     final_amount_stroops     i128 BE (0 <= final_amount <= cap_stroops)
```

---

### 3.4 Contract Entrypoints

**Naming:** Soroban caps function names at 32 characters, so the read-only check is `verify_lease_voucher_readonly` (the drafted `verify_lease_and_voucher_readonly` is 33 and does not compile).

**`router_signer_pk` (every entrypoint that takes `router_sig`):** `ed25519_verify` aborts the whole invocation on a bad signature, so the contract cannot try the active key and fall back to the previous one. The caller passes the 32-byte key that signed the ticket, immediately before `router_sig`. The contract accepts it only if it equals `cfg.lease_signer_pk`, or if it equals a non-zero `cfg.prev_lease_signer_pk` and `now <= cfg.prev_signer_valid_until`. Otherwise it returns `InvalidRouterSigner`. The key is not part of any preimage.

**Error behavior:** Rule violations return a typed `VaultError`. An invalid Ed25519 signature (including a wrong-tier, wrong-network, or wrong-contract one) or missing authorization aborts with no `VaultError` code.

**Lease window rules** (applied to every draw on `available_balance`):
- `lease_expiry_ledger <= now + cfg.max_lease_ttl_ledgers`, else `LeaseExceedsMaxTtl`.
- `now <= lease_expiry_ledger + cfg.claim_grace_ledgers` (the *claim deadline*), else `LeaseExpired`.
- If `vault.status == Exiting`, claim deadline `<= vault.exit_unlock_ledger`, else `LeaseExceedsExitWindow`.

**Shared lease and voucher rules:** vault not `Closed`, `provider != vault.client`, `cap_stroops > 0`, `voucher_seq >= 1`, `0 < cumulative_amount <= cap_stroops`, and `cumulative_amount <= vault.available_balance`.

1. **`__constructor(admin, opml_judge, lease_signer_pk, max_lease_ttl_ledgers, claim_grace_ledgers, protocol_fee_bps, treasury)`**
   - Rejects `max_lease_ttl_ledgers == 0`, `claim_grace_ledgers == 0`, a sum of the two that overflows `u32`, `protocol_fee_bps > 1000`, or an all-zero `lease_signer_pk`.
   - With a non-zero fee, `treasury` must be able to receive every token in use. A treasury without a trustline blocks settlement in that token.
2. **`rotate_lease_signer(new_lease_signer_pk, grace_ledgers) -> VaultConfig`** (`admin.require_auth()`)
   - Moves current `lease_signer_pk` into `prev_lease_signer_pk`, valid through `now + grace_ledgers`. Requires `grace_ledgers >= max_lease_ttl_ledgers + claim_grace_ledgers` so active leases settle uninterrupted. Rejects an all-zero or unchanged key.
   - Only one previous key is kept. A second rotation inside the window immediately drops the oldest key and every unclaimed lease it signed. Routine rotations must wait until `prev_signer_valid_until` has passed; rotating twice is the break-glass path to evict a compromised key.
   - Emits `LeaseSignerRotated`.
3. **`open_vault(client, client_ed25519_pk, token, deposit, challenge_window_ledgers) -> u64`** (`client.require_auth()`)
   - Verifies `deposit > 0`, `challenge_window_ledgers > 0`, a non-zero `client_ed25519_pk`, exact SAC received balance delta `== deposit`, creates `VaultAccount` (`status = Active`), extends TTL, emits `VaultOpened`.
4. **`top_up_vault(vault_id, extra_deposit) -> VaultAccount`** (`vault.client.require_auth()`)
   - Requires `vault.status == Active`, `extra_deposit > 0`, verifies exact SAC balance delta, increments `total_deposited` and `available_balance`, extends TTL, emits `VaultToppedUp`.
5. **`verify_lease_voucher_readonly(vault_id, provider, lease_id, tier, model_slot, cap_stroops, lease_expiry_ledger, router_signer_pk, router_sig, voucher_seq, cumulative_amount, trace_root, response_hash, client_sig) -> bool`**
   - Read-only simulation helper for hosts. Returns `false` if the lease already has a claim, any shared or lease window rule fails, or `router_signer_pk` is not currently accepted. Aborts if a signature is invalid.
   - On Tier A it also returns `false` when `vault.challenge_window_ledgers` exceeds the judge's `challenge_window_ledgers`. Such a vault can never pass the dispute-window guard in step 7, so a Tier A host must not serve it.
   - Interim vouchers with zero `trace_root` / `response_hash` pass here but cannot settle.
6. **`cooperative_lease_settle(vault_id, provider, lease_id, tier, model_slot, cap_stroops, lease_expiry_ledger, router_signer_pk, router_sig, voucher_seq, cumulative_amount, trace_root, response_hash, client_sig) -> LeaseClaim`**
   - Requires **both** `vault.client.require_auth()` and `provider.require_auth()`.
   - Accepted when the lease claim is `None` or `ClosingPending` (allowing early mutual resolution). Over a pending claim, `tier`, `cap_stroops`, and `lease_expiry_ledger` must match it and `voucher_seq` must be `>=` its `voucher_seq`; the amount may go up or down.
   - Verifies Router lease sig, Buyer voucher sig, the shared rules, and a non-zero `response_hash`. A pending claim's reserve counts as available.
   - Enforces the lease window rules whenever `cumulative_amount` exceeds the amount already reserved. Past the claim deadline the Router may have leased the same balance to another host, so a buyer and colluding provider must not be able to draw it through a stale lease.
   - Marks the claim `SettledHonest`, releases any reserve, pays `provider` (minus `protocol_fee_bps` to `treasury` if non-zero), emits `LeaseSettledHonest`. The fee is `floor(cumulative_amount * protocol_fee_bps / 10_000)`.
7. **`initiate_opml_lease_claim(vault_id, provider, lease_id, model_slot, cap_stroops, lease_expiry_ledger, router_signer_pk, router_sig, voucher_seq, cumulative_amount, trace_root, response_hash, client_sig, opml_job_id) -> LeaseClaim`** (`provider.require_auth()`)
   - Rebuilds both preimages with `tier = OpmlVerified`, so Tier B signatures abort. Requires that `DataKey::LeaseClaim` does not exist, and enforces the shared and lease window rules.
   - Verifies Router lease sig + Buyer voucher sig with non-zero `trace_root` and `response_hash`.
   - Enforces 1:1 `UsedJob(opml_job_id)` binding and checks `opml_judge::get_job(opml_job_id)` matches `(provider, model_slot, trace_root, response_hash)`, is neither `Slashed` nor already `Finalized`, and `is_trace_slashed == false`.
   - **Dispute-window guard:** requires, in checked `u32` math, `job.created_ledger + judge_cfg.challenge_window_ledgers >= now + vault.challenge_window_ledgers`, else `JudgeWindowTooShort`. Otherwise a provider could submit a job early, claim one ledger before `finalize_honest` unlocks, and finalize at once, before the buyer can call `open_dispute`. Hosts should submit the job right before claiming.
   - Moves `cumulative_amount` from `vault.available_balance` to `vault.total_pending`, increments `vault.pending_claim_count`, writes `LeaseClaim` (`ClosingPending`), emits `LeaseClaimInitiated`.
8. **`initiate_relay_lease_claim(vault_id, provider, lease_id, model_slot, cap_stroops, lease_expiry_ledger, router_signer_pk, router_sig, voucher_seq, cumulative_amount, trace_root, response_hash, client_sig) -> LeaseClaim`** (`provider.require_auth()`)
   - Rebuilds both preimages with `tier = UnverifiedRelay`, so Tier A signatures abort. Requires that `DataKey::LeaseClaim` does not exist, and enforces the shared and lease window rules.
   - Verifies Router lease sig + Buyer voucher sig with non-zero `response_hash`; `trace_root` may be zero.
   - Moves `cumulative_amount` from `available_balance` to `total_pending`, increments `pending_claim_count`, writes `LeaseClaim` (`ClosingPending`, `opml_job_id = 0`), emits `LeaseClaimInitiated`.
9. **`settle_lease_claim(vault_id, provider, lease_id) -> LeaseClaim`** (permissionless)
   - Requires `claim.status == ClosingPending`.
   - **Tier A (`OpmlVerified`)** queries `opml_judge::get_job` and `is_trace_slashed` first:
     - `Slashed` or `is_trace_slashed == true` -> **immediately**, without waiting for the challenge window, marks `VoidedFraudRefund`, pays `0` to provider, restores `claimed_amount` from `total_pending` straight back to `vault.available_balance`, decrements `pending_claim_count`, emits `LeaseClaimFraudVoided`.
     - `Disputed` -> reverts `DisputeInProgress`. Past `dispute.turn_deadline_ledger`, call `opml_judge::claim_timeout` first.
     - Missing job -> reverts `JobNotFound`; use `reclaim_stalled_claim`.
   - **`Pending` / `Finalized` Tier A and all Tier B (`UnverifiedRelay`)** always require `now >= claim.close_initiated_ledger + vault.challenge_window_ledgers`, else `ChallengeWindowActive`. Then the claim becomes `SettledHonest`, `total_pending` and `pending_claim_count` decrease, `total_settled` increases, and the provider is paid (+ fee if configured), emitting `LeaseSettledHonest`.
   - **Unpayable provider:** if the token contract itself refuses the provider transfer (missing or frozen trustline, merged account), settlement reverts with `PayoutRefused` and the claim stays pending so the provider can fix its account. Once the vault is `Exiting` and `now >= exit_unlock_ledger`, the refused claim is instead voided and restored to `available_balance`, emitting `LeaseClaimReclaimed`. Otherwise a host could hold a buyer's whole exit hostage by dropping its trustline after claiming.
10. **`reclaim_stalled_claim(vault_id, provider, lease_id) -> LeaseClaim`** (permissionless)
    - Recovers a Tier A `ClosingPending` claim that `settle_lease_claim` cannot resolve, so `finalize_exit` never deadlocks.
    - Requires both `now >= claim.close_initiated_ledger + vault.challenge_window_ledgers` (else `ChallengeWindowActive`) and `now > claim.lease_expiry_ledger + cfg.claim_grace_ledgers` (else `LeaseNotExpired`).
    - Voids the claim if the judge job is missing, the job or its trace is slashed, the job is `Disputed` with a missing dispute record, or the worker missed its turn (`lo < hi && !awaiting_challenger && now > turn_deadline_ledger`). Restores `claimed_amount` to `vault.available_balance`, marks `VoidedFraudRefund`, and emits `LeaseClaimFraudVoided` for a slash or worker default, `LeaseClaimReclaimed` for a missing record.
    - Rejects honest settleable Tier A claims (`ClaimNotStalled`), live disputes (`DisputeInProgress`), and every Tier B claim (`InvalidLeaseTier`).
11. **`withdraw_instant(vault_id, amount, withdraw_nonce, max_withdraw_amount, expiry_ledger, router_signer_pk, router_sig) -> VaultAccount`** (`vault.client.require_auth()`)
    - Requires `vault.status == Active`, `withdraw_nonce == vault.withdraw_nonce`, `now <= expiry_ledger`, `0 < amount <= max_withdraw_amount <= vault.available_balance`, valid Router signature over `STARCAST_VLT_WD1`.
    - Increments `vault.withdraw_nonce`, decrements `available_balance`, increments `total_withdrawn`, transfers `amount` to `vault.client` (CEI order), emits `VaultWithdrawn`.
12. **`request_exit(vault_id) -> VaultAccount`** (`vault.client.require_auth()`, **zero Router signature required**)
    - Requires `vault.status == Active`.
    - Sets `vault.status = VaultStatus::Exiting` and `vault.exit_unlock_ledger = now + cfg.max_lease_ttl_ledgers + cfg.claim_grace_ledgers`.
    - Emits `VaultExitRequested`.
13. **`finalize_exit(vault_id) -> VaultAccount`** (permissionless; funds always transfer to `vault.client`)
    - Requires `vault.status == Exiting`, `now >= vault.exit_unlock_ledger` (else `ExitNotUnlocked`), and `vault.pending_claim_count == 0` (else `PendingClaimsExist`; resolve claims with `settle_lease_claim` or `reclaim_stalled_claim` first).
    - Transfers remaining `vault.available_balance` to `vault.client`, sets `available_balance = 0`, `status = VaultStatus::Closed`, emits `VaultClosed`.
14. **Read-Only Views:** `get_config()`, `get_vault(vault_id)`, `get_lease_claim(vault_id, provider, lease_id)`, `get_vault_count()`.

### 3.5 Canonical Vectors & Machine-Readable ABI

`contracts/mpp-vault/testdata/vault-vectors.json` is generated from the compiled contract spec and checked on every `cargo test`. It holds exact preimages and signatures for all four wire formats, alphabetical XDR field lists, enum values, event names and fields, every `VaultError` code, and all entrypoint signatures. Clients in other languages must reproduce it byte for byte. After an intended wire or ABI change, regenerate it with `UPDATE_VAULT_VECTORS=1 cargo test -p mpp-vault canonical_vectors`.

### 3.6 What the Contract Does Not Protect

Hosts and the Lease Coordinator must cover these off-chain:
- **`STARCAST_VLT_RL1` is not enforced on-chain.** A provider that released a lease can still claim up to its cap until the claim deadline. A buyer colluding with its own provider can use that to double-spend headroom the Router already re-leased or let the buyer withdraw. The Coordinator must free released headroom early only for providers it trusts, and otherwise keep it locked until the claim deadline.
- **`challenge_window_ledgers` is chosen by the buyer.** Before leasing, the Coordinator must reject vaults whose window is too long for hosts to wait out, or longer than the judge's window for Tier A.
- **`token` is chosen by the buyer.** The Coordinator must lease only against allowlisted token contracts (`MPP_ALLOWED_TOKENS`, default the Testnet USDC SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`). Clients must check the Coordinator's and each host's advertised `token_contract_id` before `open_vault` or `top_up_vault`, and refuse a mismatch or a missing token.
- **Lease TTL needs a margin.** A ticket issued for exactly `max_lease_ttl_ledgers` fails `verify_lease_voucher_readonly` on an RPC node one ledger behind. Issue a few ledgers less.

---

## 4. Lease Coordinator Service API (Thin Router Layer)

A lightweight, stateless-friendly HTTP service (SQLite-backed for crash recovery; ~200 lines in Python `ml/vault_coordinator.py` or TypeScript, runnable standalone or alongside gateways):

| Endpoint | Auth | Behavior |
| :--- | :--- | :--- |
| `GET /api/vault/info` | Public | Returns `vault_contract_id`, `token_contract_id` and `asset_code` (the token it leases in), `lease_signer_pk_hex`, `default_lease_stroops`, `max_lease_ttl_ledgers`, `claim_grace_ledgers`, `network_passphrase`. |
| `POST /api/vault/lease` | Client Ed25519 sig | Verifies on-chain `get_vault(vault_id)` (`Active`, matching `client_ed25519_pk`, allowlisted `token`, acceptable `challenge_window_ledgers`), confirms `sum(active_leases) + cap <= vault.available_balance`, allocates monotonic `lease_id`, returns signed `STARCAST_VLT_LS1` ticket (`cap_stroops`, `expiry_ledger`, `router_sig_hex`). |
| `POST /api/vault/lease/release` | Provider `STARCAST_VLT_RL1` sig | Marks unused portion `cap_stroops - final_amount_stroops` immediately free for new leases or `withdraw_instant`. Only for trusted providers; see §3.6. |
| `POST /api/vault/prepare-withdraw` | Client Ed25519 sig | Freezes new leases briefly, asks online providers with open leases to return `STARCAST_VLT_RL1` release tickets (`<200ms` timeout per host), computes `max_withdraw_amount = vault.available_balance - sum(still_locked_leases)`, and returns a signed `STARCAST_VLT_WD1` ticket plus any remaining locked-lease countdowns. |
| `GET /api/vault/{vault_id}/state` | Client Ed25519 sig | Returns live vault balance, active leases per provider, spent vs. leased breakdown, and withdrawable amount. |

### Gateway Integration (`ml/colab_qwen30b_vllm_server.py` & `ml/bedrock_relay_server.py`)
- Accept either existing `channel_id` (1-to-1 channel mode) **or** `vault_id + lease_ticket` (Unified Vault mode) on `POST /api/mpp/stream` and `POST /api/mpp/voucher`.
- Track cumulative spend per `(vault_id, lease_id, client_ed25519_pk)` across **all** chats/streams served under that lease.
- Expose `POST /api/mpp/lease/release` so the Lease Coordinator (or client) can request a signed `STARCAST_VLT_RL1` release ticket in `<50ms` when a chat idles or the user clicks Withdraw.
- When `cumulative_amount >= 80%` of `lease.cap_stroops`, include `lease_renew_suggested: true` in SSE `voucher_ack` / `receipt` frames so the client silently fetches the next `lease_id` before hitting the cap.
- **Final charge (Tier B only):** a relay may add one itemised charge for input and hidden thinking at the end of a reply. The rules are in `docs/SPEC.md`, "Final charge for relay replies". On a lease:
  - A `STARCAST_VLT_VC1` voucher for the full total is valid once the receipt offers it, although the lease's delivered spend still stands at the streamed total.
  - `STARCAST_VLT_RL1` releases sign the delivered spend plus a charge that is offered but neither paid nor declined, so a release cannot free the headroom that its voucher still needs. That voucher stays valid after the release. A charge that was declined before the release cannot be paid afterwards.
  - A release during such a reply ends the reply and answers `409` `lease_busy` until its cost is known, which can take `MPP_STOP_WAIT_SEC` (30 seconds by default). `prepare-withdraw` then still counts the whole lease as locked. Asking again after that frees the rest.
  - Clients ask for leases that cover the input they are about to send as well as the reply.

---

## 5. Web App & CLI UX Flows

### Web App (`web/`)
1. **Header Vault Pill (Always Visible):** Replaces per-chat funding chrome with a single **Vault Balance** pill (`4.72 USDC`) + quick **Top Up** and **Withdraw** actions.
2. **First Message (No Vault Yet):** Shows a single clean *"Fund your Starcast Vault"* drawer (e.g., `2 / 5 / 10 USDC`), opens `mpp-vault::open_vault` once, and immediately streams the first reply.
3. **Every Subsequent Chat, Branch & Model Switch:** **Zero wallet popups, zero on-chain delay.** Client checks for an active lease with remaining headroom for the target host; if none, fetches a silent lease from `POST /api/vault/lease` (`<50ms`) and streams immediately.
4. **Per-Chat Transparency:** Each chat shows its own running cost (`0.0042 USDC`), active model, and honest trust pill (`OPML Verified` vs. `Bedrock Relay · Unverified`). If a Tier A GPU cheats, clicking **Dispute** runs `opml-judge` bisection, slashes the host's bond, and restores the voided claim straight back into the user's Vault balance.
5. **1-Click Withdraw:** Calls `prepare-withdraw` -> submits `withdraw_instant` (1 wallet sign) -> displays exact returned amount. If a host is offline, immediately withdraws all unlocked funds and shows a clear countdown for the small locked lease (plus a *"Force Exit (35 min)"* option if the Lease Coordinator itself is unreachable).

### CLI & Local Proxy (`cli/`)
- `starcast v1-proxy --vault --budget 5`: Opens (or reattaches to) one Unified Vault and routes `OpenCode`, `Claude Code`, and `Cursor` across both Tier A (`Qwen3-30B`, `Qwen3-14B`) and Tier B (`Bedrock`) models seamlessly out of one balance.
- `starcast v1-vault status | topup | withdraw | exit`: Direct CLI vault management.

---

## 6. Staged Implementation Plan

| Stage | Scope | Deliverable & Verification |
| :--- | :--- | :--- |
| **Stage 1 — Contract** | `contracts/mpp-vault/` | Implement `mpp-vault`, exact wire preimages (`LS1`/`VC1`/`WD1`), dual-tier claims, `withdraw_instant` + `request_exit`/`finalize_exit`, `rotate_lease_signer`, `wasmi` metering tests, `clippy -D warnings`, and `audit_wasm_no_floats.py` (0 floats, `< 35 KiB`). |
| **Stage 2 — Coordinator & Gateways** | `ml/vault_coordinator.py`, `ml/mpp_wire.py`, `ml/colab_qwen30b_vllm_server.py`, `ml/bedrock_relay_server.py` | Implement Lease Coordinator (SQLite persistence, on-chain `get_vault` check, `LS1`/`WD1` signing, `RL1` release handling) + dual-mode vault/channel acceptance on both Tier A & Tier B gateways + full cross-language parity tests. |
| **Stage 3 — CLI & Local Proxy** | `cli/src/vault.ts`, `stellar.ts`, `proxy.ts`, `index.ts` | Add `starcast v1-vault` subcommands and `--vault` mode in `starcast v1-proxy` with automatic silent lease renewal, multi-host routing, and instant withdraw. |
| **Stage 4 — Web Chat UX** | `web/src/lib/vault.ts`, `useVault.ts`, `TopInstrumentBar.tsx`, `useChats.ts`, `FirstMessage.tsx` | Switch Web chat default to Unified Vault in header (unlimited 0-tx chats, seamless Tier A/B model switching, 1-click Top Up / Withdraw, Playwright UI test suite). |
| **Stage 5 — Admin Control Plane** | `../starcast-admin` | Add Unified Vaults & Active Leases inspector, Lease Coordinator health/key-rotation panel, and vault CLI command generator. |
