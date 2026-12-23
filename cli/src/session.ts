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
  MAX_REPLY_TOKENS,
  TESTNET_DEFAULTS,
  createNetworkConfig,
  formatPricePerToken,
  formatUsdc,
  formatUsdcUnits,
  txExplorerUrl,
  usdcToUnits,
  type StellarNetworkConfig,
} from "./config.js";
import {
  MppStreamRejectedError,
  MppVoucherRejectedError,
  RELAY_BILL_TIMEOUT_MS,
  assertHostPaymentToken,
  fetchMppChannelStatus,
  fetchMppDisputeBundle,
  fetchMppInfo,
  postMppVoucher,
  probeMpp402,
  requireMidLayerProof,
  stopMppStream,
  sentInputBytes,
  streamWithReceiptRecovery,
  fetchMppReceipt,
  missedTokenEvents,
  unpayableChargeError,
  topUpMppChannel,
  type MppAdvertisedModel,
  type MppBedrockUsage,
  type MppChatMessage,
  type MppDisputeBundle,
  type MppErrorEvent,
  type MppMetaEvent,
  type MppProviderInfo,
  type MppReasoningEffort,
  type MppUsageRates,
  type MppReceiptEvent,
  type MppTokenEvent,
  type MppToolCall,
  type MppToolChoice,
  type MppToolDefinition,
  type MppVoucherAckEvent,
} from "./mpp.js";
import {
  ChannelLeaseBusyError,
  assertChannelLeasesAvailable,
  claimAdoptablePendingOpen,
  claimExplicitPendingOpen,
  claimLiveChannel,
  claimSavedWallet,
  clearOwnedPendingOpen,
  deleteChannelCheckpoint,
  isChannelLeaseLost,
  listAdoptablePendingOpens,
  listChannelCheckpoints,
  setAsidePendingOpen,
  type BisectionState,
  type SavedWallet,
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
import {
  formatPrivacyWarning,
  scanPromptForSecrets,
  type PrivacyFinding,
  type PrivacyScanResult,
} from "./privacy.js";
import {
  SorobanCallError,
  StellarMppClient,
  fundWithFriendbot,
  resolveOrCreateWallet,
  type ChannelTierName,
  type OpmlFraudVerdictRecord,
  type OpmlJobRecord,
  type OpmlModelConfigRecord,
  type StreamChannelRecord,
  type SubmittedTxInfo,
} from "./stellar.js";
import {
  StreamTurnValidator,
  VoucherIntegrityError,
  affordableReplyTokens,
  agreeUsageRates,
  inputReserve,
  matchOwedReply,
  parseNonNegBigInt,
  readOpenCharges,
  receiptProblem,
  replyBudget,
  voucherTotals,
  withRequest,
  type FinalChargeVerdict,
  type OpenCharge,
} from "./stream_validator.js";
import {
  ZERO_HASH_32_HEX,
  keypairRawPublicKeyHex,
  resolveVoucherVersion,
  signVoucher,
  verifyVoucher,
  type VoucherVersion,
} from "./voucher.js";

export { VoucherIntegrityError };

/** Longest wait for the receipt of a stopped reply that ends without a bill. */
export const CANCEL_RECEIPT_DRAIN_TIMEOUT_MS = 15_000;
export const FAILED_STREAM_VOUCHER_DRAIN_MS = 2_000;
/** Says why the next reply, or shutting down, can take a while after a stop. */
export const STOPPED_REPLY_NOTE = `[charge] Reply stopped. Waiting up to ${RELAY_BILL_TIMEOUT_MS / 1000} seconds for the relay's bill for its input and thinking.`;

/** ~24h at 5s per ledger: long enough for a working day behind one proxy. */
export const PROXY_TTL_LEDGERS = 17_280;
/** Stop spending ~5 minutes before expiry, when anyone may refund the whole deposit. */
const EXPIRY_MARGIN_LEDGERS = 60;
const LEDGER_SAMPLE_MAX_AGE_MS = 10 * 60_000;

const PROVIDER_CLOSE_DISPUTE_MESSAGE =
  "The provider already started closing this channel on-chain without an opml-judge job_id; disputing a jobless close is not supported yet, and the turn records and evidence stay saved.";

const CONNECT_FAILURES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** A transaction that can no longer land, and whose result the RPC no longer has. */
function isOutcomeUnknowable(
  lookup: Awaited<ReturnType<StellarMppClient["lookupOpenChannelTx"]>>,
  tx: SubmittedTxInfo,
): boolean {
  return (
    lookup.status === "NOT_FOUND" &&
    lookup.latestLedgerCloseTime !== null &&
    tx.maxTimeUnix !== null &&
    lookup.latestLedgerCloseTime > tx.maxTimeUnix
  );
}

/** The connection was never made, so the request cannot have reached the provider. */
export function neverConnected(err: unknown): boolean {
  const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
  return typeof cause?.code === "string" && CONNECT_FAILURES.has(cause.code);
}

/** The provider answered no, or never got the request: it started no reply, so it is owed nothing. */
export function refusedOutright(err: unknown): boolean {
  if (!(err instanceof MppStreamRejectedError)) return neverConnected(err);
  // Something on the way may have sent the request twice. The second copy is then refused because the
  // reply that the first one got is unpaid or still running, so what was saved for it is still needed.
  return err.status < 500 && err.status !== 409 && err.errorCode !== "final_charge_unpaid";
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class PrivacyGuardError extends Error {
  readonly scan: PrivacyScanResult;
  readonly warningText: string;

  constructor(scan: PrivacyScanResult, privacyTier: string = "OPEN_TIER") {
    const warningText = formatPrivacyWarning(scan, privacyTier);
    super(
      privacyTier === "UNVERIFIED_RELAY"
        ? "Prompt blocked by Starcast client-side Secret/PII Guard (UNVERIFIED_RELAY host)."
        : "Prompt blocked by Starcast client-side Secret/PII Guard (Open Tier host).",
    );
    this.name = "PrivacyGuardError";
    this.scan = scan;
    this.warningText = warningText;
  }
}

/**
 * Refuse a prompt that carries secrets. HIGH findings block in every role. MEDIUM findings (e.g.
 * emails) block in user prompts and only warn in tool/system/assistant messages, so git metadata
 * or package.json emails in coding-agent tool outputs do not brick the session.
 */
export function assertPromptIsPrivate(
  req: Pick<SessionTurnRequest, "messages" | "tools" | "stop">,
  privacyTier: string,
  log: (line: string) => void,
): void {
  const blockingFindings: PrivacyFinding[] = [];
  const warningFindings: PrivacyFinding[] = [];
  const seenBlock = new Set<string>();
  const seenWarn = new Set<string>();

  const recordFindings = (text: string, blockMedium: boolean) => {
    if (!text) return;
    const scan = scanPromptForSecrets(text);
    for (const f of scan.findings) {
      const key = `${f.kind}:${f.preview}`;
      const shouldBlock = f.severity === "HIGH" || blockMedium;
      if (shouldBlock) {
        if (!seenBlock.has(key) && blockingFindings.length < 20) {
          seenBlock.add(key);
          blockingFindings.push(f);
        }
      } else if (!seenWarn.has(key) && warningFindings.length < 10) {
        seenWarn.add(key);
        warningFindings.push(f);
      }
    }
  };

  for (const m of req.messages) {
    const parts: string[] = [];
    if (typeof m.content === "string" && m.content.length > 0) {
      parts.push(m.content);
    }
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls) {
        if (call.id) parts.push(call.id);
        if (call.function?.name) parts.push(call.function.name);
        if (call.function?.arguments) parts.push(call.function.arguments);
      }
    }
    if (m.role === "tool") {
      if (m.tool_call_id) parts.push(m.tool_call_id);
      if (m.name) parts.push(m.name);
    }
    if (parts.length > 0) {
      recordFindings(parts.join("\n"), m.role === "user");
    }
  }
  if (req.tools && req.tools.length > 0) {
    recordFindings(JSON.stringify(req.tools), false);
  }
  if (req.stop !== undefined) {
    recordFindings(Array.isArray(req.stop) ? req.stop.join("\n") : req.stop, false);
  }

  if (blockingFindings.length > 0) {
    throw new PrivacyGuardError(
      {
        safe: false,
        hasHighSeverity: blockingFindings.some((f) => f.severity === "HIGH"),
        findings: blockingFindings,
      },
      privacyTier,
    );
  }
  if (warningFindings.length > 0) {
    const kinds = [...new Set(warningFindings.map((f) => f.kind))].join(", ");
    log(
      `[privacy] Warning (non-blocking MEDIUM PII in system/tool/assistant context): ${warningFindings.length} item(s) [${kinds}].`,
    );
  }
}

export class ChannelBudgetError extends Error {
  readonly remainingStroops: bigint;
  readonly pricePerTokenStroops: bigint;

  constructor(remainingStroops: bigint, pricePerTokenStroops: bigint, inputStroops = 0n) {
    const input =
      inputStroops > 0n ? `, plus ${formatUsdcUnits(inputStroops)} USDC set aside for this request's input` : "";
    super(
      `Channel budget exhausted (${formatUsdcUnits(remainingStroops)} USDC left; need at least ${formatUsdcUnits(pricePerTokenStroops)} USDC per token${input}). Call top_up to add USDC.`,
    );
    this.name = "ChannelBudgetError";
    this.remainingStroops = remainingStroops;
    this.pricePerTokenStroops = pricePerTokenStroops;
  }
}

export function describeUsageRates(rates: MppUsageRates | undefined): string {
  if (!rates) return "no final charge now";
  const usdc = (units: number) => formatUsdcUnits(BigInt(units));
  const above = rates.long_prompt ? `, more above ${rates.long_prompt.over_tokens} input tokens` : "";
  return `per 1M tokens: input ${usdc(rates.input_stroops_per_1m)}, cache read ${usdc(rates.cache_read_stroops_per_1m)}, cache write ${usdc(rates.cache_write_stroops_per_1m)}, output ${usdc(rates.output_stroops_per_1m)} USDC${above}`;
}

export class ContextLengthExceededError extends MppStreamRejectedError {
  constructor(
    message: string,
    opts?: { promptTokens?: number; maxModelLen?: number },
  ) {
    super(400, message, {
      errorCode: "context_length_exceeded",
      promptTokens: opts?.promptTokens,
      maxModelLen: opts?.maxModelLen,
    });
    this.name = "ContextLengthExceededError";
  }
}

const PRE_TOKEN_ERROR_STATUS = new Map([
  ["rate_limit_exceeded", 429],
  ["model_access_denied", 403],
  ["unknown_model", 400],
  ["unverified_relay", 400],
  ["invalid_request", 400],
  ["upstream_unavailable", 503],
]);

/** The HTTP-style refusal behind an SSE `error` that came before any token, or null if unknown. */
export function preTokenRejection(
  event: MppErrorEvent,
  promptTokens?: number,
  maxModelLen?: number,
): MppStreamRejectedError | null {
  if (event.error === "context_length_exceeded") {
    return new ContextLengthExceededError(event.detail, { promptTokens, maxModelLen });
  }
  const status = PRE_TOKEN_ERROR_STATUS.get(event.error);
  return status ? new MppStreamRejectedError(status, event.detail, { errorCode: event.error }) : null;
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

/** Closing would pay for a turn this session recorded as tampered. */
export class TamperedTurnError extends Error {
  constructor(
    readonly channelId: bigint,
    readonly turnIndexes: number[],
    expiryLedger: number | null,
  ) {
    super(
      `Not paying for channel #${channelId}: turn ${turnIndexes.map((i) => `#${i}`).join(", ")} was flagged as tampered and not disputed. ` +
        `Dispute it with POST /v1/mpp/dispute, pay anyway with POST /v1/mpp/close {"accept_tampered": true}, ` +
        `or take the full deposit back after expiry${expiryLedger ? ` (ledger ${expiryLedger})` : ""} with \`starcast refund --id ${channelId}\`.`,
    );
    this.name = "TamperedTurnError";
  }
}

export class ChannelExpiredError extends Error {
  constructor(channelId: bigint, expiryLedger: number) {
    super(
      `Channel #${channelId} expires at ledger ${expiryLedger}, so no more can be spent on it. Close it, then restart the proxy to open a new channel.`,
    );
    this.name = "ChannelExpiredError";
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

function isDefinitiveTxFailure(err: unknown): boolean {
  return (
    err instanceof SorobanCallError &&
    (err.outcome === "rejected" || err.outcome === "failed")
  );
}

/** `initiate_close` can never accept this job again: it is finalized (25) or its window is too short (31). */
function isStaleJobError(err: unknown): boolean {
  return (
    err instanceof SorobanCallError &&
    isDefinitiveTxFailure(err) &&
    err.contractLabel === "mpp-stream-channel" &&
    (err.code === 25 || err.code === 31)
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
  bisectionState: BisectionState | null;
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

export function isUnverifiedRelayProvider(info: MppProviderInfo): boolean {
  return (
    info.privacy_tier === "UNVERIFIED_RELAY" ||
    info.verification_mode === "unverified_relay" ||
    info.supports_opml_dispute === false
  );
}

export function findAdvertisedModel(
  info: MppProviderInfo,
  model: string,
): MppAdvertisedModel | undefined {
  const target = model.trim();
  return info.models?.find(
    (m) => m.id === target || m.alias === target || m.bedrock_model_id === target,
  );
}

/** Most tokens one reply may have when a model states no limit of its own. */
export function providerMaxNewTokens(info: MppProviderInfo): number {
  const cap = info.max_new_tokens_cap;
  return typeof cap === "number" && Number.isInteger(cap) && cap >= 1 ? Math.min(cap, MAX_REPLY_TOKENS) : 2048;
}

/** A gateway refuses more than its own cap, even for a model that could write more. */
export function modelMaxOutputTokens(
  matched: MppAdvertisedModel | undefined,
  gatewayCap: number,
): number {
  const modelCap = matched?.max_output_tokens;
  return typeof modelCap === "number" && Number.isInteger(modelCap) && modelCap >= 1
    ? Math.min(modelCap, gatewayCap)
    : gatewayCap;
}

export function modelPricePerTokenStroops(
  matched: MppAdvertisedModel | undefined,
  fallback: bigint,
): bigint {
  const rawPrice = matched?.price_per_token_stroops ?? matched?.output_price_per_token_stroops;
  return typeof rawPrice === "number" && Number.isSafeInteger(rawPrice) && rawPrice >= 1
    ? BigInt(rawPrice)
    : fallback;
}

/** Whether a model takes tools, or null when only the provider-wide flag can tell. */
export function advertisedToolSupport(matched: MppAdvertisedModel | undefined): boolean | null {
  return typeof matched?.supports_tools === "boolean" ? matched.supports_tools : null;
}

export function toolsUnsupportedError(modelId?: string): MppStreamRejectedError {
  return new MppStreamRejectedError(
    400,
    `${modelId ? `Model "${modelId}"` : "This provider"} does not support tool calling. Remove 'tools' or set 'tool_choice' to "none".`,
    { errorCode: "tools_unsupported" },
  );
}

export interface RecordedTurn {
  turnIndex: number;
  streamId: string;
  modelId?: string;
  turnTokens: number;
  cumulativeTokens: number;
  cumulativeAmountStroops: bigint;
  traceRoot: string;
  responseHash: string;
  tokPerSec: number;
  elapsedMs: number;
  stopped: boolean;
  finishReason: "stop" | "length" | "tool_calls";
  tampered: boolean;
  tamperedLayer: number | null;
  tamperedRow: number | null;
  finalVoucher: SignedFinalVoucher;
  disputeBundle?: MppDisputeBundle;
}

export interface SessionInitOptions {
  providerUrl: string;
  budgetUsdc: number;
  defaultModel?: string;
  maxPricePerTokenStroops?: bigint;
  maxTokensDefault?: number;
  cadence?: number;
  strictVouchers?: boolean;
  simulateFraud?: boolean;
  fraudLayer?: number;
  fraudRow?: number;
  fraudDelta?: number;
  allowSensitive?: boolean;
  noOnchain?: boolean;
  /** Explicitly force legacy v1 `open_channel` even for Tier B relay providers. */
  legacyV1Contract?: boolean;
  eagerOpen?: boolean;
  resumeOpenTxHash?: string;
  /** Resume this on-chain channel instead of looking for a saved one. */
  resumeChannelId?: bigint;
  /** Ignore saved channels and unfinished opens, and always fund a new channel. */
  newChannel?: boolean;
  ttlLedgers?: number;
  streamIdleTimeoutMs?: number;
  walletSecret?: string;
  providerWalletSecret?: string;
  providerAddressOverride?: string;
  networkOverrides?: Partial<StellarNetworkConfig>;
  logger?: (line: string) => void;
}

export interface SessionTurnRequest {
  model?: string;
  messages: MppChatMessage[];
  tools?: MppToolDefinition[];
  toolChoice?: MppToolChoice;
  parallelToolCalls?: boolean;
  temperature?: number;
  topP?: number;
  stop?: string | string[];
  reasoningEffort?: MppReasoningEffort;
  maxTokens?: number;
  simulateFraud?: boolean;
  fraudLayer?: number;
  fraudRow?: number;
  fraudDelta?: number;
  allowSensitive?: boolean;
  signal?: AbortSignal;
}

export interface SessionTurnCallbacks {
  onMeta?: (evt: MppMetaEvent) => void;
  onStreamId?: (streamId: string, channelId: bigint) => void;
  onToken?: (evt: MppTokenEvent) => void;
  onVoucherAck?: (evt: MppVoucherAckEvent) => void;
}

export interface SessionTurnResult {
  turn: RecordedTurn;
  receipt: MppReceiptEvent;
  modelId: string;
  bedrockUsage?: MppBedrockUsage;
  fullText: string;
  toolCalls: MppToolCall[];
  promptTokens?: number;
  abortedByClient: boolean;
  /** Set when the receipt carried a final charge: paid with the reply, or declined. */
  finalCharge?: FinalChargeVerdict;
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
  awaitingProviderCommit?: boolean;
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

/** Use the given wallet, or lock the saved Testnet wallet, creating and funding it on first use. */
export async function openClientWallet(
  walletSecret: string | undefined,
  stellar: StellarMppClient,
  log: (line: string) => void,
  onWalletLocked: (release: () => void) => void,
): Promise<{ keypair: Keypair; saved: SavedWallet | null }> {
  if (walletSecret) {
    const { keypair } = await resolveOrCreateWallet(walletSecret);
    log(`Client wallet ready: ${keypair.publicKey()} (provided)`);
    return { keypair, saved: null };
  }
  if (stellar.config.networkPassphrase !== TESTNET_DEFAULTS.networkPassphrase) {
    throw new Error(
      "Auto-created Testnet wallet and Friendbot funding are only available on Stellar Testnet. Pass --wallet (or STARCAST_WALLET_SECRET) for custom/Mainnet networks.",
    );
  }
  const saved = await claimSavedWallet(crypto.randomUUID(), () => Keypair.random().secret());
  onWalletLocked(saved.release);
  const keypair = Keypair.fromSecret(saved.secret);
  if (saved.created) {
    await fundWithFriendbot(keypair.publicKey(), stellar.config.friendbotUrl);
  }
  log(
    `Client wallet ready: ${keypair.publicKey()} (${saved.created ? "new Testnet wallet, funded by Friendbot and saved to" : "reused saved wallet in"} ${saved.filePath})`,
  );
  return { keypair, saved };
}

export class MppChannelSession {
  readonly providerUrl: string;
  readonly stellar: StellarMppClient;
  /** Its models, prices and final charge are read again when the provider says they changed. */
  providerInfo: MppProviderInfo;
  readonly onchainModel: OpmlModelConfigRecord | null;
  readonly clientKeypair: Keypair;
  readonly clientEd25519PkHex: string;
  readonly providerKeypair: Keypair | null;
  /** The provider key is a demo wallet this session created and funded, not a --provider-wallet. */
  private readonly providerAutoFunded: boolean;
  readonly providerAddress: string;
  readonly modelSlot: number;
  readonly modelId: string;
  readonly weightsRoot: string;
  readonly voucherVersion: VoucherVersion;
  readonly channelTier: ChannelTierName;
  readonly settlementMode: string;
  private readonly maxPricePerTokenStroops?: bigint;
  private readonly legacyV1Contract: boolean;
  pricePerTokenStroops: bigint;
  readonly cadence: number;
  readonly strictVouchers: boolean;
  readonly maxNewTokensCap: number;
  readonly maxModelLen: number | null;
  private toolsSupported: boolean;
  readonly defaultMaxTokens: number;
  readonly defaultSimulateFraud: boolean;
  readonly defaultFraudLayer?: number;
  readonly defaultFraudRow?: number;
  readonly defaultFraudDelta?: number;
  readonly allowSensitive: boolean;
  readonly noOnchain: boolean;
  private readonly sessionId: string = crypto.randomUUID();
  private readonly requestedResumeOpenTxHash: string | null;
  private readonly requestedResumeChannelId: bigint | null;
  private readonly forceNewChannel: boolean;
  private readonly ttlLedgers: number;
  private readonly streamIdleTimeoutMs: number | undefined;
  private savedWallet: SavedWallet | null;
  private readonly log: (line: string) => void;

  channelId: bigint | null = null;
  openedTxHash: string | null = null;
  openedLedger: number | null = null;
  expiryLedger: number | null = null;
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
  /** A reply whose final charge may still be owed, saved to check it later. */
  private openCharge: OpenCharge | null = null;
  /** What arrived of that reply. Not saved: replies are not written to disk. */
  private arrived: StreamTurnValidator | null = null;
  /** Requests sent after that reply that got no answer. The relay may have run one of them. */
  private unanswered: OpenCharge[] = [];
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
  /**
   * A stream that broke off in this process, with the total tokens we actually received.
   * `rejected` means the provider answered with an error, so nothing can have been in transit.
   */
  private interruptedTurn: {
    streamId: string | null;
    receivedTokens: bigint;
    rejected: boolean;
  } | null = null;
  /** Tokens accepted as lost in transit since the last completed reply. */
  private inTransitAccepted = 0n;
  private closeOnlyReason: string | null = null;
  /** Set once the provider broke the final charge rules. No new turn is paid; closing still works. */
  private paymentBlockReason: string | null = null;
  private readonly chargeWarnings = new Set<string>();
  /**
   * Highest channel total in any voucher we signed, interim ones included. The provider can still
   * claim it on-chain, so our total never goes below it.
   */
  private highestSignedTokens = 0n;
  /** A total the user chose while the gateway's own count could not be read. */
  private uncheckedChoice: bigint | null = null;
  private retired = false;
  /** Set at shutdown: an open that has to be sent again is given up instead. */
  private stopResending = false;
  private ledgerSample: { sequence: number; atMs: number } | null = null;
  private cancelTurn: (() => void) | null = null;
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
    providerAutoFunded: boolean;
    providerAddress: string;
    depositStroops: bigint;
    pricePerTokenStroops: bigint;
    maxPricePerTokenStroops?: bigint;
    voucherVersion: VoucherVersion;
    channelTier: ChannelTierName;
    settlementMode: string;
    legacyV1Contract: boolean;
    cadence: number;
    strictVouchers: boolean;
    maxNewTokensCap: number;
    maxModelLen: number | null;
    defaultMaxTokens: number;
    defaultSimulateFraud: boolean;
    defaultFraudLayer?: number;
    defaultFraudRow?: number;
    defaultFraudDelta?: number;
    allowSensitive: boolean;
    noOnchain: boolean;
    requestedResumeOpenTxHash: string | null;
    requestedResumeChannelId: bigint | null;
    forceNewChannel: boolean;
    ttlLedgers: number;
    streamIdleTimeoutMs: number | undefined;
    savedWallet: SavedWallet | null;
    logger: (line: string) => void;
  }) {
    this.providerUrl = params.providerUrl;
    this.stellar = params.stellar;
    this.providerInfo = params.providerInfo;
    this.onchainModel = params.onchainModel;
    this.clientKeypair = params.clientKeypair;
    this.clientEd25519PkHex = keypairRawPublicKeyHex(params.clientKeypair);
    this.providerKeypair = params.providerKeypair;
    this.providerAutoFunded = params.providerAutoFunded;
    this.providerAddress = params.providerAddress;
    this.modelSlot = params.providerInfo.model_slot;
    this.modelId = params.providerInfo.model_id;
    this.weightsRoot = params.providerInfo.weights_root;
    this.depositStroops = params.depositStroops;
    this.pricePerTokenStroops = params.pricePerTokenStroops;
    this.maxPricePerTokenStroops = params.maxPricePerTokenStroops;
    this.voucherVersion = params.voucherVersion;
    this.channelTier = params.channelTier;
    this.settlementMode = params.settlementMode;
    this.legacyV1Contract = params.legacyV1Contract;
    this.cadence = params.cadence;
    this.strictVouchers = params.strictVouchers;
    this.maxNewTokensCap = params.maxNewTokensCap;
    this.maxModelLen = params.maxModelLen;
    this.toolsSupported = params.providerInfo.supports_tools === true;
    this.defaultMaxTokens = params.defaultMaxTokens;
    this.defaultSimulateFraud = params.defaultSimulateFraud;
    this.defaultFraudLayer = params.defaultFraudLayer;
    this.defaultFraudRow = params.defaultFraudRow;
    this.defaultFraudDelta = params.defaultFraudDelta;
    this.allowSensitive = params.allowSensitive;
    this.noOnchain = params.noOnchain;
    this.requestedResumeOpenTxHash = params.requestedResumeOpenTxHash;
    this.requestedResumeChannelId = params.requestedResumeChannelId;
    this.forceNewChannel = params.forceNewChannel;
    this.ttlLedgers = params.ttlLedgers;
    this.streamIdleTimeoutMs = params.streamIdleTimeoutMs;
    this.savedWallet = params.savedWallet;
    this.log = params.logger;
  }

  static async init(opts: SessionInitOptions): Promise<MppChannelSession> {
    let releaseWallet: (() => void) | null = null;
    try {
      return await MppChannelSession.create(opts, (release) => {
        releaseWallet = release;
      });
    } catch (err) {
      (releaseWallet as (() => void) | null)?.();
      throw err;
    }
  }

  private static async create(
    opts: SessionInitOptions,
    onWalletLocked: (release: () => void) => void,
  ): Promise<MppChannelSession> {
    const log = opts.logger ?? (() => {});
    const cadence = opts.cadence ?? TESTNET_DEFAULTS.defaultVoucherCadence;
    const defaultMaxTokens = opts.maxTokensDefault ?? TESTNET_DEFAULTS.defaultMaxTokens;
    const depositStroops = usdcToUnits(opts.budgetUsdc);
    if (depositStroops <= 0n) {
      throw new Error("Budget must be greater than 0 USDC.");
    }

    const networkCfg = createNetworkConfig(opts.networkOverrides ?? {});
    const stellar = new StellarMppClient(networkCfg);

    const providerInfo = await fetchMppInfo(opts.providerUrl);
    const advertisedCap = providerMaxNewTokens(providerInfo);
    const maxModelLen =
      typeof providerInfo.max_model_len === "number" &&
      Number.isInteger(providerInfo.max_model_len) &&
      providerInfo.max_model_len >= 64
        ? providerInfo.max_model_len
        : null;
    const clampedDefaultMaxTokens = Math.min(defaultMaxTokens, advertisedCap);
    const probe = await probeMpp402(
      opts.providerUrl,
      "MPP discovery probe",
      clampedDefaultMaxTokens,
      cadence,
      opts.defaultModel,
    );
    const ch = probe.challenge;
    // Only the challenge is checked against the chain below, so /info must describe the same model.
    if (
      providerInfo.model_slot !== ch.model_slot ||
      providerInfo.weights_root.toLowerCase() !== ch.weights_root.toLowerCase()
    ) {
      throw new Error(
        `Provider describes two different models: /api/mpp/info says slot #${providerInfo.model_slot} (${providerInfo.weights_root}), its payment challenge says slot #${ch.model_slot} (${ch.weights_root}).`,
      );
    }
    if (ch.privacy_tier && ch.privacy_tier !== providerInfo.privacy_tier) {
      throw new Error(
        `Provider describes two different privacy tiers: /api/mpp/info says ${providerInfo.privacy_tier}, its payment challenge says ${ch.privacy_tier}.`,
      );
    }
    if (
      providerInfo.voucher_version !== undefined &&
      ch.voucher_version !== undefined &&
      providerInfo.voucher_version !== ch.voucher_version
    ) {
      throw new Error(
        `Provider describes two different voucher versions: /api/mpp/info says v${providerInfo.voucher_version}, its payment challenge says v${ch.voucher_version}.`,
      );
    }
    const voucherVersion = resolveVoucherVersion({
      advertisedVersion: ch.voucher_version ?? providerInfo.voucher_version,
      advertisedNetworkIdHex: ch.network_id_hex ?? providerInfo.network_id_hex,
      configuredNetworkPassphrase: networkCfg.networkPassphrase,
    });
    const unverifiedRelay = isUnverifiedRelayProvider(providerInfo);
    const usesUnilateralRelayV2 =
      unverifiedRelay &&
      (ch.settlement_mode === "unilateral_relay_v2" ||
        providerInfo.settlement_mode === "unilateral_relay_v2" ||
        ch.channel_tier === "unverified_relay" ||
        providerInfo.channel_tier === "unverified_relay");
    const channelTier: ChannelTierName = usesUnilateralRelayV2
      ? "UnverifiedRelay"
      : "OpmlVerified";
    const settlementMode =
      ch.settlement_mode ??
      providerInfo.settlement_mode ??
      (channelTier === "UnverifiedRelay" ? "unilateral_relay_v2" : "opml_judge_v2");
    const quotedPrice = BigInt(ch.price_per_token_stroops);
    if (quotedPrice <= 0n) {
      throw new Error(`Provider advertised invalid price_per_token_stroops (${ch.price_per_token_stroops}).`);
    }
    if (opts.maxPricePerTokenStroops !== undefined && quotedPrice > opts.maxPricePerTokenStroops) {
      throw new Error(
        `Provider price ${formatPricePerToken(quotedPrice)} exceeds configured --max-price limit (${formatPricePerToken(opts.maxPricePerTokenStroops)}). Nothing was deposited.`,
      );
    }
    if (!opts.noOnchain) {
      for (const [flag, configured, advertised] of [
        ["--channel-contract", networkCfg.mppChannelId, ch.channel_contract_id],
        ["--judge-contract", networkCfg.opmlJudgeV2Id, ch.opml_judge_id],
      ]) {
        if (advertised && advertised !== configured) {
          throw new Error(
            `Provider settles through contract ${advertised}, but this proxy is set up for ${configured}. Nothing was deposited. Pass ${flag} ${advertised} if you trust that contract.`,
          );
        }
      }
      assertHostPaymentToken(
        opts.providerUrl,
        [ch.token_contract_id, providerInfo.token_contract_id],
        networkCfg.tokenContractId,
        networkCfg.assetCode,
      );
    }

    let onchainModel: OpmlModelConfigRecord | null = null;
    if (!opts.noOnchain) {
      if (unverifiedRelay) {
        log(
          `[relay] Tier B UNVERIFIED_RELAY (${providerInfo.bedrock_region ?? "hosted API"}): skipping opml-judge weight check; Poseidon2 fraud proofs and slashing are NOT available on this channel.`,
        );
      } else {
        onchainModel = await stellar.getOpmlModel(ch.model_slot);
        if (onchainModel.modelWeightsRootHex.toLowerCase() !== ch.weights_root.toLowerCase()) {
          throw new Error(
            `Provider weights_root mismatch for Model Slot #${ch.model_slot}: provider=${ch.weights_root} vs on-chain=${onchainModel.modelWeightsRootHex}`,
          );
        }
      }
    }

    let clientKeypair: Keypair;
    let savedWallet: SavedWallet | null = null;
    let providerKeypair: Keypair | null = null;
    let providerAutoFunded = false;
    let providerAddress =
      opts.providerAddressOverride || ch.provider_address || TESTNET_DEFAULTS.defaultProviderAddress;

    if (opts.noOnchain) {
      clientKeypair = opts.walletSecret ? Keypair.fromSecret(opts.walletSecret) : Keypair.random();
      if (opts.providerWalletSecret) {
        providerKeypair = Keypair.fromSecret(opts.providerWalletSecret);
        providerAddress = providerKeypair.publicKey();
      }
    } else {
      const wallet = await openClientWallet(opts.walletSecret, stellar, log, onWalletLocked);
      clientKeypair = wallet.keypair;
      savedWallet = wallet.saved;
      if (opts.providerWalletSecret) {
        providerKeypair = Keypair.fromSecret(opts.providerWalletSecret);
        providerAddress = providerKeypair.publicKey();
      } else if (opts.simulateFraud && !opts.providerAddressOverride) {
        providerKeypair = Keypair.random();
        await fundWithFriendbot(providerKeypair.publicKey(), stellar.config.friendbotUrl);
        // The demo provider stakes on the judge and is paid by the channel: it needs USDC and a trustline.
        await stellar.ensureSpendable(providerKeypair, onchainModel?.minStake ?? 100_000_000n, {
          autoFund: true,
          purpose: "The demo provider's stake",
          log,
        });
        providerAddress = providerKeypair.publicKey();
        providerAutoFunded = true;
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
      providerAutoFunded,
      providerAddress,
      depositStroops,
      pricePerTokenStroops: BigInt(ch.price_per_token_stroops),
      maxPricePerTokenStroops: opts.maxPricePerTokenStroops,
      voucherVersion,
      channelTier,
      settlementMode,
      legacyV1Contract: Boolean(opts.legacyV1Contract),
      cadence,
      strictVouchers: Boolean(opts.strictVouchers),
      maxNewTokensCap: advertisedCap,
      maxModelLen,
      defaultMaxTokens: clampedDefaultMaxTokens,
      defaultSimulateFraud: Boolean(opts.simulateFraud),
      defaultFraudLayer: opts.fraudLayer,
      defaultFraudRow: opts.fraudRow,
      defaultFraudDelta: opts.fraudDelta,
      allowSensitive: Boolean(opts.allowSensitive),
      noOnchain: Boolean(opts.noOnchain),
      requestedResumeOpenTxHash: explicitResumeHash,
      requestedResumeChannelId: opts.noOnchain ? null : (opts.resumeChannelId ?? null),
      forceNewChannel: Boolean(opts.newChannel),
      ttlLedgers: opts.ttlLedgers ?? PROXY_TTL_LEDGERS,
      streamIdleTimeoutMs: opts.streamIdleTimeoutMs,
      savedWallet,
      logger: log,
    });

    if (!opts.noOnchain) {
      if (explicitResumeHash) {
        const claimed = await claimExplicitPendingOpen(explicitResumeHash, session.sessionId);
        session.pendingOpenTx = claimed.tx;
        session.explicitResumeOpen = true;
        session.pendingOpenBackedByLocalFile = claimed.backedByLocalPendingFile;
      } else if (!session.forceNewChannel && session.requestedResumeChannelId === null) {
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

  get isUnverifiedRelay(): boolean {
    return isUnverifiedRelayProvider(this.providerInfo);
  }

  get verificationMode(): string {
    return (
      this.providerInfo.verification_mode ??
      (this.isUnverifiedRelay ? "unverified_relay" : "opml_poseidon2")
    );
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

  /**
   * Check the wallet can pay `units` before locking them. A wallet this CLI saved buys what is
   * missing with test XLM; a `--wallet` is only checked.
   */
  private async ensureFundsFor(units: bigint, purpose: string): Promise<void> {
    await this.stellar.ensureSpendable(this.clientKeypair, units, {
      autoFund: this.savedWallet !== null,
      purpose,
      log: this.log,
    });
  }

  private openRegistryKey(): string {
    return [
      this.stellar.config.networkPassphrase,
      this.stellar.config.mppChannelId,
      this.stellar.config.tokenContractId,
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

  /** `replaces` is an earlier open the ledger confirmed as failed; its record is dropped. */
  private recordPendingOpenTx(tx: SubmittedTxInfo, replaces?: string): void {
    // Persist strictly to disk BEFORE mutating in-memory state or broadcasting.
    recordOwnedPendingOpen(this.openRegistryKey(), this.sessionId, tx);
    if (replaces) clearOwnedPendingOpen(this.sessionId, replaces);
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
          voucherVersion: this.voucherVersion,
          networkPassphrase: this.stellar.config.networkPassphrase,
          channelContractId: this.stellar.config.mppChannelId,
        },
        v.signatureHex,
      )
    );
  }

  private persistChannelCheckpoint(): void {
    if (this.noOnchain || this.channelId === null) return;
    // Every voucher is saved before it is sent, so this also stops one from being sent mid-reply.
    this.assertLeaseHeld();
    const cand = this.pendingFinalVoucherCandidate;
    const checkpoint: PersistedChannelCheckpoint = {
      version: 2,
      channelOwnerKey: this.channelOwnerKey(this.channelId),
      channelId: this.channelId.toString(),
      openTxHash: this.openedTxHash,
      clientAddress: this.clientKeypair.publicKey(),
      providerAddress: this.providerAddress,
      tokenContractId: this.stellar.config.tokenContractId,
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
      ...(this.openCharge ? { openCharge: this.openCharge } : {}),
      ...(this.unanswered.length ? { unanswered: this.unanswered } : {}),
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
      closeOnlyReason: this.closeOnlyReason,
      highestSignedTokens: this.highestSignedTokens.toString(),
      updatedAtMs: Date.now(),
    };
    saveChannelCheckpoint(checkpoint);
    this.pendingLocalCheckpointDirty = false;
  }

  private persistChannelCheckpointBestEffort(): void {
    // A closed session has released the channel, so the saved state may belong to another proxy.
    if (this.noOnchain || this.channelId === null || this.lifecycle === "closed") return;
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
    if (isChannelLeaseLost(this.channelOwnerKey(this.channelId), this.sessionId)) return;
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

  /** Let another proxy use the saved wallet. */
  releaseWallet(): void {
    this.savedWallet?.release();
    this.savedWallet = null;
  }

  /** Stop the turn being streamed, keeping its partial receipt so it can still be settled. */
  cancelActiveTurn(): void {
    this.stopResending = true;
    this.cancelTurn?.();
  }

  /** Give up every lock at shutdown. Requests that arrive later must not sign or spend. */
  retire(): void {
    this.retired = true;
    this.stopResending = true;
    this.releasePendingOpenOwnership();
    this.releaseChannelOwnership();
    this.releaseWallet();
  }

  private assertLeaseHeld(): void {
    if (this.channelId !== null && isChannelLeaseLost(this.channelOwnerKey(this.channelId), this.sessionId)) {
      throw new SessionClosedError(
        this.lifecycle,
        `The lock on channel #${this.channelId} was lost because its helper process was stopped, so another proxy may be using the channel. Restart this proxy to continue.`,
      );
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(async () => {
      if (!this.retired && this.savedWallet?.isLost()) {
        // Take the lock back before another proxy does. If one already has, stop here: two proxies
        // submitting from one wallet would break each other's transactions.
        this.savedWallet = await claimSavedWallet(this.sessionId, () => this.clientKeypair.secret());
      }
      if (this.retired) {
        this.releaseWallet();
        throw new SessionClosedError(this.lifecycle, "The proxy is shutting down.");
      }
      this.assertLeaseHeld();
      return fn();
    });
    this.opQueue = run.catch(() => undefined);
    return run;
  }

  get activeDisputeJobId(): bigint | null {
    return this.activeDispute?.jobId ?? null;
  }

  getStatusSnapshot() {
    const settled = this.settledSummary;
    const topUp = this.pendingTopUpReconciliation;
    // The saved record stays for the next start, but a closed session has nothing left to sync.
    const topUpDone = this.lifecycle === "closed" && topUp?.ledgerConfirmedReadback;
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
      close_only_reason: this.closeOnlyReason,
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
      unreconciled_usdc:
        this.pendingFinalVoucherCandidate !== null
          ? formatUsdcUnits(this.pendingFinalVoucherCandidate.voucher.cumulativeAmountStroops)
          : null,
      active_dispute_job_id:
        this.activeDispute?.jobId !== null && this.activeDispute?.jobId !== undefined
          ? Number(this.activeDispute.jobId)
          : null,
      pending_topup_sync_tx: topUpDone ? null : topUp?.txHash ?? null,
      provider_url: this.providerUrl,
      provider_address: this.providerAddress,
      client_address: this.clientKeypair.publicKey(),
      channel_contract_id: this.stellar.config.mppChannelId,
      opml_judge_id: this.stellar.config.opmlJudgeV2Id,
      model_slot: this.modelSlot,
      model_id: this.modelId,
      weights_root: this.weightsRoot,
      privacy_tier: this.providerInfo.privacy_tier,
      verification_mode: this.verificationMode,
      voucher_version: this.voucherVersion,
      channel_tier: this.channelTier === "UnverifiedRelay" ? "unverified_relay" : "opml_verified",
      settlement_mode: this.settlementMode,
      supports_opml_dispute: !this.isUnverifiedRelay,
      ...(this.providerInfo.bedrock_region
        ? { bedrock_region: this.providerInfo.bedrock_region }
        : {}),
      ...(this.providerInfo.models && this.providerInfo.models.length > 0
        ? { advertised_models: this.providerInfo.models.map((m) => m.id) }
        : {}),
      price_per_token_stroops: Number(this.pricePerTokenStroops),
      deposit_stroops: Number(this.depositStroops),
      deposit_usdc: formatUsdcUnits(this.depositStroops),
      usage_stroops: Number(this.cumulativeAmountStroops),
      usage_usdc: formatUsdcUnits(this.cumulativeAmountStroops),
      spent_stroops:
        settled && settled.paidStroops !== null
          ? Number(settled.paidStroops)
          : Number(this.cumulativeAmountStroops),
      spent_usdc:
        settled && settled.paidStroops !== null
          ? formatUsdcUnits(settled.paidStroops)
          : formatUsdcUnits(this.cumulativeAmountStroops),
      settled_paid_stroops:
        settled && settled.paidStroops !== null ? Number(settled.paidStroops) : null,
      settled_paid_usdc:
        settled && settled.paidStroops !== null
          ? formatUsdcUnits(settled.paidStroops)
          : null,
      settled_refund_stroops:
        settled && settled.refundStroops !== null ? Number(settled.refundStroops) : null,
      settled_refund_usdc:
        settled && settled.refundStroops !== null
          ? formatUsdcUnits(settled.refundStroops)
          : null,
      remaining_stroops: Number(this.remainingStroops),
      remaining_usdc: formatUsdcUnits(this.remainingStroops),
      remaining_tokens: Number(this.remainingTokens),
      cumulative_tokens: Number(this.cumulativeTokens),
      voucher_seq: Number(this.voucherSeq),
      opened_tx_hash: this.openedTxHash,
      opened_ledger: this.openedLedger,
      settlement_tx_hash: settled?.txHash ?? null,
      expiry_ledger: settled?.expiryLedger ?? this.expiryLedger,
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
      this.noteSigned(BigInt(checkpoint.highestSignedTokens ?? "0"));
      if (cpTokens > this.cumulativeTokens) this.cumulativeTokens = cpTokens;
      if (cpAmount > this.cumulativeAmountStroops) this.cumulativeAmountStroops = cpAmount;
      this.persistedTurnsCount = Math.max(this.persistedTurnsCount, checkpoint.turnsCount || 0);

      let restoredVerifiedFinalVoucher = false;
      if (checkpoint.latestFinalVoucher) {
        const restoredVoucher = this.deserializeVoucher(checkpoint.latestFinalVoucher);
        this.noteSigned(restoredVoucher.cumulativeTokens);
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
        this.noteSigned(candVoucher.cumulativeTokens);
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

      ({ openCharge: this.openCharge, unanswered: this.unanswered } = readOpenCharges(checkpoint));

      if (checkpoint.inFlightTurn) {
        this.inFlightTurn = { ...checkpoint.inFlightTurn };
        this.noteSigned(BigInt(checkpoint.inFlightTurn.highestInterimTokens ?? "0"));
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
      const gw = await fetchMppChannelStatus(
        this.providerUrl,
        channelId,
        this.clientKeypair,
      );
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
              voucherVersion: this.voucherVersion,
              networkPassphrase: this.stellar.config.networkPassphrase,
              channelContractId: this.stellar.config.mppChannelId,
            },
            gwSig,
          );
        if (sigOk) {
          this.noteSigned(gwTokens);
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

      const mismatch = this.channelMismatch(recoveredId, ch);
      if (mismatch) {
        rejectRecovery(mismatch);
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
        // Only a live owner means this channel is not ours to use. For any other lock failure keep
        // the record, or the next request would fund another channel.
        if (leaseErr instanceof ChannelLeaseBusyError) {
          rejectRecovery(leaseErr.message);
        }
        throw leaseErr;
      }
      await this.adoptChannel(recoveredId, ch, lookup.txHash, lookup.ledger, wasBackedByLocalFile);

      this.clearPendingOpenTx();
      this.log(
        `Recovered opened Stellar Testnet channel #${recoveredId} (deposit ${formatUsdcUnits(this.depositStroops)} USDC, tokens ${this.cumulativeTokens}, tx ${lookup.txHash})`,
      );
      return recoveredId;
    }
    if (lookup.status === "FAILED" || (await this.stellar.isExpiredWithoutInclusion(lookup, pendingTx))) {
      this.clearPendingOpenTx();
      return null;
    }
    throw new SorobanCallError({
      message: isOutcomeUnknowable(lookup, pendingTx)
        ? `The RPC no longer has the result of open_channel transaction ${txHash}, so it may or may not have funded a channel. Check ${txExplorerUrl(txHash)}, then restart with --resume-channel <id> to use that channel or --new-channel to fund another.`
        : `Previous open_channel transaction ${txHash} is still pending confirmation; retry later without opening a duplicate channel.`,
      contractLabel: "mpp-stream-channel",
      txHash,
      outcome: "unknown",
      submittedTx: pendingTx,
    });
  }

  /**
   * Once the user has chosen a channel with `--resume-channel` or `--new-channel`, set aside opens
   * whose result the RPC no longer has. They would stop every later start with the same question.
   */
  private async retireUnknowableOpens(): Promise<void> {
    let opens: SubmittedTxInfo[] = [];
    try {
      opens = listAdoptablePendingOpens(this.openMatchKey(), this.sessionId);
    } catch (err) {
      this.log(`Could not list earlier unconfirmed opens: ${errorMessage(err)}`);
    }
    for (const tx of opens) {
      try {
        if (isOutcomeUnknowable(await this.stellar.lookupOpenChannelTx(tx.txHash), tx)) {
          const kept = setAsidePendingOpen(tx.txHash);
          this.log(
            `Set aside unconfirmed open_channel transaction ${tx.txHash} (record kept in ${kept}). If it did fund a channel (${txExplorerUrl(tx.txHash)}), use --resume-channel <id> or \`starcast refund --id <id>\`.`,
          );
        }
      } catch (err) {
        this.log(`Could not set aside unconfirmed open ${tx.txHash}: ${errorMessage(err)}`);
      }
    }
  }

  /**
   * Load the channel an earlier run or the user named, and with `includeSaved` also one that a chat
   * would resume. Never funds a new one.
   */
  private async loadExistingChannel(opts: {
    allowNonOpen: boolean;
    includeSaved?: boolean;
  }): Promise<void> {
    if (this.channelId !== null || this.noOnchain) return;
    if (!this.pendingOpenTx && this.requestedResumeOpenTxHash) {
      const claimed = await claimExplicitPendingOpen(this.requestedResumeOpenTxHash, this.sessionId);
      this.pendingOpenTx = claimed.tx;
      this.explicitResumeOpen = true;
      this.pendingOpenBackedByLocalFile = claimed.backedByLocalPendingFile;
    }
    if (this.pendingOpenTx) {
      const recovered = await this.recoverPendingOpenTx(opts);
      if (recovered === null && this.requestedResumeOpenTxHash) {
        throw new Error(
          `Explicitly requested opening transaction ${this.requestedResumeOpenTxHash} did not produce a channel on-chain.`,
        );
      }
    }
    if (this.channelId === null && this.requestedResumeChannelId !== null) {
      await this.resumeChannelById(this.requestedResumeChannelId, opts);
    }
    if (this.channelId === null && opts.includeSaved && !this.forceNewChannel) {
      await this.resumeSavedChannel();
    }
  }

  /** Why an on-chain channel cannot be used by this session, or null when it can. */
  private channelMismatch(id: bigint, ch: StreamChannelRecord): string | null {
    if (ch.client && ch.client !== this.clientKeypair.publicKey()) {
      return `Recovered channel #${id} belongs to client ${ch.client}, not configured wallet ${this.clientKeypair.publicKey()}.`;
    }
    if (ch.provider && ch.provider !== this.providerAddress) {
      return `Recovered channel #${id} provider ${ch.provider} does not match ${this.providerAddress}.`;
    }
    if (ch.token && ch.token !== this.stellar.config.tokenContractId) {
      return `Recovered channel #${id} token contract ${ch.token} does not match configured token ${this.stellar.config.tokenContractId}.`;
    }
    if (typeof ch.modelSlot === "number" && ch.modelSlot !== this.modelSlot) {
      return `Recovered channel #${id} model slot #${ch.modelSlot} does not match provider slot #${this.modelSlot}.`;
    }
    if (typeof ch.deposit !== "bigint" || ch.deposit <= 0n) {
      return `Recovered channel #${id} returned an invalid deposit (${String(ch.deposit)}).`;
    }
    return null;
  }

  /** Continue on a leased channel, taking its deposit and price from the chain. */
  private async adoptChannel(
    id: bigint,
    ch: StreamChannelRecord,
    openTxHash: string | null,
    openLedger: number | null,
    backedByUnconfirmedOpen: boolean,
  ): Promise<void> {
    const configured = { deposit: this.depositStroops, price: this.pricePerTokenStroops };
    if (ch.deposit !== configured.deposit) {
      this.depositStroops = ch.deposit;
      this.log(
        `Recovered channel #${id} on-chain deposit is ${formatUsdcUnits(ch.deposit)} USDC (overrides configured budget ${formatUsdcUnits(configured.deposit)} USDC).`,
      );
    }
    if (typeof ch.pricePerToken === "bigint" && ch.pricePerToken > 0n && ch.pricePerToken !== configured.price) {
      this.pricePerTokenStroops = ch.pricePerToken;
      this.log(
        `Channel #${id} was opened at ${formatPricePerToken(ch.pricePerToken)} and keeps that price (provider now asks ${formatPricePerToken(configured.price)}). If the provider refuses it, restart with --new-channel.`,
      );
    }
    const before = {
      channelId: this.channelId,
      openedTxHash: this.openedTxHash,
      openedLedger: this.openedLedger,
      expiryLedger: this.expiryLedger,
      depositStroops: configured.deposit,
      pricePerTokenStroops: configured.price,
      lifecycle: this.lifecycle,
      voucherSeq: this.voucherSeq,
      cumulativeTokens: this.cumulativeTokens,
      cumulativeAmountStroops: this.cumulativeAmountStroops,
      latestFinalVoucher: this.latestFinalVoucher,
      turns: [...this.turns],
      persistedTurnsCount: this.persistedTurnsCount,
      pendingFinalVoucherCandidate: this.pendingFinalVoucherCandidate,
      inFlightTurn: this.inFlightTurn,
      openCharge: this.openCharge,
      arrived: this.arrived,
      unanswered: this.unanswered,
      pendingTopUpReconciliation: this.pendingTopUpReconciliation,
      completedTopUpOperations: new Map(this.completedTopUpOperations),
      activeDispute: this.activeDispute,
      desyncedReason: this.desyncedReason,
      unreconciledPriorUsage: this.unreconciledPriorUsage,
      closeOnlyReason: this.closeOnlyReason,
      highestSignedTokens: this.highestSignedTokens,
    };
    this.channelId = id;
    this.openedTxHash = openTxHash;
    this.openedLedger = openLedger;
    this.expiryLedger = ch.expiryLedger || null;
    this.openCharge = null;
    this.arrived = null;
    this.unanswered = [];
    try {
      await this.restoreAccountingForRecoveredChannel(id, ch, backedByUnconfirmedOpen);
      this.closeOnlyReason = loadChannelCheckpoint(this.channelOwnerKey(id))?.closeOnlyReason ?? null;
      if (this.closeOnlyReason && !this.pendingFinalVoucherCandidate && !this.inFlightTurn) {
        // The user already settled the difference with the gateway that recovery just found again.
        this.desyncedReason = null;
        this.unreconciledPriorUsage = false;
      }
      this.setCloseOnlyUnlessOpen(ch);
      if (
        this.cumulativeTokens < this.highestSignedTokens &&
        !this.pendingFinalVoucherCandidate &&
        !this.desyncedReason
      ) {
        this.unreconciledPriorUsage = true;
        this.desyncedReason = `Channel #${id} has signed vouchers for ${this.highestSignedTokens} tokens, but a saved total of ${this.cumulativeTokens}. Choose the total to pay for with POST /v1/mpp/reconcile {"accept_tokens": <n>}.`;
      }
      this.persistChannelCheckpoint();
    } catch (err) {
      this.releaseChannelOwnership();
      Object.assign(this, before);
      throw err;
    }
  }

  /** Resume a channel by ID. Unlike `--resume-open-tx`, this does not depend on RPC history. */
  private async resumeChannelById(id: bigint, opts: { allowNonOpen: boolean }): Promise<bigint> {
    const ch = await this.stellar.getChannel(id, this.clientKeypair.publicKey());
    const mismatch = this.channelMismatch(id, ch);
    if (mismatch) throw new Error(mismatch);
    const saved = loadChannelCheckpoint(this.channelOwnerKey(id));
    const disputing =
      ch.status === "ClosingPending" &&
      (Boolean(saved?.activeDispute) || (ch.opmlJobId > 0n && ch.tier !== "UnverifiedRelay"));
    if (!opts.allowNonOpen && ch.status !== "Open" && !disputing) {
      throw new Error(`Channel #${id} is not Open (status: ${ch.status}).`);
    }
    await claimLiveChannel(this.channelOwnerKey(id), this.sessionId, id, saved?.openTxHash ?? null);
    await this.adoptChannel(id, ch, saved?.openTxHash ?? null, null, false);
    this.log(
      `Resumed channel #${id} (${formatUsdcUnits(this.remainingStroops)} of ${formatUsdcUnits(this.depositStroops)} USDC left)`,
    );
    if (this.requestedResumeChannelId !== null) await this.retireUnknowableOpens();
    return id;
  }

  /** Reuse a channel an earlier run left open, so restarting does not lock another deposit. */
  private async resumeSavedChannel(): Promise<bigint | null> {
    const saved = listChannelCheckpoints().filter(
      (cp) =>
        cp.channelOwnerKey === this.channelOwnerKey(BigInt(cp.channelId)) &&
        cp.clientAddress === this.clientKeypair.publicKey() &&
        cp.providerAddress === this.providerAddress &&
        cp.tokenContractId === this.stellar.config.tokenContractId &&
        cp.modelSlot === this.modelSlot,
    );
    for (const cp of saved) {
      const id = BigInt(cp.channelId);
      let ch: StreamChannelRecord;
      try {
        ch = await this.stellar.getChannel(id, this.clientKeypair.publicKey());
      } catch (err) {
        if (err instanceof SorobanCallError && err.code !== null) {
          this.log(`Saved channel #${id} cannot be read: ${err.message} Not resuming it.`);
          continue;
        }
        throw new Error(
          `Could not check saved channel #${id}, so no new deposit was made: ${errorMessage(err)}. Retry, or restart with --new-channel.`,
        );
      }
      if (["SettledHonest", "VoidedFraudRefund", "ExpiredRefunded"].includes(ch.status)) {
        deleteChannelCheckpoint(cp.channelOwnerKey);
        continue;
      }
      let skip: string | null = null;
      if (ch.status === "ClosingPending") {
        if (!cp.activeDispute) skip = "is already closing on-chain";
      } else if (await this.isExpiring(ch.expiryLedger)) {
        skip = `has expired; get the deposit back with \`starcast refund --id ${id}\``;
      } else if (cp.version < 2 || cp.accountingVerified !== true || cp.inFlightTurn) {
        skip = `has unsettled usage; restart with --resume-channel ${id} to resolve it`;
      } else if (cp.closeOnlyReason) {
        skip = `can only be closed (${cp.closeOnlyReason}); restart with --resume-channel ${id} to close it`;
      } else if (ch.pricePerToken < this.pricePerTokenStroops) {
        skip = `was opened at ${formatPricePerToken(ch.pricePerToken)} and the provider now asks ${formatPricePerToken(this.pricePerTokenStroops)}; close it with --resume-channel ${id}, or run \`starcast refund --id ${id}\` after ledger ${ch.expiryLedger}`;
      } else if (ch.deposit - BigInt(cp.cumulativeAmountStroops) < ch.pricePerToken) {
        skip = "has no budget left";
      }
      if (skip) {
        this.log(`Saved channel #${id} ${skip}. Not resuming it.`);
        continue;
      }
      try {
        return await this.resumeChannelById(id, { allowNonOpen: false });
      } catch (err) {
        if (!(err instanceof ChannelLeaseBusyError)) throw err;
        this.log(`${err.message} Not resuming it.`);
      }
    }
    return null;
  }

  /**
   * Whether a channel is at or near expiry. Ledgers are estimated from the last known one and
   * checked with the RPC when that is old or the answer matters; an unreachable RPC never blocks.
   */
  private async isExpiring(expiryLedger: number | null): Promise<boolean> {
    if (!expiryLedger) return false;
    const refresh = async () => {
      try {
        this.ledgerSample = {
          sequence: await this.stellar.getLatestLedgerSequence(),
          atMs: Date.now(),
        };
      } catch {
        // Keep the estimate.
      }
    };
    const near = () =>
      this.ledgerSample !== null &&
      this.ledgerSample.sequence + (Date.now() - this.ledgerSample.atMs) / 5000 >=
        expiryLedger - EXPIRY_MARGIN_LEDGERS;
    if (!this.ledgerSample || Date.now() - this.ledgerSample.atMs > LEDGER_SAMPLE_MAX_AGE_MS) {
      await refresh();
    }
    if (near()) await refresh();
    return near();
  }

  private async assertNotExpiring(): Promise<void> {
    if (this.channelId !== null && this.expiryLedger && (await this.isExpiring(this.expiryLedger))) {
      throw new ChannelExpiredError(this.channelId, this.expiryLedger);
    }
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
          `Opened offline mock channel #${mockId} (budget ${formatUsdcUnits(this.depositStroops)} USDC, no on-chain txs)`,
        );
        return mockId;
      }

      // Recover an earlier open_channel submission whose broadcast/poll failed BEFORE authorizing a new tx.
      // When an explicit `--resume-open-tx` hash was supplied, NEVER fall back to funding a new channel.
      if (!this.pendingOpenTx && this.requestedResumeOpenTxHash) {
        const claimed = await claimExplicitPendingOpen(this.requestedResumeOpenTxHash, this.sessionId);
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

      if (this.requestedResumeChannelId !== null) {
        return await this.resumeChannelById(this.requestedResumeChannelId, { allowNonOpen: false });
      }
      if (!this.forceNewChannel) {
        const resumedId = await this.resumeSavedChannel();
        if (resumedId !== null) return resumedId;
      }

      assertChannelLeasesAvailable();
      await this.ensureFundsFor(this.depositStroops, "Opening the channel");
      const useRelayOpen = this.channelTier === "UnverifiedRelay" && !this.legacyV1Contract;
      this.log(
        `Opening Stellar MPP ${useRelayOpen ? "Tier B relay " : ""}channel (${formatUsdcUnits(this.depositStroops)} USDC, slot #${this.modelSlot})...`,
      );
      try {
        const openParams = {
          clientSigner: this.clientKeypair,
          providerAddress: this.providerAddress,
          modelSlot: this.modelSlot,
          depositStroops: this.depositStroops,
          pricePerTokenStroops: this.pricePerTokenStroops,
          ttlLedgers: this.ttlLedgers,
          onSubmitted: (txHash: string, meta?: SubmittedTxInfo, replaces?: string) => {
            if (replaces && this.stopResending) {
              this.clearPendingOpenTx();
              throw new SessionClosedError(this.lifecycle, "The proxy is shutting down. Nothing was deposited.");
            }
            this.recordPendingOpenTx(meta ?? fallbackSubmittedTx(txHash), replaces);
          },
          onResend: this.log,
        };
        const opened = useRelayOpen
          ? await this.stellar.openRelayChannel(openParams)
          : await this.stellar.openChannel(openParams);
        await claimLiveChannel(
          this.channelOwnerKey(opened.channelId),
          this.sessionId,
          opened.channelId,
          opened.txHash,
        );
        this.channelId = opened.channelId;
        this.openedTxHash = opened.txHash;
        this.openedLedger = opened.ledger;
        if (opened.ledger !== null) {
          this.expiryLedger = opened.ledger + this.ttlLedgers;
          this.ledgerSample = { sequence: opened.ledger, atMs: Date.now() };
        }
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
        if (this.forceNewChannel) await this.retireUnknowableOpens();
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
    if (this.openCharge?.streamId === cand.turn.streamId) this.dropOpenCharge();
    this.inTransitAccepted = 0n;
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

  /** A relay serves no dispute bundle, but its channel record holds the latest voucher too. */
  private async relayLatestVoucher(channelId: bigint): Promise<Pick<MppDisputeBundle, "latest_voucher">> {
    const gw = await fetchMppChannelStatus(this.providerUrl, channelId, this.clientKeypair);
    // A forgotten channel is handled like a forgotten stream.
    if (!gw.exists) throw new Error(`The relay has no record of channel #${channelId} (HTTP 404).`);
    return { latest_voucher: gw.latest_voucher ?? null };
  }

  /**
   * Reconcile a signed final voucher whose HTTP acknowledgment was lost by inspecting the
   * gateway's recorded `latest_voucher` (or re-submitting the identical signed candidate if
   * the gateway never received it). Prevents stale or zero-token settlement after a paid turn.
   */
  private async reconcilePendingFinalVoucher(): Promise<void> {
    const cand = this.pendingFinalVoucherCandidate;
    if (!cand) return;

    let bundle: Pick<MppDisputeBundle, "latest_voucher">;
    try {
      bundle = this.isUnverifiedRelay
        ? await this.relayLatestVoucher(cand.voucher.channelId)
        : await fetchMppDisputeBundle(this.providerUrl, cand.voucher.streamId);
    } catch (bundleErr) {
      const msg = bundleErr instanceof Error ? bundleErr.message : String(bundleErr);
      if (msg.includes("HTTP 404")) {
        // Stream history vanished (gateway restarted): fall back to channel-level reconciliation.
        const gw = await fetchMppChannelStatus(
          this.providerUrl,
          cand.voucher.channelId,
          this.clientKeypair,
        );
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
      try {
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
      } catch (err) {
        // After a declined charge the signature stands, and closing must not wait on a host that refuses it.
        const refused = err instanceof MppVoucherRejectedError && err.status < 500;
        if (!refused || !this.paymentBlockReason) throw err;
        this.log(`[voucher] The provider refused the voucher for the streamed total: ${errorMessage(err)}`);
      }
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
      await topUpMppChannel(
        this.providerUrl,
        Number(channelId),
        Number(depositStroops),
        this.clientEd25519PkHex,
        this.clientKeypair,
      );
      return { synced: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("HTTP 404")) {
        try {
          const gw = await fetchMppChannelStatus(this.providerUrl, channelId, this.clientKeypair);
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
        if (await this.stellar.isExpiredWithoutInclusion(lookup, pending.submittedTx)) {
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
          `Retry gateway sync failed for confirmed on-chain top-up (deposit ${formatUsdcUnits(this.depositStroops)} USDC${pending.txHash ? `, tx ${pending.txHash}` : ""}): ${err instanceof Error ? err.message : String(err)}.`,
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
      // While the channel is Open a close can still fail. Without this record, a retry of the same
      // top-up after a restart would send the money again.
      if (ch.status !== "Open") {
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
          (await this.stellar.isExpiredWithoutInclusion(lookup, pending.submittedTx))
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

  resolveAdvertisedModel(requestedModel?: string): MppAdvertisedModel | undefined {
    return findAdvertisedModel(this.providerInfo, requestedModel?.trim() || this.modelId);
  }

  getModelMaxOutputTokens(requestedModel?: string): number {
    return modelMaxOutputTokens(this.resolveAdvertisedModel(requestedModel), this.maxNewTokensCap);
  }

  getModelPricePerTokenStroops(requestedModel?: string): bigint {
    return modelPricePerTokenStroops(
      this.resolveAdvertisedModel(requestedModel),
      this.pricePerTokenStroops,
    );
  }

  /** An older gateway or non-tool model ignores `tools` and bills for a plain answer, so refuse before paying. */
  private async requireToolSupport(requestedModel?: string): Promise<void> {
    const matched = this.resolveAdvertisedModel(requestedModel);
    const modelSupport = advertisedToolSupport(matched);
    if (modelSupport === false) throw toolsUnsupportedError(matched?.id);
    if (modelSupport === true || this.toolsSupported) return;
    // The provider may have been upgraded or restarted since this session started.
    this.toolsSupported = (await fetchMppInfo(this.providerUrl)).supports_tools === true;
    if (!this.toolsSupported) throw toolsUnsupportedError();
  }

  /**
   * Settle a stream that broke off before its receipt by agreeing on the delivered count with the
   * gateway. Tokens still in transit when the connection dropped are accepted up to two voucher
   * intervals; a larger gap needs the user's explicit consent via `reconcileUsage`. A relay counts
   * a reply with a final charge as active until it has billed it, which `billWaitMs` allows for.
   */
  private async reconcileInterruptedTurn(billWaitMs = RELAY_BILL_TIMEOUT_MS): Promise<void> {
    const cut = this.interruptedTurn;
    if (!cut || this.channelId === null) return;
    const readGateway = () =>
      fetchMppChannelStatus(this.providerUrl, this.channelId!, this.clientKeypair);
    let gw = await readGateway();
    if (gw.active_stream && cut.streamId) await stopMppStream(this.providerUrl, cut.streamId);
    const deadline = AbortSignal.timeout(this.openCharge || this.unanswered.length ? billWaitMs : 5_000);
    while (gw.active_stream && !deadline.aborted) {
      await new Promise((r) => setTimeout(r, 250));
      gw = await readGateway();
    }
    if (gw.active_stream) {
      throw new Error("The gateway is still streaming the interrupted turn; retry shortly.");
    }
    if (!gw.exists) {
      // A restarted gateway rebuilds the channel from our last final voucher, so chats can only go
      // on from that total, and only if no later voucher was signed.
      const confirmed = this.lastConfirmedTokens;
      if (this.highestSignedTokens > confirmed) {
        const owed =
          cut.receivedTokens > this.highestSignedTokens ? cut.receivedTokens : this.highestSignedTokens;
        this.acceptUsage(owed);
        this.setCloseOnly(this.lostRecordReason());
        this.log(`[turn] Channel #${this.channelId} can only be closed: ${this.closeOnlyReason}.`);
        return;
      }
      this.acceptUsage(confirmed);
      this.log(`[turn] The gateway lost its record of channel #${this.channelId}; continuing from the last confirmed total (${confirmed} tokens).`);
      return;
    }
    const delivered = parseNonNegBigInt(gw.cumulative_tokens, "gateway cumulative_tokens");
    const inTransit = delivered - cut.receivedTokens;
    // One allowance until a reply completes, so repeated failures cannot add up to a large bill.
    const allowance = cut.rejected
      ? 0n
      : BigInt(Math.max(16, this.cadence * 2)) - this.inTransitAccepted;
    if (cut.rejected && inTransit !== 0n && cut.receivedTokens === this.uncheckedChoice) {
      this.acceptUsage(cut.receivedTokens);
      this.setCloseOnly(`you chose ${cut.receivedTokens} tokens, the gateway counts ${delivered}`);
      return;
    }
    if (inTransit < 0n || inTransit > allowance) {
      // A finished reply's receipt says more than the count alone: check and pay that instead.
      if (cut.streamId && (await this.payOwedCharge(cut.streamId))) return;
      this.desyncedReason = `The last request failed: ${cut.receivedTokens} tokens received in total, but the gateway counts ${delivered}. Choose the total to pay for with POST /v1/mpp/reconcile {"accept_tokens": <n>}.`;
      throw new Error(this.desyncedReason);
    }
    this.acceptUsage(delivered);
    this.inTransitAccepted += inTransit;
    if (inTransit > 0n) {
      this.log(`[turn] Interrupted stream settled at ${delivered} tokens (${inTransit} were lost in transit).`);
    }
    await this.coverDroppedVouchers(cut.streamId, BigInt(gw.last_voucher_tokens ?? 0));
  }

  /**
   * Vouchers dropped with a broken stream leave the provider holding one for too few tokens, and
   * closing posts none. Vouchers are cumulative, so a single one for the agreed total covers them.
   */
  private async coverDroppedVouchers(streamId: string | null, heldTokens: bigint): Promise<void> {
    if (!streamId || this.channelId === null) return;
    if (this.cumulativeTokens - heldTokens < BigInt(this.cadence)) return;
    try {
      const signed = this.sign({
        channelId: this.channelId,
        voucherSeq: this.voucherSeq + 1n,
        cumulativeTokens: this.cumulativeTokens,
        cumulativeAmount: this.cumulativeAmountStroops,
        traceRootHex: ZERO_HASH_32_HEX,
        responseHashHex: ZERO_HASH_32_HEX,
      });
      this.voucherSeq += 1n;
      this.persistChannelCheckpoint();
      await postMppVoucher(this.providerUrl, {
        stream_id: streamId,
        channel_id: Number(signed.channelId),
        voucher_seq: Number(signed.voucherSeq),
        cumulative_tokens: Number(signed.cumulativeTokens),
        cumulative_amount_stroops: Number(signed.cumulativeAmount),
        trace_root_hex: signed.traceRootHex,
        response_hash_hex: signed.responseHashHex,
        client_sig_hex: signed.signatureHex,
      });
    } catch (err) {
      this.log(`[voucher] Could not cover the interrupted stream (${errorMessage(err)}); the next reply's voucher will.`);
    }
  }

  /** Total of the last reply both sides confirmed, which a restarted gateway can rebuild. */
  private get lastConfirmedTokens(): bigint {
    return this.latestFinalVoucher?.cumulativeTokens ?? 0n;
  }

  private lostRecordReason(): string {
    return `the gateway lost its record and can only continue from ${this.lastConfirmedTokens} tokens, but vouchers for ${this.highestSignedTokens} were signed`;
  }

  private noteSigned(totalTokens: bigint): void {
    if (totalTokens > this.highestSignedTokens) this.highestSignedTokens = totalTokens;
  }

  private sign(fields: Parameters<typeof signVoucher>[1]): ReturnType<typeof signVoucher> {
    const totalTokens = BigInt(fields.cumulativeTokens);
    if (totalTokens < this.highestSignedTokens) {
      throw new VoucherIntegrityError(
        `Refusing to sign a voucher for ${totalTokens} tokens below the ${this.highestSignedTokens} already signed.`,
      );
    }
    const signed = signVoucher(this.clientKeypair, {
      ...fields,
      voucherVersion: fields.voucherVersion ?? this.voucherVersion,
      networkPassphrase: fields.networkPassphrase ?? this.stellar.config.networkPassphrase,
      channelContractId: fields.channelContractId ?? this.stellar.config.mppChannelId,
    });
    this.noteSigned(signed.cumulativeTokens);
    return signed;
  }

  private acceptUsage(totalTokens: bigint): void {
    if (totalTokens < this.highestSignedTokens) {
      throw new VoucherIntegrityError(
        `A total of ${totalTokens} tokens is below the ${this.highestSignedTokens} already signed for.`,
      );
    }
    const amount = totalTokens * this.pricePerTokenStroops;
    if (amount > this.depositStroops) {
      throw new VoucherIntegrityError(`${totalTokens} tokens cost more than the channel deposit.`);
    }
    this.cumulativeTokens = totalTokens;
    this.cumulativeAmountStroops = amount;
    this.interruptedTurn = null;
    this.inFlightTurn = null;
    this.desyncedReason = null;
    this.unreconciledPriorUsage = false;
    this.uncheckedChoice = null;
    this.persistChannelCheckpointBestEffort();
  }

  private setCloseOnly(reason: string): void {
    this.closeOnlyReason = reason;
    this.persistChannelCheckpointBestEffort();
  }

  /**
   * Retry settling unclear usage. With `acceptTokens`, the user decides the channel's cumulative
   * total, which unblocks chats and close when the gateway and local records cannot agree.
   */
  async reconcileUsage(acceptTokens?: number): Promise<void> {
    return this.enqueue(async () => {
      if (this.lifecycle === "closed") {
        throw new SessionClosedError(this.lifecycle);
      }
      // Chats can follow, so a channel that was already closed or refunded must not be loaded here.
      await this.loadExistingChannel({ allowNonOpen: false });
      if (this.pendingFinalVoucherCandidate) await this.reconcilePendingFinalVoucher();
      if (acceptTokens === undefined) {
        if (this.interruptedTurn) await this.reconcileInterruptedTurn();
        if (this.desyncedReason) throw new Error(this.desyncedReason);
        return;
      }

      const signed = this.highestSignedTokens;
      if (!Number.isSafeInteger(acceptTokens) || BigInt(acceptTokens) < signed) {
        throw new Error(`'accept_tokens' must be a whole number of at least ${signed}, the total already signed for.`);
      }
      const accepted = BigInt(acceptTokens);
      if (!this.desyncedReason) {
        if (accepted === this.cumulativeTokens) return;
        throw new Error(`Nothing to settle: both sides agree on ${this.cumulativeTokens} tokens.`);
      }
      if (this.interruptedTurn?.streamId) {
        await stopMppStream(this.providerUrl, this.interruptedTurn.streamId).catch(() => undefined);
      }
      this.acceptUsage(accepted);
      this.log(`[turn] Usage set to ${accepted} tokens at the user's request.`);
      const gw =
        this.channelId !== null
          ? await fetchMppChannelStatus(this.providerUrl, this.channelId, this.clientKeypair).catch(() => null)
          : null;
      if (gw === null) {
        this.uncheckedChoice = accepted;
      } else if (gw.exists && BigInt(gw.cumulative_tokens ?? 0) !== accepted) {
        this.setCloseOnly(`you chose ${accepted} tokens, the gateway counts ${gw.cumulative_tokens}`);
      } else if (!gw.exists && this.highestSignedTokens > this.lastConfirmedTokens) {
        this.setCloseOnly(this.lostRecordReason());
      }
    });
  }

  /** A finished or closing channel cannot pay for more replies, even if closing it fails here. */
  private setCloseOnlyUnlessOpen(ch: StreamChannelRecord): void {
    if (ch.status !== "Open") {
      this.closeOnlyReason = `it is ${ch.status} on-chain`;
    }
  }

  private assertNotCloseOnly(): void {
    if (this.closeOnlyReason) {
      throw new SessionClosedError(
        this.lifecycle,
        `Channel #${this.channelId} can only be closed: ${this.closeOnlyReason}. Close it with POST /v1/mpp/close, then restart the proxy with --new-channel.`,
      );
    }
  }

  /** Use a top-up that is ready, but never fail a turn the confirmed balance can already cover. */
  private async settlePendingTopUpForTurn(): Promise<void> {
    if (!this.pendingTopUpReconciliation) return;
    try {
      await this.reconcilePendingTopUp({ allowClearIfExpired: true, acknowledge: false });
    } catch (err) {
      if (this.remainingStroops < this.pricePerTokenStroops) throw err;
      this.log(`[topup] Not settled yet, continuing on the confirmed balance: ${errorMessage(err)}`);
    }
  }

  /** The rates a turn of this model agrees to; undefined to pay for streamed tokens only. */
  private agreedUsageRates(requestedModel?: string): MppUsageRates | undefined {
    return agreeUsageRates({
      url: this.providerUrl,
      isRelay: this.isUnverifiedRelay,
      mode: this.providerInfo.final_charge,
      usageRates: this.resolveAdvertisedModel(requestedModel)?.usage_rates,
      price: this.pricePerTokenStroops,
      warned: this.chargeWarnings,
      log: (line) => this.log(line),
    });
  }

  /** Read the prices and final charge again. What identifies the provider stays as checked. */
  private async refreshTerms(): Promise<void> {
    const fresh = await fetchMppInfo(this.providerUrl);
    this.providerInfo = {
      ...this.providerInfo,
      models: fresh.models,
      final_charge: fresh.final_charge,
      price_per_token_stroops: fresh.price_per_token_stroops,
    };
  }

  /** Run a turn, once more if the provider's rates moved since they were read. */
  private async executeTurnOnCurrentTerms(
    req: SessionTurnRequest,
    callbacks: SessionTurnCallbacks,
  ): Promise<SessionTurnResult> {
    let repriced = false;
    const paidOwed = new Set<string>();
    for (;;) {
      try {
        return await this.executeTurn(req, callbacks);
      } catch (err) {
        if (!(err instanceof MppStreamRejectedError)) throw err;
        // So that the next request can agree to it.
        if (err.errorCode === "app_update_required") await this.refreshTerms().catch(() => undefined);
        if (err.errorCode === "final_charge_unpaid") {
          const streamId = err.unpaidStreamId ?? this.openCharge?.streamId;
          if (!streamId || paidOwed.has(streamId)) throw err;
          paidOwed.add(streamId);
          if (!(await this.payOwedCharge(streamId))) {
            throw unpayableChargeError(err, await this.unpayableAdvice(streamId));
          }
          continue;
        }
        if (err.errorCode !== "usage_rates_changed" || repriced) throw err;
        repriced = true;
        await this.refreshTerms();
        const rates = describeUsageRates(this.agreedUsageRates(req.model));
        this.log(`[charge] ${this.providerUrl} changed its rates (${rates}). Trying once more.`);
      }
    }
  }

  /** A turn cut off by this process stopping, which the reply's receipt can still settle. */
  private get cutOffCharge(): OpenCharge | null {
    if (!this.desyncedReason || this.interruptedTurn || !this.inFlightTurn) return null;
    return this.openCharge;
  }

  private dropOpenCharge(): void {
    this.arrived = null;
    if (!this.openCharge && !this.unanswered.length) return;
    this.openCharge = null;
    this.unanswered = [];
    this.persistChannelCheckpointBestEffort();
  }

  /** What the user can do about a reply that the relay says is owed and this session cannot pay. */
  private async unpayableAdvice(streamId: string): Promise<string> {
    if (this.openCharge?.streamId === streamId) {
      return "It serves no receipt with a charge for that reply, so there is nothing to check: use another provider or wallet.";
    }
    let other: PersistedChannelCheckpoint | undefined;
    try {
      const others = listChannelCheckpoints().filter(
        (cp) => cp.clientAddress === this.clientKeypair.publicKey() && cp.channelId !== String(this.channelId),
      );
      other = others.find((cp) => cp.openCharge?.streamId === streamId);
      // A request that got no answer has no id, but the receipt names the channel it ran on.
      const lost = others.filter((cp) => readOpenCharges(cp).unanswered.length);
      if (!other && lost.length) {
        const ranOn = (await fetchMppReceipt(this.providerUrl, streamId))?.channel_id;
        other = lost.find((cp) => Number(cp.channelId) === ranOn);
      }
    } catch (err) {
      // An unreadable file must not hide the refusal that this is advice for.
      this.log(`[charge] ${errorMessage(err)}`);
    }
    return other
      ? `That reply ran on channel #${other.channelId}: restart with --resume-channel ${other.channelId} to check and pay it.`
      : "Nothing is saved here to check that reply against, so it cannot be paid: use another provider or wallet.";
  }

  /**
   * A relay refuses a key that owes a final charge, as after a stop or a lost last piece. Fetch that
   * reply's receipt, check it against what was saved for the reply, and pay it. False if there is
   * nothing here to check or no charge; throws when only the streamed part may be paid, or nothing
   * at all.
   */
  private async payOwedCharge(streamId: string): Promise<boolean> {
    const named = this.openCharge?.streamId === streamId ? this.openCharge : null;
    if (!named && !this.unanswered.length) return false;
    if (this.channelId === null || this.pendingFinalVoucherCandidate) return false;
    // Not if a later turn was cut off: this receipt says nothing about what that one delivered.
    if (named && this.inFlightTurn && this.inFlightTurn.priorCumulativeTokens !== named.priorTokens) return false;
    const receipt = await fetchMppReceipt(this.providerUrl, streamId);
    if (!receipt?.final_charge) return false;
    // No id is saved for it, so it may have run on another channel.
    if (!named && receipt.channel_id !== Number(this.channelId)) return false;
    const owed = matchOwedReply(receipt, streamId, named ? [named] : this.unanswered, {
      depositStroops: this.depositStroops,
      modelSlot: this.modelSlot,
      weightsRoot: this.weightsRoot,
      isUnverifiedRelay: this.isUnverifiedRelay,
      spentStroops: this.cumulativeAmountStroops,
      arrived: named && this.arrived,
    });
    if (!owed) return false;
    const { open, checked } = owed;
    if (typeof checked === "string") {
      this.dropOpenCharge();
      this.paymentBlockReason = `its receipt for reply ${streamId} cannot be paid: ${checked}`;
      throw new Error(`Nothing was signed, and ${this.providerUrl} is not paid again in this session: ${this.paymentBlockReason}`);
    }
    this.openCharge = open;
    this.unanswered = [];
    this.arrived = named && this.arrived;
    const charge = checked.finalCharge!;
    if (!charge.pay) {
      this.paymentBlockReason = `its final charge was declined: ${charge.reason}.`;
      this.dropOpenCharge();
    }

    const { cumTokens, cumAmount } = voucherTotals(checked);
    const channelId = this.channelId;
    const voucherSeq = this.voucherSeq + 1n;
    const signed = this.sign({
      channelId,
      voucherSeq,
      cumulativeTokens: cumTokens,
      cumulativeAmount: cumAmount,
      traceRootHex: receipt.trace_root,
      responseHashHex: receipt.response_hash,
    });
    this.voucherSeq = voucherSeq;
    const voucher: SignedFinalVoucher = {
      streamId,
      channelId,
      voucherSeq,
      cumulativeTokens: cumTokens,
      cumulativeAmountStroops: cumAmount,
      traceRootHex: signed.traceRootHex,
      responseHashHex: signed.responseHashHex,
      signatureHex: signed.signatureHex,
    };
    const turn: RecordedTurn = {
      turnIndex: this.turns.reduce((max, t) => Math.max(max, t.turnIndex), 0) + 1,
      streamId,
      modelId: receipt.model_id?.trim() || this.modelId,
      turnTokens: Number(checked.expectedCumTokens - BigInt(open.priorTokens)),
      cumulativeTokens: Number(cumTokens),
      cumulativeAmountStroops: cumAmount,
      traceRoot: receipt.trace_root,
      responseHash: receipt.response_hash,
      tokPerSec: receipt.tok_per_sec,
      elapsedMs: receipt.elapsed_ms,
      stopped: Boolean(receipt.stopped),
      finishReason: checked.finishReason,
      tampered: false,
      tamperedLayer: receipt.tampered_layer,
      tamperedRow: receipt.tampered_row,
      finalVoucher: voucher,
    };
    this.pendingFinalVoucherCandidate = { voucher, turn };
    this.interruptedTurn = null;
    this.inFlightTurn = null;
    this.uncheckedChoice = null;
    this.persistChannelCheckpoint();
    // Posts the voucher unless the relay already has it, then commits the turn.
    await this.reconcilePendingFinalVoucher();
    if (!charge.pay) {
      throw new Error(`Signed only for what was streamed in reply ${streamId}; ${this.providerUrl} is not paid again in this session: ${this.paymentBlockReason}`);
    }
    this.log(`[charge] Paid for reply ${streamId}, which still owed its final charge: ${formatUsdcUnits(charge.turnAmountStroops)} USDC for the whole reply.`);
    return true;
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
    const settlesItself = this.pendingFinalVoucherCandidate || this.interruptedTurn || this.openCharge;
    if (this.desyncedReason && !settlesItself) {
      throw new Error(`MPP channel accounting is out of sync: ${this.desyncedReason} See POST /v1/mpp/reconcile.`);
    }
    return this.enqueue(() => this.executeTurnOnCurrentTerms(req, callbacks));
  }

  private async executeTurn(
    req: SessionTurnRequest,
    callbacks: SessionTurnCallbacks,
  ): Promise<SessionTurnResult> {
    // The caller may have left while this turn waited in the queue: spend nothing for it.
    if (req.signal?.aborted) {
      throw new Error("Request aborted before streaming started.");
    }
    this.flushPendingCheckpointIfDirty();
    if (this.lifecycle !== "open") {
      throw new SessionClosedError(
        this.lifecycle,
        `MPP payment channel is ${this.lifecycle}; cannot start a new turn.`,
      );
    }
    if (this.paymentBlockReason) {
      throw new Error(
        `${this.providerUrl} is not paid again in this session: ${this.paymentBlockReason} Close the channel to get the rest of the deposit back.`,
      );
    }
    if (this.pendingFinalVoucherCandidate) {
      await this.reconcilePendingFinalVoucher();
    }
    if (this.interruptedTurn) {
      await this.reconcileInterruptedTurn();
    }
    if (this.desyncedReason && !this.cutOffCharge) {
      throw new Error(`MPP channel accounting is out of sync: ${this.desyncedReason} See POST /v1/mpp/reconcile.`);
    }
    if (!req.messages || req.messages.length === 0) {
      throw new Error("At least one chat message is required.");
    }
    const effectiveMaxCap = this.getModelMaxOutputTokens(req.model);
    if (req.maxTokens !== undefined) {
      if (
        typeof req.maxTokens !== "number" ||
        !Number.isInteger(req.maxTokens) ||
        req.maxTokens < 1 ||
        req.maxTokens > effectiveMaxCap
      ) {
        throw new Error(
          `Invalid maxTokens (${String(req.maxTokens)}): must be an integer between 1 and ${effectiveMaxCap}.`,
        );
      }
    }

    // 1. Client-side Secret & PII Guard across every message (including tool calls & tool outputs).
    if (!(req.allowSensitive ?? this.allowSensitive)) {
      assertPromptIsPrivate(req, this.providerInfo.privacy_tier, (line) => this.log(line));
    }

    if (req.tools?.length && req.toolChoice !== "none") {
      await this.requireToolSupport(req.model);
    }

    // 1b. Enforce per-model price_per_token_stroops advertised by multi-model providers.
    const modelPrice = this.getModelPricePerTokenStroops(req.model);
    if (modelPrice > this.pricePerTokenStroops) {
      if (this.channelId === null) {
        if (this.maxPricePerTokenStroops !== undefined && modelPrice > this.maxPricePerTokenStroops) {
          throw new MppStreamRejectedError(
            400,
            `Model "${req.model ?? this.modelId}" price ${formatPricePerToken(modelPrice)} exceeds configured --max-price limit (${formatPricePerToken(this.maxPricePerTokenStroops)}). Nothing was deposited.`,
            { errorCode: "price_exceeds_max" },
          );
        }
        if (this.depositStroops < modelPrice) {
          throw new ChannelBudgetError(this.depositStroops, modelPrice);
        }
        this.pricePerTokenStroops = modelPrice;
      } else {
        throw new MppStreamRejectedError(
          400,
          `Channel #${this.channelId} was opened at ${formatPricePerToken(this.pricePerTokenStroops)}, which is below model "${req.model ?? this.modelId}" price (${formatPricePerToken(modelPrice)}). Restart with --model ${req.model ?? this.modelId} --new-channel.`,
          { errorCode: "model_price_exceeds_channel" },
        );
      }
    }

    // 2. Ensure budget covers at least 1 token (reconciling on-chain/gateway state for an
    // unacknowledged top-up WITHOUT consuming the caller's top-up retry acknowledgment).
    await this.settlePendingTopUpForTurn();
    const sentBytes = sentInputBytes(req);
    // Refuses an unusable required charge, and an input that cannot be covered, before depositing.
    const openingReserve = inputReserve(this.pricePerTokenStroops, this.agreedUsageRates(req.model), sentBytes);
    const currentRemaining = this.depositStroops - this.cumulativeAmountStroops;
    if (currentRemaining < replyBudget(openingReserve, 1)) {
      throw new ChannelBudgetError(
        currentRemaining > 0n ? currentRemaining : 0n,
        this.pricePerTokenStroops,
        openingReserve.stroops,
      );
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
    if (this.cutOffCharge) await this.payOwedCharge(this.cutOffCharge.streamId);
    if (this.desyncedReason) {
      throw new Error(`MPP channel accounting is out of sync: ${this.desyncedReason} See POST /v1/mpp/reconcile.`);
    }
    await this.settlePendingTopUpForTurn();
    // A recovered channel may have another price than the one assumed above.
    const usageRates = this.agreedUsageRates(req.model);
    const reserve = inputReserve(this.pricePerTokenStroops, usageRates, sentBytes);
    const postOpenRemaining = this.depositStroops - this.cumulativeAmountStroops;
    if (postOpenRemaining < replyBudget(reserve, 1)) {
      throw new ChannelBudgetError(
        postOpenRemaining > 0n ? postOpenRemaining : 0n,
        this.pricePerTokenStroops,
        reserve.stroops,
      );
    }

    this.assertNotCloseOnly();
    await this.assertNotExpiring();

    const requestedMax = req.maxTokens ?? this.defaultMaxTokens;
    const maxAffordable = affordableReplyTokens(reserve, postOpenRemaining);
    const maxNewTokens = Math.min(requestedMax, maxAffordable);
    const simulateFraud = req.simulateFraud ?? this.defaultSimulateFraud;
    if (simulateFraud && this.isUnverifiedRelay) {
      throw new MppStreamRejectedError(
        400,
        "simulate_fraud is not supported on Tier B UNVERIFIED_RELAY providers (no opml-judge fraud proofs).",
        { errorCode: "unverified_relay" },
      );
    }
    const priorTokensBig = this.cumulativeTokens;
    const priorTokens = Number(priorTokensBig);

    let activeStreamId: string | null = null;
    let resolvedModelId: string = req.model?.trim() || this.modelId;
    let preTokenStreamError = false;
    let metaPromptTokens: number | undefined;
    let clientAborted = false;
    let stopSent = false;
    let observedTurnTokens = 0;
    const validator = new StreamTurnValidator({
      priorTokens: priorTokensBig,
      maxNewTokens,
      pricePerTokenStroops: this.pricePerTokenStroops,
      depositStroops: this.depositStroops,
      modelSlot: this.modelSlot,
      weightsRoot: this.weightsRoot,
      isUnverifiedRelay: this.isUnverifiedRelay,
      ...(usageRates ? { finalCharge: { usageRates, sentBytes } } : {}),
    });
    let replyLimit: number | undefined;
    const integrityState: { error: VoucherIntegrityError | null } = { error: null };
    let voucherPostChain: Promise<void> = Promise.resolve();
    const ackedVoucherSeqs = new Set<number>();
    const failedInterimVouchers: Array<{ voucher: SignedFinalVoucher; error: Error }> = [];

    // Separate internal abort controller so client disconnect triggers graceful `/stop`
    // while keeping the SSE reader open until the gateway sends its partial receipt.
    const upstreamAbort = new AbortController();
    const voucherAbort = new AbortController();
    let drainTimer: ReturnType<typeof setTimeout> | null = null;

    const triggerGracefulStop = () => {
      if (stopSent) return;
      if (activeStreamId) {
        stopSent = true;
        void stopMppStream(this.providerUrl, activeStreamId).catch(() => undefined);
        if (usageRates && clientAborted) this.log(STOPPED_REPLY_NOTE);
      }
      if (!drainTimer) {
        drainTimer = setTimeout(() => {
          upstreamAbort.abort();
        }, usageRates ? RELAY_BILL_TIMEOUT_MS : CANCEL_RECEIPT_DRAIN_TIMEOUT_MS);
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
    this.cancelTurn = onClientAbort;

    const enqueueVoucher = (
      streamId: string,
      cumTokens: bigint,
      cumAmount: bigint,
      traceRootHex: string,
      responseHashHex: string,
    ): Promise<SignedFinalVoucher | null> => {
      let record: SignedFinalVoucher | null = null;
      const task = voucherPostChain.then(async () => {
        // If an integrity error aborted the stream while earlier vouchers were in flight,
        // stop immediately without signing, persisting, or posting queued vouchers.
        if (integrityState.error || voucherAbort.signal.aborted) {
          return null;
        }
        const seq = this.voucherSeq + 1n;
        const signed = this.sign({
          channelId,
          voucherSeq: seq,
          cumulativeTokens: cumTokens,
          cumulativeAmount: cumAmount,
          traceRootHex,
          responseHashHex,
        });
        this.voucherSeq = seq;
        record = {
          streamId,
          channelId,
          voucherSeq: seq,
          cumulativeTokens: cumTokens,
          cumulativeAmountStroops: cumAmount,
          traceRootHex: signed.traceRootHex,
          responseHashHex: signed.responseHashHex,
          signatureHex: signed.signatureHex,
        };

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
        await postMppVoucher(
          this.providerUrl,
          {
            stream_id: streamId,
            channel_id: Number(channelId),
            voucher_seq: Number(seq),
            cumulative_tokens: Number(cumTokens),
            cumulative_amount_stroops: Number(cumAmount),
            trace_root_hex: signed.traceRootHex,
            response_hash_hex: signed.responseHashHex,
            client_sig_hex: signed.signatureHex,
          },
          voucherAbort.signal,
        );
        return record;
      });

      voucherPostChain = task.then(
        () => undefined,
        (err) => {
          if (record) {
            failedInterimVouchers.push({
              voucher: record,
              error: err instanceof Error ? err : new Error(String(err)),
            });
          }
        },
      );

      return task;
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
    const openCharge = (streamId: string, replyLimit: number): OpenCharge | null =>
      usageRates
        ? {
            streamId,
            usageRates,
            sentBytes,
            pricePerTokenStroops: String(this.pricePerTokenStroops),
            replyLimit,
            priorTokens: String(priorTokensBig),
            priorAmountStroops: String(priorTokensBig * this.pricePerTokenStroops),
          }
        : null;
    // Saved now, as the relay may finish a reply of which nothing arrives here.
    const asked = openCharge("", maxNewTokens);
    const unansweredBefore = this.unanswered;
    if (asked) this.unanswered = withRequest(this.unanswered, asked);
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
      this.unanswered = unansweredBefore;
      throw persistErr;
    }

    try {
      const streamRes = await streamWithReceiptRecovery(
        this.providerUrl,
        {
          model: req.model,
          messages: req.messages,
          tools: req.tools,
          toolChoice: req.toolChoice,
          parallelToolCalls: req.parallelToolCalls,
          temperature: req.temperature,
          topP: req.topP,
          stop: req.stop,
          reasoningEffort: req.reasoningEffort,
          channelId: Number(channelId),
          channelKey: this.clientKeypair,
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
          usageRates,
          signal: upstreamAbort.signal,
          idleTimeoutMs: this.streamIdleTimeoutMs,
        },
        {
          onMeta: (m) => {
            activeStreamId = m.stream_id;
            replyLimit = m.max_new_tokens;
            // A relay starts no reply to a key that owes it, so nothing saved is owed now.
            if (usageRates) {
              this.openCharge = openCharge(m.stream_id, Math.min(m.max_new_tokens ?? maxNewTokens, maxNewTokens));
              this.unanswered = [];
              this.arrived = validator;
              this.persistChannelCheckpointBestEffort();
            } else {
              this.dropOpenCharge();
            }
            if (typeof m.model_id === "string" && m.model_id.trim().length > 0) {
              resolvedModelId = m.model_id.trim();
            }
            if (typeof m.prompt_tokens === "number" && Number.isInteger(m.prompt_tokens) && m.prompt_tokens > 0) {
              metaPromptTokens = m.prompt_tokens;
            }
            if (clientAborted) {
              triggerGracefulStop();
            } else {
              callbacks.onMeta?.(m);
              callbacks.onStreamId?.(m.stream_id, channelId);
            }
          },
          onToken: (t) => {
            if (integrityState.error) return;
            if (!activeStreamId) activeStreamId = t.stream_id;

            let validated;
            try {
              validated = validator.validateToken(t);
            } catch (err) {
              const vErr =
                err instanceof VoucherIntegrityError
                  ? err
                  : new VoucherIntegrityError(String(err));
              integrityState.error = vErr;
              if (vErr.shouldGracefulStop) {
                triggerGracefulStop();
              }
              upstreamAbort.abort();
              return;
            }
            observedTurnTokens = validated.observedTurnTokens;

            if (!clientAborted) {
              callbacks.onToken?.(validated.sanitizedEvent);
            }
            if (t.needs_voucher && activeStreamId) {
              void enqueueVoucher(
                activeStreamId,
                validated.expectedCumTokens,
                validated.expectedCumAmount,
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
        () =>
          activeStreamId && !clientAborted && !integrityState.error
            ? { streamId: activeStreamId, turnTokens: observedTurnTokens }
            : null,
      );

      await voucherPostChain;

      if (integrityState.error) {
        if (observedTurnTokens > 0) {
          this.desyncedReason = integrityState.error.message;
        }
        throw integrityState.error;
      }

      if (streamRes.streamError) {
        if (observedTurnTokens === 0) {
          preTokenStreamError = true;
          const rejection = preTokenRejection(
            streamRes.streamError,
            metaPromptTokens,
            this.maxModelLen ?? undefined,
          );
          if (rejection) throw rejection;
        }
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
      // A broken receipt is an integrity failure, not a cut stream: never settle it automatically.
      const problem = receiptProblem(receipt, activeStreamId);
      if (problem) {
        this.desyncedReason = `Receipt ${problem}; refusing to sign settlement voucher.`;
        throw new VoucherIntegrityError(this.desyncedReason);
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
      let validatedReceipt;
      try {
        const opts = { clientAborted, replyLimit };
        // Only a receipt fetched afterwards may count pieces that never arrived.
        if (streamRes.recovered) {
          const recovered = validator.validateRecovered(receipt, activeStreamId, opts);
          if (recovered.rest) {
            observedTurnTokens = validator.observedTurnTokens;
            const missed = clientAborted ? [] : missedTokenEvents(recovered.rest, receipt);
            for (const token of missed) callbacks.onToken?.(token);
          }
          validatedReceipt = recovered;
        } else {
          validatedReceipt = validator.validateReceipt(receipt, activeStreamId, opts);
        }
      } catch (err) {
        const vErr =
          err instanceof VoucherIntegrityError ? err : new VoucherIntegrityError(String(err));
        this.desyncedReason = vErr.message;
        throw vErr;
      }
      const { fullText, reconstructedToolCalls, finishReason, finalCharge } = validatedReceipt;
      const { cumTokens: dueTokens, cumAmount: dueAmount } = voucherTotals(validatedReceipt);
      const declined = finalCharge?.pay === false ? finalCharge.reason : null;
      if (declined) {
        this.paymentBlockReason = `its final charge was declined: ${declined}.`;
        this.dropOpenCharge();
        this.log(
          `[charge] Declined the final charge of ${this.providerUrl}: ${declined}. Paying for what was streamed; this host is not used again in this session.`,
        );
      }
      const promptTokens =
        typeof receipt.prompt_tokens === "number" &&
        Number.isInteger(receipt.prompt_tokens) &&
        receipt.prompt_tokens > 0
          ? receipt.prompt_tokens
          : metaPromptTokens;

      // Sign and preserve the final settlement voucher candidate BEFORE posting to the gateway.
      // If the HTTP response drops after gateway acceptance, close() or a subsequent operation
      // reconciles against the gateway's latest_voucher instead of settling a stale or zero voucher.
      const finalSeq = this.voucherSeq + 1n;
      const finalSigned = this.sign({
        channelId,
        voucherSeq: finalSeq,
        cumulativeTokens: dueTokens,
        cumulativeAmount: dueAmount,
        traceRootHex: receipt.trace_root,
        responseHashHex: receipt.response_hash,
      });
      this.voucherSeq = finalSeq;
      const finalVoucher: SignedFinalVoucher = {
        streamId: receipt.stream_id,
        channelId,
        voucherSeq: finalSeq,
        cumulativeTokens: dueTokens,
        cumulativeAmountStroops: dueAmount,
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
      if (typeof receipt.model_id === "string" && receipt.model_id.trim().length > 0) {
        resolvedModelId = receipt.model_id.trim();
      }
      const maxExistingTurnIndex = this.turns.reduce((m, t) => Math.max(m, t.turnIndex), 0);
      const recorded: RecordedTurn = {
        turnIndex: Math.max(receipt.turn_index ?? 0, maxExistingTurnIndex + 1),
        streamId: receipt.stream_id,
        modelId: resolvedModelId,
        turnTokens: observedTurnTokens,
        cumulativeTokens: Number(dueTokens),
        cumulativeAmountStroops: dueAmount,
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
        this.desyncedReason = `Failed to persist pending final voucher checkpoint before posting (stream ${receipt.stream_id}, seq=${finalSeq}, cumulative_tokens=${dueTokens}): ${detail}`;
        throw persistErr;
      }
      try {
        await postMppVoucher(this.providerUrl, {
          stream_id: receipt.stream_id,
          channel_id: Number(channelId),
          voucher_seq: Number(finalSeq),
          cumulative_tokens: Number(dueTokens),
          cumulative_amount_stroops: Number(dueAmount),
          trace_root_hex: finalSigned.traceRootHex,
          response_hash_hex: finalSigned.responseHashHex,
          client_sig_hex: finalSigned.signatureHex,
        });
      } catch (postErr) {
        const msg = postErr instanceof Error ? postErr.message : String(postErr);
        if (declined && postErr instanceof MppVoucherRejectedError && postErr.status < 500) {
          // The signature stands, and closing must not wait on a host that refuses it.
          this.commitPendingFinalVoucherCandidate();
          this.log(`[voucher] The provider refused the voucher for the streamed total: ${msg}`);
          return {
            turn: recorded,
            receipt,
            modelId: resolvedModelId,
            ...(receipt.bedrock_usage ? { bedrockUsage: receipt.bedrock_usage } : {}),
            fullText,
            toolCalls: reconstructedToolCalls,
            promptTokens,
            abortedByClient: clientAborted,
            finalCharge,
          };
        }
        this.desyncedReason = `Final voucher acknowledgment lost for stream ${receipt.stream_id} (seq=${finalSeq}, cumulative_tokens=${dueTokens}): ${msg}`;
        // The reply is complete and its payment signed, so deliver it. Failing here would make
        // clients retry and pay for a second reply.
        try {
          await this.reconcilePendingFinalVoucher();
        } catch (retryErr) {
          this.log(
            `[voucher] Turn #${recorded.turnIndex} is complete, but the gateway has not confirmed its voucher (${errorMessage(retryErr)}). Retrying before the next operation.`,
          );
        }
        return {
          turn: recorded,
          receipt,
          modelId: resolvedModelId,
          ...(receipt.bedrock_usage ? { bedrockUsage: receipt.bedrock_usage } : {}),
          fullText,
          toolCalls: reconstructedToolCalls,
          promptTokens,
          abortedByClient: clientAborted,
          ...(finalCharge ? { finalCharge } : {}),
        };
      }

      this.pendingFinalVoucherCandidate = null;
      this.inFlightTurn = null;
      this.openCharge = null;
      this.unanswered = [];
      this.arrived = null;
      this.desyncedReason = null;
      this.inTransitAccepted = 0n;
      this.cumulativeTokens = dueTokens;
      this.cumulativeAmountStroops = dueAmount;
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

      return {
        turn: recorded,
        receipt,
        modelId: resolvedModelId,
        ...(receipt.bedrock_usage ? { bedrockUsage: receipt.bedrock_usage } : {}),
        fullText,
        toolCalls: reconstructedToolCalls,
        promptTokens,
        abortedByClient: clientAborted,
        ...(finalCharge ? { finalCharge } : {}),
      };
    } catch (err) {
      // A frozen host would hold every queued voucher for the full request timeout. Give a healthy
      // one a moment to take them, then drop the rest: reconciling covers the same tokens.
      const voucherDrain = setTimeout(() => voucherAbort.abort(), FAILED_STREAM_VOUCHER_DRAIN_MS);
      await voucherPostChain;
      clearTimeout(voucherDrain);
      // What a reply owes is not to be trusted later if it failed a check now.
      if (integrityState.error || err instanceof VoucherIntegrityError) this.dropOpenCharge();
      if (refusedOutright(err)) this.unanswered = this.unanswered.filter((other) => other !== asked);
      if (integrityState.error) {
        if (observedTurnTokens > 0 && !this.desyncedReason) {
          this.desyncedReason = integrityState.error.message;
        }
        this.persistChannelCheckpointBestEffort();
        throw integrityState.error;
      }
      if (err instanceof VoucherIntegrityError) {
        if (!this.desyncedReason) {
          this.desyncedReason = err.message;
        }
        this.persistChannelCheckpointBestEffort();
        throw err;
      }
      if (this.pendingFinalVoucherCandidate !== null) {
        throw err;
      }
      if (
        err instanceof MppStreamRejectedError &&
        !(err instanceof ContextLengthExceededError) &&
        err.status === 400 &&
        err.errorCode === "context_length_exceeded" &&
        observedTurnTokens === 0
      ) {
        this.inFlightTurn = null;
        this.persistChannelCheckpointBestEffort();
        throw new ContextLengthExceededError(err.message, {
          promptTokens: err.promptTokens,
          maxModelLen: err.maxModelLen,
        });
      }
      const neverStarted =
        neverConnected(err) ||
        preTokenStreamError ||
        err instanceof ContextLengthExceededError ||
        (err instanceof MppStreamRejectedError && err.status < 500 && err.status !== 409);
      if (neverStarted && observedTurnTokens === 0) {
        this.inFlightTurn = null;
        this.persistChannelCheckpointBestEffort();
        throw err;
      }
      // The connection broke mid-turn. Even with no token received here, the gateway may have
      // counted some, so agree on the total now or before the next operation.
      const receivedTokens = priorTokensBig + BigInt(observedTurnTokens);
      this.interruptedTurn = {
        streamId: activeStreamId,
        receivedTokens,
        rejected: err instanceof MppStreamRejectedError,
      };
      this.desyncedReason = `Stream broke off after ${observedTurnTokens} tokens without a final receipt; waiting to agree on usage with the gateway.`;
      this.persistChannelCheckpointBestEffort();
      try {
        await this.reconcileInterruptedTurn(5_000);
      } catch {
        // Retried before the next chat or close.
      }
      throw err;
    } finally {
      if (drainTimer) {
        clearTimeout(drainTimer);
      }
      this.cancelTurn = null;
      if (req.signal) {
        req.signal.removeEventListener("abort", onClientAbort);
      }
    }
  }

  async topUp(
    extraUsdc?: number | string,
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

      if ((opts.syncOnly || opts.operationId) && this.channelId === null) {
        await this.loadExistingChannel({ allowNonOpen: false, includeSaved: true });
        if (this.lifecycle !== "open") {
          throw new SessionClosedError(
            this.lifecycle,
            `Cannot top up a ${this.lifecycle} MPP channel.`,
          );
        }
      }

      const requestedStroops = extraUsdc === undefined ? null : usdcToUnits(extraUsdc);
      // Retries repeat the operation ID, or without one the amount. Anything else is new money.
      const isNewTopUp = (pending: { operationId: string | null; extraStroops: bigint }) =>
        !opts.syncOnly &&
        (opts.operationId && pending.operationId
          ? opts.operationId !== pending.operationId
          : requestedStroops !== null && requestedStroops !== pending.extraStroops);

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
        const isDistinctIntentionalOp = isNewTopUp(this.pendingTopUpReconciliation);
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

      if (requestedStroops === null) {
        throw new Error("Top-up amount is required.");
      }
      const extraStroops = requestedStroops;
      if (extraStroops <= 0n) {
        throw new Error("Top-up amount must be greater than 0 USDC.");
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
        const isDistinctIntentionalOp = isNewTopUp(this.pendingTopUpReconciliation);
        const reconciled = await this.reconcilePendingTopUp({
          allowClearIfExpired: true,
          acknowledge: true,
        });
        if (reconciled && !isDistinctIntentionalOp) {
          return reconciled;
        }
      }
      this.assertNotCloseOnly();
      await this.assertNotExpiring();
      const expectedMinDeposit = this.depositStroops + extraStroops;
      const operationId = opts.operationId ?? null;
      let txHash: string | null = null;
      if (!this.noOnchain) {
        let res: { channel: StreamChannelRecord | null; txHash: string; ledger: number | null };
        let preBroadcastPersistErr: Error | null = null;
        await this.ensureFundsFor(extraStroops, "The top-up");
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
          `Topped up channel #${channelId} by +${formatUsdcUnits(extraStroops)} USDC -> total ${formatUsdcUnits(this.depositStroops)} USDC (will sync on Turn 1)`,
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
          `On-chain top_up confirmed (deposit now ${formatUsdcUnits(this.depositStroops)} USDC${txHash ? `, tx ${txHash}` : ""}), but gateway sync failed: ${err instanceof Error ? err.message : String(err)}. Retry top-up to sync without sending another on-chain transaction.`,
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
        `Topped up channel #${channelId} by +${formatUsdcUnits(extraStroops)} USDC -> total ${formatUsdcUnits(this.depositStroops)} USDC`,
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

  /** A job staked for a channel that is no longer Open cannot be bound to it and is stranded. */
  private async assertOpenBeforeStake(): Promise<void> {
    const id = this.channelId!;
    let ch: StreamChannelRecord | null = null;
    let readError = "";
    try {
      ch = await this.stellar.getChannel(id, this.clientKeypair.publicKey());
    } catch (err) {
      readError = errorMessage(err);
    }
    if (ch?.status === "Open") return;
    // No job or staking transaction exists at this point, so there is no dispute left to resume.
    this.activeDispute = null;
    if (ch && this.applyTerminalOnChainChannel(ch, null)) {
      this.lifecycle = "closed";
      this.releaseChannelOwnership();
      throw new SessionClosedError(
        this.lifecycle,
        `Channel #${id} is already ${ch.status} on-chain, so it cannot be disputed. Nothing was staked.`,
      );
    }
    if (this.lifecycle === "disputing") this.lifecycle = "open";
    if (ch) this.setCloseOnlyUnlessOpen(ch);
    this.persistChannelCheckpointBestEffort();
    throw new Error(
      ch
        ? PROVIDER_CLOSE_DISPUTE_MESSAGE
        : `Could not check channel #${id}, so nothing was staked: ${readError}. Retry the dispute.`,
    );
  }

  async disputeTurn(turnIndex?: number): Promise<SessionDisputeResult> {
    if (this.isUnverifiedRelay) {
      throw new Error(
        "Disputes are not supported on Tier B UNVERIFIED_RELAY providers (Amazon Bedrock). Only Tier A opml-judge gateways support Poseidon2 fraud proofs.",
      );
    }
    const canResumeProviderClosing =
      this.lifecycle === "closed" &&
      this.settledSummary?.state === "closing_pending" &&
      this.channelId !== null &&
      !this.noOnchain &&
      this.settledSummary.channel?.tier !== "UnverifiedRelay" &&
      (this.settledSummary.channel?.opmlJobId ?? 0n) > 0n;
    if (
      this.lifecycle === "closed" &&
      this.settledSummary?.state === "closing_pending" &&
      !canResumeProviderClosing
    ) {
      throw new SessionClosedError(this.lifecycle, PROVIDER_CLOSE_DISPUTE_MESSAGE);
    }
    if (
      this.lifecycle !== "open" &&
      !(this.lifecycle === "disputing" && this.activeDispute) &&
      !canResumeProviderClosing
    ) {
      throw new SessionClosedError(
        this.lifecycle,
        `Cannot open a dispute on a ${this.lifecycle} MPP channel.`,
      );
    }
    return this.enqueue(async () => {
      this.flushPendingCheckpointIfDirty();
      const canEnterClosedProviderClosing =
        this.lifecycle === "closed" &&
        this.settledSummary?.state === "closing_pending" &&
        this.channelId !== null &&
        !this.noOnchain &&
        this.settledSummary.channel?.tier !== "UnverifiedRelay" &&
        (this.settledSummary.channel?.opmlJobId ?? 0n) > 0n;
      if (
        this.lifecycle !== "open" &&
        !(this.lifecycle === "disputing" && this.activeDispute) &&
        !canEnterClosedProviderClosing
      ) {
        throw new SessionClosedError(
          this.lifecycle,
          `Cannot open a dispute on a ${this.lifecycle} MPP channel.`,
        );
      }
      if (this.channelId === null) {
        await this.loadExistingChannel({ allowNonOpen: false, includeSaved: true });
        if (this.lifecycle !== "open" && !(this.lifecycle === "disputing" && this.activeDispute)) {
          throw new SessionClosedError(
            this.lifecycle,
            `Cannot open a dispute on a ${this.lifecycle} MPP channel.`,
          );
        }
      }
      if (this.channelId === null) {
        throw new Error(
          "No open channel to dispute. If an earlier run left one open, restart with --resume-channel <id>.",
        );
      }
      if (this.pendingFinalVoucherCandidate) {
        await this.reconcilePendingFinalVoucher();
      }

      let state = this.activeDispute;
      const isResuming = state !== null;
      let attachedProviderJob = false;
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
        // Check if the provider already initiated a ClosingPending close with a real opml-judge job_id.
        // If so, the buyer can run live on-chain dispute steps (open_dispute, challenger_select_half,
        // claim_timeout, resolve_single_row_fraud, settle_channel) without --provider-wallet!
        let providerClosingJobId: bigint | null = null;
        let providerClosingJob: OpmlJobRecord | null = null;
        if (!this.noOnchain) {
          let onChainForDispute: StreamChannelRecord | null = null;
          try {
            onChainForDispute = await this.stellar.getChannel(
              this.channelId,
              this.clientKeypair.publicKey(),
            );
          } catch {
            // Fall back to existing path below if RPC read is transiently unavailable
          }
          if (
            onChainForDispute &&
            onChainForDispute.status === "ClosingPending" &&
            onChainForDispute.tier !== "UnverifiedRelay" &&
            onChainForDispute.opmlJobId > 0n
          ) {
            providerClosingJobId = onChainForDispute.opmlJobId;
            try {
              providerClosingJob = await this.stellar.getOpmlJob(
                providerClosingJobId,
                this.clientKeypair.publicKey(),
              );
            } catch {
              // Keep jobId even if get_job read is unavailable
            }
          }
        }

        if (turnIndex !== undefined) {
          target = this.turns.find((t) => t.turnIndex === turnIndex);
        } else if (providerClosingJob) {
          target =
            this.turns.find(
              (t) => t.traceRoot.toLowerCase() === providerClosingJob!.traceRootHex.toLowerCase(),
            ) ??
            [...this.turns].reverse().find((t) => t.tampered) ??
            this.turns[this.turns.length - 1];
        } else {
          target =
            [...this.turns].reverse().find((t) => t.tampered) ?? this.turns[this.turns.length - 1];
        }
        if (!target) {
          throw new Error("No completed turns found to dispute.");
        }
        if (
          providerClosingJob &&
          providerClosingJob.traceRootHex.toLowerCase() !== target.traceRoot.toLowerCase()
        ) {
          throw new Error(
            `Provider ClosingPending job #${providerClosingJobId} commits to trace_root ${providerClosingJob.traceRootHex}, which does not match turn #${target.turnIndex} (${target.traceRoot}).`,
          );
        }

        const bundle =
          target.disputeBundle ?? (await fetchMppDisputeBundle(this.providerUrl, target.streamId));
        if (
          bundle.worker_trace_root.toLowerCase() !== target.traceRoot.toLowerCase() ||
          bundle.response_hash.toLowerCase() !== target.responseHash.toLowerCase()
        ) {
          throw new Error(
            `The provider's dispute evidence does not belong to turn #${target.turnIndex}: its trace or response hash differs from the signed receipt.`,
          );
        }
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

        if (providerClosingJobId !== null) {
          // Buyer-side dispute against an already-submitted provider ClosingPending close (no --provider-wallet required!)
          state = {
            turnIndex: target.turnIndex,
            streamId: target.streamId,
            bundle,
            submitTxHash: null,
            submitTx: null,
            submitViaRpc: false,
            jobId: providerClosingJobId,
            closeInitiated: true,
            disputeOpened: false,
            bisectionState: null,
            slashed: false,
          };
          this.activeDispute = state;
          this.settledSummary = null;
          this.lifecycle = "disputing";
          this.setCloseOnly("it is ClosingPending on-chain");
          attachedProviderJob = true;
        } else if (this.noOnchain || !this.providerKeypair) {
          return {
            disputed: false,
            discrepancyFound: true,
            turnIndex: target.turnIndex,
            streamId: target.streamId,
            dryRun: true,
            convergedLayer: simLo,
            rounds: simRounds,
            bundle,
            reason: this.noOnchain
              ? "Discrepancy confirmed locally. Offline mode opens no on-chain dispute."
              : "Discrepancy confirmed locally, but the channel is still Open (no provider initiate_close job on-chain yet). Supply --provider-wallet for an autonomous demo dispute, or retry POST /v1/mpp/dispute once the provider initiates close on-chain.",
          };
        } else {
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
      }

      if ((state.jobId === null || !state.closeInitiated) && !this.providerKeypair) {
        throw new Error(
          "Provider signer is required to submit a new inference job or initiate_close; buyer-only disputes resume automatically once a ClosingPending opml_job_id exists on-chain.",
        );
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
          (await this.stellar.isExpiredWithoutInclusion(lookup, state.submitTx))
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
        if (!state.closeInitiated) await this.assertOpenBeforeStake();
        const minStake = this.onchainModel?.minStake ?? 100_000_000n;
        // A demo provider this session funded can buy what is missing; a --provider-wallet cannot.
        await this.stellar.prepareJudgeDeposit(this.providerKeypair!, minStake, {
          autoFund: this.providerAutoFunded,
          log: this.log,
        });
        let preBroadcastDisputePersistErr: Error | null = null;
        try {
          const submitted = await this.stellar.submitInference({
            workerAddress: this.providerKeypair!.publicKey(),
            modelSlot: this.modelSlot,
            promptHashHex: bundle.prompt_hash,
            responseHashHex: bundle.response_hash,
            traceRootHex: bundle.worker_trace_root,
            stakeStroops: minStake,
            signer: this.providerKeypair!,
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

      // On resume (or after attaching to a provider-initiated ClosingPending job or recovering jobId),
      // reconcile channel, OpML job, and bisection state from the ledger before executing the next step
      // so losing confirmation after ANY step resumes cleanly without repeating a committed transition.
      let lastKnownTurnDeadline: number | undefined;
      if (isResuming || recoveredJobFromTx || attachedProviderJob) {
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
              needsMidProof: onChainDispute.turnDeadlineLedger !== undefined,
            };
            lastKnownTurnDeadline = onChainDispute.turnDeadlineLedger;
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
        const disputeTokens =
          this.cumulativeTokens >= this.highestSignedTokens
            ? this.cumulativeTokens
            : this.highestSignedTokens;
        const disputeAmount = disputeTokens * this.pricePerTokenStroops;
        const disputeSeq = this.voucherSeq + 1n;
        const disputeVoucher = this.sign({
          channelId: this.channelId,
          voucherSeq: disputeSeq,
          cumulativeTokens: disputeTokens,
          cumulativeAmount: disputeAmount,
          traceRootHex: target.traceRoot,
          responseHashHex: target.responseHash,
        });
        this.voucherSeq = disputeSeq;

        try {
          await this.stellar.initiateClose({
            providerSigner: this.providerKeypair!,
            channelId: this.channelId,
            voucherSeq: disputeSeq,
            cumulativeTokens: disputeTokens,
            cumulativeAmountStroops: disputeAmount,
            traceRootHex: target.traceRoot,
            responseHashHex: target.responseHash,
            clientSigHex: disputeVoucher.signatureHex,
            opmlJobId: jobId,
          });
        } catch (err) {
          if (isStaleJobError(err)) {
            // Keep the dispute, but let the next attempt submit a fresh job.
            state.jobId = null;
            state.submitViaRpc = false;
            state.disputeOpened = false;
            state.bisectionState = null;
            state.slashed = false;
            this.persistChannelCheckpointBestEffort();
            this.log(
              `Channel #${this.channelId} cannot close with OpML job #${jobId}; the next dispute attempt submits a new one. ` +
                `Its stake returns to the provider once opml-judge finalize_honest is called for job #${jobId}.`,
            );
          }
          throw err;
        }

        state.closeInitiated = true;
        this.lifecycle = "disputing";
        this.persistChannelCheckpointBestEffort();
      }

      // Step 3: open_dispute (signed strictly by buyer/challenger)
      if (!state.disputeOpened || !state.bisectionState) {
        await this.stellar.prepareJudgeDeposit(this.clientKeypair, null, {
          autoFund: this.savedWallet !== null,
          log: this.log,
        });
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
          needsMidProof: dispute.turnDeadlineLedger !== undefined,
        };
        lastKnownTurnDeadline = dispute.turnDeadlineLedger;
        this.persistChannelCheckpointBestEffort();
      }

      // Step 4: interactive bisection (buyer-only when !providerKeypair; autonomous when providerKeypair is supplied)
      while (!state.slashed && state.bisectionState.lo < state.bisectionState.hi) {
        const mid = Math.floor((state.bisectionState.lo + state.bisectionState.hi) / 2);
        const workerMid = workerLayers[mid];
        const agrees = workerMid.toLowerCase() === honestLayers[mid].toLowerCase();
        if (!state.bisectionState.awaitChallenger) {
          if (this.providerKeypair) {
            await this.stellar.workerCommitMid({
              jobId,
              midLayerHashHex: workerMid,
              midLayerProof: state.bisectionState.needsMidProof
                ? requireMidLayerProof(bundle, mid)
                : undefined,
              signer: this.providerKeypair,
            });
            state.bisectionState.awaitChallenger = true;
            this.persistChannelCheckpointBestEffort();
          } else {
            // Buyer-only mode: refresh on-chain dispute state to see if provider committed or timed out.
            try {
              const latestDispute = await this.stellar.getOpmlDispute(
                jobId,
                this.clientKeypair.publicKey(),
              );
              state.bisectionState = {
                lo: latestDispute.lo,
                hi: latestDispute.hi,
                round: latestDispute.round,
                awaitChallenger: Boolean(latestDispute.awaitingChallenger),
                needsMidProof: latestDispute.turnDeadlineLedger !== undefined,
              };
              lastKnownTurnDeadline = latestDispute.turnDeadlineLedger;
              if (latestDispute.resolved) {
                state.slashed = true;
                this.persistChannelCheckpointBestEffort();
                break;
              }
            } catch {
              // Keep local state if refresh fails
            }
            if (!state.bisectionState.awaitChallenger) {
              // If the provider missed its bisection turn deadline on v2 opml-judge, claim_timeout slashes immediately.
              if (lastKnownTurnDeadline !== undefined && lastKnownTurnDeadline > 0) {
                let latestLedger: number | null = null;
                try {
                  latestLedger = await this.stellar.getLatestLedgerSequence();
                } catch {
                  // non-fatal
                }
                if (latestLedger !== null && latestLedger > lastKnownTurnDeadline) {
                  const timedOut = await this.stellar.claimTimeout({
                    jobId,
                    signer: this.clientKeypair,
                  });
                  state.slashed = timedOut.value.status === "Slashed";
                  state.slashTxHash = timedOut.txHash;
                  this.persistChannelCheckpointBestEffort();
                  if (state.slashed) {
                    break;
                  }
                }
              }
              this.persistChannelCheckpointBestEffort();
              return {
                disputed: true,
                discrepancyFound: true,
                turnIndex: target.turnIndex,
                streamId: target.streamId,
                dryRun: false,
                awaitingProviderCommit: true,
                convergedLayer: null,
                rounds: state.bisectionState.round,
                bundle,
                jobId,
                reason:
                  `Buyer dispute active on job #${jobId} (bounds [${state.bisectionState.lo}..${state.bisectionState.hi}], round ${state.bisectionState.round}). ` +
                  `Waiting for provider worker_commit_mid${lastKnownTurnDeadline ? ` (turn deadline ledger ${lastKnownTurnDeadline})` : ""}; retry POST /v1/mpp/dispute to advance or claim timeout.`,
              };
            }
          }
        }
        if (state.slashed || state.bisectionState.lo >= state.bisectionState.hi) {
          break;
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
          needsMidProof: state.bisectionState.needsMidProof,
        };
        lastKnownTurnDeadline = nextDispute.turnDeadlineLedger;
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

  async close(
    opts: { acceptTampered?: boolean; unilateralRelay?: boolean } = {},
  ): Promise<SessionCloseResult> {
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
              // applyTerminalOnChainChannel also deletes the checkpoint kept during the window.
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
    let closeOutcomeUnknown = false;
    this.lifecycle = "closing";

    let started = false;
    const undoClosing = () => {
      // A dispute that turned out never to have started is over.
      const before = previousLifecycle === "disputing" ? "open" : previousLifecycle;
      this.lifecycle = this.activeDispute ? "disputing" : before;
    };
    const promise = this.enqueue<SessionCloseResult>(async () => {
      started = true;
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
        if (this.channelId === null) {
          await this.loadExistingChannel({ allowNonOpen: true });
          if (!this.activeDispute) this.lifecycle = "closing";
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
          this.setCloseOnlyUnlessOpen(onChainChannel);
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
                (await this.stellar.isExpiredWithoutInclusion(lookup, this.activeDispute.submitTx))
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
          // Keep the checkpoint: its turns and evidence matter until the channel is settled.
          this.persistChannelCheckpointBestEffort();
          this.lifecycle = "closed";
          this.releaseChannelOwnership();
          return this.buildClosedResult(false);
        }

        // Reconcile any pending final voucher candidate BEFORE branching on providerKeypair
        // so both cooperative_close and default external close reflect and redeliver the paid turn.
        if (this.pendingFinalVoucherCandidate) {
          await this.reconcilePendingFinalVoucher();
        }
        if (this.interruptedTurn) {
          try {
            await this.reconcileInterruptedTurn();
          } catch (err) {
            if (this.providerKeypair) throw err;
          }
        }
        // What is owed cannot be paid once the channel is gone, and the relay would keep refusing.
        if (this.openCharge) {
          await this.payOwedCharge(this.openCharge.streamId).catch((err: unknown) =>
            this.log(`[charge] ${errorMessage(err)}`),
          );
        }

        if (this.providerKeypair) {
          if (this.desyncedReason) {
            throw new Error(
              `Refusing to cooperatively close channel #${this.channelId} while accounting is unreconciled: ${this.desyncedReason}`,
            );
          }
          if (this.cumulativeTokens < this.highestSignedTokens) {
            throw new Error(
              `Refusing to cooperatively close channel #${this.channelId} at ${this.cumulativeTokens} tokens below the ${this.highestSignedTokens} already signed.`,
            );
          }
          const tampered = this.turns.filter((t) => t.tampered).map((t) => t.turnIndex);
          if (tampered.length > 0 && !opts.acceptTampered) {
            throw new TamperedTurnError(this.channelId, tampered, this.expiryLedger);
          }

          let voucher = this.latestFinalVoucher;
          // No receipt covers the latest agreed total after an interrupted turn (or with no turns),
          // so settle it with a voucher that carries no trace.
          if (!voucher || voucher.cumulativeTokens < this.cumulativeTokens) {
            if (this.unreconciledPriorUsage) {
              throw new Error(
                `Refusing to sign a zero-token cooperative_close on channel #${this.channelId} while prior usage is unresolved (${this.cumulativeTokens} tokens).`,
              );
            }
            const closeSeq = this.voucherSeq + 1n;
            const fields = {
              channelId: this.channelId,
              voucherSeq: closeSeq,
              cumulativeTokens: this.cumulativeTokens,
              traceRootHex: ZERO_HASH_32_HEX,
              responseHashHex: ZERO_HASH_32_HEX,
            };
            const signedClose = this.sign({
              ...fields,
              cumulativeAmount: this.cumulativeAmountStroops,
            });
            this.voucherSeq = closeSeq;
            voucher = {
              ...fields,
              streamId: this.cumulativeTokens === 0n ? "zero-turn-close" : "interrupted-turn-close",
              cumulativeAmountStroops: this.cumulativeAmountStroops,
              signatureHex: signedClose.signatureHex,
            };
          }

          const isRelayTier =
            this.channelTier === "UnverifiedRelay" ||
            onChainChannel?.tier === "UnverifiedRelay";
          if (opts.unilateralRelay && isRelayTier) {
            if (voucher.responseHashHex.toLowerCase() === ZERO_HASH_32_HEX) {
              throw new Error(
                `Refusing unilateral initiate_relay_close on channel #${this.channelId} without a non-zero response_hash commitment.`,
              );
            }
            const relayClose = await this.stellar.initiateRelayClose({
              providerSigner: this.providerKeypair,
              channelId: this.channelId,
              voucherSeq: voucher.voucherSeq,
              cumulativeTokens: voucher.cumulativeTokens,
              cumulativeAmountStroops: voucher.cumulativeAmountStroops,
              traceRootHex: voucher.traceRootHex,
              responseHashHex: voucher.responseHashHex,
              clientSigHex: voucher.signatureHex,
            }).catch((err: unknown) => {
              closeOutcomeUnknown = err instanceof SorobanCallError && err.outcome === "unknown";
              throw err;
            });

            // Attempt immediate settle_channel (succeeds when challenge_window_ledgers == 0; otherwise stays ClosingPending).
            try {
              const settled = await this.stellar.settleChannel(
                this.channelId,
                this.providerKeypair,
              );
              this.applyFreshDepositFromChannel(settled.value);
              const finalDeposit =
                typeof settled.value?.deposit === "bigint" && settled.value.deposit > this.depositStroops
                  ? settled.value.deposit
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
                txHash: settled.txHash,
                channel: settled.value,
                expiryLedger: settled.value.expiryLedger,
              };
              this.lifecycle = "closed";
              this.deletePersistedChannelCheckpoint();
              this.releaseChannelOwnership();
              return this.buildClosedResult(false);
            } catch (settleErr) {
              if (
                settleErr instanceof SorobanCallError &&
                (settleErr.code === 20 || settleErr.codeName === "ChallengeWindowActive")
              ) {
                this.applyFreshDepositFromChannel(relayClose.value);
                this.pendingTopUpReconciliation = null;
                this.settledSummary = {
                  state: "closing_pending",
                  settledOnChain: false,
                  paidStroops: null,
                  refundStroops: null,
                  txHash: relayClose.txHash,
                  channel: relayClose.value,
                  expiryLedger: relayClose.value.expiryLedger,
                };
                this.persistChannelCheckpointBestEffort();
                this.lifecycle = "closed";
                this.releaseChannelOwnership();
                return this.buildClosedResult(false);
              }
              throw settleErr;
            }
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
          }).catch((err: unknown) => {
            closeOutcomeUnknown = err instanceof SorobanCallError && err.outcome === "unknown";
            throw err;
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
        // Nothing was settled, so chats, top-ups, and disputes may continue. Only a close
        // transaction that might still land keeps the channel shut.
        if (this.activeDispute || !closeOutcomeUnknown) undoClosing();
        throw err;
      }
    }).finally(() => {
      // Refused because a lock was lost. An operation queued ahead, such as a dispute, may have
      // settled the channel meanwhile, so undo only our own "closing".
      if (!started && this.lifecycle === "closing") undoClosing();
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
          `Its records stay saved. Finish the settlement with \`starcast refund --id ${this.channelId}\` once the challenge window passes.`,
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
        `Inspect with \`starcast channel --id ${this.channelId}\`; restart the proxy to keep using it, or if the provider never settles${s.expiryLedger ? ` by ledger ${s.expiryLedger}` : " before expiry"}, get the full deposit back with \`starcast refund --id ${this.channelId}\`.`,
    };
  }
}
