import type { Keypair } from "@stellar/stellar-sdk";
import { truncateId } from "../config/contracts";
import { fetchMppDisputeBundle } from "./mpp";
import { prepareJudgeDeposit } from "./payment";
import { balances, type Balances, type ChatChannel } from "./mppChat";
import {
  invokeMppCooperativeClose,
  invokeMppGetChannel,
  invokeMppInitiateClose,
  invokeMppInitiateRelayClose,
  invokeMppSettleChannel,
  invokeOpmlChallengerSelectHalf,
  invokeOpmlClaimTimeout,
  invokeOpmlFinalizeHonest,
  invokeOpmlGetDispute,
  invokeOpmlGetJob,
  invokeOpmlOpenDispute,
  invokeOpmlResolveSingleRowFraud,
  invokeOpmlSubmitInference,
  invokeOpmlWorkerCommitMid,
} from "./stellar";
import type {
  BisectRoundLog,
  ContractConfig,
  ExecutionMeta,
  MppDisputeBundle,
  MppSignedVoucher,
  MppStreamChannelRecord,
  MppStreamReceiptEvent,
  OpmlDisputeState,
  OpmlFraudVerdict,
  OpmlJob,
  OpmlModelConfig,
  TxLogEntry,
  WalletSigner,
} from "../types/soroban";
import { SorobanContractError } from "../types/soroban";

export interface Settlement {
  receipt: MppStreamReceiptEvent;
  voucher: MppSignedVoucher;
  bundle?: MppDisputeBundle;
  jobId?: bigint;
  closing?: boolean;
  dispute?: OpmlDisputeState;
  verdict?: OpmlFraudVerdict;
  history: { lo: number; hi: number }[];
  rounds: BisectRoundLog[];
  result?: MppStreamChannelRecord;
  after?: Balances;
}

export type LogTx = (
  contract: TxLogEntry["contract"],
  method: string,
  meta: ExecutionMeta,
  summary: string,
  context?: Pick<TxLogEntry, "channelId" | "vaultId" | "jobId" | "signatureCheck">,
) => void;

export async function disputeEvidence(channel: ChatChannel, receipt: MppStreamReceiptEvent) {
  if (channel.unverifiedRelay) {
    throw new Error("OPML disputes are unavailable on Tier B unverified relays.");
  }
  return fetchEvidence(
    channel.config.opmlWorkerUrl,
    channel.model,
    receipt,
    (b) => b.channel_id === Number(channel.channelId),
  );
}

export async function fetchEvidence(
  workerUrl: string,
  model: OpmlModelConfig,
  receipt: MppStreamReceiptEvent,
  paidHere: (bundle: MppDisputeBundle) => boolean,
) {
  const b = await fetchMppDisputeBundle(workerUrl, receipt.stream_id);
  const traceDepth = Math.max(1, Math.ceil(Math.log2(model.numLayers)));
  if (
    !b.tampered ||
    b.stream_id !== receipt.stream_id ||
    !paidHere(b) ||
    b.model_slot !== model.modelSlot ||
    b.weights_root !== model.modelWeightsRootHex ||
    b.worker_trace_root !== receipt.trace_root ||
    b.prompt_hash !== receipt.prompt_hash ||
    b.response_hash !== receipt.response_hash ||
    b.worker_layer_hashes.length !== model.numLayers ||
    b.honest_layer_hashes.length !== model.numLayers ||
    (b.worker_layer_proofs !== undefined &&
      (b.worker_layer_proofs.length !== model.numLayers ||
        b.worker_layer_proofs.some((proof) => proof.length !== traceDepth))) ||
    b.fraud_proof.layer_idx !== receipt.tampered_layer ||
    b.fraud_proof.row_idx !== receipt.tampered_row ||
    b.worker_layer_hashes.some(
      (hash, i) =>
        hash !== receipt.layer_hashes[i] ||
        (hash !== b.honest_layer_hashes[i]) !== i >= b.fraud_proof.layer_idx,
    )
  )
    throw new Error("Dispute bundle does not match this turn. Nothing was submitted.");
  return b;
}

/**
 * Bisects the disputed trace to one row and lets the judge decide.
 * Without a `worker` signer, the provider must answer each round itself.
 */
export async function proveMismatch(params: {
  config: ContractConfig;
  jobId: bigint;
  job: OpmlJob;
  model: OpmlModelConfig;
  bundle: MppDisputeBundle;
  challenger: WalletSigner;
  worker?: WalletSigner;
  progress: Pick<Settlement, "history" | "rounds">;
  save: (fields: Partial<Pick<Settlement, "dispute" | "verdict" | "history" | "rounds">>) => void;
  status: (message: string) => void;
  log: LogTx;
}) {
  // opml-judge enforces challenger.require_auth() on open_dispute,
  // challenger_select_half, and resolve_single_row_fraud, so the buyer
  // must sign each challenger step directly.
  const { config, jobId, model, bundle, challenger, worker, save, status, log } = params;
  const source = { config, jobId, sourceAddress: challenger.address };
  const judge = "opml-judge";
  let { job } = params;
  let { history, rounds } = params.progress;
  let d: OpmlDisputeState;
  const step = (
    stepType: BisectRoundLog["stepType"],
    meta: ExecutionMeta,
    label: string,
    agreesWithMid?: boolean,
  ) => {
    const detail = `Round ${d.round} · [L${d.lo}..L${d.hi}]`;
    log(judge, stepType, meta, detail, { jobId });
    if (stepType !== "worker_commit_mid" && stepType !== "resolve_single_row_fraud")
      history = [...history, { lo: d.lo, hi: d.hi }];
    rounds = [
      ...rounds,
      {
        ...meta,
        id: meta.txHash!,
        label,
        detail,
        stepType,
        round: d.round,
        lo: d.lo,
        hi: d.hi,
        agreesWithMid,
      },
    ];
    save({ dispute: d, history, rounds });
  };
  // The provider answers from its own machine. Give it a moment, then let the buyer come back later.
  async function awaitMidpoint(at: OpmlDisputeState, mid: number) {
    status(`Round ${at.round + 1} · waiting for the provider to answer for layer ${mid}…`);
    for (let attempt = 0; attempt < 12; attempt++) {
      const { dispute, meta } = await invokeOpmlGetDispute(source);
      if (dispute.awaitingChallenger) return dispute;
      if (
        dispute.turnDeadlineLedger !== undefined &&
        (meta.ledger ?? 0) > dispute.turnDeadlineLedger
      ) {
        status("The provider missed its deadline. Closing the dispute in your favor…");
        const timeout = await invokeOpmlClaimTimeout({ config, jobId, signer: challenger });
        log(judge, "claim_timeout", timeout.meta, "Provider missed its deadline", { jobId });
        job = timeout.job;
        if (job.status === "Slashed") return undefined;
        throw new Error("The judge didn’t rule against the provider. Retry the dispute.");
      }
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
    throw new Error(
      `The provider hasn’t answered for layer ${mid} yet. Your progress is saved. Retry in a minute.`,
    );
  }
  if (job.status === "Pending") {
    status(`Opening the ${model.numLayers}-layer dispute…`);
    await prepareJudgeDeposit({ config, signer: challenger, stakeUnits: null, status });
    const opened = await invokeOpmlOpenDispute({
      config,
      jobId,
      challenger: challenger.address,
      signer: challenger,
    });
    d = opened.dispute;
    step("open_dispute", opened.meta, "OPEN");
  } else if (job.status === "Disputed") {
    d = (await invokeOpmlGetDispute(source)).dispute;
  } else throw new Error("The judge already finalized this job.");
  while (d.lo < d.hi) {
    const mid = Math.floor((d.lo + d.hi) / 2);
    status(`Round ${d.round + 1} · comparing layer ${mid} on Stellar Testnet…`);
    if (!d.awaitingChallenger && !worker) {
      const reply = await awaitMidpoint(d, mid);
      if (!reply) return;
      d = reply;
    } else if (!d.awaitingChallenger) {
      // Only judges with turn deadlines take a midpoint proof; the older one rejects the argument.
      const needsProof = d.turnDeadlineLedger !== undefined;
      const midLayerProof = needsProof ? bundle.worker_layer_proofs?.[mid] : undefined;
      if (needsProof && !midLayerProof)
        throw new Error(
          `The provider sent no Merkle proof for layer ${mid}, which this judge requires.`,
        );
      const committed = await invokeOpmlWorkerCommitMid({
        config,
        jobId,
        midLayerHashHex: bundle.worker_layer_hashes[mid],
        midLayerProof,
        signer: worker!,
      });
      d = committed.dispute;
      step("worker_commit_mid", committed.meta, `MID L${mid}`);
    }
    if (d.pendingMidIdx !== mid || d.pendingMidHashHex !== bundle.worker_layer_hashes[mid])
      throw new Error("Committed midpoint differs from the receipt.");
    const agrees = d.pendingMidHashHex === bundle.honest_layer_hashes[mid];
    const selected = await invokeOpmlChallengerSelectHalf({
      config,
      jobId,
      agreesWithMid: agrees,
      signer: challenger,
    });
    d = selected.dispute;
    step("challenger_select_half", selected.meta, agrees ? "AGREE" : "DIVERGE", agrees);
  }
  if (d.lo !== bundle.fraud_proof.layer_idx)
    throw new Error("Bisection did not reach the disputed layer.");
  status("Verifying three Poseidon2 proofs and the INT8 row…");
  const resolved = await invokeOpmlResolveSingleRowFraud({
    config,
    jobId,
    proof: bundle.fraud_proof,
    signer: challenger,
  });
  d = { ...d, resolved: true };
  save({ verdict: resolved.verdict });
  step(
    "resolve_single_row_fraud",
    resolved.meta,
    resolved.verdict.fraudProven ? "SLASHED" : "REJECTED",
  );
  if (!resolved.verdict.fraudProven) throw new Error("The judge rejected this proof.");
}

// Persist progress after each confirmed tx. A retry reads the actual channel,
// job and dispute before advancing, including a half-finished bisection round.
export async function settleChat(
  channel: ChatChannel,
  start: Settlement,
  update: (next: Settlement) => void,
  status: (message: string) => void,
  log: LogTx,
  options?: { cooperative?: boolean; providerKeypair?: Keypair | null },
) {
  const { config, buyer, provider, channelId, model } = channel;
  const { receipt, voucher, bundle } = start;
  const source = { config, sourceAddress: channel.externalProvider ? buyer.address : provider.address };
  const settleSigner = channel.externalProvider ? buyer : provider;
  const judge = "opml-judge";
  const mpp = "mpp-stream-channel";
  let state = start;
  function save(fields: Partial<Settlement>) {
    state = { ...state, ...fields };
    update(state);
  }

  let { channel: record } = await invokeMppGetChannel({ ...source, channelId });
  if (
    record.client !== buyer.address ||
    record.provider !== provider.address ||
    record.depositStroops !== channel.deposit ||
    record.pricePerTokenStroops !== channel.price
  )
    throw new Error("The funded channel differs from the local channel.");

  if (channel.externalProvider && record.status === "Open") {
    throw new Error(
      `External provider channel #${String(channelId)} must be closed by provider ${truncateId(provider.address)}. Retry settlement here once the provider submits close, or claim an emergency refund after expiry.`,
    );
  }

  // Fast-path cooperative close (both Open and ClosingPending, Tier A or Tier B).
  if (options?.cooperative && !bundle && !channel.externalProvider) {
    if (record.status === "Open" || record.status === "ClosingPending") {
      status("Settling cooperatively on Stellar Testnet…");
      const closed = await invokeMppCooperativeClose({
        config,
        ...voucher,
        signer: buyer,
        coSignerKeypair: options.providerKeypair ?? undefined,
      });
      record = closed.channel;
      const returned = record.depositStroops - record.claimedAmountStroops;
      log(
        mpp,
        "cooperative_close",
        closed.meta,
        returned === 0n ? "Cooperative close · Balance fully used" : "Cooperative close · Balance returned",
      );
      save({ closing: true, result: record });
      save({ after: await balances(config, buyer, provider) });
      return;
    }
  }

  // Tier B unilateral settlement (UnverifiedRelay): initiate_relay_close -> settle_channel (no opml-judge).
  const isUnverifiedRelayTier =
    channel.channelTier === "UnverifiedRelay" || record.tier === "UnverifiedRelay";
  if (isUnverifiedRelayTier) {
    if (bundle) {
      throw new Error("OPML disputes are unavailable on Tier B unverified relays.");
    }
    if (record.status === "Open") {
      status("Starting Tier B unilateral relay close…");
      const closing = await invokeMppInitiateRelayClose({
        config,
        ...voucher,
        signer: provider,
      });
      record = closing.channel;
      log(
        mpp,
        "initiate_relay_close",
        closing.meta,
        `Voucher #${voucher.voucherSeq} · UnverifiedRelay`,
      );
    }
    if (
      record.claimedTokens !== BigInt(voucher.cumulativeTokens) ||
      record.claimedAmountStroops !== voucher.cumulativeAmountStroops ||
      record.voucherSeq !== BigInt(voucher.voucherSeq)
    ) {
      throw new Error("On-chain claim differs from the signed channel total.");
    }
    save({ closing: true });
    if (record.status === "ClosingPending") {
      status("Settling Tier B relay channel on Stellar Testnet…");
      const settled = await invokeMppSettleChannel({
        config,
        channelId,
        signer: settleSigner,
      });
      record = settled.channel;
      const returned =
        record.status === "SettledHonest"
          ? record.depositStroops - record.claimedAmountStroops
          : record.depositStroops;
      log(
        mpp,
        "settle_channel",
        settled.meta,
        returned === 0n
          ? "Balance fully used"
          : returned === record.depositStroops
            ? "Full deposit returned"
            : "Balance returned",
      );
    }
    save({ result: record });
    save({ after: await balances(config, buyer, provider) });
    return;
  }

  let jobId = state.jobId;
  if (!jobId) {
    if (record.status !== "Open") throw new Error("Channel is no longer open.");
    status("Committing the selected trace and provider bond…");
    await prepareJudgeDeposit({ config, signer: provider, stakeUnits: model.minStakeStroops, status });
    const submitted = await invokeOpmlSubmitInference({
      config,
      worker: provider.address,
      modelSlot: model.modelSlot,
      promptHashHex: receipt.prompt_hash,
      responseHashHex: receipt.response_hash,
      traceRootHex: receipt.trace_root,
      stakeStroops: model.minStakeStroops,
      signer: provider,
    });
    jobId = submitted.jobId;
    save({ jobId });
    log(
      judge, "submit_inference", submitted.meta,
      `Reply ${receipt.turn_index} · ${receipt.turn_tokens} ${receipt.turn_tokens === 1 ? "token" : "tokens"}`,
      { jobId },
    );
  }
  if (record.status === "Open") {
    status("Binding the channel total to the selected turn…");
    const closing = await invokeMppInitiateClose({
      config,
      ...voucher,
      opmlJobId: jobId,
      signer: provider,
    }).catch((err) => {
      // The channel can never accept this job again: it is finalized (25) or its window is too
      // short (31). Forget it so the next attempt submits a fresh one.
      if (err instanceof SorobanContractError && (err.code === 25 || err.code === 31))
        save({ jobId: undefined });
      throw err;
    });
    record = closing.channel;
    log(mpp, "initiate_close", closing.meta, `Voucher #${voucher.voucherSeq}`, { jobId });
  }
  if (
    record.opmlJobId !== jobId ||
    record.claimedTokens !== BigInt(voucher.cumulativeTokens) ||
    record.claimedAmountStroops !== voucher.cumulativeAmountStroops ||
    record.voucherSeq !== BigInt(voucher.voucherSeq)
  )
    throw new Error("On-chain claim differs from the signed channel total.");
  save({ closing: true });
  const { job } = await invokeOpmlGetJob({ ...source, jobId });
  if (job.traceRootHex !== receipt.trace_root || job.responseHashHex !== receipt.response_hash)
    throw new Error("Job does not match selected receipt.");
  if (bundle && channel.unverifiedRelay) {
    throw new Error("OPML disputes are unavailable on Tier B unverified relays.");
  }
  if (bundle && job.status !== "Slashed") {
    await proveMismatch({
      config,
      jobId,
      job,
      model,
      bundle,
      challenger: buyer,
      worker: provider,
      progress: state,
      save,
      status,
      log,
    });
  } else if (!bundle && job.status === "Pending") {
    status("Finalizing the honest inference…");
    const final = await invokeOpmlFinalizeHonest({ config, jobId, signer: provider });
    log(judge, "finalize_honest", final.meta, "No dispute", { jobId });
  }
  if (record.status === "ClosingPending") {
    status("Settling the channel on Stellar Testnet…");
    const settled = await invokeMppSettleChannel({ config, channelId, signer: settleSigner });
    record = settled.channel;
    const returned = record.status === "SettledHonest"
      ? record.depositStroops - record.claimedAmountStroops
      : record.depositStroops;
    log(mpp, "settle_channel", settled.meta,
      returned === 0n ? "Balance fully used" : returned === record.depositStroops
        ? "Full deposit returned" : "Balance returned",
      { jobId },
    );
  }
  save({ result: record });
  save({ after: await balances(config, buyer, provider) });
}
