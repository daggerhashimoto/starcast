import type { ReactNode } from "react";
import { useMemo } from "react";
import { ExternalLink } from "lucide-react";
import {
  formatStroopsToXlm,
  stellarExpertTxUrl,
  truncateId,
} from "../config/contracts";
import type {
  BisectRoundLog,
  OpmlDisputeState,
  OpmlFraudVerdict,
} from "../types/soroban";

interface BisectionRadarProps {
  title?: string;
  subtitle?: string;
  numLayers: number;
  dModel: number;
  tamperMode?: boolean;
  tamperLayer?: number;
  dispute: OpmlDisputeState | null;
  verdict: OpmlFraudVerdict | null;
  bracketHistory: Array<{ lo: number; hi: number }>;
  roundLogs: BisectRoundLog[];
  controls?: ReactNode;
}

export function BisectionRadar({
  title,
  subtitle,
  numLayers,
  dModel,
  tamperMode = false,
  tamperLayer = -1,
  dispute,
  verdict,
  bracketHistory,
  roundLogs,
  controls,
}: BisectionRadarProps) {
  const safeLayers = Math.max(1, numLayers);
  let totalRounds = Math.max(1, Math.ceil(Math.log2(safeLayers)));
  // Non-power-of-two trees have paths of different lengths (e.g. L29 takes five).
  if (tamperMode && tamperLayer >= 0 && tamperLayer < safeLayers) {
    let lo = 0, hi = safeLayers - 1;
    totalRounds = 0;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (tamperLayer <= mid) hi = mid;
      else lo = mid + 1;
      totalRounds++;
    }
  }
  const layerIndices = useMemo(
    () => Array.from({ length: safeLayers }, (_, i) => i),
    [safeLayers],
  );

  const activeMidIdx = useMemo(() => {
    if (!dispute || dispute.lo >= dispute.hi) return null;
    return dispute.awaitingChallenger
      ? dispute.pendingMidIdx
      : Math.floor((dispute.lo + dispute.hi) / 2);
  }, [dispute]);

  const cumulativeFeeStroops = useMemo(() => {
    return roundLogs.reduce((acc, item) => {
      if (!item.feeStroops) return acc;
      try {
        return acc + BigInt(item.feeStroops);
      } catch {
        return acc;
      }
    }, 0n);
  }, [roundLogs]);

  const gridClass =
    safeLayers === 64
      ? "grid grid-cols-4 gap-1.5 sm:grid-cols-8"
      : safeLayers <= 32
        ? "grid grid-cols-6 gap-1.5 sm:grid-cols-10 md:grid-cols-[repeat(15,minmax(0,1fr))]"
        : "grid grid-cols-4 gap-1.5 sm:grid-cols-8";

  return (
    <section
      aria-label={`${safeLayers}-Layer Poseidon2 Interactive Bisection Radar`}
      className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-5 py-3.5">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[16px] font-bold tracking-[-0.015em] text-[var(--ink)]">
              {title ?? `${safeLayers}-Layer Poseidon2 Interactive Bisection Radar`}
            </h2>
            {dispute ? (
              <span className="font-mono-data rounded border border-[var(--accent-border)] bg-[var(--accent-tint)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent)]">
                {dispute.lo === dispute.hi
                  ? `CONVERGED IN ${dispute.round} ROUNDS → L${String(dispute.lo).padStart(2, "0")}`
                  : `ROUND ${dispute.round}/${totalRounds} · [L${String(dispute.lo).padStart(2, "0")}..L${String(dispute.hi).padStart(2, "0")}]`}
              </span>
            ) : (
              <span className="font-mono-data rounded border border-[var(--border)] bg-white px-2 py-0.5 text-[11px] text-[var(--ink-muted)]">
                {totalRounds} ROUNDS
              </span>
            )}
          </div>
          <p className="mt-0.5 text-[12px] text-[var(--ink-secondary)]">
            {subtitle ??
              `Pinpoints the exact divergent transformer layer across ${safeLayers} layers on Stellar Testnet before verifying 3 Protocol 25 BN254 Poseidon2 Merkle proofs + ${dModel.toLocaleString("en-US")}-weight single-row math natively in Soroban WASM.`}
          </p>
        </div>

        {/* Radar Legend */}
        <div className="font-mono-data flex flex-wrap items-center gap-3 text-[10.5px] text-[var(--ink-secondary)]">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-[2px] border border-[var(--safe-border)] bg-[var(--safe-bg)]" />
            Agreed (&lt; lo)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-[2px] border border-[var(--accent)] bg-[var(--accent-tint)]" />
            Active [lo..hi]
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-[2px] bg-[var(--phish-fill)]" />
            Pinpointed Fraud
          </span>
        </div>
      </div>

      <div className="p-5">
        {/* Narrowing Interval Breadcrumb Trail */}
        {bracketHistory.length > 0 && (
          <div className="mb-3.5 flex flex-wrap items-center gap-1.5">
            <span className="font-mono-data mr-1 text-[10.5px] font-semibold text-[var(--ink-muted)]">
              INTERVAL PATH:
            </span>
            {bracketHistory.map((step, idx) => {
              const isLast = idx === bracketHistory.length - 1;
              const converged = step.lo === step.hi;
              return (
                <div
                  key={`${step.lo}-${step.hi}-${idx}`}
                  className="flex items-center gap-1.5"
                >
                  {idx > 0 && (
                    <span className="font-mono-data text-[11px] text-[var(--border-strong)]">
                      →
                    </span>
                  )}
                  <span
                    className={`font-mono-data rounded px-2 py-0.5 text-[11px] font-semibold ${
                      converged
                        ? verdict?.fraudProven === false
                          ? "bg-[var(--safe-fill)] text-white"
                          : "bg-[var(--phish-fill)] text-white"
                        : isLast
                          ? "border border-[var(--accent)] bg-[var(--accent-tint)] text-[var(--accent)]"
                          : "border border-[var(--border)] bg-white text-[var(--ink-secondary)]"
                    }`}
                  >
                    {converged
                      ? `L${String(step.lo).padStart(2, "0")}`
                      : `[${step.lo}..${step.hi}]`}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {/* Dynamic N-Cell Layer Trace Grid (8×8 for 64 layers) */}
        <div
          className={gridClass}
          role="list"
          aria-label={`${safeLayers} Transformer Layers`}
        >
          {layerIndices.map((idx) => {
            const label = `L${String(idx).padStart(2, "0")}`;
            const isTamperedTarget = tamperMode && tamperLayer === idx;
            const isConvergedHere =
              dispute !== null && dispute.lo === dispute.hi && dispute.lo === idx;
            const isAgreedLeft = dispute !== null && idx < dispute.lo;
            const isPrunedRight = dispute !== null && idx > dispute.hi;
            const isInBracket =
              dispute !== null &&
              dispute.lo < dispute.hi &&
              idx >= dispute.lo &&
              idx <= dispute.hi;
            const isMid = activeMidIdx === idx;

            let cellClass =
              "border-[var(--border)] bg-white text-[var(--ink-secondary)]";
            let subTag = "";

            if (isConvergedHere) {
              if (verdict?.fraudProven === false) {
                cellClass =
                  "border-[var(--safe-fill)] bg-[var(--safe-fill)] text-white shadow-[0_0_0_2px_rgba(18,128,86,0.25)]";
                subTag = "OK";
              } else {
                cellClass =
                  "border-[var(--phish-fill)] bg-[var(--phish-fill)] text-white shadow-[0_0_0_2px_rgba(201,37,54,0.28)]";
                subTag = verdict?.fraudProven ? "SLASH" : "PIN";
              }
            } else if (isMid) {
              cellClass =
                "border-[var(--accent)] bg-[var(--accent)] text-white font-bold";
              subTag = "MID";
            } else if (isInBracket) {
              cellClass =
                "border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent)] font-semibold";
            } else if (isAgreedLeft) {
              cellClass =
                "border-[var(--safe-border)] bg-[var(--safe-bg)] text-[var(--safe-ink)]";
              subTag = "✓";
            } else if (isPrunedRight) {
              cellClass =
                "border-[#DFDBD0] bg-[var(--chassis-well)] text-[#9A9589] opacity-65";
            } else if (isTamperedTarget) {
              cellClass =
                "border-dashed border-[var(--phish-fill)] bg-[var(--phish-bg)] text-[var(--phish-ink)] font-semibold";
              subTag = "BUG";
            }

            return (
              <div
                key={idx}
                role="listitem"
                title={
                  isConvergedHere
                    ? `${label} — Converged dispute layer`
                    : isAgreedLeft
                      ? `${label} — Challenger agreed (honest prefix)`
                      : isMid
                        ? `${label} — Active bisection midpoint`
                        : isInBracket
                          ? `${label} — Inside active search bracket [${dispute?.lo}..${dispute?.hi}]`
                          : isTamperedTarget
                            ? `${label} — Forged layer target`
                            : label
                }
                className={`font-mono-data flex flex-col items-center justify-center rounded-[5px] border py-1.5 text-[11px] transition-all duration-200 ${cellClass}`}
              >
                <span>{label}</span>
                <span className="mt-0.5 h-3 text-[8.5px] leading-3 tracking-[0.04em]">
                  {subTag || "\u00A0"}
                </span>
              </div>
            );
          })}
        </div>

        {/* Dispute / Settlement Control Bar */}
        {controls && (
          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] pt-4">
            {controls}
          </div>
        )}

        {/* Live Step-by-Step Bisection Transaction Feed */}
        {roundLogs.length > 0 && (
          <div className="mt-4 overflow-hidden rounded-lg border border-[var(--border)] bg-white">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-3.5 py-2">
              <span className="font-mono-data text-[11px] font-semibold text-[var(--ink-secondary)]">
                LIVE STELLAR TESTNET DISPUTE LOG ({roundLogs.length} TXS)
              </span>
              <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                Cumulative fees: {cumulativeFeeStroops.toLocaleString("en-US")} stroops (
                {formatStroopsToXlm(cumulativeFeeStroops)} XLM)
              </span>
            </div>
            <div className="max-h-64 divide-y divide-[var(--border)] overflow-y-auto">
              {roundLogs.map((log, idx) => (
                <div
                  key={log.id}
                  className="font-mono-data flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-[11px]"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <span className="w-6 shrink-0 text-[var(--ink-muted)]">
                      #{idx + 1}
                    </span>
                    <span
                      className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                        log.stepType === "resolve_single_row_fraud"
                          ? "bg-[var(--ink)] text-[#FAF9F5]"
                          : log.stepType === "challenger_select_half"
                            ? log.agreesWithMid
                              ? "bg-[var(--safe-bg)] text-[var(--safe-ink)]"
                              : "bg-[var(--phish-bg)] text-[var(--phish-ink)]"
                            : log.stepType === "finalize_honest"
                              ? "bg-[var(--safe-bg)] text-[var(--safe-ink)]"
                              : "bg-[var(--surface-subtle)] text-[var(--ink)]"
                      }`}
                    >
                      {log.label}
                    </span>
                    <span className="truncate text-[var(--ink-secondary)]">
                      {log.detail}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-3 text-[10.5px]">
                    {log.feeStroops && (
                      <span className="text-[var(--ink-muted)]">
                        {Number(log.feeStroops).toLocaleString("en-US")} stroops
                      </span>
                    )}
                    {log.txHash && (
                      <a
                        href={stellarExpertTxUrl(log.txHash)}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-semibold text-[var(--accent)] hover:underline"
                      >
                        {truncateId(log.txHash, 5, 5)}
                        <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                      </a>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
