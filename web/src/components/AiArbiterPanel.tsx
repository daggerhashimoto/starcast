import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Gavel,
  Loader2,
  Lock,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Square,
  Zap,
} from "lucide-react";
import { ARBITER_ESCROW_PRESETS } from "../config/benchmarks";
import {
  TESTNET_DEPLOYER_ADDRESS,
  formatUsdcMeter,
  stellarExpertTxUrl,
  stellarLabContractUrl,
  truncateId,
} from "../config/contracts";
import { invokeOpmlWorkerArbitrate } from "../lib/opmlWorker";
import {
  invokeArbiterCreateEscrow,
  invokeArbiterSettleEscrow,
  invokeArbiterSubmitVerdict,
  invokeOpmlChallengerSelectHalf,
  invokeOpmlFinalizeHonest,
  invokeOpmlOpenDispute,
  invokeOpmlResolveSingleRowFraud,
  invokeOpmlWorkerCommitMid,
  sha256Hex,
} from "../lib/stellar";
import type {
  BisectRoundLog,
  ContractConfig,
  EscrowRecord,
  ExecutionMeta,
  OpmlArbitrateResponse,
  OpmlDisputeState,
  OpmlFraudVerdict,
  OpmlJobStatus,
  TxLogEntry,
  WalletSigner,
  WalletState,
} from "../types/soroban";
import { BisectionRadar } from "./BisectionRadar";
import { ThinkStreamCard } from "./ThinkStreamCard";

interface AiArbiterPanelProps {
  config: ContractConfig;
  wallet: WalletState;
  numLayers: number;
  dModel: number;
  effectiveStakeStroops: bigint;
  getSignerOrAutoFund: (onStatus?: (msg: string) => void) => Promise<WalletSigner>;
  onBalanceRefresh: () => void;
  onRewardsRefresh: (address: string | null) => Promise<void>;
  onLogTx: (entry: TxLogEntry) => void;
}

function formatSignedQ10(v: number): string {
  return v >= 0 ? `+${v.toLocaleString("en-US")}` : v.toLocaleString("en-US");
}

export function AiArbiterPanel({
  config,
  wallet,
  numLayers,
  dModel,
  effectiveStakeStroops,
  getSignerOrAutoFund,
  onBalanceRefresh,
  onRewardsRefresh,
  onLogTx,
}: AiArbiterPanelProps) {
  const defaultPreset = ARBITER_ESCROW_PRESETS[0];

  // Step 1 form state
  const [selectedPresetId, setSelectedPresetId] = useState<string>(defaultPreset.id);
  const [rubric, setRubric] = useState<string>(defaultPreset.rubric);
  const [submission, setSubmission] = useState<string>(defaultPreset.submission);
  const [amountUsdc, setAmountUsdc] = useState<number>(defaultPreset.amountUsdc);
  const [beneficiary, setBeneficiary] = useState<string>(TESTNET_DEPLOYER_ADDRESS);
  const [rubricHashHex, setRubricHashHex] = useState<string>("");

  // Step 1 on-chain state
  const [escrowId, setEscrowId] = useState<bigint | null>(null);
  const [createMeta, setCreateMeta] = useState<ExecutionMeta | null>(null);
  const [lockedAmountStroops, setLockedAmountStroops] = useState<bigint | null>(null);

  // Step 2 arbiter mode & tamper dials
  const [arbiterMode, setArbiterMode] = useState<"honest" | "bribed">("bribed");
  const [tamperLayer, setTamperLayer] = useState<number>(
    Math.min(42, Math.max(0, numLayers - 1)),
  );
  const [tamperRow, setTamperRow] = useState<number>(
    Math.min(1024, Math.max(0, dModel - 1)),
  );
  const [tamperDelta, setTamperDelta] = useState<number>(500);

  // Step 2 audit & on-chain verdict binding state
  const [arbResult, setArbResult] = useState<OpmlArbitrateResponse | null>(null);
  const [submittedApprove, setSubmittedApprove] = useState<boolean | null>(null);
  const [boundJobId, setBoundJobId] = useState<bigint | null>(null);
  const [jobStatus, setJobStatus] = useState<OpmlJobStatus | null>(null);
  const [bindMeta, setBindMeta] = useState<ExecutionMeta | null>(null);

  // Step 3 bisection / fraud / settlement state
  const [dispute, setDispute] = useState<OpmlDisputeState | null>(null);
  const [bracketHistory, setBracketHistory] = useState<Array<{ lo: number; hi: number }>>(
    [],
  );
  const [roundLogs, setRoundLogs] = useState<BisectRoundLog[]>([]);
  const [fraudVerdict, setFraudVerdict] = useState<{
    result: OpmlFraudVerdict;
    meta: ExecutionMeta;
  } | null>(null);
  const [settledEscrow, setSettledEscrow] = useState<{
    record: EscrowRecord;
    meta: ExecutionMeta;
  } | null>(null);

  // UI state
  const [busyAction, setBusyAction] = useState<
    "create" | "audit" | "bind" | "bisect" | "finalize" | "settle" | null
  >(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const stopBisectRef = useRef(false);

  // Keep tamper bounds synced when model dimensions change
  useEffect(() => {
    setTamperLayer((prev) => Math.max(0, Math.min(numLayers - 1, prev)));
    setTamperRow((prev) => Math.max(0, Math.min(dModel - 1, prev)));
  }, [numLayers, dModel]);

  // Live SHA-256 of rubric matching worker's hashlib.sha256(rubric)
  useEffect(() => {
    let active = true;
    const text = rubric.trim();
    if (!text) {
      setRubricHashHex("");
      return;
    }
    sha256Hex(text)
      .then((hex) => {
        if (active) setRubricHashHex(hex);
      })
      .catch(() => {
        if (active) setRubricHashHex("");
      });
    return () => {
      active = false;
    };
  }, [rubric]);

  const activeLayers = arbResult?.num_layers ?? numLayers;
  const activeDModel = arbResult?.d_model ?? dModel;
  const totalRounds = Math.max(1, Math.ceil(Math.log2(activeLayers)));

  const currentStep = useMemo<1 | 2 | 3 | 4>(() => {
    if (settledEscrow) return 4;
    if (boundJobId !== null) return 3;
    if (escrowId !== null) return 2;
    return 1;
  }, [escrowId, boundJobId, settledEscrow]);

  const handleSelectPreset = (presetId: string) => {
    const preset = ARBITER_ESCROW_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setSelectedPresetId(preset.id);
    setRubric(preset.rubric);
    setSubmission(preset.submission);
    setAmountUsdc(preset.amountUsdc);
    setArbiterMode(preset.expectedVerdict === "REJECT" ? "bribed" : "honest");
  };

  const resetEscrowFlow = () => {
    stopBisectRef.current = true;
    setEscrowId(null);
    setCreateMeta(null);
    setLockedAmountStroops(null);
    setArbResult(null);
    setSubmittedApprove(null);
    setBoundJobId(null);
    setJobStatus(null);
    setBindMeta(null);
    setDispute(null);
    setBracketHistory([]);
    setRoundLogs([]);
    setFraudVerdict(null);
    setSettledEscrow(null);
    setErrorMessage(null);
    setStatusMessage(null);
  };

  // STEP 1: Create & lock escrow on Stellar Testnet
  const handleCreateEscrow = async () => {
    const cleanRubric = rubric.trim();
    const cleanBeneficiary = beneficiary.trim();
    if (!cleanRubric) {
      setErrorMessage("Enter an arbitration rubric before locking the escrow.");
      return;
    }
    if (!cleanBeneficiary.startsWith("G") && !cleanBeneficiary.startsWith("C")) {
      setErrorMessage("Enter a valid Stellar Testnet beneficiary address (G... or C...).");
      return;
    }
    const stroops = BigInt(Math.round((Number(amountUsdc) || 50) * 10_000_000));
    if (stroops <= 0n) {
      setErrorMessage("Escrow amount must be greater than 0 USDC.");
      return;
    }

    setErrorMessage(null);
    setBusyAction("create");
    try {
      const signer = await getSignerOrAutoFund((msg) => setStatusMessage(msg));
      const hash = rubricHashHex || (await sha256Hex(cleanRubric));
      setRubricHashHex(hash);

      setStatusMessage(
        `Locking ${formatUsdcMeter(stroops)} USDC escrow on ai-arbiter (Model Slot #${config.opmlModelSlot})...`,
      );

      const { escrowId: newEscrowId, meta } = await invokeArbiterCreateEscrow({
        config,
        creator: signer.address,
        beneficiary: cleanBeneficiary,
        modelSlot: config.opmlModelSlot,
        amountStroops: stroops,
        rubricHashHex: hash,
        signer,
      });

      setEscrowId(newEscrowId);
      setCreateMeta(meta);
      setLockedAmountStroops(stroops);
      setArbResult(null);
      setSubmittedApprove(null);
      setBoundJobId(null);
      setJobStatus(null);
      setBindMeta(null);
      setDispute(null);
      setBracketHistory([]);
      setRoundLogs([]);
      setFraudVerdict(null);
      setSettledEscrow(null);

      onLogTx({
        id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        timestampIso: meta.timestampIso,
        contract: "ai-arbiter",
        contractId: config.aiArbiterId,
        method: "create_escrow",
        summary: `Escrow #${newEscrowId.toString()} · Locked ${formatUsdcMeter(stroops)} USDC (Slot #${config.opmlModelSlot})`,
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

  // Helper to bind an arbitrate response on-chain via ai-arbiter::submit_ai_verdict
  const bindVerdictOnChain = async (
    result: OpmlArbitrateResponse,
    approveDecision: boolean,
    signerOverride?: WalletSigner,
  ) => {
    if (escrowId === null) return;
    const signer =
      signerOverride ??
      (await getSignerOrAutoFund((msg) => setStatusMessage(msg)));

    const reasoningHash = result.reasoning_hash || result.response_hash;
    setStatusMessage(
      `Binding DeepSeek-R1-32B verdict (${approveDecision ? "APPROVE" : "REJECT"}) + Poseidon2 trace + ${formatUsdcMeter(effectiveStakeStroops)} USDC bond to Escrow #${escrowId.toString()}...`,
    );

    const { jobId: newJobId, meta } = await invokeArbiterSubmitVerdict({
      config,
      worker: signer.address,
      escrowId,
      approvePayout: approveDecision,
      reasoningHashHex: reasoningHash,
      promptHashHex: result.prompt_hash,
      responseHashHex: result.response_hash,
      traceRootHex: result.worker_trace_root,
      workerStakeStroops: effectiveStakeStroops,
      signer,
    });

    setBoundJobId(newJobId);
    setSubmittedApprove(approveDecision);
    setJobStatus("Pending");
    setBindMeta(meta);
    setDispute(null);
    setBracketHistory([]);
    setRoundLogs([]);
    setFraudVerdict(null);
    setSettledEscrow(null);

    onLogTx({
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      timestampIso: meta.timestampIso,
      contract: "ai-arbiter",
      contractId: config.aiArbiterId,
      method: "submit_ai_verdict",
      summary: `Escrow #${escrowId.toString()} → Job #${newJobId.toString()} · ${
        approveDecision ? "APPROVE" : "REJECT"
      } (${result.tamper_mode ? `BRIBED L${result.tamper_layer} R${result.tamper_row}` : "HONEST 32B"})`,
      status: "SUCCESS",
      txHash: meta.txHash,
      ledger: meta.ledger,
      feeStroops: meta.feeStroops,
      feeXlm: meta.feeXlm,
    });
    onBalanceRefresh();
  };

  // STEP 2: Run DeepSeek-R1-32B arbitration on Colab GPU & bind verdict on Stellar Testnet
  const handleAuditAndBind = async () => {
    if (escrowId === null) return;
    const cleanRubric = rubric.trim();
    const cleanSubmission = submission.trim();
    if (!cleanRubric || !cleanSubmission) {
      setErrorMessage("Both Rubric and Submission are required for 32B arbitration.");
      return;
    }

    const safeLayer = Math.max(0, Math.min(numLayers - 1, Math.trunc(tamperLayer) || 0));
    const safeRow = Math.max(0, Math.min(dModel - 1, Math.trunc(tamperRow) || 0));
    const safeDelta =
      arbiterMode === "bribed"
        ? Math.trunc(tamperDelta) === 0
          ? 500
          : Math.trunc(tamperDelta)
        : 500;

    setTamperLayer(safeLayer);
    setTamperRow(safeRow);
    setTamperDelta(safeDelta);

    setErrorMessage(null);
    setBusyAction("audit");

    try {
      setStatusMessage(
        arbiterMode === "bribed"
          ? `Running DeepSeek-R1-32B security audit on NVIDIA L4 & injecting bribed trace forgery at L${safeLayer} R${safeRow} (${formatSignedQ10(safeDelta)})...`
          : "Running DeepSeek-R1-32B <think> security audit & 64-layer Protocol 25 Poseidon2 trace on NVIDIA L4...",
      );

      const res = await invokeOpmlWorkerArbitrate(config.opmlWorkerUrl, {
        rubric: cleanRubric,
        submission: cleanSubmission,
        max_new_tokens: 320,
        tamper_mode: arbiterMode === "bribed",
        tamper_layer: safeLayer,
        tamper_row: safeRow,
        tamper_delta: safeDelta,
      });

      // Bribed arbiter attempts to force APPROVE payout on-chain; honest arbiter submits true 32B verdict!
      const approveDecision = arbiterMode === "bribed" ? true : res.approve_payout;
      setArbResult(res);
      setSubmittedApprove(approveDecision);
      setBusyAction("bind");

      await bindVerdictOnChain(res, approveDecision);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
      setStatusMessage(null);
    }
  };

  const handleRetryBindOnly = async () => {
    if (!arbResult || escrowId === null) return;
    setErrorMessage(null);
    setBusyAction("bind");
    try {
      const approveDecision =
        submittedApprove ?? (arbResult.tamper_mode ? true : arbResult.approve_payout);
      await bindVerdictOnChain(arbResult, approveDecision);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
      setStatusMessage(null);
    }
  };

  // STEP 3A (Honest): Finalize job on opml-judge & settle escrow on ai-arbiter
  const handleFinalizeAndSettleHonest = async () => {
    if (escrowId === null || boundJobId === null) return;
    setErrorMessage(null);
    setBusyAction("finalize");
    try {
      const signer = await getSignerOrAutoFund((msg) => setStatusMessage(msg));

      if (jobStatus === "Pending") {
        setStatusMessage(
          `[1/2] Finalizing honest 32B Job #${boundJobId.toString()} on opml-judge...`,
        );
        const fin = await invokeOpmlFinalizeHonest({
          config,
          jobId: boundJobId,
          signer,
        });
        setJobStatus(fin.job.status);
        setRoundLogs((prev) => [
          ...prev,
          {
            id: `${Date.now()}-fin`,
            stepType: "finalize_honest",
            round: 0,
            label: "finalize_honest",
            detail: `Job #${boundJobId.toString()} FINALIZED · ${fin.job.stakeUsdc} USDC worker bond released`,
            lo: 0,
            hi: activeLayers - 1,
            txHash: fin.meta.txHash,
            ledger: fin.meta.ledger,
            feeStroops: fin.meta.feeStroops,
            feeXlm: fin.meta.feeXlm,
            elapsedMs: fin.meta.elapsedMs,
          },
        ]);
        onLogTx({
          id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
          timestampIso: fin.meta.timestampIso,
          contract: "opml-judge",
          contractId: config.opmlJudgeId,
          method: "finalize_honest",
          summary: `Escrow #${escrowId.toString()} · Job #${boundJobId.toString()} FINALIZED honest`,
          status: "SUCCESS",
          txHash: fin.meta.txHash,
          ledger: fin.meta.ledger,
          feeStroops: fin.meta.feeStroops,
          feeXlm: fin.meta.feeXlm,
        });
      }

      setBusyAction("settle");
      setStatusMessage(
        `[2/2] Settling Escrow #${escrowId.toString()} atomically via ai-arbiter::settle_escrow...`,
      );
      const settled = await invokeArbiterSettleEscrow({
        config,
        escrowId,
        signer,
      });
      setSettledEscrow({ record: settled.escrow, meta: settled.meta });

      onLogTx({
        id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        timestampIso: settled.meta.timestampIso,
        contract: "ai-arbiter",
        contractId: config.aiArbiterId,
        method: "settle_escrow",
        summary: `Escrow #${escrowId.toString()} → ${settled.escrow.status} (${settled.escrow.amountUsdc} USDC)`,
        status: "SUCCESS",
        txHash: settled.meta.txHash,
        ledger: settled.meta.ledger,
        feeStroops: settled.meta.feeStroops,
        feeXlm: settled.meta.feeXlm,
      });
      onBalanceRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
      setStatusMessage(null);
    }
  };

  // STEP 3B (Bribed / Challenge): Run 6-round Poseidon2 bisection + slash on opml-judge
  const handleBisectAndSlashArbiter = async () => {
    if (!arbResult || boundJobId === null || escrowId === null) return;
    setErrorMessage(null);
    setBusyAction("bisect");
    stopBisectRef.current = false;

    const isBribedRun = arbResult.tamper_mode;
    const targetProofLayer = arbResult.fraud_proof.layer_idx;

    try {
      const signer = await getSignerOrAutoFund((msg) => setStatusMessage(msg));
      let curDispute = dispute;

      if (!curDispute) {
        setStatusMessage(
          `Opening on-chain Poseidon2 dispute against Job #${boundJobId.toString()} over [L00..L${String(activeLayers - 1).padStart(2, "0")}]...`,
        );
        const opened = await invokeOpmlOpenDispute({
          config,
          challenger: signer.address,
          jobId: boundJobId,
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
            detail: `Escrow #${escrowId.toString()} dispute opened over [L${String(curDispute!.lo).padStart(2, "0")}..L${String(curDispute!.hi).padStart(2, "0")}]`,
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
          summary: `Escrow #${escrowId.toString()} · Job #${boundJobId.toString()} [L${curDispute.lo}..L${curDispute.hi}]`,
          status: "SUCCESS",
          txHash: opened.meta.txHash,
          ledger: opened.meta.ledger,
          feeStroops: opened.meta.feeStroops,
          feeXlm: opened.meta.feeXlm,
        });
        if (stopBisectRef.current) return;
      }

      while (curDispute.lo < curDispute.hi) {
        if (stopBisectRef.current) return;

        const roundNum = curDispute.round + 1;
        const mid = curDispute.awaitingChallenger
          ? curDispute.pendingMidIdx
          : Math.floor((curDispute.lo + curDispute.hi) / 2);

        const workerMidHash = arbResult.worker_layer_hashes[mid];
        const honestMidHash = arbResult.honest_layer_hashes[mid];

        if (!curDispute.awaitingChallenger) {
          setStatusMessage(
            `Round ${roundNum}/${totalRounds} · [L${curDispute.lo}..L${curDispute.hi}] worker_commit_mid(L${mid})...`,
          );
          const midRes = await invokeOpmlWorkerCommitMid({
            config,
            jobId: boundJobId,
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
              detail: `Mid L${String(mid).padStart(2, "0")} hash ${workerMidHash.slice(0, 12)}...`,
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
            summary: `Job #${boundJobId.toString()} R${roundNum} · Mid L${mid}`,
            status: "SUCCESS",
            txHash: midRes.meta.txHash,
            ledger: midRes.meta.ledger,
            feeStroops: midRes.meta.feeStroops,
            feeXlm: midRes.meta.feeXlm,
          });
          if (stopBisectRef.current) return;
        }

        const agreesWithMid = isBribedRun
          ? workerMidHash.toLowerCase() === honestMidHash.toLowerCase()
          : mid < targetProofLayer;

        setStatusMessage(
          `Round ${roundNum}/${totalRounds} · challenger_select_half(L${mid}: ${agreesWithMid ? "AGREE → right" : "DISAGREE → left"})...`,
        );

        const selRes = await invokeOpmlChallengerSelectHalf({
          config,
          jobId: boundJobId,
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
            detail: `${agreesWithMid ? "AGREE" : "DISAGREE"} at L${String(mid).padStart(2, "0")} → [L${String(curDispute!.lo).padStart(2, "0")}..L${String(curDispute!.hi).padStart(2, "0")}]`,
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
          summary: `Job #${boundJobId.toString()} R${roundNum} · ${agreesWithMid ? "AGREE" : "DISAGREE"} L${mid} → [L${curDispute.lo}..L${curDispute.hi}]`,
          status: "SUCCESS",
          txHash: selRes.meta.txHash,
          ledger: selRes.meta.ledger,
          feeStroops: selRes.meta.feeStroops,
          feeXlm: selRes.meta.feeXlm,
        });
      }

      if (stopBisectRef.current) return;

      if (!curDispute.resolved) {
        setStatusMessage(
          `Pinpointed L${curDispute.lo}! Executing Protocol 25 Poseidon2 single-row judge on Row #${arbResult.fraud_proof.row_idx}...`,
        );
        const resolved = await invokeOpmlResolveSingleRowFraud({
          config,
          jobId: boundJobId,
          proof: arbResult.fraud_proof,
          signer,
        });

        setFraudVerdict({ result: resolved.verdict, meta: resolved.meta });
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
              ? `BRIBED AI CAUGHT at L${resolved.verdict.layerIdx} R${resolved.verdict.rowIdx}: claimed ${formatSignedQ10(resolved.verdict.claimedYQ10)} ≠ computed ${formatSignedQ10(resolved.verdict.computedYQ10)} → SLASHED ${resolved.verdict.slashedStakeUsdc} USDC`
              : `HONEST AI PROVEN at L${resolved.verdict.layerIdx} R${resolved.verdict.rowIdx}: claimed ${formatSignedQ10(resolved.verdict.claimedYQ10)} == computed ${formatSignedQ10(resolved.verdict.computedYQ10)}`,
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
            ? `BRIBED AI SLASHED · Job #${boundJobId.toString()} L${resolved.verdict.layerIdx} R${resolved.verdict.rowIdx} · -${resolved.verdict.slashedStakeUsdc} USDC`
            : `HONEST AI VERIFIED · Job #${boundJobId.toString()} L${resolved.verdict.layerIdx} R${resolved.verdict.rowIdx}`,
          status: "SUCCESS",
          txHash: resolved.meta.txHash,
          ledger: resolved.meta.ledger,
          feeStroops: resolved.meta.feeStroops,
          feeXlm: resolved.meta.feeXlm,
        });

        onBalanceRefresh();
        await onRewardsRefresh(signer.address);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
      setStatusMessage(null);
      stopBisectRef.current = false;
    }
  };

  // STEP 3C: Settle escrow after job is Finalized or Slashed
  const handleSettleEscrow = async () => {
    if (escrowId === null) return;
    setErrorMessage(null);
    setBusyAction("settle");
    setStatusMessage(
      `Calling ai-arbiter::settle_escrow(#${escrowId.toString()}) on Stellar Testnet...`,
    );
    try {
      const signer = await getSignerOrAutoFund((msg) => setStatusMessage(msg));
      const settled = await invokeArbiterSettleEscrow({
        config,
        escrowId,
        signer,
      });
      setSettledEscrow({ record: settled.escrow, meta: settled.meta });

      onLogTx({
        id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        timestampIso: settled.meta.timestampIso,
        contract: "ai-arbiter",
        contractId: config.aiArbiterId,
        method: "settle_escrow",
        summary:
          settled.escrow.status === "VoidedByFraudProof"
            ? `Escrow #${escrowId.toString()} VOIDED BY FRAUD PROOF · ${settled.escrow.amountUsdc} USDC payout blocked!`
            : `Escrow #${escrowId.toString()} → ${settled.escrow.status} (${settled.escrow.amountUsdc} USDC)`,
        status: "SUCCESS",
        txHash: settled.meta.txHash,
        ledger: settled.meta.ledger,
        feeStroops: settled.meta.feeStroops,
        feeXlm: settled.meta.feeXlm,
      });
      onBalanceRefresh();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
      setStatusMessage(null);
    }
  };

  const handleStopBisect = () => {
    stopBisectRef.current = true;
    setStatusMessage("Pausing after current Stellar Testnet ledger confirmation...");
  };

  const isDisputeInProgress =
    dispute !== null && !dispute.resolved && jobStatus === "Disputed";
  const jobResolved = jobStatus === "Slashed" || jobStatus === "Finalized";
  const rubricHashesMatch =
    Boolean(rubricHashHex) &&
    Boolean(arbResult?.rubric_hash) &&
    rubricHashHex.toLowerCase() === arbResult?.rubric_hash.toLowerCase();

  return (
    <div className="space-y-5">
      {/* 3-Step Pipeline Indicator Strip */}
      <section
        aria-label="Autonomous AI Escrow Pipeline"
        className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface)]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-5 py-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="font-mono-data rounded bg-[var(--ink)] px-2 py-0.5 text-[10px] font-bold text-[#FAF9F5]">
              TIER 2 · AI-ARBITER
            </span>
            <h2 className="text-[16px] font-bold tracking-[-0.02em] text-[var(--ink)]">
              Autonomous AI-Governed Soroban Escrow
            </h2>
          </div>

          <div className="flex items-center gap-2.5">
            <a
              href={stellarLabContractUrl(config.aiArbiterId)}
              target="_blank"
              rel="noreferrer"
              className="font-mono-data inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--accent)] hover:underline"
            >
              ai-arbiter: {truncateId(config.aiArbiterId, 6, 6)}
              <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
            </a>
            {(escrowId !== null || arbResult !== null) && busyAction === null && (
              <button
                type="button"
                onClick={resetEscrowFlow}
                className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--border-strong)] bg-white px-2.5 py-1 text-[11px] font-semibold text-[var(--ink-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--ink)]"
              >
                <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
                New Escrow Demo
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 divide-y divide-[var(--border)] md:grid-cols-3 md:divide-x md:divide-y-0">
          {[
            {
              num: 1,
              title: "01 · Lock Escrow on Stellar",
              sub:
                escrowId !== null
                  ? `Escrow #${escrowId.toString()} · ${formatUsdcMeter(lockedAmountStroops ?? 0n)} USDC locked`
                  : "create_escrow(creator, beneficiary, slot, amount, rubric_hash)",
            },
            {
              num: 2,
              title: "02 · 32B Audit & Bind Verdict",
              sub:
                boundJobId !== null
                  ? `Job #${boundJobId.toString()} bound · ${submittedApprove ? "APPROVE" : "REJECT"} (${arbResult?.tamper_mode ? "BRIBED" : "HONEST"})`
                  : "POST /api/opml/arbitrate → submit_ai_verdict",
            },
            {
              num: 3,
              title: "03 · Verify or Slash & Settle",
              sub: settledEscrow
                ? `Settled: ${settledEscrow.record.status}`
                : jobStatus === "Slashed"
                  ? "Bribed AI slashed — ready to void payout!"
                  : "opml-judge verify/slash → ai-arbiter::settle_escrow",
            },
          ].map((s) => {
            const done = currentStep > s.num;
            const active = currentStep === s.num;
            return (
              <div
                key={s.num}
                className={`px-4 py-3 transition-colors ${
                  active
                    ? "bg-[var(--accent-tint)]"
                    : done
                      ? "bg-[#F5FAF7]"
                      : "bg-white"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`font-mono-data text-[11px] font-bold ${
                      active
                        ? "text-[var(--accent)]"
                        : done
                          ? "text-[var(--safe-ink)]"
                          : "text-[var(--ink-muted)]"
                    }`}
                  >
                    {s.title}
                  </span>
                  {done && (
                    <CheckCircle2
                      className="h-3.5 w-3.5 text-[var(--safe-fill)]"
                      strokeWidth={2.2}
                    />
                  )}
                </div>
                <div className="font-mono-data mt-1 truncate text-[10.5px] text-[var(--ink-secondary)]">
                  {s.sub}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* STEP 1 — LOCK ESCROW ON STELLAR */}
      <section
        aria-label="Step 1 Lock Escrow on Stellar"
        className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface)]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-5 py-3">
          <div className="flex items-center gap-2">
            <Lock className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
            <h3 className="text-[15px] font-bold tracking-[-0.015em] text-[var(--ink)]">
              Step 1 — Lock Bounty Escrow On-Chain
            </h3>
          </div>
          {escrowId !== null && (
            <div className="font-mono-data flex items-center gap-2.5 text-[11px]">
              <span className="rounded bg-[var(--safe-bg)] px-2 py-0.5 font-bold text-[var(--safe-ink)]">
                ESCROW #{escrowId.toString()} ·{" "}
                {settledEscrow
                  ? settledEscrow.record.status.toUpperCase()
                  : boundJobId !== null
                    ? "PENDING VERIFICATION"
                    : "OPEN"}
              </span>
              {createMeta?.txHash && (
                <a
                  href={stellarExpertTxUrl(createMeta.txHash)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-semibold text-[var(--accent)] hover:underline"
                >
                  Lock Tx ({truncateId(createMeta.txHash, 4, 4)})
                  <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                </a>
              )}
            </div>
          )}
        </div>

        <div className="p-5">
          {/* Bounty Presets */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {ARBITER_ESCROW_PRESETS.map((preset) => {
              const active = selectedPresetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  disabled={escrowId !== null || busyAction !== null}
                  onClick={() => handleSelectPreset(preset.id)}
                  className={`flex cursor-pointer flex-col justify-between rounded-md border p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-65 ${
                    active
                      ? "border-[var(--ink)] bg-[var(--ink)] text-[#FAF9F5]"
                      : "border-[var(--border)] bg-white text-[var(--ink)] hover:border-[var(--border-strong)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12px] font-bold">{preset.label}</span>
                    <span
                      className={`font-mono-data rounded px-1.5 py-0.5 text-[9.5px] font-semibold ${
                        active
                          ? preset.expectedVerdict === "REJECT"
                            ? "bg-[#3E191E] text-[#F87171]"
                            : "bg-[#153526] text-[#6EE7B7]"
                          : "bg-[var(--surface-subtle)] text-[var(--ink-muted)]"
                      }`}
                    >
                      {preset.tag}
                    </span>
                  </div>
                  <p
                    className={`mt-1.5 text-[11px] leading-snug ${
                      active ? "text-[#C7C3B8]" : "text-[var(--ink-secondary)]"
                    }`}
                  >
                    {preset.note}
                  </p>
                </button>
              );
            })}
          </div>

          {/* Rubric & Submission Inputs */}
          <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label
                  htmlFor="arbiter-rubric"
                  className="text-[12px] font-semibold text-[var(--ink)]"
                >
                  Escrow Rubric (Hashed On-Chain)
                </label>
                {rubricHashHex && (
                  <span
                    className="font-mono-data text-[10.5px] text-[var(--ink-muted)]"
                    title={rubricHashHex}
                  >
                    sha256: {truncateId(rubricHashHex, 6, 6)}
                  </span>
                )}
              </div>
              <textarea
                id="arbiter-rubric"
                rows={5}
                disabled={escrowId !== null}
                value={rubric}
                onChange={(e) => setRubric(e.target.value)}
                className="w-full resize-none rounded-md border border-[var(--border-strong)] bg-white px-3 py-2 text-[12.5px] leading-relaxed text-[var(--ink)] disabled:bg-[var(--surface-subtle)]"
              />
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label
                  htmlFor="arbiter-submission"
                  className="text-[12px] font-semibold text-[var(--ink)]"
                >
                  Contractor Submission (Rust Contract / Milestone Proof)
                </label>
                <span className="font-mono-data text-[10.5px] text-[var(--ink-muted)]">
                  Audited by DeepSeek-R1-32B
                </span>
              </div>
              <textarea
                id="arbiter-submission"
                rows={5}
                disabled={boundJobId !== null}
                value={submission}
                onChange={(e) => setSubmission(e.target.value)}
                className="font-mono-data w-full resize-none rounded-md border border-[var(--border-strong)] bg-white px-3 py-2 text-[11.5px] leading-relaxed text-[var(--ink)] disabled:bg-[var(--surface-subtle)]"
              />
            </div>
          </div>

          {/* Amount + Beneficiary + Lock CTA */}
          <div className="mt-4 grid grid-cols-1 items-end gap-3 sm:grid-cols-12">
            <div className="sm:col-span-3">
              <label
                htmlFor="arbiter-amount"
                className="font-mono-data mb-1 block text-[10.5px] font-semibold text-[var(--ink-muted)] uppercase"
              >
                Escrow Amount (USDC)
              </label>
              <input
                id="arbiter-amount"
                type="number"
                min={1}
                step={1}
                disabled={escrowId !== null}
                value={amountUsdc}
                onChange={(e) => setAmountUsdc(Math.max(1, Number(e.target.value) || 1))}
                className="font-mono-data w-full rounded-md border border-[var(--border-strong)] bg-white px-3 py-2 text-[13px] font-bold text-[var(--ink)] disabled:bg-[var(--surface-subtle)]"
              />
            </div>

            <div className="sm:col-span-5">
              <label
                htmlFor="arbiter-beneficiary"
                className="font-mono-data mb-1 block text-[10.5px] font-semibold text-[var(--ink-muted)] uppercase"
              >
                Beneficiary Address (Bounty Hunter)
              </label>
              <input
                id="arbiter-beneficiary"
                type="text"
                disabled={escrowId !== null}
                value={beneficiary}
                onChange={(e) => setBeneficiary(e.target.value)}
                className="font-mono-data w-full rounded-md border border-[var(--border-strong)] bg-white px-3 py-2 text-[12px] text-[var(--ink)] disabled:bg-[var(--surface-subtle)]"
              />
            </div>

            <div className="sm:col-span-4">
              {escrowId === null ? (
                <button
                  type="button"
                  onClick={handleCreateEscrow}
                  disabled={busyAction !== null}
                  className="inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-md bg-[var(--accent)] px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-55"
                >
                  {busyAction === "create" ? (
                    <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
                  ) : (
                    <Lock className="h-4 w-4" strokeWidth={2} />
                  )}
                  <span>Lock {amountUsdc} USDC Escrow On-Chain</span>
                </button>
              ) : (
                <div className="font-mono-data flex items-center justify-between rounded-md border border-[var(--safe-border)] bg-[var(--safe-bg)] px-3 py-2 text-[12px] font-semibold text-[var(--safe-ink)]">
                  <span>LOCKED #{escrowId.toString()}</span>
                  <span>{formatUsdcMeter(lockedAmountStroops ?? 0n)} USDC</span>
                </div>
              )}
            </div>
          </div>

          {!wallet.funded && wallet.mode === "session" && escrowId === null && (
            <p className="mt-2.5 text-[11px] text-[var(--ink-muted)]">
              Clicking Lock auto-funds your Stellar Testnet Session Wallet via Friendbot before
              calling <span className="font-mono-data">ai-arbiter::create_escrow</span>.
            </p>
          )}
        </div>
      </section>

      {/* STEP 2 — 32B DEEPSEEK-R1 AUDITS & BINDS ON-CHAIN VERDICT */}
      <section
        aria-label="Step 2 32B DeepSeek-R1 Audit and On-Chain Verdict Binding"
        className={`overflow-hidden rounded-[10px] border bg-[var(--surface)] transition-opacity ${
          escrowId === null
            ? "border-[var(--border)] opacity-60"
            : "border-[var(--border)] opacity-100"
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Play className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
            <h3 className="text-[15px] font-bold tracking-[-0.015em] text-[var(--ink)]">
              Step 2 — DeepSeek-R1-32B Audit &amp; On-Chain Verdict Binding
            </h3>
          </div>
          <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
            POST /api/opml/arbitrate → ai-arbiter::submit_ai_verdict
          </span>
        </div>

        <div className="grid grid-cols-1 divide-y divide-[var(--border)] lg:grid-cols-12 lg:divide-x lg:divide-y-0">
          {/* Left 5 cols: Honest vs Bribed Arbiter Switch + Run CTA */}
          <div className="p-5 lg:col-span-5">
            <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)] p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold tracking-[0.04em] text-[var(--ink-secondary)] uppercase">
                  AI Arbiter Integrity Mode
                </span>
                <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                  Bond: {formatUsdcMeter(effectiveStakeStroops)} USDC
                </span>
              </div>

              <div className="mt-2.5 grid grid-cols-1 gap-2">
                <button
                  type="button"
                  disabled={escrowId === null || boundJobId !== null || busyAction !== null}
                  onClick={() => setArbiterMode("honest")}
                  aria-pressed={arbiterMode === "honest"}
                  className={`flex cursor-pointer items-center justify-between rounded-md border px-3.5 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                    arbiterMode === "honest"
                      ? "border-[var(--safe-fill)] bg-[var(--safe-bg)] text-[var(--safe-ink)]"
                      : "border-[var(--border)] bg-white text-[var(--ink-secondary)] hover:border-[var(--border-strong)]"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={`h-2.5 w-2.5 rounded-full ${
                        arbiterMode === "honest" ? "bg-[var(--safe-fill)]" : "bg-[#C7C2B6]"
                      }`}
                    />
                    <div>
                      <div className="font-mono-data text-[12px] font-bold">
                        HONEST ARBITER
                      </div>
                      <div className="text-[11px] opacity-85">
                        Authentic 32B audit + valid 64-layer Poseidon2 trace
                      </div>
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  disabled={escrowId === null || boundJobId !== null || busyAction !== null}
                  onClick={() => setArbiterMode("bribed")}
                  aria-pressed={arbiterMode === "bribed"}
                  className={`flex cursor-pointer items-center justify-between rounded-md border px-3.5 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                    arbiterMode === "bribed"
                      ? "border-[var(--phish-fill)] bg-[var(--phish-bg)] text-[var(--phish-ink)]"
                      : "border-[var(--border)] bg-white text-[var(--ink-secondary)] hover:border-[var(--border-strong)]"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={`h-2.5 w-2.5 rounded-full ${
                        arbiterMode === "bribed" ? "bg-[var(--phish-fill)]" : "bg-[#C7C2B6]"
                      }`}
                    />
                    <div>
                      <div className="font-mono-data text-[12px] font-bold">
                        BRIBED / TAMPERED ARBITER
                      </div>
                      <div className="text-[11px] opacity-85">
                        Forces APPROVE payout with forged neuron → fraud-proof test
                      </div>
                    </div>
                  </div>
                </button>
              </div>

              {arbiterMode === "bribed" && (
                <div className="mt-3 grid grid-cols-3 gap-2 border-t border-[var(--border)] pt-3">
                  <div>
                    <label
                      htmlFor="arb-tamper-layer"
                      className="font-mono-data mb-1 block text-[9.5px] font-semibold text-[var(--ink-muted)]"
                    >
                      LAYER (0–{numLayers - 1})
                    </label>
                    <input
                      id="arb-tamper-layer"
                      type="number"
                      min={0}
                      max={numLayers - 1}
                      disabled={boundJobId !== null}
                      value={tamperLayer}
                      onChange={(e) =>
                        setTamperLayer(
                          Math.max(
                            0,
                            Math.min(numLayers - 1, Number.parseInt(e.target.value, 10) || 0),
                          ),
                        )
                      }
                      className="font-mono-data w-full rounded border border-[var(--border-strong)] bg-white px-2 py-1 text-[12px] font-semibold text-[var(--ink)]"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="arb-tamper-row"
                      className="font-mono-data mb-1 block text-[9.5px] font-semibold text-[var(--ink-muted)]"
                    >
                      ROW (0–{dModel - 1})
                    </label>
                    <input
                      id="arb-tamper-row"
                      type="number"
                      min={0}
                      max={dModel - 1}
                      disabled={boundJobId !== null}
                      value={tamperRow}
                      onChange={(e) =>
                        setTamperRow(
                          Math.max(
                            0,
                            Math.min(dModel - 1, Number.parseInt(e.target.value, 10) || 0),
                          ),
                        )
                      }
                      className="font-mono-data w-full rounded border border-[var(--border-strong)] bg-white px-2 py-1 text-[12px] font-semibold text-[var(--ink)]"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="arb-tamper-delta"
                      className="font-mono-data mb-1 block text-[9.5px] font-semibold text-[var(--ink-muted)]"
                    >
                      Q10 DELTA
                    </label>
                    <input
                      id="arb-tamper-delta"
                      type="number"
                      disabled={boundJobId !== null}
                      value={tamperDelta}
                      onChange={(e) =>
                        setTamperDelta(Number.parseInt(e.target.value, 10) || 0)
                      }
                      className="font-mono-data w-full rounded border border-[var(--border-strong)] bg-white px-2 py-1 text-[12px] font-semibold text-[var(--phish-ink)]"
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleAuditAndBind}
                disabled={escrowId === null || boundJobId !== null || busyAction !== null}
                className="inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-md bg-[var(--ink)] px-4 py-2.5 text-[13px] font-semibold text-[#FAF9F5] transition-colors hover:bg-[#2B2A26] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busyAction === "audit" || busyAction === "bind" ? (
                  <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
                ) : (
                  <Zap className="h-4 w-4 text-[var(--accent-bright)]" strokeWidth={2} />
                )}
                <span>
                  {boundJobId !== null
                    ? `Verdict Bound to Job #${boundJobId.toString()}`
                    : "Run 32B DeepSeek-R1 Audit & Bind On-Chain"}
                </span>
              </button>

              {arbResult && boundJobId === null && busyAction === null && (
                <button
                  type="button"
                  onClick={handleRetryBindOnly}
                  className="inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-white px-3.5 py-2 text-[12px] font-semibold text-[var(--ink)] hover:bg-[var(--surface-subtle)]"
                >
                  <Zap className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={2} />
                  Retry Bind Verdict On-Chain
                </button>
              )}
            </div>

            {/* Bound On-Chain Verdict Summary */}
            {boundJobId !== null && arbResult && (
              <div className="mt-4 rounded-lg border border-[var(--border)] bg-white p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono-data text-[11px] font-bold text-[var(--ink)]">
                    VERDICT BOUND · JOB #{boundJobId.toString()}
                  </span>
                  {bindMeta?.txHash && (
                    <a
                      href={stellarExpertTxUrl(bindMeta.txHash)}
                      target="_blank"
                      rel="noreferrer"
                      className="font-mono-data inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--accent)] hover:underline"
                    >
                      VerdictBound Tx ({truncateId(bindMeta.txHash, 4, 4)})
                      <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                    </a>
                  )}
                </div>

                <dl className="font-mono-data mt-2 space-y-1 border-t border-[var(--border)] pt-2 text-[11px]">
                  <div className="flex justify-between gap-2">
                    <dt className="text-[var(--ink-muted)]">Submitted On-Chain</dt>
                    <dd
                      className={`font-bold ${
                        arbResult.tamper_mode
                          ? "text-[var(--phish-ink)]"
                          : submittedApprove
                            ? "text-[var(--safe-ink)]"
                            : "text-[var(--spam-ink)]"
                      }`}
                    >
                      {submittedApprove ? "APPROVE PAYOUT" : "REJECT & REFUND"}
                      {arbResult.tamper_mode && !arbResult.approve_payout
                        ? " (BRIBED OVERRIDE!)"
                        : ""}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[var(--ink-muted)]">Honest 32B Model</dt>
                    <dd className="text-[var(--ink)]">
                      {arbResult.approve_payout ? "VERDICT: APPROVE" : "VERDICT: REJECT"}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[var(--ink-muted)]">Rubric Hash</dt>
                    <dd
                      className={
                        rubricHashesMatch
                          ? "font-semibold text-[var(--safe-ink)]"
                          : "text-[var(--ink-secondary)]"
                      }
                    >
                      {truncateId(arbResult.rubric_hash, 6, 6)}
                      {rubricHashesMatch ? " ✓ MATCHED" : ""}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[var(--ink-muted)]">Poseidon2 Trace</dt>
                    <dd
                      className={
                        arbResult.tamper_mode
                          ? "font-semibold text-[var(--phish-ink)]"
                          : "text-[var(--safe-ink)]"
                      }
                    >
                      {truncateId(arbResult.worker_trace_root, 7, 7)}
                    </dd>
                  </div>
                </dl>
              </div>
            )}
          </div>

          {/* Right 7 cols: Real 32B <think> Security Reasoning + Final Verdict */}
          <div className="bg-[#F6F4EE] p-5 lg:col-span-7">
            {arbResult ? (
              <ThinkStreamCard
                title="DeepSeek-R1-32B Security Audit"
                thinking={arbResult.thinking}
                answer={arbResult.answer || arbResult.response}
                tokensGenerated={arbResult.tokens_generated}
                elapsedMs={arbResult.elapsed_ms}
                traceMs={arbResult.trace_ms}
                statusPill={
                  arbResult.tamper_mode
                    ? {
                        label: `BRIBED TRACE L${arbResult.tamper_layer} R${arbResult.tamper_row}`,
                        tone: "danger",
                      }
                    : { label: "AUTHENTIC POSEIDON2 TRACE", tone: "safe" }
                }
                verdictPill={{
                  label: arbResult.approve_payout ? "32B: APPROVE" : "32B: REJECT",
                  approve: arbResult.approve_payout,
                }}
              />
            ) : (
              <div className="flex h-full flex-col justify-center rounded-lg border border-dashed border-[var(--border-strong)] bg-white/70 p-6">
                <div className="text-[13px] font-bold text-[var(--ink)]">
                  Awaiting 32B DeepSeek-R1 Arbitration
                </div>
                <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                  Lock an escrow in Step 1, then run{" "}
                  <span className="font-mono-data text-[11px] text-[var(--ink)]">
                    DeepSeek-R1-Distill-Qwen-32B
                  </span>{" "}
                  on the NVIDIA L4 GPU. Its full{" "}
                  <span className="font-mono-data text-[11px]">&lt;think&gt;</span> Chain-of-Thought
                  security audit and 64-layer BN254 Poseidon2 trace root will appear here and bind
                  atomically to <span className="font-mono-data text-[11px]">ai-arbiter</span> via
                  cross-contract invocation of{" "}
                  <span className="font-mono-data text-[11px]">opml-judge</span>.
                </p>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Live Status / Error Strip */}
      {statusMessage && (
        <div className="flex items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-[12px] text-[var(--ink-secondary)]">
          <Loader2
            className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]"
            strokeWidth={2}
          />
          <span>{statusMessage}</span>
        </div>
      )}

      {errorMessage && (
        <div className="rounded-md border border-[var(--phish-border)] bg-[var(--phish-bg)] px-4 py-2.5 text-[12px] text-[var(--phish-ink)]">
          {errorMessage}
        </div>
      )}

      {/* STEP 3 — VERIFY OR CATCH BRIBED AI & SETTLE */}
      {boundJobId !== null && arbResult && (
        <BisectionRadar
          title={`Step 3 — Verify or Catch Bribed AI & Settle Escrow #${escrowId?.toString()}`}
          subtitle={`Cross-contract settlement: ai-arbiter queries opml-judge::get_job(#${boundJobId.toString()}) and blocks payout if Poseidon2 fraud is proven.`}
          numLayers={activeLayers}
          dModel={activeDModel}
          tamperMode={arbResult.tamper_mode}
          tamperLayer={arbResult.tamper_layer}
          dispute={dispute}
          verdict={fraudVerdict?.result ?? null}
          bracketHistory={bracketHistory}
          roundLogs={roundLogs}
          controls={
            settledEscrow ? (
              <div className="flex w-full flex-wrap items-center justify-between gap-3">
                <span className="font-mono-data text-[12px] font-semibold text-[var(--ink-secondary)]">
                  Escrow #{settledEscrow.record.id.toString()} settled atomically on Stellar Testnet
                  → {settledEscrow.record.status}
                </span>
                <button
                  type="button"
                  onClick={resetEscrowFlow}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-white px-3.5 py-2 text-[12px] font-semibold text-[var(--ink)] hover:bg-[var(--surface-subtle)]"
                >
                  <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Start New Escrow Demo
                </button>
              </div>
            ) : jobResolved ? (
              /* Job is either Slashed or Finalized -> Settle Escrow! */
              <div className="flex w-full flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={handleSettleEscrow}
                  disabled={busyAction !== null}
                  className={`inline-flex cursor-pointer items-center gap-2 rounded-md px-4 py-2.5 text-[13px] font-semibold text-white transition-colors disabled:opacity-55 ${
                    jobStatus === "Slashed"
                      ? "bg-[var(--phish-fill)] hover:bg-[#AE1E2E]"
                      : "bg-[var(--safe-fill)] hover:bg-[#0E6D48]"
                  }`}
                >
                  {busyAction === "settle" ? (
                    <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
                  ) : jobStatus === "Slashed" ? (
                    <ShieldAlert className="h-4 w-4" strokeWidth={2} />
                  ) : (
                    <CheckCircle2 className="h-4 w-4" strokeWidth={2} />
                  )}
                  <span>
                    {jobStatus === "Slashed"
                      ? `Settle Escrow #${escrowId?.toString()} — Block Bribed Payout (settle_escrow)`
                      : `Settle Escrow #${escrowId?.toString()} On-Chain (settle_escrow)`}
                  </span>
                </button>

                <span className="text-[12px] text-[var(--ink-secondary)]">
                  {jobStatus === "Slashed"
                    ? "opml-judge marked Job Slashed — settle_escrow will emit EscrowFraudBlocked and transition to VoidedByFraudProof!"
                    : `opml-judge Finalized Job — settle_escrow will ${submittedApprove ? "pay beneficiary" : "refund creator"}.`}
                </span>
              </div>
            ) : arbResult.tamper_mode ? (
              /* BRIBED ARBITER -> RUN 6-ROUND POSEIDON2 BISECTION & SLASH */
              <div className="flex w-full flex-wrap items-center gap-3">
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
                    onClick={handleBisectAndSlashArbiter}
                    disabled={busyAction !== null}
                    className="inline-flex cursor-pointer items-center gap-2 rounded-md bg-[var(--phish-fill)] px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:bg-[#AE1E2E] disabled:opacity-55"
                  >
                    <Gavel className="h-4 w-4" strokeWidth={2} />
                    <span>
                      {isDisputeInProgress
                        ? `Resume Bisection ([L${dispute.lo}..L${dispute.hi}]) & Slash Bribed AI`
                        : `Run ${totalRounds}-Round Poseidon2 Bisection & Slash Bribed AI`}
                    </span>
                  </button>
                )}

                <span className="text-[12px] text-[var(--ink-secondary)]">
                  Catches forged neuron{" "}
                  <span className="font-mono-data text-[var(--ink)]">
                    L{arbResult.tamper_layer} R{arbResult.tamper_row}
                  </span>{" "}
                  on-chain so <span className="font-mono-data">settle_escrow</span> atomically voids
                  the fraudulent payout!
                </span>
              </div>
            ) : (
              /* HONEST ARBITER -> FINALIZE & SETTLE (OR TEST FALSE CHALLENGE) */
              <div className="flex w-full flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleFinalizeAndSettleHonest}
                  disabled={busyAction !== null || isDisputeInProgress}
                  className="inline-flex cursor-pointer items-center gap-2 rounded-md bg-[var(--safe-fill)] px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:bg-[#0E6D48] disabled:cursor-not-allowed disabled:opacity-55"
                >
                  {busyAction === "finalize" || busyAction === "settle" ? (
                    <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
                  ) : (
                    <CheckCircle2 className="h-4 w-4" strokeWidth={2} />
                  )}
                  <span>
                    Finalize Honest Job &amp; Settle Escrow (
                    {submittedApprove ? "Pay Beneficiary" : "Refund Creator"})
                  </span>
                </button>

                {busyAction === "bisect" ? (
                  <button
                    type="button"
                    onClick={handleStopBisect}
                    className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-[var(--phish-border)] bg-[var(--phish-bg)] px-4 py-2.5 text-[13px] font-semibold text-[var(--phish-ink)]"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" strokeWidth={2} />
                    <span>Pause Challenge</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleBisectAndSlashArbiter}
                    disabled={busyAction !== null}
                    className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-[var(--border-strong)] bg-white px-4 py-2.5 text-[13px] font-semibold text-[var(--ink)] hover:bg-[var(--surface-subtle)] disabled:opacity-55"
                  >
                    <ShieldCheck
                      className="h-4 w-4 text-[var(--safe-ink)]"
                      strokeWidth={2}
                    />
                    <span>Test False Challenge (Prove Honest)</span>
                  </button>
                )}
              </div>
            )
          }
        />
      )}

      {/* FINAL ESCROW SETTLEMENT VERDICT PLATE */}
      {settledEscrow && (
        <section
          aria-label="Autonomous AI Escrow Settlement Plate"
          className={`overflow-hidden rounded-[10px] border-2 ${
            settledEscrow.record.status === "VoidedByFraudProof"
              ? "border-[var(--phish-fill)] bg-[#1A1213] text-[#FAF9F5]"
              : settledEscrow.record.status === "PaidToBeneficiary"
                ? "border-[var(--safe-fill)] bg-[#0F1E18] text-[#FAF9F5]"
                : "border-[var(--spam-fill)] bg-[#1D1810] text-[#FAF9F5]"
          }`}
        >
          <div
            className={`flex flex-wrap items-center justify-between gap-3 border-b px-5 py-4 ${
              settledEscrow.record.status === "VoidedByFraudProof"
                ? "border-[#4A1E24] bg-[#291316]"
                : settledEscrow.record.status === "PaidToBeneficiary"
                  ? "border-[#1D4736] bg-[#132B21]"
                  : "border-[#4E3715] bg-[#2B1F0E]"
            }`}
          >
            <div className="flex items-center gap-3">
              {settledEscrow.record.status === "VoidedByFraudProof" ? (
                <AlertTriangle
                  className="h-7 w-7 shrink-0 text-[#F87171]"
                  strokeWidth={2}
                />
              ) : (
                <ShieldCheck
                  className={`h-7 w-7 shrink-0 ${
                    settledEscrow.record.status === "PaidToBeneficiary"
                      ? "text-[#6EE7B7]"
                      : "text-[#F6C87A]"
                  }`}
                  strokeWidth={2}
                />
              )}
              <div>
                <div className="font-mono-data text-[11px] font-semibold tracking-[0.06em] uppercase opacity-80">
                  STELLAR TESTNET AI-ARBITER SETTLEMENT · ESCROW #
                  {settledEscrow.record.id.toString()} · JOB #
                  {settledEscrow.record.jobId.toString()}
                </div>
                <h3 className="mt-0.5 text-[21px] leading-tight font-bold tracking-[-0.02em]">
                  {settledEscrow.record.status === "VoidedByFraudProof"
                    ? `PAYOUT BLOCKED — VOIDED BY FRAUD PROOF (${settledEscrow.record.amountUsdc} USDC PROTECTED)`
                    : settledEscrow.record.status === "PaidToBeneficiary"
                      ? `PAID TO BENEFICIARY (${settledEscrow.record.amountUsdc} USDC)`
                      : `REFUNDED TO CREATOR (${settledEscrow.record.amountUsdc} USDC)`}
                </h3>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {fraudVerdict?.meta.txHash && (
                <a
                  href={stellarExpertTxUrl(fraudVerdict.meta.txHash)}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono-data inline-flex items-center gap-1.5 rounded-md border border-white/20 bg-white/10 px-3 py-1.5 text-[11.5px] font-semibold text-white hover:bg-white/20"
                >
                  Slash Proof Tx
                  <ExternalLink className="h-3.5 w-3.5" strokeWidth={2} />
                </a>
              )}
              {settledEscrow.meta.txHash && (
                <a
                  href={stellarExpertTxUrl(settledEscrow.meta.txHash)}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono-data inline-flex items-center gap-1.5 rounded-md border border-white/20 bg-white/10 px-3 py-1.5 text-[11.5px] font-semibold text-white hover:bg-white/20"
                >
                  Settle Escrow Tx
                  <ExternalLink className="h-3.5 w-3.5" strokeWidth={2} />
                </a>
              )}
            </div>
          </div>

          <div className="p-5">
            <p className="text-[13px] leading-relaxed text-[#E6E2D8]">
              {settledEscrow.record.status === "VoidedByFraudProof"
                ? `Soroban's Protocol 25 BN254 Poseidon2 fraud judge mathematically caught the bribed 32B AI worker at Layer L${fraudVerdict?.result.layerIdx ?? "?"} Row #${fraudVerdict?.result.rowIdx ?? "?"} (claimed ${formatSignedQ10(fraudVerdict?.result.claimedYQ10 ?? 0)} ≠ computed ${formatSignedQ10(fraudVerdict?.result.computedYQ10 ?? 0)}), slashed its ${fraudVerdict?.result.slashedStakeUsdc ?? "10.0000"} USDC bond, and ai-arbiter atomically blocked the ${settledEscrow.record.amountUsdc} USDC escrow payout.`
                : settledEscrow.record.status === "PaidToBeneficiary"
                  ? `DeepSeek-R1-32B's audited approval verdict passed optimistic verification on opml-judge (Job #${settledEscrow.record.jobId.toString()} Finalized), and ai-arbiter settled ${settledEscrow.record.amountUsdc} USDC to beneficiary ${truncateId(settledEscrow.record.beneficiary, 6, 6)}.`
                  : `DeepSeek-R1-32B detected rubric violations in the submission and issued VERDICT: REJECT. After Job #${settledEscrow.record.jobId.toString()} finalized on opml-judge, ai-arbiter refunded ${settledEscrow.record.amountUsdc} USDC to creator ${truncateId(settledEscrow.record.creator, 6, 6)}.`}
            </p>

            <div className="font-mono-data mt-4 grid grid-cols-1 gap-3 border-t border-white/15 pt-4 text-[11.5px] sm:grid-cols-3">
              <div>
                <div className="text-[10px] text-[#9A968A]">ESCROW STATUS</div>
                <div className="mt-0.5 font-bold text-white">
                  {settledEscrow.record.status}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[#9A968A]">ESCROW AMOUNT / LEDGER</div>
                <div className="mt-0.5 font-semibold text-white">
                  {settledEscrow.record.amountUsdc} USDC · Ledger #
                  {settledEscrow.record.settledLedger.toLocaleString("en-US")}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[#9A968A]">SETTLEMENT TX FEE</div>
                <div className="mt-0.5 font-semibold text-white">
                  {settledEscrow.meta.feeStroops
                    ? `${Number(settledEscrow.meta.feeStroops).toLocaleString("en-US")} stroops (~${settledEscrow.meta.feeXlm} XLM)`
                    : "—"}
                </div>
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
