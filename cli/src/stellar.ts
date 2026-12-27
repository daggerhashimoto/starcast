/**
 * Stellar Protocol 30 ("Bell") Soroban RPC client using `@stellar/stellar-sdk` 17.4.0.
 *
 * Supports:
 *   - `contracts/mpp-stream-channel` (`open_channel`, `get_channel`, `verify_voucher_readonly`,
 *     `cooperative_close`, `initiate_close`, `settle_channel`, `emergency_refund`)
 *   - `contracts/opml-judge` v2 (`get_model`, `submit_inference`, `open_dispute`,
 *     `worker_commit_mid`, `challenger_select_half`, `resolve_single_row_fraud`, `get_job`,
 *     `get_challenger_rewards`)
 *   - `contracts/mpp-vault` through `StellarVaultClient` (unified multi-host payment vault)
 *
 * The calls themselves, the payment token and wallets are in `shared/stellar.ts`.
 */

import { type Keypair, ScInt, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { type StellarNetworkConfig, TESTNET_DEFAULTS, createNetworkConfig } from "./config.js";
import { PaymentTokenError } from "./mpp.js";
import {
  type ContractErrorNames,
  SorobanClient,
  type SubmittedCallback,
  type TxLookupResult,
  type TxResult,
  addressScVal,
  toBigInt,
} from "./shared/stellar.js";
import { bytesToHex, hexToBytes } from "./voucher.js";

export * from "./shared/stellar.js";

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

const CONTRACT_ERROR_NAMES: ContractErrorNames = {
  "mpp-stream-channel": CHANNEL_ERROR_NAMES,
  "opml-judge": OPML_JUDGE_ERROR_NAMES,
  "mpp-vault": VAULT_ERROR_NAMES,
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

// ---------------------------------------------------------------------------
// ScVal encoding & decoding helpers
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Soroban Protocol 30 ("Bell") Client
// ---------------------------------------------------------------------------

export class StellarMppClient extends SorobanClient<StellarNetworkConfig> {
  constructor(overrides: Partial<StellarNetworkConfig> = {}) {
    super(createNetworkConfig(overrides), CONTRACT_ERROR_NAMES);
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
      locksDeposit: true,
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
      locksDeposit: true,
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
    locksDeposit?: boolean;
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
      locksDeposit: true,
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
