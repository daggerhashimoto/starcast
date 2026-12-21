/**
 * Payment-token (USDC) setup and balance checks, mirroring `cli/src/stellar.ts`.
 *
 * - A wallet this app created (the browser session wallet and the demo provider) is set up
 *   automatically: one classic transaction adds the USDC trustline if it is missing and buys what
 *   is missing with its Friendbot XLM (`changeTrust`, then `pathPaymentStrictReceive` to itself).
 * - A wallet the user connected (Varial/Freighter) is never swapped for silently. Its balance is
 *   checked before any deposit, and a `PaymentBalanceError` says how much it needs. The user can
 *   then approve the same transaction explicitly ("Get test USDC").
 */
import type { Account, Asset, Transaction } from "@stellar/stellar-sdk";
import { formatUsdc, UNITS_PER_USDC, formatUsdcUnits } from "../config/contracts";
import type { ContractConfig, WalletSigner } from "../types/soroban";
import { loadStellarSdk, type StellarSdkModule } from "./stellarSdk";
import { PaymentTokenError } from "./mpp";
import { readOpmlJudgeStakeConfig } from "./stellar";
import { fetchPaymentBalance, loadSourceAccount, submitClassicTransaction } from "./wallet";

/** USDC a wallet this app creates buys with its Friendbot XLM. */
export const WALLET_USDC_TARGET = 50n * UNITS_PER_USDC;
/** Most test XLM a setup may spend per USDC bought. */
export const MAX_XLM_PER_USDC = 5;
/** Where to get Testnet USDC outside this app. */
export const USDC_FAUCET_URL = "https://faucet.circle.com";

export type PaymentBalanceErrorCode = "trustline_missing" | "insufficient_balance";

/** The wallet cannot pay for a deposit. Nothing was sent. */
export class PaymentBalanceError extends Error {
  readonly code: PaymentBalanceErrorCode;
  readonly address: string;
  readonly neededUnits: bigint;
  /** Null when the wallet has no trustline. */
  readonly balanceUnits: bigint | null;
  readonly purpose: string;

  constructor(params: {
    address: string;
    neededUnits: bigint;
    balanceUnits: bigint | null;
    purpose: string;
    assetCode: string;
    assetIssuer: string;
  }) {
    const { address, neededUnits, balanceUnits, purpose, assetCode, assetIssuer } = params;
    const howTo = `Use Get test ${assetCode} to swap test XLM for it on the Stellar DEX, or use Circle's faucet (${USDC_FAUCET_URL}). Nothing was deposited.`;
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
    this.purpose = purpose;
  }
}

export interface PaymentSetupResult {
  balanceUnits: bigint;
  boughtUnits: bigint;
  addedTrustline: boolean;
  txHash: string | null;
}

/** The classic asset behind the payment token, checked against the configured contract ID. */
export function paymentAsset(sdk: StellarSdkModule, config: ContractConfig): Asset {
  const asset = new sdk.Asset(config.assetCode, config.assetIssuer);
  const contractId = asset.contractId(config.networkPassphrase);
  if (contractId !== config.tokenContractId) {
    throw new Error(
      `Payment token ${config.tokenContractId} is not the contract of ${config.assetCode}:${config.assetIssuer} on this network (that is ${contractId}). Set the payment asset code and issuer in Settings to match the token.`,
    );
  }
  return asset;
}

/**
 * One classic transaction that adds the trustline (if asked) and buys `buyUnits` of the asset with
 * XLM, spending at most `maxXlmPerUnit` XLM per unit. The fee covers every operation.
 */
export function buildPaymentSetupTx(
  sdk: StellarSdkModule,
  params: {
    source: Account;
    networkPassphrase: string;
    asset: Asset;
    addTrustline: boolean;
    buyUnits: bigint;
    maxXlmPerUnit: number;
  },
): Transaction {
  if (!Number.isInteger(params.maxXlmPerUnit) || params.maxXlmPerUnit < 1) {
    throw new Error(`maxXlmPerUnit must be a positive integer, got ${params.maxXlmPerUnit}.`);
  }
  const { TransactionBuilder, Operation, Asset: AssetClass, BASE_FEE } = sdk;
  const builder = new TransactionBuilder(params.source, {
    fee: BASE_FEE,
    networkPassphrase: params.networkPassphrase,
  });
  if (params.addTrustline) {
    builder.addOperation(Operation.changeTrust({ asset: params.asset }));
  }
  if (params.buyUnits > 0n) {
    builder.addOperation(
      Operation.pathPaymentStrictReceive({
        sendAsset: AssetClass.native(),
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

/**
 * Make sure `signer` holds at least `minimumUnits`. If it does, nothing is sent. Otherwise one
 * transaction adds the trustline when missing and buys up to `max(targetUnits, minimumUnits)`.
 * Safe to repeat: a second call with the balance in place sends nothing.
 */
export async function ensurePaymentBalance(params: {
  config: ContractConfig;
  signer: WalletSigner;
  minimumUnits: bigint;
  targetUnits: bigint;
  maxXlmPerUsdc?: number;
  status?: (message: string) => void;
}): Promise<PaymentSetupResult> {
  const { config, signer } = params;
  const address = signer.address;
  // The balance read below is the asset's; it only means something if the asset is the token's.
  const sdk = await loadStellarSdk();
  const asset = paymentAsset(sdk, config);
  const before = await fetchPaymentBalance(address, config);
  if (before !== null && before >= params.minimumUnits) {
    return { balanceUnits: before, boughtUnits: 0n, addedTrustline: false, txHash: null };
  }
  const goal = params.targetUnits > params.minimumUnits ? params.targetUnits : params.minimumUnits;
  const buyUnits = goal - (before ?? 0n);
  const addTrustline = before === null;
  params.status?.(
    addTrustline
      ? `Adding the ${config.assetCode} trustline and buying ${formatUsdc(buyUnits)} with test XLM…`
      : `Buying ${formatUsdc(buyUnits)} with test XLM…`,
  );
  const tx = buildPaymentSetupTx(sdk, {
    source: await loadSourceAccount(address, config),
    networkPassphrase: config.networkPassphrase,
    asset,
    addTrustline,
    buyUnits,
    maxXlmPerUnit: params.maxXlmPerUsdc ?? MAX_XLM_PER_USDC,
  });
  const signed = await signer.signTransactionXdr(tx.toXDR(), config.networkPassphrase);
  const txHash = await submitClassicTransaction(signed, config, `The ${config.assetCode} setup`);
  const after = await fetchPaymentBalance(address, config);
  if (after === null || after < params.minimumUnits) {
    throw new Error(
      `The ${config.assetCode} setup confirmed (tx ${txHash}), but the balance still reads ${after === null ? "no trustline" : formatUsdc(after)}. Refresh and retry.`,
    );
  }
  return { balanceUnits: after, boughtUnits: buyUnits, addedTrustline: addTrustline, txHash };
}

/**
 * Before locking `neededUnits` (a deposit, top-up, stake or bond): a wallet this app created
 * (`session` signer) buys what is missing; a connected wallet is only checked, and a
 * `PaymentBalanceError` says what it needs.
 */
export async function ensureSpendable(params: {
  config: ContractConfig;
  signer: WalletSigner;
  neededUnits: bigint;
  purpose: string;
  status?: (message: string) => void;
}): Promise<PaymentSetupResult | null> {
  const { config, signer, neededUnits, purpose } = params;
  if (neededUnits <= 0n) return null;
  if (signer.mode === "session") {
    return ensurePaymentBalance({
      config,
      signer,
      minimumUnits: neededUnits,
      targetUnits: neededUnits > WALLET_USDC_TARGET ? neededUnits : WALLET_USDC_TARGET,
      status: params.status,
    });
  }
  paymentAsset(await loadStellarSdk(), config);
  const balance = await fetchPaymentBalance(signer.address, config);
  if (balance === null || balance < neededUnits) {
    throw new PaymentBalanceError({
      address: signer.address,
      neededUnits,
      balanceUnits: balance,
      purpose,
      assetCode: config.assetCode,
      assetIssuer: config.assetIssuer,
    });
  }
  return null;
}

/**
 * Before staking (`stakeUnits`) or posting the challenger bond (`stakeUnits` null) on the judge:
 * refuse a judge that stakes another token, and make sure `signer` holds the amount.
 */
export async function prepareJudgeDeposit(params: {
  config: ContractConfig;
  signer: WalletSigner;
  stakeUnits: bigint | null;
  status?: (message: string) => void;
}): Promise<void> {
  const { config, signer, stakeUnits } = params;
  // A channel saved before the move to USDC carries no `tokenContractId`: its judge takes the
  // token it was opened in, so there is no USDC to check. Settle it as before.
  if (!config.tokenContractId) return;
  const judge = await readOpmlJudgeStakeConfig(config, signer.address);
  if (judge?.stakeToken && judge.stakeToken !== config.tokenContractId) {
    throw new PaymentTokenError(
      "token_mismatch",
      `opml-judge ${config.opmlJudgeId} takes stakes and bonds in token ${judge.stakeToken}, but this client pays in ${config.tokenContractId} (${config.assetCode}). Nothing was staked.`,
      judge.stakeToken,
      config.tokenContractId,
    );
  }
  const units = stakeUnits ?? judge?.challengerBond ?? 0n;
  await ensureSpendable({
    config,
    signer,
    neededUnits: units,
    purpose: stakeUnits === null ? "The challenger bond" : "The stake",
    status: params.status,
  });
}
