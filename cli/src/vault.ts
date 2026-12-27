/**
 * Unified multi-host payments from one `contracts/mpp-vault` balance (`docs/VAULT_SPEC.md`).
 *
 * The buyer funds one vault on-chain. A Lease Coordinator then signs small rolling leases off-chain,
 * one per host, and each host is paid with cumulative vouchers against its lease. Switching hosts or
 * renewing a lease needs no transaction.
 *
 * What this client trusts:
 *   - The vault contract ID comes from the user, never from a gateway or the Coordinator.
 *   - The Coordinator's signing key comes from the contract's `get_config`. Every lease and withdraw
 *     ticket is verified against it before use.
 *   - Vouchers are signed only for tokens that `StreamTurnValidator` accepted, never above the lease
 *     cap, and are saved to disk before they are sent.
 */

import crypto from "node:crypto";
import { StrKey, type Keypair } from "@stellar/stellar-sdk";
import {
  TESTNET_DEFAULTS,
  formatPricePerToken,
  formatUsdc,
  formatUsdcUnits,
  usdcToUnits,
  type StellarNetworkConfig,
} from "./config.js";
import {
  MppStreamRejectedError,
  MppVoucherRejectedError,
  PROVIDER_REQUEST_TIMEOUT_MS,
  RELAY_BILL_TIMEOUT_MS,
  assertHostPaymentToken,
  fetchMppInfo,
  fetchProviderNoRedirect,
  postMppVoucher,
  resolveProviderBaseUrl,
  fetchMppReceipt,
  missedTokenEvents,
  sentInputBytes,
  stopMppStream,
  streamWithReceiptRecovery,
  unpayableChargeError,
  type MppAdvertisedModel,
  type MppLeaseTier,
  type MppProviderInfo,
  type MppReceiptEvent,
  type MppUsageRates,
  type MppVaultLeaseTicket,
  type MppVoucherPostPayload,
} from "./mpp.js";
import {
  claimLiveChannel,
  deleteVaultCheckpoint,
  isChannelLeaseLost,
  listVaultCheckpoints,
  releaseLiveChannel,
  saveVaultCheckpoint,
  type PersistedVaultCheckpoint,
  type PersistedVaultLease,
  type SavedWallet,
} from "./pending_open_store.js";
import {
  CANCEL_RECEIPT_DRAIN_TIMEOUT_MS,
  ContextLengthExceededError,
  FAILED_STREAM_VOUCHER_DRAIN_MS,
  STOPPED_REPLY_NOTE,
  advertisedToolSupport,
  assertPromptIsPrivate,
  describeUsageRates,
  errorMessage,
  findAdvertisedModel,
  isUnverifiedRelayProvider,
  modelMaxOutputTokens,
  modelPricePerTokenStroops,
  preTokenRejection,
  providerMaxNewTokens,
  refusedOutright,
  toolsUnsupportedError,
  type RecordedTurn,
  type SessionTurnCallbacks,
  type SessionTurnRequest,
  type SessionTurnResult,
} from "./session.js";
import { openClientWallet } from "./shared/wallet.js";
import {
  StreamTurnValidator,
  VoucherIntegrityError,
  affordableReplyTokens,
  agreeUsageRates,
  inputReserve,
  matchOwedReply,
  readOpenCharges,
  replyBudget,
  voucherTotals,
  withRequest,
  type OpenCharge,
  type OpenCharges,
  type ValidatedReceiptResult,
  type InputReserve,
} from "./stream_validator.js";
import {
  SorobanCallError,
  StellarVaultClient,
  type SubmittedTxInfo,
  type VaultAccountRecord,
  type VaultConfigRecord,
} from "./stellar.js";
import {
  ZERO_HASH_32_HEX,
  buildVaultLeasePreimage,
  buildVaultReleasePreimage,
  buildVaultVoucherPreimage,
  buildVaultWithdrawPreimage,
  bytesToHex,
  keypairRawPublicKeyHex,
  networkIdHexFromPassphrase,
  providerXdrHash,
  signVaultAuthHeaders,
  signVaultPreimage,
  verifyVaultPreimage,
  type VaultDomain,
  type VaultLeaseTier,
} from "./voucher.js";

/** Stop starting replies on a lease ~10 minutes before it expires, so a long reply still fits. */
const LEASE_EXPIRY_MARGIN_LEDGERS = 120;
/** RPC nodes lag each other by a few ledgers, so a ticket may look slightly longer than allowed. */
const LEDGER_SKEW = 12;
const LEDGER_SAMPLE_MAX_AGE_MS = 60_000;
/** Faster than the real ~5s, so an estimated ledger is never behind the network. */
const FASTEST_LEDGER_MS = 4_000;
/**
 * Every lease a host makes us abandon stays locked until its claim deadline. This many mostly unused
 * ones is the limit, so that a broken or hostile host cannot tie up the whole vault.
 */
const MAX_WASTED_LEASES_PER_HOST = 3;
/**
 * How many retired leases to keep just for requests that got no answer. A new reply from their relay
 * clears them, but a relay that stays silent adds one every 20 minutes or so.
 */
const MAX_UNANSWERED_LEASES = 50;
const COORDINATOR_RETRY_PAUSE_MS = 2_000;
const LEASE_BUSY_RETRY_PAUSE_MS = 1_000;

/** Refusals that say "this lease cannot pay for the turn", which a new lease fixes. */
const REPLACE_LEASE_CODES = new Set([
  "lease_exhausted",
  "lease_busy",
  "lease_released",
  "lease_claimed",
  "lease_total_mismatch",
  "vault_lease_expired",
]);

const TIER_NAMES: Record<VaultLeaseTier, MppLeaseTier> = { 0: "opml_verified", 1: "unverified_relay" };

/** A vault operation failed. `code` is stable; Coordinator refusals keep the Coordinator's own code. */
export class VaultError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "VaultError";
  }
}

const COORDINATOR_UNREACHABLE = "vault_coordinator_unreachable";

/** No usable answer came back, as opposed to a Coordinator that answered "no". */
export function isCoordinatorUnreachable(err: unknown): boolean {
  return err instanceof VaultError && err.code === COORDINATOR_UNREACHABLE;
}

// ---------------------------------------------------------------------------
// JSON helpers
// ---------------------------------------------------------------------------

type JsonObject = Record<string, unknown>;

/** Stroops and IDs travel as JSON numbers, which lose precision past 2^53. */
function jsonInt(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label} ${value} does not fit in a JSON integer.`);
  }
  return Number(value);
}

function badReply(what: string): VaultError {
  return new VaultError("vault_invalid_reply", `Refusing an invalid vault reply: ${what}`);
}

function readInt(o: JsonObject, field: string): bigint {
  const value = o[field];
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  throw badReply(`${field} is ${JSON.stringify(value)}, expected a non-negative integer.`);
}

function readString(o: JsonObject, field: string): string {
  const value = o[field];
  if (typeof value !== "string") throw badReply(`${field} is missing.`);
  return value;
}

function readHex(o: JsonObject, field: string, bytes: number): string {
  const value = readString(o, field).toLowerCase();
  if (value.length !== bytes * 2 || !/^[0-9a-f]+$/.test(value)) {
    throw badReply(`${field} is not ${bytes} bytes of hex.`);
  }
  return value;
}

function asObject(value: unknown, what: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw badReply(`${what} is not a JSON object.`);
  }
  return value as JsonObject;
}

function expectEqual(actual: unknown, expected: unknown, what: string): void {
  if (actual !== expected) throw badReply(`${what} is ${String(actual)}, expected ${String(expected)}.`);
}

// ---------------------------------------------------------------------------
// Coordinator HTTP client
// ---------------------------------------------------------------------------

/** A saved or requested vault holds another token than the one this client pays in. */
export class ForeignTokenVaultError extends Error {
  constructor(
    readonly vaultId: bigint,
    readonly token: string,
    readonly configured: string,
    assetCode: string,
  ) {
    super(
      `Vault #${vaultId} holds token ${token}, not the payment token ${configured} (${assetCode}). Pass --token-contract ${token} to manage it.`,
    );
    this.name = "ForeignTokenVaultError";
  }
}

export interface VaultCoordinatorInfo {
  vaultContractId: string;
  networkIdHex: string;
  defaultLeaseStroops: bigint;
  maxLeaseStroops: bigint | null;
  /** Token the Coordinator leases from. Null on Coordinators older than the move to USDC. */
  tokenContractId: string | null;
}

export interface VaultLeaseGrant {
  vaultId: bigint;
  vaultContractId: string;
  provider: string;
  providerXdrHashHex: string;
  leaseId: bigint;
  tier: string;
  capStroops: bigint;
  expiryLedger: number;
  routerSignerPkHex: string;
  routerSigHex: string;
}

export interface VaultLeaseRelease {
  vaultId: bigint;
  provider: string;
  leaseId: bigint;
  finalAmountStroops: bigint;
  providerEd25519PkHex: string;
  releaseSigHex: string;
}

export interface VaultWithdrawTicket {
  withdrawNonce: bigint;
  maxWithdrawAmountStroops: bigint;
  expiryLedger: number;
  routerSignerPkHex: string;
  routerSigHex: string;
}

export interface VaultLockedLease {
  provider: string;
  providerUrl: string | null;
  leaseId: bigint;
  tier: string;
  /** What this lease still keeps out of the vault's withdrawable balance. */
  lockedStroops: bigint;
  unlockLedger: number;
}

export interface VaultCoordinatorState {
  status: string;
  availableBalance: bigint;
  activeLeasesTotal: bigint;
  withdrawableNow: bigint;
  activeLeases: VaultLockedLease[];
}

function parseLockedLeases(value: unknown): VaultLockedLease[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const o = asObject(item, "locked lease");
    return {
      provider: readString(o, "provider"),
      providerUrl: typeof o.provider_url === "string" ? o.provider_url : null,
      leaseId: readInt(o, "lease_id"),
      tier: readString(o, "tier"),
      lockedStroops: readInt(o, "locked_stroops"),
      unlockLedger: Number(readInt(o, "unlock_ledger")),
    };
  });
}

/** Client for the Lease Coordinator. It signs requests but trusts nothing in the replies. */
export class VaultCoordinatorClient {
  readonly baseUrl: string;

  constructor(
    url: string,
    private readonly clientKeypair: Keypair,
  ) {
    this.baseUrl = resolveProviderBaseUrl(url);
  }

  async getInfo(): Promise<VaultCoordinatorInfo> {
    const o = await this.request("GET", "/api/vault/info");
    return {
      vaultContractId: readString(o, "vault_contract_id"),
      networkIdHex: readHex(o, "network_id_hex", 32),
      defaultLeaseStroops: readInt(o, "default_lease_stroops"),
      maxLeaseStroops: o.max_lease_stroops === undefined ? null : readInt(o, "max_lease_stroops"),
      tokenContractId: typeof o.token_contract_id === "string" ? o.token_contract_id : null,
    };
  }

  async requestLease(params: {
    vaultId: bigint;
    provider: string;
    providerUrl: string;
    tier: VaultLeaseTier;
    capStroops: bigint;
  }): Promise<VaultLeaseGrant> {
    const o = await this.request("POST", "/api/vault/lease", {
      vault_id: jsonInt(params.vaultId, "vault_id"),
      provider: params.provider,
      tier: TIER_NAMES[params.tier],
      requested_cap_stroops: jsonInt(params.capStroops, "requested_cap_stroops"),
      provider_url: params.providerUrl,
    });
    return {
      vaultId: readInt(o, "vault_id"),
      vaultContractId: readString(o, "vault_contract_id"),
      provider: readString(o, "provider"),
      providerXdrHashHex: readHex(o, "provider_xdr_hash_hex", 32),
      leaseId: readInt(o, "lease_id"),
      tier: readString(o, "tier"),
      capStroops: readInt(o, "cap_stroops"),
      expiryLedger: Number(readInt(o, "expiry_ledger")),
      routerSignerPkHex: readHex(o, "router_signer_pk_hex", 32),
      routerSigHex: readHex(o, "router_sig_hex", 64),
    };
  }

  /** Hand in a provider's release. True if the unused part is available again right away. */
  async releaseLease(release: VaultLeaseRelease): Promise<boolean> {
    const o = await this.request("POST", "/api/vault/lease/release", {
      vault_id: jsonInt(release.vaultId, "vault_id"),
      provider: release.provider,
      lease_id: jsonInt(release.leaseId, "lease_id"),
      final_amount_stroops: jsonInt(release.finalAmountStroops, "final_amount_stroops"),
      provider_ed25519_pk_hex: release.providerEd25519PkHex,
      release_sig_hex: release.releaseSigHex,
    });
    return o.trusted_early_free === true;
  }

  async prepareWithdraw(vaultId: bigint, amountStroops?: bigint): Promise<{
    ticket: VaultWithdrawTicket;
    lockedLeases: VaultLockedLease[];
  }> {
    const o = await this.request("POST", "/api/vault/prepare-withdraw", {
      vault_id: jsonInt(vaultId, "vault_id"),
      ...(amountStroops !== undefined
        ? { requested_amount_stroops: jsonInt(amountStroops, "requested_amount_stroops") }
        : {}),
    });
    expectEqual(readInt(o, "vault_id"), vaultId, "withdraw ticket vault_id");
    return {
      ticket: {
        withdrawNonce: readInt(o, "withdraw_nonce"),
        maxWithdrawAmountStroops: readInt(o, "max_withdraw_amount"),
        expiryLedger: Number(readInt(o, "expiry_ledger")),
        routerSignerPkHex: readHex(o, "router_signer_pk_hex", 32),
        routerSigHex: readHex(o, "router_sig_hex", 64),
      },
      lockedLeases: parseLockedLeases(o.locked_leases),
    };
  }

  async getState(vaultId: bigint): Promise<VaultCoordinatorState> {
    const o = await this.request("GET", `/api/vault/${vaultId}/state`);
    return {
      status: readString(o, "status"),
      availableBalance: readInt(o, "available_balance"),
      activeLeasesTotal: readInt(o, "active_leases_total"),
      withdrawableNow: readInt(o, "withdrawable_now"),
      activeLeases: parseLockedLeases(o.active_leases),
    };
  }

  private request(method: "GET" | "POST", path: string, payload?: JsonObject): Promise<JsonObject> {
    return signedVaultRequest(this.baseUrl, this.clientKeypair, method, path, payload);
  }
}

/** Send one `STARCAST_VLT_AUTH1` request to the Coordinator or a gateway, signing the exact body. */
async function signedVaultRequest(
  baseUrl: string,
  keypair: Keypair,
  method: "GET" | "POST",
  path: string,
  payload?: JsonObject,
): Promise<JsonObject> {
  const body = payload === undefined ? "" : JSON.stringify(payload);
  const unreachable = (why: string) =>
    new VaultError(COORDINATOR_UNREACHABLE, `${method} ${baseUrl}${path} got no usable answer: ${why}`);
  let status: number;
  let text: string;
  try {
    const resp = await fetchProviderNoRedirect(`${baseUrl}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
        ...signVaultAuthHeaders(keypair, method, path, body),
      },
      ...(payload !== undefined ? { body } : {}),
      signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS),
    });
    status = resp.status;
    text = await resp.text();
  } catch (err) {
    throw unreachable(errorMessage(err));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (status >= 400) {
    const details =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as JsonObject) : {};
    // An overloaded Coordinator still answers with a code of its own. A bare 5xx is a proxy's.
    if (status >= 500 && typeof details.error_code !== "string") {
      throw unreachable(`HTTP ${status}: ${text.slice(0, 300)}`);
    }
    const code = typeof details.error_code === "string" ? details.error_code : "vault_request_refused";
    const detail = typeof details.detail === "string" ? details.detail : text.slice(0, 300);
    throw new VaultError(code, `${method} ${baseUrl}${path} was refused (${code}): ${detail}`, details);
  }
  return asObject(parsed, `${method} ${path} reply`);
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/** One gateway that is paid from the vault. `url` is its key: two gateways may share a provider. */
export interface VaultHost {
  readonly url: string;
  /** Its models, prices and final charge are read again when the host says they changed. */
  info: MppProviderInfo;
  readonly tier: VaultLeaseTier;
  pricePerTokenStroops: bigint;
  readonly maxNewTokens: number;
  /** Set once the host broke the payment rules. It is not paid again in this session. */
  blockedReason: string | null;
}

interface VaultVoucher {
  voucherSeq: bigint;
  cumulativeTokens: bigint;
  cumulativeAmountStroops: bigint;
  traceRootHex: string;
  responseHashHex: string;
  signatureHex: string;
}

export interface ActiveLeaseState extends OpenCharges {
  readonly providerUrl: string;
  readonly provider: string;
  readonly tier: VaultLeaseTier;
  readonly modelSlot: number;
  readonly leaseId: bigint;
  readonly capStroops: bigint;
  readonly expiryLedger: number;
  readonly unlockLedger: number;
  readonly routerSignerPkHex: string;
  readonly routerSigHex: string;
  /** Highest sequence ever signed on this lease. */
  voucherSeq: bigint;
  cumulativeTokens: bigint;
  spentStroops: bigint;
  /** Latest voucher that commits to a finished reply; the only kind a provider can claim with. */
  finalVoucher: VaultVoucher | null;
  freed: boolean;
  renewSuggested: boolean;
  /** What arrived of the reply in `openCharge`. Not saved: replies are not written to disk. */
  arrived?: StreamTurnValidator;
}

export interface VaultSessionOptions {
  /** Hosts in order of preference. Empty for commands that only move the vault's own funds. */
  providerUrls: string[];
  coordinatorUrl?: string;
  /** Use this vault. By default the wallet's newest open vault is reused. */
  vaultId?: bigint;
  /** Open a new vault even if the wallet already has one. */
  newVault?: boolean;
  budgetUsdc?: number;
  challengeWindowLedgers?: number;
  defaultModel?: string;
  maxPricePerTokenStroops?: bigint;
  maxTokensDefault?: number;
  cadence?: number;
  strictVouchers?: boolean;
  allowSensitive?: boolean;
  streamIdleTimeoutMs?: number;
  walletSecret?: string;
  networkOverrides?: Partial<StellarNetworkConfig>;
  logger?: (line: string) => void;
}

export interface VaultRoute {
  host: VaultHost;
  advertised: MppAdvertisedModel | undefined;
  /** Name to send to the gateway; undefined lets a single-model gateway use its own. */
  model: string | undefined;
  modelId: string;
  maxOutputTokens: number;
}

export type VaultTurn = Pick<
  RecordedTurn,
  "turnIndex" | "streamId" | "turnTokens" | "traceRoot" | "responseHash" | "tokPerSec" | "finishReason"
> & { amountStroops: bigint };

export interface VaultTurnResult extends Omit<SessionTurnResult, "turn"> {
  turn: VaultTurn;
  host: VaultHost;
  lease: Readonly<ActiveLeaseState>;
}

export interface VaultTopUpResult {
  extraStroops: bigint;
  availableStroops: bigint;
  txHash: string;
  /** This call only confirmed an earlier top-up whose result had been lost. */
  recovered: boolean;
}

export interface VaultExitResult {
  unlockLedger: number;
  /** Null if the exit had already been requested. */
  txHash: string | null;
}

export interface VaultWithdrawResult {
  withdrawnStroops: bigint;
  txHash: string | null;
  availableStroops: bigint;
  lockedLeases: VaultLockedLease[];
  /** Set when the Coordinator was unreachable and the caller had allowed the exit instead. */
  exit: VaultExitResult | null;
}

function serializeLease(lease: ActiveLeaseState, retired: boolean): PersistedVaultLease {
  const v = lease.finalVoucher;
  return {
    providerUrl: lease.providerUrl,
    provider: lease.provider,
    tier: lease.tier,
    modelSlot: lease.modelSlot,
    leaseId: String(lease.leaseId),
    capStroops: String(lease.capStroops),
    expiryLedger: lease.expiryLedger,
    unlockLedger: lease.unlockLedger,
    routerSignerPkHex: lease.routerSignerPkHex,
    routerSigHex: lease.routerSigHex,
    voucherSeq: String(lease.voucherSeq),
    cumulativeTokens: String(lease.cumulativeTokens),
    spentStroops: String(lease.spentStroops),
    finalVoucher: v && {
      ...v,
      voucherSeq: String(v.voucherSeq),
      cumulativeTokens: String(v.cumulativeTokens),
      cumulativeAmountStroops: String(v.cumulativeAmountStroops),
    },
    retired,
    freed: lease.freed,
    ...(lease.openCharge ? { openCharge: lease.openCharge } : {}),
    ...(lease.unanswered.length ? { unanswered: lease.unanswered } : {}),
  };
}

function deserializeLease(saved: PersistedVaultLease): ActiveLeaseState {
  const { retired: _retired, finalVoucher: v, ...rest } = saved;
  return {
    ...rest,
    leaseId: BigInt(saved.leaseId),
    capStroops: BigInt(saved.capStroops),
    voucherSeq: BigInt(saved.voucherSeq),
    cumulativeTokens: BigInt(saved.cumulativeTokens),
    spentStroops: BigInt(saved.spentStroops),
    finalVoucher: v && {
      ...v,
      voucherSeq: BigInt(v.voucherSeq),
      cumulativeTokens: BigInt(v.cumulativeTokens),
      cumulativeAmountStroops: BigInt(v.cumulativeAmountStroops),
    },
    renewSuggested: false,
    ...readOpenCharges(saved),
  };
}

/** Whose vault it is: the lock and every checkpoint of a wallet share this key. */
export function vaultOwnerKey(config: StellarNetworkConfig, clientAddress: string): string {
  return ["vault", config.networkPassphrase, config.vaultContractId, clientAddress].join("|");
}

/** Read the Coordinator's settings, and refuse one that serves another contract or network. */
export async function readCoordinatorInfo(
  coordinator: VaultCoordinatorClient,
  config: { vaultContractId: string; networkPassphrase: string },
): Promise<VaultCoordinatorInfo> {
  const info = await coordinator.getInfo();
  expectEqual(info.vaultContractId, config.vaultContractId, "Coordinator vault contract");
  expectEqual(info.networkIdHex, networkIdHexFromPassphrase(config.networkPassphrase), "Coordinator network");
  return info;
}

/** One funded vault that pays any number of hosts. */
export class MppVaultSession {
  readonly stellar: StellarVaultClient;
  readonly clientKeypair: Keypair;
  readonly hosts: readonly VaultHost[];
  readonly coordinator: VaultCoordinatorClient | null;
  readonly defaultMaxTokens: number;

  private readonly opts: VaultSessionOptions;
  private readonly log: (line: string) => void;
  private readonly sessionId = crypto.randomUUID();
  private readonly ownerKey: string;
  private readonly networkIdHex: string;
  private readonly savedWallet: SavedWallet | null;
  private routerConfig: VaultConfigRecord;
  private coordinatorInfo: VaultCoordinatorInfo | null = null;

  private vaultAccount: VaultAccountRecord | null = null;
  private pendingOpen: SubmittedTxInfo | null = null;
  private pendingTopUp: { extraStroops: bigint; tx: SubmittedTxInfo } | null = null;
  private usageStroops = 0n;
  private readonly activeLeases = new Map<string, ActiveLeaseState>();
  private retiredLeases: ActiveLeaseState[] = [];

  private turnCount = 0;
  private closed = false;
  private opening: Promise<bigint> | null = null;
  private ledgerSample: { sequence: number; atMs: number } | null = null;
  /** Tail of the work queued for each host. Turns on one lease must not overlap. */
  private readonly lanes = new Map<string, Promise<void>>();
  private readonly cancelTurns = new Set<() => void>();
  private readonly background = new Set<Promise<void>>();
  /** Hosts whose final charge was left out, so each is logged once. */
  private readonly chargeWarnings = new Set<string>();
  /** Per host, a signed voucher for a final charge that the host may not have received. */
  private readonly unconfirmedCharges = new Map<string, MppVoucherPostPayload>();

  private constructor(params: {
    opts: VaultSessionOptions;
    stellar: StellarVaultClient;
    routerConfig: VaultConfigRecord;
    hosts: VaultHost[];
    wallet: { keypair: Keypair; saved: SavedWallet | null };
    log: (line: string) => void;
  }) {
    this.opts = params.opts;
    this.stellar = params.stellar;
    this.routerConfig = params.routerConfig;
    this.hosts = params.hosts;
    this.clientKeypair = params.wallet.keypair;
    this.savedWallet = params.wallet.saved;
    this.log = params.log;
    this.coordinator = params.opts.coordinatorUrl
      ? new VaultCoordinatorClient(params.opts.coordinatorUrl, params.wallet.keypair)
      : null;
    this.defaultMaxTokens = params.opts.maxTokensDefault ?? TESTNET_DEFAULTS.defaultMaxTokens;
    this.networkIdHex = networkIdHexFromPassphrase(params.stellar.config.networkPassphrase);
    this.ownerKey = vaultOwnerKey(params.stellar.config, params.wallet.keypair.publicKey());
  }

  /** Check every host, lock the wallet's vault, and reattach to it. Sends no transaction. */
  static async init(opts: VaultSessionOptions): Promise<MppVaultSession> {
    const log = opts.logger ?? (() => {});
    const stellar = new StellarVaultClient(opts.networkOverrides ?? {});
    if (opts.providerUrls.length > 0 && !opts.coordinatorUrl) {
      throw new Error("Paying hosts from a vault needs a Lease Coordinator. Pass --coordinator <url> (or set VAULT_COORDINATOR_URL).");
    }

    const urls = [...new Set(opts.providerUrls.map(resolveProviderBaseUrl))];
    const hosts = await Promise.all(urls.map((url) => connectHost(url, stellar, opts, log)));
    const routerConfig = await stellar.getConfig();
    if (hosts.some((h) => h.tier === 0) && routerConfig.opmlJudge !== stellar.config.opmlJudgeV2Id) {
      throw new Error(
        `Vault contract ${stellar.config.vaultContractId} settles Tier A claims through judge ${routerConfig.opmlJudge}, but this client is set up for ${stellar.config.opmlJudgeV2Id}. Pass --judge-contract ${routerConfig.opmlJudge} if you trust that contract.`,
      );
    }

    let releaseWallet: (() => void) | null = null;
    let session: MppVaultSession | null = null;
    try {
      const wallet = await openClientWallet(opts.walletSecret, stellar, log, (release) => {
        releaseWallet = release;
      });
      session = new MppVaultSession({ opts, stellar, routerConfig, hosts, wallet, log });
      await claimLiveChannel(session.ownerKey, session.sessionId, 0n, null, "This wallet's vault");
      await session.attach();
      if (opts.defaultModel) session.resolveModel(opts.defaultModel);
      return session;
    } catch (err) {
      if (session) releaseLiveChannel(session.ownerKey, session.sessionId);
      (releaseWallet as (() => void) | null)?.();
      throw err;
    }
  }

  get vaultId(): bigint | null {
    return this.vaultAccount?.vaultId ?? null;
  }

  // -------------------------------------------------------------------------
  // Saved state
  // -------------------------------------------------------------------------

  private async attach(): Promise<void> {
    const saved = listVaultCheckpoints(this.ownerKey);
    this.pendingOpen = saved.find((cp) => cp.vaultId === null)?.pendingOpen ?? null;

    if (this.opts.vaultId !== undefined) {
      const account = await this.readOwnVault(this.opts.vaultId);
      this.restore(account, saved.find((cp) => cp.vaultId === String(account.vaultId)));
      return;
    }
    if (this.pendingOpen) {
      const found = await this.stellar.lookupOpenVaultTx(this.pendingOpen.txHash);
      if (found.status === "SUCCESS") {
        await this.adoptOpened(found.value);
        this.log(`[vault] Recovered vault #${found.value} from an earlier unconfirmed transaction.`);
        return;
      }
    }
    if (this.opts.newVault) return;
    for (const checkpoint of saved) {
      if (checkpoint.vaultId === null) continue;
      let account: VaultAccountRecord;
      try {
        account = await this.readOwnVault(BigInt(checkpoint.vaultId));
      } catch (err) {
        // A vault funded before the move to USDC must not block opening a new one.
        if (!(err instanceof ForeignTokenVaultError)) throw err;
        this.log(`[vault] Skipping vault #${checkpoint.vaultId}: ${err.message}`);
        continue;
      }
      if (account.status === "Active") {
        this.restore(account, checkpoint);
        this.log(
          `[vault] Reusing vault #${account.vaultId} with ${formatUsdcUnits(account.availableBalance)} USDC.`,
        );
        return;
      }
      if (account.status === "Closed") {
        deleteVaultCheckpoint(this.ownerKey, checkpoint.vaultId);
      } else {
        this.log(
          `[vault] Vault #${account.vaultId} is exiting. Collect its balance with \`starcast v1-vault exit --vault-id ${account.vaultId} --finalize\` after ledger ${account.exitUnlockLedger}.`,
        );
      }
    }
  }

  private restore(account: VaultAccountRecord, saved: PersistedVaultCheckpoint | undefined): void {
    this.vaultAccount = account;
    if (!saved) return;
    this.usageStroops = BigInt(saved.usageStroops);
    this.pendingTopUp = saved.pendingTopUp && {
      extraStroops: BigInt(saved.pendingTopUp.extraStroops),
      tx: saved.pendingTopUp.tx,
    };
    for (const record of saved.leases) {
      const lease = deserializeLease(record);
      const host = this.hosts.find((h) => h.url === lease.providerUrl);
      const sameTerms =
        !host ||
        (host.info.provider_address === lease.provider &&
          host.tier === lease.tier &&
          host.info.model_slot === lease.modelSlot);
      if (!record.retired && sameTerms) this.activeLeases.set(lease.providerUrl, lease);
      else this.retiredLeases.push(lease);
    }
  }

  /** Read a vault and make sure this wallet's key is the one that funds and signs for it. */
  private async readOwnVault(vaultId: bigint): Promise<VaultAccountRecord> {
    const account = await this.stellar.getVault(vaultId);
    if (
      account.vaultId !== vaultId ||
      account.client !== this.clientKeypair.publicKey() ||
      account.clientEd25519PkHex !== keypairRawPublicKeyHex(this.clientKeypair)
    ) {
      throw new Error(
        `Vault #${vaultId} belongs to ${account.client}, not to this wallet (${this.clientKeypair.publicKey()}).`,
      );
    }
    if (account.token !== this.stellar.config.tokenContractId) {
      throw new ForeignTokenVaultError(
        vaultId,
        account.token,
        this.stellar.config.tokenContractId,
        this.stellar.config.assetCode,
      );
    }
    return account;
  }

  private persist(): void {
    const ledger = this.ledgerSample?.sequence ?? 0;
    // A relay takes an owed voucher at any time, so a lease that may owe one stays.
    const unclear = this.retiredLeases.filter((l) => l.unanswered.length).slice(-MAX_UNANSWERED_LEASES);
    this.retiredLeases = this.retiredLeases.filter(
      (l) => ledger < l.unlockLedger || l.openCharge || unclear.includes(l),
    );
    saveVaultCheckpoint({
      version: 1,
      ownerKey: this.ownerKey,
      vaultId: String(this.requireVault().vaultId),
      pendingOpen: null,
      pendingTopUp: this.pendingTopUp && {
        extraStroops: String(this.pendingTopUp.extraStroops),
        tx: this.pendingTopUp.tx,
      },
      usageStroops: String(this.usageStroops),
      leases: [
        ...[...this.activeLeases.values()].map((l) => serializeLease(l, false)),
        ...this.retiredLeases.map((l) => serializeLease(l, true)),
      ],
      updatedAtMs: Date.now(),
    });
  }

  private persistBestEffort(): void {
    try {
      this.persist();
    } catch (err) {
      this.log(`[vault] Warning: ${errorMessage(err)}`);
    }
  }

  private requireVault(): VaultAccountRecord {
    if (!this.vaultAccount) throw new VaultError("vault_not_open", "No vault is open yet.");
    return this.vaultAccount;
  }

  private assertUsable(): void {
    if (this.closed) throw new VaultError("vault_session_closed", "This vault session is closed.");
    if (isChannelLeaseLost(this.ownerKey, this.sessionId) || this.savedWallet?.isLost()) {
      throw new VaultError(
        "vault_lock_lost",
        "The lock on this wallet's vault was lost, so another process may be spending from it. Restart Starcast.",
      );
    }
  }

  private assertActive(): VaultAccountRecord {
    const account = this.requireVault();
    if (account.status !== "Active") {
      throw new VaultError(
        "vault_not_active",
        account.status === "Exiting"
          ? `Vault #${account.vaultId} is exiting and can no longer be used. Its balance can be collected after ledger ${account.exitUnlockLedger}.`
          : `Vault #${account.vaultId} is closed.`,
      );
    }
    return account;
  }

  // -------------------------------------------------------------------------
  // Queueing
  // -------------------------------------------------------------------------

  /** Run `task` once everything queued before it on these hosts is done. */
  private onLanes<T>(urls: string[], task: () => Promise<T>): Promise<T> {
    const run = Promise.all(urls.map((url) => this.lanes.get(url))).then(() => {
      this.assertUsable();
      return task();
    });
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    for (const url of urls) this.lanes.set(url, settled);
    return run;
  }

  /** Run `task` with no reply in progress on any host. */
  private exclusively<T>(task: () => Promise<T>): Promise<T> {
    return this.onLanes(["", ...this.hosts.map((h) => h.url)], task);
  }

  private inBackground(work: Promise<unknown>, label: string): void {
    const tracked: Promise<void> = work
      .then(
        () => undefined,
        (err: unknown) => this.log(`[vault] ${label}: ${errorMessage(err)}`),
      )
      .finally(() => this.background.delete(tracked));
    this.background.add(tracked);
  }

  /** A ledger number that is at or slightly ahead of the network's. */
  private async currentLedger(): Promise<number> {
    const sample = this.ledgerSample;
    const age = sample ? Date.now() - sample.atMs : Infinity;
    if (!sample || age > LEDGER_SAMPLE_MAX_AGE_MS) {
      const sequence = await this.stellar.getLatestLedgerSequence();
      this.ledgerSample = { sequence, atMs: Date.now() };
      return sequence;
    }
    return sample.sequence + Math.ceil(age / FASTEST_LEDGER_MS);
  }

  // -------------------------------------------------------------------------
  // Opening and topping up
  // -------------------------------------------------------------------------

  /** Open the vault if this session has none. Concurrent callers share one transaction. */
  async ensureOpen(): Promise<bigint> {
    if (this.vaultAccount) return this.assertActive().vaultId;
    this.assertUsable();
    this.opening ??= this.open().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  private async open(): Promise<bigint> {
    if (this.pendingOpen) {
      const vaultId = await this.resolvePending(this.pendingOpen, "open_vault", (hash) =>
        this.stellar.lookupOpenVaultTx(hash),
      );
      if (vaultId !== null) {
        this.log(`[vault] Recovered vault #${vaultId} from an earlier unconfirmed transaction.`);
        return this.adoptOpened(vaultId);
      }
      this.savePendingOpen(null);
    }

    const depositStroops = usdcToUnits(this.opts.budgetUsdc ?? TESTNET_DEFAULTS.defaultBudgetUsdc);
    if (depositStroops <= 0n) throw new Error("Budget must be greater than 0 USDC.");
    await this.checkBeforeDeposit(depositStroops, "Opening the vault");
    try {
      const opened = await this.stellar.openVault({
        clientSigner: this.clientKeypair,
        depositStroops,
        challengeWindowLedgers:
          this.opts.challengeWindowLedgers ?? TESTNET_DEFAULTS.defaultChallengeWindowLedgers,
        onSubmitted: (_hash, meta, replaces) => {
          this.assertMayResend(replaces);
          this.savePendingOpen(meta ?? null);
        },
        onResend: (message) => this.log(`[vault] ${message}`),
      });
      this.log(
        `[vault] Opened vault #${opened.value} with ${formatUsdcUnits(depositStroops)} USDC (tx ${opened.txHash}).`,
      );
      return await this.adoptOpened(opened.value);
    } catch (err) {
      if (didNotLand(err)) this.savePendingOpen(null);
      throw err;
    }
  }

  /**
   * Before locking more in the vault: the Coordinator (when one is set) must lease from the token
   * this client pays in, and the wallet must hold `units`. A wallet this CLI saved buys what is
   * missing with test XLM; a `--wallet` is only checked.
   */
  private async checkBeforeDeposit(units: bigint, purpose: string): Promise<void> {
    if (this.coordinator) {
      const info = await this.getCoordinatorInfo();
      assertHostPaymentToken(
        `Coordinator ${this.coordinator.baseUrl}`,
        [info.tokenContractId],
        this.stellar.config.tokenContractId,
        this.stellar.config.assetCode,
      );
    }
    await this.stellar.ensureSpendable(this.clientKeypair, units, {
      autoFund: this.savedWallet !== null,
      purpose,
      log: this.log,
    });
  }

  private async adoptOpened(vaultId: bigint): Promise<bigint> {
    this.vaultAccount = await this.readOwnVault(vaultId);
    this.persist();
    this.savePendingOpen(null);
    return vaultId;
  }

  private savePendingOpen(tx: SubmittedTxInfo | null): void {
    if (tx) {
      saveVaultCheckpoint({
        version: 1,
        ownerKey: this.ownerKey,
        vaultId: null,
        pendingOpen: tx,
        pendingTopUp: null,
        usageStroops: "0",
        leases: [],
        updatedAtMs: Date.now(),
      });
    } else {
      deleteVaultCheckpoint(this.ownerKey, null);
    }
    this.pendingOpen = tx;
  }

  /** The result of an earlier transaction, or null if it can no longer take effect. */
  private async resolvePending<T>(
    tx: SubmittedTxInfo,
    label: string,
    lookup: (txHash: string) => ReturnType<typeof this.stellar.lookupTransaction<T>>,
  ): Promise<T | null> {
    const found = await lookup(tx.txHash);
    if (found.status === "SUCCESS") return found.value;
    if (found.status === "FAILED" || (await this.stellar.isExpiredWithoutInclusion(found, tx))) {
      return null;
    }
    throw new VaultError(
      "vault_tx_pending",
      `An earlier ${label} transaction (${tx.txHash}) is not confirmed yet, so nothing more was sent. Try again in a minute.`,
      { tx_hash: tx.txHash },
    );
  }

  async topUp(extraUsdc: number | string): Promise<VaultTopUpResult> {
    const extraStroops = usdcToUnits(extraUsdc);
    if (extraStroops <= 0n) throw new Error("Top-up must be greater than 0 USDC.");
    return this.exclusively(async () => {
      const { vaultId } = this.assertActive();
      const pending = this.pendingTopUp;
      if (pending) {
        // A retry after a lost reply must not pay twice.
        const account = await this.resolvePending(pending.tx, "top_up_vault", (hash) =>
          this.stellar.lookupTransaction(hash, () => true),
        );
        this.savePendingTopUp(null);
        if (account !== null && pending.extraStroops === extraStroops) {
          this.vaultAccount = await this.readOwnVault(vaultId);
          return {
            extraStroops,
            availableStroops: this.vaultAccount.availableBalance,
            txHash: pending.tx.txHash,
            recovered: true,
          };
        }
      }
      await this.checkBeforeDeposit(extraStroops, "The vault top-up");
      try {
        const { txHash, value } = await this.stellar.topUpVault({
          clientSigner: this.clientKeypair,
          vaultId,
          extraDepositStroops: extraStroops,
          onSubmitted: (_hash, meta, replaces) => {
            this.assertMayResend(replaces);
            if (meta) this.savePendingTopUp({ extraStroops, tx: meta });
          },
          onResend: (message) => this.log(`[vault] ${message}`),
        });
        this.vaultAccount = value;
        this.savePendingTopUp(null);
        return { extraStroops, availableStroops: value.availableBalance, txHash, recovered: false };
      } catch (err) {
        if (didNotLand(err)) this.savePendingTopUp(null);
        throw err;
      }
    });
  }

  /** Called before each broadcast. `replaces` names the transaction that the ledger just refused. */
  private assertMayResend(replaces?: string): void {
    if (replaces && this.closed) {
      throw new VaultError("vault_session_closed", "Starcast is shutting down. Nothing was deposited.");
    }
  }

  private savePendingTopUp(pending: { extraStroops: bigint; tx: SubmittedTxInfo } | null): void {
    this.pendingTopUp = pending;
    this.persist();
  }

  // -------------------------------------------------------------------------
  // Leases
  // -------------------------------------------------------------------------

  private domain(): VaultDomain {
    return {
      networkId: this.networkIdHex,
      vaultContractId: this.stellar.config.vaultContractId,
      vaultId: this.requireVault().vaultId,
    };
  }

  private requireCoordinator(): VaultCoordinatorClient {
    if (!this.coordinator) {
      throw new VaultError(
        // Not "unreachable": a forgotten flag must never start an exit.
        "vault_coordinator_not_configured",
        "No Lease Coordinator is configured. Pass --coordinator <url> (or set VAULT_COORDINATOR_URL).",
      );
    }
    return this.coordinator;
  }

  private async getCoordinatorInfo(): Promise<VaultCoordinatorInfo> {
    if (!this.coordinatorInfo) {
      this.coordinatorInfo = await readCoordinatorInfo(this.requireCoordinator(), this.stellar.config);
    }
    return this.coordinatorInfo;
  }

  /**
   * The lease to pay this turn from. It renews without the user noticing when little is left, the
   * host suggests it, or it is about to expire. If renewing fails, a lease that can still pay is
   * used up first.
   */
  private async leaseFor(host: VaultHost, reserve: InputReserve, maxTokens: number): Promise<ActiveLeaseState> {
    const now = await this.currentLedger();
    const turnCost = replyBudget(reserve, maxTokens);
    // The least a lease must hold: the input set aside and one token.
    const leastCost = replyBudget(reserve, 1);
    const current = this.activeLeases.get(host.url);
    if (!current) return this.requestLease(host, await this.leaseCap(turnCost, leastCost), leastCost, now);

    const remaining = current.capStroops - current.spentStroops;
    const canPay = remaining >= leastCost && current.expiryLedger - now > LEASE_EXPIRY_MARGIN_LEDGERS;
    const runningLow = current.renewSuggested || remaining * 5n < current.capStroops;
    if (canPay && !runningLow && remaining >= turnCost) return current;
    try {
      // A smaller lease than what is left here would be a step back.
      const minimumCap = canPay ? remaining + 1n : leastCost;
      const capStroops = await this.leaseCap(turnCost, minimumCap);
      if (canPay && capStroops < minimumCap) return current;
      // Where even the largest lease cannot hold this reply at full length, swapping gains little.
      if (canPay && !runningLow && remaining * 2n >= capStroops) return current;
      const fresh = await this.requestLease(host, capStroops, minimumCap, now);
      this.log(
        `[vault] Renewed the lease on ${host.url}: #${current.leaseId} -> #${fresh.leaseId} (${formatUsdcUnits(fresh.capStroops)} USDC).`,
      );
      return fresh;
    } catch (err) {
      if (!canPay) throw err;
      this.log(`[vault] Lease #${current.leaseId} was not renewed and is used up first: ${errorMessage(err)}`);
      return current;
    }
  }

  /**
   * Room for two full-length replies, so that a lease is at least half used before it is renewed.
   * Below `minimumCap` only if the Coordinator grants no lease that large.
   */
  private async leaseCap(turnCost: bigint, minimumCap: bigint): Promise<bigint> {
    const { defaultLeaseStroops, maxLeaseStroops } = await this.getCoordinatorInfo();
    let wanted = turnCost * 2n;
    if (wanted < defaultLeaseStroops) wanted = defaultLeaseStroops;
    if (wanted < minimumCap) wanted = minimumCap;
    return maxLeaseStroops !== null && wanted > maxLeaseStroops ? maxLeaseStroops : wanted;
  }

  private async requestLease(
    host: VaultHost,
    wantedCap: bigint,
    minimumCap: bigint,
    now: number,
  ): Promise<ActiveLeaseState> {
    this.assertHostIsNotWasteful(host, now);
    if (wantedCap < minimumCap) {
      throw new VaultError(
        "vault_lease_too_small",
        `The Coordinator grants at most ${formatUsdcUnits(wantedCap)} USDC per lease, but ${host.url} needs ${formatUsdcUnits(minimumCap)} USDC.`,
      );
    }
    const { grant, capStroops } = await this.askForLease(host, wantedCap, minimumCap);
    await this.verifyGrant(grant, host, minimumCap, capStroops, now);
    const lease: ActiveLeaseState = {
      providerUrl: host.url,
      provider: grant.provider,
      tier: host.tier,
      modelSlot: host.info.model_slot,
      leaseId: grant.leaseId,
      capStroops: grant.capStroops,
      expiryLedger: grant.expiryLedger,
      unlockLedger: grant.expiryLedger + this.routerConfig.claimGraceLedgers + 1,
      routerSignerPkHex: grant.routerSignerPkHex,
      routerSigHex: grant.routerSigHex,
      voucherSeq: 0n,
      cumulativeTokens: 0n,
      spentStroops: 0n,
      finalVoucher: null,
      freed: false,
      renewSuggested: false,
      openCharge: null,
      unanswered: [],
    };
    const previous = this.activeLeases.get(host.url);
    this.activeLeases.set(host.url, lease);
    if (previous) this.retiredLeases.push(previous);
    this.persist();
    if (previous) this.releaseInBackground(previous);
    return lease;
  }

  /** Get a lease of the wanted size, or of whatever the vault has left if that is still enough. */
  private async askForLease(
    host: VaultHost,
    wantedCap: bigint,
    minimumCap: bigint,
  ): Promise<{ grant: VaultLeaseGrant; capStroops: bigint }> {
    const { vaultId } = this.assertActive();
    const ask = async (capStroops: bigint) => ({
      capStroops,
      grant: await this.requireCoordinator().requestLease({
        vaultId,
        provider: host.info.provider_address,
        providerUrl: host.url,
        tier: host.tier,
        capStroops,
      }),
    });
    const isShort = (err: unknown): err is VaultError =>
      err instanceof VaultError && err.code === "insufficient_vault_balance";

    try {
      return await ask(wantedCap);
    } catch (err) {
      if (!isShort(err)) throw err;
    }
    // A lease that is being given back right now may cover it.
    await Promise.all(this.background);
    try {
      return await ask(wantedCap);
    } catch (err) {
      if (!isShort(err)) throw err;
      const { available_headroom_stroops: headroom } = err.details;
      const available = headroom === undefined ? 0n : readInt(err.details, "available_headroom_stroops");
      if (available >= minimumCap && available < wantedCap) return ask(available);
      throw new VaultError(
        "vault_budget_exhausted",
        `Vault #${vaultId} has ${formatUsdcUnits(available)} USDC free, too little for a new lease on ${host.url}. Top it up, or wait for leases on other hosts to run out.`,
        { available_stroops: Number(available) },
      );
    }
  }

  private assertHostIsNotWasteful(host: VaultHost, now: number): void {
    const wasted = this.retiredLeases.filter(
      (l) =>
        l.providerUrl === host.url &&
        !l.freed &&
        now < l.unlockLedger &&
        l.spentStroops * 2n < l.capStroops,
    );
    if (wasted.length >= MAX_WASTED_LEASES_PER_HOST) {
      const nextUnlock = Math.min(...wasted.map((l) => l.unlockLedger));
      throw new VaultError(
        "vault_host_blocked",
        `${host.url} already left ${wasted.length} leases mostly unused, and they stay locked until ledger ${nextUnlock}. Use another host until then.`,
      );
    }
  }

  private async verifyGrant(
    grant: VaultLeaseGrant,
    host: VaultHost,
    minimumCap: bigint,
    requestedCap: bigint,
    now: number,
  ): Promise<void> {
    const provider = host.info.provider_address;
    expectEqual(grant.vaultId, this.requireVault().vaultId, "lease vault_id");
    expectEqual(grant.vaultContractId, this.stellar.config.vaultContractId, "lease vault contract");
    expectEqual(grant.provider, provider, "lease provider");
    expectEqual(grant.providerXdrHashHex, bytesToHex(providerXdrHash(provider)), "lease provider hash");
    expectEqual(grant.tier, TIER_NAMES[host.tier], "lease tier");
    if (grant.capStroops < minimumCap || grant.capStroops > requestedCap) {
      throw badReply(
        `lease cap is ${grant.capStroops} stroops, but ${requestedCap} were requested and ${minimumCap} are needed.`,
      );
    }
    if (
      grant.expiryLedger <= now ||
      grant.expiryLedger > now + this.routerConfig.maxLeaseTtlLedgers + LEDGER_SKEW
    ) {
      throw badReply(`lease expires at ledger ${grant.expiryLedger}, and it is now ledger ${now}.`);
    }
    // Vouchers count from zero on a new lease, so a reused ID would restart a sequence.
    const known = [...this.activeLeases.values(), ...this.retiredLeases];
    if (known.some((l) => l.provider === provider && l.leaseId === grant.leaseId)) {
      throw badReply(`lease #${grant.leaseId} was already issued for ${provider}.`);
    }
    await this.verifyRouterTicket(
      buildVaultLeasePreimage({
        ...this.domain(),
        provider,
        leaseId: grant.leaseId,
        tier: host.tier,
        capStroops: grant.capStroops,
        expiryLedger: grant.expiryLedger,
      }),
      grant,
      now,
    );
  }

  /** Accept only a signature by the key that the vault contract itself accepts right now. */
  private async verifyRouterTicket(
    preimage: Uint8Array,
    ticket: { routerSignerPkHex: string; routerSigHex: string },
    now: number,
  ): Promise<void> {
    const isRouterKey = () => {
      const { leaseSignerPkHex, prevLeaseSignerPkHex, prevSignerValidUntil } = this.routerConfig;
      return (
        ticket.routerSignerPkHex === leaseSignerPkHex ||
        (ticket.routerSignerPkHex === prevLeaseSignerPkHex &&
          prevLeaseSignerPkHex !== ZERO_HASH_32_HEX &&
          now <= prevSignerValidUntil)
      );
    };
    if (!isRouterKey()) {
      // The key may have been rotated since the last look.
      this.routerConfig = await this.stellar.getConfig();
      if (!isRouterKey()) {
        throw badReply(`ticket is signed by ${ticket.routerSignerPkHex}, which the vault contract does not accept.`);
      }
    }
    if (!verifyVaultPreimage(ticket.routerSignerPkHex, preimage, ticket.routerSigHex)) {
      throw badReply("ticket signature does not verify.");
    }
  }

  private retireLease(lease: ActiveLeaseState): void {
    if (this.activeLeases.get(lease.providerUrl) !== lease) return;
    this.activeLeases.delete(lease.providerUrl);
    this.retiredLeases.push(lease);
    this.persistBestEffort();
    this.releaseInBackground(lease);
  }

  private releaseInBackground(lease: ActiveLeaseState): void {
    this.inBackground(
      this.releaseLease(lease),
      `Lease #${lease.leaseId} on ${lease.providerUrl} stays locked until ledger ${lease.unlockLedger}`,
    );
  }

  /** Have the host sign off on what was spent, and give the rest back to the vault. */
  private async releaseLease(lease: ActiveLeaseState): Promise<void> {
    if (lease.freed) return;
    const deadline = AbortSignal.timeout(RELAY_BILL_TIMEOUT_MS);
    let o: JsonObject | null = null;
    while (!o) {
      try {
        o = await signedVaultRequest(
          lease.providerUrl,
          this.clientKeypair,
          "POST",
          "/api/mpp/lease/release",
          {
            vault_id: jsonInt(this.requireVault().vaultId, "vault_id"),
            lease_id: jsonInt(lease.leaseId, "lease_id"),
            client_ed25519_pk_hex: keypairRawPublicKeyHex(this.clientKeypair),
            vault_lease: this.ticketOf(lease),
          },
        );
      } catch (err) {
        // A relay refuses while it is still billing a reply that was stopped or dropped.
        if (!(err instanceof VaultError) || err.code !== "lease_busy" || deadline.aborted) throw err;
        await new Promise((resolve) => setTimeout(resolve, LEASE_BUSY_RETRY_PAUSE_MS));
      }
    }
    const release: VaultLeaseRelease = {
      vaultId: readInt(o, "vault_id"),
      provider: readString(o, "provider"),
      leaseId: readInt(o, "lease_id"),
      finalAmountStroops: readInt(o, "final_amount_stroops"),
      providerEd25519PkHex: readHex(o, "provider_ed25519_pk_hex", 32),
      releaseSigHex: readHex(o, "release_sig_hex", 64),
    };
    expectEqual(release.vaultId, this.requireVault().vaultId, "release vault_id");
    expectEqual(release.provider, lease.provider, "release provider");
    expectEqual(release.leaseId, lease.leaseId, "release lease_id");
    if (release.finalAmountStroops > lease.capStroops) {
      throw badReply(`release claims ${release.finalAmountStroops} stroops of a ${lease.capStroops} cap.`);
    }
    // Whether this key may sign for the provider is for the Coordinator to say: it pins the keys.
    const preimage = buildVaultReleasePreimage({ ...this.domain(), ...release });
    if (!verifyVaultPreimage(release.providerEd25519PkHex, preimage, release.releaseSigHex)) {
      throw badReply("release signature does not verify.");
    }
    lease.freed = await this.requireCoordinator().releaseLease(release);
    this.persistBestEffort();
  }

  private ticketOf(lease: ActiveLeaseState): MppVaultLeaseTicket {
    return {
      vault_id: jsonInt(this.requireVault().vaultId, "vault_id"),
      vault_contract_id: this.stellar.config.vaultContractId,
      provider: lease.provider,
      lease_id: jsonInt(lease.leaseId, "lease_id"),
      tier: TIER_NAMES[lease.tier],
      cap_stroops: jsonInt(lease.capStroops, "cap_stroops"),
      expiry_ledger: lease.expiryLedger,
      router_signer_pk_hex: lease.routerSignerPkHex,
      router_sig_hex: lease.routerSigHex,
    };
  }

  // -------------------------------------------------------------------------
  // Turns
  // -------------------------------------------------------------------------

  /** Find the host that serves a model. The first host in the list wins, and serves the default. */
  resolveModel(requested?: string): VaultRoute {
    const trimmed = requested?.trim();
    const name = trimmed && trimmed.toLowerCase() !== "starcast" ? trimmed : this.opts.defaultModel?.trim();
    const route = (host: VaultHost, advertised?: MppAdvertisedModel): VaultRoute => ({
      host,
      advertised,
      model: advertised?.id,
      modelId: advertised?.id ?? host.info.model_id,
      maxOutputTokens: modelMaxOutputTokens(advertised, host.maxNewTokens),
    });
    for (const host of this.hosts) {
      const advertised = findAdvertisedModel(host.info, name ?? host.info.model_id);
      if (advertised || !name || host.info.model_id === name) return route(host, advertised);
    }
    // Clients that hard-code some other name still work with one single-model host.
    if (this.hosts.length === 1 && !this.hosts[0].info.models?.length) return route(this.hosts[0]);
    throw new MppStreamRejectedError(400, `No host in this vault session serves model "${name}".`, {
      errorCode: "unknown_model",
    });
  }

  async runTurn(req: SessionTurnRequest, callbacks: SessionTurnCallbacks = {}): Promise<VaultTurnResult> {
    this.assertUsable();
    const route = this.resolveModel(req.model);
    return this.onLanes([route.host.url], () => this.executeTurn(route, req, callbacks));
  }

  /** End running replies early. What they cost up to then, final charge included, is still paid. */
  cancelActiveTurns(): void {
    for (const cancel of this.cancelTurns) cancel();
  }

  private async executeTurn(
    route: VaultRoute,
    req: SessionTurnRequest,
    callbacks: SessionTurnCallbacks,
  ): Promise<VaultTurnResult> {
    const { host, advertised, maxOutputTokens } = route;
    // The caller may have left while this turn waited in the queue: spend nothing for it.
    if (req.signal?.aborted) throw new Error("Request aborted before streaming started.");
    if (host.blockedReason) {
      throw new VaultError(
        "vault_host_blocked",
        `${host.url} is not paid again in this session: ${host.blockedReason}`,
      );
    }
    if (!req.messages?.length) throw new Error("At least one message is required to start a turn.");
    if (req.simulateFraud) {
      throw new MppStreamRejectedError(400, "simulate_fraud needs a payment channel. Run the proxy without --vault.", {
        errorCode: "invalid_request",
      });
    }
    const maxTokens = req.maxTokens ?? Math.min(this.defaultMaxTokens, maxOutputTokens);
    if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > maxOutputTokens) {
      throw new Error(`Invalid maxTokens (${maxTokens}): must be an integer between 1 and ${maxOutputTokens}.`);
    }
    if (!(req.allowSensitive ?? this.opts.allowSensitive)) {
      assertPromptIsPrivate(req, host.info.privacy_tier, this.log);
    }
    if (req.tools?.length && req.toolChoice !== "none") {
      // A gateway without tool support ignores `tools` and bills for a plain answer.
      if (!(advertisedToolSupport(advertised) ?? host.info.supports_tools === true)) {
        throw toolsUnsupportedError(advertised?.id);
      }
    }
    let terms = this.turnTerms(host, advertised, route.modelId);
    const sentBytes = sentInputBytes(req);

    await this.ensureOpen();
    await this.repostCharge(host);
    let replaced = false;
    let repriced = false;
    const paidOwed = new Set<string>();
    for (;;) {
      const reserve = inputReserve(terms.price, terms.usageRates, sentBytes);
      const lease = await this.leaseFor(host, reserve, maxTokens);
      // An earlier reply may have been billed and paid first, which takes a while: start none for a
      // caller who has left by now, or while closing.
      if (req.signal?.aborted) throw new Error("Request aborted before streaming started.");
      this.assertUsable();
      const { unanswered } = lease;
      try {
        return await this.streamOnLease(route, lease, { ...terms, reserve, sentBytes }, maxTokens, req, callbacks);
      } catch (err) {
        if (!(err instanceof MppStreamRejectedError)) throw err;
        const code = err.errorCode ?? "";
        // So that the next request can agree to it.
        if (code === "app_update_required") await this.refreshTerms(host).catch(() => undefined);
        // Refused before this request touched the lease, so the lease is kept.
        if (code === "final_charge_unpaid") {
          const streamId = err.unpaidStreamId ?? this.lastOpenCharge(host);
          if (!streamId || paidOwed.has(streamId)) throw err;
          paidOwed.add(streamId);
          if (await this.payOwedCharge(host, streamId)) {
            // The request itself did not run, unless that reply was its own. It may get another lease now.
            this.keepUnanswered(lease, (asked) => unanswered.includes(asked));
            continue;
          }
          throw unpayableChargeError(
            err,
            "Nothing here can check that reply, so it cannot be paid: use another provider or wallet.",
          );
        }
        if (code === "usage_rates_changed" && !repriced) {
          repriced = true;
          await this.refreshTerms(host);
          const fresh = findAdvertisedModel(host.info, route.model ?? host.info.model_id);
          terms = this.turnTerms(host, fresh, route.modelId);
          this.log(`[charge] ${host.url} changed its rates (${describeUsageRates(terms.usageRates)}). Trying once more.`);
          continue;
        }
        if (!REPLACE_LEASE_CODES.has(code)) throw err;
        this.retireLease(lease);
        if (replaced) throw err;
        replaced = true;
        this.log(`[vault] ${host.url} did not take lease #${lease.leaseId} (${code}). Trying a new one.`);
      }
    }
  }

  /** What one reply of a model costs on a host, as advertised now. Throws if it must not be paid. */
  private turnTerms(
    host: VaultHost,
    advertised: MppAdvertisedModel | undefined,
    modelId: string,
  ): { price: bigint; usageRates?: MppUsageRates } {
    const price = modelPricePerTokenStroops(advertised, host.pricePerTokenStroops);
    assertPriceAllowed(price, modelId, this.opts.maxPricePerTokenStroops);
    const usageRates = agreeUsageRates({
      url: host.url,
      isRelay: host.tier === 1,
      mode: host.info.final_charge,
      usageRates: advertised?.usage_rates,
      price,
      warned: this.chargeWarnings,
      log: this.log,
    });
    return { price, usageRates };
  }

  /** Read a host's prices and final charge again. What identifies it stays as checked. */
  private async refreshTerms(host: VaultHost): Promise<void> {
    const fresh = await fetchMppInfo(host.url);
    const price = fresh.price_per_token_stroops;
    host.info = {
      ...host.info,
      models: fresh.models,
      final_charge: fresh.final_charge,
      price_per_token_stroops: price,
    };
    if (Number.isSafeInteger(price) && price >= 1) host.pricePerTokenStroops = BigInt(price);
  }

  /** A relay refuses new replies until a final charge is paid, so one it may have missed goes again. */
  private async repostCharge(host: VaultHost): Promise<void> {
    const payload = this.unconfirmedCharges.get(host.url);
    if (!payload) return;
    try {
      await postMppVoucher(host.url, payload);
    } catch (err) {
      // Still out of reach: try again before the next turn. A refusal will not change.
      if (!(err instanceof MppVoucherRejectedError) || err.status >= 500) return;
    }
    this.unconfirmedCharges.delete(host.url);
  }

  private async streamOnLease(
    route: VaultRoute,
    lease: ActiveLeaseState,
    terms: { price: bigint; usageRates?: MppUsageRates; reserve: InputReserve; sentBytes: number },
    maxTokens: number,
    req: SessionTurnRequest,
    callbacks: SessionTurnCallbacks,
  ): Promise<VaultTurnResult> {
    const { host } = route;
    const { price, usageRates, sentBytes } = terms;
    const priorTokens = lease.cumulativeTokens;
    const priorAmount = lease.spentStroops;
    const maxNewTokens = Math.min(
      maxTokens,
      affordableReplyTokens(terms.reserve, lease.capStroops - priorAmount),
    );
    const validator = new StreamTurnValidator({
      priorTokens,
      priorAmountStroops: priorAmount,
      maxNewTokens,
      pricePerTokenStroops: price,
      depositStroops: lease.capStroops,
      modelSlot: host.info.model_slot,
      weightsRoot: host.info.weights_root,
      isUnverifiedRelay: host.tier === 1,
      ...(usageRates ? { finalCharge: { usageRates, sentBytes } } : {}),
    });

    let modelId = route.modelId;
    let promptTokens: number | undefined;
    const state: {
      streamId: string | null;
      replyLimit?: number;
      aborted: boolean;
      integrityError: VoucherIntegrityError | null;
    } = {
      streamId: null,
      aborted: false,
      integrityError: null,
    };
    let voucherQueue: Promise<void> = Promise.resolve();
    const upstreamAbort = new AbortController();
    const voucherAbort = new AbortController();
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let stopSent = false;

    // Ask the gateway to stop, but keep reading: the partial reply still needs its receipt.
    const stopGracefully = () => {
      if (state.streamId && !stopSent) {
        stopSent = true;
        void stopMppStream(host.url, state.streamId).catch(() => undefined);
        if (usageRates && state.aborted) this.log(STOPPED_REPLY_NOTE);
      }
      const waitMs = usageRates ? RELAY_BILL_TIMEOUT_MS : CANCEL_RECEIPT_DRAIN_TIMEOUT_MS;
      drainTimer ??= setTimeout(() => upstreamAbort.abort(), waitMs).unref();
    };
    const onAbort = () => {
      state.aborted = true;
      stopGracefully();
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });
    this.cancelTurns.add(onAbort);

    const openCharge = (streamId: string, replyLimit: number): OpenCharge | null =>
      usageRates
        ? {
            streamId,
            usageRates,
            sentBytes,
            pricePerTokenStroops: String(price),
            replyLimit,
            priorTokens: String(priorTokens),
            priorAmountStroops: String(priorAmount),
          }
        : null;
    // Saved now, as the relay may finish a reply of which nothing arrives here.
    const asked = openCharge("", maxNewTokens);

    try {
      if (asked) {
        lease.unanswered = withRequest(lease.unanswered, asked);
        this.persist();
      }
      const { receipt, streamError, recovered } = await streamWithReceiptRecovery(
        host.url,
        {
          model: route.model,
          messages: req.messages,
          tools: req.tools,
          toolChoice: req.toolChoice,
          parallelToolCalls: req.parallelToolCalls,
          temperature: req.temperature,
          topP: req.topP,
          stop: req.stop,
          reasoningEffort: req.reasoningEffort,
          clientEd25519PkHex: keypairRawPublicKeyHex(this.clientKeypair),
          vaultLease: this.ticketOf(lease),
          expectedPriorLeaseAmountStroops: jsonInt(priorAmount, "expected_prior_lease_amount_stroops"),
          // Lets a restarted gateway pick the lease up where it was.
          priorVoucher:
            lease.finalVoucher?.cumulativeAmountStroops === priorAmount
              ? voucherFields(lease.finalVoucher)
              : undefined,
          pricePerTokenStroops: jsonInt(price, "price_per_token_stroops"),
          maxNewTokens,
          simulateFraud: false,
          voucherCadenceTokens: this.opts.cadence ?? TESTNET_DEFAULTS.defaultVoucherCadence,
          strictVouchers: Boolean(this.opts.strictVouchers),
          usageRates,
          signal: upstreamAbort.signal,
          idleTimeoutMs: this.opts.streamIdleTimeoutMs,
        },
        {
          onMeta: (meta) => {
            state.streamId = meta.stream_id;
            state.replyLimit = meta.max_new_tokens;
            this.forgetSettled(lease);
            if (usageRates) {
              lease.openCharge = openCharge(meta.stream_id, Math.min(meta.max_new_tokens ?? maxNewTokens, maxNewTokens));
              lease.arrived = validator;
              this.persistBestEffort();
            }
            if (typeof meta.model_id === "string" && meta.model_id.trim()) modelId = meta.model_id.trim();
            if (Number.isInteger(meta.prompt_tokens) && meta.prompt_tokens! > 0) {
              promptTokens = meta.prompt_tokens;
            }
            if (state.aborted) stopGracefully();
            else callbacks.onMeta?.(meta);
          },
          onToken: (token) => {
            if (state.integrityError) return;
            state.streamId ??= token.stream_id;
            let validated;
            try {
              validated = validator.validateToken(token);
            } catch (err) {
              state.integrityError =
                err instanceof VoucherIntegrityError ? err : new VoucherIntegrityError(String(err));
              if (state.integrityError.shouldGracefulStop) stopGracefully();
              upstreamAbort.abort();
              return;
            }
            if (!state.aborted) callbacks.onToken?.(validated.sanitizedEvent);
            if (!token.needs_voucher) return;
            const { streamId } = state;
            const { expectedCumTokens, expectedCumAmount } = validated;
            voucherQueue = voucherQueue
              .then(async () => {
                if (state.integrityError || voucherAbort.signal.aborted) return;
                const voucher = this.signVoucher(lease, expectedCumTokens, expectedCumAmount, null);
                await postMppVoucher(
                  host.url,
                  this.voucherPayload(lease, streamId, voucher),
                  voucherAbort.signal,
                );
              })
              // Vouchers are cumulative, so the next one covers a lost one.
              .catch((err: unknown) => this.log(`[vault] Interim voucher: ${errorMessage(err)}`));
          },
          onVoucherAck: (ack) => {
            if (ack.lease_renew_suggested === true) lease.renewSuggested = true;
            if (!state.aborted) callbacks.onVoucherAck?.(ack);
          },
        },
        () =>
          state.streamId && !state.aborted && !state.integrityError
            ? { streamId: state.streamId, turnTokens: validator.observedTurnTokens }
            : null,
      );
      await voucherQueue;
      if (state.integrityError) throw state.integrityError;
      if (streamError) {
        const refusal =
          validator.observedTurnTokens === 0
            ? preTokenRejection(streamError, promptTokens, host.info.max_model_len)
            : null;
        throw refusal ?? new Error(`Provider SSE error (${streamError.error}): ${streamError.detail}`);
      }
      if (!receipt) throw new Error("Stream ended without a final receipt.");

      const settled = await this.settleTurn(host, lease, validator, receipt, { ...state, recovered });
      if (settled.rest && !state.aborted) {
        for (const token of missedTokenEvents(settled.rest, receipt)) callbacks.onToken?.(token);
      }
      if (settled.finalCharge?.pay === false) this.stopPaying(host, lease, settled.finalCharge.reason);
      this.turnCount += 1;
      if (typeof receipt.model_id === "string" && receipt.model_id.trim()) modelId = receipt.model_id.trim();
      if (Number.isInteger(receipt.prompt_tokens) && receipt.prompt_tokens! > 0) {
        promptTokens = receipt.prompt_tokens;
      }
      return {
        turn: {
          turnIndex: this.turnCount,
          streamId: receipt.stream_id,
          turnTokens: validator.observedTurnTokens,
          amountStroops: voucherTotals(settled).cumAmount - priorAmount,
          traceRoot: receipt.trace_root,
          responseHash: receipt.response_hash,
          tokPerSec: receipt.tok_per_sec,
          finishReason: settled.finishReason,
        },
        host,
        lease,
        receipt,
        modelId,
        ...(receipt.bedrock_usage ? { bedrockUsage: receipt.bedrock_usage } : {}),
        ...(settled.finalCharge ? { finalCharge: settled.finalCharge } : {}),
        fullText: settled.fullText,
        toolCalls: settled.reconstructedToolCalls,
        promptTokens,
        abortedByClient: state.aborted,
      };
    } catch (err) {
      // A frozen host would hold each queued voucher for the full request timeout.
      const voucherDrain = setTimeout(() => voucherAbort.abort(), FAILED_STREAM_VOUCHER_DRAIN_MS);
      await voucherQueue;
      clearTimeout(voucherDrain);

      const cause = state.integrityError ?? err;
      if (asked && refusedOutright(cause)) this.keepUnanswered(lease, (other) => other !== asked);
      if (cause instanceof VoucherIntegrityError) {
        // What this reply owes is not to be trusted later either.
        this.forgetCharge(lease);
        host.blockedReason = cause.message;
        this.retireLease(lease);
        throw cause;
      }
      // Count what arrived as spent. If the gateway counted more, it refuses the next turn with
      // `lease_total_mismatch`, and a new lease settles the disagreement.
      const observed = BigInt(validator.observedTurnTokens);
      // Never below what a voucher was already signed for.
      if (observed > 0n && priorTokens + observed > lease.cumulativeTokens) {
        this.recordSpend(lease, priorTokens + observed, priorAmount + observed * price);
        this.persistBestEffort();
      }
      if (
        cause instanceof MppStreamRejectedError &&
        cause.errorCode === "context_length_exceeded" &&
        !(cause instanceof ContextLengthExceededError)
      ) {
        throw new ContextLengthExceededError(cause.message, {
          promptTokens: cause.promptTokens,
          maxModelLen: cause.maxModelLen,
        });
      }
      throw cause;
    } finally {
      clearTimeout(drainTimer);
      this.cancelTurns.delete(onAbort);
      req.signal?.removeEventListener("abort", onAbort);
    }
  }

  /** The reply is delivered and its streamed part paid. A host with a bad final charge gets no more. */
  private stopPaying(host: VaultHost, lease: ActiveLeaseState, reason: string): void {
    host.blockedReason = `its final charge was declined: ${reason}.`;
    this.log(
      `[charge] Declined the final charge of ${host.url}: ${reason}. Paid for what was streamed; this host is not used again in this session.`,
    );
    this.retireLease(lease);
  }

  /** Check the receipt, then sign and send the voucher that pays for the reply. */
  private async settleTurn(
    host: VaultHost,
    lease: ActiveLeaseState,
    validator: StreamTurnValidator,
    receipt: MppReceiptEvent,
    state: { streamId: string | null; replyLimit?: number; aborted: boolean; recovered?: boolean },
  ) {
    if (receipt.bait_and_switch_tampered) {
      throw new VoucherIntegrityError("The receipt reports a tampered reply; refusing to pay for it.");
    }
    const opts = { clientAborted: state.aborted, replyLimit: state.replyLimit };
    // Only a receipt fetched afterwards may count pieces that never arrived.
    const settled = state.recovered
      ? validator.validateRecovered(receipt, state.streamId, opts)
      : { ...validator.validateReceipt(receipt, state.streamId, opts), rest: null };
    if (receipt.lease_renew_suggested === true) lease.renewSuggested = true;
    // The relay starts no reply while a charge is unpaid, so an earlier one has reached it by now.
    this.unconfirmedCharges.delete(host.url);
    await this.payReply(host, lease, receipt, settled);
    return settled;
  }

  /** Sign and send the voucher that pays for a checked reply. */
  private async payReply(
    host: VaultHost,
    lease: ActiveLeaseState,
    receipt: MppReceiptEvent,
    settled: ValidatedReceiptResult,
  ): Promise<void> {
    // Only a charge that passed every check, and has not arrived, is worth remembering.
    const owed = settled.finalCharge?.pay === true && settled.finalCharge.amountStroops > 0n;
    if (!owed) this.forgetCharge(lease);
    const due = voucherTotals(settled);
    // Gateways refuse a voucher for zero, and there is nothing to pay on an untouched lease.
    if (due.cumAmount === 0n) return;

    const voucher = this.signVoucher(lease, due.cumTokens, due.cumAmount, {
      traceRootHex: receipt.trace_root.toLowerCase(),
      responseHashHex: receipt.response_hash.toLowerCase(),
    });
    const payload = this.voucherPayload(lease, receipt.stream_id, voucher);
    // The reply is complete and its payment signed, so deliver it whatever happens below. Failing
    // here would make clients retry and pay for a second reply.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const ack = await postMppVoucher(host.url, payload);
        if (ack.lease_renew_suggested === true) lease.renewSuggested = true;
        if (owed) this.forgetCharge(lease);
        break;
      } catch (err) {
        const refused = err instanceof MppVoucherRejectedError && err.status < 500;
        // After a lost answer, a refusal just means that the first attempt was recorded.
        if (refused && attempt === 1) lease.renewSuggested = true;
        if (refused || attempt === 2) {
          this.log(`[vault] ${host.url} has not confirmed voucher #${voucher.voucherSeq}: ${errorMessage(err)}`);
          if (!refused && owed) this.unconfirmedCharges.set(host.url, payload);
          break;
        }
      }
    }
  }

  private forgetCharge(lease: ActiveLeaseState): void {
    lease.arrived = undefined;
    if (!lease.openCharge && !lease.unanswered.length) return;
    lease.openCharge = null;
    lease.unanswered = [];
    this.persistBestEffort();
  }

  /**
   * A lease runs one reply at a time, and a relay starts none for a key that owes it. So once one
   * starts on `lease`, nothing saved there is owed. A reply on another lease may still be running and
   * be billed later, unless that lease is over.
   */
  private forgetSettled(lease: ActiveLeaseState): void {
    const ledger = this.ledgerSample?.sequence ?? 0;
    for (const other of [lease, ...this.retiredLeases]) {
      const isOver = other.providerUrl === lease.providerUrl && ledger >= other.unlockLedger;
      if (other === lease || isOver) this.forgetCharge(other);
    }
  }

  private keepUnanswered(lease: ActiveLeaseState, keep: (asked: OpenCharge) => boolean): void {
    lease.unanswered = lease.unanswered.filter(keep);
    this.persistBestEffort();
  }

  private leasesOf(host: VaultHost): ActiveLeaseState[] {
    const provider = host.info.provider_address;
    return [...this.activeLeases.values(), ...this.retiredLeases].filter((l) => l.provider === provider);
  }

  private lastOpenCharge(host: VaultHost): string | undefined {
    return this.leasesOf(host).find((l) => l.openCharge)?.openCharge?.streamId;
  }

  /** Leaving the vault: pay what relays are still owed, or they would refuse this wallet's next vault. */
  private async payOwedCharges(): Promise<void> {
    for (const lease of [...this.activeLeases.values(), ...this.retiredLeases]) {
      const streamId = lease.openCharge?.streamId;
      if (!streamId) continue;
      try {
        const host =
          this.hosts.find((h) => h.url === lease.providerUrl) ??
          (await connectHost(lease.providerUrl, this.stellar, this.opts, this.log));
        await this.payOwedCharge(host, streamId);
      } catch (err) {
        this.log(`[charge] ${lease.providerUrl} may still be owed for reply ${streamId}: ${errorMessage(err)}`);
      }
    }
  }

  /**
   * A relay refuses a key that owes a final charge, as after a stop or a lost last piece. Fetch that
   * reply's receipt, check it against what was saved for the reply, and pay it. False if there is
   * nothing here to check or no charge; throws when only the streamed part may be paid, or nothing
   * at all.
   */
  private async payOwedCharge(host: VaultHost, streamId: string): Promise<boolean> {
    const leases = this.leasesOf(host);
    const named = leases.find((l) => l.openCharge?.streamId === streamId);
    if (named?.openCharge?.signed) {
      await postMppVoucher(host.url, this.voucherPayload(named, streamId, named.finalVoucher!));
      this.log(`[charge] Sent the voucher for reply ${streamId} to ${host.url} again.`);
      this.forgetCharge(named);
      return true;
    }
    if (!named && !leases.some((l) => l.unanswered.length)) return false;
    const receipt = await fetchMppReceipt(host.url, streamId);
    if (!receipt?.final_charge) return false;
    // No id is saved for it, so it may have run on any lease, even one of another vault.
    const lease =
      named ??
      leases.find((l) => receipt.vault_id === Number(this.vaultId) && receipt.lease_id === Number(l.leaseId));
    if (!lease) return false;
    const owed = matchOwedReply(receipt, streamId, named?.openCharge ? [named.openCharge] : lease.unanswered, {
      depositStroops: lease.capStroops,
      modelSlot: lease.modelSlot,
      weightsRoot: host.info.weights_root,
      isUnverifiedRelay: host.tier === 1,
      spentStroops: lease.spentStroops,
      arrived: named?.arrived,
    });
    if (!owed) return false;
    const { open, checked } = owed;
    if (typeof checked === "string") {
      this.forgetCharge(lease);
      host.blockedReason = `its receipt for reply ${streamId} cannot be paid: ${checked}`;
      this.retireLease(lease);
      throw new VaultError("vault_host_blocked", `Nothing was signed, and ${host.url} is not paid again in this session: ${host.blockedReason}`);
    }
    lease.openCharge = open;
    lease.unanswered = [];
    lease.arrived = named?.arrived;
    await this.payReply(host, lease, receipt, checked);
    const charge = checked.finalCharge!;
    if (!charge.pay) {
      this.stopPaying(host, lease, charge.reason);
      throw new VaultError("vault_host_blocked", `${host.url} is not paid again in this session: ${host.blockedReason}`);
    }
    this.log(`[charge] Paid for reply ${streamId} on ${host.url}, which still owed its final charge: ${formatUsdcUnits(charge.turnAmountStroops)} USDC for the whole reply.`);
    return true;
  }

  private recordSpend(lease: ActiveLeaseState, tokens: bigint, amount: bigint): void {
    this.usageStroops += amount - lease.spentStroops;
    lease.cumulativeTokens = tokens;
    lease.spentStroops = amount;
  }

  /** Sign the next cumulative voucher. It is on disk before this returns, so no sequence repeats. */
  private signVoucher(
    lease: ActiveLeaseState,
    cumulativeTokens: bigint,
    cumulativeAmountStroops: bigint,
    commitment: { traceRootHex: string; responseHashHex: string } | null,
  ): VaultVoucher {
    if (cumulativeAmountStroops > lease.capStroops || cumulativeAmountStroops < lease.spentStroops) {
      throw new VoucherIntegrityError(
        `Refusing to sign ${cumulativeAmountStroops} stroops on lease #${lease.leaseId} (${lease.spentStroops} spent of ${lease.capStroops}).`,
      );
    }
    const unsigned = {
      voucherSeq: lease.voucherSeq + 1n,
      cumulativeTokens,
      cumulativeAmountStroops,
      traceRootHex: commitment?.traceRootHex ?? ZERO_HASH_32_HEX,
      responseHashHex: commitment?.responseHashHex ?? ZERO_HASH_32_HEX,
    };
    const preimage = buildVaultVoucherPreimage({
      ...this.domain(),
      provider: lease.provider,
      leaseId: lease.leaseId,
      tier: lease.tier,
      modelSlot: lease.modelSlot,
      voucherSeq: unsigned.voucherSeq,
      cumulativeAmount: cumulativeAmountStroops,
      traceRootHex: unsigned.traceRootHex,
      responseHashHex: unsigned.responseHashHex,
    });
    const voucher = { ...unsigned, signatureHex: signVaultPreimage(this.clientKeypair, preimage) };
    lease.voucherSeq = voucher.voucherSeq;
    if (commitment) {
      lease.finalVoucher = voucher;
      if (lease.openCharge) lease.openCharge = { ...lease.openCharge, signed: true };
    }
    this.recordSpend(lease, cumulativeTokens, cumulativeAmountStroops);
    this.persist();
    return voucher;
  }

  private voucherPayload(lease: ActiveLeaseState, streamId: string | null, voucher: VaultVoucher) {
    if (!streamId) throw new Error("The gateway sent tokens without a stream_id.");
    return {
      stream_id: streamId,
      vault_id: jsonInt(this.requireVault().vaultId, "vault_id"),
      lease_id: jsonInt(lease.leaseId, "lease_id"),
      model_slot: lease.modelSlot,
      ...voucherFields(voucher),
    };
  }

  // -------------------------------------------------------------------------
  // Withdrawing and exiting
  // -------------------------------------------------------------------------

  /**
   * Withdraw now, up to what no lease holds. `exitIfUnreachable` starts the trustless exit when the
   * Coordinator gives no answer. That cannot be undone, so it is never done unasked, and a
   * Coordinator that answers "no" does not trigger it.
   */
  async withdraw(
    opts: { amountStroops?: bigint; exitIfUnreachable?: boolean } = {},
  ): Promise<VaultWithdrawResult> {
    const { amountStroops } = opts;
    if (amountStroops !== undefined && amountStroops <= 0n) {
      throw new Error("Withdrawal must be greater than 0 USDC.");
    }
    return this.exclusively(async () => {
      const { vaultId } = this.assertActive();
      try {
        return await this.withdrawWithTicket(vaultId, amountStroops);
      } catch (err) {
        if (!isCoordinatorUnreachable(err)) throw err;
        if (!opts.exitIfUnreachable) {
          throw new VaultError(
            COORDINATOR_UNREACHABLE,
            `${errorMessage(err)} The vault can still be emptied without the Coordinator: run \`starcast v1-vault exit --vault-id ${vaultId}\`, then the same with --finalize once the exit unlocks.`,
          );
        }
        if (await this.coordinatorIsBack()) throw err;
        this.log(`[vault] ${errorMessage(err)} Starting the exit that needs no Coordinator.`);
        const exit = await this.startExit();
        return {
          withdrawnStroops: 0n,
          txHash: null,
          availableStroops: this.requireVault().availableBalance,
          lockedLeases: [],
          exit,
        };
      }
    });
  }

  /** One lost request is no reason for a step that cannot be undone, so ask again after a pause. */
  private async coordinatorIsBack(): Promise<boolean> {
    if (!this.coordinator) return false;
    await new Promise((resolve) => setTimeout(resolve, COORDINATOR_RETRY_PAUSE_MS));
    return this.coordinator.getInfo().then(
      () => true,
      (err: unknown) => !isCoordinatorUnreachable(err),
    );
  }

  private async withdrawWithTicket(
    vaultId: bigint,
    amountStroops: bigint | undefined,
  ): Promise<VaultWithdrawResult> {
    const coordinator = this.requireCoordinator();
    await this.getCoordinatorInfo();
    // Ask first even when every lease goes: a released lease is dead, so without a Coordinator to
    // free it, giving it up would only stop a host that could still be paid.
    const { withdrawableNow } = await coordinator.getState(vaultId);
    // Leases that need not be given up keep working after a partial withdrawal.
    if (amountStroops === undefined || withdrawableNow < amountStroops) await this.releaseAllLeases();

    let prepared: Awaited<ReturnType<VaultCoordinatorClient["prepareWithdraw"]>>;
    try {
      prepared = await coordinator.prepareWithdraw(vaultId, amountStroops);
    } catch (err) {
      if (!(err instanceof VaultError) || err.code !== "nothing_withdrawable") throw err;
      return {
        withdrawnStroops: 0n,
        txHash: null,
        availableStroops: (await this.refreshVault()).availableBalance,
        lockedLeases: parseLockedLeases(err.details.locked_leases),
        exit: null,
      };
    }

    const { ticket, lockedLeases } = prepared;
    const account = await this.refreshVault();
    const now = await this.currentLedger();
    expectEqual(ticket.withdrawNonce, account.withdrawNonce, "withdraw nonce");
    const max = ticket.maxWithdrawAmountStroops;
    if (max <= 0n || max > account.availableBalance) {
      throw badReply(`withdraw ticket is for ${max} stroops of ${account.availableBalance} available.`);
    }
    if (ticket.expiryLedger < now) {
      throw badReply(`withdraw ticket expired at ledger ${ticket.expiryLedger}, and it is now ledger ${now}.`);
    }
    await this.verifyRouterTicket(
      buildVaultWithdrawPreimage({
        ...this.domain(),
        withdrawNonce: ticket.withdrawNonce,
        maxWithdrawAmount: max,
        expiryLedger: ticket.expiryLedger,
      }),
      ticket,
      now,
    );
    const withdrawnStroops = amountStroops !== undefined && amountStroops < max ? amountStroops : max;
    const { value, txHash } = await this.stellar.withdrawInstant({
      clientSigner: this.clientKeypair,
      vaultId,
      amountStroops: withdrawnStroops,
      ...ticket,
    });
    this.vaultAccount = value;
    return { withdrawnStroops, txHash, availableStroops: value.availableBalance, lockedLeases, exit: null };
  }

  private async releaseAllLeases(): Promise<void> {
    for (const lease of [...this.activeLeases.values()]) {
      this.activeLeases.delete(lease.providerUrl);
      this.retiredLeases.push(lease);
    }
    this.persist();
    await Promise.all(this.background);
    await Promise.all(
      this.retiredLeases.map((lease) =>
        this.releaseLease(lease).catch((err: unknown) =>
          this.log(
            `[vault] Lease #${lease.leaseId} on ${lease.providerUrl} stays locked until ledger ${lease.unlockLedger}: ${errorMessage(err)}`,
          ),
        ),
      ),
    );
  }

  private async refreshVault(): Promise<VaultAccountRecord> {
    this.vaultAccount = await this.readOwnVault(this.requireVault().vaultId);
    return this.vaultAccount;
  }

  /** Start the exit that needs only this wallet. The vault takes no more payments afterwards. */
  async requestExit(): Promise<VaultExitResult> {
    return this.exclusively(() => this.startExit());
  }

  private async startExit(): Promise<VaultExitResult> {
    const account = await this.refreshVault();
    if (account.status === "Exiting") return { unlockLedger: account.exitUnlockLedger, txHash: null };
    const { vaultId } = this.assertActive();
    await this.payOwedCharges();
    const { value, txHash } = await this.stellar.requestExit({ clientSigner: this.clientKeypair, vaultId });
    this.vaultAccount = value;
    return { unlockLedger: value.exitUnlockLedger, txHash };
  }

  /** Collect the whole balance once the exit has unlocked, settling claims that hosts left open. */
  async finalizeExit(): Promise<{ refundedStroops: bigint; txHash: string }> {
    return this.exclusively(async () => {
      let account = await this.refreshVault();
      if (account.status !== "Exiting") {
        throw new VaultError(
          "vault_not_exiting",
          account.status === "Closed"
            ? `Vault #${account.vaultId} is already closed.`
            : `Vault #${account.vaultId} has no exit in progress. Run \`starcast v1-vault exit --vault-id ${account.vaultId}\` first.`,
        );
      }
      const ledger = await this.stellar.getLatestLedgerSequence();
      if (ledger < account.exitUnlockLedger) {
        const left = account.exitUnlockLedger - ledger;
        throw new VaultError(
          "vault_exit_locked",
          `The exit of vault #${account.vaultId} unlocks at ledger ${account.exitUnlockLedger}, ${left} ledgers (about ${Math.ceil((left * 5) / 60)} min) from now.`,
        );
      }
      if (account.pendingClaimCount > 0) {
        await this.settleOpenClaims(account.vaultId);
        account = await this.refreshVault();
      }
      await this.payOwedCharges();
      const { value, txHash } = await this.stellar.finalizeExit({
        signer: this.clientKeypair,
        vaultId: account.vaultId,
      });
      this.vaultAccount = value;
      deleteVaultCheckpoint(this.ownerKey, String(account.vaultId));
      return { refundedStroops: account.availableBalance, txHash };
    });
  }

  /** An open claim blocks the exit, and its host may never come back to settle it. */
  private async settleOpenClaims(vaultId: bigint): Promise<void> {
    for (const { provider, leaseId } of [...this.activeLeases.values(), ...this.retiredLeases]) {
      const params = { signer: this.clientKeypair, vaultId, provider, leaseId };
      try {
        if ((await this.stellar.getLeaseClaim(vaultId, provider, leaseId)).status !== "ClosingPending") continue;
        await this.stellar.settleLeaseClaim(params).catch(() => this.stellar.reclaimStalledClaim(params));
      } catch (err) {
        if (err instanceof SorobanCallError && err.codeName === "ClaimNotFound") continue;
        this.log(`[vault] The claim on lease #${leaseId} by ${provider} is still open: ${errorMessage(err)}`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Status and shutdown
  // -------------------------------------------------------------------------

  /** What this process knows, without asking anyone. */
  snapshot() {
    const account = this.vaultAccount;
    const usdc = formatUsdcUnits;
    return {
      mode: "vault" as const,
      vault_id: account ? Number(account.vaultId) : null,
      vault_status: account?.status ?? "NotOpen",
      vault_contract_id: this.stellar.config.vaultContractId,
      client_address: this.clientKeypair.publicKey(),
      coordinator_url: this.coordinator?.baseUrl ?? null,
      usage_usdc: usdc(this.usageStroops),
      hosts: this.hosts.map((host) => {
        const lease = this.activeLeases.get(host.url);
        return {
          provider_url: host.url,
          provider: host.info.provider_address,
          tier: TIER_NAMES[host.tier],
          supports_opml_dispute: host.tier === 0,
          privacy_tier: host.info.privacy_tier,
          model_slot: host.info.model_slot,
          model_id: host.info.model_id,
          blocked_reason: host.blockedReason,
          lease: lease
            ? {
                lease_id: Number(lease.leaseId),
                cap_usdc: usdc(lease.capStroops),
                spent_usdc: usdc(lease.spentStroops),
                remaining_usdc: usdc(lease.capStroops - lease.spentStroops),
                voucher_seq: Number(lease.voucherSeq),
                expiry_ledger: lease.expiryLedger,
              }
            : null,
        };
      }),
    };
  }

  /** `snapshot()` plus live balances. A Coordinator that does not answer is reported, not thrown. */
  async getStatus() {
    if (!this.vaultAccount) return { ...this.snapshot(), balance: null, coordinator: null };
    const account = await this.refreshVault();
    const usdc = formatUsdcUnits;
    let coordinator: Record<string, unknown>;
    try {
      const state = await this.requireCoordinator().getState(account.vaultId);
      coordinator = {
        reachable: true,
        withdrawable_usdc: usdc(state.withdrawableNow),
        leased_usdc: usdc(state.activeLeasesTotal),
        locked_leases: state.activeLeases.map(lockedLeaseJson),
      };
    } catch (err) {
      const reachable = this.coordinator !== null && !isCoordinatorUnreachable(err);
      coordinator = { reachable, error: errorMessage(err) };
    }
    return {
      ...this.snapshot(),
      balance: {
        available_usdc: usdc(account.availableBalance),
        deposited_usdc: usdc(account.totalDeposited),
        settled_usdc: usdc(account.totalSettled),
        withdrawn_usdc: usdc(account.totalWithdrawn),
        pending_claims_usdc: usdc(account.totalPending),
        exit_unlock_ledger: account.exitUnlockLedger || null,
      },
      coordinator,
    };
  }

  /** Let running replies finish. The vault stays open, and its leases are reused next time. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(this.lanes.values());
    await Promise.all(this.background);
    this.retire();
  }

  /** Drop the locks at once. */
  retire(): void {
    this.closed = true;
    releaseLiveChannel(this.ownerKey, this.sessionId);
    this.savedWallet?.release();
  }
}

export function lockedLeaseJson(lease: VaultLockedLease) {
  return {
    provider: lease.provider,
    provider_url: lease.providerUrl,
    lease_id: Number(lease.leaseId),
    tier: lease.tier,
    locked_usdc: formatUsdcUnits(lease.lockedStroops),
    unlock_ledger: lease.unlockLedger,
  };
}

function voucherFields(voucher: VaultVoucher) {
  return {
    voucher_seq: jsonInt(voucher.voucherSeq, "voucher_seq"),
    cumulative_tokens: jsonInt(voucher.cumulativeTokens, "cumulative_tokens"),
    cumulative_amount_stroops: jsonInt(voucher.cumulativeAmountStroops, "cumulative_amount_stroops"),
    trace_root_hex: voucher.traceRootHex,
    response_hash_hex: voucher.responseHashHex,
    client_sig_hex: voucher.signatureHex,
  };
}

/** The transaction certainly had no effect, as opposed to an outcome that was not seen. */
function didNotLand(err: unknown): boolean {
  if (err instanceof VaultError) return err.code === "vault_session_closed"; // see assertMayResend
  return err instanceof SorobanCallError && err.outcome !== "unknown";
}

function assertPriceAllowed(price: bigint, model: string, limit: bigint | undefined): void {
  if (limit !== undefined && price > limit) {
    throw new MppStreamRejectedError(
      400,
      `Model "${model}" price ${formatPricePerToken(price)} exceeds configured --max-price limit (${formatPricePerToken(limit)}). Nothing was paid.`,
      { errorCode: "price_exceeds_max" },
    );
  }
}

/** Read a gateway's offer and refuse it unless it settles through the contracts the user trusts. */
async function connectHost(
  url: string,
  stellar: StellarVaultClient,
  opts: VaultSessionOptions,
  log: (line: string) => void,
): Promise<VaultHost> {
  const info = await fetchMppInfo(url);
  const { config } = stellar;
  if (info.supports_vault !== true) {
    throw new Error(`${url} does not take vault leases. Use it without --vault, through a payment channel.`);
  }
  if (info.vault_contract_id !== config.vaultContractId) {
    throw new Error(
      `${url} settles through vault contract ${info.vault_contract_id}, but this client is set up for ${config.vaultContractId}. Pass --vault-contract ${info.vault_contract_id} if you trust that contract.`,
    );
  }
  if (info.network_id_hex?.toLowerCase() !== networkIdHexFromPassphrase(config.networkPassphrase)) {
    throw new Error(`${url} is on a different Stellar network.`);
  }
  if (
    !StrKey.isValidEd25519PublicKey(info.provider_address) &&
    !StrKey.isValidContract(info.provider_address)
  ) {
    throw new Error(`${url} has an invalid provider address "${info.provider_address}".`);
  }
  if (!Number.isSafeInteger(info.price_per_token_stroops) || info.price_per_token_stroops < 1) {
    throw new Error(`${url} advertised invalid price_per_token_stroops (${info.price_per_token_stroops}).`);
  }
  assertHostPaymentToken(url, [info.token_contract_id], config.tokenContractId, config.assetCode);

  const tier: VaultLeaseTier = isUnverifiedRelayProvider(info) ? 1 : 0;
  if (tier === 1) {
    log(`[relay] ${url} is Tier B UNVERIFIED_RELAY: its replies have no fraud proofs.`);
  } else {
    if (info.opml_judge_id !== config.opmlJudgeV2Id) {
      throw new Error(
        `${url} is judged by contract ${info.opml_judge_id}, but this client is set up for ${config.opmlJudgeV2Id}. Pass --judge-contract ${info.opml_judge_id} if you trust that contract.`,
      );
    }
    const onchain = await stellar.getOpmlModel(info.model_slot);
    if (onchain.modelWeightsRootHex.toLowerCase() !== info.weights_root.toLowerCase()) {
      throw new Error(
        `${url} weights_root mismatch for Model Slot #${info.model_slot}: provider=${info.weights_root} vs on-chain=${onchain.modelWeightsRootHex}`,
      );
    }
  }
  const pricePerTokenStroops = BigInt(info.price_per_token_stroops);
  if (!info.models?.length) {
    assertPriceAllowed(pricePerTokenStroops, info.model_id, opts.maxPricePerTokenStroops);
  }
  return {
    url,
    info,
    tier,
    pricePerTokenStroops,
    maxNewTokens: providerMaxNewTokens(info),
    blockedReason: null,
  };
}
