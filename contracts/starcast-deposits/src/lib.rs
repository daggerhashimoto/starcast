#![no_std]
#![cfg_attr(target_family = "wasm", forbid(unsafe_code))]
#![cfg_attr(not(target_family = "wasm"), deny(unsafe_code))]

//! Custody of buyer USDC. This contract knows nothing about prices, vouchers or inference: it
//! tracks what each buyer can withdraw and what authorized channel modules have locked.
//!
//! A module can lock a buyer's `available` balance only if the admin admitted it and that buyer
//! approved it. Admission is timelocked, announced by `ChannelModuleProposed` and tied to the code
//! the module had when it was proposed. The admin can also freeze a module for good, which stops
//! new locks. Neither a freeze nor a revoked approval touches existing locks: those always stay
//! settleable and releasable.
//!
//! The code is compared at activation only, and `Address::executable` resolves executable
//! references without saying so. Whoever reviews a proposed module must check that it cannot
//! replace its own code and does not run from a reference that someone else can repoint.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, xdr::ScErrorType,
    Address, BytesN, Env, Executable,
};
use starcast_wire::extract_contract_id_32;

/// Extend storage when remaining TTL falls below ~5.8 days (at ~5s/ledger).
const TTL_THRESHOLD: u32 = 100_000;
/// Target storage TTL (~30 days at ~5s/ledger, clamped to the network maximum).
const TTL_EXTEND_TO: u32 = 518_400;
/// Ledgers a proposed module stays activatable after its timelock (~24 hours at ~5s/ledger).
pub const MODULE_PROPOSAL_WINDOW_LEDGERS: u32 = 17_280;
/// Upper bound on `pending_module_delay` (~30 days at ~5s/ledger). A delay near `u32::MAX` would
/// overflow every proposal, so that no module could ever be admitted.
pub const MAX_PENDING_MODULE_DELAY_LEDGERS: u32 = 518_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum DepositsError {
    NotInitialized = 1,
    InvalidAmount = 2,
    InvalidSigningKey = 3,
    // `deposit` named a new key while channels are open. Use `rotate_signing_key`.
    SigningKeyMismatch = 4,
    BuyerNotFound = 5,
    InsufficientAvailable = 6,
    InvalidNonceFloor = 7,
    InvalidModuleAddress = 8,
    ModuleAlreadyAuthorized = 9,
    ModuleNotPending = 10,
    ModuleTimelockActive = 11,
    ModuleNotAuthorized = 12,
    LockAlreadyExists = 13,
    LockNotFound = 14,
    InvalidSettlement = 15,
    // The token delivered a different amount than the deposit.
    InexactTransfer = 16,
    ArithmeticOverflow = 17,
    SolvencyViolation = 18,
    // The token contract refused a transfer (e.g. missing trustline or insufficient balance).
    TransferRefused = 19,
    // A token call failed for a reason other than an explicit contract error.
    ExternalCallFailed = 20,
    ModuleProposalExpired = 21,
    // The module's code changed after it was proposed.
    ModuleWasmMismatch = 22,
    // An account, a built-in token contract, or an address with nothing deployed at it.
    ModuleNotWasm = 23,
    ModuleFrozen = 24,
    ModuleNotApprovedByBuyer = 25,
    NoUnpaidFee = 26,
    InvalidConfig = 27,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositConfig {
    // Can propose, cancel, activate and freeze channel modules, nothing else.
    pub admin: Address,
    // Circle USDC SAC contract.
    pub token: Address,
    // Ledgers between proposing a channel module and activating it.
    pub pending_module_delay: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BuyerAccount {
    pub buyer: Address,
    pub buyer_ed25519_pk: BytesN<32>,
    // Withdrawable by the buyer at any time.
    pub available: i128,
    // Sum of this buyer's channel locks.
    pub locked: i128,
    pub total_deposited: i128,
    // Paid to sellers, protocol fee included.
    pub total_settled: i128,
    pub total_withdrawn: i128,
    pub active_channels: u32,
    // Unsubmitted reserves with a lower nonce are void.
    pub reserve_nonce_floor: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelLock {
    pub buyer: Address,
    pub locked_stroops: i128,
}

/// A proposed channel module, activatable from `activate_at_ledger` to `expires_at_ledger`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingModule {
    pub activate_at_ledger: u32,
    pub expires_at_ledger: u32,
    // Code the module had when it was proposed.
    pub wasm_hash: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Deposited {
    pub buyer: Address,
    pub buyer_ed25519_pk: BytesN<32>,
    pub amount: i128,
    pub available: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Withdrawn {
    pub buyer: Address,
    pub amount: i128,
    pub available: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SigningKeyRotated {
    pub buyer: Address,
    pub buyer_ed25519_pk: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NonceFloorBumped {
    pub buyer: Address,
    pub reserve_nonce_floor: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelModuleProposed {
    pub channel_mod: Address,
    pub activate_at_ledger: u32,
    pub expires_at_ledger: u32,
    pub wasm_hash: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelModuleCancelled {
    pub channel_mod: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelModuleActivated {
    pub channel_mod: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelModuleFrozen {
    pub channel_mod: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ModuleApproved {
    pub buyer: Address,
    pub channel_mod: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ModuleApprovalRevoked {
    pub buyer: Address,
    pub channel_mod: Address,
}

/// The treasury could not take its fee. It is kept for `claim_unpaid_fee`.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TreasuryFeeDeferred {
    pub channel_mod: Address,
    pub channel_id: BytesN<32>,
    pub treasury: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UnpaidFeeClaimed {
    pub treasury: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone)]
enum DepositKey {
    Config,
    /// `channel_mod -> true`, in instance storage.
    AuthorizedChannel(Address),
    /// `channel_mod -> PendingModule`, in instance storage.
    PendingChannel(Address),
    /// `channel_mod -> true`, in instance storage.
    FrozenChannel(Address),
    Buyer(Address),
    /// `(buyer, channel_mod) -> true`.
    BuyerApprovedModule(Address, Address),
    /// `(channel_mod, channel_id) -> ChannelLock`.
    ChannelLock(Address, BytesN<32>),
    /// `treasury -> i128` owed to it.
    UnpaidFee(Address),
}

fn add(a: i128, b: i128) -> Result<i128, DepositsError> {
    a.checked_add(b).ok_or(DepositsError::ArithmeticOverflow)
}

fn sub(a: i128, b: i128) -> Result<i128, DepositsError> {
    a.checked_sub(b).ok_or(DepositsError::ArithmeticOverflow)
}

impl BuyerAccount {
    /// Set the signing key and return whether it changed. A change also raises the nonce floor, so
    /// reserves signed by the old key stay void even if the buyer returns to that key later.
    fn set_signing_key(&mut self, pk: BytesN<32>) -> Result<bool, DepositsError> {
        if self.buyer_ed25519_pk == pk {
            return Ok(false);
        }
        self.reserve_nonce_floor = self
            .reserve_nonce_floor
            .checked_add(1)
            .ok_or(DepositsError::ArithmeticOverflow)?;
        self.buyer_ed25519_pk = pk;
        Ok(true)
    }

    fn publish_nonce_floor(&self, env: &Env) {
        NonceFloorBumped {
            buyer: self.buyer.clone(),
            reserve_nonce_floor: self.reserve_nonce_floor,
        }
        .publish(env);
    }

    /// Move `amount` from `available` to `locked`.
    fn lock(&mut self, amount: i128) -> Result<(), DepositsError> {
        if amount <= 0 {
            return Err(DepositsError::InvalidAmount);
        }
        if amount > self.available {
            return Err(DepositsError::InsufficientAvailable);
        }
        self.available = sub(self.available, amount)?;
        self.locked = add(self.locked, amount)?;
        Ok(())
    }

    /// Close a lock of `locked` stroops, spending `spent` and returning the rest to `available`.
    fn unlock(&mut self, locked: i128, spent: i128) -> Result<(), DepositsError> {
        self.locked = sub(self.locked, locked)?;
        self.available = add(self.available, sub(locked, spent)?)?;
        self.total_settled = add(self.total_settled, spent)?;
        self.active_channels = self
            .active_channels
            .checked_sub(1)
            .ok_or(DepositsError::ArithmeticOverflow)?;
        Ok(())
    }

    /// `total_deposited == available + locked + total_settled + total_withdrawn`, every term `>= 0`.
    fn check_solvency(&self) -> Result<(), DepositsError> {
        let mut sum = 0i128;
        for term in [
            self.available,
            self.locked,
            self.total_settled,
            self.total_withdrawn,
        ] {
            if term < 0 {
                return Err(DepositsError::SolvencyViolation);
            }
            sum = add(sum, term)?;
        }
        if sum != self.total_deposited {
            return Err(DepositsError::SolvencyViolation);
        }
        Ok(())
    }
}

fn ttl_bounds(env: &Env) -> (u32, u32) {
    let extend_to = TTL_EXTEND_TO.min(env.storage().max_ttl());
    (TTL_THRESHOLD.min(extend_to / 2), extend_to)
}

fn bump_instance(env: &Env) {
    let (threshold, extend_to) = ttl_bounds(env);
    env.storage().instance().extend_ttl(threshold, extend_to);
}

fn bump_persistent(env: &Env, key: &DepositKey) {
    let (threshold, extend_to) = ttl_bounds(env);
    env.storage()
        .persistent()
        .extend_ttl(key, threshold, extend_to);
}

fn save_persistent<V>(env: &Env, key: &DepositKey, value: &V)
where
    V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>,
{
    env.storage().persistent().set(key, value);
    bump_persistent(env, key);
}

fn check_signing_key(pk: &BytesN<32>) -> Result<(), DepositsError> {
    if pk.to_array() == [0u8; 32] {
        return Err(DepositsError::InvalidSigningKey);
    }
    Ok(())
}

fn load_config(env: &Env) -> Result<DepositConfig, DepositsError> {
    env.storage()
        .instance()
        .get(&DepositKey::Config)
        .ok_or(DepositsError::NotInitialized)
}

fn find_buyer(env: &Env, buyer: &Address) -> Option<BuyerAccount> {
    env.storage()
        .persistent()
        .get(&DepositKey::Buyer(buyer.clone()))
}

fn load_buyer(env: &Env, buyer: &Address) -> Result<BuyerAccount, DepositsError> {
    find_buyer(env, buyer).ok_or(DepositsError::BuyerNotFound)
}

/// The only write path for a [`BuyerAccount`], so no unbalanced account is ever stored.
fn save_buyer(env: &Env, account: &BuyerAccount) -> Result<(), DepositsError> {
    account.check_solvency()?;
    save_persistent(env, &DepositKey::Buyer(account.buyer.clone()), account);
    bump_instance(env);
    Ok(())
}

fn load_lock(env: &Env, key: &DepositKey) -> Result<ChannelLock, DepositsError> {
    env.storage()
        .persistent()
        .get(key)
        .ok_or(DepositsError::LockNotFound)
}

fn is_authorized(env: &Env, channel_mod: &Address) -> bool {
    env.storage()
        .instance()
        .has(&DepositKey::AuthorizedChannel(channel_mod.clone()))
}

fn is_frozen(env: &Env, channel_mod: &Address) -> bool {
    env.storage()
        .instance()
        .has(&DepositKey::FrozenChannel(channel_mod.clone()))
}

fn find_pending(env: &Env, channel_mod: &Address) -> Option<PendingModule> {
    env.storage()
        .instance()
        .get(&DepositKey::PendingChannel(channel_mod.clone()))
}

fn unpaid_fee(env: &Env, treasury: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DepositKey::UnpaidFee(treasury.clone()))
        .unwrap_or(0)
}

/// Hash of the code deployed at `channel_mod`. An account could sign for itself and settle buyer
/// funds without any contract rules, so only WASM contracts qualify.
fn module_wasm_hash(channel_mod: &Address) -> Result<BytesN<32>, DepositsError> {
    match channel_mod.executable() {
        Some(Executable::Wasm(hash)) => Ok(hash),
        _ => Err(DepositsError::ModuleNotWasm),
    }
}

fn require_module(env: &Env, channel_mod: &Address) -> Result<(), DepositsError> {
    channel_mod.require_auth();
    if !is_authorized(env, channel_mod) {
        return Err(DepositsError::ModuleNotAuthorized);
    }
    Ok(())
}

/// [`require_module`] for calls that lock more buyer funds.
fn require_unfrozen_module(env: &Env, channel_mod: &Address) -> Result<(), DepositsError> {
    require_module(env, channel_mod)?;
    if is_frozen(env, channel_mod) {
        return Err(DepositsError::ModuleFrozen);
    }
    Ok(())
}

/// Transfer tokens, skipping zero amounts. A failure is mapped to this contract's own errors: a
/// plain call would pass the token's raw error number on, and callers would misread it.
fn transfer(
    token_client: &token::TokenClient,
    from: &Address,
    to: &Address,
    amount: i128,
) -> Result<(), DepositsError> {
    if amount == 0 {
        return Ok(());
    }
    match token_client.try_transfer(from, to, &amount) {
        Ok(Ok(())) => Ok(()),
        Err(Ok(e)) if e.is_type(ScErrorType::Contract) => Err(DepositsError::TransferRefused),
        _ => Err(DepositsError::ExternalCallFailed),
    }
}

/// Close a channel's lock: pay `spent` out of it and return the rest to the buyer.
/// Returns the amount returned to the buyer.
fn close_lock(
    env: &Env,
    channel_mod: Address,
    channel_id: BytesN<32>,
    spent: i128,
) -> Result<i128, DepositsError> {
    let key = DepositKey::ChannelLock(channel_mod, channel_id);
    let lock = load_lock(env, &key)?;
    if spent < 0 || spent > lock.locked_stroops {
        return Err(DepositsError::InvalidSettlement);
    }
    let mut account = load_buyer(env, &lock.buyer)?;
    account.unlock(lock.locked_stroops, spent)?;
    env.storage().persistent().remove(&key);
    save_buyer(env, &account)?;
    sub(lock.locked_stroops, spent)
}

#[contract]
pub struct StarcastDeposits;

#[contractimpl]
impl StarcastDeposits {
    /// Atomically initialize custody at deployment time. A `pending_module_delay` of zero lets
    /// the admin admit modules at once, and is meant for test deployments only. It may be at most
    /// [`MAX_PENDING_MODULE_DELAY_LEDGERS`].
    pub fn __constructor(
        env: Env,
        admin: Address,
        token: Address,
        pending_module_delay: u32,
    ) -> Result<(), DepositsError> {
        if pending_module_delay > MAX_PENDING_MODULE_DELAY_LEDGERS {
            return Err(DepositsError::InvalidConfig);
        }
        env.storage().instance().set(
            &DepositKey::Config,
            &DepositConfig {
                admin,
                token,
                pending_module_delay,
            },
        );
        bump_instance(&env);
        Ok(())
    }

    /// Add `amount` USDC to the buyer's `available` balance, creating the account if needed.
    pub fn deposit(
        env: Env,
        buyer: Address,
        buyer_ed25519_pk: BytesN<32>,
        amount: i128,
    ) -> Result<BuyerAccount, DepositsError> {
        buyer.require_auth();
        let cfg = load_config(&env)?;
        if amount <= 0 {
            return Err(DepositsError::InvalidAmount);
        }
        check_signing_key(&buyer_ed25519_pk)?;

        let mut account = find_buyer(&env, &buyer).unwrap_or_else(|| BuyerAccount {
            buyer: buyer.clone(),
            buyer_ed25519_pk: buyer_ed25519_pk.clone(),
            available: 0,
            locked: 0,
            total_deposited: 0,
            total_settled: 0,
            total_withdrawn: 0,
            active_channels: 0,
            reserve_nonce_floor: 0,
        });
        let key_changed = account.set_signing_key(buyer_ed25519_pk)?;
        if key_changed && account.active_channels != 0 {
            return Err(DepositsError::SigningKeyMismatch);
        }

        let custody = env.current_contract_address();
        let token_client = token::TokenClient::new(&env, &cfg.token);
        let balance_before = token_client.balance(&custody);
        transfer(&token_client, &buyer, &custody, amount)?;
        if sub(token_client.balance(&custody), balance_before)? != amount {
            return Err(DepositsError::InexactTransfer);
        }

        account.total_deposited = add(account.total_deposited, amount)?;
        account.available = add(account.available, amount)?;
        save_buyer(&env, &account)?;

        if key_changed {
            account.publish_nonce_floor(&env);
        }
        Deposited {
            buyer,
            buyer_ed25519_pk: account.buyer_ed25519_pk.clone(),
            amount,
            available: account.available,
        }
        .publish(&env);
        Ok(account)
    }

    /// Replace the buyer's signing key and raise the nonce floor by one. Unsubmitted reserves and
    /// top-ups signed by the old key stop working; channels already open keep accepting vouchers
    /// from the key they opened with.
    pub fn rotate_signing_key(
        env: Env,
        buyer: Address,
        new_pk: BytesN<32>,
    ) -> Result<BuyerAccount, DepositsError> {
        buyer.require_auth();
        check_signing_key(&new_pk)?;
        let mut account = load_buyer(&env, &buyer)?;
        let key_changed = account.set_signing_key(new_pk)?;
        save_buyer(&env, &account)?;

        if key_changed {
            account.publish_nonce_floor(&env);
        }
        SigningKeyRotated {
            buyer,
            buyer_ed25519_pk: account.buyer_ed25519_pk.clone(),
        }
        .publish(&env);
        Ok(account)
    }

    /// Void every unsubmitted reserve with `reserve_nonce < new_floor`.
    pub fn bump_nonce_floor(
        env: Env,
        buyer: Address,
        new_floor: u64,
    ) -> Result<BuyerAccount, DepositsError> {
        buyer.require_auth();
        let mut account = load_buyer(&env, &buyer)?;
        if new_floor <= account.reserve_nonce_floor {
            return Err(DepositsError::InvalidNonceFloor);
        }
        account.reserve_nonce_floor = new_floor;
        save_buyer(&env, &account)?;
        account.publish_nonce_floor(&env);
        Ok(account)
    }

    /// Return `amount` of the buyer's `available` balance. Nobody else can block this.
    pub fn withdraw(env: Env, buyer: Address, amount: i128) -> Result<BuyerAccount, DepositsError> {
        buyer.require_auth();
        let cfg = load_config(&env)?;
        if amount <= 0 {
            return Err(DepositsError::InvalidAmount);
        }
        let mut account = load_buyer(&env, &buyer)?;
        if amount > account.available {
            return Err(DepositsError::InsufficientAvailable);
        }
        account.available = sub(account.available, amount)?;
        account.total_withdrawn = add(account.total_withdrawn, amount)?;
        save_buyer(&env, &account)?;
        transfer(
            &token::TokenClient::new(&env, &cfg.token),
            &env.current_contract_address(),
            &buyer,
            amount,
        )?;

        Withdrawn {
            buyer,
            amount,
            available: account.available,
        }
        .publish(&env);
        Ok(account)
    }

    /// Let `channel_mod` lock this buyer's `available` balance once the admin has admitted it.
    pub fn approve_module(
        env: Env,
        buyer: Address,
        channel_mod: Address,
    ) -> Result<(), DepositsError> {
        buyer.require_auth();
        extract_contract_id_32(&env, &channel_mod)
            .map_err(|_| DepositsError::InvalidModuleAddress)?;
        save_persistent(
            &env,
            &DepositKey::BuyerApprovedModule(buyer.clone(), channel_mod.clone()),
            &true,
        );
        bump_instance(&env);

        ModuleApproved { buyer, channel_mod }.publish(&env);
        Ok(())
    }

    /// Stop `channel_mod` from opening new locks for this buyer. Existing locks are unaffected.
    pub fn revoke_module_approval(
        env: Env,
        buyer: Address,
        channel_mod: Address,
    ) -> Result<(), DepositsError> {
        buyer.require_auth();
        env.storage()
            .persistent()
            .remove(&DepositKey::BuyerApprovedModule(
                buyer.clone(),
                channel_mod.clone(),
            ));
        bump_instance(&env);

        ModuleApprovalRevoked { buyer, channel_mod }.publish(&env);
        Ok(())
    }

    pub fn is_module_approved(env: Env, buyer: Address, channel_mod: Address) -> bool {
        env.storage()
            .persistent()
            .has(&DepositKey::BuyerApprovedModule(buyer, channel_mod))
    }

    /// Start the timelock for a new channel module, pin its code, and return the ledger it can
    /// activate at. Proposing a pending module again restarts its timelock and pins its code anew.
    pub fn propose_channel_module(env: Env, channel_mod: Address) -> Result<u32, DepositsError> {
        let cfg = load_config(&env)?;
        cfg.admin.require_auth();
        if is_authorized(&env, &channel_mod) {
            return Err(DepositsError::ModuleAlreadyAuthorized);
        }
        let wasm_hash = module_wasm_hash(&channel_mod)?;
        let activate_at_ledger = env
            .ledger()
            .sequence()
            .checked_add(cfg.pending_module_delay)
            .ok_or(DepositsError::ArithmeticOverflow)?;
        let expires_at_ledger = activate_at_ledger
            .checked_add(MODULE_PROPOSAL_WINDOW_LEDGERS)
            .ok_or(DepositsError::ArithmeticOverflow)?;
        env.storage().instance().set(
            &DepositKey::PendingChannel(channel_mod.clone()),
            &PendingModule {
                activate_at_ledger,
                expires_at_ledger,
                wasm_hash: wasm_hash.clone(),
            },
        );
        bump_instance(&env);

        ChannelModuleProposed {
            channel_mod,
            activate_at_ledger,
            expires_at_ledger,
            wasm_hash,
        }
        .publish(&env);
        Ok(activate_at_ledger)
    }

    /// Withdraw a proposal before it is activated.
    pub fn cancel_channel_module(env: Env, channel_mod: Address) -> Result<(), DepositsError> {
        load_config(&env)?.admin.require_auth();
        find_pending(&env, &channel_mod).ok_or(DepositsError::ModuleNotPending)?;
        env.storage()
            .instance()
            .remove(&DepositKey::PendingChannel(channel_mod.clone()));
        bump_instance(&env);

        ChannelModuleCancelled { channel_mod }.publish(&env);
        Ok(())
    }

    /// Authorize a proposed channel module once its timelock has passed, provided the proposal has
    /// not expired and the module still has the code it was proposed with.
    pub fn activate_channel_module(env: Env, channel_mod: Address) -> Result<(), DepositsError> {
        load_config(&env)?.admin.require_auth();
        let pending = find_pending(&env, &channel_mod).ok_or(DepositsError::ModuleNotPending)?;
        let now = env.ledger().sequence();
        if now < pending.activate_at_ledger {
            return Err(DepositsError::ModuleTimelockActive);
        }
        if now > pending.expires_at_ledger {
            return Err(DepositsError::ModuleProposalExpired);
        }
        if module_wasm_hash(&channel_mod)? != pending.wasm_hash {
            return Err(DepositsError::ModuleWasmMismatch);
        }
        let storage = env.storage().instance();
        storage.remove(&DepositKey::PendingChannel(channel_mod.clone()));
        storage.set(&DepositKey::AuthorizedChannel(channel_mod.clone()), &true);
        bump_instance(&env);

        ChannelModuleActivated { channel_mod }.publish(&env);
        Ok(())
    }

    /// Stop an authorized module from locking more funds, for every buyer and for good. Its
    /// existing locks can still be settled and released.
    pub fn freeze_channel_module(env: Env, channel_mod: Address) -> Result<(), DepositsError> {
        load_config(&env)?.admin.require_auth();
        if !is_authorized(&env, &channel_mod) {
            return Err(DepositsError::ModuleNotAuthorized);
        }
        env.storage()
            .instance()
            .set(&DepositKey::FrozenChannel(channel_mod.clone()), &true);
        bump_instance(&env);

        ChannelModuleFrozen { channel_mod }.publish(&env);
        Ok(())
    }

    /// Module only: lock `amount` of the buyer's `available` balance for a new channel. The buyer
    /// must have approved the module.
    pub fn lock_for_channel(
        env: Env,
        channel_mod: Address,
        buyer: Address,
        channel_id: BytesN<32>,
        amount: i128,
    ) -> Result<(), DepositsError> {
        require_unfrozen_module(&env, &channel_mod)?;
        let approval = DepositKey::BuyerApprovedModule(buyer.clone(), channel_mod.clone());
        if !env.storage().persistent().has(&approval) {
            return Err(DepositsError::ModuleNotApprovedByBuyer);
        }
        // Or it would be archived about a month after it was given, however often it is used.
        bump_persistent(&env, &approval);
        let key = DepositKey::ChannelLock(channel_mod, channel_id);
        if env.storage().persistent().has(&key) {
            return Err(DepositsError::LockAlreadyExists);
        }
        let mut account = load_buyer(&env, &buyer)?;
        account.lock(amount)?;
        account.active_channels = account
            .active_channels
            .checked_add(1)
            .ok_or(DepositsError::ArithmeticOverflow)?;
        save_buyer(&env, &account)?;
        save_persistent(
            &env,
            &key,
            &ChannelLock {
                buyer,
                locked_stroops: amount,
            },
        );
        Ok(())
    }

    /// Module only: add `delta` to an existing channel lock of the same buyer. The approval given
    /// for the channel is enough, so a buyer who revokes it later can still top the channel up.
    pub fn increase_channel_lock(
        env: Env,
        channel_mod: Address,
        buyer: Address,
        channel_id: BytesN<32>,
        delta: i128,
    ) -> Result<(), DepositsError> {
        require_unfrozen_module(&env, &channel_mod)?;
        let key = DepositKey::ChannelLock(channel_mod, channel_id);
        let mut lock = load_lock(&env, &key)?;
        if lock.buyer != buyer {
            return Err(DepositsError::LockNotFound);
        }
        let mut account = load_buyer(&env, &buyer)?;
        account.lock(delta)?;
        lock.locked_stroops = add(lock.locked_stroops, delta)?;
        save_buyer(&env, &account)?;
        save_persistent(&env, &key, &lock);
        Ok(())
    }

    /// Module only: close a lock, paying `spent - fee` to `seller` and `fee` to `treasury`.
    /// Returns the unspent amount credited back to the buyer. If the token refuses to pay the
    /// treasury, the fee stays here for `claim_unpaid_fee` and the seller is paid all the same.
    pub fn settle_channel(
        env: Env,
        channel_mod: Address,
        channel_id: BytesN<32>,
        seller: Address,
        spent: i128,
        fee: i128,
        treasury: Address,
    ) -> Result<i128, DepositsError> {
        require_module(&env, &channel_mod)?;
        if fee < 0 || fee > spent {
            return Err(DepositsError::InvalidSettlement);
        }
        let refunded = close_lock(&env, channel_mod.clone(), channel_id.clone(), spent)?;
        let custody = env.current_contract_address();
        let token_client = token::TokenClient::new(&env, &load_config(&env)?.token);
        transfer(&token_client, &custody, &seller, sub(spent, fee)?)?;
        match transfer(&token_client, &custody, &treasury, fee) {
            Err(DepositsError::TransferRefused) => {
                save_persistent(
                    &env,
                    &DepositKey::UnpaidFee(treasury.clone()),
                    &add(unpaid_fee(&env, &treasury), fee)?,
                );
                TreasuryFeeDeferred {
                    channel_mod,
                    channel_id,
                    treasury,
                    amount: fee,
                }
                .publish(&env);
            }
            other => other?,
        }
        Ok(refunded)
    }

    /// Module only: close a lock without payment. Returns the amount credited back to the buyer.
    pub fn release_channel(
        env: Env,
        channel_mod: Address,
        channel_id: BytesN<32>,
    ) -> Result<i128, DepositsError> {
        require_module(&env, &channel_mod)?;
        close_lock(&env, channel_mod, channel_id, 0)
    }

    /// Anyone: pay `treasury` the fees it could not take at settlement. Returns the amount paid.
    pub fn claim_unpaid_fee(env: Env, treasury: Address) -> Result<i128, DepositsError> {
        let cfg = load_config(&env)?;
        let amount = unpaid_fee(&env, &treasury);
        if amount == 0 {
            return Err(DepositsError::NoUnpaidFee);
        }
        env.storage()
            .persistent()
            .remove(&DepositKey::UnpaidFee(treasury.clone()));
        bump_instance(&env);
        transfer(
            &token::TokenClient::new(&env, &cfg.token),
            &env.current_contract_address(),
            &treasury,
            amount,
        )?;

        UnpaidFeeClaimed { treasury, amount }.publish(&env);
        Ok(amount)
    }

    pub fn get_config(env: Env) -> Result<DepositConfig, DepositsError> {
        load_config(&env)
    }

    pub fn get_buyer(env: Env, buyer: Address) -> Result<BuyerAccount, DepositsError> {
        load_buyer(&env, &buyer)
    }

    pub fn get_channel_lock(
        env: Env,
        channel_mod: Address,
        channel_id: BytesN<32>,
    ) -> Result<ChannelLock, DepositsError> {
        load_lock(&env, &DepositKey::ChannelLock(channel_mod, channel_id))
    }

    pub fn is_authorized_module(env: Env, channel_mod: Address) -> bool {
        is_authorized(&env, &channel_mod)
    }

    pub fn is_module_frozen(env: Env, channel_mod: Address) -> bool {
        is_frozen(&env, &channel_mod)
    }

    /// The module's open proposal, if any. An expired one is still returned.
    pub fn get_pending_module(env: Env, channel_mod: Address) -> Option<PendingModule> {
        find_pending(&env, &channel_mod)
    }

    /// Fees held here because the token refused to pay them to `treasury`.
    pub fn get_unpaid_fee(env: Env, treasury: Address) -> i128 {
        unpaid_fee(&env, &treasury)
    }
}

#[cfg(test)]
mod test;
