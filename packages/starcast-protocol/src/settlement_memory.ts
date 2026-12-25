/**
 * The deposits and channels contracts in memory, with the checks of the real ones. It backs tests
 * and local development, where no ledger is wanted.
 */

import type { SettlementChain } from "./manifest.js";
import {
  type BuyerAccount,
  type ChannelRecord,
  type CloseOutcome,
  type OpenOptions,
  type Settled,
  type SettlementAdapter,
  SettlementError,
  closeOutcome,
} from "./settlement.js";
import {
  type SignedReserveAuth,
  type SignedSpendingAuth,
  type SignedTopUpAuth,
  type WireDomain,
  hasOwnChannelId,
  verifyReserveAuth,
  verifySpendingAuth,
  verifyTopUpAuth,
} from "./wire.js";

export interface InMemoryLedgerOptions {
  domain: WireDomain;
  protocolFeeBps?: number;
  closeTimeoutLedgers?: number;
  maxSessionTtlLedgers?: number;
  startLedger?: number;
}

interface Buyer extends BuyerAccount {
  totalDeposited: bigint;
  totalSettled: bigint;
  totalWithdrawn: bigint;
}

export class InMemoryLedger {
  readonly domain: WireDomain;
  sequence: number;
  /** USDC paid out so far, by address. */
  readonly payouts = new Map<string, bigint>();
  treasury = 0n;
  /** Set when the channels contract may not lock deposits any more. */
  moduleFrozen = false;
  readonly #feeBps: bigint;
  readonly #closeTimeout: number;
  readonly #maxTtl: number;
  readonly #buyers = new Map<string, Buyer>();
  readonly #channels = new Map<string, ChannelRecord>();
  /** Buyers who took back their approval. A real wallet approves the contract along with its first deposit. */
  readonly #unapproved = new Set<string>();
  #transactions = 0;

  constructor(options: InMemoryLedgerOptions) {
    this.domain = options.domain;
    this.sequence = options.startLedger ?? 1_000;
    this.#feeBps = BigInt(options.protocolFeeBps ?? 250);
    this.#closeTimeout = options.closeTimeoutLedgers ?? 180;
    this.#maxTtl = options.maxSessionTtlLedgers ?? 17_280;
  }

  /** The adapter of one seller, who can only act on channels opened to them. */
  adapterFor(sellerAddress: string, chain: SettlementChain = "stellar-testnet"): SettlementAdapter {
    return new InMemorySettlementAdapter(this, sellerAddress, chain);
  }

  // --- Buyer calls ---------------------------------------------------------

  deposit(buyer: string, buyerPkHex: string, amount: bigint): void {
    if (amount <= 0n) throw new SettlementError("invalid_amount", "A deposit must be above zero");
    const account = this.#buyers.get(buyer) ?? {
      buyer,
      buyerPkHex,
      availableStroops: 0n,
      lockedStroops: 0n,
      activeChannels: 0,
      reserveNonceFloor: 0n,
      totalDeposited: 0n,
      totalSettled: 0n,
      totalWithdrawn: 0n,
    };
    if (account.buyerPkHex !== buyerPkHex) {
      throw new SettlementError("rejected", "This buyer has another signing key; rotate it first");
    }
    account.availableStroops += amount;
    account.totalDeposited += amount;
    this.#save(account);
  }

  withdraw(buyer: string, amount: bigint): void {
    const account = this.#requireBuyer(buyer);
    if (amount <= 0n || amount > account.availableStroops) {
      throw new SettlementError("insufficient_available", "Not enough available to withdraw");
    }
    account.availableStroops -= amount;
    account.totalWithdrawn += amount;
    this.#save(account);
  }

  bumpNonceFloor(buyer: string, floor: bigint): void {
    const account = this.#requireBuyer(buyer);
    if (floor <= account.reserveNonceFloor) {
      throw new SettlementError("rejected", "The nonce floor can only rise");
    }
    account.reserveNonceFloor = floor;
  }

  /** Reserves signed with the old key are void, also if that key ever comes back. */
  rotateSigningKey(buyer: string, buyerPkHex: string): void {
    const account = this.#requireBuyer(buyer);
    if (account.buyerPkHex === buyerPkHex) return;
    account.buyerPkHex = buyerPkHex;
    account.reserveNonceFloor += 1n;
  }

  approveModule(buyer: string): void {
    this.#unapproved.delete(buyer);
  }

  revokeModuleApproval(buyer: string): void {
    this.#unapproved.add(buyer);
  }

  isModuleApproved(buyer: string): boolean {
    return !this.#unapproved.has(buyer);
  }

  requestClose(buyer: string, channelIdHex: string): string {
    const channel = this.#requireChannel(channelIdHex);
    if (channel.buyer !== buyer) throw new SettlementError("not_authorized", "Not this buyer's channel");
    if (channel.status !== "active") {
      throw new SettlementError("channel_not_active", "The channel is not active");
    }
    channel.status = "close_requested";
    channel.closeRequestedLedger = this.sequence;
    return this.#nextTxHash();
  }

  /** Anyone may call it. Returns the whole reserve to the buyer. */
  finalizeTimeoutClose(channelIdHex: string): string {
    const channel = this.#requireOpen(channelIdHex);
    const timedOut =
      channel.closeRequestedLedger !== null &&
      this.sequence >= channel.closeRequestedLedger + this.#closeTimeout;
    if (!timedOut && this.sequence <= channel.expiryLedger) {
      throw new SettlementError("rejected", "The seller still has time to settle");
    }
    this.#release(channel, 0n);
    return this.#nextTxHash();
  }

  // --- Seller calls, used through `adapterFor` -----------------------------

  getBuyer(buyer: string): BuyerAccount | null {
    const account = this.#buyers.get(buyer);
    if (!account) return null;
    const { totalDeposited: _d, totalSettled: _s, totalWithdrawn: _w, ...visible } = account;
    return visible;
  }

  getChannel(channelIdHex: string): ChannelRecord | null {
    const channel = this.#channels.get(channelIdHex);
    return channel ? { ...channel } : null;
  }

  openChannel(caller: string, reserve: SignedReserveAuth): string {
    if (reserve.seller !== caller) throw new SettlementError("not_authorized", "Not the seller");
    if (this.sequence > reserve.deadlineLedger) {
      throw new SettlementError("deadline_passed", "The reserve can no longer be opened");
    }
    if (reserve.sessionTtlLedgers < 1 || reserve.sessionTtlLedgers > this.#maxTtl) {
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
    if (!verifyReserveAuth(account.buyerPkHex, this.domain, reserve)) {
      throw new SettlementError("bad_signature", "The reserve signature is not valid");
    }
    if (!hasOwnChannelId(account.buyerPkHex, reserve)) {
      throw new SettlementError("invalid_channel_id", "The channel ID does not belong to this salt");
    }
    if (!this.isModuleApproved(reserve.buyer)) {
      throw new SettlementError("module_not_approved", "The buyer has not approved this contract");
    }
    this.#lock(account, reserve.maxAmountStroops);
    account.activeChannels += 1;
    this.#save(account);
    this.#channels.set(reserve.channelIdHex, {
      channelIdHex: reserve.channelIdHex,
      buyer: reserve.buyer,
      buyerPkHex: account.buyerPkHex,
      seller: reserve.seller,
      reservedStroops: reserve.maxAmountStroops,
      status: "active",
      openedLedger: this.sequence,
      expiryLedger: this.sequence + reserve.sessionTtlLedgers,
      highestSeq: 0n,
      closeRequestedLedger: null,
    });
    return this.#nextTxHash();
  }

  topUpChannel(caller: string, topUp: SignedTopUpAuth): string {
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
    if (topUp.newReservedStroops <= channel.reservedStroops) {
      throw new SettlementError("invalid_amount", "A top-up must raise the reserve");
    }
    const account = this.#requireBuyer(channel.buyer);
    if (!verifyTopUpAuth(account.buyerPkHex, this.domain, topUp)) {
      throw new SettlementError("bad_signature", "The top-up signature is not valid");
    }
    this.#lock(account, topUp.newReservedStroops - channel.reservedStroops);
    this.#save(account);
    channel.reservedStroops = topUp.newReservedStroops;
    return this.#nextTxHash();
  }

  closeChannel(caller: string, spending: SignedSpendingAuth): string {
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
    this.#release(channel, spent);
    return this.#nextTxHash();
  }

  cancelChannel(caller: string, channelIdHex: string): string {
    const channel = this.#requireOpen(channelIdHex);
    if (channel.seller !== caller) throw new SettlementError("not_authorized", "Not the seller");
    this.#release(channel, 0n);
    return this.#nextTxHash();
  }

  // --- Internals -----------------------------------------------------------

  #requireBuyer(buyer: string): Buyer {
    const account = this.#buyers.get(buyer);
    if (!account) throw new SettlementError("buyer_not_found", "This buyer has no deposit");
    return account;
  }

  #requireChannel(channelIdHex: string): ChannelRecord {
    const channel = this.#channels.get(channelIdHex);
    if (!channel) throw new SettlementError("channel_not_found", "No such channel");
    return channel;
  }

  #requireOpen(channelIdHex: string): ChannelRecord {
    const channel = this.#requireChannel(channelIdHex);
    if (channel.status === "closed") {
      throw new SettlementError("channel_not_active", "The channel is closed");
    }
    return channel;
  }

  #lock(account: Buyer, amount: bigint): void {
    if (this.moduleFrozen) {
      throw new SettlementError("module_frozen", "This contract may not lock deposits any more");
    }
    if (account.availableStroops < amount) {
      throw new SettlementError("insufficient_available", "The buyer's deposit is too small");
    }
    account.availableStroops -= amount;
    account.lockedStroops += amount;
  }

  #release(channel: ChannelRecord, spent: bigint): void {
    const account = this.#requireBuyer(channel.buyer);
    account.lockedStroops -= channel.reservedStroops;
    account.availableStroops += channel.reservedStroops - spent;
    account.totalSettled += spent;
    account.activeChannels -= 1;
    this.#save(account);
    const fee = (spent * this.#feeBps) / 10_000n;
    this.treasury += fee;
    this.payouts.set(channel.seller, (this.payouts.get(channel.seller) ?? 0n) + spent - fee);
    channel.status = "closed";
  }

  #save(account: Buyer): void {
    const held = account.availableStroops + account.lockedStroops;
    if (held + account.totalSettled + account.totalWithdrawn !== account.totalDeposited) {
      throw new Error("The in-memory ledger lost track of a buyer's money");
    }
    this.#buyers.set(account.buyer, account);
  }

  #nextTxHash(): string {
    this.#transactions += 1;
    return this.#transactions.toString(16).padStart(64, "0");
  }
}

export class InMemorySettlementAdapter implements SettlementAdapter {
  readonly domain: WireDomain;

  constructor(
    private readonly ledger: InMemoryLedger,
    readonly sellerAddress: string,
    readonly chain: SettlementChain = "stellar-testnet",
  ) {
    this.domain = ledger.domain;
  }

  async getLedger(): Promise<number> {
    return this.ledger.sequence;
  }

  async getBuyer(buyer: string): Promise<BuyerAccount | null> {
    return this.ledger.getBuyer(buyer);
  }

  async getChannel(channelIdHex: string): Promise<ChannelRecord | null> {
    return this.ledger.getChannel(channelIdHex);
  }

  async openChannel(
    reserve: SignedReserveAuth,
    options: OpenOptions = {},
  ): Promise<Settled<ChannelRecord>> {
    options.signal?.throwIfAborted();
    const existing = this.ledger.getChannel(reserve.channelIdHex);
    if (existing?.status === "active" && existing.buyer === reserve.buyer) {
      return { value: existing, txHash: null };
    }
    const txHash = this.ledger.openChannel(this.sellerAddress, reserve);
    return { value: this.ledger.getChannel(reserve.channelIdHex)!, txHash };
  }

  async topUpChannel(topUp: SignedTopUpAuth): Promise<Settled<ChannelRecord>> {
    const txHash = this.ledger.topUpChannel(this.sellerAddress, topUp);
    return { value: this.ledger.getChannel(topUp.channelIdHex)!, txHash };
  }

  async closeChannel(spending: SignedSpendingAuth): Promise<Settled<CloseOutcome>> {
    const record = this.ledger.getChannel(spending.channelIdHex);
    if (record?.status === "closed") {
      return { value: closeOutcome(record, spending.seq), txHash: null };
    }
    return { value: "settled", txHash: this.ledger.closeChannel(this.sellerAddress, spending) };
  }

  async cancelChannel(channelIdHex: string): Promise<Settled<void>> {
    if (this.ledger.getChannel(channelIdHex)?.status === "closed") {
      return { value: undefined, txHash: null };
    }
    return { value: undefined, txHash: this.ledger.cancelChannel(this.sellerAddress, channelIdHex) };
  }

  async isModuleApproved(buyer: string): Promise<boolean> {
    return this.ledger.isModuleApproved(buyer);
  }

  async requestClose(channelIdHex: string): Promise<Settled<void>> {
    const status = this.ledger.getChannel(channelIdHex)?.status ?? "active";
    if (status !== "active") return { value: undefined, txHash: null };
    return { value: undefined, txHash: this.ledger.requestClose(this.sellerAddress, channelIdHex) };
  }

  async finalizeTimeoutClose(channelIdHex: string): Promise<Settled<void>> {
    if (this.ledger.getChannel(channelIdHex)?.status === "closed") {
      return { value: undefined, txHash: null };
    }
    return { value: undefined, txHash: this.ledger.finalizeTimeoutClose(channelIdHex) };
  }
}
