// Loaded only by the UI test server. Use the real browser signing code but
// keep contracts and account balances completely in this browser context.
export * from "../src/lib/stellar.ts?original";
export * from "../src/lib/wallet.ts?original";

// Keep the simulated ledger alive through a page reload, like the remote ledger.
const saved = JSON.parse(sessionStorage.getItem("test-ledger") || "{}",
  (_, v) => typeof v?.big === "string" ? BigInt(v.big) : v);
export const testLedger = saved.counters ?? { topUps: 0, opens: 0, closes: 0, jobs: 0, failFinalizeOnce: false };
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
export const probeOpmlJudgeConfig = async (config) => ({
  modelWeightsRootHex: config.deepseekWeightsRoot,
  modelSlot: 3,
  numLayers: 48,
  dModel: 2048,
  quantScheme: 1,
  minStakeStroops: 100000000n,
});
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
  const channelId = BigInt(channels.size + 81);
  channels.set(channelId, {
    channelId,
    modelSlot,
    token,
    clientEd25519PkHex,
    client,
    provider,
    depositStroops,
    pricePerTokenStroops,
    status: "Open",
  });
  return { channelId, meta: meta() };
}
export async function invokeMppTopUp({ channelId, extraDepositStroops }) {
  testLedger.topUps++;
  channels.get(channelId).depositStroops += extraDepositStroops;
  return { meta: meta() };
}
export const invokeMppVerifyVoucherReadonly = async () => ({ valid: true, meta: meta(true) });
export const invokeMppGetChannel = async ({ channelId }) => ({ channel: channels.get(channelId) });
export async function invokeOpmlSubmitInference({ traceRootHex, responseHashHex }) {
  testLedger.jobs++;
  const jobId = BigInt(jobs.size + 1);
  jobs.set(jobId, { traceRootHex, responseHashHex, status: "Pending" });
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
  channel.status =
    jobs.get(channel.opmlJobId).status === "Slashed" ? "VoidedFraudRefund" : "SettledHonest";
  return { channel, meta: meta() };
}
export async function invokeOpmlOpenDispute({ jobId }) {
  const job = jobs.get(jobId);
  job.status = "Disputed";
  job.dispute = { lo: 0, hi: 47, round: 0 };
  return { dispute: job.dispute, meta: meta() };
}
export async function invokeOpmlWorkerCommitMid({ jobId, midLayerHashHex }) {
  const d = jobs.get(jobId).dispute;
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
  const { lo, hi, round } = job.dispute;
  const mid = Math.floor((lo + hi) / 2);
  job.dispute = {
    lo: agreesWithMid ? mid + 1 : lo,
    hi: agreesWithMid ? hi : mid,
    round: round + 1,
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
