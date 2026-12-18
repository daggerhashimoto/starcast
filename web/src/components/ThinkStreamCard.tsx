import { useState } from "react";
import { Brain, ChevronDown, ChevronRight } from "lucide-react";

interface ThinkStreamCardProps {
  title: string;
  thinking?: string;
  answer: string;
  tokensGenerated: number;
  elapsedMs: number;
  traceMs?: number;
  statusPill: {
    label: string;
    tone: "safe" | "danger" | "accent" | "neutral";
  };
  verdictPill?: {
    label: string;
    approve: boolean;
  } | null;
  defaultThinkOpen?: boolean;
}

export function ThinkStreamCard({
  title,
  thinking,
  answer,
  tokensGenerated,
  elapsedMs,
  traceMs,
  statusPill,
  verdictPill,
  defaultThinkOpen = true,
}: ThinkStreamCardProps) {
  const [thinkOpen, setThinkOpen] = useState(defaultThinkOpen);
  const cleanThinking = (thinking ?? "").trim();

  const statusToneClass =
    statusPill.tone === "danger"
      ? "bg-[var(--phish-bg)] text-[var(--phish-ink)]"
      : statusPill.tone === "safe"
        ? "bg-[var(--safe-bg)] text-[var(--safe-ink)]"
        : statusPill.tone === "accent"
          ? "bg-[var(--accent-tint)] text-[var(--accent)]"
          : "bg-[var(--surface-subtle)] text-[var(--ink-secondary)]";

  return (
    <div className="overflow-hidden rounded-lg border border-[var(--border)] bg-white">
      {/* Header Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[12px] font-bold text-[var(--ink)]">{title}</span>
          <span
            className={`font-mono-data rounded px-1.5 py-0.5 text-[10px] font-semibold ${statusToneClass}`}
          >
            {statusPill.label}
          </span>
          {verdictPill && (
            <span
              className={`font-mono-data rounded px-1.5 py-0.5 text-[10px] font-bold ${
                verdictPill.approve
                  ? "bg-[var(--safe-fill)] text-white"
                  : "bg-[var(--phish-fill)] text-white"
              }`}
            >
              {verdictPill.label}
            </span>
          )}
        </div>
        <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
          {tokensGenerated} tok · {(elapsedMs / 1000).toFixed(2)}s
          {traceMs !== undefined ? ` (P2 trace ${(traceMs / 1000).toFixed(2)}s)` : ""}
        </span>
      </div>

      {/* Collapsible <think> Chain-of-Thought Stream */}
      {cleanThinking.length > 0 && (
        <div className="border-b border-[var(--border)] bg-[#1A1A17] text-[#E6E2D8]">
          <button
            type="button"
            onClick={() => setThinkOpen((prev) => !prev)}
            aria-expanded={thinkOpen}
            className="flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-2 text-left transition-colors hover:bg-[#23231F]"
          >
            <span className="font-mono-data inline-flex items-center gap-1.5 text-[10.5px] font-semibold tracking-[0.04em] text-[var(--accent-bright)]">
              <Brain className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
              <span>&lt;think&gt; CHAIN-OF-THOUGHT REASONING</span>
            </span>
            <span className="font-mono-data inline-flex items-center gap-1.5 text-[10px] text-[#9A968A]">
              <span>{cleanThinking.length.toLocaleString("en-US")} chars</span>
              {thinkOpen ? (
                <ChevronDown className="h-3.5 w-3.5" strokeWidth={2} />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" strokeWidth={2} />
              )}
            </span>
          </button>

          {thinkOpen && (
            <div className="font-mono-data max-h-56 overflow-y-auto border-t border-[#2D2C27] bg-[#141412] px-4 py-3 text-[11.5px] leading-[1.6] whitespace-pre-wrap text-[#C9C5B9]">
              {cleanThinking}
            </div>
          )}
        </div>
      )}

      {/* Final Answer */}
      <div className="p-4">
        {cleanThinking.length > 0 && (
          <div className="font-mono-data mb-1.5 text-[10px] font-semibold tracking-[0.05em] text-[var(--ink-muted)] uppercase">
            FINAL ANSWER
          </div>
        )}
        <p className="whitespace-pre-wrap text-[13.5px] leading-[1.65] text-[var(--ink)]">
          {answer}
        </p>
      </div>
    </div>
  );
}
