#![no_std]
#![cfg_attr(target_family = "wasm", forbid(unsafe_code))]
#![cfg_attr(not(target_family = "wasm"), deny(unsafe_code))]

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, token,
    xdr::{ScErrorType, ToXdr},
    Address, Bytes, BytesN, Env,
};

/// Extend persistent storage when remaining TTL falls below ~5.8 days (at ~5s/ledger).
const PERSISTENT_TTL_THRESHOLD: u32 = 100_000;
/// Target persistent TTL (~30 days at ~5s/ledger, clamped to network `max_ttl`).
const PERSISTENT_TTL_EXTEND_TO: u32 = 518_400;

/// Fixed 16-byte wire domain separator for Starcast MPP v2 off-chain cumulative vouchers.
///
/// The v2 preimage is 184 bytes and binds both `env.ledger().network_id()` (32 bytes =
/// `SHA-256(network_passphrase)`) and the executing channel contract's raw 32-byte contract hash,
/// preventing cross-network and cross-contract voucher replay when users reuse Ed25519 keys.
pub const VOUCHER_DOMAIN_TAG: &[u8; 16] = b"BTSR_MPP_VOUCH_2";
/// Fixed 184-byte big-endian v2 voucher preimage length.
pub const VOUCHER_PREIMAGE_LEN: usize = 184;

/// Exact 8-byte XDR prefix for `ScVal::Address(ScAddress::Contract(Hash(32B)))`:
/// `SCV_ADDRESS (18)` || `SC_ADDRESS_TYPE_CONTRACT (1)`.
const SCVAL_CONTRACT_ADDR_XDR_PREFIX: [u8; 8] = [0, 0, 0, 18, 0, 0, 0, 1];
/// Exact XDR byte length of `ScVal::Address(ScAddress::Contract(Hash(32B)))`.
const SCVAL_CONTRACT_ADDR_XDR_LEN: usize = 40;

/// Mirror of `opml_judge::ModelConfig` for zero-bloat cross-contract invocation.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ModelConfig {
    pub model_slot: u32,
    pub model_id: Bytes,
    pub num_layers: u32,
    pub d_model: u32,
    pub quant_scheme: u32,
    pub model_weights_root: BytesN<32>,
    pub min_stake: i128,
}

/// Mirror of `opml_judge::JobStatus` for zero-bloat cross-contract invocation.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum JobStatus {
    Pending = 0,
    Disputed = 1,
    Finalized = 2,
    Slashed = 3,
}

/// Mirror of `opml_judge::InferenceJob` for zero-bloat cross-contract invocation.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InferenceJob {
    pub id: u64,
    pub model_slot: u32,
    pub worker: Address,
    pub prompt_hash: BytesN<32>,
    pub response_hash: BytesN<32>,
    pub trace_root: BytesN<32>,
    pub stake: i128,
    pub status: JobStatus,
    pub created_ledger: u32,
}

/// Mirror of `opml_judge::DisputeState` for zero-bloat cross-contract invocation.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeState {
    pub job_id: u64,
    pub challenger: Address,
    pub lo: u32,
    pub hi: u32,
    pub round: u32,
    pub awaiting_challenger: bool,
    pub pending_mid_idx: u32,
    pub pending_mid_hash: BytesN<32>,
    pub resolved: bool,
    pub turn_deadline_ledger: u32,
    pub challenger_bond: i128,
}

/// Mirror of `opml_judge::JudgeConfig` for zero-bloat cross-contract invocation.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JudgeConfig {
    pub admin: Address,
    pub stake_token: Address,
    pub challenge_window_ledgers: u32,
    pub round_timeout_ledgers: u32,
    pub challenger_bond: i128,
}

#[contractclient(name = "OpmlJudgeClient")]
pub trait OpmlJudgeInterface {
    fn get_config(env: Env) -> JudgeConfig;
    fn get_model(env: Env, model_slot: u32) -> ModelConfig;
    fn get_job(env: Env, job_id: u64) -> InferenceJob;
    fn get_dispute(env: Env, job_id: u64) -> DisputeState;
    fn is_trace_slashed(env: Env, model_slot: u32, trace_root: BytesN<32>) -> bool;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum ChannelError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    InvalidDeposit = 3,
    InvalidPrice = 4,
    InvalidWindow = 5,
    InvalidModelSlot = 6,
    ChannelNotFound = 7,
    InvalidChannelStatus = 8,
    InvalidVoucherSeq = 9,
    InvalidClaimAmount = 10,
    AmountExceedsDeposit = 11,
    AmountExceedsTokenLimit = 12,
    ArithmeticOverflow = 13,
    JobNotFound = 14,
    JobWorkerMismatch = 15,
    JobModelMismatch = 16,
    JobTraceMismatch = 17,
    JobResponseMismatch = 18,
    JobAlreadySlashed = 19,
    ChallengeWindowActive = 20,
    DisputeInProgress = 21,
    ChannelNotExpired = 22,
    SelfChannelNotAllowed = 23,
    ZeroCommitmentNotAllowed = 24,
    JobAlreadyFinalized = 25,
    JobAlreadyUsed = 26,
    ChannelExpired = 27,
    TraceAlreadySlashed = 28,
    InvalidChannelTier = 29,
    InvalidContractAddress = 30,
    JobWindowTooShort = 31,
    /// `claim_unpaid_payout`: this channel owes the payee nothing.
    NoUnpaidPayout = 32,
    /// A settlement transfer failed for a reason other than the token refusing the payee.
    TokenTransferFailed = 33,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum ChannelTier {
    /// Tier A: OPML-verified inference settled via `initiate_close` + `opml-judge`.
    OpmlVerified = 0,
    /// Tier B: Unverified relay (e.g. Bedrock / external LLM relay) settled via `initiate_relay_close`.
    UnverifiedRelay = 1,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum ChannelStatus {
    /// Active; client streaming tokens and signing off-chain cumulative vouchers.
    Open = 0,
    /// Provider initiated unilateral close with final voucher and bound `opml_job_id`.
    ClosingPending = 1,
    /// Challenge window elapsed or cooperative close succeeded; provider paid, unspent refunded.
    SettledHonest = 2,
    /// `opml-judge` proved bait-and-switch fraud; 0 paid to provider, 100% deposit refunded to client.
    VoidedFraudRefund = 3,
    /// Provider never settled before `expiry_ledger`; 100% deposit refunded to client.
    ExpiredRefunded = 4,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelFactoryConfig {
    pub admin: Address,
    pub opml_judge: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamChannel {
    pub channel_id: u64,
    pub client: Address,
    pub client_ed25519_pk: BytesN<32>,
    pub provider: Address,
    pub token: Address,
    pub model_slot: u32,
    pub tier: ChannelTier,
    pub deposit: i128,
    pub price_per_token: i128,
    pub challenge_window_ledgers: u32,
    pub expiry_ledger: u32,
    /// Ledger close timestamp in milliseconds (`env.ledger().timestamp() * 1000` under SDK 30.0.0).
    pub opened_at_ms: u64,
    pub status: ChannelStatus,
    pub claimed_tokens: u64,
    pub claimed_amount: i128,
    pub voucher_seq: u64,
    pub opml_job_id: u64,
    pub close_initiated_ledger: u32,
    /// Ledger close timestamp in milliseconds (`env.ledger().timestamp() * 1000` under SDK 30.0.0).
    pub closed_at_ms: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelOpened {
    pub channel_id: u64,
    pub client: Address,
    pub provider: Address,
    pub token: Address,
    pub model_slot: u32,
    pub tier: ChannelTier,
    pub deposit: i128,
    pub price_per_token: i128,
    pub challenge_window_ledgers: u32,
    pub expiry_ledger: u32,
    pub opened_at_ms: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelToppedUp {
    pub channel_id: u64,
    pub client: Address,
    pub extra_deposit: i128,
    pub new_deposit: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelCloseInitiated {
    pub channel_id: u64,
    pub provider: Address,
    pub opml_job_id: u64,
    pub voucher_seq: u64,
    pub claimed_tokens: u64,
    pub claimed_amount: i128,
    pub trace_root: BytesN<32>,
    pub response_hash: BytesN<32>,
    pub close_initiated_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelSettledHonest {
    pub channel_id: u64,
    pub client: Address,
    pub provider: Address,
    pub opml_job_id: u64,
    pub claimed_tokens: u64,
    pub provider_payout: i128,
    pub client_refund: i128,
    pub cooperative: bool,
    pub closed_at_ms: u64,
}

/// The token refused to pay `payee` its share of a settled channel, so the contract still holds it.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UnpaidPayoutRecorded {
    pub channel_id: u64,
    pub payee: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UnpaidPayoutClaimed {
    pub channel_id: u64,
    pub payee: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelFraudRefunded {
    pub channel_id: u64,
    pub client: Address,
    pub provider: Address,
    pub opml_job_id: u64,
    pub refunded_deposit: i128,
    pub closed_at_ms: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelExpiredRefunded {
    pub channel_id: u64,
    pub client: Address,
    pub provider: Address,
    pub refunded_deposit: i128,
    pub closed_at_ms: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    ChannelCount,
    Channel(u64),
    UsedJob(u64),
    /// `(channel_id, payee)` -> `i128` share of a settled channel that the token refused to pay.
    UnpaidPayout(u64, Address),
}

/// Extract the raw 32-byte contract hash from a Soroban contract `Address` via its XDR encoding,
/// strictly asserting the exact 40-byte `ScVal::Address(ScAddress::Contract(Hash(32B)))` layout.
pub fn extract_contract_id_32(
    env: &Env,
    contract_addr: &Address,
) -> Result<[u8; 32], ChannelError> {
    let xdr = contract_addr.to_xdr(env);
    if xdr.len() as usize != SCVAL_CONTRACT_ADDR_XDR_LEN {
        return Err(ChannelError::InvalidContractAddress);
    }
    let mut raw = [0u8; SCVAL_CONTRACT_ADDR_XDR_LEN];
    xdr.copy_into_slice(&mut raw);
    if raw[0..8] != SCVAL_CONTRACT_ADDR_XDR_PREFIX {
        return Err(ChannelError::InvalidContractAddress);
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&raw[8..40]);
    Ok(out)
}

/// Build the exact 184-byte big-endian off-chain MPP v2 voucher preimage with explicit
/// `network_id` and `channel_contract_id_32` domain bindings:
/// - `[0..16]`:    `b"BTSR_MPP_VOUCH_2"` (16B ASCII)
/// - `[16..48]`:   `network_id` (32B = `SHA-256(network_passphrase)`)
/// - `[48..80]`:   `channel_contract_id_32` (32B raw contract hash)
/// - `[80..88]`:   `channel_id` (`u64` BE)
/// - `[88..96]`:   `voucher_seq` (`u64` BE)
/// - `[96..104]`:  `cumulative_tokens` (`u64` BE)
/// - `[104..120]`: `cumulative_amount` (`i128` BE)
/// - `[120..152]`: `trace_root` (`BytesN<32>`)
/// - `[152..184]`: `response_hash` (`BytesN<32>`)
#[allow(clippy::too_many_arguments)]
pub fn build_voucher_preimage_with_domain(
    env: &Env,
    network_id: &[u8; 32],
    channel_contract_id_32: &[u8; 32],
    channel_id: u64,
    voucher_seq: u64,
    cumulative_tokens: u64,
    cumulative_amount: i128,
    trace_root: &BytesN<32>,
    response_hash: &BytesN<32>,
) -> Bytes {
    let mut buf = [0u8; VOUCHER_PREIMAGE_LEN];
    buf[0..16].copy_from_slice(VOUCHER_DOMAIN_TAG);
    buf[16..48].copy_from_slice(network_id);
    buf[48..80].copy_from_slice(channel_contract_id_32);
    buf[80..88].copy_from_slice(&channel_id.to_be_bytes());
    buf[88..96].copy_from_slice(&voucher_seq.to_be_bytes());
    buf[96..104].copy_from_slice(&cumulative_tokens.to_be_bytes());
    buf[104..120].copy_from_slice(&cumulative_amount.to_be_bytes());
    buf[120..152].copy_from_slice(&trace_root.to_array());
    buf[152..184].copy_from_slice(&response_hash.to_array());
    Bytes::from_slice(env, &buf)
}

/// Build the exact 184-byte big-endian off-chain MPP v2 voucher preimage bound to the current
/// ledger's `network_id` and executing contract's 32-byte contract hash.
pub fn build_voucher_preimage(
    env: &Env,
    channel_id: u64,
    voucher_seq: u64,
    cumulative_tokens: u64,
    cumulative_amount: i128,
    trace_root: &BytesN<32>,
    response_hash: &BytesN<32>,
) -> Result<Bytes, ChannelError> {
    let network_id = env.ledger().network_id().to_array();
    let contract_id_32 = extract_contract_id_32(env, &env.current_contract_address())?;
    Ok(build_voucher_preimage_with_domain(
        env,
        &network_id,
        &contract_id_32,
        channel_id,
        voucher_seq,
        cumulative_tokens,
        cumulative_amount,
        trace_root,
        response_hash,
    ))
}

fn ttl_bounds_with_min(env: &Env, min_ttl: u32) -> (u32, u32) {
    let max_ttl = env.storage().max_ttl();
    let desired = if min_ttl > PERSISTENT_TTL_EXTEND_TO {
        min_ttl
    } else {
        PERSISTENT_TTL_EXTEND_TO
    };
    let extend_to = if desired < max_ttl { desired } else { max_ttl };
    let threshold = if PERSISTENT_TTL_THRESHOLD < extend_to {
        PERSISTENT_TTL_THRESHOLD
    } else {
        extend_to / 2
    };
    (threshold, extend_to)
}

fn ttl_bounds(env: &Env) -> (u32, u32) {
    ttl_bounds_with_min(env, PERSISTENT_TTL_EXTEND_TO)
}

fn bump_instance(env: &Env) {
    let (threshold, extend_to) = ttl_bounds(env);
    env.storage().instance().extend_ttl(threshold, extend_to);
}

fn bump_persistent(env: &Env, key: &DataKey) {
    let (threshold, extend_to) = ttl_bounds(env);
    env.storage()
        .persistent()
        .extend_ttl(key, threshold, extend_to);
}

fn bump_persistent_min(env: &Env, key: &DataKey, min_ttl: u32) {
    let (threshold, extend_to) = ttl_bounds_with_min(env, min_ttl);
    env.storage()
        .persistent()
        .extend_ttl(key, threshold, extend_to);
}

fn receive_exact_tokens(
    env: &Env,
    token_addr: &Address,
    from: &Address,
    amount: i128,
) -> Result<(), ChannelError> {
    let contract_addr = env.current_contract_address();
    let token_client = token::TokenClient::new(env, token_addr);
    let bal_before = token_client.balance(&contract_addr);
    token_client.transfer(from, &contract_addr, &amount);
    let bal_after = token_client.balance(&contract_addr);
    let received = bal_after
        .checked_sub(bal_before)
        .ok_or(ChannelError::ArithmeticOverflow)?;
    if received != amount {
        return Err(ChannelError::InvalidDeposit);
    }
    Ok(())
}

/// Convert the current Soroban ledger timestamp to milliseconds.
///
/// `soroban-sdk 30.0.0` exposes second-resolution `env.ledger().timestamp()`;
/// multiplying by `1_000` with checked arithmetic stores exact millisecond units
/// without fabricating sub-second precision.
fn ledger_timestamp_ms(env: &Env) -> Result<u64, ChannelError> {
    env.ledger()
        .timestamp()
        .checked_mul(1_000)
        .ok_or(ChannelError::ArithmeticOverflow)
}

/// Ledgers after `submit_inference` before `opml-judge` lets a job be finalized.
fn judge_challenge_window(judge: &OpmlJudgeClient) -> Result<u32, ChannelError> {
    let cfg = judge
        .try_get_config()
        .map_err(|_| ChannelError::NotInitialized)?
        .map_err(|_| ChannelError::NotInitialized)?;
    Ok(cfg.challenge_window_ledgers)
}

fn load_config(env: &Env) -> Result<ChannelFactoryConfig, ChannelError> {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(ChannelError::NotInitialized)
}

fn load_channel(env: &Env, channel_id: u64) -> Result<StreamChannel, ChannelError> {
    env.storage()
        .persistent()
        .get(&DataKey::Channel(channel_id))
        .ok_or(ChannelError::ChannelNotFound)
}

fn validate_voucher_bounds(
    channel: &StreamChannel,
    voucher_seq: u64,
    cumulative_tokens: u64,
    cumulative_amount: i128,
    allow_same_seq: bool,
) -> Result<(), ChannelError> {
    let seq_invalid = if allow_same_seq {
        voucher_seq == 0 || voucher_seq < channel.voucher_seq
    } else {
        voucher_seq == 0 || voucher_seq <= channel.voucher_seq
    };
    if seq_invalid {
        return Err(ChannelError::InvalidVoucherSeq);
    }
    if cumulative_amount < 0 {
        return Err(ChannelError::InvalidClaimAmount);
    }
    if cumulative_amount > channel.deposit {
        return Err(ChannelError::AmountExceedsDeposit);
    }
    let max_for_tokens = (cumulative_tokens as i128)
        .checked_mul(channel.price_per_token)
        .ok_or(ChannelError::ArithmeticOverflow)?;
    if cumulative_amount > max_for_tokens {
        return Err(ChannelError::AmountExceedsTokenLimit);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn open_channel_record(
    env: &Env,
    client: Address,
    client_ed25519_pk: BytesN<32>,
    provider: Address,
    token: Address,
    model_slot: u32,
    tier: ChannelTier,
    deposit: i128,
    price_per_token: i128,
    challenge_window_ledgers: u32,
    ttl_ledgers: u32,
) -> Result<u64, ChannelError> {
    let expiry_ledger = env
        .ledger()
        .sequence()
        .checked_add(ttl_ledgers)
        .ok_or(ChannelError::ArithmeticOverflow)?;
    let opened_at_ms = ledger_timestamp_ms(env)?;

    let channel_id: u64 = env
        .storage()
        .instance()
        .get(&DataKey::ChannelCount)
        .unwrap_or(0u64)
        .checked_add(1)
        .ok_or(ChannelError::ArithmeticOverflow)?;

    // Lock buyer deposit inside this contract via SAC and verify exact received balance delta.
    receive_exact_tokens(env, &token, &client, deposit)?;

    let channel = StreamChannel {
        channel_id,
        client: client.clone(),
        client_ed25519_pk,
        provider: provider.clone(),
        token: token.clone(),
        model_slot,
        tier,
        deposit,
        price_per_token,
        challenge_window_ledgers,
        expiry_ledger,
        opened_at_ms,
        status: ChannelStatus::Open,
        claimed_tokens: 0,
        claimed_amount: 0,
        voucher_seq: 0,
        opml_job_id: 0,
        close_initiated_ledger: 0,
        closed_at_ms: 0,
    };

    let key = DataKey::Channel(channel_id);
    env.storage()
        .instance()
        .set(&DataKey::ChannelCount, &channel_id);
    env.storage().persistent().set(&key, &channel);
    bump_instance(env);
    bump_persistent_min(env, &key, ttl_ledgers);

    ChannelOpened {
        channel_id,
        client,
        provider,
        token,
        model_slot,
        tier,
        deposit,
        price_per_token,
        challenge_window_ledgers,
        expiry_ledger,
        opened_at_ms,
    }
    .publish(env);

    Ok(channel_id)
}

/// Pay one side of a settled channel, or record the amount for `claim_unpaid_payout` if the token
/// refuses that payee (e.g. a missing, deauthorized or full trustline), so that neither side can
/// block the other's money.
///
/// Only an explicit contract error from the token counts as a refusal. A caller can provoke
/// host-level failures, such as an exhausted call stack, so those must revert the settlement.
fn pay_or_record_unpaid(
    env: &Env,
    channel: &StreamChannel,
    payee: &Address,
    amount: i128,
) -> Result<(), ChannelError> {
    if amount <= 0 {
        return Ok(());
    }
    match token::TokenClient::new(env, &channel.token).try_transfer(
        &env.current_contract_address(),
        payee,
        &amount,
    ) {
        Ok(Ok(())) => Ok(()),
        Err(Ok(e)) if e.is_type(ScErrorType::Contract) => {
            let key = DataKey::UnpaidPayout(channel.channel_id, payee.clone());
            env.storage().persistent().set(&key, &amount);
            bump_persistent(env, &key);
            UnpaidPayoutRecorded {
                channel_id: channel.channel_id,
                payee: payee.clone(),
                amount,
            }
            .publish(env);
            Ok(())
        }
        _ => Err(ChannelError::TokenTransferFailed),
    }
}

fn settle_channel_honest_internal(
    env: &Env,
    key: &DataKey,
    channel: &mut StreamChannel,
    cooperative: bool,
) -> Result<(), ChannelError> {
    let provider_payout = channel.claimed_amount;
    let client_refund = channel
        .deposit
        .checked_sub(provider_payout)
        .ok_or(ChannelError::ArithmeticOverflow)?;
    let closed_at_ms = ledger_timestamp_ms(env)?;

    // Effects before external token interactions.
    channel.status = ChannelStatus::SettledHonest;
    channel.closed_at_ms = closed_at_ms;
    env.storage().persistent().set(key, channel);
    bump_instance(env);
    bump_persistent(env, key);

    pay_or_record_unpaid(env, channel, &channel.provider, provider_payout)?;
    pay_or_record_unpaid(env, channel, &channel.client, client_refund)?;

    ChannelSettledHonest {
        channel_id: channel.channel_id,
        client: channel.client.clone(),
        provider: channel.provider.clone(),
        opml_job_id: channel.opml_job_id,
        claimed_tokens: channel.claimed_tokens,
        provider_payout,
        client_refund,
        cooperative,
        closed_at_ms,
    }
    .publish(env);

    Ok(())
}

#[contract]
pub struct MppStreamChannel;

#[contractimpl]
impl MppStreamChannel {
    /// Atomically initialize the MPP streaming channel factory at deployment time
    /// (eliminates post-deploy `init()` front-running) with an `admin` and `opml-judge` address.
    pub fn __constructor(env: Env, admin: Address, opml_judge: Address) {
        let cfg = ChannelFactoryConfig { admin, opml_judge };
        env.storage().instance().set(&DataKey::Config, &cfg);
        env.storage().instance().set(&DataKey::ChannelCount, &0u64);
        bump_instance(&env);
    }

    /// Open a Tier A (`OpmlVerified`) pay-per-token MPP payment channel backed by a Stellar Asset
    /// Contract deposit and bound to a registered `opml-judge` model slot.
    #[allow(clippy::too_many_arguments)]
    pub fn open_channel(
        env: Env,
        client: Address,
        client_ed25519_pk: BytesN<32>,
        provider: Address,
        token: Address,
        model_slot: u32,
        deposit: i128,
        price_per_token: i128,
        challenge_window_ledgers: u32,
        ttl_ledgers: u32,
    ) -> Result<u64, ChannelError> {
        let cfg = load_config(&env)?;
        client.require_auth();

        if client == provider {
            return Err(ChannelError::SelfChannelNotAllowed);
        }
        if deposit <= 0 {
            return Err(ChannelError::InvalidDeposit);
        }
        if price_per_token <= 0 {
            return Err(ChannelError::InvalidPrice);
        }
        if challenge_window_ledgers == 0 || ttl_ledgers == 0 {
            return Err(ChannelError::InvalidWindow);
        }

        // Confirm the requested model slot is anchored in `opml-judge`.
        let judge = OpmlJudgeClient::new(&env, &cfg.opml_judge);
        judge
            .try_get_model(&model_slot)
            .map_err(|_| ChannelError::InvalidModelSlot)?
            .map_err(|_| ChannelError::InvalidModelSlot)?;

        // `initiate_close` needs the judge's window to outlast this one. Leave the provider at least
        // half of it to submit a job and close, or a client could pick a window that makes closing
        // impossible and reclaim the whole deposit at expiry.
        if challenge_window_ledgers > judge_challenge_window(&judge)? / 2 {
            return Err(ChannelError::InvalidWindow);
        }

        open_channel_record(
            &env,
            client,
            client_ed25519_pk,
            provider,
            token,
            model_slot,
            ChannelTier::OpmlVerified,
            deposit,
            price_per_token,
            challenge_window_ledgers,
            ttl_ledgers,
        )
    }

    /// Open a Tier B (`UnverifiedRelay`) pay-per-token MPP payment channel backed by a Stellar
    /// Asset Contract deposit for external LLM relays (e.g., AWS Bedrock) without requiring an
    /// `opml-judge` anchored model slot.
    #[allow(clippy::too_many_arguments)]
    pub fn open_relay_channel(
        env: Env,
        client: Address,
        client_ed25519_pk: BytesN<32>,
        provider: Address,
        token: Address,
        deposit: i128,
        price_per_token: i128,
        model_slot: u32,
        challenge_window_ledgers: u32,
        ttl_ledgers: u32,
    ) -> Result<u64, ChannelError> {
        let _cfg = load_config(&env)?;
        client.require_auth();

        if client == provider {
            return Err(ChannelError::SelfChannelNotAllowed);
        }
        if deposit <= 0 {
            return Err(ChannelError::InvalidDeposit);
        }
        if price_per_token <= 0 {
            return Err(ChannelError::InvalidPrice);
        }
        if challenge_window_ledgers == 0 || ttl_ledgers == 0 {
            return Err(ChannelError::InvalidWindow);
        }

        open_channel_record(
            &env,
            client,
            client_ed25519_pk,
            provider,
            token,
            model_slot,
            ChannelTier::UnverifiedRelay,
            deposit,
            price_per_token,
            challenge_window_ledgers,
            ttl_ledgers,
        )
    }

    /// Add extra deposit to an open, non-expired streaming channel without closing it.
    pub fn top_up(env: Env, channel_id: u64, extra_deposit: i128) -> Result<(), ChannelError> {
        let _cfg = load_config(&env)?;
        if extra_deposit <= 0 {
            return Err(ChannelError::InvalidDeposit);
        }

        let key = DataKey::Channel(channel_id);
        let mut channel = load_channel(&env, channel_id)?;
        if channel.status != ChannelStatus::Open {
            return Err(ChannelError::InvalidChannelStatus);
        }
        if env.ledger().sequence() >= channel.expiry_ledger {
            return Err(ChannelError::ChannelExpired);
        }
        channel.client.require_auth();

        let new_deposit = channel
            .deposit
            .checked_add(extra_deposit)
            .ok_or(ChannelError::ArithmeticOverflow)?;

        receive_exact_tokens(&env, &channel.token, &channel.client, extra_deposit)?;

        channel.deposit = new_deposit;
        env.storage().persistent().set(&key, &channel);
        bump_instance(&env);
        bump_persistent(&env, &key);

        ChannelToppedUp {
            channel_id,
            client: channel.client,
            extra_deposit,
            new_deposit,
        }
        .publish(&env);

        Ok(())
    }

    /// Pure read-only voucher verifier for zero-gas simulation (`@stellar/mpp` Session Intent).
    ///
    /// Returns `Ok(false)` if the channel is not `Open` or voucher bounds fail.
    /// When bounds pass, invokes native Soroban `ed25519_verify` (which aborts on invalid
    /// signatures and returns `Ok(true)` on valid signatures).
    #[allow(clippy::too_many_arguments)]
    pub fn verify_voucher_readonly(
        env: Env,
        channel_id: u64,
        voucher_seq: u64,
        cumulative_tokens: u64,
        cumulative_amount: i128,
        trace_root: BytesN<32>,
        response_hash: BytesN<32>,
        client_sig: BytesN<64>,
    ) -> Result<bool, ChannelError> {
        let _cfg = load_config(&env)?;
        let channel = load_channel(&env, channel_id)?;
        if channel.status != ChannelStatus::Open {
            return Ok(false);
        }
        if validate_voucher_bounds(
            &channel,
            voucher_seq,
            cumulative_tokens,
            cumulative_amount,
            false,
        )
        .is_err()
        {
            return Ok(false);
        }

        let preimage = build_voucher_preimage(
            &env,
            channel_id,
            voucher_seq,
            cumulative_tokens,
            cumulative_amount,
            &trace_root,
            &response_hash,
        )?;
        env.crypto()
            .ed25519_verify(&channel.client_ed25519_pk, &preimage, &client_sig);

        Ok(true)
    }

    /// Fast-path instant settlement when both `client` and `provider` authorize the final voucher.
    /// Allowed on both `Open` and `ClosingPending` channels (for both `OpmlVerified` and
    /// `UnverifiedRelay` tiers) so buyer and provider can cooperatively settle without waiting out
    /// the unilateral challenge window. Pays exact `cumulative_amount` to `provider` and
    /// immediately refunds `deposit - cumulative_amount` to `client`. A share that the token refuses
    /// to pay is kept for `claim_unpaid_payout`.
    #[allow(clippy::too_many_arguments)]
    pub fn cooperative_close(
        env: Env,
        channel_id: u64,
        voucher_seq: u64,
        cumulative_tokens: u64,
        cumulative_amount: i128,
        trace_root: BytesN<32>,
        response_hash: BytesN<32>,
        client_sig: BytesN<64>,
    ) -> Result<StreamChannel, ChannelError> {
        let _cfg = load_config(&env)?;
        let key = DataKey::Channel(channel_id);
        let mut channel = load_channel(&env, channel_id)?;
        let allow_same_seq = match channel.status {
            ChannelStatus::Open => false,
            ChannelStatus::ClosingPending => true,
            _ => return Err(ChannelError::InvalidChannelStatus),
        };

        channel.client.require_auth();
        channel.provider.require_auth();

        validate_voucher_bounds(
            &channel,
            voucher_seq,
            cumulative_tokens,
            cumulative_amount,
            allow_same_seq,
        )?;

        let preimage = build_voucher_preimage(
            &env,
            channel_id,
            voucher_seq,
            cumulative_tokens,
            cumulative_amount,
            &trace_root,
            &response_hash,
        )?;
        env.crypto()
            .ed25519_verify(&channel.client_ed25519_pk, &preimage, &client_sig);

        channel.claimed_tokens = cumulative_tokens;
        channel.claimed_amount = cumulative_amount;
        channel.voucher_seq = voucher_seq;
        settle_channel_honest_internal(&env, &key, &mut channel, true)?;

        Ok(channel)
    }

    /// Unilateral close for Tier A (`OpmlVerified`) channels, initiated by `provider` with the
    /// client's final signed v2 Ed25519 voucher and a matching, unused, non-slashed, non-finalized
    /// `opml-judge` inference commitment (`opml_job_id`) that stays open to dispute for the whole
    /// channel challenge window (`JobWindowTooShort` otherwise; submit a fresh job and retry).
    #[allow(clippy::too_many_arguments)]
    pub fn initiate_close(
        env: Env,
        channel_id: u64,
        voucher_seq: u64,
        cumulative_tokens: u64,
        cumulative_amount: i128,
        trace_root: BytesN<32>,
        response_hash: BytesN<32>,
        client_sig: BytesN<64>,
        opml_job_id: u64,
    ) -> Result<StreamChannel, ChannelError> {
        let cfg = load_config(&env)?;
        let key = DataKey::Channel(channel_id);
        let mut channel = load_channel(&env, channel_id)?;
        if channel.tier != ChannelTier::OpmlVerified {
            return Err(ChannelError::InvalidChannelTier);
        }
        if channel.status != ChannelStatus::Open {
            return Err(ChannelError::InvalidChannelStatus);
        }
        if env.ledger().sequence() >= channel.expiry_ledger {
            return Err(ChannelError::ChannelExpired);
        }
        channel.provider.require_auth();

        // Interim mid-stream vouchers use all-zero commitments and cannot unilaterally settle.
        let zero32 = BytesN::from_array(&env, &[0u8; 32]);
        if trace_root == zero32 || response_hash == zero32 {
            return Err(ChannelError::ZeroCommitmentNotAllowed);
        }

        validate_voucher_bounds(
            &channel,
            voucher_seq,
            cumulative_tokens,
            cumulative_amount,
            false,
        )?;

        let preimage = build_voucher_preimage(
            &env,
            channel_id,
            voucher_seq,
            cumulative_tokens,
            cumulative_amount,
            &trace_root,
            &response_hash,
        )?;
        env.crypto()
            .ed25519_verify(&channel.client_ed25519_pk, &preimage, &client_sig);

        // Enforce strict 1:1 `opml_job_id -> channel_id` binding (no multi-channel job reuse).
        let used_job_key = DataKey::UsedJob(opml_job_id);
        if env.storage().persistent().has(&used_job_key) {
            return Err(ChannelError::JobAlreadyUsed);
        }

        let judge = OpmlJudgeClient::new(&env, &cfg.opml_judge);
        let job = judge
            .try_get_job(&opml_job_id)
            .map_err(|_| ChannelError::JobNotFound)?
            .map_err(|_| ChannelError::JobNotFound)?;

        if job.worker != channel.provider {
            return Err(ChannelError::JobWorkerMismatch);
        }
        if job.model_slot != channel.model_slot {
            return Err(ChannelError::JobModelMismatch);
        }
        if job.trace_root != trace_root {
            return Err(ChannelError::JobTraceMismatch);
        }
        if job.response_hash != response_hash {
            return Err(ChannelError::JobResponseMismatch);
        }
        if job.status == JobStatus::Slashed {
            return Err(ChannelError::JobAlreadySlashed);
        }
        if job.status == JobStatus::Finalized {
            return Err(ChannelError::JobAlreadyFinalized);
        }
        if let Ok(Ok(true)) = judge.try_is_trace_slashed(&channel.model_slot, &trace_root) {
            return Err(ChannelError::TraceAlreadySlashed);
        }

        let close_initiated_ledger = env.ledger().sequence();
        let settle_unlock_ledger = close_initiated_ledger
            .checked_add(channel.challenge_window_ledgers)
            .ok_or(ChannelError::ArithmeticOverflow)?;

        // The judge counts its window from job submission and takes no disputes once the job is
        // finalized. Without this, a provider could submit early, close late and finalize at once,
        // ending disputes while the client's window has barely started.
        let finalize_unlock_ledger = job
            .created_ledger
            .checked_add(judge_challenge_window(&judge)?)
            .ok_or(ChannelError::ArithmeticOverflow)?;
        if finalize_unlock_ledger < settle_unlock_ledger {
            return Err(ChannelError::JobWindowTooShort);
        }

        channel.status = ChannelStatus::ClosingPending;
        channel.claimed_tokens = cumulative_tokens;
        channel.claimed_amount = cumulative_amount;
        channel.voucher_seq = voucher_seq;
        channel.opml_job_id = opml_job_id;
        channel.close_initiated_ledger = close_initiated_ledger;

        env.storage().persistent().set(&used_job_key, &channel_id);
        env.storage().persistent().set(&key, &channel);
        bump_instance(&env);
        bump_persistent(&env, &used_job_key);
        bump_persistent(&env, &key);

        ChannelCloseInitiated {
            channel_id,
            provider: channel.provider.clone(),
            opml_job_id,
            voucher_seq,
            claimed_tokens: cumulative_tokens,
            claimed_amount: cumulative_amount,
            trace_root,
            response_hash,
            close_initiated_ledger,
        }
        .publish(&env);

        Ok(channel)
    }

    /// Unilateral close for Tier B (`UnverifiedRelay`) channels, initiated by `provider` with the
    /// client's final signed v2 Ed25519 voucher and a non-zero `response_hash` (no `opml-judge`
    /// job required). Strictly rejects `OpmlVerified` channels with `InvalidChannelTier`.
    #[allow(clippy::too_many_arguments)]
    pub fn initiate_relay_close(
        env: Env,
        channel_id: u64,
        voucher_seq: u64,
        cumulative_tokens: u64,
        cumulative_amount: i128,
        trace_root: BytesN<32>,
        response_hash: BytesN<32>,
        client_ed25519_sig: BytesN<64>,
    ) -> Result<StreamChannel, ChannelError> {
        let _cfg = load_config(&env)?;
        let key = DataKey::Channel(channel_id);
        let mut channel = load_channel(&env, channel_id)?;
        if channel.tier != ChannelTier::UnverifiedRelay {
            return Err(ChannelError::InvalidChannelTier);
        }
        if channel.status != ChannelStatus::Open {
            return Err(ChannelError::InvalidChannelStatus);
        }
        if env.ledger().sequence() >= channel.expiry_ledger {
            return Err(ChannelError::ChannelExpired);
        }
        channel.provider.require_auth();

        let zero32 = BytesN::from_array(&env, &[0u8; 32]);
        if response_hash == zero32 {
            return Err(ChannelError::ZeroCommitmentNotAllowed);
        }

        validate_voucher_bounds(
            &channel,
            voucher_seq,
            cumulative_tokens,
            cumulative_amount,
            false,
        )?;

        let preimage = build_voucher_preimage(
            &env,
            channel_id,
            voucher_seq,
            cumulative_tokens,
            cumulative_amount,
            &trace_root,
            &response_hash,
        )?;
        env.crypto()
            .ed25519_verify(&channel.client_ed25519_pk, &preimage, &client_ed25519_sig);

        let close_initiated_ledger = env.ledger().sequence();
        // Ensure unlock ledger calculation cannot overflow during `settle_channel`.
        close_initiated_ledger
            .checked_add(channel.challenge_window_ledgers)
            .ok_or(ChannelError::ArithmeticOverflow)?;

        channel.status = ChannelStatus::ClosingPending;
        channel.claimed_tokens = cumulative_tokens;
        channel.claimed_amount = cumulative_amount;
        channel.voucher_seq = voucher_seq;
        channel.opml_job_id = 0;
        channel.close_initiated_ledger = close_initiated_ledger;

        env.storage().persistent().set(&key, &channel);
        bump_instance(&env);
        bump_persistent(&env, &key);

        ChannelCloseInitiated {
            channel_id,
            provider: channel.provider.clone(),
            opml_job_id: 0,
            voucher_seq,
            claimed_tokens: cumulative_tokens,
            claimed_amount: cumulative_amount,
            trace_root,
            response_hash,
            close_initiated_ledger,
        }
        .publish(&env);

        Ok(channel)
    }

    /// Permissionless settlement of a `ClosingPending` channel:
    ///
    /// - **Tier B (`UnverifiedRelay`)**: enforces `sequence >= close_initiated_ledger +
    ///   challenge_window_ledgers` and settles directly to `SettledHonest` without invoking
    ///   `opml-judge`.
    /// - **Tier A (`OpmlVerified`)**: reads `opml_judge::get_job(channel.opml_job_id)` and
    ///   `is_trace_slashed`:
    ///   - `JobStatus::Slashed` (or `is_trace_slashed == true`) => `VoidedFraudRefund` (`0` to
    ///     provider, `100%` of deposit refunded to client).
    ///   - `JobStatus::Disputed` => `Err(ChannelError::DisputeInProgress)`.
    ///   - `JobStatus::Pending` or `JobStatus::Finalized` => ALWAYS enforces
    ///     `sequence >= close_initiated_ledger + challenge_window_ledgers` (never skips the
    ///     channel's challenge window on `Finalized`) before transitioning to `SettledHonest`.
    ///
    /// `SettledHonest` pays each side on its own: a share that the token refuses to pay is kept for
    /// `claim_unpaid_payout` and does not hold up the other side.
    pub fn settle_channel(env: Env, channel_id: u64) -> Result<StreamChannel, ChannelError> {
        let cfg = load_config(&env)?;
        let key = DataKey::Channel(channel_id);
        let mut channel = load_channel(&env, channel_id)?;
        if channel.status != ChannelStatus::ClosingPending {
            return Err(ChannelError::InvalidChannelStatus);
        }

        if channel.tier == ChannelTier::UnverifiedRelay {
            let unlock_ledger = channel
                .close_initiated_ledger
                .checked_add(channel.challenge_window_ledgers)
                .ok_or(ChannelError::ArithmeticOverflow)?;
            if env.ledger().sequence() < unlock_ledger {
                return Err(ChannelError::ChallengeWindowActive);
            }
            settle_channel_honest_internal(&env, &key, &mut channel, false)?;
            return Ok(channel);
        }

        let judge = OpmlJudgeClient::new(&env, &cfg.opml_judge);
        let job = judge
            .try_get_job(&channel.opml_job_id)
            .map_err(|_| ChannelError::JobNotFound)?
            .map_err(|_| ChannelError::JobNotFound)?;

        let trace_slashed = matches!(
            judge.try_is_trace_slashed(&channel.model_slot, &job.trace_root),
            Ok(Ok(true))
        );

        if job.status == JobStatus::Slashed || trace_slashed {
            let closed_at_ms = ledger_timestamp_ms(&env)?;
            let refunded_deposit = channel.deposit;

            channel.status = ChannelStatus::VoidedFraudRefund;
            channel.closed_at_ms = closed_at_ms;
            env.storage().persistent().set(&key, &channel);
            bump_instance(&env);
            bump_persistent(&env, &key);

            if refunded_deposit > 0 {
                let contract_addr = env.current_contract_address();
                let token_client = token::TokenClient::new(&env, &channel.token);
                token_client.transfer(&contract_addr, &channel.client, &refunded_deposit);
            }

            ChannelFraudRefunded {
                channel_id,
                client: channel.client.clone(),
                provider: channel.provider.clone(),
                opml_job_id: channel.opml_job_id,
                refunded_deposit,
                closed_at_ms,
            }
            .publish(&env);

            return Ok(channel);
        }

        match job.status {
            JobStatus::Disputed => return Err(ChannelError::DisputeInProgress),
            JobStatus::Slashed => unreachable!(),
            JobStatus::Pending | JobStatus::Finalized => {
                // ALWAYS enforce the channel's own challenge window (never skip on JobStatus::Finalized).
                // A failed dispute moves `created_ledger` forward, so the provider is only paid after
                // a full window in which the client could have disputed.
                let unlock_ledger = channel
                    .close_initiated_ledger
                    .max(job.created_ledger)
                    .checked_add(channel.challenge_window_ledgers)
                    .ok_or(ChannelError::ArithmeticOverflow)?;
                if env.ledger().sequence() < unlock_ledger {
                    return Err(ChannelError::ChallengeWindowActive);
                }
                settle_channel_honest_internal(&env, &key, &mut channel, false)?;
            }
        }

        Ok(channel)
    }

    /// Permissionless buyer recovery when:
    /// - a channel (either tier) remains `Open` at or past `expiry_ledger` (`ExpiredRefunded`), OR
    /// - a Tier A (`OpmlVerified`) `ClosingPending` channel is stuck past both `expiry_ledger` and
    ///   `close_initiated_ledger + challenge_window_ledgers` because its `opml-judge` job/dispute
    ///   is missing, slashed, or the worker missed its bisection turn deadline (`VoidedFraudRefund`
    ///   or `ExpiredRefunded`).
    ///
    /// Honest settleable `ClosingPending` channels (including all Tier B `UnverifiedRelay`
    /// `ClosingPending` channels) must use permissionless `settle_channel` so earned provider
    /// payouts cannot be hijacked via `emergency_refund`.
    pub fn emergency_refund(env: Env, channel_id: u64) -> Result<StreamChannel, ChannelError> {
        let cfg = load_config(&env)?;
        let key = DataKey::Channel(channel_id);
        let mut channel = load_channel(&env, channel_id)?;
        let now = env.ledger().sequence();

        let (target_status, emit_fraud) = match channel.status {
            ChannelStatus::Open => {
                if now < channel.expiry_ledger {
                    return Err(ChannelError::ChannelNotExpired);
                }
                (ChannelStatus::ExpiredRefunded, false)
            }
            ChannelStatus::ClosingPending => {
                let unlock_ledger = channel
                    .close_initiated_ledger
                    .checked_add(channel.challenge_window_ledgers)
                    .ok_or(ChannelError::ArithmeticOverflow)?;
                if now < channel.expiry_ledger || now < unlock_ledger {
                    return Err(ChannelError::ChannelNotExpired);
                }
                if channel.tier == ChannelTier::UnverifiedRelay {
                    return Err(ChannelError::InvalidChannelStatus);
                }
                let judge = OpmlJudgeClient::new(&env, &cfg.opml_judge);
                match judge.try_get_job(&channel.opml_job_id) {
                    Err(_) | Ok(Err(_)) => (ChannelStatus::ExpiredRefunded, false),
                    Ok(Ok(job)) => match job.status {
                        JobStatus::Slashed => (ChannelStatus::VoidedFraudRefund, true),
                        JobStatus::Disputed => match judge.try_get_dispute(&channel.opml_job_id) {
                            Err(_) | Ok(Err(_)) => (ChannelStatus::ExpiredRefunded, false),
                            Ok(Ok(dispute)) => {
                                let worker_stalled = dispute.lo < dispute.hi
                                    && !dispute.awaiting_challenger
                                    && now > dispute.turn_deadline_ledger;
                                if worker_stalled {
                                    (ChannelStatus::VoidedFraudRefund, true)
                                } else {
                                    return Err(ChannelError::DisputeInProgress);
                                }
                            }
                        },
                        JobStatus::Pending | JobStatus::Finalized => {
                            if matches!(
                                judge.try_is_trace_slashed(&channel.model_slot, &job.trace_root),
                                Ok(Ok(true))
                            ) {
                                (ChannelStatus::VoidedFraudRefund, true)
                            } else {
                                return Err(ChannelError::InvalidChannelStatus);
                            }
                        }
                    },
                }
            }
            _ => return Err(ChannelError::InvalidChannelStatus),
        };

        let closed_at_ms = ledger_timestamp_ms(&env)?;
        let refunded_deposit = channel.deposit;

        channel.status = target_status;
        channel.closed_at_ms = closed_at_ms;
        env.storage().persistent().set(&key, &channel);
        bump_instance(&env);
        bump_persistent(&env, &key);

        if refunded_deposit > 0 {
            let contract_addr = env.current_contract_address();
            let token_client = token::TokenClient::new(&env, &channel.token);
            token_client.transfer(&contract_addr, &channel.client, &refunded_deposit);
        }

        if emit_fraud {
            ChannelFraudRefunded {
                channel_id,
                client: channel.client.clone(),
                provider: channel.provider.clone(),
                opml_job_id: channel.opml_job_id,
                refunded_deposit,
                closed_at_ms,
            }
            .publish(&env);
        } else {
            ChannelExpiredRefunded {
                channel_id,
                client: channel.client.clone(),
                provider: channel.provider.clone(),
                refunded_deposit,
                closed_at_ms,
            }
            .publish(&env);
        }

        Ok(channel)
    }

    /// Permissionless: pay `payee` the share of a settled channel that the token refused earlier.
    /// Reverts, keeping the amount claimable, while the token still refuses. Returns the amount.
    pub fn claim_unpaid_payout(
        env: Env,
        channel_id: u64,
        payee: Address,
    ) -> Result<i128, ChannelError> {
        let key = DataKey::UnpaidPayout(channel_id, payee.clone());
        let amount: i128 = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(ChannelError::NoUnpaidPayout)?;
        let channel = load_channel(&env, channel_id)?;

        env.storage().persistent().remove(&key);
        bump_instance(&env);
        token::TokenClient::new(&env, &channel.token).transfer(
            &env.current_contract_address(),
            &payee,
            &amount,
        );

        UnpaidPayoutClaimed {
            channel_id,
            payee,
            amount,
        }
        .publish(&env);

        Ok(amount)
    }

    /// Amount `claim_unpaid_payout` would pay `payee` for this channel (`0` when none is owed).
    pub fn get_unpaid_payout(env: Env, channel_id: u64, payee: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::UnpaidPayout(channel_id, payee))
            .unwrap_or(0)
    }

    /// Fetch a channel record by ID.
    pub fn get_channel(env: Env, channel_id: u64) -> Result<StreamChannel, ChannelError> {
        load_channel(&env, channel_id)
    }

    /// Return the total number of channels opened through this factory.
    pub fn get_channel_count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::ChannelCount)
            .unwrap_or(0u64)
    }

    /// Return the factory's configured `admin` and `opml_judge` addresses.
    pub fn get_config(env: Env) -> Result<ChannelFactoryConfig, ChannelError> {
        load_config(&env)
    }
}

#[cfg(test)]
mod test {
    extern crate alloc;
    extern crate std;

    use super::*;
    use alloc::vec::Vec as AllocVec;
    use starcast_math::{int8_linear_single_row, QUANT_INT8};
    use ed25519_dalek::{Signer, SigningKey};
    use opml_judge::poseidon2::{p2_leaf_slice_with_ctx, p2_node_with_ctx, Poseidon2Context};
    use opml_judge::{
        JobStatus as RealJobStatus, JudgeError, OpmlJudge, OpmlJudgeClient as RealOpmlJudgeClient,
    };
    use soroban_sdk::testutils::{Address as _, Events as _, IssuerFlags, Ledger as _};
    use soroban_sdk::token::{StellarAssetClient, TokenClient};
    use soroban_sdk::Vec;
    use std::collections::BTreeMap;

    const DEEPSEEK_MODEL_SLOT: u32 = 2;
    const DEEPSEEK_LAYERS: u32 = 64;
    const DEEPSEEK_D_MODEL: u32 = 5120;
    const WEIGHT_DEPTH: usize = 19; // 2^19 = 524,288 >= 64 * 5120 = 327,680
    const TRACE_DEPTH: usize = 6; // 2^6 = 64
    const OUT_ROW_DEPTH: usize = 13; // 2^13 = 8,192 >= 5120

    struct Lcg(u64);
    impl Lcg {
        fn next_u64(&mut self) -> u64 {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            self.0
        }
        fn vec_i8(&mut self, n: usize) -> AllocVec<i8> {
            let mut out = AllocVec::with_capacity(n);
            for _ in 0..n {
                let v = ((self.next_u64() >> 32) % 255) as i32 - 127;
                out.push(v as i8);
            }
            out
        }
    }

    fn empty_hashes(env: &Env, ctx: &Poseidon2Context, depth: usize) -> AllocVec<BytesN<32>> {
        let mut empties = AllocVec::with_capacity(depth + 1);
        empties.push(p2_leaf_slice_with_ctx(env, ctx, b""));
        for d in 0..depth {
            let prev = empties[d].clone();
            empties.push(p2_node_with_ctx(env, ctx, &prev, &prev));
        }
        empties
    }

    struct SparseP2Tree {
        depth: usize,
        empties: AllocVec<BytesN<32>>,
        nodes: AllocVec<BTreeMap<u32, BytesN<32>>>,
    }

    impl SparseP2Tree {
        fn new(
            env: &Env,
            ctx: &Poseidon2Context,
            depth: usize,
            entries: &[(u32, BytesN<32>)],
        ) -> Self {
            let empties = empty_hashes(env, ctx, depth);
            let mut nodes: AllocVec<BTreeMap<u32, BytesN<32>>> =
                (0..=depth).map(|_| BTreeMap::new()).collect();
            for (idx, h) in entries {
                nodes[0].insert(*idx, h.clone());
            }
            for d in 0..depth {
                let mut parents = BTreeMap::new();
                for &idx in nodes[d].keys() {
                    let p = idx >> 1;
                    if parents.contains_key(&p) {
                        continue;
                    }
                    let left = nodes[d]
                        .get(&(p << 1))
                        .cloned()
                        .unwrap_or_else(|| empties[d].clone());
                    let right = nodes[d]
                        .get(&((p << 1) | 1))
                        .cloned()
                        .unwrap_or_else(|| empties[d].clone());
                    parents.insert(p, p2_node_with_ctx(env, ctx, &left, &right));
                }
                nodes[d + 1] = parents;
            }
            Self {
                depth,
                empties,
                nodes,
            }
        }
        fn root(&self) -> BytesN<32> {
            self.nodes[self.depth]
                .get(&0)
                .cloned()
                .unwrap_or_else(|| self.empties[self.depth].clone())
        }
        fn proof(&self, env: &Env, index: u32) -> Vec<BytesN<32>> {
            let mut out = Vec::new(env);
            let mut idx = index;
            for d in 0..self.depth {
                let sib = self.nodes[d]
                    .get(&(idx ^ 1))
                    .cloned()
                    .unwrap_or_else(|| self.empties[d].clone());
                out.push_back(sib);
                idx >>= 1;
            }
            out
        }
    }

    struct DeepSeek32BFixture {
        model_weights_root: BytesN<32>,
        honest_layer_hashes: AllocVec<BytesN<32>>,
        worker_layer_hashes: AllocVec<BytesN<32>>,
        worker_trace_proofs: AllocVec<Vec<BytesN<32>>>,
        worker_trace_root: BytesN<32>,
        target_layer: u32,
        target_row: u32,
        input_max_abs_q10: i32,
        input_qx_bytes: Bytes,
        weight_row_bytes: Bytes,
        eff_scale_q31: i32,
        true_y_q10: i32,
        claimed_y_q10: i32,
        weight_proof: Vec<BytesN<32>>,
        trace_layer_proof: Vec<BytesN<32>>,
        output_row_proof: Vec<BytesN<32>>,
        output_rows_root: BytesN<32>,
    }

    fn build_deepseek32b_fixture(
        env: &Env,
        target_layer: u32,
        target_row: u32,
        tamper_delta: i32,
    ) -> DeepSeek32BFixture {
        let ctx = Poseidon2Context::new(env);
        let mut rng = Lcg(0xBEEF_57EA_32B0_2026);
        let eff_scale_q31: i32 = 142_857;
        let input_max_abs_q10: i32 = 7_168;

        let target_w = rng.vec_i8(DEEPSEEK_D_MODEL as usize);
        let target_qx = rng.vec_i8(DEEPSEEK_D_MODEL as usize);
        let true_y_q10 =
            int8_linear_single_row(&target_w, &target_qx, input_max_abs_q10, eff_scale_q31)
                .unwrap();
        let claimed_y_q10 = true_y_q10 + tamper_delta;

        let weight_leaf_of = |l: u32, r: u32, w: &[i8]| -> BytesN<32> {
            let mut p = AllocVec::with_capacity(11 + w.len());
            p.extend_from_slice(&(l as u16).to_le_bytes());
            p.extend_from_slice(&(r as u16).to_le_bytes());
            p.extend_from_slice(&(DEEPSEEK_D_MODEL as u16).to_le_bytes());
            p.push(QUANT_INT8 as u8);
            p.extend_from_slice(&eff_scale_q31.to_le_bytes());
            for &x in w {
                p.push(x as u8);
            }
            p2_leaf_slice_with_ctx(env, &ctx, &p)
        };

        let target_flat = target_layer * DEEPSEEK_D_MODEL + target_row;
        let mut w_entries = AllocVec::new();
        w_entries.push((target_flat, weight_leaf_of(target_layer, target_row, &target_w)));
        for bit in 0..WEIGHT_DEPTH {
            let peer = target_flat ^ (1u32 << bit);
            if peer < DEEPSEEK_LAYERS * DEEPSEEK_D_MODEL {
                let pw = rng.vec_i8(DEEPSEEK_D_MODEL as usize);
                w_entries.push((
                    peer,
                    weight_leaf_of(peer / DEEPSEEK_D_MODEL, peer % DEEPSEEK_D_MODEL, &pw),
                ));
            }
        }
        let w_tree = SparseP2Tree::new(env, &ctx, WEIGHT_DEPTH, &w_entries);

        let out_leaf_of = |r: u32, y: i32| -> BytesN<32> {
            let mut p = [0u8; 6];
            p[0..2].copy_from_slice(&(r as u16).to_le_bytes());
            p[2..6].copy_from_slice(&y.to_le_bytes());
            p2_leaf_slice_with_ctx(env, &ctx, &p)
        };

        let mut honest_out = AllocVec::new();
        let mut worker_out = AllocVec::new();
        honest_out.push((target_row, out_leaf_of(target_row, true_y_q10)));
        worker_out.push((target_row, out_leaf_of(target_row, claimed_y_q10)));
        for bit in 0..OUT_ROW_DEPTH {
            let peer_r = target_row ^ (1u32 << bit);
            if peer_r < DEEPSEEK_D_MODEL {
                let lf = out_leaf_of(peer_r, (peer_r as i32) * 3 - 5000);
                honest_out.push((peer_r, lf.clone()));
                worker_out.push((peer_r, lf));
            }
        }
        let honest_out_tree = SparseP2Tree::new(env, &ctx, OUT_ROW_DEPTH, &honest_out);
        let worker_out_tree = SparseP2Tree::new(env, &ctx, OUT_ROW_DEPTH, &worker_out);
        let output_rows_root = worker_out_tree.root();

        let mut in_p = AllocVec::with_capacity(6 + target_qx.len());
        in_p.extend_from_slice(&(target_layer as u16).to_le_bytes());
        in_p.extend_from_slice(&input_max_abs_q10.to_le_bytes());
        for &q in &target_qx {
            in_p.push(q as u8);
        }
        let input_hash = p2_leaf_slice_with_ctx(env, &ctx, &in_p);

        let layer_leaf_of = |l: u32, in_h: &BytesN<32>, out_r: &BytesN<32>| -> BytesN<32> {
            let mut p = [0u8; 66];
            p[0..2].copy_from_slice(&(l as u16).to_le_bytes());
            p[2..34].copy_from_slice(&in_h.to_array());
            p[34..66].copy_from_slice(&out_r.to_array());
            p2_leaf_slice_with_ctx(env, &ctx, &p)
        };

        let mut honest_layers = AllocVec::with_capacity(DEEPSEEK_LAYERS as usize);
        let mut worker_layers = AllocVec::with_capacity(DEEPSEEK_LAYERS as usize);
        let mut trace_entries = AllocVec::with_capacity(DEEPSEEK_LAYERS as usize);
        for l in 0..DEEPSEEK_LAYERS {
            let (hh, hw) = if l == target_layer {
                (
                    layer_leaf_of(l, &input_hash, &honest_out_tree.root()),
                    layer_leaf_of(l, &input_hash, &output_rows_root),
                )
            } else {
                let mut tag = [0u8; 8];
                tag[0..4].copy_from_slice(&l.to_le_bytes());
                tag[4..8].copy_from_slice(&0x5555_6666u32.to_le_bytes());
                let h = p2_leaf_slice_with_ctx(env, &ctx, &tag);
                let w = if tamper_delta != 0 && l > target_layer {
                    tag[4..8].copy_from_slice(&0xBAD0_C0DEu32.to_le_bytes());
                    p2_leaf_slice_with_ctx(env, &ctx, &tag)
                } else {
                    h.clone()
                };
                (h, w)
            };
            honest_layers.push(hh);
            trace_entries.push((l, hw.clone()));
            worker_layers.push(hw);
        }
        let trace_tree = SparseP2Tree::new(env, &ctx, TRACE_DEPTH, &trace_entries);
        let mut worker_trace_proofs = AllocVec::with_capacity(DEEPSEEK_LAYERS as usize);
        for l in 0..DEEPSEEK_LAYERS {
            worker_trace_proofs.push(trace_tree.proof(env, l));
        }

        let qx_u8: AllocVec<u8> = target_qx.iter().map(|&x| x as u8).collect();
        let w_u8: AllocVec<u8> = target_w.iter().map(|&x| x as u8).collect();

        DeepSeek32BFixture {
            model_weights_root: w_tree.root(),
            honest_layer_hashes: honest_layers,
            worker_layer_hashes: worker_layers,
            worker_trace_proofs,
            worker_trace_root: trace_tree.root(),
            target_layer,
            target_row,
            input_max_abs_q10,
            input_qx_bytes: Bytes::from_slice(env, &qx_u8),
            weight_row_bytes: Bytes::from_slice(env, &w_u8),
            eff_scale_q31,
            true_y_q10,
            claimed_y_q10,
            weight_proof: w_tree.proof(env, target_flat),
            trace_layer_proof: trace_tree.proof(env, target_layer),
            output_row_proof: worker_out_tree.proof(env, target_row),
            output_rows_root,
        }
    }

    fn keypair_from_seed(env: &Env, seed: [u8; 32]) -> (SigningKey, BytesN<32>) {
        let sk = SigningKey::from_bytes(&seed);
        let pk = BytesN::from_array(env, &sk.verifying_key().to_bytes());
        (sk, pk)
    }

    fn hex_lower(bytes: &[u8]) -> std::string::String {
        let mut s = std::string::String::with_capacity(bytes.len() * 2);
        for b in bytes {
            use std::fmt::Write;
            let _ = write!(&mut s, "{:02x}", b);
        }
        s
    }

    #[allow(clippy::too_many_arguments)]
    fn sign_voucher(
        env: &Env,
        ch_contract_id: &Address,
        sk: &SigningKey,
        channel_id: u64,
        voucher_seq: u64,
        cumulative_tokens: u64,
        cumulative_amount: i128,
        trace_root: &BytesN<32>,
        response_hash: &BytesN<32>,
    ) -> BytesN<64> {
        let network_id = env.ledger().network_id().to_array();
        let contract_id_32 = extract_contract_id_32(env, ch_contract_id)
            .expect("valid contract address for voucher signing");
        let preimage = build_voucher_preimage_with_domain(
            env,
            &network_id,
            &contract_id_32,
            channel_id,
            voucher_seq,
            cumulative_tokens,
            cumulative_amount,
            trace_root,
            response_hash,
        );
        assert_eq!(preimage.len() as usize, VOUCHER_PREIMAGE_LEN);
        let mut raw = [0u8; VOUCHER_PREIMAGE_LEN];
        preimage.copy_into_slice(&mut raw);
        let sig = sk.sign(&raw);
        BytesN::from_array(env, &sig.to_bytes())
    }

    fn setup_sac<'a>(
        env: &'a Env,
        token_admin: &Address,
    ) -> (Address, TokenClient<'a>, StellarAssetClient<'a>) {
        let sac = env.register_stellar_asset_contract_v2(token_admin.clone());
        let addr = sac.address();
        let token_client = TokenClient::new(env, &addr);
        let asset_client = StellarAssetClient::new(env, &addr);
        (addr, token_client, asset_client)
    }

    const JUDGE_CHALLENGE_WINDOW: u32 = 60;
    const JUDGE_ROUND_TIMEOUT: u32 = 50;
    const JUDGE_CHALLENGER_BOND: i128 = 10_0000000; // 10 XLM

    fn setup_env_with_judge_and_channel<'a>(
        env: &'a Env,
        weights_root: &BytesN<32>,
        min_stake: i128,
    ) -> (
        Address,
        RealOpmlJudgeClient<'a>,
        Address,
        MppStreamChannelClient<'a>,
        Address,
        Address,
        TokenClient<'a>,
        StellarAssetClient<'a>,
    ) {
        let admin = Address::generate(env);
        let token_admin = Address::generate(env);
        let (token_id, token_client, asset_client) = setup_sac(env, &token_admin);

        let judge_id = env.register(
            OpmlJudge,
            (
                admin.clone(),
                token_id.clone(),
                JUDGE_CHALLENGE_WINDOW,
                JUDGE_ROUND_TIMEOUT,
                JUDGE_CHALLENGER_BOND,
            ),
        );
        let judge = RealOpmlJudgeClient::new(env, &judge_id);
        judge.register_model(
            &DEEPSEEK_MODEL_SLOT,
            &Bytes::from_slice(env, b"deepseek-ai/DeepSeek-R1-Distill-Qwen-32B"),
            &DEEPSEEK_LAYERS,
            &DEEPSEEK_D_MODEL,
            &QUANT_INT8,
            weights_root,
            &min_stake,
        );

        let channel_id = env.register(MppStreamChannel, (admin.clone(), judge_id.clone()));
        let channel = MppStreamChannelClient::new(env, &channel_id);

        (
            judge_id,
            judge,
            channel_id,
            channel,
            admin,
            token_id,
            token_client,
            asset_client,
        )
    }

    #[test]
    fn voucher_preimage_exact_184_byte_v2_layout_and_testnet_vector() {
        let env = Env::default();
        let testnet_passphrase = Bytes::from_slice(&env, b"Test SDF Network ; September 2015");
        let testnet_network_id = env.crypto().sha256(&testnet_passphrase).to_array();
        let testnet_contract = Address::from_string(&soroban_sdk::String::from_str(
            &env,
            "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH",
        ));
        let contract_id_32 =
            extract_contract_id_32(&env, &testnet_contract).expect("extract 32B contract hash");

        // Reject non-contract account addresses (`ScAddress::Account`)
        let account_addr = Address::from_string(&soroban_sdk::String::from_str(
            &env,
            "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
        ));
        assert_eq!(
            extract_contract_id_32(&env, &account_addr),
            Err(ChannelError::InvalidContractAddress)
        );

        let trace = BytesN::from_array(&env, &[0xAAu8; 32]);
        let resp = BytesN::from_array(&env, &[0x55u8; 32]);

        let preimage = build_voucher_preimage_with_domain(
            &env,
            &testnet_network_id,
            &contract_id_32,
            7,
            42,
            128,
            25_600_000,
            &trace,
            &resp,
        );
        assert_eq!(preimage.len(), 184);
        let mut raw = [0u8; 184];
        preimage.copy_into_slice(&mut raw);

        assert_eq!(&raw[0..16], b"BTSR_MPP_VOUCH_2");
        assert_eq!(&raw[16..48], &testnet_network_id);
        assert_eq!(&raw[48..80], &contract_id_32);
        assert_eq!(&raw[80..88], &7u64.to_be_bytes());
        assert_eq!(&raw[88..96], &42u64.to_be_bytes());
        assert_eq!(&raw[96..104], &128u64.to_be_bytes());
        assert_eq!(&raw[104..120], &25_600_000i128.to_be_bytes());
        assert_eq!(&raw[120..152], &[0xAAu8; 32]);
        assert_eq!(&raw[152..184], &[0x55u8; 32]);

        // Verify ChannelTier XDR serialization (`ScVal::U32(0)` and `ScVal::U32(1)`)
        let tier_a_xdr = ChannelTier::OpmlVerified.to_xdr(&env);
        let tier_b_xdr = ChannelTier::UnverifiedRelay.to_xdr(&env);
        let mut tier_a_raw = [0u8; 8];
        let mut tier_b_raw = [0u8; 8];
        assert_eq!(tier_a_xdr.len(), 8);
        assert_eq!(tier_b_xdr.len(), 8);
        tier_a_xdr.copy_into_slice(&mut tier_a_raw);
        tier_b_xdr.copy_into_slice(&mut tier_b_raw);
        // SCV_U32 = 3 (0x00000003), value = 0 or 1
        assert_eq!(tier_a_raw, [0, 0, 0, 3, 0, 0, 0, 0]);
        assert_eq!(tier_b_raw, [0, 0, 0, 3, 0, 0, 0, 1]);

        std::println!("TESTNET_NETWORK_ID_HEX={}", hex_lower(&testnet_network_id));
        std::println!("TESTNET_CONTRACT_ID_32_HEX={}", hex_lower(&contract_id_32));
        std::println!("V2_PREIMAGE_184_HEX={}", hex_lower(&raw));
    }

    #[test]
    fn flow_a_open_top_up_verify_readonly_and_cooperative_close() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(100);
        env.ledger().set_timestamp(1_766_000_000);

        let weights_root = BytesN::from_array(&env, &[0x11u8; 32]);
        let (judge_id, _judge, ch_contract_id, ch_client, admin, token_id, token, asset) =
            setup_env_with_judge_and_channel(&env, &weights_root, 100_0000000);

        let cfg = ch_client.get_config();
        assert_eq!(cfg.admin, admin);
        assert_eq!(cfg.opml_judge, judge_id);
        assert_eq!(ch_client.get_channel_count(), 0);

        let buyer = Address::generate(&env);
        let provider = Address::generate(&env);
        let (buyer_sk, buyer_pk) = keypair_from_seed(&env, [0x42u8; 32]);

        let initial_balance: i128 = 100_0000000; // 100 XLM
        let initial_deposit: i128 = 30_0000000; // 30 XLM
        let extra_deposit: i128 = 20_0000000; // +20 XLM -> 50 XLM total
        let price_per_token: i128 = 200_000; // 0.02 XLM / token
        asset.mint(&buyer, &initial_balance);

        let channel_id = ch_client.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &initial_deposit,
            &price_per_token,
            &20,
            &500,
        );
        assert_eq!(channel_id, 1);
        assert_eq!(
            env.events()
                .all()
                .filter_by_contract(&ch_contract_id)
                .events()
                .len(),
            1
        );
        assert_eq!(ch_client.get_channel_count(), 1);
        assert_eq!(token.balance(&buyer), initial_balance - initial_deposit);
        assert_eq!(token.balance(&ch_contract_id), initial_deposit);

        let ch = ch_client.get_channel(&channel_id);
        assert_eq!(ch.status, ChannelStatus::Open);
        assert_eq!(ch.deposit, initial_deposit);
        assert_eq!(ch.expiry_ledger, 600);
        assert_eq!(ch.opened_at_ms, 1_766_000_000_000);
        assert_eq!(ch.closed_at_ms, 0);

        // Top up active channel without closing
        ch_client.top_up(&channel_id, &extra_deposit);
        assert_eq!(
            env.events()
                .all()
                .filter_by_contract(&ch_contract_id)
                .events()
                .len(),
            1
        );
        let total_deposit = initial_deposit + extra_deposit;
        assert_eq!(ch_client.get_channel(&channel_id).deposit, total_deposit);
        assert_eq!(token.balance(&buyer), initial_balance - total_deposit);
        assert_eq!(token.balance(&ch_contract_id), total_deposit);

        let trace_root = BytesN::from_array(&env, &[0x22u8; 32]);
        let response_hash = BytesN::from_array(&env, &[0x33u8; 32]);

        // Off-chain vouchers: seq 1 (64 tokens) and seq 2 (180 tokens)
        let tokens_final: u64 = 180;
        let amount_final: i128 = (tokens_final as i128) * price_per_token; // 36,000,000 stroops (3.6 XLM)
        let sig1 = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            channel_id,
            1,
            64,
            64 * price_per_token,
            &trace_root,
            &response_hash,
        );
        let sig2 = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            channel_id,
            2,
            tokens_final,
            amount_final,
            &trace_root,
            &response_hash,
        );

        assert!(ch_client.verify_voucher_readonly(
            &channel_id,
            &1,
            &64,
            &(64 * price_per_token),
            &trace_root,
            &response_hash,
            &sig1,
        ));
        assert!(ch_client.verify_voucher_readonly(
            &channel_id,
            &2,
            &tokens_final,
            &amount_final,
            &trace_root,
            &response_hash,
            &sig2,
        ));

        // Out-of-bounds vouchers return false cleanly on readonly simulation
        assert!(!ch_client.verify_voucher_readonly(
            &channel_id,
            &0, // invalid seq 0
            &tokens_final,
            &amount_final,
            &trace_root,
            &response_hash,
            &sig2,
        ));
        assert!(!ch_client.verify_voucher_readonly(
            &channel_id,
            &2,
            &tokens_final,
            &(total_deposit + 1), // exceeds deposit
            &trace_root,
            &response_hash,
            &sig2,
        ));
        assert!(!ch_client.verify_voucher_readonly(
            &channel_id,
            &2,
            &10,
            &(11 * price_per_token), // exceeds tokens * price_per_token
            &trace_root,
            &response_hash,
            &sig2,
        ));

        // Cooperative close at later timestamp: instant settlement + exact refund!
        env.ledger().set_timestamp(1_766_000_045);
        let closed = ch_client.cooperative_close(
            &channel_id,
            &2,
            &tokens_final,
            &amount_final,
            &trace_root,
            &response_hash,
            &sig2,
        );
        // Event emitted for cooperative close (check immediately before subsequent token.balance calls)
        assert_eq!(
            env.events()
                .all()
                .filter_by_contract(&ch_contract_id)
                .events()
                .len(),
            1
        );
        assert_eq!(closed.status, ChannelStatus::SettledHonest);
        assert_eq!(closed.claimed_tokens, tokens_final);
        assert_eq!(closed.claimed_amount, amount_final);
        assert_eq!(closed.voucher_seq, 2);
        assert_eq!(closed.opml_job_id, 0);
        assert_eq!(closed.closed_at_ms, 1_766_000_045_000);

        // Exact token accounting: provider paid `amount_final`, buyer refunded `total_deposit - amount_final`, contract empty!
        assert_eq!(token.balance(&provider), amount_final);
        assert_eq!(token.balance(&buyer), initial_balance - amount_final);
        assert_eq!(token.balance(&ch_contract_id), 0);

        // Subsequent readonly check returns false and re-close fails
        assert!(!ch_client.verify_voucher_readonly(
            &channel_id,
            &3,
            &tokens_final,
            &amount_final,
            &trace_root,
            &response_hash,
            &sig2,
        ));
        assert_eq!(
            ch_client.try_cooperative_close(
                &channel_id,
                &3,
                &tokens_final,
                &amount_final,
                &trace_root,
                &response_hash,
                &sig2,
            ),
            Err(Ok(ChannelError::InvalidChannelStatus))
        );
    }

    #[test]
    fn flow_b_honest_unilateral_close_window_gating_and_finalized_settle() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(500);
        env.ledger().set_timestamp(1_766_100_000);

        let weights_root = BytesN::from_array(&env, &[0x77u8; 32]);
        let (_judge_id, judge, ch_contract_id, ch_client, _admin, token_id, token, asset) =
            setup_env_with_judge_and_channel(&env, &weights_root, 100_0000000);

        let buyer = Address::generate(&env);
        let provider = Address::generate(&env);
        let (buyer_sk, buyer_pk) = keypair_from_seed(&env, [0x19u8; 32]);

        let deposit: i128 = 50_0000000;
        let price_per_token: i128 = 100_000;
        let challenge_window: u32 = 30;
        let worker_stake: i128 = 200_0000000;
        asset.mint(&buyer, &(deposit * 2));
        asset.mint(&provider, &(worker_stake * 2));

        // Channel 1: Pending job -> blocked during challenge window, settles cleanly at unlock_ledger
        let ch1 = ch_client.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &deposit,
            &price_per_token,
            &challenge_window,
            &1_000,
        );

        let prompt_hash = BytesN::from_array(&env, &[0xA1u8; 32]);
        let response_hash = BytesN::from_array(&env, &[0xB2u8; 32]);
        let trace_root = BytesN::from_array(&env, &[0xC3u8; 32]);

        let job1_id = judge.submit_inference(
            &provider,
            &DEEPSEEK_MODEL_SLOT,
            &prompt_hash,
            &response_hash,
            &trace_root,
            &worker_stake,
        );

        let tokens: u64 = 120;
        let claimed_amount: i128 = (tokens as i128) * price_per_token; // 12,000,000 stroops
        let sig = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch1,
            5,
            tokens,
            claimed_amount,
            &trace_root,
            &response_hash,
        );

        let pending = ch_client.initiate_close(
            &ch1,
            &5,
            &tokens,
            &claimed_amount,
            &trace_root,
            &response_hash,
            &sig,
            &job1_id,
        );
        assert_eq!(pending.status, ChannelStatus::ClosingPending);
        assert_eq!(pending.close_initiated_ledger, 500);
        assert_eq!(pending.opml_job_id, job1_id);
        assert_eq!(pending.claimed_tokens, tokens);
        assert_eq!(pending.claimed_amount, claimed_amount);

        // Blocked immediately and at unlock_ledger - 1 (529)
        assert_eq!(
            ch_client.try_settle_channel(&ch1),
            Err(Ok(ChannelError::ChallengeWindowActive))
        );
        env.ledger().set_sequence_number(529);
        assert_eq!(
            ch_client.try_settle_channel(&ch1),
            Err(Ok(ChannelError::ChallengeWindowActive))
        );

        // Succeeds right at unlock_ledger (500 + 30 = 530)
        env.ledger().set_sequence_number(530);
        env.ledger().set_timestamp(1_766_100_150);
        let settled1 = ch_client.settle_channel(&ch1);
        assert_eq!(settled1.status, ChannelStatus::SettledHonest);
        assert_eq!(settled1.closed_at_ms, 1_766_100_150_000);
        // Provider still has worker_stake locked in judge + earned claimed_amount
        assert_eq!(token.balance(&provider), worker_stake + claimed_amount);
        assert_eq!(token.balance(&buyer), (deposit * 2) - claimed_amount);
        assert_eq!(token.balance(&ch_contract_id), 0);

        // Double settle rejected
        assert_eq!(
            ch_client.try_settle_channel(&ch1),
            Err(Ok(ChannelError::InvalidChannelStatus))
        );

        // Channel 2: closed as late as `initiate_close` allows. The judge must not finalize the job
        // before the channel's own window ends, and a `Finalized` job then settles normally.
        let ch2 = ch_client.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &deposit,
            &price_per_token,
            &challenge_window, // 30 ledgers, the longest JUDGE_CHALLENGE_WINDOW (60) allows
            &1_000,
        );
        let job2_id = judge.submit_inference(
            &provider,
            &DEEPSEEK_MODEL_SLOT,
            &prompt_hash,
            &response_hash,
            &trace_root,
            &worker_stake,
        );
        let sig2 = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch2,
            1,
            50,
            50 * price_per_token,
            &trace_root,
            &response_hash,
        );
        // Reusing job1_id on ch2 must be rejected (1:1 job -> channel binding!)
        assert_eq!(
            ch_client.try_initiate_close(
                &ch2,
                &1,
                &50,
                &(50 * price_per_token),
                &trace_root,
                &response_hash,
                &sig2,
                &job1_id,
            ),
            Err(Ok(ChannelError::JobAlreadyUsed))
        );
        env.ledger().set_sequence_number(560);
        ch_client.initiate_close(
            &ch2,
            &1,
            &50,
            &(50 * price_per_token),
            &trace_root,
            &response_hash,
            &sig2,
            &job2_id,
        );
        // Job window ends at 530 + 60 = 590, the same ledger as ch2's own (560 + 30).
        env.ledger().set_sequence_number(589);
        assert_eq!(
            judge.try_finalize_honest(&job2_id),
            Err(Ok(JudgeError::ChallengeWindowActive))
        );
        assert_eq!(
            ch_client.try_settle_channel(&ch2),
            Err(Ok(ChannelError::ChallengeWindowActive))
        );
        env.ledger().set_sequence_number(590);
        judge.finalize_honest(&job2_id);
        let settled2 = ch_client.settle_channel(&ch2);
        assert_eq!(settled2.status, ChannelStatus::SettledHonest);
        assert_eq!(
            token.balance(&provider),
            worker_stake + claimed_amount + 50 * price_per_token
        );
        assert_eq!(token.balance(&ch_contract_id), 0);
    }

    #[test]
    fn flow_c_end_to_end_deepseek32b_bait_and_switch_fraud_proof_and_full_refund() {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().disable_resource_limits();
        env.ledger().set_sequence_number(1_000);
        env.ledger().set_timestamp(1_766_200_000);

        // Build real tampered DeepSeek-R1-Distill-Qwen-32B Poseidon2 fixture (64L, d=5120, INT8, layer 41, row 2048)
        let fx = build_deepseek32b_fixture(&env, 41, 2048, 88);
        let min_stake: i128 = 100_0000000;
        let provider_bond: i128 = 500_0000000;

        let (_judge_id, judge, ch_contract_id, ch_client, _admin, token_id, token, asset) =
            setup_env_with_judge_and_channel(&env, &fx.model_weights_root, min_stake);

        let buyer = Address::generate(&env);
        let cheating_provider = Address::generate(&env);
        let (buyer_sk, buyer_pk) = keypair_from_seed(&env, [0x99u8; 32]);

        let buyer_initial: i128 = 80_0000000; // 80 XLM
        let deposit: i128 = 50_0000000; // 50 XLM channel budget
        let price_per_token: i128 = 1_000_000; // 0.1 XLM / token
        asset.mint(&buyer, &buyer_initial);
        asset.mint(&cheating_provider, &provider_bond);

        // 1. Buyer opens MPP channel for DeepSeek-R1-32B (Slot 2)
        let channel_id = ch_client.open_channel(
            &buyer,
            &buyer_pk,
            &cheating_provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &deposit,
            &price_per_token,
            &25,
            &1_000,
        );
        assert_eq!(token.balance(&buyer), buyer_initial - deposit);
        assert_eq!(token.balance(&ch_contract_id), deposit);

        // 2. Cheating provider submits tampered DeepSeek-32B inference trace to `opml-judge` v2
        let prompt_hash = judge.poseidon2_hash_leaf(&Bytes::from_slice(
            &env,
            b"Audit this Soroban payment channel for auth & arithmetic bugs",
        ));
        let response_hash = judge.poseidon2_hash_leaf(&Bytes::from_slice(
            &env,
            b"<think>Cheap 1B bait-and-switch output</think> Looks fine!",
        ));
        let job_id = judge.submit_inference(
            &cheating_provider,
            &DEEPSEEK_MODEL_SLOT,
            &prompt_hash,
            &response_hash,
            &fx.worker_trace_root,
            &provider_bond,
        );

        // 3. Buyer had signed cumulative voucher for 250 tokens = 25 XLM during streaming;
        //    provider unilaterally calls `initiate_close` to try to cash out 25 XLM.
        let claimed_tokens: u64 = 250;
        let claimed_amount: i128 = 25_0000000;
        let sig = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            channel_id,
            12,
            claimed_tokens,
            claimed_amount,
            &fx.worker_trace_root,
            &response_hash,
        );

        let closing = ch_client.initiate_close(
            &channel_id,
            &12,
            &claimed_tokens,
            &claimed_amount,
            &fx.worker_trace_root,
            &response_hash,
            &sig,
            &job_id,
        );
        assert_eq!(closing.status, ChannelStatus::ClosingPending);
        assert_eq!(closing.opml_job_id, job_id);

        // 4. Buyer opens interactive bisection dispute on `opml-judge` v2
        let mut d = judge.open_dispute(&buyer, &job_id);
        assert_eq!((d.lo, d.hi), (0, 63));

        // Even if the channel challenge window (25 ledgers) elapses while disputed, provider CANNOT withdraw!
        env.ledger().set_sequence_number(1_030);
        assert_eq!(
            ch_client.try_settle_channel(&channel_id),
            Err(Ok(ChannelError::DisputeInProgress))
        );

        // 5. Full 6-round bisection [0..63] -> Layer 41 (with exact Merkle mid proofs)
        while d.lo < d.hi {
            let mid = (d.lo + d.hi) / 2;
            let mid_h = fx.worker_layer_hashes[mid as usize].clone();
            let mid_pf = fx.worker_trace_proofs[mid as usize].clone();
            let d_mid = judge.worker_commit_mid(&job_id, &mid_h, &mid_pf);
            assert!(d_mid.awaiting_challenger);
            let agrees = mid_h == fx.honest_layer_hashes[mid as usize];
            d = judge.challenger_select_half(&job_id, &agrees);
        }
        assert_eq!((d.lo, d.hi, d.round), (fx.target_layer, fx.target_layer, 6));

        // 6. Protocol 25 native Poseidon2 BN254 single-row INT8 fraud proof slashes real SAC provider bond!
        let verdict = judge.resolve_single_row_fraud(
            &job_id,
            &fx.target_layer,
            &fx.target_row,
            &fx.input_max_abs_q10,
            &fx.input_qx_bytes,
            &fx.weight_row_bytes,
            &fx.eff_scale_q31,
            &fx.claimed_y_q10,
            &fx.weight_proof,
            &fx.trace_layer_proof,
            &fx.output_row_proof,
            &fx.output_rows_root,
        );
        assert!(verdict.fraud_proven);
        assert_eq!(verdict.computed_y_q10, fx.true_y_q10);
        assert_eq!(verdict.claimed_y_q10, fx.true_y_q10 + 88);
        assert_eq!(verdict.slashed_stake, provider_bond);
        assert_eq!(judge.get_job(&job_id).status, RealJobStatus::Slashed);
        assert_eq!(judge.get_challenger_rewards(&buyer), provider_bond);

        // 7. Permissionless `settle_channel`: pays 0 to cheating provider, refunds 100% of deposit to buyer!
        env.ledger().set_timestamp(1_766_200_300);
        let voided = ch_client.settle_channel(&channel_id);
        // Verify `ChannelFraudRefunded` event emitted (before subsequent balance queries)
        assert_eq!(
            env.events()
                .all()
                .filter_by_contract(&ch_contract_id)
                .events()
                .len(),
            1
        );
        assert_eq!(voided.status, ChannelStatus::VoidedFraudRefund);
        assert_eq!(voided.closed_at_ms, 1_766_200_300_000);
        assert_eq!(token.balance(&cheating_provider), 0);
        // Buyer recovered 100% of channel deposit + challenger bond + entire slashed provider bond!
        assert_eq!(token.balance(&buyer), buyer_initial + provider_bond);
        assert_eq!(token.balance(&ch_contract_id), 0);

        // Re-settling is impossible
        assert_eq!(
            ch_client.try_settle_channel(&channel_id),
            Err(Ok(ChannelError::InvalidChannelStatus))
        );
    }

    #[test]
    fn flow_d_emergency_refund_and_comprehensive_error_guards() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(2_000);
        env.ledger().set_timestamp(1_766_300_000);

        let weights_root = BytesN::from_array(&env, &[0x44u8; 32]);
        let (_judge_id, judge, ch_contract_id, ch_client, admin, token_id, token, asset) =
            setup_env_with_judge_and_channel(&env, &weights_root, 100_0000000);

        // Register a second model slot (slot 3) to test JobModelMismatch
        judge.register_model(
            &3,
            &Bytes::from_slice(&env, b"alt-model"),
            &16,
            &1024,
            &QUANT_INT8,
            &weights_root,
            &100_0000000,
        );

        let buyer = Address::generate(&env);
        let provider = Address::generate(&env);
        let other_worker = Address::generate(&env);
        let (buyer_sk, buyer_pk) = keypair_from_seed(&env, [0x5Au8; 32]);
        let (wrong_sk, _wrong_pk) = keypair_from_seed(&env, [0x6Bu8; 32]);

        asset.mint(&buyer, &500_0000000);
        asset.mint(&provider, &500_0000000);
        asset.mint(&other_worker, &500_0000000);

        // Self-channel (client == provider) rejected!
        assert_eq!(
            ch_client.try_open_channel(
                &buyer,
                &buyer_pk,
                &buyer,
                &token_id,
                &DEEPSEEK_MODEL_SLOT,
                &10_0000000,
                &100_000,
                &20,
                &100,
            ),
            Err(Ok(ChannelError::SelfChannelNotAllowed))
        );

        // Invalid open_channel parameters
        assert_eq!(
            ch_client.try_open_channel(
                &buyer,
                &buyer_pk,
                &provider,
                &token_id,
                &DEEPSEEK_MODEL_SLOT,
                &0, // zero deposit
                &100_000,
                &20,
                &100,
            ),
            Err(Ok(ChannelError::InvalidDeposit))
        );
        assert_eq!(
            ch_client.try_open_channel(
                &buyer,
                &buyer_pk,
                &provider,
                &token_id,
                &DEEPSEEK_MODEL_SLOT,
                &-5, // negative deposit
                &100_000,
                &20,
                &100,
            ),
            Err(Ok(ChannelError::InvalidDeposit))
        );
        assert_eq!(
            ch_client.try_open_channel(
                &buyer,
                &buyer_pk,
                &provider,
                &token_id,
                &DEEPSEEK_MODEL_SLOT,
                &10_0000000,
                &0, // invalid price
                &20,
                &100,
            ),
            Err(Ok(ChannelError::InvalidPrice))
        );
        assert_eq!(
            ch_client.try_open_channel(
                &buyer,
                &buyer_pk,
                &provider,
                &token_id,
                &DEEPSEEK_MODEL_SLOT,
                &10_0000000,
                &100_000,
                &0, // invalid challenge window
                &100,
            ),
            Err(Ok(ChannelError::InvalidWindow))
        );
        assert_eq!(
            ch_client.try_open_channel(
                &buyer,
                &buyer_pk,
                &provider,
                &token_id,
                &DEEPSEEK_MODEL_SLOT,
                &10_0000000,
                &100_000,
                &20,
                &0, // invalid ttl
            ),
            Err(Ok(ChannelError::InvalidWindow))
        );
        assert_eq!(
            ch_client.try_open_channel(
                &buyer,
                &buyer_pk,
                &provider,
                &token_id,
                &999, // unregistered model slot
                &10_0000000,
                &100_000,
                &20,
                &100,
            ),
            Err(Ok(ChannelError::InvalidModelSlot))
        );

        // Open channel #1 for emergency_refund & voucher error testing
        let deposit: i128 = 40_0000000;
        let price: i128 = 1_000_000;
        let ch1 = ch_client.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &deposit,
            &price,
            &20,
            &100, // expiry = 2100
        );
        assert_eq!(
            ch_client.try_top_up(&ch1, &0),
            Err(Ok(ChannelError::InvalidDeposit))
        );

        let prompt_h = BytesN::from_array(&env, &[0x01u8; 32]);
        let resp_h = BytesN::from_array(&env, &[0x02u8; 32]);
        let wrong_resp_h = BytesN::from_array(&env, &[0x03u8; 32]);
        let trace_r = BytesN::from_array(&env, &[0x04u8; 32]);
        let wrong_trace_r = BytesN::from_array(&env, &[0x05u8; 32]);

        let good_job_id = judge.submit_inference(
            &provider,
            &DEEPSEEK_MODEL_SLOT,
            &prompt_h,
            &resp_h,
            &trace_r,
            &150_0000000,
        );
        let wrong_worker_job_id = judge.submit_inference(
            &other_worker,
            &DEEPSEEK_MODEL_SLOT,
            &prompt_h,
            &resp_h,
            &trace_r,
            &150_0000000,
        );
        let wrong_model_job_id = judge.submit_inference(
            &provider,
            &3,
            &prompt_h,
            &resp_h,
            &trace_r,
            &150_0000000,
        );

        let valid_sig = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch1,
            1,
            10,
            10 * price,
            &trace_r,
            &resp_h,
        );

        // Bad Ed25519 signature (wrong key) aborts host verification
        let wrong_key_sig = sign_voucher(
            &env,
            &ch_contract_id,
            &wrong_sk,
            ch1,
            1,
            10,
            10 * price,
            &trace_r,
            &resp_h,
        );
        assert!(ch_client
            .try_verify_voucher_readonly(
                &ch1,
                &1,
                &10,
                &(10 * price),
                &trace_r,
                &resp_h,
                &wrong_key_sig,
            )
            .is_err());
        assert!(ch_client
            .try_initiate_close(
                &ch1,
                &1,
                &10,
                &(10 * price),
                &trace_r,
                &resp_h,
                &wrong_key_sig,
                &good_job_id,
            )
            .is_err());

        // Tampered signature byte aborts host verification
        let mut tampered_bytes = valid_sig.to_array();
        tampered_bytes[0] ^= 0xFF;
        let tampered_sig = BytesN::from_array(&env, &tampered_bytes);
        assert!(ch_client
            .try_cooperative_close(
                &ch1,
                &1,
                &10,
                &(10 * price),
                &trace_r,
                &resp_h,
                &tampered_sig,
            )
            .is_err());

        // Overspend errors
        let over_deposit_sig = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch1,
            1,
            500,
            deposit + 1,
            &trace_r,
            &resp_h,
        );
        assert_eq!(
            ch_client.try_initiate_close(
                &ch1,
                &1,
                &500,
                &(deposit + 1),
                &trace_r,
                &resp_h,
                &over_deposit_sig,
                &good_job_id,
            ),
            Err(Ok(ChannelError::AmountExceedsDeposit))
        );

        let over_token_limit_sig = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch1,
            1,
            5,
            6 * price,
            &trace_r,
            &resp_h,
        );
        assert_eq!(
            ch_client.try_initiate_close(
                &ch1,
                &1,
                &5,
                &(6 * price),
                &trace_r,
                &resp_h,
                &over_token_limit_sig,
                &good_job_id,
            ),
            Err(Ok(ChannelError::AmountExceedsTokenLimit))
        );

        let neg_amt_sig = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch1,
            1,
            5,
            -1,
            &trace_r,
            &resp_h,
        );
        assert_eq!(
            ch_client.try_initiate_close(
                &ch1,
                &1,
                &5,
                &-1,
                &trace_r,
                &resp_h,
                &neg_amt_sig,
                &good_job_id,
            ),
            Err(Ok(ChannelError::InvalidClaimAmount))
        );

        // Mismatched opml-judge job checks
        assert_eq!(
            ch_client.try_initiate_close(
                &ch1,
                &1,
                &10,
                &(10 * price),
                &trace_r,
                &resp_h,
                &valid_sig,
                &9999,
            ),
            Err(Ok(ChannelError::JobNotFound))
        );
        assert_eq!(
            ch_client.try_initiate_close(
                &ch1,
                &1,
                &10,
                &(10 * price),
                &trace_r,
                &resp_h,
                &valid_sig,
                &wrong_worker_job_id,
            ),
            Err(Ok(ChannelError::JobWorkerMismatch))
        );
        assert_eq!(
            ch_client.try_initiate_close(
                &ch1,
                &1,
                &10,
                &(10 * price),
                &trace_r,
                &resp_h,
                &valid_sig,
                &wrong_model_job_id,
            ),
            Err(Ok(ChannelError::JobModelMismatch))
        );

        let mismatch_trace_sig = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch1,
            1,
            10,
            10 * price,
            &wrong_trace_r,
            &resp_h,
        );
        assert_eq!(
            ch_client.try_initiate_close(
                &ch1,
                &1,
                &10,
                &(10 * price),
                &wrong_trace_r,
                &resp_h,
                &mismatch_trace_sig,
                &good_job_id,
            ),
            Err(Ok(ChannelError::JobTraceMismatch))
        );

        let mismatch_resp_sig = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch1,
            1,
            10,
            10 * price,
            &trace_r,
            &wrong_resp_h,
        );
        assert_eq!(
            ch_client.try_initiate_close(
                &ch1,
                &1,
                &10,
                &(10 * price),
                &trace_r,
                &wrong_resp_h,
                &mismatch_resp_sig,
                &good_job_id,
            ),
            Err(Ok(ChannelError::JobResponseMismatch))
        );

        // Emergency refund blocked before expiry_ledger (2100)
        assert_eq!(
            ch_client.try_emergency_refund(&ch1),
            Err(Ok(ChannelError::ChannelNotExpired))
        );
        env.ledger().set_sequence_number(2_099);
        assert_eq!(
            ch_client.try_emergency_refund(&ch1),
            Err(Ok(ChannelError::ChannelNotExpired))
        );

        // Emergency refund succeeds right at expiry_ledger = 2100
        env.ledger().set_sequence_number(2_100);
        env.ledger().set_timestamp(1_766_300_500);
        let expired = ch_client.emergency_refund(&ch1);
        assert_eq!(
            env.events()
                .all()
                .filter_by_contract(&ch_contract_id)
                .events()
                .len(),
            1
        );
        assert_eq!(expired.status, ChannelStatus::ExpiredRefunded);
        assert_eq!(expired.closed_at_ms, 1_766_300_500_000);
        assert_eq!(token.balance(&buyer), 500_0000000);
        assert_eq!(token.balance(&ch_contract_id), 0);

        // Cannot refund twice or close an expired channel
        assert_eq!(
            ch_client.try_emergency_refund(&ch1),
            Err(Ok(ChannelError::InvalidChannelStatus))
        );
        assert_eq!(
            ch_client.try_initiate_close(
                &ch1,
                &1,
                &10,
                &(10 * price),
                &trace_r,
                &resp_h,
                &valid_sig,
                &good_job_id,
            ),
            Err(Ok(ChannelError::InvalidChannelStatus))
        );
        assert_eq!(
            ch_client.try_top_up(&ch1, &1000),
            Err(Ok(ChannelError::InvalidChannelStatus))
        );

        // Verify cooperative_close requires BOTH client and provider auths via recorded auths
        let ch2 = ch_client.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &10_0000000,
            &price,
            &20,
            &100,
        );
        let sig_zero = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch2,
            1,
            0,
            0,
            &trace_r,
            &resp_h,
        );
        let closed_zero = ch_client.cooperative_close(
            &ch2,
            &1,
            &0,
            &0,
            &trace_r,
            &resp_h,
            &sig_zero,
        );
        assert_eq!(closed_zero.status, ChannelStatus::SettledHonest);
        assert_eq!(closed_zero.claimed_amount, 0);
        let auth_addrs: AllocVec<Address> = env.auths().into_iter().map(|(a, _)| a).collect();
        assert!(auth_addrs.contains(&buyer));
        assert!(auth_addrs.contains(&provider));
        assert_eq!(auth_addrs.len(), 2);
        assert_eq!(token.balance(&buyer), 500_0000000);
        assert_eq!(token.balance(&ch_contract_id), 0);
        let _ = admin;
    }

    #[test]
    fn flow_d2_initiate_close_rejects_already_slashed_job() {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().disable_resource_limits();

        let fx = build_deepseek32b_fixture(&env, 41, 2048, 88);
        let (_judge_id, judge, ch_contract_id, ch_client, _admin, token_id, _token, asset) =
            setup_env_with_judge_and_channel(&env, &fx.model_weights_root, 100_0000000);

        let buyer = Address::generate(&env);
        let provider = Address::generate(&env);
        let (buyer_sk, buyer_pk) = keypair_from_seed(&env, [0x7Eu8; 32]);
        asset.mint(&buyer, &60_0000000);
        asset.mint(&provider, &200_0000000);

        let ch_id = ch_client.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &50_0000000,
            &1_000_000,
            &20,
            &500,
        );

        let prompt_h = BytesN::from_array(&env, &[0x11u8; 32]);
        let resp_h = BytesN::from_array(&env, &[0x22u8; 32]);
        let job_id = judge.submit_inference(
            &provider,
            &DEEPSEEK_MODEL_SLOT,
            &prompt_h,
            &resp_h,
            &fx.worker_trace_root,
            &200_0000000,
        );

        // Slash the job BEFORE provider calls initiate_close
        let mut d = judge.open_dispute(&buyer, &job_id);
        while d.lo < d.hi {
            let mid = (d.lo + d.hi) / 2;
            let mid_h = fx.worker_layer_hashes[mid as usize].clone();
            let mid_pf = fx.worker_trace_proofs[mid as usize].clone();
            judge.worker_commit_mid(&job_id, &mid_h, &mid_pf);
            let agrees = mid_h == fx.honest_layer_hashes[mid as usize];
            d = judge.challenger_select_half(&job_id, &agrees);
        }
        judge.resolve_single_row_fraud(
            &job_id,
            &fx.target_layer,
            &fx.target_row,
            &fx.input_max_abs_q10,
            &fx.input_qx_bytes,
            &fx.weight_row_bytes,
            &fx.eff_scale_q31,
            &fx.claimed_y_q10,
            &fx.weight_proof,
            &fx.trace_layer_proof,
            &fx.output_row_proof,
            &fx.output_rows_root,
        );
        assert_eq!(judge.get_job(&job_id).status, RealJobStatus::Slashed);

        let sig = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch_id,
            1,
            10,
            10_000_000,
            &fx.worker_trace_root,
            &resp_h,
        );
        assert_eq!(
            ch_client.try_initiate_close(
                &ch_id,
                &1,
                &10,
                &10_000_000,
                &fx.worker_trace_root,
                &resp_h,
                &sig,
                &job_id,
            ),
            Err(Ok(ChannelError::JobAlreadySlashed))
        );
    }

    #[test]
    fn flow_d3_security_hardening_guards_and_stalled_dispute_recovery() {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().disable_resource_limits();
        env.ledger().set_sequence_number(3_000);
        env.ledger().set_timestamp(1_766_500_000);

        let weights_root = BytesN::from_array(&env, &[0x22u8; 32]);
        let (_judge_id, judge, ch_contract_id, ch_client, _admin, token_id, token, asset) =
            setup_env_with_judge_and_channel(&env, &weights_root, 100_0000000);

        let buyer = Address::generate(&env);
        let provider = Address::generate(&env);
        let (buyer_sk, buyer_pk) = keypair_from_seed(&env, [0x33u8; 32]);
        let deposit: i128 = 30_0000000;
        let price: i128 = 1_000_000;
        asset.mint(&buyer, &200_0000000);
        asset.mint(&provider, &500_0000000);

        let ch1 = ch_client.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &deposit,
            &price,
            &20,
            &80, // expires at 3080
        );

        let prompt_h = BytesN::from_array(&env, &[0x11u8; 32]);
        let resp_h = BytesN::from_array(&env, &[0x22u8; 32]);
        let trace_r = BytesN::from_array(&env, &[0x23u8; 32]);
        let zero32 = BytesN::from_array(&env, &[0u8; 32]);

        // 1. Interim zero-hash vouchers MUST be rejected by `initiate_close`
        let zero_sig = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch1,
            1,
            5,
            5 * price,
            &zero32,
            &zero32,
        );
        assert_eq!(
            ch_client.try_initiate_close(
                &ch1,
                &1,
                &5,
                &(5 * price),
                &zero32,
                &zero32,
                &zero_sig,
                &1,
            ),
            Err(Ok(ChannelError::ZeroCommitmentNotAllowed))
        );

        // 2. Already-Finalized job MUST be rejected by `initiate_close`
        let job_pre_fin = judge.submit_inference(
            &provider,
            &DEEPSEEK_MODEL_SLOT,
            &prompt_h,
            &resp_h,
            &trace_r,
            &150_0000000,
        );
        env.ledger().set_sequence_number(3_060);
        judge.finalize_honest(&job_pre_fin);
        let sig_fin = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch1,
            1,
            5,
            5 * price,
            &trace_r,
            &resp_h,
        );
        assert_eq!(
            ch_client.try_initiate_close(
                &ch1,
                &1,
                &5,
                &(5 * price),
                &trace_r,
                &resp_h,
                &sig_fin,
                &job_pre_fin,
            ),
            Err(Ok(ChannelError::JobAlreadyFinalized))
        );

        // 3. Stalled worker dispute on ClosingPending channel -> recoverable via `emergency_refund`
        //    once past expiry, unlock, and worker turn deadline!
        let job_stall = judge.submit_inference(
            &provider,
            &DEEPSEEK_MODEL_SLOT,
            &prompt_h,
            &resp_h,
            &trace_r,
            &150_0000000,
        );
        ch_client.initiate_close(
            &ch1,
            &1,
            &5,
            &(5 * price),
            &trace_r,
            &resp_h,
            &sig_fin,
            &job_stall,
        ); // close_initiated = 3060, unlock = 3080, expiry = 3080
        judge.open_dispute(&buyer, &job_stall); // turn_deadline = 3060 + 50 = 3110

        // Still within worker turn deadline (3110) -> emergency_refund blocked with DisputeInProgress
        env.ledger().set_sequence_number(3_110);
        assert_eq!(
            ch_client.try_emergency_refund(&ch1),
            Err(Ok(ChannelError::DisputeInProgress))
        );
        // Past worker turn deadline (3111) -> emergency_refund refunds 100% of deposit!
        env.ledger().set_sequence_number(3_111);
        let buyer_bal_before = token.balance(&buyer);
        let recovered = ch_client.emergency_refund(&ch1);
        assert_eq!(recovered.status, ChannelStatus::VoidedFraudRefund);
        assert_eq!(token.balance(&buyer), buyer_bal_before + deposit);
        assert_eq!(token.balance(&ch_contract_id), 0);

        // 4. Honest Pending ClosingPending channel past expiry CANNOT be stolen via emergency_refund;
        //    also expired Open channel rejects top_up & initiate_close (`ChannelExpired`).
        let ch2 = ch_client.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &deposit,
            &price,
            &20,
            &25, // expires at 3136
        );
        let job_honest = judge.submit_inference(
            &provider,
            &DEEPSEEK_MODEL_SLOT,
            &prompt_h,
            &resp_h,
            &trace_r,
            &150_0000000,
        );
        let sig2 = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch2,
            1,
            8,
            8 * price,
            &trace_r,
            &resp_h,
        );
        ch_client.initiate_close(
            &ch2,
            &1,
            &8,
            &(8 * price),
            &trace_r,
            &resp_h,
            &sig2,
            &job_honest,
        );
        // Past expiry + unlock (3137): emergency_refund refuses to steal honest provider's payout!
        env.ledger().set_sequence_number(3_137);
        assert_eq!(
            ch_client.try_emergency_refund(&ch2),
            Err(Ok(ChannelError::InvalidChannelStatus))
        );
        // Honest settle_channel works normally
        let settled2 = ch_client.settle_channel(&ch2);
        assert_eq!(settled2.status, ChannelStatus::SettledHonest);

        // Open channel past expiry rejects top_up and initiate_close
        let ch3 = ch_client.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &deposit,
            &price,
            &20,
            &10, // expires at 3147
        );
        env.ledger().set_sequence_number(3_147);
        assert_eq!(
            ch_client.try_top_up(&ch3, &5_0000000),
            Err(Ok(ChannelError::ChannelExpired))
        );
        let sig3 = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch3,
            1,
            1,
            price,
            &trace_r,
            &resp_h,
        );
        assert_eq!(
            ch_client.try_initiate_close(
                &ch3,
                &1,
                &1,
                &price,
                &trace_r,
                &resp_h,
                &sig3,
                &job_honest,
            ),
            Err(Ok(ChannelError::ChannelExpired))
        );
    }

    #[test]
    fn flow_d4_client_can_dispute_for_the_whole_channel_window() {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().disable_resource_limits();
        env.ledger().set_sequence_number(5_000);

        let weights_root = BytesN::from_array(&env, &[0x22u8; 32]);
        let (_judge_id, judge, ch_contract_id, ch_client, _admin, token_id, _token, asset) =
            setup_env_with_judge_and_channel(&env, &weights_root, 100_0000000);
        let buyer = Address::generate(&env);
        let provider = Address::generate(&env);
        let (buyer_sk, buyer_pk) = keypair_from_seed(&env, [0x44u8; 32]);
        asset.mint(&buyer, &200_0000000);
        asset.mint(&provider, &500_0000000);

        let window: u32 = 20;
        let open = |window: u32| {
            ch_client.try_open_channel(
                &buyer,
                &buyer_pk,
                &provider,
                &token_id,
                &DEEPSEEK_MODEL_SLOT,
                &30_0000000,
                &1_000_000,
                &window,
                &1_000,
            )
        };
        // A window the provider could never close within is refused before any deposit moves.
        assert_eq!(
            open(JUDGE_CHALLENGE_WINDOW / 2 + 1),
            Err(Ok(ChannelError::InvalidWindow))
        );
        assert!(open(JUDGE_CHALLENGE_WINDOW / 2).is_ok());
        let ch = open(window).unwrap().unwrap();

        let prompt_h = BytesN::from_array(&env, &[0x11u8; 32]);
        let resp_h = BytesN::from_array(&env, &[0x22u8; 32]);
        let trace_r = BytesN::from_array(&env, &[0x23u8; 32]);
        let sig = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch,
            1,
            5,
            5_000_000,
            &trace_r,
            &resp_h,
        );
        let submit = || {
            judge.submit_inference(
                &provider,
                &DEEPSEEK_MODEL_SLOT,
                &prompt_h,
                &resp_h,
                &trace_r,
                &100_0000000,
            )
        };
        let close = |job: u64| {
            ch_client.try_initiate_close(
                &ch, &1, &5, &5_000_000, &trace_r, &resp_h, &sig, &job,
            )
        };

        // Submitting early and closing one ledger too late is refused...
        let stale_job = submit();
        let last_close = 5_000 + JUDGE_CHALLENGE_WINDOW - window;
        env.ledger().set_sequence_number(last_close + 1);
        assert_eq!(close(stale_job), Err(Ok(ChannelError::JobWindowTooShort)));
        assert_eq!(ch_client.get_channel(&ch).status, ChannelStatus::Open);

        // ...a fresh job closed at the last allowed ledger is accepted...
        let submitted = env.ledger().sequence();
        let job = submit();
        let closed = submitted + JUDGE_CHALLENGE_WINDOW - window;
        env.ledger().set_sequence_number(closed);
        assert!(close(job).is_ok());

        // ...and in the last ledger of the client's window the job still takes a dispute.
        env.ledger().set_sequence_number(closed + window - 1);
        assert_eq!(
            judge.try_finalize_honest(&job),
            Err(Ok(JudgeError::ChallengeWindowActive))
        );
        judge.open_dispute(&buyer, &job);
        env.ledger().set_sequence_number(closed + window);
        assert_eq!(
            ch_client.try_settle_channel(&ch),
            Err(Ok(ChannelError::DisputeInProgress))
        );
    }

    #[test]
    fn flow_d5_failed_dispute_restarts_the_clients_window() {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().disable_resource_limits();
        env.ledger().set_sequence_number(5_000);

        let fx = build_deepseek32b_fixture(&env, 41, 2048, 88);
        let (_judge_id, judge, ch_contract_id, ch_client, _admin, token_id, token, asset) =
            setup_env_with_judge_and_channel(&env, &fx.model_weights_root, 100_0000000);
        let buyer = Address::generate(&env);
        let provider = Address::generate(&env);
        // Works with the provider: the bond it forfeits goes straight to its partner.
        let friend = Address::generate(&env);
        let (buyer_sk, buyer_pk) = keypair_from_seed(&env, [0x45u8; 32]);
        let deposit: i128 = 30_0000000;
        let stake: i128 = 100_0000000;
        asset.mint(&buyer, &200_0000000);
        asset.mint(&provider, &500_0000000);
        asset.mint(&friend, &100_0000000);

        let window: u32 = 20;
        let prompt_h = BytesN::from_array(&env, &[0x11u8; 32]);
        let resp_h = BytesN::from_array(&env, &[0x22u8; 32]);
        let open_and_close = || {
            let ch = ch_client.open_channel(
                &buyer,
                &buyer_pk,
                &provider,
                &token_id,
                &DEEPSEEK_MODEL_SLOT,
                &deposit,
                &1_000_000,
                &window,
                &1_000,
            );
            let job = judge.submit_inference(
                &provider,
                &DEEPSEEK_MODEL_SLOT,
                &prompt_h,
                &resp_h,
                &fx.worker_trace_root,
                &stake,
            );
            let sig = sign_voucher(
                &env,
                &ch_contract_id,
                &buyer_sk,
                ch,
                1,
                5,
                5_000_000,
                &fx.worker_trace_root,
                &resp_h,
            );
            ch_client.initiate_close(
                &ch,
                &1,
                &5,
                &5_000_000,
                &fx.worker_trace_root,
                &resp_h,
                &sig,
                &job,
            );
            (ch, job)
        };
        // Open a dispute, let the provider answer, then never take the challenger's turn.
        let stall = |job: u64| {
            let d = judge.open_dispute(&friend, &job);
            let mid = ((d.lo + d.hi) / 2) as usize;
            let d = judge.worker_commit_mid(
                &job,
                &fx.worker_layer_hashes[mid],
                &fx.worker_trace_proofs[mid],
            );
            assert_eq!(
                judge.try_open_dispute(&buyer, &job),
                Err(Ok(JudgeError::InvalidJobStatus))
            );
            env.ledger().set_sequence_number(d.turn_deadline_ledger + 1);
            assert_eq!(judge.claim_timeout(&job).status, RealJobStatus::Pending);
            env.ledger().sequence()
        };
        let assert_unpaid = |ch: u64, job: u64| {
            assert_eq!(
                ch_client.try_settle_channel(&ch),
                Err(Ok(ChannelError::ChallengeWindowActive))
            );
            assert_eq!(
                judge.try_finalize_honest(&job),
                Err(Ok(JudgeError::ChallengeWindowActive))
            );
        };

        // If nobody disputes again, the provider is paid one full window after the failed dispute.
        let (ch1, job1) = open_and_close();
        let restarted = stall(job1);
        assert!(restarted > 5_000 + window);
        env.ledger().set_sequence_number(restarted + window - 1);
        assert_unpaid(ch1, job1);
        env.ledger().set_sequence_number(restarted + window);
        assert_eq!(
            ch_client.settle_channel(&ch1).status,
            ChannelStatus::SettledHonest
        );

        // Stalling twice outlasts both original windows, yet the buyer can still dispute and win.
        let (ch2, job2) = open_and_close();
        let submitted = env.ledger().sequence();
        stall(job2);
        assert_unpaid(ch2, job2);
        let restarted = stall(job2);
        assert!(restarted > submitted + JUDGE_CHALLENGE_WINDOW);
        env.ledger().set_sequence_number(restarted + window - 1);
        assert_unpaid(ch2, job2);

        let buyer_before = token.balance(&buyer);
        let d = judge.open_dispute(&buyer, &job2);
        env.ledger().set_sequence_number(d.turn_deadline_ledger + 1);
        assert_eq!(judge.claim_timeout(&job2).status, RealJobStatus::Slashed);
        assert_eq!(
            ch_client.settle_channel(&ch2).status,
            ChannelStatus::VoidedFraudRefund
        );
        assert_eq!(token.balance(&buyer), buyer_before + stake + deposit);
    }

    #[test]
    fn flow_e_real_wasmi_wasm_cost_metering() {
        let release_dir =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/wasm32v1-none/release");
        let channel_wasm_path = release_dir.join("mpp_stream_channel.wasm");
        let judge_wasm_path = release_dir.join("opml_judge.wasm");

        if !channel_wasm_path.exists() || !judge_wasm_path.exists() {
            std::println!(
                "Note: WASM binaries not built yet ({}, {}); run `stellar contract build` then re-run tests for real wasmi metering.",
                channel_wasm_path.display(),
                judge_wasm_path.display()
            );
            return;
        }

        let channel_wasm = std::fs::read(&channel_wasm_path).expect("read mpp_stream_channel.wasm");
        let judge_wasm = std::fs::read(&judge_wasm_path).expect("read opml_judge.wasm");

        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().disable_resource_limits();
        env.ledger().set_sequence_number(100);
        env.ledger().set_timestamp(1_766_400_000);

        let admin = Address::generate(&env);
        let token_admin = Address::generate(&env);
        let buyer = Address::generate(&env);
        let provider = Address::generate(&env);
        let (buyer_sk, buyer_pk) = keypair_from_seed(&env, [0xABu8; 32]);
        let (token_id, token, asset) = setup_sac(&env, &token_admin);

        let judge_id = env.register(
            judge_wasm.as_slice(),
            (
                admin.clone(),
                token_id.clone(),
                JUDGE_CHALLENGE_WINDOW,
                JUDGE_ROUND_TIMEOUT,
                JUDGE_CHALLENGER_BOND,
            ),
        );
        let judge = RealOpmlJudgeClient::new(&env, &judge_id);
        let ch_contract_id =
            env.register(channel_wasm.as_slice(), (admin.clone(), judge_id.clone()));
        let ch_client = MppStreamChannelClient::new(&env, &ch_contract_id);

        let weights_root = BytesN::from_array(&env, &[0xCCu8; 32]);
        judge.register_model(
            &DEEPSEEK_MODEL_SLOT,
            &Bytes::from_slice(&env, b"deepseek-ai/DeepSeek-R1-Distill-Qwen-32B"),
            &DEEPSEEK_LAYERS,
            &DEEPSEEK_D_MODEL,
            &QUANT_INT8,
            &weights_root,
            &100_0000000,
        );

        asset.mint(&buyer, &200_0000000);
        asset.mint(&provider, &200_0000000);

        let deposit: i128 = 50_0000000;
        let price: i128 = 200_000;

        // 1. Measure `open_channel` (cross-contract opml_judge::get_model + SAC transfer)
        env.cost_estimate().budget().reset_unlimited();
        let ch_id = ch_client.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &deposit,
            &price,
            &20,
            &500,
        );
        let open_cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let open_mem = env.cost_estimate().budget().memory_bytes_cost();

        let prompt_h = BytesN::from_array(&env, &[0x0Au8; 32]);
        let resp_h = BytesN::from_array(&env, &[0x0Bu8; 32]);
        let trace_r = BytesN::from_array(&env, &[0x0Cu8; 32]);
        let job_id = judge.submit_inference(
            &provider,
            &DEEPSEEK_MODEL_SLOT,
            &prompt_h,
            &resp_h,
            &trace_r,
            &200_0000000,
        );

        let sig = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch_id,
            1,
            100,
            100 * price,
            &trace_r,
            &resp_h,
        );

        // 2. Measure `verify_voucher_readonly` (120-byte BE preimage + Ed25519 verify)
        env.cost_estimate().budget().reset_unlimited();
        let ok = ch_client.verify_voucher_readonly(
            &ch_id,
            &1,
            &100,
            &(100 * price),
            &trace_r,
            &resp_h,
            &sig,
        );
        let verify_cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let verify_mem = env.cost_estimate().budget().memory_bytes_cost();
        assert!(ok);

        // 3. Measure `initiate_close` (Ed25519 verify + cross-contract opml_judge::get_job)
        env.cost_estimate().budget().reset_unlimited();
        let closing = ch_client.initiate_close(
            &ch_id,
            &1,
            &100,
            &(100 * price),
            &trace_r,
            &resp_h,
            &sig,
            &job_id,
        );
        let initiate_cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let initiate_mem = env.cost_estimate().budget().memory_bytes_cost();
        assert_eq!(closing.status, ChannelStatus::ClosingPending);

        // 4. Measure `settle_channel` (cross-contract opml_judge::get_job + 2 SAC transfers)
        env.ledger().set_sequence_number(120);
        env.cost_estimate().budget().reset_unlimited();
        let settled = ch_client.settle_channel(&ch_id);
        let settle_cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let settle_mem = env.cost_estimate().budget().memory_bytes_cost();
        assert_eq!(settled.status, ChannelStatus::SettledHonest);
        assert_eq!(token.balance(&provider), 100 * price);
        assert_eq!(token.balance(&ch_contract_id), 0);

        // 5. Measure `cooperative_close` (dual auth + Ed25519 verify + 2 SAC transfers)
        let ch2 = ch_client.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &deposit,
            &price,
            &20,
            &500,
        );
        let sig2 = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch2,
            1,
            75,
            75 * price,
            &trace_r,
            &resp_h,
        );
        env.cost_estimate().budget().reset_unlimited();
        ch_client.top_up(&ch2, &10_0000000);
        let top_up_cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let top_up_mem = env.cost_estimate().budget().memory_bytes_cost();

        env.cost_estimate().budget().reset_unlimited();
        let coop = ch_client.cooperative_close(&ch2, &1, &75, &(75 * price), &trace_r, &resp_h, &sig2);
        let coop_cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let coop_mem = env.cost_estimate().budget().memory_bytes_cost();
        assert_eq!(coop.status, ChannelStatus::SettledHonest);
        assert_eq!(token.balance(&ch_contract_id), 0);

        // 6. Measure `emergency_refund`
        let ch3 = ch_client.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &deposit,
            &price,
            &20,
            &10,
        );
        env.ledger().set_sequence_number(env.ledger().sequence() + 10);
        env.cost_estimate().budget().reset_unlimited();
        let exp = ch_client.emergency_refund(&ch3);
        let refund_cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let refund_mem = env.cost_estimate().budget().memory_bytes_cost();
        assert_eq!(exp.status, ChannelStatus::ExpiredRefunded);
        assert_eq!(token.balance(&ch_contract_id), 0);

        // 7. Measure Tier B `open_relay_channel`, `initiate_relay_close`, and Tier B `settle_channel`
        env.cost_estimate().budget().reset_unlimited();
        let ch4 = ch_client.open_relay_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &deposit,
            &price,
            &999,
            &20,
            &500,
        );
        let open_relay_cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let open_relay_mem = env.cost_estimate().budget().memory_bytes_cost();

        let zero_trace = BytesN::from_array(&env, &[0u8; 32]);
        let sig4 = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch4,
            1,
            60,
            60 * price,
            &zero_trace,
            &resp_h,
        );
        env.cost_estimate().budget().reset_unlimited();
        let relay_closing = ch_client.initiate_relay_close(
            &ch4,
            &1,
            &60,
            &(60 * price),
            &zero_trace,
            &resp_h,
            &sig4,
        );
        let init_relay_cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let init_relay_mem = env.cost_estimate().budget().memory_bytes_cost();
        assert_eq!(relay_closing.status, ChannelStatus::ClosingPending);
        assert_eq!(relay_closing.tier, ChannelTier::UnverifiedRelay);

        env.ledger().set_sequence_number(env.ledger().sequence() + 20);
        env.cost_estimate().budget().reset_unlimited();
        let relay_settled = ch_client.settle_channel(&ch4);
        let settle_relay_cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let settle_relay_mem = env.cost_estimate().budget().memory_bytes_cost();
        assert_eq!(relay_settled.status, ChannelStatus::SettledHonest);
        assert_eq!(token.balance(&ch_contract_id), 0);

        // 8. Measure Tier B `settle_channel` while the token refuses the buyer, then
        //    `claim_unpaid_payout`: the compiled contract must record and later pay the refund.
        let sac = env.register_stellar_asset_contract_v2(token_admin.clone());
        sac.issuer().set_flag(IssuerFlags::RevocableFlag);
        let frozen_token = TokenClient::new(&env, &sac.address());
        let frozen_asset = StellarAssetClient::new(&env, &sac.address());
        frozen_asset.mint(&buyer, &deposit);
        let ch5 = ch_client.open_relay_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &sac.address(),
            &deposit,
            &price,
            &999,
            &20,
            &500,
        );
        let sig5 = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            ch5,
            1,
            60,
            60 * price,
            &zero_trace,
            &resp_h,
        );
        ch_client.initiate_relay_close(
            &ch5,
            &1,
            &60,
            &(60 * price),
            &zero_trace,
            &resp_h,
            &sig5,
        );
        frozen_asset.set_authorized(&buyer, &false);
        env.ledger().set_sequence_number(env.ledger().sequence() + 20);
        env.cost_estimate().budget().reset_unlimited();
        ch_client.settle_channel(&ch5);
        let settle_refused_cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let settle_refused_mem = env.cost_estimate().budget().memory_bytes_cost();
        let refund = deposit - 60 * price;
        assert_eq!(frozen_token.balance(&provider), 60 * price);
        assert_eq!(ch_client.get_unpaid_payout(&ch5, &buyer), refund);
        assert!(ch_client.try_claim_unpaid_payout(&ch5, &buyer).is_err());

        frozen_asset.set_authorized(&buyer, &true);
        env.cost_estimate().budget().reset_unlimited();
        assert_eq!(ch_client.claim_unpaid_payout(&ch5, &buyer), refund);
        let claim_cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let claim_mem = env.cost_estimate().budget().memory_bytes_cost();
        assert_eq!(frozen_token.balance(&ch_contract_id), 0);
        assert_eq!(
            ch_client.try_claim_unpaid_payout(&ch5, &buyer),
            Err(Ok(ChannelError::NoUnpaidPayout))
        );

        std::println!(
            "=== REAL SOROBAN WASMI METERING: mpp_stream_channel.wasm ({} B) + opml_judge.wasm ({} B) ===",
            channel_wasm.len(),
            judge_wasm.len()
        );
        std::println!(
            "[WASMI] open_channel            | cpu={:>10} ({:.2}% cap) | mem={:>9} B",
            open_cpu,
            (open_cpu as f64 / 100_000_000.0) * 100.0,
            open_mem
        );
        std::println!(
            "[WASMI] open_relay_channel      | cpu={:>10} ({:.2}% cap) | mem={:>9} B",
            open_relay_cpu,
            (open_relay_cpu as f64 / 100_000_000.0) * 100.0,
            open_relay_mem
        );
        std::println!(
            "[WASMI] top_up                  | cpu={:>10} ({:.2}% cap) | mem={:>9} B",
            top_up_cpu,
            (top_up_cpu as f64 / 100_000_000.0) * 100.0,
            top_up_mem
        );
        std::println!(
            "[WASMI] verify_voucher_readonly | cpu={:>10} ({:.2}% cap) | mem={:>9} B",
            verify_cpu,
            (verify_cpu as f64 / 100_000_000.0) * 100.0,
            verify_mem
        );
        std::println!(
            "[WASMI] initiate_close          | cpu={:>10} ({:.2}% cap) | mem={:>9} B",
            initiate_cpu,
            (initiate_cpu as f64 / 100_000_000.0) * 100.0,
            initiate_mem
        );
        std::println!(
            "[WASMI] initiate_relay_close    | cpu={:>10} ({:.2}% cap) | mem={:>9} B",
            init_relay_cpu,
            (init_relay_cpu as f64 / 100_000_000.0) * 100.0,
            init_relay_mem
        );
        std::println!(
            "[WASMI] settle_channel (Tier A) | cpu={:>10} ({:.2}% cap) | mem={:>9} B",
            settle_cpu,
            (settle_cpu as f64 / 100_000_000.0) * 100.0,
            settle_mem
        );
        std::println!(
            "[WASMI] settle_channel (Tier B) | cpu={:>10} ({:.2}% cap) | mem={:>9} B",
            settle_relay_cpu,
            (settle_relay_cpu as f64 / 100_000_000.0) * 100.0,
            settle_relay_mem
        );
        std::println!(
            "[WASMI] settle_channel (refused)| cpu={:>10} ({:.2}% cap) | mem={:>9} B",
            settle_refused_cpu,
            (settle_refused_cpu as f64 / 100_000_000.0) * 100.0,
            settle_refused_mem
        );
        std::println!(
            "[WASMI] claim_unpaid_payout     | cpu={:>10} ({:.2}% cap) | mem={:>9} B",
            claim_cpu,
            (claim_cpu as f64 / 100_000_000.0) * 100.0,
            claim_mem
        );
        std::println!(
            "[WASMI] cooperative_close       | cpu={:>10} ({:.2}% cap) | mem={:>9} B",
            coop_cpu,
            (coop_cpu as f64 / 100_000_000.0) * 100.0,
            coop_mem
        );
        std::println!(
            "[WASMI] emergency_refund        | cpu={:>10} ({:.2}% cap) | mem={:>9} B",
            refund_cpu,
            (refund_cpu as f64 / 100_000_000.0) * 100.0,
            refund_mem
        );

        assert!(open_cpu < 100_000_000);
        assert!(open_relay_cpu < 100_000_000);
        assert!(top_up_cpu < 100_000_000);
        assert!(verify_cpu < 100_000_000);
        assert!(initiate_cpu < 100_000_000);
        assert!(init_relay_cpu < 100_000_000);
        assert!(settle_cpu < 100_000_000);
        assert!(settle_relay_cpu < 100_000_000);
        assert!(settle_refused_cpu < 100_000_000);
        assert!(claim_cpu < 100_000_000);
        assert!(coop_cpu < 100_000_000);
        assert!(refund_cpu < 100_000_000);
    }

    #[test]
    fn flow_f_v2_cross_contract_and_cross_network_voucher_replay_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(500);
        env.ledger().set_timestamp(1_766_600_000);

        // Set explicit Network A (Stellar Testnet network_id)
        let net_a = env
            .crypto()
            .sha256(&Bytes::from_slice(&env, b"Test SDF Network ; September 2015"))
            .to_array();
        let net_b = env
            .crypto()
            .sha256(&Bytes::from_slice(
                &env,
                b"Public Global Stellar Network ; September 2015",
            ))
            .to_array();
        env.ledger().set_network_id(net_a);

        let weights_root = BytesN::from_array(&env, &[0x55u8; 32]);
        let (judge_id, _judge, ch_contract_a, client_a, admin, token_id, _token, asset) =
            setup_env_with_judge_and_channel(&env, &weights_root, 100_0000000);

        // Deploy a second independent channel contract instance (Contract B) on the same network
        let ch_contract_b = env.register(MppStreamChannel, (admin.clone(), judge_id.clone()));
        let client_b = MppStreamChannelClient::new(&env, &ch_contract_b);

        let buyer = Address::generate(&env);
        let provider = Address::generate(&env);
        let (buyer_sk, buyer_pk) = keypair_from_seed(&env, [0xD1u8; 32]);
        asset.mint(&buyer, &200_0000000);

        let deposit: i128 = 20_0000000;
        let price: i128 = 100_000;
        let ch_a = client_a.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &deposit,
            &price,
            &20,
            &500,
        );
        let ch_b = client_b.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &deposit,
            &price,
            &20,
            &500,
        );
        assert_eq!(ch_a, 1);
        assert_eq!(ch_b, 1); // Same channel_id = 1, same keypair, different contract!

        let trace_r = BytesN::from_array(&env, &[0xAAu8; 32]);
        let resp_h = BytesN::from_array(&env, &[0xBBu8; 32]);

        // Verify `build_voucher_preimage` inside contract context matches explicit domain helper
        let in_ctx = env.as_contract(&ch_contract_a, || {
            build_voucher_preimage(&env, ch_a, 1, 10, 10 * price, &trace_r, &resp_h).unwrap()
        });
        let contract_a_32 = extract_contract_id_32(&env, &ch_contract_a).unwrap();
        let explicit = build_voucher_preimage_with_domain(
            &env,
            &net_a,
            &contract_a_32,
            ch_a,
            1,
            10,
            10 * price,
            &trace_r,
            &resp_h,
        );
        assert_eq!(in_ctx, explicit);

        // Voucher signed for (Network A, Contract A, channel_id=1)
        let sig_for_a = sign_voucher(
            &env,
            &ch_contract_a,
            &buyer_sk,
            1,
            1,
            10,
            10 * price,
            &trace_r,
            &resp_h,
        );

        // 1. Valid on (Network A, Contract A)
        assert!(client_a.verify_voucher_readonly(
            &1,
            &1,
            &10,
            &(10 * price),
            &trace_r,
            &resp_h,
            &sig_for_a,
        ));

        // 2. Cross-contract replay on (Network A, Contract B) MUST FAIL!
        assert!(client_b
            .try_verify_voucher_readonly(&1, &1, &10, &(10 * price), &trace_r, &resp_h, &sig_for_a)
            .is_err());
        assert!(client_b
            .try_cooperative_close(&1, &1, &10, &(10 * price), &trace_r, &resp_h, &sig_for_a)
            .is_err());

        // 3. Cross-network replay on (Network B, Contract A) MUST FAIL!
        env.ledger().set_network_id(net_b);
        assert!(client_a
            .try_verify_voucher_readonly(&1, &1, &10, &(10 * price), &trace_r, &resp_h, &sig_for_a)
            .is_err());
        assert!(client_a
            .try_cooperative_close(&1, &1, &10, &(10 * price), &trace_r, &resp_h, &sig_for_a)
            .is_err());

        // Re-signing under Network B succeeds on (Network B, Contract A)
        let sig_for_a_net_b = sign_voucher(
            &env,
            &ch_contract_a,
            &buyer_sk,
            1,
            1,
            10,
            10 * price,
            &trace_r,
            &resp_h,
        );
        assert!(client_a.verify_voucher_readonly(
            &1,
            &1,
            &10,
            &(10 * price),
            &trace_r,
            &resp_h,
            &sig_for_a_net_b,
        ));
    }

    #[test]
    fn flow_g_tier_b_unverified_relay_and_cooperative_close_on_closing_pending() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(4_000);
        env.ledger().set_timestamp(1_766_700_000);

        let weights_root = BytesN::from_array(&env, &[0x66u8; 32]);
        let (_judge_id, judge, ch_contract_id, ch_client, _admin, token_id, token, asset) =
            setup_env_with_judge_and_channel(&env, &weights_root, 100_0000000);

        let buyer = Address::generate(&env);
        let provider = Address::generate(&env);
        let (buyer_sk, buyer_pk) = keypair_from_seed(&env, [0xE2u8; 32]);
        asset.mint(&buyer, &300_0000000);
        asset.mint(&provider, &300_0000000);

        let deposit: i128 = 30_0000000;
        let price: i128 = 500_000;
        let zero32 = BytesN::from_array(&env, &[0u8; 32]);
        let prompt_h = BytesN::from_array(&env, &[0x31u8; 32]);
        let resp_h = BytesN::from_array(&env, &[0x32u8; 32]);
        let trace_r = BytesN::from_array(&env, &[0x33u8; 32]);

        // 1. Tier B `open_relay_channel` succeeds even for unregistered `model_slot = 777`
        //    and enforces self-channel / deposit / price / window checks.
        assert_eq!(
            ch_client.try_open_relay_channel(
                &buyer, &buyer_pk, &buyer, &token_id, &deposit, &price, &777, &20, &100,
            ),
            Err(Ok(ChannelError::SelfChannelNotAllowed))
        );
        assert_eq!(
            ch_client.try_open_relay_channel(
                &buyer, &buyer_pk, &provider, &token_id, &0, &price, &777, &20, &100,
            ),
            Err(Ok(ChannelError::InvalidDeposit))
        );
        assert_eq!(
            ch_client.try_open_relay_channel(
                &buyer, &buyer_pk, &provider, &token_id, &deposit, &0, &777, &20, &100,
            ),
            Err(Ok(ChannelError::InvalidPrice))
        );
        assert_eq!(
            ch_client.try_open_relay_channel(
                &buyer, &buyer_pk, &provider, &token_id, &deposit, &price, &777, &0, &100,
            ),
            Err(Ok(ChannelError::InvalidWindow))
        );

        let relay_ch = ch_client.open_relay_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &deposit,
            &price,
            &777,
            &20,
            &50, // expiry = 4050
        );
        let relay_rec = ch_client.get_channel(&relay_ch);
        assert_eq!(relay_rec.tier, ChannelTier::UnverifiedRelay);
        assert_eq!(relay_rec.model_slot, 777);
        assert_eq!(relay_rec.status, ChannelStatus::Open);

        // Open a Tier A channel to verify strict cross-tier rejection
        let opml_ch = ch_client.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &deposit,
            &price,
            &20,
            &100, // expiry = 4100
        );
        assert_eq!(ch_client.get_channel(&opml_ch).tier, ChannelTier::OpmlVerified);

        // 2. Strict tier cross-guards:
        //    - `initiate_close` rejects Tier B (`UnverifiedRelay`) with `InvalidChannelTier`
        //    - `initiate_relay_close` rejects Tier A (`OpmlVerified`) with `InvalidChannelTier`
        let sig_relay = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            relay_ch,
            1,
            10,
            10 * price,
            &zero32,
            &resp_h,
        );
        assert_eq!(
            ch_client.try_initiate_close(
                &relay_ch,
                &1,
                &10,
                &(10 * price),
                &trace_r,
                &resp_h,
                &sig_relay,
                &1,
            ),
            Err(Ok(ChannelError::InvalidChannelTier))
        );

        let sig_opml = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            opml_ch,
            1,
            10,
            10 * price,
            &trace_r,
            &resp_h,
        );
        assert_eq!(
            ch_client.try_initiate_relay_close(
                &opml_ch,
                &1,
                &10,
                &(10 * price),
                &trace_r,
                &resp_h,
                &sig_opml,
            ),
            Err(Ok(ChannelError::InvalidChannelTier))
        );

        // 3. `initiate_relay_close` rejects all-zero `response_hash`
        let sig_zero_resp = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            relay_ch,
            1,
            10,
            10 * price,
            &zero32,
            &zero32,
        );
        assert_eq!(
            ch_client.try_initiate_relay_close(
                &relay_ch,
                &1,
                &10,
                &(10 * price),
                &zero32,
                &zero32,
                &sig_zero_resp,
            ),
            Err(Ok(ChannelError::ZeroCommitmentNotAllowed))
        );

        // 4. `initiate_relay_close` succeeds on Tier B with all-zero `trace_root` & non-zero `response_hash`
        let relay_pending = ch_client.initiate_relay_close(
            &relay_ch,
            &1,
            &10,
            &(10 * price),
            &zero32,
            &resp_h,
            &sig_relay,
        );
        assert_eq!(relay_pending.status, ChannelStatus::ClosingPending);
        assert_eq!(relay_pending.opml_job_id, 0);
        assert_eq!(relay_pending.close_initiated_ledger, 4_000);

        // Blocked before unlock_ledger (4020)
        env.ledger().set_sequence_number(4_019);
        assert_eq!(
            ch_client.try_settle_channel(&relay_ch),
            Err(Ok(ChannelError::ChallengeWindowActive))
        );
        assert_eq!(
            ch_client.try_emergency_refund(&relay_ch),
            Err(Ok(ChannelError::ChannelNotExpired))
        );

        // Even past BOTH expiry (4050) and unlock (4020), `emergency_refund` MUST NOT hijack an
        // honest settleable Tier B payout!
        env.ledger().set_sequence_number(4_055);
        assert_eq!(
            ch_client.try_emergency_refund(&relay_ch),
            Err(Ok(ChannelError::InvalidChannelStatus))
        );

        // Permissionless `settle_channel` settles Tier B directly without calling `opml-judge`!
        let provider_before = token.balance(&provider);
        let buyer_before = token.balance(&buyer);
        let relay_settled = ch_client.settle_channel(&relay_ch);
        assert_eq!(relay_settled.status, ChannelStatus::SettledHonest);
        assert_eq!(relay_settled.opml_job_id, 0);
        assert_eq!(token.balance(&provider), provider_before + 10 * price);
        assert_eq!(token.balance(&buyer), buyer_before + (deposit - 10 * price));

        // 5. `cooperative_close` succeeds on `ClosingPending` (Tier B) with SAME voucher_seq (early settle!)
        let relay_ch2 = ch_client.open_relay_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &deposit,
            &price,
            &778,
            &20,
            &100,
        );
        let sig_r2_seq3 = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            relay_ch2,
            3,
            12,
            12 * price,
            &zero32,
            &resp_h,
        );
        ch_client.initiate_relay_close(
            &relay_ch2,
            &3,
            &12,
            &(12 * price),
            &zero32,
            &resp_h,
            &sig_r2_seq3,
        );
        // Stale seq 2 (< 3) rejected even on cooperative_close
        let sig_r2_seq2 = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            relay_ch2,
            2,
            8,
            8 * price,
            &zero32,
            &resp_h,
        );
        assert_eq!(
            ch_client.try_cooperative_close(
                &relay_ch2,
                &2,
                &8,
                &(8 * price),
                &zero32,
                &resp_h,
                &sig_r2_seq2,
            ),
            Err(Ok(ChannelError::InvalidVoucherSeq))
        );
        // Same seq 3 settles immediately during the challenge window!
        let p_before = token.balance(&provider);
        let b_before = token.balance(&buyer);
        let coop_relay = ch_client.cooperative_close(
            &relay_ch2,
            &3,
            &12,
            &(12 * price),
            &zero32,
            &resp_h,
            &sig_r2_seq3,
        );
        assert_eq!(coop_relay.status, ChannelStatus::SettledHonest);
        assert_eq!(token.balance(&provider), p_before + 12 * price);
        assert_eq!(token.balance(&buyer), b_before + (deposit - 12 * price));
        assert_eq!(
            ch_client.try_settle_channel(&relay_ch2),
            Err(Ok(ChannelError::InvalidChannelStatus))
        );

        // 6. `cooperative_close` also succeeds on `ClosingPending` (Tier A) with a HIGHER voucher_seq!
        let job_id = judge.submit_inference(
            &provider,
            &DEEPSEEK_MODEL_SLOT,
            &prompt_h,
            &resp_h,
            &trace_r,
            &150_0000000,
        );
        ch_client.initiate_close(
            &opml_ch,
            &1,
            &10,
            &(10 * price),
            &trace_r,
            &resp_h,
            &sig_opml,
            &job_id,
        );
        let sig_opml_seq2 = sign_voucher(
            &env,
            &ch_contract_id,
            &buyer_sk,
            opml_ch,
            2,
            15,
            15 * price,
            &trace_r,
            &resp_h,
        );
        let p_before2 = token.balance(&provider);
        let b_before2 = token.balance(&buyer);
        let coop_opml = ch_client.cooperative_close(
            &opml_ch,
            &2,
            &15,
            &(15 * price),
            &trace_r,
            &resp_h,
            &sig_opml_seq2,
        );
        assert_eq!(coop_opml.status, ChannelStatus::SettledHonest);
        assert_eq!(coop_opml.voucher_seq, 2);
        assert_eq!(coop_opml.claimed_tokens, 15);
        assert_eq!(coop_opml.opml_job_id, job_id);
        assert_eq!(token.balance(&provider), p_before2 + 15 * price);
        assert_eq!(token.balance(&buyer), b_before2 + (deposit - 15 * price));

        // 7. Expired `Open` Tier B relay channel still recovers 100% via `emergency_refund`!
        let relay_exp = ch_client.open_relay_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &deposit,
            &price,
            &779,
            &20,
            &10,
        );
        env.ledger().set_sequence_number(env.ledger().sequence() + 10);
        let b_before3 = token.balance(&buyer);
        let refunded = ch_client.emergency_refund(&relay_exp);
        assert_eq!(refunded.status, ChannelStatus::ExpiredRefunded);
        assert_eq!(token.balance(&buyer), b_before3 + deposit);
        assert_eq!(token.balance(&ch_contract_id), 0);
    }

    // ---- Independent payouts ---------------------------------------------------------------

    #[contracterror]
    #[derive(Copy, Clone, Debug, Eq, PartialEq)]
    #[repr(u32)]
    enum MockTokenError {
        InsufficientBalance = 10,
        PayeeRefused = 13,
    }

    /// What `MockToken` does when asked to credit an address.
    #[contracttype]
    #[derive(Copy, Clone, Debug, Eq, PartialEq)]
    #[repr(u32)]
    enum Credit {
        Accept = 0,
        /// Fail with a contract error, as the Stellar asset contract does without a trustline.
        Refuse = 1,
        /// Trap, which the caller sees as a host-level error.
        Trap = 2,
    }

    #[contracttype]
    enum MockTokenKey {
        Balance(Address),
        Credit(Address),
    }

    /// Token with real balances whose treatment of each payee can be switched.
    #[contract]
    struct MockToken;

    #[contractimpl]
    impl MockToken {
        pub fn balance(env: Env, id: Address) -> i128 {
            let key = MockTokenKey::Balance(id);
            env.storage().persistent().get(&key).unwrap_or(0)
        }

        pub fn mint(env: Env, to: Address, amount: i128) {
            let new = Self::balance(env.clone(), to.clone()) + amount;
            env.storage()
                .persistent()
                .set(&MockTokenKey::Balance(to), &new);
        }

        pub fn set_credit(env: Env, to: Address, credit: Credit) {
            env.storage()
                .persistent()
                .set(&MockTokenKey::Credit(to), &credit);
        }

        pub fn transfer(
            env: Env,
            from: Address,
            to: Address,
            amount: i128,
        ) -> Result<(), MockTokenError> {
            from.require_auth();
            let store = env.storage().persistent();
            match store.get(&MockTokenKey::Credit(to.clone())) {
                Some(Credit::Refuse) => return Err(MockTokenError::PayeeRefused),
                Some(Credit::Trap) => panic!("mock token trapped"),
                Some(Credit::Accept) | None => {}
            }
            let left = Self::balance(env.clone(), from.clone()) - amount;
            if left < 0 {
                return Err(MockTokenError::InsufficientBalance);
            }
            store.set(&MockTokenKey::Balance(from), &left);
            Self::mint(env, to, amount);
            Ok(())
        }
    }

    const PAY_DEPOSIT: i128 = 1_0000000;
    const PAY_PRICE: i128 = 100;
    const PAY_TOKENS: u64 = 30_000;
    const PAY_CLAIMED: i128 = PAY_TOKENS as i128 * PAY_PRICE;
    const PAY_REFUND: i128 = PAY_DEPOSIT - PAY_CLAIMED;
    const PAY_WINDOW: u32 = 20;

    /// Tier B channels between one buyer and one provider, paid in a token of the test's choice.
    struct Payouts {
        env: Env,
        contract: Address,
        ch: MppStreamChannelClient<'static>,
        token: TokenClient<'static>,
        buyer: Address,
        provider: Address,
        buyer_sk: SigningKey,
        buyer_pk: BytesN<32>,
    }

    impl Payouts {
        fn new(env: Env, token_id: &Address, buyer: Address, provider: Address) -> Self {
            env.mock_all_auths();
            env.ledger().set_sequence_number(1_000);
            env.ledger().set_timestamp(1_766_800_000);
            // Tier B never calls the judge.
            let no_judge = Address::generate(&env);
            let contract = env.register(MppStreamChannel, (Address::generate(&env), no_judge));
            let (buyer_sk, buyer_pk) = keypair_from_seed(&env, [0x5Au8; 32]);
            Payouts {
                ch: MppStreamChannelClient::new(&env, &contract),
                token: TokenClient::new(&env, token_id),
                env,
                contract,
                buyer,
                provider,
                buyer_sk,
                buyer_pk,
            }
        }

        /// Paid in `MockToken`, with a buyer who can afford several deposits.
        fn with_mock_token() -> Self {
            let env = Env::default();
            let token_id = env.register(MockToken, ());
            let (buyer, provider) = (Address::generate(&env), Address::generate(&env));
            MockTokenClient::new(&env, &token_id).mint(&buyer, &(10 * PAY_DEPOSIT));
            Self::new(env, &token_id, buyer, provider)
        }

        fn credit(&self, who: &Address, credit: Credit) {
            MockTokenClient::new(&self.env, &self.token.address).set_credit(who, &credit);
        }

        fn open(&self) -> u64 {
            self.ch.open_relay_channel(
                &self.buyer,
                &self.buyer_pk,
                &self.provider,
                &self.token.address,
                &PAY_DEPOSIT,
                &PAY_PRICE,
                &777,
                &PAY_WINDOW,
                &500,
            )
        }

        fn voucher(&self, channel_id: u64) -> (BytesN<32>, BytesN<32>, BytesN<64>) {
            let trace = BytesN::from_array(&self.env, &[0u8; 32]);
            let response = BytesN::from_array(&self.env, &[0x42u8; 32]);
            let sig = sign_voucher(
                &self.env,
                &self.contract,
                &self.buyer_sk,
                channel_id,
                1,
                PAY_TOKENS,
                PAY_CLAIMED,
                &trace,
                &response,
            );
            (trace, response, sig)
        }

        fn close(&self, channel_id: u64) {
            let (trace, response, sig) = self.voucher(channel_id);
            self.ch.initiate_relay_close(
                &channel_id,
                &1,
                &PAY_TOKENS,
                &PAY_CLAIMED,
                &trace,
                &response,
                &sig,
            );
            let now = self.env.ledger().sequence();
            self.env.ledger().set_sequence_number(now + PAY_WINDOW);
        }

        /// A channel whose challenge window has passed: anyone may settle it.
        fn settleable(&self) -> u64 {
            let channel_id = self.open();
            self.close(channel_id);
            channel_id
        }

        /// `(provider, buyer)` amounts recorded as unpaid.
        fn unpaid(&self, channel_id: u64) -> (i128, i128) {
            (
                self.ch.get_unpaid_payout(&channel_id, &self.provider),
                self.ch.get_unpaid_payout(&channel_id, &self.buyer),
            )
        }

        /// `(provider, buyer, contract)` token balances.
        fn balances(&self) -> (i128, i128, i128) {
            (
                self.token.balance(&self.provider),
                self.token.balance(&self.buyer),
                self.token.balance(&self.contract),
            )
        }

        fn status(&self, channel_id: u64) -> ChannelStatus {
            self.ch.get_channel(&channel_id).status
        }

        /// Topic names of the channel contract's events in the last call.
        fn events(&self) -> AllocVec<std::string::String> {
            use soroban_sdk::xdr::{ContractEventBody, ScVal};
            let events = self.env.events().all().filter_by_contract(&self.contract);
            let name = |e: &soroban_sdk::xdr::ContractEvent| {
                let ContractEventBody::V0(body) = &e.body;
                match &body.topics[0] {
                    ScVal::Symbol(s) => s.to_utf8_string_lossy(),
                    other => panic!("unexpected topic {other:?}"),
                }
            };
            events.events().iter().map(name).collect()
        }
    }

    #[test]
    fn refusing_client_cannot_block_the_providers_payout() {
        let p = Payouts::with_mock_token();
        let id = p.settleable();
        let buyer_before = p.token.balance(&p.buyer);
        p.credit(&p.buyer, Credit::Refuse);

        let settled = p.ch.settle_channel(&id);
        assert_eq!(
            p.events(),
            ["unpaid_payout_recorded", "channel_settled_honest"]
        );
        assert_eq!(settled.status, ChannelStatus::SettledHonest);
        assert_eq!(p.ch.get_channel(&id), settled);
        assert_eq!(p.balances(), (PAY_CLAIMED, buyer_before, PAY_REFUND));
        assert_eq!(p.unpaid(id), (0, PAY_REFUND));
    }

    #[test]
    fn refusing_provider_cannot_block_the_clients_refund() {
        let p = Payouts::with_mock_token();
        let id = p.settleable();
        let buyer_before = p.token.balance(&p.buyer);
        p.credit(&p.provider, Credit::Refuse);

        assert_eq!(
            p.ch.settle_channel(&id).status,
            ChannelStatus::SettledHonest
        );
        assert_eq!(p.balances(), (0, buyer_before + PAY_REFUND, PAY_CLAIMED));
        assert_eq!(p.unpaid(id), (PAY_CLAIMED, 0));
    }

    #[test]
    fn both_sides_refusing_records_both_amounts() {
        let p = Payouts::with_mock_token();
        let id = p.settleable();
        let buyer_before = p.token.balance(&p.buyer);
        p.credit(&p.buyer, Credit::Refuse);
        p.credit(&p.provider, Credit::Refuse);

        assert_eq!(
            p.ch.settle_channel(&id).status,
            ChannelStatus::SettledHonest
        );
        assert_eq!(p.balances(), (0, buyer_before, PAY_DEPOSIT));
        assert_eq!(p.unpaid(id), (PAY_CLAIMED, PAY_REFUND));

        // Each side is claimed on its own.
        p.credit(&p.provider, Credit::Accept);
        assert_eq!(p.ch.claim_unpaid_payout(&id, &p.provider), PAY_CLAIMED);
        assert_eq!(p.unpaid(id), (0, PAY_REFUND));
        assert!(p.ch.try_claim_unpaid_payout(&id, &p.buyer).is_err());
        p.credit(&p.buyer, Credit::Accept);
        assert_eq!(p.ch.claim_unpaid_payout(&id, &p.buyer), PAY_REFUND);
        assert_eq!(p.balances(), (PAY_CLAIMED, buyer_before + PAY_REFUND, 0));
    }

    #[test]
    fn unpaid_payout_is_claimed_exactly_once_and_only_after_the_token_accepts() {
        let p = Payouts::with_mock_token();
        let id = p.settleable();
        let buyer_before = p.token.balance(&p.buyer);
        p.credit(&p.buyer, Credit::Refuse);
        p.ch.settle_channel(&id);
        use soroban_sdk::testutils::storage::Persistent as _;
        let ttl = p.env.as_contract(&p.contract, || {
            let key = DataKey::UnpaidPayout(id, p.buyer.clone());
            p.env.storage().persistent().get_ttl(&key)
        });
        assert_eq!(ttl, PERSISTENT_TTL_EXTEND_TO);

        // Claims are permissionless, so no authorization is needed from here on.
        p.env.set_auths(&[]);
        for _ in 0..2 {
            assert!(p.ch.try_claim_unpaid_payout(&id, &p.buyer).is_err());
            assert_eq!(p.unpaid(id), (0, PAY_REFUND));
            assert_eq!(p.balances(), (PAY_CLAIMED, buyer_before, PAY_REFUND));
        }

        p.credit(&p.buyer, Credit::Accept);
        assert_eq!(p.ch.claim_unpaid_payout(&id, &p.buyer), PAY_REFUND);
        assert_eq!(p.events(), ["unpaid_payout_claimed"]);
        let paid = (PAY_CLAIMED, buyer_before + PAY_REFUND, 0);
        assert_eq!(p.balances(), paid);
        assert_eq!(p.unpaid(id), (0, 0));

        assert_eq!(
            p.ch.try_claim_unpaid_payout(&id, &p.buyer),
            Err(Ok(ChannelError::NoUnpaidPayout))
        );
        assert_eq!(p.balances(), paid);
    }

    #[test]
    fn claim_for_anyone_but_the_recorded_payee_pays_nothing() {
        let p = Payouts::with_mock_token();
        let id = p.settleable();
        p.credit(&p.buyer, Credit::Refuse);
        p.ch.settle_channel(&id);
        p.credit(&p.buyer, Credit::Accept);
        let before = p.balances();

        let stranger = Address::generate(&p.env);
        // The provider was already paid, and channel 99 does not exist.
        for (channel_id, payee) in [(id, &stranger), (id, &p.provider), (99, &p.buyer)] {
            assert_eq!(p.ch.get_unpaid_payout(&channel_id, payee), 0);
            assert_eq!(
                p.ch.try_claim_unpaid_payout(&channel_id, payee),
                Err(Ok(ChannelError::NoUnpaidPayout))
            );
        }
        assert_eq!(p.token.balance(&stranger), 0);
        assert_eq!(p.balances(), before);
        assert_eq!(p.unpaid(id), (0, PAY_REFUND));
    }

    #[test]
    fn unpaid_payout_of_one_channel_never_touches_another_channels_deposit() {
        let p = Payouts::with_mock_token();
        let first = p.settleable();
        let second = p.open();
        p.credit(&p.buyer, Credit::Refuse);
        p.ch.settle_channel(&first);
        p.credit(&p.buyer, Credit::Accept);
        assert_eq!(p.token.balance(&p.contract), PAY_REFUND + PAY_DEPOSIT);

        // Same buyer and token, but the second channel owes nothing yet.
        assert_eq!(
            p.ch.try_claim_unpaid_payout(&second, &p.buyer),
            Err(Ok(ChannelError::NoUnpaidPayout))
        );
        assert_eq!(p.ch.claim_unpaid_payout(&first, &p.buyer), PAY_REFUND);
        assert!(p.ch.try_claim_unpaid_payout(&first, &p.buyer).is_err());
        assert_eq!(p.token.balance(&p.contract), PAY_DEPOSIT);
        assert_eq!(p.ch.get_channel(&second).deposit, PAY_DEPOSIT);

        // The other order: settling the second channel leaves the first one's record funded.
        let third = p.open();
        p.close(second);
        p.credit(&p.buyer, Credit::Refuse);
        p.ch.settle_channel(&second);
        p.credit(&p.buyer, Credit::Accept);
        p.close(third);
        p.ch.settle_channel(&third);
        assert_eq!(p.token.balance(&p.contract), PAY_REFUND);
        assert_eq!(p.unpaid(second), (0, PAY_REFUND));
        assert_eq!(p.ch.claim_unpaid_payout(&second, &p.buyer), PAY_REFUND);
        assert_eq!(
            p.balances(),
            (3 * PAY_CLAIMED, 10 * PAY_DEPOSIT - 3 * PAY_CLAIMED, 0)
        );
    }

    #[test]
    fn host_level_transfer_failure_reverts_the_whole_settlement() {
        let p = Payouts::with_mock_token();
        let id = p.settleable();
        let before = p.balances();
        // With the client trapping, the provider's transfer has already succeeded in this call.
        for who in [&p.buyer, &p.provider] {
            p.credit(who, Credit::Trap);
            assert_eq!(
                p.ch.try_settle_channel(&id),
                Err(Ok(ChannelError::TokenTransferFailed))
            );
            assert_eq!(p.balances(), before);
            assert_eq!(p.unpaid(id), (0, 0));
            assert_eq!(p.status(id), ChannelStatus::ClosingPending);
            p.credit(who, Credit::Accept);
        }

        // A refusal on one side does not excuse a host-level failure on the other.
        p.credit(&p.provider, Credit::Refuse);
        p.credit(&p.buyer, Credit::Trap);
        assert_eq!(
            p.ch.try_settle_channel(&id),
            Err(Ok(ChannelError::TokenTransferFailed))
        );
        assert_eq!((p.balances(), p.unpaid(id)), (before, (0, 0)));
    }

    #[test]
    fn cooperative_close_pays_the_provider_when_the_client_refuses() {
        let p = Payouts::with_mock_token();
        let id = p.open();
        let buyer_before = p.token.balance(&p.buyer);
        p.credit(&p.buyer, Credit::Refuse);

        let (trace, response, sig) = p.voucher(id);
        let settled =
            p.ch.cooperative_close(&id, &1, &PAY_TOKENS, &PAY_CLAIMED, &trace, &response, &sig);
        assert_eq!(settled.status, ChannelStatus::SettledHonest);
        assert_eq!(p.balances(), (PAY_CLAIMED, buyer_before, PAY_REFUND));
        assert_eq!(p.unpaid(id), (0, PAY_REFUND));
        p.credit(&p.buyer, Credit::Accept);
        assert_eq!(p.ch.claim_unpaid_payout(&id, &p.buyer), PAY_REFUND);
        assert_eq!(p.balances(), (PAY_CLAIMED, buyer_before + PAY_REFUND, 0));
    }

    /// Tier A takes the same path, with the real judge holding the worker's stake.
    #[test]
    fn tier_a_settlement_pays_the_provider_past_a_refusing_client() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(1_000);
        env.ledger().set_timestamp(1_766_800_000);
        let weights_root = BytesN::from_array(&env, &[0x66u8; 32]);
        let (_, judge, contract, ch, _, _, _, judge_asset) =
            setup_env_with_judge_and_channel(&env, &weights_root, 100_0000000);
        let token_id = env.register(MockToken, ());
        let token = MockTokenClient::new(&env, &token_id);
        let (buyer, provider) = (Address::generate(&env), Address::generate(&env));
        let (buyer_sk, buyer_pk) = keypair_from_seed(&env, [0x5Bu8; 32]);
        token.mint(&buyer, &PAY_DEPOSIT);
        judge_asset.mint(&provider, &100_0000000);

        let id = ch.open_channel(
            &buyer,
            &buyer_pk,
            &provider,
            &token_id,
            &DEEPSEEK_MODEL_SLOT,
            &PAY_DEPOSIT,
            &PAY_PRICE,
            &PAY_WINDOW,
            &500,
        );
        let [prompt, response, trace] =
            [0x31u8, 0x32, 0x33].map(|b| BytesN::from_array(&env, &[b; 32]));
        let job_id = judge.submit_inference(
            &provider,
            &DEEPSEEK_MODEL_SLOT,
            &prompt,
            &response,
            &trace,
            &100_0000000,
        );
        let sig = sign_voucher(
            &env,
            &contract,
            &buyer_sk,
            id,
            1,
            PAY_TOKENS,
            PAY_CLAIMED,
            &trace,
            &response,
        );
        ch.initiate_close(
            &id,
            &1,
            &PAY_TOKENS,
            &PAY_CLAIMED,
            &trace,
            &response,
            &sig,
            &job_id,
        );
        token.set_credit(&buyer, &Credit::Refuse);
        env.ledger().set_sequence_number(1_000 + PAY_WINDOW);

        assert_eq!(ch.settle_channel(&id).status, ChannelStatus::SettledHonest);
        assert_eq!(token.balance(&provider), PAY_CLAIMED);
        assert_eq!(token.balance(&contract), PAY_REFUND);
        assert_eq!(ch.get_unpaid_payout(&id, &buyer), PAY_REFUND);
    }

    /// Payments in the real Stellar asset contract, to classic accounts and to contracts.
    mod real_token {
        use super::*;
        use alloc::rc::Rc;
        use soroban_sdk::testutils::StellarAssetContract;
        use soroban_sdk::{xdr, Error, String as SorobanString};

        const PROVIDER_G: &str = "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV";
        const NO_LIMIT: i64 = i64::MAX;
        const AUTHORIZED: u32 = xdr::TrustLineFlags::AuthorizedFlag as u32;

        // Error codes of the Stellar asset contract.
        const BALANCE_ERROR: u32 = 10;
        const BALANCE_DEAUTHORIZED: u32 = 11;
        const TRUSTLINE_MISSING: u32 = 13;

        fn classic_account(env: &Env) -> (Address, xdr::AccountId) {
            let address = Address::from_string(&SorobanString::from_str(env, PROVIDER_G));
            let xdr::ScAddress::Account(id) = xdr::ScAddress::from(&address) else {
                panic!("not a classic account");
            };
            (address, id)
        }

        /// Create or replace the account's trustline to the asset, as `changeTrust` would.
        fn put_trustline(
            env: &Env,
            sac: &StellarAssetContract,
            account_id: &xdr::AccountId,
            limit: i64,
            flags: u32,
        ) {
            let xdr::Asset::CreditAlphanum4(asset) = sac.asset() else {
                panic!("unexpected test asset");
            };
            let asset = xdr::TrustLineAsset::CreditAlphanum4(asset);
            let key = xdr::LedgerKey::Trustline(xdr::LedgerKeyTrustLine {
                account_id: account_id.clone(),
                asset: asset.clone(),
            });
            let entry = xdr::LedgerEntry {
                last_modified_ledger_seq: 0,
                data: xdr::LedgerEntryData::Trustline(xdr::TrustLineEntry {
                    account_id: account_id.clone(),
                    asset,
                    balance: 0,
                    limit,
                    flags,
                    ext: xdr::TrustLineEntryExt::V0,
                }),
                ext: xdr::LedgerEntryExt::V0,
            };
            env.host()
                .add_ledger_entry(&Rc::new(key), &Rc::new(entry), None)
                .unwrap();
        }

        /// The error the channel contract gets from the token when it pays `payee`.
        fn refusal(p: &Payouts, payee: &Address) -> Error {
            p.env.as_contract(&p.contract, || {
                match p.token.try_transfer(&p.contract, payee, &1) {
                    Err(Ok(e)) => e,
                    other => panic!("expected a refusal, got {other:?}"),
                }
            })
        }

        #[test]
        fn classic_provider_that_cannot_receive_is_recorded_and_paid_later() {
            type Break = fn(&Env, &StellarAssetContract, &xdr::AccountId);
            let cases: [(&str, u32, Break); 3] = [
                ("no trustline", TRUSTLINE_MISSING, |_, _, _| {}),
                (
                    "deauthorized trustline",
                    BALANCE_DEAUTHORIZED,
                    |env, sac, id| put_trustline(env, sac, id, NO_LIMIT, 0),
                ),
                ("full trustline", BALANCE_ERROR, |env, sac, id| {
                    put_trustline(env, sac, id, 0, AUTHORIZED)
                }),
            ];
            for (name, code, break_trustline) in cases {
                let env = Env::default();
                env.mock_all_auths();
                let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
                let buyer = Address::generate(&env);
                let (provider, account_id) = classic_account(&env);
                StellarAssetClient::new(&env, &sac.address()).mint(&buyer, &PAY_DEPOSIT);
                break_trustline(&env, &sac, &account_id);
                let p = Payouts::new(env, &sac.address(), buyer, provider);
                let id = p.settleable();

                let error = refusal(&p, &p.provider);
                std::println!("[REAL SAC] {name}: {error:?}");
                assert_eq!(error, Error::from_contract_error(code), "{name}");

                let settled = p.ch.settle_channel(&id);
                assert_eq!(settled.status, ChannelStatus::SettledHonest, "{name}");
                assert_eq!(p.unpaid(id), (PAY_CLAIMED, 0), "{name}");
                assert_eq!(p.token.balance(&p.buyer), PAY_REFUND, "{name}");
                assert_eq!(p.token.balance(&p.contract), PAY_CLAIMED, "{name}");
                assert!(p.ch.try_claim_unpaid_payout(&id, &p.provider).is_err());
                assert_eq!(p.unpaid(id), (PAY_CLAIMED, 0), "{name}");

                put_trustline(&p.env, &sac, &account_id, NO_LIMIT, AUTHORIZED);
                assert_eq!(p.ch.claim_unpaid_payout(&id, &p.provider), PAY_CLAIMED);
                assert_eq!(p.balances(), (PAY_CLAIMED, PAY_REFUND, 0), "{name}");
                assert_eq!(p.unpaid(id), (0, 0), "{name}");
            }
        }

        #[test]
        fn deauthorized_client_cannot_block_the_provider() {
            let env = Env::default();
            env.mock_all_auths();
            let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
            sac.issuer().set_flag(IssuerFlags::RevocableFlag);
            let asset = StellarAssetClient::new(&env, &sac.address());
            let (buyer, provider) = (Address::generate(&env), Address::generate(&env));
            asset.mint(&buyer, &PAY_DEPOSIT);
            let p = Payouts::new(env.clone(), &sac.address(), buyer, provider);
            let id = p.settleable();
            asset.set_authorized(&p.buyer, &false);

            let error = refusal(&p, &p.buyer);
            std::println!("[REAL SAC] deauthorized holder: {error:?}");
            assert_eq!(error, Error::from_contract_error(BALANCE_DEAUTHORIZED));

            p.ch.settle_channel(&id);
            assert_eq!(p.balances(), (PAY_CLAIMED, 0, PAY_REFUND));
            assert_eq!(p.unpaid(id), (0, PAY_REFUND));
            assert!(p.ch.try_claim_unpaid_payout(&id, &p.buyer).is_err());
            asset.set_authorized(&p.buyer, &true);
            assert_eq!(p.ch.claim_unpaid_payout(&id, &p.buyer), PAY_REFUND);
            assert_eq!(p.balances(), (PAY_CLAIMED, PAY_REFUND, 0));
        }

        #[contract]
        struct DepthRelay;

        #[contractimpl]
        impl DepthRelay {
            pub fn settle(
                env: Env,
                mut chain: Vec<Address>,
                contract: Address,
                channel_id: u64,
            ) -> u32 {
                match chain.pop_front() {
                    Some(next) => {
                        DepthRelayClient::new(&env, &next).settle(&chain, &contract, &channel_id)
                    }
                    None => match MppStreamChannelClient::new(&env, &contract)
                        .try_settle_channel(&channel_id)
                    {
                        Ok(_) => 0,
                        Err(Ok(e)) => e as u32,
                        Err(Err(_)) => u32::MAX,
                    },
                }
            }
        }

        /// Near the host call-depth limit the token call fails with a recoverable host error. If
        /// that read as a refusal, anyone could withhold both payouts of a healthy channel.
        #[test]
        fn exhausted_call_depth_cannot_fake_a_refusal() {
            // 100 nested native frames need more than the default 2 MiB test stack.
            std::thread::Builder::new()
                .stack_size(256 << 20)
                .spawn(|| {
                    let env = Env::default();
                    env.mock_all_auths();
                    let (token_id, _, asset) = setup_sac(&env, &Address::generate(&env));
                    let (buyer, provider) = (Address::generate(&env), Address::generate(&env));
                    asset.mint(&buyer, &PAY_DEPOSIT);
                    let p = Payouts::new(env.clone(), &token_id, buyer, provider);
                    let id = p.settleable();
                    let relays: AllocVec<Address> =
                        (0..100).map(|_| p.env.register(DepthRelay, ())).collect();

                    // Settling needs no authorization. Only the call depth may stop it, not the budget.
                    p.env.set_auths(&[]);
                    p.env.cost_estimate().disable_resource_limits();
                    p.env.cost_estimate().budget().reset_unlimited();
                    let mut seen = AllocVec::new();
                    for depth in (90..=100).rev() {
                        let chain = Vec::from_slice(&p.env, &relays[1..depth]);
                        let result = DepthRelayClient::new(&p.env, &relays[0]).try_settle(
                            &chain,
                            &p.contract,
                            &id,
                        );
                        let result = result.ok().map(|r| r.unwrap());
                        seen.push(result);
                        assert_eq!(p.unpaid(id), (0, 0), "{seen:?}");
                        if result == Some(0) {
                            break;
                        }
                        assert_eq!(p.status(id), ChannelStatus::ClosingPending);
                        assert_eq!(p.balances(), (0, 0, PAY_DEPOSIT));
                    }
                    // One frame short of the token, the settlement reverts; one fewer, it pays.
                    assert!(
                        seen.ends_with(&[Some(ChannelError::TokenTransferFailed as u32), Some(0)]),
                        "{seen:?}"
                    );
                    assert_eq!(p.balances(), (PAY_CLAIMED, PAY_REFUND, 0));
                })
                .unwrap()
                .join()
                .unwrap();
        }
    }
}
