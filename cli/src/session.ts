/**
 * Reusable multi-turn Stellar Protocol 30 MPP payment channel session manager.
 *
 * Manages a single Soroban payment channel across multiple inference turns:
 *   - Lazy or eager 1-tx `open_channel` on Stellar Testnet
 *   - Fully serialized channel operations (`runTurn`, `topUp`, `disputeTurn`, `close`)
 *   - Strict client-side voucher reconciliation against observed token counts and turn caps
 *   - Graceful client cancellation (`/stop` + drain partial receipt) without desyncing turns
 *   - Client-side Secret/PII Guard before transmission to Open Tier hosts
 *   - On-chain `top_up` with unit-return readback and idempotent gateway sync retry
 *   - Local trace divergence verification before opening any on-chain Poseidon2 dispute
 *   - Explicit separation of local shutdown from confirmed on-chain settlement
 */

import crypto from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import {
  TESTNET_DEFAULTS,
  createNetworkConfig,
  formatStroopsToXlm,
  xlmToStroops,
  type StellarNetworkConfig,
} from "./config.js";
import {
  fetchMppChannelStatus,
  fetchMppDisputeBundle,
  fetchMppInfo,
  postMppVoucher,
  probeMpp402,
  stopMppStream,
  streamMppInference,
  topUpMppChannel,
  type MppChatMessage,
  type MppDisputeBundle,
  type MppProviderInfo,
  type MppReceiptEvent,
  type MppTokenEvent,
  type MppVoucherAckEvent,
} from "./mpp.js";
import {
  claimAdoptablePendingOpen,
  claimExplicitPendingOpen,
  claimLiveChannel,
  clearOwnedPendingOpen,
  deleteChannelCheckpoint,
  loadChannelCheckpoint,
  recordOwnedPendingOpen,
  releaseLiveChannel,
  releaseLiveOpenClaimOnly,
  releaseOwnedPendingOpen,
  saveChannelCheckpoint,
  type PendingOpenMatchKey,
  type PersistedActiveDispute,
  type PersistedChannelCheckpoint,
  type PersistedCompletedTopUp,
  type PersistedInFlightTurn,
  type PersistedPendingTopUp,
  type PersistedRecordedTurnFull,
  type PersistedSignedVoucher,
} from "./pending_open_store.js";
import { formatPrivacyWarning, scanPromptForSecrets, type PrivacyScanResult } from "./privacy.js";
import {
  SorobanCallError,
  StellarMppClient,
  fundWithFriendbot,
  isProvenExpiredNonInclusion,
  resolveOrCreateWallet,
  type OpmlFraudVerdictRecord,
  type OpmlJobRecord,
  type OpmlModelConfigRecord,
  type StreamChannelRecord,
  type SubmittedTxInfo,
} from "./stellar.js";
import {
  ZERO_HASH_32_HEX,
  keypairRawPublicKeyHex,
  signVoucher,
  verifyVoucher,
} from "./voucher.js";

const CANCEL_RECEIPT_DRAIN_TIMEOUT_MS = 15_000;

export class PrivacyGuardError extends Error {
  readonly scan: PrivacyScanResult;
  readonly warningText: string;

  constructor(scan: PrivacyScanResult) {
    const warningText = formatPrivacyWarning(scan);
    super("Prompt blocked by Starcast client-side Secret/PII Guard (Open Tier host).");
    this.name = "PrivacyGuardError";
    this.scan = scan;
    this.warningText = warningText;
  }
}

export class ChannelBudgetError extends Error {
  readonly remainingStroops: bigint;
  readonly pricePerTokenStroops: bigint;

  constructor(remainingStroops: bigint, pricePerTokenStroops: bigint) {
    super(
      `Channel budget exhausted (${formatStroopsToXlm(remainingStroops)} XLM left; need at least ${formatStroopsToXlm(pricePerTokenStroops)} XLM per token). Call top_up to add XLM.`,
    );
    this.name = "ChannelBudgetError";
    this.remainingStroops = remainingStroops;
    this.pricePerTokenStroops = pricePerTokenStroops;
  }
}

export class VoucherIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoucherIntegrityError";
  }
}

export class TopUpSyncError extends Error {
  readonly txHash: string | null;
  readonly confirmedDepositStroops: bigint | null;
  readonly expectedDepositStroops: bigint;
  readonly txConfirmed: boolean;

  constructor(
    message: string,
    txHash: string | null,
    confirmedDepositStroops: bigint | null,
    expectedDepositStroops?: bigint,
  ) {
    super(message);
    this.name = "TopUpSyncError";
    this.txHash = txHash;
    this.confirmedDepositStroops = confirmedDepositStroops;
    this.expectedDepositStroops = expectedDepositStroops ?? confirmedDepositStroops ?? 0n;
    this.txConfirmed = confirmedDepositStroops !== null;
  }
}

export class SessionClosedError extends Error {
  readonly lifecycle: SessionLifecycle;

  constructor(lifecycle: SessionLifecycle, message?: string) {
    super(message ?? `MPP payment channel is ${lifecycle}.`);
    this.name = "SessionClosedError";
    this.lifecycle = lifecycle;
  }
}

function parseNonNegBigInt(val: unknown, label: string): bigint {
  if (typeof val === "bigint") {
    if (val < 0n) {
      throw new VoucherIntegrityError(`Negative ${label} from provider: ${val}`);
    }
    return val;
  }
  if (typeof val === "number" && Number.isSafeInteger(val) && val >= 0) {
    return BigInt(val);
  }
  throw new VoucherIntegrityError(`Invalid ${label} from provider: ${String(val)}`);
}

function isDefinitiveTxFailure(err: unknown): boolean {
  return (
    err instanceof SorobanCallError &&
    (err.outcome === "rejected" || err.outcome === "failed")
  );
}

function extractTxHashFromError(err: unknown): string | null {
  if (err instanceof SorobanCallError) {
    if (err.outcome === "rejected" || err.outcome === "failed") {
      return null;
    }
    return err.txHash;
  }
  if (err && typeof err === "object" && "txHash" in err) {
    const raw = (err as { txHash?: unknown }).txHash;
    if (typeof raw === "string" && raw.trim().length > 0) {
      return raw.trim();
    }
  }
  return null;
}

function fallbackSubmittedTx(txHash: string): SubmittedTxInfo {
  return {
    txHash,
    txXdr: null,
    maxTimeUnix: null,
    preBroadcastLedger: null,
    submittedAtUnix: Math.floor(Date.now() / 1000),
    sourceAddress: null,
    sequence: null,
  };
}

function extractSubmittedTxFromError(err: unknown): SubmittedTxInfo | null {
  if (err instanceof SorobanCallError) {
    if (err.outcome === "rejected" || err.outcome === "failed") {
      return null;
    }
    if (err.submittedTx) {
      return err.submittedTx;
    }
    if (err.txHash) {
      return fallbackSubmittedTx(err.txHash);
    }
    return null;
  }
  const txHash = extractTxHashFromError(err);
  return txHash ? fallbackSubmittedTx(txHash) : null;
}

export type SessionLifecycle = "open" | "disputing" | "closing" | "closed";

export type SettlementState =
  | "open"
  | "not_opened"
  | "offline_mock"
  | "settled_honest"
  | "settled_fraud_refund"
  | "expired_refunded"
  | "closing_pending"
  | "pending_provider_close";

export interface ActiveDisputeState {
  turnIndex: number;
  streamId: string;
  bundle: MppDisputeBundle;
  submitTxHash: string | null;
  submitTx: SubmittedTxInfo | null;
  submitViaRpc: boolean;
  jobId: bigint | null;
  closeInitiated: boolean;
  disputeOpened: boolean;
  bisectionState: { lo: number; hi: number; round: number; awaitChallenger: boolean } | null;
  slashed: boolean;
  slashTxHash?: string;
  verdict?: OpmlFraudVerdictRecord;
}

export interface SettledSummary {
  state: Exclude<SettlementState, "open">;
  settledOnChain: boolean;
  paidStroops: bigint | null;
  refundStroops: bigint | null;
  txHash: string | null;
  channel: StreamChannelRecord | null;
  expiryLedger: number | null;
}

export interface SignedFinalVoucher {
  streamId: string;
  channelId: bigint;
  voucherSeq: bigint;
  cumulativeTokens: bigint;
  cumulativeAmountStroops: bigint;
  traceRootHex: string;
  responseHashHex: string;
  signatureHex: string;
}

export interface RecordedTurn {
  turnIndex: number;
  streamId: string;
  turnTokens: number;
  cumulativeTokens: number;
  cumulativeAmountStroops: bigint;
  traceRoot: string;
  responseHash: string;
  tokPerSec: number;
  elapsedMs: number;
  stopped: boolean;
  finishReason: "stop" | "length";
  tampered: boolean;
  tamperedLayer: number | null;
  tamperedRow: number | null;
  finalVoucher: SignedFinalVoucher;
  disputeBundle?: MppDisputeBundle;
}

export interface SessionInitOptions {
  providerUrl: string;
  budgetXlm: number;
  maxTokensDefault?: number;
  cadence?: number;
  strictVouchers?: boolean;
  simulateFraud?: boolean;
  fraudLayer?: number;
  fraudRow?: number;
  fraudDelta?: number;
  allowSensitive?: boolean;
  noOnchain?: boolean;
  eagerOpen?: boolean;
  resumeOpenTxHash?: string;
  walletSecret?: string;
  providerWalletSecret?: string;
  providerAddressOverride?: string;
  networkOverrides?: Partial<StellarNetworkConfig>;
  logger?: (line: string) => void;
}

export interface SessionTurnRequest {
  messages: MppChatMessage[];
  maxTokens?: number;
  simulateFraud?: boolean;
  fraudLayer?: number;
  fraudRow?: number;
  fraudDelta?: number;
  allowSensitive?: boolean;
  signal?: AbortSignal;
}

export interface SessionTurnCallbacks {
  onStreamId?: (streamId: string, channelId: bigint) => void;
  onToken?: (evt: MppTokenEvent) => void;
  onVoucherAck?: (evt: MppVoucherAckEvent) => void;
}

export interface SessionTurnResult {
  turn: RecordedTurn;
  receipt: MppReceiptEvent;
  fullText: string;
  abortedByClient: boolean;
}

export interface SessionTopUpResult {
  channelId: bigint;
  extraStroops: bigint;
  newDepositStroops: bigint;
  txHash: string | null;
  gatewaySynced: boolean;
  retriedSyncOnly: boolean;
}

export interface SessionDisputeResult {
  disputed: boolean;
  discrepancyFound: boolean;
  turnIndex: number;
  streamId: string;
  dryRun: boolean;
  convergedLayer: number | null;
  rounds: number;
  bundle: MppDisputeBundle;
  reason?: string;
  jobId?: bigint;
  slashTxHash?: string;
  verdict?: OpmlFraudVerdictRecord;
  settleTxHash?: string;
  settledChannel?: StreamChannelRecord;
}

export interface SessionCloseResult {
  alreadyClosed: boolean;
  neverOpened: boolean;
  noOnchain: boolean;
  settledOnChain: boolean;
  settlementState: Exclude<SettlementState, "open">;
  channelId: bigint | null;
  cumulativeTokens: bigint;
  usageAmountStroops: bigint;
  settledPaidStroops: bigint | null;
  settledRefundStroops: bigint | null;
  expectedSpentStroops: bigint;
  expectedRefundStroops: bigint;
  expiryLedger: number | null;
  cooperativeCloseTxHash?: string;
  settlementTxHash?: string | null;
  settledChannel?: StreamChannelRecord | null;
  finalVoucher?: SignedFinalVoucher | null;
  note: string;
}

export class MppChannelSession {
  readonly providerUrl: string;
  readonly stellar: StellarMppClient;
  readonly providerInfo: MppProviderInfo;
  readonly onchainModel: OpmlModelConfigRecord | null;
  readonly clientKeypair: Keypair;
  readonly clientEd25519PkHex: string;
  readonly providerKeypair: Keypair | null;
  readonly providerAddress: string;
  readonly modelSlot: number;
  readonly modelId: string;
  readonly weightsRoot: string;
  readonly pricePerTokenStroops: bigint;
  readonly cadence: number;
  readonly strictVouchers: boolean;
  readonly defaultMaxTokens: number;
  readonly defaultSimulateFraud: boolean;
  readonly defaultFraudLayer?: number;
  readonly defaultFraudRow?: number;
  readonly defaultFraudDelta?: number;
  readonly allowSensitive: boolean;
  readonly noOnchain: boolean;
  private readonly sessionId: string = crypto.randomUUID();
  private readonly requestedResumeOpenTxHash: string | null;
  private readonly log: (line: string) => void;

  channelId: bigint | null = null;
  openedTxHash: string | null = null;
  openedLedger: number | null = null;
  depositStroops: bigint;
  voucherSeq = 0n;
  cumulativeTokens = 0n;
  cumulativeAmountStroops = 0n;
  latestFinalVoucher: SignedFinalVoucher | null = null;
  turns: RecordedTurn[] = [];
  lifecycle: SessionLifecycle = "open";
  settledSummary: SettledSummary | null = null;

  private pendingOpenTx: SubmittedTxInfo | null = null;
  private explicitResumeOpen = false;
  private pendingOpenBackedByLocalFile = false;
  private persistedTurnsCount = 0;
  private unreconciledPriorUsage = false;
  private pendingLocalCheckpointDirty = false;
  private pendingTopUpReconciliation: {
    operationId: string | null;
    txHash: string | null;
    submittedTx: SubmittedTxInfo | null;
    extraStroops: bigint;
    expectedMinDepositStroops: bigint;
    txConfirmed: boolean;
    txSubmittedViaRpc: boolean;
    ledgerConfirmedReadback: boolean;
    gatewaySynced: boolean;
  } | null = null;
  private completedTopUpOperations: Map<string, PersistedCompletedTopUp> = new Map();
  private pendingFinalVoucherCandidate: {
    voucher: SignedFinalVoucher;
    turn: RecordedTurn;
  } | null = null;
  private inFlightTurn: PersistedInFlightTurn | null = null;
  private activeDispute: ActiveDisputeState | null = null;
  private desyncedReason: string | null = null;
  private opQueue: Promise<unknown> = Promise.resolve();
  private openPromise: Promise<bigint> | null = null;
  private inFlightClosePromise: Promise<SessionCloseResult> | null = null;

  private constructor(params: {
    providerUrl: string;
    stellar: StellarMppClient;
    providerInfo: MppProviderInfo;
    onchainModel: OpmlModelConfigRecord | null;
    clientKeypair: Keypair;
    providerKeypair: Keypair | null;
    providerAddress: string;
    depositStroops: bigint;
    pricePerTokenStroops: bigint;
    cadence: number;
    strictVouchers: boolean;
    defaultMaxTokens: number;
    defaultSimulateFraud: boolean;
    defaultFraudLayer?: number;
    defaultFraudRow?: number;
    defaultFraudDelta?: number;
    allowSensitive: boolean;
    noOnchain: boolean;
    requestedResumeOpenTxHash: string | null;
    logger: (line: string) => void;
  }) {
    this.providerUrl = params.providerUrl;
    this.stellar = params.stellar;
    this.providerInfo = params.providerInfo;
    this.onchainModel = params.onchainModel;
    this.clientKeypair = params.clientKeypair;
    this.clientEd25519PkHex = keypairRawPublicKeyHex(params.clientKeypair);
    this.providerKeypair = params.providerKeypair;
    this.providerAddress = params.providerAddress;
    this.modelSlot = params.providerInfo.model_slot;
    this.modelId = params.providerInfo.model_id;
    this.weightsRoot = params.providerInfo.weights_root;
    this.depositStroops = params.depositStroops;
    this.pricePerTokenStroops = params.pricePerTokenStroops;
    this.cadence = params.cadence;
    this.strictVouchers = params.strictVouchers;
    this.defaultMaxTokens = params.defaultMaxTokens;
    this.defaultSimulateFraud = params.defaultSimulateFraud;
    this.defaultFraudLayer = params.defaultFraudLayer;
    this.defaultFraudRow = params.defaultFraudRow;
    this.defaultFraudDelta = params.defaultFraudDelta;
    this.allowSensitive = params.allowSensitive;
    this.noOnchain = params.noOnchain;
    this.requestedResumeOpenTxHash = params.requestedResumeOpenTxHash;
    this.log = params.logger;
  }

  static async init(opts: SessionInitOptions): Promise<MppChannelSession> {
    const log = opts.logger ?? (() => {});
    const cadence = opts.cadence ?? TESTNET_DEFAULTS.defaultVoucherCadence;
    const defaultMaxTokens = opts.maxTokensDefault ?? TESTNET_DEFAULTS.defaultMaxTokens;
    const depositStroops = xlmToStroops(opts.budgetXlm);
    if (depositStroops <= 0n) {
      throw new Error("Budget must be greater than 0 XLM.");
    }

    const networkCfg = createNetworkConfig(opts.networkOverrides ?? {});
    const stellar = new StellarMppClient(networkCfg);

    const providerInfo = await fetchMppInfo(opts.providerUrl);
    const probe = await probeMpp402(opts.providerUrl, "MPP discovery probe", defaultMaxTokens, cadence);
    const ch = probe.challenge;

    let onchainModel: OpmlModelConfigRecord | null = null;
    if (!opts.noOnchain) {
      onchainModel = await stellar.getOpmlModel(ch.model_slot);
      if (
        onchainModel.modelWeightsRootHex.toLowerCase() !== ch.weights_root.toLowerCase()
      ) {
        throw new Error(
          `Provider weights_root mismatch for Model Slot #${ch.model_slot}: provider=${ch.weights_root} vs on-chain=${onchainModel.modelWeightsRootHex}`,
        );
      }
    }

    let clientKeypair: Keypair;
    let providerKeypair: Keypair | null = null;
    let providerAddress =
      opts.providerAddressOverride || ch.provider_address || TESTNET_DEFAULTS.defaultProviderAddress;

    if (opts.noOnchain) {
      clientKeypair = opts.walletSecret ? Keypair.fromSecret(opts.walletSecret) : Keypair.random();
      if (opts.providerWalletSecret) {
        providerKeypair = Keypair.fromSecret(opts.providerWalletSecret);
        providerAddress = providerKeypair.publicKey();
      }
    } else {
      const wallet = await resolveOrCreateWallet(opts.walletSecret, stellar.config.friendbotUrl);
      clientKeypair = wallet.keypair;
      log(
        `Client wallet ready: ${clientKeypair.publicKey()} (${wallet.ephemeral ? "auto-funded 10,000 XLM via Friendbot" : "from --wallet"})`,
      );
      if (opts.providerWalletSecret) {
        providerKeypair = Keypair.fromSecret(opts.providerWalletSecret);
        providerAddress = providerKeypair.publicKey();
      } else if (opts.simulateFraud && !opts.providerAddressOverride) {
        providerKeypair = Keypair.random();
        await fundWithFriendbot(providerKeypair.publicKey(), stellar.config.friendbotUrl);
        providerAddress = providerKeypair.publicKey();
        log(`Rogue demo provider funded: ${providerAddress}`);
      }
    }

    const explicitResumeHash =
      !opts.noOnchain && opts.resumeOpenTxHash?.trim()
        ? opts.resumeOpenTxHash.trim().toLowerCase()
        : null;

    const session = new MppChannelSession({
      providerUrl: opts.providerUrl,
      stellar,
      providerInfo,
      onchainModel,
      clientKeypair,
      providerKeypair,
      providerAddress,
      depositStroops,
      pricePerTokenStroops: BigInt(ch.price_per_token_stroops),
      cadence,
      strictVouchers: Boolean(opts.strictVouchers),
      defaultMaxTokens,
      defaultSimulateFraud: Boolean(opts.simulateFraud),
      defaultFraudLayer: opts.fraudLayer,
      defaultFraudRow: opts.fraudRow,
      defaultFraudDelta: opts.fraudDelta,
      allowSensitive: Boolean(opts.allowSensitive),
      noOnchain: Boolean(opts.noOnchain),
      requestedResumeOpenTxHash: explicitResumeHash,
      logger: log,
    });

    if (!opts.noOnchain) {
      if (explicitResumeHash) {
        const claimed = claimExplicitPendingOpen(explicitResumeHash, session.sessionId);
        session.pendingOpenTx = claimed.tx;
        session.explicitResumeOpen = true;
        session.pendingOpenBackedByLocalFile = claimed.backedByLocalPendingFile;
      } else {
        const adopted = await claimAdoptablePendingOpen(
          session.openMatchKey(),
          session.sessionId,
        );
        if (adopted) {
          session.pendingOpenTx = adopted;
          session.pendingOpenBackedByLocalFile = true;
        }
      }
    }

    if (opts.eagerOpen) {
      try {
        await session.ensureOpen();
      } catch (err) {
        session.releasePendingOpenOwnership();
        session.releaseChannelOwnership();
        throw err;
      }
    }
    return session;
  }

  get closed(): boolean {
    return this.lifecycle === "closed";
  }

  get remainingStroops(): bigint {
    if (this.settledSummary?.refundStroops !== undefined && this.settledSummary?.refundStroops !== null) {
      return this.settledSummary.refundStroops;
    }
    const rem = this.depositStroops - this.cumulativeAmountStroops;
    return rem > 0n ? rem : 0n;
  }

  get remainingTokens(): bigint {
    return this.remainingStroops / this.pricePerTokenStroops;
  }

  get settlementState(): SettlementState {
    if (this.settledSummary) {
      return this.settledSummary.state;
    }
    if (this.activeDispute) {
      return "closing_pending";
    }
    return "open";
  }

  private openRegistryKey(): string {
    return [
      this.stellar.config.networkPassphrase,
      this.stellar.config.mppChannelId,
      this.stellar.config.nativeXlmSacId,
      this.clientKeypair.publicKey(),
      this.providerAddress,
      String(this.modelSlot),
      this.depositStroops.toString(),
      this.pricePerTokenStroops.toString(),
    ].join("|");
  }

  private openMatchKey(): PendingOpenMatchKey {
    return {
      canonicalKey: this.openRegistryKey(),
      rpcUrl: this.stellar.config.rpcUrl,
      mppChannelId: this.stellar.config.mppChannelId,
      clientAddress: this.clientKeypair.publicKey(),
      providerAddress: this.providerAddress,
      modelSlot: this.modelSlot,
      depositStroops: this.depositStroops.toString(),
      pricePerTokenStroops: this.pricePerTokenStroops.toString(),
    };
  }

  private channelOwnerKey(channelId: bigint): string {
    return `${this.stellar.config.networkPassphrase}|${this.stellar.config.mppChannelId}|${channelId.toString()}`;
  }

  private recordPendingOpenTx(tx: SubmittedTxInfo): void {
    // Persist strictly to disk BEFORE mutating in-memory state or broadcasting.
    recordOwnedPendingOpen(this.openRegistryKey(), this.sessionId, tx);
    this.pendingOpenTx = tx;
    this.pendingOpenBackedByLocalFile = true;
  }

  private clearPendingOpenTx(): void {
    if (this.pendingOpenTx) {
      clearOwnedPendingOpen(this.sessionId, this.pendingOpenTx.txHash);
    }
    this.pendingOpenTx = null;
    this.explicitResumeOpen = false;
    this.pendingOpenBackedByLocalFile = false;
  }

  private serializeVoucher(v: SignedFinalVoucher): PersistedSignedVoucher {
    return {
      streamId: v.streamId,
      channelId: v.channelId.toString(),
      voucherSeq: v.voucherSeq.toString(),
      cumulativeTokens: v.cumulativeTokens.toString(),
      cumulativeAmountStroops: v.cumulativeAmountStroops.toString(),
      traceRootHex: v.traceRootHex,
      responseHashHex: v.responseHashHex,
      signatureHex: v.signatureHex,
    };
  }

  private deserializeVoucher(v: PersistedSignedVoucher): SignedFinalVoucher {
    return {
      streamId: v.streamId,
      channelId: BigInt(v.channelId),
      voucherSeq: BigInt(v.voucherSeq),
      cumulativeTokens: BigInt(v.cumulativeTokens),
      cumulativeAmountStroops: BigInt(v.cumulativeAmountStroops),
      traceRootHex: v.traceRootHex,
      responseHashHex: v.responseHashHex,
      signatureHex: v.signatureHex,
    };
  }

  private serializeTurnFull(t: RecordedTurn): PersistedRecordedTurnFull {
    return {
      turnIndex: t.turnIndex,
      streamId: t.streamId,
      turnTokens: t.turnTokens,
      cumulativeTokens: t.cumulativeTokens,
      cumulativeAmountStroops: t.cumulativeAmountStroops.toString(),
      finishReason: t.finishReason,
      traceRoot: t.traceRoot,
      responseHash: t.responseHash,
      tokPerSec: t.tokPerSec,
      elapsedMs: t.elapsedMs,
      stopped: t.stopped,
      tampered: t.tampered,
      tamperedLayer: t.tamperedLayer,
      tamperedRow: t.tamperedRow,
      finalVoucher: this.serializeVoucher(t.finalVoucher),
      ...(t.disputeBundle !== undefined ? { disputeBundle: t.disputeBundle } : {}),
    };
  }

  private deserializeTurnFull(t: PersistedRecordedTurnFull): RecordedTurn {
    return {
      turnIndex: t.turnIndex,
      streamId: t.streamId,
      turnTokens: t.turnTokens,
      cumulativeTokens: t.cumulativeTokens,
      cumulativeAmountStroops: BigInt(t.cumulativeAmountStroops),
      traceRoot: t.traceRoot,
      responseHash: t.responseHash,
      tokPerSec: t.tokPerSec,
      elapsedMs: t.elapsedMs,
      stopped: t.stopped,
      finishReason: t.finishReason,
      tampered: t.tampered,
      tamperedLayer: t.tamperedLayer,
      tamperedRow: t.tamperedRow,
      finalVoucher: this.deserializeVoucher(t.finalVoucher),
      ...(t.disputeBundle !== undefined ? { disputeBundle: t.disputeBundle } : {}),
    };
  }

  private serializePendingTopUp(): PersistedPendingTopUp | null {
    const p = this.pendingTopUpReconciliation;
    if (!p) return null;
    return {
      operationId: p.operationId,
      txHash: p.txHash,
      submittedTx: p.submittedTx,
      extraStroops: p.extraStroops.toString(),
      expectedMinDepositStroops: p.expectedMinDepositStroops.toString(),
      txConfirmed: p.txConfirmed,
      txSubmittedViaRpc: p.txSubmittedViaRpc,
      ledgerConfirmedReadback: p.ledgerConfirmedReadback,
      gatewaySynced: p.gatewaySynced,
    };
  }

  private deserializePendingTopUp(
    p: PersistedPendingTopUp,
  ): NonNullable<MppChannelSession["pendingTopUpReconciliation"]> {
    return {
      operationId: typeof p.operationId === "string" && p.operationId ? p.operationId : null,
      txHash: p.txHash,
      submittedTx: p.submittedTx,
      extraStroops: p.extraStroops !== undefined ? BigInt(p.extraStroops) : 0n,
      expectedMinDepositStroops: BigInt(p.expectedMinDepositStroops),
      txConfirmed: Boolean(p.txConfirmed),
      txSubmittedViaRpc: Boolean(p.txSubmittedViaRpc),
      ledgerConfirmedReadback: Boolean(p.ledgerConfirmedReadback),
      gatewaySynced: Boolean(p.gatewaySynced),
    };
  }

  private recordCompletedTopUpOperation(
    operationId: string | null,
    entry: PersistedCompletedTopUp,
  ): void {
    if (!operationId) return;
    this.completedTopUpOperations.set(operationId, entry);
    while (this.completedTopUpOperations.size > 16) {
      const oldest = this.completedTopUpOperations.keys().next().value;
      if (oldest === undefined) break;
      this.completedTopUpOperations.delete(oldest);
    }
  }

  private serializeActiveDispute(d: ActiveDisputeState): PersistedActiveDispute {
    return {
      turnIndex: d.turnIndex,
      streamId: d.streamId,
      bundle: d.bundle,
      submitTxHash: d.submitTxHash,
      submitTx: d.submitTx,
      submitViaRpc: d.submitViaRpc,
      jobId: d.jobId !== null ? d.jobId.toString() : null,
      closeInitiated: d.closeInitiated,
      disputeOpened: d.disputeOpened,
      bisectionState: d.bisectionState ? { ...d.bisectionState } : null,
      slashed: d.slashed,
      ...(d.slashTxHash !== undefined ? { slashTxHash: d.slashTxHash } : {}),
      ...(d.verdict !== undefined
        ? {
            verdict: {
              jobId: d.verdict.jobId.toString(),
              layerIdx: d.verdict.layerIdx,
              rowIdx: d.verdict.rowIdx,
              claimedYQ10: d.verdict.claimedYQ10,
              computedYQ10: d.verdict.computedYQ10,
              fraudProven: d.verdict.fraudProven,
              slashedStake: d.verdict.slashedStake.toString(),
            },
          }
        : {}),
    };
  }

  private deserializeActiveDispute(d: PersistedActiveDispute): ActiveDisputeState {
    return {
      turnIndex: d.turnIndex,
      streamId: d.streamId,
      bundle: d.bundle,
      submitTxHash: d.submitTxHash,
      submitTx: d.submitTx,
      submitViaRpc: Boolean(d.submitViaRpc),
      jobId: d.jobId !== null && d.jobId !== undefined ? BigInt(d.jobId) : null,
      closeInitiated: Boolean(d.closeInitiated),
      disputeOpened: Boolean(d.disputeOpened),
      bisectionState: d.bisectionState ? { ...d.bisectionState } : null,
      slashed: Boolean(d.slashed),
      ...(d.slashTxHash !== undefined ? { slashTxHash: d.slashTxHash } : {}),
      ...(d.verdict !== undefined
        ? {
            verdict: {
              jobId: BigInt(d.verdict.jobId),
              layerIdx: d.verdict.layerIdx,
              rowIdx: d.verdict.rowIdx,
              claimedYQ10: d.verdict.claimedYQ10,
              computedYQ10: d.verdict.computedYQ10,
              fraudProven: Boolean(d.verdict.fraudProven),
              slashedStake: BigInt(d.verdict.slashedStake),
            },
          }
        : {}),
    };
  }

  private isVerifiedFinalSignedVoucher(v: SignedFinalVoucher): boolean {
    return (
      v.voucherSeq > 0n &&
      v.cumulativeTokens > 0n &&
      v.cumulativeAmountStroops === v.cumulativeTokens * this.pricePerTokenStroops &&
      v.traceRootHex.length === 64 &&
      v.responseHashHex.length === 64 &&
      v.signatureHex.length === 128 &&
      v.traceRootHex.toLowerCase() !== ZERO_HASH_32_HEX &&
      v.responseHashHex.toLowerCase() !== ZERO_HASH_32_HEX &&
      verifyVoucher(
        this.clientKeypair,
        {
          channelId: v.channelId,
          voucherSeq: v.voucherSeq,
          cumulativeTokens: v.cumulativeTokens,
          cumulativeAmount: v.cumulativeAmountStroops,
          traceRootHex: v.traceRootHex,
          responseHashHex: v.responseHashHex,
        },
        v.signatureHex,
      )
    );
  }

  private persistChannelCheckpoint(): void {
    if (this.noOnchain || this.channelId === null) return;
    const cand = this.pendingFinalVoucherCandidate;
    const checkpoint: PersistedChannelCheckpoint = {
      version: 2,
      channelOwnerKey: this.channelOwnerKey(this.channelId),
      channelId: this.channelId.toString(),
      openTxHash: this.openedTxHash,
      clientAddress: this.clientKeypair.publicKey(),
      providerAddress: this.providerAddress,
      tokenContractId: this.stellar.config.nativeXlmSacId,
      modelSlot: this.modelSlot,
      pricePerTokenStroops: this.pricePerTokenStroops.toString(),
      depositStroops: this.depositStroops.toString(),
      voucherSeq: this.voucherSeq.toString(),
      cumulativeTokens: this.cumulativeTokens.toString(),
      cumulativeAmountStroops: this.cumulativeAmountStroops.toString(),
      latestFinalVoucher: this.latestFinalVoucher
        ? this.serializeVoucher(this.latestFinalVoucher)
        : null,
      pendingFinalVoucherCandidate: cand
        ? {
            voucher: this.serializeVoucher(cand.voucher),
            turn: {
              turnIndex: cand.turn.turnIndex,
              streamId: cand.turn.streamId,
              turnTokens: cand.turn.turnTokens,
              cumulativeTokens: cand.turn.cumulativeTokens,
              finishReason: cand.turn.finishReason,
              traceRoot: cand.turn.traceRoot,
              responseHash: cand.turn.responseHash,
              tokPerSec: cand.turn.tokPerSec,
              tampered: cand.turn.tampered,
              tamperedLayer: cand.turn.tamperedLayer,
              tamperedRow: cand.turn.tamperedRow,
              ...(cand.turn.disputeBundle !== undefined
                ? { disputeBundle: cand.turn.disputeBundle }
                : {}),
            },
          }
        : null,
      inFlightTurn: this.inFlightTurn ? { ...this.inFlightTurn } : null,
      turnsCount: Math.max(this.turns.length, this.persistedTurnsCount),
      accountingVerified: !this.unreconciledPriorUsage && this.inFlightTurn === null,
      unreconciledReason: this.unreconciledPriorUsage ? this.desyncedReason : null,
      pendingTopUpReconciliation: this.serializePendingTopUp(),
      ...(this.completedTopUpOperations.size > 0
        ? { completedTopUpOperations: Object.fromEntries(this.completedTopUpOperations) }
        : {}),
      turns: this.turns.map((t) => this.serializeTurnFull(t)),
      activeDispute: this.activeDispute ? this.serializeActiveDispute(this.activeDispute) : null,
      lifecycle: this.lifecycle,
      updatedAtMs: Date.now(),
    };
    saveChannelCheckpoint(checkpoint);
    this.pendingLocalCheckpointDirty = false;
  }

  private persistChannelCheckpointBestEffort(): void {
    if (this.noOnchain || this.channelId === null) return;
    try {
      this.persistChannelCheckpoint();
    } catch {
      this.pendingLocalCheckpointDirty = true;
    }
  }

  private flushPendingCheckpointIfDirty(): void {
    if (!this.pendingLocalCheckpointDirty || this.noOnchain || this.channelId === null) {
      return;
    }
    this.persistChannelCheckpointBestEffort();
  }

  private deletePersistedChannelCheckpoint(): void {
    if (this.noOnchain || this.channelId === null) return;
    deleteChannelCheckpoint(this.channelOwnerKey(this.channelId));
  }

  /**
   * Release ownership of any unconfirmed opening transaction when startup fails or the proxy
   * shuts down unresolved so a subsequent retry or fresh process can adopt and recover it.
   * Never writes a new pending-open file for an unverified explicit `--resume-open-tx` argument.
   */
  releasePendingOpenOwnership(): void {
    if (!this.pendingOpenTx) return;
    if (this.explicitResumeOpen && !this.pendingOpenBackedByLocalFile) {
      releaseLiveOpenClaimOnly(this.sessionId, this.pendingOpenTx.txHash);
      return;
    }
    releaseOwnedPendingOpen(this.openRegistryKey(), this.sessionId, this.pendingOpenTx, {
      persistIfMissing: !this.explicitResumeOpen,
    });
  }

  /**
   * Release exclusive cross-process ownership of the active channel ID on close or shutdown.
   */
  releaseChannelOwnership(): void {
    if (this.channelId !== null && !this.noOnchain) {
      releaseLiveChannel(this.channelOwnerKey(this.channelId), this.sessionId);
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(fn);
    this.opQueue = run.catch(() => undefined);
    return run;
  }

  get activeDisputeJobId(): bigint | null {
    return this.activeDispute?.jobId ?? null;
  }

  getStatusSnapshot() {
    const settled = this.settledSummary;
    return {
      ok: this.lifecycle === "open" && this.desyncedReason === null,
      lifecycle: this.lifecycle,
      settlement_state: this.settlementState,
      settled_on_chain: settled?.settledOnChain ?? false,
      channel_id: this.channelId !== null ? Number(this.channelId) : null,
      open: this.channelId !== null && this.lifecycle === "open",
      closed: this.lifecycle === "closed",
      no_onchain: this.noOnchain,
      desynced_reason: this.desyncedReason,
      pending_open_tx:
        this.pendingOpenTx?.txHash ??
        (this.channelId === null ? this.requestedResumeOpenTxHash : null),
      unreconciled_voucher_seq:
        this.pendingFinalVoucherCandidate !== null
          ? Number(this.pendingFinalVoucherCandidate.voucher.voucherSeq)
          : null,
      unreconciled_tokens:
        this.pendingFinalVoucherCandidate !== null
          ? Number(this.pendingFinalVoucherCandidate.voucher.cumulativeTokens)
          : null,
      unreconciled_xlm:
        this.pendingFinalVoucherCandidate !== null
          ? formatStroopsToXlm(this.pendingFinalVoucherCandidate.voucher.cumulativeAmountStroops)
          : null,
      active_dispute_job_id:
        this.activeDispute?.jobId !== null && this.activeDispute?.jobId !== undefined
          ? Number(this.activeDispute.jobId)
          : null,
      pending_topup_sync_tx: this.pendingTopUpReconciliation?.txHash ?? null,
      provider_url: this.providerUrl,
      provider_address: this.providerAddress,
      client_address: this.clientKeypair.publicKey(),
      channel_contract_id: this.stellar.config.mppChannelId,
      opml_judge_id: this.stellar.config.opmlJudgeV2Id,
      model_slot: this.modelSlot,
      model_id: this.modelId,
      weights_root: this.weightsRoot,
      privacy_tier: this.providerInfo.privacy_tier,
      price_per_token_stroops: Number(this.pricePerTokenStroops),
      deposit_stroops: Number(this.depositStroops),
      deposit_xlm: formatStroopsToXlm(this.depositStroops),
      usage_stroops: Number(this.cumulativeAmountStroops),
      usage_xlm: formatStroopsToXlm(this.cumulativeAmountStroops),
      spent_stroops:
        settled && settled.paidStroops !== null
          ? Number(settled.paidStroops)
          : Number(this.cumulativeAmountStroops),
      spent_xlm:
        settled && settled.paidStroops !== null
          ? formatStroopsToXlm(settled.paidStroops)
          : formatStroopsToXlm(this.cumulativeAmountStroops),
      settled_paid_stroops:
        settled && settled.paidStroops !== null ? Number(settled.paidStroops) : null,
      settled_paid_xlm:
        settled && settled.paidStroops !== null
          ? formatStroopsToXlm(settled.paidStroops)
          : null,
      settled_refund_stroops:
        settled && settled.refundStroops !== null ? Number(settled.refundStroops) : null,
      settled_refund_xlm:
        settled && settled.refundStroops !== null
          ? formatStroopsToXlm(settled.refundStroops)
          : null,
      remaining_stroops: Number(this.remainingStroops),
      remaining_xlm: formatStroopsToXlm(this.remainingStroops),
      remaining_tokens: Number(this.remainingTokens),
      cumulative_tokens: Number(this.cumulativeTokens),
      voucher_seq: Number(this.voucherSeq),
      opened_tx_hash: this.openedTxHash,
      opened_ledger: this.openedLedger,
      settlement_tx_hash: settled?.txHash ?? null,
      expiry_ledger: settled?.expiryLedger ?? null,
      turns: this.turns.map((t) => ({
        turn_index: t.turnIndex,
        stream_id: t.streamId,
        turn_tokens: t.turnTokens,
        cumulative_tokens: t.cumulativeTokens,
        finish_reason: t.finishReason,
        trace_root: t.traceRoot,
        response_hash: t.responseHash,
        tok_per_sec: t.tokPerSec,
        tampered: t.tampered,
        tampered_layer: t.tamperedLayer,
        tampered_row: t.tamperedRow,
      })),
    };
  }

  private async restoreAccountingForRecoveredChannel(
    channelId: bigint,
    ch: StreamChannelRecord,
    backedByUnconfirmedPendingOpen: boolean,
  ): Promise<void> {
    const ownerKey = this.channelOwnerKey(channelId);
    const checkpoint = loadChannelCheckpoint(ownerKey);

    let checkpointVerified = false;
    let hasUnresolvedInFlightTurn = false;
    let checkpointHadInvalidZeroTrace = false;

    if (checkpoint) {
      const cpSeq = BigInt(checkpoint.voucherSeq);
      const cpTokens = BigInt(checkpoint.cumulativeTokens);
      const cpAmount = BigInt(checkpoint.cumulativeAmountStroops);
      if (cpSeq > this.voucherSeq) this.voucherSeq = cpSeq;
      if (cpTokens > this.cumulativeTokens) this.cumulativeTokens = cpTokens;
      if (cpAmount > this.cumulativeAmountStroops) this.cumulativeAmountStroops = cpAmount;
      this.persistedTurnsCount = Math.max(this.persistedTurnsCount, checkpoint.turnsCount || 0);

      let restoredVerifiedFinalVoucher = false;
      if (checkpoint.latestFinalVoucher) {
        const restoredVoucher = this.deserializeVoucher(checkpoint.latestFinalVoucher);
        const isZeroTrace =
          restoredVoucher.traceRootHex.toLowerCase() === ZERO_HASH_32_HEX ||
          restoredVoucher.responseHashHex.toLowerCase() === ZERO_HASH_32_HEX;
        if (isZeroTrace && restoredVoucher.cumulativeTokens > 0n) {
          // Legacy checkpoint saved an interim zero-trace voucher; never treat as a final settlement voucher.
          checkpointHadInvalidZeroTrace = true;
          this.unreconciledPriorUsage = true;
          this.desyncedReason = `Persisted checkpoint for channel #${channelId} contains an interim zero-trace voucher (${restoredVoucher.cumulativeTokens} tokens) without a final Poseidon2 receipt; refusing settlement until reconciled.`;
        } else if (
          !this.latestFinalVoucher ||
          restoredVoucher.voucherSeq >= this.latestFinalVoucher.voucherSeq
        ) {
          this.latestFinalVoucher = restoredVoucher;
          restoredVerifiedFinalVoucher =
            this.isVerifiedFinalSignedVoucher(restoredVoucher) &&
            restoredVoucher.cumulativeTokens === cpTokens;
        }
      }

      if (Array.isArray(checkpoint.turns) && checkpoint.turns.length > 0) {
        for (const rawTurn of checkpoint.turns) {
          const restoredTurn = this.deserializeTurnFull(rawTurn);
          if (!this.turns.some((t) => t.streamId === restoredTurn.streamId)) {
            this.turns.push(restoredTurn);
          }
        }
        this.turns.sort((a, b) => a.turnIndex - b.turnIndex);
        this.persistedTurnsCount = Math.max(this.persistedTurnsCount, this.turns.length);
      }

      if (checkpoint.pendingFinalVoucherCandidate) {
        const candVoucher = this.deserializeVoucher(checkpoint.pendingFinalVoucherCandidate.voucher);
        const candTurn = checkpoint.pendingFinalVoucherCandidate.turn;
        this.pendingFinalVoucherCandidate = {
          voucher: candVoucher,
          turn: {
            turnIndex: candTurn.turnIndex,
            streamId: candTurn.streamId,
            turnTokens: candTurn.turnTokens,
            cumulativeTokens: candTurn.cumulativeTokens,
            cumulativeAmountStroops: candVoucher.cumulativeAmountStroops,
            traceRoot: candTurn.traceRoot,
            responseHash: candTurn.responseHash,
            tokPerSec: candTurn.tokPerSec,
            elapsedMs: 0,
            stopped: false,
            finishReason: candTurn.finishReason,
            tampered: candTurn.tampered,
            tamperedLayer: candTurn.tamperedLayer,
            tamperedRow: candTurn.tamperedRow,
            finalVoucher: candVoucher,
            ...(candTurn.disputeBundle !== undefined
              ? { disputeBundle: candTurn.disputeBundle }
              : {}),
          },
        };
        this.desyncedReason = `Pending final voucher seq=${candVoucher.voucherSeq} from previous process awaits gateway reconciliation.`;
      }

      if (checkpoint.completedTopUpOperations) {
        for (const [opId, entry] of Object.entries(checkpoint.completedTopUpOperations)) {
          if (entry && typeof entry.newDepositStroops === "string") {
            this.recordCompletedTopUpOperation(opId, entry);
          }
        }
      }

      if (checkpoint.inFlightTurn) {
        this.inFlightTurn = { ...checkpoint.inFlightTurn };
        hasUnresolvedInFlightTurn = true;
        if (checkpoint.inFlightTurn.highestInterimVoucherSeq) {
          const interimSeq = BigInt(checkpoint.inFlightTurn.highestInterimVoucherSeq);
          if (interimSeq > this.voucherSeq) {
            this.voucherSeq = interimSeq;
          }
        }
      }

      if (checkpoint.pendingTopUpReconciliation) {
        this.pendingTopUpReconciliation = this.deserializePendingTopUp(
          checkpoint.pendingTopUpReconciliation,
        );
        if (
          typeof ch.deposit === "bigint" &&
          ch.deposit >= this.pendingTopUpReconciliation.expectedMinDepositStroops
        ) {
          if (ch.deposit > this.depositStroops) {
            this.depositStroops = ch.deposit;
          }
          this.pendingTopUpReconciliation.expectedMinDepositStroops = ch.deposit;
          this.pendingTopUpReconciliation.txConfirmed = true;
          this.pendingTopUpReconciliation.ledgerConfirmedReadback = true;
        }
      }

      if (checkpoint.activeDispute) {
        this.activeDispute = this.deserializeActiveDispute(checkpoint.activeDispute);
        this.lifecycle = "disputing";
      } else if (checkpoint.lifecycle === "disputing") {
        this.lifecycle = "disputing";
      }

      if (checkpoint.version >= 2 && checkpoint.accountingVerified === true) {
        checkpointVerified = !checkpointHadInvalidZeroTrace && !hasUnresolvedInFlightTurn;
      } else if (checkpoint.accountingVerified === false) {
        checkpointVerified = false;
        this.unreconciledPriorUsage = true;
        if (!this.desyncedReason) {
          this.desyncedReason =
            checkpoint.unreconciledReason ??
            `Resumed channel #${channelId} with unverified prior accounting; refusing zero-token settlement until reconciled.`;
        }
      } else {
        // Legacy v1 checkpoint (from 3452962 or 02cdcfd, prior to durable inFlightTurn tracking):
        // never trust an empty 0-token v1 checkpoint as proof of zero usage (even if accountingVerified
        // was true on 02cdcfd); only preserve cryptographically verified signed non-zero-trace vouchers.
        checkpointVerified =
          !checkpointHadInvalidZeroTrace &&
          !hasUnresolvedInFlightTurn &&
          cpTokens > 0n &&
          restoredVerifiedFinalVoucher;
      }
    }

    if (typeof ch.claimedTokens === "bigint" && ch.claimedTokens > this.cumulativeTokens) {
      this.cumulativeTokens = ch.claimedTokens;
    }
    if (typeof ch.claimedAmount === "bigint" && ch.claimedAmount > this.cumulativeAmountStroops) {
      this.cumulativeAmountStroops = ch.claimedAmount;
    }
    if (typeof ch.voucherSeq === "bigint" && ch.voucherSeq > this.voucherSeq) {
      this.voucherSeq = ch.voucherSeq;
    }

    // Cross-check read-only gateway state so recovery succeeds even if local state was wiped,
    // cryptographically verifying our own Ed25519 signature and comparing gateway delivery
    // against final settlement voucher coverage before treating usage as reconciled.
    let gatewayChecked = false;
    let gatewayExists = false;
    let gatewayVerifiedFinalVoucher = false;
    try {
      const gw = await fetchMppChannelStatus(this.providerUrl, channelId);
      gatewayChecked = true;
      gatewayExists = Boolean(gw.exists);
      const gwDelivered =
        typeof gw.cumulative_tokens === "number" &&
        Number.isSafeInteger(gw.cumulative_tokens) &&
        gw.cumulative_tokens >= 0
          ? BigInt(gw.cumulative_tokens)
          : 0n;
      const lv = (gw.latest_voucher ?? null) as Record<string, unknown> | null;
      const candidateCoversGateway = () =>
        this.pendingFinalVoucherCandidate !== null &&
        this.pendingFinalVoucherCandidate.voucher.cumulativeTokens >= gwDelivered;

      if (gw.exists && lv) {
        const gwSeq = BigInt(Number(lv.voucher_seq ?? 0));
        const gwTokens = BigInt(Number(lv.cumulative_tokens ?? 0));
        const gwAmount = BigInt(Number(lv.cumulative_amount_stroops ?? 0));
        const gwTrace = String(lv.trace_root_hex ?? "");
        const gwResp = String(lv.response_hash_hex ?? "");
        const gwSig = String(lv.client_sig_hex ?? "");
        const gwStreamId = String(lv.stream_id ?? "resumed-from-gateway");
        const isInterim =
          lv.is_final_settlement_voucher === false ||
          gwTrace.toLowerCase() === ZERO_HASH_32_HEX ||
          gwResp.toLowerCase() === ZERO_HASH_32_HEX;
        const sigOk =
          gwSeq > 0n &&
          gwTrace.length === 64 &&
          gwResp.length === 64 &&
          gwSig.length === 128 &&
          verifyVoucher(
            this.clientKeypair,
            {
              channelId,
              voucherSeq: gwSeq,
              cumulativeTokens: gwTokens,
              cumulativeAmount: gwAmount,
              traceRootHex: gwTrace,
              responseHashHex: gwResp,
            },
            gwSig,
          );
        if (sigOk) {
          if (gwSeq > this.voucherSeq) {
            this.voucherSeq = gwSeq;
          }
          if (!isInterim) {
            if (
              gwTokens > this.cumulativeTokens ||
              (gwTokens === this.cumulativeTokens && gwTokens > 0n && !this.latestFinalVoucher) ||
              (gwTokens === this.cumulativeTokens &&
                gwSeq > (this.latestFinalVoucher?.voucherSeq ?? 0n))
            ) {
              this.cumulativeTokens = gwTokens;
              this.cumulativeAmountStroops = gwAmount;
              this.latestFinalVoucher = {
                streamId: gwStreamId,
                channelId,
                voucherSeq: gwSeq,
                cumulativeTokens: gwTokens,
                cumulativeAmountStroops: gwAmount,
                traceRootHex: gwTrace,
                responseHashHex: gwResp,
                signatureHex: gwSig,
              };
              this.persistedTurnsCount = Math.max(this.persistedTurnsCount, 1);
            }
            if (
              this.pendingFinalVoucherCandidate &&
              this.pendingFinalVoucherCandidate.voucher.voucherSeq <= gwSeq
            ) {
              const cand = this.pendingFinalVoucherCandidate;
              const exactMatch =
                cand.voucher.voucherSeq === gwSeq &&
                cand.voucher.cumulativeTokens === gwTokens &&
                cand.voucher.cumulativeAmountStroops === gwAmount &&
                cand.voucher.traceRootHex.toLowerCase() === gwTrace.toLowerCase() &&
                cand.voucher.responseHashHex.toLowerCase() === gwResp.toLowerCase() &&
                cand.voucher.signatureHex.toLowerCase() === gwSig.toLowerCase();
              if (exactMatch) {
                this.commitPendingFinalVoucherCandidate();
              } else {
                if (!this.turns.some((t) => t.streamId === cand.turn.streamId)) {
                  this.turns.push(cand.turn);
                  this.turns.sort((a, b) => a.turnIndex - b.turnIndex);
                  this.persistedTurnsCount = Math.max(this.persistedTurnsCount, this.turns.length);
                }
                this.pendingFinalVoucherCandidate = null;
                this.inFlightTurn = null;
                this.desyncedReason = null;
              }
            }
            if (gwDelivered > this.cumulativeTokens && !candidateCoversGateway()) {
              this.unreconciledPriorUsage = true;
              this.desyncedReason = `Gateway reports ${gwDelivered} delivered tokens on channel #${channelId}, exceeding latest final settlement voucher (${this.cumulativeTokens} tokens); refusing turns or incomplete settlement until reconciled.`;
            } else if (gwDelivered <= this.cumulativeTokens) {
              // A stale final receipt from before an interrupted turn (e.g. from another gateway
              // instance that never saw the interrupted turn) must NEVER clear inFlightTurn or
              // newer signed interim bounds. Require a newer final voucher covering all saved bounds.
              const priorSeq = BigInt(this.inFlightTurn?.priorVoucherSeq ?? "0");
              const priorTok = BigInt(this.inFlightTurn?.priorCumulativeTokens ?? "0");
              const interimSeq = this.inFlightTurn?.highestInterimVoucherSeq
                ? BigInt(this.inFlightTurn.highestInterimVoucherSeq)
                : 0n;
              const interimTok = this.inFlightTurn?.highestInterimTokens
                ? BigInt(this.inFlightTurn.highestInterimTokens)
                : 0n;
              const interimAmt = this.inFlightTurn?.highestInterimAmountStroops
                ? BigInt(this.inFlightTurn.highestInterimAmountStroops)
                : 0n;
              const gwCoversInFlight =
                !hasUnresolvedInFlightTurn ||
                (gwSeq > priorSeq &&
                  gwTokens > priorTok &&
                  gwSeq >= interimSeq &&
                  gwTokens >= interimTok &&
                  gwAmount >= interimAmt);
              if (gwCoversInFlight) {
                gatewayVerifiedFinalVoucher = true;
                hasUnresolvedInFlightTurn = false;
                this.inFlightTurn = null;
                this.unreconciledPriorUsage = false;
                if (!this.pendingFinalVoucherCandidate) {
                  this.desyncedReason = null;
                }
              }
            }
          } else {
            // Never promote a zero-trace interim voucher to latestFinalVoucher; require final reconciliation.
            const requiredCoverage = gwDelivered > gwTokens ? gwDelivered : gwTokens;
            if (!candidateCoversGateway() && this.cumulativeTokens < requiredCoverage) {
              this.unreconciledPriorUsage = true;
              this.desyncedReason =
                gwDelivered > gwTokens
                  ? `Gateway reports ${gwDelivered} delivered tokens on channel #${channelId}, while latest voucher is an interim zero-trace voucher for ${gwTokens} tokens; refusing turns or zero-trace settlement until reconciled.`
                  : `Gateway latest voucher on channel #${channelId} (${gwTokens} tokens) is an interim zero-trace voucher without a final Poseidon2 receipt; refusing turns or zero-trace settlement until reconciled.`;
            }
          }
        } else if (gwDelivered > this.cumulativeTokens && !candidateCoversGateway()) {
          this.unreconciledPriorUsage = true;
          this.desyncedReason = `Gateway reports ${gwDelivered} prior tokens on channel #${channelId} without a client-verified voucher; refusing zero-token settlement until reconciled.`;
        }
      } else if (gw.exists && gwDelivered > this.cumulativeTokens && !candidateCoversGateway()) {
        this.unreconciledPriorUsage = true;
        this.desyncedReason = `Gateway reports ${gwDelivered} prior tokens on channel #${channelId} without a signed voucher; refusing zero-token settlement until reconciled.`;
      } else if (
        !gw.exists &&
        this.pendingFinalVoucherCandidate &&
        this.isVerifiedFinalSignedVoucher(this.pendingFinalVoucherCandidate.voucher)
      ) {
        // Gateway restarted (no in-memory stream history) while disk holds a client-signed final
        // settlement voucher and turn metadata; promote via channel-level recovery so subsequent
        // chats rehydrate the fresh gateway via prior_voucher and close settles the full amount.
        this.commitPendingFinalVoucherCandidate();
        hasUnresolvedInFlightTurn = false;
        checkpointVerified = true;
      }

      // Preserve any unacknowledged pending top-up across restarts (even before Turn 1 or after
      // gateway restart) so retry/sync_only acknowledges the original transfer instead of sending a second one.
      if (
        this.pendingTopUpReconciliation &&
        gw.exists &&
        typeof gw.deposit_stroops === "number" &&
        BigInt(gw.deposit_stroops) >= this.pendingTopUpReconciliation.expectedMinDepositStroops
      ) {
        this.pendingTopUpReconciliation.gatewaySynced = true;
      }
    } catch {
      // Gateway check failed (offline or older gateway)
    }

    if (hasUnresolvedInFlightTurn) {
      this.unreconciledPriorUsage = true;
      if (!this.desyncedReason) {
        const interimTok = this.inFlightTurn?.highestInterimTokens;
        this.desyncedReason = interimTok
          ? `Previous stream on channel #${channelId} was interrupted after signing an interim voucher for ${interimTok} tokens without a final Poseidon2 receipt; refusing zero-token settlement until reconciled.`
          : `Previous stream on channel #${channelId} was interrupted before receiving a final Poseidon2 receipt and gateway status cannot confirm zero delivery; refusing zero-token settlement until reconciled.`;
      }
    }

    if (!checkpointVerified && !backedByUnconfirmedPendingOpen && !gatewayVerifiedFinalVoucher) {
      this.unreconciledPriorUsage = true;
      if (!this.desyncedReason) {
        this.desyncedReason =
          gatewayChecked && !gatewayExists
            ? `Resumed channel #${channelId} without a verified local checkpoint and gateway has no in-memory record (possible gateway restart); refusing zero-token settlement until reconciled.`
            : `Resumed channel #${channelId} without local voucher checkpoint or gateway usage verification; refusing zero-token settlement until reconciled.`;
      }
    }
  }

  private async recoverPendingOpenTx(
    opts: { allowNonOpen?: boolean } = {},
  ): Promise<bigint | null> {
    if (!this.pendingOpenTx) return null;
    const pendingTx = this.pendingOpenTx;
    const txHash = pendingTx.txHash;
    const wasBackedByLocalFile = this.pendingOpenBackedByLocalFile;
    const lookup = await this.stellar.lookupOpenChannelTx(txHash);
    if (lookup.status === "SUCCESS") {
      const recoveredId = lookup.value;
      const ch = await this.stellar.getChannel(recoveredId, this.clientKeypair.publicKey());
      const rejectRecovery = (reason: string, retireCandidate = false): never => {
        if (retireCandidate) {
          this.clearPendingOpenTx();
        } else {
          releaseLiveOpenClaimOnly(this.sessionId, txHash);
          this.pendingOpenTx = null;
          this.explicitResumeOpen = false;
          this.pendingOpenBackedByLocalFile = false;
        }
        throw new Error(reason);
      };

      if (ch.client && ch.client !== this.clientKeypair.publicKey()) {
        rejectRecovery(
          `Recovered channel #${recoveredId} belongs to client ${ch.client}, not configured wallet ${this.clientKeypair.publicKey()}.`,
        );
      }
      if (ch.provider && ch.provider !== this.providerAddress) {
        rejectRecovery(
          `Recovered channel #${recoveredId} provider ${ch.provider} does not match ${this.providerAddress}.`,
        );
      }
      if (ch.token && ch.token !== this.stellar.config.nativeXlmSacId) {
        rejectRecovery(
          `Recovered channel #${recoveredId} token contract ${ch.token} does not match configured token ${this.stellar.config.nativeXlmSacId}.`,
        );
      }
      if (typeof ch.modelSlot === "number" && ch.modelSlot !== this.modelSlot) {
        rejectRecovery(
          `Recovered channel #${recoveredId} model slot #${ch.modelSlot} does not match provider slot #${this.modelSlot}.`,
        );
      }
      if (
        typeof ch.pricePerToken === "bigint" &&
        ch.pricePerToken > 0n &&
        ch.pricePerToken !== this.pricePerTokenStroops
      ) {
        rejectRecovery(
          `Recovered channel #${recoveredId} price ${ch.pricePerToken} stroops/tok does not match ${this.pricePerTokenStroops} stroops/tok.`,
        );
      }
      if (typeof ch.deposit !== "bigint" || ch.deposit <= 0n) {
        rejectRecovery(`Recovered channel #${recoveredId} returned an invalid deposit (${String(ch.deposit)}).`);
      }
      if (!opts.allowNonOpen && ch.status !== "Open") {
        let resumableActiveDispute = false;
        if (ch.status === "ClosingPending") {
          try {
            const cp = loadChannelCheckpoint(this.channelOwnerKey(recoveredId));
            resumableActiveDispute = Boolean(cp?.activeDispute);
          } catch {
            // Let restoreAccountingForRecoveredChannel surface corrupt checkpoints if needed
          }
        }
        if (!resumableActiveDispute) {
          const isTerminal =
            ch.status === "SettledHonest" ||
            ch.status === "VoidedFraudRefund" ||
            ch.status === "ExpiredRefunded";
          rejectRecovery(
            `Recovered channel #${recoveredId} is not Open (status: ${ch.status}).`,
            isTerminal,
          );
        }
      }

      try {
        await claimLiveChannel(
          this.channelOwnerKey(recoveredId),
          this.sessionId,
          recoveredId,
          lookup.txHash,
        );
      } catch (leaseErr) {
        rejectRecovery(leaseErr instanceof Error ? leaseErr.message : String(leaseErr));
      }

      const configuredDeposit = this.depositStroops;
      if (ch.deposit !== configuredDeposit) {
        this.depositStroops = ch.deposit;
        this.log(
          `Recovered channel #${recoveredId} on-chain deposit is ${formatStroopsToXlm(ch.deposit)} XLM (overrides configured budget ${formatStroopsToXlm(configuredDeposit)} XLM).`,
        );
      }

      this.channelId = recoveredId;
      this.openedTxHash = lookup.txHash;
      this.openedLedger = lookup.ledger;

      try {
        await this.restoreAccountingForRecoveredChannel(recoveredId, ch, wasBackedByLocalFile);
        this.persistChannelCheckpoint();
      } catch (restoreErr) {
        this.releaseChannelOwnership();
        this.channelId = null;
        this.openedTxHash = null;
        this.openedLedger = null;
        throw restoreErr;
      }

      this.clearPendingOpenTx();
      this.log(
        `Recovered opened Stellar Testnet channel #${recoveredId} (deposit ${formatStroopsToXlm(this.depositStroops)} XLM, tokens ${this.cumulativeTokens}, tx ${lookup.txHash})`,
      );
      return recoveredId;
    }
    if (lookup.status === "FAILED" || isProvenExpiredNonInclusion(lookup, pendingTx)) {
      this.clearPendingOpenTx();
      return null;
    }
    throw new SorobanCallError({
      message: `Previous open_channel transaction ${txHash} is still pending confirmation; retry later without opening a duplicate channel.`,
      contractLabel: "mpp-stream-channel",
      txHash,
      outcome: "unknown",
      submittedTx: pendingTx,
    });
  }

  async ensureOpen(): Promise<bigint> {
    if (this.lifecycle !== "open") {
      throw new SessionClosedError(this.lifecycle);
    }
    if (this.channelId !== null) {
      return this.channelId;
    }
    if (this.openPromise) {
      return this.openPromise;
    }
    this.openPromise = (async () => {
      if (this.noOnchain) {
        const mockId = BigInt(Math.floor(Math.random() * 1_000_000_000) + 1);
        this.channelId = mockId;
        this.log(
          `Opened offline mock channel #${mockId} (budget ${formatStroopsToXlm(this.depositStroops)} XLM, no on-chain txs)`,
        );
        return mockId;
      }

      // Recover an earlier open_channel submission whose broadcast/poll failed BEFORE authorizing a new tx.
      // When an explicit `--resume-open-tx` hash was supplied, NEVER fall back to funding a new channel.
      if (!this.pendingOpenTx && this.requestedResumeOpenTxHash) {
        const claimed = claimExplicitPendingOpen(this.requestedResumeOpenTxHash, this.sessionId);
        this.pendingOpenTx = claimed.tx;
        this.explicitResumeOpen = true;
        this.pendingOpenBackedByLocalFile = claimed.backedByLocalPendingFile;
      }
      if (this.pendingOpenTx) {
        const recoveredId = await this.recoverPendingOpenTx({ allowNonOpen: false });
        if (recoveredId !== null) {
          return recoveredId;
        }
        if (this.requestedResumeOpenTxHash) {
          throw new Error(
            `Explicitly requested opening transaction ${this.requestedResumeOpenTxHash} did not produce an open channel; refusing to fund a new channel automatically.`,
          );
        }
      }

      this.log(
        `Opening Stellar MPP channel (${formatStroopsToXlm(this.depositStroops)} XLM, slot #${this.modelSlot})...`,
      );
      try {
        const opened = await this.stellar.openChannel({
          clientSigner: this.clientKeypair,
          providerAddress: this.providerAddress,
          modelSlot: this.modelSlot,
          depositStroops: this.depositStroops,
          pricePerTokenStroops: this.pricePerTokenStroops,
          onSubmitted: (txHash, meta) => {
            this.recordPendingOpenTx(meta ?? fallbackSubmittedTx(txHash));
          },
        });
        await claimLiveChannel(
          this.channelOwnerKey(opened.channelId),
          this.sessionId,
          opened.channelId,
          opened.txHash,
        );
        this.channelId = opened.channelId;
        this.openedTxHash = opened.txHash;
        this.openedLedger = opened.ledger;
        try {
          this.persistChannelCheckpoint();
        } catch (cpErr) {
          this.releaseChannelOwnership();
          this.channelId = null;
          this.openedTxHash = null;
          this.openedLedger = null;
          throw cpErr;
        }
        this.clearPendingOpenTx();
        this.log(`Opened Stellar Testnet channel #${opened.channelId} (tx ${opened.txHash})`);
        return opened.channelId;
      } catch (err) {
        if (isDefinitiveTxFailure(err)) {
          this.clearPendingOpenTx();
        } else if (!this.pendingOpenTx) {
          const maybeTx = extractSubmittedTxFromError(err);
          if (maybeTx) {
            this.recordPendingOpenTx(maybeTx);
          }
        }
        throw err;
      }
    })();
    try {
      return await this.openPromise;
    } finally {
      this.openPromise = null;
    }
  }

  private commitPendingFinalVoucherCandidate(): void {
    const cand = this.pendingFinalVoucherCandidate;
    if (!cand) return;
    this.cumulativeTokens = cand.voucher.cumulativeTokens;
    this.cumulativeAmountStroops = cand.voucher.cumulativeAmountStroops;
    this.latestFinalVoucher = cand.voucher;
    if (!this.turns.some((t) => t.streamId === cand.turn.streamId)) {
      this.turns.push(cand.turn);
      this.turns.sort((a, b) => a.turnIndex - b.turnIndex);
    }
    this.persistedTurnsCount = Math.max(this.persistedTurnsCount, this.turns.length);
    this.pendingFinalVoucherCandidate = null;
    this.inFlightTurn = null;
    this.desyncedReason = null;
    this.unreconciledPriorUsage = false;
    this.persistChannelCheckpointBestEffort();
  }

  /**
   * Reconcile a pending final voucher against an already-advanced on-chain channel claim
   * (`ClosingPending` / `SettledHonest` / `VoidedFraudRefund`) without posting a new voucher
   * to a settled or closing channel, falling back to read-only gateway inspection if needed.
   */
  private async reconcilePendingFinalVoucherAgainstChannel(
    onChainChannel: StreamChannelRecord | null,
  ): Promise<void> {
    const cand = this.pendingFinalVoucherCandidate;
    if (!cand) return;

    const channelMatchesCandidate =
      onChainChannel !== null &&
      typeof onChainChannel.claimedTokens === "bigint" &&
      typeof onChainChannel.claimedAmount === "bigint" &&
      onChainChannel.claimedTokens === cand.voucher.cumulativeTokens &&
      onChainChannel.claimedAmount === cand.voucher.cumulativeAmountStroops &&
      (typeof onChainChannel.voucherSeq !== "bigint" ||
        onChainChannel.voucherSeq === 0n ||
        onChainChannel.voucherSeq === cand.voucher.voucherSeq);

    if (channelMatchesCandidate) {
      this.commitPendingFinalVoucherCandidate();
      return;
    }

    // Read-only gateway check (never POST a new voucher to a closing or settled channel).
    try {
      const bundle = await fetchMppDisputeBundle(this.providerUrl, cand.voucher.streamId);
      const lv = (bundle.latest_voucher ?? null) as Record<string, unknown> | null;
      const matchesGateway =
        lv !== null &&
        Number(lv.channel_id) === Number(cand.voucher.channelId) &&
        Number(lv.voucher_seq) === Number(cand.voucher.voucherSeq) &&
        Number(lv.cumulative_tokens) === Number(cand.voucher.cumulativeTokens) &&
        Number(lv.cumulative_amount_stroops) === Number(cand.voucher.cumulativeAmountStroops) &&
        String(lv.trace_root_hex ?? "").toLowerCase() === cand.voucher.traceRootHex.toLowerCase() &&
        String(lv.response_hash_hex ?? "").toLowerCase() === cand.voucher.responseHashHex.toLowerCase() &&
        String(lv.client_sig_hex ?? "").toLowerCase() === cand.voucher.signatureHex.toLowerCase() &&
        lv.verified_ed25519 === true;
      if (matchesGateway) {
        this.commitPendingFinalVoucherCandidate();
        return;
      }
    } catch {
      // Preserve known on-chain settlement even if the gateway is offline.
    }

    // On a terminal settled/refunded channel where on-chain claim did not include the lost
    // candidate voucher, no later voucher can ever be accepted, so clear the dangling flag.
    if (
      onChainChannel !== null &&
      (onChainChannel.status === "SettledHonest" ||
        onChainChannel.status === "VoidedFraudRefund" ||
        onChainChannel.status === "ExpiredRefunded") &&
      (onChainChannel.status !== "SettledHonest" ||
        (typeof onChainChannel.claimedTokens === "bigint" &&
          onChainChannel.claimedTokens <= this.cumulativeTokens))
    ) {
      this.pendingFinalVoucherCandidate = null;
      this.inFlightTurn = null;
      this.desyncedReason = null;
    }
  }

  /**
   * Reconcile a signed final voucher whose HTTP acknowledgment was lost by inspecting the
   * gateway's recorded `latest_voucher` (or re-submitting the identical signed candidate if
   * the gateway never received it). Prevents stale or zero-token settlement after a paid turn.
   */
  private async reconcilePendingFinalVoucher(): Promise<void> {
    const cand = this.pendingFinalVoucherCandidate;
    if (!cand) return;

    let bundle: MppDisputeBundle;
    try {
      bundle = await fetchMppDisputeBundle(this.providerUrl, cand.voucher.streamId);
    } catch (bundleErr) {
      const msg = bundleErr instanceof Error ? bundleErr.message : String(bundleErr);
      if (msg.includes("HTTP 404")) {
        // Stream history vanished (gateway restarted): fall back to channel-level reconciliation.
        const gw = await fetchMppChannelStatus(this.providerUrl, cand.voucher.channelId);
        if (!gw.exists && this.isVerifiedFinalSignedVoucher(cand.voucher)) {
          this.commitPendingFinalVoucherCandidate();
          return;
        }
        const lv = (gw.latest_voucher ?? null) as Record<string, unknown> | null;
        const gwMatches =
          gw.exists &&
          lv !== null &&
          Number(lv.channel_id) === Number(cand.voucher.channelId) &&
          Number(lv.voucher_seq) === Number(cand.voucher.voucherSeq) &&
          Number(lv.cumulative_tokens) === Number(cand.voucher.cumulativeTokens) &&
          Number(lv.cumulative_amount_stroops) === Number(cand.voucher.cumulativeAmountStroops) &&
          String(lv.trace_root_hex ?? "").toLowerCase() === cand.voucher.traceRootHex.toLowerCase() &&
          String(lv.response_hash_hex ?? "").toLowerCase() === cand.voucher.responseHashHex.toLowerCase() &&
          String(lv.client_sig_hex ?? "").toLowerCase() === cand.voucher.signatureHex.toLowerCase() &&
          lv.verified_ed25519 === true;
        if (gwMatches) {
          this.commitPendingFinalVoucherCandidate();
          return;
        }
      }
      throw bundleErr;
    }

    const lv = (bundle.latest_voucher ?? null) as Record<string, unknown> | null;
    const matchesCandidate =
      lv !== null &&
      Number(lv.channel_id) === Number(cand.voucher.channelId) &&
      Number(lv.voucher_seq) === Number(cand.voucher.voucherSeq) &&
      Number(lv.cumulative_tokens) === Number(cand.voucher.cumulativeTokens) &&
      Number(lv.cumulative_amount_stroops) === Number(cand.voucher.cumulativeAmountStroops) &&
      String(lv.trace_root_hex ?? "").toLowerCase() === cand.voucher.traceRootHex.toLowerCase() &&
      String(lv.response_hash_hex ?? "").toLowerCase() === cand.voucher.responseHashHex.toLowerCase() &&
      String(lv.client_sig_hex ?? "").toLowerCase() === cand.voucher.signatureHex.toLowerCase() &&
      lv.verified_ed25519 === true;

    if (matchesCandidate) {
      this.commitPendingFinalVoucherCandidate();
      return;
    }

    const gatewaySeq = lv && lv.voucher_seq !== undefined ? Number(lv.voucher_seq) : 0;
    if (gatewaySeq < Number(cand.voucher.voucherSeq)) {
      await postMppVoucher(this.providerUrl, {
        stream_id: cand.voucher.streamId,
        channel_id: Number(cand.voucher.channelId),
        voucher_seq: Number(cand.voucher.voucherSeq),
        cumulative_tokens: Number(cand.voucher.cumulativeTokens),
        cumulative_amount_stroops: Number(cand.voucher.cumulativeAmountStroops),
        trace_root_hex: cand.voucher.traceRootHex,
        response_hash_hex: cand.voucher.responseHashHex,
        client_sig_hex: cand.voucher.signatureHex,
      });
      this.commitPendingFinalVoucherCandidate();
      return;
    }

    throw new Error(
      `Gateway latest_voucher (seq=${gatewaySeq}) disagrees with signed candidate voucher (seq=${cand.voucher.voucherSeq}, tokens=${cand.voucher.cumulativeTokens}).`,
    );
  }

  /**
   * Reconcile a submitted or confirmed on-chain top-up whose confirmation poll failed, readback
   * was stale, or gateway sync failed, without submitting another on-chain transaction.
   */
  private async syncGatewayDepositIfPresent(
    channelId: bigint,
    depositStroops: bigint,
  ): Promise<{ synced: boolean }> {
    try {
      await topUpMppChannel(this.providerUrl, Number(channelId), Number(depositStroops));
      return { synced: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("HTTP 404")) {
        try {
          const gw = await fetchMppChannelStatus(this.providerUrl, channelId);
          if (!gw.exists) {
            // Fresh/restarted gateway has no stale lower deposit cached; next stream will
            // register the channel directly with depositStroops + prior_voucher.
            return { synced: false };
          }
        } catch {
          // Status check failed; surface original sync error below
        }
      }
      throw err;
    }
  }

  private async reconcilePendingTopUp(
    opts: { allowClearIfExpired?: boolean; acknowledge?: boolean } = {},
  ): Promise<SessionTopUpResult | null> {
    const allowClearIfExpired = Boolean(opts.allowClearIfExpired);
    const acknowledge = opts.acknowledge ?? true;
    const pending = this.pendingTopUpReconciliation;
    if (!pending) return null;
    if (this.channelId === null) {
      throw new Error("Pending top-up reconciliation has no channel ID.");
    }

    if (!pending.txConfirmed && pending.txHash && pending.txSubmittedViaRpc && !this.noOnchain) {
      let lookup;
      try {
        lookup = await this.stellar.lookupTopUpTx(pending.txHash);
      } catch (err) {
        throw new TopUpSyncError(
          `Unable to look up submitted top_up tx ${pending.txHash}: ${err instanceof Error ? err.message : String(err)}. Retry sync without submitting another top_up.`,
          pending.txHash,
          null,
          pending.expectedMinDepositStroops,
        );
      }
      if (lookup.status === "FAILED") {
        this.pendingTopUpReconciliation = null;
        this.persistChannelCheckpointBestEffort();
        throw new Error(
          `Previous top_up transaction ${pending.txHash} failed on-chain (${lookup.detail}); no deposit was added.`,
        );
      }
      if (lookup.status === "NOT_FOUND") {
        if (isProvenExpiredNonInclusion(lookup, pending.submittedTx)) {
          this.pendingTopUpReconciliation = null;
          this.persistChannelCheckpointBestEffort();
          if (allowClearIfExpired) {
            return null;
          }
          throw new Error(
            `Previous top_up transaction ${pending.txHash} expired without ledger inclusion; no deposit was added.`,
          );
        }
        throw new TopUpSyncError(
          `Submitted top_up tx ${pending.txHash} is still pending ledger confirmation. Retry sync without submitting another top_up.`,
          pending.txHash,
          null,
          pending.expectedMinDepositStroops,
        );
      }
      pending.txConfirmed = true;
      this.persistChannelCheckpointBestEffort();
    }

    if (!pending.ledgerConfirmedReadback && !this.noOnchain) {
      let ch: StreamChannelRecord;
      try {
        ch = await this.stellar.getChannel(this.channelId, this.clientKeypair.publicKey());
      } catch (err) {
        throw new TopUpSyncError(
          `Unable to read back confirmed on-chain top-up${pending.txHash ? ` (tx ${pending.txHash})` : ""}: ${err instanceof Error ? err.message : String(err)}. Retry sync without submitting another top_up.`,
          pending.txHash,
          pending.txConfirmed ? pending.expectedMinDepositStroops : null,
          pending.expectedMinDepositStroops,
        );
      }
      if (ch.deposit < pending.expectedMinDepositStroops) {
        throw new TopUpSyncError(
          `On-chain channel deposit readback (${ch.deposit}) has not yet reflected confirmed top-up (expected >= ${pending.expectedMinDepositStroops}${pending.txHash ? `, tx ${pending.txHash}` : ""}). Retry sync without submitting another top_up.`,
          pending.txHash,
          pending.txConfirmed ? pending.expectedMinDepositStroops : null,
          pending.expectedMinDepositStroops,
        );
      }
      this.depositStroops = ch.deposit;
      pending.expectedMinDepositStroops = ch.deposit;
      pending.txConfirmed = true;
      pending.ledgerConfirmedReadback = true;
      this.persistChannelCheckpointBestEffort();
    }

    const hasPriorTurns =
      this.turns.length > 0 || this.persistedTurnsCount > 0 || this.cumulativeTokens > 0n;
    let gatewaySynced = pending.gatewaySynced;
    if (hasPriorTurns && !pending.gatewaySynced) {
      try {
        const res = await this.syncGatewayDepositIfPresent(this.channelId, this.depositStroops);
        gatewaySynced = res.synced;
      } catch (err) {
        throw new TopUpSyncError(
          `Retry gateway sync failed for confirmed on-chain top-up (deposit ${formatStroopsToXlm(this.depositStroops)} XLM${pending.txHash ? `, tx ${pending.txHash}` : ""}): ${err instanceof Error ? err.message : String(err)}.`,
          pending.txHash,
          this.depositStroops,
        );
      }
      pending.gatewaySynced = gatewaySynced;
    }

    if (acknowledge) {
      this.recordCompletedTopUpOperation(pending.operationId, {
        txHash: pending.txHash,
        extraStroops: pending.extraStroops.toString(),
        newDepositStroops: this.depositStroops.toString(),
        gatewaySynced: hasPriorTurns && gatewaySynced,
      });
      this.pendingTopUpReconciliation = null;
    }
    this.persistChannelCheckpointBestEffort();
    return {
      channelId: this.channelId,
      extraStroops: 0n,
      newDepositStroops: this.depositStroops,
      txHash: pending.txHash,
      gatewaySynced: hasPriorTurns && gatewaySynced,
      retriedSyncOnly: true,
    };
  }

  private applyFreshDepositFromChannel(ch: StreamChannelRecord | null): void {
    if (!ch || typeof ch.deposit !== "bigint" || ch.deposit <= 0n) {
      return;
    }
    let updated = false;
    if (ch.deposit > this.depositStroops) {
      this.depositStroops = ch.deposit;
      updated = true;
    }
    if (
      this.pendingTopUpReconciliation &&
      ch.deposit >= this.pendingTopUpReconciliation.expectedMinDepositStroops
    ) {
      const isClosingOrClosed =
        this.lifecycle === "closing" ||
        this.lifecycle === "closed" ||
        ch.status !== "Open";
      if (isClosingOrClosed) {
        this.pendingTopUpReconciliation = null;
        updated = true;
      } else {
        this.pendingTopUpReconciliation.expectedMinDepositStroops = ch.deposit;
        this.pendingTopUpReconciliation.txConfirmed = true;
        this.pendingTopUpReconciliation.ledgerConfirmedReadback = true;
        updated = true;
      }
    }
    if (updated) {
      this.persistChannelCheckpointBestEffort();
    }
  }

  private async reconcilePendingTopUpForClose(): Promise<void> {
    const pending = this.pendingTopUpReconciliation;
    if (!pending) return;

    if (!pending.txConfirmed && pending.txHash && pending.txSubmittedViaRpc && !this.noOnchain) {
      try {
        const lookup = await this.stellar.lookupTopUpTx(pending.txHash);
        if (lookup.status === "SUCCESS") {
          pending.txConfirmed = true;
          this.persistChannelCheckpointBestEffort();
        } else if (
          lookup.status === "FAILED" ||
          isProvenExpiredNonInclusion(lookup, pending.submittedTx)
        ) {
          this.pendingTopUpReconciliation = null;
          this.persistChannelCheckpointBestEffort();
          return;
        }
      } catch {
        // Keep pending state when lookup is unavailable.
      }
    }

    if (
      this.pendingTopUpReconciliation?.txConfirmed &&
      this.pendingTopUpReconciliation.expectedMinDepositStroops > this.depositStroops
    ) {
      this.depositStroops = this.pendingTopUpReconciliation.expectedMinDepositStroops;
    }
  }

  private applyTerminalOnChainChannel(ch: StreamChannelRecord, txHash: string | null = null): boolean {
    this.applyFreshDepositFromChannel(ch);
    const deposit = typeof ch.deposit === "bigint" && ch.deposit > 0n ? ch.deposit : this.depositStroops;
    if (ch.status === "SettledHonest") {
      const paid = typeof ch.claimedAmount === "bigint" ? ch.claimedAmount : this.cumulativeAmountStroops;
      const refund = deposit > paid ? deposit - paid : 0n;
      this.pendingTopUpReconciliation = null;
      this.settledSummary = {
        state: "settled_honest",
        settledOnChain: true,
        paidStroops: paid,
        refundStroops: refund,
        txHash,
        channel: ch,
        expiryLedger: ch.expiryLedger,
      };
      this.deletePersistedChannelCheckpoint();
      return true;
    }
    if (ch.status === "VoidedFraudRefund") {
      this.pendingTopUpReconciliation = null;
      this.settledSummary = {
        state: "settled_fraud_refund",
        settledOnChain: true,
        paidStroops: 0n,
        refundStroops: deposit,
        txHash,
        channel: ch,
        expiryLedger: ch.expiryLedger,
      };
      this.deletePersistedChannelCheckpoint();
      return true;
    }
    if (ch.status === "ExpiredRefunded") {
      this.pendingTopUpReconciliation = null;
      this.settledSummary = {
        state: "expired_refunded",
        settledOnChain: true,
        paidStroops: 0n,
        refundStroops: deposit,
        txHash,
        channel: ch,
        expiryLedger: ch.expiryLedger,
      };
      this.deletePersistedChannelCheckpoint();
      return true;
    }
    return false;
  }

  /** Serialize channel turns so monotonic `voucher_seq` and token counts never race. */
  async runTurn(
    req: SessionTurnRequest,
    callbacks: SessionTurnCallbacks = {},
  ): Promise<SessionTurnResult> {
    if (this.lifecycle !== "open") {
      throw new SessionClosedError(
        this.lifecycle,
        `MPP payment channel is ${this.lifecycle}; cannot start a new turn.`,
      );
    }
    if (this.desyncedReason && !this.pendingFinalVoucherCandidate) {
      throw new Error(`MPP channel accounting is out of sync: ${this.desyncedReason}`);
    }
    return this.enqueue(() => this.executeTurn(req, callbacks));
  }

  private async executeTurn(
    req: SessionTurnRequest,
    callbacks: SessionTurnCallbacks,
  ): Promise<SessionTurnResult> {
    this.flushPendingCheckpointIfDirty();
    if (this.lifecycle !== "open") {
      throw new SessionClosedError(
        this.lifecycle,
        `MPP payment channel is ${this.lifecycle}; cannot start a new turn.`,
      );
    }
    if (this.pendingFinalVoucherCandidate) {
      await this.reconcilePendingFinalVoucher();
    }
    if (this.desyncedReason) {
      throw new Error(`MPP channel accounting is out of sync: ${this.desyncedReason}`);
    }
    if (!req.messages || req.messages.length === 0) {
      throw new Error("At least one chat message is required.");
    }
    if (req.maxTokens !== undefined) {
      if (
        typeof req.maxTokens !== "number" ||
        !Number.isInteger(req.maxTokens) ||
        req.maxTokens < 1 ||
        req.maxTokens > 2048
      ) {
        throw new Error(
          `Invalid maxTokens (${String(req.maxTokens)}): must be an integer between 1 and 2048.`,
        );
      }
    }

    // 1. Client-side Secret & PII Guard across every message
    const allowSensitive = req.allowSensitive ?? this.allowSensitive;
    if (!allowSensitive) {
      const combined = req.messages.map((m) => m.content).join("\n");
      const scan = scanPromptForSecrets(combined);
      if (!scan.safe) {
        throw new PrivacyGuardError(scan);
      }
    }

    // 2. Ensure budget covers at least 1 token (reconciling on-chain/gateway state for an
    // unacknowledged top-up WITHOUT consuming the caller's top-up retry acknowledgment).
    if (this.pendingTopUpReconciliation) {
      await this.reconcilePendingTopUp({ allowClearIfExpired: true, acknowledge: false });
    }
    const currentRemaining = this.depositStroops - this.cumulativeAmountStroops;
    if (currentRemaining < this.pricePerTokenStroops) {
      throw new ChannelBudgetError(currentRemaining > 0n ? currentRemaining : 0n, this.pricePerTokenStroops);
    }

    // 3. Ensure channel is open, then re-check any state restored by lazy recovery before streaming.
    const channelId = await this.ensureOpen();
    if (this.lifecycle !== "open") {
      throw new SessionClosedError(
        this.lifecycle,
        `MPP payment channel is ${this.lifecycle}; cannot start a new turn.`,
      );
    }
    if (this.pendingFinalVoucherCandidate) {
      await this.reconcilePendingFinalVoucher();
    }
    if (this.desyncedReason) {
      throw new Error(`MPP channel accounting is out of sync: ${this.desyncedReason}`);
    }
    if (this.pendingTopUpReconciliation) {
      await this.reconcilePendingTopUp({ allowClearIfExpired: true, acknowledge: false });
    }
    const postOpenRemaining = this.depositStroops - this.cumulativeAmountStroops;
    if (postOpenRemaining < this.pricePerTokenStroops) {
      throw new ChannelBudgetError(
        postOpenRemaining > 0n ? postOpenRemaining : 0n,
        this.pricePerTokenStroops,
      );
    }

    const requestedMax = req.maxTokens ?? this.defaultMaxTokens;
    const maxAffordable = Number(postOpenRemaining / this.pricePerTokenStroops);
    const maxNewTokens = Math.min(requestedMax, maxAffordable);
    const simulateFraud = req.simulateFraud ?? this.defaultSimulateFraud;
    const priorTokensBig = this.cumulativeTokens;
    const priorTokens = Number(priorTokensBig);

    let activeStreamId: string | null = null;
    let clientAborted = false;
    let stopSent = false;
    let observedTurnTokens = 0;
    const integrityState: { error: VoucherIntegrityError | null } = { error: null };
    let voucherPostChain: Promise<void> = Promise.resolve();
    const ackedVoucherSeqs = new Set<number>();
    const failedInterimVouchers: Array<{ voucher: SignedFinalVoucher; error: Error }> = [];
    const streamedChunks: string[] = [];

    // Separate internal abort controller so client disconnect triggers graceful `/stop`
    // while keeping the SSE reader open until the gateway sends its partial receipt.
    const upstreamAbort = new AbortController();
    let drainTimer: ReturnType<typeof setTimeout> | null = null;

    const triggerGracefulStop = () => {
      if (stopSent) return;
      if (activeStreamId) {
        stopSent = true;
        void stopMppStream(this.providerUrl, activeStreamId).catch(() => undefined);
      }
      if (!drainTimer) {
        drainTimer = setTimeout(() => {
          upstreamAbort.abort();
        }, CANCEL_RECEIPT_DRAIN_TIMEOUT_MS);
        drainTimer.unref?.();
      }
    };

    const onClientAbort = () => {
      clientAborted = true;
      triggerGracefulStop();
    };

    if (req.signal) {
      if (req.signal.aborted) {
        throw new Error("Request aborted before streaming started.");
      }
      req.signal.addEventListener("abort", onClientAbort, { once: true });
    }

    const enqueueVoucher = (
      streamId: string,
      cumTokens: bigint,
      cumAmount: bigint,
      traceRootHex: string,
      responseHashHex: string,
    ): Promise<SignedFinalVoucher> => {
      this.voucherSeq += 1n;
      const seq = this.voucherSeq;
      const signed = signVoucher(this.clientKeypair, {
        channelId,
        voucherSeq: seq,
        cumulativeTokens: cumTokens,
        cumulativeAmount: cumAmount,
        traceRootHex,
        responseHashHex,
      });

      const record: SignedFinalVoucher = {
        streamId,
        channelId,
        voucherSeq: seq,
        cumulativeTokens: cumTokens,
        cumulativeAmountStroops: cumAmount,
        traceRootHex: signed.traceRootHex,
        responseHashHex: signed.responseHashHex,
        signatureHex: signed.signatureHex,
      };

      const task = voucherPostChain.then(async () => {
        const prevInterimSeq = this.inFlightTurn?.highestInterimVoucherSeq ?? null;
        const prevInterimTokens = this.inFlightTurn?.highestInterimTokens ?? null;
        const prevInterimAmount = this.inFlightTurn?.highestInterimAmountStroops ?? null;
        if (this.inFlightTurn) {
          this.inFlightTurn.highestInterimVoucherSeq = seq.toString();
          this.inFlightTurn.highestInterimTokens = cumTokens.toString();
          this.inFlightTurn.highestInterimAmountStroops = cumAmount.toString();
        }
        try {
          this.persistChannelCheckpoint();
        } catch (persistErr) {
          if (this.inFlightTurn) {
            this.inFlightTurn.highestInterimVoucherSeq = prevInterimSeq;
            this.inFlightTurn.highestInterimTokens = prevInterimTokens;
            this.inFlightTurn.highestInterimAmountStroops = prevInterimAmount;
          }
          throw persistErr;
        }
        await postMppVoucher(this.providerUrl, {
          stream_id: streamId,
          channel_id: Number(channelId),
          voucher_seq: Number(seq),
          cumulative_tokens: Number(cumTokens),
          cumulative_amount_stroops: Number(cumAmount),
          trace_root_hex: signed.traceRootHex,
          response_hash_hex: signed.responseHashHex,
          client_sig_hex: signed.signatureHex,
        });
      });

      voucherPostChain = task.catch((err) => {
        failedInterimVouchers.push({
          voucher: record,
          error: err instanceof Error ? err : new Error(String(err)),
        });
      });

      return task.then(() => record);
    };

    const priorVoucherPayload =
      priorTokensBig > 0n &&
      this.latestFinalVoucher !== null &&
      this.latestFinalVoucher.cumulativeTokens === priorTokensBig &&
      this.latestFinalVoucher.traceRootHex.toLowerCase() !== ZERO_HASH_32_HEX &&
      this.latestFinalVoucher.responseHashHex.toLowerCase() !== ZERO_HASH_32_HEX
        ? {
            voucher_seq: Number(this.latestFinalVoucher.voucherSeq),
            cumulative_tokens: Number(this.latestFinalVoucher.cumulativeTokens),
            cumulative_amount_stroops: Number(this.latestFinalVoucher.cumulativeAmountStroops),
            trace_root_hex: this.latestFinalVoucher.traceRootHex,
            response_hash_hex: this.latestFinalVoucher.responseHashHex,
            client_sig_hex: this.latestFinalVoucher.signatureHex,
          }
        : undefined;

    // Durably mark this turn as in-flight BEFORE requesting delivery from the provider so an
    // interrupted stream or crash after an interim voucher can never settle at zero even if
    // gateway history is offline or wiped. Roll back in-memory state if the pre-stream write fails.
    const prevInFlightBeforeStream = this.inFlightTurn;
    this.inFlightTurn = {
      startedAtMs: Date.now(),
      priorCumulativeTokens: priorTokensBig.toString(),
      priorVoucherSeq: this.voucherSeq.toString(),
      highestInterimVoucherSeq: null,
      highestInterimTokens: null,
      highestInterimAmountStroops: null,
    };
    try {
      this.persistChannelCheckpoint();
    } catch (persistErr) {
      this.inFlightTurn = prevInFlightBeforeStream;
      throw persistErr;
    }

    try {
      const streamRes = await streamMppInference(
        this.providerUrl,
        {
          messages: req.messages,
          channelId: Number(channelId),
          clientEd25519PkHex: this.clientEd25519PkHex,
          depositStroops: Number(this.depositStroops),
          expectedPriorChannelTokens: priorTokens,
          priorVoucher: priorVoucherPayload,
          pricePerTokenStroops: Number(this.pricePerTokenStroops),
          maxNewTokens,
          simulateFraud,
          fraudLayer: req.fraudLayer ?? this.defaultFraudLayer,
          fraudRow: req.fraudRow ?? this.defaultFraudRow,
          fraudDeltaQ10: req.fraudDelta ?? this.defaultFraudDelta,
          voucherCadenceTokens: this.cadence,
          strictVouchers: this.strictVouchers,
          signal: upstreamAbort.signal,
        },
        {
          onMeta: (m) => {
            activeStreamId = m.stream_id;
            if (clientAborted) {
              triggerGracefulStop();
            } else {
              callbacks.onStreamId?.(m.stream_id, channelId);
            }
          },
          onToken: (t) => {
            if (integrityState.error) return;
            if (!activeStreamId) activeStreamId = t.stream_id;
            observedTurnTokens += 1;

            const expectedCumTokens = priorTokensBig + BigInt(observedTurnTokens);
            const expectedCumAmount = expectedCumTokens * this.pricePerTokenStroops;

            if (observedTurnTokens > maxNewTokens) {
              integrityState.error = new VoucherIntegrityError(
                `Provider emitted ${observedTurnTokens} tokens, exceeding turn cap ${maxNewTokens}.`,
              );
              triggerGracefulStop();
              upstreamAbort.abort();
              return;
            }
            if (
              t.turn_tokens !== undefined &&
              (!Number.isSafeInteger(t.turn_tokens) || t.turn_tokens !== observedTurnTokens)
            ) {
              integrityState.error = new VoucherIntegrityError(
                `Inconsistent turn_tokens from provider: reported ${t.turn_tokens}, observed ${observedTurnTokens}.`,
              );
              upstreamAbort.abort();
              return;
            }
            let reportedTokCum: bigint;
            let reportedTokAmt: bigint;
            try {
              reportedTokCum = parseNonNegBigInt(t.cumulative_tokens, "cumulative_tokens");
              reportedTokAmt = parseNonNegBigInt(
                t.cumulative_amount_stroops,
                "cumulative_amount_stroops",
              );
            } catch (parseErr) {
              integrityState.error =
                parseErr instanceof VoucherIntegrityError
                  ? parseErr
                  : new VoucherIntegrityError(String(parseErr));
              upstreamAbort.abort();
              return;
            }
            if (reportedTokCum !== expectedCumTokens) {
              integrityState.error = new VoucherIntegrityError(
                `Inconsistent cumulative_tokens from provider: reported ${reportedTokCum}, expected ${expectedCumTokens}.`,
              );
              upstreamAbort.abort();
              return;
            }
            if (reportedTokAmt !== expectedCumAmount) {
              integrityState.error = new VoucherIntegrityError(
                `Inconsistent cumulative_amount_stroops from provider: reported ${reportedTokAmt}, expected ${expectedCumAmount}.`,
              );
              upstreamAbort.abort();
              return;
            }
            if (expectedCumAmount > this.depositStroops) {
              integrityState.error = new VoucherIntegrityError(
                `Provider token cost (${expectedCumAmount}) exceeds channel deposit (${this.depositStroops}).`,
              );
              upstreamAbort.abort();
              return;
            }

            streamedChunks.push(t.token_text);
            if (!clientAborted) {
              callbacks.onToken?.(t);
            }
            if (t.needs_voucher && activeStreamId) {
              void enqueueVoucher(
                activeStreamId,
                expectedCumTokens,
                expectedCumAmount,
                ZERO_HASH_32_HEX,
                ZERO_HASH_32_HEX,
              ).catch(() => undefined);
            }
          },
          onVoucherAck: (ack) => {
            if (ack.verified_ed25519) {
              ackedVoucherSeqs.add(ack.voucher_seq);
            }
            if (!clientAborted) {
              callbacks.onVoucherAck?.(ack);
            }
          },
        },
      );

      await voucherPostChain;

      if (integrityState.error) {
        if (observedTurnTokens > 0) {
          this.desyncedReason = integrityState.error.message;
        }
        throw integrityState.error;
      }

      if (streamRes.streamError) {
        if (observedTurnTokens > 0) {
          this.desyncedReason = `Upstream SSE error after ${observedTurnTokens} tokens (${streamRes.streamError.error})`;
        }
        throw new Error(
          `Provider SSE error (${streamRes.streamError.error}): ${streamRes.streamError.detail}`,
        );
      }

      const receipt = streamRes.receipt;
      if (!receipt) {
        if (failedInterimVouchers.length > 0) {
          if (observedTurnTokens > 0) {
            this.desyncedReason = `Off-chain voucher error before receipt after ${observedTurnTokens} tokens: ${failedInterimVouchers[0].error.message}`;
          }
          throw new Error(`Off-chain voucher error: ${failedInterimVouchers[0].error.message}`);
        }
        if (observedTurnTokens > 0) {
          this.desyncedReason = `Stream ended without a final Poseidon2 receipt after ${observedTurnTokens} tokens.`;
        }
        throw new Error("Stream ended without a final Poseidon2 receipt.");
      }

      // If any interim voucher POST dropped its HTTP response, reconcile against SSE voucher_ack
      // or the receipt/gateway record before failing; only fail on genuine state conflicts.
      const unackedInterim = failedInterimVouchers.filter(
        (entry) => !ackedVoucherSeqs.has(Number(entry.voucher.voucherSeq)),
      );
      if (unackedInterim.length > 0) {
        let latestVoucher = (receipt.latest_voucher ?? null) as Record<string, unknown> | null;
        if (!latestVoucher) {
          try {
            const b = await fetchMppDisputeBundle(this.providerUrl, receipt.stream_id);
            latestVoucher = (b.latest_voucher ?? null) as Record<string, unknown> | null;
          } catch {
            // Fall through: if gateway didn't record the interim voucher yet, final voucher supersedes it.
          }
        }
        if (latestVoucher) {
          const gwSeq = Number(latestVoucher.voucher_seq ?? 0);
          for (const entry of unackedInterim) {
            if (gwSeq === Number(entry.voucher.voucherSeq)) {
              const sigMatches =
                String(latestVoucher.client_sig_hex ?? "").toLowerCase() ===
                entry.voucher.signatureHex.toLowerCase();
              const tokMatches =
                Number(latestVoucher.cumulative_tokens) === Number(entry.voucher.cumulativeTokens);
              if (!sigMatches || !tokMatches || latestVoucher.verified_ed25519 !== true) {
                const err = new VoucherIntegrityError(
                  `Gateway latest_voucher conflicts with signed interim voucher seq=${entry.voucher.voucherSeq}.`,
                );
                this.desyncedReason = err.message;
                throw err;
              }
            }
          }
        }
      }

      // Strictly reconcile receipt totals against observed tokens, turn cap, and price BEFORE signing!
      const expectedCumTokens = priorTokensBig + BigInt(observedTurnTokens);
      const expectedCumAmount = expectedCumTokens * this.pricePerTokenStroops;
      const reportedCumTokens = parseNonNegBigInt(
        receipt.channel_cumulative_tokens ?? receipt.tokens_streamed,
        "receipt cumulative_tokens",
      );
      const reportedCumAmount = parseNonNegBigInt(
        receipt.channel_cumulative_amount_stroops ?? receipt.cumulative_amount_stroops,
        "receipt cumulative_amount_stroops",
      );

      if (observedTurnTokens > maxNewTokens) {
        const err = new VoucherIntegrityError(
          `Observed ${observedTurnTokens} tokens exceeds turn cap ${maxNewTokens}; refusing to sign settlement voucher.`,
        );
        this.desyncedReason = err.message;
        throw err;
      }
      if (receipt.turn_tokens !== undefined && receipt.turn_tokens !== observedTurnTokens) {
        const err = new VoucherIntegrityError(
          `Receipt turn_tokens (${receipt.turn_tokens}) does not match observed tokens (${observedTurnTokens}); refusing to sign settlement voucher.`,
        );
        this.desyncedReason = err.message;
        throw err;
      }
      if (reportedCumTokens !== expectedCumTokens) {
        const err = new VoucherIntegrityError(
          `Receipt cumulative_tokens (${reportedCumTokens}) does not match expected (${expectedCumTokens}); refusing to sign settlement voucher.`,
        );
        this.desyncedReason = err.message;
        throw err;
      }
      if (reportedCumAmount !== expectedCumAmount) {
        const err = new VoucherIntegrityError(
          `Receipt cumulative_amount_stroops (${reportedCumAmount}) does not match expected (${expectedCumAmount}); refusing to sign settlement voucher.`,
        );
        this.desyncedReason = err.message;
        throw err;
      }
      if (expectedCumAmount > this.depositStroops) {
        const err = new VoucherIntegrityError(
          `Receipt amount (${expectedCumAmount}) exceeds channel deposit (${this.depositStroops}); refusing to sign settlement voucher.`,
        );
        this.desyncedReason = err.message;
        throw err;
      }

      const finishReason: "stop" | "length" =
        receipt.finish_reason === "length"
          ? "length"
          : receipt.finish_reason === "stop"
            ? "stop"
            : !receipt.stopped && observedTurnTokens >= maxNewTokens
              ? "length"
              : "stop";

      // Sign and preserve the final settlement voucher candidate BEFORE posting to the gateway.
      // If the HTTP response drops after gateway acceptance, close() or a subsequent operation
      // reconciles against the gateway's latest_voucher instead of settling a stale or zero voucher.
      this.voucherSeq += 1n;
      const finalSeq = this.voucherSeq;
      const finalSigned = signVoucher(this.clientKeypair, {
        channelId,
        voucherSeq: finalSeq,
        cumulativeTokens: expectedCumTokens,
        cumulativeAmount: expectedCumAmount,
        traceRootHex: receipt.trace_root,
        responseHashHex: receipt.response_hash,
      });
      const finalVoucher: SignedFinalVoucher = {
        streamId: receipt.stream_id,
        channelId,
        voucherSeq: finalSeq,
        cumulativeTokens: expectedCumTokens,
        cumulativeAmountStroops: expectedCumAmount,
        traceRootHex: finalSigned.traceRootHex,
        responseHashHex: finalSigned.responseHashHex,
        signatureHex: finalSigned.signatureHex,
      };
      const tamperedFlag = Boolean(receipt.bait_and_switch_tampered);
      let cachedDisputeBundle: MppDisputeBundle | undefined;
      if (tamperedFlag) {
        try {
          cachedDisputeBundle = await fetchMppDisputeBundle(this.providerUrl, receipt.stream_id);
        } catch {
          // Non-fatal: disputeTurn() will retry live fetch if evidence could not be cached here.
        }
      }
      const maxExistingTurnIndex = this.turns.reduce((m, t) => Math.max(m, t.turnIndex), 0);
      const recorded: RecordedTurn = {
        turnIndex: Math.max(receipt.turn_index ?? 0, maxExistingTurnIndex + 1),
        streamId: receipt.stream_id,
        turnTokens: observedTurnTokens,
        cumulativeTokens: Number(expectedCumTokens),
        cumulativeAmountStroops: expectedCumAmount,
        traceRoot: receipt.trace_root,
        responseHash: receipt.response_hash,
        tokPerSec: receipt.tok_per_sec,
        elapsedMs: receipt.elapsed_ms,
        stopped: Boolean(receipt.stopped || clientAborted),
        finishReason,
        tampered: tamperedFlag,
        tamperedLayer: receipt.tampered_layer,
        tamperedRow: receipt.tampered_row,
        finalVoucher,
        ...(cachedDisputeBundle !== undefined ? { disputeBundle: cachedDisputeBundle } : {}),
      };

      this.pendingFinalVoucherCandidate = { voucher: finalVoucher, turn: recorded };
      const prevInFlightTurn = this.inFlightTurn;
      this.inFlightTurn = null;
      try {
        this.persistChannelCheckpoint();
      } catch (persistErr) {
        this.inFlightTurn = prevInFlightTurn;
        const detail = persistErr instanceof Error ? persistErr.message : String(persistErr);
        this.desyncedReason = `Failed to persist pending final voucher checkpoint before posting (stream ${receipt.stream_id}, seq=${finalSeq}, cumulative_tokens=${expectedCumTokens}): ${detail}`;
        throw persistErr;
      }
      try {
        await postMppVoucher(this.providerUrl, {
          stream_id: receipt.stream_id,
          channel_id: Number(channelId),
          voucher_seq: Number(finalSeq),
          cumulative_tokens: Number(expectedCumTokens),
          cumulative_amount_stroops: Number(expectedCumAmount),
          trace_root_hex: finalSigned.traceRootHex,
          response_hash_hex: finalSigned.responseHashHex,
          client_sig_hex: finalSigned.signatureHex,
        });
      } catch (postErr) {
        const msg = postErr instanceof Error ? postErr.message : String(postErr);
        this.desyncedReason = `Final voucher acknowledgment lost for stream ${receipt.stream_id} (seq=${finalSeq}, cumulative_tokens=${expectedCumTokens}): ${msg}`;
        throw postErr;
      }

      this.pendingFinalVoucherCandidate = null;
      this.inFlightTurn = null;
      this.desyncedReason = null;
      this.cumulativeTokens = expectedCumTokens;
      this.cumulativeAmountStroops = expectedCumAmount;
      this.latestFinalVoucher = finalVoucher;
      this.turns.push(recorded);
      this.persistedTurnsCount = Math.max(this.persistedTurnsCount, this.turns.length);
      this.unreconciledPriorUsage = false;
      try {
        this.persistChannelCheckpoint();
      } catch (persistErr) {
        // The gateway already verified and acknowledged the signed voucher and in-memory state
        // is committed (while disk still holds the pre-POST candidate for crash safety).
        // Do not fail this completed paid turn or desync close(); retry the local commit later.
        this.pendingLocalCheckpointDirty = true;
        const detail = persistErr instanceof Error ? persistErr.message : String(persistErr);
        this.log(
          `[checkpoint] Warning: turn #${recorded.turnIndex} paid and acknowledged, but post-ack checkpoint write failed (will retry): ${detail}`,
        );
      }

      const fullText = receipt.answer_text || receipt.full_text || streamedChunks.join("");
      return { turn: recorded, receipt, fullText, abortedByClient: clientAborted };
    } catch (err) {
      if (
        observedTurnTokens === 0 &&
        this.pendingFinalVoucherCandidate === null &&
        this.inFlightTurn !== null &&
        this.inFlightTurn.highestInterimVoucherSeq === null
      ) {
        this.inFlightTurn = null;
        this.persistChannelCheckpointBestEffort();
      }
      if (integrityState.error) {
        if (observedTurnTokens > 0 && !this.desyncedReason) {
          this.desyncedReason = integrityState.error.message;
        }
        throw integrityState.error;
      }
      if (observedTurnTokens > 0 && !this.desyncedReason) {
        this.desyncedReason = `Stream aborted after ${observedTurnTokens} tokens before receiving a final receipt.`;
      }
      throw err;
    } finally {
      if (drainTimer) {
        clearTimeout(drainTimer);
      }
      if (req.signal) {
        req.signal.removeEventListener("abort", onClientAbort);
      }
    }
  }

  async topUp(
    extraXlm?: number | string,
    opts: { syncOnly?: boolean; operationId?: string } = {},
  ): Promise<SessionTopUpResult> {
    if (this.lifecycle !== "open") {
      throw new SessionClosedError(
        this.lifecycle,
        `Cannot top up a ${this.lifecycle} MPP channel.`,
      );
    }
    return this.enqueue(async () => {
      this.flushPendingCheckpointIfDirty();
      if (this.lifecycle !== "open") {
        throw new SessionClosedError(
          this.lifecycle,
          `Cannot top up a ${this.lifecycle} MPP channel.`,
        );
      }

      if (
        (opts.syncOnly || opts.operationId) &&
        this.channelId === null &&
        !this.noOnchain &&
        (this.pendingOpenTx || this.requestedResumeOpenTxHash)
      ) {
        await this.ensureOpen();
        if (this.lifecycle !== "open") {
          throw new SessionClosedError(
            this.lifecycle,
            `Cannot top up a ${this.lifecycle} MPP channel.`,
          );
        }
      }

      if (opts.operationId) {
        const completed = this.completedTopUpOperations.get(opts.operationId);
        if (completed && this.channelId !== null) {
          return {
            channelId: this.channelId,
            extraStroops: BigInt(completed.extraStroops),
            newDepositStroops: BigInt(completed.newDepositStroops),
            txHash: completed.txHash,
            gatewaySynced: completed.gatewaySynced,
            retriedSyncOnly: true,
          };
        }
      }

      // If a previous on-chain top-up confirmed and either readback was stale, gateway sync
      // failed, or the caller never received a 200 acknowledgment, reconcile and return it
      // without ever submitting a second on-chain top_up transaction. When an explicit new
      // `operationId` differs from the pending one, finish acknowledging the prior pending op
      // and then proceed with the intentional new deposit.
      if (this.pendingTopUpReconciliation) {
        const isDistinctIntentionalOp =
          !opts.syncOnly &&
          Boolean(opts.operationId) &&
          Boolean(this.pendingTopUpReconciliation.operationId) &&
          opts.operationId !== this.pendingTopUpReconciliation.operationId;
        const reconciled = await this.reconcilePendingTopUp({
          allowClearIfExpired: !opts.syncOnly,
          acknowledge: true,
        });
        if (reconciled && !isDistinctIntentionalOp) {
          return reconciled;
        }
      }

      if (opts.syncOnly) {
        throw new Error("No pending top-up sync to retry.");
      }

      if (extraXlm === undefined) {
        throw new Error("Top-up amount is required.");
      }
      const extraStroops = xlmToStroops(extraXlm);
      if (extraStroops <= 0n) {
        throw new Error("Top-up amount must be greater than 0 XLM.");
      }

      const channelId = await this.ensureOpen();
      if (this.lifecycle !== "open") {
        throw new SessionClosedError(
          this.lifecycle,
          `Cannot top up a ${this.lifecycle} MPP channel.`,
        );
      }
      if (opts.operationId) {
        const completed = this.completedTopUpOperations.get(opts.operationId);
        if (completed) {
          return {
            channelId,
            extraStroops: BigInt(completed.extraStroops),
            newDepositStroops: BigInt(completed.newDepositStroops),
            txHash: completed.txHash,
            gatewaySynced: completed.gatewaySynced,
            retriedSyncOnly: true,
          };
        }
      }
      if (this.pendingTopUpReconciliation) {
        const isDistinctIntentionalOp =
          Boolean(opts.operationId) &&
          Boolean(this.pendingTopUpReconciliation.operationId) &&
          opts.operationId !== this.pendingTopUpReconciliation.operationId;
        const reconciled = await this.reconcilePendingTopUp({
          allowClearIfExpired: true,
          acknowledge: true,
        });
        if (reconciled && !isDistinctIntentionalOp) {
          return reconciled;
        }
      }
      const expectedMinDeposit = this.depositStroops + extraStroops;
      const operationId = opts.operationId ?? null;
      let txHash: string | null = null;
      if (!this.noOnchain) {
        let res: { channel: StreamChannelRecord | null; txHash: string; ledger: number | null };
        let preBroadcastPersistErr: Error | null = null;
        try {
          res = await this.stellar.topUp({
            clientSigner: this.clientKeypair,
            channelId,
            extraDepositStroops: extraStroops,
            onSubmitted: (submittedHash, meta) => {
              // Persist submitted hash and envelope bounds durably BEFORE broadcasting to RPC.
              // If local persistence fails here, sendTransaction never executes: roll back
              // in-memory state and report the local persistence error directly.
              const prevPending = this.pendingTopUpReconciliation;
              this.pendingTopUpReconciliation = {
                operationId,
                txHash: submittedHash,
                submittedTx: meta ?? fallbackSubmittedTx(submittedHash),
                extraStroops,
                expectedMinDepositStroops: expectedMinDeposit,
                txConfirmed: false,
                txSubmittedViaRpc: true,
                ledgerConfirmedReadback: false,
                gatewaySynced: false,
              };
              try {
                this.persistChannelCheckpoint();
              } catch (persistErr) {
                this.pendingTopUpReconciliation = prevPending;
                preBroadcastPersistErr =
                  persistErr instanceof Error ? persistErr : new Error(String(persistErr));
                throw preBroadcastPersistErr;
              }
            },
          });
        } catch (err) {
          if (preBroadcastPersistErr) {
            throw preBroadcastPersistErr;
          }
          if (isDefinitiveTxFailure(err)) {
            this.pendingTopUpReconciliation = null;
            this.persistChannelCheckpointBestEffort();
            throw err;
          }
          const submittedTx =
            this.pendingTopUpReconciliation?.submittedTx ?? extractSubmittedTxFromError(err);
          const submittedHash =
            this.pendingTopUpReconciliation?.txHash ?? submittedTx?.txHash ?? null;
          if (submittedHash) {
            const viaRpc = this.pendingTopUpReconciliation?.txSubmittedViaRpc ?? false;
            this.pendingTopUpReconciliation = {
              operationId,
              txHash: submittedHash,
              submittedTx: submittedTx ?? fallbackSubmittedTx(submittedHash),
              extraStroops,
              expectedMinDepositStroops: expectedMinDeposit,
              txConfirmed: false,
              txSubmittedViaRpc: viaRpc,
              ledgerConfirmedReadback: false,
              gatewaySynced: false,
            };
            this.persistChannelCheckpointBestEffort();
            throw new TopUpSyncError(
              `On-chain top_up tx ${submittedHash} was submitted, but confirmation outcome is unknown: ${err instanceof Error ? err.message : String(err)}. Retry sync without sending another on-chain transaction.`,
              submittedHash,
              null,
              expectedMinDeposit,
            );
          }
          throw err;
        }
        txHash = res.txHash;
        // Record confirmed txHash and expected deposit BEFORE checking readback so a stale
        // ledger read can never cause a retry to double-fund on-chain.
        this.pendingTopUpReconciliation = {
          operationId,
          txHash,
          submittedTx: this.pendingTopUpReconciliation?.submittedTx ?? null,
          extraStroops,
          expectedMinDepositStroops: expectedMinDeposit,
          txConfirmed: true,
          txSubmittedViaRpc: this.pendingTopUpReconciliation?.txSubmittedViaRpc ?? false,
          ledgerConfirmedReadback: false,
          gatewaySynced: false,
        };
        this.persistChannelCheckpointBestEffort();

        if (res.channel === null || res.channel.deposit < expectedMinDeposit) {
          const readDeposit = res.channel ? res.channel.deposit.toString() : "unavailable";
          throw new TopUpSyncError(
            `On-chain top_up confirmed (tx ${txHash}), but channel deposit readback (${readDeposit}) has not yet reflected expected balance (>= ${expectedMinDeposit}). Retry sync without sending another on-chain transaction.`,
            txHash,
            expectedMinDeposit,
          );
        }

        this.depositStroops = res.channel.deposit;
        this.pendingTopUpReconciliation.expectedMinDepositStroops = res.channel.deposit;
        this.pendingTopUpReconciliation.ledgerConfirmedReadback = true;
        this.persistChannelCheckpoint();
      } else {
        this.depositStroops = expectedMinDeposit;
      }

      // Gateway registers a channel on its first paid stream. Before Turn 1, the new absolute
      // deposit will be sent automatically with the first stream request.
      const hasPriorTurns =
        this.turns.length > 0 || this.persistedTurnsCount > 0 || this.cumulativeTokens > 0n;
      if (!hasPriorTurns) {
        this.recordCompletedTopUpOperation(operationId, {
          txHash,
          extraStroops: extraStroops.toString(),
          newDepositStroops: this.depositStroops.toString(),
          gatewaySynced: false,
        });
        this.pendingTopUpReconciliation = null;
        this.persistChannelCheckpointBestEffort();
        this.log(
          `Topped up channel #${channelId} by +${formatStroopsToXlm(extraStroops)} XLM -> total ${formatStroopsToXlm(this.depositStroops)} XLM (will sync on Turn 1)`,
        );
        return {
          channelId,
          extraStroops,
          newDepositStroops: this.depositStroops,
          txHash,
          gatewaySynced: false,
          retriedSyncOnly: false,
        };
      }

      let gatewaySynced = false;
      try {
        const syncRes = await this.syncGatewayDepositIfPresent(channelId, this.depositStroops);
        gatewaySynced = syncRes.synced;
      } catch (err) {
        this.pendingTopUpReconciliation = {
          operationId,
          txHash,
          submittedTx: this.pendingTopUpReconciliation?.submittedTx ?? null,
          extraStroops,
          expectedMinDepositStroops: this.depositStroops,
          txConfirmed: true,
          txSubmittedViaRpc: false,
          ledgerConfirmedReadback: true,
          gatewaySynced: false,
        };
        this.persistChannelCheckpointBestEffort();
        throw new TopUpSyncError(
          `On-chain top_up confirmed (deposit now ${formatStroopsToXlm(this.depositStroops)} XLM${txHash ? `, tx ${txHash}` : ""}), but gateway sync failed: ${err instanceof Error ? err.message : String(err)}. Retry top-up to sync without sending another on-chain transaction.`,
          txHash,
          this.depositStroops,
        );
      }

      this.recordCompletedTopUpOperation(operationId, {
        txHash,
        extraStroops: extraStroops.toString(),
        newDepositStroops: this.depositStroops.toString(),
        gatewaySynced,
      });
      this.pendingTopUpReconciliation = null;
      this.persistChannelCheckpointBestEffort();
      this.log(
        `Topped up channel #${channelId} by +${formatStroopsToXlm(extraStroops)} XLM -> total ${formatStroopsToXlm(this.depositStroops)} XLM`,
      );
      return {
        channelId,
        extraStroops,
        newDepositStroops: this.depositStroops,
        txHash,
        gatewaySynced,
        retriedSyncOnly: false,
      };
    });
  }

  async disputeTurn(turnIndex?: number): Promise<SessionDisputeResult> {
    if (this.lifecycle !== "open" && !(this.lifecycle === "disputing" && this.activeDispute)) {
      throw new SessionClosedError(
        this.lifecycle,
        `Cannot open a dispute on a ${this.lifecycle} MPP channel.`,
      );
    }
    return this.enqueue(async () => {
      this.flushPendingCheckpointIfDirty();
      if (this.lifecycle !== "open" && !(this.lifecycle === "disputing" && this.activeDispute)) {
        throw new SessionClosedError(
          this.lifecycle,
          `Cannot open a dispute on a ${this.lifecycle} MPP channel.`,
        );
      }
      if (
        this.channelId === null &&
        !this.noOnchain &&
        (this.pendingOpenTx || this.requestedResumeOpenTxHash)
      ) {
        await this.ensureOpen();
        if (this.lifecycle !== "open" && !(this.lifecycle === "disputing" && this.activeDispute)) {
          throw new SessionClosedError(
            this.lifecycle,
            `Cannot open a dispute on a ${this.lifecycle} MPP channel.`,
          );
        }
      }
      if (this.channelId === null) {
        throw new Error("No open channel to dispute.");
      }
      if (this.pendingFinalVoucherCandidate) {
        await this.reconcilePendingFinalVoucher();
      }

      let state = this.activeDispute;
      const isResuming = state !== null;
      let target: RecordedTurn | undefined;

      if (state) {
        if (turnIndex !== undefined && turnIndex !== state.turnIndex) {
          throw new Error(
            `An on-chain dispute is already in progress for turn #${state.turnIndex} (job #${state.jobId ?? "pending"}). Resume that dispute before starting another.`,
          );
        }
        target = this.turns.find((t) => t.turnIndex === state!.turnIndex);
        if (!target) {
          throw new Error(`Recorded turn #${state.turnIndex} missing while resuming active dispute.`);
        }
      } else {
        target =
          turnIndex !== undefined
            ? this.turns.find((t) => t.turnIndex === turnIndex)
            : [...this.turns].reverse().find((t) => t.tampered) ?? this.turns[this.turns.length - 1];
        if (!target) {
          throw new Error("No completed turns found to dispute.");
        }

        const bundle =
          target.disputeBundle ?? (await fetchMppDisputeBundle(this.providerUrl, target.streamId));
        const honestLayers = bundle.honest_layer_hashes;
        const workerLayers = bundle.worker_layer_hashes;

        if (honestLayers.length !== workerLayers.length || honestLayers.length === 0) {
          throw new Error(
            `Dispute bundle has mismatched layer count (honest=${honestLayers.length}, worker=${workerLayers.length}).`,
          );
        }

        // Verify actual trace divergence BEFORE initiating any on-chain dispute transactions!
        let firstDiff = -1;
        for (let i = 0; i < honestLayers.length; i++) {
          if (workerLayers[i].toLowerCase() !== honestLayers[i].toLowerCase()) {
            firstDiff = i;
            break;
          }
        }

        const rootsEqual =
          bundle.worker_trace_root.toLowerCase() === bundle.honest_trace_root.toLowerCase();
        if (rootsEqual && firstDiff === -1) {
          return {
            disputed: false,
            discrepancyFound: false,
            turnIndex: target.turnIndex,
            streamId: target.streamId,
            dryRun: true,
            convergedLayer: null,
            rounds: 0,
            bundle,
            reason: "No trace discrepancy detected; worker layer commitments match the honest model.",
          };
        }
        if (firstDiff === -1) {
          throw new Error(
            "Dispute bundle has differing trace roots but identical per-layer hashes; refusing to submit on-chain dispute.",
          );
        }

        // Simulate bisection locally BEFORE opening any on-chain dispute to guarantee convergence to fraud_proof.layer_idx
        let simLo = 0;
        let simHi = bundle.num_layers - 1;
        let simRounds = 0;
        while (simLo < simHi) {
          const mid = Math.floor((simLo + simHi) / 2);
          simRounds += 1;
          if (workerLayers[mid].toLowerCase() === honestLayers[mid].toLowerCase()) {
            simLo = mid + 1;
          } else {
            simHi = mid;
          }
        }
        if (simLo !== firstDiff || simLo !== bundle.fraud_proof.layer_idx) {
          throw new Error(
            `Dispute bundle mismatch: bisection converges to L${simLo} (first divergence L${firstDiff}), but fraud_proof targets L${bundle.fraud_proof.layer_idx}. Refusing to submit on-chain dispute.`,
          );
        }
        if (bundle.fraud_proof.claimed_y_q10 === bundle.fraud_proof.computed_y_q10) {
          throw new Error(
            `Dispute bundle has equal claimed and computed output (${bundle.fraud_proof.claimed_y_q10}) at L${firstDiff}; refusing to submit on-chain dispute.`,
          );
        }

        if (this.noOnchain || !this.providerKeypair) {
          return {
            disputed: true,
            discrepancyFound: true,
            turnIndex: target.turnIndex,
            streamId: target.streamId,
            dryRun: true,
            convergedLayer: simLo,
            rounds: simRounds,
            bundle,
          };
        }

        state = {
          turnIndex: target.turnIndex,
          streamId: target.streamId,
          bundle,
          submitTxHash: null,
          submitTx: null,
          submitViaRpc: false,
          jobId: null,
          closeInitiated: false,
          disputeOpened: false,
          bisectionState: null,
          slashed: false,
        };
        this.activeDispute = state;
      }

      if (!this.providerKeypair) {
        throw new Error("Provider signer is required to resume on-chain dispute.");
      }

      const bundle = state.bundle;
      const honestLayers = bundle.honest_layer_hashes;
      const workerLayers = bundle.worker_layer_hashes;

      // Step 1: submit_inference (recover original txHash before authorizing a new staked job)
      let recoveredJobFromTx = false;
      if (state.jobId === null && state.submitTxHash) {
        const lookup = await this.stellar.lookupSubmitInferenceTx(state.submitTxHash);
        if (lookup.status === "SUCCESS") {
          state.jobId = lookup.value;
          state.submitTxHash = null;
          state.submitTx = null;
          recoveredJobFromTx = true;
          this.persistChannelCheckpointBestEffort();
        } else if (
          lookup.status === "FAILED" ||
          isProvenExpiredNonInclusion(lookup, state.submitTx)
        ) {
          state.submitTxHash = null;
          state.submitTx = null;
          this.persistChannelCheckpointBestEffort();
        } else {
          throw new SorobanCallError({
            message: `Previous submit_inference tx ${state.submitTxHash} is still pending confirmation; retry later without staking a second job.`,
            contractLabel: "opml-judge",
            txHash: state.submitTxHash,
            outcome: "unknown",
            submittedTx: state.submitTx,
          });
        }
      }

      if (state.jobId === null) {
        const minStake = this.onchainModel?.minStake ?? 100_000_000n;
        let preBroadcastDisputePersistErr: Error | null = null;
        try {
          const submitted = await this.stellar.submitInference({
            workerAddress: this.providerKeypair.publicKey(),
            modelSlot: this.modelSlot,
            promptHashHex: bundle.prompt_hash,
            responseHashHex: bundle.response_hash,
            traceRootHex: bundle.worker_trace_root,
            stakeStroops: minStake,
            signer: this.providerKeypair,
            onSubmitted: (txHash, meta) => {
              const prevSubmitHash = state!.submitTxHash;
              const prevSubmitTx = state!.submitTx;
              const prevViaRpc = state!.submitViaRpc;
              const prevLifecycle = this.lifecycle;
              state!.submitTxHash = txHash;
              state!.submitTx = meta ?? fallbackSubmittedTx(txHash);
              state!.submitViaRpc = true;
              // Guard the active dispute durably from job broadcast onward so close() cannot settle honest.
              this.lifecycle = "disputing";
              try {
                this.persistChannelCheckpoint();
              } catch (persistErr) {
                state!.submitTxHash = prevSubmitHash;
                state!.submitTx = prevSubmitTx;
                state!.submitViaRpc = prevViaRpc;
                this.lifecycle = prevLifecycle;
                if (!state!.closeInitiated && state!.jobId === null) {
                  this.activeDispute = null;
                }
                preBroadcastDisputePersistErr =
                  persistErr instanceof Error ? persistErr : new Error(String(persistErr));
                throw preBroadcastDisputePersistErr;
              }
            },
          });
          state.jobId = submitted.jobId;
          state.submitTxHash = null;
          state.submitTx = null;
          this.lifecycle = "disputing";
          this.persistChannelCheckpoint();
        } catch (err) {
          if (preBroadcastDisputePersistErr) {
            throw preBroadcastDisputePersistErr;
          }
          if (isDefinitiveTxFailure(err)) {
            state.submitTxHash = null;
            state.submitTx = null;
            state.submitViaRpc = false;
            if (!state.closeInitiated) {
              this.activeDispute = null;
              if (this.lifecycle === "disputing") {
                this.lifecycle = "open";
              }
            }
            this.persistChannelCheckpointBestEffort();
            throw err;
          }
          if (!state.submitTxHash) {
            const maybeTx = extractSubmittedTxFromError(err);
            if (maybeTx) {
              state.submitTxHash = maybeTx.txHash;
              state.submitTx = maybeTx;
              this.lifecycle = "disputing";
            } else if (!state.closeInitiated && state.jobId === null) {
              this.activeDispute = null;
              if (this.lifecycle === "disputing") {
                this.lifecycle = "open";
              }
            }
          }
          this.persistChannelCheckpointBestEffort();
          throw err;
        }
      }

      const jobId = state.jobId;

      // On resume (or after recovering jobId from a lost submit_inference confirmation), reconcile
      // channel, OpML job, and bisection state from the ledger before executing the next step
      // so losing confirmation after ANY step resumes cleanly without repeating a committed transition.
      if (isResuming || recoveredJobFromTx) {
        let reconciledChannel: StreamChannelRecord | null = null;
        try {
          reconciledChannel = await this.stellar.getChannel(
            this.channelId,
            this.clientKeypair.publicKey(),
          );
        } catch {
          // Proceed using local checkpoints if read is unavailable
        }

        if (reconciledChannel) {
          this.applyFreshDepositFromChannel(reconciledChannel);
          if (this.applyTerminalOnChainChannel(reconciledChannel, null)) {
            let finalLo = state.bisectionState?.lo ?? bundle.fraud_proof.layer_idx;
            let finalRounds = state.bisectionState?.round ?? 0;
            if (!state.bisectionState) {
              try {
                const d = await this.stellar.getOpmlDispute(jobId, this.clientKeypair.publicKey());
                finalLo = d.lo;
                finalRounds = d.round;
              } catch {
                // keep fallback
              }
            }
            const slashTxHash = state.slashTxHash;
            const verdict = state.verdict;
            this.activeDispute = null;
            this.lifecycle = "closed";
            return {
              disputed: true,
              discrepancyFound: true,
              turnIndex: target.turnIndex,
              streamId: target.streamId,
              dryRun: false,
              convergedLayer: finalLo,
              rounds: finalRounds,
              bundle,
              jobId,
              slashTxHash,
              verdict,
              settledChannel: reconciledChannel,
            };
          }
          if (
            reconciledChannel.status === "ClosingPending" &&
            (reconciledChannel.opmlJobId === jobId || reconciledChannel.opmlJobId === 0n)
          ) {
            state.closeInitiated = true;
            this.lifecycle = "disputing";
          }
        }

        let reconciledJob: OpmlJobRecord | null = null;
        try {
          reconciledJob = await this.stellar.getOpmlJob(jobId, this.clientKeypair.publicKey());
        } catch {
          // Proceed using local checkpoints if get_job is unavailable
        }

        if (reconciledJob) {
          if (reconciledJob.status === "Disputed") {
            state.disputeOpened = true;
          } else if (reconciledJob.status === "Slashed" || reconciledJob.status === "Finalized") {
            state.disputeOpened = true;
            state.slashed = true;
          }
        }

        if (state.disputeOpened) {
          try {
            const onChainDispute = await this.stellar.getOpmlDispute(
              jobId,
              this.clientKeypair.publicKey(),
            );
            state.bisectionState = {
              lo: onChainDispute.lo,
              hi: onChainDispute.hi,
              round: onChainDispute.round,
              awaitChallenger: Boolean(onChainDispute.awaitingChallenger),
            };
            if (onChainDispute.resolved) {
              state.slashed = true;
            }
          } catch {
            // Keep existing local bisectionState if get_dispute is unavailable
          }
        }
      }

      // Step 2: initiate_close -> transitions channel Open -> ClosingPending; block new turns/top-ups!
      if (!state.closeInitiated) {
        this.lifecycle = "disputing";
        this.voucherSeq += 1n;
        const disputeVoucher = signVoucher(this.clientKeypair, {
          channelId: this.channelId,
          voucherSeq: this.voucherSeq,
          cumulativeTokens: this.cumulativeTokens,
          cumulativeAmount: this.cumulativeAmountStroops,
          traceRootHex: target.traceRoot,
          responseHashHex: target.responseHash,
        });

        await this.stellar.initiateClose({
          providerSigner: this.providerKeypair,
          channelId: this.channelId,
          voucherSeq: this.voucherSeq,
          cumulativeTokens: this.cumulativeTokens,
          cumulativeAmountStroops: this.cumulativeAmountStroops,
          traceRootHex: target.traceRoot,
          responseHashHex: target.responseHash,
          clientSigHex: disputeVoucher.signatureHex,
          opmlJobId: jobId,
        });

        state.closeInitiated = true;
        this.lifecycle = "disputing";
        this.persistChannelCheckpointBestEffort();
      }

      // Step 3: open_dispute
      if (!state.disputeOpened || !state.bisectionState) {
        const dispute = (
          await this.stellar.openDispute({
            challengerAddress: this.clientKeypair.publicKey(),
            jobId,
            signer: this.clientKeypair,
          })
        ).value;
        state.disputeOpened = true;
        state.bisectionState = {
          lo: dispute.lo,
          hi: dispute.hi,
          round: dispute.round,
          awaitChallenger: Boolean(dispute.awaitingChallenger),
        };
        this.persistChannelCheckpointBestEffort();
      }

      // Step 4: interactive bisection (resumable from on-chain turn, bounds, and round)
      while (!state.slashed && state.bisectionState.lo < state.bisectionState.hi) {
        const mid = Math.floor((state.bisectionState.lo + state.bisectionState.hi) / 2);
        const workerMid = workerLayers[mid];
        const agrees = workerMid.toLowerCase() === honestLayers[mid].toLowerCase();
        if (!state.bisectionState.awaitChallenger) {
          await this.stellar.workerCommitMid({
            jobId,
            midLayerHashHex: workerMid,
            signer: this.providerKeypair,
          });
          state.bisectionState.awaitChallenger = true;
          this.persistChannelCheckpointBestEffort();
        }
        const nextDispute = (
          await this.stellar.challengerSelectHalf({
            jobId,
            agreesWithMid: agrees,
            signer: this.clientKeypair,
          })
        ).value;
        state.bisectionState = {
          lo: nextDispute.lo,
          hi: nextDispute.hi,
          round:
            typeof nextDispute.round === "number" && nextDispute.round > state.bisectionState.round
              ? nextDispute.round
              : state.bisectionState.round + 1,
          awaitChallenger: Boolean(nextDispute.awaitingChallenger),
        };
        this.persistChannelCheckpointBestEffort();
      }

      // Step 5: resolve_single_row_fraud
      if (!state.slashed) {
        const slashRes = await this.stellar.resolveSingleRowFraud({
          jobId,
          proof: bundle.fraud_proof,
          signer: this.clientKeypair,
        });
        state.slashed = true;
        state.slashTxHash = slashRes.txHash;
        state.verdict = slashRes.value;
        this.persistChannelCheckpointBestEffort();
      }

      // Step 6: settle_channel -> VoidedFraudRefund (0 to provider, 100% refunded to buyer)
      const settled = await this.stellar.settleChannel(this.channelId, this.clientKeypair);
      if (!this.applyTerminalOnChainChannel(settled.value, settled.txHash)) {
        const isFraudVoided = settled.value.status === "VoidedFraudRefund";
        const settledPaid = isFraudVoided ? 0n : this.cumulativeAmountStroops;
        const settledRefund = isFraudVoided
          ? this.depositStroops
          : this.depositStroops - this.cumulativeAmountStroops;
        this.pendingTopUpReconciliation = null;
        this.settledSummary = {
          state: isFraudVoided ? "settled_fraud_refund" : "settled_honest",
          settledOnChain: true,
          paidStroops: settledPaid,
          refundStroops: settledRefund,
          txHash: settled.txHash,
          channel: settled.value,
          expiryLedger: settled.value.expiryLedger,
        };
      }

      const convergedLayer = state.bisectionState.lo;
      const rounds = state.bisectionState.round;
      const slashTxHash = state.slashTxHash;
      const verdict = state.verdict;
      this.activeDispute = null;
      this.lifecycle = "closed";
      this.deletePersistedChannelCheckpoint();
      this.releaseChannelOwnership();

      return {
        disputed: true,
        discrepancyFound: true,
        turnIndex: target.turnIndex,
        streamId: target.streamId,
        dryRun: false,
        convergedLayer,
        rounds,
        bundle,
        jobId,
        slashTxHash,
        verdict,
        settleTxHash: settled.txHash,
        settledChannel: settled.value,
      };
    });
  }

  async close(): Promise<SessionCloseResult> {
    if (this.lifecycle === "closed") {
      if (
        !this.noOnchain &&
        this.channelId !== null &&
        (this.settledSummary?.state === "pending_provider_close" ||
          this.settledSummary?.state === "closing_pending")
      ) {
        return this.enqueue<SessionCloseResult>(async () => {
          await this.reconcilePendingTopUpForClose();
          if (this.channelId !== null) {
            try {
              const freshCh = await this.stellar.getChannel(
                this.channelId,
                this.clientKeypair.publicKey(),
              );
              this.applyFreshDepositFromChannel(freshCh);
              if (
                freshCh.status === "SettledHonest" ||
                freshCh.status === "VoidedFraudRefund" ||
                freshCh.status === "ExpiredRefunded"
              ) {
                if (this.pendingFinalVoucherCandidate) {
                  await this.reconcilePendingFinalVoucherAgainstChannel(freshCh);
                }
                this.applyTerminalOnChainChannel(freshCh, null);
              } else if (freshCh.status === "ClosingPending") {
                if (this.pendingFinalVoucherCandidate) {
                  await this.reconcilePendingFinalVoucherAgainstChannel(freshCh);
                }
                this.settledSummary = {
                  state: "closing_pending",
                  settledOnChain: false,
                  paidStroops: null,
                  refundStroops: null,
                  txHash: null,
                  channel: freshCh,
                  expiryLedger: freshCh.expiryLedger,
                };
              } else if (this.settledSummary) {
                this.settledSummary.channel = freshCh;
                this.settledSummary.expiryLedger = freshCh.expiryLedger;
              }
            } catch {
              // Keep confirmed minimum deposit and pending reconciliation state until RPC recovers.
            }
          }
          return this.buildClosedResult(true);
        });
      }
      return this.buildClosedResult(true);
    }
    if (this.inFlightClosePromise) {
      return this.inFlightClosePromise;
    }

    // Mark closing immediately so no new turns or top-ups are admitted while in-flight work finishes.
    const previousLifecycle = this.lifecycle;
    this.lifecycle = "closing";

    const promise = this.enqueue<SessionCloseResult>(async () => {
      try {
        this.flushPendingCheckpointIfDirty();
        if (this.settledSummary) {
          this.lifecycle = "closed";
          this.releaseChannelOwnership();
          return this.buildClosedResult(true);
        }

        // If an earlier open_channel tx or explicit `--resume-open-tx` is unresolved, resolve it
        // before reporting `not_opened`. If it is still pending, busy, or unreachable, fail close
        // so it remains retryable and never caches a false `not_opened` terminal state.
        if (
          this.channelId === null &&
          !this.pendingOpenTx &&
          this.requestedResumeOpenTxHash &&
          !this.noOnchain
        ) {
          const claimed = claimExplicitPendingOpen(this.requestedResumeOpenTxHash, this.sessionId);
          this.pendingOpenTx = claimed.tx;
          this.explicitResumeOpen = true;
          this.pendingOpenBackedByLocalFile = claimed.backedByLocalPendingFile;
        }
        if (this.channelId === null && this.pendingOpenTx && !this.noOnchain) {
          const recovered = await this.recoverPendingOpenTx({ allowNonOpen: true });
          if (recovered === null && this.requestedResumeOpenTxHash) {
            throw new Error(
              `Explicitly requested opening transaction ${this.requestedResumeOpenTxHash} did not produce a channel on-chain.`,
            );
          }
        }

        if (this.channelId === null) {
          this.settledSummary = {
            state: "not_opened",
            settledOnChain: false,
            paidStroops: 0n,
            refundStroops: 0n,
            txHash: null,
            channel: null,
            expiryLedger: null,
          };
          this.lifecycle = "closed";
          this.deletePersistedChannelCheckpoint();
          this.releaseChannelOwnership();
          return this.buildClosedResult(false);
        }

        if (this.noOnchain) {
          if (this.pendingFinalVoucherCandidate) {
            try {
              await this.reconcilePendingFinalVoucher();
            } catch {
              // Keep mock accounting best-effort when offline
            }
          }
          this.settledSummary = {
            state: "offline_mock",
            settledOnChain: false,
            paidStroops: this.cumulativeAmountStroops,
            refundStroops: this.depositStroops - this.cumulativeAmountStroops,
            txHash: null,
            channel: null,
            expiryLedger: null,
          };
          this.lifecycle = "closed";
          return this.buildClosedResult(false);
        }

        // First inspect on-chain channel state: handles external settlement, retry after an
        // uncertain cooperative_close, fresh deposit after a stale top-up read, and ClosingPending.
        let onChainChannel: StreamChannelRecord | null = null;
        try {
          onChainChannel = await this.stellar.getChannel(
            this.channelId,
            this.clientKeypair.publicKey(),
          );
        } catch {
          // Non-fatal if RPC read is transiently unavailable
        }

        if (onChainChannel) {
          this.applyFreshDepositFromChannel(onChainChannel);
        }
        await this.reconcilePendingTopUpForClose();

        // Before returning from a terminal or ClosingPending on-chain state, reconcile any lost
        // final voucher candidate against the channel's claimed totals or read-only gateway state
        // (never posting a new voucher to a settled or closing channel).
        if (
          onChainChannel &&
          (onChainChannel.status === "SettledHonest" ||
            onChainChannel.status === "VoidedFraudRefund" ||
            onChainChannel.status === "ExpiredRefunded")
        ) {
          if (this.pendingFinalVoucherCandidate) {
            await this.reconcilePendingFinalVoucherAgainstChannel(onChainChannel);
          }
          this.applyTerminalOnChainChannel(onChainChannel, null);
          this.activeDispute = null;
          this.lifecycle = "closed";
          this.deletePersistedChannelCheckpoint();
          this.releaseChannelOwnership();
          return this.buildClosedResult(false);
        }

        // Guard ANY active on-chain dispute from job submission onward (including before
        // initiateClose reaches ClosingPending) so close() never pays out a tampered session.
        if (this.activeDispute) {
          if (this.activeDispute.jobId === null && this.activeDispute.submitTxHash) {
            try {
              const lookup = await this.stellar.lookupSubmitInferenceTx(
                this.activeDispute.submitTxHash,
              );
              if (lookup.status === "SUCCESS") {
                this.activeDispute.jobId = lookup.value;
                this.activeDispute.submitTxHash = null;
                this.activeDispute.submitTx = null;
                this.persistChannelCheckpointBestEffort();
              } else if (
                lookup.status === "FAILED" ||
                isProvenExpiredNonInclusion(lookup, this.activeDispute.submitTx)
              ) {
                this.activeDispute = null;
                this.persistChannelCheckpointBestEffort();
              }
            } catch {
              // Keep activeDispute guarded while lookup is unavailable
            }
          }
        }

        if (this.activeDispute) {
          this.lifecycle = "disputing";
          const expectedRefund =
            this.depositStroops > this.cumulativeAmountStroops
              ? this.depositStroops - this.cumulativeAmountStroops
              : 0n;
          return {
            alreadyClosed: false,
            neverOpened: false,
            noOnchain: false,
            settledOnChain: false,
            settlementState: "closing_pending",
            channelId: this.channelId,
            cumulativeTokens: this.cumulativeTokens,
            usageAmountStroops: this.cumulativeAmountStroops,
            settledPaidStroops: null,
            settledRefundStroops: null,
            expectedSpentStroops: this.cumulativeAmountStroops,
            expectedRefundStroops: expectedRefund,
            expiryLedger: onChainChannel?.expiryLedger ?? null,
            settlementTxHash: null,
            settledChannel: onChainChannel,
            finalVoucher: this.latestFinalVoucher,
            note:
              `Channel #${this.channelId} has an active OpML dispute (job #${this.activeDispute.jobId ?? "pending"}); ` +
              `cooperative settlement is blocked to protect full fraud refund. New chats and top-ups remain blocked; resume with POST /v1/mpp/dispute.`,
          };
        }

        if (onChainChannel?.status === "ClosingPending") {
          if (this.pendingFinalVoucherCandidate) {
            await this.reconcilePendingFinalVoucherAgainstChannel(onChainChannel);
          }
          this.settledSummary = {
            state: "closing_pending",
            settledOnChain: false,
            paidStroops: null,
            refundStroops: null,
            txHash: null,
            channel: onChainChannel,
            expiryLedger: onChainChannel.expiryLedger,
          };
          this.lifecycle = "closed";
          this.deletePersistedChannelCheckpoint();
          this.releaseChannelOwnership();
          return this.buildClosedResult(false);
        }

        // Reconcile any pending final voucher candidate BEFORE branching on providerKeypair
        // so both cooperative_close and default external close reflect and redeliver the paid turn.
        if (this.pendingFinalVoucherCandidate) {
          await this.reconcilePendingFinalVoucher();
        }

        if (this.providerKeypair) {
          if (this.desyncedReason) {
            throw new Error(
              `Refusing to cooperatively close channel #${this.channelId} while accounting is unreconciled: ${this.desyncedReason}`,
            );
          }

          let voucher = this.latestFinalVoucher;
          if (!voucher) {
            if (
              this.unreconciledPriorUsage ||
              this.cumulativeTokens > 0n ||
              this.cumulativeAmountStroops > 0n
            ) {
              throw new Error(
                `Refusing to sign a zero-token cooperative_close on channel #${this.channelId} while prior usage is unresolved (${this.cumulativeTokens} tokens).`,
              );
            }
            this.voucherSeq += 1n;
            const zeroSigned = signVoucher(this.clientKeypair, {
              channelId: this.channelId,
              voucherSeq: this.voucherSeq,
              cumulativeTokens: 0n,
              cumulativeAmount: 0n,
              traceRootHex: ZERO_HASH_32_HEX,
              responseHashHex: ZERO_HASH_32_HEX,
            });
            voucher = {
              streamId: "zero-turn-close",
              channelId: this.channelId,
              voucherSeq: this.voucherSeq,
              cumulativeTokens: 0n,
              cumulativeAmountStroops: 0n,
              traceRootHex: ZERO_HASH_32_HEX,
              responseHashHex: ZERO_HASH_32_HEX,
              signatureHex: zeroSigned.signatureHex,
            };
          }

          const closed = await this.stellar.cooperativeClose({
            clientSigner: this.clientKeypair,
            providerSigner: this.providerKeypair,
            channelId: this.channelId,
            voucherSeq: voucher.voucherSeq,
            cumulativeTokens: voucher.cumulativeTokens,
            cumulativeAmountStroops: voucher.cumulativeAmountStroops,
            traceRootHex: voucher.traceRootHex,
            responseHashHex: voucher.responseHashHex,
            clientSigHex: voucher.signatureHex,
          });

          this.applyFreshDepositFromChannel(closed.value);
          const finalDeposit =
            typeof closed.value?.deposit === "bigint" && closed.value.deposit > this.depositStroops
              ? closed.value.deposit
              : this.depositStroops;
          const refund =
            finalDeposit > voucher.cumulativeAmountStroops
              ? finalDeposit - voucher.cumulativeAmountStroops
              : 0n;
          this.pendingTopUpReconciliation = null;
          this.settledSummary = {
            state: "settled_honest",
            settledOnChain: true,
            paidStroops: voucher.cumulativeAmountStroops,
            refundStroops: refund,
            txHash: closed.txHash,
            channel: closed.value,
            expiryLedger: closed.value.expiryLedger,
          };
          this.lifecycle = "closed";
          this.deletePersistedChannelCheckpoint();
          this.releaseChannelOwnership();
          return this.buildClosedResult(false);
        }

        // External provider (no --provider-wallet) and channel is still Open (or unreadable):
        // local proxy stops while on-chain settlement remains pending provider close.
        this.settledSummary = {
          state: "pending_provider_close",
          settledOnChain: false,
          paidStroops: null,
          refundStroops: null,
          txHash: null,
          channel: onChainChannel,
          expiryLedger: onChainChannel?.expiryLedger ?? null,
        };
        this.lifecycle = "closed";
        this.releaseChannelOwnership();
        return this.buildClosedResult(false);
      } catch (err) {
        if (previousLifecycle === "disputing" && this.activeDispute) {
          this.lifecycle = "disputing";
        }
        throw err;
      }
    }).finally(() => {
      if (this.inFlightClosePromise === promise) {
        this.inFlightClosePromise = null;
      }
    });

    this.inFlightClosePromise = promise;
    return promise;
  }

  private buildClosedResult(alreadyClosed: boolean): SessionCloseResult {
    const s = this.settledSummary;
    const expectedRefund =
      this.depositStroops > this.cumulativeAmountStroops
        ? this.depositStroops - this.cumulativeAmountStroops
        : 0n;

    if (!s || s.state === "not_opened") {
      return {
        alreadyClosed,
        neverOpened: true,
        noOnchain: this.noOnchain,
        settledOnChain: false,
        settlementState: "not_opened",
        channelId: null,
        cumulativeTokens: 0n,
        usageAmountStroops: 0n,
        settledPaidStroops: 0n,
        settledRefundStroops: 0n,
        expectedSpentStroops: 0n,
        expectedRefundStroops: 0n,
        expiryLedger: null,
        settlementTxHash: null,
        settledChannel: null,
        finalVoucher: null,
        note: "No inference requests were sent; no on-chain channel was opened.",
      };
    }

    if (s.state === "offline_mock") {
      return {
        alreadyClosed,
        neverOpened: false,
        noOnchain: true,
        settledOnChain: false,
        settlementState: "offline_mock",
        channelId: this.channelId,
        cumulativeTokens: this.cumulativeTokens,
        usageAmountStroops: this.cumulativeAmountStroops,
        settledPaidStroops: s.paidStroops,
        settledRefundStroops: s.refundStroops,
        expectedSpentStroops: this.cumulativeAmountStroops,
        expectedRefundStroops: expectedRefund,
        expiryLedger: null,
        settlementTxHash: null,
        settledChannel: null,
        finalVoucher: this.latestFinalVoucher,
        note: "Closed offline mock channel.",
      };
    }

    if (s.state === "settled_fraud_refund") {
      const refunded = s.refundStroops ?? this.depositStroops;
      return {
        alreadyClosed,
        neverOpened: false,
        noOnchain: false,
        settledOnChain: true,
        settlementState: "settled_fraud_refund",
        channelId: this.channelId,
        cumulativeTokens: this.cumulativeTokens,
        usageAmountStroops: this.cumulativeAmountStroops,
        settledPaidStroops: s.paidStroops,
        settledRefundStroops: refunded,
        expectedSpentStroops: 0n,
        expectedRefundStroops: refunded,
        expiryLedger: s.expiryLedger,
        settlementTxHash: s.txHash,
        settledChannel: s.channel,
        finalVoucher: this.latestFinalVoucher,
        note: "Channel settled via VoidedFraudRefund on Stellar Testnet (0 paid to provider, 100% deposit refunded to buyer).",
      };
    }

    if (s.state === "expired_refunded") {
      const refunded = s.refundStroops ?? this.depositStroops;
      return {
        alreadyClosed,
        neverOpened: false,
        noOnchain: false,
        settledOnChain: true,
        settlementState: "expired_refunded",
        channelId: this.channelId,
        cumulativeTokens: this.cumulativeTokens,
        usageAmountStroops: this.cumulativeAmountStroops,
        settledPaidStroops: 0n,
        settledRefundStroops: refunded,
        expectedSpentStroops: 0n,
        expectedRefundStroops: refunded,
        expiryLedger: s.expiryLedger,
        settlementTxHash: s.txHash,
        settledChannel: s.channel,
        finalVoucher: this.latestFinalVoucher,
        note: "Channel already settled via ExpiredRefunded on Stellar Testnet (0 paid to provider, 100% deposit refunded).",
      };
    }

    if (s.state === "settled_honest") {
      return {
        alreadyClosed,
        neverOpened: false,
        noOnchain: false,
        settledOnChain: true,
        settlementState: "settled_honest",
        channelId: this.channelId,
        cumulativeTokens: this.cumulativeTokens,
        usageAmountStroops: this.cumulativeAmountStroops,
        settledPaidStroops: s.paidStroops,
        settledRefundStroops: s.refundStroops,
        expectedSpentStroops: s.paidStroops ?? this.cumulativeAmountStroops,
        expectedRefundStroops: s.refundStroops ?? expectedRefund,
        expiryLedger: s.expiryLedger,
        cooperativeCloseTxHash: s.txHash ?? undefined,
        settlementTxHash: s.txHash,
        settledChannel: s.channel,
        finalVoucher: this.latestFinalVoucher,
        note: s.txHash
          ? "Settled via cooperative_close on Stellar Testnet."
          : "Channel already settled honestly on Stellar Testnet.",
      };
    }

    if (s.state === "closing_pending") {
      return {
        alreadyClosed,
        neverOpened: false,
        noOnchain: false,
        settledOnChain: false,
        settlementState: "closing_pending",
        channelId: this.channelId,
        cumulativeTokens: this.cumulativeTokens,
        usageAmountStroops: this.cumulativeAmountStroops,
        settledPaidStroops: null,
        settledRefundStroops: null,
        expectedSpentStroops: this.cumulativeAmountStroops,
        expectedRefundStroops: expectedRefund,
        expiryLedger: s.expiryLedger,
        settlementTxHash: null,
        settledChannel: s.channel,
        finalVoucher: this.latestFinalVoucher,
        note:
          `Channel #${this.channelId} is ClosingPending on Stellar Testnet (challenge window active; emergency_refund only applies to Open channels). ` +
          `Inspect with \`starcast channel --id ${this.channelId}\` and complete any active OpML dispute or call settle_channel once the challenge window passes.`,
      };
    }

    return {
      alreadyClosed,
      neverOpened: false,
      noOnchain: false,
      settledOnChain: false,
      settlementState: "pending_provider_close",
      channelId: this.channelId,
      cumulativeTokens: this.cumulativeTokens,
      usageAmountStroops: this.cumulativeAmountStroops,
      settledPaidStroops: null,
      settledRefundStroops: null,
      expectedSpentStroops: this.cumulativeAmountStroops,
      expectedRefundStroops: expectedRefund,
      expiryLedger: s.expiryLedger,
      settlementTxHash: null,
      settledChannel: s.channel,
      finalVoucher: this.latestFinalVoucher,
      note:
        `Local proxy stopped, but on-chain settlement is still pending provider close (no --provider-wallet supplied). ` +
        `Inspect with \`starcast channel --id ${this.channelId}\`; if the provider never settles${s.expiryLedger ? ` by ledger ${s.expiryLedger}` : " before expiry"}, recover 100% via emergency_refund.`,
    };
  }
}
