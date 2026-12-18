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

import { Keypair } from "@stellar/stellar-sdk";
import {
  TESTNET_DEFAULTS,
  createNetworkConfig,
  formatStroopsToXlm,
  xlmToStroops,
  type StellarNetworkConfig,
} from "./config.js";
import {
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
import { formatPrivacyWarning, scanPromptForSecrets, type PrivacyScanResult } from "./privacy.js";
import {
  StellarMppClient,
  fundWithFriendbot,
  resolveOrCreateWallet,
  type OpmlFraudVerdictRecord,
  type OpmlModelConfigRecord,
  type StreamChannelRecord,
} from "./stellar.js";
import { ZERO_HASH_32_HEX, keypairRawPublicKeyHex, signVoucher } from "./voucher.js";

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
  readonly confirmedDepositStroops: bigint;

  constructor(message: string, txHash: string | null, confirmedDepositStroops: bigint) {
    super(message);
    this.name = "TopUpSyncError";
    this.txHash = txHash;
    this.confirmedDepositStroops = confirmedDepositStroops;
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

export type SessionLifecycle = "open" | "closing" | "closed";

export type SettlementState =
  | "open"
  | "not_opened"
  | "offline_mock"
  | "settled_honest"
  | "settled_fraud_refund"
  | "pending_provider_close";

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

  private pendingGatewayTopUpSync: {
    txHash: string | null;
    targetDepositStroops: bigint;
  } | null = null;
  private desyncedReason: string | null = null;
  private opQueue: Promise<unknown> = Promise.resolve();
  private openPromise: Promise<bigint> | null = null;
  private closePromise: Promise<SessionCloseResult> | null = null;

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
      logger: log,
    });

    if (opts.eagerOpen) {
      await session.ensureOpen();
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
    return "open";
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(fn);
    this.opQueue = run.catch(() => undefined);
    return run;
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
      pending_topup_sync_tx: this.pendingGatewayTopUpSync?.txHash ?? null,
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
      this.log(
        `Opening Stellar MPP channel (${formatStroopsToXlm(this.depositStroops)} XLM, slot #${this.modelSlot})...`,
      );
      const opened = await this.stellar.openChannel({
        clientSigner: this.clientKeypair,
        providerAddress: this.providerAddress,
        modelSlot: this.modelSlot,
        depositStroops: this.depositStroops,
        pricePerTokenStroops: this.pricePerTokenStroops,
      });
      this.channelId = opened.channelId;
      this.openedTxHash = opened.txHash;
      this.openedLedger = opened.ledger;
      this.log(`Opened Stellar Testnet channel #${opened.channelId} (tx ${opened.txHash})`);
      return opened.channelId;
    })();
    try {
      return await this.openPromise;
    } finally {
      this.openPromise = null;
    }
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
    if (this.desyncedReason) {
      throw new Error(`MPP channel accounting is out of sync: ${this.desyncedReason}`);
    }
    return this.enqueue(() => this.executeTurn(req, callbacks));
  }

  private async executeTurn(
    req: SessionTurnRequest,
    callbacks: SessionTurnCallbacks,
  ): Promise<SessionTurnResult> {
    if (this.lifecycle !== "open") {
      throw new SessionClosedError(
        this.lifecycle,
        `MPP payment channel is ${this.lifecycle}; cannot start a new turn.`,
      );
    }
    if (this.desyncedReason) {
      throw new Error(`MPP channel accounting is out of sync: ${this.desyncedReason}`);
    }
    if (!req.messages || req.messages.length === 0) {
      throw new Error("At least one chat message is required.");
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

    // 2. Ensure budget covers at least 1 token
    const currentRemaining = this.depositStroops - this.cumulativeAmountStroops;
    if (currentRemaining < this.pricePerTokenStroops) {
      throw new ChannelBudgetError(currentRemaining > 0n ? currentRemaining : 0n, this.pricePerTokenStroops);
    }

    // 3. Ensure channel is open
    const channelId = await this.ensureOpen();

    // 4. Flush any previously confirmed on-chain top-up that failed gateway sync
    if (this.pendingGatewayTopUpSync && this.turns.length > 0) {
      await topUpMppChannel(
        this.providerUrl,
        Number(channelId),
        Number(this.pendingGatewayTopUpSync.targetDepositStroops),
      );
      this.pendingGatewayTopUpSync = null;
    }

    const requestedMax = Math.max(
      1,
      Math.min(2048, Math.trunc(req.maxTokens ?? this.defaultMaxTokens)),
    );
    const maxAffordable = Number((this.depositStroops - this.cumulativeAmountStroops) / this.pricePerTokenStroops);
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
    const voucherErrors: Error[] = [];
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
        voucherErrors.push(err instanceof Error ? err : new Error(String(err)));
      });

      return task.then(() => record);
    };

    try {
      const streamRes = await streamMppInference(
        this.providerUrl,
        {
          messages: req.messages,
          channelId: Number(channelId),
          clientEd25519PkHex: this.clientEd25519PkHex,
          depositStroops: Number(this.depositStroops),
          expectedPriorChannelTokens: priorTokens,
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
      if (voucherErrors.length > 0) {
        throw new Error(`Off-chain voucher error: ${voucherErrors[0].message}`);
      }
      const receipt = streamRes.receipt;
      if (!receipt) {
        if (observedTurnTokens > 0) {
          this.desyncedReason = `Stream ended without a final Poseidon2 receipt after ${observedTurnTokens} tokens.`;
        }
        throw new Error("Stream ended without a final Poseidon2 receipt.");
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

      const finalVoucher = await enqueueVoucher(
        receipt.stream_id,
        expectedCumTokens,
        expectedCumAmount,
        receipt.trace_root,
        receipt.response_hash,
      );

      this.cumulativeTokens = expectedCumTokens;
      this.cumulativeAmountStroops = expectedCumAmount;
      this.latestFinalVoucher = finalVoucher;
      this.pendingGatewayTopUpSync = null;

      const finishReason: "stop" | "length" =
        receipt.finish_reason === "length"
          ? "length"
          : receipt.finish_reason === "stop"
            ? "stop"
            : !receipt.stopped && observedTurnTokens >= maxNewTokens
              ? "length"
              : "stop";

      const recorded: RecordedTurn = {
        turnIndex: receipt.turn_index ?? this.turns.length + 1,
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
        tampered: Boolean(receipt.bait_and_switch_tampered),
        tamperedLayer: receipt.tampered_layer,
        tamperedRow: receipt.tampered_row,
        finalVoucher,
      };
      this.turns.push(recorded);

      const fullText = receipt.answer_text || receipt.full_text || streamedChunks.join("");
      return { turn: recorded, receipt, fullText, abortedByClient: clientAborted };
    } catch (err) {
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

  async topUp(extraXlm?: number | string, opts: { syncOnly?: boolean } = {}): Promise<SessionTopUpResult> {
    if (this.lifecycle !== "open") {
      throw new SessionClosedError(
        this.lifecycle,
        `Cannot top up a ${this.lifecycle} MPP channel.`,
      );
    }
    return this.enqueue(async () => {
      if (this.lifecycle !== "open") {
        throw new SessionClosedError(
          this.lifecycle,
          `Cannot top up a ${this.lifecycle} MPP channel.`,
        );
      }

      // If a previous on-chain top-up succeeded and only gateway sync failed, never double-fund!
      if (this.pendingGatewayTopUpSync) {
        const pending = this.pendingGatewayTopUpSync;
        if (this.channelId === null) {
          throw new Error("Pending top-up sync has no channel ID.");
        }
        if (this.turns.length > 0) {
          try {
            await topUpMppChannel(
              this.providerUrl,
              Number(this.channelId),
              Number(pending.targetDepositStroops),
            );
          } catch (err) {
            throw new TopUpSyncError(
              `Retry gateway sync failed for confirmed on-chain top-up (deposit ${formatStroopsToXlm(this.depositStroops)} XLM${pending.txHash ? `, tx ${pending.txHash}` : ""}): ${err instanceof Error ? err.message : String(err)}.`,
              pending.txHash,
              this.depositStroops,
            );
          }
        }
        this.pendingGatewayTopUpSync = null;
        return {
          channelId: this.channelId,
          extraStroops: 0n,
          newDepositStroops: this.depositStroops,
          txHash: pending.txHash,
          gatewaySynced: this.turns.length > 0,
          retriedSyncOnly: true,
        };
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
      let txHash: string | null = null;
      if (!this.noOnchain) {
        const res = await this.stellar.topUp({
          clientSigner: this.clientKeypair,
          channelId,
          extraDepositStroops: extraStroops,
        });
        txHash = res.txHash;
        if (res.channel !== null) {
          if (res.channel.deposit < this.depositStroops + extraStroops) {
            throw new Error(
              `On-chain channel deposit readback (${res.channel.deposit}) did not reflect top_up (+${extraStroops}).`,
            );
          }
          this.depositStroops = res.channel.deposit;
        } else {
          this.depositStroops += extraStroops;
        }
      } else {
        this.depositStroops += extraStroops;
      }

      // Gateway registers a channel on its first paid stream. Before Turn 1, the new absolute
      // deposit will be sent automatically with the first stream request.
      if (this.turns.length === 0) {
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

      try {
        await topUpMppChannel(this.providerUrl, Number(channelId), Number(this.depositStroops));
      } catch (err) {
        this.pendingGatewayTopUpSync = {
          txHash,
          targetDepositStroops: this.depositStroops,
        };
        throw new TopUpSyncError(
          `On-chain top_up confirmed (deposit now ${formatStroopsToXlm(this.depositStroops)} XLM${txHash ? `, tx ${txHash}` : ""}), but gateway sync failed: ${err instanceof Error ? err.message : String(err)}. Retry top-up to sync without sending another on-chain transaction.`,
          txHash,
          this.depositStroops,
        );
      }

      this.log(
        `Topped up channel #${channelId} by +${formatStroopsToXlm(extraStroops)} XLM -> total ${formatStroopsToXlm(this.depositStroops)} XLM`,
      );
      return {
        channelId,
        extraStroops,
        newDepositStroops: this.depositStroops,
        txHash,
        gatewaySynced: true,
        retriedSyncOnly: false,
      };
    });
  }

  async disputeTurn(turnIndex?: number): Promise<SessionDisputeResult> {
    if (this.lifecycle !== "open") {
      throw new SessionClosedError(
        this.lifecycle,
        `Cannot open a dispute on a ${this.lifecycle} MPP channel.`,
      );
    }
    return this.enqueue(async () => {
      if (this.lifecycle !== "open") {
        throw new SessionClosedError(
          this.lifecycle,
          `Cannot open a dispute on a ${this.lifecycle} MPP channel.`,
        );
      }
      if (this.channelId === null) {
        throw new Error("No open channel to dispute.");
      }
      const target =
        turnIndex !== undefined
          ? this.turns.find((t) => t.turnIndex === turnIndex)
          : [...this.turns].reverse().find((t) => t.tampered) ?? this.turns[this.turns.length - 1];
      if (!target) {
        throw new Error("No completed turns found to dispute.");
      }

      const bundle = await fetchMppDisputeBundle(this.providerUrl, target.streamId);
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

      // Full on-chain Protocol 25 Poseidon2 bisection + slash + 100% refund
      const minStake = this.onchainModel?.minStake ?? 100_000_000n;
      const submitted = await this.stellar.submitInference({
        workerAddress: this.providerKeypair.publicKey(),
        modelSlot: this.modelSlot,
        promptHashHex: bundle.prompt_hash,
        responseHashHex: bundle.response_hash,
        traceRootHex: bundle.worker_trace_root,
        stakeStroops: minStake,
        signer: this.providerKeypair,
      });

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
        opmlJobId: submitted.jobId,
      });

      let dispute = (
        await this.stellar.openDispute({
          challengerAddress: this.clientKeypair.publicKey(),
          jobId: submitted.jobId,
          signer: this.clientKeypair,
        })
      ).value;

      let rounds = 0;
      while (dispute.lo < dispute.hi) {
        const mid = Math.floor((dispute.lo + dispute.hi) / 2);
        const workerMid = workerLayers[mid];
        const agrees = workerMid.toLowerCase() === honestLayers[mid].toLowerCase();
        rounds += 1;
        await this.stellar.workerCommitMid({
          jobId: submitted.jobId,
          midLayerHashHex: workerMid,
          signer: this.providerKeypair,
        });
        dispute = (
          await this.stellar.challengerSelectHalf({
            jobId: submitted.jobId,
            agreesWithMid: agrees,
            signer: this.clientKeypair,
          })
        ).value;
      }

      const slashRes = await this.stellar.resolveSingleRowFraud({
        jobId: submitted.jobId,
        proof: bundle.fraud_proof,
        signer: this.clientKeypair,
      });

      const settled = await this.stellar.settleChannel(this.channelId, this.clientKeypair);
      const isFraudVoided = settled.value.status === "VoidedFraudRefund";
      const settledPaid = isFraudVoided ? 0n : this.cumulativeAmountStroops;
      const settledRefund = isFraudVoided
        ? this.depositStroops
        : this.depositStroops - this.cumulativeAmountStroops;

      this.settledSummary = {
        state: isFraudVoided ? "settled_fraud_refund" : "settled_honest",
        settledOnChain: true,
        paidStroops: settledPaid,
        refundStroops: settledRefund,
        txHash: settled.txHash,
        channel: settled.value,
        expiryLedger: settled.value.expiryLedger,
      };
      this.lifecycle = "closed";

      return {
        disputed: true,
        discrepancyFound: true,
        turnIndex: target.turnIndex,
        streamId: target.streamId,
        dryRun: false,
        convergedLayer: dispute.lo,
        rounds,
        bundle,
        jobId: submitted.jobId,
        slashTxHash: slashRes.txHash,
        verdict: slashRes.value,
        settleTxHash: settled.txHash,
        settledChannel: settled.value,
      };
    });
  }

  async close(): Promise<SessionCloseResult> {
    if (this.closePromise) {
      return this.closePromise;
    }
    if (this.lifecycle === "closed") {
      return this.buildClosedResult(true);
    }

    // Mark closing immediately so no new turns/topups/disputes are admitted while in-flight work finishes.
    this.lifecycle = "closing";

    this.closePromise = this.enqueue(async () => {
      if (this.settledSummary) {
        this.lifecycle = "closed";
        return this.buildClosedResult(true);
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
        return this.buildClosedResult(false);
      }

      if (this.noOnchain) {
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

      if (this.providerKeypair) {
        let voucher = this.latestFinalVoucher;
        if (!voucher) {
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

        this.settledSummary = {
          state: "settled_honest",
          settledOnChain: true,
          paidStroops: voucher.cumulativeAmountStroops,
          refundStroops: this.depositStroops - voucher.cumulativeAmountStroops,
          txHash: closed.txHash,
          channel: closed.value,
          expiryLedger: closed.value.expiryLedger,
        };
        this.lifecycle = "closed";
        return this.buildClosedResult(false);
      }

      // No provider signer: local shutdown only; on-chain settlement awaits provider close or buyer emergency_refund.
      let expiryLedger: number | null = null;
      try {
        const ch = await this.stellar.getChannel(this.channelId, this.clientKeypair.publicKey());
        expiryLedger = ch.expiryLedger;
      } catch {
        // Non-fatal if RPC lookup fails during shutdown
      }

      this.settledSummary = {
        state: "pending_provider_close",
        settledOnChain: false,
        paidStroops: null,
        refundStroops: null,
        txHash: null,
        channel: null,
        expiryLedger,
      };
      this.lifecycle = "closed";
      return this.buildClosedResult(false);
    });

    return this.closePromise;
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
        settledRefundStroops: s.refundStroops,
        expectedSpentStroops: 0n,
        expectedRefundStroops: this.depositStroops,
        expiryLedger: s.expiryLedger,
        settlementTxHash: s.txHash,
        settledChannel: s.channel,
        finalVoucher: this.latestFinalVoucher,
        note: "Channel already settled via VoidedFraudRefund on Stellar Testnet (0 paid to provider, 100% deposit refunded to buyer).",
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
        note: "Settled via cooperative_close on Stellar Testnet.",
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
      settledChannel: null,
      finalVoucher: this.latestFinalVoucher,
      note:
        `Local proxy stopped, but on-chain settlement is still pending provider close (no --provider-wallet supplied). ` +
        `Inspect with \`starcast channel --id ${this.channelId}\`; if the provider never settles${s.expiryLedger ? ` by ledger ${s.expiryLedger}` : " before expiry"}, recover 100% via emergency_refund.`,
    };
  }
}
