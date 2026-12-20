import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  ScInt,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  DEFAULT_NETWORK_PASSPHRASE,
  TESTNET_DEPLOYER_ADDRESS,
  formatStroopsToXlm,
} from "../config/contracts";
import {
  SorobanContractError,
  type BitGuardClassId,
  type CartridgeInfo,
  type ClassificationResult,
  type ContractConfig,
  type EscrowRecord,
  type EscrowStatus,
  type ExecutionMeta,
  type GenerationStep,
  type MppChannelFactoryConfig,
  type MppChannelStatus,
  type MppStreamChannelRecord,
  type OpmlDisputeState,
  type OpmlFraudProof,
  type OpmlFraudVerdict,
  type OpmlJob,
  type OpmlJobStatus,
  type OpmlModelConfig,
  type SessionSummary,
  type SorobanContractName,
  type TransferReceipt,
  type WalletSigner,
} from "../types/soroban";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

const ENGINE_ERROR_NAMES: Record<number, string> = {
  1: "CartridgeNotFound",
  2: "CartridgeNotFinalized",
  3: "CartridgeAlreadyExists",
  4: "InvalidChunkIndex",
  5: "HashMismatch",
  6: "Unauthorized",
  7: "CartridgeAlreadyFinalized",
  8: "InvalidHeader",
  9: "InvalidWeights",
  10: "InferenceFailed",
  11: "InvalidModelMode",
  12: "SessionNotFound",
  13: "SessionFinished",
};

const VAULT_ERROR_NAMES: Record<number, string> = {
  1: "NotInitialized",
  2: "AlreadyInitialized",
  3: "BlockedPhishingMemo",
  4: "InvalidAmount",
};

const OPML_JUDGE_ERROR_NAMES: Record<number, string> = {
  1: "AlreadyInitialized",
  2: "NotInitialized",
  3: "InvalidConfig",
  4: "InsufficientStake",
  5: "JobNotFound",
  6: "InvalidJobStatus",
  7: "DisputeNotFound",
  8: "DisputeAlreadyResolved",
  9: "InvalidTurn",
  10: "BisectionAlreadyConverged",
  11: "BisectionNotConverged",
  12: "LayerMismatch",
  13: "InvalidDimensions",
  14: "InvalidWeightProof",
  15: "InvalidTraceProof",
  16: "InvalidOutputProof",
  17: "InvalidMathInput",
  18: "ModelNotFound",
  19: "UnsupportedQuantScheme",
};

const AI_ARBITER_ERROR_NAMES: Record<number, string> = {
  1: "AlreadyInitialized",
  2: "NotInitialized",
  3: "InvalidAmount",
  4: "EscrowNotFound",
  5: "InvalidEscrowStatus",
  6: "JobNotResolved",
  7: "InvalidStake",
};

const MPP_CHANNEL_ERROR_NAMES: Record<number, string> = {
  1: "AlreadyInitialized",
  2: "NotInitialized",
  3: "InvalidDeposit",
  4: "InvalidPrice",
  5: "InvalidWindow",
  6: "InvalidModelSlot",
  7: "ChannelNotFound",
  8: "InvalidChannelStatus",
  9: "InvalidVoucherSeq",
  10: "InvalidClaimAmount",
  11: "AmountExceedsDeposit",
  12: "AmountExceedsTokenLimit",
  13: "ArithmeticOverflow",
  14: "JobNotFound",
  15: "JobWorkerMismatch",
  16: "JobModelMismatch",
  17: "JobTraceMismatch",
  18: "JobResponseMismatch",
  19: "JobAlreadySlashed",
  20: "ChallengeWindowActive",
  21: "DisputeInProgress",
  22: "ChannelNotExpired",
};

export function quantSchemeLabel(scheme: number): string {
  if (scheme === 0) return "TERNARY 1.58";
  if (scheme === 1) return "INT8";
  if (scheme === 2) return "INT4";
  return `SCHEME #${scheme}`;
}

/** Compute SHA-256 hex digest of UTF-8 text (matches Python hashlib.sha256). */
export async function sha256Hex(text: string): Promise<string> {
  const data = textEncoder.encode(text);
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", data);
    return bytesToHex(new Uint8Array(digest));
  }
  // Minimal pure-JS SHA-256 fallback for non-secure HTTP contexts
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const H = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ];
  const bitLen = data.length * 8;
  const paddedLen = (((data.length + 9 + 63) >> 6) << 6);
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }
  return H.map((v) => v.toString(16).padStart(8, "0")).join("");
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/i, "");
  if (clean.length % 2 !== 0) {
    throw new Error(`Invalid hex string length (${clean.length}): must be even.`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) {
      throw new Error(`Invalid hex character at offset ${i * 2}.`);
    }
    out[i] = byte;
  }
  return out;
}

export function utf8BytesScVal(text: string): xdr.ScVal {
  return nativeToScVal(textEncoder.encode(text), { type: "bytes" });
}

export function bytesHexScVal(hex: string): xdr.ScVal {
  return nativeToScVal(hexToBytes(hex), { type: "bytes" });
}

export function vecBytesHexScVal(hexes: string[]): xdr.ScVal {
  return xdr.ScVal.scvVec(
    hexes.map((hex) => nativeToScVal(hexToBytes(hex), { type: "bytes" })),
  );
}

export function u32ScVal(value: number): xdr.ScVal {
  return nativeToScVal(value >>> 0, { type: "u32" });
}

export function i32ScVal(value: number): xdr.ScVal {
  return nativeToScVal(value | 0, { type: "i32" });
}

export function boolScVal(value: boolean): xdr.ScVal {
  return nativeToScVal(Boolean(value), { type: "bool" });
}

export function u64ScVal(value: bigint | number): xdr.ScVal {
  return new ScInt(BigInt(value)).toU64();
}

export function i128ScVal(value: bigint | number | string): xdr.ScVal {
  return new ScInt(BigInt(value)).toI128();
}

export function addressScVal(address: string): xdr.ScVal {
  return new Address(address).toScVal();
}

function toUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return Uint8Array.from(value.map((n) => Number(n)));
  if (typeof value === "string") return textEncoder.encode(value);
  return new Uint8Array();
}

export function bytesToHex(value: Uint8Array): string {
  return Array.from(value)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function toNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") return Number(value);
  return 0;
}

function toBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  if (typeof value === "string") return BigInt(value);
  return 0n;
}

export function classIdToLabel(classId: number): "SAFE" | "SPAM" | "PHISHING" {
  if (classId === 1) return "SPAM";
  if (classId === 2) return "PHISHING";
  return "SAFE";
}

export function decodeTokenLabel(
  tokenId: number,
  winningTokenId?: number,
  winningTokenText?: string,
): string {
  if (winningTokenId !== undefined && tokenId === winningTokenId) {
    if (tokenId === 2) return "<EOS>";
    if (winningTokenText !== undefined) {
      return formatVisibleTokenText(winningTokenText);
    }
  }
  if (tokenId === 0) return "<PAD>";
  if (tokenId === 1) return "<UNK>";
  if (tokenId === 2) return "<EOS>";
  if (tokenId >= 3 && tokenId <= 129) {
    const ch = String.fromCharCode(tokenId - 2);
    return formatVisibleTokenText(ch);
  }
  return `subword #${tokenId}`;
}

export function formatVisibleTokenText(text: string): string {
  if (text === "") return "<EMPTY>";
  if (text === " ") return "\" \" (space)";
  if (text === "\n") return "\\n";
  if (text === "\t") return "\\t";
  return `"${text.replace(/\n/g, "\\n")}"`;
}

function parseContractError(
  rawError: string,
  contract: SorobanContractName,
  txHash?: string | null,
  ledger?: number | null,
): SorobanContractError {
  const match = rawError.match(/Error\(Contract,\s*#(\d+)\)/i);
  const code = match ? Number.parseInt(match[1], 10) : null;
  const map =
    contract === "mpp-stream-channel"
      ? MPP_CHANNEL_ERROR_NAMES
      : contract === "guarded-vault"
        ? VAULT_ERROR_NAMES
        : contract === "opml-judge"
          ? OPML_JUDGE_ERROR_NAMES
          : contract === "ai-arbiter"
            ? AI_ARBITER_ERROR_NAMES
            : ENGINE_ERROR_NAMES;
  const codeName = code !== null ? (map[code] ?? `ContractError#${code}`) : null;
  const isPhishingBlock = contract === "guarded-vault" && code === 3;
  const lower = rawError.toLowerCase();
  const isMethodMissing =
    lower.includes("missingvalue") ||
    lower.includes("missing function") ||
    lower.includes("unknown function") ||
    lower.includes("invalidaction") ||
    (lower.includes("wasmvm") && lower.includes("function"));

  let friendly = rawError;
  if (isPhishingBlock) {
    friendly =
      "Atomic revert: GuardedVault synchronously invoked BitGuard on-chain, classified this memo as PHISHING, and aborted with Error(Contract, #3) BlockedPhishingMemo.";
  } else if (contract === "bitsoroban-engine" && code === 1) {
    friendly =
      "CartridgeNotFound (Error #1): This cartridge ID is not registered on the configured Engine contract.";
  } else if (contract === "bitsoroban-engine" && code === 2) {
    friendly =
      "CartridgeNotFinalized (Error #2): Cartridge weights have not yet passed on-chain SHA-256 finalization.";
  } else if (contract === "bitsoroban-engine" && code === 13) {
    friendly =
      "SessionFinished (Error #13): This generation session already reached <EOS> or max sequence length.";
  } else if (contract === "opml-judge" && code === 4) {
    friendly =
      "InsufficientStake (Error #4): Submitted stake is below the OpML Judge contract's minimum bond requirement.";
  } else if (contract === "opml-judge" && code === 14) {
    friendly =
      "InvalidWeightProof (Error #14): Weight row failed Protocol 25 Poseidon2 Merkle verification against the anchored model_weights_root.";
  } else if (contract === "opml-judge" && code === 15) {
    friendly =
      "InvalidTraceProof (Error #15): Layer trace proof failed Protocol 25 Poseidon2 verification against the worker's committed trace_root.";
  } else if (contract === "opml-judge" && code === 16) {
    friendly =
      "InvalidOutputProof (Error #16): Claimed output row scalar failed Poseidon2 Merkle verification against output_rows_root.";
  } else if (contract === "opml-judge" && code === 18) {
    friendly =
      "ModelNotFound (Error #18): This model slot is not registered on the configured opml-judge v2 contract.";
  } else if (contract === "ai-arbiter" && code === 6) {
    friendly =
      "JobNotResolved (Error #6): The bound OpML inference job is still Pending or Disputed. Finalize or slash it on opml-judge before settling this escrow.";
  } else if (contract === "ai-arbiter" && code === 5) {
    friendly =
      "InvalidEscrowStatus (Error #5): This escrow is not in the required status for this step (it may already have a bound verdict or be settled).";
  } else if (contract === "mpp-stream-channel" && code === 17) {
    friendly =
      "JobTraceMismatch (Error #17): The bound opml-judge job's Poseidon2 trace_root does not match the signed MPP voucher.";
  } else if (contract === "mpp-stream-channel" && code === 20) {
    friendly =
      "ChallengeWindowActive (Error #20): Challenge window is still open while opml-judge job is Pending. Finalize or slash the job before settling.";
  } else if (contract === "mpp-stream-channel" && code === 21) {
    friendly =
      "DisputeInProgress (Error #21): Channel funds are frozen while Poseidon2 bisection is active on opml-judge.";
  } else if (contract === "mpp-stream-channel" && code === 22) {
    friendly =
      "ChannelNotExpired (Error #22): This channel has not reached its expiry ledger yet. Wait until expiry or settle normally with a receipt.";
  } else if (codeName) {
    friendly = `${codeName} (Error #${code}): ${rawError}`;
  } else if (isMethodMissing) {
    friendly =
      contract === "mpp-stream-channel"
        ? "Method not found on the configured mpp-stream-channel contract. Verify the MPP Channel Contract ID in Contract Settings."
        : contract === "opml-judge"
          ? "Method not found on the configured opml-judge contract. Verify the opml-judge v2 Contract ID in Contract Settings."
          : contract === "ai-arbiter"
            ? "Method not found on the configured ai-arbiter contract. Verify the AI Arbiter Contract ID in Contract Settings."
            : "Method not found on the configured Engine contract. Deploy BitSoroban Engine v2 and update Engine ID in Contract Settings.";
  }

  return new SorobanContractError({
    message: friendly,
    contract,
    code,
    codeName,
    isPhishingBlock,
    isMethodMissing,
    txHash: txHash ?? null,
    ledger: ledger ?? null,
    rawMessage: rawError,
  });
}

function createServer(config: ContractConfig): rpc.Server {
  return new rpc.Server(config.rpcUrl);
}

async function simulateCall<T>(params: {
  config: ContractConfig;
  contract: SorobanContractName;
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  sourceAddress?: string | null;
  parser: (nativeVal: unknown) => T;
}): Promise<{ value: T; meta: ExecutionMeta }> {
  const started = performance.now();
  if (params.config.networkPassphrase !== DEFAULT_NETWORK_PASSPHRASE) {
    throw new SorobanContractError({
      message: "Refusing to submit on-chain transaction outside Stellar Testnet.",
      contract: params.contract,
    });
  }
  const server = createServer(params.config);
  const contract = new Contract(params.contractId);
  const simAccount = new Account(
    params.sourceAddress || TESTNET_DEPLOYER_ADDRESS,
    "0",
  );

  const tx = new TransactionBuilder(simAccount, {
    fee: BASE_FEE,
    networkPassphrase: params.config.networkPassphrase,
  })
    .addOperation(contract.call(params.method, ...params.args))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  const elapsedMs = Math.round(performance.now() - started);

  if (rpc.Api.isSimulationError(sim)) {
    throw parseContractError(sim.error, params.contract);
  }

  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result?.retval) {
    throw new SorobanContractError({
      message: `Simulation succeeded without a return value for ${params.method}.`,
      contract: params.contract,
    });
  }

  const native = scValToNative(sim.result.retval);
  const minFee = sim.minResourceFee ?? null;
  const estTotalStroops = minFee
    ? (BigInt(minFee) + BigInt(BASE_FEE)).toString()
    : null;

  return {
    value: params.parser(native),
    meta: {
      mode: "simulate",
      txHash: null,
      ledger: sim.latestLedger ?? null,
      feeStroops: estTotalStroops,
      feeXlm: estTotalStroops ? formatStroopsToXlm(estTotalStroops) : null,
      minResourceFeeStroops: minFee,
      elapsedMs,
      timestampIso: new Date().toISOString(),
    },
  };
}

async function executeCall<T>(params: {
  config: ContractConfig;
  contract: SorobanContractName;
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  signer: WalletSigner;
  parser: (nativeVal: unknown) => T;
}): Promise<{ value: T; meta: ExecutionMeta }> {
  const started = performance.now();
  if (params.config.networkPassphrase !== DEFAULT_NETWORK_PASSPHRASE) {
    throw new SorobanContractError({
      message: "Refusing to submit on-chain transaction outside Stellar Testnet.",
      contract: params.contract,
    });
  }
  const server = createServer(params.config);
  const contract = new Contract(params.contractId);

  let sourceAccount: Account;
  try {
    sourceAccount = await server.getAccount(params.signer.address);
  } catch {
    throw new SorobanContractError({
      message:
        "Wallet account is not yet funded on Stellar Testnet. Click 'Fund 10,000 XLM' in the top bar first.",
      contract: params.contract,
    });
  }

  const rawTx = new TransactionBuilder(sourceAccount, {
    fee: BASE_FEE,
    networkPassphrase: params.config.networkPassphrase,
  })
    .addOperation(contract.call(params.method, ...params.args))
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(rawTx);
  if (rpc.Api.isSimulationError(sim)) {
    throw parseContractError(sim.error, params.contract);
  }

  const preparedTx = rpc.assembleTransaction(rawTx, sim).build();
  const signedXdr = await params.signer.signTransactionXdr(
    preparedTx.toXDR(),
    params.config.networkPassphrase,
  );
  const signedTx = TransactionBuilder.fromXDR(
    signedXdr,
    params.config.networkPassphrase,
  );

  const sendRes = await server.sendTransaction(signedTx);
  if (sendRes.status === "ERROR") {
    let errText = "Transaction rejected by Soroban RPC.";
    if (sendRes.errorResult) {
      try {
        errText = `Transaction rejected: ${sendRes.errorResult.result.type}`;
      } catch {
        errText = "Transaction rejected by Soroban RPC (ERROR status).";
      }
    }
    throw parseContractError(errText, params.contract, sendRes.hash);
  }

  const txHash = sendRes.hash;
  let finalRes: rpc.Api.GetTransactionResponse = await server.getTransaction(
    txHash,
  );

  for (
    let attempt = 0;
    attempt < 60 &&
    finalRes.status === rpc.Api.GetTransactionStatus.NOT_FOUND;
    attempt++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    finalRes = await server.getTransaction(txHash);
  }

  const elapsedMs = Math.round(performance.now() - started);

  if (finalRes.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    throw new SorobanContractError({
      message: `Transaction ${txHash.slice(0, 12)}... is still pending confirmation on Stellar Testnet.`,
      contract: params.contract,
      txHash,
    });
  }

  if (finalRes.status === rpc.Api.GetTransactionStatus.FAILED) {
    let feeText = "";
    try {
      feeText = ` (fee charged: ${finalRes.resultXdr.feeCharged.toString()} stroops)`;
    } catch {
      // Ignore
    }
    throw parseContractError(
      `On-chain transaction failed at ledger ${finalRes.ledger}${feeText}.`,
      params.contract,
      txHash,
      finalRes.ledger,
    );
  }

  // SUCCESS
  let feeStroops: string | null = null;
  try {
    feeStroops = finalRes.resultXdr.feeCharged.toString();
  } catch {
    feeStroops = sim.minResourceFee ?? null;
  }

  const retVal = finalRes.returnValue;
  if (!retVal) {
    throw new SorobanContractError({
      message: `Transaction ${txHash.slice(0, 12)}... confirmed without a contract return value.`,
      contract: params.contract,
      txHash,
      ledger: finalRes.ledger,
    });
  }

  const native = scValToNative(retVal);

  return {
    value: params.parser(native),
    meta: {
      mode: "onchain",
      txHash,
      ledger: finalRes.ledger,
      feeStroops,
      feeXlm: feeStroops ? formatStroopsToXlm(feeStroops) : null,
      minResourceFeeStroops: sim.minResourceFee ?? null,
      elapsedMs,
      timestampIso: new Date().toISOString(),
    },
  };
}

function parseClassificationResult(raw: unknown): ClassificationResult {
  const obj = raw as Record<string, unknown>;
  const classId = toNumber(obj?.class_id) as BitGuardClassId;
  const rawLogits = Array.isArray(obj?.logits) ? obj.logits : [0, 0, 0];
  const logits: [number, number, number] = [
    toNumber(rawLogits[0] ?? 0),
    toNumber(rawLogits[1] ?? 0),
    toNumber(rawLogits[2] ?? 0),
  ];
  const confidenceBps = toNumber(obj?.confidence_bps);
  return {
    classId,
    label: classIdToLabel(classId),
    logits,
    confidenceBps,
    confidencePct: Number((confidenceBps / 100).toFixed(2)),
  };
}

function parseCartridgeInfo(raw: unknown): CartridgeInfo {
  const obj = raw as Record<string, unknown>;
  const hashBytes = toUint8Array(obj?.expected_hash);
  return {
    id: toNumber(obj?.id),
    owner: String(obj?.owner ?? ""),
    numChunks: toNumber(obj?.num_chunks),
    expectedHashHex: bytesToHex(hashBytes),
    finalized: Boolean(obj?.finalized),
  };
}

function parseTransferReceipt(raw: unknown): TransferReceipt {
  const obj = raw as Record<string, unknown>;
  const amountStroops = toBigInt(obj?.amount ?? 0);
  const classId = toNumber(obj?.class_id) as BitGuardClassId;
  const confidenceBps = toNumber(obj?.confidence_bps);
  const memoBytes = toUint8Array(obj?.memo);
  return {
    id: toBigInt(obj?.id ?? 0),
    sender: String(obj?.sender ?? ""),
    recipient: String(obj?.recipient ?? ""),
    amountStroops,
    amountXlm: formatStroopsToXlm(amountStroops),
    memoText: textDecoder.decode(memoBytes),
    classId,
    label: classIdToLabel(classId),
    confidenceBps,
    confidencePct: Number((confidenceBps / 100).toFixed(2)),
    spamFlagged: Boolean(obj?.spam_flagged),
    ledgerSequence: toNumber(obj?.ledger_sequence),
  };
}

function parseGenerationStep(raw: unknown): GenerationStep {
  const obj = raw as Record<string, unknown>;
  const tokenBytes = toUint8Array(obj?.token_bytes);
  const fullBytes = toUint8Array(obj?.full_text);
  const rawTopTokens = Array.isArray(obj?.top_tokens) ? obj.top_tokens : [];
  const rawTopLogits = Array.isArray(obj?.top_logits) ? obj.top_logits : [];

  return {
    sessionId: toBigInt(obj?.session_id ?? 0),
    step: toNumber(obj?.step),
    tokenId: toNumber(obj?.token_id),
    tokenBytes,
    tokenText: textDecoder.decode(tokenBytes),
    fullText: textDecoder.decode(fullBytes),
    topTokens: rawTopTokens.map((t) => toNumber(t)),
    topLogits: rawTopLogits.map((l) => toNumber(l)),
    isEos: Boolean(obj?.finished ?? obj?.is_eos),
  };
}

function parseSessionSummary(raw: unknown): SessionSummary {
  const obj = raw as Record<string, unknown>;
  const fullBytes = toUint8Array(obj?.full_text);
  return {
    sessionId: toBigInt(obj?.session_id ?? 0),
    cartridgeId: toNumber(obj?.cartridge_id),
    step: toNumber(obj?.step),
    tokenCount: toNumber(obj?.token_count),
    finished: Boolean(obj?.finished),
    fullText: textDecoder.decode(fullBytes),
  };
}

/** Query cartridge metadata from bitsoroban-engine (returns null if not found). */
export async function probeCartridge(
  config: ContractConfig,
  cartridgeId: number,
  sourceAddress?: string | null,
): Promise<CartridgeInfo | null> {
  try {
    const res = await simulateCall({
      config,
      contract: "bitsoroban-engine",
      contractId: config.engineId,
      method: "get_cartridge",
      args: [u32ScVal(cartridgeId)],
      sourceAddress,
      parser: parseCartridgeInfo,
    });
    return res.value;
  } catch (err) {
    if (err instanceof SorobanContractError && err.code === 1) {
      return null;
    }
    throw err;
  }
}

/** Cartridge #1 (BitGuard): classify(cartridge_id: u32, text: Bytes) */
export async function invokeBitGuardClassify(params: {
  config: ContractConfig;
  text: string;
  mode: "simulate" | "onchain";
  signer?: WalletSigner | null;
}): Promise<{ result: ClassificationResult; meta: ExecutionMeta }> {
  const args = [
    u32ScVal(params.config.bitguardCartridgeId),
    utf8BytesScVal(params.text),
  ];

  if (params.mode === "simulate") {
    const res = await simulateCall({
      config: params.config,
      contract: "bitsoroban-engine",
      contractId: params.config.engineId,
      method: "classify",
      args,
      sourceAddress: params.signer?.address,
      parser: parseClassificationResult,
    });
    return { result: res.value, meta: res.meta };
  }

  if (!params.signer) {
    throw new SorobanContractError({
      message: "Connect or fund a Stellar Testnet wallet to execute on-chain.",
      contract: "bitsoroban-engine",
    });
  }

  const res = await executeCall({
    config: params.config,
    contract: "bitsoroban-engine",
    contractId: params.config.engineId,
    method: "classify",
    args,
    signer: params.signer,
    parser: parseClassificationResult,
  });
  return { result: res.value, meta: res.meta };
}

/** GuardedVault: screen_memo(memo: Bytes) */
export async function invokeVaultScreenMemo(params: {
  config: ContractConfig;
  memo: string;
  sourceAddress?: string | null;
}): Promise<{ result: ClassificationResult; meta: ExecutionMeta }> {
  const res = await simulateCall({
    config: params.config,
    contract: "guarded-vault",
    contractId: params.config.vaultId,
    method: "screen_memo",
    args: [utf8BytesScVal(params.memo)],
    sourceAddress: params.sourceAddress,
    parser: parseClassificationResult,
  });
  return { result: res.value, meta: res.meta };
}

/** GuardedVault: safe_transfer_record(sender: Address, recipient: Address, amount: i128, memo: Bytes) */
export async function invokeVaultSafeTransfer(params: {
  config: ContractConfig;
  sender: string;
  recipient: string;
  amountXlm: number;
  memo: string;
  mode: "simulate" | "onchain";
  signer?: WalletSigner | null;
}): Promise<{ receipt: TransferReceipt; meta: ExecutionMeta }> {
  const amountStroops = BigInt(Math.round(params.amountXlm * 10_000_000));
  if (amountStroops <= 0n) {
    throw new SorobanContractError({
      message: "InvalidAmount (Error #4): Transfer amount must be greater than 0 XLM.",
      contract: "guarded-vault",
      code: 4,
      codeName: "InvalidAmount",
    });
  }

  const args = [
    addressScVal(params.sender),
    addressScVal(params.recipient),
    i128ScVal(amountStroops),
    utf8BytesScVal(params.memo),
  ];

  if (params.mode === "simulate") {
    const res = await simulateCall({
      config: params.config,
      contract: "guarded-vault",
      contractId: params.config.vaultId,
      method: "safe_transfer_record",
      args,
      sourceAddress: params.sender,
      parser: parseTransferReceipt,
    });
    return { receipt: res.value, meta: res.meta };
  }

  if (!params.signer) {
    throw new SorobanContractError({
      message:
        "Fund the Session Wallet or connect Varial (Freighter) to send on-chain.",
      contract: "guarded-vault",
    });
  }

  const res = await executeCall({
    config: params.config,
    contract: "guarded-vault",
    contractId: params.config.vaultId,
    method: "safe_transfer_record",
    args,
    signer: params.signer,
    parser: parseTransferReceipt,
  });
  return { receipt: res.value, meta: res.meta };
}

/**
 * Cartridge #2 (TinyStory): start_generation(...) -> GenerationStep
 * Supports both 4-arg (cartridge_id, prompt, temp_q10, seed) and 5-arg
 * (owner, cartridge_id, prompt, temp_q10, seed) signatures transparently.
 */
export async function invokeTinyStoryStart(params: {
  config: ContractConfig;
  prompt: string;
  tempQ10: number;
  seed: bigint;
  signer: WalletSigner;
}): Promise<{ step: GenerationStep; meta: ExecutionMeta }> {
  const args4 = [
    u32ScVal(params.config.tinystoryCartridgeId),
    utf8BytesScVal(params.prompt),
    u32ScVal(params.tempQ10),
    u64ScVal(params.seed),
  ];

  try {
    const res = await executeCall({
      config: params.config,
      contract: "bitsoroban-engine",
      contractId: params.config.engineId,
      method: "start_generation",
      args: args4,
      signer: params.signer,
      parser: parseGenerationStep,
    });
    return { step: res.value, meta: res.meta };
  } catch (err) {
    const raw = err instanceof SorobanContractError ? err.rawMessage : String(err);
    const looksLikeArityMismatch =
      raw.toLowerCase().includes("invalidinput") ||
      raw.toLowerCase().includes("arity") ||
      raw.toLowerCase().includes("argument") ||
      raw.toLowerCase().includes("wrong number");

    if (!looksLikeArityMismatch) {
      throw err;
    }

    // Retry with SPEC_V2_GEN 5-arg signature: (owner, cartridge_id, prompt, temp_q10, seed)
    const args5 = [addressScVal(params.signer.address), ...args4];
    const res = await executeCall({
      config: params.config,
      contract: "bitsoroban-engine",
      contractId: params.config.engineId,
      method: "start_generation",
      args: args5,
      signer: params.signer,
      parser: parseGenerationStep,
    });
    return { step: res.value, meta: res.meta };
  }
}

/** Cartridge #2 (TinyStory): step_generation(session_id: u64) -> GenerationStep */
export async function invokeTinyStoryStep(params: {
  config: ContractConfig;
  sessionId: bigint;
  signer: WalletSigner;
}): Promise<{ step: GenerationStep; meta: ExecutionMeta }> {
  const res = await executeCall({
    config: params.config,
    contract: "bitsoroban-engine",
    contractId: params.config.engineId,
    method: "step_generation",
    args: [u64ScVal(params.sessionId)],
    signer: params.signer,
    parser: parseGenerationStep,
  });
  return { step: res.value, meta: res.meta };
}

/** Cartridge #2 (TinyStory): get_session(session_id: u64) -> SessionSummary */
export async function invokeTinyStoryGetSession(params: {
  config: ContractConfig;
  sessionId: bigint;
  sourceAddress?: string | null;
}): Promise<{ summary: SessionSummary; meta: ExecutionMeta }> {
  const res = await simulateCall({
    config: params.config,
    contract: "bitsoroban-engine",
    contractId: params.config.engineId,
    method: "get_session",
    args: [u64ScVal(params.sessionId)],
    sourceAddress: params.sourceAddress,
    parser: parseSessionSummary,
  });
  return { summary: res.value, meta: res.meta };
}

// ---------------------------------------------------------------------------
// Slot 03 — V4 Multi-Model Protocol 25 Poseidon2 OpML Judge (contracts/opml-judge)
// ---------------------------------------------------------------------------

function parseOpmlJobStatus(raw: unknown): OpmlJobStatus {
  if (typeof raw === "number" || typeof raw === "bigint") {
    const n = Number(raw);
    if (n === 1) return "Disputed";
    if (n === 2) return "Finalized";
    if (n === 3) return "Slashed";
    return "Pending";
  }
  const str = Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
  if (str === "Disputed" || str === "Finalized" || str === "Slashed") {
    return str;
  }
  return "Pending";
}

function parseOpmlModelConfig(raw: unknown): OpmlModelConfig {
  const obj = raw as Record<string, unknown>;
  const modelIdBytes = toUint8Array(obj?.model_id);
  const rootBytes = toUint8Array(obj?.model_weights_root);
  const minStakeStroops = toBigInt(obj?.min_stake ?? 0);
  return {
    modelSlot: toNumber(obj?.model_slot),
    modelId: textDecoder.decode(modelIdBytes),
    numLayers: toNumber(obj?.num_layers),
    dModel: toNumber(obj?.d_model),
    quantScheme: toNumber(obj?.quant_scheme),
    modelWeightsRootHex: bytesToHex(rootBytes),
    minStakeStroops,
    minStakeXlm: formatStroopsToXlm(minStakeStroops),
    admin: obj?.admin ? String(obj.admin) : undefined,
  };
}

function parseOpmlJob(raw: unknown): OpmlJob {
  const obj = raw as Record<string, unknown>;
  const stakeStroops = toBigInt(obj?.stake ?? 0);
  return {
    id: toBigInt(obj?.id ?? 0),
    modelSlot: toNumber(obj?.model_slot),
    worker: String(obj?.worker ?? ""),
    promptHashHex: bytesToHex(toUint8Array(obj?.prompt_hash)),
    responseHashHex: bytesToHex(toUint8Array(obj?.response_hash)),
    traceRootHex: bytesToHex(toUint8Array(obj?.trace_root)),
    stakeStroops,
    stakeXlm: formatStroopsToXlm(stakeStroops),
    status: parseOpmlJobStatus(obj?.status),
    createdLedger: toNumber(obj?.created_ledger),
  };
}

function parseOpmlDisputeState(raw: unknown): OpmlDisputeState {
  const obj = raw as Record<string, unknown>;
  return {
    jobId: toBigInt(obj?.job_id ?? 0),
    challenger: String(obj?.challenger ?? ""),
    lo: toNumber(obj?.lo),
    hi: toNumber(obj?.hi),
    round: toNumber(obj?.round),
    awaitingChallenger: Boolean(obj?.awaiting_challenger),
    pendingMidIdx: toNumber(obj?.pending_mid_idx),
    pendingMidHashHex: bytesToHex(toUint8Array(obj?.pending_mid_hash)),
    resolved: Boolean(obj?.resolved),
  };
}

function parseOpmlFraudVerdict(raw: unknown): OpmlFraudVerdict {
  const obj = raw as Record<string, unknown>;
  const slashedStakeStroops = toBigInt(obj?.slashed_stake ?? 0);
  return {
    jobId: toBigInt(obj?.job_id ?? 0),
    layerIdx: toNumber(obj?.layer_idx),
    rowIdx: toNumber(obj?.row_idx),
    claimedYQ10: toNumber(obj?.claimed_y_q10),
    computedYQ10: toNumber(obj?.computed_y_q10),
    fraudProven: Boolean(obj?.fraud_proven),
    slashedStakeStroops,
    slashedStakeXlm: formatStroopsToXlm(slashedStakeStroops),
  };
}

/** OpML Judge v2: get_model(model_slot: u32) -> ModelConfig */
export async function probeOpmlJudgeConfig(
  config: ContractConfig,
  sourceAddress?: string | null,
  modelSlotOverride?: number,
): Promise<OpmlModelConfig> {
  const slot = modelSlotOverride ?? config.opmlModelSlot;
  const res = await simulateCall({
    config,
    contract: "opml-judge",
    contractId: config.opmlJudgeId,
    method: "get_model",
    args: [u32ScVal(slot)],
    sourceAddress,
    parser: parseOpmlModelConfig,
  });
  return res.value;
}

/** OpML Judge v2: submit_inference(worker, model_slot, prompt_hash, response_hash, trace_root, stake) -> u64 */
export async function invokeOpmlSubmitInference(params: {
  config: ContractConfig;
  worker: string;
  modelSlot?: number;
  promptHashHex: string;
  responseHashHex: string;
  traceRootHex: string;
  stakeStroops: bigint;
  signer: WalletSigner;
}): Promise<{ jobId: bigint; meta: ExecutionMeta }> {
  const slot = params.modelSlot ?? params.config.opmlModelSlot;
  const res = await executeCall({
    config: params.config,
    contract: "opml-judge",
    contractId: params.config.opmlJudgeId,
    method: "submit_inference",
    args: [
      addressScVal(params.worker),
      u32ScVal(slot),
      bytesHexScVal(params.promptHashHex),
      bytesHexScVal(params.responseHashHex),
      bytesHexScVal(params.traceRootHex),
      i128ScVal(params.stakeStroops),
    ],
    signer: params.signer,
    parser: (nativeVal) => toBigInt(nativeVal),
  });
  return { jobId: res.value, meta: res.meta };
}

/** OpML Judge v2: open_dispute(challenger, job_id) -> DisputeState */
export async function invokeOpmlOpenDispute(params: {
  config: ContractConfig;
  challenger: string;
  jobId: bigint;
  signer: WalletSigner;
}): Promise<{ dispute: OpmlDisputeState; meta: ExecutionMeta }> {
  const res = await executeCall({
    config: params.config,
    contract: "opml-judge",
    contractId: params.config.opmlJudgeId,
    method: "open_dispute",
    args: [addressScVal(params.challenger), u64ScVal(params.jobId)],
    signer: params.signer,
    parser: parseOpmlDisputeState,
  });
  return { dispute: res.value, meta: res.meta };
}

/** OpML Judge v2: worker_commit_mid(job_id, mid_layer_hash) -> DisputeState */
export async function invokeOpmlWorkerCommitMid(params: {
  config: ContractConfig;
  jobId: bigint;
  midLayerHashHex: string;
  signer: WalletSigner;
}): Promise<{ dispute: OpmlDisputeState; meta: ExecutionMeta }> {
  const res = await executeCall({
    config: params.config,
    contract: "opml-judge",
    contractId: params.config.opmlJudgeId,
    method: "worker_commit_mid",
    args: [u64ScVal(params.jobId), bytesHexScVal(params.midLayerHashHex)],
    signer: params.signer,
    parser: parseOpmlDisputeState,
  });
  return { dispute: res.value, meta: res.meta };
}

/** OpML Judge v2: challenger_select_half(job_id, agrees_with_mid) -> DisputeState */
export async function invokeOpmlChallengerSelectHalf(params: {
  config: ContractConfig;
  jobId: bigint;
  agreesWithMid: boolean;
  signer: WalletSigner;
}): Promise<{ dispute: OpmlDisputeState; meta: ExecutionMeta }> {
  const res = await executeCall({
    config: params.config,
    contract: "opml-judge",
    contractId: params.config.opmlJudgeId,
    method: "challenger_select_half",
    args: [u64ScVal(params.jobId), boolScVal(params.agreesWithMid)],
    signer: params.signer,
    parser: parseOpmlDisputeState,
  });
  return { dispute: res.value, meta: res.meta };
}

/** OpML Judge v2: resolve_single_row_fraud(job_id, layer_idx, row_idx, input_max_abs_q10, input_qx, weight_row, eff_scale, claimed_y_q10, weight_proof, trace_layer_proof, output_row_proof, output_rows_root) -> FraudVerdict */
export async function invokeOpmlResolveSingleRowFraud(params: {
  config: ContractConfig;
  jobId: bigint;
  proof: OpmlFraudProof;
  signer: WalletSigner;
}): Promise<{ verdict: OpmlFraudVerdict; meta: ExecutionMeta }> {
  const { proof } = params;
  const weightRowHex = proof.weight_row_hex ?? proof.packed_weight_row_hex;
  const effScale = proof.eff_scale ?? proof.eff_scale_q24;
  if (!weightRowHex || effScale === undefined) {
    throw new SorobanContractError({
      message:
        "Fraud proof payload is missing weight_row_hex or eff_scale from the OpML worker.",
      contract: "opml-judge",
    });
  }
  const res = await executeCall({
    config: params.config,
    contract: "opml-judge",
    contractId: params.config.opmlJudgeId,
    method: "resolve_single_row_fraud",
    args: [
      u64ScVal(params.jobId),
      u32ScVal(proof.layer_idx),
      u32ScVal(proof.row_idx),
      i32ScVal(proof.input_max_abs_q10),
      bytesHexScVal(proof.input_qx_hex),
      bytesHexScVal(weightRowHex),
      i32ScVal(effScale),
      i32ScVal(proof.claimed_y_q10),
      vecBytesHexScVal(proof.weight_proof),
      vecBytesHexScVal(proof.trace_layer_proof),
      vecBytesHexScVal(proof.output_row_proof),
      bytesHexScVal(proof.output_rows_root),
    ],
    signer: params.signer,
    parser: parseOpmlFraudVerdict,
  });
  return { verdict: res.value, meta: res.meta };
}

/** OpML Judge v2: finalize_honest(job_id) -> InferenceJob */
export async function invokeOpmlFinalizeHonest(params: {
  config: ContractConfig;
  jobId: bigint;
  signer: WalletSigner;
}): Promise<{ job: OpmlJob; meta: ExecutionMeta }> {
  const res = await executeCall({
    config: params.config,
    contract: "opml-judge",
    contractId: params.config.opmlJudgeId,
    method: "finalize_honest",
    args: [u64ScVal(params.jobId)],
    signer: params.signer,
    parser: parseOpmlJob,
  });
  return { job: res.value, meta: res.meta };
}

/** OpML Judge v2: get_job(job_id) -> InferenceJob */
export async function invokeOpmlGetJob(params: {
  config: ContractConfig;
  jobId: bigint;
  sourceAddress?: string | null;
}): Promise<{ job: OpmlJob; meta: ExecutionMeta }> {
  const res = await simulateCall({
    config: params.config,
    contract: "opml-judge",
    contractId: params.config.opmlJudgeId,
    method: "get_job",
    args: [u64ScVal(params.jobId)],
    sourceAddress: params.sourceAddress,
    parser: parseOpmlJob,
  });
  return { job: res.value, meta: res.meta };
}

/** OpML Judge v2: get_dispute(job_id) -> DisputeState */
export async function invokeOpmlGetDispute(params: {
  config: ContractConfig;
  jobId: bigint;
  sourceAddress?: string | null;
}): Promise<{ dispute: OpmlDisputeState; meta: ExecutionMeta }> {
  const res = await simulateCall({
    config: params.config,
    contract: "opml-judge",
    contractId: params.config.opmlJudgeId,
    method: "get_dispute",
    args: [u64ScVal(params.jobId)],
    sourceAddress: params.sourceAddress,
    parser: parseOpmlDisputeState,
  });
  return { dispute: res.value, meta: res.meta };
}

/** OpML Judge v2: get_challenger_rewards(challenger) -> i128 */
export async function invokeOpmlGetChallengerRewards(params: {
  config: ContractConfig;
  challenger: string;
  sourceAddress?: string | null;
}): Promise<{ rewardsStroops: bigint; rewardsXlm: string; meta: ExecutionMeta }> {
  const res = await simulateCall({
    config: params.config,
    contract: "opml-judge",
    contractId: params.config.opmlJudgeId,
    method: "get_challenger_rewards",
    args: [addressScVal(params.challenger)],
    sourceAddress: params.sourceAddress ?? params.challenger,
    parser: (nativeVal) => toBigInt(nativeVal),
  });
  return {
    rewardsStroops: res.value,
    rewardsXlm: formatStroopsToXlm(res.value),
    meta: res.meta,
  };
}

// ---------------------------------------------------------------------------
// Tier 2 — Autonomous AI Escrow Arbiter (contracts/ai-arbiter)
// ---------------------------------------------------------------------------

function parseEscrowStatus(raw: unknown): EscrowStatus {
  if (typeof raw === "number" || typeof raw === "bigint") {
    const n = Number(raw);
    if (n === 1) return "PendingVerification";
    if (n === 2) return "PaidToBeneficiary";
    if (n === 3) return "RefundedToCreator";
    if (n === 4) return "VoidedByFraudProof";
    return "Open";
  }
  const str = Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
  if (
    str === "PendingVerification" ||
    str === "PaidToBeneficiary" ||
    str === "RefundedToCreator" ||
    str === "VoidedByFraudProof"
  ) {
    return str;
  }
  return "Open";
}

function parseOptionalAddress(raw: unknown): string | null {
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim();
  }
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === "string") {
    return raw[0].trim();
  }
  return null;
}

function parseEscrowRecord(raw: unknown): EscrowRecord {
  const obj = raw as Record<string, unknown>;
  const amountStroops = toBigInt(obj?.amount ?? 0);
  return {
    id: toBigInt(obj?.id ?? 0),
    creator: String(obj?.creator ?? ""),
    beneficiary: String(obj?.beneficiary ?? ""),
    modelSlot: toNumber(obj?.model_slot),
    amountStroops,
    amountXlm: formatStroopsToXlm(amountStroops),
    rubricHashHex: bytesToHex(toUint8Array(obj?.rubric_hash)),
    status: parseEscrowStatus(obj?.status),
    jobId: toBigInt(obj?.job_id ?? 0),
    approvePayout: Boolean(obj?.approve_payout),
    reasoningHashHex: bytesToHex(toUint8Array(obj?.reasoning_hash)),
    worker: parseOptionalAddress(obj?.worker),
    createdLedger: toNumber(obj?.created_ledger),
    settledLedger: toNumber(obj?.settled_ledger),
  };
}

/** AI Arbiter: probe get_judge() and get_escrow_count() */
export async function probeAiArbiter(
  config: ContractConfig,
  sourceAddress?: string | null,
): Promise<{ judgeId: string; escrowCount: bigint }> {
  const [judgeRes, countRes] = await Promise.all([
    simulateCall({
      config,
      contract: "ai-arbiter",
      contractId: config.aiArbiterId,
      method: "get_judge",
      args: [],
      sourceAddress,
      parser: (nativeVal) => String(nativeVal ?? ""),
    }),
    simulateCall({
      config,
      contract: "ai-arbiter",
      contractId: config.aiArbiterId,
      method: "get_escrow_count",
      args: [],
      sourceAddress,
      parser: (nativeVal) => toBigInt(nativeVal),
    }),
  ]);
  return { judgeId: judgeRes.value, escrowCount: countRes.value };
}

/** AI Arbiter: create_escrow(creator, beneficiary, model_slot, amount, rubric_hash) -> u64 */
export async function invokeArbiterCreateEscrow(params: {
  config: ContractConfig;
  creator: string;
  beneficiary: string;
  modelSlot?: number;
  amountStroops: bigint;
  rubricHashHex: string;
  signer: WalletSigner;
}): Promise<{ escrowId: bigint; meta: ExecutionMeta }> {
  const slot = params.modelSlot ?? params.config.opmlModelSlot;
  const res = await executeCall({
    config: params.config,
    contract: "ai-arbiter",
    contractId: params.config.aiArbiterId,
    method: "create_escrow",
    args: [
      addressScVal(params.creator),
      addressScVal(params.beneficiary),
      u32ScVal(slot),
      i128ScVal(params.amountStroops),
      bytesHexScVal(params.rubricHashHex),
    ],
    signer: params.signer,
    parser: (nativeVal) => toBigInt(nativeVal),
  });
  return { escrowId: res.value, meta: res.meta };
}

/** AI Arbiter: submit_ai_verdict(worker, escrow_id, approve_payout, reasoning_hash, prompt_hash, response_hash, trace_root, worker_stake) -> u64 */
export async function invokeArbiterSubmitVerdict(params: {
  config: ContractConfig;
  worker: string;
  escrowId: bigint;
  approvePayout: boolean;
  reasoningHashHex: string;
  promptHashHex: string;
  responseHashHex: string;
  traceRootHex: string;
  workerStakeStroops: bigint;
  signer: WalletSigner;
}): Promise<{ jobId: bigint; meta: ExecutionMeta }> {
  const res = await executeCall({
    config: params.config,
    contract: "ai-arbiter",
    contractId: params.config.aiArbiterId,
    method: "submit_ai_verdict",
    args: [
      addressScVal(params.worker),
      u64ScVal(params.escrowId),
      boolScVal(params.approvePayout),
      bytesHexScVal(params.reasoningHashHex),
      bytesHexScVal(params.promptHashHex),
      bytesHexScVal(params.responseHashHex),
      bytesHexScVal(params.traceRootHex),
      i128ScVal(params.workerStakeStroops),
    ],
    signer: params.signer,
    parser: (nativeVal) => toBigInt(nativeVal),
  });
  return { jobId: res.value, meta: res.meta };
}

/** AI Arbiter: settle_escrow(escrow_id) -> EscrowRecord */
export async function invokeArbiterSettleEscrow(params: {
  config: ContractConfig;
  escrowId: bigint;
  signer: WalletSigner;
}): Promise<{ escrow: EscrowRecord; meta: ExecutionMeta }> {
  const res = await executeCall({
    config: params.config,
    contract: "ai-arbiter",
    contractId: params.config.aiArbiterId,
    method: "settle_escrow",
    args: [u64ScVal(params.escrowId)],
    signer: params.signer,
    parser: parseEscrowRecord,
  });
  return { escrow: res.value, meta: res.meta };
}

/** AI Arbiter: get_escrow(escrow_id) -> EscrowRecord */
export async function invokeArbiterGetEscrow(params: {
  config: ContractConfig;
  escrowId: bigint;
  sourceAddress?: string | null;
}): Promise<{ escrow: EscrowRecord; meta: ExecutionMeta }> {
  const res = await simulateCall({
    config: params.config,
    contract: "ai-arbiter",
    contractId: params.config.aiArbiterId,
    method: "get_escrow",
    args: [u64ScVal(params.escrowId)],
    sourceAddress: params.sourceAddress,
    parser: parseEscrowRecord,
  });
  return { escrow: res.value, meta: res.meta };
}

/** AI Arbiter: get_escrow_count() -> u64 */
export async function invokeArbiterGetEscrowCount(params: {
  config: ContractConfig;
  sourceAddress?: string | null;
}): Promise<{ count: bigint; meta: ExecutionMeta }> {
  const res = await simulateCall({
    config: params.config,
    contract: "ai-arbiter",
    contractId: params.config.aiArbiterId,
    method: "get_escrow_count",
    args: [],
    sourceAddress: params.sourceAddress,
    parser: (nativeVal) => toBigInt(nativeVal),
  });
  return { count: res.value, meta: res.meta };
}


// ---------------------------------------------------------------------------
// Path A Flagship — Verifiable Pay-Per-Token MPP Payment Channels (Protocol 30)
// contracts/mpp-stream-channel
// ---------------------------------------------------------------------------

function parseMppChannelStatus(raw: unknown): MppChannelStatus {
  if (typeof raw === "number" || typeof raw === "bigint") {
    const n = Number(raw);
    if (n === 1) return "ClosingPending";
    if (n === 2) return "SettledHonest";
    if (n === 3) return "VoidedFraudRefund";
    if (n === 4) return "ExpiredRefunded";
    return "Open";
  }
  const str = Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
  if (
    str === "ClosingPending" ||
    str === "SettledHonest" ||
    str === "VoidedFraudRefund" ||
    str === "ExpiredRefunded"
  ) {
    return str;
  }
  return "Open";
}

function parseMppChannelFactoryConfig(raw: unknown): MppChannelFactoryConfig {
  const obj = raw as Record<string, unknown>;
  return {
    admin: String(obj?.admin ?? ""),
    opmlJudge: String(obj?.opml_judge ?? ""),
  };
}

function parseMppStreamChannel(raw: unknown): MppStreamChannelRecord {
  const obj = raw as Record<string, unknown>;
  const depositStroops = toBigInt(obj?.deposit ?? 0);
  const claimedAmountStroops = toBigInt(obj?.claimed_amount ?? 0);
  return {
    channelId: toBigInt(obj?.channel_id ?? 0),
    client: String(obj?.client ?? ""),
    clientEd25519PkHex: bytesToHex(toUint8Array(obj?.client_ed25519_pk)),
    provider: String(obj?.provider ?? ""),
    token: String(obj?.token ?? ""),
    modelSlot: toNumber(obj?.model_slot),
    depositStroops,
    depositXlm: formatStroopsToXlm(depositStroops),
    pricePerTokenStroops: toBigInt(obj?.price_per_token ?? 0),
    challengeWindowLedgers: toNumber(obj?.challenge_window_ledgers),
    expiryLedger: toNumber(obj?.expiry_ledger),
    openedAtMs: toBigInt(obj?.opened_at_ms ?? 0),
    status: parseMppChannelStatus(obj?.status),
    claimedTokens: toBigInt(obj?.claimed_tokens ?? 0),
    claimedAmountStroops,
    claimedAmountXlm: formatStroopsToXlm(claimedAmountStroops),
    voucherSeq: toBigInt(obj?.voucher_seq ?? 0),
    opmlJobId: toBigInt(obj?.opml_job_id ?? 0),
    closeInitiatedLedger: toNumber(obj?.close_initiated_ledger),
    closedAtMs: toBigInt(obj?.closed_at_ms ?? 0),
  };
}

/** mpp-stream-channel: probe get_config() and get_channel_count() */
export async function probeMppChannelFactory(
  config: ContractConfig,
  sourceAddress?: string | null,
): Promise<{ factoryConfig: MppChannelFactoryConfig; channelCount: bigint }> {
  const [cfgRes, countRes] = await Promise.all([
    simulateCall({
      config,
      contract: "mpp-stream-channel",
      contractId: config.mppChannelId,
      method: "get_config",
      args: [],
      sourceAddress,
      parser: parseMppChannelFactoryConfig,
    }),
    simulateCall({
      config,
      contract: "mpp-stream-channel",
      contractId: config.mppChannelId,
      method: "get_channel_count",
      args: [],
      sourceAddress,
      parser: (nativeVal) => toBigInt(nativeVal),
    }),
  ]);
  return { factoryConfig: cfgRes.value, channelCount: countRes.value };
}

/** mpp-stream-channel: open_channel(...) -> u64 */
export async function invokeMppOpenChannel(params: {
  config: ContractConfig;
  client: string;
  clientEd25519PkHex: string;
  provider: string;
  token?: string;
  modelSlot?: number;
  depositStroops: bigint;
  pricePerTokenStroops: bigint;
  challengeWindowLedgers?: number;
  ttlLedgers?: number;
  signer: WalletSigner;
}): Promise<{ channelId: bigint; meta: ExecutionMeta }> {
  const res = await executeCall({
    config: params.config,
    contract: "mpp-stream-channel",
    contractId: params.config.mppChannelId,
    method: "open_channel",
    args: [
      addressScVal(params.client),
      bytesHexScVal(params.clientEd25519PkHex),
      addressScVal(params.provider),
      addressScVal(params.token ?? params.config.nativeXlmSacId),
      u32ScVal(params.modelSlot ?? params.config.opmlModelSlot),
      i128ScVal(params.depositStroops),
      i128ScVal(params.pricePerTokenStroops),
      u32ScVal(params.challengeWindowLedgers ?? 20),
      u32ScVal(params.ttlLedgers ?? 1000),
    ],
    signer: params.signer,
    parser: (nativeVal) => toBigInt(nativeVal),
  });
  return { channelId: res.value, meta: res.meta };
}

/** mpp-stream-channel: top_up(channel_id, extra_deposit) */
export async function invokeMppTopUp(params: {
  config: ContractConfig;
  channelId: bigint;
  extraDepositStroops: bigint;
  signer: WalletSigner;
}): Promise<{ meta: ExecutionMeta }> {
  const res = await executeCall({
    config: params.config,
    contract: "mpp-stream-channel",
    contractId: params.config.mppChannelId,
    method: "top_up",
    args: [u64ScVal(params.channelId), i128ScVal(params.extraDepositStroops)],
    signer: params.signer,
    parser: () => true,
  });
  return { meta: res.meta };
}

/** mpp-stream-channel: verify_voucher_readonly(...) -> bool (0-gas simulation!) */
export async function invokeMppVerifyVoucherReadonly(params: {
  config: ContractConfig;
  channelId: bigint;
  voucherSeq: bigint | number;
  cumulativeTokens: bigint | number;
  cumulativeAmountStroops: bigint;
  traceRootHex: string;
  responseHashHex: string;
  clientSigHex: string;
  sourceAddress?: string | null;
}): Promise<{ valid: boolean; meta: ExecutionMeta }> {
  const res = await simulateCall({
    config: params.config,
    contract: "mpp-stream-channel",
    contractId: params.config.mppChannelId,
    method: "verify_voucher_readonly",
    args: [
      u64ScVal(params.channelId),
      u64ScVal(params.voucherSeq),
      u64ScVal(params.cumulativeTokens),
      i128ScVal(params.cumulativeAmountStroops),
      bytesHexScVal(params.traceRootHex),
      bytesHexScVal(params.responseHashHex),
      bytesHexScVal(params.clientSigHex),
    ],
    sourceAddress: params.sourceAddress,
    parser: (nativeVal) => Boolean(nativeVal),
  });
  return { valid: res.value, meta: res.meta };
}

/** mpp-stream-channel: initiate_close(...) -> StreamChannel */
export async function invokeMppInitiateClose(params: {
  config: ContractConfig;
  channelId: bigint;
  voucherSeq: bigint | number;
  cumulativeTokens: bigint | number;
  cumulativeAmountStroops: bigint;
  traceRootHex: string;
  responseHashHex: string;
  clientSigHex: string;
  opmlJobId: bigint;
  signer: WalletSigner;
}): Promise<{ channel: MppStreamChannelRecord; meta: ExecutionMeta }> {
  const res = await executeCall({
    config: params.config,
    contract: "mpp-stream-channel",
    contractId: params.config.mppChannelId,
    method: "initiate_close",
    args: [
      u64ScVal(params.channelId),
      u64ScVal(params.voucherSeq),
      u64ScVal(params.cumulativeTokens),
      i128ScVal(params.cumulativeAmountStroops),
      bytesHexScVal(params.traceRootHex),
      bytesHexScVal(params.responseHashHex),
      bytesHexScVal(params.clientSigHex),
      u64ScVal(params.opmlJobId),
    ],
    signer: params.signer,
    parser: parseMppStreamChannel,
  });
  return { channel: res.value, meta: res.meta };
}

/** mpp-stream-channel: settle_channel(channel_id) -> StreamChannel (permissionless!) */
export async function invokeMppSettleChannel(params: {
  config: ContractConfig;
  channelId: bigint;
  signer: WalletSigner;
}): Promise<{ channel: MppStreamChannelRecord; meta: ExecutionMeta }> {
  const res = await executeCall({
    config: params.config,
    contract: "mpp-stream-channel",
    contractId: params.config.mppChannelId,
    method: "settle_channel",
    args: [u64ScVal(params.channelId)],
    signer: params.signer,
    parser: parseMppStreamChannel,
  });
  return { channel: res.value, meta: res.meta };
}

/** mpp-stream-channel: emergency_refund(channel_id) -> StreamChannel */
export async function invokeMppEmergencyRefund(params: {
  config: ContractConfig;
  channelId: bigint;
  signer: WalletSigner;
}): Promise<{ channel: MppStreamChannelRecord; meta: ExecutionMeta }> {
  const res = await executeCall({
    config: params.config,
    contract: "mpp-stream-channel",
    contractId: params.config.mppChannelId,
    method: "emergency_refund",
    args: [u64ScVal(params.channelId)],
    signer: params.signer,
    parser: parseMppStreamChannel,
  });
  return { channel: res.value, meta: res.meta };
}

/** mpp-stream-channel: get_channel(channel_id) -> StreamChannel */
export async function invokeMppGetChannel(params: {
  config: ContractConfig;
  channelId: bigint;
  sourceAddress?: string | null;
}): Promise<{ channel: MppStreamChannelRecord; meta: ExecutionMeta }> {
  const res = await simulateCall({
    config: params.config,
    contract: "mpp-stream-channel",
    contractId: params.config.mppChannelId,
    method: "get_channel",
    args: [u64ScVal(params.channelId)],
    sourceAddress: params.sourceAddress,
    parser: parseMppStreamChannel,
  });
  return { channel: res.value, meta: res.meta };
}
