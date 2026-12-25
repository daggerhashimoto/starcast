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
  type Settled,
  type SettlementAdapter,
  SettlementError,
  type SettlementErrorCode,
  closeOutcome,
} from "./settlement.js";
import {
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
const TX_TIMEOUT_SEC = 60;
/** A little past the transaction's own deadline, after which it can no longer land. */
const CONFIRM_TIMEOUT_MS = (TX_TIMEOUT_SEC + 15) * 1_000;
const POLL_INTERVAL_MS = 1_000;
const MAX_BUSY_RETRIES = 5;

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
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export interface SorobanSettlementOptions {
  chain: SettlementChain;
  rpcUrl: string;
  networkPassphrase: string;
  channelsContractId: string;
  depositsContractId: string;
  /** Stellar secret of the seller account. It authorizes every call and pays the network fees. */
  sellerSecret: string;
}

export class SorobanSettlementAdapter implements SettlementAdapter {
  readonly chain: SettlementChain;
  readonly domain: WireDomain;
  readonly sellerAddress: string;
  readonly #options: SorobanSettlementOptions;
  readonly #server: rpc.Server;
  readonly #seller: Keypair;
  /** Transactions of one account must go out one at a time, in the order of their sequence number. */
  #lastSend: Promise<unknown> = Promise.resolve();

  constructor(options: SorobanSettlementOptions) {
    this.#options = options;
    this.#seller = Keypair.fromSecret(options.sellerSecret.trim());
    this.chain = options.chain;
    this.domain = createWireDomain(options.networkPassphrase, options.channelsContractId);
    this.sellerAddress = this.#seller.publicKey();
    this.#server = new rpc.Server(options.rpcUrl, {
      allowHttp: classifyHost(new URL(options.rpcUrl).hostname) === "local",
    });
  }

  async getLedger(): Promise<number> {
    try {
      return (await this.#server.getLatestLedger()).sequence;
    } catch (err) {
      throw new SettlementError("unavailable", `Soroban RPC did not answer: ${errorText(err)}`);
    }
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

  async openChannel(reserve: SignedReserveAuth): Promise<Settled<ChannelRecord>> {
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
    const txHash = await this.#send("open_channel", [
      reserveScVal(reserve),
      signatureScVal(reserve.signatureHex),
    ]);
    return { value: await this.#requireChannel(reserve.channelIdHex), txHash };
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
    return { value: await this.#requireChannel(topUp.channelIdHex), txHash };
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
    const txHash = await this.#send("cancel_channel", [bytesScVal(channelIdHex, 32, "channel_id")]);
    return { value: undefined, txHash };
  }

  async #requireChannel(channelIdHex: string): Promise<ChannelRecord> {
    const record = await this.getChannel(channelIdHex);
    if (!record) throw new SettlementError("channel_not_found", "The ledger has no such channel");
    return record;
  }

  #transaction(source: Account, contractId: string, method: string, args: xdr.ScVal[]) {
    return new TransactionBuilder(source, {
      fee: MAX_FEE_PER_OPERATION,
      networkPassphrase: this.#options.networkPassphrase,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(TX_TIMEOUT_SEC)
      .build();
  }

  async #read(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    missing: SettlementErrorCode,
  ): Promise<unknown> {
    const tx = this.#transaction(new Account(this.sellerAddress, "0"), contractId, method, args);
    const simulated = await this.#simulate(tx, method);
    if (rpc.Api.isSimulationError(simulated)) {
      const fromDeposits = contractId === this.#options.depositsContractId;
      const error = contractError(simulated.error, method, fromDeposits ? "deposits" : "channels");
      if (error.code === missing) return null;
      throw error;
    }
    return simulated.result ? (scValToNative(simulated.result.retval) ?? null) : null;
  }

  async #simulate(tx: ReturnType<TransactionBuilder["build"]>, method: string) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#server.simulateTransaction(tx);
      } catch (err) {
        // Testnet RPC answers -32004 "preflight queue full" when it is busy.
        if (attempt === MAX_BUSY_RETRIES) {
          throw new SettlementError("unavailable", `${method} could not be simulated: ${errorText(err)}`);
        }
        await sleep(500 * 2 ** attempt);
      }
    }
  }

  #send(method: string, args: xdr.ScVal[]): Promise<string> {
    const sent = this.#lastSend.then(
      () => this.#sendNow(method, args),
      () => this.#sendNow(method, args),
    );
    this.#lastSend = sent;
    return sent;
  }

  async #sendNow(method: string, args: xdr.ScVal[]): Promise<string> {
    let source: Account;
    try {
      source = await this.#server.getAccount(this.sellerAddress);
    } catch (err) {
      throw new SettlementError(
        "unavailable",
        `Could not load seller account ${this.sellerAddress}; it needs some XLM for fees: ${errorText(err)}`,
      );
    }
    const draft = this.#transaction(source, this.#options.channelsContractId, method, args);
    const simulated = await this.#simulate(draft, method);
    if (rpc.Api.isSimulationError(simulated)) throw contractError(simulated.error, method, "channels");
    if (rpc.Api.isSimulationRestore(simulated)) {
      throw new SettlementError("rejected", `${method} needs archived ledger entries restored first`);
    }

    const tx = rpc.assembleTransaction(draft, simulated).build();
    tx.sign(this.#seller);
    const txHash = bytesToHex(tx.hash());
    for (let attempt = 0; ; attempt++) {
      let status: string;
      try {
        status = (await this.#server.sendTransaction(tx)).status;
      } catch {
        // It may have arrived all the same. The ledger tells below.
        break;
      }
      if (status === "ERROR") throw new SettlementError("rejected", `${method} was refused`, txHash);
      if (status !== "TRY_AGAIN_LATER") break;
      if (attempt === MAX_BUSY_RETRIES) {
        throw new SettlementError("unavailable", `The network is busy, ${method} was not sent`, txHash);
      }
      await sleep(1_000 * 2 ** attempt);
    }
    await this.#confirm(method, txHash);
    return txHash;
  }

  async #confirm(method: string, txHash: string): Promise<void> {
    const giveUpAt = Date.now() + CONFIRM_TIMEOUT_MS;
    while (Date.now() < giveUpAt) {
      const result = await this.#server.getTransaction(txHash).catch(() => null);
      if (result?.status === rpc.Api.GetTransactionStatus.SUCCESS) return;
      if (result?.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new SettlementError("rejected", `${method} failed on the ledger`, txHash);
      }
      await sleep(POLL_INTERVAL_MS);
    }
    throw new SettlementError("unavailable", `${method} was sent but not confirmed in time`, txHash);
  }
}

/** Codes of `DepositsError` in `contracts/starcast-deposits`. */
const DEPOSITS_ERRORS: Record<number, SettlementErrorCode> = { 5: "buyer_not_found" };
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
