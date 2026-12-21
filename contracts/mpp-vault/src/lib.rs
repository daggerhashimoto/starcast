#![no_std]
#![cfg_attr(target_family = "wasm", forbid(unsafe_code))]
#![cfg_attr(not(target_family = "wasm"), deny(unsafe_code))]

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, token,
    xdr::{ScErrorType, ToXdr},
    Address, Bytes, BytesN, Env, Error, I256,
};

/// Extend persistent storage when remaining TTL falls below ~5.8 days (at ~5s/ledger).
const PERSISTENT_TTL_THRESHOLD: u32 = 100_000;
/// Target persistent TTL (~30 days at ~5s/ledger, clamped to network `max_ttl`).
const PERSISTENT_TTL_EXTEND_TO: u32 = 518_400;

/// Domain tag of the Router-signed lease ticket (`STARCAST_VLT_LS1`).
pub const LEASE_DOMAIN_TAG: &[u8; 16] = b"STARCAST_VLT_LS1";
/// Fixed big-endian `STARCAST_VLT_LS1` preimage length.
pub const LEASE_PREIMAGE_LEN: usize = 152;
/// Domain tag of the buyer-signed cumulative vault voucher (`STARCAST_VLT_VC1`).
pub const VOUCHER_DOMAIN_TAG: &[u8; 16] = b"STARCAST_VLT_VC1";
/// Fixed big-endian `STARCAST_VLT_VC1` preimage length.
pub const VOUCHER_PREIMAGE_LEN: usize = 224;
/// Domain tag of the Router-signed instant-withdraw ticket (`STARCAST_VLT_WD1`).
pub const WITHDRAW_DOMAIN_TAG: &[u8; 16] = b"STARCAST_VLT_WD1";
/// Fixed big-endian `STARCAST_VLT_WD1` preimage length.
pub const WITHDRAW_PREIMAGE_LEN: usize = 116;
/// Domain tag of the off-chain provider lease release (`STARCAST_VLT_RL1`).
pub const RELEASE_DOMAIN_TAG: &[u8; 16] = b"STARCAST_VLT_RL1";
/// Fixed big-endian `STARCAST_VLT_RL1` preimage length.
pub const RELEASE_PREIMAGE_LEN: usize = 144;

/// Upper bound on `protocol_fee_bps` (10%).
pub const MAX_PROTOCOL_FEE_BPS: u32 = 1_000;
const BPS_DENOMINATOR: i32 = 10_000;

/// Exact 8-byte XDR prefix for `ScVal::Address(ScAddress::Contract(Hash(32B)))`:
/// `SCV_ADDRESS (18)` || `SC_ADDRESS_TYPE_CONTRACT (1)`.
const SCVAL_CONTRACT_ADDR_XDR_PREFIX: [u8; 8] = [0, 0, 0, 18, 0, 0, 0, 1];
/// Exact XDR byte length of `ScVal::Address(ScAddress::Contract(Hash(32B)))`.
const SCVAL_CONTRACT_ADDR_XDR_LEN: usize = 40;

/// `opml_judge::JudgeError::JobNotFound`.
const JUDGE_ERR_JOB_NOT_FOUND: u32 = 5;
/// `opml_judge::JudgeError::DisputeNotFound`.
const JUDGE_ERR_DISPUTE_NOT_FOUND: u32 = 7;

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
    fn get_job(env: Env, job_id: u64) -> InferenceJob;
    fn get_dispute(env: Env, job_id: u64) -> DisputeState;
    fn is_trace_slashed(env: Env, model_slot: u32, trace_root: BytesN<32>) -> bool;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum VaultError {
    NotInitialized = 1,
    InvalidConfig = 2,
    InvalidSignerKey = 3,
    InvalidDeposit = 4,
    InvalidWindow = 5,
    VaultNotFound = 6,
    InvalidVaultStatus = 7,
    ClaimNotFound = 8,
    ClaimAlreadyExists = 9,
    InvalidClaimStatus = 10,
    InvalidVoucherSeq = 11,
    InvalidClaimAmount = 12,
    AmountExceedsLeaseCap = 13,
    AmountExceedsAvailable = 14,
    InvalidLeaseTier = 15,
    InvalidLeaseTerms = 16,
    LeaseExceedsMaxTtl = 17,
    LeaseExpired = 18,
    LeaseExceedsExitWindow = 19,
    LeaseNotExpired = 20,
    InvalidRouterSigner = 21,
    SelfLeaseNotAllowed = 22,
    ZeroCommitmentNotAllowed = 23,
    JobNotFound = 24,
    JobWorkerMismatch = 25,
    JobModelMismatch = 26,
    JobTraceMismatch = 27,
    JobResponseMismatch = 28,
    JobAlreadySlashed = 29,
    JobAlreadyFinalized = 30,
    JobAlreadyUsed = 31,
    TraceAlreadySlashed = 32,
    JudgeWindowTooShort = 33,
    ChallengeWindowActive = 34,
    DisputeInProgress = 35,
    ClaimNotStalled = 36,
    InvalidWithdrawNonce = 37,
    InvalidWithdrawAmount = 38,
    WithdrawTicketExpired = 39,
    ExitNotUnlocked = 40,
    PendingClaimsExist = 41,
    // The token contract refused to credit the provider (e.g. missing or frozen trustline).
    PayoutRefused = 42,
    // A judge or token call failed for a reason other than an explicit contract error.
    ExternalCallFailed = 43,
    InvalidContractAddress = 44,
    ArithmeticOverflow = 45,
    SolvencyViolation = 46,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultConfig {
    pub admin: Address,
    pub opml_judge: Address,
    // Active Router Ed25519 public key.
    pub lease_signer_pk: BytesN<32>,
    // Previous Router key during zero-downtime rotation (all zeros if none).
    pub prev_lease_signer_pk: BytesN<32>,
    // Last ledger (inclusive) at which `prev_lease_signer_pk` is accepted.
    pub prev_signer_valid_until: u32,
    // Hard ceiling on lease TTL.
    pub max_lease_ttl_ledgers: u32,
    // Post-expiry settlement grace.
    pub claim_grace_ledgers: u32,
    // Share of each provider payout sent to `treasury` (`0..=1000`).
    pub protocol_fee_bps: u32,
    pub treasury: Address,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum VaultStatus {
    // Open for leases, top-ups, claims, and instant withdrawals.
    Active = 0,
    // Permissionless exit requested; unlocks at `exit_unlock_ledger`.
    Exiting = 1,
    // Finalized exit with zero remaining balance.
    Closed = 2,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum LeaseTier {
    // Tier A: claims require a bound `opml-judge` job.
    OpmlVerified = 0,
    // Tier B: unilateral settlement without `opml-judge`.
    UnverifiedRelay = 1,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum LeaseClaimStatus {
    // Amount reserved in `total_pending` until the challenge window elapses.
    ClosingPending = 0,
    // Provider paid.
    SettledHonest = 1,
    // Provider paid nothing; amount restored to `available_balance`.
    VoidedFraudRefund = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultAccount {
    pub vault_id: u64,
    pub client: Address,
    pub client_ed25519_pk: BytesN<32>,
    pub token: Address,
    // Cumulative deposits and top-ups.
    pub total_deposited: i128,
    // Spendable and withdrawable balance.
    pub available_balance: i128,
    // Reserved by `ClosingPending` lease claims.
    pub total_pending: i128,
    // Paid to providers, protocol fee included.
    pub total_settled: i128,
    // Returned to `client`.
    pub total_withdrawn: i128,
    pub challenge_window_ledgers: u32,
    // Nonce the next `withdraw_instant` ticket must carry.
    pub withdraw_nonce: u64,
    pub pending_claim_count: u32,
    pub status: VaultStatus,
    // Non-zero once `request_exit` has been called.
    pub exit_unlock_ledger: u32,
    // Ledger close timestamp in milliseconds.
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
    // Bound `opml-judge` job on Tier A; `0` on Tier B and direct cooperative settlement.
    pub opml_job_id: u64,
    pub close_initiated_ledger: u32,
    pub status: LeaseClaimStatus,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LeaseSignerRotated {
    pub lease_signer_pk: BytesN<32>,
    pub prev_lease_signer_pk: BytesN<32>,
    pub prev_signer_valid_until: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultOpened {
    pub vault_id: u64,
    pub client: Address,
    pub client_ed25519_pk: BytesN<32>,
    pub token: Address,
    pub deposit: i128,
    pub challenge_window_ledgers: u32,
    pub opened_at_ms: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultToppedUp {
    pub vault_id: u64,
    pub client: Address,
    pub extra_deposit: i128,
    pub available_balance: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LeaseClaimInitiated {
    pub vault_id: u64,
    pub provider: Address,
    pub lease_id: u64,
    pub tier: LeaseTier,
    pub model_slot: u32,
    pub opml_job_id: u64,
    pub voucher_seq: u64,
    pub claimed_amount: i128,
    pub trace_root: BytesN<32>,
    pub response_hash: BytesN<32>,
    pub close_initiated_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LeaseSettledHonest {
    pub vault_id: u64,
    pub provider: Address,
    pub lease_id: u64,
    pub tier: LeaseTier,
    pub opml_job_id: u64,
    pub provider_payout: i128,
    pub protocol_fee: i128,
    pub cooperative: bool,
}

// Tier A claim voided because `opml-judge` proved fraud or the worker defaulted its dispute.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LeaseClaimFraudVoided {
    pub vault_id: u64,
    pub provider: Address,
    pub lease_id: u64,
    pub opml_job_id: u64,
    pub restored_amount: i128,
}

// Claim voided without a fraud verdict: its judge record is missing, or the token contract
// refused to pay the provider after the vault's exit unlocked.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LeaseClaimReclaimed {
    pub vault_id: u64,
    pub provider: Address,
    pub lease_id: u64,
    pub opml_job_id: u64,
    pub restored_amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultWithdrawn {
    pub vault_id: u64,
    pub client: Address,
    pub amount: i128,
    pub withdraw_nonce: u64,
    pub available_balance: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultExitRequested {
    pub vault_id: u64,
    pub client: Address,
    pub exit_unlock_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultClosed {
    pub vault_id: u64,
    pub client: Address,
    pub refunded_amount: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    VaultCount,
    Vault(u64),
    LeaseClaim(u64, Address, u64),
    /// `opml_job_id -> (vault_id, provider, lease_id)`.
    UsedJob(u64),
}

/// Network and contract binding shared by every vault preimage.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WireDomain {
    /// `SHA-256(network_passphrase)`.
    pub network_id: [u8; 32],
    /// Raw 32-byte vault contract hash.
    pub vault_contract_id_32: [u8; 32],
}

impl WireDomain {
    /// Domain of the executing contract on the current network.
    pub fn current(env: &Env) -> Result<Self, VaultError> {
        Ok(Self {
            network_id: env.ledger().network_id().to_array(),
            vault_contract_id_32: extract_contract_id_32(env, &env.current_contract_address())?,
        })
    }

    /// Start a preimage with the common 88-byte header:
    /// `tag (16B) || network_id (32B) || vault_contract_id_32 (32B) || vault_id (u64)`.
    fn header(&self, env: &Env, tag: &[u8; 16], vault_id: u64) -> Bytes {
        let mut out = Bytes::from_array(env, tag);
        out.extend_from_array(&self.network_id);
        out.extend_from_array(&self.vault_contract_id_32);
        out.extend_from_array(&vault_id.to_be_bytes());
        out
    }

    /// Extend [`Self::header`] to the 128-byte prefix binding one lease:
    /// `header (88B) || provider_xdr_hash (32B) || lease_id (u64)`.
    fn lease_header(
        &self,
        env: &Env,
        tag: &[u8; 16],
        vault_id: u64,
        provider: &Address,
        lease_id: u64,
    ) -> Bytes {
        let mut out = self.header(env, tag, vault_id);
        out.append(provider_xdr_hash(env, provider).as_ref());
        out.extend_from_array(&lease_id.to_be_bytes());
        out
    }
}

/// Fields of a Router lease ticket.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LeaseTicket {
    pub vault_id: u64,
    pub provider: Address,
    pub lease_id: u64,
    pub tier: LeaseTier,
    pub cap_stroops: i128,
    pub expiry_ledger: u32,
}

/// Buyer voucher fields that are not already fixed by its [`LeaseTicket`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultVoucher {
    pub model_slot: u32,
    pub voucher_seq: u64,
    pub cumulative_amount: i128,
    pub trace_root: BytesN<32>,
    pub response_hash: BytesN<32>,
}

/// Router and buyer signatures over one `(LeaseTicket, VaultVoucher)` pair.
struct LeaseSignatures {
    router_signer_pk: BytesN<32>,
    router_sig: BytesN<64>,
    client_sig: BytesN<64>,
}

/// Extract the raw 32-byte contract hash from a Soroban contract `Address` via its XDR encoding,
/// strictly asserting the exact 40-byte `ScVal::Address(ScAddress::Contract(Hash(32B)))` layout.
pub fn extract_contract_id_32(env: &Env, contract_addr: &Address) -> Result<[u8; 32], VaultError> {
    let xdr = contract_addr.to_xdr(env);
    if xdr.len() as usize != SCVAL_CONTRACT_ADDR_XDR_LEN {
        return Err(VaultError::InvalidContractAddress);
    }
    let mut raw = [0u8; SCVAL_CONTRACT_ADDR_XDR_LEN];
    xdr.copy_into_slice(&mut raw);
    if raw[0..8] != SCVAL_CONTRACT_ADDR_XDR_PREFIX {
        return Err(VaultError::InvalidContractAddress);
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&raw[8..40]);
    Ok(out)
}

/// `SHA-256(provider.to_xdr())`, a fixed 32-byte binding for both `G...` and `C...` providers.
pub fn provider_xdr_hash(env: &Env, provider: &Address) -> BytesN<32> {
    env.crypto().sha256(&provider.to_xdr(env)).to_bytes()
}

/// Build the 152-byte big-endian `STARCAST_VLT_LS1` Router lease ticket preimage:
/// - `[0..128]`:   lease header (tag, `network_id`, `vault_contract_id_32`, `vault_id`,
///   `provider_xdr_hash`, `lease_id`)
/// - `[128..132]`: `tier` (`u32`)
/// - `[132..148]`: `cap_stroops` (`i128`)
/// - `[148..152]`: `expiry_ledger` (`u32`)
pub fn build_lease_preimage(env: &Env, domain: &WireDomain, lease: &LeaseTicket) -> Bytes {
    let mut out = domain.lease_header(
        env,
        LEASE_DOMAIN_TAG,
        lease.vault_id,
        &lease.provider,
        lease.lease_id,
    );
    out.extend_from_array(&(lease.tier as u32).to_be_bytes());
    out.extend_from_array(&lease.cap_stroops.to_be_bytes());
    out.extend_from_array(&lease.expiry_ledger.to_be_bytes());
    out
}

/// Build the 224-byte big-endian `STARCAST_VLT_VC1` buyer voucher preimage:
/// - `[0..128]`:   lease header (tag, `network_id`, `vault_contract_id_32`, `vault_id`,
///   `provider_xdr_hash`, `lease_id`)
/// - `[128..132]`: `tier` (`u32`)
/// - `[132..136]`: `model_slot` (`u32`)
/// - `[136..144]`: `voucher_seq` (`u64`)
/// - `[144..160]`: `cumulative_amount` (`i128`)
/// - `[160..192]`: `trace_root`
/// - `[192..224]`: `response_hash`
pub fn build_voucher_preimage(
    env: &Env,
    domain: &WireDomain,
    lease: &LeaseTicket,
    voucher: &VaultVoucher,
) -> Bytes {
    let mut out = domain.lease_header(
        env,
        VOUCHER_DOMAIN_TAG,
        lease.vault_id,
        &lease.provider,
        lease.lease_id,
    );
    out.extend_from_array(&(lease.tier as u32).to_be_bytes());
    out.extend_from_array(&voucher.model_slot.to_be_bytes());
    out.extend_from_array(&voucher.voucher_seq.to_be_bytes());
    out.extend_from_array(&voucher.cumulative_amount.to_be_bytes());
    out.append(voucher.trace_root.as_ref());
    out.append(voucher.response_hash.as_ref());
    out
}

/// Build the 116-byte big-endian `STARCAST_VLT_WD1` Router instant-withdraw ticket preimage:
/// - `[0..88]`:    header (tag, `network_id`, `vault_contract_id_32`, `vault_id`)
/// - `[88..96]`:   `withdraw_nonce` (`u64`)
/// - `[96..112]`:  `max_withdraw_amount` (`i128`)
/// - `[112..116]`: `expiry_ledger` (`u32`)
pub fn build_withdraw_preimage(
    env: &Env,
    domain: &WireDomain,
    vault_id: u64,
    withdraw_nonce: u64,
    max_withdraw_amount: i128,
    expiry_ledger: u32,
) -> Bytes {
    let mut out = domain.header(env, WITHDRAW_DOMAIN_TAG, vault_id);
    out.extend_from_array(&withdraw_nonce.to_be_bytes());
    out.extend_from_array(&max_withdraw_amount.to_be_bytes());
    out.extend_from_array(&expiry_ledger.to_be_bytes());
    out
}

/// Build the 144-byte big-endian `STARCAST_VLT_RL1` provider lease release preimage. The Router
/// verifies this off-chain; no contract entrypoint consumes it:
/// - `[0..128]`:   lease header (tag, `network_id`, `vault_contract_id_32`, `vault_id`,
///   `provider_xdr_hash`, `lease_id`)
/// - `[128..144]`: `final_amount_stroops` (`i128`)
pub fn build_lease_release_preimage(
    env: &Env,
    domain: &WireDomain,
    vault_id: u64,
    provider: &Address,
    lease_id: u64,
    final_amount_stroops: i128,
) -> Bytes {
    let mut out = domain.lease_header(env, RELEASE_DOMAIN_TAG, vault_id, provider, lease_id);
    out.extend_from_array(&final_amount_stroops.to_be_bytes());
    out
}

fn add(a: i128, b: i128) -> Result<i128, VaultError> {
    a.checked_add(b).ok_or(VaultError::ArithmeticOverflow)
}

fn sub(a: i128, b: i128) -> Result<i128, VaultError> {
    a.checked_sub(b).ok_or(VaultError::ArithmeticOverflow)
}

fn add_ledgers(a: u32, b: u32) -> Result<u32, VaultError> {
    a.checked_add(b).ok_or(VaultError::ArithmeticOverflow)
}

impl VaultAccount {
    /// Move `amount` from `available_balance` into `total_pending` for a new claim.
    fn reserve(&mut self, amount: i128) -> Result<(), VaultError> {
        self.available_balance = sub(self.available_balance, amount)?;
        self.total_pending = add(self.total_pending, amount)?;
        self.pending_claim_count = self
            .pending_claim_count
            .checked_add(1)
            .ok_or(VaultError::ArithmeticOverflow)?;
        Ok(())
    }

    /// Undo [`Self::reserve`], returning a resolved claim's `amount` to `available_balance`.
    fn release(&mut self, amount: i128) -> Result<(), VaultError> {
        self.total_pending = sub(self.total_pending, amount)?;
        self.available_balance = add(self.available_balance, amount)?;
        self.pending_claim_count = self
            .pending_claim_count
            .checked_sub(1)
            .ok_or(VaultError::ArithmeticOverflow)?;
        Ok(())
    }

    /// Move `amount` from `available_balance` into `total_settled`.
    fn spend(&mut self, amount: i128) -> Result<(), VaultError> {
        self.available_balance = sub(self.available_balance, amount)?;
        self.total_settled = add(self.total_settled, amount)?;
        Ok(())
    }

    /// Move `amount` from `available_balance` into `total_withdrawn`.
    fn withdraw(&mut self, amount: i128) -> Result<(), VaultError> {
        self.available_balance = sub(self.available_balance, amount)?;
        self.total_withdrawn = add(self.total_withdrawn, amount)?;
        Ok(())
    }

    /// `total_deposited == available + pending + settled + withdrawn`, every term `>= 0`.
    fn check_solvency(&self) -> Result<(), VaultError> {
        let terms = [
            self.available_balance,
            self.total_pending,
            self.total_settled,
            self.total_withdrawn,
        ];
        let mut sum = 0i128;
        for term in terms {
            if term < 0 {
                return Err(VaultError::SolvencyViolation);
            }
            sum = add(sum, term)?;
        }
        if sum != self.total_deposited {
            return Err(VaultError::SolvencyViolation);
        }
        Ok(())
    }

    fn exit_unlocked(&self, now: u32) -> bool {
        self.status == VaultStatus::Exiting && now >= self.exit_unlock_ledger
    }
}

fn ttl_bounds_with_min(env: &Env, min_ttl: u32) -> (u32, u32) {
    let extend_to = min_ttl
        .max(PERSISTENT_TTL_EXTEND_TO)
        .min(env.storage().max_ttl());
    let threshold = if PERSISTENT_TTL_THRESHOLD < extend_to {
        PERSISTENT_TTL_THRESHOLD
    } else {
        extend_to / 2
    };
    (threshold, extend_to)
}

fn bump_instance(env: &Env) {
    let (threshold, extend_to) = ttl_bounds_with_min(env, 0);
    env.storage().instance().extend_ttl(threshold, extend_to);
}

fn bump_persistent_min(env: &Env, key: &DataKey, min_ttl: u32) {
    let (threshold, extend_to) = ttl_bounds_with_min(env, min_ttl);
    env.storage()
        .persistent()
        .extend_ttl(key, threshold, extend_to);
}

fn is_zero(bytes: &BytesN<32>) -> bool {
    bytes.to_array() == [0u8; 32]
}

/// Convert the current Soroban ledger timestamp to milliseconds.
fn ledger_timestamp_ms(env: &Env) -> Result<u64, VaultError> {
    env.ledger()
        .timestamp()
        .checked_mul(1_000)
        .ok_or(VaultError::ArithmeticOverflow)
}

fn receive_exact_tokens(
    env: &Env,
    token_addr: &Address,
    from: &Address,
    amount: i128,
) -> Result<(), VaultError> {
    let contract_addr = env.current_contract_address();
    let token_client = token::TokenClient::new(env, token_addr);
    let bal_before = token_client.balance(&contract_addr);
    token_client.transfer(from, &contract_addr, &amount);
    let received = sub(token_client.balance(&contract_addr), bal_before)?;
    if received != amount {
        return Err(VaultError::InvalidDeposit);
    }
    Ok(())
}

fn send_tokens(env: &Env, token_addr: &Address, to: &Address, amount: i128) {
    if amount > 0 {
        token::TokenClient::new(env, token_addr).transfer(
            &env.current_contract_address(),
            to,
            &amount,
        );
    }
}

/// Pay a provider, separating an explicit refusal by the token contract (`PayoutRefused`) from
/// host-level failures such as an exhausted call stack, which the caller can provoke.
fn pay_provider(
    env: &Env,
    token_addr: &Address,
    provider: &Address,
    amount: i128,
) -> Result<(), VaultError> {
    match token::TokenClient::new(env, token_addr).try_transfer(
        &env.current_contract_address(),
        provider,
        &amount,
    ) {
        Ok(Ok(())) => Ok(()),
        Err(Ok(e)) if e.is_type(ScErrorType::Contract) => Err(VaultError::PayoutRefused),
        _ => Err(VaultError::ExternalCallFailed),
    }
}

fn load_config(env: &Env) -> Result<VaultConfig, VaultError> {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(VaultError::NotInitialized)
}

fn load_vault(env: &Env, vault_id: u64) -> Result<VaultAccount, VaultError> {
    env.storage()
        .persistent()
        .get(&DataKey::Vault(vault_id))
        .ok_or(VaultError::VaultNotFound)
}

fn save_vault(env: &Env, vault: &VaultAccount) -> Result<(), VaultError> {
    vault.check_solvency()?;
    let key = DataKey::Vault(vault.vault_id);
    env.storage().persistent().set(&key, vault);
    bump_instance(env);
    bump_persistent_min(env, &key, vault.challenge_window_ledgers);
    Ok(())
}

fn find_claim(env: &Env, vault_id: u64, provider: &Address, lease_id: u64) -> Option<LeaseClaim> {
    env.storage()
        .persistent()
        .get(&DataKey::LeaseClaim(vault_id, provider.clone(), lease_id))
}

fn load_pending_claim(
    env: &Env,
    vault_id: u64,
    provider: &Address,
    lease_id: u64,
) -> Result<LeaseClaim, VaultError> {
    let claim = find_claim(env, vault_id, provider, lease_id).ok_or(VaultError::ClaimNotFound)?;
    if claim.status != LeaseClaimStatus::ClosingPending {
        return Err(VaultError::InvalidClaimStatus);
    }
    Ok(claim)
}

fn save_claim(env: &Env, vault: &VaultAccount, claim: &LeaseClaim) {
    let key = DataKey::LeaseClaim(claim.vault_id, claim.provider.clone(), claim.lease_id);
    env.storage().persistent().set(&key, claim);
    bump_persistent_min(env, &key, vault.challenge_window_ledgers);
}

/// Fetch a judge job, mapping only an explicit `JudgeError::JobNotFound` to `None`.
///
/// `try_` calls also surface recoverable host errors. A caller can provoke one by invoking this
/// contract near the host call-depth limit, so any other failure must never read as "missing".
fn fetch_job(judge: &OpmlJudgeClient, job_id: u64) -> Result<Option<InferenceJob>, VaultError> {
    match judge.try_get_job(&job_id) {
        Ok(Ok(job)) => Ok(Some(job)),
        Err(Ok(e)) if e == Error::from_contract_error(JUDGE_ERR_JOB_NOT_FOUND) => Ok(None),
        _ => Err(VaultError::ExternalCallFailed),
    }
}

/// Fetch a judge dispute, mapping only an explicit `JudgeError::DisputeNotFound` to `None`.
fn fetch_dispute(judge: &OpmlJudgeClient, job_id: u64) -> Result<Option<DisputeState>, VaultError> {
    match judge.try_get_dispute(&job_id) {
        Ok(Ok(dispute)) => Ok(Some(dispute)),
        Err(Ok(e)) if e == Error::from_contract_error(JUDGE_ERR_DISPUTE_NOT_FOUND) => Ok(None),
        _ => Err(VaultError::ExternalCallFailed),
    }
}

/// Accept the active Router key, or the previous one inside its rotation window.
///
/// `ed25519_verify` aborts on a bad signature, so the contract cannot try one key and fall back to
/// the other. The caller names the signing key and it is checked here before verification.
fn check_router_signer(
    env: &Env,
    cfg: &VaultConfig,
    router_signer_pk: &BytesN<32>,
) -> Result<(), VaultError> {
    let is_active = *router_signer_pk == cfg.lease_signer_pk;
    let is_previous = !is_zero(&cfg.prev_lease_signer_pk)
        && *router_signer_pk == cfg.prev_lease_signer_pk
        && env.ledger().sequence() <= cfg.prev_signer_valid_until;
    if is_active || is_previous {
        Ok(())
    } else {
        Err(VaultError::InvalidRouterSigner)
    }
}

/// Enforce the lease TTL ceiling, the claim deadline, and the exit bound.
fn check_lease_window(
    env: &Env,
    cfg: &VaultConfig,
    vault: &VaultAccount,
    lease_expiry_ledger: u32,
) -> Result<(), VaultError> {
    let now = env.ledger().sequence();
    if lease_expiry_ledger > now.saturating_add(cfg.max_lease_ttl_ledgers) {
        return Err(VaultError::LeaseExceedsMaxTtl);
    }
    let claim_deadline = add_ledgers(lease_expiry_ledger, cfg.claim_grace_ledgers)?;
    if now > claim_deadline {
        return Err(VaultError::LeaseExpired);
    }
    if vault.status == VaultStatus::Exiting && claim_deadline > vault.exit_unlock_ledger {
        return Err(VaultError::LeaseExceedsExitWindow);
    }
    Ok(())
}

/// Validate every non-signature rule shared by claims, cooperative settlement, and simulation.
///
/// `reserved` is the amount this lease already holds in `total_pending`. Drawing beyond it takes
/// from `available_balance`, which the Router may lease to another host once this lease's claim
/// deadline passes, so any such draw must happen inside the lease window.
fn check_lease_and_voucher(
    env: &Env,
    cfg: &VaultConfig,
    vault: &VaultAccount,
    lease: &LeaseTicket,
    voucher: &VaultVoucher,
    router_signer_pk: &BytesN<32>,
    reserved: i128,
) -> Result<(), VaultError> {
    if vault.status == VaultStatus::Closed {
        return Err(VaultError::InvalidVaultStatus);
    }
    if lease.provider == vault.client {
        return Err(VaultError::SelfLeaseNotAllowed);
    }
    if lease.cap_stroops <= 0 {
        return Err(VaultError::InvalidLeaseTerms);
    }
    if voucher.voucher_seq == 0 {
        return Err(VaultError::InvalidVoucherSeq);
    }
    if voucher.cumulative_amount <= 0 {
        return Err(VaultError::InvalidClaimAmount);
    }
    if voucher.cumulative_amount > lease.cap_stroops {
        return Err(VaultError::AmountExceedsLeaseCap);
    }
    if voucher.cumulative_amount > add(vault.available_balance, reserved)? {
        return Err(VaultError::AmountExceedsAvailable);
    }
    if voucher.cumulative_amount > reserved {
        check_lease_window(env, cfg, vault, lease.expiry_ledger)?;
    }
    check_router_signer(env, cfg, router_signer_pk)
}

/// Verify the Router's `STARCAST_VLT_LS1` and the buyer's `STARCAST_VLT_VC1` signatures. Aborts
/// the invocation on a bad signature. `router_signer_pk` must already have passed
/// [`check_router_signer`].
fn verify_signatures(
    env: &Env,
    vault: &VaultAccount,
    lease: &LeaseTicket,
    voucher: &VaultVoucher,
    sigs: &LeaseSignatures,
) -> Result<(), VaultError> {
    let domain = WireDomain::current(env)?;
    env.crypto().ed25519_verify(
        &sigs.router_signer_pk,
        &build_lease_preimage(env, &domain, lease),
        &sigs.router_sig,
    );
    env.crypto().ed25519_verify(
        &vault.client_ed25519_pk,
        &build_voucher_preimage(env, &domain, lease, voucher),
        &sigs.client_sig,
    );
    Ok(())
}

/// Require a job created at `job_created_ledger` to stay disputable until a claim opened now
/// unlocks: `job_created_ledger + judge window >= now + vault window`.
///
/// Otherwise a provider could submit a job early, claim just before `finalize_honest` unlocks, and
/// finalize it at once, leaving the buyer a claim it can no longer dispute.
fn check_dispute_window(
    env: &Env,
    judge: &OpmlJudgeClient,
    vault: &VaultAccount,
    job_created_ledger: u32,
) -> Result<(), VaultError> {
    let disputable_until = add_ledgers(
        job_created_ledger,
        judge.get_config().challenge_window_ledgers,
    )?;
    let claim_unlock = add_ledgers(env.ledger().sequence(), vault.challenge_window_ledgers)?;
    if disputable_until < claim_unlock {
        return Err(VaultError::JudgeWindowTooShort);
    }
    Ok(())
}

/// Bind `opml_job_id` to exactly one lease after checking it commits to the voucher's output.
fn bind_opml_job(
    env: &Env,
    cfg: &VaultConfig,
    vault: &VaultAccount,
    lease: &LeaseTicket,
    voucher: &VaultVoucher,
    opml_job_id: u64,
) -> Result<(), VaultError> {
    let used_job_key = DataKey::UsedJob(opml_job_id);
    if env.storage().persistent().has(&used_job_key) {
        return Err(VaultError::JobAlreadyUsed);
    }

    let judge = OpmlJudgeClient::new(env, &cfg.opml_judge);
    let job = fetch_job(&judge, opml_job_id)?.ok_or(VaultError::JobNotFound)?;
    if job.worker != lease.provider {
        return Err(VaultError::JobWorkerMismatch);
    }
    if job.model_slot != voucher.model_slot {
        return Err(VaultError::JobModelMismatch);
    }
    if job.trace_root != voucher.trace_root {
        return Err(VaultError::JobTraceMismatch);
    }
    if job.response_hash != voucher.response_hash {
        return Err(VaultError::JobResponseMismatch);
    }
    match job.status {
        JobStatus::Slashed => return Err(VaultError::JobAlreadySlashed),
        JobStatus::Finalized => return Err(VaultError::JobAlreadyFinalized),
        JobStatus::Pending | JobStatus::Disputed => {}
    }
    if judge.is_trace_slashed(&voucher.model_slot, &voucher.trace_root) {
        return Err(VaultError::TraceAlreadySlashed);
    }
    check_dispute_window(env, &judge, vault, job.created_ledger)?;

    env.storage().persistent().set(
        &used_job_key,
        &(lease.vault_id, lease.provider.clone(), lease.lease_id),
    );
    bump_persistent_min(env, &used_job_key, vault.challenge_window_ledgers);
    Ok(())
}

/// Shared unilateral claim path. `opml_job_id` is `Some` exactly for Tier A leases.
fn initiate_claim(
    env: &Env,
    lease: LeaseTicket,
    voucher: VaultVoucher,
    sigs: LeaseSignatures,
    opml_job_id: Option<u64>,
) -> Result<LeaseClaim, VaultError> {
    lease.provider.require_auth();

    let cfg = load_config(env)?;
    let mut vault = load_vault(env, lease.vault_id)?;
    if find_claim(env, lease.vault_id, &lease.provider, lease.lease_id).is_some() {
        return Err(VaultError::ClaimAlreadyExists);
    }
    // Interim mid-stream vouchers carry all-zero commitments and cannot unilaterally settle.
    if is_zero(&voucher.response_hash) || (opml_job_id.is_some() && is_zero(&voucher.trace_root)) {
        return Err(VaultError::ZeroCommitmentNotAllowed);
    }
    check_lease_and_voucher(
        env,
        &cfg,
        &vault,
        &lease,
        &voucher,
        &sigs.router_signer_pk,
        0,
    )?;
    verify_signatures(env, &vault, &lease, &voucher, &sigs)?;
    if let Some(job_id) = opml_job_id {
        bind_opml_job(env, &cfg, &vault, &lease, &voucher, job_id)?;
    }

    let close_initiated_ledger = env.ledger().sequence();
    // Reject now rather than strand the claim if the unlock ledger cannot be represented.
    add_ledgers(close_initiated_ledger, vault.challenge_window_ledgers)?;

    let claim = LeaseClaim {
        vault_id: lease.vault_id,
        provider: lease.provider,
        lease_id: lease.lease_id,
        tier: lease.tier,
        model_slot: voucher.model_slot,
        cap_stroops: lease.cap_stroops,
        lease_expiry_ledger: lease.expiry_ledger,
        claimed_amount: voucher.cumulative_amount,
        voucher_seq: voucher.voucher_seq,
        opml_job_id: opml_job_id.unwrap_or(0),
        close_initiated_ledger,
        status: LeaseClaimStatus::ClosingPending,
    };
    vault.reserve(claim.claimed_amount)?;
    save_vault(env, &vault)?;
    save_claim(env, &vault, &claim);

    LeaseClaimInitiated {
        vault_id: claim.vault_id,
        provider: claim.provider.clone(),
        lease_id: claim.lease_id,
        tier: claim.tier,
        model_slot: claim.model_slot,
        opml_job_id: claim.opml_job_id,
        voucher_seq: claim.voucher_seq,
        claimed_amount: claim.claimed_amount,
        trace_root: voucher.trace_root,
        response_hash: voucher.response_hash,
        close_initiated_ledger,
    }
    .publish(env);

    Ok(claim)
}

/// `floor(amount * fee_bps / 10_000)`. Uses host 256-bit integers so the product cannot overflow
/// and no 128-bit software division is linked into the WASM.
fn protocol_fee_of(env: &Env, amount: i128, fee_bps: u32) -> Result<i128, VaultError> {
    I256::from_i128(env, amount)
        .mul(&I256::from_i128(env, i128::from(fee_bps)))
        .div(&I256::from_i32(env, BPS_DENOMINATOR))
        .to_i128()
        .ok_or(VaultError::ArithmeticOverflow)
}

/// Spend `claim.claimed_amount` from `available_balance`, mark the claim `SettledHonest`, and pay
/// the provider and treasury. Any amount the claim held in `total_pending` must be released first.
fn settle_honest(
    env: &Env,
    cfg: &VaultConfig,
    vault: &mut VaultAccount,
    claim: &mut LeaseClaim,
    cooperative: bool,
) -> Result<(), VaultError> {
    let protocol_fee = protocol_fee_of(env, claim.claimed_amount, cfg.protocol_fee_bps)?;
    let provider_payout = sub(claim.claimed_amount, protocol_fee)?;

    // Effects before external token interactions.
    vault.spend(claim.claimed_amount)?;
    claim.status = LeaseClaimStatus::SettledHonest;
    save_vault(env, vault)?;
    save_claim(env, vault, claim);

    pay_provider(env, &vault.token, &claim.provider, provider_payout)?;
    send_tokens(env, &vault.token, &cfg.treasury, protocol_fee);

    LeaseSettledHonest {
        vault_id: claim.vault_id,
        provider: claim.provider.clone(),
        lease_id: claim.lease_id,
        tier: claim.tier,
        opml_job_id: claim.opml_job_id,
        provider_payout,
        protocol_fee,
        cooperative,
    }
    .publish(env);

    Ok(())
}

/// Void a pending claim, paying the provider nothing and restoring its reserve to the buyer.
fn void_claim(
    env: &Env,
    mut vault: VaultAccount,
    mut claim: LeaseClaim,
    fraud: bool,
) -> Result<LeaseClaim, VaultError> {
    vault.release(claim.claimed_amount)?;
    claim.status = LeaseClaimStatus::VoidedFraudRefund;
    save_vault(env, &vault)?;
    save_claim(env, &vault, &claim);

    if fraud {
        LeaseClaimFraudVoided {
            vault_id: claim.vault_id,
            provider: claim.provider.clone(),
            lease_id: claim.lease_id,
            opml_job_id: claim.opml_job_id,
            restored_amount: claim.claimed_amount,
        }
        .publish(env);
    } else {
        LeaseClaimReclaimed {
            vault_id: claim.vault_id,
            provider: claim.provider.clone(),
            lease_id: claim.lease_id,
            opml_job_id: claim.opml_job_id,
            restored_amount: claim.claimed_amount,
        }
        .publish(env);
    }
    Ok(claim)
}

fn require_challenge_window_elapsed(
    env: &Env,
    vault: &VaultAccount,
    window_start: u32,
) -> Result<(), VaultError> {
    let unlock_ledger = add_ledgers(window_start, vault.challenge_window_ledgers)?;
    if env.ledger().sequence() < unlock_ledger {
        return Err(VaultError::ChallengeWindowActive);
    }
    Ok(())
}

#[contract]
pub struct MppVault;

#[contractimpl]
impl MppVault {
    /// Atomically initialize the vault at deployment time (no post-deploy `init()`).
    #[allow(clippy::too_many_arguments)]
    pub fn __constructor(
        env: Env,
        admin: Address,
        opml_judge: Address,
        lease_signer_pk: BytesN<32>,
        max_lease_ttl_ledgers: u32,
        claim_grace_ledgers: u32,
        protocol_fee_bps: u32,
        treasury: Address,
    ) -> Result<(), VaultError> {
        if max_lease_ttl_ledgers == 0
            || claim_grace_ledgers == 0
            || max_lease_ttl_ledgers
                .checked_add(claim_grace_ledgers)
                .is_none()
            || protocol_fee_bps > MAX_PROTOCOL_FEE_BPS
        {
            return Err(VaultError::InvalidConfig);
        }
        if is_zero(&lease_signer_pk) {
            return Err(VaultError::InvalidSignerKey);
        }
        let cfg = VaultConfig {
            admin,
            opml_judge,
            lease_signer_pk,
            prev_lease_signer_pk: BytesN::from_array(&env, &[0u8; 32]),
            prev_signer_valid_until: 0,
            max_lease_ttl_ledgers,
            claim_grace_ledgers,
            protocol_fee_bps,
            treasury,
        };
        env.storage().instance().set(&DataKey::Config, &cfg);
        env.storage().instance().set(&DataKey::VaultCount, &0u64);
        bump_instance(&env);
        Ok(())
    }

    /// Replace the active Router key, keeping the outgoing key valid for `grace_ledgers`.
    //
    // `grace_ledgers` must cover `max_lease_ttl_ledgers + claim_grace_ledgers` so in-flight leases
    // still settle. Only one previous key is kept: rotating again inside the window immediately
    // drops the oldest key and every unclaimed lease it signed. Use that only to evict a
    // compromised key.
    pub fn rotate_lease_signer(
        env: Env,
        new_lease_signer_pk: BytesN<32>,
        grace_ledgers: u32,
    ) -> Result<VaultConfig, VaultError> {
        let mut cfg = load_config(&env)?;
        cfg.admin.require_auth();

        if is_zero(&new_lease_signer_pk) || new_lease_signer_pk == cfg.lease_signer_pk {
            return Err(VaultError::InvalidSignerKey);
        }
        if grace_ledgers < add_ledgers(cfg.max_lease_ttl_ledgers, cfg.claim_grace_ledgers)? {
            return Err(VaultError::InvalidWindow);
        }

        cfg.prev_signer_valid_until = add_ledgers(env.ledger().sequence(), grace_ledgers)?;
        cfg.prev_lease_signer_pk = cfg.lease_signer_pk;
        cfg.lease_signer_pk = new_lease_signer_pk;
        env.storage().instance().set(&DataKey::Config, &cfg);
        bump_instance(&env);

        LeaseSignerRotated {
            lease_signer_pk: cfg.lease_signer_pk.clone(),
            prev_lease_signer_pk: cfg.prev_lease_signer_pk.clone(),
            prev_signer_valid_until: cfg.prev_signer_valid_until,
        }
        .publish(&env);

        Ok(cfg)
    }

    /// Lock `deposit` once in a new vault that funds leases to any number of hosts.
    pub fn open_vault(
        env: Env,
        client: Address,
        client_ed25519_pk: BytesN<32>,
        token: Address,
        deposit: i128,
        challenge_window_ledgers: u32,
    ) -> Result<u64, VaultError> {
        load_config(&env)?;
        client.require_auth();

        if is_zero(&client_ed25519_pk) {
            return Err(VaultError::InvalidSignerKey);
        }
        if deposit <= 0 {
            return Err(VaultError::InvalidDeposit);
        }
        if challenge_window_ledgers == 0 {
            return Err(VaultError::InvalidWindow);
        }

        let vault_id = Self::get_vault_count(env.clone())
            .checked_add(1)
            .ok_or(VaultError::ArithmeticOverflow)?;
        let opened_at_ms = ledger_timestamp_ms(&env)?;

        receive_exact_tokens(&env, &token, &client, deposit)?;

        let vault = VaultAccount {
            vault_id,
            client,
            client_ed25519_pk,
            token,
            total_deposited: deposit,
            available_balance: deposit,
            total_pending: 0,
            total_settled: 0,
            total_withdrawn: 0,
            challenge_window_ledgers,
            withdraw_nonce: 0,
            pending_claim_count: 0,
            status: VaultStatus::Active,
            exit_unlock_ledger: 0,
            opened_at_ms,
        };
        env.storage()
            .instance()
            .set(&DataKey::VaultCount, &vault_id);
        save_vault(&env, &vault)?;

        VaultOpened {
            vault_id,
            client: vault.client,
            client_ed25519_pk: vault.client_ed25519_pk,
            token: vault.token,
            deposit,
            challenge_window_ledgers,
            opened_at_ms,
        }
        .publish(&env);

        Ok(vault_id)
    }

    /// Add `extra_deposit` to an `Active` vault.
    pub fn top_up_vault(
        env: Env,
        vault_id: u64,
        extra_deposit: i128,
    ) -> Result<VaultAccount, VaultError> {
        let mut vault = load_vault(&env, vault_id)?;
        vault.client.require_auth();

        if vault.status != VaultStatus::Active {
            return Err(VaultError::InvalidVaultStatus);
        }
        if extra_deposit <= 0 {
            return Err(VaultError::InvalidDeposit);
        }

        receive_exact_tokens(&env, &vault.token, &vault.client, extra_deposit)?;

        vault.total_deposited = add(vault.total_deposited, extra_deposit)?;
        vault.available_balance = add(vault.available_balance, extra_deposit)?;
        save_vault(&env, &vault)?;

        VaultToppedUp {
            vault_id,
            client: vault.client.clone(),
            extra_deposit,
            available_balance: vault.available_balance,
        }
        .publish(&env);

        Ok(vault)
    }

    /// Simulate whether a host may serve against this lease and voucher.
    //
    // Returns `false` when any bound fails, including an already-claimed lease or a Router key
    // outside its validity window. Aborts when a signature itself is invalid. Interim vouchers
    // with zero commitments pass here but cannot settle.
    #[allow(clippy::too_many_arguments)]
    pub fn verify_lease_voucher_readonly(
        env: Env,
        vault_id: u64,
        provider: Address,
        lease_id: u64,
        tier: LeaseTier,
        model_slot: u32,
        cap_stroops: i128,
        lease_expiry_ledger: u32,
        router_signer_pk: BytesN<32>,
        router_sig: BytesN<64>,
        voucher_seq: u64,
        cumulative_amount: i128,
        trace_root: BytesN<32>,
        response_hash: BytesN<32>,
        client_sig: BytesN<64>,
    ) -> Result<bool, VaultError> {
        let cfg = load_config(&env)?;
        let vault = load_vault(&env, vault_id)?;
        let lease = LeaseTicket {
            vault_id,
            provider,
            lease_id,
            tier,
            cap_stroops,
            expiry_ledger: lease_expiry_ledger,
        };
        let voucher = VaultVoucher {
            model_slot,
            voucher_seq,
            cumulative_amount,
            trace_root,
            response_hash,
        };
        let sigs = LeaseSignatures {
            router_signer_pk,
            router_sig,
            client_sig,
        };
        if find_claim(&env, vault_id, &lease.provider, lease_id).is_some()
            || check_lease_and_voucher(
                &env,
                &cfg,
                &vault,
                &lease,
                &voucher,
                &sigs.router_signer_pk,
                0,
            )
            .is_err()
        {
            return Ok(false);
        }
        // Require half-window slack for Tier A (matching `mpp-stream-channel`) so a host has real
        // ledger headroom between `submit_inference` and `initiate_opml_lease_claim` before
        // `JudgeWindowTooShort`, and never serves Tier A tokens it cannot reliably bill.
        if tier == LeaseTier::OpmlVerified {
            let judge = OpmlJudgeClient::new(&env, &cfg.opml_judge);
            let judge_window = judge.get_config().challenge_window_ledgers;
            if vault.challenge_window_ledgers > judge_window / 2
                || check_dispute_window(&env, &judge, &vault, env.ledger().sequence()).is_err()
            {
                return Ok(false);
            }
        }
        verify_signatures(&env, &vault, &lease, &voucher, &sigs)?;
        Ok(true)
    }

    /// Settle a lease instantly with both buyer and provider authorization.
    //
    // Works directly or over the provider's own `ClosingPending` claim. Drawing more than that
    // claim already reserved must happen inside the lease window: past it the Router may have
    // leased the same balance to another host.
    #[allow(clippy::too_many_arguments)]
    pub fn cooperative_lease_settle(
        env: Env,
        vault_id: u64,
        provider: Address,
        lease_id: u64,
        tier: LeaseTier,
        model_slot: u32,
        cap_stroops: i128,
        lease_expiry_ledger: u32,
        router_signer_pk: BytesN<32>,
        router_sig: BytesN<64>,
        voucher_seq: u64,
        cumulative_amount: i128,
        trace_root: BytesN<32>,
        response_hash: BytesN<32>,
        client_sig: BytesN<64>,
    ) -> Result<LeaseClaim, VaultError> {
        let cfg = load_config(&env)?;
        let mut vault = load_vault(&env, vault_id)?;
        vault.client.require_auth();
        provider.require_auth();

        let pending = match find_claim(&env, vault_id, &provider, lease_id) {
            None => None,
            Some(claim) if claim.status == LeaseClaimStatus::ClosingPending => Some(claim),
            Some(_) => return Err(VaultError::InvalidClaimStatus),
        };
        if let Some(claim) = &pending {
            if claim.tier != tier {
                return Err(VaultError::InvalidLeaseTier);
            }
            if claim.cap_stroops != cap_stroops || claim.lease_expiry_ledger != lease_expiry_ledger
            {
                return Err(VaultError::InvalidLeaseTerms);
            }
            if voucher_seq < claim.voucher_seq {
                return Err(VaultError::InvalidVoucherSeq);
            }
        }
        if is_zero(&response_hash) {
            return Err(VaultError::ZeroCommitmentNotAllowed);
        }

        let lease = LeaseTicket {
            vault_id,
            provider,
            lease_id,
            tier,
            cap_stroops,
            expiry_ledger: lease_expiry_ledger,
        };
        let voucher = VaultVoucher {
            model_slot,
            voucher_seq,
            cumulative_amount,
            trace_root,
            response_hash,
        };
        let sigs = LeaseSignatures {
            router_signer_pk,
            router_sig,
            client_sig,
        };
        let reserved = pending.as_ref().map_or(0, |claim| claim.claimed_amount);
        check_lease_and_voucher(
            &env,
            &cfg,
            &vault,
            &lease,
            &voucher,
            &sigs.router_signer_pk,
            reserved,
        )?;
        verify_signatures(&env, &vault, &lease, &voucher, &sigs)?;

        let (opml_job_id, close_initiated_ledger) = match &pending {
            Some(claim) => {
                vault.release(claim.claimed_amount)?;
                (claim.opml_job_id, claim.close_initiated_ledger)
            }
            None => (0, env.ledger().sequence()),
        };
        let mut claim = LeaseClaim {
            vault_id,
            provider: lease.provider,
            lease_id,
            tier,
            model_slot,
            cap_stroops,
            lease_expiry_ledger,
            claimed_amount: cumulative_amount,
            voucher_seq,
            opml_job_id,
            close_initiated_ledger,
            status: LeaseClaimStatus::ClosingPending,
        };
        settle_honest(&env, &cfg, &mut vault, &mut claim, true)?;
        Ok(claim)
    }

    /// Open a Tier A claim bound 1:1 to a matching `opml-judge` job.
    //
    // The preimages hardcode `OpmlVerified`, so Tier B lease and voucher signatures abort here.
    #[allow(clippy::too_many_arguments)]
    pub fn initiate_opml_lease_claim(
        env: Env,
        vault_id: u64,
        provider: Address,
        lease_id: u64,
        model_slot: u32,
        cap_stroops: i128,
        lease_expiry_ledger: u32,
        router_signer_pk: BytesN<32>,
        router_sig: BytesN<64>,
        voucher_seq: u64,
        cumulative_amount: i128,
        trace_root: BytesN<32>,
        response_hash: BytesN<32>,
        client_sig: BytesN<64>,
        opml_job_id: u64,
    ) -> Result<LeaseClaim, VaultError> {
        initiate_claim(
            &env,
            LeaseTicket {
                vault_id,
                provider,
                lease_id,
                tier: LeaseTier::OpmlVerified,
                cap_stroops,
                expiry_ledger: lease_expiry_ledger,
            },
            VaultVoucher {
                model_slot,
                voucher_seq,
                cumulative_amount,
                trace_root,
                response_hash,
            },
            LeaseSignatures {
                router_signer_pk,
                router_sig,
                client_sig,
            },
            Some(opml_job_id),
        )
    }

    /// Open a Tier B claim without an `opml-judge` job; `trace_root` may be zero.
    //
    // The preimages hardcode `UnverifiedRelay`, so Tier A lease and voucher signatures abort here.
    #[allow(clippy::too_many_arguments)]
    pub fn initiate_relay_lease_claim(
        env: Env,
        vault_id: u64,
        provider: Address,
        lease_id: u64,
        model_slot: u32,
        cap_stroops: i128,
        lease_expiry_ledger: u32,
        router_signer_pk: BytesN<32>,
        router_sig: BytesN<64>,
        voucher_seq: u64,
        cumulative_amount: i128,
        trace_root: BytesN<32>,
        response_hash: BytesN<32>,
        client_sig: BytesN<64>,
    ) -> Result<LeaseClaim, VaultError> {
        initiate_claim(
            &env,
            LeaseTicket {
                vault_id,
                provider,
                lease_id,
                tier: LeaseTier::UnverifiedRelay,
                cap_stroops,
                expiry_ledger: lease_expiry_ledger,
            },
            VaultVoucher {
                model_slot,
                voucher_seq,
                cumulative_amount,
                trace_root,
                response_hash,
            },
            LeaseSignatures {
                router_signer_pk,
                router_sig,
                client_sig,
            },
            None,
        )
    }

    /// Permissionlessly settle a pending claim after its challenge window, or void it on fraud.
    //
    // A slashed Tier A job or trace voids the claim immediately and restores its amount to
    // `available_balance`. Every payout waits out the vault's challenge window on both tiers, even
    // if the judge job is already `Finalized`.
    //
    // If the token contract refuses to credit the provider, settlement fails with `PayoutRefused`
    // and the claim stays pending. Once the vault's exit has unlocked, the refused claim is voided
    // instead, so an unpayable provider cannot block `finalize_exit`.
    pub fn settle_lease_claim(
        env: Env,
        vault_id: u64,
        provider: Address,
        lease_id: u64,
    ) -> Result<LeaseClaim, VaultError> {
        let cfg = load_config(&env)?;
        let vault = load_vault(&env, vault_id)?;
        let claim = load_pending_claim(&env, vault_id, &provider, lease_id)?;

        let mut window_start = claim.close_initiated_ledger;
        if claim.tier == LeaseTier::OpmlVerified {
            let judge = OpmlJudgeClient::new(&env, &cfg.opml_judge);
            let job = fetch_job(&judge, claim.opml_job_id)?.ok_or(VaultError::JobNotFound)?;
            if job.status == JobStatus::Slashed
                || judge.is_trace_slashed(&job.model_slot, &job.trace_root)
            {
                return void_claim(&env, vault, claim, true);
            }
            if job.status == JobStatus::Disputed {
                return Err(VaultError::DisputeInProgress);
            }
            // A failed dispute resets `job.created_ledger`, so count from the later of
            // `close_initiated_ledger` and `job.created_ledger` — ensuring one full,
            // uninterrupted challenge window in which the buyer could have disputed.
            window_start = window_start.max(job.created_ledger);
        }
        // Never skipped on `JobStatus::Finalized`: only a proven slash resolves early.
        require_challenge_window_elapsed(&env, &vault, window_start)?;

        let mut settled_vault = vault.clone();
        let mut settled_claim = claim.clone();
        settled_vault.release(claim.claimed_amount)?;
        match settle_honest(&env, &cfg, &mut settled_vault, &mut settled_claim, false) {
            Ok(()) => Ok(settled_claim),
            Err(VaultError::PayoutRefused) if vault.exit_unlocked(env.ledger().sequence()) => {
                void_claim(&env, vault, claim, false)
            }
            Err(e) => Err(e),
        }
    }

    /// Permissionlessly void a Tier A claim whose judge record can never settle.
    //
    // Keeps `finalize_exit` from deadlocking. Requires both the challenge window and the lease's
    // claim deadline to have passed, and the bound judge record to be missing, slashed, or in a
    // dispute the worker defaulted. Rejects honest settleable Tier A claims and every Tier B claim.
    pub fn reclaim_stalled_claim(
        env: Env,
        vault_id: u64,
        provider: Address,
        lease_id: u64,
    ) -> Result<LeaseClaim, VaultError> {
        let cfg = load_config(&env)?;
        let vault = load_vault(&env, vault_id)?;
        let claim = load_pending_claim(&env, vault_id, &provider, lease_id)?;
        if claim.tier != LeaseTier::OpmlVerified {
            return Err(VaultError::InvalidLeaseTier);
        }
        require_challenge_window_elapsed(&env, &vault, claim.close_initiated_ledger)?;
        let now = env.ledger().sequence();
        if now <= add_ledgers(claim.lease_expiry_ledger, cfg.claim_grace_ledgers)? {
            return Err(VaultError::LeaseNotExpired);
        }

        let judge = OpmlJudgeClient::new(&env, &cfg.opml_judge);
        let fraud = match fetch_job(&judge, claim.opml_job_id)? {
            None => false,
            Some(job)
                if job.status == JobStatus::Slashed
                    || judge.is_trace_slashed(&job.model_slot, &job.trace_root) =>
            {
                true
            }
            Some(job) if job.status == JobStatus::Disputed => {
                match fetch_dispute(&judge, claim.opml_job_id)? {
                    None => false,
                    Some(dispute) => {
                        let worker_defaulted = dispute.lo < dispute.hi
                            && !dispute.awaiting_challenger
                            && now > dispute.turn_deadline_ledger;
                        if !worker_defaulted {
                            return Err(VaultError::DisputeInProgress);
                        }
                        true
                    }
                }
            }
            Some(_) => return Err(VaultError::ClaimNotStalled),
        };
        void_claim(&env, vault, claim, fraud)
    }

    /// Withdraw unleased funds immediately with a short-lived Router ticket.
    #[allow(clippy::too_many_arguments)]
    pub fn withdraw_instant(
        env: Env,
        vault_id: u64,
        amount: i128,
        withdraw_nonce: u64,
        max_withdraw_amount: i128,
        expiry_ledger: u32,
        router_signer_pk: BytesN<32>,
        router_sig: BytesN<64>,
    ) -> Result<VaultAccount, VaultError> {
        let cfg = load_config(&env)?;
        let mut vault = load_vault(&env, vault_id)?;
        vault.client.require_auth();

        if vault.status != VaultStatus::Active {
            return Err(VaultError::InvalidVaultStatus);
        }
        if withdraw_nonce != vault.withdraw_nonce {
            return Err(VaultError::InvalidWithdrawNonce);
        }
        if env.ledger().sequence() > expiry_ledger {
            return Err(VaultError::WithdrawTicketExpired);
        }
        if amount <= 0 || amount > max_withdraw_amount {
            return Err(VaultError::InvalidWithdrawAmount);
        }
        if max_withdraw_amount > vault.available_balance {
            return Err(VaultError::AmountExceedsAvailable);
        }
        check_router_signer(&env, &cfg, &router_signer_pk)?;
        env.crypto().ed25519_verify(
            &router_signer_pk,
            &build_withdraw_preimage(
                &env,
                &WireDomain::current(&env)?,
                vault_id,
                withdraw_nonce,
                max_withdraw_amount,
                expiry_ledger,
            ),
            &router_sig,
        );

        vault.withdraw(amount)?;
        vault.withdraw_nonce = withdraw_nonce
            .checked_add(1)
            .ok_or(VaultError::ArithmeticOverflow)?;
        save_vault(&env, &vault)?;
        send_tokens(&env, &vault.token, &vault.client, amount);

        VaultWithdrawn {
            vault_id,
            client: vault.client.clone(),
            amount,
            withdraw_nonce,
            available_balance: vault.available_balance,
        }
        .publish(&env);

        Ok(vault)
    }

    /// Start the trustless exit; needs no Router signature.
    //
    // Every lease signed before this call can still be claimed up to `exit_unlock_ledger`.
    pub fn request_exit(env: Env, vault_id: u64) -> Result<VaultAccount, VaultError> {
        let cfg = load_config(&env)?;
        let mut vault = load_vault(&env, vault_id)?;
        vault.client.require_auth();

        if vault.status != VaultStatus::Active {
            return Err(VaultError::InvalidVaultStatus);
        }
        vault.status = VaultStatus::Exiting;
        vault.exit_unlock_ledger = add_ledgers(
            env.ledger().sequence(),
            add_ledgers(cfg.max_lease_ttl_ledgers, cfg.claim_grace_ledgers)?,
        )?;
        save_vault(&env, &vault)?;

        VaultExitRequested {
            vault_id,
            client: vault.client.clone(),
            exit_unlock_ledger: vault.exit_unlock_ledger,
        }
        .publish(&env);

        Ok(vault)
    }

    /// Permissionlessly return the full remaining balance to `vault.client` and close the vault.
    pub fn finalize_exit(env: Env, vault_id: u64) -> Result<VaultAccount, VaultError> {
        let mut vault = load_vault(&env, vault_id)?;
        if vault.status != VaultStatus::Exiting {
            return Err(VaultError::InvalidVaultStatus);
        }
        if !vault.exit_unlocked(env.ledger().sequence()) {
            return Err(VaultError::ExitNotUnlocked);
        }
        if vault.pending_claim_count != 0 {
            return Err(VaultError::PendingClaimsExist);
        }

        let refunded_amount = vault.available_balance;
        vault.withdraw(refunded_amount)?;
        vault.status = VaultStatus::Closed;
        save_vault(&env, &vault)?;
        send_tokens(&env, &vault.token, &vault.client, refunded_amount);

        VaultClosed {
            vault_id,
            client: vault.client.clone(),
            refunded_amount,
        }
        .publish(&env);

        Ok(vault)
    }

    /// Return the vault contract configuration.
    pub fn get_config(env: Env) -> Result<VaultConfig, VaultError> {
        load_config(&env)
    }

    /// Fetch a vault by ID.
    pub fn get_vault(env: Env, vault_id: u64) -> Result<VaultAccount, VaultError> {
        load_vault(&env, vault_id)
    }

    /// Fetch the claim recorded for one lease.
    pub fn get_lease_claim(
        env: Env,
        vault_id: u64,
        provider: Address,
        lease_id: u64,
    ) -> Result<LeaseClaim, VaultError> {
        find_claim(&env, vault_id, &provider, lease_id).ok_or(VaultError::ClaimNotFound)
    }

    /// Return the number of vaults ever opened.
    pub fn get_vault_count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::VaultCount)
            .unwrap_or(0u64)
    }
}

#[cfg(test)]
mod test {
    extern crate alloc;
    extern crate std;

    use super::*;
    use alloc::{format, string::String, string::ToString, vec, vec::Vec as AllocVec};
    use ed25519_dalek::{Signer, SigningKey};
    use opml_judge::{
        JobStatus as RealJobStatus, OpmlJudge, OpmlJudgeClient as RealOpmlJudgeClient,
    };
    use serde_json::{json, Value};
    use soroban_sdk::{
        testutils::{Address as _, Events as _, Ledger as _},
        token::{StellarAssetClient, TokenClient},
        xdr::{Limits, ReadXdr, ScSpecEntry, ScSpecTypeDef},
        InvokeError, String as SorobanString, Symbol, Vec,
    };
    use std::{env as host_env, fs, path::PathBuf, println};

    const XLM: i128 = 10_000_000;
    const START_LEDGER: u32 = 1_000;
    const MAX_TTL: u32 = 360;
    const GRACE: u32 = 60;
    const VAULT_WINDOW: u32 = 60;
    const JUDGE_WINDOW: u32 = 120;
    const ROUND_TIMEOUT: u32 = 50;
    const JOB_STAKE: i128 = 100 * XLM;
    const MODEL_SLOT: u32 = 3;
    const RELAY_SLOT: u32 = 901;
    const LEASE_CAP: i128 = XLM;

    const TESTNET_PASSPHRASE: &str = "Test SDF Network ; September 2015";
    const SAMPLE_VAULT: &str = "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH";
    const SAMPLE_PROVIDER_G: &str = "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV";
    const SAMPLE_PROVIDER_C: &str = "CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2";

    /// `Err(Some(e))` is a typed contract error; `Err(None)` is a host abort such as a failed
    /// `ed25519_verify` or `require_auth`.
    type Outcome<T> = Result<T, Option<VaultError>>;

    fn outcome<T, C>(r: Result<Result<T, C>, Result<VaultError, InvokeError>>) -> Outcome<T> {
        match r {
            Ok(Ok(v)) => Ok(v),
            Err(Ok(e)) => Err(Some(e)),
            _ => Err(None),
        }
    }

    fn fails_with<T>(e: VaultError) -> Outcome<T> {
        Err(Some(e))
    }

    fn keypair(env: &Env, seed: u8) -> (SigningKey, BytesN<32>) {
        let sk = SigningKey::from_bytes(&[seed; 32]);
        let pk = BytesN::from_array(env, &sk.verifying_key().to_bytes());
        (sk, pk)
    }

    fn sign(env: &Env, sk: &SigningKey, preimage: &Bytes) -> BytesN<64> {
        BytesN::from_array(env, &sk.sign(&preimage.to_alloc_vec()).to_bytes())
    }

    fn hash(env: &Env, fill: u8) -> BytesN<32> {
        BytesN::from_array(env, &[fill; 32])
    }

    fn address(env: &Env, strkey: &str) -> Address {
        Address::from_string(&SorobanString::from_str(env, strkey))
    }

    fn network_id(env: &Env, passphrase: &str) -> [u8; 32] {
        env.crypto()
            .sha256(&Bytes::from_slice(env, passphrase.as_bytes()))
            .to_array()
    }

    /// A fully signed lease + voucher pair, mutable so tests can tamper with single fields.
    #[derive(Clone)]
    struct Signed {
        lease: LeaseTicket,
        voucher: VaultVoucher,
        router_signer_pk: BytesN<32>,
        router_sig: BytesN<64>,
        client_sig: BytesN<64>,
    }

    struct Harness {
        env: Env,
        judge_id: Address,
        judge: RealOpmlJudgeClient<'static>,
        contract: Address,
        vault: MppVaultClient<'static>,
        admin: Address,
        treasury: Address,
        token_id: Address,
        token: TokenClient<'static>,
        asset: StellarAssetClient<'static>,
        router_sk: SigningKey,
        router_pk: BytesN<32>,
        buyer: Address,
        buyer_sk: SigningKey,
        buyer_pk: BytesN<32>,
    }

    impl Harness {
        fn new(fee_bps: u32) -> Self {
            Self::with_wasm(fee_bps, None)
        }

        fn with_wasm(fee_bps: u32, wasm: Option<(&[u8], &[u8])>) -> Self {
            let env = Env::default();
            env.mock_all_auths();
            env.cost_estimate().disable_resource_limits();
            env.ledger().set_sequence_number(START_LEDGER);
            env.ledger().set_timestamp(1_766_000_000);
            env.ledger()
                .set_network_id(network_id(&env, TESTNET_PASSPHRASE));

            let admin = Address::generate(&env);
            let treasury = Address::generate(&env);
            let token_id = env
                .register_stellar_asset_contract_v2(Address::generate(&env))
                .address();
            let (router_sk, router_pk) = keypair(&env, 0x11);
            let (buyer_sk, buyer_pk) = keypair(&env, 0x22);

            let judge_args = (
                admin.clone(),
                token_id.clone(),
                JUDGE_WINDOW,
                ROUND_TIMEOUT,
                10 * XLM,
            );
            let judge_id = match wasm {
                Some((_, judge_wasm)) => env.register(judge_wasm, judge_args),
                None => env.register(OpmlJudge, judge_args),
            };
            let judge = RealOpmlJudgeClient::new(&env, &judge_id);
            judge.register_model(
                &MODEL_SLOT,
                &Bytes::from_slice(&env, b"Qwen/Qwen3-30B-A3B-Instruct-2507"),
                &48,
                &2048,
                &1, // QUANT_INT8
                &hash(&env, 0x07),
                &JOB_STAKE,
            );

            let vault_args = (
                admin.clone(),
                judge_id.clone(),
                router_pk.clone(),
                MAX_TTL,
                GRACE,
                fee_bps,
                treasury.clone(),
            );
            let contract = match wasm {
                Some((vault_wasm, _)) => env.register(vault_wasm, vault_args),
                None => env.register(MppVault, vault_args),
            };

            let buyer = Address::generate(&env);
            let asset = StellarAssetClient::new(&env, &token_id);
            asset.mint(&buyer, &(1_000 * XLM));

            Self {
                judge_id,
                judge,
                vault: MppVaultClient::new(&env, &contract),
                contract,
                admin,
                treasury,
                token: TokenClient::new(&env, &token_id),
                asset,
                token_id,
                router_sk,
                router_pk,
                buyer,
                buyer_sk,
                buyer_pk,
                env,
            }
        }

        fn now(&self) -> u32 {
            self.env.ledger().sequence()
        }

        fn advance(&self, ledgers: u32) {
            self.env.ledger().set_sequence_number(self.now() + ledgers);
        }

        fn open(&self, deposit: i128) -> u64 {
            self.vault.open_vault(
                &self.buyer,
                &self.buyer_pk,
                &self.token_id,
                &deposit,
                &VAULT_WINDOW,
            )
        }

        fn host(&self) -> Address {
            let provider = Address::generate(&self.env);
            self.asset.mint(&provider, &(10 * JOB_STAKE));
            provider
        }

        fn domain(&self) -> WireDomain {
            WireDomain {
                network_id: self.env.ledger().network_id().to_array(),
                vault_contract_id_32: extract_contract_id_32(&self.env, &self.contract).unwrap(),
            }
        }

        fn sign_with(
            &self,
            domain: &WireDomain,
            router: (&SigningKey, &BytesN<32>),
            lease: LeaseTicket,
            voucher: VaultVoucher,
        ) -> Signed {
            Signed {
                router_signer_pk: router.1.clone(),
                router_sig: sign(
                    &self.env,
                    router.0,
                    &build_lease_preimage(&self.env, domain, &lease),
                ),
                client_sig: sign(
                    &self.env,
                    &self.buyer_sk,
                    &build_voucher_preimage(&self.env, domain, &lease, &voucher),
                ),
                lease,
                voucher,
            }
        }

        /// Re-sign after a test edits lease or voucher fields.
        fn resign(&self, s: &Signed) -> Signed {
            self.sign_with(
                &self.domain(),
                (&self.router_sk, &self.router_pk),
                s.lease.clone(),
                s.voucher.clone(),
            )
        }

        /// A correctly signed lease valid for 200 ledgers. The trace root is unique per lease.
        fn signed(
            &self,
            vault_id: u64,
            provider: &Address,
            lease_id: u64,
            tier: LeaseTier,
            amount: i128,
        ) -> Signed {
            let (model_slot, trace_root) = match tier {
                LeaseTier::OpmlVerified => (MODEL_SLOT, hash(&self.env, 0x40 + lease_id as u8)),
                LeaseTier::UnverifiedRelay => (RELAY_SLOT, hash(&self.env, 0)),
            };
            self.sign_with(
                &self.domain(),
                (&self.router_sk, &self.router_pk),
                LeaseTicket {
                    vault_id,
                    provider: provider.clone(),
                    lease_id,
                    tier,
                    cap_stroops: LEASE_CAP,
                    expiry_ledger: self.now() + 200,
                },
                VaultVoucher {
                    model_slot,
                    voucher_seq: 5,
                    cumulative_amount: amount,
                    trace_root,
                    response_hash: hash(&self.env, 0x99),
                },
            )
        }

        fn submit_job(&self, s: &Signed) -> u64 {
            self.judge.submit_inference(
                &s.lease.provider,
                &s.voucher.model_slot,
                &hash(&self.env, 0x01),
                &s.voucher.response_hash,
                &s.voucher.trace_root,
                &JOB_STAKE,
            )
        }

        fn verify(&self, s: &Signed) -> Outcome<bool> {
            outcome(self.vault.try_verify_lease_voucher_readonly(
                &s.lease.vault_id,
                &s.lease.provider,
                &s.lease.lease_id,
                &s.lease.tier,
                &s.voucher.model_slot,
                &s.lease.cap_stroops,
                &s.lease.expiry_ledger,
                &s.router_signer_pk,
                &s.router_sig,
                &s.voucher.voucher_seq,
                &s.voucher.cumulative_amount,
                &s.voucher.trace_root,
                &s.voucher.response_hash,
                &s.client_sig,
            ))
        }

        fn coop(&self, s: &Signed) -> Outcome<LeaseClaim> {
            outcome(self.vault.try_cooperative_lease_settle(
                &s.lease.vault_id,
                &s.lease.provider,
                &s.lease.lease_id,
                &s.lease.tier,
                &s.voucher.model_slot,
                &s.lease.cap_stroops,
                &s.lease.expiry_ledger,
                &s.router_signer_pk,
                &s.router_sig,
                &s.voucher.voucher_seq,
                &s.voucher.cumulative_amount,
                &s.voucher.trace_root,
                &s.voucher.response_hash,
                &s.client_sig,
            ))
        }

        fn opml(&self, s: &Signed, job_id: u64) -> Outcome<LeaseClaim> {
            outcome(self.vault.try_initiate_opml_lease_claim(
                &s.lease.vault_id,
                &s.lease.provider,
                &s.lease.lease_id,
                &s.voucher.model_slot,
                &s.lease.cap_stroops,
                &s.lease.expiry_ledger,
                &s.router_signer_pk,
                &s.router_sig,
                &s.voucher.voucher_seq,
                &s.voucher.cumulative_amount,
                &s.voucher.trace_root,
                &s.voucher.response_hash,
                &s.client_sig,
                &job_id,
            ))
        }

        fn relay(&self, s: &Signed) -> Outcome<LeaseClaim> {
            outcome(self.vault.try_initiate_relay_lease_claim(
                &s.lease.vault_id,
                &s.lease.provider,
                &s.lease.lease_id,
                &s.voucher.model_slot,
                &s.lease.cap_stroops,
                &s.lease.expiry_ledger,
                &s.router_signer_pk,
                &s.router_sig,
                &s.voucher.voucher_seq,
                &s.voucher.cumulative_amount,
                &s.voucher.trace_root,
                &s.voucher.response_hash,
                &s.client_sig,
            ))
        }

        fn settle(&self, s: &Signed) -> Outcome<LeaseClaim> {
            outcome(self.vault.try_settle_lease_claim(
                &s.lease.vault_id,
                &s.lease.provider,
                &s.lease.lease_id,
            ))
        }

        fn reclaim(&self, s: &Signed) -> Outcome<LeaseClaim> {
            outcome(self.vault.try_reclaim_stalled_claim(
                &s.lease.vault_id,
                &s.lease.provider,
                &s.lease.lease_id,
            ))
        }

        fn withdraw_ticket(&self, vault_id: u64, nonce: u64, max: i128, expiry: u32) -> BytesN<64> {
            sign(
                &self.env,
                &self.router_sk,
                &build_withdraw_preimage(&self.env, &self.domain(), vault_id, nonce, max, expiry),
            )
        }

        fn withdraw(
            &self,
            vault_id: u64,
            amount: i128,
            nonce: u64,
            max: i128,
            expiry: u32,
            sig: &BytesN<64>,
        ) -> Outcome<VaultAccount> {
            outcome(self.vault.try_withdraw_instant(
                &vault_id,
                &amount,
                &nonce,
                &max,
                &expiry,
                &self.router_pk,
                sig,
            ))
        }

        /// Slash `job_id` through a real dispute whose worker misses its first turn.
        fn slash_by_worker_timeout(&self, job_id: u64) {
            self.judge.open_dispute(&self.buyer, &job_id);
            self.advance(ROUND_TIMEOUT + 1);
            assert_eq!(
                self.judge.claim_timeout(&job_id).status,
                RealJobStatus::Slashed
            );
        }

        /// Delete a judge record, simulating a job the judge no longer has.
        fn drop_judge_record(&self, kind: &str, job_id: u64) {
            self.env.as_contract(&self.judge_id, || {
                let key = (Symbol::new(&self.env, kind), job_id);
                assert!(self.env.storage().persistent().has(&key));
                self.env.storage().persistent().remove(&key);
            });
        }

        /// Assert the solvency equation on every vault, and that the contract's real token balance
        /// equals everything it still owes.
        fn assert_solvent(&self) {
            let mut owed = 0i128;
            for vault_id in 1..=self.vault.get_vault_count() {
                let v = self.vault.get_vault(&vault_id);
                assert_eq!(
                    v.total_deposited,
                    v.available_balance + v.total_pending + v.total_settled + v.total_withdrawn
                );
                for term in [
                    v.available_balance,
                    v.total_pending,
                    v.total_settled,
                    v.total_withdrawn,
                ] {
                    assert!(term >= 0);
                }
                owed += v.available_balance + v.total_pending;
            }
            assert_eq!(self.token.balance(&self.contract), owed);
        }

        /// Snake-case name of the only event the vault published in the last invocation.
        fn last_event(&self) -> String {
            let events = self.env.events().all().filter_by_contract(&self.contract);
            assert_eq!(events.events().len(), 1);
            let soroban_sdk::xdr::ContractEventBody::V0(body) = &events.events()[0].body;
            match &body.topics[0] {
                soroban_sdk::xdr::ScVal::Symbol(s) => s.to_utf8_string_lossy(),
                other => panic!("unexpected topic {other:?}"),
            }
        }
    }

    // ---- Wire formats and canonical vectors ------------------------------------------------

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn type_name(t: &ScSpecTypeDef) -> String {
        match t {
            ScSpecTypeDef::Bool => "bool".into(),
            ScSpecTypeDef::U32 => "u32".into(),
            ScSpecTypeDef::U64 => "u64".into(),
            ScSpecTypeDef::I128 => "i128".into(),
            ScSpecTypeDef::Address => "Address".into(),
            ScSpecTypeDef::Void => "()".into(),
            ScSpecTypeDef::BytesN(b) => format!("BytesN<{}>", b.n),
            // Native builds qualify the name with its crate path; the WASM spec does not.
            ScSpecTypeDef::Udt(u) => {
                let name = u.name.to_utf8_string_lossy();
                name.rsplit("::").next().unwrap().to_string()
            }
            ScSpecTypeDef::Result(r) => format!(
                "Result<{}, {}>",
                type_name(&r.ok_type),
                type_name(&r.error_type)
            ),
            other => panic!("unmapped spec type {other:?}"),
        }
    }

    /// Render a compiled contract-spec entry, so the published ABI is derived from the code.
    fn spec_json(xdr: &[u8]) -> Value {
        match ScSpecEntry::from_xdr(xdr, Limits::none()).unwrap() {
            ScSpecEntry::FunctionV0(f) => json!({
                "name": f.name.to_utf8_string_lossy(),
                "params": f.inputs.iter().map(|i| json!({
                    "name": i.name.to_utf8_string_lossy(),
                    "type": type_name(&i.type_),
                })).collect::<AllocVec<_>>(),
                "returns": f.outputs.iter().map(type_name).next().unwrap_or("()".into()),
            }),
            ScSpecEntry::UdtStructV0(s) => {
                let mut fields: AllocVec<_> = s
                    .fields
                    .iter()
                    .map(|f| (f.name.to_utf8_string_lossy(), type_name(&f.type_)))
                    .collect();
                fields.sort();
                fields
                    .into_iter()
                    .map(|(name, ty)| json!({ "name": name, "type": ty }))
                    .collect()
            }
            ScSpecEntry::UdtEnumV0(e) => e
                .cases
                .iter()
                .map(|c| (c.name.to_utf8_string_lossy(), json!(c.value)))
                .collect::<serde_json::Map<_, _>>()
                .into(),
            ScSpecEntry::UdtErrorEnumV0(e) => e
                .cases
                .iter()
                .map(|c| (c.name.to_utf8_string_lossy(), json!(c.value)))
                .collect::<serde_json::Map<_, _>>()
                .into(),
            ScSpecEntry::EventV0(e) => json!({
                "topic": e.prefix_topics[0].to_utf8_string_lossy(),
                "data": e.params.iter().map(|p| json!({
                    "name": p.name.to_utf8_string_lossy(),
                    "type": type_name(&p.type_),
                })).collect::<AllocVec<_>>(),
            }),
            other => panic!("unmapped spec entry {other:?}"),
        }
    }

    /// Inputs behind the published vectors. Every numeric field differs, so a consumer that swaps
    /// two fields cannot reproduce the hex by accident.
    fn vector_inputs(
        env: &Env,
        provider: &Address,
        tier: LeaseTier,
    ) -> (LeaseTicket, VaultVoucher) {
        let relay = tier == LeaseTier::UnverifiedRelay;
        (
            LeaseTicket {
                vault_id: 42,
                provider: provider.clone(),
                lease_id: if relay { 8 } else { 7 },
                tier,
                cap_stroops: 5_000_000,
                expiry_ledger: 1_200_300,
            },
            VaultVoucher {
                model_slot: if relay { 17 } else { 3 },
                voucher_seq: 12,
                cumulative_amount: 1_234_567,
                trace_root: hash(env, if relay { 0 } else { 0xAA }),
                response_hash: hash(env, 0x55),
            },
        )
    }

    const VECTOR_WITHDRAW: (u64, u64, i128, u32) = (42, 5, 30_000_000, 1_200_024);

    fn preimage_json(signer: &str, inputs: Value, preimage: &Bytes, sk: &SigningKey) -> Value {
        let raw = preimage.to_alloc_vec();
        json!({
            "length": raw.len(),
            "signer": signer,
            "inputs": inputs,
            "preimage_hex": hex(&raw),
            "signature_hex": hex(&sk.sign(&raw).to_bytes()),
        })
    }

    fn lease_vectors(env: &Env, domain: &WireDomain, strkey: &str, tier: LeaseTier) -> Value {
        let provider = address(env, strkey);
        let (lease, voucher) = vector_inputs(env, &provider, tier);
        let common = json!({
            "vault_id": lease.vault_id.to_string(),
            "provider": strkey,
            "provider_xdr_hash_hex": hex(&provider_xdr_hash(env, &provider).to_array()),
            "lease_id": lease.lease_id.to_string(),
        });
        let with = |extra: Value| {
            let mut out = common.clone();
            out.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            out
        };
        let final_amount = voucher.cumulative_amount;
        json!({
            "STARCAST_VLT_LS1": preimage_json(
                "router",
                with(json!({
                    "tier": lease.tier as u32,
                    "cap_stroops": lease.cap_stroops.to_string(),
                    "expiry_ledger": lease.expiry_ledger,
                })),
                &build_lease_preimage(env, domain, &lease),
                &keypair(env, 0x11).0,
            ),
            "STARCAST_VLT_VC1": preimage_json(
                "client",
                with(json!({
                    "tier": lease.tier as u32,
                    "model_slot": voucher.model_slot,
                    "voucher_seq": voucher.voucher_seq.to_string(),
                    "cumulative_amount": voucher.cumulative_amount.to_string(),
                    "trace_root_hex": hex(&voucher.trace_root.to_array()),
                    "response_hash_hex": hex(&voucher.response_hash.to_array()),
                })),
                &build_voucher_preimage(env, domain, &lease, &voucher),
                &keypair(env, 0x22).0,
            ),
            "STARCAST_VLT_RL1": preimage_json(
                "provider",
                with(json!({ "final_amount_stroops": final_amount.to_string() })),
                &build_lease_release_preimage(
                    env, domain, lease.vault_id, &provider, lease.lease_id, final_amount,
                ),
                &keypair(env, 0x33).0,
            ),
        })
    }

    fn canonical_vectors(env: &Env) -> Value {
        let domain = WireDomain {
            network_id: network_id(env, TESTNET_PASSPHRASE),
            vault_contract_id_32: extract_contract_id_32(env, &address(env, SAMPLE_VAULT)).unwrap(),
        };
        let provider_hash = |strkey| hex(&provider_xdr_hash(env, &address(env, strkey)).to_array());
        let (vault_id, nonce, max, expiry) = VECTOR_WITHDRAW;

        let mut preimages = lease_vectors(env, &domain, SAMPLE_PROVIDER_G, LeaseTier::OpmlVerified);
        preimages["STARCAST_VLT_WD1"] = preimage_json(
            "router",
            json!({
                "vault_id": vault_id.to_string(),
                "withdraw_nonce": nonce.to_string(),
                "max_withdraw_amount": max.to_string(),
                "expiry_ledger": expiry,
            }),
            &build_withdraw_preimage(env, &domain, vault_id, nonce, max, expiry),
            &keypair(env, 0x11).0,
        );
        let test_key = |seed: u8| {
            json!({
                "seed_hex": hex(&[seed; 32]),
                "public_key_hex": hex(&keypair(env, seed).1.to_array()),
            })
        };

        json!({
            "schema": "starcast-vault-vectors/1",
            "encoding": "u64 and i128 values are decimal strings; u32 values are JSON numbers. All preimage integers are big-endian. type field lists are in alphabetical ScMap key order. Enums are ScVal::U32.",
            "network_passphrase": TESTNET_PASSPHRASE,
            "network_id_hex": hex(&domain.network_id),
            "sample_vault_contract_id": SAMPLE_VAULT,
            "sample_vault_contract_id_32_hex": hex(&domain.vault_contract_id_32),
            "sample_provider_account": SAMPLE_PROVIDER_G,
            "sample_provider_account_xdr_hash_hex": provider_hash(SAMPLE_PROVIDER_G),
            "sample_provider_contract": SAMPLE_PROVIDER_C,
            "sample_provider_contract_xdr_hash_hex": provider_hash(SAMPLE_PROVIDER_C),
            "test_keys": {
                "note": "Public test-only Ed25519 seeds. The provider key signs the RL1 vectors only; it is not the key of either sample provider address.",
                "router": test_key(0x11),
                "client": test_key(0x22),
                "provider": test_key(0x33),
            },
            "preimages": preimages,
            "preimages_contract_provider_tier_b":
                lease_vectors(env, &domain, SAMPLE_PROVIDER_C, LeaseTier::UnverifiedRelay),
            "types": {
                "VaultConfig": spec_json(&VaultConfig::spec_xdr()),
                "VaultAccount": spec_json(&VaultAccount::spec_xdr()),
                "LeaseClaim": spec_json(&LeaseClaim::spec_xdr()),
            },
            "enums": {
                "VaultStatus": spec_json(&VaultStatus::spec_xdr()),
                "LeaseTier": spec_json(&LeaseTier::spec_xdr()),
                "LeaseClaimStatus": spec_json(&LeaseClaimStatus::spec_xdr()),
            },
            "errors": { "VaultError": spec_json(&VaultError::spec_xdr()) },
            "events": {
                "LeaseSignerRotated": spec_json(&LeaseSignerRotated::spec_xdr()),
                "VaultOpened": spec_json(&VaultOpened::spec_xdr()),
                "VaultToppedUp": spec_json(&VaultToppedUp::spec_xdr()),
                "LeaseClaimInitiated": spec_json(&LeaseClaimInitiated::spec_xdr()),
                "LeaseSettledHonest": spec_json(&LeaseSettledHonest::spec_xdr()),
                "LeaseClaimFraudVoided": spec_json(&LeaseClaimFraudVoided::spec_xdr()),
                "LeaseClaimReclaimed": spec_json(&LeaseClaimReclaimed::spec_xdr()),
                "VaultWithdrawn": spec_json(&VaultWithdrawn::spec_xdr()),
                "VaultExitRequested": spec_json(&VaultExitRequested::spec_xdr()),
                "VaultClosed": spec_json(&VaultClosed::spec_xdr()),
            },
            "entrypoints": [
                spec_json(&MppVault::spec_xdr___constructor()),
                spec_json(&MppVault::spec_xdr_rotate_lease_signer()),
                spec_json(&MppVault::spec_xdr_open_vault()),
                spec_json(&MppVault::spec_xdr_top_up_vault()),
                spec_json(&MppVault::spec_xdr_verify_lease_voucher_readonly()),
                spec_json(&MppVault::spec_xdr_cooperative_lease_settle()),
                spec_json(&MppVault::spec_xdr_initiate_opml_lease_claim()),
                spec_json(&MppVault::spec_xdr_initiate_relay_lease_claim()),
                spec_json(&MppVault::spec_xdr_settle_lease_claim()),
                spec_json(&MppVault::spec_xdr_reclaim_stalled_claim()),
                spec_json(&MppVault::spec_xdr_withdraw_instant()),
                spec_json(&MppVault::spec_xdr_request_exit()),
                spec_json(&MppVault::spec_xdr_finalize_exit()),
                spec_json(&MppVault::spec_xdr_get_config()),
                spec_json(&MppVault::spec_xdr_get_vault()),
                spec_json(&MppVault::spec_xdr_get_lease_claim()),
                spec_json(&MppVault::spec_xdr_get_vault_count()),
            ],
        })
    }

    /// The committed vectors must equal what the code produces. Regenerate after an intended wire
    /// or ABI change with `UPDATE_VAULT_VECTORS=1 cargo test -p mpp-vault canonical_vectors`.
    #[test]
    fn canonical_vectors_match_committed_file() {
        let env = Env::default();
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("testdata/vault-vectors.json");
        let rendered = serde_json::to_string_pretty(&canonical_vectors(&env)).unwrap() + "\n";
        if host_env::var_os("UPDATE_VAULT_VECTORS").is_some() {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, &rendered).unwrap();
        }
        assert_eq!(fs::read_to_string(&path).unwrap(), rendered);
    }

    #[test]
    fn preimages_follow_the_documented_byte_offsets() {
        let env = Env::default();
        let domain = WireDomain {
            network_id: [0xE1; 32],
            vault_contract_id_32: [0xE2; 32],
        };
        for (strkey, tier) in [
            (SAMPLE_PROVIDER_G, LeaseTier::OpmlVerified),
            (SAMPLE_PROVIDER_C, LeaseTier::UnverifiedRelay),
        ] {
            let provider = address(&env, strkey);
            let (lease, voucher) = vector_inputs(&env, &provider, tier);
            let provider_hash = provider_xdr_hash(&env, &provider).to_array();
            let check_header = |raw: &[u8], tag: &[u8; 16]| {
                assert_eq!(&raw[0..16], tag);
                assert_eq!(raw[16..48], [0xE1; 32]);
                assert_eq!(raw[48..80], [0xE2; 32]);
                assert_eq!(raw[80..88], 42u64.to_be_bytes());
            };

            let ls1 = build_lease_preimage(&env, &domain, &lease).to_alloc_vec();
            assert_eq!(ls1.len(), LEASE_PREIMAGE_LEN);
            check_header(&ls1, b"STARCAST_VLT_LS1");
            assert_eq!(ls1[88..120], provider_hash);
            assert_eq!(ls1[120..128], lease.lease_id.to_be_bytes());
            assert_eq!(ls1[128..132], (tier as u32).to_be_bytes());
            assert_eq!(ls1[132..148], 5_000_000i128.to_be_bytes());
            assert_eq!(ls1[148..152], 1_200_300u32.to_be_bytes());

            let vc1 = build_voucher_preimage(&env, &domain, &lease, &voucher).to_alloc_vec();
            assert_eq!(vc1.len(), VOUCHER_PREIMAGE_LEN);
            check_header(&vc1, b"STARCAST_VLT_VC1");
            assert_eq!(vc1[88..120], provider_hash);
            assert_eq!(vc1[120..128], lease.lease_id.to_be_bytes());
            assert_eq!(vc1[128..132], (tier as u32).to_be_bytes());
            assert_eq!(vc1[132..136], voucher.model_slot.to_be_bytes());
            assert_eq!(vc1[136..144], 12u64.to_be_bytes());
            assert_eq!(vc1[144..160], 1_234_567i128.to_be_bytes());
            assert_eq!(vc1[160..192], voucher.trace_root.to_array());
            assert_eq!(vc1[192..224], [0x55; 32]);

            let rl1 = build_lease_release_preimage(&env, &domain, 42, &provider, 7, 1_234_567)
                .to_alloc_vec();
            assert_eq!(rl1.len(), RELEASE_PREIMAGE_LEN);
            check_header(&rl1, b"STARCAST_VLT_RL1");
            assert_eq!(rl1[88..120], provider_hash);
            assert_eq!(rl1[120..128], 7u64.to_be_bytes());
            assert_eq!(rl1[128..144], 1_234_567i128.to_be_bytes());
        }

        let wd1 =
            build_withdraw_preimage(&env, &domain, 42, 5, 30_000_000, 1_200_024).to_alloc_vec();
        assert_eq!(wd1.len(), WITHDRAW_PREIMAGE_LEN);
        assert_eq!(&wd1[0..16], b"STARCAST_VLT_WD1");
        assert_eq!(wd1[80..88], 42u64.to_be_bytes());
        assert_eq!(wd1[88..96], 5u64.to_be_bytes());
        assert_eq!(wd1[96..112], 30_000_000i128.to_be_bytes());
        assert_eq!(wd1[112..116], 1_200_024u32.to_be_bytes());

        assert_eq!(
            extract_contract_id_32(&env, &address(&env, SAMPLE_PROVIDER_G)),
            Err(VaultError::InvalidContractAddress)
        );
    }

    /// Deploy at the sample contract ID and feed the published signatures to the real entrypoints.
    #[test]
    fn published_vector_signatures_are_accepted_on_chain() {
        let h = Harness::new(0);
        let sample = address(&h.env, SAMPLE_VAULT);
        h.env.register_at(
            &sample,
            MppVault,
            (
                h.admin.clone(),
                h.judge_id.clone(),
                h.router_pk.clone(),
                MAX_TTL,
                GRACE,
                0u32,
                h.treasury.clone(),
            ),
        );
        let h = Harness {
            vault: MppVaultClient::new(&h.env, &sample),
            contract: sample.clone(),
            ..h
        };
        h.env.ledger().set_sequence_number(1_200_000);
        h.env.as_contract(&sample, || {
            h.env.storage().instance().set(&DataKey::VaultCount, &41u64);
        });
        let vault_id = h.open(5 * XLM);
        assert_eq!(vault_id, 42);

        let vectors = canonical_vectors(&h.env);
        let sig = |set: &str, tag: &str| {
            let hex = vectors[set][tag]["signature_hex"].as_str().unwrap();
            let mut out = [0u8; 64];
            for (i, byte) in out.iter_mut().enumerate() {
                *byte = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap();
            }
            BytesN::from_array(&h.env, &out)
        };
        for (set, strkey, tier) in [
            ("preimages", SAMPLE_PROVIDER_G, LeaseTier::OpmlVerified),
            (
                "preimages_contract_provider_tier_b",
                SAMPLE_PROVIDER_C,
                LeaseTier::UnverifiedRelay,
            ),
        ] {
            let (lease, voucher) = vector_inputs(&h.env, &address(&h.env, strkey), tier);
            let signed = Signed {
                lease,
                voucher,
                router_signer_pk: h.router_pk.clone(),
                router_sig: sig(set, "STARCAST_VLT_LS1"),
                client_sig: sig(set, "STARCAST_VLT_VC1"),
            };
            assert_eq!(h.verify(&signed), Ok(true));
        }

        let (vault_id, nonce, max, expiry) = VECTOR_WITHDRAW;
        h.env.as_contract(&sample, || {
            let mut v = load_vault(&h.env, vault_id).unwrap();
            v.withdraw_nonce = nonce;
            save_vault(&h.env, &v).unwrap();
        });
        let v = h
            .withdraw(
                vault_id,
                max,
                nonce,
                max,
                expiry,
                &sig("preimages", "STARCAST_VLT_WD1"),
            )
            .unwrap();
        assert_eq!(v.withdraw_nonce, nonce + 1);
        assert_eq!(v.available_balance, 5 * XLM - max);
    }

    // ---- Deployment, funding, and authorization --------------------------------------------

    #[test]
    fn constructor_rejects_invalid_config() {
        let env = Env::default();
        let deploy = |pk: [u8; 32], ttl: u32, grace: u32, fee: u32| {
            let a = Address::generate(&env);
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                env.register(
                    MppVault,
                    (
                        a.clone(),
                        a.clone(),
                        BytesN::from_array(&env, &pk),
                        ttl,
                        grace,
                        fee,
                        a,
                    ),
                )
            }))
            .is_ok()
        };
        assert!(deploy([1; 32], MAX_TTL, GRACE, 0));
        assert!(deploy([1; 32], MAX_TTL, GRACE, 1_000));
        assert!(!deploy([1; 32], MAX_TTL, GRACE, 1_001));
        assert!(!deploy([1; 32], 0, GRACE, 0));
        assert!(!deploy([1; 32], MAX_TTL, 0, 0));
        assert!(!deploy([1; 32], u32::MAX, 1, 0));
        assert!(!deploy([0; 32], MAX_TTL, GRACE, 0));
    }

    #[test]
    fn open_and_top_up_track_exact_deposits() {
        let h = Harness::new(25);
        let cfg = h.vault.get_config();
        assert_eq!(cfg.admin, h.admin);
        assert_eq!(cfg.opml_judge, h.judge_id);
        assert_eq!(cfg.lease_signer_pk, h.router_pk);
        assert_eq!(cfg.prev_lease_signer_pk, hash(&h.env, 0));
        assert_eq!(cfg.prev_signer_valid_until, 0);
        assert_eq!(
            (cfg.max_lease_ttl_ledgers, cfg.claim_grace_ledgers),
            (MAX_TTL, GRACE)
        );
        assert_eq!(
            (cfg.protocol_fee_bps, cfg.treasury),
            (25, h.treasury.clone())
        );
        assert_eq!(h.vault.get_vault_count(), 0);

        let vault_id = h.open(5 * XLM);
        assert_eq!(h.last_event(), "vault_opened");
        assert_eq!(vault_id, 1);
        let v = h.vault.get_vault(&vault_id);
        assert_eq!(v.client, h.buyer);
        assert_eq!(v.client_ed25519_pk, h.buyer_pk);
        assert_eq!(v.token, h.token_id);
        assert_eq!((v.total_deposited, v.available_balance), (5 * XLM, 5 * XLM));
        assert_eq!(v.status, VaultStatus::Active);
        assert_eq!((v.withdraw_nonce, v.exit_unlock_ledger), (0, 0));
        assert_eq!(v.opened_at_ms, 1_766_000_000_000);
        h.assert_solvent();

        let v = h.vault.top_up_vault(&vault_id, &(2 * XLM));
        assert_eq!(h.last_event(), "vault_topped_up");
        assert_eq!((v.total_deposited, v.available_balance), (7 * XLM, 7 * XLM));
        assert_eq!(h.open(XLM), 2);
        assert_eq!(h.vault.get_vault_count(), 2);
        h.assert_solvent();

        let open = |pk: &BytesN<32>, deposit: i128, window: u32| {
            outcome(
                h.vault
                    .try_open_vault(&h.buyer, pk, &h.token_id, &deposit, &window),
            )
        };
        assert_eq!(
            open(&h.buyer_pk, 0, 60),
            fails_with(VaultError::InvalidDeposit)
        );
        assert_eq!(
            open(&h.buyer_pk, -1, 60),
            fails_with(VaultError::InvalidDeposit)
        );
        assert_eq!(
            open(&h.buyer_pk, XLM, 0),
            fails_with(VaultError::InvalidWindow)
        );
        assert_eq!(
            open(&hash(&h.env, 0), XLM, 60),
            fails_with(VaultError::InvalidSignerKey)
        );
        for bad in [0, -5] {
            assert_eq!(
                outcome(h.vault.try_top_up_vault(&vault_id, &bad)),
                fails_with(VaultError::InvalidDeposit)
            );
        }
        assert_eq!(
            outcome(h.vault.try_top_up_vault(&77, &XLM)),
            fails_with(VaultError::VaultNotFound)
        );
        assert_eq!(
            outcome(h.vault.try_get_lease_claim(&1, &h.buyer, &1)),
            fails_with(VaultError::ClaimNotFound)
        );
        h.assert_solvent();
    }

    /// Token that keeps one stroop of every transfer.
    #[contract]
    struct SkimToken;

    #[contractimpl]
    impl SkimToken {
        pub fn balance(env: Env, id: Address) -> i128 {
            env.storage().persistent().get(&id).unwrap_or(0)
        }

        pub fn transfer(env: Env, _from: Address, to: Address, amount: i128) {
            let new = Self::balance(env.clone(), to.clone()) + amount - 1;
            env.storage().persistent().set(&to, &new);
        }
    }

    #[test]
    fn open_vault_rejects_tokens_that_deliver_less_than_the_deposit() {
        let h = Harness::new(0);
        let skim = h.env.register(SkimToken, ());
        assert_eq!(
            outcome(
                h.vault
                    .try_open_vault(&h.buyer, &h.buyer_pk, &skim, &XLM, &VAULT_WINDOW)
            ),
            fails_with(VaultError::InvalidDeposit)
        );
        assert_eq!(h.vault.get_vault_count(), 0);
    }

    #[test]
    fn protected_entrypoints_require_the_right_authorizations() {
        let h = Harness::new(0);
        let vault_id = h.open(10 * XLM);
        let host = h.host();
        let a = h.signed(vault_id, &host, 1, LeaseTier::OpmlVerified, XLM / 2);
        let b = h.signed(vault_id, &host, 2, LeaseTier::UnverifiedRelay, XLM / 2);
        let c = h.signed(vault_id, &host, 3, LeaseTier::UnverifiedRelay, XLM / 2);
        let job = h.submit_job(&a);
        let expiry = h.now() + 24;
        let ticket = h.withdraw_ticket(vault_id, 0, XLM, expiry);
        let new_key = keypair(&h.env, 0x44).1;

        // Without authorization every protected entrypoint aborts and changes nothing.
        h.env.set_auths(&[]);
        assert!(h.vault.try_rotate_lease_signer(&new_key, &500).is_err());
        assert!(h
            .vault
            .try_open_vault(&h.buyer, &h.buyer_pk, &h.token_id, &XLM, &VAULT_WINDOW)
            .is_err());
        assert!(h.vault.try_top_up_vault(&vault_id, &XLM).is_err());
        assert_eq!(h.opml(&a, job), Err(None));
        assert_eq!(h.relay(&b), Err(None));
        assert_eq!(h.coop(&c), Err(None));
        assert_eq!(
            h.withdraw(vault_id, XLM, 0, XLM, expiry, &ticket),
            Err(None)
        );
        assert!(h.vault.try_request_exit(&vault_id).is_err());
        // The read-only check needs none.
        assert_eq!(h.verify(&c), Ok(true));

        // With authorization, exactly the documented parties are asked.
        h.env.mock_all_auths();
        let signers =
            || -> AllocVec<Address> { h.env.auths().into_iter().map(|(who, _)| who).collect() };
        h.opml(&a, job).unwrap();
        assert_eq!(signers(), vec![host.clone()]);
        h.relay(&b).unwrap();
        assert_eq!(signers(), vec![host.clone()]);
        h.coop(&c).unwrap();
        let mut asked = signers();
        asked.sort();
        let mut expected = vec![h.buyer.clone(), host.clone()];
        expected.sort();
        assert_eq!(asked, expected);
        h.withdraw(vault_id, XLM, 0, XLM, expiry, &ticket).unwrap();
        assert_eq!(signers(), vec![h.buyer.clone()]);
        h.vault.rotate_lease_signer(&new_key, &(MAX_TTL + GRACE));
        assert_eq!(signers(), vec![h.admin.clone()]);
        h.vault.request_exit(&vault_id);
        assert_eq!(signers(), vec![h.buyer.clone()]);

        // Settlement and exit finalization are permissionless.
        h.advance(MAX_TTL + GRACE);
        h.env.set_auths(&[]);
        h.settle(&a).unwrap();
        h.settle(&b).unwrap();
        h.vault.finalize_exit(&vault_id);
        h.assert_solvent();
    }

    // ---- Settlement flows ------------------------------------------------------------------

    #[test]
    fn one_vault_pays_two_hosts_across_both_tiers_with_fee_split() {
        let h = Harness::new(250); // 2.5%
        let vault_id = h.open(5 * XLM);
        let (host_a, host_b) = (h.host(), h.host());
        let a = h.signed(vault_id, &host_a, 1, LeaseTier::OpmlVerified, 6_000_001);
        let b = h.signed(vault_id, &host_b, 1, LeaseTier::UnverifiedRelay, 4_000_000);
        assert_eq!(h.verify(&a), Ok(true));
        assert_eq!(h.verify(&b), Ok(true));

        let job = h.submit_job(&a);
        let claim = h.opml(&a, job).unwrap();
        assert_eq!(h.last_event(), "lease_claim_initiated");
        assert_eq!(
            claim,
            LeaseClaim {
                vault_id,
                provider: host_a.clone(),
                lease_id: 1,
                tier: LeaseTier::OpmlVerified,
                model_slot: MODEL_SLOT,
                cap_stroops: LEASE_CAP,
                lease_expiry_ledger: START_LEDGER + 200,
                claimed_amount: 6_000_001,
                voucher_seq: 5,
                opml_job_id: job,
                close_initiated_ledger: START_LEDGER,
                status: LeaseClaimStatus::ClosingPending,
            }
        );
        assert_eq!(h.vault.get_lease_claim(&vault_id, &host_a, &1), claim);
        assert_eq!(h.relay(&b).unwrap().opml_job_id, 0);
        let v = h.vault.get_vault(&vault_id);
        assert_eq!(v.available_balance, 5 * XLM - 10_000_001);
        assert_eq!((v.total_pending, v.pending_claim_count), (10_000_001, 2));
        h.assert_solvent();
        // A claimed lease is no longer servable.
        assert_eq!(h.verify(&a), Ok(false));

        // The window is enforced to the exact ledger on both tiers.
        h.advance(VAULT_WINDOW - 1);
        assert_eq!(h.settle(&a), fails_with(VaultError::ChallengeWindowActive));
        assert_eq!(h.settle(&b), fails_with(VaultError::ChallengeWindowActive));
        h.advance(1);
        let (bal_a, bal_b) = (h.token.balance(&host_a), h.token.balance(&host_b));
        assert_eq!(
            h.settle(&a).unwrap().status,
            LeaseClaimStatus::SettledHonest
        );
        assert_eq!(h.last_event(), "lease_settled_honest");
        h.settle(&b).unwrap();

        // Fees round down: floor(6_000_001 * 250 / 10_000) = 150_000.
        assert_eq!(h.token.balance(&host_a) - bal_a, 5_850_001);
        assert_eq!(h.token.balance(&host_b) - bal_b, 3_900_000);
        assert_eq!(h.token.balance(&h.treasury), 250_000);
        let v = h.vault.get_vault(&vault_id);
        assert_eq!(
            (v.total_settled, v.total_pending, v.pending_claim_count),
            (10_000_001, 0, 0)
        );
        h.assert_solvent();

        for s in [&a, &b] {
            assert_eq!(h.settle(s), fails_with(VaultError::InvalidClaimStatus));
            assert_eq!(h.coop(s), fails_with(VaultError::InvalidClaimStatus));
        }
        assert_eq!(h.opml(&a, job), fails_with(VaultError::ClaimAlreadyExists));
        assert_eq!(h.relay(&b), fails_with(VaultError::ClaimAlreadyExists));
    }

    #[test]
    fn finalized_judge_job_still_waits_out_the_vault_window() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let a = h.signed(vault_id, &h.host(), 1, LeaseTier::OpmlVerified, XLM);
        let job = h.submit_job(&a);
        h.advance(JUDGE_WINDOW - VAULT_WINDOW);
        h.opml(&a, job).unwrap();
        h.advance(VAULT_WINDOW - 1);
        assert_eq!(h.settle(&a), fails_with(VaultError::ChallengeWindowActive));
        h.advance(1);
        h.judge.finalize_honest(&job);
        assert_eq!(
            h.settle(&a).unwrap().status,
            LeaseClaimStatus::SettledHonest
        );
        h.assert_solvent();
    }

    /// Submit early, claim one ledger before `finalize_honest` unlocks, then finalize at once: the
    /// buyer would never get to dispute. The claim must be rejected.
    #[test]
    fn early_submitted_job_claimed_late_is_rejected() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let host = h.host();
        let late = h.signed(vault_id, &host, 1, LeaseTier::OpmlVerified, XLM);
        let on_time = h.signed(vault_id, &host, 2, LeaseTier::OpmlVerified, XLM);
        let (late_job, on_time_job) = (h.submit_job(&late), h.submit_job(&on_time));

        // Last ledger at which the judge window still covers the vault window.
        h.advance(JUDGE_WINDOW - VAULT_WINDOW);
        h.opml(&on_time, on_time_job).unwrap();
        h.advance(1);
        assert_eq!(
            h.opml(&late, late_job),
            fails_with(VaultError::JudgeWindowTooShort)
        );
        h.advance(VAULT_WINDOW - 2);
        assert!(h.judge.try_finalize_honest(&late_job).is_err());
        assert_eq!(
            h.opml(&late, late_job),
            fails_with(VaultError::JudgeWindowTooShort)
        );

        // The accepted claim's job stays disputable through its last pending ledger.
        assert_eq!(
            h.settle(&on_time),
            fails_with(VaultError::ChallengeWindowActive)
        );
        h.judge.open_dispute(&h.buyer, &on_time_job);
        h.advance(1);
        assert_eq!(
            h.settle(&on_time),
            fails_with(VaultError::DisputeInProgress)
        );

        // The rejected claim consumed nothing: a fresh job for the same lease works.
        let fresh_job = h.submit_job(&late);
        h.opml(&late, fresh_job).unwrap();
        h.assert_solvent();
    }

    /// A vault window exceeding half the judge's leaves insufficient slack between
    /// `submit_inference` and `initiate_opml_lease_claim` (and above the full judge window can
    /// never claim at all), so `verify_lease_voucher_readonly` warns Tier A hosts before serving.
    #[test]
    fn readonly_check_flags_vaults_whose_window_outlasts_the_judge() {
        let h = Harness::new(0);
        let open = |window: u32| {
            h.vault
                .open_vault(&h.buyer, &h.buyer_pk, &h.token_id, &(5 * XLM), &window)
        };
        let host = h.host();
        let (half_ok, over_half, too_long) = (
            open(JUDGE_WINDOW / 2),
            open(JUDGE_WINDOW / 2 + 1),
            open(JUDGE_WINDOW + 1),
        );
        let ok = h.signed(half_ok, &host, 1, LeaseTier::OpmlVerified, XLM);
        assert_eq!(h.verify(&ok), Ok(true));
        h.opml(&ok, h.submit_job(&ok)).unwrap();

        // Over half the judge window: readonly refuses Tier A so hosts won't serve without slack,
        // while a same-ledger claim still obeys `check_dispute_window` until `JUDGE_WINDOW`.
        let tight = h.signed(over_half, &host, 2, LeaseTier::OpmlVerified, XLM);
        assert_eq!(h.verify(&tight), Ok(false));

        let bad = h.signed(too_long, &host, 3, LeaseTier::OpmlVerified, XLM);
        assert_eq!(h.verify(&bad), Ok(false));
        assert_eq!(
            h.opml(&bad, h.submit_job(&bad)),
            fails_with(VaultError::JudgeWindowTooShort)
        );
        // Tier B does not depend on the judge.
        let relay = h.signed(too_long, &host, 4, LeaseTier::UnverifiedRelay, XLM);
        assert_eq!(h.verify(&relay), Ok(true));
    }

    /// A colluding challenger opening and stalling disputes cannot starve the buyer out of the
    /// vault's challenge window: each failed dispute resets `job.created_ledger`, and
    /// `settle_lease_claim` waits a full `vault.challenge_window_ledgers` from that reset.
    #[test]
    fn failed_dispute_restarts_the_buyers_challenge_window() {
        let h = Harness::new(0);
        let two_layer_slot: u32 = 99;
        h.judge.register_model(
            &two_layer_slot,
            &Bytes::from_slice(&h.env, b"test-two-layer"),
            &2,
            &64,
            &1,
            &hash(&h.env, 0x09),
            &JOB_STAKE,
        );
        let leaf0 = hash(&h.env, 0x01);
        let leaf1 = hash(&h.env, 0x02);
        let trace_root = opml_judge::poseidon2::p2_node(&h.env, &leaf0, &leaf1);
        let proof0 = Vec::from_array(&h.env, [leaf1]);

        let vault_id = h.open(5 * XLM);
        let provider = h.host();
        let friend = Address::generate(&h.env);
        h.asset.mint(&friend, &(100 * XLM));

        let make_claim = |lease_id: u64| {
            let mut s = h.signed(vault_id, &provider, lease_id, LeaseTier::OpmlVerified, XLM);
            s.voucher.model_slot = two_layer_slot;
            s.voucher.trace_root = trace_root.clone();
            let s = h.resign(&s);
            let job = h.submit_job(&s);
            h.opml(&s, job).unwrap();
            (s, job)
        };
        let stall = |job: u64| {
            let d = h.judge.open_dispute(&friend, &job);
            assert_eq!((d.lo, d.hi), (0, 1));
            let d = h.judge.worker_commit_mid(&job, &leaf0, &proof0);
            assert!(h.judge.try_open_dispute(&h.buyer, &job).is_err());
            h.env
                .ledger()
                .set_sequence_number(d.turn_deadline_ledger + 1);
            assert_eq!(h.judge.claim_timeout(&job).status, RealJobStatus::Pending);
            h.now()
        };

        // Case 1: One stalled friendly dispute pushes settlement out by a full VAULT_WINDOW.
        let (s1, job1) = make_claim(1);
        let close1 = h.now();
        let restarted1 = stall(job1);
        assert!(restarted1 > close1 + ROUND_TIMEOUT);
        h.env
            .ledger()
            .set_sequence_number(restarted1 + VAULT_WINDOW - 1);
        assert_eq!(h.settle(&s1), fails_with(VaultError::ChallengeWindowActive));
        assert!(h.judge.try_finalize_honest(&job1).is_err());
        h.advance(1);
        assert_eq!(
            h.settle(&s1).unwrap().status,
            LeaseClaimStatus::SettledHonest
        );

        // Case 2: Two consecutive friendly stalls outlast both original windows, yet the real
        // buyer can still dispute, slash the provider, and recover its vault funds immediately.
        let (s2, job2) = make_claim(2);
        let submitted2 = h.now();
        stall(job2);
        assert_eq!(h.settle(&s2), fails_with(VaultError::ChallengeWindowActive));
        let restarted2 = stall(job2);
        assert!(restarted2 > submitted2 + VAULT_WINDOW);
        h.env
            .ledger()
            .set_sequence_number(restarted2 + VAULT_WINDOW - 1);
        assert_eq!(h.settle(&s2), fails_with(VaultError::ChallengeWindowActive));
        assert!(h.judge.try_finalize_honest(&job2).is_err());

        let d = h.judge.open_dispute(&h.buyer, &job2);
        h.env
            .ledger()
            .set_sequence_number(d.turn_deadline_ledger + 1);
        assert_eq!(h.judge.claim_timeout(&job2).status, RealJobStatus::Slashed);
        assert_eq!(
            h.settle(&s2).unwrap().status,
            LeaseClaimStatus::VoidedFraudRefund
        );
        assert_eq!(h.vault.get_vault(&vault_id).available_balance, 4 * XLM);
        h.assert_solvent();
    }

    #[test]
    fn slashed_tier_a_claim_refunds_the_vault_immediately_and_is_spendable_elsewhere() {
        let h = Harness::new(100);
        let vault_id = h.open(XLM);
        let (rogue, honest) = (h.host(), h.host());
        let fraud = h.signed(vault_id, &rogue, 1, LeaseTier::OpmlVerified, XLM);
        let job = h.submit_job(&fraud);
        h.opml(&fraud, job).unwrap();
        assert_eq!(h.vault.get_vault(&vault_id).available_balance, 0);

        h.judge.open_dispute(&h.buyer, &job);
        assert_eq!(h.settle(&fraud), fails_with(VaultError::DisputeInProgress));
        h.advance(ROUND_TIMEOUT + 1);
        assert_eq!(h.judge.claim_timeout(&job).status, RealJobStatus::Slashed);

        // Still inside the challenge window: fraud resolves without waiting it out.
        assert!(h.now() < START_LEDGER + VAULT_WINDOW);
        let rogue_balance = h.token.balance(&rogue);
        let voided = h.settle(&fraud).unwrap();
        assert_eq!(h.last_event(), "lease_claim_fraud_voided");
        assert_eq!(voided.status, LeaseClaimStatus::VoidedFraudRefund);
        assert_eq!(h.token.balance(&rogue), rogue_balance);
        assert_eq!(h.token.balance(&h.treasury), 0);
        let v = h.vault.get_vault(&vault_id);
        assert_eq!((v.available_balance, v.total_pending), (XLM, 0));
        assert_eq!((v.pending_claim_count, v.total_settled), (0, 0));
        h.assert_solvent();

        // The voided lease cannot be claimed again, with the old job or a new one.
        assert_eq!(
            h.opml(&fraud, job),
            fails_with(VaultError::ClaimAlreadyExists)
        );
        assert_eq!(h.coop(&fraud), fails_with(VaultError::InvalidClaimStatus));

        // Restored funds are immediately spendable on another host and withdrawable.
        let relay = h.signed(
            vault_id,
            &honest,
            1,
            LeaseTier::UnverifiedRelay,
            4 * XLM / 10,
        );
        h.coop(&relay).unwrap();
        let expiry = h.now() + 24;
        let rest = 6 * XLM / 10;
        let ticket = h.withdraw_ticket(vault_id, 0, rest, expiry);
        h.withdraw(vault_id, rest, 0, rest, expiry, &ticket)
            .unwrap();
        assert_eq!(h.vault.get_vault(&vault_id).available_balance, 0);
        h.assert_solvent();
    }

    /// The same trace slashed under a sibling job voids a claim whose own job is still `Pending`.
    #[test]
    fn trace_slashed_through_a_sibling_job_voids_the_claim() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let host = h.host();
        let a = h.signed(vault_id, &host, 1, LeaseTier::OpmlVerified, XLM);
        let (job, sibling, late) = (h.submit_job(&a), h.submit_job(&a), h.submit_job(&a));
        h.opml(&a, job).unwrap();
        h.slash_by_worker_timeout(sibling);
        assert_eq!(h.judge.get_job(&job).status, RealJobStatus::Pending);
        assert_eq!(
            h.settle(&a).unwrap().status,
            LeaseClaimStatus::VoidedFraudRefund
        );

        // A slashed trace cannot open a new claim either, nor can a slashed job.
        let mut b = a.clone();
        b.lease.lease_id = 2;
        let b = h.resign(&b);
        assert_eq!(
            h.opml(&b, sibling),
            fails_with(VaultError::JobAlreadySlashed)
        );
        assert_eq!(
            h.opml(&b, late),
            fails_with(VaultError::TraceAlreadySlashed)
        );
        h.assert_solvent();
    }

    #[test]
    fn cooperative_settle_resolves_a_pending_claim_up_or_down() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let host = h.host();
        for (lease_id, tier, final_amount) in [
            (1, LeaseTier::OpmlVerified, 3_000_000),
            (2, LeaseTier::UnverifiedRelay, 9_000_000),
        ] {
            let s = h.signed(vault_id, &host, lease_id, tier, 5_000_000);
            let job = match tier {
                LeaseTier::OpmlVerified => {
                    let job = h.submit_job(&s);
                    h.opml(&s, job).unwrap();
                    job
                }
                LeaseTier::UnverifiedRelay => h.relay(&s).unwrap().opml_job_id,
            };
            let opened = h.now();
            h.advance(3);

            let edit = |f: &dyn Fn(&mut Signed)| {
                let mut s = s.clone();
                s.voucher.cumulative_amount = final_amount;
                f(&mut s);
                h.resign(&s)
            };
            assert_eq!(
                h.coop(&edit(&|s| s.voucher.voucher_seq -= 1)),
                fails_with(VaultError::InvalidVoucherSeq)
            );
            assert_eq!(
                h.coop(&edit(&|s| s.lease.cap_stroops += 1)),
                fails_with(VaultError::InvalidLeaseTerms)
            );
            assert_eq!(
                h.coop(&edit(&|s| s.lease.expiry_ledger += 1)),
                fails_with(VaultError::InvalidLeaseTerms)
            );
            assert_eq!(
                h.coop(&edit(&|s| {
                    s.lease.tier = match s.lease.tier {
                        LeaseTier::OpmlVerified => LeaseTier::UnverifiedRelay,
                        LeaseTier::UnverifiedRelay => LeaseTier::OpmlVerified,
                    }
                })),
                fails_with(VaultError::InvalidLeaseTier)
            );

            let before = h.token.balance(&host);
            let claim = h.coop(&edit(&|_| {})).unwrap();
            assert_eq!(claim.status, LeaseClaimStatus::SettledHonest);
            assert_eq!(claim.claimed_amount, final_amount);
            assert_eq!(
                (claim.opml_job_id, claim.close_initiated_ledger),
                (job, opened)
            );
            assert_eq!(h.token.balance(&host) - before, final_amount);
            let v = h.vault.get_vault(&vault_id);
            assert_eq!((v.total_pending, v.pending_claim_count), (0, 0));
            h.assert_solvent();
        }
        assert_eq!(h.vault.get_vault(&vault_id).total_settled, 12_000_000);
    }

    /// Past the claim deadline the Router may have leased the balance to another host, so a buyer
    /// and colluding provider must not be able to pull more of it out through a stale lease.
    #[test]
    fn stale_leases_cannot_draw_new_funds_even_cooperatively() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let host = h.host();
        let stale = h.signed(vault_id, &host, 1, LeaseTier::UnverifiedRelay, XLM);
        let edge = h.signed(vault_id, &host, 2, LeaseTier::UnverifiedRelay, XLM);
        let pending = h.signed(vault_id, &host, 3, LeaseTier::UnverifiedRelay, 5_000_000);
        h.relay(&pending).unwrap();

        h.advance(200 + GRACE); // exactly the claim deadline
        assert_eq!(h.verify(&edge), Ok(true));
        h.coop(&edge).unwrap();
        h.advance(1);
        assert_eq!(h.verify(&stale), Ok(false));
        assert_eq!(h.coop(&stale), fails_with(VaultError::LeaseExpired));
        assert_eq!(h.relay(&stale), fails_with(VaultError::LeaseExpired));

        // An open claim may still settle for up to its reserve, but not a stroop more.
        let mut more = pending.clone();
        more.voucher.cumulative_amount += 1;
        assert_eq!(
            h.coop(&h.resign(&more)),
            fails_with(VaultError::LeaseExpired)
        );
        h.coop(&pending).unwrap();
        h.assert_solvent();
    }

    // ---- Claim validation and replay protection --------------------------------------------

    #[test]
    fn claims_reject_out_of_bounds_vouchers_and_leases() {
        let h = Harness::new(0);
        let vault_id = h.open(5_000_000);
        let host = h.host();
        let base = h.signed(vault_id, &host, 1, LeaseTier::UnverifiedRelay, 4_000_000);
        let zero = hash(&h.env, 0);

        let reject = |f: &dyn Fn(&mut Signed), e: VaultError| {
            for tier in [LeaseTier::OpmlVerified, LeaseTier::UnverifiedRelay] {
                let mut s = base.clone();
                s.lease.tier = tier;
                s.voucher.trace_root = hash(&h.env, 0x77);
                f(&mut s);
                let s = h.resign(&s);
                assert_eq!(h.coop(&s), fails_with(e));
                assert_eq!(h.verify(&s), Ok(false));
                match tier {
                    LeaseTier::OpmlVerified => assert_eq!(h.opml(&s, 1), fails_with(e)),
                    LeaseTier::UnverifiedRelay => assert_eq!(h.relay(&s), fails_with(e)),
                }
            }
        };
        reject(
            &|s| s.voucher.voucher_seq = 0,
            VaultError::InvalidVoucherSeq,
        );
        reject(
            &|s| s.voucher.cumulative_amount = 0,
            VaultError::InvalidClaimAmount,
        );
        reject(
            &|s| s.voucher.cumulative_amount = -1,
            VaultError::InvalidClaimAmount,
        );
        reject(&|s| s.lease.cap_stroops = 0, VaultError::InvalidLeaseTerms);
        reject(
            &|s| s.voucher.cumulative_amount = LEASE_CAP + 1,
            VaultError::AmountExceedsLeaseCap,
        );
        reject(
            &|s| s.voucher.cumulative_amount = 5_000_001,
            VaultError::AmountExceedsAvailable,
        );
        reject(
            &|s| s.lease.expiry_ledger = START_LEDGER + MAX_TTL + 1,
            VaultError::LeaseExceedsMaxTtl,
        );
        reject(
            &|s| s.lease.expiry_ledger = START_LEDGER - GRACE - 1,
            VaultError::LeaseExpired,
        );
        reject(
            &|s| s.lease.provider = h.buyer.clone(),
            VaultError::SelfLeaseNotAllowed,
        );

        // Interim vouchers verify for streaming but cannot settle.
        let mut interim = base.clone();
        interim.voucher.response_hash = zero.clone();
        let interim = h.resign(&interim);
        assert_eq!(h.verify(&interim), Ok(true));
        assert_eq!(
            h.relay(&interim),
            fails_with(VaultError::ZeroCommitmentNotAllowed)
        );
        assert_eq!(
            h.coop(&interim),
            fails_with(VaultError::ZeroCommitmentNotAllowed)
        );
        let mut no_trace = base.clone();
        no_trace.lease.tier = LeaseTier::OpmlVerified;
        no_trace.voucher.trace_root = zero;
        assert_eq!(
            h.opml(&h.resign(&no_trace), 1),
            fails_with(VaultError::ZeroCommitmentNotAllowed)
        );

        let mut unknown = base.clone();
        unknown.lease.vault_id = 99;
        assert_eq!(
            h.relay(&h.resign(&unknown)),
            fails_with(VaultError::VaultNotFound)
        );

        // The untouched control is valid, and a second lease cannot overdraw what is left.
        h.relay(&base).unwrap();
        let second = h.signed(vault_id, &host, 2, LeaseTier::UnverifiedRelay, 1_000_001);
        assert_eq!(
            h.relay(&second),
            fails_with(VaultError::AmountExceedsAvailable)
        );
        h.assert_solvent();
    }

    #[test]
    fn tampered_or_cross_tier_signatures_abort() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let host = h.host();
        let a = h.signed(vault_id, &host, 1, LeaseTier::OpmlVerified, XLM / 2);
        let b = h.signed(vault_id, &host, 2, LeaseTier::UnverifiedRelay, XLM / 2);
        let job_a = h.submit_job(&a);

        // Each tier's signatures only verify on its own entrypoint.
        assert_eq!(h.relay(&a), Err(None));
        let mut b_as_a = b.clone();
        b_as_a.voucher.trace_root = hash(&h.env, 0x66);
        let b_as_a = h.resign(&b_as_a);
        assert_eq!(h.opml(&b_as_a, job_a), Err(None));
        for s in [&a, &b] {
            let mut flipped = s.clone();
            flipped.lease.tier = match s.lease.tier {
                LeaseTier::OpmlVerified => LeaseTier::UnverifiedRelay,
                LeaseTier::UnverifiedRelay => LeaseTier::OpmlVerified,
            };
            assert_eq!(h.coop(&flipped), Err(None));
            assert_eq!(h.verify(&flipped), Err(None));
        }

        // Every signed field is bound: editing one without re-signing aborts.
        let other_host = h.host();
        let edits: [&dyn Fn(&mut Signed); 9] = [
            &|s| s.lease.provider = other_host.clone(),
            &|s| s.lease.lease_id += 1,
            &|s| s.lease.cap_stroops += 1,
            &|s| s.lease.expiry_ledger += 1,
            &|s| s.voucher.model_slot += 1,
            &|s| s.voucher.voucher_seq += 1,
            &|s| s.voucher.cumulative_amount += 1,
            &|s| s.voucher.trace_root = hash(&h.env, 0xEE),
            &|s| s.voucher.response_hash = hash(&h.env, 0xEE),
        ];
        for edit in edits {
            let mut s = b.clone();
            edit(&mut s);
            assert_eq!(h.relay(&s), Err(None));
            assert_eq!(h.coop(&s), Err(None));
        }

        // Positive controls.
        h.opml(&a, job_a).unwrap();
        h.relay(&b).unwrap();
        h.assert_solvent();
    }

    /// Each signature type is bound to its network and contract on its own: replay fails when only
    /// one of the pair is foreign.
    #[test]
    fn cross_network_and_cross_contract_replay_aborts() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let host = h.host();
        let home = h.domain();
        let twin = h.env.register(
            MppVault,
            (
                h.admin.clone(),
                h.judge_id.clone(),
                h.router_pk.clone(),
                MAX_TTL,
                GRACE,
                0u32,
                h.treasury.clone(),
            ),
        );
        let other_contract = WireDomain {
            vault_contract_id_32: extract_contract_id_32(&h.env, &twin).unwrap(),
            ..home.clone()
        };
        let other_network = WireDomain {
            network_id: network_id(&h.env, "Public Global Stellar Network ; September 2015"),
            ..home.clone()
        };

        let good = h.signed(vault_id, &host, 1, LeaseTier::UnverifiedRelay, XLM);
        let expiry = h.now() + 24;
        for foreign in [&other_contract, &other_network] {
            let bad = h.sign_with(
                foreign,
                (&h.router_sk, &h.router_pk),
                good.lease.clone(),
                good.voucher.clone(),
            );
            let foreign_ls1 = Signed {
                router_sig: bad.router_sig.clone(),
                ..good.clone()
            };
            let foreign_vc1 = Signed {
                client_sig: bad.client_sig.clone(),
                ..good.clone()
            };
            for s in [&foreign_ls1, &foreign_vc1] {
                assert_eq!(h.verify(s), Err(None));
                assert_eq!(h.relay(s), Err(None));
                assert_eq!(h.coop(s), Err(None));
            }
            let foreign_wd1 = sign(
                &h.env,
                &h.router_sk,
                &build_withdraw_preimage(&h.env, foreign, vault_id, 0, XLM, expiry),
            );
            assert_eq!(
                h.withdraw(vault_id, XLM, 0, XLM, expiry, &foreign_wd1),
                Err(None)
            );
        }

        assert_eq!(h.verify(&good), Ok(true));
        h.relay(&good).unwrap();
        let ticket = h.withdraw_ticket(vault_id, 0, XLM, expiry);
        h.withdraw(vault_id, XLM, 0, XLM, expiry, &ticket).unwrap();
        h.assert_solvent();
    }

    #[test]
    fn opml_claims_bind_one_matching_live_job() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let host = h.host();
        let a = h.signed(vault_id, &host, 1, LeaseTier::OpmlVerified, XLM / 2);
        assert_eq!(h.opml(&a, 404), fails_with(VaultError::JobNotFound));

        let job_for = |f: &dyn Fn(&mut Signed)| {
            let mut s = a.clone();
            f(&mut s);
            h.submit_job(&s)
        };
        let other_host = h.host();
        let wrong_worker = job_for(&|s| s.lease.provider = other_host.clone());
        let wrong_trace = job_for(&|s| s.voucher.trace_root = hash(&h.env, 0xEE));
        let wrong_response = job_for(&|s| s.voucher.response_hash = hash(&h.env, 0xEE));
        assert_eq!(
            h.opml(&a, wrong_worker),
            fails_with(VaultError::JobWorkerMismatch)
        );
        assert_eq!(
            h.opml(&a, wrong_trace),
            fails_with(VaultError::JobTraceMismatch)
        );
        assert_eq!(
            h.opml(&a, wrong_response),
            fails_with(VaultError::JobResponseMismatch)
        );
        let job = h.submit_job(&a);
        let mut wrong_model = a.clone();
        wrong_model.voucher.model_slot += 1;
        assert_eq!(
            h.opml(&h.resign(&wrong_model), job),
            fails_with(VaultError::JobModelMismatch)
        );

        // One job backs one lease, across lease IDs and across vaults.
        h.opml(&a, job).unwrap();
        let mut reuse = a.clone();
        reuse.lease.lease_id = 2;
        assert_eq!(
            h.opml(&h.resign(&reuse), job),
            fails_with(VaultError::JobAlreadyUsed)
        );
        reuse.lease.vault_id = h.open(5 * XLM);
        assert_eq!(
            h.opml(&h.resign(&reuse), job),
            fails_with(VaultError::JobAlreadyUsed)
        );

        let finalized = h.submit_job(&reuse);
        h.advance(JUDGE_WINDOW);
        h.judge.finalize_honest(&finalized);
        assert_eq!(
            h.opml(&h.resign(&reuse), finalized),
            fails_with(VaultError::JobAlreadyFinalized)
        );
        h.assert_solvent();
    }

    // ---- Router key rotation and instant withdrawals ----------------------------------------

    #[test]
    fn rotation_honors_in_flight_leases_until_the_grace_window_ends() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let host = h.host();
        let (new_sk, new_pk) = keypair(&h.env, 0x44);
        let min_grace = MAX_TTL + GRACE;

        let rotate =
            |pk: &BytesN<32>, grace: u32| outcome(h.vault.try_rotate_lease_signer(pk, &grace));
        assert_eq!(
            rotate(&new_pk, min_grace - 1),
            fails_with(VaultError::InvalidWindow)
        );
        assert_eq!(
            rotate(&hash(&h.env, 0), min_grace),
            fails_with(VaultError::InvalidSignerKey)
        );
        assert_eq!(
            rotate(&h.router_pk, min_grace),
            fails_with(VaultError::InvalidSignerKey)
        );

        let in_flight = h.signed(vault_id, &host, 1, LeaseTier::UnverifiedRelay, XLM / 2);
        let with_new_key = |lease_id: u64| {
            let s = h.signed(
                vault_id,
                &host,
                lease_id,
                LeaseTier::UnverifiedRelay,
                XLM / 2,
            );
            h.sign_with(&h.domain(), (&new_sk, &new_pk), s.lease, s.voucher)
        };
        assert_eq!(
            h.relay(&with_new_key(9)),
            fails_with(VaultError::InvalidRouterSigner)
        );

        let cfg = rotate(&new_pk, min_grace).unwrap();
        assert_eq!(h.last_event(), "lease_signer_rotated");
        assert_eq!(cfg.lease_signer_pk, new_pk);
        assert_eq!(cfg.prev_lease_signer_pk, h.router_pk);
        assert_eq!(cfg.prev_signer_valid_until, START_LEDGER + min_grace);
        assert_eq!(h.vault.get_config(), cfg);

        // Both keys work inside the window, but only under their own name.
        h.relay(&in_flight).unwrap();
        h.relay(&with_new_key(2)).unwrap();
        let mislabeled = Signed {
            router_signer_pk: h.router_pk.clone(),
            ..with_new_key(3)
        };
        assert_eq!(h.relay(&mislabeled), Err(None));

        h.advance(min_grace); // last valid ledger for the old key
        let last = h.signed(vault_id, &host, 4, LeaseTier::UnverifiedRelay, XLM / 2);
        let too_late = h.signed(vault_id, &host, 5, LeaseTier::UnverifiedRelay, XLM / 2);
        assert_eq!(h.verify(&last), Ok(true));
        h.relay(&last).unwrap();
        h.advance(1);
        assert_eq!(h.verify(&too_late), Ok(false));
        assert_eq!(
            h.relay(&too_late),
            fails_with(VaultError::InvalidRouterSigner)
        );
        assert_eq!(
            h.coop(&too_late),
            fails_with(VaultError::InvalidRouterSigner)
        );
        let expiry = h.now() + 24;
        let old_ticket = h.withdraw_ticket(vault_id, 0, XLM, expiry);
        assert_eq!(
            h.withdraw(vault_id, XLM, 0, XLM, expiry, &old_ticket),
            fails_with(VaultError::InvalidRouterSigner)
        );
        h.relay(&with_new_key(6)).unwrap();
        h.assert_solvent();
    }

    /// Documented break-glass behavior: two rotations in a row evict a compromised key at once.
    #[test]
    fn second_rotation_inside_the_window_evicts_the_oldest_key() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let s = h.signed(vault_id, &h.host(), 1, LeaseTier::UnverifiedRelay, XLM);
        h.vault
            .rotate_lease_signer(&keypair(&h.env, 0x44).1, &(MAX_TTL + GRACE));
        assert_eq!(h.verify(&s), Ok(true));
        h.vault
            .rotate_lease_signer(&keypair(&h.env, 0x55).1, &(MAX_TTL + GRACE));
        assert_eq!(h.verify(&s), Ok(false));
        assert_eq!(h.relay(&s), fails_with(VaultError::InvalidRouterSigner));
    }

    /// The empty previous-key slot is all zeros and must never act as an accepted key.
    #[test]
    fn unset_previous_key_is_never_accepted() {
        let h = Harness::new(0);
        h.env.ledger().set_sequence_number(0); // satisfies `now <= prev_signer_valid_until`
        let vault_id = h.open(5 * XLM);
        let mut s = h.signed(vault_id, &h.host(), 1, LeaseTier::UnverifiedRelay, XLM);
        s.router_signer_pk = hash(&h.env, 0);
        assert_eq!(h.relay(&s), fails_with(VaultError::InvalidRouterSigner));
    }

    #[test]
    fn withdraw_instant_enforces_ticket_nonce_expiry_and_bounds() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let (max, expiry) = (3 * XLM, h.now() + 24);
        let ticket = h.withdraw_ticket(vault_id, 0, max, expiry);

        for bad in [0, -1, max + 1] {
            assert_eq!(
                h.withdraw(vault_id, bad, 0, max, expiry, &ticket),
                fails_with(VaultError::InvalidWithdrawAmount)
            );
        }
        // Ticket fields are signed.
        assert_eq!(
            h.withdraw(vault_id, XLM, 0, max + 1, expiry, &ticket),
            Err(None)
        );
        assert_eq!(
            h.withdraw(vault_id, XLM, 0, max, expiry + 1, &ticket),
            Err(None)
        );
        let greedy = h.withdraw_ticket(vault_id, 0, 5 * XLM + 1, expiry);
        assert_eq!(
            h.withdraw(vault_id, XLM, 0, 5 * XLM + 1, expiry, &greedy),
            fails_with(VaultError::AmountExceedsAvailable)
        );

        let before = h.token.balance(&h.buyer);
        let v = h
            .withdraw(vault_id, 2 * XLM, 0, max, expiry, &ticket)
            .unwrap();
        assert_eq!(h.last_event(), "vault_withdrawn");
        assert_eq!((v.withdraw_nonce, v.available_balance), (1, 3 * XLM));
        assert_eq!(v.total_withdrawn, 2 * XLM);
        assert_eq!(h.token.balance(&h.buyer) - before, 2 * XLM);
        h.assert_solvent();

        // Replays fail, with the used nonce or relabeled as the next one.
        assert_eq!(
            h.withdraw(vault_id, XLM, 0, max, expiry, &ticket),
            fails_with(VaultError::InvalidWithdrawNonce)
        );
        assert_eq!(
            h.withdraw(vault_id, XLM, 1, max, expiry, &ticket),
            Err(None)
        );

        let next = h.withdraw_ticket(vault_id, 1, XLM, expiry);
        h.advance(25);
        assert_eq!(
            h.withdraw(vault_id, XLM, 1, XLM, expiry, &next),
            fails_with(VaultError::WithdrawTicketExpired)
        );
        let fresh = h.withdraw_ticket(vault_id, 1, XLM, h.now());
        h.withdraw(vault_id, XLM, 1, XLM, h.now(), &fresh).unwrap();
        h.assert_solvent();
    }

    // ---- Trustless exit and stalled-claim recovery -------------------------------------------

    #[test]
    fn exit_honors_in_flight_leases_then_returns_everything() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let host = h.host();
        // Longest lease the Router could have signed just before the exit request.
        let mut longest = h.signed(vault_id, &host, 1, LeaseTier::OpmlVerified, XLM);
        longest.lease.expiry_ledger = h.now() + MAX_TTL;
        let longest = h.resign(&longest);
        assert_eq!(
            outcome(h.vault.try_finalize_exit(&vault_id)),
            fails_with(VaultError::InvalidVaultStatus)
        );

        let v = h.vault.request_exit(&vault_id);
        assert_eq!(h.last_event(), "vault_exit_requested");
        let unlock = START_LEDGER + MAX_TTL + GRACE;
        assert_eq!(
            (v.status, v.exit_unlock_ledger),
            (VaultStatus::Exiting, unlock)
        );

        // Exiting blocks new funding, router-signed withdrawals, and a second request.
        let expiry = h.now() + 24;
        let ticket = h.withdraw_ticket(vault_id, 0, XLM, expiry);
        let blocked = fails_with(VaultError::InvalidVaultStatus);
        assert_eq!(h.withdraw(vault_id, XLM, 0, XLM, expiry, &ticket), blocked);
        assert_eq!(outcome(h.vault.try_top_up_vault(&vault_id, &XLM)), blocked);
        assert_eq!(outcome(h.vault.try_request_exit(&vault_id)), blocked);

        // A lease signed after the request whose deadline passes the unlock is rejected.
        h.advance(1);
        let mut post_exit = longest.clone();
        post_exit.lease.lease_id = 2;
        post_exit.lease.expiry_ledger += 1;
        let post_exit = h.resign(&post_exit);
        assert_eq!(h.verify(&post_exit), Ok(false));
        assert_eq!(
            h.opml(&post_exit, h.submit_job(&post_exit)),
            fails_with(VaultError::LeaseExceedsExitWindow)
        );
        assert_eq!(
            h.coop(&post_exit),
            fails_with(VaultError::LeaseExceedsExitWindow)
        );

        // The in-flight host can claim up to the last ledger before the exit unlocks.
        h.advance(MAX_TTL + GRACE - 2);
        assert_eq!(
            outcome(h.vault.try_finalize_exit(&vault_id)),
            fails_with(VaultError::ExitNotUnlocked)
        );
        h.opml(&longest, h.submit_job(&longest)).unwrap();
        h.advance(1);
        assert_eq!(h.now(), unlock);
        assert_eq!(
            outcome(h.vault.try_finalize_exit(&vault_id)),
            fails_with(VaultError::PendingClaimsExist)
        );
        h.advance(VAULT_WINDOW);
        assert_eq!(
            h.settle(&longest).unwrap().status,
            LeaseClaimStatus::SettledHonest
        );

        let before = h.token.balance(&h.buyer);
        let v = h.vault.finalize_exit(&vault_id);
        assert_eq!(h.last_event(), "vault_closed");
        assert_eq!((v.status, v.available_balance), (VaultStatus::Closed, 0));
        assert_eq!((v.total_withdrawn, v.total_settled), (4 * XLM, XLM));
        assert_eq!(h.token.balance(&h.buyer) - before, 4 * XLM);
        assert_eq!(h.token.balance(&h.contract), 0);
        h.assert_solvent();

        // Closed is terminal.
        let late = h.signed(vault_id, &host, 3, LeaseTier::UnverifiedRelay, 1);
        let blocked = fails_with(VaultError::InvalidVaultStatus);
        assert_eq!(h.relay(&late), blocked);
        assert_eq!(h.coop(&late), blocked);
        assert_eq!(h.verify(&late), Ok(false));
        assert_eq!(
            outcome(h.vault.try_finalize_exit(&vault_id)).map(|_| ()),
            fails_with(VaultError::InvalidVaultStatus)
        );
        assert_eq!(
            outcome(h.vault.try_top_up_vault(&vault_id, &XLM)).map(|_| ()),
            fails_with(VaultError::InvalidVaultStatus)
        );
    }

    #[test]
    fn reclaim_unblocks_exit_when_the_worker_stalls_its_dispute() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let mut s = h.signed(vault_id, &h.host(), 1, LeaseTier::OpmlVerified, XLM);
        s.lease.expiry_ledger = h.now() + MAX_TTL;
        let s = h.resign(&s);
        h.vault.request_exit(&vault_id);
        h.advance(MAX_TTL + GRACE); // claim at the exact deadline, which is also the exit unlock
        let job = h.submit_job(&s);
        h.opml(&s, job).unwrap();
        h.advance(VAULT_WINDOW - 1);
        assert_eq!(h.reclaim(&s), fails_with(VaultError::ChallengeWindowActive));
        h.judge.open_dispute(&h.buyer, &job);

        // Until the worker misses its deadline the dispute is live.
        h.advance(ROUND_TIMEOUT);
        assert_eq!(h.reclaim(&s), fails_with(VaultError::DisputeInProgress));
        assert_eq!(h.settle(&s), fails_with(VaultError::DisputeInProgress));
        assert_eq!(
            outcome(h.vault.try_finalize_exit(&vault_id)),
            fails_with(VaultError::PendingClaimsExist)
        );
        h.advance(1);
        assert_eq!(
            h.reclaim(&s).unwrap().status,
            LeaseClaimStatus::VoidedFraudRefund
        );
        assert_eq!(h.last_event(), "lease_claim_fraud_voided");
        assert_eq!(h.reclaim(&s), fails_with(VaultError::InvalidClaimStatus));
        assert_eq!(h.vault.finalize_exit(&vault_id).total_withdrawn, 5 * XLM);
        h.assert_solvent();
    }

    #[test]
    fn reclaim_requires_a_dead_judge_record_and_both_deadlines() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let host = h.host();
        let a = |lease_id| h.signed(vault_id, &host, lease_id, LeaseTier::OpmlVerified, XLM / 2);
        let (honest, missing_job, missing_dispute, slashed) = (a(1), a(2), a(3), a(4));
        let relay = h.signed(vault_id, &host, 5, LeaseTier::UnverifiedRelay, XLM / 2);
        let jobs: AllocVec<u64> = [&honest, &missing_job, &missing_dispute, &slashed]
            .into_iter()
            .map(|s| {
                let job = h.submit_job(s);
                h.opml(s, job).unwrap();
                job
            })
            .collect();
        h.relay(&relay).unwrap();
        h.drop_judge_record("Job", jobs[1]);
        h.judge.open_dispute(&h.buyer, &jobs[2]);
        h.drop_judge_record("Dispute", jobs[2]);
        h.slash_by_worker_timeout(jobs[3]);

        // Past the challenge window but not past the lease's claim deadline.
        h.env
            .ledger()
            .set_sequence_number(START_LEDGER + 200 + GRACE);
        for s in [&honest, &missing_job, &missing_dispute, &slashed] {
            assert_eq!(h.reclaim(s), fails_with(VaultError::LeaseNotExpired));
        }
        assert_eq!(h.settle(&missing_job), fails_with(VaultError::JobNotFound));

        h.advance(1);
        assert_eq!(h.reclaim(&honest), fails_with(VaultError::ClaimNotStalled));
        assert_eq!(h.reclaim(&relay), fails_with(VaultError::InvalidLeaseTier));
        for (s, event) in [
            (&missing_job, "lease_claim_reclaimed"),
            (&missing_dispute, "lease_claim_reclaimed"),
            (&slashed, "lease_claim_fraud_voided"),
        ] {
            assert_eq!(
                h.reclaim(s).unwrap().status,
                LeaseClaimStatus::VoidedFraudRefund
            );
            assert_eq!(h.last_event(), event);
        }
        h.settle(&honest).unwrap();
        h.settle(&relay).unwrap();
        let v = h.vault.get_vault(&vault_id);
        assert_eq!((v.total_settled, v.available_balance), (XLM, 4 * XLM));
        assert_eq!(v.pending_claim_count, 0);
        h.assert_solvent();
    }

    /// Forwards to the next relay, then calls `reclaim_stalled_claim` from the end of the chain.
    #[contract]
    struct DepthRelay;

    #[contractimpl]
    impl DepthRelay {
        pub fn reclaim(
            env: Env,
            mut chain: Vec<Address>,
            vault: Address,
            provider: Address,
        ) -> u32 {
            match chain.pop_front() {
                Some(next) => DepthRelayClient::new(&env, &next).reclaim(&chain, &vault, &provider),
                None => match MppVaultClient::new(&env, &vault)
                    .try_reclaim_stalled_claim(&1, &provider, &1)
                {
                    Ok(_) => 0,
                    Err(Ok(e)) => e as u32,
                    Err(Err(_)) => u32::MAX,
                },
            }
        }
    }

    /// Near the host call-depth limit the vault's `try_get_job` fails with a recoverable error. If
    /// that read as "job missing", anyone could void an honest host's earned claim.
    #[test]
    fn exhausted_call_depth_cannot_fake_a_missing_judge_job() {
        // 100 nested native frames need more than the default 2 MiB test stack.
        std::thread::Builder::new()
            .stack_size(256 << 20)
            .spawn(|| {
                let h = Harness::new(0);
                let vault_id = h.open(5 * XLM);
                let host = h.host();
                let s = h.signed(vault_id, &host, 1, LeaseTier::OpmlVerified, XLM);
                h.opml(&s, h.submit_job(&s)).unwrap();
                h.advance(200 + GRACE + 1);

                let relays: AllocVec<Address> =
                    (0..100).map(|_| h.env.register(DepthRelay, ())).collect();
                let mut seen = AllocVec::new();
                for depth in 96..=100 {
                    let chain = Vec::from_slice(&h.env, &relays[1..depth]);
                    let result = DepthRelayClient::new(&h.env, &relays[0]).try_reclaim(
                        &chain,
                        &h.contract,
                        &host,
                    );
                    seen.push(result.ok().map(|r| r.unwrap()));
                    assert_eq!(
                        h.vault.get_lease_claim(&vault_id, &host, &1).status,
                        LeaseClaimStatus::ClosingPending
                    );
                }
                // Shallow enough: the judge answers. One frame short: the call itself fails.
                assert!(
                    seen.contains(&Some(VaultError::ClaimNotStalled as u32)),
                    "{seen:?}"
                );
                assert!(
                    seen.contains(&Some(VaultError::ExternalCallFailed as u32)),
                    "{seen:?}"
                );
                h.settle(&s).unwrap();
                h.assert_solvent();
            })
            .unwrap()
            .join()
            .unwrap();
    }

    /// A host that cannot receive the token (here an account without a trustline) must not be able
    /// to hold the buyer's exit hostage, and must not lose its claim before the exit unlocks.
    #[test]
    fn unpayable_provider_cannot_block_the_buyers_exit() {
        let h = Harness::new(0);
        let vault_id = h.open(5 * XLM);
        let unpayable = address(&h.env, SAMPLE_PROVIDER_G);
        let s = h.signed(vault_id, &unpayable, 1, LeaseTier::UnverifiedRelay, XLM);
        h.relay(&s).unwrap();
        h.vault.request_exit(&vault_id);

        h.advance(VAULT_WINDOW);
        assert_eq!(h.settle(&s), fails_with(VaultError::PayoutRefused));
        assert_eq!(h.coop(&s), fails_with(VaultError::PayoutRefused));
        h.advance(MAX_TTL + GRACE - VAULT_WINDOW - 1);
        assert_eq!(h.settle(&s), fails_with(VaultError::PayoutRefused));
        assert_eq!(
            h.vault.get_lease_claim(&vault_id, &unpayable, &1).status,
            LeaseClaimStatus::ClosingPending
        );
        h.assert_solvent();

        h.advance(1);
        assert_eq!(
            h.settle(&s).unwrap().status,
            LeaseClaimStatus::VoidedFraudRefund
        );
        assert_eq!(h.last_event(), "lease_claim_reclaimed");
        assert_eq!(h.vault.finalize_exit(&vault_id).total_withdrawn, 5 * XLM);
        h.assert_solvent();
    }

    #[test]
    fn solvency_check_rejects_inconsistent_accounts() {
        let h = Harness::new(0);
        let good = h.vault.get_vault(&h.open(5 * XLM));
        assert_eq!(good.check_solvency(), Ok(()));
        let edits: [&dyn Fn(&mut VaultAccount); 3] = [
            &|v| v.available_balance += 1,
            &|v| v.total_deposited += 1,
            &|v| {
                v.available_balance += 1;
                v.total_pending -= 1;
            },
        ];
        for edit in edits {
            let mut bad = good.clone();
            edit(&mut bad);
            assert_eq!(bad.check_solvency(), Err(VaultError::SolvencyViolation));
        }
    }

    // ---- Real wasmi metering -----------------------------------------------------------------

    #[test]
    fn real_wasmi_wasm_cost_metering() {
        let target = host_env::var_os("CARGO_TARGET_DIR").map_or_else(
            || PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target"),
            PathBuf::from,
        );
        let read = |name: &str| fs::read(target.join("wasm32v1-none/release").join(name));
        let (Ok(vault_wasm), Ok(judge_wasm)) = (read("mpp_vault.wasm"), read("opml_judge.wasm"))
        else {
            println!(
                "Note: WASM binaries not built under {}; run `stellar contract build` then re-run tests for real wasmi metering.",
                target.display()
            );
            return;
        };
        assert!(vault_wasm.len() < 128 * 1024);

        let h = Harness::with_wasm(100, Some((&vault_wasm, &judge_wasm)));
        println!(
            "=== REAL SOROBAN WASMI METERING: mpp_vault.wasm ({} B) + opml_judge.wasm ({} B) ===",
            vault_wasm.len(),
            judge_wasm.len()
        );
        fn metered<T>(h: &Harness, name: &str, f: impl FnOnce() -> T) -> T {
            h.env.cost_estimate().budget().reset_unlimited();
            let out = f();
            let cpu = h.env.cost_estimate().budget().cpu_instruction_cost();
            let mem = h.env.cost_estimate().budget().memory_bytes_cost();
            println!(
                "[WASMI] {name:<34} | cpu={cpu:>9} ({:.2}% cap) | mem={mem:>8} B",
                cpu as f64 / 1_000_000.0
            );
            assert!(cpu < 100_000_000);
            out
        }

        let host = h.host();
        let vault_id = metered(&h, "open_vault", || h.open(5 * XLM));
        metered(&h, "top_up_vault", || h.vault.top_up_vault(&vault_id, &XLM));
        let coop = h.signed(vault_id, &host, 1, LeaseTier::UnverifiedRelay, XLM / 2);
        metered(&h, "verify_lease_voucher_readonly (B)", || h.verify(&coop)).unwrap();
        metered(&h, "cooperative_lease_settle", || h.coop(&coop)).unwrap();

        let a = h.signed(vault_id, &host, 2, LeaseTier::OpmlVerified, XLM / 2);
        metered(&h, "verify_lease_voucher_readonly (A)", || h.verify(&a)).unwrap();
        let job = h.submit_job(&a);
        metered(&h, "initiate_opml_lease_claim", || h.opml(&a, job)).unwrap();
        let b = h.signed(vault_id, &host, 3, LeaseTier::UnverifiedRelay, XLM / 2);
        metered(&h, "initiate_relay_lease_claim", || h.relay(&b)).unwrap();
        let fraud = h.signed(vault_id, &host, 4, LeaseTier::OpmlVerified, XLM / 2);
        let fraud_job = h.submit_job(&fraud);
        h.opml(&fraud, fraud_job).unwrap();
        let stalled = h.signed(vault_id, &host, 5, LeaseTier::OpmlVerified, XLM / 2);
        let stalled_job = h.submit_job(&stalled);
        h.opml(&stalled, stalled_job).unwrap();
        h.judge.open_dispute(&h.buyer, &stalled_job);
        h.slash_by_worker_timeout(fraud_job);
        metered(&h, "settle_lease_claim (A, slashed)", || h.settle(&fraud)).unwrap();
        h.advance(VAULT_WINDOW);
        metered(&h, "settle_lease_claim (A, honest)", || h.settle(&a)).unwrap();
        metered(&h, "settle_lease_claim (B)", || h.settle(&b)).unwrap();

        let expiry = h.now() + 24;
        let ticket = h.withdraw_ticket(vault_id, 0, XLM, expiry);
        metered(&h, "withdraw_instant", || {
            h.withdraw(vault_id, XLM, 0, XLM, expiry, &ticket)
        })
        .unwrap();
        metered(&h, "rotate_lease_signer", || {
            h.vault
                .rotate_lease_signer(&keypair(&h.env, 0x44).1, &(MAX_TTL + GRACE))
        });
        metered(&h, "request_exit", || h.vault.request_exit(&vault_id));
        h.advance(MAX_TTL + GRACE);
        metered(&h, "reclaim_stalled_claim", || h.reclaim(&stalled)).unwrap();
        metered(&h, "finalize_exit", || h.vault.finalize_exit(&vault_id));

        // The WASM build must reach the same final state as the native one.
        let v = h.vault.get_vault(&vault_id);
        assert_eq!((v.total_deposited, v.total_settled), (6 * XLM, 3 * XLM / 2));
        assert_eq!(v.total_withdrawn, 9 * XLM / 2);
        assert_eq!(h.token.balance(&h.treasury), 3 * XLM / 200);
        assert_eq!(h.token.balance(&h.contract), 0);
        h.assert_solvent();
    }
}
