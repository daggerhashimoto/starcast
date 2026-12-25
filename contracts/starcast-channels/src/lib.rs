#![no_std]
#![cfg_attr(target_family = "wasm", forbid(unsafe_code))]
#![cfg_attr(not(target_family = "wasm"), deny(unsafe_code))]

//! Payment channels between a buyer and a seller. This contract holds no tokens: it checks buyer
//! signatures and channel deadlines, and tells `starcast-deposits` what to lock, pay or release.
//!
//! Channel records are never deleted, because an existing `channel_id` is what stops a
//! `ReserveAuth` from opening a second channel.

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, Address,
    BytesN, Env, Error, InvokeError, I256,
};
use starcast_wire::{
    build_reserve_preimage, build_spending_preimage, build_top_up_preimage, compute_channel_id,
    extract_contract_id_32, ReserveAuth, SpendingAuth, TopUpAuth, WireDomain, WireError,
};

/// Extend storage when remaining TTL falls below ~5.8 days (at ~5s/ledger).
const TTL_THRESHOLD: u32 = 100_000;
/// Target storage TTL (~30 days at ~5s/ledger, clamped to the network maximum).
const TTL_EXTEND_TO: u32 = 518_400;

/// Recommended `protocol_fee_bps` (2.5%).
pub const DEFAULT_PROTOCOL_FEE_BPS: u32 = 250;
/// Upper bound on `protocol_fee_bps` (5%).
pub const MAX_PROTOCOL_FEE_BPS: u32 = 500;
/// Recommended `close_timeout_ledgers` (~15 minutes at ~5s/ledger).
pub const DEFAULT_CLOSE_TIMEOUT_LEDGERS: u32 = 180;
/// Lower bound on `close_timeout_ledgers` (~5 minutes at ~5s/ledger), so that a seller always has
/// time to settle after `request_close`.
pub const MIN_CLOSE_TIMEOUT_LEDGERS: u32 = 60;
/// Upper bound on `close_timeout_ledgers` (~1 hour at ~5s/ledger).
pub const MAX_CLOSE_TIMEOUT_LEDGERS: u32 = 720;
/// Recommended `max_session_ttl_ledgers` (~24 hours at ~5s/ledger).
pub const DEFAULT_MAX_SESSION_TTL_LEDGERS: u32 = 17_280;
/// Upper bound on `max_session_ttl_ledgers` (~3 days at ~5s/ledger). Well below [`TTL_THRESHOLD`],
/// so a channel record outlives its session without being extended.
pub const MAX_SESSION_TTL_CAP_LEDGERS: u32 = 51_840;
const BPS_DENOMINATOR: i32 = 10_000;

/// `starcast_deposits::DepositsError::BuyerNotFound`.
const DEPOSITS_ERR_BUYER_NOT_FOUND: Error = Error::from_contract_error(5);
/// `starcast_deposits::DepositsError::ModuleNotAuthorized`.
const DEPOSITS_ERR_MODULE_NOT_AUTHORIZED: Error = Error::from_contract_error(12);
/// `starcast_deposits::DepositsError::TransferRefused`.
const DEPOSITS_ERR_TRANSFER_REFUSED: Error = Error::from_contract_error(19);
/// `starcast_deposits::DepositsError::ModuleFrozen`.
const DEPOSITS_ERR_MODULE_FROZEN: Error = Error::from_contract_error(24);
/// `starcast_deposits::DepositsError::ModuleNotApprovedByBuyer`.
const DEPOSITS_ERR_MODULE_NOT_APPROVED: Error = Error::from_contract_error(25);

/// Mirror of `starcast_deposits::BuyerAccount`. Depending on that crate would link its exported
/// functions into this contract's WASM.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BuyerAccount {
    pub buyer: Address,
    pub buyer_ed25519_pk: BytesN<32>,
    pub available: i128,
    pub locked: i128,
    pub total_deposited: i128,
    pub total_settled: i128,
    pub total_withdrawn: i128,
    pub active_channels: u32,
    pub reserve_nonce_floor: u64,
}

#[contractclient(name = "DepositsClient")]
pub trait DepositsInterface {
    fn get_buyer(env: Env, buyer: Address) -> BuyerAccount;
    fn lock_for_channel(
        env: Env,
        channel_mod: Address,
        buyer: Address,
        channel_id: BytesN<32>,
        amount: i128,
    );
    fn increase_channel_lock(
        env: Env,
        channel_mod: Address,
        buyer: Address,
        channel_id: BytesN<32>,
        delta: i128,
    );
    fn settle_channel(
        env: Env,
        channel_mod: Address,
        channel_id: BytesN<32>,
        seller: Address,
        spent: i128,
        fee: i128,
        treasury: Address,
    ) -> i128;
    fn release_channel(env: Env, channel_mod: Address, channel_id: BytesN<32>) -> i128;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum ChannelsError {
    NotInitialized = 1,
    InvalidConfig = 2,
    InvalidContractAddress = 3,
    InvalidReserveAmount = 4,
    InvalidSessionTtl = 5,
    DeadlinePassed = 6,
    SelfChannelNotAllowed = 7,
    ChannelAlreadyExists = 8,
    BuyerNotFound = 9,
    ReserveNonceTooLow = 10,
    InsufficientAvailable = 11,
    ChannelNotFound = 12,
    InvalidChannelStatus = 13,
    ChannelExpired = 14,
    SellerMismatch = 15,
    InvalidVoucherSeq = 16,
    InvalidSpentAmount = 17,
    CloseTimeoutActive = 18,
    // A deposits call failed for a reason that has no code of its own here.
    ExternalCallFailed = 19,
    ArithmeticOverflow = 20,
    // `starcast-deposits` has not activated this contract yet.
    ModuleNotAuthorized = 21,
    // The token refused to pay the seller (e.g. missing trustline). The channel is unchanged, so
    // the seller can fix the cause and settle again.
    PayoutRefused = 22,
    // `channel_id` is not `compute_channel_id` of the buyer's current key, the seller and the salt.
    InvalidChannelId = 23,
    // The buyer has not called `approve_module` for this contract on `starcast-deposits`.
    ModuleNotApprovedByBuyer = 24,
    // `starcast-deposits` has frozen this contract: no new channels and no top-ups.
    ModuleFrozen = 25,
}

impl From<WireError> for ChannelsError {
    fn from(_: WireError) -> Self {
        Self::InvalidContractAddress
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelsConfig {
    pub admin: Address,
    pub deposits_contract: Address,
    pub treasury: Address,
    // Share of each settlement sent to `treasury` (`0..=500`).
    pub protocol_fee_bps: u32,
    // Time a seller has to settle after `request_close` (`60..=720`).
    pub close_timeout_ledgers: u32,
    // Longest channel lifetime a buyer can sign for (`1..=51_840`).
    pub max_session_ttl_ledgers: u32,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum ChannelStatus {
    Active = 0,
    // The buyer asked to close. The seller can still settle until someone finalizes the refund.
    CloseRequested = 1,
    Closed = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelRecord {
    pub channel_id: BytesN<32>,
    pub buyer: Address,
    // Buyer key at the time of opening. Vouchers are checked against it, so rotating the key
    // cannot void vouchers a seller already holds.
    pub buyer_ed25519_pk: BytesN<32>,
    pub seller: Address,
    pub reserved_stroops: i128,
    // Sequence number of the settled voucher; `0` until then.
    pub highest_seq: u64,
    pub status: ChannelStatus,
    pub opened_ledger: u32,
    // Last ledger before anyone may refund the buyer.
    pub expiry_ledger: u32,
    // Non-zero once the buyer has called `request_close`.
    pub close_requested_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelOpened {
    pub channel_id: BytesN<32>,
    pub buyer: Address,
    pub seller: Address,
    pub reserved_stroops: i128,
    pub expiry_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelToppedUp {
    pub channel_id: BytesN<32>,
    pub buyer: Address,
    pub seller: Address,
    pub added_stroops: i128,
    pub reserved_stroops: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelSettled {
    pub channel_id: BytesN<32>,
    pub buyer: Address,
    pub seller: Address,
    pub seq: u64,
    pub spent_stroops: i128,
    pub seller_payout: i128,
    // Owed to the treasury. `starcast-deposits` keeps it if the treasury cannot take it.
    pub protocol_fee: i128,
    pub usage_hash: BytesN<32>,
    pub receipt_hash: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelCancelled {
    pub channel_id: BytesN<32>,
    pub buyer: Address,
    pub seller: Address,
    pub refunded_stroops: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelCloseRequested {
    pub channel_id: BytesN<32>,
    pub buyer: Address,
    pub seller: Address,
    // First ledger at which anyone may refund the buyer.
    pub unlock_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelTimeoutRefunded {
    pub channel_id: BytesN<32>,
    pub buyer: Address,
    pub seller: Address,
    pub refunded_stroops: i128,
}

#[contracttype]
#[derive(Clone)]
enum ChannelKey {
    Config,
    Channel(BytesN<32>),
}

fn add_ledgers(a: u32, b: u32) -> Result<u32, ChannelsError> {
    a.checked_add(b).ok_or(ChannelsError::ArithmeticOverflow)
}

fn sub(a: i128, b: i128) -> Result<i128, ChannelsError> {
    a.checked_sub(b).ok_or(ChannelsError::ArithmeticOverflow)
}

/// `floor(amount * fee_bps / 10_000)`. Uses host 256-bit integers so the product cannot overflow
/// and no 128-bit software division is linked into the WASM.
fn protocol_fee_of(env: &Env, amount: i128, fee_bps: u32) -> Result<i128, ChannelsError> {
    I256::from_i128(env, amount)
        .mul(&I256::from_i128(env, i128::from(fee_bps)))
        .div(&I256::from_i32(env, BPS_DENOMINATOR))
        .to_i128()
        .ok_or(ChannelsError::ArithmeticOverflow)
}

fn ttl_bounds(env: &Env) -> (u32, u32) {
    let extend_to = TTL_EXTEND_TO.min(env.storage().max_ttl());
    (TTL_THRESHOLD.min(extend_to / 2), extend_to)
}

fn bump_instance(env: &Env) {
    let (threshold, extend_to) = ttl_bounds(env);
    env.storage().instance().extend_ttl(threshold, extend_to);
}

fn load_config(env: &Env) -> Result<ChannelsConfig, ChannelsError> {
    env.storage()
        .instance()
        .get(&ChannelKey::Config)
        .ok_or(ChannelsError::NotInitialized)
}

fn load_channel(env: &Env, channel_id: &BytesN<32>) -> Result<ChannelRecord, ChannelsError> {
    env.storage()
        .persistent()
        .get(&ChannelKey::Channel(channel_id.clone()))
        .ok_or(ChannelsError::ChannelNotFound)
}

fn load_open_channel(env: &Env, channel_id: &BytesN<32>) -> Result<ChannelRecord, ChannelsError> {
    let channel = load_channel(env, channel_id)?;
    if channel.status == ChannelStatus::Closed {
        return Err(ChannelsError::InvalidChannelStatus);
    }
    Ok(channel)
}

fn save_channel(env: &Env, channel: &ChannelRecord) {
    let key = ChannelKey::Channel(channel.channel_id.clone());
    let (threshold, extend_to) = ttl_bounds(env);
    env.storage().persistent().set(&key, channel);
    env.storage()
        .persistent()
        .extend_ttl(&key, threshold, extend_to);
    bump_instance(env);
}

/// Map the outcome of a deposits call to this contract's own errors. A plain call would pass the
/// raw `DepositsError` number on, and clients would read it as an unrelated [`ChannelsError`].
fn deposits_result<T, C>(
    result: Result<Result<T, C>, Result<Error, InvokeError>>,
) -> Result<T, ChannelsError> {
    match result {
        Ok(Ok(value)) => Ok(value),
        Err(Ok(e)) if e == DEPOSITS_ERR_BUYER_NOT_FOUND => Err(ChannelsError::BuyerNotFound),
        Err(Ok(e)) if e == DEPOSITS_ERR_MODULE_NOT_AUTHORIZED => {
            Err(ChannelsError::ModuleNotAuthorized)
        }
        Err(Ok(e)) if e == DEPOSITS_ERR_TRANSFER_REFUSED => Err(ChannelsError::PayoutRefused),
        Err(Ok(e)) if e == DEPOSITS_ERR_MODULE_FROZEN => Err(ChannelsError::ModuleFrozen),
        Err(Ok(e)) if e == DEPOSITS_ERR_MODULE_NOT_APPROVED => {
            Err(ChannelsError::ModuleNotApprovedByBuyer)
        }
        _ => Err(ChannelsError::ExternalCallFailed),
    }
}

/// Mark the channel closed and return its whole lock to the buyer. Returns the refunded amount.
fn refund(
    env: &Env,
    cfg: &ChannelsConfig,
    channel: &mut ChannelRecord,
) -> Result<i128, ChannelsError> {
    channel.status = ChannelStatus::Closed;
    save_channel(env, channel);
    deposits_result(
        DepositsClient::new(env, &cfg.deposits_contract)
            .try_release_channel(&env.current_contract_address(), &channel.channel_id),
    )
}

impl ChannelRecord {
    /// First ledger at which anyone may refund the buyer: right after expiry, or once the close
    /// timeout has run if that is sooner.
    fn refund_unlock_ledger(&self, cfg: &ChannelsConfig) -> Result<u32, ChannelsError> {
        // Saturates so that no expiry, however late, can break the close timeout.
        let after_expiry = self.expiry_ledger.saturating_add(1);
        if self.status != ChannelStatus::CloseRequested {
            return Ok(after_expiry);
        }
        let after_timeout = add_ledgers(self.close_requested_ledger, cfg.close_timeout_ledgers)?;
        Ok(after_timeout.min(after_expiry))
    }

    /// Check every voucher rule except its signature.
    fn check_spending(&self, spending: &SpendingAuth) -> Result<(), ChannelsError> {
        if spending.seq <= self.highest_seq {
            return Err(ChannelsError::InvalidVoucherSeq);
        }
        if spending.cumulative_amount_stroops < 0
            || spending.cumulative_amount_stroops > self.reserved_stroops
        {
            return Err(ChannelsError::InvalidSpentAmount);
        }
        Ok(())
    }

    /// Abort the invocation unless `buyer_sig` signs `spending` with the channel's buyer key.
    fn verify_spending_sig(
        &self,
        env: &Env,
        spending: &SpendingAuth,
        buyer_sig: &BytesN<64>,
    ) -> Result<(), ChannelsError> {
        env.crypto().ed25519_verify(
            &self.buyer_ed25519_pk,
            &build_spending_preimage(env, &WireDomain::current(env)?, spending),
            buyer_sig,
        );
        Ok(())
    }
}

#[contract]
pub struct StarcastChannels;

#[contractimpl]
impl StarcastChannels {
    /// Atomically initialize the contract at deployment time. The configuration never changes:
    /// new terms need a new contract, admitted through the deposits timelock.
    pub fn __constructor(
        env: Env,
        admin: Address,
        deposits_contract: Address,
        treasury: Address,
        protocol_fee_bps: u32,
        close_timeout_ledgers: u32,
        max_session_ttl_ledgers: u32,
    ) -> Result<(), ChannelsError> {
        extract_contract_id_32(&env, &deposits_contract)?;
        // Neither contract has a way to pay out a fee that was sent to itself.
        if treasury == deposits_contract
            || treasury == env.current_contract_address()
            || protocol_fee_bps > MAX_PROTOCOL_FEE_BPS
            || !(MIN_CLOSE_TIMEOUT_LEDGERS..=MAX_CLOSE_TIMEOUT_LEDGERS)
                .contains(&close_timeout_ledgers)
            || !(1..=MAX_SESSION_TTL_CAP_LEDGERS).contains(&max_session_ttl_ledgers)
        {
            return Err(ChannelsError::InvalidConfig);
        }
        env.storage().instance().set(
            &ChannelKey::Config,
            &ChannelsConfig {
                admin,
                deposits_contract,
                treasury,
                protocol_fee_bps,
                close_timeout_ledgers,
                max_session_ttl_ledgers,
            },
        );
        bump_instance(&env);
        Ok(())
    }

    /// Seller only: open a channel by locking the amount the buyer signed for. `channel_salt` is
    /// the salt that `reserve.channel_id` was computed with.
    pub fn open_channel(
        env: Env,
        reserve: ReserveAuth,
        channel_salt: BytesN<16>,
        buyer_sig: BytesN<64>,
    ) -> Result<ChannelRecord, ChannelsError> {
        reserve.seller.require_auth();
        let cfg = load_config(&env)?;
        let now = env.ledger().sequence();
        if now > reserve.deadline_ledger {
            return Err(ChannelsError::DeadlinePassed);
        }
        if reserve.session_ttl_ledgers == 0
            || reserve.session_ttl_ledgers > cfg.max_session_ttl_ledgers
        {
            return Err(ChannelsError::InvalidSessionTtl);
        }
        if reserve.max_amount_stroops <= 0 {
            return Err(ChannelsError::InvalidReserveAmount);
        }
        if reserve.buyer == reserve.seller {
            return Err(ChannelsError::SelfChannelNotAllowed);
        }

        let deposits = DepositsClient::new(&env, &cfg.deposits_contract);
        let account = deposits_result(deposits.try_get_buyer(&reserve.buyer))?;
        // The id commits to the buyer's key and the seller, so nobody else can use it up first.
        if reserve.channel_id
            != compute_channel_id(
                &env,
                &account.buyer_ed25519_pk,
                &reserve.seller,
                &channel_salt,
            )
        {
            return Err(ChannelsError::InvalidChannelId);
        }
        let key = ChannelKey::Channel(reserve.channel_id.clone());
        if env.storage().persistent().has(&key) {
            return Err(ChannelsError::ChannelAlreadyExists);
        }
        if reserve.reserve_nonce < account.reserve_nonce_floor {
            return Err(ChannelsError::ReserveNonceTooLow);
        }
        if reserve.max_amount_stroops > account.available {
            return Err(ChannelsError::InsufficientAvailable);
        }
        env.crypto().ed25519_verify(
            &account.buyer_ed25519_pk,
            &build_reserve_preimage(&env, &WireDomain::current(&env)?, &reserve),
            &buyer_sig,
        );

        let channel = ChannelRecord {
            channel_id: reserve.channel_id,
            buyer: reserve.buyer,
            buyer_ed25519_pk: account.buyer_ed25519_pk,
            seller: reserve.seller,
            reserved_stroops: reserve.max_amount_stroops,
            highest_seq: 0,
            status: ChannelStatus::Active,
            opened_ledger: now,
            expiry_ledger: add_ledgers(now, reserve.session_ttl_ledgers)?,
            close_requested_ledger: 0,
        };
        save_channel(&env, &channel);
        deposits_result(deposits.try_lock_for_channel(
            &env.current_contract_address(),
            &channel.buyer,
            &channel.channel_id,
            &channel.reserved_stroops,
        ))?;

        ChannelOpened {
            channel_id: channel.channel_id.clone(),
            buyer: channel.buyer.clone(),
            seller: channel.seller.clone(),
            reserved_stroops: channel.reserved_stroops,
            expiry_ledger: channel.expiry_ledger,
        }
        .publish(&env);
        Ok(channel)
    }

    /// Seller only: raise the channel's lock to the total the buyer signed for.
    //
    // Checked against the buyer's current key, unlike vouchers: a top-up draws on the buyer's
    // free balance, which a key they have rotated away from must no longer reach.
    pub fn top_up_channel(
        env: Env,
        topup: TopUpAuth,
        buyer_sig: BytesN<64>,
    ) -> Result<ChannelRecord, ChannelsError> {
        let mut channel = load_channel(&env, &topup.channel_id)?;
        channel.seller.require_auth();
        let cfg = load_config(&env)?;
        let now = env.ledger().sequence();
        if channel.status != ChannelStatus::Active {
            return Err(ChannelsError::InvalidChannelStatus);
        }
        if topup.seller != channel.seller {
            return Err(ChannelsError::SellerMismatch);
        }
        if now > topup.deadline_ledger {
            return Err(ChannelsError::DeadlinePassed);
        }
        if now > channel.expiry_ledger {
            return Err(ChannelsError::ChannelExpired);
        }
        if topup.new_reserved_stroops <= channel.reserved_stroops {
            return Err(ChannelsError::InvalidReserveAmount);
        }
        let added_stroops = sub(topup.new_reserved_stroops, channel.reserved_stroops)?;

        let deposits = DepositsClient::new(&env, &cfg.deposits_contract);
        let account = deposits_result(deposits.try_get_buyer(&channel.buyer))?;
        if added_stroops > account.available {
            return Err(ChannelsError::InsufficientAvailable);
        }
        env.crypto().ed25519_verify(
            &account.buyer_ed25519_pk,
            &build_top_up_preimage(&env, &WireDomain::current(&env)?, &topup),
            &buyer_sig,
        );

        channel.reserved_stroops = topup.new_reserved_stroops;
        save_channel(&env, &channel);
        deposits_result(deposits.try_increase_channel_lock(
            &env.current_contract_address(),
            &channel.buyer,
            &channel.channel_id,
            &added_stroops,
        ))?;

        ChannelToppedUp {
            channel_id: channel.channel_id.clone(),
            buyer: channel.buyer.clone(),
            seller: channel.seller.clone(),
            added_stroops,
            reserved_stroops: channel.reserved_stroops,
        }
        .publish(&env);
        Ok(channel)
    }

    /// Seller only: settle a buyer voucher, minus the protocol fee, and return the unspent rest
    /// of the lock to the buyer. Works until someone finalizes a timeout refund.
    pub fn close_channel(
        env: Env,
        spending: SpendingAuth,
        buyer_sig: BytesN<64>,
    ) -> Result<ChannelRecord, ChannelsError> {
        let mut channel = load_open_channel(&env, &spending.channel_id)?;
        channel.seller.require_auth();
        let cfg = load_config(&env)?;
        channel.check_spending(&spending)?;
        channel.verify_spending_sig(&env, &spending, &buyer_sig)?;

        let spent_stroops = spending.cumulative_amount_stroops;
        let protocol_fee = protocol_fee_of(&env, spent_stroops, cfg.protocol_fee_bps)?;
        channel.highest_seq = spending.seq;
        channel.status = ChannelStatus::Closed;
        save_channel(&env, &channel);
        deposits_result(
            DepositsClient::new(&env, &cfg.deposits_contract).try_settle_channel(
                &env.current_contract_address(),
                &channel.channel_id,
                &channel.seller,
                &spent_stroops,
                &protocol_fee,
                &cfg.treasury,
            ),
        )?;

        ChannelSettled {
            channel_id: channel.channel_id.clone(),
            buyer: channel.buyer.clone(),
            seller: channel.seller.clone(),
            seq: spending.seq,
            spent_stroops,
            seller_payout: sub(spent_stroops, protocol_fee)?,
            protocol_fee,
            usage_hash: spending.usage_hash,
            receipt_hash: spending.receipt_hash,
        }
        .publish(&env);
        Ok(channel)
    }

    /// Seller only: close the channel without payment.
    pub fn cancel_channel(
        env: Env,
        channel_id: BytesN<32>,
    ) -> Result<ChannelRecord, ChannelsError> {
        let mut channel = load_open_channel(&env, &channel_id)?;
        channel.seller.require_auth();
        let refunded_stroops = refund(&env, &load_config(&env)?, &mut channel)?;

        ChannelCancelled {
            channel_id,
            buyer: channel.buyer.clone(),
            seller: channel.seller.clone(),
            refunded_stroops,
        }
        .publish(&env);
        Ok(channel)
    }

    /// Buyer only: start the close timeout, giving the seller a last chance to settle.
    pub fn request_close(env: Env, channel_id: BytesN<32>) -> Result<ChannelRecord, ChannelsError> {
        let mut channel = load_channel(&env, &channel_id)?;
        channel.buyer.require_auth();
        if channel.status != ChannelStatus::Active {
            return Err(ChannelsError::InvalidChannelStatus);
        }
        channel.status = ChannelStatus::CloseRequested;
        channel.close_requested_ledger = env.ledger().sequence();
        save_channel(&env, &channel);

        ChannelCloseRequested {
            channel_id,
            buyer: channel.buyer.clone(),
            seller: channel.seller.clone(),
            unlock_ledger: channel.refund_unlock_ledger(&load_config(&env)?)?,
        }
        .publish(&env);
        Ok(channel)
    }

    /// Anyone: refund the whole lock to the buyer once the close timeout or the session expiry
    /// has passed without a settlement.
    pub fn finalize_timeout_close(
        env: Env,
        channel_id: BytesN<32>,
    ) -> Result<ChannelRecord, ChannelsError> {
        let mut channel = load_open_channel(&env, &channel_id)?;
        let cfg = load_config(&env)?;
        if env.ledger().sequence() < channel.refund_unlock_ledger(&cfg)? {
            return Err(ChannelsError::CloseTimeoutActive);
        }
        let refunded_stroops = refund(&env, &cfg, &mut channel)?;

        ChannelTimeoutRefunded {
            channel_id,
            buyer: channel.buyer.clone(),
            seller: channel.seller.clone(),
            refunded_stroops,
        }
        .publish(&env);
        Ok(channel)
    }

    /// Simulate whether `close_channel` would accept this voucher right now.
    //
    // Returns `false` for an unknown or closed channel and for an out-of-bounds voucher. Aborts
    // when the signature itself is invalid, because the host cannot report that as a value.
    pub fn verify_spending_readonly(
        env: Env,
        spending: SpendingAuth,
        buyer_sig: BytesN<64>,
    ) -> Result<bool, ChannelsError> {
        let Ok(channel) = load_open_channel(&env, &spending.channel_id) else {
            return Ok(false);
        };
        if channel.check_spending(&spending).is_err() {
            return Ok(false);
        }
        channel.verify_spending_sig(&env, &spending, &buyer_sig)?;
        Ok(true)
    }

    pub fn get_config(env: Env) -> Result<ChannelsConfig, ChannelsError> {
        load_config(&env)
    }

    pub fn get_channel(env: Env, channel_id: BytesN<32>) -> Result<ChannelRecord, ChannelsError> {
        load_channel(&env, &channel_id)
    }
}

#[cfg(test)]
mod test;
