/**
 * Settlement on `starcast-deposits` (custody) and `starcast-channels` (channel state machine).
 *
 * A buyer deposits once and then only signs: a ReserveAuth opens a channel, TopUpAuths raise it and
 * SpendingAuths pay it. The seller sends those signatures to the ledger. A buyer needs the ledger
 * again only to withdraw, or to take a reserve back from a seller who went away.
 *
 * `SorobanV2SettlementAdapter` talks to the real contracts. `InMemoryV2SettlementAdapter` applies
 * the same rules to a ledger in memory, for tests and local development.
 */

import { randomBytes } from "node:crypto";
import { Address, Keypair, ScInt, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { type NetworkConfig, createNetworkConfig, formatUsdc } from "./shared/config.js";
import { SorobanCallError, SorobanClient, type TxResult } from "./shared/stellar.js";
import {
  CHANNEL_SALT_LEN,
  Ed25519Signer,
  type ReserveAuthFields,
  type SignedReserveAuth,
  type SignedSpendingAuth,
  type SignedTopUpAuth,
  type SpendingAuthFields,
  type TopUpAuthFields,
  type WireDomain,
  computeChannelId,
  createWireDomain,
  fromHex,
  signReserveAuth,
  signSpendingAuth,
  signTopUpAuth,
  verifyReserveAuth,
  verifySpendingAuth,
  verifyTopUpAuth,
} from "./v2_wire.js";

// ---------------------------------------------------------------------------
// Interface
// ---------------------------------------------------------------------------

export type SettlementChain = "stellar-mainnet" | "stellar-testnet";
export type ChannelStatus = "active" | "close_requested" | "closed";

export interface BuyerAccount {
  buyer: string;
  /** The buyer's current key. It signs each ReserveAuth and TopUpAuth. */
  buyerPkHex: string;
  availableStroops: bigint;
  lockedStroops: bigint;
  totalDepositedStroops: bigint;
  totalSettledStroops: bigint;
  totalWithdrawnStroops: bigint;
  activeChannels: number;
  reserveNonceFloor: bigint;
}

export interface ChannelRecord {
  channelIdHex: string;
  buyer: string;
  /** The buyer's key when the channel opened. It signs the channel's vouchers. */
  buyerPkHex: string;
  seller: string;
  reservedStroops: bigint;
  highestSeq: bigint;
  status: ChannelStatus;
  openedLedger: number;
  /** From the next ledger on, anyone may refund the whole reserve to the buyer. */
  expiryLedger: number;
  /** 0 until the buyer asks to close. */
  closeRequestedLedger: number;
}

export interface SettlementConfig {
  depositsContractId: string;
  tokenContractId: string;
  protocolFeeBps: number;
  closeTimeoutLedgers: number;
  maxSessionTtlLedgers: number;
}

/** Sellers send these same codes as `reason` when they refuse a reserve or a top-up. */
export type SettlementErrorCode =
  | "bad_signature"
  | "buyer_not_found"
  | "channel_exists"
  | "channel_expired"
  | "channel_not_found"
  | "channel_not_active"
  | "deadline_passed"
  | "insufficient_available"
  | "invalid_amount"
  /** The channel ID was not made from the buyer's key, the seller and the salt. */
  | "invalid_channel_id"
  | "invalid_ttl"
  /** The deposits contract no longer lets this channels contract lock anything. */
  | "module_frozen"
  /** The buyer has not allowed this channels contract to lock their deposit. */
  | "module_not_approved"
  | "nonce_too_low"
  | "not_authorized"
  | "self_channel"
  | "signing_key_mismatch"
  | "timeout_active"
  | "wrong_contract"
  /** The ledger refused for a reason without its own code. */
  | "rejected"
  /** The ledger could not be reached, and nothing was sent. Safe to try again. */
  | "unavailable"
  /** A transaction was sent, but its fate is not known. Look before sending it again. */
  | "outcome_unknown";

export class SettlementError extends Error {
  constructor(
    readonly code: SettlementErrorCode,
    message: string,
    readonly txHash: string | null = null,
  ) {
    super(message);
    this.name = "SettlementError";
  }
}

export interface Settled<T> {
  value: T;
  txHash: string | null;
}

export interface ReserveRequest {
  seller: string;
  maxAmountStroops: bigint;
  /** Default: the longest session the contract allows. */
  sessionTtlLedgers?: number;
  /** How long the seller has to open the channel. Default: `DEFAULT_DEADLINE_LEDGERS`. */
  deadlineLedgers?: number;
}

export interface TopUpRequest {
  channelIdHex: string;
  seller: string;
  newReservedStroops: bigint;
  deadlineLedgers?: number;
}

/**
 * One wallet's view of the two contracts. Signing is separate from sending, because a buyer signs
 * and the seller sends: `openChannel`, `topUpChannel` and `closeChannel` are accepted only from the
 * seller that the signature names.
 */
export interface SettlementAdapter {
  readonly chain: SettlementChain;
  readonly domain: WireDomain;
  /** The wallet that sends transactions, and the buyer in each reserve it signs. */
  readonly address: string;
  /** Signs reserves, top-ups and vouchers. */
  readonly signerPkHex: string;

  getLedger(): Promise<number>;
  getConfig(): Promise<SettlementConfig>;
  getBuyerAccount(buyer?: string): Promise<BuyerAccount | null>;
  getChannel(channelIdHex: string): Promise<ChannelRecord | null>;

  deposit(amountStroops: bigint): Promise<Settled<BuyerAccount>>;
  withdraw(amountStroops: bigint): Promise<Settled<BuyerAccount>>;

  /**
   * Lets a channels contract lock this buyer's deposit, for reserves that the buyer signed. No
   * channel can open without it. Left out, the contract is the adapter's own.
   */
  approveModule(channelsContractId?: string): Promise<Settled<void>>;
  /** Ends that. Open channels still settle. */
  revokeModuleApproval(channelsContractId?: string): Promise<Settled<void>>;
  isModuleApproved(channelsContractId?: string): Promise<boolean>;
  /** Voids each signed reserve whose nonce is below `newFloor` and that no seller has opened yet. */
  bumpNonceFloor(newFloor: bigint): Promise<Settled<BuyerAccount>>;

  /** Signs for a new channel with a fresh ID. Nothing is sent. */
  signReserve(request: ReserveRequest): Promise<SignedReserveAuth>;
  signTopUp(request: TopUpRequest): Promise<SignedTopUpAuth>;
  signSpending(voucher: SpendingAuthFields): SignedSpendingAuth;
  /** Signs any other message with the same key, such as a request to a seller. */
  readonly signer: Ed25519Signer;

  openChannel(reserve: SignedReserveAuth): Promise<Settled<ChannelRecord>>;
  topUpChannel(topUp: SignedTopUpAuth): Promise<Settled<ChannelRecord>>;
  closeChannel(spending: SignedSpendingAuth): Promise<Settled<ChannelRecord>>;

  /** Buyer only. Starts the time the seller has left to settle. */
  requestClose(channelIdHex: string): Promise<Settled<ChannelRecord>>;
  /** Anyone. Refunds the whole reserve once that time, or the session, is over. */
  finalizeTimeoutClose(channelIdHex: string): Promise<Settled<ChannelRecord>>;
}

/** About 10 minutes. A signature that a seller never uses is worthless after it. */
export const DEFAULT_DEADLINE_LEDGERS = 120;

/** Share of a reserve that may be used or promised before the buyer signs for more. */
export const TOP_UP_THRESHOLD_BPS = 8_000n;
const BPS = 10_000n;

/**
 * The new total to sign for once 80% of a reserve is spoken for, or null while there is no need or
 * no room. `committedStroops` is what was spent plus the most that running turns may still cost.
 */
export function planTopUp(params: {
  reservedStroops: bigint;
  committedStroops: bigint;
  /** What the buyer's deposit still has free. */
  availableStroops: bigint;
  /** Least amount to add, so that a long session does not need a transaction for each turn. */
  stepStroops: bigint;
  maxReservedStroops: bigint;
}): bigint | null {
  const { reservedStroops, committedStroops } = params;
  if (committedStroops * BPS < reservedStroops * TOP_UP_THRESHOLD_BPS) return null;
  const roomy = (committedStroops * BPS + TOP_UP_THRESHOLD_BPS - 1n) / TOP_UP_THRESHOLD_BPS;
  const stepped = reservedStroops + params.stepStroops;
  const wanted = roomy > stepped ? roomy : stepped;
  const funded = reservedStroops + params.availableStroops;
  const limit = funded < params.maxReservedStroops ? funded : params.maxReservedStroops;
  const target = wanted < limit ? wanted : limit;
  return target > reservedStroops ? target : null;
}

/** The first ledger at which `finalizeTimeoutClose` works. */
export function refundLedger(channel: ChannelRecord, closeTimeoutLedgers: number): number {
  const expired = channel.expiryLedger + 1;
  if (channel.status !== "close_requested") return expired;
  return Math.min(expired, channel.closeRequestedLedger + closeTimeoutLedgers);
}

/** The signing half of an adapter, which is the same for every ledger. */
abstract class SigningAdapter {
  abstract readonly domain: WireDomain;
  abstract readonly address: string;
  abstract getLedger(): Promise<number>;
  abstract getConfig(): Promise<SettlementConfig>;
  abstract getBuyerAccount(buyer?: string): Promise<BuyerAccount | null>;

  constructor(readonly signer: Ed25519Signer) {}

  get signerPkHex(): string {
    return this.signer.publicKeyHex;
  }

  async signReserve(request: ReserveRequest): Promise<SignedReserveAuth> {
    if (request.seller === this.address) {
      throw new SettlementError("self_channel", "A buyer cannot open a channel to themselves");
    }
    const [ledger, config, account] = await Promise.all([
      this.getLedger(),
      this.getConfig(),
      this.getBuyerAccount(),
    ]);
    if (!account) {
      throw new SettlementError("buyer_not_found", `${this.address} has no deposit yet`);
    }
    this.requireCurrentKey(account);
    if (request.maxAmountStroops <= 0n) {
      throw new SettlementError("invalid_amount", "A reserve must be above zero");
    }
    if (request.maxAmountStroops > account.availableStroops) {
      throw new SettlementError(
        "insufficient_available",
        `The deposit has ${formatUsdc(account.availableStroops)} free, less than the ${formatUsdc(request.maxAmountStroops)} to reserve`,
      );
    }
    const ttl = request.sessionTtlLedgers ?? config.maxSessionTtlLedgers;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > config.maxSessionTtlLedgers) {
      throw new SettlementError(
        "invalid_ttl",
        `A session may last 1 to ${config.maxSessionTtlLedgers} ledgers, not ${ttl}`,
      );
    }
    const salt = randomBytes(CHANNEL_SALT_LEN);
    return signReserveAuth(this.signer, this.domain, {
      buyer: this.address,
      seller: request.seller,
      channelIdHex: computeChannelId(this.signerPkHex, request.seller, salt),
      channelSaltHex: salt.toString("hex"),
      maxAmountStroops: request.maxAmountStroops,
      deadlineLedger: ledger + (request.deadlineLedgers ?? DEFAULT_DEADLINE_LEDGERS),
      sessionTtlLedgers: ttl,
      reserveNonce: account.reserveNonceFloor,
    });
  }

  async signTopUp(request: TopUpRequest): Promise<SignedTopUpAuth> {
    const ledger = await this.getLedger();
    return signTopUpAuth(this.signer, this.domain, {
      channelIdHex: request.channelIdHex,
      newReservedStroops: request.newReservedStroops,
      deadlineLedger: ledger + (request.deadlineLedgers ?? DEFAULT_DEADLINE_LEDGERS),
      seller: request.seller,
    });
  }

  signSpending(voucher: SpendingAuthFields): SignedSpendingAuth {
    return signSpendingAuth(this.signer, this.domain, voucher);
  }

  protected requireCurrentKey(account: BuyerAccount): void {
    if (account.buyerPkHex === this.signerPkHex) return;
    throw new SettlementError(
      "signing_key_mismatch",
      `The deposit of ${account.buyer} is set to signing key ${account.buyerPkHex}, but this wallet signs with ${this.signerPkHex}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Contract arguments. A `#[contracttype]` struct is a map with its field names in ASCII order.
// ---------------------------------------------------------------------------

function structScVal(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((name) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val: fields[name] })),
  );
}

const addressScVal = (address: string): xdr.ScVal => Address.fromString(address).toScVal();
const u32ScVal = (value: number): xdr.ScVal => nativeToScVal(value, { type: "u32" });
const u64ScVal = (value: bigint): xdr.ScVal => new ScInt(value).toU64();
const i128ScVal = (value: bigint): xdr.ScVal => new ScInt(value).toI128();
const bytesScVal = (hex: string, length: number, label: string): xdr.ScVal =>
  nativeToScVal(Buffer.from(fromHex(hex, length, label)), { type: "bytes" });
const signatureScVal = (hex: string): xdr.ScVal => bytesScVal(hex, 64, "signature");

/** The salt is no part of it: `open_channel` takes that as an argument of its own. */
export function reserveScVal(auth: Omit<ReserveAuthFields, "channelSaltHex">): xdr.ScVal {
  return structScVal({
    buyer: addressScVal(auth.buyer),
    seller: addressScVal(auth.seller),
    channel_id: bytesScVal(auth.channelIdHex, 32, "channel_id"),
    max_amount_stroops: i128ScVal(auth.maxAmountStroops),
    deadline_ledger: u32ScVal(auth.deadlineLedger),
    session_ttl_ledgers: u32ScVal(auth.sessionTtlLedgers),
    reserve_nonce: u64ScVal(auth.reserveNonce),
  });
}

export function topUpScVal(auth: TopUpAuthFields): xdr.ScVal {
  return structScVal({
    channel_id: bytesScVal(auth.channelIdHex, 32, "channel_id"),
    new_reserved_stroops: i128ScVal(auth.newReservedStroops),
    deadline_ledger: u32ScVal(auth.deadlineLedger),
    seller: addressScVal(auth.seller),
  });
}

export function spendingScVal(auth: SpendingAuthFields): xdr.ScVal {
  return structScVal({
    channel_id: bytesScVal(auth.channelIdHex, 32, "channel_id"),
    seq: u64ScVal(auth.seq),
    cumulative_amount_stroops: i128ScVal(auth.cumulativeAmountStroops),
    usage_hash: bytesScVal(auth.usageHashHex, 32, "usage_hash"),
    receipt_hash: bytesScVal(auth.receiptHashHex, 32, "receipt_hash"),
  });
}

// ---------------------------------------------------------------------------
// Contract results
// ---------------------------------------------------------------------------

function fields(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    throw new SettlementError("rejected", `${label} has an unknown form; is this the right contract?`);
  }
  return value as Record<string, unknown>;
}

function field<T>(raw: Record<string, unknown>, name: string, read: (value: unknown) => T): T {
  if (raw[name] === undefined || raw[name] === null) {
    throw new SettlementError("rejected", `The contract's answer has no "${name}" field`);
  }
  return read(raw[name]);
}

const toHex = (value: unknown): string => Buffer.from(value as Uint8Array).toString("hex");
const toBig = (value: unknown): bigint => BigInt(value as bigint);

const CHANNEL_STATUSES: readonly ChannelStatus[] = ["active", "close_requested", "closed"];

function parseChannel(value: unknown): ChannelRecord {
  const raw = fields(value, "The channel");
  const status = CHANNEL_STATUSES[field(raw, "status", Number)];
  if (!status) throw new SettlementError("rejected", `Unknown channel status ${String(raw.status)}`);
  return {
    channelIdHex: field(raw, "channel_id", toHex),
    buyer: field(raw, "buyer", String),
    buyerPkHex: field(raw, "buyer_ed25519_pk", toHex),
    seller: field(raw, "seller", String),
    reservedStroops: field(raw, "reserved_stroops", toBig),
    highestSeq: field(raw, "highest_seq", toBig),
    status,
    openedLedger: field(raw, "opened_ledger", Number),
    expiryLedger: field(raw, "expiry_ledger", Number),
    closeRequestedLedger: field(raw, "close_requested_ledger", Number),
  };
}

function parseBuyer(value: unknown): BuyerAccount {
  const raw = fields(value, "The buyer account");
  return {
    buyer: field(raw, "buyer", String),
    buyerPkHex: field(raw, "buyer_ed25519_pk", toHex),
    availableStroops: field(raw, "available", toBig),
    lockedStroops: field(raw, "locked", toBig),
    totalDepositedStroops: field(raw, "total_deposited", toBig),
    totalSettledStroops: field(raw, "total_settled", toBig),
    totalWithdrawnStroops: field(raw, "total_withdrawn", toBig),
    activeChannels: field(raw, "active_channels", Number),
    reserveNonceFloor: field(raw, "reserve_nonce_floor", toBig),
  };
}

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

const CONTRACT_ERROR_NAMES = {
  "starcast-deposits": DEPOSITS_ERROR_NAMES,
  "starcast-channels": CHANNELS_ERROR_NAMES,
};

type ContractLabel = keyof typeof CONTRACT_ERROR_NAMES;

const ERROR_CODES: Partial<Record<string, SettlementErrorCode>> = {
  BuyerNotFound: "buyer_not_found",
  ChannelAlreadyExists: "channel_exists",
  ChannelExpired: "channel_expired",
  ChannelNotFound: "channel_not_found",
  CloseTimeoutActive: "timeout_active",
  DeadlinePassed: "deadline_passed",
  InsufficientAvailable: "insufficient_available",
  InvalidAmount: "invalid_amount",
  InvalidChannelId: "invalid_channel_id",
  InvalidChannelStatus: "channel_not_active",
  InvalidNonceFloor: "nonce_too_low",
  InvalidReserveAmount: "invalid_amount",
  InvalidSessionTtl: "invalid_ttl",
  InvalidSpentAmount: "invalid_amount",
  ModuleFrozen: "module_frozen",
  ModuleNotApprovedByBuyer: "module_not_approved",
  ModuleNotAuthorized: "wrong_contract",
  ReserveNonceTooLow: "nonce_too_low",
  SelfChannelNotAllowed: "self_channel",
  SellerMismatch: "not_authorized",
  SigningKeyMismatch: "signing_key_mismatch",
};

function toSettlementError(err: unknown): SettlementError {
  if (err instanceof SettlementError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (!(err instanceof SorobanCallError)) return new SettlementError("unavailable", message);
  if (err.outcome === "unknown") return new SettlementError("outcome_unknown", message, err.txHash);
  // Only the first line is the call's own error. The event log after it may name inner calls.
  const summary = message.split("\n", 1)[0];
  const known = err.codeName ? ERROR_CODES[err.codeName] : undefined;
  const code = known ?? (summary.includes("Error(Crypto") ? "bad_signature" : "rejected");
  return new SettlementError(code, summary, err.txHash);
}

// ---------------------------------------------------------------------------
// Soroban
// ---------------------------------------------------------------------------

/** Plain calls to the two contracts. */
export class StarcastV2ContractClient extends SorobanClient {
  constructor(overrides: Partial<NetworkConfig> = {}) {
    super(createNetworkConfig(overrides), CONTRACT_ERROR_NAMES);
  }

  read<T>(
    contractLabel: ContractLabel,
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    parser: (value: unknown) => T,
  ): Promise<T> {
    return this.simulateCall({ contractLabel, contractId, method, args, parser });
  }

  write<T>(
    contractLabel: ContractLabel,
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    signer: Keypair,
    parser: (value: unknown) => T,
  ): Promise<TxResult<T>> {
    return this.executeCall({ contractLabel, contractId, method, args, signer, parser });
  }
}

export interface SorobanV2SettlementOptions {
  /** Holds the deposit, authorizes each call and pays the network fees. */
  wallet: Keypair;
  /** `starcast-channels`. Never take it from a seller or a directory. */
  channelsContractId: string;
  /** `starcast-deposits`. Left out, the channels contract names it. */
  depositsContractId?: string;
  chain?: SettlementChain;
  network?: Partial<NetworkConfig>;
  client?: StarcastV2ContractClient;
}

export class SorobanV2SettlementAdapter extends SigningAdapter implements SettlementAdapter {
  readonly chain: SettlementChain;
  readonly domain: WireDomain;
  readonly address: string;
  readonly client: StarcastV2ContractClient;
  readonly #wallet: Keypair;
  readonly #channelsId: string;
  readonly #expectedDepositsId: string | null;
  #config: Promise<SettlementConfig> | null = null;
  /** Transactions of one account must go out one at a time, in the order of their sequence number. */
  #lastSend: Promise<unknown> = Promise.resolve();

  constructor(options: SorobanV2SettlementOptions) {
    super(Ed25519Signer.fromKeypair(options.wallet));
    for (const [name, id] of [
      ["starcast-channels", options.channelsContractId],
      ["starcast-deposits", options.depositsContractId],
    ] as const) {
      if (id !== undefined && !StrKey.isValidContract(id)) {
        throw new Error(`Invalid ${name} contract ID: expected a C... address.`);
      }
    }
    this.client = options.client ?? new StarcastV2ContractClient(options.network);
    this.chain = options.chain ?? "stellar-testnet";
    this.domain = createWireDomain(this.client.config.networkPassphrase, options.channelsContractId);
    this.address = options.wallet.publicKey();
    this.#wallet = options.wallet;
    this.#channelsId = options.channelsContractId;
    this.#expectedDepositsId = options.depositsContractId ?? null;
  }

  async getLedger(): Promise<number> {
    try {
      return await this.client.getLatestLedgerSequence();
    } catch (err) {
      throw toSettlementError(err);
    }
  }

  /**
   * Reads both contracts' settings once, and refuses a pair that does not belong together or that
   * pays in another token than this client.
   */
  getConfig(): Promise<SettlementConfig> {
    this.#config ??= this.#loadConfig().catch((err: unknown) => {
      this.#config = null;
      throw err;
    });
    return this.#config;
  }

  async #loadConfig(): Promise<SettlementConfig> {
    const channels = await this.#read("starcast-channels", this.#channelsId, "get_config", [], (v) => {
      const raw = fields(v, "The channels contract's config");
      return {
        depositsContractId: field(raw, "deposits_contract", String),
        protocolFeeBps: field(raw, "protocol_fee_bps", Number),
        closeTimeoutLedgers: field(raw, "close_timeout_ledgers", Number),
        maxSessionTtlLedgers: field(raw, "max_session_ttl_ledgers", Number),
      };
    });
    const depositsId = channels.depositsContractId;
    if (this.#expectedDepositsId && this.#expectedDepositsId !== depositsId) {
      throw new SettlementError(
        "wrong_contract",
        `Channels contract ${this.#channelsId} uses deposits contract ${depositsId}, not ${this.#expectedDepositsId}`,
      );
    }
    const tokenContractId = await this.#read(
      "starcast-deposits",
      depositsId,
      "get_config",
      [],
      (v) => field(fields(v, "The deposits contract's config"), "token", String),
    );
    const expected = this.client.config.tokenContractId;
    if (tokenContractId !== expected) {
      throw new SettlementError(
        "wrong_contract",
        `Deposits contract ${depositsId} holds token ${tokenContractId}, but this client pays in ${expected} (${this.client.config.assetCode})`,
      );
    }
    const authorized = await this.#read(
      "starcast-deposits",
      depositsId,
      "is_authorized_module",
      [addressScVal(this.#channelsId)],
      Boolean,
    );
    if (!authorized) {
      throw new SettlementError(
        "wrong_contract",
        `Deposits contract ${depositsId} has not activated channels contract ${this.#channelsId}`,
      );
    }
    return { ...channels, tokenContractId };
  }

  async getBuyerAccount(buyer = this.address): Promise<BuyerAccount | null> {
    const { depositsContractId } = await this.getConfig();
    return this.#readOrNull("buyer_not_found", () =>
      this.#read("starcast-deposits", depositsContractId, "get_buyer", [addressScVal(buyer)], parseBuyer),
    );
  }

  getChannel(channelIdHex: string): Promise<ChannelRecord | null> {
    return this.#readOrNull("channel_not_found", () =>
      this.#read(
        "starcast-channels",
        this.#channelsId,
        "get_channel",
        [bytesScVal(channelIdHex, 32, "channel_id")],
        parseChannel,
      ),
    );
  }

  async deposit(amountStroops: bigint): Promise<Settled<BuyerAccount>> {
    if (amountStroops <= 0n) throw new SettlementError("invalid_amount", "A deposit must be above zero");
    const { depositsContractId } = await this.getConfig();
    return this.#send(
      "starcast-deposits",
      depositsContractId,
      "deposit",
      [
        addressScVal(this.address),
        bytesScVal(this.signerPkHex, 32, "buyer_ed25519_pk"),
        i128ScVal(amountStroops),
      ],
      parseBuyer,
    );
  }

  async withdraw(amountStroops: bigint): Promise<Settled<BuyerAccount>> {
    if (amountStroops <= 0n) {
      throw new SettlementError("invalid_amount", "A withdrawal must be above zero");
    }
    const { depositsContractId } = await this.getConfig();
    return this.#send(
      "starcast-deposits",
      depositsContractId,
      "withdraw",
      [addressScVal(this.address), i128ScVal(amountStroops)],
      parseBuyer,
    );
  }

  approveModule(channelsContractId = this.#channelsId): Promise<Settled<void>> {
    return this.#sendApproval("approve_module", channelsContractId);
  }

  revokeModuleApproval(channelsContractId = this.#channelsId): Promise<Settled<void>> {
    return this.#sendApproval("revoke_module_approval", channelsContractId);
  }

  async #sendApproval(method: string, channelsContractId: string): Promise<Settled<void>> {
    const { depositsContractId } = await this.getConfig();
    const args = [addressScVal(this.address), addressScVal(channelsContractId)];
    return this.#send("starcast-deposits", depositsContractId, method, args, () => undefined);
  }

  async isModuleApproved(channelsContractId = this.#channelsId): Promise<boolean> {
    const { depositsContractId } = await this.getConfig();
    return this.#read(
      "starcast-deposits",
      depositsContractId,
      "is_module_approved",
      [addressScVal(this.address), addressScVal(channelsContractId)],
      (approved) => approved === true,
    );
  }

  async bumpNonceFloor(newFloor: bigint): Promise<Settled<BuyerAccount>> {
    const { depositsContractId } = await this.getConfig();
    return this.#send(
      "starcast-deposits",
      depositsContractId,
      "bump_nonce_floor",
      [addressScVal(this.address), u64ScVal(newFloor)],
      parseBuyer,
    );
  }

  openChannel(reserve: SignedReserveAuth): Promise<Settled<ChannelRecord>> {
    return this.#sendChannel("open_channel", [
      reserveScVal(reserve),
      bytesScVal(reserve.channelSaltHex, CHANNEL_SALT_LEN, "channel_salt"),
      signatureScVal(reserve.signatureHex),
    ]);
  }

  topUpChannel(topUp: SignedTopUpAuth): Promise<Settled<ChannelRecord>> {
    return this.#sendChannel("top_up_channel", [topUpScVal(topUp), signatureScVal(topUp.signatureHex)]);
  }

  closeChannel(spending: SignedSpendingAuth): Promise<Settled<ChannelRecord>> {
    return this.#sendChannel("close_channel", [
      spendingScVal(spending),
      signatureScVal(spending.signatureHex),
    ]);
  }

  requestClose(channelIdHex: string): Promise<Settled<ChannelRecord>> {
    return this.#sendChannel("request_close", [bytesScVal(channelIdHex, 32, "channel_id")]);
  }

  finalizeTimeoutClose(channelIdHex: string): Promise<Settled<ChannelRecord>> {
    return this.#sendChannel("finalize_timeout_close", [bytesScVal(channelIdHex, 32, "channel_id")]);
  }

  #sendChannel(method: string, args: xdr.ScVal[]): Promise<Settled<ChannelRecord>> {
    return this.#send("starcast-channels", this.#channelsId, method, args, parseChannel);
  }

  async #read<T>(
    label: ContractLabel,
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    parser: (value: unknown) => T,
  ): Promise<T> {
    try {
      return await this.client.read(label, contractId, method, args, parser);
    } catch (err) {
      throw toSettlementError(err);
    }
  }

  async #readOrNull<T>(missing: SettlementErrorCode, read: () => Promise<T>): Promise<T | null> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof SettlementError && err.code === missing) return null;
      throw err;
    }
  }

  #send<T>(
    label: ContractLabel,
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    parser: (value: unknown) => T,
  ): Promise<Settled<T>> {
    const run = async (): Promise<Settled<T>> => {
      try {
        const sent = await this.client.write(label, contractId, method, args, this.#wallet, parser);
        return { value: sent.value, txHash: sent.txHash };
      } catch (err) {
        throw toSettlementError(err);
      }
    };
    const sent = this.#lastSend.then(run, run);
    this.#lastSend = sent.catch(() => undefined);
    return sent;
  }
}

// ---------------------------------------------------------------------------
// In memory
// ---------------------------------------------------------------------------

export interface InMemoryV2LedgerOptions {
  domain: WireDomain;
  protocolFeeBps?: number;
  closeTimeoutLedgers?: number;
  maxSessionTtlLedgers?: number;
  startLedger?: number;
}

/** Both contracts in memory, with the checks of the real ones. Shared by the adapters of a test. */
export class InMemoryV2Ledger {
  readonly domain: WireDomain;
  readonly config: SettlementConfig;
  sequence: number;
  /** USDC paid out by address: to sellers, and to buyers who withdrew. */
  readonly payouts = new Map<string, bigint>();
  treasury = 0n;
  /** Set by the admin of the deposits contract. Blocks new locks, and nothing else. */
  isModuleFrozen = false;
  /** Buyers and the channels contracts they approved, as `buyer/contract`. */
  readonly #approvals = new Set<string>();
  readonly #buyers = new Map<string, BuyerAccount>();
  readonly #channels = new Map<string, ChannelRecord>();
  #transactions = 0;

  constructor(options: InMemoryV2LedgerOptions) {
    this.domain = options.domain;
    this.sequence = options.startLedger ?? 1_000;
    this.config = {
      depositsContractId: "in-memory",
      tokenContractId: "in-memory",
      protocolFeeBps: options.protocolFeeBps ?? 250,
      closeTimeoutLedgers: options.closeTimeoutLedgers ?? 180,
      maxSessionTtlLedgers: options.maxSessionTtlLedgers ?? 17_280,
    };
  }

  getBuyer(buyer: string): BuyerAccount | null {
    const account = this.#buyers.get(buyer);
    return account ? { ...account } : null;
  }

  getChannel(channelIdHex: string): ChannelRecord | null {
    const channel = this.#channels.get(channelIdHex);
    return channel ? { ...channel } : null;
  }

  deposit(buyer: string, buyerPkHex: string, amount: bigint): Settled<BuyerAccount> {
    if (amount <= 0n) throw new SettlementError("invalid_amount", "A deposit must be above zero");
    const account = this.#buyers.get(buyer) ?? {
      buyer,
      buyerPkHex,
      availableStroops: 0n,
      lockedStroops: 0n,
      totalDepositedStroops: 0n,
      totalSettledStroops: 0n,
      totalWithdrawnStroops: 0n,
      activeChannels: 0,
      reserveNonceFloor: 0n,
    };
    if (account.buyerPkHex !== buyerPkHex) {
      if (account.activeChannels > 0) {
        throw new SettlementError("signing_key_mismatch", "Open channels use another signing key");
      }
      account.buyerPkHex = buyerPkHex;
      // Reserves signed with the old key must not come back to life if the buyer returns to it.
      account.reserveNonceFloor += 1n;
    }
    account.availableStroops += amount;
    account.totalDepositedStroops += amount;
    return this.#saveBuyer(account);
  }

  withdraw(buyer: string, amount: bigint): Settled<BuyerAccount> {
    const account = this.#requireBuyer(buyer);
    if (amount <= 0n) throw new SettlementError("invalid_amount", "A withdrawal must be above zero");
    if (amount > account.availableStroops) {
      throw new SettlementError("insufficient_available", "Not enough available to withdraw");
    }
    account.availableStroops -= amount;
    account.totalWithdrawnStroops += amount;
    this.#pay(buyer, amount);
    return this.#saveBuyer(account);
  }

  setModuleApproval(buyer: string, channelsContractId: string, approved: boolean): Settled<void> {
    const key = `${buyer}/${channelsContractId}`;
    if (approved) this.#approvals.add(key);
    else this.#approvals.delete(key);
    return { value: undefined, txHash: this.#nextTxHash() };
  }

  isModuleApproved(buyer: string, channelsContractId: string): boolean {
    return this.#approvals.has(`${buyer}/${channelsContractId}`);
  }

  bumpNonceFloor(buyer: string, newFloor: bigint): Settled<BuyerAccount> {
    const account = this.#requireBuyer(buyer);
    if (newFloor <= account.reserveNonceFloor) {
      throw new SettlementError("nonce_too_low", `The nonce floor is ${account.reserveNonceFloor} already`);
    }
    account.reserveNonceFloor = newFloor;
    return this.#saveBuyer(account);
  }

  openChannel(caller: string, reserve: SignedReserveAuth): Settled<ChannelRecord> {
    if (reserve.seller !== caller) throw new SettlementError("not_authorized", "Not the seller");
    if (this.sequence > reserve.deadlineLedger) {
      throw new SettlementError("deadline_passed", "The reserve can no longer be opened");
    }
    if (
      reserve.sessionTtlLedgers < 1 ||
      reserve.sessionTtlLedgers > this.config.maxSessionTtlLedgers
    ) {
      throw new SettlementError("invalid_ttl", "The session length is not allowed");
    }
    if (reserve.maxAmountStroops <= 0n) {
      throw new SettlementError("invalid_amount", "A reserve must be above zero");
    }
    if (reserve.buyer === reserve.seller) {
      throw new SettlementError("self_channel", "A seller cannot be their own buyer");
    }
    if (this.#channels.has(reserve.channelIdHex)) {
      throw new SettlementError("channel_exists", "This channel ID is already in use");
    }
    const account = this.#requireBuyer(reserve.buyer);
    if (reserve.reserveNonce < account.reserveNonceFloor) {
      throw new SettlementError("nonce_too_low", "The buyer cancelled this reserve");
    }
    const salt = fromHex(reserve.channelSaltHex, CHANNEL_SALT_LEN, "channel_salt");
    if (computeChannelId(account.buyerPkHex, reserve.seller, salt) !== reserve.channelIdHex) {
      throw new SettlementError("invalid_channel_id", "The salt does not lead to this channel ID");
    }
    this.#requireAvailable(account, reserve.maxAmountStroops);
    if (!verifyReserveAuth(account.buyerPkHex, this.domain, reserve)) {
      throw new SettlementError("bad_signature", "The reserve signature is not valid");
    }
    if (!this.isModuleApproved(reserve.buyer, this.domain.channelsContractId)) {
      throw new SettlementError("module_not_approved", "The buyer has not approved this channels contract");
    }
    this.#lock(account, reserve.maxAmountStroops);
    account.activeChannels += 1;
    this.#saveBuyer(account);
    return this.#saveChannel({
      channelIdHex: reserve.channelIdHex,
      buyer: reserve.buyer,
      buyerPkHex: account.buyerPkHex,
      seller: reserve.seller,
      reservedStroops: reserve.maxAmountStroops,
      highestSeq: 0n,
      status: "active",
      openedLedger: this.sequence,
      expiryLedger: this.sequence + reserve.sessionTtlLedgers,
      closeRequestedLedger: 0,
    });
  }

  topUpChannel(caller: string, topUp: SignedTopUpAuth): Settled<ChannelRecord> {
    const channel = this.#requireOpen(topUp.channelIdHex);
    if (channel.seller !== caller || topUp.seller !== caller) {
      throw new SettlementError("not_authorized", "Not the seller");
    }
    if (channel.status !== "active") {
      throw new SettlementError("channel_not_active", "The channel is closing");
    }
    if (this.sequence > topUp.deadlineLedger) {
      throw new SettlementError("deadline_passed", "The top-up can no longer be used");
    }
    if (this.sequence > channel.expiryLedger) {
      throw new SettlementError("channel_expired", "The channel has expired");
    }
    const added = topUp.newReservedStroops - channel.reservedStroops;
    if (added <= 0n) throw new SettlementError("invalid_amount", "A top-up must raise the reserve");
    const account = this.#requireBuyer(channel.buyer);
    this.#requireAvailable(account, added);
    if (!verifyTopUpAuth(account.buyerPkHex, this.domain, topUp)) {
      throw new SettlementError("bad_signature", "The top-up signature is not valid");
    }
    this.#lock(account, added);
    this.#saveBuyer(account);
    channel.reservedStroops = topUp.newReservedStroops;
    return this.#saveChannel(channel);
  }

  closeChannel(caller: string, spending: SignedSpendingAuth): Settled<ChannelRecord> {
    const channel = this.#requireOpen(spending.channelIdHex);
    if (channel.seller !== caller) throw new SettlementError("not_authorized", "Not the seller");
    if (spending.seq <= channel.highestSeq) {
      throw new SettlementError("rejected", "Voucher numbers start at 1 and only rise");
    }
    const spent = spending.cumulativeAmountStroops;
    if (spent < 0n || spent > channel.reservedStroops) {
      throw new SettlementError("invalid_amount", "The voucher is above the reserve");
    }
    if (!verifySpendingAuth(channel.buyerPkHex, this.domain, spending)) {
      throw new SettlementError("bad_signature", "The voucher signature is not valid");
    }
    channel.highestSeq = spending.seq;
    return this.#release(channel, spent);
  }

  /** Seller only. Refunds the whole reserve of a channel on which nothing was spent. */
  cancelChannel(caller: string, channelIdHex: string): Settled<ChannelRecord> {
    const channel = this.#requireOpen(channelIdHex);
    if (channel.seller !== caller) throw new SettlementError("not_authorized", "Not the seller");
    return this.#release(channel, 0n);
  }

  requestClose(caller: string, channelIdHex: string): Settled<ChannelRecord> {
    const channel = this.#requireOpen(channelIdHex);
    if (channel.buyer !== caller) {
      throw new SettlementError("not_authorized", "Not this buyer's channel");
    }
    if (channel.status !== "active") {
      throw new SettlementError("channel_not_active", "The channel is already closing");
    }
    channel.status = "close_requested";
    channel.closeRequestedLedger = this.sequence;
    return this.#saveChannel(channel);
  }

  finalizeTimeoutClose(channelIdHex: string): Settled<ChannelRecord> {
    const channel = this.#requireOpen(channelIdHex);
    if (this.sequence < refundLedger(channel, this.config.closeTimeoutLedgers)) {
      throw new SettlementError("timeout_active", "The seller still has time to settle");
    }
    return this.#release(channel, 0n);
  }

  #requireBuyer(buyer: string): BuyerAccount {
    const account = this.getBuyer(buyer);
    if (!account) throw new SettlementError("buyer_not_found", "This buyer has no deposit");
    return account;
  }

  #requireOpen(channelIdHex: string): ChannelRecord {
    const channel = this.getChannel(channelIdHex);
    if (!channel) throw new SettlementError("channel_not_found", "No such channel");
    if (channel.status === "closed") {
      throw new SettlementError("channel_not_active", "The channel is closed");
    }
    return channel;
  }

  #requireAvailable(account: BuyerAccount, amount: bigint): void {
    if (account.availableStroops < amount) {
      throw new SettlementError("insufficient_available", "The buyer's deposit is too small");
    }
  }

  #lock(account: BuyerAccount, amount: bigint): void {
    if (this.isModuleFrozen) {
      throw new SettlementError("module_frozen", "The channels contract may lock nothing more");
    }
    account.availableStroops -= amount;
    account.lockedStroops += amount;
  }

  #pay(address: string, amount: bigint): void {
    this.payouts.set(address, (this.payouts.get(address) ?? 0n) + amount);
  }

  #release(channel: ChannelRecord, spent: bigint): Settled<ChannelRecord> {
    const account = this.#requireBuyer(channel.buyer);
    account.lockedStroops -= channel.reservedStroops;
    account.availableStroops += channel.reservedStroops - spent;
    account.totalSettledStroops += spent;
    account.activeChannels -= 1;
    this.#saveBuyer(account);
    const fee = (spent * BigInt(this.config.protocolFeeBps)) / BPS;
    this.treasury += fee;
    if (spent > 0n) this.#pay(channel.seller, spent - fee);
    channel.status = "closed";
    return this.#saveChannel(channel);
  }

  #saveBuyer(account: BuyerAccount): Settled<BuyerAccount> {
    const held = account.availableStroops + account.lockedStroops;
    const gone = account.totalSettledStroops + account.totalWithdrawnStroops;
    if (held + gone !== account.totalDepositedStroops) {
      throw new Error("The in-memory ledger lost track of a buyer's money");
    }
    this.#buyers.set(account.buyer, { ...account });
    return { value: account, txHash: this.#nextTxHash() };
  }

  #saveChannel(channel: ChannelRecord): Settled<ChannelRecord> {
    this.#channels.set(channel.channelIdHex, { ...channel });
    return { value: channel, txHash: this.#nextTxHash() };
  }

  #nextTxHash(): string {
    this.#transactions += 1;
    return this.#transactions.toString(16).padStart(64, "0");
  }
}

/** One wallet, buyer or seller, on an `InMemoryV2Ledger`. */
export class InMemoryV2SettlementAdapter extends SigningAdapter implements SettlementAdapter {
  readonly chain: SettlementChain;
  readonly domain: WireDomain;
  readonly address: string;

  constructor(
    readonly ledger: InMemoryV2Ledger,
    signer: Ed25519Signer,
    options: { address?: string; chain?: SettlementChain } = {},
  ) {
    super(signer);
    this.domain = ledger.domain;
    this.address = options.address ?? signer.stellarAddress;
    this.chain = options.chain ?? "stellar-testnet";
  }

  async getLedger(): Promise<number> {
    return this.ledger.sequence;
  }

  async getConfig(): Promise<SettlementConfig> {
    return this.ledger.config;
  }

  async getBuyerAccount(buyer = this.address): Promise<BuyerAccount | null> {
    return this.ledger.getBuyer(buyer);
  }

  async getChannel(channelIdHex: string): Promise<ChannelRecord | null> {
    return this.ledger.getChannel(channelIdHex);
  }

  async deposit(amountStroops: bigint): Promise<Settled<BuyerAccount>> {
    return this.ledger.deposit(this.address, this.signerPkHex, amountStroops);
  }

  async withdraw(amountStroops: bigint): Promise<Settled<BuyerAccount>> {
    return this.ledger.withdraw(this.address, amountStroops);
  }

  async approveModule(channelsContractId = this.domain.channelsContractId): Promise<Settled<void>> {
    return this.ledger.setModuleApproval(this.address, channelsContractId, true);
  }

  async revokeModuleApproval(channelsContractId = this.domain.channelsContractId): Promise<Settled<void>> {
    return this.ledger.setModuleApproval(this.address, channelsContractId, false);
  }

  async isModuleApproved(channelsContractId = this.domain.channelsContractId): Promise<boolean> {
    return this.ledger.isModuleApproved(this.address, channelsContractId);
  }

  async bumpNonceFloor(newFloor: bigint): Promise<Settled<BuyerAccount>> {
    return this.ledger.bumpNonceFloor(this.address, newFloor);
  }

  async openChannel(reserve: SignedReserveAuth): Promise<Settled<ChannelRecord>> {
    return this.ledger.openChannel(this.address, reserve);
  }

  async topUpChannel(topUp: SignedTopUpAuth): Promise<Settled<ChannelRecord>> {
    return this.ledger.topUpChannel(this.address, topUp);
  }

  async closeChannel(spending: SignedSpendingAuth): Promise<Settled<ChannelRecord>> {
    return this.ledger.closeChannel(this.address, spending);
  }

  async requestClose(channelIdHex: string): Promise<Settled<ChannelRecord>> {
    return this.ledger.requestClose(this.address, channelIdHex);
  }

  async finalizeTimeoutClose(channelIdHex: string): Promise<Settled<ChannelRecord>> {
    return this.ledger.finalizeTimeoutClose(channelIdHex);
  }
}
