export type WalletMode = "session" | "freighter";

export interface WalletState {
  mode: WalletMode;
  address: string | null;
  funded: boolean;
  /** XLM, which pays network fees. */
  balanceXlm: string | null;
  balanceStroops: bigint | null;
  /** The payment token (USDC) in units of 1e-7. Null with no trustline or before the first read. */
  paymentUnits: bigint | null;
  /** False when the wallet has no trustline to the payment token; null before the first read. */
  trustline: boolean | null;
  networkMatch: boolean;
  freighterAvailable: boolean;
  freighterNetwork: string | null;
  busy: boolean;
  error: string | null;
}

export interface WalletSigner {
  mode: WalletMode;
  address: string;
  signTransactionXdr: (txXdr: string, networkPassphrase: string) => Promise<string>;
}

export interface ContractConfig {
  rpcUrl: string;
  networkPassphrase: string;
  friendbotUrl: string;
  mppChannelId: string;
  /** Stellar Asset Contract of the payment token (USDC). Deposits, stakes and bonds use it. */
  tokenContractId: string;
  /** The classic asset behind `tokenContractId`, for trustlines and the Testnet swap. */
  assetCode: string;
  assetIssuer: string;
  providerAddress: string;
  providerMode?: "demo" | "external";
  deepseekWeightsRoot: string;
  engineId: string;
  vaultId: string;
  opmlJudgeId: string;
  aiArbiterId: string;
  opmlWorkerUrl: string;
  opmlModelSlot: number;
  modelEndpoints?: Record<string, string>;
  selectedRelayModel?: string;
  bitguardCartridgeId: number;
  tinystoryCartridgeId: number;
  /** `mpp-vault` contract and its Lease Coordinator. Vault mode needs both; there is no default. */
  mppVaultId?: string;
  vaultCoordinatorUrl?: string;
}

export interface CartridgeInfo {
  id: number;
  owner: string;
  numChunks: number;
  expectedHashHex: string;
  finalized: boolean;
}

export interface CartridgeProbeState {
  loading: boolean;
  checked: boolean;
  info: CartridgeInfo | null;
  error: string | null;
}

export type BitGuardClassId = 0 | 1 | 2;

export interface ClassificationResult {
  classId: BitGuardClassId;
  label: "SAFE" | "SPAM" | "PHISHING";
  logits: [number, number, number];
  confidenceBps: number;
  confidencePct: number;
}

export interface TransferReceipt {
  id: bigint;
  sender: string;
  recipient: string;
  amountStroops: bigint;
  amountUsdc: string;
  memoText: string;
  classId: BitGuardClassId;
  label: "SAFE" | "SPAM" | "PHISHING";
  confidenceBps: number;
  confidencePct: number;
  spamFlagged: boolean;
  ledgerSequence: number;
}

export interface GenerationStep {
  sessionId: bigint;
  step: number;
  tokenId: number;
  tokenBytes: Uint8Array;
  tokenText: string;
  fullText: string;
  topTokens: number[];
  topLogits: number[];
  isEos: boolean;
}

export interface SessionSummary {
  sessionId: bigint;
  cartridgeId: number;
  step: number;
  tokenCount: number;
  finished: boolean;
  fullText: string;
}

export interface ExecutionMeta {
  mode: "simulate" | "onchain";
  txHash: string | null;
  ledger: number | null;
  feeStroops: string | null;
  feeXlm: string | null;
  minResourceFeeStroops: string | null;
  elapsedMs: number;
  timestampIso: string;
}

export interface GeneratedTokenRecord {
  step: number;
  sessionId: bigint;
  tokenId: number;
  tokenText: string;
  tokenHex: string;
  topTokens: number[];
  topLogits: number[];
  isEos: boolean;
  meta: ExecutionMeta;
}

export type SorobanContractName =
  | "mpp-stream-channel"
  | "mpp-vault"
  | "bitsoroban-engine"
  | "guarded-vault"
  | "opml-judge"
  | "ai-arbiter";

export type MppChannelStatus =
  | "Open"
  | "ClosingPending"
  | "SettledHonest"
  | "VoidedFraudRefund"
  | "ExpiredRefunded";

export type ChannelTier = "OpmlVerified" | "UnverifiedRelay";

export type VaultStatus = "Active" | "Exiting" | "Closed";
export type LeaseClaimStatus = "ClosingPending" | "SettledHonest" | "VoidedFraudRefund";

export interface VaultConfigRecord {
  opmlJudge: string;
  leaseSignerPkHex: string;
  /** All zeros when the Router key has never rotated. */
  prevLeaseSignerPkHex: string;
  /** Last ledger at which the contract still accepts the previous key. */
  prevSignerValidUntil: number;
  maxLeaseTtlLedgers: number;
  claimGraceLedgers: number;
  /** Ledger and local time at which this was read. */
  ledger: number;
  readAt: number;
}

export interface VaultAccountRecord {
  vaultId: bigint;
  client: string;
  clientEd25519PkHex: string;
  token: string;
  totalDeposited: bigint;
  availableBalance: bigint;
  totalPending: bigint;
  totalSettled: bigint;
  totalWithdrawn: bigint;
  challengeWindowLedgers: number;
  withdrawNonce: bigint;
  pendingClaimCount: number;
  status: VaultStatus;
  exitUnlockLedger: number;
}

export interface VaultLeaseClaimRecord {
  vaultId: bigint;
  provider: string;
  leaseId: bigint;
  tier: ChannelTier;
  modelSlot: number;
  capStroops: bigint;
  leaseExpiryLedger: number;
  claimedAmount: bigint;
  voucherSeq: bigint;
  opmlJobId: bigint;
  closeInitiatedLedger: number;
  status: LeaseClaimStatus;
}

export interface MppChannelFactoryConfig {
  admin: string;
  opmlJudge: string;
}

export interface MppStreamChannelRecord {
  channelId: bigint;
  client: string;
  clientEd25519PkHex: string;
  provider: string;
  token: string;
  modelSlot: number;
  tier?: ChannelTier;
  depositStroops: bigint;
  depositUsdc: string;
  pricePerTokenStroops: bigint;
  challengeWindowLedgers: number;
  expiryLedger: number;
  openedAtMs: bigint;
  status: MppChannelStatus;
  claimedTokens: bigint;
  claimedAmountStroops: bigint;
  claimedAmountUsdc: string;
  voucherSeq: bigint;
  opmlJobId: bigint;
  closeInitiatedLedger: number;
  closedAtMs: bigint;
}

export type ReasoningEffort = "auto" | "low" | "medium" | "high" | "max";

/** A relay's rates per million tokens, in units of 0.0000001 USDC, margin included. */
export interface UsageRateTier {
  input_stroops_per_1m: number;
  cache_read_stroops_per_1m: number;
  cache_write_stroops_per_1m: number;
  output_stroops_per_1m: number;
}

export interface UsageRates extends UsageRateTier {
  /** Replaces all four rates for a request whose total input is over `over_tokens`. */
  long_prompt: (UsageRateTier & { over_tokens: number }) | null;
}

export interface FinalChargeUsage {
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  hidden_thinking_tokens: number;
}

/** The one extra amount a relay offers at the end of a reply (docs/SPEC.md). */
export interface FinalCharge {
  units: number;
  amount_stroops: number;
  cost_stroops: number;
  streamed_cumulative_tokens: number;
  streamed_cumulative_amount_stroops: number;
  usage: FinalChargeUsage;
  usage_rates: UsageRates;
  long_prompt_applied: boolean;
}

export interface MppRelayModelInfo {
  id: string;
  alias?: string;
  bedrock_model_id?: string;
  provider?: string;
  access_type?: string;
  region?: string;
  max_context_tokens?: number;
  max_output_tokens?: number;
  supports_tools?: boolean;
  supports_prompt_caching?: boolean;
  supports_reasoning_effort?: boolean;
  price_per_token_stroops?: number;
  verification_mode?: string;
  requires_anthropic_use_case?: boolean;
  /** As the relay sent it. `parseUsageRates` decides whether it can be used. */
  usage_rates?: unknown;
}

export interface MppInfoResponse {
  protocol: string;
  protocol_version: number;
  privacy_tier: string;
  privacy_note: string;
  verification_mode?: string;
  supports_opml_dispute?: boolean;
  voucher_version?: 1 | 2;
  network_passphrase?: string;
  network_id_hex?: string;
  channel_tier?: "opml_verified" | "unverified_relay";
  settlement_mode?: string;
  /** `off` (default), `optional` or `required`. */
  final_charge?: string;
  bedrock_region?: string;
  bedrock_model_id?: string;
  prompt_caching_enabled?: boolean;
  supports_prompt_caching?: boolean;
  models?: MppRelayModelInfo[];
  /** The token this host charges in. Missing on hosts from before the move to USDC. */
  token_contract_id?: string;
  asset_code?: string;
  provider_address: string;
  channel_contract_id: string;
  opml_judge_id: string;
  model_slot: number;
  model_id: string;
  num_layers: number;
  d_model: number;
  quant_scheme: number;
  weights_root: string;
  price_per_token_stroops: number;
  voucher_cadence_tokens: number;
  max_new_tokens_cap?: number;
  max_model_len?: number;
  supports_tools?: boolean;
  gpu_name: string;
  device: string;
  ready: boolean;
  mock_mode: boolean;
  ed25519_backend: string;
  supports_vault?: boolean;
  vault_contract_id?: string;
  lease_signer_pk_hex?: string;
}

export interface Mpp402Challenge {
  protocol: string;
  channel_contract_id: string;
  token_contract_id?: string;
  asset_code?: string;
  opml_judge_id: string;
  provider_address: string;
  model_slot: number;
  model_id: string;
  bedrock_model_id?: string;
  bedrock_region?: string;
  weights_root: string;
  privacy_tier?: string;
  verification_mode?: string;
  supports_opml_dispute?: boolean;
  voucher_version?: 1 | 2;
  network_passphrase?: string;
  network_id_hex?: string;
  channel_tier?: "opml_verified" | "unverified_relay";
  settlement_mode?: string;
  price_per_token_stroops: number;
  voucher_cadence_tokens: number;
  suggested_deposit_stroops: number;
}

/** Lease facts a gateway adds to stream frames in vault mode, where `channel_id` is null. */
export interface VaultFrameFields {
  vault_id?: number;
  lease_id?: number;
  cap_stroops?: number;
  prior_lease_amount_stroops?: number;
  lease_cumulative_amount_stroops?: number;
  lease_remaining_stroops?: number;
  lease_renew_suggested?: boolean;
}

export interface MppPriorVoucherPayload {
  voucher_seq: number;
  cumulative_tokens: number;
  cumulative_amount_stroops: number;
  trace_root_hex: string;
  response_hash_hex: string;
  client_sig_hex: string;
  voucher_version?: 1 | 2;
}

export interface Mpp402ProbeResult {
  status: number;
  wwwAuthenticate: string;
  error: string;
  challenge: Mpp402Challenge;
}

export interface MppSignedVoucher {
  streamId: string;
  channelId: bigint;
  voucherSeq: number;
  cumulativeTokens: number;
  cumulativeAmountStroops: bigint;
  traceRootHex: string;
  responseHashHex: string;
  clientSigHex: string;
  voucherVersion?: 1 | 2;
  isFinal: boolean;
  verifiedByServer: boolean;
  /** Includes a final charge, so the next request hands it over even without an acknowledgement. */
  paysCharge?: boolean;
  verifiedOnChainReadonly?: boolean | null;
  signedAtMs: number;
}

export interface MppChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface MppTopUpResult {
  ok: boolean;
  channel_id: number;
  deposit_stroops: number;
  remaining_stroops: number;
  remaining_tokens: number;
}

export interface MppStreamMetaEvent extends VaultFrameFields {
  turn_index: number;
  prior_channel_tokens: number;
  stream_id: string;
  channel_id: number | null;
  protocol: string;
  model_slot: number;
  model_id: string;
  bedrock_model_id?: string;
  bedrock_region?: string;
  weights_root: string;
  verification_mode?: string;
  supports_opml_dispute?: boolean;
  prompt_tokens?: number;
  price_per_token_stroops: number;
  deposit_stroops: number;
  voucher_cadence_tokens: number;
  strict_vouchers: boolean;
  max_new_tokens: number;
  privacy_tier: string;
  simulate_fraud: boolean;
  /** Repeats the rates the request agreed to. */
  usage_rates?: unknown;
}

export interface MppStreamTokenEvent {
  stream_id: string;
  seq: number;
  token_text: string;
  turn_tokens: number;
  cumulative_tokens: number;
  cumulative_amount_stroops: number;
  elapsed_ms: number;
  in_think: boolean;
  needs_voucher: boolean;
}

export interface MppVoucherAckEvent {
  stream_id: string;
  channel_id: number;
  voucher_seq: number;
  cumulative_tokens: number;
  cumulative_amount_stroops: number;
  verified_ed25519: boolean;
  is_final_settlement_voucher: boolean;
}

export interface MppStreamReceiptEvent extends VaultFrameFields {
  stream_id: string;
  channel_id: number | null;
  model_slot: number;
  model_id?: string;
  bedrock_model_id?: string;
  bedrock_region?: string;
  verification_mode?: string;
  supports_opml_dispute?: boolean;
  privacy_tier?: string;
  finish_reason?: string;
  weights_root: string;
  prompt_hash: string;
  response_hash: string;
  trace_root: string;
  layer_hashes: string[];
  turn_index: number;
  prior_channel_tokens: number;
  turn_tokens: number;
  turn_amount_stroops: number;
  channel_cumulative_tokens: number;
  channel_cumulative_amount_stroops: number;
  stopped: boolean;
  tokens_streamed: number;
  cumulative_amount_stroops: number;
  elapsed_ms: number;
  tok_per_sec: number;
  bait_and_switch_tampered: boolean;
  tampered_layer: number | null;
  tampered_row: number | null;
  fraud_delta_q10: number;
  full_text: string;
  think_text: string;
  answer_text: string;
  /** Unchecked until `judgeFinalCharge` has passed it. */
  final_charge?: FinalCharge | null;
}

export interface MppDisputeBundle {
  stream_id: string;
  /** Null for a reply paid from a vault lease. */
  channel_id: number | null;
  vault_id?: number;
  lease_id?: number;
  model_slot: number;
  model_id: string;
  num_layers: number;
  d_model: number;
  quant_scheme: number;
  hash_scheme: string;
  weights_root: string;
  model_weights_root: string;
  prompt_hash: string;
  response_hash: string;
  reasoning_hash?: string;
  trace_root: string;
  worker_trace_root: string;
  honest_trace_root: string;
  layer_hashes: string[];
  worker_layer_hashes: string[];
  honest_layer_hashes: string[];
  /** Merkle proof of each worker layer hash against `worker_trace_root`. Older gateways omit it. */
  worker_layer_proofs?: string[][];
  tampered: boolean;
  tampered_layer: number | null;
  tampered_row: number | null;
  divergence_layer: number | null;
  fraud_delta_q10: number;
  layer_idx: number;
  row_idx: number;
  claimed_y_q10: number;
  computed_y_q10: number;
  fraud_proof: OpmlFraudProof;
}

export interface EndpointProbeResult {
  loading: boolean;
  checked: boolean;
  info: MppInfoResponse | null;
  v1Models?: MppRelayModelInfo[];
  error: string | null;
}

export interface MppProbeState {
  channelLoading: boolean;
  channelChecked: boolean;
  factoryConfig: MppChannelFactoryConfig | null;
  channelCount: bigint | null;
  channelError: string | null;
  infoLoading: boolean;
  infoChecked: boolean;
  mppInfo: MppInfoResponse | null;
  infoError: string | null;
  endpoints?: Record<string, EndpointProbeResult>;
}

export interface OpmlFraudProof {
  layer_idx: number;
  row_idx: number;
  quant_scheme?: number;
  input_max_abs_q10: number;
  input_qx_hex: string;
  weight_row_hex?: string;
  packed_weight_row_hex?: string;
  eff_scale?: number;
  eff_scale_q24?: number;
  claimed_y_q10: number;
  computed_y_q10: number;
  output_rows_root: string;
  weight_proof: string[];
  trace_layer_proof: string[];
  output_row_proof: string[];
}

export interface OpmlInferResponse {
  trace_id: string;
  model_id: string;
  model_slot?: number;
  quant_scheme?: number;
  hash_scheme?: string;
  num_layers?: number;
  d_model?: number;
  model_weights_root: string;
  prompt: string;
  thinking?: string;
  answer?: string;
  response: string;
  prompt_hash: string;
  response_hash: string;
  reasoning_hash?: string;
  tokens_generated: number;
  elapsed_ms: number;
  trace_ms?: number;
  honest_trace_root: string;
  worker_trace_root: string;
  tamper_mode: boolean;
  tamper_layer: number;
  tamper_row: number;
  tamper_delta: number;
  honest_layer_hashes: string[];
  worker_layer_hashes: string[];
  divergence_layer: number | null;
  fraud_proof: OpmlFraudProof;
}

export interface OpmlArbitrateResponse extends OpmlInferResponse {
  approve_payout: boolean;
  rubric_hash: string;
}

export interface OpmlHealthResponse {
  status: string;
  model_id: string;
  model_slot?: number;
  quant_scheme?: number;
  hash_scheme?: string;
  device: string;
  num_layers: number;
  d_model: number;
  model_weights_root: string;
  startup_sec?: number;
  ready: boolean;
}

export interface OpmlModelConfig {
  modelSlot: number;
  modelId: string;
  numLayers: number;
  dModel: number;
  quantScheme: number;
  modelWeightsRootHex: string;
  minStakeStroops: bigint;
  minStakeUsdc: string;
  admin?: string;
}

export type OpmlJobStatus = "Pending" | "Disputed" | "Finalized" | "Slashed";

export interface OpmlJob {
  id: bigint;
  modelSlot: number;
  worker: string;
  promptHashHex: string;
  responseHashHex: string;
  traceRootHex: string;
  stakeStroops: bigint;
  stakeUsdc: string;
  status: OpmlJobStatus;
  createdLedger: number;
}

export type EscrowStatus =
  | "Open"
  | "PendingVerification"
  | "PaidToBeneficiary"
  | "RefundedToCreator"
  | "VoidedByFraudProof";

export interface EscrowRecord {
  id: bigint;
  creator: string;
  beneficiary: string;
  modelSlot: number;
  amountStroops: bigint;
  amountUsdc: string;
  rubricHashHex: string;
  status: EscrowStatus;
  jobId: bigint;
  approvePayout: boolean;
  reasoningHashHex: string;
  worker: string | null;
  createdLedger: number;
  settledLedger: number;
}

export interface OpmlDisputeState {
  jobId: bigint;
  challenger: string;
  lo: number;
  hi: number;
  round: number;
  awaitingChallenger: boolean;
  pendingMidIdx: number;
  pendingMidHashHex: string;
  resolved: boolean;
  /** Set by judges that verify midpoints; the older deployed judge has no turn deadline. */
  turnDeadlineLedger?: number;
}

export interface OpmlFraudVerdict {
  jobId: bigint;
  layerIdx: number;
  rowIdx: number;
  claimedYQ10: number;
  computedYQ10: number;
  fraudProven: boolean;
  slashedStakeStroops: bigint;
  slashedStakeUsdc: string;
}

export interface BisectRoundLog {
  id: string;
  stepType:
    | "open_dispute"
    | "worker_commit_mid"
    | "challenger_select_half"
    | "resolve_single_row_fraud"
    | "finalize_honest";
  round: number;
  label: string;
  detail: string;
  lo: number;
  hi: number;
  midIdx?: number;
  agreesWithMid?: boolean;
  txHash: string | null;
  ledger: number | null;
  feeStroops: string | null;
  feeXlm: string | null;
  elapsedMs: number;
}

export interface OpmlProbeState {
  judgeLoading: boolean;
  judgeChecked: boolean;
  judgeConfig: OpmlModelConfig | null;
  judgeError: string | null;
  slotModels?: Record<number, OpmlModelConfig>;
  arbiterLoading: boolean;
  arbiterChecked: boolean;
  arbiterJudgeId: string | null;
  arbiterEscrowCount: bigint | null;
  arbiterError: string | null;
  workerLoading: boolean;
  workerChecked: boolean;
  workerHealth: OpmlHealthResponse | null;
  workerError: string | null;
}

export interface TxLogEntry {
  channelId?: bigint;
  jobId?: bigint;
  signatureCheck?: { voucherSeq: number; valid: boolean };
  id: string;
  timestampIso: string;
  /** Set for vault transactions, which belong to no single chat. */
  vaultId?: bigint;
  contract: SorobanContractName;
  contractId: string;
  method: string;
  summary: string;
  status: "SUCCESS" | "REVERTED" | "SIMULATED";
  txHash: string | null;
  ledger: number | null;
  feeStroops: string | null;
  feeXlm: string | null;
  errorCode?: string;
}

export class SorobanContractError extends Error {
  readonly contract: SorobanContractName;
  readonly code: number | null;
  readonly codeName: string | null;
  readonly isPhishingBlock: boolean;
  readonly isMethodMissing: boolean;
  readonly txHash: string | null;
  readonly ledger: number | null;
  readonly rawMessage: string;

  constructor(params: {
    message: string;
    contract: SorobanContractName;
    code?: number | null;
    codeName?: string | null;
    isPhishingBlock?: boolean;
    isMethodMissing?: boolean;
    txHash?: string | null;
    ledger?: number | null;
    rawMessage?: string;
  }) {
    super(params.message);
    this.name = "SorobanContractError";
    this.contract = params.contract;
    this.code = params.code ?? null;
    this.codeName = params.codeName ?? null;
    this.isPhishingBlock = params.isPhishingBlock ?? false;
    this.isMethodMissing = params.isMethodMissing ?? false;
    this.txHash = params.txHash ?? null;
    this.ledger = params.ledger ?? null;
    this.rawMessage = params.rawMessage ?? params.message;
  }
}
