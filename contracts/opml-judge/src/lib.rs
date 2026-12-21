#![no_std]
#![cfg_attr(target_family = "wasm", forbid(unsafe_code))]
#![cfg_attr(not(target_family = "wasm"), deny(unsafe_code))]

extern crate alloc;

pub mod poseidon2;

use alloc::vec;
use alloc::vec::Vec as AllocVec;
use poseidon2::{
    bytes32_to_u256, expected_merkle_depth, is_canonical_bn254_scalar, p2_leaf, p2_leaf_u256,
    p2_node, u256_to_bytes32, verify_p2_merkle_proof_u256, Poseidon2Context,
};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Bytes,
    BytesN, Env, Vec,
};
use starcast_math::{
    bitlinear_single_row, int4_linear_single_row, int4_row_bytes, int8_linear_single_row,
    row_bytes, QUANT_INT4, QUANT_INT8, QUANT_TERNARY_158,
};

/// Extend persistent storage when remaining TTL falls below ~5.8 days (at ~5s/ledger).
const PERSISTENT_TTL_THRESHOLD: u32 = 100_000;
/// Target persistent TTL (~30 days at ~5s/ledger, clamped to network `max_ttl`).
const PERSISTENT_TTL_EXTEND_TO: u32 = 518_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum JudgeError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    InvalidConfig = 3,
    InsufficientStake = 4,
    JobNotFound = 5,
    InvalidJobStatus = 6,
    DisputeNotFound = 7,
    DisputeAlreadyResolved = 8,
    InvalidTurn = 9,
    BisectionAlreadyConverged = 10,
    BisectionNotConverged = 11,
    LayerMismatch = 12,
    InvalidDimensions = 13,
    InvalidWeightProof = 14,
    InvalidTraceProof = 15,
    InvalidOutputProof = 16,
    InvalidMathInput = 17,
    ModelNotFound = 18,
    UnsupportedQuantScheme = 19,
    ModelSlotAlreadyRegistered = 20,
    ChallengeWindowActive = 21,
    SelfDisputeNotAllowed = 22,
    InvalidMidProof = 23,
    TurnDeadlineNotExpired = 24,
    TurnDeadlineExpired = 25,
    TraceAlreadySlashed = 26,
    ZeroTraceNotAllowed = 27,
    ArithmeticOverflow = 28,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JudgeConfig {
    pub admin: Address,
    pub stake_token: Address,
    pub challenge_window_ledgers: u32,
    pub round_timeout_ledgers: u32,
    pub challenger_bond: i128,
}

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

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum JobStatus {
    Pending = 0,
    Disputed = 1,
    Finalized = 2,
    Slashed = 3,
}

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
    /// Ledger the challenge window counts from: submission, or the end of the last failed dispute.
    pub created_ledger: u32,
}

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

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FraudVerdict {
    pub job_id: u64,
    pub layer_idx: u32,
    pub row_idx: u32,
    pub claimed_y_q10: i32,
    pub computed_y_q10: i32,
    pub fraud_proven: bool,
    pub slashed_stake: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ModelRegistered {
    pub model_slot: u32,
    pub model_id: Bytes,
    pub num_layers: u32,
    pub d_model: u32,
    pub quant_scheme: u32,
    pub model_weights_root: BytesN<32>,
    pub min_stake: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InferenceSubmitted {
    pub job_id: u64,
    pub model_slot: u32,
    pub worker: Address,
    pub prompt_hash: BytesN<32>,
    pub response_hash: BytesN<32>,
    pub trace_root: BytesN<32>,
    pub stake: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeOpened {
    pub job_id: u64,
    pub challenger: Address,
    pub lo: u32,
    pub hi: u32,
    pub challenger_bond: i128,
    pub turn_deadline_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BisectMidCommitted {
    pub job_id: u64,
    pub round: u32,
    pub mid_idx: u32,
    pub mid_hash: BytesN<32>,
    pub turn_deadline_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BisectHalfSelected {
    pub job_id: u64,
    pub round: u32,
    pub agrees_with_mid: bool,
    pub new_lo: u32,
    pub new_hi: u32,
    pub turn_deadline_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FraudProvenAndSlashed {
    pub job_id: u64,
    pub worker: Address,
    pub challenger: Address,
    pub layer_idx: u32,
    pub row_idx: u32,
    pub claimed_y_q10: i32,
    pub computed_y_q10: i32,
    pub slashed_stake: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeRejectedHonest {
    pub job_id: u64,
    pub worker: Address,
    pub challenger: Address,
    pub layer_idx: u32,
    pub row_idx: u32,
    pub verified_y_q10: i32,
    pub forfeited_challenger_bond: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeTimedOut {
    pub job_id: u64,
    pub worker: Address,
    pub challenger: Address,
    pub worker_defaulted: bool,
    pub slashed_amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobFinalized {
    pub job_id: u64,
    pub worker: Address,
    pub stake: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    NextJobId,
    Model(u32),
    Job(u64),
    Dispute(u64),
    ChallengerRewards(Address),
    SlashedTrace(u32, BytesN<32>),
}

fn ttl_bounds(env: &Env) -> (u32, u32) {
    let max_ttl = env.storage().max_ttl();
    let extend_to = if PERSISTENT_TTL_EXTEND_TO < max_ttl {
        PERSISTENT_TTL_EXTEND_TO
    } else {
        max_ttl
    };
    let threshold = if PERSISTENT_TTL_THRESHOLD < extend_to {
        PERSISTENT_TTL_THRESHOLD
    } else {
        extend_to / 2
    };
    (threshold, extend_to)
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

fn load_config(env: &Env) -> Result<JudgeConfig, JudgeError> {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(JudgeError::NotInitialized)
}

fn receive_exact_tokens(
    env: &Env,
    token_addr: &Address,
    from: &Address,
    amount: i128,
) -> Result<(), JudgeError> {
    if amount == 0 {
        return Ok(());
    }
    let contract_addr = env.current_contract_address();
    let token_client = token::TokenClient::new(env, token_addr);
    let bal_before = token_client.balance(&contract_addr);
    token_client.transfer(from, &contract_addr, &amount);
    let bal_after = token_client.balance(&contract_addr);
    let received = bal_after
        .checked_sub(bal_before)
        .ok_or(JudgeError::ArithmeticOverflow)?;
    if received != amount {
        return Err(JudgeError::InsufficientStake);
    }
    Ok(())
}

fn payout_tokens(env: &Env, token_addr: &Address, to: &Address, amount: i128) {
    if amount > 0 {
        let contract_addr = env.current_contract_address();
        let token_client = token::TokenClient::new(env, token_addr);
        token_client.transfer(&contract_addr, to, &amount);
    }
}

/// Return `job` to `Pending` after a failed dispute and restart its challenge window.
///
/// Nobody else can dispute a `Disputed` job, so without the restart a challenger working with the
/// worker could use up the window and leave the buyer no time to dispute.
fn reopen_after_failed_dispute(env: &Env, job: &mut InferenceJob) {
    job.status = JobStatus::Pending;
    job.created_ledger = env.ledger().sequence();
}

fn expected_weight_row_bytes(quant_scheme: u32, d_model: usize) -> Result<usize, JudgeError> {
    match quant_scheme {
        QUANT_TERNARY_158 => Ok(row_bytes(d_model)),
        QUANT_INT8 => Ok(d_model),
        QUANT_INT4 => Ok(int4_row_bytes(d_model)),
        _ => Err(JudgeError::UnsupportedQuantScheme),
    }
}

#[contract]
pub struct OpmlJudge;

#[contractimpl]
impl OpmlJudge {
    /// Atomically initialize the Protocol 25 BN254 Poseidon2 OpML Judge at deployment time
    /// (eliminates post-deploy `init()` front-running).
    ///
    /// Configures:
    /// - `admin`: authorized model-slot registrar
    /// - `stake_token`: SAC token address escrowed for worker stakes & challenger bonds
    /// - `challenge_window_ledgers`: minimum ledgers before `finalize_honest` may finalize a job
    /// - `round_timeout_ledgers`: per-turn deadline during interactive bisection & proof resolution
    /// - `challenger_bond`: anti-griefing bond locked by challengers on `open_dispute`. Must be above
    ///   zero, since a failed dispute restarts the window and would otherwise delay payouts for free
    pub fn __constructor(
        env: Env,
        admin: Address,
        stake_token: Address,
        challenge_window_ledgers: u32,
        round_timeout_ledgers: u32,
        challenger_bond: i128,
    ) -> Result<(), JudgeError> {
        if challenge_window_ledgers == 0 || round_timeout_ledgers == 0 || challenger_bond <= 0 {
            return Err(JudgeError::InvalidConfig);
        }
        let cfg = JudgeConfig {
            admin,
            stake_token,
            challenge_window_ledgers,
            round_timeout_ledgers,
            challenger_bond,
        };
        env.storage().instance().set(&DataKey::Config, &cfg);
        env.storage().instance().set(&DataKey::NextJobId, &0u64);
        bump_instance(&env);
        Ok(())
    }

    /// Return the configured administrator address.
    pub fn get_admin(env: Env) -> Result<Address, JudgeError> {
        Ok(load_config(&env)?.admin)
    }

    /// Return the immutable judge configuration (admin, stake token, windows, challenger bond).
    pub fn get_config(env: Env) -> Result<JudgeConfig, JudgeError> {
        load_config(&env)
    }

    /// Register a new immutable model slot (requires `admin` authorization).
    ///
    /// Existing slots cannot be overwritten so in-flight jobs, disputes, and payment channels
    /// always verify against the exact weights root they were created with.
    /// Supports `QUANT_TERNARY_158 (0)`, `QUANT_INT8 (1)`, and `QUANT_INT4 (2)`.
    #[allow(clippy::too_many_arguments)]
    pub fn register_model(
        env: Env,
        model_slot: u32,
        model_id: Bytes,
        num_layers: u32,
        d_model: u32,
        quant_scheme: u32,
        model_weights_root: BytesN<32>,
        min_stake: i128,
    ) -> Result<(), JudgeError> {
        let cfg = load_config(&env)?;
        cfg.admin.require_auth();

        let model_key = DataKey::Model(model_slot);
        if env.storage().persistent().has(&model_key) {
            return Err(JudgeError::ModelSlotAlreadyRegistered);
        }

        if quant_scheme != QUANT_TERNARY_158
            && quant_scheme != QUANT_INT8
            && quant_scheme != QUANT_INT4
        {
            return Err(JudgeError::UnsupportedQuantScheme);
        }
        let zero32 = BytesN::from_array(&env, &[0u8; 32]);
        if num_layers == 0
            || d_model == 0
            || num_layers > u16::MAX as u32
            || d_model > u16::MAX as u32
            || num_layers.checked_mul(d_model).is_none()
            || min_stake < 0
            || model_weights_root == zero32
        {
            return Err(JudgeError::InvalidConfig);
        }

        let model_cfg = ModelConfig {
            model_slot,
            model_id: model_id.clone(),
            num_layers,
            d_model,
            quant_scheme,
            model_weights_root: model_weights_root.clone(),
            min_stake,
        };
        env.storage().persistent().set(&model_key, &model_cfg);
        bump_instance(&env);
        bump_persistent(&env, &model_key);

        ModelRegistered {
            model_slot,
            model_id,
            num_layers,
            d_model,
            quant_scheme,
            model_weights_root,
            min_stake,
        }
        .publish(&env);

        Ok(())
    }

    /// Return the anchored configuration for a registered model slot.
    pub fn get_model(env: Env, model_slot: u32) -> Result<ModelConfig, JudgeError> {
        let _cfg = load_config(&env)?;
        env.storage()
            .persistent()
            .get(&DataKey::Model(model_slot))
            .ok_or(JudgeError::ModelNotFound)
    }

    /// Commit an off-chain LLM inference output and Poseidon2 layer trace Merkle root,
    /// locking real SAC `stake` tokens in escrow under `worker`'s authorization.
    pub fn submit_inference(
        env: Env,
        worker: Address,
        model_slot: u32,
        prompt_hash: BytesN<32>,
        response_hash: BytesN<32>,
        trace_root: BytesN<32>,
        stake: i128,
    ) -> Result<u64, JudgeError> {
        let cfg = load_config(&env)?;
        worker.require_auth();

        let zero32 = BytesN::from_array(&env, &[0u8; 32]);
        if trace_root == zero32 || response_hash == zero32 {
            return Err(JudgeError::ZeroTraceNotAllowed);
        }

        let model_key = DataKey::Model(model_slot);
        let model: ModelConfig = env
            .storage()
            .persistent()
            .get(&model_key)
            .ok_or(JudgeError::ModelNotFound)?;
        if stake < model.min_stake || stake < 0 {
            return Err(JudgeError::InsufficientStake);
        }

        let slashed_key = DataKey::SlashedTrace(model_slot, trace_root.clone());
        if env.storage().persistent().has(&slashed_key) {
            return Err(JudgeError::TraceAlreadySlashed);
        }

        let job_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextJobId)
            .unwrap_or(0u64)
            .checked_add(1)
            .ok_or(JudgeError::ArithmeticOverflow)?;

        // Escrow real worker stake bond via SAC token transfer.
        receive_exact_tokens(&env, &cfg.stake_token, &worker, stake)?;

        let job = InferenceJob {
            id: job_id,
            model_slot,
            worker: worker.clone(),
            prompt_hash: prompt_hash.clone(),
            response_hash: response_hash.clone(),
            trace_root: trace_root.clone(),
            stake,
            status: JobStatus::Pending,
            created_ledger: env.ledger().sequence(),
        };

        let job_key = DataKey::Job(job_id);
        env.storage().instance().set(&DataKey::NextJobId, &job_id);
        env.storage().persistent().set(&job_key, &job);
        bump_instance(&env);
        bump_persistent(&env, &job_key);
        bump_persistent(&env, &model_key);

        InferenceSubmitted {
            job_id,
            model_slot,
            worker,
            prompt_hash,
            response_hash,
            trace_root,
            stake,
        }
        .publish(&env);

        Ok(job_id)
    }

    /// Open an interactive bisection dispute over layers `[0, model.num_layers - 1]` for a
    /// pending job. Requires `challenger` authorization, blocks self-disputes, locks
    /// `cfg.challenger_bond`, and sets a per-turn liveness deadline.
    pub fn open_dispute(
        env: Env,
        challenger: Address,
        job_id: u64,
    ) -> Result<DisputeState, JudgeError> {
        let cfg = load_config(&env)?;
        challenger.require_auth();

        let job_key = DataKey::Job(job_id);
        let mut job: InferenceJob = env
            .storage()
            .persistent()
            .get(&job_key)
            .ok_or(JudgeError::JobNotFound)?;
        if job.status != JobStatus::Pending {
            return Err(JudgeError::InvalidJobStatus);
        }
        if challenger == job.worker {
            return Err(JudgeError::SelfDisputeNotAllowed);
        }

        let model_key = DataKey::Model(job.model_slot);
        let model: ModelConfig = env
            .storage()
            .persistent()
            .get(&model_key)
            .ok_or(JudgeError::ModelNotFound)?;

        let turn_deadline_ledger = env
            .ledger()
            .sequence()
            .checked_add(cfg.round_timeout_ledgers)
            .ok_or(JudgeError::ArithmeticOverflow)?;

        // Escrow anti-griefing challenger bond.
        receive_exact_tokens(&env, &cfg.stake_token, &challenger, cfg.challenger_bond)?;

        let lo = 0u32;
        let hi = model.num_layers - 1;
        let dispute = DisputeState {
            job_id,
            challenger: challenger.clone(),
            lo,
            hi,
            round: 0,
            awaiting_challenger: false,
            pending_mid_idx: 0,
            pending_mid_hash: BytesN::from_array(&env, &[0u8; 32]),
            resolved: false,
            turn_deadline_ledger,
            challenger_bond: cfg.challenger_bond,
        };

        job.status = JobStatus::Disputed;
        let dispute_key = DataKey::Dispute(job_id);
        env.storage().persistent().set(&job_key, &job);
        env.storage().persistent().set(&dispute_key, &dispute);
        bump_instance(&env);
        bump_persistent(&env, &job_key);
        bump_persistent(&env, &dispute_key);
        bump_persistent(&env, &model_key);

        DisputeOpened {
            job_id,
            challenger,
            lo,
            hi,
            challenger_bond: cfg.challenger_bond,
            turn_deadline_ledger,
        }
        .publish(&env);

        Ok(dispute)
    }

    /// Worker commits its claimed layer hash at `mid = (lo + hi) / 2` during interactive bisection
    /// together with its exact-depth Poseidon2 Merkle inclusion proof against `job.trace_root`.
    pub fn worker_commit_mid(
        env: Env,
        job_id: u64,
        mid_layer_hash: BytesN<32>,
        mid_layer_proof: Vec<BytesN<32>>,
    ) -> Result<DisputeState, JudgeError> {
        let cfg = load_config(&env)?;

        let job_key = DataKey::Job(job_id);
        let job: InferenceJob = env
            .storage()
            .persistent()
            .get(&job_key)
            .ok_or(JudgeError::JobNotFound)?;
        if job.status != JobStatus::Disputed {
            return Err(JudgeError::InvalidJobStatus);
        }
        job.worker.require_auth();

        let dispute_key = DataKey::Dispute(job_id);
        let mut dispute: DisputeState = env
            .storage()
            .persistent()
            .get(&dispute_key)
            .ok_or(JudgeError::DisputeNotFound)?;
        if dispute.resolved {
            return Err(JudgeError::DisputeAlreadyResolved);
        }
        if dispute.lo >= dispute.hi {
            return Err(JudgeError::BisectionAlreadyConverged);
        }
        if dispute.awaiting_challenger {
            return Err(JudgeError::InvalidTurn);
        }
        if env.ledger().sequence() > dispute.turn_deadline_ledger {
            return Err(JudgeError::TurnDeadlineExpired);
        }

        let model_key = DataKey::Model(job.model_slot);
        let model: ModelConfig = env
            .storage()
            .persistent()
            .get(&model_key)
            .ok_or(JudgeError::ModelNotFound)?;

        let mid = (dispute.lo + dispute.hi) / 2;
        let mid_arr = mid_layer_hash.to_array();
        if !is_canonical_bn254_scalar(&mid_arr) {
            return Err(JudgeError::InvalidMidProof);
        }
        let p2_ctx = Poseidon2Context::new(&env);
        let mid_u256 = bytes32_to_u256(&env, &mid_arr);
        let trace_depth = expected_merkle_depth(model.num_layers);
        if !verify_p2_merkle_proof_u256(
            &env,
            &p2_ctx,
            &job.trace_root,
            mid_u256,
            mid,
            &mid_layer_proof,
            trace_depth,
        ) {
            return Err(JudgeError::InvalidMidProof);
        }

        let next_deadline = env
            .ledger()
            .sequence()
            .checked_add(cfg.round_timeout_ledgers)
            .ok_or(JudgeError::ArithmeticOverflow)?;

        dispute.pending_mid_idx = mid;
        dispute.pending_mid_hash = mid_layer_hash.clone();
        dispute.awaiting_challenger = true;
        dispute.turn_deadline_ledger = next_deadline;

        env.storage().persistent().set(&dispute_key, &dispute);
        bump_instance(&env);
        bump_persistent(&env, &job_key);
        bump_persistent(&env, &dispute_key);
        bump_persistent(&env, &model_key);

        BisectMidCommitted {
            job_id,
            round: dispute.round,
            mid_idx: mid,
            mid_hash: mid_layer_hash,
            turn_deadline_ledger: next_deadline,
        }
        .publish(&env);

        Ok(dispute)
    }

    /// Challenger chooses the left (`hi = mid`) or right (`lo = mid + 1`) half based on agreement at `mid`.
    pub fn challenger_select_half(
        env: Env,
        job_id: u64,
        agrees_with_mid: bool,
    ) -> Result<DisputeState, JudgeError> {
        let cfg = load_config(&env)?;

        let job_key = DataKey::Job(job_id);
        let job: InferenceJob = env
            .storage()
            .persistent()
            .get(&job_key)
            .ok_or(JudgeError::JobNotFound)?;
        if job.status != JobStatus::Disputed {
            return Err(JudgeError::InvalidJobStatus);
        }

        let dispute_key = DataKey::Dispute(job_id);
        let mut dispute: DisputeState = env
            .storage()
            .persistent()
            .get(&dispute_key)
            .ok_or(JudgeError::DisputeNotFound)?;
        if dispute.resolved {
            return Err(JudgeError::DisputeAlreadyResolved);
        }
        if !dispute.awaiting_challenger {
            return Err(JudgeError::InvalidTurn);
        }
        dispute.challenger.require_auth();

        if env.ledger().sequence() > dispute.turn_deadline_ledger {
            return Err(JudgeError::TurnDeadlineExpired);
        }

        let mid = dispute.pending_mid_idx;
        if agrees_with_mid {
            dispute.lo = mid + 1;
        } else {
            dispute.hi = mid;
        }
        dispute.round = dispute
            .round
            .checked_add(1)
            .ok_or(JudgeError::ArithmeticOverflow)?;
        dispute.awaiting_challenger = false;

        let next_deadline = env
            .ledger()
            .sequence()
            .checked_add(cfg.round_timeout_ledgers)
            .ok_or(JudgeError::ArithmeticOverflow)?;
        dispute.turn_deadline_ledger = next_deadline;

        env.storage().persistent().set(&dispute_key, &dispute);
        bump_instance(&env);
        bump_persistent(&env, &job_key);
        bump_persistent(&env, &dispute_key);

        BisectHalfSelected {
            job_id,
            round: dispute.round,
            agrees_with_mid,
            new_lo: dispute.lo,
            new_hi: dispute.hi,
            turn_deadline_ledger: next_deadline,
        }
        .publish(&env);

        Ok(dispute)
    }

    /// One-step universal on-chain fraud judge using **Stellar Protocol 25 Native Poseidon2 (BN254)**:
    /// requires `dispute.challenger` auth, verifies all 3 exact-depth Poseidon2 Merkle proofs
    /// (canonical model weight row, inference layer trace, and claimed output row scalar), and
    /// re-executes the disputed single row natively in pure-integer Soroban WASM.
    ///
    /// - If `computed_y_q10 != claimed_y_q10`: marks the job `Slashed`, records the trace in
    ///   `SlashedTrace`, and transfers `job.stake + dispute.challenger_bond` to `challenger`.
    /// - If `computed_y_q10 == claimed_y_q10`: rejects the dispute, forfeits `challenger_bond`
    ///   to `worker`, and returns the job to `Pending` (NEVER early-finalizes, preventing Sybil
    ///   self-dispute exoneration).
    #[allow(clippy::too_many_arguments)]
    pub fn resolve_single_row_fraud(
        env: Env,
        job_id: u64,
        layer_idx: u32,
        row_idx: u32,
        input_max_abs_q10: i32,
        input_qx: Bytes,
        weight_row: Bytes,
        eff_scale: i32,
        claimed_y_q10: i32,
        weight_proof: Vec<BytesN<32>>,
        trace_layer_proof: Vec<BytesN<32>>,
        output_row_proof: Vec<BytesN<32>>,
        output_rows_root: BytesN<32>,
    ) -> Result<FraudVerdict, JudgeError> {
        let cfg = load_config(&env)?;

        let job_key = DataKey::Job(job_id);
        let mut job: InferenceJob = env
            .storage()
            .persistent()
            .get(&job_key)
            .ok_or(JudgeError::JobNotFound)?;
        if job.status != JobStatus::Disputed {
            return Err(JudgeError::InvalidJobStatus);
        }

        let model_key = DataKey::Model(job.model_slot);
        let model: ModelConfig = env
            .storage()
            .persistent()
            .get(&model_key)
            .ok_or(JudgeError::ModelNotFound)?;

        let dispute_key = DataKey::Dispute(job_id);
        let mut dispute: DisputeState = env
            .storage()
            .persistent()
            .get(&dispute_key)
            .ok_or(JudgeError::DisputeNotFound)?;
        if dispute.resolved {
            return Err(JudgeError::DisputeAlreadyResolved);
        }
        if dispute.lo != dispute.hi {
            return Err(JudgeError::BisectionNotConverged);
        }
        dispute.challenger.require_auth();

        if env.ledger().sequence() > dispute.turn_deadline_ledger {
            return Err(JudgeError::TurnDeadlineExpired);
        }
        if layer_idx != dispute.lo {
            return Err(JudgeError::LayerMismatch);
        }

        let d_model_usize = model.d_model as usize;
        let expected_weight_len = expected_weight_row_bytes(model.quant_scheme, d_model_usize)?;
        if row_idx >= model.d_model
            || input_qx.len() != model.d_model
            || weight_row.len() as usize != expected_weight_len
        {
            return Err(JudgeError::InvalidDimensions);
        }

        // Exact expected Merkle depths prevent subtree truncation & dual-leaf equivocation.
        let total_weight_rows = model
            .num_layers
            .checked_mul(model.d_model)
            .ok_or(JudgeError::ArithmeticOverflow)?;
        let weight_depth = expected_merkle_depth(total_weight_rows);
        let trace_depth = expected_merkle_depth(model.num_layers);
        let output_depth = expected_merkle_depth(model.d_model);

        // Construct Poseidon2 BN254 host parameters ONCE and reuse across all permutations.
        let p2_ctx = Poseidon2Context::new(&env);

        let layer_le = (layer_idx as u16).to_le_bytes();
        let row_le = (row_idx as u16).to_le_bytes();
        let d_in_le = (model.d_model as u16).to_le_bytes();

        // 1. Verify canonical model weight row against anchored `model.model_weights_root`
        //    weight_leaf = p2_leaf(layer_idx:u16 LE || row_idx:u16 LE || d_model:u16 LE || quant_scheme:u8 || eff_scale:i32 LE || weight_row)
        let mut weight_payload = vec![0u8; 11 + expected_weight_len];
        weight_payload[0..2].copy_from_slice(&layer_le);
        weight_payload[2..4].copy_from_slice(&row_le);
        weight_payload[4..6].copy_from_slice(&d_in_le);
        weight_payload[6] = model.quant_scheme as u8;
        weight_payload[7..11].copy_from_slice(&eff_scale.to_le_bytes());
        weight_row.copy_into_slice(&mut weight_payload[11..]);

        let weight_leaf = p2_leaf_u256(&env, &p2_ctx, &Bytes::from_slice(&env, &weight_payload));
        let flat_idx = layer_idx
            .checked_mul(model.d_model)
            .and_then(|v| v.checked_add(row_idx))
            .ok_or(JudgeError::ArithmeticOverflow)?;
        if !verify_p2_merkle_proof_u256(
            &env,
            &p2_ctx,
            &model.model_weights_root,
            weight_leaf,
            flat_idx,
            &weight_proof,
            weight_depth,
        ) {
            return Err(JudgeError::InvalidWeightProof);
        }

        // 2. Verify layer trace commitment against worker's committed `job.trace_root`
        //    input_hash = p2_leaf(layer_idx:u16 LE || input_max_abs_q10:i32 LE || input_qx)
        //    layer_leaf = p2_leaf(layer_idx:u16 LE || input_hash (32 B) || output_rows_root (32 B))
        let mut input_payload = vec![0u8; 6 + d_model_usize];
        input_payload[0..2].copy_from_slice(&layer_le);
        input_payload[2..6].copy_from_slice(&input_max_abs_q10.to_le_bytes());
        input_qx.copy_into_slice(&mut input_payload[6..]);

        let input_hash_u256 = p2_leaf_u256(&env, &p2_ctx, &Bytes::from_slice(&env, &input_payload));
        let input_hash_bytes = u256_to_bytes32(&input_hash_u256);

        let mut layer_payload = [0u8; 66];
        layer_payload[0..2].copy_from_slice(&layer_le);
        layer_payload[2..34].copy_from_slice(&input_hash_bytes.to_array());
        layer_payload[34..66].copy_from_slice(&output_rows_root.to_array());

        let layer_leaf = p2_leaf_u256(&env, &p2_ctx, &Bytes::from_slice(&env, &layer_payload));
        if !verify_p2_merkle_proof_u256(
            &env,
            &p2_ctx,
            &job.trace_root,
            layer_leaf,
            layer_idx,
            &trace_layer_proof,
            trace_depth,
        ) {
            return Err(JudgeError::InvalidTraceProof);
        }

        // 3. Verify worker's claimed output row scalar against `output_rows_root`
        //    out_row_leaf = p2_leaf(row_idx:u16 LE || claimed_y_q10:i32 LE)
        let mut out_row_payload = [0u8; 6];
        out_row_payload[0..2].copy_from_slice(&row_le);
        out_row_payload[2..6].copy_from_slice(&claimed_y_q10.to_le_bytes());

        let out_row_leaf = p2_leaf_u256(&env, &p2_ctx, &Bytes::from_slice(&env, &out_row_payload));
        if !verify_p2_merkle_proof_u256(
            &env,
            &p2_ctx,
            &output_rows_root,
            out_row_leaf,
            row_idx,
            &output_row_proof,
            output_depth,
        ) {
            return Err(JudgeError::InvalidOutputProof);
        }

        // 4. Natively re-execute the single linear row in pure-integer Soroban WASM
        let mut input_qx_i8 = AllocVec::with_capacity(d_model_usize);
        for &b in &input_payload[6..] {
            input_qx_i8.push(b as i8);
        }
        let weight_raw = &weight_payload[11..];
        let computed_y_q10 = match model.quant_scheme {
            QUANT_TERNARY_158 => {
                bitlinear_single_row(weight_raw, &input_qx_i8, input_max_abs_q10, eff_scale)
                    .map_err(|_| JudgeError::InvalidMathInput)?
            }
            QUANT_INT8 => {
                let mut weight_i8 = AllocVec::with_capacity(d_model_usize);
                for &b in weight_raw {
                    weight_i8.push(b as i8);
                }
                int8_linear_single_row(&weight_i8, &input_qx_i8, input_max_abs_q10, eff_scale)
                    .map_err(|_| JudgeError::InvalidMathInput)?
            }
            QUANT_INT4 => {
                int4_linear_single_row(weight_raw, &input_qx_i8, input_max_abs_q10, eff_scale)
                    .map_err(|_| JudgeError::InvalidMathInput)?
            }
            _ => return Err(JudgeError::UnsupportedQuantScheme),
        };

        // 5. Render deterministic on-chain verdict & settle real SAC economic bonds (CEI order)
        dispute.resolved = true;
        let fraud_proven = computed_y_q10 != claimed_y_q10;
        let slashed_stake = if fraud_proven {
            job.status = JobStatus::Slashed;

            let slashed_key = DataKey::SlashedTrace(job.model_slot, job.trace_root.clone());
            env.storage().persistent().set(&slashed_key, &true);
            bump_persistent(&env, &slashed_key);

            let rewards_key = DataKey::ChallengerRewards(dispute.challenger.clone());
            let prev_rewards: i128 = env.storage().persistent().get(&rewards_key).unwrap_or(0);
            let new_rewards = prev_rewards
                .checked_add(job.stake)
                .ok_or(JudgeError::ArithmeticOverflow)?;
            env.storage().persistent().set(&rewards_key, &new_rewards);
            bump_persistent(&env, &rewards_key);

            let total_payout = job
                .stake
                .checked_add(dispute.challenger_bond)
                .ok_or(JudgeError::ArithmeticOverflow)?;

            env.storage().persistent().set(&job_key, &job);
            env.storage().persistent().set(&dispute_key, &dispute);
            bump_instance(&env);
            bump_persistent(&env, &job_key);
            bump_persistent(&env, &dispute_key);
            bump_persistent(&env, &model_key);

            payout_tokens(&env, &cfg.stake_token, &dispute.challenger, total_payout);

            FraudProvenAndSlashed {
                job_id,
                worker: job.worker.clone(),
                challenger: dispute.challenger.clone(),
                layer_idx,
                row_idx,
                claimed_y_q10,
                computed_y_q10,
                slashed_stake: job.stake,
            }
            .publish(&env);

            job.stake
        } else {
            // Return to Pending (NOT Finalized) so a Sybil challenger cannot exonerate a
            // fraudulent job early; forfeit challenger_bond to worker to deter spam disputes.
            reopen_after_failed_dispute(&env, &mut job);

            env.storage().persistent().set(&job_key, &job);
            env.storage().persistent().set(&dispute_key, &dispute);
            bump_instance(&env);
            bump_persistent(&env, &job_key);
            bump_persistent(&env, &dispute_key);
            bump_persistent(&env, &model_key);

            payout_tokens(
                &env,
                &cfg.stake_token,
                &job.worker,
                dispute.challenger_bond,
            );

            DisputeRejectedHonest {
                job_id,
                worker: job.worker.clone(),
                challenger: dispute.challenger.clone(),
                layer_idx,
                row_idx,
                verified_y_q10: computed_y_q10,
                forfeited_challenger_bond: dispute.challenger_bond,
            }
            .publish(&env);

            0i128
        };

        Ok(FraudVerdict {
            job_id,
            layer_idx,
            row_idx,
            claimed_y_q10,
            computed_y_q10,
            fraud_proven,
            slashed_stake,
        })
    }

    /// Permissionless timeout resolution once `env.ledger().sequence() > dispute.turn_deadline_ledger`.
    ///
    /// - If it was the worker's turn (`lo < hi && !awaiting_challenger`): worker defaults ->
    ///   `JobStatus::Slashed`, trace marked slashed, `job.stake + challenger_bond` paid to challenger.
    /// - If it was the challenger's turn (`awaiting_challenger` or `lo == hi`): challenger defaults ->
    ///   `challenger_bond` forfeited to worker and job returns to `Pending` with a fresh challenge
    ///   window (never early-finalized).
    pub fn claim_timeout(env: Env, job_id: u64) -> Result<InferenceJob, JudgeError> {
        let cfg = load_config(&env)?;

        let job_key = DataKey::Job(job_id);
        let mut job: InferenceJob = env
            .storage()
            .persistent()
            .get(&job_key)
            .ok_or(JudgeError::JobNotFound)?;
        if job.status != JobStatus::Disputed {
            return Err(JudgeError::InvalidJobStatus);
        }

        let dispute_key = DataKey::Dispute(job_id);
        let mut dispute: DisputeState = env
            .storage()
            .persistent()
            .get(&dispute_key)
            .ok_or(JudgeError::DisputeNotFound)?;
        if dispute.resolved {
            return Err(JudgeError::DisputeAlreadyResolved);
        }
        if env.ledger().sequence() <= dispute.turn_deadline_ledger {
            return Err(JudgeError::TurnDeadlineNotExpired);
        }

        dispute.resolved = true;
        let worker_defaulted = dispute.lo < dispute.hi && !dispute.awaiting_challenger;

        if worker_defaulted {
            job.status = JobStatus::Slashed;

            let slashed_key = DataKey::SlashedTrace(job.model_slot, job.trace_root.clone());
            env.storage().persistent().set(&slashed_key, &true);
            bump_persistent(&env, &slashed_key);

            let rewards_key = DataKey::ChallengerRewards(dispute.challenger.clone());
            let prev_rewards: i128 = env.storage().persistent().get(&rewards_key).unwrap_or(0);
            let new_rewards = prev_rewards
                .checked_add(job.stake)
                .ok_or(JudgeError::ArithmeticOverflow)?;
            env.storage().persistent().set(&rewards_key, &new_rewards);
            bump_persistent(&env, &rewards_key);

            let total_payout = job
                .stake
                .checked_add(dispute.challenger_bond)
                .ok_or(JudgeError::ArithmeticOverflow)?;

            env.storage().persistent().set(&job_key, &job);
            env.storage().persistent().set(&dispute_key, &dispute);
            bump_instance(&env);
            bump_persistent(&env, &job_key);
            bump_persistent(&env, &dispute_key);

            payout_tokens(&env, &cfg.stake_token, &dispute.challenger, total_payout);

            DisputeTimedOut {
                job_id,
                worker: job.worker.clone(),
                challenger: dispute.challenger.clone(),
                worker_defaulted: true,
                slashed_amount: job.stake,
            }
            .publish(&env);
        } else {
            reopen_after_failed_dispute(&env, &mut job);

            env.storage().persistent().set(&job_key, &job);
            env.storage().persistent().set(&dispute_key, &dispute);
            bump_instance(&env);
            bump_persistent(&env, &job_key);
            bump_persistent(&env, &dispute_key);

            payout_tokens(
                &env,
                &cfg.stake_token,
                &job.worker,
                dispute.challenger_bond,
            );

            DisputeTimedOut {
                job_id,
                worker: job.worker.clone(),
                challenger: dispute.challenger.clone(),
                worker_defaulted: false,
                slashed_amount: dispute.challenger_bond,
            }
            .publish(&env);
        }

        Ok(job)
    }

    /// Finalize an undisputed inference job once `challenge_window_ledgers` have elapsed since
    /// `job.created_ledger` (which a failed dispute moves forward), releasing the worker's escrowed
    /// SAC stake bond back to `job.worker`.
    pub fn finalize_honest(env: Env, job_id: u64) -> Result<InferenceJob, JudgeError> {
        let cfg = load_config(&env)?;

        let job_key = DataKey::Job(job_id);
        let mut job: InferenceJob = env
            .storage()
            .persistent()
            .get(&job_key)
            .ok_or(JudgeError::JobNotFound)?;
        if job.status != JobStatus::Pending {
            return Err(JudgeError::InvalidJobStatus);
        }

        let unlock_ledger = job
            .created_ledger
            .checked_add(cfg.challenge_window_ledgers)
            .ok_or(JudgeError::ArithmeticOverflow)?;
        if env.ledger().sequence() < unlock_ledger {
            return Err(JudgeError::ChallengeWindowActive);
        }

        job.status = JobStatus::Finalized;
        env.storage().persistent().set(&job_key, &job);
        bump_instance(&env);
        bump_persistent(&env, &job_key);

        payout_tokens(&env, &cfg.stake_token, &job.worker, job.stake);

        JobFinalized {
            job_id,
            worker: job.worker.clone(),
            stake: job.stake,
        }
        .publish(&env);

        Ok(job)
    }

    /// Read an inference job by ID.
    pub fn get_job(env: Env, job_id: u64) -> Result<InferenceJob, JudgeError> {
        let _cfg = load_config(&env)?;
        env.storage()
            .persistent()
            .get(&DataKey::Job(job_id))
            .ok_or(JudgeError::JobNotFound)
    }

    /// Read the bisection dispute state for a job ID.
    pub fn get_dispute(env: Env, job_id: u64) -> Result<DisputeState, JudgeError> {
        let _cfg = load_config(&env)?;
        env.storage()
            .persistent()
            .get(&DataKey::Dispute(job_id))
            .ok_or(JudgeError::DisputeNotFound)
    }

    /// Read cumulative slashed stake rewards credited to a challenger address.
    pub fn get_challenger_rewards(env: Env, challenger: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::ChallengerRewards(challenger))
            .unwrap_or(0i128)
    }

    /// Return `true` if `(model_slot, trace_root)` has been proven fraudulent and slashed.
    pub fn is_trace_slashed(env: Env, model_slot: u32, trace_root: BytesN<32>) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::SlashedTrace(model_slot, trace_root))
            .unwrap_or(false)
    }

    /// View helper computing `p2_node(left, right)` via Stellar Protocol 25 native Poseidon2 (BN254).
    pub fn poseidon2_hash_pair(env: Env, left: BytesN<32>, right: BytesN<32>) -> BytesN<32> {
        p2_node(&env, &left, &right)
    }

    /// View helper computing `p2_leaf(payload)` via Stellar Protocol 25 native Poseidon2 (BN254).
    pub fn poseidon2_hash_leaf(env: Env, payload: Bytes) -> BytesN<32> {
        p2_leaf(&env, &payload)
    }
}

#[cfg(test)]
mod test {
    extern crate std;

    use super::*;
    use crate::poseidon2::{
        p2_leaf_slice_with_ctx, p2_node_with_ctx, BN254_P_BE, P2_D, P2_ROUNDS_F, P2_ROUNDS_P, P2_T,
    };
    use soroban_sdk::testutils::{Address as _, Ledger as _};
    use soroban_sdk::token::{StellarAssetClient, TokenClient};
    use soroban_sdk::{symbol_short, U256};
    use starcast_math::{pack_2_int4, pack_5_trits};
    use std::collections::BTreeMap;

    const DEFAULT_CHALLENGE_WINDOW: u32 = 20;
    const DEFAULT_ROUND_TIMEOUT: u32 = 15;
    const DEFAULT_CHALLENGER_BOND: i128 = 25_0000000; // 25 XLM

    fn decode_hex32(hex: &str) -> [u8; 32] {
        assert_eq!(hex.len(), 64);
        let mut out = [0u8; 32];
        let b = hex.as_bytes();
        for i in 0..32 {
            let hi = (b[2 * i] as char).to_digit(16).unwrap() as u8;
            let lo = (b[2 * i + 1] as char).to_digit(16).unwrap() as u8;
            out[i] = (hi << 4) | lo;
        }
        out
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

    fn register_judge<'a>(
        env: &'a Env,
        admin: &Address,
        stake_token: &Address,
        challenge_window: u32,
        round_timeout: u32,
        challenger_bond: i128,
    ) -> (Address, OpmlJudgeClient<'a>) {
        let contract_id = env.register(
            OpmlJudge,
            (
                admin.clone(),
                stake_token.clone(),
                challenge_window,
                round_timeout,
                challenger_bond,
            ),
        );
        let client = OpmlJudgeClient::new(env, &contract_id);
        (contract_id, client)
    }

    /// Deterministic PRNG for realistic multi-model weights and INT8 activations.
    struct Lcg(u64);
    impl Lcg {
        fn next_u64(&mut self) -> u64 {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            self.0
        }

        fn input_qx(&mut self, d_model: u32) -> AllocVec<i8> {
            let mut out = AllocVec::with_capacity(d_model as usize);
            for _ in 0..d_model {
                let v = ((self.next_u64() >> 32) % 255) as i32 - 127;
                out.push(v as i8);
            }
            out
        }

        fn weight_row(&mut self, quant_scheme: u32, d_model: u32) -> AllocVec<u8> {
            match quant_scheme {
                QUANT_TERNARY_158 => {
                    let rb = row_bytes(d_model as usize);
                    let mut out = AllocVec::with_capacity(rb);
                    for byte_idx in 0..rb {
                        let mut w = [0i8; 5];
                        for (k, slot) in w.iter_mut().enumerate() {
                            if byte_idx * 5 + k < d_model as usize {
                                *slot = ((self.next_u64() >> 33) % 3) as i8 - 1;
                            }
                        }
                        out.push(pack_5_trits(w));
                    }
                    out
                }
                QUANT_INT8 => {
                    let mut out = AllocVec::with_capacity(d_model as usize);
                    for _ in 0..d_model {
                        let v = ((self.next_u64() >> 32) % 255) as i32 - 127;
                        out.push((v as i8) as u8);
                    }
                    out
                }
                QUANT_INT4 => {
                    let rb = int4_row_bytes(d_model as usize);
                    let mut out = AllocVec::with_capacity(rb);
                    for byte_idx in 0..rb {
                        let lo = (((self.next_u64() >> 33) % 15) as i32 - 7) as i8;
                        let hi = if byte_idx * 2 + 1 < d_model as usize {
                            (((self.next_u64() >> 33) % 15) as i32 - 7) as i8
                        } else {
                            0
                        };
                        out.push(pack_2_int4(lo, hi));
                    }
                    out
                }
                _ => panic!("unsupported quant_scheme"),
            }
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

    /// Exact sparse Protocol 25 Poseidon2 binary Merkle tree (bit-identical to full `2^depth` tree).
    struct SparseP2MerkleTree {
        depth: usize,
        empties: AllocVec<BytesN<32>>,
        nodes: AllocVec<BTreeMap<u32, BytesN<32>>>,
    }

    impl SparseP2MerkleTree {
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

    #[allow(clippy::too_many_arguments)]
    fn compute_weight_leaf(
        env: &Env,
        ctx: &Poseidon2Context,
        layer_idx: u32,
        row_idx: u32,
        d_in: u32,
        quant_scheme: u32,
        eff_scale: i32,
        weight_row: &[u8],
    ) -> BytesN<32> {
        let mut payload = AllocVec::with_capacity(11 + weight_row.len());
        payload.extend_from_slice(&(layer_idx as u16).to_le_bytes());
        payload.extend_from_slice(&(row_idx as u16).to_le_bytes());
        payload.extend_from_slice(&(d_in as u16).to_le_bytes());
        payload.push(quant_scheme as u8);
        payload.extend_from_slice(&eff_scale.to_le_bytes());
        payload.extend_from_slice(weight_row);
        p2_leaf_slice_with_ctx(env, ctx, &payload)
    }

    fn compute_input_hash(
        env: &Env,
        ctx: &Poseidon2Context,
        layer_idx: u32,
        input_max_abs_q10: i32,
        input_qx: &[i8],
    ) -> BytesN<32> {
        let mut payload = AllocVec::with_capacity(6 + input_qx.len());
        payload.extend_from_slice(&(layer_idx as u16).to_le_bytes());
        payload.extend_from_slice(&input_max_abs_q10.to_le_bytes());
        for &q in input_qx {
            payload.push(q as u8);
        }
        p2_leaf_slice_with_ctx(env, ctx, &payload)
    }

    fn compute_layer_leaf(
        env: &Env,
        ctx: &Poseidon2Context,
        layer_idx: u32,
        input_hash: &BytesN<32>,
        output_rows_root: &BytesN<32>,
    ) -> BytesN<32> {
        let mut payload = [0u8; 66];
        payload[0..2].copy_from_slice(&(layer_idx as u16).to_le_bytes());
        payload[2..34].copy_from_slice(&input_hash.to_array());
        payload[34..66].copy_from_slice(&output_rows_root.to_array());
        p2_leaf_slice_with_ctx(env, ctx, &payload)
    }

    fn compute_out_row_leaf(
        env: &Env,
        ctx: &Poseidon2Context,
        row_idx: u32,
        y_q10: i32,
    ) -> BytesN<32> {
        let mut payload = [0u8; 6];
        payload[0..2].copy_from_slice(&(row_idx as u16).to_le_bytes());
        payload[2..6].copy_from_slice(&y_q10.to_le_bytes());
        p2_leaf_slice_with_ctx(env, ctx, &payload)
    }

    struct ModelFixture {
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
        eff_scale: i32,
        true_y_q10: i32,
        claimed_y_q10: i32,
        weight_proof: Vec<BytesN<32>>,
        trace_layer_proof: Vec<BytesN<32>>,
        output_row_proof: Vec<BytesN<32>>,
        output_rows_root: BytesN<32>,
    }

    #[allow(clippy::too_many_arguments)]
    fn build_model_fixture(
        env: &Env,
        num_layers: u32,
        d_model: u32,
        quant_scheme: u32,
        target_layer: u32,
        target_row: u32,
        tamper_delta: i32,
        seed: u64,
    ) -> ModelFixture {
        let ctx = Poseidon2Context::new(env);
        let mut rng = Lcg(seed);
        let eff_scale: i32 = match quant_scheme {
            QUANT_TERNARY_158 => 198_432,
            QUANT_INT8 => 133_143,
            QUANT_INT4 => 2_415_919,
            _ => panic!("bad quant_scheme"),
        };
        let input_max_abs_q10: i32 = 6_412;

        let target_weight = rng.weight_row(quant_scheme, d_model);
        let target_qx = rng.input_qx(d_model);
        let true_y_q10 = match quant_scheme {
            QUANT_TERNARY_158 => {
                bitlinear_single_row(&target_weight, &target_qx, input_max_abs_q10, eff_scale)
                    .unwrap()
            }
            QUANT_INT8 => {
                let w_i8: AllocVec<i8> = target_weight.iter().map(|&b| b as i8).collect();
                int8_linear_single_row(&w_i8, &target_qx, input_max_abs_q10, eff_scale).unwrap()
            }
            QUANT_INT4 => {
                int4_linear_single_row(&target_weight, &target_qx, input_max_abs_q10, eff_scale)
                    .unwrap()
            }
            _ => unreachable!(),
        };
        let claimed_y_q10 = true_y_q10 + tamper_delta;

        let weight_depth = expected_merkle_depth(num_layers * d_model) as usize;
        let trace_depth = expected_merkle_depth(num_layers) as usize;
        let out_row_depth = expected_merkle_depth(d_model) as usize;

        // 1. Canonical weight Poseidon2 Merkle tree
        let target_flat_idx = target_layer * d_model + target_row;
        let mut weight_entries = AllocVec::with_capacity(weight_depth + 2);
        weight_entries.push((
            target_flat_idx,
            compute_weight_leaf(
                env,
                &ctx,
                target_layer,
                target_row,
                d_model,
                quant_scheme,
                eff_scale,
                &target_weight,
            ),
        ));
        for bit in 0..weight_depth {
            let peer_idx = target_flat_idx ^ (1u32 << bit);
            if peer_idx < num_layers * d_model {
                let pl = peer_idx / d_model;
                let pr = peer_idx % d_model;
                let peer_w = rng.weight_row(quant_scheme, d_model);
                weight_entries.push((
                    peer_idx,
                    compute_weight_leaf(
                        env,
                        &ctx,
                        pl,
                        pr,
                        d_model,
                        quant_scheme,
                        eff_scale,
                        &peer_w,
                    ),
                ));
            }
        }
        let weight_tree = SparseP2MerkleTree::new(env, &ctx, weight_depth, &weight_entries);
        let model_weights_root = weight_tree.root();
        let weight_proof = weight_tree.proof(env, target_flat_idx);
        assert_eq!(weight_proof.len(), weight_depth as u32);

        // 2. Output rows Poseidon2 Merkle tree
        let mut honest_out_entries = AllocVec::with_capacity(out_row_depth + 2);
        let mut worker_out_entries = AllocVec::with_capacity(out_row_depth + 2);
        honest_out_entries.push((
            target_row,
            compute_out_row_leaf(env, &ctx, target_row, true_y_q10),
        ));
        worker_out_entries.push((
            target_row,
            compute_out_row_leaf(env, &ctx, target_row, claimed_y_q10),
        ));
        for bit in 0..out_row_depth {
            let peer_r = target_row ^ (1u32 << bit);
            if peer_r < d_model {
                let y_peer = (((rng.next_u64() >> 32) as i32) % 20_000) - 10_000;
                let leaf = compute_out_row_leaf(env, &ctx, peer_r, y_peer);
                honest_out_entries.push((peer_r, leaf.clone()));
                worker_out_entries.push((peer_r, leaf));
            }
        }
        let honest_out_tree = SparseP2MerkleTree::new(env, &ctx, out_row_depth, &honest_out_entries);
        let worker_out_tree = SparseP2MerkleTree::new(env, &ctx, out_row_depth, &worker_out_entries);
        let output_rows_root = worker_out_tree.root();
        let output_row_proof = worker_out_tree.proof(env, target_row);
        assert_eq!(output_row_proof.len(), out_row_depth as u32);

        // 3. Per-inference layer trace Poseidon2 Merkle tree
        let target_input_hash =
            compute_input_hash(env, &ctx, target_layer, input_max_abs_q10, &target_qx);
        let mut honest_layer_hashes = AllocVec::with_capacity(num_layers as usize);
        let mut worker_layer_hashes = AllocVec::with_capacity(num_layers as usize);
        let mut worker_trace_entries = AllocVec::with_capacity(num_layers as usize);
        for l in 0..num_layers {
            let (h_honest, h_worker) = if l == target_layer {
                (
                    compute_layer_leaf(env, &ctx, l, &target_input_hash, &honest_out_tree.root()),
                    compute_layer_leaf(env, &ctx, l, &target_input_hash, &output_rows_root),
                )
            } else {
                let mut seed_tag = [0u8; 8];
                seed_tag[0..4].copy_from_slice(&l.to_le_bytes());
                seed_tag[4..8].copy_from_slice(&0x1111_2222u32.to_le_bytes());
                let hh = p2_leaf_slice_with_ctx(env, &ctx, &seed_tag);
                let hw = if tamper_delta != 0 && l > target_layer {
                    seed_tag[4..8].copy_from_slice(&0xDEAD_BEEFu32.to_le_bytes());
                    p2_leaf_slice_with_ctx(env, &ctx, &seed_tag)
                } else {
                    hh.clone()
                };
                (hh, hw)
            };
            honest_layer_hashes.push(h_honest);
            worker_trace_entries.push((l, h_worker.clone()));
            worker_layer_hashes.push(h_worker);
        }
        let worker_trace_tree =
            SparseP2MerkleTree::new(env, &ctx, trace_depth, &worker_trace_entries);
        let worker_trace_root = worker_trace_tree.root();
        let trace_layer_proof = worker_trace_tree.proof(env, target_layer);
        assert_eq!(trace_layer_proof.len(), trace_depth as u32);
        let mut worker_trace_proofs = AllocVec::with_capacity(num_layers as usize);
        for l in 0..num_layers {
            worker_trace_proofs.push(worker_trace_tree.proof(env, l));
        }

        let input_qx_raw: AllocVec<u8> = target_qx.iter().map(|&q| q as u8).collect();
        ModelFixture {
            model_weights_root,
            honest_layer_hashes,
            worker_layer_hashes,
            worker_trace_proofs,
            worker_trace_root,
            target_layer,
            target_row,
            input_max_abs_q10,
            input_qx_bytes: Bytes::from_slice(env, &input_qx_raw),
            weight_row_bytes: Bytes::from_slice(env, &target_weight),
            eff_scale,
            true_y_q10,
            claimed_y_q10,
            weight_proof,
            trace_layer_proof,
            output_row_proof,
            output_rows_root,
        }
    }

    fn run_interactive_bisection(
        client: &OpmlJudgeClient<'_>,
        job_id: u64,
        honest_hashes: &[BytesN<32>],
        worker_hashes: &[BytesN<32>],
        worker_proofs: &[Vec<BytesN<32>>],
    ) -> DisputeState {
        let mut d = client.get_dispute(&job_id);
        while d.lo < d.hi {
            let mid = (d.lo + d.hi) / 2;
            let mid_hash = worker_hashes[mid as usize].clone();
            let mid_proof = worker_proofs[mid as usize].clone();
            d = client.worker_commit_mid(&job_id, &mid_hash, &mid_proof);
            assert!(d.awaiting_challenger);
            assert_eq!(d.pending_mid_idx, mid);
            assert_eq!(d.pending_mid_hash, mid_hash);

            let agrees = mid_hash == honest_hashes[mid as usize];
            d = client.challenger_select_half(&job_id, &agrees);
            assert!(!d.awaiting_challenger);
        }
        d
    }

    #[test]
    fn python_soroban_poseidon2_bit_exact_parity() {
        let env = Env::default();
        env.cost_estimate().disable_resource_limits();

        // 1. Verify raw permutation against soroban-env-host official BN254 vector [0, 1, 2]
        let ctx = Poseidon2Context::new(&env);
        let state012 = Vec::from_array(
            &env,
            [
                U256::from_u32(&env, 0),
                U256::from_u32(&env, 1),
                U256::from_u32(&env, 2),
            ],
        );
        let perm_out = env.crypto_hazmat().poseidon2_permutation(
            &state012,
            symbol_short!("BN254"),
            P2_T,
            P2_D,
            P2_ROUNDS_F,
            P2_ROUNDS_P,
            &ctx.mat_diag,
            &ctx.round_constants,
        );
        assert_eq!(
            u256_to_bytes32(&perm_out.get_unchecked(0)).to_array(),
            decode_hex32("0bb61d24daca55eebcb1929a82650f328134334da98ea4f847f760054f4a3033")
        );
        assert_eq!(
            u256_to_bytes32(&perm_out.get_unchecked(1)).to_array(),
            decode_hex32("303b6f7c86d043bfcbcc80214f26a30277a15d3f74ca654992defe7ff8d03570")
        );
        assert_eq!(
            u256_to_bytes32(&perm_out.get_unchecked(2)).to_array(),
            decode_hex32("1ed25194542b12eef8617361c3ba7c52e660b145994427cc86296242cf766ec8")
        );

        // 2. Verify contract view functions match `ml/poseidon2_bn254.py` generated vectors bit-for-bit!
        let admin = Address::generate(&env);
        let token_admin = Address::generate(&env);
        let (token_id, _, _) = setup_sac(&env, &token_admin);
        let (_contract_id, client) = register_judge(
            &env,
            &admin,
            &token_id,
            DEFAULT_CHALLENGE_WINDOW,
            DEFAULT_ROUND_TIMEOUT,
            DEFAULT_CHALLENGER_BOND,
        );

        let v1_expected = BytesN::from_array(
            &env,
            &decode_hex32("02a8d438a602afd0b988cb70a66615d71f39540f58a727c2815c3bbccee4acbb"),
        );
        let v2_expected = BytesN::from_array(
            &env,
            &decode_hex32("1b3ceb4a252eb6e23a82ae4959f731b95330aca0aa6d69c163d797d74172f994"),
        );
        let v3_expected = BytesN::from_array(
            &env,
            &decode_hex32("2d77f29d1858f3b4d2fa12120c354b1eb4c9a783a13c17c292a73801c778fc13"),
        );
        let v4_root_expected = BytesN::from_array(
            &env,
            &decode_hex32("0c6a3cabbb58ba9111075b0a5f05bb711dc917e9076e48fa4137b1097baa4143"),
        );

        let v1 = client.poseidon2_hash_leaf(&Bytes::from_slice(&env, b""));
        let v2 = client.poseidon2_hash_leaf(&Bytes::from_slice(
            &env,
            b"BitSoroban-V4-Poseidon2-DeepSeek-R1-32B",
        ));
        let v3 = client.poseidon2_hash_pair(&v1, &v2);

        assert_eq!(v1, v1_expected, "V1 p2_leaf(b\"\") Python <-> Soroban mismatch");
        assert_eq!(v2, v2_expected, "V2 p2_leaf(msg) Python <-> Soroban mismatch");
        assert_eq!(v3, v3_expected, "V3 p2_node(V1, V2) Python <-> Soroban mismatch");

        // 3. Verify depth-4 Merkle root matches `ml/poseidon2_bn254.py` V4 bit-for-bit!
        let mut leaves = AllocVec::new();
        for i in 0u32..5 {
            let tag = [b'l', b'e', b'a', b'f', b'-', b'0' + (i as u8)];
            leaves.push((i, p2_leaf_slice_with_ctx(&env, &ctx, &tag)));
        }
        let tree = SparseP2MerkleTree::new(&env, &ctx, 4, &leaves);
        assert_eq!(
            tree.root(),
            v4_root_expected,
            "V4 depth-4 Poseidon2 Merkle root Python <-> Soroban mismatch"
        );
        for (idx, lf) in &leaves {
            let pf = tree.proof(&env, *idx);
            let leaf_u = U256::from_be_bytes(&env, &lf.to_bytes());
            assert!(verify_p2_merkle_proof_u256(
                &env,
                &ctx,
                &v4_root_expected,
                leaf_u.clone(),
                *idx,
                &pf,
                4
            ));
            // Wrong expected depth must fail cleanly
            assert!(!verify_p2_merkle_proof_u256(
                &env,
                &ctx,
                &v4_root_expected,
                leaf_u,
                *idx,
                &pf,
                3
            ));
        }

        // 4. Non-canonical scalar >= BN254_P must return `false` cleanly (no host trap)
        let leaf_u0 = U256::from_be_bytes(&env, &leaves[0].1.to_bytes());
        let bad_sib = Vec::from_array(
            &env,
            [
                BytesN::from_array(&env, &BN254_P_BE),
                leaves[0].1.clone(),
                leaves[0].1.clone(),
                leaves[0].1.clone(),
            ],
        );
        assert!(!verify_p2_merkle_proof_u256(
            &env,
            &ctx,
            &v4_root_expected,
            leaf_u0.clone(),
            0,
            &bad_sib,
            4
        ));

        // 5. Dual-leaf root equivocation at depth 1 vs depth 2 MUST be rejected when depth=2 is enforced!
        let leaf_honest = p2_leaf_slice_with_ctx(&env, &ctx, b"row1-honest");
        let leaf_fake = p2_leaf_slice_with_ctx(&env, &ctx, b"row1-fake");
        let filler = p2_leaf_slice_with_ctx(&env, &ctx, b"row0");
        let left_subtree = p2_node_with_ctx(&env, &ctx, &filler, &leaf_fake);
        let equivocating_root = p2_node_with_ctx(&env, &ctx, &left_subtree, &leaf_honest);
        // Depth-2 proof for `leaf_fake` at index 1 passes at depth 2:
        let pf_depth2 = Vec::from_array(&env, [filler, leaf_honest.clone()]);
        assert!(verify_p2_merkle_proof_u256(
            &env,
            &ctx,
            &equivocating_root,
            U256::from_be_bytes(&env, &leaf_fake.to_bytes()),
            1,
            &pf_depth2,
            2
        ));
        // Forged depth-1 shortcut proof for `leaf_honest` at index 1 is REJECTED at depth 2!
        let pf_depth1 = Vec::from_array(&env, [left_subtree]);
        assert!(!verify_p2_merkle_proof_u256(
            &env,
            &ctx,
            &equivocating_root,
            U256::from_be_bytes(&env, &leaf_honest.to_bytes()),
            1,
            &pf_depth1,
            2
        ));
    }

    #[test]
    fn multi_model_universal_quant_bitnet2b_deepseek32b_and_int4() {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().disable_resource_limits();
        env.ledger().set_sequence_number(100);

        let admin = Address::generate(&env);
        let token_admin = Address::generate(&env);
        let worker = Address::generate(&env);
        let challenger = Address::generate(&env);
        let (token_id, token, asset) = setup_sac(&env, &token_admin);

        let (contract_id, client) = register_judge(
            &env,
            &admin,
            &token_id,
            DEFAULT_CHALLENGE_WINDOW,
            DEFAULT_ROUND_TIMEOUT,
            DEFAULT_CHALLENGER_BOND,
        );
        assert_eq!(client.get_admin(), admin);
        assert_eq!(client.get_config().stake_token, token_id);

        let min_stake: i128 = 100_0000000;
        let bond: i128 = 250_0000000;
        let worker_initial: i128 = 20_000_000_000;
        let challenger_initial: i128 = 200_0000000;
        asset.mint(&worker, &worker_initial);
        asset.mint(&challenger, &challenger_initial);

        // Unsupported quant scheme and zero root rejected
        let zero_root = BytesN::from_array(&env, &[0u8; 32]);
        assert_eq!(
            client.try_register_model(
                &99,
                &Bytes::from_slice(&env, b"bad"),
                &10,
                &64,
                &3,
                &zero_root,
                &min_stake,
            ),
            Err(Ok(JudgeError::UnsupportedQuantScheme))
        );
        assert_eq!(
            client.try_register_model(
                &99,
                &Bytes::from_slice(&env, b"zero"),
                &10,
                &64,
                &QUANT_INT8,
                &zero_root,
                &min_stake,
            ),
            Err(Ok(JudgeError::InvalidConfig))
        );

        // --- Slot 1: BitNet-2B (30 layers, d_model=2560, Ternary158 = 0) ---
        let fx_2b = build_model_fixture(
            &env,
            30,
            2560,
            QUANT_TERNARY_158,
            17,
            1337,
            42,
            0xB17E_2B47_2026_0001,
        );
        client.register_model(
            &1,
            &Bytes::from_slice(&env, b"microsoft/bitnet-b1.58-2B-4T"),
            &30,
            &2560,
            &QUANT_TERNARY_158,
            &fx_2b.model_weights_root,
            &min_stake,
        );
        // Existing model slot is immutable (cannot be overwritten in-place)
        assert_eq!(
            client.try_register_model(
                &1,
                &Bytes::from_slice(&env, b"overwrite-attempt"),
                &30,
                &2560,
                &QUANT_TERNARY_158,
                &fx_2b.model_weights_root,
                &min_stake,
            ),
            Err(Ok(JudgeError::ModelSlotAlreadyRegistered))
        );

        // --- Slot 2: DeepSeek-R1-Distill-Qwen-32B (64 layers, d_model=5120, Int8 = 1) ---
        let fx_32b = build_model_fixture(
            &env,
            64,
            5120,
            QUANT_INT8,
            41,
            3333,
            -77,
            0xD339_5EE4_32B0_0002,
        );
        client.register_model(
            &2,
            &Bytes::from_slice(&env, b"deepseek-ai/DeepSeek-R1-Distill-Qwen-32B"),
            &64,
            &5120,
            &QUANT_INT8,
            &fx_32b.model_weights_root,
            &min_stake,
        );

        // --- Slot 3: INT4 honest model (16 layers, d_model=512, Int4 = 2) ---
        let fx_int4_honest = build_model_fixture(
            &env,
            16,
            512,
            QUANT_INT4,
            15,
            255,
            0,
            0x1414_0016_0512_0003,
        );
        client.register_model(
            &3,
            &Bytes::from_slice(&env, b"qwen2.5-int4-preview"),
            &16,
            &512,
            &QUANT_INT4,
            &fx_int4_honest.model_weights_root,
            &min_stake,
        );

        // --- Slot 4: INT4 tampered model (16 layers, d_model=512, Int4 = 2) ---
        let fx_int4_fraud = build_model_fixture(
            &env,
            16,
            512,
            QUANT_INT4,
            6,
            123,
            19,
            0x1414_0016_0512_0004,
        );
        client.register_model(
            &4,
            &Bytes::from_slice(&env, b"qwen2.5-int4-v2"),
            &16,
            &512,
            &QUANT_INT4,
            &fx_int4_fraud.model_weights_root,
            &min_stake,
        );

        let prompt_hash = client.poseidon2_hash_leaf(&Bytes::from_slice(&env, b"Prompt V4"));
        let resp_hash = client.poseidon2_hash_leaf(&Bytes::from_slice(&env, b"Response V4"));

        // Unknown model slot, zero trace, and insufficient stake rejected
        assert_eq!(
            client.try_submit_inference(
                &worker,
                &99,
                &prompt_hash,
                &resp_hash,
                &fx_2b.worker_trace_root,
                &bond,
            ),
            Err(Ok(JudgeError::ModelNotFound))
        );
        assert_eq!(
            client.try_submit_inference(
                &worker,
                &1,
                &prompt_hash,
                &resp_hash,
                &zero_root,
                &bond,
            ),
            Err(Ok(JudgeError::ZeroTraceNotAllowed))
        );
        assert_eq!(
            client.try_submit_inference(
                &worker,
                &1,
                &prompt_hash,
                &resp_hash,
                &fx_2b.worker_trace_root,
                &(min_stake - 1),
            ),
            Err(Ok(JudgeError::InsufficientStake))
        );

        // 1. Fraud proof on Slot 1 (BitNet-2B Ternary158, 5 rounds -> layer 17)
        let job1 = client.submit_inference(
            &worker,
            &1,
            &prompt_hash,
            &resp_hash,
            &fx_2b.worker_trace_root,
            &bond,
        );
        assert_eq!(token.balance(&worker), worker_initial - bond);
        assert_eq!(token.balance(&contract_id), bond);

        client.open_dispute(&challenger, &job1);
        assert_eq!(
            token.balance(&challenger),
            challenger_initial - DEFAULT_CHALLENGER_BOND
        );
        assert_eq!(token.balance(&contract_id), bond + DEFAULT_CHALLENGER_BOND);

        let d1 = run_interactive_bisection(
            &client,
            job1,
            &fx_2b.honest_layer_hashes,
            &fx_2b.worker_layer_hashes,
            &fx_2b.worker_trace_proofs,
        );
        assert_eq!((d1.lo, d1.hi, d1.round), (17, 17, 5));

        // Invalid Poseidon2 Merkle proofs (wrong sibling & non-canonical >= BN254_P) rejected cleanly
        let mut bad_w = fx_2b.weight_proof.clone();
        bad_w.set(0, BytesN::from_array(&env, &[0x11u8; 32]));
        assert_eq!(
            client.try_resolve_single_row_fraud(
                &job1,
                &17,
                &fx_2b.target_row,
                &fx_2b.input_max_abs_q10,
                &fx_2b.input_qx_bytes,
                &fx_2b.weight_row_bytes,
                &fx_2b.eff_scale,
                &fx_2b.claimed_y_q10,
                &bad_w,
                &fx_2b.trace_layer_proof,
                &fx_2b.output_row_proof,
                &fx_2b.output_rows_root,
            ),
            Err(Ok(JudgeError::InvalidWeightProof))
        );
        bad_w.set(0, BytesN::from_array(&env, &BN254_P_BE));
        assert_eq!(
            client.try_resolve_single_row_fraud(
                &job1,
                &17,
                &fx_2b.target_row,
                &fx_2b.input_max_abs_q10,
                &fx_2b.input_qx_bytes,
                &fx_2b.weight_row_bytes,
                &fx_2b.eff_scale,
                &fx_2b.claimed_y_q10,
                &bad_w,
                &fx_2b.trace_layer_proof,
                &fx_2b.output_row_proof,
                &fx_2b.output_rows_root,
            ),
            Err(Ok(JudgeError::InvalidWeightProof))
        );

        let v1 = client.resolve_single_row_fraud(
            &job1,
            &fx_2b.target_layer,
            &fx_2b.target_row,
            &fx_2b.input_max_abs_q10,
            &fx_2b.input_qx_bytes,
            &fx_2b.weight_row_bytes,
            &fx_2b.eff_scale,
            &fx_2b.claimed_y_q10,
            &fx_2b.weight_proof,
            &fx_2b.trace_layer_proof,
            &fx_2b.output_row_proof,
            &fx_2b.output_rows_root,
        );
        assert!(v1.fraud_proven);
        assert_eq!(v1.computed_y_q10, fx_2b.true_y_q10);
        assert_eq!(v1.claimed_y_q10, fx_2b.true_y_q10 + 42);
        assert_eq!(v1.slashed_stake, bond);
        assert_eq!(client.get_job(&job1).status, JobStatus::Slashed);
        assert!(client.is_trace_slashed(&1, &fx_2b.worker_trace_root));
        assert_eq!(client.get_challenger_rewards(&challenger), bond);
        // Real SAC settlement: challenger received worker stake + own challenger bond back!
        assert_eq!(token.balance(&challenger), challenger_initial + bond);
        assert_eq!(token.balance(&contract_id), 0);

        // Re-submitting an already-slashed trace MUST fail!
        assert_eq!(
            client.try_submit_inference(
                &worker,
                &1,
                &prompt_hash,
                &resp_hash,
                &fx_2b.worker_trace_root,
                &bond,
            ),
            Err(Ok(JudgeError::TraceAlreadySlashed))
        );

        // 2. Fraud proof on Slot 2 (DeepSeek-R1-32B INT8, 64 layers -> 6 rounds -> layer 41)
        let job2 = client.submit_inference(
            &worker,
            &2,
            &prompt_hash,
            &resp_hash,
            &fx_32b.worker_trace_root,
            &bond,
        );
        client.open_dispute(&challenger, &job2);
        let d2 = run_interactive_bisection(
            &client,
            job2,
            &fx_32b.honest_layer_hashes,
            &fx_32b.worker_layer_hashes,
            &fx_32b.worker_trace_proofs,
        );
        assert_eq!((d2.lo, d2.hi, d2.round), (41, 41, 6));

        let v2 = client.resolve_single_row_fraud(
            &job2,
            &41,
            &fx_32b.target_row,
            &fx_32b.input_max_abs_q10,
            &fx_32b.input_qx_bytes,
            &fx_32b.weight_row_bytes,
            &fx_32b.eff_scale,
            &fx_32b.claimed_y_q10,
            &fx_32b.weight_proof,
            &fx_32b.trace_layer_proof,
            &fx_32b.output_row_proof,
            &fx_32b.output_rows_root,
        );
        assert!(v2.fraud_proven);
        assert_eq!(v2.slashed_stake, bond);
        assert_eq!(client.get_job(&job2).status, JobStatus::Slashed);
        assert_eq!(client.get_challenger_rewards(&challenger), bond * 2);
        assert_eq!(token.balance(&challenger), challenger_initial + bond * 2);

        // 3. Honest dispute on Slot 3 (INT4, 4 rounds -> layer 15 -> NO fraud):
        //    MUST return job to Pending (NOT early-finalize!) and forfeit challenger_bond to worker!
        let worker_bal_before_job3 = token.balance(&worker);
        let chall_bal_before_job3 = token.balance(&challenger);
        let job3 = client.submit_inference(
            &worker,
            &3,
            &prompt_hash,
            &resp_hash,
            &fx_int4_honest.worker_trace_root,
            &bond,
        );
        client.open_dispute(&challenger, &job3);
        let d3 = run_interactive_bisection(
            &client,
            job3,
            &fx_int4_honest.honest_layer_hashes,
            &fx_int4_honest.worker_layer_hashes,
            &fx_int4_honest.worker_trace_proofs,
        );
        assert_eq!((d3.lo, d3.hi, d3.round), (15, 15, 4));
        env.ledger().set_sequence_number(110);
        let v3 = client.resolve_single_row_fraud(
            &job3,
            &15,
            &fx_int4_honest.target_row,
            &fx_int4_honest.input_max_abs_q10,
            &fx_int4_honest.input_qx_bytes,
            &fx_int4_honest.weight_row_bytes,
            &fx_int4_honest.eff_scale,
            &fx_int4_honest.claimed_y_q10,
            &fx_int4_honest.weight_proof,
            &fx_int4_honest.trace_layer_proof,
            &fx_int4_honest.output_row_proof,
            &fx_int4_honest.output_rows_root,
        );
        assert!(!v3.fraud_proven);
        assert_eq!(v3.slashed_stake, 0);
        // Job stays Pending until challenge_window_ledgers elapses (anti-Sybil protection!)
        assert_eq!(client.get_job(&job3).status, JobStatus::Pending);
        assert_eq!(
            token.balance(&challenger),
            chall_bal_before_job3 - DEFAULT_CHALLENGER_BOND
        );
        assert_eq!(
            token.balance(&worker),
            worker_bal_before_job3 - bond + DEFAULT_CHALLENGER_BOND
        );

        // The window restarts when the dispute fails (110), so everyone else still gets all of it.
        assert_eq!(
            client.try_finalize_honest(&job3),
            Err(Ok(JudgeError::ChallengeWindowActive))
        );
        env.ledger()
            .set_sequence_number(110 + DEFAULT_CHALLENGE_WINDOW - 1);
        assert_eq!(
            client.try_finalize_honest(&job3),
            Err(Ok(JudgeError::ChallengeWindowActive))
        );
        // At unlock ledger, finalize_honest succeeds and returns worker's SAC bond!
        env.ledger()
            .set_sequence_number(110 + DEFAULT_CHALLENGE_WINDOW);
        let fin3 = client.finalize_honest(&job3);
        assert_eq!(fin3.status, JobStatus::Finalized);
        assert_eq!(
            token.balance(&worker),
            worker_bal_before_job3 + DEFAULT_CHALLENGER_BOND
        );
        assert_eq!(token.balance(&contract_id), 0);
        assert_eq!(
            client.try_finalize_honest(&job3),
            Err(Ok(JudgeError::InvalidJobStatus))
        );

        // 4. Fraud proof on Slot 4 (INT4 tampered)
        let job4 = client.submit_inference(
            &worker,
            &4,
            &prompt_hash,
            &resp_hash,
            &fx_int4_fraud.worker_trace_root,
            &bond,
        );
        client.open_dispute(&challenger, &job4);
        let d4 = run_interactive_bisection(
            &client,
            job4,
            &fx_int4_fraud.honest_layer_hashes,
            &fx_int4_fraud.worker_layer_hashes,
            &fx_int4_fraud.worker_trace_proofs,
        );
        assert_eq!((d4.lo, d4.hi, d4.round), (6, 6, 4));
        let v4 = client.resolve_single_row_fraud(
            &job4,
            &6,
            &fx_int4_fraud.target_row,
            &fx_int4_fraud.input_max_abs_q10,
            &fx_int4_fraud.input_qx_bytes,
            &fx_int4_fraud.weight_row_bytes,
            &fx_int4_fraud.eff_scale,
            &fx_int4_fraud.claimed_y_q10,
            &fx_int4_fraud.weight_proof,
            &fx_int4_fraud.trace_layer_proof,
            &fx_int4_fraud.output_row_proof,
            &fx_int4_fraud.output_rows_root,
        );
        assert!(v4.fraud_proven);
        assert_eq!(client.get_job(&job4).status, JobStatus::Slashed);
        assert_eq!(client.get_challenger_rewards(&challenger), bond * 3);
        assert_eq!(token.balance(&contract_id), 0);
    }

    #[test]
    fn constructor_rejects_invalid_config() {
        let env = Env::default();
        let deploy = |window: u32, timeout: u32, bond: i128| {
            let a = Address::generate(&env);
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                env.register(OpmlJudge, (a.clone(), a, window, timeout, bond))
            }))
            .is_ok()
        };
        assert!(deploy(1, 1, 1));
        assert!(!deploy(0, 1, 1));
        assert!(!deploy(1, 0, 1));
        assert!(!deploy(1, 1, 0));
        assert!(!deploy(1, 1, -1));
    }

    #[test]
    fn bisection_auth_mid_proof_timeouts_and_anti_sybil_guards() {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().disable_resource_limits();
        env.ledger().set_sequence_number(500);

        let admin = Address::generate(&env);
        let token_admin = Address::generate(&env);
        let worker = Address::generate(&env);
        let sybil = Address::generate(&env);
        let honest_buyer = Address::generate(&env);
        let (token_id, token, asset) = setup_sac(&env, &token_admin);

        let (contract_id, client) = register_judge(&env, &admin, &token_id, 50, 10, 20);
        asset.mint(&worker, &1_000);
        asset.mint(&sybil, &200);
        asset.mint(&honest_buyer, &200);

        let fx0 = build_model_fixture(&env, 30, 2560, QUANT_TERNARY_158, 0, 0, -7, 0xCAFE_0001);
        client.register_model(
            &1,
            &Bytes::from_slice(&env, b"microsoft/bitnet-b1.58-2B-4T"),
            &30,
            &2560,
            &QUANT_TERNARY_158,
            &fx0.model_weights_root,
            &10,
        );

        let prompt_hash = client.poseidon2_hash_leaf(&Bytes::from_slice(&env, b"p"));
        let resp_hash = client.poseidon2_hash_leaf(&Bytes::from_slice(&env, b"r"));
        let job_id = client.submit_inference(
            &worker,
            &1,
            &prompt_hash,
            &resp_hash,
            &fx0.worker_trace_root,
            &50,
        );
        // Verify worker.require_auth() was enforced on submit_inference
        let submit_auths: AllocVec<Address> = env.auths().into_iter().map(|(a, _)| a).collect();
        assert!(submit_auths.contains(&worker));

        // Direct self-dispute by worker rejected!
        assert_eq!(
            client.try_open_dispute(&worker, &job_id),
            Err(Ok(JudgeError::SelfDisputeNotAllowed))
        );

        // Open dispute by honest_buyer and verify challenger auth
        let d_open = client.open_dispute(&honest_buyer, &job_id);
        let open_auths: AllocVec<Address> = env.auths().into_iter().map(|(a, _)| a).collect();
        assert!(open_auths.contains(&honest_buyer));
        assert_eq!(d_open.turn_deadline_ledger, 510);

        assert_eq!(
            client.try_challenger_select_half(&job_id, &false),
            Err(Ok(JudgeError::InvalidTurn))
        );

        // Worker CANNOT commit a fabricated mid_layer_hash not committed in job.trace_root!
        let fake_mid = BytesN::from_array(&env, &[0x01u8; 32]);
        assert_eq!(
            client.try_worker_commit_mid(&job_id, &fake_mid, &fx0.worker_trace_proofs[14]),
            Err(Ok(JudgeError::InvalidMidProof))
        );

        // Valid mid commit with exact Merkle proof succeeds & enforces worker auth
        let mid_h = fx0.worker_layer_hashes[14].clone();
        let mid_pf = fx0.worker_trace_proofs[14].clone();
        client.worker_commit_mid(&job_id, &mid_h, &mid_pf);
        let commit_auths: AllocVec<Address> = env.auths().into_iter().map(|(a, _)| a).collect();
        assert!(commit_auths.contains(&worker));

        assert_eq!(
            client.try_worker_commit_mid(&job_id, &mid_h, &mid_pf),
            Err(Ok(JudgeError::InvalidTurn))
        );

        // Challenger select enforces challenger auth
        client.challenger_select_half(&job_id, &false);
        let sel_auths: AllocVec<Address> = env.auths().into_iter().map(|(a, _)| a).collect();
        assert!(sel_auths.contains(&honest_buyer));

        let d_end = run_interactive_bisection(
            &client,
            job_id,
            &fx0.honest_layer_hashes,
            &fx0.worker_layer_hashes,
            &fx0.worker_trace_proofs,
        );
        assert_eq!((d_end.lo, d_end.hi, d_end.round), (0, 0, 5));

        assert_eq!(
            client.try_worker_commit_mid(&job_id, &mid_h, &mid_pf),
            Err(Ok(JudgeError::BisectionAlreadyConverged))
        );

        // Out-of-bounds row rejected
        assert_eq!(
            client.try_resolve_single_row_fraud(
                &job_id,
                &0,
                &2560,
                &fx0.input_max_abs_q10,
                &fx0.input_qx_bytes,
                &fx0.weight_row_bytes,
                &fx0.eff_scale,
                &fx0.claimed_y_q10,
                &fx0.weight_proof,
                &fx0.trace_layer_proof,
                &fx0.output_row_proof,
                &fx0.output_rows_root,
            ),
            Err(Ok(JudgeError::InvalidDimensions))
        );

        // Depth-0 empty trace proof rejected even for index 0!
        let empty_proof: Vec<BytesN<32>> = Vec::new(&env);
        assert_eq!(
            client.try_resolve_single_row_fraud(
                &job_id,
                &0,
                &0,
                &fx0.input_max_abs_q10,
                &fx0.input_qx_bytes,
                &fx0.weight_row_bytes,
                &fx0.eff_scale,
                &fx0.claimed_y_q10,
                &fx0.weight_proof,
                &empty_proof,
                &fx0.output_row_proof,
                &fx0.output_rows_root,
            ),
            Err(Ok(JudgeError::InvalidTraceProof))
        );

        let v0 = client.resolve_single_row_fraud(
            &job_id,
            &0,
            &0,
            &fx0.input_max_abs_q10,
            &fx0.input_qx_bytes,
            &fx0.weight_row_bytes,
            &fx0.eff_scale,
            &fx0.claimed_y_q10,
            &fx0.weight_proof,
            &fx0.trace_layer_proof,
            &fx0.output_row_proof,
            &fx0.output_rows_root,
        );
        let res_auths: AllocVec<Address> = env.auths().into_iter().map(|(a, _)| a).collect();
        assert!(res_auths.contains(&honest_buyer));
        assert!(v0.fraud_proven);
        assert_eq!(v0.slashed_stake, 50);
        assert_eq!(client.get_challenger_rewards(&honest_buyer), 50);

        // --- Timeout Path A: Challenger stalls -> returns job to Pending & forfeits bond to worker ---
        let fx_t = build_model_fixture(&env, 16, 256, QUANT_INT8, 5, 3, 11, 0xCAFE_0002);
        client.register_model(
            &2,
            &Bytes::from_slice(&env, b"timeout-test-model"),
            &16,
            &256,
            &QUANT_INT8,
            &fx_t.model_weights_root,
            &10,
        );
        let job_t = client.submit_inference(
            &worker,
            &2,
            &prompt_hash,
            &resp_hash,
            &fx_t.worker_trace_root,
            &60,
        );
        client.open_dispute(&sybil, &job_t);
        client.worker_commit_mid(
            &job_t,
            &fx_t.worker_layer_hashes[7],
            &fx_t.worker_trace_proofs[7],
        );
        // Not expired yet at sequence == deadline
        env.ledger().set_sequence_number(510);
        assert_eq!(
            client.try_claim_timeout(&job_t),
            Err(Ok(JudgeError::TurnDeadlineNotExpired))
        );
        // Past deadline (511): challenger times out -> job returns to Pending, sybil loses bond 20 to worker!
        let worker_bal_pre_to = token.balance(&worker);
        env.ledger().set_sequence_number(511);
        assert_eq!(
            client.try_challenger_select_half(&job_t, &true),
            Err(Ok(JudgeError::TurnDeadlineExpired))
        );
        let after_ch_to = client.claim_timeout(&job_t);
        assert_eq!(after_ch_to.status, JobStatus::Pending);
        assert_eq!(token.balance(&worker), worker_bal_pre_to + 20);

        // --- Timeout Path B: Honest buyer re-disputes same Pending job; worker stalls -> Slashed! ---
        // The job was submitted at 500 with a 50-ledger window, but the timeout at 511 restarted it.
        env.ledger().set_sequence_number(560);
        assert_eq!(
            client.try_finalize_honest(&job_t),
            Err(Ok(JudgeError::ChallengeWindowActive))
        );
        let buyer_bal_pre_to = token.balance(&honest_buyer);
        client.open_dispute(&honest_buyer, &job_t); // deadline = 560 + 10 = 570
        env.ledger().set_sequence_number(571);
        assert_eq!(
            client.try_worker_commit_mid(
                &job_t,
                &fx_t.worker_layer_hashes[7],
                &fx_t.worker_trace_proofs[7]
            ),
            Err(Ok(JudgeError::TurnDeadlineExpired))
        );
        let after_wk_to = client.claim_timeout(&job_t);
        assert_eq!(after_wk_to.status, JobStatus::Slashed);
        assert!(client.is_trace_slashed(&2, &fx_t.worker_trace_root));
        assert_eq!(token.balance(&honest_buyer), buyer_bal_pre_to + 60);
        assert_eq!(token.balance(&contract_id), 0);
    }

    #[test]
    fn real_wasm_cost_metering_deepseek32b_int8_poseidon2_fraud() {
        let wasm_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/wasm32v1-none/release/opml_judge.wasm");

        if !wasm_path.exists() {
            std::println!(
                "Note: {} not built yet; run `stellar contract build` then re-run tests for real WASM CPU metering.",
                wasm_path.display()
            );
            return;
        }

        let wasm_bytes = std::fs::read(&wasm_path).expect("read opml_judge.wasm");
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().disable_resource_limits();

        let admin = Address::generate(&env);
        let token_admin = Address::generate(&env);
        let worker = Address::generate(&env);
        let challenger = Address::generate(&env);
        let (token_id, _token, asset) = setup_sac(&env, &token_admin);

        let min_stake: i128 = 100_0000000;
        let bond: i128 = 500_0000000;
        asset.mint(&worker, &bond);
        asset.mint(&challenger, &DEFAULT_CHALLENGER_BOND);

        let contract_id = env.register(
            wasm_bytes.as_slice(),
            (
                admin.clone(),
                token_id.clone(),
                DEFAULT_CHALLENGE_WINDOW,
                DEFAULT_ROUND_TIMEOUT,
                DEFAULT_CHALLENGER_BOND,
            ),
        );
        let client = OpmlJudgeClient::new(&env, &contract_id);

        // DeepSeek-R1-Distill-Qwen-32B: 64 layers, d_model=5120, INT8, depths 19/6/13 Poseidon2!
        let fx32b = build_model_fixture(
            &env,
            64,
            5120,
            QUANT_INT8,
            41,
            3333,
            -29,
            0xD339_5EE4_32B0_9999,
        );
        assert_eq!(fx32b.weight_proof.len(), 19);
        assert_eq!(fx32b.trace_layer_proof.len(), 6);
        assert_eq!(fx32b.output_row_proof.len(), 13);

        client.register_model(
            &2,
            &Bytes::from_slice(&env, b"deepseek-ai/DeepSeek-R1-Distill-Qwen-32B"),
            &64,
            &5120,
            &QUANT_INT8,
            &fx32b.model_weights_root,
            &min_stake,
        );

        let prompt_hash = client.poseidon2_hash_leaf(&Bytes::from_slice(
            &env,
            b"DeepSeek-R1-32B verifiable escrow audit prompt",
        ));
        let resp_hash = client.poseidon2_hash_leaf(&Bytes::from_slice(
            &env,
            b"DeepSeek-R1-32B tampered verdict response",
        ));
        let job_id = client.submit_inference(
            &worker,
            &2,
            &prompt_hash,
            &resp_hash,
            &fx32b.worker_trace_root,
            &bond,
        );
        client.open_dispute(&challenger, &job_id);
        let final_d = run_interactive_bisection(
            &client,
            job_id,
            &fx32b.honest_layer_hashes,
            &fx32b.worker_layer_hashes,
            &fx32b.worker_trace_proofs,
        );
        assert_eq!((final_d.lo, final_d.hi, final_d.round), (41, 41, 6));

        // Reset budget cleanly right before measuring `resolve_single_row_fraud` in real wasmi VM!
        env.cost_estimate().budget().reset_unlimited();
        let verdict = client.resolve_single_row_fraud(
            &job_id,
            &41,
            &fx32b.target_row,
            &fx32b.input_max_abs_q10,
            &fx32b.input_qx_bytes,
            &fx32b.weight_row_bytes,
            &fx32b.eff_scale,
            &fx32b.claimed_y_q10,
            &fx32b.weight_proof,
            &fx32b.trace_layer_proof,
            &fx32b.output_row_proof,
            &fx32b.output_rows_root,
        );
        let budget = env.cost_estimate().budget();
        let cpu = budget.cpu_instruction_cost();
        let mem = budget.memory_bytes_cost();

        assert!(verdict.fraud_proven);
        assert_eq!(verdict.computed_y_q10, fx32b.true_y_q10);
        assert_eq!(verdict.claimed_y_q10, fx32b.claimed_y_q10);
        assert_eq!(verdict.slashed_stake, bond);
        assert_eq!(client.get_job(&job_id).status, JobStatus::Slashed);
        assert_eq!(client.get_challenger_rewards(&challenger), bond);

        std::println!(
            "=== REAL SOROBAN WASM METERING: V4 OpML Judge Protocol 25 Poseidon2 (opml_judge.wasm = {} B) ===",
            wasm_bytes.len()
        );
        std::println!(
            "[REAL WASM VM] DeepSeek-R1-32B INT8 resolve_single_row_fraud (64L, d=5120, P25 Poseidon2 proofs d=19/6/13) | cpu={:>10} ({:.2}% of 100M cap) | mem={:>9} B",
            cpu,
            (cpu as f64 / 100_000_000.0) * 100.0,
            mem
        );

        assert!(
            cpu < 100_000_000,
            "Expected DeepSeek-R1-32B Poseidon2 WASM CPU < 100M, got {cpu}"
        );
    }
}
