# Starcast smart contracts

Starcast v2 splits on-chain custody from payment channel rules across two `no_std` Rust contracts (`soroban-sdk` 30.0.0) that share binary preimage builders in `crates/starcast-wire`.

- `contracts/starcast-deposits/` holds buyer USDC balances and locks. It knows nothing about prices, models, or vouchers.
- `contracts/starcast-channels/` verifies Ed25519 authorizations and channel deadlines, and instructs `starcast-deposits` to lock, settle, or release funds. It holds no tokens.

Both contracts initialize atomically in `__constructor` (there is no separate `init()` entrypoint), compile with `overflow-checks = true` and `forbid(unsafe_code)` on WASM targets, and pass a bytecode audit forbidding floating-point types and opcodes.

---

## Live Testnet deployment (v2.1)

| Contract | Testnet ID |
| :--- | :--- |
| `starcast-deposits` | `CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO` |
| `starcast-channels` | `CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S` |
| Circle Testnet USDC (SAC) | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |

All token amounts are `i128` stroops (1 stroop = 0.0000001 USDC). Stellar ledgers close roughly every 5 seconds; ledger-based timings below assume that rate.

---

## Storage and TTL policy

Both contracts use the same TTL extension bounds on every mutating write:

- `TTL_THRESHOLD = 100_000` ledgers (~5.8 days)
- `TTL_EXTEND_TO = 518_400` ledgers (~30 days), clamped to `env.storage().max_ttl()`, with threshold clamped to `extend_to / 2`.

### `starcast-deposits` storage keys

| Key | Storage tier | Value | Purpose |
| :--- | :--- | :--- | :--- |
| `Config` | Instance | `DepositConfig` | Admin address, token SAC, `pending_module_delay` |
| `AuthorizedChannel(Address)` | Instance | `bool` | Active channel modules admitted by admin |
| `PendingChannel(Address)` | Instance | `PendingModule` | Proposed module awaiting timelock activation |
| `FrozenChannel(Address)` | Instance | `bool` | Permanently frozen modules (no new locks or top-ups) |
| `Buyer(Address)` | Persistent | `BuyerAccount` | Buyer balance, signing key, active channel count, nonce floor |
| `BuyerApprovedModule(Address, Address)` | Persistent | `bool` | Per-buyer opt-in for `(buyer, channel_mod)` |
| `ChannelLock(Address, BytesN<32>)` | Persistent | `ChannelLock` | `(channel_mod, channel_id) -> { buyer, locked_stroops }` |
| `UnpaidFee(Address)` | Persistent | `i128` | Deferred fees owed to a treasury address |

`lock_for_channel` extends the TTL of `BuyerApprovedModule` on each new lock so active approvals do not archive. `ChannelLock` entries are removed on settlement or release.

### `starcast-channels` storage keys

| Key | Storage tier | Value | Purpose |
| :--- | :--- | :--- | :--- |
| `Config` | Instance | `ChannelsConfig` | Immutable admin, deposits contract, treasury, fee, timeout, and max TTL |
| `Channel(BytesN<32>)` | Persistent | `ChannelRecord` | Channel state keyed by `channel_id` |

`Channel` records are never deleted. Retaining closed records prevents a buyer's `ReserveAuth` from opening a second channel with the same `channel_id`. `MAX_SESSION_TTL_CAP_LEDGERS` (51,840 ledgers, ~3 days) sits well below `TTL_THRESHOLD` (100,000 ledgers) so open channel records outlive their session without manual extensions.

---

## `starcast-deposits`

### Configuration and constants

- `MODULE_PROPOSAL_WINDOW_LEDGERS = 17_280` (~24 hours after timelock activation window opens)
- `MAX_PENDING_MODULE_DELAY_LEDGERS = 518_400` (~30 days cap; prevents `u32` overflow on proposals)

`DepositConfig` holds `admin`, `token` (USDC SAC), and `pending_module_delay` (0 is permitted for test deployments only).

### Buyer accounting and solvency invariant

`BuyerAccount` tracks:

- `buyer: Address`, `buyer_ed25519_pk: BytesN<32>`
- `available: i128` (withdrawable at any time)
- `locked: i128` (sum of open channel locks)
- `total_deposited: i128`, `total_settled: i128` (includes protocol fee), `total_withdrawn: i128`
- `active_channels: u32`, `reserve_nonce_floor: u64`

Every write to `BuyerAccount` goes through `save_buyer`, which enforces the solvency invariant before storing:

```text
total_deposited == available + locked + total_settled + total_withdrawn
and every term >= 0
```

`deposit` checks the contract's actual token balance delta before and after `token::transfer` and fails with `InexactTransfer` if a fee-on-transfer or non-standard token delivers a different amount.

### Key rotation and nonce floor

- Signing keys cannot be all zeros (`InvalidSigningKey`).
- `deposit` rejects a different `buyer_ed25519_pk` while `active_channels != 0` (`SigningKeyMismatch`). Buyers change keys with `rotate_signing_key`.
- Changing `buyer_ed25519_pk` increments `reserve_nonce_floor` by 1 and emits `NonceFloorBumped`. Unsubmitted `ReserveAuth` and `TopUpAuth` signatures from the old key stop working even if the buyer later switches back. Already-open channels keep verifying `SpendingAuth` vouchers against the key stored in `ChannelRecord.buyer_ed25519_pk` at open time.
- `bump_nonce_floor(buyer, new_floor)` requires `new_floor > reserve_nonce_floor` and invalidates unsubmitted reserves below `new_floor` without changing keys.

### Module governance and dual consent

Locking buyer funds requires both admin admission and buyer approval:

1. **Admin proposal.** `propose_channel_module(channel_mod)` requires `admin` auth, verifies `channel_mod` is not already authorized, inspects `channel_mod.executable()` to require a deployed WASM contract (`Executable::Wasm(hash)`), and stores `PendingModule { activate_at_ledger, expires_at_ledger, wasm_hash }`. Re-proposing resets the timelock and re-pins the hash.
2. **Optional cancel.** `cancel_channel_module(channel_mod)` removes the pending proposal.
3. **Activation.** `activate_channel_module(channel_mod)` succeeds only when `activate_at_ledger <= now <= expires_at_ledger` and `channel_mod.executable()` still matches `pending.wasm_hash`.
4. **Permanent freeze.** `freeze_channel_module(channel_mod)` blocks all future `lock_for_channel` and `increase_channel_lock` calls from that module. Existing locks remain settleable and releasable.
5. **Buyer opt-in.** `approve_module(buyer, channel_mod)` requires `buyer` auth and validates `channel_mod` is a contract address (`C...`). `revoke_module_approval(buyer, channel_mod)` blocks new `lock_for_channel` calls; existing channels can still settle, release, or top up (since `increase_channel_lock` checks the existing lock's buyer rather than current approval).

Note: `wasm_hash` is verified at activation only. Reviewers checking a proposed module must verify that the module cannot self-upgrade its own WASM or delegate through a mutable executable reference.

### Deferred treasury fees

When `settle_channel` pays `spent - fee` to `seller` and `fee` to `treasury`, if the token returns a contract error (`TransferRefused`) on the treasury transfer (for example, a missing trustline), `starcast-deposits` still pays the seller, records `fee` under `UnpaidFee(treasury)`, and emits `TreasuryFeeDeferred`. Anyone can later call `claim_unpaid_fee(treasury)` once the treasury can receive tokens.

### `starcast-deposits` entrypoints

| Entrypoint | Caller auth | Effect |
| :--- | :--- | :--- |
| `__constructor(admin, token, pending_module_delay)` | Deployer | Sets immutable config (`delay <= 518_400`). |
| `deposit(buyer, buyer_ed25519_pk, amount)` | `buyer` | Transfers USDC in, verifies exact balance delta, credits `available`. |
| `withdraw(buyer, amount)` | `buyer` | Debits `available`, transfers USDC to `buyer`. Cannot be blocked by admin or modules. |
| `rotate_signing_key(buyer, new_pk)` | `buyer` | Updates `buyer_ed25519_pk` and increments `reserve_nonce_floor`. |
| `bump_nonce_floor(buyer, new_floor)` | `buyer` | Raises `reserve_nonce_floor` strictly upward. |
| `approve_module(buyer, channel_mod)` | `buyer` | Approves contract address `channel_mod` to open locks. |
| `revoke_module_approval(buyer, channel_mod)` | `buyer` | Revokes approval for new locks. |
| `propose_channel_module(channel_mod)` | `admin` | Pins WASM hash and starts timelock; returns `activate_at_ledger`. |
| `cancel_channel_module(channel_mod)` | `admin` | Deletes a pending proposal. |
| `activate_channel_module(channel_mod)` | `admin` | Authorizes module within activation window if WASM hash matches. |
| `freeze_channel_module(channel_mod)` | `admin` | Permanently blocks new locks and top-ups from `channel_mod`. |
| `lock_for_channel(channel_mod, buyer, channel_id, amount)` | Unfrozen `channel_mod` | Moves `amount` from `available` to `locked`, increments `active_channels`, creates `ChannelLock`. Requires buyer approval. |
| `increase_channel_lock(channel_mod, buyer, channel_id, delta)` | Unfrozen `channel_mod` | Moves `delta` from `available` to `locked` on an existing lock for `buyer`. |
| `settle_channel(channel_mod, channel_id, seller, spent, fee, treasury)` | Authorized `channel_mod` | Closes lock, returns `locked - spent` to `available`, pays `spent - fee` to `seller`, pays or defers `fee`. Returns refunded stroops. |
| `release_channel(channel_mod, channel_id)` | Authorized `channel_mod` | Closes lock with `spent = 0`, returns full lock to `available`. |
| `claim_unpaid_fee(treasury)` | Anyone | Transfers accumulated `UnpaidFee(treasury)` to `treasury`. |

Read-only queries: `get_config`, `get_buyer`, `get_channel_lock`, `is_module_approved`, `is_authorized_module`, `is_module_frozen`, `get_pending_module`, `get_unpaid_fee`.

### `starcast-deposits` events

`Deposited`, `Withdrawn`, `SigningKeyRotated`, `NonceFloorBumped`, `ChannelModuleProposed`, `ChannelModuleCancelled`, `ChannelModuleActivated`, `ChannelModuleFrozen`, `ModuleApproved`, `ModuleApprovalRevoked`, `TreasuryFeeDeferred`, `UnpaidFeeClaimed`.

### `starcast-deposits` error codes

| Code | Name | Meaning |
| ---: | :--- | :--- |
| 1 | `NotInitialized` | Config missing from instance storage |
| 2 | `InvalidAmount` | Amount or lock delta `<= 0` |
| 3 | `InvalidSigningKey` | All-zero Ed25519 public key |
| 4 | `SigningKeyMismatch` | `deposit` passed a new key while `active_channels > 0` |
| 5 | `BuyerNotFound` | No `BuyerAccount` stored for buyer |
| 6 | `InsufficientAvailable` | `amount > available` |
| 7 | `InvalidNonceFloor` | `new_floor <= reserve_nonce_floor` |
| 8 | `InvalidModuleAddress` | `approve_module` address is not a `C...` contract |
| 9 | `ModuleAlreadyAuthorized` | Proposal for an already-authorized module |
| 10 | `ModuleNotPending` | No pending proposal for module |
| 11 | `ModuleTimelockActive` | Current ledger `< activate_at_ledger` |
| 12 | `ModuleNotAuthorized` | Caller is not an authorized module |
| 13 | `LockAlreadyExists` | `ChannelLock(channel_mod, channel_id)` already exists |
| 14 | `LockNotFound` | No matching lock or buyer mismatch on top-up |
| 15 | `InvalidSettlement` | `spent < 0`, `spent > locked`, `fee < 0`, or `fee > spent` |
| 16 | `InexactTransfer` | Token balance delta differed from `deposit` amount |
| 17 | `ArithmeticOverflow` | Checked integer add/sub overflow |
| 18 | `SolvencyViolation` | Account balance invariant failed |
| 19 | `TransferRefused` | Token SAC returned a contract error |
| 20 | `ExternalCallFailed` | Token SAC failed with a non-contract host error |
| 21 | `ModuleProposalExpired` | Current ledger `> expires_at_ledger` |
| 22 | `ModuleWasmMismatch` | Module WASM hash changed since proposal |
| 23 | `ModuleNotWasm` | Address is not a deployed WASM contract |
| 24 | `ModuleFrozen` | Module was permanently frozen by admin |
| 25 | `ModuleNotApprovedByBuyer` | Buyer has not approved module |
| 26 | `NoUnpaidFee` | `UnpaidFee(treasury) == 0` |
| 27 | `InvalidConfig` | `pending_module_delay > 518_400` |

---

## `starcast-channels`

### Immutable configuration and parameter bounds

`ChannelsConfig` is written once in `__constructor` and cannot be modified. Changing fee or timeout rules requires deploying a new `starcast-channels` contract and admitting it through `starcast-deposits`.

| Field | Default | Allowed range | Notes |
| :--- | ---: | :--- | :--- |
| `protocol_fee_bps` | `250` (2.5%) | `0..=500` (max 5%) | `floor(spent * fee_bps / 10_000)` using Soroban host `I256` |
| `close_timeout_ledgers` | `180` (~15 min) | `60..=720` (~5 min to ~1 hr) | Grace window for seller settlement after `request_close` |
| `max_session_ttl_ledgers` | `17_280` (~24 hr) | `1..=51_840` (up to ~3 days) | Maximum lifetime a buyer can sign in `ReserveAuth` |

Constructor validation also verifies `deposits_contract` is a `C...` contract address and rejects `treasury == deposits_contract` or `treasury == current_contract_address` (neither contract has a way to withdraw self-directed fees).

### Channel state machine

```mermaid
stateDiagram-v2
    [*] --> Active: open_channel
    Active --> Active: top_up_channel
    Active --> CloseRequested: request_close (buyer)
    Active --> Closed: close_channel, cancel_channel, or refund past expiry
    CloseRequested --> Closed: close_channel, cancel_channel, or refund at unlock
```

`refund_unlock_ledger` is:

```text
after_expiry = expiry_ledger.saturating_add(1)
unlock_ledger =
  if status == CloseRequested:
    min(close_requested_ledger + close_timeout_ledgers, after_expiry)
  else:
    after_expiry
```

A seller can settle with `close_channel` during `CloseRequested` or even past `expiry_ledger` as long as nobody has called `finalize_timeout_close` yet. Once `finalize_timeout_close` runs, the channel transitions to `Closed` and any unsubmitted voucher is worthless.

### `starcast-channels` entrypoints

Exact byte layouts for `ReserveAuth`, `TopUpAuth`, `SpendingAuth`, and `compute_channel_id` are specified in [SPEC.md](SPEC.md).

| Entrypoint | Caller auth | Key checks | Effect |
| :--- | :--- | :--- | :--- |
| `__constructor(...)` | Deployer | Bounds above; valid `deposits_contract`; distinct `treasury` | Stores immutable `ChannelsConfig`. |
| `open_channel(reserve, channel_salt, buyer_sig)` | `reserve.seller` | `now <= deadline_ledger`; `0 < session_ttl <= max_session_ttl`; `max_amount > 0`; `buyer != seller`; `channel_id == compute_channel_id(buyer_pk, seller, salt)`; channel does not exist; `reserve_nonce >= nonce_floor`; `max_amount <= available`; valid `STARCAST_V2_RSV1` sig under buyer's current key | Saves `ChannelRecord` (pinning `buyer_ed25519_pk`), calls `deposits.lock_for_channel`, emits `ChannelOpened`. |
| `top_up_channel(topup, buyer_sig)` | `channel.seller` | `status == Active`; `topup.seller == channel.seller`; `now <= deadline_ledger`; `now <= expiry_ledger`; `new_reserved > reserved`; `added <= available`; valid `STARCAST_V2_TOP1` sig under buyer's **current** key in `starcast-deposits` | Updates `reserved_stroops`, calls `deposits.increase_channel_lock`, emits `ChannelToppedUp`. |
| `close_channel(spending, buyer_sig)` | `channel.seller` | `status != Closed`; `seq > highest_seq`; `0 <= cumulative_amount <= reserved`; valid `STARCAST_V2_SPD1` sig under `channel.buyer_ed25519_pk` (pinned at open) | Computes `fee` via host `I256`, marks `Closed`, calls `deposits.settle_channel`, emits `ChannelSettled`. |
| `cancel_channel(channel_id)` | `channel.seller` | `status != Closed` | Marks `Closed`, calls `deposits.release_channel`, emits `ChannelCancelled`. |
| `request_close(channel_id)` | `channel.buyer` | `status == Active` | Sets `CloseRequested` and `close_requested_ledger = now`, emits `ChannelCloseRequested`. |
| `finalize_timeout_close(channel_id)` | Anyone | `status != Closed`; `now >= refund_unlock_ledger` | Marks `Closed`, calls `deposits.release_channel`, emits `ChannelTimeoutRefunded`. |
| `verify_spending_readonly(spending, buyer_sig)` | Anyone | Same checks as `close_channel` | Returns `false` if closed/unknown/out-of-bounds, `true` if valid; aborts on invalid Ed25519 signature (host `ed25519_verify` traps). |

Read-only queries: `get_config`, `get_channel`.

### Cross-contract error translation

`starcast-channels` does not link `starcast-deposits` directly (doing so would export its symbols into the channels WASM); it calls it via `#[contractclient]` and translates `DepositsError` codes explicitly via `deposits_result`:

- `DepositsError::BuyerNotFound (5)` -> `ChannelsError::BuyerNotFound (9)`
- `DepositsError::ModuleNotAuthorized (12)` -> `ChannelsError::ModuleNotAuthorized (21)`
- `DepositsError::TransferRefused (19)` -> `ChannelsError::PayoutRefused (22)` (tx reverts cleanly, leaving the channel open so the seller can add a USDC trustline and retry settlement)
- `DepositsError::ModuleFrozen (24)` -> `ChannelsError::ModuleFrozen (25)`
- `DepositsError::ModuleNotApprovedByBuyer (25)` -> `ChannelsError::ModuleNotApprovedByBuyer (24)`
- Any other error -> `ChannelsError::ExternalCallFailed (19)`

### `starcast-channels` error codes

| Code | Name | Meaning |
| ---: | :--- | :--- |
| 1 | `NotInitialized` | Config missing from instance storage |
| 2 | `InvalidConfig` | Fee, timeout, max TTL, or treasury out of bounds |
| 3 | `InvalidContractAddress` | Address is not a 40-byte `C...` contract XDR |
| 4 | `InvalidReserveAmount` | Reserve `<= 0` or top-up `<= reserved_stroops` |
| 5 | `InvalidSessionTtl` | `session_ttl_ledgers == 0` or `> max_session_ttl_ledgers` |
| 6 | `DeadlinePassed` | `now > deadline_ledger` |
| 7 | `SelfChannelNotAllowed` | `buyer == seller` |
| 8 | `ChannelAlreadyExists` | `Channel(channel_id)` already stored |
| 9 | `BuyerNotFound` | Buyer has no deposit account |
| 10 | `ReserveNonceTooLow` | `reserve_nonce < reserve_nonce_floor` |
| 11 | `InsufficientAvailable` | Reserve or top-up exceeds `available` |
| 12 | `ChannelNotFound` | Unknown `channel_id` |
| 13 | `InvalidChannelStatus` | Channel is `Closed` (or not `Active` for top-up / `request_close`) |
| 14 | `ChannelExpired` | `now > expiry_ledger` on `top_up_channel` |
| 15 | `SellerMismatch` | `topup.seller != channel.seller` |
| 16 | `InvalidVoucherSeq` | `spending.seq <= highest_seq` |
| 17 | `InvalidSpentAmount` | `cumulative_amount < 0` or `> reserved_stroops` |
| 18 | `CloseTimeoutActive` | `now < refund_unlock_ledger` |
| 19 | `ExternalCallFailed` | Unmapped error from `starcast-deposits` |
| 20 | `ArithmeticOverflow` | Checked integer add/sub or `I256` conversion overflow |
| 21 | `ModuleNotAuthorized` | Channels contract not activated in `starcast-deposits` |
| 22 | `PayoutRefused` | Token SAC refused seller transfer |
| 23 | `InvalidChannelId` | `channel_id != compute_channel_id(...)` |
| 24 | `ModuleNotApprovedByBuyer` | Buyer has not approved channels contract |
| 25 | `ModuleFrozen` | Channels contract frozen in `starcast-deposits` |

---

## WASM zero-float audit

`make check-wasm` compiles both contracts to `wasm32v1-none` and runs [audit_wasm_no_floats.py](../scripts/audit_wasm_no_floats.py) directly on `starcast_deposits.wasm` and `starcast_channels.wasm`.

The auditor parses the Type, Import, Global, and Code sections in pure Python and fails if it encounters:

- Any `f32` (`0x7D`), `f64` (`0x7C`), or `v128` SIMD (`0x7B`) value type in signatures, imports, globals, locals, or block types.
- Any core float opcode (`0x2A..0x2B`, `0x38..0x39`, `0x43..0x44`, `0x5B..0x66`, `0x8B..0xA6`, `0xA8..0xAB`, `0xAE..0xBF`), saturating float-to-int `0xFC` sub-opcodes (`0..=7`), or `0xFD`/`0xFE` extension prefixes.
- Any unknown opcode or expression boundary mismatch (fail-closed parser).

`protocol_fee_of` uses Soroban host `I256` arithmetic specifically so multiplication cannot overflow and no software 128-bit division routine is pulled into the compiled WASM.
