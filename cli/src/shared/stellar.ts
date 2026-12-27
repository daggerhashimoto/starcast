/**
 * Soroban RPC over `@stellar/stellar-sdk`, for any contract: simulate, sign, send and wait, the
 * payment token (Testnet USDC by default), and wallets that the CLI creates. It knows no contract
 * but the token's: a client of one extends `SorobanClient` and names its errors.
 */

import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  type Transaction,
  authorizeEntry,
  rpc,
  scValToNative,
  type xdr,
} from "@stellar/stellar-sdk";
import {
  MAX_FEE_PER_OPERATION,
  type NetworkConfig,
  SIMULATION_ADDRESS,
  TESTNET_DEFAULTS,
  UNITS_PER_USDC,
  formatUsdc,
  formatUsdcUnits,
} from "./config.js";

/** Error names by number, for each contract that a client calls. */
export type ContractErrorNames = Readonly<Record<string, Readonly<Record<number, string>>>>;

export interface TxResult<T> {
  value: T;
  txHash: string;
  ledger: number | null;
}

export interface SubmittedTxInfo {
  txHash: string;
  txXdr: string | null;
  maxTimeUnix: number | null;
  preBroadcastLedger: number | null;
  submittedAtUnix: number;
  sourceAddress: string | null;
  sequence: string | null;
}

export type TxLookupResult<T> =
  | { status: "SUCCESS"; value: T; txHash: string; ledger: number | null }
  | {
      status: "NOT_FOUND";
      txHash: string;
      latestLedger: number | null;
      latestLedgerCloseTime: number | null;
      oldestLedger: number | null;
      oldestLedgerCloseTime: number | null;
    }
  | { status: "FAILED"; txHash: string; detail: string };

/**
 * Determine whether a `NOT_FOUND` lookup proves non-inclusion of a signed transaction
 * after its `maxTime` validity window closed.
 *
 * Returns true ONLY when:
 *   1. `latestLedgerCloseTime` is strictly past the signed envelope's `maxTimeUnix` so no
 *      future ledger can include the transaction; AND
 *   2. `oldestLedger <= preBroadcastLedger` (chain-sequence coverage immune to local clock
 *      skew) AND `oldestLedgerCloseTime <= submittedAtUnix`, proving no potentially
 *      applicable ledger since simulation was pruned from RPC history.
 *
 * Missing or incomplete evidence returns false so pending transactions remain guarded.
 */
export function isProvenExpiredNonInclusion(
  lookup: {
    status: string;
    latestLedger?: number | null;
    latestLedgerCloseTime?: number | null;
    oldestLedger?: number | null;
    oldestLedgerCloseTime?: number | null;
  },
  meta: SubmittedTxInfo | null | undefined,
): boolean {
  if (lookup.status !== "NOT_FOUND" || !meta || meta.maxTimeUnix === null) {
    return false;
  }
  const latestClose = lookup.latestLedgerCloseTime;
  const oldestClose = lookup.oldestLedgerCloseTime;
  const oldestLedger = lookup.oldestLedger;
  const preBroadcastLedger = meta.preBroadcastLedger;
  if (
    typeof latestClose !== "number" ||
    !Number.isFinite(latestClose) ||
    typeof oldestClose !== "number" ||
    !Number.isFinite(oldestClose) ||
    typeof oldestLedger !== "number" ||
    !Number.isFinite(oldestLedger) ||
    typeof preBroadcastLedger !== "number" ||
    !Number.isFinite(preBroadcastLedger)
  ) {
    return false;
  }
  return (
    latestClose > meta.maxTimeUnix &&
    oldestLedger <= preBroadcastLedger &&
    oldestClose <= meta.submittedAtUnix
  );
}

export type SorobanCallOutcome = "rejected" | "failed" | "unknown";

export class SorobanCallError extends Error {
  readonly contractLabel: string;
  readonly code: number | null;
  readonly codeName: string | null;
  readonly txHash: string | null;
  readonly outcome: SorobanCallOutcome;
  readonly submittedTx: SubmittedTxInfo | null;

  constructor(params: {
    message: string;
    contractLabel: string;
    code?: number | null;
    codeName?: string | null;
    txHash?: string | null;
    outcome?: SorobanCallOutcome;
    submittedTx?: SubmittedTxInfo | null;
  }) {
    super(params.message);
    this.name = "SorobanCallError";
    this.contractLabel = params.contractLabel;
    this.code = params.code ?? null;
    this.codeName = params.codeName ?? null;
    this.txHash = params.txHash ?? null;
    this.outcome = params.outcome ?? (params.txHash ? "unknown" : "rejected");
    this.submittedTx = params.submittedTx ?? null;
  }
}

/**
 * `replaces` is the hash of an earlier transaction of the same call that the ledger confirmed as
 * failed. It is set only when the call is sent again, so a saved record can move to the new hash.
 */
export type SubmittedCallback = (
  txHash: string,
  meta?: SubmittedTxInfo,
  replaces?: string,
) => void;

// ---------------------------------------------------------------------------
// Sending again after another buyer took the same number
// ---------------------------------------------------------------------------

/**
 * How often one call is sent, counting the first time.
 *
 * Channel, vault and job numbers come from a counter, and a transaction may only write the number
 * it was simulated with. So at most one waiting open lands per 5-second ledger, and 10 buyers need
 * at least 10 ledgers. Waits that spread the losers over more and more ledgers get 10 simultaneous
 * buyers through in about 3 tries each (a simulation gave fewer than 1 in 1,000 giving up), while
 * two or three buyers are done within a few ledgers.
 */
export const MAX_SENDS = 6;

/** A random wait before resend number `resend` (1 = first): 1 second up to 10, 20, 30, 40, 50. */
export function resendDelayMs(resend: number, random: () => number = Math.random): number {
  return 1_000 + Math.floor(random() * (resend * 10_000 - 1_000));
}

/**
 * Whether a transaction the ledger confirmed as failed stopped because it touched a key outside
 * its simulated footprint. Nothing it did was kept, so the call can be simulated and sent again.
 */
export function failedOutsideFootprint(res: rpc.Api.GetFailedTransactionResponse): boolean {
  try {
    const { result } = res.resultXdr;
    const trapped =
      result.type === "txFailed" &&
      result.results.some(
        (op) =>
          op.type === "opInner" &&
          op.tr.type === "invokeHostFunction" &&
          op.tr.invokeHostFunctionResult.type === "invokeHostFunctionTrapped",
      );
    if (!trapped) return false;
    const meta = res.resultMetaXdr as xdr.TransactionMeta | undefined;
    const events = [
      ...(res.diagnosticEventsXdr ?? []),
      ...(meta?.type === "v4" ? meta.value.diagnosticEvents : []),
      ...(meta?.type === "v3" ? (meta.value.sorobanMeta?.diagnosticEvents ?? []) : []),
    ];
    return events.some(({ event }) => {
      const { topics, data } = event.body.v0;
      return (
        topics.some(
          (t) =>
            t.type === "scvError" &&
            t.error.type === "sceStorage" &&
            t.error.code.name === "scecExceededLimit",
        ) &&
        (data.type === "scvVec" ? (data.vec ?? []) : [data]).some(
          (v) => v.type === "scvString" && String(v.str).includes("outside of the footprint"),
        )
      );
    });
  } catch {
    // Without a readable reason this is an ordinary failure.
    return false;
  }
}

/** Confirmed on the ledger as failed by `failedOutsideFootprint`. The only error that is retried. */
class FootprintConflictError extends SorobanCallError {
  constructor(
    contractLabel: string,
    readonly failedTx: SubmittedTxInfo,
  ) {
    super({
      message: `Transaction ${failedTx.txHash} failed: another transaction took the same number first.`,
      contractLabel,
      txHash: failedTx.txHash,
      outcome: "failed",
    });
  }
}

// ---------------------------------------------------------------------------
// ScVal encoding & decoding helpers
// ---------------------------------------------------------------------------

export function addressScVal(addr: string): xdr.ScVal {
  return new Address(addr).toScVal();
}

export function toBigInt(val: unknown): bigint {
  if (typeof val === "bigint") return val;
  if (typeof val === "number") return BigInt(Math.trunc(val));
  if (typeof val === "string") return BigInt(val);
  return 0n;
}

function decodeContractError(
  rawError: string,
  contractLabel: string,
  errorNames: ContractErrorNames,
  txHash?: string | null,
  outcome: SorobanCallOutcome = "rejected",
): SorobanCallError {
  const match = rawError.match(/Error\(Contract,\s*#(\d+)\)/i);
  const code = match ? Number.parseInt(match[1], 10) : null;
  const codeName = code !== null ? (errorNames[contractLabel]?.[code] ?? `ContractError#${code}`) : null;
  const msg = codeName
    ? `${contractLabel} reverted with ${codeName} (Error #${code}): ${rawError}`
    : `${contractLabel} call failed: ${rawError}`;
  return new SorobanCallError({
    message: msg,
    contractLabel,
    code,
    codeName,
    txHash: txHash ?? null,
    outcome,
  });
}

// ---------------------------------------------------------------------------
// Payment token (USDC) wallet setup
// ---------------------------------------------------------------------------

/** A Stellar Asset Contract answers `balance` with this error when the account has no trustline. */
export const TRUSTLINE_MISSING_CODE = 13;

/**
 * The classic asset behind the configured payment token. Throws when the asset's contract on this
 * network is not `config.tokenContractId`, so a wallet never buys or trusts the wrong asset.
 */
export function paymentAsset(
  config: Pick<NetworkConfig, "tokenContractId" | "assetCode" | "assetIssuer" | "networkPassphrase">,
): Asset {
  let asset: Asset;
  try {
    asset = new Asset(config.assetCode, config.assetIssuer);
  } catch (err) {
    throw new Error(
      `Invalid payment asset ${config.assetCode}:${config.assetIssuer} (${err instanceof Error ? err.message : String(err)}). Set STARCAST_ASSET_CODE and STARCAST_ASSET_ISSUER.`,
    );
  }
  const derived = asset.contractId(config.networkPassphrase);
  if (derived !== config.tokenContractId) {
    throw new Error(
      `Payment token ${config.tokenContractId} is not the contract of ${config.assetCode}:${config.assetIssuer} on this network (that is ${derived}). Set STARCAST_ASSET_CODE and STARCAST_ASSET_ISSUER to the token's asset.`,
    );
  }
  return asset;
}

/**
 * One classic transaction that sets a wallet up to pay: `changeTrust` (only when the trustline is
 * missing), then `pathPaymentStrictReceive` from the wallet to itself that buys exactly `buyUnits`
 * of the asset with native XLM, spending at most `maxXlmPerUnit` XLM per unit. The fee limit covers
 * every operation.
 */
export function buildPaymentSetupTx(params: {
  source: Account;
  networkPassphrase: string;
  asset: Asset;
  addTrustline: boolean;
  buyUnits: bigint;
  maxXlmPerUnit: number;
}): Transaction {
  if (!Number.isInteger(params.maxXlmPerUnit) || params.maxXlmPerUnit < 1) {
    throw new Error(`maxXlmPerUnit must be a positive integer, got ${params.maxXlmPerUnit}.`);
  }
  const builder = new TransactionBuilder(params.source, {
    fee: MAX_FEE_PER_OPERATION,
    networkPassphrase: params.networkPassphrase,
  });
  if (params.addTrustline) {
    builder.addOperation(Operation.changeTrust({ asset: params.asset }));
  }
  if (params.buyUnits > 0n) {
    builder.addOperation(
      Operation.pathPaymentStrictReceive({
        sendAsset: Asset.native(),
        sendMax: formatUsdcUnits(params.buyUnits * BigInt(params.maxXlmPerUnit)),
        destination: params.source.accountId(),
        destAsset: params.asset,
        destAmount: formatUsdcUnits(params.buyUnits),
        path: [],
      }),
    );
  }
  return builder.setTimeout(60).build();
}

/** Why a classic transaction failed, e.g. `txFailed: pathPaymentStrictReceiveOverSendmax`. */
export function describeTransactionResult(result: xdr.TransactionResult): string {
  const r = result.result;
  if (r.type !== "txFailed") return r.type;
  const ops = r.results.map((op) => {
    if (op.type !== "opInner") return op.type;
    const tr = op.tr;
    if (tr.type === "changeTrust") return tr.changeTrustResult.type;
    if (tr.type === "pathPaymentStrictReceive") return tr.pathPaymentStrictReceiveResult.type;
    return tr.type;
  });
  return `txFailed: ${ops.join(", ")}`;
}

export type PaymentBalanceErrorCode = "trustline_missing" | "insufficient_balance";

/** A wallet cannot pay what it is about to lock. Nothing was sent. */
export class PaymentBalanceError extends Error {
  readonly code: PaymentBalanceErrorCode;
  readonly address: string;
  readonly neededUnits: bigint;
  /** Null when the wallet has no trustline. */
  readonly balanceUnits: bigint | null;

  constructor(params: {
    address: string;
    neededUnits: bigint;
    balanceUnits: bigint | null;
    purpose: string;
    assetCode: string;
    assetIssuer: string;
  }) {
    const { address, neededUnits, balanceUnits, purpose, assetCode, assetIssuer } = params;
    const howTo = `On Testnet, swap test XLM for ${assetCode} on the Stellar DEX or use Circle's faucet (https://faucet.circle.com). Nothing was deposited.`;
    super(
      balanceUnits === null
        ? `Wallet ${address} has no ${assetCode} trustline. ${purpose} needs ${formatUsdc(neededUnits)}. Add a trustline to ${assetCode} (issuer ${assetIssuer}) and get at least ${formatUsdc(neededUnits)}. ${howTo}`
        : `Wallet ${address} holds ${formatUsdc(balanceUnits)}, but ${purpose.charAt(0).toLowerCase()}${purpose.slice(1)} needs ${formatUsdc(neededUnits)}. Get at least ${formatUsdc(neededUnits - balanceUnits)} more. ${howTo}`,
    );
    this.name = "PaymentBalanceError";
    this.code = balanceUnits === null ? "trustline_missing" : "insufficient_balance";
    this.address = address;
    this.neededUnits = neededUnits;
    this.balanceUnits = balanceUnits;
  }
}

export interface PaymentSetupResult {
  balanceUnits: bigint;
  boughtUnits: bigint;
  addedTrustline: boolean;
  txHash: string | null;
}

// ---------------------------------------------------------------------------
// Friendbot & Ephemeral Testnet Wallet Helpers
// ---------------------------------------------------------------------------

/** Fund a Stellar Testnet public key with 10,000 test XLM (for fees and the USDC swap) via Friendbot. */
export async function fundWithFriendbot(
  publicKey: string,
  friendbotUrl: string = TESTNET_DEFAULTS.friendbotUrl,
): Promise<{ alreadyFunded: boolean }> {
  const url = `${friendbotUrl.replace(/\/+$/, "")}/?addr=${encodeURIComponent(publicKey)}`;
  const resp = await fetch(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (resp.ok) {
    return { alreadyFunded: false };
  }
  const body = await resp.text();
  if (resp.status === 400 && body.toLowerCase().includes("createaccountalreadyexist")) {
    return { alreadyFunded: true };
  }
  throw new Error(`Friendbot funding failed (HTTP ${resp.status}): ${body.slice(0, 300)}`);
}

/**
 * Load a Stellar Keypair from a `S...` secret key, or generate a brand-new ephemeral
 * Testnet keypair and auto-fund it via Friendbot.
 */
export async function resolveOrCreateWallet(
  secretKey?: string,
  friendbotUrl: string = TESTNET_DEFAULTS.friendbotUrl,
): Promise<{ keypair: Keypair; ephemeral: boolean; funded: boolean }> {
  if (secretKey && secretKey.trim().length > 0) {
    const trimmed = secretKey.trim();
    if (!StrKey.isValidEd25519SecretSeed(trimmed)) {
      throw new Error("Invalid Stellar secret key: expected a valid 56-char S... Ed25519 seed.");
    }
    return {
      keypair: Keypair.fromSecret(trimmed),
      ephemeral: false,
      funded: false,
    };
  }
  const keypair = Keypair.random();
  await fundWithFriendbot(keypair.publicKey(), friendbotUrl);
  return {
    keypair,
    ephemeral: true,
    funded: true,
  };
}

// ---------------------------------------------------------------------------
// Soroban client
// ---------------------------------------------------------------------------

interface ExecuteCallParams<T> {
  contractLabel: string;
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  signer: Keypair;
  /** The call locks a deposit, so a failure says that nothing was deposited. */
  locksDeposit?: boolean;
  additionalSigners?: Keypair[];
  onSubmitted?: SubmittedCallback;
  /** Told why, each time the call is about to be sent again. */
  onResend?: (message: string) => void;
  parser: (nativeVal: unknown) => T;
}

/** The SDK sets no limit of its own, so a server that stalls would hold a call for good. */
const RPC_TIMEOUT_MS = 15_000;

export class SorobanClient<Config extends NetworkConfig = NetworkConfig> {
  readonly server: rpc.Server;
  private readonly errorNames: ContractErrorNames;

  constructor(
    readonly config: Config,
    contractErrorNames: ContractErrorNames = {},
  ) {
    this.errorNames = { token: { [TRUSTLINE_MISSING_CODE]: "TrustlineMissing" }, ...contractErrorNames };
    this.server = new rpc.Server(this.config.rpcUrl, { timeout: RPC_TIMEOUT_MS });
  }

  protected async simulateCall<T>(params: {
    contractLabel: string;
    contractId: string;
    method: string;
    args: xdr.ScVal[];
    sourceAddress?: string;
    parser: (nativeVal: unknown) => T;
  }): Promise<T> {
    const contract = new Contract(params.contractId);
    const simSource = new Account(
      params.sourceAddress || SIMULATION_ADDRESS,
      "0",
    );
    const tx = new TransactionBuilder(simSource, {
      fee: MAX_FEE_PER_OPERATION,
      networkPassphrase: this.config.networkPassphrase,
    })
      .addOperation(contract.call(params.method, ...params.args))
      .setTimeout(30)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw decodeContractError(sim.error, params.contractLabel, this.errorNames);
    }
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result?.retval) {
      throw new SorobanCallError({
        message: `${params.contractLabel}::${params.method} simulation returned no value.`,
        contractLabel: params.contractLabel,
      });
    }
    const nativeVal = scValToNative(sim.result.retval);
    return params.parser(nativeVal);
  }

  /** Wait before resend number `resend`. */
  protected async waitBeforeResend(resend: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, resendDelayMs(resend)));
  }

  /**
   * Simulate, sign and send one contract call. It is sent again only after the ledger confirmed
   * that it failed because another transaction took its number (`failedOutsideFootprint`). Any
   * unknown outcome is thrown as is: that transaction may still land and lock a deposit.
   */
  protected async executeCall<T>(params: ExecuteCallParams<T>): Promise<TxResult<T>> {
    const opening = params.locksDeposit ?? false;
    let failedTx: SubmittedTxInfo | undefined;
    for (let send = 1; ; send++) {
      let handedOver = false;
      try {
        return await this.sendCallOnce(
          {
            ...params,
            onSubmitted: (txHash, meta) => {
              // Only the call before the broadcast replaces the failed transaction. A later one
              // corrects the hash of a transaction that is already out.
              const replaces = handedOver ? undefined : failedTx?.txHash;
              handedOver = true;
              params.onSubmitted?.(txHash, meta, replaces);
            },
          },
          failedTx,
        );
      } catch (err) {
        if (!(err instanceof FootprintConflictError)) {
          if (!failedTx || handedOver || err instanceof SorobanCallError) throw err;
          // The last transaction failed on the ledger and the next was never sent.
          throw new SorobanCallError({
            message: `${params.contractLabel}::${params.method} could not be sent again (${err instanceof Error ? err.message : String(err)}). ${opening ? "Nothing was deposited." : "Nothing changed on the ledger."}`,
            contractLabel: params.contractLabel,
            txHash: failedTx.txHash,
            outcome: "failed",
          });
        }
        failedTx = err.failedTx;
        if (send === MAX_SENDS) {
          throw new SorobanCallError({
            message: opening
              ? "Many people are opening at once, and others got in first each time. Nothing was deposited. Try again in a minute."
              : `Many transactions are arriving at once, and others got in first each time. ${params.contractLabel}::${params.method} changed nothing on the ledger. Try again in a minute.`,
            contractLabel: params.contractLabel,
            txHash: failedTx.txHash,
            outcome: "failed",
          });
        }
        params.onResend?.(
          `${opening ? "Another buyer opened at the same moment, so nothing was deposited." : "Another transaction got in first, so nothing changed on the ledger."} Trying again (${send + 1} of ${MAX_SENDS})...`,
        );
        await this.waitBeforeResend(send);
      }
    }
  }

  private async sendCallOnce<T>(
    params: ExecuteCallParams<T>,
    failedTx?: SubmittedTxInfo,
  ): Promise<TxResult<T>> {
    const contract = new Contract(params.contractId);
    const sourceAddress = params.signer.publicKey();

    let sourceAccount: Account;
    try {
      sourceAccount = await this.server.getAccount(sourceAddress);
    } catch (err) {
      throw new SorobanCallError({
        message: `Account ${sourceAddress} not found on Stellar Testnet (${err instanceof Error ? err.message : String(err)}). Fund it via Friendbot first.`,
        contractLabel: params.contractLabel,
      });
    }
    // The failed transaction used up its sequence number, even if this RPC node has not seen it yet.
    if (failedTx?.sequence && BigInt(sourceAccount.sequenceNumber()) < BigInt(failedTx.sequence)) {
      sourceAccount = new Account(sourceAddress, failedTx.sequence);
    }

    const op = contract.call(params.method, ...params.args);
    const rawTx = new TransactionBuilder(sourceAccount, {
      fee: MAX_FEE_PER_OPERATION,
      networkPassphrase: this.config.networkPassphrase,
    })
      .addOperation(op)
      .setTimeout(60)
      .build();

    let sim = await this.server.simulateTransaction(rawTx);
    if (rpc.Api.isSimulationError(sim)) {
      throw decodeContractError(sim.error, params.contractLabel, this.errorNames);
    }
    if (!rpc.Api.isSimulationSuccess(sim)) {
      throw new SorobanCallError({
        message: `${params.contractLabel}::${params.method} simulation did not succeed (may require ledger restoration).`,
        contractLabel: params.contractLabel,
      });
    }

    // Handle multi-party Soroban auth entries (e.g. `cooperative_close` requiring both client & provider)
    const extraSigners = new Map<string, Keypair>();
    for (const kp of params.additionalSigners ?? []) {
      extraSigners.set(kp.publicKey(), kp);
    }

    const simAuth = sim.result?.auth ?? [];
    let txToAssemble = rawTx;

    if (simAuth.length > 0 && extraSigners.size > 0) {
      const validUntilLedger = sim.latestLedger + 100;
      let signedAnyExtra = false;
      const signedAuth: xdr.SorobanAuthorizationEntry[] = [];

      for (const entry of simAuth) {
        const creds = entry.credentials;
        let scAddr: xdr.ScAddress | null = null;
        if (creds.type === "sorobanCredentialsAddress") {
          scAddr = creds.address.address;
        } else if (creds.type === "sorobanCredentialsAddressV2") {
          scAddr = creds.addressV2.address;
        }
        if (scAddr) {
          const addrStr = Address.fromScAddress(scAddr).toString();
          const matchingKp = extraSigners.get(addrStr);
          if (matchingKp) {
            const signed = await authorizeEntry(
              entry,
              matchingKp,
              validUntilLedger,
              this.config.networkPassphrase,
            );
            signedAuth.push(signed);
            signedAnyExtra = true;
            continue;
          }
        }
        signedAuth.push(entry);
      }

      if (signedAnyExtra) {
        const invokeOp = rawTx.operations[0];
        if (invokeOp.type !== "invokeHostFunction") {
          throw new Error("Expected invokeHostFunction operation for multi-party auth");
        }
        // Rebuild with fresh Account sequence (same sequence as rawTx) and signed auth entries,
        // then re-simulate so resource fee includes signature bytes.
        const freshAccount = await this.server.getAccount(sourceAddress);
        txToAssemble = new TransactionBuilder(freshAccount, {
          fee: MAX_FEE_PER_OPERATION,
          networkPassphrase: this.config.networkPassphrase,
        })
          .addOperation(
            Operation.invokeHostFunction({
              source: invokeOp.source,
              func: invokeOp.func,
              auth: signedAuth,
            }),
          )
          .setTimeout(60)
          .build();

        const sim2 = await this.server.simulateTransaction(txToAssemble);
        if (rpc.Api.isSimulationError(sim2)) {
          throw decodeContractError(sim2.error, params.contractLabel, this.errorNames);
        }
        if (!rpc.Api.isSimulationSuccess(sim2)) {
          throw new SorobanCallError({
            message: `${params.contractLabel}::${params.method} re-simulation did not succeed (may require ledger restoration).`,
            contractLabel: params.contractLabel,
          });
        }
        sim = sim2;
      }
    }

    const preparedTx = rpc.assembleTransaction(txToAssemble, sim).build();
    preparedTx.sign(params.signer);
    const signedTxHash = Buffer.from(preparedTx.hash()).toString("hex");
    const rawMaxTime = preparedTx.timeBounds?.maxTime;
    const parsedMaxTime = rawMaxTime !== undefined ? Number(rawMaxTime) : NaN;
    const rawPreLedger = Number((sim as unknown as { latestLedger?: unknown })?.latestLedger);
    const submittedTx: SubmittedTxInfo = {
      txHash: signedTxHash,
      txXdr: preparedTx.toXDR(),
      maxTimeUnix: Number.isFinite(parsedMaxTime) && parsedMaxTime > 0 ? parsedMaxTime : null,
      preBroadcastLedger:
        Number.isInteger(rawPreLedger) && rawPreLedger > 0 ? rawPreLedger : null,
      submittedAtUnix: Math.floor(Date.now() / 1000),
      sourceAddress: preparedTx.source,
      sequence: String(preparedTx.sequence),
    };

    // Persist signed envelope hash, XDR, and validity bounds BEFORE network broadcast so a
    // dropped sendTransaction response can be recovered or safely cleared only after expiry.
    params.onSubmitted?.(signedTxHash, submittedTx);

    let sendRes: rpc.Api.SendTransactionResponse;
    try {
      sendRes = await this.server.sendTransaction(preparedTx);
    } catch (sendErr) {
      if (sendErr instanceof SorobanCallError) {
        throw sendErr;
      }
      throw new SorobanCallError({
        message: `Transaction ${signedTxHash} broadcast outcome is unknown: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`,
        contractLabel: params.contractLabel,
        txHash: signedTxHash,
        outcome: "unknown",
        submittedTx,
      });
    }

    if (sendRes.status === "ERROR" || sendRes.status === "TRY_AGAIN_LATER") {
      let detail =
        sendRes.status === "TRY_AGAIN_LATER"
          ? "Transaction was not accepted by Soroban RPC (TRY_AGAIN_LATER)."
          : "Transaction rejected by Soroban RPC.";
      if (sendRes.status === "ERROR" && sendRes.errorResult) {
        try {
          detail = `Transaction rejected: ${sendRes.errorResult.result.type}`;
        } catch {
          detail = "Transaction rejected by Soroban RPC (ERROR status).";
        }
      }
      throw decodeContractError(
        detail,
        params.contractLabel,
        this.errorNames,
        sendRes.hash || signedTxHash,
        "rejected",
      );
    }

    const txHash = sendRes.hash || signedTxHash;
    const effectiveSubmittedTx: SubmittedTxInfo =
      txHash !== signedTxHash ? { ...submittedTx, txHash } : submittedTx;
    if (txHash !== signedTxHash) {
      params.onSubmitted?.(txHash, effectiveSubmittedTx);
    }

    let finalRes: rpc.Api.GetTransactionResponse;
    try {
      finalRes = await this.server.getTransaction(txHash);
      for (
        let attempt = 0;
        attempt < 45 && finalRes.status === rpc.Api.GetTransactionStatus.NOT_FOUND;
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        finalRes = await this.server.getTransaction(txHash);
      }
    } catch (pollErr) {
      if (pollErr instanceof SorobanCallError) {
        throw pollErr;
      }
      throw new SorobanCallError({
        message: `Transaction ${txHash} submitted, but confirmation lookup failed: ${pollErr instanceof Error ? pollErr.message : String(pollErr)}`,
        contractLabel: params.contractLabel,
        txHash,
        outcome: "unknown",
        submittedTx: effectiveSubmittedTx,
      });
    }

    if (finalRes.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
      throw new SorobanCallError({
        message: `Transaction ${txHash} timed out waiting for ledger confirmation.`,
        contractLabel: params.contractLabel,
        txHash,
        outcome: "unknown",
        submittedTx: effectiveSubmittedTx,
      });
    }

    if (finalRes.status === rpc.Api.GetTransactionStatus.FAILED) {
      if (failedOutsideFootprint(finalRes)) {
        throw new FootprintConflictError(params.contractLabel, effectiveSubmittedTx);
      }
      let failDetail = "On-chain transaction execution failed.";
      try {
        failDetail = finalRes.resultXdr.result.type;
      } catch {
        // keep fallback
      }
      throw decodeContractError(failDetail, params.contractLabel, this.errorNames, txHash, "failed");
    }

    const retval = finalRes.returnValue;
    const parsed = retval ? params.parser(scValToNative(retval)) : params.parser(undefined);
    return {
      value: parsed,
      txHash,
      ledger: finalRes.ledger ?? null,
    };
  }

  async lookupTransaction<T>(
    txHash: string,
    parser: (nativeVal: unknown) => T,
  ): Promise<TxLookupResult<T>> {
    const res = await this.server.getTransaction(txHash);
    if (res.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
      const raw = res as unknown as Record<string, unknown>;
      const parseNum = (v: unknown): number | null => {
        if (typeof v === "number" && Number.isFinite(v)) return v;
        if (typeof v === "string" && v.trim() !== "") {
          const n = Number(v);
          if (Number.isFinite(n)) return n;
        }
        return null;
      };
      return {
        status: "NOT_FOUND",
        txHash,
        latestLedger: parseNum(raw.latestLedger),
        latestLedgerCloseTime: parseNum(raw.latestLedgerCloseTime),
        oldestLedger: parseNum(raw.oldestLedger),
        oldestLedgerCloseTime: parseNum(raw.oldestLedgerCloseTime),
      };
    }
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
      let detail = "On-chain transaction execution failed.";
      try {
        detail = res.resultXdr.result.type;
      } catch {
        // keep fallback
      }
      return { status: "FAILED", txHash, detail };
    }
    const retval = res.returnValue;
    const value = retval ? parser(scValToNative(retval)) : parser(undefined);
    return { status: "SUCCESS", value, txHash, ledger: res.ledger ?? null };
  }

  /** Latest closed ledger sequence known to the RPC node. */
  async getLatestLedgerSequence(): Promise<number> {
    return (await this.server.getLatestLedger()).sequence;
  }

  /**
   * Whether a `NOT_FOUND` transaction can never take effect.
   *
   * RPC nodes prune history, so `isProvenExpiredNonInclusion` alone can stay false forever.
   * Once `maxTime` has passed, the source account settles it: applying the transaction would
   * have advanced the account to `meta.sequence`, so a lower sequence proves it never ran.
   */
  async isExpiredWithoutInclusion(
    lookup: Parameters<typeof isProvenExpiredNonInclusion>[0],
    meta: SubmittedTxInfo | null | undefined,
  ): Promise<boolean> {
    if (isProvenExpiredNonInclusion(lookup, meta)) return true;
    if (
      lookup.status !== "NOT_FOUND" ||
      !meta?.sourceAddress ||
      !meta.sequence ||
      meta.maxTimeUnix === null ||
      typeof lookup.latestLedgerCloseTime !== "number" ||
      lookup.latestLedgerCloseTime <= meta.maxTimeUnix
    ) {
      return false;
    }
    try {
      const account = await this.server.getAccount(meta.sourceAddress);
      return BigInt(account.sequenceNumber()) < BigInt(meta.sequence);
    } catch {
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Payment token (Testnet USDC by default)
  // -------------------------------------------------------------------------

  async getTokenBalance(
    address: string,
    tokenContractId: string = this.config.tokenContractId,
  ): Promise<bigint> {
    return this.simulateCall({
      contractLabel: "token",
      contractId: tokenContractId,
      method: "balance",
      args: [addressScVal(address)],
      sourceAddress: address,
      parser: (v) => toBigInt(v),
    });
  }

  /** The payment token balance, or null when the account has no trustline (`Error(Contract, #13)`). */
  async getPaymentBalance(address: string): Promise<bigint | null> {
    try {
      return await this.getTokenBalance(address);
    } catch (err) {
      if (
        err instanceof SorobanCallError &&
        err.contractLabel === "token" &&
        err.code === TRUSTLINE_MISSING_CODE
      ) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Give a wallet the CLI owns at least `minimumUnits` of the payment token. When it has less (or
   * no trustline), one classic transaction adds the trustline if needed and swaps Friendbot XLM for
   * enough to reach `targetUnits`. Re-running is safe: a wallet that already holds enough sends
   * nothing.
   */
  async ensurePaymentBalance(params: {
    signer: Keypair;
    minimumUnits: bigint;
    targetUnits: bigint;
    maxXlmPerUsdc?: number;
  }): Promise<PaymentSetupResult> {
    const address = params.signer.publicKey();
    const asset = paymentAsset(this.config);
    const before = await this.getPaymentBalance(address);
    if (before !== null && before >= params.minimumUnits) {
      return { balanceUnits: before, boughtUnits: 0n, addedTrustline: false, txHash: null };
    }
    const target = params.targetUnits > params.minimumUnits ? params.targetUnits : params.minimumUnits;
    const buyUnits = target - (before ?? 0n);
    const source = await this.server.getAccount(address);
    const tx = buildPaymentSetupTx({
      source,
      networkPassphrase: this.config.networkPassphrase,
      asset,
      addTrustline: before === null,
      buyUnits,
      maxXlmPerUnit: params.maxXlmPerUsdc ?? TESTNET_DEFAULTS.maxXlmPerUsdc,
    });
    tx.sign(params.signer);
    const txHash = await this.submitClassicTransaction(tx, `${asset.getCode()} wallet setup`);
    const after = await this.getPaymentBalance(address);
    if (after === null || after < params.minimumUnits) {
      throw new Error(
        `Wallet setup transaction ${txHash} succeeded, but ${address} now holds ${after === null ? "no trustline" : formatUsdc(after)}, less than ${formatUsdc(params.minimumUnits)}.`,
      );
    }
    return { balanceUnits: after, boughtUnits: buyUnits, addedTrustline: before === null, txHash };
  }

  /**
   * Make sure `signer` can pay `neededUnits` before anything is locked. Wallets the CLI created
   * (`autoFund`) are set up and topped up with test XLM; any other wallet is only checked, and a
   * shortfall throws `PaymentBalanceError` saying how much is needed and how to get it.
   */
  async ensureSpendable(
    signer: Keypair,
    neededUnits: bigint,
    opts: { autoFund: boolean; purpose: string; log?: (line: string) => void },
  ): Promise<void> {
    const address = signer.publicKey();
    if (opts.autoFund) {
      const walletTarget = BigInt(TESTNET_DEFAULTS.walletUsdcTarget) * UNITS_PER_USDC;
      const setup = await this.ensurePaymentBalance({
        signer,
        minimumUnits: neededUnits,
        targetUnits: neededUnits > walletTarget ? neededUnits : walletTarget,
      });
      if (setup.txHash) {
        opts.log?.(
          `Bought ${formatUsdc(setup.boughtUnits)} with test XLM for ${address}${setup.addedTrustline ? " (and added the USDC trustline)" : ""}; balance ${formatUsdc(setup.balanceUnits)} (tx ${setup.txHash}).`,
        );
      }
      return;
    }
    const balance = await this.getPaymentBalance(address);
    if (balance === null || balance < neededUnits) {
      throw new PaymentBalanceError({
        address,
        neededUnits,
        balanceUnits: balance,
        purpose: opts.purpose,
        assetCode: this.config.assetCode,
        assetIssuer: this.config.assetIssuer,
      });
    }
  }

  /** Send a signed classic transaction through Soroban RPC and wait for it. Returns its hash. */
  protected async submitClassicTransaction(tx: Transaction, label: string): Promise<string> {
    const txHash = Buffer.from(tx.hash()).toString("hex");
    const sent = await this.server.sendTransaction(tx);
    if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
      const detail =
        sent.status === "ERROR" && sent.errorResult
          ? describeTransactionResult(sent.errorResult)
          : sent.status;
      throw new Error(`${label} transaction ${txHash} was rejected: ${detail}.`);
    }
    let res = await this.server.getTransaction(txHash);
    for (
      let attempt = 0;
      attempt < 45 && res.status === rpc.Api.GetTransactionStatus.NOT_FOUND;
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      res = await this.server.getTransaction(txHash);
    }
    if (res.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
      throw new Error(`${label} transaction ${txHash} was not confirmed in time. Run the command again; it only buys what is still missing.`);
    }
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`${label} transaction ${txHash} failed: ${describeTransactionResult(res.resultXdr)}.`);
    }
    return txHash;
  }
}
