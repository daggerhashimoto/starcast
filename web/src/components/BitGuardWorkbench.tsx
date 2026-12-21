import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  Link2,
  Loader2,
  Play,
  Radio,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
} from "lucide-react";
import { BITGUARD_PRESETS } from "../config/benchmarks";
import {
  TESTNET_DEPLOYER_ADDRESS,
  stellarExpertTxUrl,
  truncateId,
} from "../config/contracts";
import {
  invokeBitGuardClassify,
  invokeVaultSafeTransfer,
} from "../lib/stellar";
import {
  SorobanContractError,
  type CartridgeProbeState,
  type ClassificationResult,
  type ContractConfig,
  type ExecutionMeta,
  type TransferReceipt,
  type TxLogEntry,
  type WalletSigner,
  type WalletState,
} from "../types/soroban";

interface BitGuardWorkbenchProps {
  config: ContractConfig;
  wallet: WalletState;
  cartridgeProbe: CartridgeProbeState;
  getSignerOrAutoFund: (onStatus?: (msg: string) => void) => Promise<WalletSigner>;
  onBalanceRefresh: () => void;
  onLogTx: (entry: TxLogEntry) => void;
}

const VAULT_QUICK_MEMOS = [
  {
    label: "SAFE Rent",
    tag: "SAFE" as const,
    memo: "Monthly studio rent split - thank you",
    amount: "25",
  },
  {
    label: "SPAM Promo",
    tag: "SPAM" as const,
    memo: "100x moonshot gem! Join our pump channel and buy now!",
    amount: "10",
  },
  {
    label: "PHISHING Trap",
    tag: "PHISHING" as const,
    memo: "Wallet suspended! Verify recovery seed immediately at lobstr-auth.xyz",
    amount: "500",
  },
];

function verdictStyles(label: "SAFE" | "SPAM" | "PHISHING") {
  if (label === "SAFE") {
    return {
      bg: "bg-[var(--safe-bg)]",
      border: "border-[var(--safe-border)]",
      ink: "text-[var(--safe-ink)]",
      fill: "bg-[var(--safe-fill)]",
      dot: "bg-[var(--safe-fill)]",
      Icon: ShieldCheck,
      desc: "Cleared legitimate Stellar payment memo",
    };
  }
  if (label === "SPAM") {
    return {
      bg: "bg-[var(--spam-bg)]",
      border: "border-[var(--spam-border)]",
      ink: "text-[var(--spam-ink)]",
      fill: "bg-[var(--spam-fill)]",
      dot: "bg-[var(--spam-fill)]",
      Icon: AlertTriangle,
      desc: "Unsolicited promotional or pump-channel spam",
    };
  }
  return {
    bg: "bg-[var(--phish-bg)]",
    border: "border-[var(--phish-border)]",
    ink: "text-[var(--phish-ink)]",
    fill: "bg-[var(--phish-fill)]",
    dot: "bg-[var(--phish-fill)]",
    Icon: ShieldAlert,
    desc: "Phishing / credential-draining attack detected",
  };
}

export function BitGuardWorkbench({
  config,
  wallet,
  cartridgeProbe,
  getSignerOrAutoFund,
  onBalanceRefresh,
  onLogTx,
}: BitGuardWorkbenchProps) {
  // Classifier state
  const [memo, setMemo] = useState(BITGUARD_PRESETS[0].memo);
  const [classifyBusy, setClassifyBusy] = useState<"simulate" | "onchain" | null>(
    null,
  );
  const [classifyStatus, setClassifyStatus] = useState<string | null>(null);
  const [classifyError, setClassifyError] = useState<string | null>(null);
  const [classification, setClassification] = useState<{
    result: ClassificationResult;
    meta: ExecutionMeta;
    inputMemo: string;
  } | null>(null);

  // GuardedVault cross-contract state
  const [recipient, setRecipient] = useState(TESTNET_DEPLOYER_ADDRESS);
  const [amountUsdc, setAmountUsdc] = useState("25");
  const [vaultMemo, setVaultMemo] = useState(VAULT_QUICK_MEMOS[0].memo);
  const [vaultBusy, setVaultBusy] = useState<"simulate" | "onchain" | null>(null);
  const [vaultStatus, setVaultStatus] = useState<string | null>(null);
  const [vaultOutcome, setVaultOutcome] = useState<
    | { kind: "receipt"; receipt: TransferReceipt; meta: ExecutionMeta }
    | {
        kind: "reverted";
        error: SorobanContractError;
        memo: string;
        mode: "simulate" | "onchain";
      }
    | { kind: "error"; message: string }
    | null
  >(null);

  const utf8ByteLen = useMemo(() => new TextEncoder().encode(memo).length, [memo]);

  const handleClassify = async (mode: "simulate" | "onchain") => {
    setClassifyError(null);
    setClassifyBusy(mode);
    setClassifyStatus(
      mode === "simulate"
        ? "Running Soroban RPC simulation..."
        : "Preparing Stellar Testnet transaction...",
    );

    try {
      let signer: WalletSigner | null = null;
      if (mode === "onchain") {
        signer = await getSignerOrAutoFund((msg) => setClassifyStatus(msg));
        setClassifyStatus("Signing & confirming BitGuard tx on Stellar Testnet...");
      }

      const { result, meta } = await invokeBitGuardClassify({
        config,
        text: memo,
        mode,
        signer,
      });

      setClassification({ result, meta, inputMemo: memo });
      onLogTx({
        id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        timestampIso: meta.timestampIso,
        contract: "bitsoroban-engine",
        contractId: config.engineId,
        method: "classify",
        summary: `${result.label} (${result.confidencePct.toFixed(2)}%) · "${memo.slice(0, 56)}${memo.length > 56 ? "..." : ""}"`,
        status: mode === "onchain" ? "SUCCESS" : "SIMULATED",
        txHash: meta.txHash,
        ledger: meta.ledger,
        feeStroops: meta.feeStroops,
        feeXlm: meta.feeXlm,
      });
      if (mode === "onchain") {
        onBalanceRefresh();
      }
    } catch (err) {
      setClassifyError(err instanceof Error ? err.message : String(err));
    } finally {
      setClassifyBusy(null);
      setClassifyStatus(null);
    }
  };

  const handleVaultTransfer = async (mode: "simulate" | "onchain") => {
    setVaultBusy(mode);
    setVaultStatus(
      mode === "simulate"
        ? "Simulating synchronous guarded-vault -> bitsoroban-engine call..."
        : "Preparing cross-contract GuardedVault transaction...",
    );

    try {
      const parsedAmount = Number.parseFloat(amountUsdc);
      if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
        throw new Error("Enter a positive USDC transfer amount.");
      }
      if (!recipient.trim().startsWith("G") || recipient.trim().length !== 56) {
        throw new Error(
          "Recipient must be a valid 56-character Stellar account address (starts with G).",
        );
      }

      let signer: WalletSigner | null = null;
      let senderAddr = wallet.address || TESTNET_DEPLOYER_ADDRESS;
      if (mode === "onchain") {
        signer = await getSignerOrAutoFund((msg) => setVaultStatus(msg));
        senderAddr = signer.address;
        setVaultStatus(
          "Executing guarded-vault -> bitsoroban-engine on Stellar Testnet...",
        );
      }

      const { receipt, meta } = await invokeVaultSafeTransfer({
        config,
        sender: senderAddr,
        recipient: recipient.trim(),
        amountUsdc: parsedAmount,
        memo: vaultMemo,
        mode,
        signer,
      });

      setVaultOutcome({ kind: "receipt", receipt, meta });
      onLogTx({
        id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        timestampIso: meta.timestampIso,
        contract: "guarded-vault",
        contractId: config.vaultId,
        method: "safe_transfer_record",
        summary: `Receipt #${receipt.id.toString()} · ${receipt.label} (${receipt.confidencePct.toFixed(2)}%) · ${parsedAmount} USDC`,
        status: mode === "onchain" ? "SUCCESS" : "SIMULATED",
        txHash: meta.txHash,
        ledger: meta.ledger,
        feeStroops: meta.feeStroops,
        feeXlm: meta.feeXlm,
      });
      if (mode === "onchain") {
        onBalanceRefresh();
      }
    } catch (err) {
      if (err instanceof SorobanContractError && err.isPhishingBlock) {
        setVaultOutcome({ kind: "reverted", error: err, memo: vaultMemo, mode });
        onLogTx({
          id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
          timestampIso: new Date().toISOString(),
          contract: "guarded-vault",
          contractId: config.vaultId,
          method: "safe_transfer_record",
          summary: `ATOMIC REVERT Error(Contract, #3) BlockedPhishingMemo · "${vaultMemo.slice(0, 48)}${vaultMemo.length > 48 ? "..." : ""}"`,
          status: "REVERTED",
          txHash: err.txHash,
          ledger: err.ledger,
          feeStroops: null,
          feeXlm: null,
          errorCode: "Error(Contract, #3)",
        });
      } else {
        setVaultOutcome({
          kind: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      setVaultBusy(null);
      setVaultStatus(null);
    }
  };

  const maxAbsLogit = useMemo(() => {
    if (!classification) return 4000;
    const peak = Math.max(
      ...classification.result.logits.map((v) => Math.abs(v)),
      2500,
    );
    return Math.ceil(peak / 500) * 500;
  }, [classification]);

  return (
    <div className="animate-cartridge-seat space-y-5">
      {/* PRIMARY DECK: BitGuard 1-Transaction On-Chain Classifier */}
      <section
        aria-label="BitGuard On-Chain Memo Classifier"
        className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface)]"
      >
        {/* Deck Header Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-5 py-3.5">
          <div className="flex flex-wrap items-baseline gap-3">
            <h1 className="text-[18px] font-bold tracking-[-0.02em] text-[var(--ink)]">
              BitGuard Memo Classifier
            </h1>
            <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
              classify(cartridge_id: {config.bitguardCartridgeId}, text: Bytes)
            </span>
          </div>
          <div className="font-mono-data flex items-center gap-3 text-[11px] text-[var(--ink-muted)]">
            <span>3-Layer BitNet b1.58</span>
            <span className="text-[var(--border-strong)]">|</span>
            <span>Q10 Fixed-Point</span>
          </div>
        </div>

        {/* 2-Column Machined Split */}
        <div className="grid grid-cols-1 divide-y divide-[var(--border)] lg:grid-cols-12 lg:divide-x lg:divide-y-0">
          {/* Left 7 Columns: Preset Selector + Memo Input + Actuation */}
          <div className="p-5 lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="bitguard-memo-input"
                className="text-[12px] font-semibold text-[var(--ink-secondary)]"
              >
                Test Memo Presets
              </label>
              <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                max_seq_len = 32 tokens · {utf8ByteLen} UTF-8 bytes
              </span>
            </div>

            {/* Realistic Test Memo Presets */}
            <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {BITGUARD_PRESETS.map((preset) => {
                const active = memo === preset.memo;
                const dotColor =
                  preset.expectedClass === "SAFE"
                    ? "bg-[var(--safe-fill)]"
                    : preset.expectedClass === "SPAM"
                      ? "bg-[var(--spam-fill)]"
                      : "bg-[var(--phish-fill)]";
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => setMemo(preset.memo)}
                    title={preset.note}
                    className={`flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-2 text-left text-[12px] font-semibold transition-colors ${
                      active
                        ? "border-[var(--ink)] bg-[var(--ink)] text-[#FAF9F5]"
                        : "border-[var(--border)] bg-white text-[var(--ink)] hover:border-[var(--border-strong)] hover:bg-[var(--surface-subtle)]"
                    }`}
                  >
                    <span className={`h-2 w-2 shrink-0 rounded-full ${dotColor}`} />
                    <span className="truncate">{preset.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Free-text Memo Input */}
            <div className="mt-3.5">
              <textarea
                id="bitguard-memo-input"
                rows={3}
                value={memo}
                onChange={(e) => setMemo(e.target.value)}
                placeholder="Type any Stellar payment memo to classify inside Soroban WASM..."
                className="w-full resize-none rounded-md border border-[var(--border-strong)] bg-white px-3.5 py-2.5 text-[14px] leading-relaxed text-[var(--ink)] placeholder:text-[var(--ink-muted)]"
              />
            </div>

            {/* Primary Action Row */}
            <div className="mt-4 flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => handleClassify("simulate")}
                disabled={classifyBusy !== null}
                className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-[var(--border-strong)] bg-white px-4 py-2.5 text-[13px] font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--surface-subtle)] disabled:cursor-not-allowed disabled:opacity-55"
              >
                {classifyBusy === "simulate" ? (
                  <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
                ) : (
                  <Radio className="h-4 w-4 text-[var(--ink-secondary)]" strokeWidth={1.75} />
                )}
                <span>Simulate (Free Preview)</span>
              </button>

              <button
                type="button"
                onClick={() => handleClassify("onchain")}
                disabled={classifyBusy !== null}
                className="inline-flex cursor-pointer items-center gap-2 rounded-md bg-[var(--accent)] px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-55"
              >
                {classifyBusy === "onchain" ? (
                  <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
                ) : (
                  <Play className="h-4 w-4" strokeWidth={2} />
                )}
                <span>Run On-Chain (Stellar Testnet)</span>
              </button>

              {!wallet.funded && wallet.mode === "session" && (
                <span className="text-[11px] text-[var(--ink-muted)]">
                  Auto-funds Testnet Session Wallet via Friendbot on first run.
                </span>
              )}
            </div>

            {/* Live Progress or Error Feedback */}
            {classifyStatus && (
              <div className="mt-3 flex items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-2 text-[12px] text-[var(--ink-secondary)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" strokeWidth={2} />
                <span>{classifyStatus}</span>
              </div>
            )}

            {classifyError && (
              <div className="mt-3 rounded-md border border-[var(--phish-border)] bg-[var(--phish-bg)] px-3.5 py-2.5 text-[12px] text-[var(--phish-ink)]">
                {classifyError}
              </div>
            )}
          </div>

          {/* Right 5 Columns: Live Telemetry & Q10 Logit Spectrum */}
          <div className="flex flex-col justify-between bg-[#F6F4EE] p-5 lg:col-span-5">
            {classification ? (
              (() => {
                const style = verdictStyles(classification.result.label);
                const VerdictIcon = style.Icon;
                const classNames: Array<"SAFE" | "SPAM" | "PHISHING"> = [
                  "SAFE",
                  "SPAM",
                  "PHISHING",
                ];

                return (
                  <div className="space-y-4">
                    {/* Calibrated Verdict Plate */}
                    <div
                      className={`rounded-lg border p-4 ${style.border} ${style.bg}`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-center gap-2.5">
                          <VerdictIcon
                            className={`h-6 w-6 shrink-0 ${style.ink}`}
                            strokeWidth={2}
                          />
                          <div>
                            <div
                              className={`text-[24px] leading-none font-bold tracking-[-0.02em] ${style.ink}`}
                            >
                              {classification.result.label}
                            </div>
                            <div className={`mt-1 text-[12px] ${style.ink}`}>
                              {style.desc}
                            </div>
                          </div>
                        </div>

                        <div className="text-right">
                          <div
                            className={`font-mono-data text-[22px] leading-none font-semibold ${style.ink}`}
                          >
                            {classification.result.confidencePct.toFixed(2)}%
                          </div>
                          <div
                            className={`font-mono-data mt-1 text-[11px] opacity-85 ${style.ink}`}
                          >
                            {classification.result.confidenceBps} bps
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* 3-Bar Bipolar Q10 Logit Spectrum */}
                    <div>
                      <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-[var(--ink-secondary)]">
                        <span>Q10 Fixed-Point Logit Spectrum</span>
                        <span className="font-mono-data text-[var(--ink-muted)]">
                          scale: ±{maxAbsLogit.toLocaleString("en-US")}
                        </span>
                      </div>

                      <div className="space-y-2 rounded-md border border-[var(--border)] bg-white p-3">
                        {classNames.map((label, idx) => {
                          const val = classification.result.logits[idx];
                          const isWinner = classification.result.classId === idx;
                          const pct = Math.min(
                            50,
                            (Math.abs(val) / maxAbsLogit) * 50,
                          );
                          const isPos = val >= 0;
                          const barFill =
                            label === "SAFE"
                              ? "bg-[var(--safe-fill)]"
                              : label === "SPAM"
                                ? "bg-[var(--spam-fill)]"
                                : "bg-[var(--phish-fill)]";

                          return (
                            <div
                              key={label}
                              className="grid grid-cols-[72px_1fr_64px] items-center gap-2.5"
                            >
                              <span
                                className={`font-mono-data text-[11px] font-semibold ${
                                  isWinner
                                    ? "text-[var(--ink)]"
                                    : "text-[var(--ink-muted)]"
                                }`}
                              >
                                {label}
                              </span>

                              {/* Bipolar bar centered at 50% */}
                              <div className="relative h-4 overflow-hidden rounded-[3px] bg-[var(--chassis-well)]">
                                <div className="absolute top-0 bottom-0 left-1/2 w-px bg-[var(--border-strong)]" />
                                <div
                                  className={`absolute top-0.5 bottom-0.5 rounded-[2px] transition-all duration-300 ${
                                    isWinner ? barFill : "bg-[#9E998D]"
                                  }`}
                                  style={
                                    isPos
                                      ? { left: "50%", width: `${pct}%` }
                                      : { right: "50%", width: `${pct}%` }
                                  }
                                />
                              </div>

                              <span
                                className={`font-mono-data text-right text-[11px] ${
                                  isWinner
                                    ? "font-semibold text-[var(--ink)]"
                                    : "text-[var(--ink-muted)]"
                                }`}
                              >
                                {val >= 0 ? `+${val}` : val}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Proof Telemetry Strip */}
                    <div className="rounded-md border border-[var(--border)] bg-white px-3.5 py-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <span
                          className={`font-mono-data inline-flex items-center gap-1.5 font-semibold ${
                            classification.meta.mode === "onchain"
                              ? "text-[var(--safe-ink)]"
                              : "text-[var(--ink-secondary)]"
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              classification.meta.mode === "onchain"
                                ? "bg-[var(--safe-fill)]"
                                : "bg-[var(--ink-muted)]"
                            }`}
                          />
                          {classification.meta.mode === "onchain"
                            ? "CONFIRMED ON-CHAIN"
                            : "FREE RPC SIMULATION"}
                        </span>

                        {classification.meta.txHash ? (
                          <a
                            href={stellarExpertTxUrl(classification.meta.txHash)}
                            target="_blank"
                            rel="noreferrer"
                            className="font-mono-data inline-flex items-center gap-1 font-semibold text-[var(--accent)] hover:underline"
                          >
                            Stellar Expert ({truncateId(classification.meta.txHash, 5, 5)})
                            <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                          </a>
                        ) : (
                          <span className="font-mono-data text-[var(--ink-muted)]">
                            {classification.meta.elapsedMs} ms
                          </span>
                        )}
                      </div>

                      <div className="font-mono-data mt-2 grid grid-cols-2 gap-2 border-t border-[var(--border)] pt-2 text-[11px]">
                        <div>
                          <div className="text-[10px] text-[var(--ink-muted)]">
                            {classification.meta.mode === "onchain"
                              ? "FEE CHARGED"
                              : "EST. RESOURCE FEE"}
                          </div>
                          <div className="mt-0.5 font-medium text-[var(--ink)]">
                            {classification.meta.feeStroops
                              ? `${Number(classification.meta.feeStroops).toLocaleString("en-US")} stroops`
                              : "—"}
                          </div>
                          {classification.meta.feeXlm && (
                            <div className="text-[10px] text-[var(--ink-muted)]">
                              ~{classification.meta.feeXlm} XLM
                            </div>
                          )}
                        </div>
                        <div>
                          <div className="text-[10px] text-[var(--ink-muted)]">
                            STELLAR LEDGER
                          </div>
                          <div className="mt-0.5 font-medium text-[var(--ink)]">
                            {classification.meta.ledger
                              ? `#${classification.meta.ledger.toLocaleString("en-US")}`
                              : "—"}
                          </div>
                          <div className="text-[10px] text-[var(--ink-muted)]">
                            {classification.meta.elapsedMs} ms round-trip
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })()
            ) : (
              /* Crisp Instrument Standby Readout */
              <div className="flex h-full flex-col justify-between gap-4">
                <div>
                  <div className="text-[13px] font-semibold text-[var(--ink)]">
                    Inference Telemetry Ready
                  </div>
                  <p className="mt-1 text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                    Select any preset memo or type your own, then run a free Soroban RPC simulation
                    or submit a signed Stellar Testnet transaction to inspect raw Q10 logits and
                    exact stroop fees.
                  </p>
                </div>

                <div className="rounded-md border border-[var(--border)] bg-white p-3.5">
                  <div className="text-[11px] font-semibold text-[var(--ink-secondary)]">
                    On-Chain Cartridge #{config.bitguardCartridgeId} Metadata
                  </div>
                  <dl className="font-mono-data mt-2 space-y-1.5 text-[11px]">
                    <div className="flex justify-between gap-2">
                      <dt className="text-[var(--ink-muted)]">Status</dt>
                      <dd className="font-semibold text-[var(--safe-ink)]">
                        {cartridgeProbe.info?.finalized
                          ? "FINALIZED (SHA-256 VERIFIED)"
                          : cartridgeProbe.loading
                            ? "PROBING..."
                            : "UNVERIFIED"}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[var(--ink-muted)]">Weight Chunks</dt>
                      <dd className="text-[var(--ink)]">
                        {cartridgeProbe.info
                          ? `${cartridgeProbe.info.numChunks} × 52,736 B`
                          : "1 × 52,736 B"}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[var(--ink-muted)]">SHA-256 Digest</dt>
                      <dd className="text-[var(--ink)]">
                        {cartridgeProbe.info?.expectedHashHex
                          ? `${cartridgeProbe.info.expectedHashHex.slice(0, 14)}...`
                          : "—"}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[var(--ink-muted)]">Measured Fee</dt>
                      <dd className="text-[var(--ink)]">~17.3K – 19.9K stroops</dd>
                    </div>
                  </dl>
                </div>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* LOWER DECK: GuardedVault Composable Cross-Contract Scam Guard */}
      <section
        aria-label="GuardedVault Composable Cross-Contract Demo"
        className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface)]"
      >
        {/* Header + Synchronous 2-Contract Pipeline Diagram */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-5 py-3.5">
          <div>
            <h2 className="text-[16px] font-bold tracking-[-0.015em] text-[var(--ink)]">
              GuardedVault Cross-Contract Scam Guard
            </h2>
            <p className="mt-0.5 text-[12px] text-[var(--ink-secondary)]">
              Synchronous 2-contract Soroban enforcement — PHISHING memos atomically revert in
              consensus before any receipt state mutates.
            </p>
          </div>

          <div className="font-mono-data flex flex-wrap items-center gap-1.5 rounded-md border border-[var(--border)] bg-white px-2.5 py-1.5 text-[11px]">
            <span className="font-semibold text-[var(--ink)]">guarded-vault</span>
            <ArrowRight className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={2} />
            <span className="font-semibold text-[var(--ink)]">bitsoroban-engine</span>
            <ArrowRight className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={2} />
            <span className="text-[var(--phish-ink)]">REVERT #3 on PHISHING</span>
          </div>
        </div>

        <div className="grid grid-cols-1 divide-y divide-[var(--border)] lg:grid-cols-12 lg:divide-x lg:divide-y-0">
          {/* Left 7 Cols: Transfer Form */}
          <div className="p-5 lg:col-span-7">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="sm:col-span-2">
                <div className="mb-1 flex items-center justify-between">
                  <label
                    htmlFor="vault-recipient"
                    className="text-[12px] font-semibold text-[var(--ink-secondary)]"
                  >
                    Recipient Stellar Address
                  </label>
                  <button
                    type="button"
                    onClick={() => setRecipient(TESTNET_DEPLOYER_ADDRESS)}
                    className="cursor-pointer text-[11px] font-medium text-[var(--accent)] hover:underline"
                  >
                    Use Testnet Demo Addr
                  </button>
                </div>
                <input
                  id="vault-recipient"
                  type="text"
                  value={recipient}
                  onChange={(e) => setRecipient(e.target.value)}
                  className="font-mono-data w-full rounded-md border border-[var(--border-strong)] bg-white px-3 py-2 text-[12px] text-[var(--ink)]"
                />
              </div>

              <div>
                <label
                  htmlFor="vault-amount"
                  className="mb-1 block text-[12px] font-semibold text-[var(--ink-secondary)]"
                >
                  Amount (USDC)
                </label>
                <input
                  id="vault-amount"
                  type="number"
                  min="0.01"
                  step="any"
                  value={amountUsdc}
                  onChange={(e) => setAmountUsdc(e.target.value)}
                  className="font-mono-data w-full rounded-md border border-[var(--border-strong)] bg-white px-3 py-2 text-[12px] text-[var(--ink)]"
                />
              </div>
            </div>

            <div className="mt-3.5">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="vault-memo"
                  className="text-[12px] font-semibold text-[var(--ink-secondary)]"
                >
                  Transfer Memo (Screened Atomically On-Chain)
                </label>
                <div className="flex flex-wrap items-center gap-1.5">
                  {VAULT_QUICK_MEMOS.map((q) => (
                    <button
                      key={q.label}
                      type="button"
                      onClick={() => {
                        setVaultMemo(q.memo);
                        setAmountUsdc(q.amount);
                      }}
                      className="cursor-pointer rounded border border-[var(--border)] bg-white px-2 py-0.5 text-[11px] font-semibold text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink)]"
                    >
                      {q.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => setVaultMemo(memo)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--border)] bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink)]"
                  >
                    <Link2 className="h-3 w-3" strokeWidth={1.75} />
                    Sync from above
                  </button>
                </div>
              </div>
              <input
                id="vault-memo"
                type="text"
                value={vaultMemo}
                onChange={(e) => setVaultMemo(e.target.value)}
                className="w-full rounded-md border border-[var(--border-strong)] bg-white px-3 py-2 text-[13px] text-[var(--ink)]"
              />
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => handleVaultTransfer("simulate")}
                disabled={vaultBusy !== null}
                className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-[var(--border-strong)] bg-white px-3.5 py-2 text-[12px] font-semibold text-[var(--ink)] hover:bg-[var(--surface-subtle)] disabled:opacity-55"
              >
                {vaultBusy === "simulate" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                ) : (
                  <Radio className="h-3.5 w-3.5 text-[var(--ink-secondary)]" strokeWidth={1.75} />
                )}
                <span>Simulate Vault Call</span>
              </button>

              <button
                type="button"
                onClick={() => handleVaultTransfer("onchain")}
                disabled={vaultBusy !== null}
                className="inline-flex cursor-pointer items-center gap-2 rounded-md bg-[var(--ink)] px-4 py-2 text-[12px] font-semibold text-[#FAF9F5] transition-colors hover:bg-[#2C2B27] disabled:opacity-55"
              >
                {vaultBusy === "onchain" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                ) : (
                  <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent-bright)]" strokeWidth={2} />
                )}
                <span>Send via GuardedVault</span>
              </button>
            </div>

            {vaultStatus && (
              <div className="mt-3 flex items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-2 text-[12px] text-[var(--ink-secondary)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" strokeWidth={2} />
                <span>{vaultStatus}</span>
              </div>
            )}
          </div>

          {/* Right 5 Cols: Vault Execution Result / Atomic Revert Proof */}
          <div className="bg-[#F6F4EE] p-5 lg:col-span-5">
            {vaultOutcome?.kind === "receipt" ? (
              <div
                className={`rounded-lg border p-4 ${
                  vaultOutcome.receipt.spamFlagged
                    ? "border-[var(--spam-border)] bg-[var(--spam-bg)]"
                    : "border-[var(--safe-border)] bg-[var(--safe-bg)]"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {vaultOutcome.receipt.spamFlagged ? (
                      <AlertTriangle
                        className="h-5 w-5 text-[var(--spam-ink)]"
                        strokeWidth={2}
                      />
                    ) : (
                      <CheckCircle2
                        className="h-5 w-5 text-[var(--safe-ink)]"
                        strokeWidth={2}
                      />
                    )}
                    <div>
                      <div
                        className={`text-[15px] font-bold ${
                          vaultOutcome.receipt.spamFlagged
                            ? "text-[var(--spam-ink)]"
                            : "text-[var(--safe-ink)]"
                        }`}
                      >
                        {vaultOutcome.receipt.spamFlagged
                          ? "Recorded with SPAM Warning"
                          : "TransferRecorded On-Chain"}
                      </div>
                      <div
                        className={`font-mono-data text-[11px] ${
                          vaultOutcome.receipt.spamFlagged
                            ? "text-[var(--spam-ink)]"
                            : "text-[var(--safe-ink)]"
                        }`}
                      >
                        Receipt #{vaultOutcome.receipt.id.toString()} ·{" "}
                        {vaultOutcome.receipt.label} ({vaultOutcome.receipt.confidencePct.toFixed(2)}%)
                      </div>
                    </div>
                  </div>
                  <span className="font-mono-data rounded bg-white/80 px-2 py-0.5 text-[11px] font-semibold text-[var(--ink)]">
                    {vaultOutcome.meta.mode === "onchain" ? "CONFIRMED" : "SIMULATED"}
                  </span>
                </div>

                <dl className="font-mono-data mt-3 space-y-1.5 border-t border-black/10 pt-2.5 text-[11px] text-[var(--ink)]">
                  <div className="flex justify-between">
                    <dt className="text-[var(--ink-secondary)]">Amount</dt>
                    <dd className="font-semibold">{vaultOutcome.receipt.amountUsdc} USDC</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-[var(--ink-secondary)]">spam_flagged</dt>
                    <dd className="font-semibold">
                      {vaultOutcome.receipt.spamFlagged ? "true" : "false"}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-[var(--ink-secondary)]">Ledger / Fee</dt>
                    <dd>
                      #{vaultOutcome.meta.ledger ?? vaultOutcome.receipt.ledgerSequence}
                      {vaultOutcome.meta.feeStroops
                        ? ` · ${Number(vaultOutcome.meta.feeStroops).toLocaleString("en-US")} stroops`
                        : ""}
                    </dd>
                  </div>
                </dl>

                {vaultOutcome.meta.txHash && (
                  <a
                    href={stellarExpertTxUrl(vaultOutcome.meta.txHash)}
                    target="_blank"
                    rel="noreferrer"
                    className="font-mono-data mt-3 inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--accent)] hover:underline"
                  >
                    Inspect TransferRecorded Tx ({truncateId(vaultOutcome.meta.txHash, 6, 6)})
                    <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                  </a>
                )}
              </div>
            ) : vaultOutcome?.kind === "reverted" ? (
              <div className="rounded-lg border border-[var(--phish-border)] bg-[var(--phish-bg)] p-4">
                <div className="flex items-start gap-2.5">
                  <ShieldX
                    className="mt-0.5 h-6 w-6 shrink-0 text-[var(--phish-ink)]"
                    strokeWidth={2}
                  />
                  <div>
                    <div className="text-[15px] font-bold tracking-[-0.01em] text-[var(--phish-ink)]">
                      ATOMIC REVERT — BlockedPhishingMemo
                    </div>
                    <div className="font-mono-data mt-1 inline-block rounded bg-white/85 px-2 py-0.5 text-[11px] font-semibold text-[var(--phish-ink)]">
                      Error(Contract, #3) · VaultError::BlockedPhishingMemo
                    </div>
                  </div>
                </div>

                <p className="mt-3 text-[12px] leading-relaxed text-[var(--phish-ink)]">
                  <span className="font-mono-data font-semibold">guarded-vault</span> synchronously
                  invoked <span className="font-mono-data font-semibold">bitsoroban-engine</span>{" "}
                  inside Soroban execution. BitGuard classified the memo as{" "}
                  <span className="font-semibold">PHISHING</span>, causing the contract to abort
                  atomically with zero state writes and zero receipts recorded.
                </p>

                <div className="font-mono-data mt-3 rounded border border-[var(--phish-border)] bg-white/75 px-2.5 py-2 text-[11px] text-[var(--phish-ink)]">
                  Blocked memo: &ldquo;{vaultOutcome.memo}&rdquo;
                </div>
              </div>
            ) : vaultOutcome?.kind === "error" ? (
              <div className="rounded-lg border border-[var(--phish-border)] bg-[var(--phish-bg)] p-4 text-[12px] text-[var(--phish-ink)]">
                {vaultOutcome.message}
              </div>
            ) : (
              <div className="flex h-full flex-col justify-between gap-3">
                <div>
                  <div className="text-[13px] font-semibold text-[var(--ink)]">
                    Composable DeFi Guardrail
                  </div>
                  <p className="mt-1 text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                    Unlike off-chain AI APIs or delayed oracles, any Stellar smart contract can call{" "}
                    <span className="font-mono-data text-[11px] text-[var(--ink)]">
                      BitSorobanEngine::classify
                    </span>{" "}
                    synchronously inside the same atomic transaction.
                  </p>
                </div>

                <div className="grid grid-cols-3 gap-2 text-center">
                  <div className="rounded border border-[var(--safe-border)] bg-[var(--safe-bg)] px-2 py-2">
                    <div className="font-mono-data text-[11px] font-semibold text-[var(--safe-ink)]">
                      SAFE
                    </div>
                    <div className="mt-0.5 text-[10px] text-[var(--safe-ink)]">Records receipt</div>
                  </div>
                  <div className="rounded border border-[var(--spam-border)] bg-[var(--spam-bg)] px-2 py-2">
                    <div className="font-mono-data text-[11px] font-semibold text-[var(--spam-ink)]">
                      SPAM
                    </div>
                    <div className="mt-0.5 text-[10px] text-[var(--spam-ink)]">Flags warning</div>
                  </div>
                  <div className="rounded border border-[var(--phish-border)] bg-[var(--phish-bg)] px-2 py-2">
                    <div className="font-mono-data text-[11px] font-semibold text-[var(--phish-ink)]">
                      PHISHING
                    </div>
                    <div className="mt-0.5 text-[10px] text-[var(--phish-ink)]">Reverts #3</div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
