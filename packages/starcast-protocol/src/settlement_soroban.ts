/** `SettlementAdapter` on the `starcast-channels` and `starcast-deposits` contracts. */

import {
  Account,
  Address,
  Contract,
  Keypair,
  ScInt,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { bytesToHex, hexToBytes } from "./bytes.js";
import type { SettlementChain } from "./manifest.js";
import { classifyHost } from "./net_guard.js";
import {
  type BuyerAccount,
  type ChannelRecord,
  type ChannelStatus,
  type CloseOutcome,
  type OpenOptions,
  type Settled,
  type SettlementAdapter,
  SettlementError,
  type SettlementErrorCode,
  closeOutcome,
} from "./settlement.js";
import {
  CHANNEL_SALT_LEN,
  type ReserveAuthFields,
  type SignedReserveAuth,
  type SignedSpendingAuth,
  type SignedTopUpAuth,
  type SpendingAuthFields,
  type TopUpAuthFields,
  type WireDomain,
  createWireDomain,
} from "./wire.js";

/** Most we offer to pay per operation, in stroops of XLM. The network charges the going rate. */
const MAX_FEE_PER_OPERATION = "100000";
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const DEFAULT_TX_DEADLINE_MS = 60_000;
/** How long before the deadline a transaction expires, so that its fate is known by then. */
const MAX_CONFIRM_MARGIN_MS = 15_000;
/** Validity of a transaction that is only simulated. */
const SIMULATION_VALIDITY_MS = 60_000;
const POLL_INTERVAL_MS = 1_000;
const MAX_BUSY_RETRIES = 5;
/** How long an RPC server may take to show what a confirmed transaction did. */
const READ_AFTER_CONFIRM_MS = 4_000;
const READ_AGAIN_MS = 500;

// ---------------------------------------------------------------------------
// Contract arguments. A `#[contracttype]` struct is a map with its field names in ASCII order.
// ---------------------------------------------------------------------------

function structScVal(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((name) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val: fields[name]! })),
  );
}

const addressScVal = (address: string) => Address.fromString(address).toScVal();
const u32ScVal = (value: number) => nativeToScVal(value, { type: "u32" });
const u64ScVal = (value: bigint) => new ScInt(value).toU64();
const i128ScVal = (value: bigint) => new ScInt(value).toI128();
const bytesScVal = (hex: string, length: number, label: string) =>
  nativeToScVal(Buffer.from(hexToBytes(hex, length, label)), { type: "bytes" });

export function reserveScVal(auth: ReserveAuthFields): xdr.ScVal {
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

const signatureScVal = (hex: string) => bytesScVal(hex, 64, "signature");

// ---------------------------------------------------------------------------
// Contract results
// ---------------------------------------------------------------------------

type NativeStruct = Record<string, unknown>;
type SignedTransaction = ReturnType<TransactionBuilder["build"]>;

const CHANNEL_STATUSES: readonly ChannelStatus[] = ["active", "close_requested", "closed"];

export function readChannelRecord(value: unknown): ChannelRecord {
  const raw = value as NativeStruct;
  const status = CHANNEL_STATUSES[Number(raw.status)];
  if (!status) throw new SettlementError("rejected", `Unknown channel status ${String(raw.status)}`);
  return {
    channelIdHex: bytesToHex(raw.channel_id as Uint8Array),
    buyer: String(raw.buyer),
    buyerPkHex: bytesToHex(raw.buyer_ed25519_pk as Uint8Array),
    seller: String(raw.seller),
    reservedStroops: BigInt(raw.reserved_stroops as bigint),
    status,
    openedLedger: Number(raw.opened_ledger),
    expiryLedger: Number(raw.expiry_ledger),
    highestSeq: BigInt(raw.highest_seq as bigint),
    closeRequestedLedger: Number(raw.close_requested_ledger) || null,
  };
}

function readBuyerAccount(value: unknown): BuyerAccount {
  const raw = value as NativeStruct;
  return {
    buyer: String(raw.buyer),
    buyerPkHex: bytesToHex(raw.buyer_ed25519_pk as Uint8Array),
    availableStroops: BigInt(raw.available as bigint),
    lockedStroops: BigInt(raw.locked as bigint),
    activeChannels: Number(raw.active_channels),
    reserveNonceFloor: BigInt(raw.reserve_nonce_floor as bigint),
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// RPC failures
// ---------------------------------------------------------------------------

/** The SDK throws a JSON-RPC error as the plain object the server sent. */
interface JsonRpcError {
  code: number;
  message?: string;
}

function isJsonRpcError(err: unknown): err is JsonRpcError {
  return !(err instanceof Error) && typeof (err as JsonRpcError | null)?.code === "number";
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return isJsonRpcError(err) ? `${err.message ?? "RPC error"} (${err.code})` : String(err);
}

/**
 * - `final`: the server understood the call and refused it. Asking again changes nothing.
 * - `endpoint`: this server is of no use, but another one may be.
 * - `transient`: busy, too slow or not reachable right now.
 */
function rpcFailure(err: unknown): "final" | "endpoint" | "transient" {
  if (isJsonRpcError(err)) {
    // -32004 is "preflight queue full". JSON-RPC leaves this whole range to the server's own state.
    if (err.code >= -32_099 && err.code <= -32_000) return "transient";
    return err.code === -32_603 ? "endpoint" : "final"; // -32603 is an internal error
  }
  const status = (err as { response?: { status?: number } } | null)?.response?.status;
  if (status === undefined) return "transient"; // timed out, refused, or cut off half way
  return status === 408 || status === 429 || status >= 500 ? "transient" : "endpoint";
}

/** The SDK's own timeout is per call; this one also ends a call when the time for all of them is up. */
async function within<T>(answer: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("no answer in time")), Math.max(ms, 0));
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export interface SorobanSettlementOptions {
  chain: SettlementChain;
  rpcUrl: string;
  /** Used in this order when the RPC server before does not answer. */
  fallbackRpcUrls?: string[];
  /** Longest wait for one answer from an RPC server. */
  rpcTimeoutMs?: number;
  /**
   * Longest time for one transaction, from the start of its turn to its confirmation. The next one
   * waits for it, so this also bounds how long a hung RPC server can hold up the others.
   */
  txDeadlineMs?: number;
  networkPassphrase: string;
  channelsContractId: string;
  depositsContractId: string;
  /**
   * Stellar secret of the seller account. It authorizes every call and pays the network fees. For
   * `requestClose` it has to be the buyer's.
   */
  sellerSecret: string;
}

export class SorobanSettlementAdapter implements SettlementAdapter {
  readonly chain: SettlementChain;
  readonly domain: WireDomain;
  readonly sellerAddress: string;
  readonly #options: SorobanSettlementOptions;
  readonly #servers: rpc.Server[];
  /** Index of the server that answered last. */
  #answering = 0;
  readonly #txDeadlineMs: number;
  readonly #seller: Keypair;
  /** Transactions of one account must go out one at a time, in the order of their sequence number. */
  #lastSend: Promise<unknown> = Promise.resolve();
  /** The highest sequence number that the ledger showed as used. An RPC server may lag behind it. */
  #usedSequence = 0n;

  constructor(options: SorobanSettlementOptions) {
    this.#options = options;
    this.#seller = Keypair.fromSecret(options.sellerSecret.trim());
    this.chain = options.chain;
    this.domain = createWireDomain(options.networkPassphrase, options.channelsContractId);
    this.sellerAddress = this.#seller.publicKey();
    this.#txDeadlineMs = options.txDeadlineMs ?? DEFAULT_TX_DEADLINE_MS;
    this.#servers = [options.rpcUrl, ...(options.fallbackRpcUrls ?? [])].map(
      (url) =>
        new rpc.Server(url, {
          allowHttp: classifyHost(new URL(url).hostname) === "local",
          timeout: options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
        }),
    );
  }

  async getLedger(): Promise<number> {
    return (await this.#ask("The latest ledger", (server) => server.getLatestLedger())).sequence;
  }

  async getBuyer(buyer: string): Promise<BuyerAccount | null> {
    const value = await this.#read(
      this.#options.depositsContractId,
      "get_buyer",
      [addressScVal(buyer)],
      "buyer_not_found",
    );
    return value ? readBuyerAccount(value) : null;
  }

  async getChannel(channelIdHex: string): Promise<ChannelRecord | null> {
    const value = await this.#read(
      this.#options.channelsContractId,
      "get_channel",
      [bytesScVal(channelIdHex, 32, "channel_id")],
      "channel_not_found",
    );
    return value ? readChannelRecord(value) : null;
  }

  async openChannel(
    reserve: SignedReserveAuth,
    options: OpenOptions = {},
  ): Promise<Settled<ChannelRecord>> {
    const existing = await this.getChannel(reserve.channelIdHex);
    if (existing) {
      const ours =
        existing.status === "active" &&
        existing.buyer === reserve.buyer &&
        existing.seller === reserve.seller &&
        existing.reservedStroops >= reserve.maxAmountStroops;
      if (ours) return { value: existing, txHash: null };
      throw new SettlementError("channel_exists", "This channel ID is already in use");
    }
    const txHash = await this.#send(
      "open_channel",
      [
        reserveScVal(reserve),
        bytesScVal(reserve.channelSaltHex, CHANNEL_SALT_LEN, "channel_salt"),
        signatureScVal(reserve.signatureHex),
      ],
      options.signal,
    );
    return { value: await this.#readConfirmed(reserve.channelIdHex, txHash), txHash };
  }

  async topUpChannel(topUp: SignedTopUpAuth): Promise<Settled<ChannelRecord>> {
    const existing = await this.#requireChannel(topUp.channelIdHex);
    if (existing.reservedStroops >= topUp.newReservedStroops) {
      return { value: existing, txHash: null };
    }
    const txHash = await this.#send("top_up_channel", [
      topUpScVal(topUp),
      signatureScVal(topUp.signatureHex),
    ]);
    const value = await this.#readConfirmed(topUp.channelIdHex, txHash, topUp.newReservedStroops);
    return { value, txHash };
  }

  async closeChannel(spending: SignedSpendingAuth): Promise<Settled<CloseOutcome>> {
    const record = await this.#requireChannel(spending.channelIdHex);
    if (record.status === "closed") {
      return { value: closeOutcome(record, spending.seq), txHash: null };
    }
    const txHash = await this.#send("close_channel", [
      spendingScVal(spending),
      signatureScVal(spending.signatureHex),
    ]);
    return { value: "settled", txHash };
  }

  async cancelChannel(channelIdHex: string): Promise<Settled<void>> {
    if ((await this.#requireChannel(channelIdHex)).status === "closed") {
      return { value: undefined, txHash: null };
    }
    return this.#sendForChannel("cancel_channel", channelIdHex);
  }

  async isModuleApproved(buyer: string): Promise<boolean> {
    const { depositsContractId, channelsContractId } = this.#options;
    const args = [addressScVal(buyer), addressScVal(channelsContractId)];
    return (await this.#read(depositsContractId, "is_module_approved", args, "buyer_not_found")) === true;
  }

  async requestClose(channelIdHex: string): Promise<Settled<void>> {
    if ((await this.#requireChannel(channelIdHex)).status !== "active") {
      return { value: undefined, txHash: null };
    }
    return this.#sendForChannel("request_close", channelIdHex);
  }

  async finalizeTimeoutClose(channelIdHex: string): Promise<Settled<void>> {
    if ((await this.#requireChannel(channelIdHex)).status === "closed") {
      return { value: undefined, txHash: null };
    }
    return this.#sendForChannel("finalize_timeout_close", channelIdHex);
  }

  async #sendForChannel(method: string, channelIdHex: string): Promise<Settled<void>> {
    const txHash = await this.#send(method, [bytesScVal(channelIdHex, 32, "channel_id")]);
    return { value: undefined, txHash };
  }

  async #requireChannel(channelIdHex: string): Promise<ChannelRecord> {
    const record = await this.getChannel(channelIdHex);
    if (!record) throw new SettlementError("channel_not_found", "The ledger has no such channel");
    return record;
  }

  /** Reads what a confirmed transaction wrote. The server asked may be a few ledgers behind. */
  async #readConfirmed(channelIdHex: string, txHash: string, reserved = 0n): Promise<ChannelRecord> {
    const giveUpAt = Date.now() + READ_AFTER_CONFIRM_MS;
    for (;;) {
      const record = await this.getChannel(channelIdHex);
      if (record && record.reservedStroops >= reserved) return record;
      if (Date.now() >= giveUpAt) {
        const message = "The transaction is confirmed, but the RPC server does not show its result yet";
        throw new SettlementError("unavailable", message, txHash);
      }
      await sleep(READ_AGAIN_MS);
    }
  }

  /**
   * Asks the RPC servers one after another, first the one that answered last. Waits a little longer
   * after each full round, and never past `giveUpAt`.
   */
  async #ask<T>(
    what: string,
    ask: (server: rpc.Server) => Promise<T>,
    giveUpAt = Date.now() + this.#txDeadlineMs,
  ): Promise<T> {
    const count = this.#servers.length;
    const first = this.#answering;
    for (let tries = 1; ; tries++) {
      const index = (first + tries - 1) % count;
      try {
        const answer = await within(ask(this.#servers[index]!), giveUpAt - Date.now());
        this.#answering = index;
        return answer;
      } catch (err) {
        const failure = rpcFailure(err);
        const message = `${what} could not be had from Soroban RPC: ${errorText(err)}`;
        if (failure === "final") throw new SettlementError("rejected", message);
        const rounds = Math.floor(tries / count);
        const pause = tries % count === 0 ? 500 * 2 ** (rounds - 1) : 0;
        if (
          (failure === "endpoint" && rounds > 0) ||
          rounds > MAX_BUSY_RETRIES ||
          Date.now() + pause >= giveUpAt
        ) {
          throw new SettlementError("unavailable", message);
        }
        await sleep(pause);
      }
    }
  }

  #transaction(
    source: Account,
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    validUntilUnix: number,
  ) {
    return new TransactionBuilder(source, {
      fee: MAX_FEE_PER_OPERATION,
      networkPassphrase: this.#options.networkPassphrase,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimebounds(0, validUntilUnix)
      .build();
  }

  async #read(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    missing: SettlementErrorCode,
  ): Promise<unknown> {
    const validUntil = Math.floor((Date.now() + SIMULATION_VALIDITY_MS) / 1_000);
    const source = new Account(this.sellerAddress, "0");
    const tx = this.#transaction(source, contractId, method, args, validUntil);
    const simulated = await this.#ask(method, (server) => server.simulateTransaction(tx));
    if (rpc.Api.isSimulationError(simulated)) {
      const fromDeposits = contractId === this.#options.depositsContractId;
      const error = contractError(simulated.error, method, fromDeposits ? "deposits" : "channels");
      if (error.code === missing) return null;
      throw error;
    }
    return simulated.result ? (scValToNative(simulated.result.retval) ?? null) : null;
  }

  /** `signal` drops the call as long as nothing is sent. */
  #send(method: string, args: xdr.ScVal[], signal?: AbortSignal): Promise<string> {
    const run = () => this.#sendNow(method, args, signal);
    const sent = this.#lastSend.then(run, run);
    this.#lastSend = sent;
    return sent;
  }

  async #sendNow(method: string, args: xdr.ScVal[], signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const giveUpAt = Date.now() + this.#txDeadlineMs;
    // The next transaction reuses this one's sequence number if it does not land, so by the time we
    // give up on it, it must have expired.
    const margin = Math.min(MAX_CONFIRM_MARGIN_MS, this.#txDeadlineMs / 4);
    const validUntilUnix = Math.floor((giveUpAt - margin) / 1_000);
    const validUntil = validUntilUnix * 1_000;

    const source = await this.#sellerAccount(validUntil);
    const channels = this.#options.channelsContractId;
    const draft = this.#transaction(source, channels, method, args, validUntilUnix);
    const simulated = await this.#ask(method, (server) => server.simulateTransaction(draft), validUntil);
    if (rpc.Api.isSimulationError(simulated)) throw contractError(simulated.error, method, "channels");
    if (rpc.Api.isSimulationRestore(simulated)) {
      throw new SettlementError("rejected", `${method} needs archived ledger entries restored first`);
    }

    const tx = rpc.assembleTransaction(draft, simulated).build();
    tx.sign(this.#seller);
    const txHash = bytesToHex(tx.hash());
    signal?.throwIfAborted();
    await this.#submit(method, tx, txHash, validUntil);
    await this.#confirm(method, tx, txHash, giveUpAt);
    return txHash;
  }

  /** Not `server.getAccount`, which reports a dead RPC server as a missing account. */
  async #sellerAccount(giveUpAt: number): Promise<Account> {
    const accountId = this.#seller.xdrPublicKey();
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
    const what = `Seller account ${this.sellerAddress}`;
    const { entries } = await this.#ask(what, (server) => server.getLedgerEntries(key), giveUpAt);
    const entry = entries[0]?.val;
    if (entry?.type !== "account") {
      throw new SettlementError("unavailable", `${what} does not exist; it needs some XLM for fees`);
    }
    const shown = BigInt(entry.value.seqNum);
    return new Account(this.sellerAddress, (shown > this.#usedSequence ? shown : this.#usedSequence).toString());
  }

  /**
   * Sends one signed transaction until a server takes it. To send the same one twice is harmless:
   * its sequence number is good for one. Returns when it is, or may be, on its way to the ledger.
   */
  async #submit(method: string, tx: SignedTransaction, txHash: string, giveUpAt: number): Promise<void> {
    /** A server got it, or may have, and did not say what became of it. */
    let unsure = false;
    const send = async (server: rpc.Server) => {
      const before = unsure;
      unsure = true;
      try {
        const { status, errorResult } = await server.sendTransaction(tx);
        unsure = before;
        return { status, reason: errorResult?.result.type };
      } catch (err) {
        if (isJsonRpcError(err)) unsure = before;
        throw err;
      }
    };
    for (let attempt = 0; ; attempt++) {
      let status: string;
      let reason: string | undefined;
      try {
        ({ status, reason } = await this.#ask(method, send, giveUpAt));
      } catch (err) {
        // The ledger tells whether it arrived all the same.
        if (unsure) return;
        throw err;
      }
      // After it landed, a second copy is refused for its used sequence number.
      if (status === "ERROR" && !unsure) {
        // Some server lags behind, or the account is used elsewhere too. A new transaction may do.
        if (reason === "txBadSeq") {
          throw new SettlementError("unavailable", `${method} was sent with a wrong sequence number`, txHash);
        }
        throw new SettlementError("rejected", `${method} was refused${reason ? `: ${reason}` : ""}`, txHash);
      }
      if (status !== "TRY_AGAIN_LATER") return;
      const pause = 1_000 * 2 ** attempt;
      if (attempt === MAX_BUSY_RETRIES || Date.now() + pause >= giveUpAt) {
        if (unsure) return;
        throw new SettlementError("unavailable", `The network is busy, ${method} was not sent`, txHash);
      }
      await sleep(pause);
    }
  }

  async #confirm(method: string, tx: SignedTransaction, txHash: string, giveUpAt: number): Promise<void> {
    const { SUCCESS, FAILED } = rpc.Api.GetTransactionStatus;
    while (Date.now() < giveUpAt) {
      const result = await this.#ask(method, (server) => server.getTransaction(txHash), giveUpAt).catch(
        () => null,
      );
      if (result?.status === SUCCESS || result?.status === FAILED) {
        const used = BigInt(tx.sequence);
        if (used > this.#usedSequence) this.#usedSequence = used;
        if (result.status === SUCCESS) return;
        throw new SettlementError("rejected", `${method} failed on the ledger`, txHash);
      }
      await sleep(Math.min(POLL_INTERVAL_MS, Math.max(giveUpAt - Date.now(), 0)));
    }
    throw new SettlementError("unavailable", `${method} was sent but not confirmed in time`, txHash);
  }
}

/** Codes of `DepositsError` in `contracts/starcast-deposits`. */
const DEPOSITS_ERRORS: Record<number, SettlementErrorCode> = {
  5: "buyer_not_found",
  24: "module_frozen",
  25: "module_not_approved",
};
/** Codes of `ChannelsError` in `contracts/starcast-channels`. */
const CHANNELS_ERRORS: Record<number, SettlementErrorCode> = {
  4: "invalid_amount",
  5: "invalid_ttl",
  6: "deadline_passed",
  7: "self_channel",
  8: "channel_exists",
  9: "buyer_not_found",
  10: "nonce_too_low",
  11: "insufficient_available",
  12: "channel_not_found",
  13: "channel_not_active",
  14: "channel_expired",
  15: "not_authorized",
  17: "invalid_amount",
  21: "unavailable",
  22: "payout_refused",
  23: "invalid_channel_id",
  24: "module_not_approved",
  25: "module_frozen",
};

/** Only the first line is the call's own error. The event log after it may name inner calls. */
export function contractError(
  detail: string,
  method: string,
  contract: "deposits" | "channels",
): SettlementError {
  const summary = detail.split("\n", 1)[0]!;
  const number = Number(/Error\(Contract, #(\d+)\)/.exec(summary)?.[1]);
  const known = (contract === "deposits" ? DEPOSITS_ERRORS : CHANNELS_ERRORS)[number];
  const code = known ?? (summary.includes("Error(Crypto") ? "bad_signature" : "rejected");
  return new SettlementError(code, `${method} was refused: ${summary}`);
}
