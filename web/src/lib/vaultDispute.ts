import type {
  ContractConfig,
  MppDisputeBundle,
  VaultLeaseClaimRecord,
  WalletSigner,
} from "../types/soroban";
import type { ChatTurn } from "./mppChat";
import { fetchEvidence, proveMismatch, type LogTx, type Settlement } from "./mppSettlement";
import {
  invokeOpmlGetJob,
  invokeOpmlSubmitInference,
  invokeVaultInitiateOpmlLeaseClaim,
  invokeVaultSettleLeaseClaim,
  readVaultLeaseClaim,
} from "./stellar";
import { prepareJudgeDeposit } from "./payment";
import { fetchAccountBalance, fundWithFriendbot } from "./wallet";

export interface LeaseDispute
  extends Pick<Settlement, "dispute" | "verdict" | "history" | "rounds"> {
  bundle: MppDisputeBundle;
  /** The voided claim. Its amount is back in the vault. */
  result?: VaultLeaseClaimRecord;
}

/**
 * Disputes a reply that a vault lease paid for. Every step reads the contracts first,
 * so a retry continues where the last attempt stopped.
 */
export async function disputeLeaseReply(params: {
  config: ContractConfig;
  turn: ChatTurn;
  buyer: WalletSigner;
  /** Signs for the provider in the demo. A real provider claims and defends for itself. */
  worker?: WalletSigner;
  save: (dispute: LeaseDispute) => void;
  status: (message: string) => void;
  log: LogTx;
}) {
  const { config, turn, buyer, worker, status } = params;
  const { payment, receipt } = turn;
  if (!payment?.lease || !payment.voucher || !receipt)
    throw new Error("This reply has no signed voucher to dispute.");
  if (payment.tier === "UnverifiedRelay")
    throw new Error("OPML disputes are unavailable on Tier B unverified relays.");
  const { vaultId, provider, leaseId, model, lease, voucher } = payment;
  const ref = { config, vaultId, provider, leaseId };
  const log: LogTx = (contract, method, meta, summary, context) =>
    params.log(contract, method, meta, summary, { vaultId, ...context });

  status("Checking the selected receipt…");
  let state: LeaseDispute = turn.dispute ?? {
    bundle: await fetchEvidence(
      payment.workerUrl,
      model,
      receipt,
      (b) => b.vault_id === Number(vaultId) && b.lease_id === Number(leaseId),
    ),
    history: [],
    rounds: [],
  };
  const save = (fields: Partial<LeaseDispute>) => {
    state = { ...state, ...fields };
    params.save(state);
  };

  let claim = await readVaultLeaseClaim(ref);
  if (!claim) {
    if (!worker)
      throw new Error(
        "The provider hasn’t claimed payment for this reply, so nothing has left your vault. If it does, return here to dispute it.",
      );
    if ((await fetchAccountBalance(worker.address, config.rpcUrl)).balanceStroops === null) {
      status("Funding the demo provider via Friendbot…");
      await fundWithFriendbot(worker.address, config);
    }
    status("Committing the selected trace and provider bond…");
    await prepareJudgeDeposit({ config, signer: worker, stakeUnits: model.minStakeStroops, status });
    const { jobId, meta } = await invokeOpmlSubmitInference({
      config,
      worker: provider,
      modelSlot: model.modelSlot,
      promptHashHex: receipt.prompt_hash,
      responseHashHex: receipt.response_hash,
      traceRootHex: receipt.trace_root,
      stakeStroops: model.minStakeStroops,
      signer: worker,
    });
    log("opml-judge", "submit_inference", meta, `Lease #${leaseId}`, { jobId });
    status("Claiming the lease total for the selected reply…");
    const opened = await invokeVaultInitiateOpmlLeaseClaim({
      ...ref,
      ...lease,
      ...voucher,
      modelSlot: model.modelSlot,
      opmlJobId: jobId,
      signer: worker,
    });
    claim = opened.claim;
    log("mpp-vault", "initiate_opml_lease_claim", opened.meta, `Voucher #${voucher.voucherSeq}`, {
      jobId,
    });
  }

  if (claim.status === "ClosingPending") {
    const jobId = claim.opmlJobId;
    const { job } = await invokeOpmlGetJob({ config, jobId, sourceAddress: buyer.address });
    if (job.traceRootHex !== receipt.trace_root || job.responseHashHex !== receipt.response_hash)
      throw new Error(
        "The provider claimed this lease with a different reply, so this receipt can’t dispute it.",
      );
    if (job.status !== "Slashed")
      await proveMismatch({
        config,
        jobId,
        job,
        model,
        bundle: state.bundle,
        challenger: buyer,
        worker,
        progress: state,
        save,
        status,
        log,
      });
    status("Returning the claim to your vault…");
    const settled = await invokeVaultSettleLeaseClaim({ ...ref, signer: buyer });
    claim = settled.claim;
    log("mpp-vault", "settle_lease_claim", settled.meta, "Claim voided", { jobId });
  }
  if (claim.status !== "VoidedFraudRefund") throw new Error("The provider was already paid for this lease.");
  save({ result: claim });
}
