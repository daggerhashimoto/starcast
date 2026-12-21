import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Award,
  CheckCircle2,
  Cpu,
  ExternalLink,
  Gavel,
  Loader2,
  Lock,
  Play,
  RefreshCw,
  RotateCcw,
  Scale,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  Zap,
} from "lucide-react";
import { BITNET2B_PRESETS } from "../config/benchmarks";
import {
  formatUsdcMeter,
  stellarExpertTxUrl,
  stellarLabContractUrl,
  truncateId,
} from "../config/contracts";
import { invokeOpmlWorkerInfer } from "../lib/opmlWorker";
import {
  invokeOpmlChallengerSelectHalf,
  invokeOpmlFinalizeHonest,
  invokeOpmlGetChallengerRewards,
  invokeOpmlOpenDispute,
  invokeOpmlResolveSingleRowFraud,
  invokeOpmlSubmitInference,
  invokeOpmlWorkerCommitMid,
  quantSchemeLabel,
} from "../lib/stellar";
import type {
  BisectRoundLog,
  ContractConfig,
  ExecutionMeta,
  OpmlDisputeState,
  OpmlFraudVerdict,
  OpmlInferResponse,
  OpmlJob,
  OpmlJobStatus,
  OpmlProbeState,
  TxLogEntry,
  WalletSigner,
  WalletState,
} from "../types/soroban";
import { AiArbiterPanel } from "./AiArbiterPanel";
import { BisectionRadar } from "./BisectionRadar";
import { ThinkStreamCard } from "./ThinkStreamCard";

interface BitNet2BWorkbenchProps {
  config: ContractConfig;
  wallet: WalletState;
  opmlProbe: OpmlProbeState;
  getSignerOrAutoFund: (onStatus?: (msg: string) => void) => Promise<WalletSigner>;
  onBalanceRefresh: () => void;
  onLogTx: (entry: TxLogEntry) => void;
  onReprobeOpml: () => void;
  onOpenConfig: () => void;
}

type Slot3SubMode = "reasoning" | "arbiter";

const DEFAULT_STAKE_STROOPS = 100_000_000n; // 10.0 USDC

function formatSignedQ10(v: number): string {
  return v >= 0 ? `+${v.toLocaleString("en-US")}` : v.toLocaleString("en-US");
}

function formatGpuDeviceShort(device?: string | null): string {
  if (!device) return "GPU";
  const paren = device.match(/\(([^)]+)\)/);
  if (paren?.[1]) return paren[1].trim().toUpperCase();
  return device.trim().toUpperCase();
}

function verifierFnName(quantScheme: number): string {
  if (quantScheme === 0) return "bitnet_core::bitlinear_single_row";
  if (quantScheme === 2) return "bitnet_core::int4_linear_single_row";
  return "bitnet_core::int8_linear_single_row";
}

export function BitNet2BWorkbench({
  config,
  wallet,
  opmlProbe,
  getSignerOrAutoFund,
  onBalanceRefresh,
  onLogTx,
  onReprobeOpml,
  onOpenConfig,
}: BitNet2BWorkbenchProps) {
  // Active V4 Frontier sub-mode: Mode A (Frontier Reasoning + 64L Poseidon2 Slashing) vs Mode B (Autonomous AI Escrow Arbiter)
  const [subMode, setSubMode] = useState<Slot3SubMode>("reasoning");

  // Resolve live model parameters (defaults to DeepSeek-R1-Distill-Qwen-32B: 64L, d=5120, INT8)
  const numLayers =
    opmlProbe.judgeConfig?.numLayers ||
    opmlProbe.workerHealth?.num_layers ||
    64;
  const dModel =
    opmlProbe.judgeConfig?.dModel || opmlProbe.workerHealth?.d_model || 5120;
  const quantScheme =
    opmlProbe.judgeConfig?.quantScheme ??
    opmlProbe.workerHealth?.quant_scheme ??
    1;
  const modelId =
    opmlProbe.judgeConfig?.modelId ||
    opmlProbe.workerHealth?.model_id ||
    "deepseek-ai/DeepSeek-R1-Distill-Qwen-32B";
  const totalWeightRows = numLayers * dModel;
  const weightTreeDepth = Math.ceil(Math.log2(Math.max(2, totalWeightRows)));
  const traceTreeDepth = Math.ceil(Math.log2(Math.max(2, numLayers)));
  const rowTreeDepth = Math.ceil(Math.log2(Math.max(2, dModel)));

  // Mode A: Prompt & worker mode controls
  const [prompt, setPrompt] = useState(BITNET2B_PRESETS[0].prompt);
  const [workerMode, setWorkerMode] = useState<"honest" | "cheating">("cheating");
  const [tamperLayer, setTamperLayer] = useState<number>(37);
  const [tamperRow, setTamperRow] = useState<number>(412);
  const [tamperDelta, setTamperDelta] = useState<number>(500);

  // Mode A: Inference + on-chain job state
  const [inferResult, setInferResult] = useState<OpmlInferResponse | null>(null);
  const [jobId, setJobId] = useState<bigint | null>(null);
  const [jobStatus, setJobStatus] = useState<OpmlJobStatus | null>(null);
  const [stakeStroops, setStakeStroops] = useState<bigint>(DEFAULT_STAKE_STROOPS);
  const [submitMeta, setSubmitMeta] = useState<ExecutionMeta | null>(null);

  // Mode A: Live bisection & verdict state
  const [dispute, setDispute] = useState<OpmlDisputeState | null>(null);
  const [bracketHistory, setBracketHistory] = useState<Array<{ lo: number; hi: number }>>(
    [],
  );
  const [roundLogs, setRoundLogs] = useState<BisectRoundLog[]>([]);
  const [verdict, setVerdict] = useState<{
    result: OpmlFraudVerdict;
    meta: ExecutionMeta;
  } | null>(null);
  const [finalizedJob, setFinalizedJob] = useState<{
    job: OpmlJob;
    meta: ExecutionMeta;
  } | null>(null);

  // Live on-chain challenger rewards (shared across Mode A & Mode B)
  const [challengerRewards, setChallengerRewards] = useState<{
    stroops: bigint;
    xlm: string;
  } | null>(null);

  // Mode A UI execution state
  const [busyAction, setBusyAction] = useState<
    "infer" | "commit" | "bisect" | "finalize" | null
  >(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const stopBisectRef = useRef(false);

  // Clamp tamper coordinates if model slot switches (e.g., 64L -> 30L)
  useEffect(() => {
    setTamperLayer((prev) => Math.max(0, Math.min(numLayers - 1, prev)));
    setTamperRow((prev) => Math.max(0, Math.min(dModel - 1, prev)));
  }, [numLayers, dModel]);

  const refreshChallengerRewards = useCallback(
    async (address: string | null) => {
      if (!address) {
        setChallengerRewards(null);
        return;
      }
      try {
        const res = await invokeOpmlGetChallengerRewards({
          config,
          challenger: address,
          sourceAddress: address,
        });
        setChallengerRewards({
          stroops: res.rewardsStroops,
          xlm: res.rewardsUsdc,
        });
      } catch {
        // Keep existing rewards readout on transient RPC error
      }
    },
    [config],
  );

  useEffect(() => {
    refreshChallengerRewards(wallet.address);
  }, [wallet.address, refreshChallengerRewards]);

  const judgeRoot = opmlProbe.judgeConfig?.modelWeightsRootHex ?? null;
  const workerRoot = opmlProbe.workerHealth?.model_weights_root || null;
  const rootMatchStatus = useMemo<"verified" | "anchored" | "mismatch" | "loading">(
    () => {
      if (opmlProbe.judgeLoading && !opmlProbe.judgeChecked) return "loading";
      if (!judgeRoot) return "mismatch";
      if (workerRoot) {
        return workerRoot.toLowerCase() === judgeRoot.toLowerCase()
          ? "verified"
          : "mismatch";
      }
      return "anchored";
    },
    [judgeRoot, workerRoot, opmlProbe.judgeLoading, opmlProbe.judgeChecked],
  );

  const workerReady = Boolean(opmlProbe.workerHealth?.ready);
  const gpuShort = formatGpuDeviceShort(opmlProbe.workerHealth?.device);

  const effectiveStakeStroops = useMemo(() => {
    const minStake = opmlProbe.judgeConfig?.minStakeStroops ?? DEFAULT_STAKE_STROOPS;
    return minStake > DEFAULT_STAKE_STROOPS ? minStake : DEFAULT_STAKE_STROOPS;
  }, [opmlProbe.judgeConfig?.minStakeStroops]);

  const activeLayers = inferResult?.num_layers ?? numLayers;
  const activeDModel = inferResult?.d_model ?? dModel;
  const activeQuantScheme = inferResult?.quant_scheme ?? quantScheme;
  const totalRounds = Math.max(1, Math.ceil(Math.log2(activeLayers)));

  const cumulativeDisputeFeeStroops = useMemo(() => {
    return roundLogs.reduce((acc, item) => {
      if (!item.feeStroops) return acc;
      try {
        return acc + BigInt(item.feeStroops);
      } catch {
        return acc;
      }
    }, 0n);
  }, [roundLogs]);

  const resetRunState = () => {
    stopBisectRef.current = true;
    setInferResult(null);
    setJobId(null);
    setJobStatus(null);
    setSubmitMeta(null);
    setDispute(null);
    setBracketHistory([]);
    setRoundLogs([]);
    setVerdict(null);
    setFinalizedJob(null);
    setErrorMessage(null);
    setStatusMessage(null);
  };

  const commitTraceOnChain = async (
    result: OpmlInferResponse,
    signerOverride?: WalletSigner,
  ): Promise<bigint> => {
    const signer =
      signerOverride ??
      (await getSignerOrAutoFund((msg) => setStatusMessage(msg)));

    const bond = effectiveStakeStroops;
    const targetSlot = result.model_slot ?? config.opmlModelSlot;
    setStakeStroops(bond);
    setStatusMessage(
      `Submitting ${result.num_layers ?? numLayers}-layer Protocol 25 Poseidon2 trace_root (Slot #${targetSlot}) + ${formatUsdcMeter(bond)} USDC bond to opml-judge...`,
    );

    const { jobId: newJobId, meta } = await invokeOpmlSubmitInference({
      config,
      worker: signer.address,
      modelSlot: targetSlot,
      promptHashHex: result.prompt_hash,
      responseHashHex: result.response_hash,
      traceRootHex: result.worker_trace_root,
      stakeStroops: bond,
      signer,
    });

    setJobId(newJobId);
    setJobStatus("Pending");
    setSubmitMeta(meta);
    setDispute(null);
    setBracketHistory([]);
    setRoundLogs([]);
    setVerdict(null);
    setFinalizedJob(null);

    onLogTx({
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      timestampIso: meta.timestampIso,
      contract: "opml-judge",
      contractId: config.opmlJudgeId,
      method: "submit_inference",
      summary: `Job #${newJobId.toString()} (Slot #${targetSlot}) · ${
        result.tamper_mode
          ? `Tampered L${result.tamper_layer} R${result.tamper_row} (${formatSignedQ10(result.tamper_delta)})`
          : "Honest DeepSeek-R1-32B Poseidon2 trace"
      } · Bond ${formatUsdcMeter(bond)} USDC`,
      status: "SUCCESS",
      txHash: meta.txHash,
      ledger: meta.ledger,
      feeStroops: meta.feeStroops,
      feeXlm: meta.feeXlm,
    });
    onBalanceRefresh();
    return newJobId;
  };

  const handleRunAndCommit = async () => {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      setErrorMessage(`Enter a prompt for ${modelId} first.`);
      return;
    }

    const safeLayer = Math.max(0, Math.min(numLayers - 1, Math.trunc(tamperLayer) || 0));
    const safeRow = Math.max(0, Math.min(dModel - 1, Math.trunc(tamperRow) || 0));
    const safeDelta =
      workerMode === "cheating"
        ? Math.trunc(tamperDelta) === 0
          ? 500
          : Math.trunc(tamperDelta)
        : 500;

    setTamperLayer(safeLayer);
    setTamperRow(safeRow);
    setTamperDelta(safeDelta);

    setErrorMessage(null);
    setBusyAction("infer");
    setJobId(null);
    setJobStatus(null);
    setSubmitMeta(null);
    setDispute(null);
    setBracketHistory([]);
    setRoundLogs([]);
    setVerdict(null);
    setFinalizedJob(null);

    try {
      setStatusMessage(
        workerMode === "cheating"
          ? `Running DeepSeek-R1-32B <think> on ${gpuShort} & forging Layer L${safeLayer} Row #${safeRow} (${formatSignedQ10(safeDelta)})...`
          : `Running DeepSeek-R1-32B <think> on ${gpuShort} & computing ${numLayers}-layer Protocol 25 Poseidon2 Merkle trace...`,
      );

      const res = await invokeOpmlWorkerInfer(config.opmlWorkerUrl, {
        prompt: cleanPrompt,
        max_new_tokens: 280,
        tamper_mode: workerMode === "cheating",
        tamper_layer: safeLayer,
        tamper_row: safeRow,
        tamper_delta: safeDelta,
      });

      setInferResult(res);
      setBusyAction("commit");

      await commitTraceOnChain(res);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
      setStatusMessage(null);
    }
  };

  const handleRetryCommitOnly = async () => {
    if (!inferResult) return;
    setErrorMessage(null);
    setBusyAction("commit");
    try {
      await commitTraceOnChain(inferResult);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
      setStatusMessage(null);
    }
  };

  const handleFinalizeHonest = async () => {
    if (jobId === null) return;
    setErrorMessage(null);
    setBusyAction("finalize");
    setStatusMessage(`Finalizing honest Job #${jobId.toString()} on Stellar Testnet...`);
    try {
      const signer = await getSignerOrAutoFund((msg) => setStatusMessage(msg));
      const { job, meta } = await invokeOpmlFinalizeHonest({
        config,
        jobId,
        signer,
      });

      setJobStatus(job.status);
      setFinalizedJob({ job, meta });
      setRoundLogs((prev) => [
        ...prev,
        {
          id: `${Date.now()}-fin`,
          stepType: "finalize_honest",
          round: 0,
          label: "finalize_honest",
          detail: `Undisputed job finalized · ${job.stakeUsdc} USDC bond released`,
          lo: 0,
          hi: activeLayers - 1,
          txHash: meta.txHash,
          ledger: meta.ledger,
          feeStroops: meta.feeStroops,
          feeXlm: meta.feeXlm,
          elapsedMs: meta.elapsedMs,
        },
      ]);

      onLogTx({
        id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        timestampIso: meta.timestampIso,
        contract: "opml-judge",
        contractId: config.opmlJudgeId,
        method: "finalize_honest",
        summary: `Job #${jobId.toString()} FINALIZED · ${job.stakeUsdc} USDC worker bond released`,
        status: "SUCCESS",
        txHash: meta.txHash,
        ledger: meta.ledger,
        feeStroops: meta.feeStroops,
        feeXlm: meta.feeXlm,
      });
      onBalanceRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
      setStatusMessage(null);
    }
  };

  const handleRunBisectionAndJudge = async () => {
    if (!inferResult || jobId === null) return;
    setErrorMessage(null);
    setBusyAction("bisect");
    stopBisectRef.current = false;

    const isCheatingRun = inferResult.tamper_mode;
    const targetProofLayer = inferResult.fraud_proof.layer_idx;

    try {
      const signer = await getSignerOrAutoFund((msg) => setStatusMessage(msg));
      let curDispute = dispute;

      // Step 1: open_dispute
      if (!curDispute) {
        setStatusMessage(
          `Opening Protocol 25 Poseidon2 dispute for Job #${jobId.toString()} over [L00..L${String(activeLayers - 1).padStart(2, "0")}]...`,
        );
        const opened = await invokeOpmlOpenDispute({
          config,
          challenger: signer.address,
          jobId,
          signer,
        });
        curDispute = opened.dispute;
        setDispute(curDispute);
        setJobStatus("Disputed");
        setBracketHistory([{ lo: curDispute.lo, hi: curDispute.hi }]);
        setRoundLogs((prev) => [
          ...prev,
          {
            id: `${Date.now()}-open`,
            stepType: "open_dispute",
            round: 0,
            label: "open_dispute",
            detail: `Dispute opened over [L${String(curDispute!.lo).padStart(2, "0")}..L${String(curDispute!.hi).padStart(2, "0")}]`,
            lo: curDispute!.lo,
            hi: curDispute!.hi,
            txHash: opened.meta.txHash,
            ledger: opened.meta.ledger,
            feeStroops: opened.meta.feeStroops,
            feeXlm: opened.meta.feeXlm,
            elapsedMs: opened.meta.elapsedMs,
          },
        ]);
        onLogTx({
          id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
          timestampIso: opened.meta.timestampIso,
          contract: "opml-judge",
          contractId: config.opmlJudgeId,
          method: "open_dispute",
          summary: `Job #${jobId.toString()} · Range [L${curDispute.lo}..L${curDispute.hi}]`,
          status: "SUCCESS",
          txHash: opened.meta.txHash,
          ledger: opened.meta.ledger,
          feeStroops: opened.meta.feeStroops,
          feeXlm: opened.meta.feeXlm,
        });
        if (stopBisectRef.current) return;
      }

      // Step 2: Interactive binary search until lo === hi (6 rounds for 64 layers)
      while (curDispute.lo < curDispute.hi) {
        if (stopBisectRef.current) return;

        const roundNum = curDispute.round + 1;
        const mid = curDispute.awaitingChallenger
          ? curDispute.pendingMidIdx
          : Math.floor((curDispute.lo + curDispute.hi) / 2);

        const workerMidHash = inferResult.worker_layer_hashes[mid];
        const honestMidHash = inferResult.honest_layer_hashes[mid];

        if (!curDispute.awaitingChallenger) {
          setStatusMessage(
            `Round ${roundNum}/${totalRounds} · [L${curDispute.lo}..L${curDispute.hi}] worker_commit_mid(L${mid}) on Stellar Testnet...`,
          );
          const midRes = await invokeOpmlWorkerCommitMid({
            config,
            jobId,
            midLayerHashHex: workerMidHash,
            signer,
          });
          curDispute = midRes.dispute;
          setDispute(curDispute);
          setRoundLogs((prev) => [
            ...prev,
            {
              id: `${Date.now()}-r${roundNum}-w`,
              stepType: "worker_commit_mid",
              round: roundNum,
              label: `R${roundNum} · worker_commit_mid`,
              detail: `Mid L${String(mid).padStart(2, "0")} P2 hash ${workerMidHash.slice(0, 12)}...`,
              lo: curDispute!.lo,
              hi: curDispute!.hi,
              midIdx: mid,
              txHash: midRes.meta.txHash,
              ledger: midRes.meta.ledger,
              feeStroops: midRes.meta.feeStroops,
              feeXlm: midRes.meta.feeXlm,
              elapsedMs: midRes.meta.elapsedMs,
            },
          ]);
          onLogTx({
            id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
            timestampIso: midRes.meta.timestampIso,
            contract: "opml-judge",
            contractId: config.opmlJudgeId,
            method: "worker_commit_mid",
            summary: `Job #${jobId.toString()} R${roundNum} · Mid L${mid} (${workerMidHash.slice(0, 10)}...)`,
            status: "SUCCESS",
            txHash: midRes.meta.txHash,
            ledger: midRes.meta.ledger,
            feeStroops: midRes.meta.feeStroops,
            feeXlm: midRes.meta.feeXlm,
          });
          if (stopBisectRef.current) return;
        }

        const agreesWithMid = isCheatingRun
          ? workerMidHash.toLowerCase() === honestMidHash.toLowerCase()
          : mid < targetProofLayer;

        setStatusMessage(
          `Round ${roundNum}/${totalRounds} · challenger_select_half(L${mid}: ${agreesWithMid ? "AGREE → right" : "DISAGREE → left"})...`,
        );

        const selRes = await invokeOpmlChallengerSelectHalf({
          config,
          jobId,
          agreesWithMid,
          signer,
        });
        curDispute = selRes.dispute;
        setDispute(curDispute);
        setBracketHistory((prev) => [
          ...prev,
          { lo: curDispute!.lo, hi: curDispute!.hi },
        ]);
        setRoundLogs((prev) => [
          ...prev,
          {
            id: `${Date.now()}-r${roundNum}-c`,
            stepType: "challenger_select_half",
            round: roundNum,
            label: `R${roundNum} · challenger_select_half`,
            detail: `${agreesWithMid ? "AGREE" : "DISAGREE"} at L${String(mid).padStart(2, "0")} → narrowed to [L${String(curDispute!.lo).padStart(2, "0")}..L${String(curDispute!.hi).padStart(2, "0")}]`,
            lo: curDispute!.lo,
            hi: curDispute!.hi,
            midIdx: mid,
            agreesWithMid,
            txHash: selRes.meta.txHash,
            ledger: selRes.meta.ledger,
            feeStroops: selRes.meta.feeStroops,
            feeXlm: selRes.meta.feeXlm,
            elapsedMs: selRes.meta.elapsedMs,
          },
        ]);
        onLogTx({
          id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
          timestampIso: selRes.meta.timestampIso,
          contract: "opml-judge",
          contractId: config.opmlJudgeId,
          method: "challenger_select_half",
          summary: `Job #${jobId.toString()} R${roundNum} · ${agreesWithMid ? "AGREE" : "DISAGREE"} L${mid} → [L${curDispute.lo}..L${curDispute.hi}]`,
          status: "SUCCESS",
          txHash: selRes.meta.txHash,
          ledger: selRes.meta.ledger,
          feeStroops: selRes.meta.feeStroops,
          feeXlm: selRes.meta.feeXlm,
        });
      }

      if (stopBisectRef.current) return;

      // Step 3: Native Soroban Protocol 25 Poseidon2 + pure-integer single-row fraud judge!
      if (!curDispute.resolved) {
        setStatusMessage(
          `Pinpointed Layer L${curDispute.lo}! Executing Protocol 25 Poseidon2 Merkle verification + ${verifierFnName(activeQuantScheme)} on Row #${inferResult.fraud_proof.row_idx}...`,
        );

        const resolved = await invokeOpmlResolveSingleRowFraud({
          config,
          jobId,
          proof: inferResult.fraud_proof,
          signer,
        });

        setVerdict({ result: resolved.verdict, meta: resolved.meta });
        setDispute({ ...curDispute, resolved: true });
        setJobStatus(resolved.verdict.fraudProven ? "Slashed" : "Finalized");

        setRoundLogs((prev) => [
          ...prev,
          {
            id: `${Date.now()}-resolve`,
            stepType: "resolve_single_row_fraud",
            round: curDispute!.round + 1,
            label: "resolve_single_row_fraud",
            detail: resolved.verdict.fraudProven
              ? `FRAUD PROVEN at L${resolved.verdict.layerIdx} R${resolved.verdict.rowIdx}: claimed ${formatSignedQ10(resolved.verdict.claimedYQ10)} ≠ computed ${formatSignedQ10(resolved.verdict.computedYQ10)} → SLASHED ${resolved.verdict.slashedStakeUsdc} USDC`
              : `VERIFIED HONEST at L${resolved.verdict.layerIdx} R${resolved.verdict.rowIdx}: claimed ${formatSignedQ10(resolved.verdict.claimedYQ10)} == computed ${formatSignedQ10(resolved.verdict.computedYQ10)} → 0 USDC slashed`,
            lo: resolved.verdict.layerIdx,
            hi: resolved.verdict.layerIdx,
            txHash: resolved.meta.txHash,
            ledger: resolved.meta.ledger,
            feeStroops: resolved.meta.feeStroops,
            feeXlm: resolved.meta.feeXlm,
            elapsedMs: resolved.meta.elapsedMs,
          },
        ]);

        onLogTx({
          id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
          timestampIso: resolved.meta.timestampIso,
          contract: "opml-judge",
          contractId: config.opmlJudgeId,
          method: "resolve_single_row_fraud",
          summary: resolved.verdict.fraudProven
            ? `FRAUD PROVEN · Job #${jobId.toString()} L${resolved.verdict.layerIdx} R${resolved.verdict.rowIdx} · SLASHED ${resolved.verdict.slashedStakeUsdc} USDC`
            : `HONEST VERIFIED · Job #${jobId.toString()} L${resolved.verdict.layerIdx} R${resolved.verdict.rowIdx} · 0 USDC slashed`,
          status: "SUCCESS",
          txHash: resolved.meta.txHash,
          ledger: resolved.meta.ledger,
          feeStroops: resolved.meta.feeStroops,
          feeXlm: resolved.meta.feeXlm,
        });

        onBalanceRefresh();
        await refreshChallengerRewards(signer.address);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
      setStatusMessage(null);
      stopBisectRef.current = false;
    }
  };

  const handleStopBisect = () => {
    stopBisectRef.current = true;
    setStatusMessage("Pausing after current Stellar Testnet ledger confirmation...");
  };

  const isDisputeInProgress =
    dispute !== null && !dispute.resolved && jobStatus === "Disputed";

  const proofWeightDepth =
    inferResult?.fraud_proof.weight_proof.length ?? weightTreeDepth;
  const proofTraceDepth =
    inferResult?.fraud_proof.trace_layer_proof.length ?? traceTreeDepth;
  const proofRowDepth =
    inferResult?.fraud_proof.output_row_proof.length ?? rowTreeDepth;

  return (
    <div className="animate-cartridge-seat space-y-5">
      {/* 1. LIVE V4 FRONTIER WORKER & PROTOCOL 25 POSEIDON2 ANCHOR HEADER */}
      <section
        aria-label="DeepSeek-R1-32B Frontier Worker and Protocol 25 Anchor Telemetry"
        className="overflow-hidden rounded-[10px] border border-[#32312C] bg-[#181816] text-[#F5F3ED]"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#2C2B27] px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="font-mono-data inline-flex items-center gap-1.5 rounded bg-[var(--accent-bright)] px-2 py-0.5 text-[11px] font-bold text-white">
              <Scale className="h-3.5 w-3.5" strokeWidth={2} />
              SLOT 03 · MODEL #{config.opmlModelSlot}
            </span>
            <span className="font-mono-data inline-flex items-center gap-1 rounded border border-[#4D3428] bg-[#261B16] px-2 py-0.5 text-[10.5px] font-bold text-[#FDBA9A]">
              <Sparkles className="h-3 w-3 text-[var(--accent-bright)]" strokeWidth={2} />
              PROTOCOL 25 POSEIDON2 · BN254
            </span>
            <div>
              <h1 className="text-[16px] font-bold tracking-[-0.02em] text-[#FAF9F5]">
                {modelId}
              </h1>
              <div className="font-mono-data text-[11px] text-[#A8A498]">
                {numLayers} layers · d={dModel.toLocaleString("en-US")} ·{" "}
                {totalWeightRows.toLocaleString("en-US")} {quantSchemeLabel(quantScheme)} rows
                (depth-{weightTreeDepth} Poseidon2 Merkle)
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Live Worker LED */}
            {workerReady ? (
              <span className="font-mono-data inline-flex items-center gap-1.5 rounded border border-[#1E5E43] bg-[#122D21] px-2.5 py-1 text-[11px] font-semibold text-[#6EE7B7]">
                <span className="h-2 w-2 rounded-full bg-[#24B47E]" />
                WORKER ONLINE · {gpuShort}
              </span>
            ) : (
              <span className="font-mono-data inline-flex items-center gap-1.5 rounded border border-[#6E4916] bg-[#2E210E] px-2.5 py-1 text-[11px] font-semibold text-[#F6C87A]">
                <span className="h-2 w-2 rounded-full bg-[#E89B2D]" />
                WORKER OFFLINE
              </span>
            )}

            {/* Root Match Verification Badge */}
            {rootMatchStatus === "verified" ? (
              <span className="font-mono-data inline-flex items-center gap-1.5 rounded border border-[#1E5E43] bg-[#122D21] px-2.5 py-1 text-[11px] font-semibold text-[#6EE7B7]">
                <ShieldCheck className="h-3.5 w-3.5" strokeWidth={2} />
                ROOT VERIFIED
              </span>
            ) : rootMatchStatus === "anchored" ? (
              <span className="font-mono-data inline-flex items-center gap-1.5 rounded border border-[#3B3933] bg-[#242420] px-2.5 py-1 text-[11px] font-semibold text-[#D8D4C9]">
                <ShieldCheck className="h-3.5 w-3.5 text-[#24B47E]" strokeWidth={2} />
                ROOT ANCHORED
              </span>
            ) : rootMatchStatus === "loading" ? (
              <span className="font-mono-data inline-flex items-center gap-1.5 rounded border border-[#3B3933] bg-[#242420] px-2.5 py-1 text-[11px] text-[#A8A498]">
                <Loader2 className="h-3 w-3 animate-spin" />
                PROBING JUDGE
              </span>
            ) : (
              <span className="font-mono-data inline-flex items-center gap-1.5 rounded border border-[#6B262E] bg-[#2D1417] px-2.5 py-1 text-[11px] font-semibold text-[#F9B4BC]">
                <ShieldAlert className="h-3.5 w-3.5" strokeWidth={2} />
                ROOT UNVERIFIED
              </span>
            )}

            <button
              type="button"
              onClick={onReprobeOpml}
              disabled={opmlProbe.judgeLoading || opmlProbe.workerLoading}
              title="Re-probe Stellar Testnet opml-judge v2, ai-arbiter, and Colab NVIDIA L4 worker"
              className="inline-flex cursor-pointer items-center gap-1 rounded border border-[#3A3832] bg-[#242420] px-2.5 py-1 text-[11px] font-semibold text-[#DFDCD2] hover:border-[#555248] hover:text-white disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3 w-3 ${
                  opmlProbe.judgeLoading || opmlProbe.workerLoading ? "animate-spin" : ""
                }`}
                strokeWidth={1.75}
              />
              Probe
            </button>
          </div>
        </div>

        {/* 4-Column Telemetry Sub-Strip */}
        <div className="font-mono-data grid grid-cols-1 divide-y divide-[#2B2A25] bg-[#141412] text-[11px] sm:grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-y-0">
          <div className="flex items-center justify-between gap-2 px-4 py-2.5">
            <span className="text-[#8E8A7E]">POSEIDON2 ROOT</span>
            <span className="font-semibold text-[#FAF9F5]" title={judgeRoot ?? undefined}>
              {judgeRoot ? truncateId(judgeRoot, 6, 6) : "Not loaded"}
            </span>
          </div>

          <div className="flex items-center justify-between gap-2 px-4 py-2.5">
            <span className="text-[#8E8A7E]">OPML JUDGE V2</span>
            <a
              href={stellarLabContractUrl(config.opmlJudgeId)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-semibold text-[var(--accent-bright)] hover:underline"
            >
              {truncateId(config.opmlJudgeId, 5, 5)}
              <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
            </a>
          </div>

          <div className="flex items-center justify-between gap-2 px-4 py-2.5">
            <span className="text-[#8E8A7E]">AI ARBITER</span>
            <a
              href={stellarLabContractUrl(config.aiArbiterId)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-semibold text-[#6EE7B7] hover:underline"
            >
              {truncateId(config.aiArbiterId, 5, 5)}
              {opmlProbe.arbiterEscrowCount !== null && (
                <span className="text-[#9A968A]">
                  ({opmlProbe.arbiterEscrowCount.toString()})
                </span>
              )}
              <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
            </a>
          </div>

          <div className="flex items-center justify-between gap-2 px-4 py-2.5">
            <span className="inline-flex items-center gap-1 text-[#8E8A7E]">
              <Award className="h-3.5 w-3.5 text-[#6EE7B7]" strokeWidth={1.75} />
              REWARDS
            </span>
            <span className="font-semibold text-[#6EE7B7]">
              {challengerRewards ? `${challengerRewards.xlm} USDC` : "0.0000 USDC"}
            </span>
          </div>
        </div>

        {/* Helpful Offline Hint Bar when remote Colab GPU worker isn't reachable */}
        {opmlProbe.workerChecked && !workerReady && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#4B3618] bg-[#261C0D] px-5 py-2.5 text-[12px] text-[#F6D59B]">
            <div className="flex flex-wrap items-center gap-2">
              <Terminal className="h-4 w-4 shrink-0 text-[#E89B2D]" strokeWidth={1.9} />
              <span>
                Remote <span className="font-mono-data text-[#FAF9F5]">DeepSeek-R1-32B</span> GPU
                worker at{" "}
                <span className="font-mono-data text-[#FAF9F5]">{config.opmlWorkerUrl}</span> is
                not responding ({opmlProbe.workerError || "offline"}). Update the Cloudflare tunnel
                URL in Contract Settings or re-probe.
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onReprobeOpml}
                className="inline-flex cursor-pointer items-center gap-1 rounded border border-[#6E4E21] bg-[#362712] px-2.5 py-1 text-[11px] font-semibold text-[#FCE2B4] hover:bg-[#443117]"
              >
                <RefreshCw className="h-3 w-3" strokeWidth={1.75} />
                Re-Probe
              </button>
              <button
                type="button"
                onClick={onOpenConfig}
                className="inline-flex cursor-pointer items-center gap-1 rounded border border-[#6E4E21] bg-[#1C150B] px-2.5 py-1 text-[11px] font-semibold text-[#F6D59B] hover:bg-[#2E2211]"
              >
                <Settings2 className="h-3 w-3" strokeWidth={1.75} />
                Worker URL
              </button>
            </div>
          </div>
        )}
      </section>

      {/* 2. CRISP 2-MODE HARDWARE SUB-SWITCH */}
      <div
        role="tablist"
        aria-label="Slot 03 V4 Frontier operating mode"
        className="grid grid-cols-1 gap-2 rounded-[10px] border border-[var(--border)] bg-[var(--chassis-well)] p-2 sm:grid-cols-2"
      >
        <button
          type="button"
          role="tab"
          aria-selected={subMode === "reasoning"}
          onClick={() => setSubMode("reasoning")}
          className={`flex cursor-pointer items-center justify-between gap-3 rounded-[7px] border px-4 py-3 text-left transition-colors ${
            subMode === "reasoning"
              ? "border-[var(--accent)] bg-[var(--surface)] text-[var(--ink)] shadow-[0_1px_2px_rgba(22,22,19,0.06)]"
              : "border-transparent bg-transparent text-[var(--ink-secondary)] hover:border-[var(--border)] hover:bg-[#ECE9E0]"
          }`}
        >
          <div className="flex items-center gap-2.5">
            <span
              className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md ${
                subMode === "reasoning"
                  ? "bg-[var(--accent)] text-white"
                  : "bg-[#DAD5C9] text-[var(--ink-secondary)]"
              }`}
            >
              <Gavel className="h-4 w-4" strokeWidth={2} />
            </span>
            <div>
              <div className="font-mono-data text-[11.5px] font-bold tracking-[0.02em]">
                MODE A · FRONTIER REASONING &amp; 64-LAYER POSEIDON2 SLASHING
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--ink-muted)]">
                Live 32B &lt;think&gt; reasoning, 6-round BN254 Poseidon2 bisection &amp; single-row
                WASM slashing
              </div>
            </div>
          </div>
          <span className="font-mono-data hidden shrink-0 rounded bg-[var(--surface-subtle)] px-2 py-0.5 text-[10px] font-semibold text-[var(--ink-secondary)] md:inline">
            TIER 1+3
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={subMode === "arbiter"}
          onClick={() => setSubMode("arbiter")}
          className={`flex cursor-pointer items-center justify-between gap-3 rounded-[7px] border px-4 py-3 text-left transition-colors ${
            subMode === "arbiter"
              ? "border-[var(--accent)] bg-[var(--surface)] text-[var(--ink)] shadow-[0_1px_2px_rgba(22,22,19,0.06)]"
              : "border-transparent bg-transparent text-[var(--ink-secondary)] hover:border-[var(--border)] hover:bg-[#ECE9E0]"
          }`}
        >
          <div className="flex items-center gap-2.5">
            <span
              className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md ${
                subMode === "arbiter"
                  ? "bg-[var(--accent)] text-white"
                  : "bg-[#DAD5C9] text-[var(--ink-secondary)]"
              }`}
            >
              <Lock className="h-4 w-4" strokeWidth={2} />
            </span>
            <div>
              <div className="font-mono-data text-[11.5px] font-bold tracking-[0.02em]">
                MODE B · AUTONOMOUS AI ESCROW ARBITER
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--ink-muted)]">
                Lock 50 USDC bounty → 32B security audit → settle honest OR block bribed AI via fraud
                proof
              </div>
            </div>
          </div>
          <span className="font-mono-data hidden shrink-0 rounded bg-[var(--surface-subtle)] px-2 py-0.5 text-[10px] font-semibold text-[var(--ink-secondary)] md:inline">
            TIER 2
          </span>
        </button>
      </div>

      {/* MODE B — AUTONOMOUS AI ESCROW ARBITER */}
      {subMode === "arbiter" ? (
        <AiArbiterPanel
          config={config}
          wallet={wallet}
          numLayers={numLayers}
          dModel={dModel}
          effectiveStakeStroops={effectiveStakeStroops}
          getSignerOrAutoFund={getSignerOrAutoFund}
          onBalanceRefresh={onBalanceRefresh}
          onRewardsRefresh={refreshChallengerRewards}
          onLogTx={onLogTx}
        />
      ) : (
        /* MODE A — FRONTIER REASONING & 64-LAYER POSEIDON2 SLASHING */
        <>
          {/* PROMPT CONSOLE + REAL DEEPSEEK-R1-32B OUTPUT DECK */}
          <section
            aria-label="DeepSeek-R1-32B Prompt Console and Poseidon2 Trace Commitment"
            className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface)]"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-5 py-3.5">
              <div className="flex flex-wrap items-baseline gap-3">
                <h2 className="text-[17px] font-bold tracking-[-0.02em] text-[var(--ink)]">
                  Frontier 32B Reasoning &amp; Poseidon2 Trace Commitment
                </h2>
                <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
                  submit_inference(worker, slot={config.opmlModelSlot}, hashes, p2_trace_root, 10 USDC)
                </span>
              </div>
              <div className="font-mono-data flex items-center gap-3 text-[11px] text-[var(--ink-muted)]">
                <span>{quantSchemeLabel(quantScheme)} · BN254 Poseidon2</span>
                <span className="text-[var(--border-strong)]">|</span>
                <span>Bond: {formatUsdcMeter(effectiveStakeStroops)} USDC</span>
              </div>
            </div>

            <div className="grid grid-cols-1 divide-y divide-[var(--border)] lg:grid-cols-12 lg:divide-x lg:divide-y-0">
              {/* Left 7 Columns: Frontier Presets + Free-Text Prompt + Worker Mode Switch + Run */}
              <div className="p-5 lg:col-span-7">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor="deepseek32b-prompt-input"
                    className="text-[12px] font-semibold text-[var(--ink-secondary)]"
                  >
                    Frontier 32B Reasoning Presets
                  </label>
                  <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                    &lt;think&gt; CoT · greedy decode · max 280 tokens
                  </span>
                </div>

                <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {BITNET2B_PRESETS.map((preset) => {
                    const active = prompt === preset.prompt;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => setPrompt(preset.prompt)}
                        className={`flex cursor-pointer items-center justify-between gap-2 rounded-md border px-3 py-2 text-left transition-colors ${
                          active
                            ? "border-[var(--ink)] bg-[var(--ink)] text-[#FAF9F5]"
                            : "border-[var(--border)] bg-white text-[var(--ink)] hover:border-[var(--border-strong)] hover:bg-[var(--surface-subtle)]"
                        }`}
                      >
                        <span className="truncate text-[12px] font-semibold">
                          {preset.label}
                        </span>
                        <span
                          className={`font-mono-data shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-semibold ${
                            active
                              ? "bg-[#2F2E2A] text-[var(--accent-bright)]"
                              : "bg-[var(--surface-subtle)] text-[var(--ink-muted)]"
                          }`}
                        >
                          {preset.tag}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {/* Free-text prompt */}
                <div className="mt-3.5">
                  <textarea
                    id="deepseek32b-prompt-input"
                    rows={3}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="Ask DeepSeek-R1-Distill-Qwen-32B a hard security, cryptography, or reasoning question..."
                    className="w-full resize-none rounded-md border border-[var(--border-strong)] bg-white px-3.5 py-2.5 text-[14px] leading-relaxed text-[var(--ink)] placeholder:text-[var(--ink-muted)]"
                  />
                </div>

                {/* Physical Hardware Worker Mode Switch */}
                <div className="mt-4 rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)] p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-bold tracking-[0.04em] text-[var(--ink-secondary)] uppercase">
                      Worker Execution Mode
                    </span>
                    <span className="font-mono-data text-[10.5px] text-[var(--ink-muted)]">
                      {workerMode === "honest"
                        ? `Authentic ${numLayers}-layer Protocol 25 Poseidon2 trace`
                        : "Injects forged neuron delta to trigger live BN254 slashing"}
                    </span>
                  </div>

                  <div
                    role="group"
                    aria-label="Worker execution mode"
                    className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2"
                  >
                    <button
                      type="button"
                      onClick={() => setWorkerMode("honest")}
                      aria-pressed={workerMode === "honest"}
                      className={`flex cursor-pointer items-center justify-between rounded-md border px-3.5 py-2.5 text-left transition-colors ${
                        workerMode === "honest"
                          ? "border-[var(--safe-fill)] bg-[var(--safe-bg)] text-[var(--safe-ink)]"
                          : "border-[var(--border)] bg-white text-[var(--ink-secondary)] hover:border-[var(--border-strong)]"
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className={`h-2.5 w-2.5 rounded-full ${
                            workerMode === "honest"
                              ? "bg-[var(--safe-fill)]"
                              : "bg-[#C7C2B6]"
                          }`}
                        />
                        <span className="font-mono-data text-[12px] font-bold">
                          HONEST WORKER
                        </span>
                      </div>
                      <span className="font-mono-data text-[10px] opacity-80">
                        0 TAMPER
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setWorkerMode("cheating")}
                      aria-pressed={workerMode === "cheating"}
                      className={`flex cursor-pointer items-center justify-between rounded-md border px-3.5 py-2.5 text-left transition-colors ${
                        workerMode === "cheating"
                          ? "border-[var(--phish-fill)] bg-[var(--phish-bg)] text-[var(--phish-ink)]"
                          : "border-[var(--border)] bg-white text-[var(--ink-secondary)] hover:border-[var(--border-strong)]"
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className={`h-2.5 w-2.5 rounded-full ${
                            workerMode === "cheating"
                              ? "bg-[var(--phish-fill)]"
                              : "bg-[#C7C2B6]"
                          }`}
                        />
                        <span className="font-mono-data text-[12px] font-bold">
                          SIMULATE CHEATING WORKER
                        </span>
                      </div>
                      <span className="font-mono-data text-[10px] opacity-80">
                        SLASH TEST
                      </span>
                    </button>
                  </div>

                  {/* Configurable Forgery Dials when Cheating Mode is active */}
                  {workerMode === "cheating" && (
                    <div className="mt-3 grid grid-cols-3 gap-2.5 border-t border-[var(--border)] pt-3">
                      <div>
                        <label
                          htmlFor="opml-tamper-layer"
                          className="font-mono-data mb-1 block text-[10px] font-semibold text-[var(--ink-muted)]"
                        >
                          FORGED LAYER (0–{numLayers - 1})
                        </label>
                        <input
                          id="opml-tamper-layer"
                          type="number"
                          min={0}
                          max={numLayers - 1}
                          value={tamperLayer}
                          onChange={(e) =>
                            setTamperLayer(
                              Math.max(
                                0,
                                Math.min(
                                  numLayers - 1,
                                  Number.parseInt(e.target.value, 10) || 0,
                                ),
                              ),
                            )
                          }
                          className="font-mono-data w-full rounded-md border border-[var(--border-strong)] bg-white px-2.5 py-1.5 text-[12px] font-semibold text-[var(--ink)]"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="opml-tamper-row"
                          className="font-mono-data mb-1 block text-[10px] font-semibold text-[var(--ink-muted)]"
                        >
                          FORGED ROW (0–{dModel - 1})
                        </label>
                        <input
                          id="opml-tamper-row"
                          type="number"
                          min={0}
                          max={dModel - 1}
                          value={tamperRow}
                          onChange={(e) =>
                            setTamperRow(
                              Math.max(
                                0,
                                Math.min(
                                  dModel - 1,
                                  Number.parseInt(e.target.value, 10) || 0,
                                ),
                              ),
                            )
                          }
                          className="font-mono-data w-full rounded-md border border-[var(--border-strong)] bg-white px-2.5 py-1.5 text-[12px] font-semibold text-[var(--ink)]"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="opml-tamper-delta"
                          className="font-mono-data mb-1 block text-[10px] font-semibold text-[var(--ink-muted)]"
                        >
                          Q10 DELTA (≠ 0)
                        </label>
                        <input
                          id="opml-tamper-delta"
                          type="number"
                          value={tamperDelta}
                          onChange={(e) =>
                            setTamperDelta(Number.parseInt(e.target.value, 10) || 0)
                          }
                          className="font-mono-data w-full rounded-md border border-[var(--border-strong)] bg-white px-2.5 py-1.5 text-[12px] font-semibold text-[var(--phish-ink)]"
                        />
                      </div>
                    </div>
                  )}
                </div>

                {/* Primary Action Row */}
                <div className="mt-4 flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={handleRunAndCommit}
                    disabled={busyAction !== null}
                    className="inline-flex cursor-pointer items-center gap-2 rounded-md bg-[var(--accent)] px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    {busyAction === "infer" || busyAction === "commit" ? (
                      <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
                    ) : (
                      <Play className="h-4 w-4" strokeWidth={2} />
                    )}
                    <span>Run DeepSeek-R1-32B &amp; Commit Poseidon2 Trace On-Chain</span>
                  </button>

                  {inferResult && jobId === null && busyAction === null && (
                    <button
                      type="button"
                      onClick={handleRetryCommitOnly}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-white px-3.5 py-2.5 text-[12px] font-semibold text-[var(--ink)] hover:bg-[var(--surface-subtle)]"
                    >
                      <Zap className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={2} />
                      Retry On-Chain Commit
                    </button>
                  )}

                  {inferResult && busyAction === null && (
                    <button
                      type="button"
                      onClick={resetRunState}
                      className="ml-auto inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-2 text-[12px] font-semibold text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink)]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
                      Clear Run
                    </button>
                  )}

                  {!wallet.funded && wallet.mode === "session" && !inferResult && (
                    <span className="text-[11px] text-[var(--ink-muted)]">
                      Auto-funds Testnet Session Wallet via Friendbot before bonding 10 USDC.
                    </span>
                  )}
                </div>

                {statusMessage && (
                  <div className="mt-3 flex items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-2 text-[12px] text-[var(--ink-secondary)]">
                    <Loader2
                      className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]"
                      strokeWidth={2}
                    />
                    <span>{statusMessage}</span>
                  </div>
                )}

                {errorMessage && (
                  <div className="mt-3 rounded-md border border-[var(--phish-border)] bg-[var(--phish-bg)] px-3.5 py-2.5 text-[12px] text-[var(--phish-ink)]">
                    {errorMessage}
                  </div>
                )}
              </div>

              {/* Right 5 Columns: Real 32B <think> + Answer & Cryptographic Trace Readout */}
              <div className="flex flex-col justify-between bg-[#F6F4EE] p-5 lg:col-span-5">
                {inferResult ? (
                  <div className="space-y-4">
                    <ThinkStreamCard
                      title="DeepSeek-R1-32B Output"
                      thinking={inferResult.thinking}
                      answer={inferResult.answer || inferResult.response}
                      tokensGenerated={inferResult.tokens_generated}
                      elapsedMs={inferResult.elapsed_ms}
                      traceMs={inferResult.trace_ms}
                      statusPill={
                        inferResult.tamper_mode
                          ? {
                              label: `FORGED L${inferResult.tamper_layer} · R${inferResult.tamper_row}`,
                              tone: "danger",
                            }
                          : { label: "HONEST P2 TRACE", tone: "safe" }
                      }
                    />

                    {/* On-Chain Commitment Telemetry */}
                    <div className="rounded-lg border border-[var(--border)] bg-white p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono-data text-[11px] font-bold text-[var(--ink)]">
                            {jobId !== null
                              ? `ON-CHAIN JOB #${jobId.toString()}`
                              : "AWAITING ON-CHAIN COMMIT"}
                          </span>
                          {jobStatus && (
                            <span
                              className={`font-mono-data rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                jobStatus === "Slashed"
                                  ? "bg-[var(--phish-bg)] text-[var(--phish-ink)]"
                                  : jobStatus === "Finalized"
                                    ? "bg-[var(--safe-bg)] text-[var(--safe-ink)]"
                                    : jobStatus === "Disputed"
                                      ? "bg-[var(--spam-bg)] text-[var(--spam-ink)]"
                                      : "bg-[var(--accent-tint)] text-[var(--accent)]"
                              }`}
                            >
                              {jobStatus.toUpperCase()}
                            </span>
                          )}
                        </div>

                        {submitMeta?.txHash && (
                          <a
                            href={stellarExpertTxUrl(submitMeta.txHash)}
                            target="_blank"
                            rel="noreferrer"
                            className="font-mono-data inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--accent)] hover:underline"
                          >
                            Commit Tx ({truncateId(submitMeta.txHash, 4, 4)})
                            <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                          </a>
                        )}
                      </div>

                      <dl className="font-mono-data mt-2.5 space-y-1.5 border-t border-[var(--border)] pt-2.5 text-[11px]">
                        <div className="flex justify-between gap-2">
                          <dt className="text-[var(--ink-muted)]">Hash / Quant</dt>
                          <dd className="font-semibold text-[var(--ink)]">
                            Poseidon2 BN254 · {quantSchemeLabel(activeQuantScheme)}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-[var(--ink-muted)]">Bonded Stake</dt>
                          <dd className="font-semibold text-[var(--ink)]">
                            {formatUsdcMeter(stakeStroops)} USDC
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-[var(--ink-muted)]">prompt_hash</dt>
                          <dd className="text-[var(--ink-secondary)]">
                            {truncateId(inferResult.prompt_hash, 8, 8)}
                          </dd>
                        </div>
                        {inferResult.reasoning_hash && (
                          <div className="flex justify-between gap-2">
                            <dt className="text-[var(--ink-muted)]">reasoning_hash (P2)</dt>
                            <dd className="text-[var(--ink-secondary)]">
                              {truncateId(inferResult.reasoning_hash, 8, 8)}
                            </dd>
                          </div>
                        )}
                        <div className="flex justify-between gap-2">
                          <dt className="text-[var(--ink-muted)]">worker_trace_root</dt>
                          <dd
                            className={`font-semibold ${
                              inferResult.tamper_mode
                                ? "text-[var(--phish-ink)]"
                                : "text-[var(--safe-ink)]"
                            }`}
                          >
                            {truncateId(inferResult.worker_trace_root, 8, 8)}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-[var(--ink-muted)]">honest_trace_root</dt>
                          <dd className="text-[var(--safe-ink)]">
                            {truncateId(inferResult.honest_trace_root, 8, 8)}
                          </dd>
                        </div>
                      </dl>
                    </div>
                  </div>
                ) : (
                  /* Standby Readout */
                  <div className="flex h-full flex-col justify-between gap-4">
                    <div>
                      <div className="text-[13px] font-semibold text-[var(--ink)]">
                        Verifiable 32B Frontier Reasoning Ready
                      </div>
                      <p className="mt-1 text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                        Select any frontier prompt and choose{" "}
                        <span className="font-semibold text-[var(--ink)]">HONEST WORKER</span> or{" "}
                        <span className="font-semibold text-[var(--phish-ink)]">
                          SIMULATE CHEATING WORKER
                        </span>
                        . Live{" "}
                        <span className="font-mono-data text-[11px] text-[var(--ink)]">
                          DeepSeek-R1-Distill-Qwen-32B
                        </span>{" "}
                        on Google Colab NVIDIA L4 streams its{" "}
                        <span className="font-mono-data text-[11px]">&lt;think&gt;</span> reasoning
                        and commits a 64-layer Stellar Protocol 25{" "}
                        <span className="font-mono-data text-[11px] text-[var(--ink)]">
                          Poseidon2 (BN254)
                        </span>{" "}
                        Merkle root on-chain with a 10 USDC stake bond.
                      </p>
                    </div>

                    <div className="rounded-md border border-[var(--border)] bg-white p-3.5">
                      <div className="text-[11px] font-semibold text-[var(--ink-secondary)]">
                        V4 Frontier Protocol 25 OpML Specification
                      </div>
                      <dl className="font-mono-data mt-2 space-y-1.5 text-[11px]">
                        <div className="flex justify-between gap-2">
                          <dt className="text-[var(--ink-muted)]">Model Anchored</dt>
                          <dd className="truncate font-semibold text-[var(--ink)]">
                            {modelId.split("/").pop()}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-[var(--ink-muted)]">Weight Leaves</dt>
                          <dd className="text-[var(--ink)]">
                            {totalWeightRows.toLocaleString("en-US")} {quantSchemeLabel(quantScheme)}{" "}
                            rows (depth-{weightTreeDepth})
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-[var(--ink-muted)]">Bisection Rounds</dt>
                          <dd className="text-[var(--ink)]">
                            {Math.ceil(Math.log2(numLayers))} rounds (
                            {numLayers === 64 ? "64 → 32 → 16 → 8 → 4 → 2 → 1" : `O(log₂ ${numLayers})`})
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-[var(--ink-muted)]">Protocol 25 Judge</dt>
                          <dd className="font-semibold text-[var(--safe-ink)]">
                            36.94M CPU (36.9% cap) · 27.8 KiB
                          </dd>
                        </div>
                      </dl>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* 3. DYNAMIC N-LAYER POSEIDON2 BISECTION RADAR (8×8 FOR 64 LAYERS) */}
          <BisectionRadar
            numLayers={activeLayers}
            dModel={activeDModel}
            tamperMode={inferResult?.tamper_mode === true}
            tamperLayer={inferResult?.tamper_layer ?? -1}
            dispute={dispute}
            verdict={verdict?.result ?? null}
            bracketHistory={bracketHistory}
            roundLogs={roundLogs}
            controls={
              !inferResult || jobId === null ? (
                <div className="flex items-center gap-2 text-[12px] text-[var(--ink-muted)]">
                  <Cpu className="h-4 w-4 shrink-0" strokeWidth={1.75} />
                  <span>
                    Step 1: Run <strong className="text-[var(--ink)]">DeepSeek-R1-32B</strong> above
                    to commit a {numLayers}-layer Protocol 25 Poseidon2 trace root on Stellar
                    Testnet. {Math.ceil(Math.log2(numLayers))}-round bisection &amp; slashing
                    controls activate once bonded.
                  </span>
                </div>
              ) : verdict || finalizedJob ? (
                <div className="flex w-full flex-wrap items-center justify-between gap-3">
                  <span className="font-mono-data text-[12px] font-semibold text-[var(--ink-secondary)]">
                    Job #{jobId.toString()} settled on Stellar Testnet ({roundLogs.length}{" "}
                    {roundLogs.length === 1 ? "tx" : "txs"} ·{" "}
                    {cumulativeDisputeFeeStroops.toLocaleString("en-US")} stroops total)
                  </span>
                  <button
                    type="button"
                    onClick={resetRunState}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-white px-3.5 py-2 text-[12px] font-semibold text-[var(--ink)] hover:bg-[var(--surface-subtle)]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
                    Start New Verification Run
                  </button>
                </div>
              ) : inferResult.tamper_mode ? (
                <div className="flex w-full flex-wrap items-center gap-2.5">
                  {busyAction === "bisect" ? (
                    <button
                      type="button"
                      onClick={handleStopBisect}
                      className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-[var(--phish-border)] bg-[var(--phish-bg)] px-4 py-2.5 text-[13px] font-semibold text-[var(--phish-ink)] hover:bg-[#FAD7DC]"
                    >
                      <Square className="h-3.5 w-3.5 fill-current" strokeWidth={2} />
                      <span>Pause After Current Ledger</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleRunBisectionAndJudge}
                      disabled={busyAction !== null}
                      className="inline-flex cursor-pointer items-center gap-2 rounded-md bg-[var(--phish-fill)] px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:bg-[#AE1E2E] disabled:opacity-55"
                    >
                      <Gavel className="h-4 w-4" strokeWidth={2} />
                      <span>
                        {isDisputeInProgress
                          ? `Resume Bisection ([L${dispute.lo}..L${dispute.hi}]) & Slash`
                          : `Run ${totalRounds}-Round Poseidon2 Bisection & On-Chain Slash`}
                      </span>
                    </button>
                  )}

                  <span className="text-[12px] text-[var(--ink-secondary)]">
                    Executes{" "}
                    <span className="font-mono-data text-[11px] text-[var(--ink)]">
                      open_dispute → {totalRounds}× (mid + half) → resolve_single_row_fraud
                    </span>{" "}
                    using native Protocol 25 BN254 Poseidon2 on Stellar Testnet.
                  </span>
                </div>
              ) : (
                <div className="flex w-full flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={handleFinalizeHonest}
                    disabled={busyAction !== null || isDisputeInProgress}
                    className="inline-flex cursor-pointer items-center gap-2 rounded-md bg-[var(--safe-fill)] px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:bg-[#0E6D48] disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    {busyAction === "finalize" ? (
                      <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
                    ) : (
                      <CheckCircle2 className="h-4 w-4" strokeWidth={2} />
                    )}
                    <span>Finalize Honest Bond On-Chain</span>
                  </button>

                  {busyAction === "bisect" ? (
                    <button
                      type="button"
                      onClick={handleStopBisect}
                      className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-[var(--phish-border)] bg-[var(--phish-bg)] px-4 py-2.5 text-[13px] font-semibold text-[var(--phish-ink)]"
                    >
                      <Square className="h-3.5 w-3.5 fill-current" strokeWidth={2} />
                      <span>Pause False Challenge</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleRunBisectionAndJudge}
                      disabled={busyAction !== null}
                      className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-[var(--border-strong)] bg-white px-4 py-2.5 text-[13px] font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--surface-subtle)] disabled:opacity-55"
                    >
                      <ShieldCheck
                        className="h-4 w-4 text-[var(--safe-ink)]"
                        strokeWidth={2}
                      />
                      <span>
                        {isDisputeInProgress
                          ? `Resume False Challenge ([L${dispute.lo}..L${dispute.hi}])`
                          : "Test False Challenge (Prove Honest On-Chain)"}
                      </span>
                    </button>
                  )}

                  <span className="text-[11.5px] text-[var(--ink-muted)]">
                    False Challenge executes full Poseidon2 WASM single-row math proving{" "}
                    <span className="font-mono-data text-[var(--safe-ink)]">
                      computed == claimed
                    </span>{" "}
                    (0 USDC slashed).
                  </span>
                </div>
              )
            }
          />

          {/* 4. ON-CHAIN PROTOCOL 25 POSEIDON2 FRAUD VERDICT PLATE */}
          {verdict && (
            <section
              aria-label="On-Chain Fraud Verdict Plate"
              className={`overflow-hidden rounded-[10px] border-2 ${
                verdict.result.fraudProven
                  ? "border-[var(--phish-fill)] bg-[#1A1213] text-[#FAF9F5]"
                  : "border-[var(--safe-fill)] bg-[#0F1E18] text-[#FAF9F5]"
              }`}
            >
              <div
                className={`flex flex-wrap items-center justify-between gap-3 border-b px-5 py-4 ${
                  verdict.result.fraudProven
                    ? "border-[#4A1E24] bg-[#291316]"
                    : "border-[#1D4736] bg-[#132B21]"
                }`}
              >
                <div className="flex items-center gap-3">
                  {verdict.result.fraudProven ? (
                    <AlertTriangle
                      className="h-7 w-7 shrink-0 text-[#F87171]"
                      strokeWidth={2}
                    />
                  ) : (
                    <ShieldCheck
                      className="h-7 w-7 shrink-0 text-[#6EE7B7]"
                      strokeWidth={2}
                    />
                  )}
                  <div>
                    <div className="font-mono-data text-[11px] font-semibold tracking-[0.06em] uppercase opacity-80">
                      STELLAR PROTOCOL 25 POSEIDON2 WASM CONSENSUS VERDICT · JOB #
                      {verdict.result.jobId.toString()}
                    </div>
                    <h3 className="mt-0.5 text-[22px] leading-tight font-bold tracking-[-0.02em]">
                      {verdict.result.fraudProven
                        ? `FRAUD PROVEN — WORKER SLASHED (-${verdict.result.slashedStakeUsdc} USDC)`
                        : "HONEST WORKER VERIFIED — FALSE CHALLENGE REJECTED (0.0 USDC SLASHED)"}
                    </h3>
                  </div>
                </div>

                {verdict.meta.txHash && (
                  <a
                    href={stellarExpertTxUrl(verdict.meta.txHash)}
                    target="_blank"
                    rel="noreferrer"
                    className="font-mono-data inline-flex items-center gap-1.5 rounded-md border border-white/20 bg-white/10 px-3.5 py-2 text-[12px] font-semibold text-white hover:bg-white/20"
                  >
                    <span>Stellar Expert Proof</span>
                    <ExternalLink className="h-3.5 w-3.5" strokeWidth={2} />
                  </a>
                )}
              </div>

              <div className="p-5">
                {/* Pinpointed Coordinate + Protocol 25 Poseidon2 Merkle Proofs Summary */}
                <div className="font-mono-data flex flex-wrap items-center gap-2 text-[11.5px] text-[#DFDCD2]">
                  <span className="rounded bg-white/10 px-2.5 py-1 font-bold text-white">
                    Layer L{verdict.result.layerIdx} · Row #{verdict.result.rowIdx}
                  </span>
                  <span className="rounded border border-[#4D3428] bg-[#261B16] px-2 py-0.5 font-semibold text-[#FDBA9A]">
                    36.9M CPU · Protocol 25 Poseidon2 BN254
                  </span>
                  <span>
                    Verified{" "}
                    <strong className="text-white">
                      weight_proof (depth {proofWeightDepth}) + trace_proof (depth{" "}
                      {proofTraceDepth}) + row_proof (depth {proofRowDepth})
                    </strong>{" "}
                    + {activeDModel.toLocaleString("en-US")}-weight{" "}
                    {quantSchemeLabel(activeQuantScheme)} dot product natively in Soroban WASM
                  </span>
                </div>

                {/* Side-by-side Claimed vs Soroban WASM Computed Comparison */}
                <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
                  <div
                    className={`rounded-lg border p-4 ${
                      verdict.result.fraudProven
                        ? "border-[#5E242B] bg-[#241316]"
                        : "border-[#224E3C] bg-[#142920]"
                    }`}
                  >
                    <div className="font-mono-data text-[10.5px] font-semibold tracking-[0.04em] text-[#B4B0A4] uppercase">
                      {verdict.result.fraudProven
                        ? "Claimed y_q10 (Forged by Cheater)"
                        : "Claimed y_q10 (Worker Trace)"}
                    </div>
                    <div
                      className={`font-mono-data mt-1.5 text-[28px] leading-none font-bold ${
                        verdict.result.fraudProven ? "text-[#F87171]" : "text-[#6EE7B7]"
                      }`}
                    >
                      {formatSignedQ10(verdict.result.claimedYQ10)}
                    </div>
                    <div className="font-mono-data mt-1.5 text-[11px] text-[#A8A498]">
                      Verified via depth-{proofRowDepth} Poseidon2 output_row_proof
                    </div>
                  </div>

                  <div className="rounded-lg border border-[#224E3C] bg-[#142920] p-4">
                    <div className="font-mono-data text-[10.5px] font-semibold tracking-[0.04em] text-[#A6D8C2] uppercase">
                      Soroban WASM Computed y_q10
                    </div>
                    <div className="font-mono-data mt-1.5 text-[28px] leading-none font-bold text-[#6EE7B7]">
                      {formatSignedQ10(verdict.result.computedYQ10)}
                    </div>
                    <div className="font-mono-data mt-1.5 text-[11px] text-[#9CC7B4]">
                      {verifierFnName(activeQuantScheme)} (0 floats)
                    </div>
                  </div>

                  <div className="rounded-lg border border-white/15 bg-white/5 p-4">
                    <div className="font-mono-data text-[10.5px] font-semibold tracking-[0.04em] text-[#B4B0A4] uppercase">
                      Divergence &amp; Settlement
                    </div>
                    <div
                      className={`font-mono-data mt-1.5 text-[28px] leading-none font-bold ${
                        verdict.result.fraudProven ? "text-[#FBBF24]" : "text-[#6EE7B7]"
                      }`}
                    >
                      {formatSignedQ10(
                        verdict.result.claimedYQ10 - verdict.result.computedYQ10,
                      )}{" "}
                      <span className="text-[14px]">Q10</span>
                    </div>
                    <div className="font-mono-data mt-1.5 text-[11px] text-[#C7C3B8]">
                      {verdict.result.fraudProven
                        ? `Credited +${verdict.result.slashedStakeUsdc} USDC to Challenger`
                        : "Bit-identical · Bond preserved"}
                    </div>
                  </div>
                </div>

                {/* Bottom Fee, Ledger & Updated Challenger Rewards Strip */}
                <div className="font-mono-data mt-4 grid grid-cols-1 gap-3 border-t border-white/15 pt-4 text-[11.5px] sm:grid-cols-3">
                  <div>
                    <div className="text-[10px] text-[#9A968A]">FINAL JUDGE TX FEE</div>
                    <div className="mt-0.5 font-semibold text-white">
                      {verdict.meta.feeStroops
                        ? `${Number(verdict.meta.feeStroops).toLocaleString("en-US")} stroops (~${verdict.meta.feeXlm} XLM)`
                        : "—"}
                    </div>
                  </div>

                  <div>
                    <div className="text-[10px] text-[#9A968A]">STELLAR LEDGER / LATENCY</div>
                    <div className="mt-0.5 font-semibold text-white">
                      {verdict.meta.ledger
                        ? `#${verdict.meta.ledger.toLocaleString("en-US")}`
                        : "—"}{" "}
                      · {verdict.meta.elapsedMs} ms
                    </div>
                  </div>

                  <div>
                    <div className="text-[10px] text-[#9A968A]">
                      UPDATED ON-CHAIN CHALLENGER REWARDS
                    </div>
                    <div className="mt-0.5 font-bold text-[#6EE7B7]">
                      {challengerRewards ? `${challengerRewards.xlm} USDC` : "—"}
                    </div>
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* HONEST FINALIZATION SETTLEMENT PLATE */}
          {finalizedJob && !verdict && (
            <section
              aria-label="Honest Job Finalized Plate"
              className="overflow-hidden rounded-[10px] border border-[var(--safe-border)] bg-[var(--safe-bg)] p-5 text-[var(--safe-ink)]"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <CheckCircle2 className="h-6 w-6 shrink-0" strokeWidth={2} />
                  <div>
                    <div className="font-mono-data text-[11px] font-semibold uppercase">
                      OPTIMISTIC SETTLEMENT COMPLETE
                    </div>
                    <div className="text-[18px] font-bold tracking-[-0.02em]">
                      Job #{finalizedJob.job.id.toString()} Finalized Honest —{" "}
                      {finalizedJob.job.stakeUsdc} USDC Worker Bond Released
                    </div>
                  </div>
                </div>

                <div className="font-mono-data flex items-center gap-3 text-[11.5px]">
                  {finalizedJob.meta.feeStroops && (
                    <span>
                      {Number(finalizedJob.meta.feeStroops).toLocaleString("en-US")} stroops (
                      {finalizedJob.meta.feeXlm} XLM)
                    </span>
                  )}
                  {finalizedJob.meta.txHash && (
                    <a
                      href={stellarExpertTxUrl(finalizedJob.meta.txHash)}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 rounded border border-[var(--safe-border)] bg-white px-2.5 py-1 font-semibold text-[var(--safe-ink)] hover:underline"
                    >
                      Stellar Expert
                      <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                    </a>
                  )}
                </div>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
