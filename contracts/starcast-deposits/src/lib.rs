#![no_std]
#![cfg_attr(target_family = "wasm", forbid(unsafe_code))]
#![cfg_attr(not(target_family = "wasm"), deny(unsafe_code))]

//! Custody of buyer USDC. This contract knows nothing about prices, vouchers or inference: it
//! tracks what each buyer can withdraw and what authorized channel modules have locked.
//!
//! An authorized module can lock and settle any buyer's `available` balance, so admission is
//! timelocked and announced by `ChannelModuleProposed`: buyers who distrust a proposed module can
//! withdraw first. The admin has no other power, and a module can never be revoked, so open locks
//! always stay settleable.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, xdr::ScErrorType,
    Address, BytesN, Env,
};
use starcast_wire::extract_contract_id_32;

/// Extend storage when remaining TTL falls below ~5.8 days (at ~5s/ledger).
const TTL_THRESHOLD: u32 = 100_000;
/// Target storage TTL (~30 days at ~5s/ledger, clamped to the network maximum).
const TTL_EXTEND_TO: u32 = 518_400;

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
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositConfig {
    // Can propose and activate channel modules, nothing else.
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
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelModuleActivated {
    pub channel_mod: Address,
}

#[contracttype]
#[derive(Clone)]
enum DepositKey {
    Config,
    /// `channel_mod -> true`, in instance storage.
    AuthorizedChannel(Address),
    /// `channel_mod -> activate_at_ledger`, in instance storage.
    PendingChannel(Address),
    Buyer(Address),
    /// `(channel_mod, channel_id) -> ChannelLock`.
    ChannelLock(Address, BytesN<32>),
}

fn add(a: i128, b: i128) -> Result<i128, DepositsError> {
    a.checked_add(b).ok_or(DepositsError::ArithmeticOverflow)
}

fn sub(a: i128, b: i128) -> Result<i128, DepositsError> {
    a.checked_sub(b).ok_or(DepositsError::ArithmeticOverflow)
}

impl BuyerAccount {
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

fn save_persistent<V>(env: &Env, key: &DepositKey, value: &V)
where
    V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>,
{
    let (threshold, extend_to) = ttl_bounds(env);
    env.storage().persistent().set(key, value);
    env.storage()
        .persistent()
        .extend_ttl(key, threshold, extend_to);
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

fn require_module(env: &Env, channel_mod: &Address) -> Result<(), DepositsError> {
    channel_mod.require_auth();
    if !is_authorized(env, channel_mod) {
        return Err(DepositsError::ModuleNotAuthorized);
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
    /// the admin admit modules at once, and is meant for test deployments only.
    pub fn __constructor(env: Env, admin: Address, token: Address, pending_module_delay: u32) {
        env.storage().instance().set(
            &DepositKey::Config,
            &DepositConfig {
                admin,
                token,
                pending_module_delay,
            },
        );
        bump_instance(&env);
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
        if account.buyer_ed25519_pk != buyer_ed25519_pk {
            if account.active_channels != 0 {
                return Err(DepositsError::SigningKeyMismatch);
            }
            account.buyer_ed25519_pk = buyer_ed25519_pk;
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

        Deposited {
            buyer,
            buyer_ed25519_pk: account.buyer_ed25519_pk.clone(),
            amount,
            available: account.available,
        }
        .publish(&env);
        Ok(account)
    }

    /// Replace the buyer's signing key. Unsubmitted reserves and top-ups signed by the old key
    /// stop working; channels already open keep accepting vouchers from the key they opened with.
    pub fn rotate_signing_key(
        env: Env,
        buyer: Address,
        new_pk: BytesN<32>,
    ) -> Result<BuyerAccount, DepositsError> {
        buyer.require_auth();
        check_signing_key(&new_pk)?;
        let mut account = load_buyer(&env, &buyer)?;
        account.buyer_ed25519_pk = new_pk;
        save_buyer(&env, &account)?;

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

        NonceFloorBumped {
            buyer,
            reserve_nonce_floor: new_floor,
        }
        .publish(&env);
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

    /// Start the timelock for a new channel module and return the ledger it can activate at.
    /// Proposing a pending module again restarts its timelock.
    pub fn propose_channel_module(env: Env, channel_mod: Address) -> Result<u32, DepositsError> {
        let cfg = load_config(&env)?;
        cfg.admin.require_auth();
        // An account could sign for itself and settle buyer funds without any contract rules.
        extract_contract_id_32(&env, &channel_mod)
            .map_err(|_| DepositsError::InvalidModuleAddress)?;
        if is_authorized(&env, &channel_mod) {
            return Err(DepositsError::ModuleAlreadyAuthorized);
        }
        let activate_at_ledger = env
            .ledger()
            .sequence()
            .checked_add(cfg.pending_module_delay)
            .ok_or(DepositsError::ArithmeticOverflow)?;
        env.storage().instance().set(
            &DepositKey::PendingChannel(channel_mod.clone()),
            &activate_at_ledger,
        );
        bump_instance(&env);

        ChannelModuleProposed {
            channel_mod,
            activate_at_ledger,
        }
        .publish(&env);
        Ok(activate_at_ledger)
    }

    /// Authorize a proposed channel module once its timelock has passed.
    pub fn activate_channel_module(env: Env, channel_mod: Address) -> Result<(), DepositsError> {
        load_config(&env)?.admin.require_auth();
        let activate_at_ledger = Self::get_pending_module(env.clone(), channel_mod.clone())
            .ok_or(DepositsError::ModuleNotPending)?;
        if env.ledger().sequence() < activate_at_ledger {
            return Err(DepositsError::ModuleTimelockActive);
        }
        let storage = env.storage().instance();
        storage.remove(&DepositKey::PendingChannel(channel_mod.clone()));
        storage.set(&DepositKey::AuthorizedChannel(channel_mod.clone()), &true);
        bump_instance(&env);

        ChannelModuleActivated { channel_mod }.publish(&env);
        Ok(())
    }

    /// Module only: lock `amount` of the buyer's `available` balance for a new channel.
    pub fn lock_for_channel(
        env: Env,
        channel_mod: Address,
        buyer: Address,
        channel_id: BytesN<32>,
        amount: i128,
    ) -> Result<(), DepositsError> {
        require_module(&env, &channel_mod)?;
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

    /// Module only: add `delta` to an existing channel lock of the same buyer.
    pub fn increase_channel_lock(
        env: Env,
        channel_mod: Address,
        buyer: Address,
        channel_id: BytesN<32>,
        delta: i128,
    ) -> Result<(), DepositsError> {
        require_module(&env, &channel_mod)?;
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
    /// Returns the unspent amount credited back to the buyer.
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
        let refunded = close_lock(&env, channel_mod, channel_id, spent)?;
        let custody = env.current_contract_address();
        let token_client = token::TokenClient::new(&env, &load_config(&env)?.token);
        transfer(&token_client, &custody, &seller, sub(spent, fee)?)?;
        transfer(&token_client, &custody, &treasury, fee)?;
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

    /// Ledger at which a proposed module can be activated, if it is pending.
    pub fn get_pending_module(env: Env, channel_mod: Address) -> Option<u32> {
        env.storage()
            .instance()
            .get(&DepositKey::PendingChannel(channel_mod))
    }
}

#[cfg(test)]
mod test;
