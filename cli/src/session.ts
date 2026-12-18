/**
 * Reusable multi-turn Stellar Protocol 30 MPP payment channel session manager.
 *
 * Manages a single funded Soroban channel across multiple inference turns:
 *   - Lazy or eager 1-tx `open_channel` on Stellar Testnet
 *   - Serialized turn execution with monotonic channel-wide Ed25519 vouchers (0 gas/token)
 *   - Client-side Secret/PII Guard before transmission to Open Tier hosts
 *   - Mid-session `top_up` synchronized on-chain and with the gateway
 *   - Retroactive 5-round Protocol 25 Poseidon2 dispute + 100% refund against any tampered turn
 *   - Clean `cooperative_close` settlement on shutdown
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
}

export interface SessionDisputeResult {
  turnIndex: number;
  streamId: string;
  dryRun: boolean;
  convergedLayer: number;
  rounds: number;
  bundle: MppDisputeBundle;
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
  channelId: bigint | null;
  cumulativeTokens: bigint;
  spentStroops: bigint;
  refundStroops: bigint;
  cooperativeCloseTxHash?: string;
  settledChannel?: StreamChannelRecord;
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
  closed = false;

  private turnQueue: Promise<unknown> = Promise.resolve();
  private openPromise: Promise<bigint> | null = null;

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

  get remainingStroops(): bigint {
    const rem = this.depositStroops - this.cumulativeAmountStroops;
    return rem > 0n ? rem : 0n;
  }

  get remainingTokens(): bigint {
    return this.remainingStroops / this.pricePerTokenStroops;
  }

  getStatusSnapshot() {
    return {
      ok: !this.closed,
      channel_id: this.channelId !== null ? Number(this.channelId) : null,
      open: this.channelId !== null && !this.closed,
      closed: this.closed,
      no_onchain: this.noOnchain,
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
      spent_stroops: Number(this.cumulativeAmountStroops),
      spent_xlm: formatStroopsToXlm(this.cumulativeAmountStroops),
      remaining_stroops: Number(this.remainingStroops),
      remaining_xlm: formatStroopsToXlm(this.remainingStroops),
      remaining_tokens: Number(this.remainingTokens),
      cumulative_tokens: Number(this.cumulativeTokens),
      voucher_seq: Number(this.voucherSeq),
      opened_tx_hash: this.openedTxHash,
      opened_ledger: this.openedLedger,
      turns: this.turns.map((t) => ({
        turn_index: t.turnIndex,
        stream_id: t.streamId,
        turn_tokens: t.turnTokens,
        cumulative_tokens: t.cumulativeTokens,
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
    if (this.closed) {
      throw new Error("MPP payment channel is already closed.");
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
    const run = this.turnQueue.then(() => this.executeTurn(req, callbacks));
    this.turnQueue = run.catch(() => undefined);
    return run;
  }

  private async executeTurn(
    req: SessionTurnRequest,
    callbacks: SessionTurnCallbacks,
  ): Promise<SessionTurnResult> {
    if (this.closed) {
      throw new Error("MPP payment channel is already closed.");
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
    if (this.remainingStroops < this.pricePerTokenStroops) {
      throw new ChannelBudgetError(this.remainingStroops, this.pricePerTokenStroops);
    }

    // 3. Ensure channel is open
    const channelId = await this.ensureOpen();

    const requestedMax = Math.max(
      1,
      Math.min(2048, Math.trunc(req.maxTokens ?? this.defaultMaxTokens)),
    );
    const maxAffordable = Number(this.remainingTokens);
    const maxNewTokens = Math.min(requestedMax, maxAffordable);
    const simulateFraud = req.simulateFraud ?? this.defaultSimulateFraud;
    const priorTokens = Number(this.cumulativeTokens);

    let activeStreamId: string | null = null;
    let voucherPostChain: Promise<void> = Promise.resolve();
    const voucherErrors: Error[] = [];
    const streamedChunks: string[] = [];

    const onAbort = () => {
      if (activeStreamId) {
        void stopMppStream(this.providerUrl, activeStreamId).catch(() => undefined);
      }
    };
    if (req.signal) {
      if (req.signal.aborted) {
        throw new Error("Request aborted before streaming started.");
      }
      req.signal.addEventListener("abort", onAbort, { once: true });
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
          signal: req.signal,
        },
        {
          onMeta: (m) => {
            activeStreamId = m.stream_id;
            callbacks.onStreamId?.(m.stream_id, channelId);
          },
          onToken: (t) => {
            if (!activeStreamId) activeStreamId = t.stream_id;
            streamedChunks.push(t.token_text);
            callbacks.onToken?.(t);
            if (t.needs_voucher && activeStreamId) {
              void enqueueVoucher(
                activeStreamId,
                BigInt(t.cumulative_tokens),
                BigInt(t.cumulative_amount_stroops),
                ZERO_HASH_32_HEX,
                ZERO_HASH_32_HEX,
              ).catch(() => undefined);
            }
          },
          onVoucherAck: (ack) => {
            callbacks.onVoucherAck?.(ack);
          },
        },
      );

      await voucherPostChain;

      if (streamRes.streamError) {
        throw new Error(
          `Provider SSE error (${streamRes.streamError.error}): ${streamRes.streamError.detail}`,
        );
      }
      if (voucherErrors.length > 0) {
        throw new Error(`Off-chain voucher error: ${voucherErrors[0].message}`);
      }
      const receipt = streamRes.receipt;
      if (!receipt) {
        throw new Error("Stream ended without a final Poseidon2 receipt.");
      }

      const cumTokens = BigInt(receipt.channel_cumulative_tokens ?? receipt.tokens_streamed);
      const cumAmount = BigInt(
        receipt.channel_cumulative_amount_stroops ?? receipt.cumulative_amount_stroops,
      );
      const turnTokens = receipt.turn_tokens ?? Number(cumTokens - this.cumulativeTokens);

      const finalVoucher = await enqueueVoucher(
        receipt.stream_id,
        cumTokens,
        cumAmount,
        receipt.trace_root,
        receipt.response_hash,
      );

      this.cumulativeTokens = cumTokens;
      this.cumulativeAmountStroops = cumAmount;
      this.latestFinalVoucher = finalVoucher;

      const recorded: RecordedTurn = {
        turnIndex: receipt.turn_index ?? this.turns.length + 1,
        streamId: receipt.stream_id,
        turnTokens,
        cumulativeTokens: Number(cumTokens),
        cumulativeAmountStroops: cumAmount,
        traceRoot: receipt.trace_root,
        responseHash: receipt.response_hash,
        tokPerSec: receipt.tok_per_sec,
        elapsedMs: receipt.elapsed_ms,
        stopped: Boolean(receipt.stopped),
        tampered: Boolean(receipt.bait_and_switch_tampered),
        tamperedLayer: receipt.tampered_layer,
        tamperedRow: receipt.tampered_row,
        finalVoucher,
      };
      this.turns.push(recorded);

      const fullText = receipt.answer_text || receipt.full_text || streamedChunks.join("");
      return { turn: recorded, receipt, fullText };
    } finally {
      if (req.signal) {
        req.signal.removeEventListener("abort", onAbort);
      }
    }
  }

  async topUp(extraXlm: number | string): Promise<{
    channelId: bigint;
    extraStroops: bigint;
    newDepositStroops: bigint;
    txHash: string | null;
  }> {
    if (this.closed) {
      throw new Error("Cannot top up a closed MPP channel.");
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
      this.depositStroops = res.channel.deposit;
    } else {
      this.depositStroops += extraStroops;
    }
    await topUpMppChannel(this.providerUrl, Number(channelId), Number(this.depositStroops));
    this.log(
      `Topped up channel #${channelId} by +${formatStroopsToXlm(extraStroops)} XLM -> total ${formatStroopsToXlm(this.depositStroops)} XLM`,
    );
    return {
      channelId,
      extraStroops,
      newDepositStroops: this.depositStroops,
      txHash,
    };
  }

  async disputeTurn(turnIndex?: number): Promise<SessionDisputeResult> {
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

    if (this.noOnchain || !this.providerKeypair) {
      let lo = 0;
      let hi = bundle.num_layers - 1;
      let rounds = 0;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        rounds += 1;
        if (workerLayers[mid] === honestLayers[mid]) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      return {
        turnIndex: target.turnIndex,
        streamId: target.streamId,
        dryRun: true,
        convergedLayer: lo,
        rounds,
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

    // Sign a cumulative voucher bound specifically to the disputed turn's trace_root & response_hash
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
      const agrees = workerMid === honestLayers[mid];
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
    this.closed = true;

    return {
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
  }

  async close(): Promise<SessionCloseResult> {
    if (this.closed) {
      return {
        alreadyClosed: true,
        neverOpened: this.channelId === null,
        noOnchain: this.noOnchain,
        channelId: this.channelId,
        cumulativeTokens: this.cumulativeTokens,
        spentStroops: this.cumulativeAmountStroops,
        refundStroops: this.remainingStroops,
        finalVoucher: this.latestFinalVoucher,
        note: "Channel already closed.",
      };
    }

    if (this.channelId === null) {
      this.closed = true;
      return {
        alreadyClosed: false,
        neverOpened: true,
        noOnchain: this.noOnchain,
        channelId: null,
        cumulativeTokens: 0n,
        spentStroops: 0n,
        refundStroops: this.depositStroops,
        finalVoucher: null,
        note: "No inference requests were sent; no on-chain channel was opened.",
      };
    }

    if (this.noOnchain) {
      this.closed = true;
      return {
        alreadyClosed: false,
        neverOpened: false,
        noOnchain: true,
        channelId: this.channelId,
        cumulativeTokens: this.cumulativeTokens,
        spentStroops: this.cumulativeAmountStroops,
        refundStroops: this.remainingStroops,
        finalVoucher: this.latestFinalVoucher,
        note: "Closed offline mock channel.",
      };
    }

    if (this.providerKeypair) {
      // Execute instant cooperative_close (even if 0 tokens, voucherSeq=1 settles cleanly and refunds 100%)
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
      this.closed = true;
      return {
        alreadyClosed: false,
        neverOpened: false,
        noOnchain: false,
        channelId: this.channelId,
        cumulativeTokens: voucher.cumulativeTokens,
        spentStroops: voucher.cumulativeAmountStroops,
        refundStroops: this.depositStroops - voucher.cumulativeAmountStroops,
        cooperativeCloseTxHash: closed.txHash,
        settledChannel: closed.value,
        finalVoucher: voucher,
        note: "Settled via cooperative_close on Stellar Testnet.",
      };
    }

    this.closed = true;
    return {
      alreadyClosed: false,
      neverOpened: false,
      noOnchain: false,
      channelId: this.channelId,
      cumulativeTokens: this.cumulativeTokens,
      spentStroops: this.cumulativeAmountStroops,
      refundStroops: this.remainingStroops,
      finalVoucher: this.latestFinalVoucher,
      note: "Final cumulative Ed25519 voucher delivered to provider for unilateral initiate_close / settle_channel (or buyer emergency_refund after expiry).",
    };
  }
}
