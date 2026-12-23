// Loaded only by the UI test server. Use the real browser signing code but
// keep contracts and account balances completely in this browser context.
export * from "../src/lib/stellar.ts?original";
export * from "../src/lib/wallet.ts?original";
import { SorobanContractError } from "../src/types/soroban.ts";

// Keep the simulated ledger alive through a page reload, like the remote ledger.
const saved = JSON.parse(sessionStorage.getItem("test-ledger") || "{}",
  (_, v) => typeof v?.big === "string" ? BigInt(v.big) : v);
export const testLedger = saved.counters ?? {
  topUps: 0,
  opens: 0,
  relayOpens: 0,
  closes: 0,
  relayCloses: 0,
  cooperativeCloses: 0,
  jobs: 0,
  refunds: 0,
  lastOpenProvider: null,
  failFinalizeOnce: false,
  failExitOnce: false,
  staleJobOnce: false,
  channelNotExpired: false,
};
const channels = new Map(saved.channels);
const jobs = new Map(saved.jobs);
const vaults = new Map(saved.vaults);
const claims = new Map(saved.claims);
let tx = saved.tx ?? 0;
let skipped = saved.skipped ?? 0;
const now = () => 1000 + tx + skipped;
// Each tab has a ledger of its own, but a relay must never see two channels with one number.
function nextChannelId() {
  const id = Number(localStorage.getItem("test-channel") ?? 80) + 1;
  localStorage.setItem("test-channel", String(id));
  return BigInt(id);
}
/** Every submitted transaction, whoever signed it. */
export const transactions = () => tx;
function checkpoint() {
  sessionStorage.setItem("test-ledger", JSON.stringify(
    {
      counters: testLedger,
      channels: [...channels],
      jobs: [...jobs],
      vaults: [...vaults],
      claims: [...claims],
      usdc: [...usdcBalances],
      classicTxs,
      tx,
      skipped,
    },
    (_, v) => typeof v === "bigint" ? { big: String(v) } : v,
  ));
}
function meta(simulation = false) {
  if (!simulation) {
    tx++;
    checkpoint();
  }
  return {
    mode: simulation ? "simulate" : "submit",
    txHash: simulation ? null : tx.toString(16).padStart(64, "0"),
    timestampIso: new Date().toISOString(),
    ledger: now(),
    feeStroops: "100",
    feeXlm: "0.00001",
  };
}
export const fetchAccountBalance = async () => ({
  balanceStroops: 1000000000n,
  balanceXlm: "100.00",
  funded: true,
});

// Payment token (USDC). Every wallet holds 1,000 USDC unless a test sets
// `sessionStorage["test-usdc"]` to `{ "<address or *>": units as string | null }` (null = no trustline).
const usdcOverrides = () => JSON.parse(sessionStorage.getItem("test-usdc") || "{}");
const usdcBalances = new Map(saved.usdc ?? []);
/** Every classic transaction submitted, decoded: `{ source, fee, ops: [{ type, ... }] }`. */
export const classicTxs = saved.classicTxs ?? [];
function usdcOf(address) {
  if (usdcBalances.has(address)) return usdcBalances.get(address);
  const o = usdcOverrides();
  const v = address in o ? o[address] : "*" in o ? o["*"] : "10000000000";
  return v === null ? null : BigInt(v);
}
export async function fetchPaymentBalance(address) {
  return usdcOf(address);
}
export async function loadSourceAccount(address) {
  const { Account } = await import("@stellar/stellar-sdk");
  return new Account(address, "100");
}
export async function submitClassicTransaction(signedXdr, config) {
  const { TransactionBuilder } = await import("@stellar/stellar-sdk");
  const decoded = TransactionBuilder.fromXDR(signedXdr, config.networkPassphrase);
  const record = {
    source: decoded.source,
    fee: decoded.fee,
    signatures: decoded.signatures.length,
    ops: decoded.operations.map((op) => ({
      type: op.type,
      ...(op.line ? { asset: `${op.line.code}:${op.line.issuer}` } : {}),
      ...(op.destination ? { destination: op.destination } : {}),
      ...(op.sendAsset ? { sendAsset: op.sendAsset.isNative() ? "native" : op.sendAsset.code } : {}),
      ...(op.sendMax ? { sendMax: op.sendMax } : {}),
      ...(op.destAsset ? { destAsset: `${op.destAsset.code}:${op.destAsset.issuer}` } : {}),
      ...(op.destAmount ? { destAmount: op.destAmount, path: op.path.length } : {}),
    })),
  };
  classicTxs.push(record);
  let balance = usdcOf(decoded.source);
  for (const op of record.ops) {
    if (op.type === "changeTrust") balance = balance ?? 0n;
    if (op.type === "pathPaymentStrictReceive") {
      if (balance === null) throw new Error("op_no_trust (test ledger)");
      const [whole, frac = ""] = op.destAmount.split(".");
      balance += BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
    }
  }
  usdcBalances.set(decoded.source, balance);
  return meta().txHash;
}
export const readOpmlJudgeStakeConfig = async () => testLedger.judgeStake ?? null;

// Varial (Freighter) stand-in, on only when a test sets `sessionStorage["test-freighter"]` to an address.
const freighterAddress = () => sessionStorage.getItem("test-freighter");
export const detectFreighter = async () => !!freighterAddress();
export async function connectFreighter() {
  if (!freighterAddress()) throw new Error("No Freighter in this test");
  return { address: freighterAddress(), network: "TESTNET", networkMatch: true };
}
export const verifyFreighterStatus = async (address) => ({
  connected: !!freighterAddress(),
  addressMatch: address === freighterAddress(),
  networkMatch: true,
  network: "TESTNET",
});
/** Each signature a connected wallet was asked for: the user's explicit approval. */
export const freighterApprovals = [];
export function createFreighterSigner(address) {
  return {
    mode: "freighter",
    address,
    signTransactionXdr: async (txXdr) => {
      freighterApprovals.push(txXdr);
      return txXdr;
    },
  };
}
export async function fundWithFriendbot() {
  throw new Error("Unexpected funding in browser test");
}
export const probeAiArbiter = async () => ({ judgeId: "fixture", escrowCount: 0 });
export const probeMppChannelFactory = async () => ({
  factoryConfig: {},
  channelCount: channels.size,
});
const SLOT_MODELS = {
  3: {
    modelSlot: 3,
    modelId: "Qwen/Qwen3-30B-A3B-Instruct-2507",
    modelWeightsRootHex: "1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87",
    numLayers: 48,
    dModel: 2048,
    quantScheme: 1,
    minStakeStroops: 100000000n,
  },
  4: {
    modelSlot: 4,
    modelId: "huihui-ai/Huihui-Qwen3-14B-abliterated-v2",
    modelWeightsRootHex: "2dd563e5cf6298205f59848903db243fed782f40f549ae329137ce926c619347",
    numLayers: 40,
    dModel: 5120,
    quantScheme: 1,
    minStakeStroops: 100000000n,
  },
};
export const probeOpmlJudgeConfig = async (config, _source, modelSlotOverride) => {
  const slot = modelSlotOverride ?? config.opmlModelSlot ?? 3;
  const preset = SLOT_MODELS[slot];
  if (preset) return { ...preset };
  return {
    modelWeightsRootHex: config.deepseekWeightsRoot,
    modelSlot: slot,
    modelId: `opml-slot-${slot}`,
    numLayers: 48,
    dModel: 2048,
    quantScheme: 1,
    minStakeStroops: 100000000n,
  };
};
export async function invokeMppOpenChannel({
  config,
  client,
  modelSlot = config.opmlModelSlot,
  token = config.tokenContractId,
  clientEd25519PkHex,
  provider,
  depositStroops,
  pricePerTokenStroops,
}) {
  testLedger.opens++;
  testLedger.lastOpenProvider = provider;
  const channelId = nextChannelId();
  channels.set(channelId, {
    channelId,
    modelSlot,
    tier: "OpmlVerified",
    token,
    clientEd25519PkHex,
    client,
    provider,
    depositStroops,
    pricePerTokenStroops,
    opmlJobId: 0n,
    status: "Open",
  });
  return { channelId, meta: meta() };
}
export async function invokeMppOpenRelayChannel({
  config,
  client,
  modelSlot = config.opmlModelSlot,
  token = config.tokenContractId,
  clientEd25519PkHex,
  provider,
  depositStroops,
  pricePerTokenStroops,
}) {
  testLedger.opens++;
  testLedger.relayOpens = (testLedger.relayOpens ?? 0) + 1;
  testLedger.lastOpenProvider = provider;
  const channelId = nextChannelId();
  channels.set(channelId, {
    channelId,
    modelSlot,
    tier: "UnverifiedRelay",
    token,
    clientEd25519PkHex,
    client,
    provider,
    depositStroops,
    pricePerTokenStroops,
    opmlJobId: 0n,
    status: "Open",
  });
  return { channelId, meta: meta() };
}
export async function invokeMppTopUp({ channelId, extraDepositStroops }) {
  testLedger.topUps++;
  channels.get(channelId).depositStroops += extraDepositStroops;
  return { meta: meta() };
}
export async function invokeMppEmergencyRefund({ channelId }) {
  if (testLedger.channelNotExpired) {
    throw new Error(
      "Emergency refund is only available after the channel expires (contract Error #22).",
    );
  }
  const channel = channels.get(channelId);
  testLedger.refunds = (testLedger.refunds ?? 0) + 1;
  channel.status = "ExpiredRefunded";
  return { channel, meta: meta() };
}
export const invokeMppVerifyVoucherReadonly = async () => ({ valid: true, meta: meta(true) });
export const invokeMppGetChannel = async ({ channelId }) => ({ channel: channels.get(channelId) });
export const readMppChannel = invokeMppGetChannel;
export async function invokeOpmlSubmitInference({
  config,
  modelSlot,
  traceRootHex,
  responseHashHex,
}) {
  testLedger.jobs++;
  const jobId = BigInt(jobs.size + 1);
  const slot = modelSlot ?? config?.opmlModelSlot ?? 3;
  jobs.set(jobId, { modelSlot: slot, traceRootHex, responseHashHex, status: "Pending" });
  return { jobId, meta: meta() };
}
export async function invokeMppInitiateClose({
  channelId,
  opmlJobId,
  cumulativeTokens,
  cumulativeAmountStroops,
  voucherSeq,
}) {
  const channel = channels.get(channelId);
  if (testLedger.staleJobOnce) {
    testLedger.staleJobOnce = false;
    checkpoint();
    throw new SorobanContractError({
      message: "JobWindowTooShort (Error #31)", contract: "mpp-stream-channel", code: 31,
    });
  }
  testLedger.closes++;
  Object.assign(channel, {
    status: "ClosingPending",
    opmlJobId,
    claimedTokens: BigInt(cumulativeTokens),
    claimedAmountStroops: cumulativeAmountStroops,
    voucherSeq: BigInt(voucherSeq),
  });
  return { channel, meta: meta() };
}
export async function invokeMppInitiateRelayClose({
  channelId,
  cumulativeTokens,
  cumulativeAmountStroops,
  voucherSeq,
}) {
  const channel = channels.get(channelId);
  if (channel.tier !== "UnverifiedRelay") {
    throw new Error("InvalidChannelTier (Error #29)");
  }
  testLedger.closes++;
  testLedger.relayCloses = (testLedger.relayCloses ?? 0) + 1;
  Object.assign(channel, {
    status: "ClosingPending",
    opmlJobId: 0n,
    claimedTokens: BigInt(cumulativeTokens),
    claimedAmountStroops: cumulativeAmountStroops,
    voucherSeq: BigInt(voucherSeq),
  });
  return { channel, meta: meta() };
}
export async function invokeMppCooperativeClose({
  channelId,
  cumulativeTokens,
  cumulativeAmountStroops,
  voucherSeq,
}) {
  const channel = channels.get(channelId);
  testLedger.closes++;
  testLedger.cooperativeCloses = (testLedger.cooperativeCloses ?? 0) + 1;
  Object.assign(channel, {
    status: "SettledHonest",
    claimedTokens: BigInt(cumulativeTokens),
    claimedAmountStroops: cumulativeAmountStroops,
    voucherSeq: BigInt(voucherSeq),
  });
  return { channel, meta: meta() };
}
export const invokeOpmlGetJob = async ({ jobId }) => ({ job: jobs.get(jobId) });
export async function invokeOpmlFinalizeHonest({ jobId }) {
  if (testLedger.failFinalizeOnce) {
    testLedger.failFinalizeOnce = false;
    checkpoint();
    throw new Error("Test network interruption");
  }
  const job = jobs.get(jobId);
  job.status = "Finalized";
  return { job, meta: meta() };
}
export async function invokeMppSettleChannel({ channelId }) {
  const channel = channels.get(channelId);
  if (channel.tier === "UnverifiedRelay") {
    channel.status = "SettledHonest";
  } else {
    channel.status =
      jobs.get(channel.opmlJobId).status === "Slashed" ? "VoidedFraudRefund" : "SettledHonest";
  }
  return { channel, meta: meta() };
}
export async function invokeOpmlOpenDispute({ jobId }) {
  const job = jobs.get(jobId);
  job.status = "Disputed";
  const numLayers = SLOT_MODELS[job.modelSlot]?.numLayers ?? 48;
  job.dispute = {
    lo: 0,
    hi: numLayers - 1,
    round: 0,
    ...(testLedger.legacyJudge ? {} : { turnDeadlineLedger: 1_000 }),
  };
  return { dispute: job.dispute, meta: meta() };
}
export async function invokeOpmlWorkerCommitMid({ jobId, midLayerHashHex, midLayerProof }) {
  const d = jobs.get(jobId).dispute;
  (testLedger.midProofs ??= []).push({ mid: Math.floor((d.lo + d.hi) / 2), midLayerProof });
  return {
    dispute: {
      ...d,
      pendingMidIdx: Math.floor((d.lo + d.hi) / 2),
      pendingMidHashHex: midLayerHashHex,
    },
    meta: meta(),
  };
}
export async function invokeOpmlChallengerSelectHalf({ jobId, agreesWithMid }) {
  const job = jobs.get(jobId);
  const { lo, hi, round, ...rest } = job.dispute;
  const mid = Math.floor((lo + hi) / 2);
  job.dispute = {
    lo: agreesWithMid ? mid + 1 : lo,
    hi: agreesWithMid ? hi : mid,
    round: round + 1,
    ...rest,
  };
  return { dispute: job.dispute, meta: meta() };
}
export async function invokeOpmlResolveSingleRowFraud({ jobId, proof }) {
  if (testLedger.failResolveOnce) {
    testLedger.failResolveOnce = false;
    checkpoint();
    throw new Error("Test network interruption");
  }
  jobs.get(jobId).status = "Slashed";
  return {
    verdict: {
      layerIdx: proof.layer_idx,
      rowIdx: proof.row_idx,
      fraudProven: true,
      claimedYQ10: 461,
      computedYQ10: -39,
      slashedStakeStroops: 100000000n,
    },
    meta: meta(),
  };
}
/** The provider plays its own turn: it has already committed the midpoint when the buyer looks. */
export async function invokeOpmlGetDispute({ jobId }) {
  const { dispute } = jobs.get(jobId);
  const mid = Math.floor((dispute.lo + dispute.hi) / 2);
  const answered = testLedger.remoteLayerHashes && dispute.lo < dispute.hi;
  return {
    dispute: answered
      ? {
          ...dispute,
          awaitingChallenger: true,
          pendingMidIdx: mid,
          pendingMidHashHex: testLedger.remoteLayerHashes[mid],
        }
      : dispute,
    meta: meta(true),
  };
}
export async function invokeOpmlClaimTimeout({ jobId }) {
  const job = jobs.get(jobId);
  if (now() <= job.dispute.turnDeadlineLedger) throw new Error("TurnDeadlineNotReached");
  job.status = "Slashed";
  return { job, meta: meta() };
}

// --- mpp-vault. Checks the same signatures, limits and states as the contract.
const TTL = 360;
const GRACE = 60;
const claimKey = (p) => `${p.vaultId}:${p.provider}:${p.leaseId}`;
const wire = () => import("/src/lib/vault.ts");
const domain = ({ config, vaultId }) => ({
  networkPassphrase: config.networkPassphrase,
  vaultContractId: config.mppVaultId,
  vaultId,
});
async function publish() {
  await fetch("/fixture/vaults", {
    method: "POST",
    body: JSON.stringify({
      ledger: now(),
      claims: [...claims.keys()],
      vaults: [...vaults.values()].map((v) => ({
        id: Number(v.vaultId),
        clientPk: v.clientEd25519PkHex,
        available: Number(v.availableBalance),
        nonce: Number(v.withdrawNonce),
        status: v.status,
      })),
    }),
  });
}
export async function advanceLedger(ledgers) {
  skipped += ledgers;
  checkpoint();
  await publish();
}
/** Another tab sees the same chain. */
export const snapshot = () => sessionStorage.getItem("test-ledger");
export function adopt(json) {
  const other = JSON.parse(json, (_, v) => (typeof v?.big === "string" ? BigInt(v.big) : v));
  for (const [id, vault] of other.vaults) vaults.set(id, vault);
  tx = other.tx;
}
const routerKeys = async () => (await fetch("/fixture/router")).json();
async function acceptsRouter(key) {
  const { current, previous, validUntil } = await routerKeys();
  return key === current || (key === previous && now() <= validUntil);
}
function contractCheck(ok, name) {
  if (!ok) throw new Error(`${name} (vault fixture)`);
}
async function committed(result) {
  const receipt = meta();
  await publish();
  return { ...structuredClone(result), meta: receipt };
}
export async function readVaultConfig(config) {
  const { current, previous, validUntil } = await routerKeys();
  return {
    opmlJudge: config.opmlJudgeId,
    leaseSignerPkHex: current,
    prevLeaseSignerPkHex: previous,
    prevSignerValidUntil: validUntil,
    maxLeaseTtlLedgers: TTL,
    claimGraceLedgers: GRACE,
    ledger: now(),
    readAt: Date.now(),
  };
}
export async function readVaultAccount({ vaultId }) {
  return { vault: structuredClone(vaults.get(vaultId)), meta: meta(true) };
}
export const readVaultLeaseClaim = async (ref) => structuredClone(claims.get(claimKey(ref))) ?? null;
/** Deposits by transaction hash. `testLedger.loseOpenReply` drops the next confirmation. */
const sentOpens = (testLedger.sentOpens ??= {});
export const findOpenedVault = async ({ sent }) => {
  const vaultId = sentOpens[sent.hash];
  return vaultId === undefined ? null : { vaultId, meta: { ...meta(true), txHash: sent.hash } };
};
export async function invokeVaultOpen({ config, clientEd25519PkHex, depositStroops, signer, beforeSend }) {
  const lost = testLedger.loseOpenReply;
  testLedger.loseOpenReply = undefined;
  const hash = crypto.randomUUID().replaceAll("-", "").repeat(2);
  await beforeSend?.({ hash, validUntil: Math.floor(Date.now() / 1000) + 60 });
  if (lost === "before") throw new TypeError("Failed to fetch");
  testLedger.vaultOpens = (testLedger.vaultOpens ?? 0) + 1;
  sentOpens[hash] = BigInt(vaults.size + 7);
  const vaultId = BigInt(vaults.size + 7);
  vaults.set(vaultId, {
    vaultId,
    client: signer.address,
    clientEd25519PkHex,
    token: config.tokenContractId,
    totalDeposited: depositStroops,
    availableBalance: depositStroops,
    totalPending: 0n,
    totalSettled: 0n,
    totalWithdrawn: 0n,
    challengeWindowLedgers: 20,
    withdrawNonce: 0n,
    pendingClaimCount: 0,
    status: "Active",
    exitUnlockLedger: 0,
  });
  const result = await committed({ vaultId });
  if (lost) throw new TypeError("Failed to fetch");
  return result;
}
export async function invokeVaultTopUp({ vaultId, extraStroops }) {
  const vault = vaults.get(vaultId);
  contractCheck(vault.status === "Active", "InvalidVaultStatus");
  testLedger.vaultTopUps = (testLedger.vaultTopUps ?? 0) + 1;
  vault.totalDeposited += extraStroops;
  vault.availableBalance += extraStroops;
  return committed({ vault });
}
export async function invokeVaultWithdrawInstant(p) {
  const { buildVaultWithdrawPreimage, verifyEd25519 } = await wire();
  const vault = vaults.get(p.vaultId);
  contractCheck(vault.status === "Active", "InvalidVaultStatus");
  contractCheck(p.signer.address === vault.client, "Auth");
  contractCheck(p.withdrawNonce === vault.withdrawNonce, "InvalidWithdrawNonce");
  contractCheck(now() <= p.expiryLedger, "WithdrawTicketExpired");
  contractCheck(p.amount > 0n && p.amount <= p.maxWithdrawAmount, "InvalidWithdrawAmount");
  contractCheck(p.amount <= vault.availableBalance, "AmountExceedsAvailable");
  contractCheck(
    (await acceptsRouter(p.routerPkHex)) &&
      (await verifyEd25519(buildVaultWithdrawPreimage(domain(p), p), p.routerSigHex, p.routerPkHex)),
    "InvalidRouterSigner",
  );
  vault.withdrawNonce++;
  vault.availableBalance -= p.amount;
  vault.totalWithdrawn += p.amount;
  return committed({ vault });
}
export async function invokeVaultRequestExit({ vaultId, signer }) {
  const vault = vaults.get(vaultId);
  contractCheck(vault.status === "Active" && signer.address === vault.client, "InvalidVaultStatus");
  if (testLedger.failExitOnce) {
    testLedger.failExitOnce = false;
    throw new Error("Test network interruption");
  }
  vault.status = "Exiting";
  vault.exitUnlockLedger = now() + TTL + GRACE;
  return committed({ vault });
}
export async function invokeVaultFinalizeExit({ vaultId }) {
  const vault = vaults.get(vaultId);
  contractCheck(vault.status === "Exiting", "InvalidVaultStatus");
  contractCheck(now() >= vault.exitUnlockLedger, "ExitNotUnlocked");
  contractCheck(vault.pendingClaimCount === 0, "PendingClaimsExist");
  vault.totalWithdrawn += vault.availableBalance;
  vault.availableBalance = 0n;
  vault.status = "Closed";
  return committed({ vault });
}
export async function invokeVaultInitiateOpmlLeaseClaim(p) {
  const { buildVaultLeasePreimage, buildVaultVoucherPreimage, verifyEd25519 } = await wire();
  const vault = vaults.get(p.vaultId);
  const job = jobs.get(p.opmlJobId);
  contractCheck(p.signer.address === p.provider && p.provider !== vault.client, "Auth");
  contractCheck(p.tier === "OpmlVerified", "InvalidLeaseTier");
  contractCheck(!claims.has(claimKey(p)), "ClaimAlreadyExists");
  contractCheck(p.cumulativeAmount <= p.cap, "AmountExceedsLeaseCap");
  contractCheck(
    (await acceptsRouter(p.routerPkHex)) &&
      (await verifyEd25519(
        await buildVaultLeasePreimage(domain(p), p),
        p.routerSigHex,
        p.routerPkHex,
      )),
    "InvalidRouterSigner",
  );
  contractCheck(
    await verifyEd25519(
      await buildVaultVoucherPreimage(domain(p), p),
      p.clientSigHex,
      vault.clientEd25519PkHex,
    ),
    "InvalidVoucherSignature",
  );
  contractCheck(
    job.traceRootHex === p.traceRootHex && job.responseHashHex === p.responseHashHex,
    "JobTraceMismatch",
  );
  const claim = {
    vaultId: p.vaultId,
    provider: p.provider,
    leaseId: p.leaseId,
    tier: p.tier,
    modelSlot: p.modelSlot,
    capStroops: p.cap,
    leaseExpiryLedger: p.expiryLedger,
    claimedAmount: p.cumulativeAmount,
    voucherSeq: BigInt(p.voucherSeq),
    opmlJobId: p.opmlJobId,
    closeInitiatedLedger: now(),
    status: "ClosingPending",
  };
  claims.set(claimKey(p), claim);
  vault.availableBalance -= p.cumulativeAmount;
  vault.totalPending += p.cumulativeAmount;
  vault.pendingClaimCount++;
  return committed({ claim });
}
export async function invokeVaultSettleLeaseClaim(p) {
  const vault = vaults.get(p.vaultId);
  const claim = claims.get(claimKey(p));
  const job = jobs.get(claim.opmlJobId);
  contractCheck(claim.status === "ClosingPending", "InvalidClaimStatus");
  contractCheck(job.status === "Slashed" || job.status === "Finalized", "DisputeInProgress");
  vault.totalPending -= claim.claimedAmount;
  vault.pendingClaimCount--;
  if (job.status === "Slashed") {
    vault.availableBalance += claim.claimedAmount;
    claim.status = "VoidedFraudRefund";
  } else {
    vault.totalSettled += claim.claimedAmount;
    claim.status = "SettledHonest";
  }
  return committed({ claim });
}
export async function invokeVaultReclaimStalledClaim() {
  throw new Error("ClaimNotStalled (vault fixture)");
}
