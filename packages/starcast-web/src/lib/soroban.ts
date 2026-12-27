/**
 * The buyer's side of the ledger: the `starcast-deposits` vault, the buyer's own channels in
 * `starcast-channels`, and the classic account behind them. Reads need no wallet.
 */

import { decimalToStroops } from "./amounts.js";
import { bytesToHex, hexToBytes } from "./bytes.js";
import type { StarcastConfig } from "./config.js";
import type { FetchLike } from "./seller_connection.js";
import { type StellarSdk, loadStellarSdk } from "./stellarSdk.js";
import { readRecord } from "./validate.js";

/** Whatever holds the account's key: the demo wallet or Freighter. */
export interface TransactionSigner {
  readonly address: string;
  /** Takes and returns the envelope as base64 XDR. */
  signTransaction(xdr: string): Promise<string>;
}

export class LedgerError extends Error {
  constructor(
    /** The contract's own error, such as `insufficient_available`, or one of this module's. */
    readonly code: string,
    message: string,
    /** Nothing happened on the ledger, and the same call may work later. */
    readonly retryable = false,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "LedgerError";
  }
}

/** What `starcast-deposits` holds for one buyer. */
export interface BuyerAccount {
  address: string;
  /** The key that signs this buyer's reserves, requests and vouchers. */
  signingKeyHex: string;
  availableStroops: bigint;
  /** Reserved by open channels. */
  lockedStroops: bigint;
  activeChannels: number;
  reserveNonceFloor: bigint;
}

export type ChannelStatus = "active" | "close_requested" | "closed";

export interface ChannelRecord {
  channelIdHex: string;
  buyer: string;
  signingKeyHex: string;
  seller: string;
  reservedStroops: bigint;
  status: ChannelStatus;
  openedLedger: number;
  expiryLedger: number;
  highestSeq: bigint;
  closeRequestedLedger: number;
}

export interface ChannelsConfig {
  depositsContract: string;
  protocolFeeBps: number;
  /** Ledgers between `requestClose` and `finalizeTimeoutClose`. */
  closeTimeoutLedgers: number;
  maxSessionTtlLedgers: number;
}

export interface WalletBalances {
  /** False until somebody sends the account its first XLM. */
  exists: boolean;
  xlmStroops: bigint;
  /** Null without a trustline, and then the account cannot receive USDC either. */
  usdcStroops: bigint | null;
}

export interface VaultStatus extends WalletBalances {
  /** Null until the first deposit. */
  account: BuyerAccount | null;
  /** The channels contract may lock parts of the deposit. */
  moduleApproved: boolean;
}

/** How far the way back of a reserve is, without its seller. */
export type ReclaimResult =
  /** The reserve is in the deposit again, or there never was one. */
  | { status: "returned" }
  /** The seller may still settle until `unlockLedger`. Reclaim again after that. */
  | { status: "waiting"; unlockLedger: number; secondsLeft: number };

/** What buying needs to know of the ledger. */
export interface BuyerLedger {
  latestLedger(): Promise<number>;
  getBuyer(address: string): Promise<BuyerAccount | null>;
  isModuleApproved(address: string): Promise<boolean>;
  getChannel(channelIdHex: string): Promise<ChannelRecord | null>;
  getChannelsConfig(): Promise<ChannelsConfig>;
}

const DEPOSITS_ERRORS: Record<number, [code: string, message: string]> = {
  2: ["invalid_amount", "The amount must be above zero"],
  3: ["invalid_signing_key", "This signing key cannot be used"],
  4: ["signing_key_mismatch", "The deposit names another signing key and has open channels. Replace the key first."],
  5: ["buyer_not_found", "This account has no deposit yet"],
  6: ["insufficient_available", "The deposit has less than that available"],
  7: ["invalid_nonce_floor", "The reserve nonce can only rise"],
  12: ["module_not_authorized", "The deposits contract does not know this channels contract"],
  19: ["transfer_refused", "The USDC transfer was refused. Check the wallet's USDC balance and trustline."],
  24: ["module_frozen", "Payments through this channels contract are frozen"],
  25: ["module_not_approved", "The channels contract is not approved for this deposit"],
};
const CHANNELS_ERRORS: Record<number, [code: string, message: string]> = {
  12: ["channel_not_found", "The ledger has no such channel"],
  13: ["channel_not_active", "This channel is closing or closed already"],
  15: ["not_authorized", "This channel belongs to another account"],
  18: ["close_timeout_active", "The seller still has time to settle this channel"],
};

/** Reads need a source account in the transaction, but any will do. */
const NOBODY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
/** An upper bound, in stroops of XLM. The ledger takes only what inclusion costs. */
const FEE = "100000";
/** Long enough for someone to find the wallet's window. */
const VALID_FOR_SEC = 300;
const SECONDS_PER_LEDGER = 5;
const CONFIRM_TIMEOUT_MS = 90_000;
const POLL_MS = 1_500;
const MAX_SEND_ATTEMPTS = 4;
const STATUSES: readonly ChannelStatus[] = ["active", "close_requested", "closed"];

type ScVal = ReturnType<StellarSdk["nativeToScVal"]>;
type Server = InstanceType<StellarSdk["rpc"]["Server"]>;
type Transaction = InstanceType<StellarSdk["Transaction"]>;

export interface StarcastLedgerOptions {
  fetch?: FetchLike;
  loadSdk?: () => Promise<StellarSdk>;
  sleep?: (ms: number) => Promise<void>;
}

/** Transactions of one account go one at a time, also from two instances: each needs the next number. */
const lastWrites = new Map<string, Promise<unknown>>();

function oneAtATime<T>(address: string, run: () => Promise<T>): Promise<T> {
  const result = (lastWrites.get(address) ?? Promise.resolve()).then(run);
  lastWrites.set(
    address,
    result.catch(() => {}),
  );
  return result;
}

export class StarcastLedger implements BuyerLedger {
  readonly #loadSdk: () => Promise<StellarSdk>;
  readonly #fetch: FetchLike;
  readonly #sleep: (ms: number) => Promise<void>;
  #server: Server | undefined;
  #channelsConfig: Promise<ChannelsConfig> | undefined;

  constructor(
    readonly config: StarcastConfig,
    options: StarcastLedgerOptions = {},
  ) {
    this.#loadSdk = options.loadSdk ?? loadStellarSdk;
    this.#fetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  // --- Reads ---------------------------------------------------------------

  /** Every simulation tells it. `getLatestLedger` would send the whole ledger along, about 200 KB. */
  async latestLedger(): Promise<number> {
    return (await this.#simulate(this.config.channelsContract, "get_config")).latestLedger;
  }

  /** Everything a wallet page shows. */
  async getVaultStatus(address: string): Promise<VaultStatus> {
    const [balances, account, moduleApproved] = await Promise.all([
      this.getBalances(address),
      this.getBuyer(address),
      this.isModuleApproved(address),
    ]);
    return { ...balances, account, moduleApproved };
  }

  async getBuyer(address: string): Promise<BuyerAccount | null> {
    const raw = await this.#read(this.config.depositsContract, "get_buyer", (sdk) => [addressArg(sdk, address)]).catch(
      nullIf("buyer_not_found"),
    );
    if (raw === null) return null;
    const account = readRecord(raw, "get_buyer");
    return {
      address,
      signingKeyHex: bytesToHex(account.buyer_ed25519_pk as Uint8Array),
      availableStroops: BigInt(account.available as bigint),
      lockedStroops: BigInt(account.locked as bigint),
      activeChannels: Number(account.active_channels),
      reserveNonceFloor: BigInt(account.reserve_nonce_floor as bigint),
    };
  }

  async isModuleApproved(address: string): Promise<boolean> {
    const { depositsContract, channelsContract } = this.config;
    const approved = await this.#read(depositsContract, "is_module_approved", (sdk) => [
      addressArg(sdk, address),
      addressArg(sdk, channelsContract),
    ]);
    return approved === true;
  }

  async getChannel(channelIdHex: string): Promise<ChannelRecord | null> {
    const raw = await this.#read(this.config.channelsContract, "get_channel", (sdk) => [
      bytesArg(sdk, channelIdHex),
    ]).catch(nullIf("channel_not_found"));
    if (raw === null) return null;
    const channel = readRecord(raw, "get_channel");
    const status = STATUSES[Number(channel.status)];
    if (!status) throw new LedgerError("unexpected_reply", "The channels contract returned an unknown status");
    return {
      channelIdHex,
      buyer: String(channel.buyer),
      signingKeyHex: bytesToHex(channel.buyer_ed25519_pk as Uint8Array),
      seller: String(channel.seller),
      reservedStroops: BigInt(channel.reserved_stroops as bigint),
      status,
      openedLedger: Number(channel.opened_ledger),
      expiryLedger: Number(channel.expiry_ledger),
      highestSeq: BigInt(channel.highest_seq as bigint),
      closeRequestedLedger: Number(channel.close_requested_ledger),
    };
  }

  /** Checks once that the two contracts belong together and pay in USDC, before any money goes there. */
  getChannelsConfig(): Promise<ChannelsConfig> {
    this.#channelsConfig ??= this.#readChannelsConfig().catch((err: unknown) => {
      this.#channelsConfig = undefined;
      throw err;
    });
    return this.#channelsConfig;
  }

  async #readChannelsConfig(): Promise<ChannelsConfig> {
    const { depositsContract, channelsContract, usdcContract } = this.config;
    const [channels, deposits, isAuthorized] = await Promise.all([
      this.#read(channelsContract, "get_config").then((raw) => readRecord(raw, "get_config")),
      this.#read(depositsContract, "get_config").then((raw) => readRecord(raw, "get_config")),
      this.#read(depositsContract, "is_authorized_module", (sdk) => [addressArg(sdk, channelsContract)]),
    ]);
    if (channels.deposits_contract !== depositsContract || deposits.token !== usdcContract || isAuthorized !== true) {
      throw new LedgerError("wrong_contracts", "The deposits and channels contracts do not belong together, or do not use USDC");
    }
    return {
      depositsContract,
      protocolFeeBps: Number(channels.protocol_fee_bps),
      closeTimeoutLedgers: Number(channels.close_timeout_ledgers),
      maxSessionTtlLedgers: Number(channels.max_session_ttl_ledgers),
    };
  }

  /** The classic balances of the account, from Horizon. */
  async getBalances(address: string): Promise<WalletBalances> {
    const account = await this.#horizonAccount(address);
    if (!account) return { exists: false, xlmStroops: 0n, usdcStroops: null };
    let xlmStroops = 0n;
    let usdcStroops: bigint | null = null;
    for (const line of account.balances as Record<string, unknown>[]) {
      const balance = () => decimalToStroops(String(line.balance));
      if (line.asset_type === "native") xlmStroops = balance();
      if (line.asset_code === "USDC" && line.asset_issuer === this.config.usdcIssuer) usdcStroops = balance();
    }
    return { exists: true, xlmStroops, usdcStroops };
  }

  // --- Writes. Each returns the hash of its confirmed transaction. ---------

  /** Puts USDC of the account into the vault, and names the key that may spend it. */
  async deposit(signer: TransactionSigner, signingKeyHex: string, stroops: bigint): Promise<string> {
    await this.getChannelsConfig();
    return this.#invoke(signer, this.config.depositsContract, "deposit", (sdk) => [
      addressArg(sdk, signer.address),
      bytesArg(sdk, signingKeyHex),
      i128Arg(sdk, stroops),
    ]);
  }

  /** Lets another key spend the deposit from now on. Open channels keep the key they were opened with. */
  rotateSigningKey(signer: TransactionSigner, signingKeyHex: string): Promise<string> {
    return this.#invoke(signer, this.config.depositsContract, "rotate_signing_key", (sdk) => [
      addressArg(sdk, signer.address),
      bytesArg(sdk, signingKeyHex),
    ]);
  }

  /** Lets the channels contract lock parts of the deposit, each with a reserve that the buyer signed. */
  async approveModule(signer: TransactionSigner): Promise<string> {
    await this.getChannelsConfig();
    return this.#invoke(signer, this.config.depositsContract, "approve_module", (sdk) => [
      addressArg(sdk, signer.address),
      addressArg(sdk, this.config.channelsContract),
    ]);
  }

  /** Takes USDC that no channel has reserved back to the account. */
  withdraw(signer: TransactionSigner, stroops: bigint): Promise<string> {
    return this.#invoke(signer, this.config.depositsContract, "withdraw", (sdk) => [
      addressArg(sdk, signer.address),
      i128Arg(sdk, stroops),
    ]);
  }

  /** Voids every signed reserve with a lower nonce that no seller has opened yet. */
  bumpNonce(signer: TransactionSigner, newFloor: bigint): Promise<string> {
    return this.#invoke(signer, this.config.depositsContract, "bump_nonce_floor", (sdk) => [
      addressArg(sdk, signer.address),
      new sdk.ScInt(newFloor).toU64(),
    ]);
  }

  /** For a seller that does not answer: starts the time in which it can still settle. */
  requestClose(signer: TransactionSigner, channelIdHex: string): Promise<string> {
    return this.#invoke(signer, this.config.channelsContract, "request_close", (sdk) => [bytesArg(sdk, channelIdHex)]);
  }

  /** After that time: returns the whole reserve to the deposit. */
  finalizeTimeoutClose(signer: TransactionSigner, channelIdHex: string): Promise<string> {
    return this.#invoke(signer, this.config.channelsContract, "finalize_timeout_close", (sdk) => [
      bytesArg(sdk, channelIdHex),
    ]);
  }

  /**
   * Gets the reserve back from a seller that is gone: call it once to ask for the close, and again when
   * the time it reports is over. It looks at the ledger first and signs only what is due.
   */
  async reclaimChannel(signer: TransactionSigner, channelIdHex: string): Promise<ReclaimResult> {
    let channel = await this.getChannel(channelIdHex);
    if (channel?.status === "active") {
      await this.requestClose(signer, channelIdHex);
      channel = await this.getChannel(channelIdHex);
    }
    if (!channel || channel.status === "closed") return { status: "returned" };
    const [{ closeTimeoutLedgers }, latestLedger] = await Promise.all([this.getChannelsConfig(), this.latestLedger()]);
    const afterExpiry = channel.expiryLedger + 1;
    const unlockLedger =
      channel.status === "close_requested"
        ? Math.min(channel.closeRequestedLedger + closeTimeoutLedgers, afterExpiry)
        : afterExpiry;
    if (latestLedger < unlockLedger) {
      return { status: "waiting", unlockLedger, secondsLeft: (unlockLedger - latestLedger) * SECONDS_PER_LEDGER };
    }
    await this.finalizeTimeoutClose(signer, channelIdHex);
    return { status: "returned" };
  }

  /** Lets the account hold USDC. Goes through Horizon, as a classic transaction. */
  addUsdcTrustline(signer: TransactionSigner): Promise<string> {
    return oneAtATime(signer.address, async () => {
      const sdk = await this.#loadSdk();
      const account = await this.#horizonAccount(signer.address);
      if (!account) throw new LedgerError("account_missing", "This account does not exist on the ledger yet");
      const { networkPassphrase, usdcIssuer } = this.config;
      const source = new sdk.Account(signer.address, String(account.sequence));
      const transaction = new sdk.TransactionBuilder(source, { fee: FEE, networkPassphrase })
        .addOperation(sdk.Operation.changeTrust({ asset: new sdk.Asset("USDC", usdcIssuer) }))
        .setTimeout(VALID_FOR_SEC)
        .build();
      const signed = await this.#sign(sdk, signer, transaction);
      const response = await this.#online(() =>
        this.#fetch(`${this.config.horizonUrl}/transactions`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ tx: signed.toXDR() }).toString(),
        }),
      );
      if (!response.ok) {
        throw new LedgerError("trustline_failed", `Horizon refused the trustline (HTTP ${response.status})`, true);
      }
      return bytesToHex(signed.hash());
    });
  }

  // --- Plumbing ------------------------------------------------------------

  async #rpc(): Promise<Server> {
    const sdk = await this.#loadSdk();
    this.#server ??= new sdk.rpc.Server(this.config.rpcUrl, {
      timeout: 30_000,
      allowHttp: this.config.allowLocalEndpoints,
    });
    return this.#server;
  }

  async #online<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof LedgerError) throw err;
      throw new LedgerError("ledger_unreachable", "Could not reach the Stellar network. Try again.", true, { cause: err });
    }
  }

  async #horizonAccount(address: string): Promise<Record<string, unknown> | null> {
    const response = await this.#online(() =>
      // A balance from the browser's cache would hide the payment that was just made.
      this.#fetch(`${this.config.horizonUrl}/accounts/${encodeURIComponent(address)}`, { cache: "no-store" }),
    );
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new LedgerError("ledger_unreachable", `Horizon answered with HTTP ${response.status}`, true);
    }
    return readRecord(await response.json(), "account");
  }

  async #read(contract: string, method: string, args?: (sdk: StellarSdk) => ScVal[]): Promise<unknown> {
    const [sdk, { result }] = await Promise.all([this.#loadSdk(), this.#simulate(contract, method, args)]);
    if (!result) throw new LedgerError("unexpected_reply", "The contract returned nothing");
    return sdk.scValToNative(result.retval);
  }

  /** Runs a call without sending it. Nobody has to sign for that. */
  async #simulate(contract: string, method: string, args: (sdk: StellarSdk) => ScVal[] = () => []) {
    const [sdk, server] = [await this.#loadSdk(), await this.#rpc()];
    const draft = new sdk.TransactionBuilder(new sdk.Account(NOBODY, "0"), {
      fee: FEE,
      networkPassphrase: this.config.networkPassphrase,
    })
      .addOperation(new sdk.Contract(contract).call(method, ...args(sdk)))
      .setTimeout(VALID_FOR_SEC)
      .build();
    const simulation = await this.#online(() => server.simulateTransaction(draft));
    if (sdk.rpc.Api.isSimulationError(simulation)) throw this.#contractError(contract, simulation.error);
    return simulation;
  }

  #invoke(
    signer: TransactionSigner,
    contract: string,
    method: string,
    args: (sdk: StellarSdk) => ScVal[],
  ): Promise<string> {
    return oneAtATime(signer.address, async () => {
      const [sdk, server] = [await this.#loadSdk(), await this.#rpc()];
      for (let attempt = 1; ; attempt++) {
        const account = await this.#sourceAccount(server, signer.address);
        const draft = new sdk.TransactionBuilder(account, {
          fee: FEE,
          networkPassphrase: this.config.networkPassphrase,
        })
          .addOperation(new sdk.Contract(contract).call(method, ...args(sdk)))
          .setTimeout(VALID_FOR_SEC)
          .build();
        const simulation = await this.#online(() => server.simulateTransaction(draft));
        if (sdk.rpc.Api.isSimulationError(simulation)) throw this.#contractError(contract, simulation.error);
        if (sdk.rpc.Api.isSimulationRestore(simulation)) {
          throw new LedgerError("archived", "The ledger has archived this account's entries. They have to be restored first.");
        }
        const prepared = sdk.rpc.assembleTransaction(draft, simulation).build();
        const outcome = await this.#submit(sdk, server, await this.#sign(sdk, signer, prepared));
        if (outcome !== "stale_sequence") return outcome;
        // The RPC server had not seen this account's last transaction yet.
        if (attempt === MAX_SEND_ATTEMPTS) {
          throw new LedgerError("ledger_busy", "The ledger is behind. Try again in a moment.", true);
        }
        await this.#sleep(2 * POLL_MS);
      }
    });
  }

  /** `getAccount` reports a server that is down as a missing account, so Horizon has to confirm that. */
  async #sourceAccount(server: Server, address: string): Promise<Awaited<ReturnType<Server["getAccount"]>>> {
    try {
      return await server.getAccount(address);
    } catch (cause) {
      if ((await this.#horizonAccount(address)) === null) {
        throw new LedgerError("account_missing", "This account does not exist on the ledger yet. Send it some XLM first.");
      }
      throw new LedgerError("ledger_unreachable", "Could not reach the Stellar network. Try again.", true, { cause });
    }
  }

  async #sign(sdk: StellarSdk, signer: TransactionSigner, transaction: Transaction): Promise<Transaction> {
    const { networkPassphrase } = this.config;
    const signed = sdk.TransactionBuilder.fromXDR(await signer.signTransaction(transaction.toXDR()), networkPassphrase);
    // What comes back from a wallet has to be what was shown, and not another payment.
    if (signed instanceof sdk.FeeBumpTransaction || bytesToHex(signed.hash()) !== bytesToHex(transaction.hash())) {
      throw new LedgerError("wallet_changed_transaction", "The wallet returned another transaction than it was given");
    }
    return signed;
  }

  /**
   * Sends the transaction and waits for it. An error is only `retryable` if the transaction can never
   * land: whoever repeats a deposit that did would pay twice.
   */
  async #submit(sdk: StellarSdk, server: Server, transaction: Transaction): Promise<string | "stale_sequence"> {
    /** The server got it, or may have, and did not say what became of it. */
    let maybeSent = false;
    for (let attempt = 1; !maybeSent; attempt++) {
      // Sending the same one twice is harmless: its sequence number is good for one.
      const sent = await server.sendTransaction(transaction).catch(() => null);
      if (!sent || sent.status === "PENDING" || sent.status === "DUPLICATE") {
        maybeSent = true;
      } else if (sent.status === "ERROR") {
        const reason = sent.errorResult?.result.type ?? "unknown";
        if (reason === "txBadSeq") return "stale_sequence";
        throw new LedgerError(
          "transaction_refused",
          reason === "txInsufficientBalance"
            ? "The account has too little XLM for the network fee"
            : `The ledger refused the transaction (${reason})`,
        );
      } else if (attempt === MAX_SEND_ATTEMPTS) {
        throw new LedgerError("ledger_busy", "The ledger is busy. Try again.", true);
      } else {
        await this.#sleep(2 * POLL_MS);
      }
    }
    const hash = bytesToHex(transaction.hash());
    const { NOT_FOUND, SUCCESS } = sdk.rpc.Api.GetTransactionStatus;
    for (let waitedMs = 0; waitedMs < CONFIRM_TIMEOUT_MS; waitedMs += POLL_MS) {
      const found = await server.getTransaction(hash).catch(() => null);
      if (found?.status === SUCCESS) return hash;
      if (found && found.status !== NOT_FOUND) {
        throw new LedgerError("transaction_failed", "The transaction failed on the ledger. Nothing was changed.");
      }
      await this.#sleep(POLL_MS);
    }
    throw new LedgerError("unconfirmed", `Transaction ${hash} is not confirmed yet. Look again before you repeat it.`);
  }

  #contractError(contract: string, text: string): LedgerError {
    // The lines after the first quote the call, and with it whatever others put into it.
    const number = /^HostError: Error\(Contract, #(\d+)\)/.exec(text)?.[1];
    const known = contract === this.config.depositsContract ? DEPOSITS_ERRORS : CHANNELS_ERRORS;
    const [code, message] = known[Number(number)] ?? [
      "contract_error",
      number ? `The contract refused the call (error ${number})` : "The contract call failed",
    ];
    return new LedgerError(code, message);
  }
}

function addressArg(sdk: StellarSdk, address: string): ScVal {
  return sdk.Address.fromString(address).toScVal();
}

function bytesArg(sdk: StellarSdk, hex: string): ScVal {
  return sdk.nativeToScVal(hexToBytes(hex, 32, "argument"), { type: "bytes" });
}

function i128Arg(sdk: StellarSdk, value: bigint): ScVal {
  return new sdk.ScInt(value).toI128();
}

function nullIf(code: string): (err: unknown) => null {
  return (err) => {
    if (err instanceof LedgerError && err.code === code) return null;
    throw err;
  };
}
