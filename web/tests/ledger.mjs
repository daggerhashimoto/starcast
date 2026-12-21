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
  staleJobOnce: false,
  channelNotExpired: false,
};
const channels = new Map(saved.channels);
const jobs = new Map(saved.jobs);
let tx = saved.tx ?? 0;
function checkpoint() {
  sessionStorage.setItem("test-ledger", JSON.stringify(
    { counters: testLedger, channels: [...channels], jobs: [...jobs], tx },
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
    ledger: 1000 + tx,
    feeStroops: "100",
    feeXlm: "0.00001",
  };
}
export const fetchAccountBalance = async () => ({
  balanceStroops: 1000000000n,
  balanceXlm: "100.00",
  funded: true,
});
export const detectFreighter = async () => false;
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
  token = config.nativeXlmSacId,
  clientEd25519PkHex,
  provider,
  depositStroops,
  pricePerTokenStroops,
}) {
  testLedger.opens++;
  testLedger.lastOpenProvider = provider;
  const channelId = BigInt(channels.size + 81);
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
  token = config.nativeXlmSacId,
  clientEd25519PkHex,
  provider,
  depositStroops,
  pricePerTokenStroops,
}) {
  testLedger.opens++;
  testLedger.relayOpens = (testLedger.relayOpens ?? 0) + 1;
  testLedger.lastOpenProvider = provider;
  const channelId = BigInt(channels.size + 81);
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
