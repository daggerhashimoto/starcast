/**
 * Stellar Protocol 30 ("Bell") Soroban RPC client using `@stellar/stellar-sdk` 17.4.0.
 *
 * Supports:
 *   - Ephemeral Friendbot auto-funded Testnet wallets
 *   - `contracts/mpp-stream-channel` (`open_channel`, `get_channel`, `verify_voucher_readonly`,
 *     `cooperative_close`, `initiate_close`, `settle_channel`, `emergency_refund`)
 *   - `contracts/opml-judge` v2 (`get_model`, `submit_inference`, `open_dispute`,
 *     `worker_commit_mid`, `challenger_select_half`, `resolve_single_row_fraud`, `get_job`,
 *     `get_challenger_rewards`)
 *   - `contracts/mpp-vault` through `StellarVaultClient` (unified multi-host payment vault)
 *   - The payment token's SAC (`balance`; Testnet USDC by default) and the classic wallet setup
 *     (USDC trustline plus a swap from test XLM) for wallets the CLI creates
 */

import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Operation,
  ScInt,
  StrKey,
  TransactionBuilder,
  type Transaction,
  authorizeEntry,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  MAX_FEE_PER_OPERATION,
  TESTNET_DEFAULTS,
  UNITS_PER_USDC,
  createNetworkConfig,
  formatUsdc,
  formatUsdcUnits,
  type StellarNetworkConfig,
} from "./config.js";
import { PaymentTokenError } from "./mpp.js";
import { bytesToHex, hexToBytes } from "./voucher.js";

const CHANNEL_ERROR_NAMES: Record<number, string> = {
  1: "AlreadyInitialized",
  2: "NotInitialized",
  3: "InvalidDeposit",
  4: "InvalidPrice",
  5: "InvalidWindow",
  6: "InvalidModelSlot",
  7: "ChannelNotFound",
  8: "InvalidChannelStatus",
  9: "InvalidVoucherSeq",
  10: "InvalidClaimAmount",
  11: "AmountExceedsDeposit",
  12: "AmountExceedsTokenLimit",
  13: "ArithmeticOverflow",
  14: "JobNotFound",
  15: "JobWorkerMismatch",
  16: "JobModelMismatch",
  17: "JobTraceMismatch",
  18: "JobResponseMismatch",
  19: "JobAlreadySlashed",
  20: "ChallengeWindowActive",
  21: "DisputeInProgress",
  22: "ChannelNotExpired",
  23: "SelfChannelNotAllowed",
  24: "ZeroCommitmentNotAllowed",
  25: "JobAlreadyFinalized",
  26: "JobAlreadyUsed",
  27: "ChannelExpired",
  28: "TraceAlreadySlashed",
  29: "InvalidChannelTier",
  30: "InvalidContractAddress",
  31: "JobWindowTooShort",
  32: "NoUnpaidPayout",
  33: "TokenTransferFailed",
};

const OPML_JUDGE_ERROR_NAMES: Record<number, string> = {
  1: "AlreadyInitialized",
  2: "NotInitialized",
  3: "InvalidConfig",
  4: "InsufficientStake",
  5: "JobNotFound",
  6: "InvalidJobStatus",
  7: "DisputeNotFound",
  8: "DisputeAlreadyResolved",
  9: "InvalidTurn",
  10: "BisectionAlreadyConverged",
  11: "BisectionNotConverged",
  12: "LayerMismatch",
  13: "InvalidDimensions",
  14: "InvalidWeightProof",
  15: "InvalidTraceProof",
  16: "InvalidOutputProof",
  17: "InvalidMathInput",
  18: "ModelNotFound",
  19: "UnsupportedQuantScheme",
  20: "ModelSlotAlreadyRegistered",
  21: "ChallengeWindowActive",
  22: "SelfDisputeNotAllowed",
  23: "InvalidMidProof",
  24: "TurnDeadlineNotExpired",
  25: "TurnDeadlineExpired",
  26: "TraceAlreadySlashed",
  27: "ZeroTraceNotAllowed",
  28: "ArithmeticOverflow",
};

export const VAULT_ERROR_NAMES: Readonly<Record<number, string>> = {
  1: "NotInitialized",
  2: "InvalidConfig",
  3: "InvalidSignerKey",
  4: "InvalidDeposit",
  5: "InvalidWindow",
  6: "VaultNotFound",
  7: "InvalidVaultStatus",
  8: "ClaimNotFound",
  9: "ClaimAlreadyExists",
  10: "InvalidClaimStatus",
  11: "InvalidVoucherSeq",
  12: "InvalidClaimAmount",
  13: "AmountExceedsLeaseCap",
  14: "AmountExceedsAvailable",
  15: "InvalidLeaseTier",
  16: "InvalidLeaseTerms",
  17: "LeaseExceedsMaxTtl",
  18: "LeaseExpired",
  19: "LeaseExceedsExitWindow",
  20: "LeaseNotExpired",
  21: "InvalidRouterSigner",
  22: "SelfLeaseNotAllowed",
  23: "ZeroCommitmentNotAllowed",
  24: "JobNotFound",
  25: "JobWorkerMismatch",
  26: "JobModelMismatch",
  27: "JobTraceMismatch",
  28: "JobResponseMismatch",
  29: "JobAlreadySlashed",
  30: "JobAlreadyFinalized",
  31: "JobAlreadyUsed",
  32: "TraceAlreadySlashed",
  33: "JudgeWindowTooShort",
  34: "ChallengeWindowActive",
  35: "DisputeInProgress",
  36: "ClaimNotStalled",
  37: "InvalidWithdrawNonce",
  38: "InvalidWithdrawAmount",
  39: "WithdrawTicketExpired",
  40: "ExitNotUnlocked",
  41: "PendingClaimsExist",
  42: "PayoutRefused",
  43: "ExternalCallFailed",
  44: "InvalidContractAddress",
  45: "ArithmeticOverflow",
  46: "SolvencyViolation",
};

const DEPOSITS_ERROR_NAMES: Record<number, string> = {
  1: "NotInitialized",
  2: "InvalidAmount",
  3: "InvalidSigningKey",
  4: "SigningKeyMismatch",
  5: "BuyerNotFound",
  6: "InsufficientAvailable",
  7: "InvalidNonceFloor",
  8: "InvalidModuleAddress",
  9: "ModuleAlreadyAuthorized",
  10: "ModuleNotPending",
  11: "ModuleTimelockActive",
  12: "ModuleNotAuthorized",
  13: "LockAlreadyExists",
  14: "LockNotFound",
  15: "InvalidSettlement",
  16: "InexactTransfer",
  17: "ArithmeticOverflow",
  18: "SolvencyViolation",
  19: "TransferRefused",
  20: "ExternalCallFailed",
  21: "ModuleProposalExpired",
  22: "ModuleWasmMismatch",
  23: "ModuleNotWasm",
  24: "ModuleFrozen",
  25: "ModuleNotApprovedByBuyer",
  26: "NoUnpaidFee",
};

const CHANNELS_ERROR_NAMES: Record<number, string> = {
  1: "NotInitialized",
  2: "InvalidConfig",
  3: "InvalidContractAddress",
  4: "InvalidReserveAmount",
  5: "InvalidSessionTtl",
  6: "DeadlinePassed",
  7: "SelfChannelNotAllowed",
  8: "ChannelAlreadyExists",
  9: "BuyerNotFound",
  10: "ReserveNonceTooLow",
  11: "InsufficientAvailable",
  12: "ChannelNotFound",
  13: "InvalidChannelStatus",
  14: "ChannelExpired",
  15: "SellerMismatch",
  16: "InvalidVoucherSeq",
  17: "InvalidSpentAmount",
  18: "CloseTimeoutActive",
  19: "ExternalCallFailed",
  20: "ArithmeticOverflow",
  21: "ModuleNotAuthorized",
  22: "PayoutRefused",
  23: "InvalidChannelId",
  24: "ModuleNotApprovedByBuyer",
  25: "ModuleFrozen",
};

export type ContractLabel =
  | "mpp-stream-channel"
  | "opml-judge"
  | "mpp-vault"
  | "starcast-deposits"
  | "starcast-channels"
  | "token";

const CONTRACT_ERROR_NAMES: Record<ContractLabel, Readonly<Record<number, string>>> = {
  "mpp-stream-channel": CHANNEL_ERROR_NAMES,
  "opml-judge": OPML_JUDGE_ERROR_NAMES,
  "mpp-vault": VAULT_ERROR_NAMES,
  "starcast-deposits": DEPOSITS_ERROR_NAMES,
  "starcast-channels": CHANNELS_ERROR_NAMES,
  token: { 13: "TrustlineMissing" },
};

export type ChannelStatusName =
  | "Open"
  | "ClosingPending"
  | "SettledHonest"
  | "VoidedFraudRefund"
  | "ExpiredRefunded";

export type ChannelTierName = "OpmlVerified" | "UnverifiedRelay";

export type OpmlJobStatusName = "Pending" | "Disputed" | "Finalized" | "Slashed";

export interface StreamChannelRecord {
  channelId: bigint;
  client: string;
  clientEd25519PkHex: string;
  provider: string;
  token: string;
  modelSlot: number;
  deposit: bigint;
  pricePerToken: bigint;
  challengeWindowLedgers: number;
  expiryLedger: number;
  openedAtMs: bigint;
  status: ChannelStatusName;
  tier?: ChannelTierName;
  claimedTokens: bigint;
  claimedAmount: bigint;
  voucherSeq: bigint;
  opmlJobId: bigint;
  closeInitiatedLedger: number;
  closedAtMs: bigint;
}

export interface OpmlModelConfigRecord {
  modelSlot: number;
  modelId: string;
  numLayers: number;
  dModel: number;
  quantScheme: number;
  modelWeightsRootHex: string;
  minStake: bigint;
}

export interface OpmlJobRecord {
  id: bigint;
  modelSlot: number;
  worker: string;
  promptHashHex: string;
  responseHashHex: string;
  traceRootHex: string;
  stake: bigint;
  status: OpmlJobStatusName;
  createdLedger: number;
}

export interface OpmlDisputeStateRecord {
  jobId: bigint;
  challenger: string;
  lo: number;
  hi: number;
  round: number;
  awaitingChallenger: boolean;
  pendingMidIdx: number;
  pendingMidHashHex: string;
  resolved: boolean;
  turnDeadlineLedger?: number;
  challengerBond?: bigint;
}

export interface OpmlFraudVerdictRecord {
  jobId: bigint;
  layerIdx: number;
  rowIdx: number;
  claimedYQ10: number;
  computedYQ10: number;
  fraudProven: boolean;
  slashedStake: bigint;
}

export interface OpmlFraudProofPayload {
  layer_idx: number;
  row_idx: number;
  input_max_abs_q10: number;
  input_qx_hex: string;
  weight_row_hex: string;
  eff_scale: number;
  claimed_y_q10: number;
  computed_y_q10?: number;
  output_rows_root: string;
  weight_proof: string[];
  trace_layer_proof: string[];
  output_row_proof: string[];
}

export interface TxResult<T> {
  value: T;
  txHash: string;
  ledger: number | null;
}

export interface SubmittedTxInfo {
  txHash: string;
  txXdr: string | null;
  maxTimeUnix: number | null;
  preBroadcastLedger: number | null;
  submittedAtUnix: number;
  sourceAddress: string | null;
  sequence: string | null;
}

export type TxLookupResult<T> =
  | { status: "SUCCESS"; value: T; txHash: string; ledger: number | null }
  | {
      status: "NOT_FOUND";
      txHash: string;
      latestLedger: number | null;
      latestLedgerCloseTime: number | null;
      oldestLedger: number | null;
      oldestLedgerCloseTime: number | null;
    }
  | { status: "FAILED"; txHash: string; detail: string };

/**
 * Determine whether a `NOT_FOUND` lookup proves non-inclusion of a signed transaction
 * after its `maxTime` validity window closed.
 *
 * Returns true ONLY when:
 *   1. `latestLedgerCloseTime` is strictly past the signed envelope's `maxTimeUnix` so no
 *      future ledger can include the transaction; AND
 *   2. `oldestLedger <= preBroadcastLedger` (chain-sequence coverage immune to local clock
 *      skew) AND `oldestLedgerCloseTime <= submittedAtUnix`, proving no potentially
 *      applicable ledger since simulation was pruned from RPC history.
 *
 * Missing or incomplete evidence returns false so pending transactions remain guarded.
 */
export function isProvenExpiredNonInclusion(
  lookup: {
    status: string;
    latestLedger?: number | null;
    latestLedgerCloseTime?: number | null;
    oldestLedger?: number | null;
    oldestLedgerCloseTime?: number | null;
  },
  meta: SubmittedTxInfo | null | undefined,
): boolean {
  if (lookup.status !== "NOT_FOUND" || !meta || meta.maxTimeUnix === null) {
    return false;
  }
  const latestClose = lookup.latestLedgerCloseTime;
  const oldestClose = lookup.oldestLedgerCloseTime;
  const oldestLedger = lookup.oldestLedger;
  const preBroadcastLedger = meta.preBroadcastLedger;
  if (
    typeof latestClose !== "number" ||
    !Number.isFinite(latestClose) ||
    typeof oldestClose !== "number" ||
    !Number.isFinite(oldestClose) ||
    typeof oldestLedger !== "number" ||
    !Number.isFinite(oldestLedger) ||
    typeof preBroadcastLedger !== "number" ||
    !Number.isFinite(preBroadcastLedger)
  ) {
    return false;
  }
  return (
    latestClose > meta.maxTimeUnix &&
    oldestLedger <= preBroadcastLedger &&
    oldestClose <= meta.submittedAtUnix
  );
}

export type SorobanCallOutcome = "rejected" | "failed" | "unknown";

export class SorobanCallError extends Error {
  readonly contractLabel: string;
  readonly code: number | null;
  readonly codeName: string | null;
  readonly txHash: string | null;
  readonly outcome: SorobanCallOutcome;
  readonly submittedTx: SubmittedTxInfo | null;

  constructor(params: {
    message: string;
    contractLabel: string;
    code?: number | null;
    codeName?: string | null;
    txHash?: string | null;
    outcome?: SorobanCallOutcome;
    submittedTx?: SubmittedTxInfo | null;
  }) {
    super(params.message);
    this.name = "SorobanCallError";
    this.contractLabel = params.contractLabel;
    this.code = params.code ?? null;
    this.codeName = params.codeName ?? null;
    this.txHash = params.txHash ?? null;
    this.outcome = params.outcome ?? (params.txHash ? "unknown" : "rejected");
    this.submittedTx = params.submittedTx ?? null;
  }
}

/**
 * `replaces` is the hash of an earlier transaction of the same call that the ledger confirmed as
 * failed. It is set only when the call is sent again, so a saved record can move to the new hash.
 */
export type SubmittedCallback = (
  txHash: string,
  meta?: SubmittedTxInfo,
  replaces?: string,
) => void;

// ---------------------------------------------------------------------------
// Sending again after another buyer took the same number
// ---------------------------------------------------------------------------

/**
 * How often one call is sent, counting the first time.
 *
 * Channel, vault and job numbers come from a counter, and a transaction may only write the number
 * it was simulated with. So at most one waiting open lands per 5-second ledger, and 10 buyers need
 * at least 10 ledgers. Waits that spread the losers over more and more ledgers get 10 simultaneous
 * buyers through in about 3 tries each (a simulation gave fewer than 1 in 1,000 giving up), while
 * two or three buyers are done within a few ledgers.
 */
export const MAX_SENDS = 6;

/** A random wait before resend number `resend` (1 = first): 1 second up to 10, 20, 30, 40, 50. */
export function resendDelayMs(resend: number, random: () => number = Math.random): number {
  return 1_000 + Math.floor(random() * (resend * 10_000 - 1_000));
}

const OPEN_METHODS = new Set(["open_channel", "open_relay_channel", "open_vault"]);

/**
 * Whether a transaction the ledger confirmed as failed stopped because it touched a key outside
 * its simulated footprint. Nothing it did was kept, so the call can be simulated and sent again.
 */
export function failedOutsideFootprint(res: rpc.Api.GetFailedTransactionResponse): boolean {
  try {
    const { result } = res.resultXdr;
    const trapped =
      result.type === "txFailed" &&
      result.results.some(
        (op) =>
          op.type === "opInner" &&
          op.tr.type === "invokeHostFunction" &&
          op.tr.invokeHostFunctionResult.type === "invokeHostFunctionTrapped",
      );
    if (!trapped) return false;
    const meta = res.resultMetaXdr as xdr.TransactionMeta | undefined;
    const events = [
      ...(res.diagnosticEventsXdr ?? []),
      ...(meta?.type === "v4" ? meta.value.diagnosticEvents : []),
      ...(meta?.type === "v3" ? (meta.value.sorobanMeta?.diagnosticEvents ?? []) : []),
    ];
    return events.some(({ event }) => {
      const { topics, data } = event.body.v0;
      return (
        topics.some(
          (t) =>
            t.type === "scvError" &&
            t.error.type === "sceStorage" &&
            t.error.code.name === "scecExceededLimit",
        ) &&
        (data.type === "scvVec" ? (data.vec ?? []) : [data]).some(
          (v) => v.type === "scvString" && String(v.str).includes("outside of the footprint"),
        )
      );
    });
  } catch {
    // Without a readable reason this is an ordinary failure.
    return false;
  }
}

/** Confirmed on the ledger as failed by `failedOutsideFootprint`. The only error that is retried. */
class FootprintConflictError extends SorobanCallError {
  constructor(
    contractLabel: string,
    readonly failedTx: SubmittedTxInfo,
  ) {
    super({
      message: `Transaction ${failedTx.txHash} failed: another transaction took the same number first.`,
      contractLabel,
      txHash: failedTx.txHash,
      outcome: "failed",
    });
  }
}

// ---------------------------------------------------------------------------
// ScVal encoding & decoding helpers
// ---------------------------------------------------------------------------

function addressScVal(addr: string): xdr.ScVal {
  return new Address(addr).toScVal();
}

function u32ScVal(val: number): xdr.ScVal {
  return nativeToScVal(val >>> 0, { type: "u32" });
}

function i32ScVal(val: number): xdr.ScVal {
  return nativeToScVal(val | 0, { type: "i32" });
}

function boolScVal(val: boolean): xdr.ScVal {
  return nativeToScVal(Boolean(val), { type: "bool" });
}

function u64ScVal(val: bigint | number): xdr.ScVal {
  return new ScInt(BigInt(val)).toU64();
}

function i128ScVal(val: bigint | number): xdr.ScVal {
  return new ScInt(BigInt(val)).toI128();
}

function bytesHexScVal(hex: string, expectedLen?: number, label = "bytes"): xdr.ScVal {
  return nativeToScVal(Buffer.from(hexToBytes(hex, expectedLen, label)), { type: "bytes" });
}

function vecBytes32HexScVal(hexes: string[], label: string): xdr.ScVal {
  return xdr.ScVal.scvVec(
    hexes.map((h, i) => bytesHexScVal(h, 32, `${label}[${i}]`)),
  );
}

function toUint8Array(val: unknown): Uint8Array {
  if (val instanceof Uint8Array) return val;
  if (Array.isArray(val)) return Uint8Array.from(val.map((n) => Number(n)));
  if (typeof val === "string") return Buffer.from(val, "utf8");
  return new Uint8Array();
}

function toNumber(val: unknown): number {
  if (typeof val === "number") return val;
  if (typeof val === "bigint") return Number(val);
  if (typeof val === "string") return Number(val);
  return 0;
}

function toBigInt(val: unknown): bigint {
  if (typeof val === "bigint") return val;
  if (typeof val === "number") return BigInt(Math.trunc(val));
  if (typeof val === "string") return BigInt(val);
  return 0n;
}

function parseChannelStatus(raw: unknown): ChannelStatusName {
  if (typeof raw === "number" || typeof raw === "bigint") {
    switch (Number(raw)) {
      case 0:
        return "Open";
      case 1:
        return "ClosingPending";
      case 2:
        return "SettledHonest";
      case 3:
        return "VoidedFraudRefund";
      case 4:
        return "ExpiredRefunded";
      default:
        return "Open";
    }
  }
  const s = Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
  if (
    s === "Open" ||
    s === "ClosingPending" ||
    s === "SettledHonest" ||
    s === "VoidedFraudRefund" ||
    s === "ExpiredRefunded"
  ) {
    return s;
  }
  return "Open";
}

function parseJobStatus(raw: unknown): OpmlJobStatusName {
  if (typeof raw === "number" || typeof raw === "bigint") {
    switch (Number(raw)) {
      case 1:
        return "Disputed";
      case 2:
        return "Finalized";
      case 3:
        return "Slashed";
      default:
        return "Pending";
    }
  }
  const s = Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
  if (s === "Pending" || s === "Disputed" || s === "Finalized" || s === "Slashed") {
    return s;
  }
  return "Pending";
}

function parseChannelTier(raw: unknown): ChannelTierName {
  if (typeof raw === "number" || typeof raw === "bigint") {
    return Number(raw) === 1 ? "UnverifiedRelay" : "OpmlVerified";
  }
  const s = Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
  if (s === "UnverifiedRelay" || s === "unverified_relay" || s === "1") {
    return "UnverifiedRelay";
  }
  return "OpmlVerified";
}

function parseStreamChannel(raw: unknown): StreamChannelRecord {
  const o = (raw ?? {}) as Record<string, unknown>;
  return {
    channelId: toBigInt(o.channel_id ?? 0),
    client: String(o.client ?? ""),
    clientEd25519PkHex: bytesToHex(toUint8Array(o.client_ed25519_pk)),
    provider: String(o.provider ?? ""),
    token: String(o.token ?? ""),
    modelSlot: toNumber(o.model_slot),
    deposit: toBigInt(o.deposit ?? 0),
    pricePerToken: toBigInt(o.price_per_token ?? 0),
    challengeWindowLedgers: toNumber(o.challenge_window_ledgers),
    expiryLedger: toNumber(o.expiry_ledger),
    openedAtMs: toBigInt(o.opened_at_ms ?? 0),
    status: parseChannelStatus(o.status),
    tier: parseChannelTier(o.tier),
    claimedTokens: toBigInt(o.claimed_tokens ?? 0),
    claimedAmount: toBigInt(o.claimed_amount ?? 0),
    voucherSeq: toBigInt(o.voucher_seq ?? 0),
    opmlJobId: toBigInt(o.opml_job_id ?? 0),
    closeInitiatedLedger: toNumber(o.close_initiated_ledger),
    closedAtMs: toBigInt(o.closed_at_ms ?? 0),
  };
}

function parseModelConfig(raw: unknown): OpmlModelConfigRecord {
  const o = (raw ?? {}) as Record<string, unknown>;
  return {
    modelSlot: toNumber(o.model_slot),
    modelId: Buffer.from(toUint8Array(o.model_id)).toString("utf8"),
    numLayers: toNumber(o.num_layers),
    dModel: toNumber(o.d_model),
    quantScheme: toNumber(o.quant_scheme),
    modelWeightsRootHex: bytesToHex(toUint8Array(o.model_weights_root)),
    minStake: toBigInt(o.min_stake ?? 0),
  };
}

function parseOpmlJob(raw: unknown): OpmlJobRecord {
  const o = (raw ?? {}) as Record<string, unknown>;
  return {
    id: toBigInt(o.id ?? 0),
    modelSlot: toNumber(o.model_slot),
    worker: String(o.worker ?? ""),
    promptHashHex: bytesToHex(toUint8Array(o.prompt_hash)),
    responseHashHex: bytesToHex(toUint8Array(o.response_hash)),
    traceRootHex: bytesToHex(toUint8Array(o.trace_root)),
    stake: toBigInt(o.stake ?? 0),
    status: parseJobStatus(o.status),
    createdLedger: toNumber(o.created_ledger),
  };
}

function parseDisputeState(raw: unknown): OpmlDisputeStateRecord {
  const o = (raw ?? {}) as Record<string, unknown>;
  return {
    jobId: toBigInt(o.job_id ?? 0),
    challenger: String(o.challenger ?? ""),
    lo: toNumber(o.lo),
    hi: toNumber(o.hi),
    round: toNumber(o.round),
    awaitingChallenger: Boolean(o.awaiting_challenger),
    pendingMidIdx: toNumber(o.pending_mid_idx),
    pendingMidHashHex: bytesToHex(toUint8Array(o.pending_mid_hash)),
    resolved: Boolean(o.resolved),
    ...(o.turn_deadline_ledger !== undefined
      ? { turnDeadlineLedger: toNumber(o.turn_deadline_ledger) }
      : {}),
    ...(o.challenger_bond !== undefined ? { challengerBond: toBigInt(o.challenger_bond) } : {}),
  };
}

function parseFraudVerdict(raw: unknown): OpmlFraudVerdictRecord {
  const o = (raw ?? {}) as Record<string, unknown>;
  return {
    jobId: toBigInt(o.job_id ?? 0),
    layerIdx: toNumber(o.layer_idx),
    rowIdx: toNumber(o.row_idx),
    claimedYQ10: toNumber(o.claimed_y_q10),
    computedYQ10: toNumber(o.computed_y_q10),
    fraudProven: Boolean(o.fraud_proven),
    slashedStake: toBigInt(o.slashed_stake ?? 0),
  };
}

function decodeContractError(
  rawError: string,
  contractLabel: ContractLabel,
  txHash?: string | null,
  outcome: SorobanCallOutcome = "rejected",
): SorobanCallError {
  const match = rawError.match(/Error\(Contract,\s*#(\d+)\)/i);
  const code = match ? Number.parseInt(match[1], 10) : null;
  const codeName = code !== null ? (CONTRACT_ERROR_NAMES[contractLabel][code] ?? `ContractError#${code}`) : null;
  const msg = codeName
    ? `${contractLabel} reverted with ${codeName} (Error #${code}): ${rawError}`
    : `${contractLabel} call failed: ${rawError}`;
  return new SorobanCallError({
    message: msg,
    contractLabel,
    code,
    codeName,
    txHash: txHash ?? null,
    outcome,
  });
}

// ---------------------------------------------------------------------------
// Payment token (USDC) wallet setup
// ---------------------------------------------------------------------------

/** A Stellar Asset Contract answers `balance` with this error when the account has no trustline. */
export const TRUSTLINE_MISSING_CODE = 13;

/**
 * The classic asset behind the configured payment token. Throws when the asset's contract on this
 * network is not `config.tokenContractId`, so a wallet never buys or trusts the wrong asset.
 */
export function paymentAsset(
  config: Pick<StellarNetworkConfig, "tokenContractId" | "assetCode" | "assetIssuer" | "networkPassphrase">,
): Asset {
  let asset: Asset;
  try {
    asset = new Asset(config.assetCode, config.assetIssuer);
  } catch (err) {
    throw new Error(
      `Invalid payment asset ${config.assetCode}:${config.assetIssuer} (${err instanceof Error ? err.message : String(err)}). Set STARCAST_ASSET_CODE and STARCAST_ASSET_ISSUER.`,
    );
  }
  const derived = asset.contractId(config.networkPassphrase);
  if (derived !== config.tokenContractId) {
    throw new Error(
      `Payment token ${config.tokenContractId} is not the contract of ${config.assetCode}:${config.assetIssuer} on this network (that is ${derived}). Set STARCAST_ASSET_CODE and STARCAST_ASSET_ISSUER to the token's asset.`,
    );
  }
  return asset;
}

/**
 * One classic transaction that sets a wallet up to pay: `changeTrust` (only when the trustline is
 * missing), then `pathPaymentStrictReceive` from the wallet to itself that buys exactly `buyUnits`
 * of the asset with native XLM, spending at most `maxXlmPerUnit` XLM per unit. The fee limit covers
 * every operation.
 */
export function buildPaymentSetupTx(params: {
  source: Account;
  networkPassphrase: string;
  asset: Asset;
  addTrustline: boolean;
  buyUnits: bigint;
  maxXlmPerUnit: number;
}): Transaction {
  if (!Number.isInteger(params.maxXlmPerUnit) || params.maxXlmPerUnit < 1) {
    throw new Error(`maxXlmPerUnit must be a positive integer, got ${params.maxXlmPerUnit}.`);
  }
  const builder = new TransactionBuilder(params.source, {
    fee: MAX_FEE_PER_OPERATION,
    networkPassphrase: params.networkPassphrase,
  });
  if (params.addTrustline) {
    builder.addOperation(Operation.changeTrust({ asset: params.asset }));
  }
  if (params.buyUnits > 0n) {
    builder.addOperation(
      Operation.pathPaymentStrictReceive({
        sendAsset: Asset.native(),
        sendMax: formatUsdcUnits(params.buyUnits * BigInt(params.maxXlmPerUnit)),
        destination: params.source.accountId(),
        destAsset: params.asset,
        destAmount: formatUsdcUnits(params.buyUnits),
        path: [],
      }),
    );
  }
  return builder.setTimeout(60).build();
}

/** Why a classic transaction failed, e.g. `txFailed: pathPaymentStrictReceiveOverSendmax`. */
export function describeTransactionResult(result: xdr.TransactionResult): string {
  const r = result.result;
  if (r.type !== "txFailed") return r.type;
  const ops = r.results.map((op) => {
    if (op.type !== "opInner") return op.type;
    const tr = op.tr;
    if (tr.type === "changeTrust") return tr.changeTrustResult.type;
    if (tr.type === "pathPaymentStrictReceive") return tr.pathPaymentStrictReceiveResult.type;
    return tr.type;
  });
  return `txFailed: ${ops.join(", ")}`;
}

export type PaymentBalanceErrorCode = "trustline_missing" | "insufficient_balance";

/** A wallet cannot pay what it is about to lock. Nothing was sent. */
export class PaymentBalanceError extends Error {
  readonly code: PaymentBalanceErrorCode;
  readonly address: string;
  readonly neededUnits: bigint;
  /** Null when the wallet has no trustline. */
  readonly balanceUnits: bigint | null;

  constructor(params: {
    address: string;
    neededUnits: bigint;
    balanceUnits: bigint | null;
    purpose: string;
    assetCode: string;
    assetIssuer: string;
  }) {
    const { address, neededUnits, balanceUnits, purpose, assetCode, assetIssuer } = params;
    const howTo = `On Testnet, swap test XLM for ${assetCode} on the Stellar DEX or use Circle's faucet (https://faucet.circle.com). Nothing was deposited.`;
    super(
      balanceUnits === null
        ? `Wallet ${address} has no ${assetCode} trustline. ${purpose} needs ${formatUsdc(neededUnits)}. Add a trustline to ${assetCode} (issuer ${assetIssuer}) and get at least ${formatUsdc(neededUnits)}. ${howTo}`
        : `Wallet ${address} holds ${formatUsdc(balanceUnits)}, but ${purpose.charAt(0).toLowerCase()}${purpose.slice(1)} needs ${formatUsdc(neededUnits)}. Get at least ${formatUsdc(neededUnits - balanceUnits)} more. ${howTo}`,
    );
    this.name = "PaymentBalanceError";
    this.code = balanceUnits === null ? "trustline_missing" : "insufficient_balance";
    this.address = address;
    this.neededUnits = neededUnits;
    this.balanceUnits = balanceUnits;
  }
}

export interface PaymentSetupResult {
  balanceUnits: bigint;
  boughtUnits: bigint;
  addedTrustline: boolean;
  txHash: string | null;
}

// ---------------------------------------------------------------------------
// Friendbot & Ephemeral Testnet Wallet Helpers
// ---------------------------------------------------------------------------

/** Fund a Stellar Testnet public key with 10,000 test XLM (for fees and the USDC swap) via Friendbot. */
export async function fundWithFriendbot(
  publicKey: string,
  friendbotUrl: string = TESTNET_DEFAULTS.friendbotUrl,
): Promise<{ alreadyFunded: boolean }> {
  const url = `${friendbotUrl.replace(/\/+$/, "")}/?addr=${encodeURIComponent(publicKey)}`;
  const resp = await fetch(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (resp.ok) {
    return { alreadyFunded: false };
  }
  const body = await resp.text();
  if (resp.status === 400 && body.toLowerCase().includes("createaccountalreadyexist")) {
    return { alreadyFunded: true };
  }
  throw new Error(`Friendbot funding failed (HTTP ${resp.status}): ${body.slice(0, 300)}`);
}

/**
 * Load a Stellar Keypair from a `S...` secret key, or generate a brand-new ephemeral
 * Testnet keypair and auto-fund it via Friendbot.
 */
export async function resolveOrCreateWallet(
  secretKey?: string,
  friendbotUrl: string = TESTNET_DEFAULTS.friendbotUrl,
): Promise<{ keypair: Keypair; ephemeral: boolean; funded: boolean }> {
  if (secretKey && secretKey.trim().length > 0) {
    const trimmed = secretKey.trim();
    if (!StrKey.isValidEd25519SecretSeed(trimmed)) {
      throw new Error("Invalid Stellar secret key: expected a valid 56-char S... Ed25519 seed.");
    }
    return {
      keypair: Keypair.fromSecret(trimmed),
      ephemeral: false,
      funded: false,
    };
  }
  const keypair = Keypair.random();
  await fundWithFriendbot(keypair.publicKey(), friendbotUrl);
  return {
    keypair,
    ephemeral: true,
    funded: true,
  };
}

// ---------------------------------------------------------------------------
// Soroban Protocol 30 ("Bell") Client
// ---------------------------------------------------------------------------

interface ExecuteCallParams<T> {
  contractLabel: ContractLabel;
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  signer: Keypair;
  additionalSigners?: Keypair[];
  onSubmitted?: SubmittedCallback;
  /** Told why, each time the call is about to be sent again. */
  onResend?: (message: string) => void;
  parser: (nativeVal: unknown) => T;
}

/** The SDK sets no limit of its own, so a server that stalls would hold a call for good. */
const RPC_TIMEOUT_MS = 15_000;

export class StellarMppClient {
  readonly config: StellarNetworkConfig;
  readonly server: rpc.Server;

  constructor(overrides: Partial<StellarNetworkConfig> = {}) {
    this.config = createNetworkConfig(overrides);
    this.server = new rpc.Server(this.config.rpcUrl, { timeout: RPC_TIMEOUT_MS });
  }

  protected async simulateCall<T>(params: {
    contractLabel: ContractLabel;
    contractId: string;
    method: string;
    args: xdr.ScVal[];
    sourceAddress?: string;
    parser: (nativeVal: unknown) => T;
  }): Promise<T> {
    const contract = new Contract(params.contractId);
    const simSource = new Account(
      params.sourceAddress || TESTNET_DEFAULTS.defaultProviderAddress,
      "0",
    );
    const tx = new TransactionBuilder(simSource, {
      fee: MAX_FEE_PER_OPERATION,
      networkPassphrase: this.config.networkPassphrase,
    })
      .addOperation(contract.call(params.method, ...params.args))
      .setTimeout(30)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw decodeContractError(sim.error, params.contractLabel);
    }
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result?.retval) {
      throw new SorobanCallError({
        message: `${params.contractLabel}::${params.method} simulation returned no value.`,
        contractLabel: params.contractLabel,
      });
    }
    const nativeVal = scValToNative(sim.result.retval);
    return params.parser(nativeVal);
  }

  /** Wait before resend number `resend`. */
  protected async waitBeforeResend(resend: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, resendDelayMs(resend)));
  }

  /**
   * Simulate, sign and send one contract call. It is sent again only after the ledger confirmed
   * that it failed because another transaction took its number (`failedOutsideFootprint`). Any
   * unknown outcome is thrown as is: that transaction may still land and lock a deposit.
   */
  protected async executeCall<T>(params: ExecuteCallParams<T>): Promise<TxResult<T>> {
    const opening = OPEN_METHODS.has(params.method);
    let failedTx: SubmittedTxInfo | undefined;
    for (let send = 1; ; send++) {
      let handedOver = false;
      try {
        return await this.sendCallOnce(
          {
            ...params,
            onSubmitted: (txHash, meta) => {
              // Only the call before the broadcast replaces the failed transaction. A later one
              // corrects the hash of a transaction that is already out.
              const replaces = handedOver ? undefined : failedTx?.txHash;
              handedOver = true;
              params.onSubmitted?.(txHash, meta, replaces);
            },
          },
          failedTx,
        );
      } catch (err) {
        if (!(err instanceof FootprintConflictError)) {
          if (!failedTx || handedOver || err instanceof SorobanCallError) throw err;
          // The last transaction failed on the ledger and the next was never sent.
          throw new SorobanCallError({
            message: `${params.contractLabel}::${params.method} could not be sent again (${err instanceof Error ? err.message : String(err)}). ${opening ? "Nothing was deposited." : "Nothing changed on the ledger."}`,
            contractLabel: params.contractLabel,
            txHash: failedTx.txHash,
            outcome: "failed",
          });
        }
        failedTx = err.failedTx;
        if (send === MAX_SENDS) {
          throw new SorobanCallError({
            message: opening
              ? "Many people are opening at once, and others got in first each time. Nothing was deposited. Try again in a minute."
              : `Many transactions are arriving at once, and others got in first each time. ${params.contractLabel}::${params.method} changed nothing on the ledger. Try again in a minute.`,
            contractLabel: params.contractLabel,
            txHash: failedTx.txHash,
            outcome: "failed",
          });
        }
        params.onResend?.(
          `${opening ? "Another buyer opened at the same moment, so nothing was deposited." : "Another transaction got in first, so nothing changed on the ledger."} Trying again (${send + 1} of ${MAX_SENDS})...`,
        );
        await this.waitBeforeResend(send);
      }
    }
  }

  private async sendCallOnce<T>(
    params: ExecuteCallParams<T>,
    failedTx?: SubmittedTxInfo,
  ): Promise<TxResult<T>> {
    const contract = new Contract(params.contractId);
    const sourceAddress = params.signer.publicKey();

    let sourceAccount: Account;
    try {
      sourceAccount = await this.server.getAccount(sourceAddress);
    } catch (err) {
      throw new SorobanCallError({
        message: `Account ${sourceAddress} not found on Stellar Testnet (${err instanceof Error ? err.message : String(err)}). Fund it via Friendbot first.`,
        contractLabel: params.contractLabel,
      });
    }
    // The failed transaction used up its sequence number, even if this RPC node has not seen it yet.
    if (failedTx?.sequence && BigInt(sourceAccount.sequenceNumber()) < BigInt(failedTx.sequence)) {
      sourceAccount = new Account(sourceAddress, failedTx.sequence);
    }

    const op = contract.call(params.method, ...params.args);
    const rawTx = new TransactionBuilder(sourceAccount, {
      fee: MAX_FEE_PER_OPERATION,
      networkPassphrase: this.config.networkPassphrase,
    })
      .addOperation(op)
      .setTimeout(60)
      .build();

    let sim = await this.server.simulateTransaction(rawTx);
    if (rpc.Api.isSimulationError(sim)) {
      throw decodeContractError(sim.error, params.contractLabel);
    }
    if (!rpc.Api.isSimulationSuccess(sim)) {
      throw new SorobanCallError({
        message: `${params.contractLabel}::${params.method} simulation did not succeed (may require ledger restoration).`,
        contractLabel: params.contractLabel,
      });
    }

    // Handle multi-party Soroban auth entries (e.g. `cooperative_close` requiring both client & provider)
    const extraSigners = new Map<string, Keypair>();
    for (const kp of params.additionalSigners ?? []) {
      extraSigners.set(kp.publicKey(), kp);
    }

    const simAuth = sim.result?.auth ?? [];
    let txToAssemble = rawTx;

    if (simAuth.length > 0 && extraSigners.size > 0) {
      const validUntilLedger = sim.latestLedger + 100;
      let signedAnyExtra = false;
      const signedAuth: xdr.SorobanAuthorizationEntry[] = [];

      for (const entry of simAuth) {
        const creds = entry.credentials;
        let scAddr: xdr.ScAddress | null = null;
        if (creds.type === "sorobanCredentialsAddress") {
          scAddr = creds.address.address;
        } else if (creds.type === "sorobanCredentialsAddressV2") {
          scAddr = creds.addressV2.address;
        }
        if (scAddr) {
          const addrStr = Address.fromScAddress(scAddr).toString();
          const matchingKp = extraSigners.get(addrStr);
          if (matchingKp) {
            const signed = await authorizeEntry(
              entry,
              matchingKp,
              validUntilLedger,
              this.config.networkPassphrase,
            );
            signedAuth.push(signed);
            signedAnyExtra = true;
            continue;
          }
        }
        signedAuth.push(entry);
      }

      if (signedAnyExtra) {
        const invokeOp = rawTx.operations[0];
        if (invokeOp.type !== "invokeHostFunction") {
          throw new Error("Expected invokeHostFunction operation for multi-party auth");
        }
        // Rebuild with fresh Account sequence (same sequence as rawTx) and signed auth entries,
        // then re-simulate so resource fee includes signature bytes.
        const freshAccount = await this.server.getAccount(sourceAddress);
        txToAssemble = new TransactionBuilder(freshAccount, {
          fee: MAX_FEE_PER_OPERATION,
          networkPassphrase: this.config.networkPassphrase,
        })
          .addOperation(
            Operation.invokeHostFunction({
              source: invokeOp.source,
              func: invokeOp.func,
              auth: signedAuth,
            }),
          )
          .setTimeout(60)
          .build();

        const sim2 = await this.server.simulateTransaction(txToAssemble);
        if (rpc.Api.isSimulationError(sim2)) {
          throw decodeContractError(sim2.error, params.contractLabel);
        }
        if (!rpc.Api.isSimulationSuccess(sim2)) {
          throw new SorobanCallError({
            message: `${params.contractLabel}::${params.method} re-simulation did not succeed (may require ledger restoration).`,
            contractLabel: params.contractLabel,
          });
        }
        sim = sim2;
      }
    }

    const preparedTx = rpc.assembleTransaction(txToAssemble, sim).build();
    preparedTx.sign(params.signer);
    const signedTxHash = Buffer.from(preparedTx.hash()).toString("hex");
    const rawMaxTime = preparedTx.timeBounds?.maxTime;
    const parsedMaxTime = rawMaxTime !== undefined ? Number(rawMaxTime) : NaN;
    const rawPreLedger = Number((sim as unknown as { latestLedger?: unknown })?.latestLedger);
    const submittedTx: SubmittedTxInfo = {
      txHash: signedTxHash,
      txXdr: preparedTx.toXDR(),
      maxTimeUnix: Number.isFinite(parsedMaxTime) && parsedMaxTime > 0 ? parsedMaxTime : null,
      preBroadcastLedger:
        Number.isInteger(rawPreLedger) && rawPreLedger > 0 ? rawPreLedger : null,
      submittedAtUnix: Math.floor(Date.now() / 1000),
      sourceAddress: preparedTx.source,
      sequence: String(preparedTx.sequence),
    };

    // Persist signed envelope hash, XDR, and validity bounds BEFORE network broadcast so a
    // dropped sendTransaction response can be recovered or safely cleared only after expiry.
    params.onSubmitted?.(signedTxHash, submittedTx);

    let sendRes: rpc.Api.SendTransactionResponse;
    try {
      sendRes = await this.server.sendTransaction(preparedTx);
    } catch (sendErr) {
      if (sendErr instanceof SorobanCallError) {
        throw sendErr;
      }
      throw new SorobanCallError({
        message: `Transaction ${signedTxHash} broadcast outcome is unknown: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`,
        contractLabel: params.contractLabel,
        txHash: signedTxHash,
        outcome: "unknown",
        submittedTx,
      });
    }

    if (sendRes.status === "ERROR" || sendRes.status === "TRY_AGAIN_LATER") {
      let detail =
        sendRes.status === "TRY_AGAIN_LATER"
          ? "Transaction was not accepted by Soroban RPC (TRY_AGAIN_LATER)."
          : "Transaction rejected by Soroban RPC.";
      if (sendRes.status === "ERROR" && sendRes.errorResult) {
        try {
          detail = `Transaction rejected: ${sendRes.errorResult.result.type}`;
        } catch {
          detail = "Transaction rejected by Soroban RPC (ERROR status).";
        }
      }
      throw decodeContractError(
        detail,
        params.contractLabel,
        sendRes.hash || signedTxHash,
        "rejected",
      );
    }

    const txHash = sendRes.hash || signedTxHash;
    const effectiveSubmittedTx: SubmittedTxInfo =
      txHash !== signedTxHash ? { ...submittedTx, txHash } : submittedTx;
    if (txHash !== signedTxHash) {
      params.onSubmitted?.(txHash, effectiveSubmittedTx);
    }

    let finalRes: rpc.Api.GetTransactionResponse;
    try {
      finalRes = await this.server.getTransaction(txHash);
      for (
        let attempt = 0;
        attempt < 45 && finalRes.status === rpc.Api.GetTransactionStatus.NOT_FOUND;
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        finalRes = await this.server.getTransaction(txHash);
      }
    } catch (pollErr) {
      if (pollErr instanceof SorobanCallError) {
        throw pollErr;
      }
      throw new SorobanCallError({
        message: `Transaction ${txHash} submitted, but confirmation lookup failed: ${pollErr instanceof Error ? pollErr.message : String(pollErr)}`,
        contractLabel: params.contractLabel,
        txHash,
        outcome: "unknown",
        submittedTx: effectiveSubmittedTx,
      });
    }

    if (finalRes.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
      throw new SorobanCallError({
        message: `Transaction ${txHash} timed out waiting for ledger confirmation.`,
        contractLabel: params.contractLabel,
        txHash,
        outcome: "unknown",
        submittedTx: effectiveSubmittedTx,
      });
    }

    if (finalRes.status === rpc.Api.GetTransactionStatus.FAILED) {
      if (failedOutsideFootprint(finalRes)) {
        throw new FootprintConflictError(params.contractLabel, effectiveSubmittedTx);
      }
      let failDetail = "On-chain transaction execution failed.";
      try {
        failDetail = finalRes.resultXdr.result.type;
      } catch {
        // keep fallback
      }
      throw decodeContractError(failDetail, params.contractLabel, txHash, "failed");
    }

    const retval = finalRes.returnValue;
    const parsed = retval ? params.parser(scValToNative(retval)) : params.parser(undefined);
    return {
      value: parsed,
      txHash,
      ledger: finalRes.ledger ?? null,
    };
  }

  async lookupTransaction<T>(
    txHash: string,
    parser: (nativeVal: unknown) => T,
  ): Promise<TxLookupResult<T>> {
    const res = await this.server.getTransaction(txHash);
    if (res.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
      const raw = res as unknown as Record<string, unknown>;
      const parseNum = (v: unknown): number | null => {
        if (typeof v === "number" && Number.isFinite(v)) return v;
        if (typeof v === "string" && v.trim() !== "") {
          const n = Number(v);
          if (Number.isFinite(n)) return n;
        }
        return null;
      };
      return {
        status: "NOT_FOUND",
        txHash,
        latestLedger: parseNum(raw.latestLedger),
        latestLedgerCloseTime: parseNum(raw.latestLedgerCloseTime),
        oldestLedger: parseNum(raw.oldestLedger),
        oldestLedgerCloseTime: parseNum(raw.oldestLedgerCloseTime),
      };
    }
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
      let detail = "On-chain transaction execution failed.";
      try {
        detail = res.resultXdr.result.type;
      } catch {
        // keep fallback
      }
      return { status: "FAILED", txHash, detail };
    }
    const retval = res.returnValue;
    const value = retval ? parser(scValToNative(retval)) : parser(undefined);
    return { status: "SUCCESS", value, txHash, ledger: res.ledger ?? null };
  }

  /** Latest closed ledger sequence known to the RPC node. */
  async getLatestLedgerSequence(): Promise<number> {
    return (await this.server.getLatestLedger()).sequence;
  }

  /**
   * Whether a `NOT_FOUND` transaction can never take effect.
   *
   * RPC nodes prune history, so `isProvenExpiredNonInclusion` alone can stay false forever.
   * Once `maxTime` has passed, the source account settles it: applying the transaction would
   * have advanced the account to `meta.sequence`, so a lower sequence proves it never ran.
   */
  async isExpiredWithoutInclusion(
    lookup: Parameters<typeof isProvenExpiredNonInclusion>[0],
    meta: SubmittedTxInfo | null | undefined,
  ): Promise<boolean> {
    if (isProvenExpiredNonInclusion(lookup, meta)) return true;
    if (
      lookup.status !== "NOT_FOUND" ||
      !meta?.sourceAddress ||
      !meta.sequence ||
      meta.maxTimeUnix === null ||
      typeof lookup.latestLedgerCloseTime !== "number" ||
      lookup.latestLedgerCloseTime <= meta.maxTimeUnix
    ) {
      return false;
    }
    try {
      const account = await this.server.getAccount(meta.sourceAddress);
      return BigInt(account.sequenceNumber()) < BigInt(meta.sequence);
    } catch {
      return false;
    }
  }

  async lookupOpenChannelTx(txHash: string): Promise<TxLookupResult<bigint>> {
    return this.lookupTransaction(txHash, (v) => toBigInt(v));
  }

  async lookupTopUpTx(txHash: string): Promise<TxLookupResult<undefined>> {
    return this.lookupTransaction(txHash, () => undefined);
  }

  async lookupSubmitInferenceTx(txHash: string): Promise<TxLookupResult<bigint>> {
    return this.lookupTransaction(txHash, (v) => toBigInt(v));
  }

  // -------------------------------------------------------------------------
  // Payment token (Testnet USDC by default)
  // -------------------------------------------------------------------------

  async getTokenBalance(
    address: string,
    tokenContractId: string = this.config.tokenContractId,
  ): Promise<bigint> {
    return this.simulateCall({
      contractLabel: "token",
      contractId: tokenContractId,
      method: "balance",
      args: [addressScVal(address)],
      sourceAddress: address,
      parser: (v) => toBigInt(v),
    });
  }

  /** The payment token balance, or null when the account has no trustline (`Error(Contract, #13)`). */
  async getPaymentBalance(address: string): Promise<bigint | null> {
    try {
      return await this.getTokenBalance(address);
    } catch (err) {
      if (
        err instanceof SorobanCallError &&
        err.contractLabel === "token" &&
        err.code === TRUSTLINE_MISSING_CODE
      ) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Give a wallet the CLI owns at least `minimumUnits` of the payment token. When it has less (or
   * no trustline), one classic transaction adds the trustline if needed and swaps Friendbot XLM for
   * enough to reach `targetUnits`. Re-running is safe: a wallet that already holds enough sends
   * nothing.
   */
  async ensurePaymentBalance(params: {
    signer: Keypair;
    minimumUnits: bigint;
    targetUnits: bigint;
    maxXlmPerUsdc?: number;
  }): Promise<PaymentSetupResult> {
    const address = params.signer.publicKey();
    const asset = paymentAsset(this.config);
    const before = await this.getPaymentBalance(address);
    if (before !== null && before >= params.minimumUnits) {
      return { balanceUnits: before, boughtUnits: 0n, addedTrustline: false, txHash: null };
    }
    const target = params.targetUnits > params.minimumUnits ? params.targetUnits : params.minimumUnits;
    const buyUnits = target - (before ?? 0n);
    const source = await this.server.getAccount(address);
    const tx = buildPaymentSetupTx({
      source,
      networkPassphrase: this.config.networkPassphrase,
      asset,
      addTrustline: before === null,
      buyUnits,
      maxXlmPerUnit: params.maxXlmPerUsdc ?? TESTNET_DEFAULTS.maxXlmPerUsdc,
    });
    tx.sign(params.signer);
    const txHash = await this.submitClassicTransaction(tx, `${asset.getCode()} wallet setup`);
    const after = await this.getPaymentBalance(address);
    if (after === null || after < params.minimumUnits) {
      throw new Error(
        `Wallet setup transaction ${txHash} succeeded, but ${address} now holds ${after === null ? "no trustline" : formatUsdc(after)}, less than ${formatUsdc(params.minimumUnits)}.`,
      );
    }
    return { balanceUnits: after, boughtUnits: buyUnits, addedTrustline: before === null, txHash };
  }

  /**
   * Make sure `signer` can pay `neededUnits` before anything is locked. Wallets the CLI created
   * (`autoFund`) are set up and topped up with test XLM; any other wallet is only checked, and a
   * shortfall throws `PaymentBalanceError` saying how much is needed and how to get it.
   */
  async ensureSpendable(
    signer: Keypair,
    neededUnits: bigint,
    opts: { autoFund: boolean; purpose: string; log?: (line: string) => void },
  ): Promise<void> {
    const address = signer.publicKey();
    if (opts.autoFund) {
      const walletTarget = BigInt(TESTNET_DEFAULTS.walletUsdcTarget) * UNITS_PER_USDC;
      const setup = await this.ensurePaymentBalance({
        signer,
        minimumUnits: neededUnits,
        targetUnits: neededUnits > walletTarget ? neededUnits : walletTarget,
      });
      if (setup.txHash) {
        opts.log?.(
          `Bought ${formatUsdc(setup.boughtUnits)} with test XLM for ${address}${setup.addedTrustline ? " (and added the USDC trustline)" : ""}; balance ${formatUsdc(setup.balanceUnits)} (tx ${setup.txHash}).`,
        );
      }
      return;
    }
    const balance = await this.getPaymentBalance(address);
    if (balance === null || balance < neededUnits) {
      throw new PaymentBalanceError({
        address,
        neededUnits,
        balanceUnits: balance,
        purpose: opts.purpose,
        assetCode: this.config.assetCode,
        assetIssuer: this.config.assetIssuer,
      });
    }
  }

  /**
   * The judge's stake token and challenger bond, or null when they cannot be read (an older judge
   * without `get_config`, or RPC trouble). Best effort: the judge still enforces both on-chain.
   */
  async getJudgeConfig(): Promise<{ stakeToken: string; challengerBond: bigint } | null> {
    try {
      return await this.simulateCall({
        contractLabel: "opml-judge",
        contractId: this.config.opmlJudgeV2Id,
        method: "get_config",
        args: [],
        parser: (v) => {
          const o = (v ?? {}) as Record<string, unknown>;
          return {
            stakeToken: typeof o.stake_token === "string" ? o.stake_token : "",
            challengerBond: toBigInt(o.challenger_bond ?? 0),
          };
        },
      });
    } catch {
      return null;
    }
  }

  /**
   * Before staking (`stakeUnits`) or posting the challenger bond (`stakeUnits` null) on the judge:
   * refuse a judge that stakes another token, and make sure `signer` holds the amount. Wallets the
   * CLI created buy what is missing; any other wallet gets a `PaymentBalanceError`.
   */
  async prepareJudgeDeposit(
    signer: Keypair,
    stakeUnits: bigint | null,
    opts: { autoFund: boolean; log?: (line: string) => void },
  ): Promise<void> {
    const judge = await this.getJudgeConfig();
    if (judge?.stakeToken && judge.stakeToken !== this.config.tokenContractId) {
      throw new PaymentTokenError(
        "token_mismatch",
        `opml-judge ${this.config.opmlJudgeV2Id} takes stakes and bonds in token ${judge.stakeToken}, but this client pays in ${this.config.tokenContractId} (${this.config.assetCode}). Nothing was staked.`,
        judge.stakeToken,
        this.config.tokenContractId,
      );
    }
    const units = stakeUnits ?? judge?.challengerBond ?? 0n;
    if (units <= 0n) return;
    await this.ensureSpendable(signer, units, {
      autoFund: opts.autoFund,
      purpose: stakeUnits === null ? "The challenger bond" : "The stake",
      log: opts.log,
    });
  }

  /** Send a signed classic transaction through Soroban RPC and wait for it. Returns its hash. */
  protected async submitClassicTransaction(tx: Transaction, label: string): Promise<string> {
    const txHash = Buffer.from(tx.hash()).toString("hex");
    const sent = await this.server.sendTransaction(tx);
    if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
      const detail =
        sent.status === "ERROR" && sent.errorResult
          ? describeTransactionResult(sent.errorResult)
          : sent.status;
      throw new Error(`${label} transaction ${txHash} was rejected: ${detail}.`);
    }
    let res = await this.server.getTransaction(txHash);
    for (
      let attempt = 0;
      attempt < 45 && res.status === rpc.Api.GetTransactionStatus.NOT_FOUND;
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      res = await this.server.getTransaction(txHash);
    }
    if (res.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
      throw new Error(`${label} transaction ${txHash} was not confirmed in time. Run the command again; it only buys what is still missing.`);
    }
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`${label} transaction ${txHash} failed: ${describeTransactionResult(res.resultXdr)}.`);
    }
    return txHash;
  }

  // -------------------------------------------------------------------------
  // `contracts/mpp-stream-channel` (Protocol 30 MPP Payment Channels)
  // -------------------------------------------------------------------------

  async openChannel(params: {
    clientSigner: Keypair;
    providerAddress: string;
    tokenContractId?: string;
    modelSlot?: number;
    depositStroops: bigint;
    pricePerTokenStroops: bigint;
    challengeWindowLedgers?: number;
    ttlLedgers?: number;
    onSubmitted?: SubmittedCallback;
    onResend?: (message: string) => void;
  }): Promise<{ channelId: bigint; txHash: string; ledger: number | null }> {
    const clientPub = params.clientSigner.publicKey();
    const clientPkHex = bytesToHex(params.clientSigner.rawPublicKey());
    const res = await this.executeCall({
      contractLabel: "mpp-stream-channel",
      contractId: this.config.mppChannelId,
      method: "open_channel",
      args: [
        addressScVal(clientPub),
        bytesHexScVal(clientPkHex, 32, "client_ed25519_pk"),
        addressScVal(params.providerAddress),
        addressScVal(params.tokenContractId ?? this.config.tokenContractId),
        u32ScVal(params.modelSlot ?? TESTNET_DEFAULTS.defaultModelSlot),
        i128ScVal(params.depositStroops),
        i128ScVal(params.pricePerTokenStroops),
        u32ScVal(params.challengeWindowLedgers ?? TESTNET_DEFAULTS.defaultChallengeWindowLedgers),
        u32ScVal(params.ttlLedgers ?? TESTNET_DEFAULTS.defaultTtlLedgers),
      ],
      signer: params.clientSigner,
      onSubmitted: params.onSubmitted,
      onResend: params.onResend,
      parser: (v) => toBigInt(v),
    });
    return { channelId: res.value, txHash: res.txHash, ledger: res.ledger };
  }

  /**
   * Open a Tier B (`ChannelTier::UnverifiedRelay`) channel via `open_relay_channel`.
   * Exact v2 ABI arg order: `(client, client_ed25519_pk, provider, token, deposit, price_per_token, model_slot, challenge_window_ledgers, ttl_ledgers) -> u64`.
   */
  async openRelayChannel(params: {
    clientSigner: Keypair;
    providerAddress: string;
    tokenContractId?: string;
    modelSlot?: number;
    depositStroops: bigint;
    pricePerTokenStroops: bigint;
    challengeWindowLedgers?: number;
    ttlLedgers?: number;
    onSubmitted?: SubmittedCallback;
    onResend?: (message: string) => void;
  }): Promise<{ channelId: bigint; txHash: string; ledger: number | null }> {
    const clientPub = params.clientSigner.publicKey();
    const clientPkHex = bytesToHex(params.clientSigner.rawPublicKey());
    const res = await this.executeCall({
      contractLabel: "mpp-stream-channel",
      contractId: this.config.mppChannelId,
      method: "open_relay_channel",
      args: [
        addressScVal(clientPub),
        bytesHexScVal(clientPkHex, 32, "client_ed25519_pk"),
        addressScVal(params.providerAddress),
        addressScVal(params.tokenContractId ?? this.config.tokenContractId),
        i128ScVal(params.depositStroops),
        i128ScVal(params.pricePerTokenStroops),
        u32ScVal(params.modelSlot ?? TESTNET_DEFAULTS.defaultModelSlot),
        u32ScVal(params.challengeWindowLedgers ?? TESTNET_DEFAULTS.defaultChallengeWindowLedgers),
        u32ScVal(params.ttlLedgers ?? TESTNET_DEFAULTS.defaultTtlLedgers),
      ],
      signer: params.clientSigner,
      onSubmitted: params.onSubmitted,
      onResend: params.onResend,
      parser: (v) => toBigInt(v),
    });
    return { channelId: res.value, txHash: res.txHash, ledger: res.ledger };
  }

  async topUp(params: {
    clientSigner: Keypair;
    channelId: bigint | number;
    extraDepositStroops: bigint;
    onSubmitted?: SubmittedCallback;
  }): Promise<{ channel: StreamChannelRecord | null; txHash: string; ledger: number | null }> {
    const res = await this.executeCall({
      contractLabel: "mpp-stream-channel",
      contractId: this.config.mppChannelId,
      method: "top_up",
      args: [u64ScVal(params.channelId), i128ScVal(params.extraDepositStroops)],
      signer: params.clientSigner,
      onSubmitted: params.onSubmitted,
      parser: () => undefined,
    });
    let channel: StreamChannelRecord | null = null;
    try {
      channel = await this.getChannel(params.channelId, params.clientSigner.publicKey());
    } catch {
      // Non-fatal: on-chain top_up confirmed; caller preserves txHash and advances balance locally.
    }
    return { channel, txHash: res.txHash, ledger: res.ledger };
  }

  async getChannel(
    channelId: bigint | number,
    sourceAddress?: string,
  ): Promise<StreamChannelRecord> {
    return this.simulateCall({
      contractLabel: "mpp-stream-channel",
      contractId: this.config.mppChannelId,
      method: "get_channel",
      args: [u64ScVal(channelId)],
      sourceAddress,
      parser: parseStreamChannel,
    });
  }

  async verifyVoucherReadonly(params: {
    channelId: bigint | number;
    voucherSeq: bigint | number;
    cumulativeTokens: bigint | number;
    cumulativeAmountStroops: bigint | number;
    traceRootHex: string;
    responseHashHex: string;
    clientSigHex: string;
    sourceAddress?: string;
  }): Promise<boolean> {
    return this.simulateCall({
      contractLabel: "mpp-stream-channel",
      contractId: this.config.mppChannelId,
      method: "verify_voucher_readonly",
      args: [
        u64ScVal(params.channelId),
        u64ScVal(params.voucherSeq),
        u64ScVal(params.cumulativeTokens),
        i128ScVal(params.cumulativeAmountStroops),
        bytesHexScVal(params.traceRootHex, 32, "trace_root"),
        bytesHexScVal(params.responseHashHex, 32, "response_hash"),
        bytesHexScVal(params.clientSigHex, 64, "client_sig"),
      ],
      sourceAddress: params.sourceAddress,
      parser: (v) => Boolean(v),
    });
  }

  async cooperativeClose(params: {
    channelId: bigint | number;
    voucherSeq: bigint | number;
    cumulativeTokens: bigint | number;
    cumulativeAmountStroops: bigint | number;
    traceRootHex: string;
    responseHashHex: string;
    clientSigHex: string;
    clientSigner: Keypair;
    providerSigner: Keypair;
  }): Promise<TxResult<StreamChannelRecord>> {
    const extra =
      params.providerSigner.publicKey() === params.clientSigner.publicKey()
        ? []
        : [params.providerSigner];
    return this.executeCall({
      contractLabel: "mpp-stream-channel",
      contractId: this.config.mppChannelId,
      method: "cooperative_close",
      args: [
        u64ScVal(params.channelId),
        u64ScVal(params.voucherSeq),
        u64ScVal(params.cumulativeTokens),
        i128ScVal(params.cumulativeAmountStroops),
        bytesHexScVal(params.traceRootHex, 32, "trace_root"),
        bytesHexScVal(params.responseHashHex, 32, "response_hash"),
        bytesHexScVal(params.clientSigHex, 64, "client_sig"),
      ],
      signer: params.clientSigner,
      additionalSigners: extra,
      parser: parseStreamChannel,
    });
  }

  async initiateClose(params: {
    channelId: bigint | number;
    voucherSeq: bigint | number;
    cumulativeTokens: bigint | number;
    cumulativeAmountStroops: bigint | number;
    traceRootHex: string;
    responseHashHex: string;
    clientSigHex: string;
    opmlJobId: bigint | number;
    providerSigner: Keypair;
  }): Promise<TxResult<StreamChannelRecord>> {
    return this.executeCall({
      contractLabel: "mpp-stream-channel",
      contractId: this.config.mppChannelId,
      method: "initiate_close",
      args: [
        u64ScVal(params.channelId),
        u64ScVal(params.voucherSeq),
        u64ScVal(params.cumulativeTokens),
        i128ScVal(params.cumulativeAmountStroops),
        bytesHexScVal(params.traceRootHex, 32, "trace_root"),
        bytesHexScVal(params.responseHashHex, 32, "response_hash"),
        bytesHexScVal(params.clientSigHex, 64, "client_sig"),
        u64ScVal(params.opmlJobId),
      ],
      signer: params.providerSigner,
      parser: parseStreamChannel,
    });
  }

  /**
   * Unilateral provider close for Tier B (`ChannelTier::UnverifiedRelay`) channels via
   * `initiate_relay_close(channel_id, voucher_seq, cumulative_tokens, cumulative_amount, trace_root, response_hash, client_ed25519_sig)`.
   */
  async initiateRelayClose(params: {
    channelId: bigint | number;
    voucherSeq: bigint | number;
    cumulativeTokens: bigint | number;
    cumulativeAmountStroops: bigint | number;
    traceRootHex: string;
    responseHashHex: string;
    clientSigHex: string;
    providerSigner: Keypair;
  }): Promise<TxResult<StreamChannelRecord>> {
    return this.executeCall({
      contractLabel: "mpp-stream-channel",
      contractId: this.config.mppChannelId,
      method: "initiate_relay_close",
      args: [
        u64ScVal(params.channelId),
        u64ScVal(params.voucherSeq),
        u64ScVal(params.cumulativeTokens),
        i128ScVal(params.cumulativeAmountStroops),
        bytesHexScVal(params.traceRootHex, 32, "trace_root"),
        bytesHexScVal(params.responseHashHex, 32, "response_hash"),
        bytesHexScVal(params.clientSigHex, 64, "client_ed25519_sig"),
      ],
      signer: params.providerSigner,
      parser: parseStreamChannel,
    });
  }

  async settleChannel(
    channelId: bigint | number,
    signer: Keypair,
  ): Promise<TxResult<StreamChannelRecord>> {
    return this.executeCall({
      contractLabel: "mpp-stream-channel",
      contractId: this.config.mppChannelId,
      method: "settle_channel",
      args: [u64ScVal(channelId)],
      signer,
      parser: parseStreamChannel,
    });
  }

  async emergencyRefund(
    channelId: bigint | number,
    signer: Keypair,
  ): Promise<TxResult<StreamChannelRecord>> {
    return this.executeCall({
      contractLabel: "mpp-stream-channel",
      contractId: this.config.mppChannelId,
      method: "emergency_refund",
      args: [u64ScVal(channelId)],
      signer,
      parser: parseStreamChannel,
    });
  }

  // -------------------------------------------------------------------------
  // `contracts/opml-judge` v2 (Protocol 25 Native BN254 Poseidon2 Fraud Judge)
  // -------------------------------------------------------------------------

  async getOpmlModel(
    modelSlot: number = TESTNET_DEFAULTS.defaultModelSlot,
    sourceAddress?: string,
  ): Promise<OpmlModelConfigRecord> {
    return this.simulateCall({
      contractLabel: "opml-judge",
      contractId: this.config.opmlJudgeV2Id,
      method: "get_model",
      args: [u32ScVal(modelSlot)],
      sourceAddress,
      parser: parseModelConfig,
    });
  }

  async getOpmlJob(jobId: bigint | number, sourceAddress?: string): Promise<OpmlJobRecord> {
    return this.simulateCall({
      contractLabel: "opml-judge",
      contractId: this.config.opmlJudgeV2Id,
      method: "get_job",
      args: [u64ScVal(jobId)],
      sourceAddress,
      parser: parseOpmlJob,
    });
  }

  async getOpmlDispute(
    jobId: bigint | number,
    sourceAddress?: string,
  ): Promise<OpmlDisputeStateRecord> {
    return this.simulateCall({
      contractLabel: "opml-judge",
      contractId: this.config.opmlJudgeV2Id,
      method: "get_dispute",
      args: [u64ScVal(jobId)],
      sourceAddress,
      parser: parseDisputeState,
    });
  }

  async getChallengerRewards(challengerAddress: string): Promise<bigint> {
    return this.simulateCall({
      contractLabel: "opml-judge",
      contractId: this.config.opmlJudgeV2Id,
      method: "get_challenger_rewards",
      args: [addressScVal(challengerAddress)],
      sourceAddress: challengerAddress,
      parser: (v) => toBigInt(v),
    });
  }

  async submitInference(params: {
    workerAddress: string;
    modelSlot: number;
    promptHashHex: string;
    responseHashHex: string;
    traceRootHex: string;
    stakeStroops: bigint;
    signer: Keypair;
    onSubmitted?: SubmittedCallback;
  }): Promise<{ jobId: bigint; txHash: string; ledger: number | null }> {
    const res = await this.executeCall({
      contractLabel: "opml-judge",
      contractId: this.config.opmlJudgeV2Id,
      method: "submit_inference",
      args: [
        addressScVal(params.workerAddress),
        u32ScVal(params.modelSlot),
        bytesHexScVal(params.promptHashHex, 32, "prompt_hash"),
        bytesHexScVal(params.responseHashHex, 32, "response_hash"),
        bytesHexScVal(params.traceRootHex, 32, "trace_root"),
        i128ScVal(params.stakeStroops),
      ],
      signer: params.signer,
      onSubmitted: params.onSubmitted,
      parser: (v) => toBigInt(v),
    });
    return { jobId: res.value, txHash: res.txHash, ledger: res.ledger };
  }

  async openDispute(params: {
    challengerAddress: string;
    jobId: bigint | number;
    signer: Keypair;
  }): Promise<TxResult<OpmlDisputeStateRecord>> {
    return this.executeCall({
      contractLabel: "opml-judge",
      contractId: this.config.opmlJudgeV2Id,
      method: "open_dispute",
      args: [addressScVal(params.challengerAddress), u64ScVal(params.jobId)],
      signer: params.signer,
      parser: parseDisputeState,
    });
  }

  async workerCommitMid(params: {
    jobId: bigint | number;
    midLayerHashHex: string;
    midLayerProof?: string[];
    signer: Keypair;
  }): Promise<TxResult<OpmlDisputeStateRecord>> {
    const args: xdr.ScVal[] = [
      u64ScVal(params.jobId),
      bytesHexScVal(params.midLayerHashHex, 32, "mid_layer_hash"),
    ];
    if (params.midLayerProof !== undefined) {
      args.push(vecBytes32HexScVal(params.midLayerProof, "mid_layer_proof"));
    }
    return this.executeCall({
      contractLabel: "opml-judge",
      contractId: this.config.opmlJudgeV2Id,
      method: "worker_commit_mid",
      args,
      signer: params.signer,
      parser: parseDisputeState,
    });
  }

  /** Permissionlessly claim a bisection turn-deadline timeout on v2 `opml-judge`. */
  async claimTimeout(params: {
    jobId: bigint | number;
    signer: Keypair;
  }): Promise<TxResult<OpmlJobRecord>> {
    return this.executeCall({
      contractLabel: "opml-judge",
      contractId: this.config.opmlJudgeV2Id,
      method: "claim_timeout",
      args: [u64ScVal(params.jobId)],
      signer: params.signer,
      parser: parseOpmlJob,
    });
  }

  async challengerSelectHalf(params: {
    jobId: bigint | number;
    agreesWithMid: boolean;
    signer: Keypair;
  }): Promise<TxResult<OpmlDisputeStateRecord>> {
    return this.executeCall({
      contractLabel: "opml-judge",
      contractId: this.config.opmlJudgeV2Id,
      method: "challenger_select_half",
      args: [u64ScVal(params.jobId), boolScVal(params.agreesWithMid)],
      signer: params.signer,
      parser: parseDisputeState,
    });
  }

  async resolveSingleRowFraud(params: {
    jobId: bigint | number;
    proof: OpmlFraudProofPayload;
    signer: Keypair;
  }): Promise<TxResult<OpmlFraudVerdictRecord>> {
    const p = params.proof;
    return this.executeCall({
      contractLabel: "opml-judge",
      contractId: this.config.opmlJudgeV2Id,
      method: "resolve_single_row_fraud",
      args: [
        u64ScVal(params.jobId),
        u32ScVal(p.layer_idx),
        u32ScVal(p.row_idx),
        i32ScVal(p.input_max_abs_q10),
        bytesHexScVal(p.input_qx_hex, undefined, "input_qx"),
        bytesHexScVal(p.weight_row_hex, undefined, "weight_row"),
        i32ScVal(p.eff_scale),
        i32ScVal(p.claimed_y_q10),
        vecBytes32HexScVal(p.weight_proof, "weight_proof"),
        vecBytes32HexScVal(p.trace_layer_proof, "trace_layer_proof"),
        vecBytes32HexScVal(p.output_row_proof, "output_row_proof"),
        bytesHexScVal(p.output_rows_root, 32, "output_rows_root"),
      ],
      signer: params.signer,
      parser: parseFraudVerdict,
    });
  }
}

// ---------------------------------------------------------------------------
// `contracts/mpp-vault` (Unified Multi-Host Payment Vault)
// ---------------------------------------------------------------------------

const VAULT_STATUS_NAMES = ["Active", "Exiting", "Closed"] as const;
const LEASE_CLAIM_STATUS_NAMES = ["ClosingPending", "SettledHonest", "VoidedFraudRefund"] as const;

export type VaultStatusName = (typeof VAULT_STATUS_NAMES)[number];
export type LeaseClaimStatusName = (typeof LEASE_CLAIM_STATUS_NAMES)[number];

export interface VaultAccountRecord {
  vaultId: bigint;
  client: string;
  clientEd25519PkHex: string;
  token: string;
  status: VaultStatusName;
  /** Funds not held by a pending claim. Off-chain leases may still have a call on part of it. */
  availableBalance: bigint;
  totalDeposited: bigint;
  totalPending: bigint;
  totalSettled: bigint;
  totalWithdrawn: bigint;
  pendingClaimCount: number;
  withdrawNonce: bigint;
  challengeWindowLedgers: number;
  /** First ledger at which `finalize_exit` can pay out; 0 until an exit is requested. */
  exitUnlockLedger: number;
  openedAtMs: bigint;
}

export interface LeaseClaimRecord {
  vaultId: bigint;
  provider: string;
  leaseId: bigint;
  tier: ChannelTierName;
  modelSlot: number;
  capStroops: bigint;
  leaseExpiryLedger: number;
  claimedAmount: bigint;
  voucherSeq: bigint;
  opmlJobId: bigint;
  closeInitiatedLedger: number;
  status: LeaseClaimStatusName;
}

export interface VaultConfigRecord {
  admin: string;
  opmlJudge: string;
  leaseSignerPkHex: string;
  prevLeaseSignerPkHex: string;
  /** Last ledger at which the previous Router key still signs valid tickets. */
  prevSignerValidUntil: number;
  maxLeaseTtlLedgers: number;
  claimGraceLedgers: number;
  protocolFeeBps: number;
  treasury: string;
}

/** A Router lease ticket and the buyer voucher that spends it, as the claim entrypoints take them. */
export interface LeaseVoucherParams {
  vaultId: bigint;
  provider: string;
  leaseId: bigint;
  modelSlot: number;
  capStroops: bigint;
  leaseExpiryLedger: number;
  routerSignerPkHex: string;
  routerSigHex: string;
  voucherSeq: bigint;
  cumulativeAmountStroops: bigint;
  traceRootHex: string;
  responseHashHex: string;
  clientSigHex: string;
}

/** Unlike the channel parsers, an unknown discriminant throws: guessing "Active" could spend funds. */
function parseVaultEnum<T extends string>(raw: unknown, names: readonly T[], label: string): T {
  const name = typeof raw === "number" || typeof raw === "bigint" ? names[Number(raw)] : undefined;
  if (name === undefined) {
    throw new Error(`mpp-vault returned an unknown ${label}: ${String(raw)}`);
  }
  return name;
}

function parseVaultAccount(raw: unknown): VaultAccountRecord {
  const o = (raw ?? {}) as Record<string, unknown>;
  return {
    vaultId: toBigInt(o.vault_id),
    client: String(o.client ?? ""),
    clientEd25519PkHex: bytesToHex(toUint8Array(o.client_ed25519_pk)),
    token: String(o.token ?? ""),
    status: parseVaultEnum(o.status, VAULT_STATUS_NAMES, "vault status"),
    availableBalance: toBigInt(o.available_balance),
    totalDeposited: toBigInt(o.total_deposited),
    totalPending: toBigInt(o.total_pending),
    totalSettled: toBigInt(o.total_settled),
    totalWithdrawn: toBigInt(o.total_withdrawn),
    pendingClaimCount: toNumber(o.pending_claim_count),
    withdrawNonce: toBigInt(o.withdraw_nonce),
    challengeWindowLedgers: toNumber(o.challenge_window_ledgers),
    exitUnlockLedger: toNumber(o.exit_unlock_ledger),
    openedAtMs: toBigInt(o.opened_at_ms),
  };
}

function parseLeaseClaim(raw: unknown): LeaseClaimRecord {
  const o = (raw ?? {}) as Record<string, unknown>;
  return {
    vaultId: toBigInt(o.vault_id),
    provider: String(o.provider ?? ""),
    leaseId: toBigInt(o.lease_id),
    tier: parseVaultEnum(o.tier, ["OpmlVerified", "UnverifiedRelay"], "lease tier"),
    modelSlot: toNumber(o.model_slot),
    capStroops: toBigInt(o.cap_stroops),
    leaseExpiryLedger: toNumber(o.lease_expiry_ledger),
    claimedAmount: toBigInt(o.claimed_amount),
    voucherSeq: toBigInt(o.voucher_seq),
    opmlJobId: toBigInt(o.opml_job_id),
    closeInitiatedLedger: toNumber(o.close_initiated_ledger),
    status: parseVaultEnum(o.status, LEASE_CLAIM_STATUS_NAMES, "lease claim status"),
  };
}

function parseVaultConfig(raw: unknown): VaultConfigRecord {
  const o = (raw ?? {}) as Record<string, unknown>;
  return {
    admin: String(o.admin ?? ""),
    opmlJudge: String(o.opml_judge ?? ""),
    leaseSignerPkHex: bytesToHex(toUint8Array(o.lease_signer_pk)),
    prevLeaseSignerPkHex: bytesToHex(toUint8Array(o.prev_lease_signer_pk)),
    prevSignerValidUntil: toNumber(o.prev_signer_valid_until),
    maxLeaseTtlLedgers: toNumber(o.max_lease_ttl_ledgers),
    claimGraceLedgers: toNumber(o.claim_grace_ledgers),
    protocolFeeBps: toNumber(o.protocol_fee_bps),
    treasury: String(o.treasury ?? ""),
  };
}

/**
 * Arguments shared by every entrypoint that takes a lease and its voucher. The two `initiate_*`
 * claims fix the tier by name, so only the others pass `tier` (after `lease_id`).
 */
function leaseVoucherArgs(p: LeaseVoucherParams, tier?: ChannelTierName): xdr.ScVal[] {
  return [
    u64ScVal(p.vaultId),
    addressScVal(p.provider),
    u64ScVal(p.leaseId),
    ...(tier !== undefined ? [u32ScVal(tier === "UnverifiedRelay" ? 1 : 0)] : []),
    u32ScVal(p.modelSlot),
    i128ScVal(p.capStroops),
    u32ScVal(p.leaseExpiryLedger),
    bytesHexScVal(p.routerSignerPkHex, 32, "router_signer_pk"),
    bytesHexScVal(p.routerSigHex, 64, "router_sig"),
    u64ScVal(p.voucherSeq),
    i128ScVal(p.cumulativeAmountStroops),
    bytesHexScVal(p.traceRootHex, 32, "trace_root"),
    bytesHexScVal(p.responseHashHex, 32, "response_hash"),
    bytesHexScVal(p.clientSigHex, 64, "client_sig"),
  ];
}


/** `StellarMppClient` plus every `contracts/mpp-vault` entrypoint a buyer or provider calls. */
export class StellarVaultClient extends StellarMppClient {
  constructor(overrides: Partial<StellarNetworkConfig> = {}) {
    super(overrides);
    if (!StrKey.isValidContract(this.config.vaultContractId)) {
      throw new Error(
        this.config.vaultContractId
          ? `Invalid mpp-vault contract ID "${this.config.vaultContractId}": expected a C... address.`
          : "No mpp-vault contract is configured. Pass --vault-contract C... (or set VAULT_CONTRACT_ID) with the contract you trust.",
      );
    }
  }

  private vaultRead<T>(
    method: string,
    args: xdr.ScVal[],
    parser: (nativeVal: unknown) => T,
  ): Promise<T> {
    return this.simulateCall({
      contractLabel: "mpp-vault",
      contractId: this.config.vaultContractId,
      method,
      args,
      parser,
    });
  }

  private vaultWrite<T>(params: {
    method: string;
    args: xdr.ScVal[];
    signer: Keypair;
    additionalSigners?: Keypair[];
    onSubmitted?: SubmittedCallback;
    onResend?: (message: string) => void;
    parser: (nativeVal: unknown) => T;
  }): Promise<TxResult<T>> {
    return this.executeCall({
      contractLabel: "mpp-vault",
      contractId: this.config.vaultContractId,
      ...params,
    });
  }

  async openVault(params: {
    clientSigner: Keypair;
    depositStroops: bigint;
    challengeWindowLedgers: number;
    onSubmitted?: SubmittedCallback;
    onResend?: (message: string) => void;
  }): Promise<TxResult<bigint>> {
    return this.vaultWrite({
      method: "open_vault",
      args: [
        addressScVal(params.clientSigner.publicKey()),
        bytesHexScVal(bytesToHex(params.clientSigner.rawPublicKey()), 32, "client_ed25519_pk"),
        addressScVal(this.config.tokenContractId),
        i128ScVal(params.depositStroops),
        u32ScVal(params.challengeWindowLedgers),
      ],
      signer: params.clientSigner,
      onSubmitted: params.onSubmitted,
      onResend: params.onResend,
      parser: (v) => toBigInt(v),
    });
  }

  async topUpVault(params: {
    clientSigner: Keypair;
    vaultId: bigint;
    extraDepositStroops: bigint;
    onSubmitted?: SubmittedCallback;
    onResend?: (message: string) => void;
  }): Promise<TxResult<VaultAccountRecord>> {
    return this.vaultWrite({
      method: "top_up_vault",
      args: [u64ScVal(params.vaultId), i128ScVal(params.extraDepositStroops)],
      signer: params.clientSigner,
      onSubmitted: params.onSubmitted,
      onResend: params.onResend,
      parser: parseVaultAccount,
    });
  }

  async getVault(vaultId: bigint): Promise<VaultAccountRecord> {
    return this.vaultRead("get_vault", [u64ScVal(vaultId)], parseVaultAccount);
  }

  async getVaultCount(): Promise<bigint> {
    return this.vaultRead("get_vault_count", [], toBigInt);
  }

  async getLeaseClaim(vaultId: bigint, provider: string, leaseId: bigint): Promise<LeaseClaimRecord> {
    return this.vaultRead(
      "get_lease_claim",
      [u64ScVal(vaultId), addressScVal(provider), u64ScVal(leaseId)],
      parseLeaseClaim,
    );
  }

  async getConfig(): Promise<VaultConfigRecord> {
    return this.vaultRead("get_config", [], parseVaultConfig);
  }

  async verifyLeaseVoucherReadonly(
    params: LeaseVoucherParams & { tier: ChannelTierName },
  ): Promise<boolean> {
    return this.vaultRead(
      "verify_lease_voucher_readonly",
      leaseVoucherArgs(params, params.tier),
      (v) => v === true,
    );
  }

  /** Settle now with both signatures. `executeCall` re-simulates after the provider's auth entry. */
  async cooperativeLeaseSettle(
    params: LeaseVoucherParams & {
      tier: ChannelTierName;
      clientSigner: Keypair;
      providerSigner: Keypair;
      onSubmitted?: SubmittedCallback;
    },
  ): Promise<TxResult<LeaseClaimRecord>> {
    return this.vaultWrite({
      method: "cooperative_lease_settle",
      args: leaseVoucherArgs(params, params.tier),
      signer: params.clientSigner,
      additionalSigners: [params.providerSigner],
      onSubmitted: params.onSubmitted,
      parser: parseLeaseClaim,
    });
  }

  /** Tier A provider claim, tied to the `opml-judge` job that backs the reply. */
  async initiateOpmlLeaseClaim(
    params: LeaseVoucherParams & {
      opmlJobId: bigint;
      providerSigner: Keypair;
      onSubmitted?: SubmittedCallback;
    },
  ): Promise<TxResult<LeaseClaimRecord>> {
    return this.vaultWrite({
      method: "initiate_opml_lease_claim",
      args: [...leaseVoucherArgs(params), u64ScVal(params.opmlJobId)],
      signer: params.providerSigner,
      onSubmitted: params.onSubmitted,
      parser: parseLeaseClaim,
    });
  }

  /** Tier B provider claim: no fraud proofs, only the buyer's voucher and the challenge window. */
  async initiateRelayLeaseClaim(
    params: LeaseVoucherParams & { providerSigner: Keypair; onSubmitted?: SubmittedCallback },
  ): Promise<TxResult<LeaseClaimRecord>> {
    return this.vaultWrite({
      method: "initiate_relay_lease_claim",
      args: leaseVoucherArgs(params),
      signer: params.providerSigner,
      onSubmitted: params.onSubmitted,
      parser: parseLeaseClaim,
    });
  }

  /** Pay out a claim whose challenge window has passed. Anyone may submit it. */
  async settleLeaseClaim(params: {
    signer: Keypair;
    vaultId: bigint;
    provider: string;
    leaseId: bigint;
    onSubmitted?: SubmittedCallback;
  }): Promise<TxResult<LeaseClaimRecord>> {
    return this.leaseClaimWrite("settle_lease_claim", params);
  }

  /** Take back the funds behind a claim that nobody could settle. */
  async reclaimStalledClaim(params: {
    signer: Keypair;
    vaultId: bigint;
    provider: string;
    leaseId: bigint;
    onSubmitted?: SubmittedCallback;
  }): Promise<TxResult<LeaseClaimRecord>> {
    return this.leaseClaimWrite("reclaim_stalled_claim", params);
  }

  private leaseClaimWrite(
    method: "settle_lease_claim" | "reclaim_stalled_claim",
    params: {
      signer: Keypair;
      vaultId: bigint;
      provider: string;
      leaseId: bigint;
      onSubmitted?: SubmittedCallback;
    },
  ): Promise<TxResult<LeaseClaimRecord>> {
    return this.vaultWrite({
      method,
      args: [u64ScVal(params.vaultId), addressScVal(params.provider), u64ScVal(params.leaseId)],
      signer: params.signer,
      onSubmitted: params.onSubmitted,
      parser: parseLeaseClaim,
    });
  }

  /** Withdraw at once with a Router ticket. `router_signer_pk` goes immediately before `router_sig`. */
  async withdrawInstant(params: {
    clientSigner: Keypair;
    vaultId: bigint;
    amountStroops: bigint;
    withdrawNonce: bigint;
    maxWithdrawAmountStroops: bigint;
    expiryLedger: number;
    routerSignerPkHex: string;
    routerSigHex: string;
    onSubmitted?: SubmittedCallback;
  }): Promise<TxResult<VaultAccountRecord>> {
    return this.vaultWrite({
      method: "withdraw_instant",
      args: [
        u64ScVal(params.vaultId),
        i128ScVal(params.amountStroops),
        u64ScVal(params.withdrawNonce),
        i128ScVal(params.maxWithdrawAmountStroops),
        u32ScVal(params.expiryLedger),
        bytesHexScVal(params.routerSignerPkHex, 32, "router_signer_pk"),
        bytesHexScVal(params.routerSigHex, 64, "router_sig"),
      ],
      signer: params.clientSigner,
      onSubmitted: params.onSubmitted,
      parser: parseVaultAccount,
    });
  }

  /** Start the exit that needs no Coordinator. It cannot be undone. */
  async requestExit(params: {
    clientSigner: Keypair;
    vaultId: bigint;
    onSubmitted?: SubmittedCallback;
  }): Promise<TxResult<VaultAccountRecord>> {
    return this.vaultWrite({
      method: "request_exit",
      args: [u64ScVal(params.vaultId)],
      signer: params.clientSigner,
      onSubmitted: params.onSubmitted,
      parser: parseVaultAccount,
    });
  }

  /** Pay the remaining balance back to the vault's client. Anyone may submit it. */
  async finalizeExit(params: {
    signer: Keypair;
    vaultId: bigint;
    onSubmitted?: SubmittedCallback;
  }): Promise<TxResult<VaultAccountRecord>> {
    return this.vaultWrite({
      method: "finalize_exit",
      args: [u64ScVal(params.vaultId)],
      signer: params.signer,
      onSubmitted: params.onSubmitted,
      parser: parseVaultAccount,
    });
  }

  async lookupOpenVaultTx(txHash: string): Promise<TxLookupResult<bigint>> {
    return this.lookupTransaction(txHash, (v) => toBigInt(v));
  }
}
