import { Cpu, Scale, ShieldCheck, Sparkles } from "lucide-react";
import type { CartridgeProbeState, OpmlProbeState } from "../types/soroban";

export type CartridgeSlot = "bitguard" | "tinystory" | "bitnet2b";

interface CartridgeBayProps {
  activeSlot: CartridgeSlot;
  onSelectSlot: (slot: CartridgeSlot) => void;
  bitguardId: number;
  tinystoryId: number;
  bitguardProbe: CartridgeProbeState;
  tinystoryProbe: CartridgeProbeState;
  opmlProbe: OpmlProbeState;
}

function ProbeStatusBadge({
  probe,
  fallbackText,
}: {
  probe: CartridgeProbeState;
  fallbackText: string;
}) {
  if (probe.loading && !probe.checked) {
    return (
      <span className="font-mono-data inline-flex items-center gap-1.5 rounded border border-[var(--border)] bg-[var(--surface-subtle)] px-2 py-0.5 text-[10px] text-[var(--ink-muted)]">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--ink-muted)]" />
        PROBING
      </span>
    );
  }
  if (probe.info?.finalized) {
    return (
      <span className="font-mono-data inline-flex items-center gap-1.5 rounded border border-[var(--safe-border)] bg-[var(--safe-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--safe-ink)]">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--safe-fill)]" />
        ON-CHAIN
      </span>
    );
  }
  if (probe.info && !probe.info.finalized) {
    return (
      <span className="font-mono-data inline-flex items-center gap-1.5 rounded border border-[var(--spam-border)] bg-[var(--spam-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--spam-ink)]">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--spam-fill)]" />
        UNFINALIZED
      </span>
    );
  }
  return (
    <span className="font-mono-data inline-flex items-center gap-1.5 rounded border border-[var(--spam-border)] bg-[var(--spam-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--spam-ink)]">
      <span className="h-1.5 w-1.5 rounded-full bg-[var(--spam-fill)]" />
      {fallbackText}
    </span>
  );
}

function formatGpuBadge(device?: string | null): string {
  if (!device) return "GPU";
  const paren = device.match(/\(([^)]+)\)/);
  if (paren?.[1]) return paren[1].trim().toUpperCase();
  return device.trim().toUpperCase();
}

function OpmlDualStatusBadge({
  opmlProbe,
  seated,
}: {
  opmlProbe: OpmlProbeState;
  seated: boolean;
}) {
  const judgeOk = Boolean(opmlProbe.judgeConfig);
  const workerOk = Boolean(opmlProbe.workerHealth?.ready);
  const probing =
    (opmlProbe.judgeLoading && !opmlProbe.judgeChecked) ||
    (opmlProbe.workerLoading && !opmlProbe.workerChecked);

  if (probing) {
    return (
      <span
        className={`font-mono-data inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[10px] ${
          seated
            ? "border-[#3B3933] bg-[#242420] text-[#B4B0A4]"
            : "border-[#43413A] bg-[#22221E] text-[#A8A498]"
        }`}
      >
        <span className="h-1.5 w-1.5 rounded-full bg-[#8E8A7E]" />
        PROBING BUS
      </span>
    );
  }

  if (judgeOk && workerOk) {
    return (
      <span className="font-mono-data inline-flex items-center gap-1.5 rounded border border-[#1E5E43] bg-[#122D21] px-2 py-0.5 text-[10px] font-semibold text-[#6EE7B7]">
        <span className="h-1.5 w-1.5 rounded-full bg-[#24B47E]" />
        LIVE · {formatGpuBadge(opmlProbe.workerHealth?.device)}
      </span>
    );
  }

  if (judgeOk && !workerOk) {
    return (
      <span className="font-mono-data inline-flex items-center gap-1.5 rounded border border-[#6E4916] bg-[#2E210E] px-2 py-0.5 text-[10px] font-semibold text-[#F6C87A]">
        <span className="h-1.5 w-1.5 rounded-full bg-[#24B47E]" />
        <span className="h-1.5 w-1.5 rounded-full bg-[#E89B2D]" />
        P25 ROOT · GPU OFF
      </span>
    );
  }

  return (
    <span className="font-mono-data inline-flex items-center gap-1.5 rounded border border-[#6B262E] bg-[#2D1417] px-2 py-0.5 text-[10px] font-semibold text-[#F9B4BC]">
      <span className="h-1.5 w-1.5 rounded-full bg-[#E04F5F]" />
      OFFLINE
    </span>
  );
}

/** Precision edge-connector contact pins drawn in clean SVG geometry */
function ContactPinStrip({
  seated,
  variant = "native",
}: {
  seated: boolean;
  variant?: "native" | "expansion";
}) {
  if (variant === "expansion") {
    return (
      <div
        className={`mt-3 flex items-center justify-between border-t pt-2.5 ${
          seated ? "border-[#4D3428]" : "border-[#32312C]"
        }`}
      >
        <svg
          width="112"
          height="8"
          viewBox="0 0 112 8"
          fill="none"
          aria-hidden="true"
        >
          {[0, 9, 18, 27, 36, 45, 58, 67, 76, 85, 94, 103].map((x) => (
            <rect
              key={x}
              x={x}
              y="1"
              width="5"
              height="6"
              rx="1"
              fill={seated ? "#EB5B2E" : "#706C62"}
              fillOpacity={seated ? "0.95" : "0.65"}
            />
          ))}
        </svg>
        <span
          className={`font-mono-data text-[10px] font-semibold tracking-[0.05em] uppercase ${
            seated ? "text-[var(--accent-bright)]" : "text-[#9A968A]"
          }`}
        >
          {seated ? "SEATED · OPML BUS" : "CLICK TO SEAT"}
        </span>
      </div>
    );
  }

  return (
    <div
      className={`mt-3 flex items-center justify-between border-t pt-2.5 ${
        seated ? "border-[var(--accent-border)]" : "border-[var(--border)]"
      }`}
    >
      <svg
        width="88"
        height="8"
        viewBox="0 0 88 8"
        fill="none"
        aria-hidden="true"
      >
        {[0, 10, 20, 30, 40, 50, 60, 70, 80].map((x) => (
          <rect
            key={x}
            x={x}
            y="1"
            width="6"
            height="6"
            rx="1"
            fill={seated ? "#C84018" : "#B8B2A4"}
            fillOpacity={seated ? "0.85" : "0.6"}
          />
        ))}
      </svg>
      <span
        className={`font-mono-data text-[10px] font-semibold tracking-[0.05em] uppercase ${
          seated ? "text-[var(--accent)]" : "text-[var(--ink-muted)]"
        }`}
      >
        {seated ? "SEATED · ACTIVE" : "CLICK TO SEAT"}
      </span>
    </div>
  );
}

export function CartridgeBay({
  activeSlot,
  onSelectSlot,
  bitguardId,
  tinystoryId,
  bitguardProbe,
  tinystoryProbe,
  opmlProbe,
}: CartridgeBayProps) {
  const opmlSeated = activeSlot === "bitnet2b";
  const opmlRootShort = opmlProbe.judgeConfig?.modelWeightsRootHex
    ? `${opmlProbe.judgeConfig.modelWeightsRootHex.slice(0, 8)}...`
    : null;

  return (
    <section
      aria-label="Neural Cartridge Bay"
      className="rounded-[10px] border border-[var(--border)] bg-[var(--chassis-well)] p-3"
    >
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex items-center gap-2 text-[12px] font-semibold text-[var(--ink-secondary)]">
          <Cpu className="h-4 w-4 text-[var(--ink)]" strokeWidth={1.75} />
          <span>On-Chain Cartridge Bay</span>
          <span className="text-[var(--border-strong)]">/</span>
          <span className="font-normal text-[var(--ink-muted)]">
            3-tier architecture: Native Soroban WASM (Slots 01–02) → 32B Protocol 25 Poseidon2 OpML &amp; AI Arbiter (Slot 03)
          </span>
        </div>
        <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
          wasm32v1-none · 0 floats
        </span>
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        {/* Cartridge Slot 01 — BitGuard */}
        <button
          type="button"
          onClick={() => onSelectSlot("bitguard")}
          aria-pressed={activeSlot === "bitguard"}
          className={`group flex cursor-pointer flex-col justify-between rounded-[8px] border p-4 text-left transition-colors ${
            activeSlot === "bitguard"
              ? "border-[var(--accent)] bg-[var(--surface)]"
              : "border-[var(--border)] bg-[#ECE9E0] hover:border-[var(--border-strong)] hover:bg-[var(--surface-subtle)]"
          }`}
        >
          <div>
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex items-center gap-2">
                <span
                  className={`font-mono-data inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                    activeSlot === "bitguard"
                      ? "bg-[var(--accent)] text-white"
                      : "bg-[#DAD5C9] text-[var(--ink-secondary)]"
                  }`}
                >
                  <ShieldCheck className="h-3 w-3" strokeWidth={2} />
                  SLOT 0{bitguardId}
                </span>
                <span className="text-[16px] font-bold tracking-[-0.02em] text-[var(--ink)]">
                  BITGUARD
                </span>
              </div>
              <ProbeStatusBadge probe={bitguardProbe} fallbackText="NOT REG" />
            </div>

            <div className="font-mono-data mt-2 text-[10px] font-semibold tracking-[0.03em] text-[var(--ink-muted)]">
              133.6K · 100% NATIVE · 1-TX GUARD
            </div>

            <p className="mt-1.5 text-[12.5px] leading-snug text-[var(--ink-secondary)]">
              1-tx Stellar memo classifier (
              <span className="font-mono-data text-[11.5px] text-[var(--safe-ink)]">SAFE</span> /{" "}
              <span className="font-mono-data text-[11.5px] text-[var(--spam-ink)]">SPAM</span> /{" "}
              <span className="font-mono-data text-[11.5px] text-[var(--phish-ink)]">PHISH</span>)
              with composable{" "}
              <span className="font-mono-data text-[11.5px] text-[var(--ink)]">GuardedVault</span>{" "}
              atomic revert.
            </p>
          </div>

          <div>
            <div className="font-mono-data mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-[var(--ink-muted)]">
              <span>57.1 KiB</span>
              <span className="text-[var(--border-strong)]">·</span>
              <span>3L d=64</span>
              <span className="text-[var(--border-strong)]">·</span>
              <span className="text-[var(--ink-secondary)]">95.92% test acc</span>
            </div>

            <ContactPinStrip seated={activeSlot === "bitguard"} />
          </div>
        </button>

        {/* Cartridge Slot 02 — TinyStory */}
        <button
          type="button"
          onClick={() => onSelectSlot("tinystory")}
          aria-pressed={activeSlot === "tinystory"}
          className={`group flex cursor-pointer flex-col justify-between rounded-[8px] border p-4 text-left transition-colors ${
            activeSlot === "tinystory"
              ? "border-[var(--accent)] bg-[var(--surface)]"
              : "border-[var(--border)] bg-[#ECE9E0] hover:border-[var(--border-strong)] hover:bg-[var(--surface-subtle)]"
          }`}
        >
          <div>
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex items-center gap-2">
                <span
                  className={`font-mono-data inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                    activeSlot === "tinystory"
                      ? "bg-[var(--accent)] text-white"
                      : "bg-[#DAD5C9] text-[var(--ink-secondary)]"
                  }`}
                >
                  <Sparkles className="h-3 w-3" strokeWidth={2} />
                  SLOT 0{tinystoryId}
                </span>
                <span className="text-[16px] font-bold tracking-[-0.02em] text-[var(--ink)]">
                  TINYSTORY
                </span>
              </div>
              <ProbeStatusBadge probe={tinystoryProbe} fallbackText="AWAITING V2" />
            </div>

            <div className="font-mono-data mt-2 text-[10px] font-semibold tracking-[0.03em] text-[var(--ink-muted)]">
              400K · 100% NATIVE · KV-CACHE LLM
            </div>

            <p className="mt-1.5 text-[12.5px] leading-snug text-[var(--ink-secondary)]">
              Autoregressive causal mini-LLM with on-chain INT8 KV-cache in Temporary storage and
              deterministic integer top-k sampling.
            </p>
          </div>

          <div>
            <div className="font-mono-data mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-[var(--ink-muted)]">
              <span>117.5 KiB</span>
              <span className="text-[var(--border-strong)]">·</span>
              <span>4L d=96</span>
              <span className="text-[var(--border-strong)]">·</span>
              <span className="text-[var(--ink-secondary)]">1 token / tx</span>
            </div>

            <ContactPinStrip seated={activeSlot === "tinystory"} />
          </div>
        </button>

        {/* Cartridge Slot 03 — DeepSeek-R1-32B (V4 Frontier Protocol 25 Poseidon2 OpML + AI Arbiter) */}
        <button
          type="button"
          onClick={() => onSelectSlot("bitnet2b")}
          aria-pressed={opmlSeated}
          className={`group flex cursor-pointer flex-col justify-between rounded-[8px] border p-4 text-left transition-colors ${
            opmlSeated
              ? "border-[var(--accent-bright)] bg-[#1A1A17] text-[#F5F3ED] shadow-[0_0_0_1px_rgba(235,91,46,0.35)]"
              : "border-[#383630] bg-[#22221E] text-[#E8E4DA] hover:border-[#555248] hover:bg-[#1D1D1A]"
          }`}
        >
          <div>
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex items-center gap-2">
                <span
                  className={`font-mono-data inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                    opmlSeated
                      ? "bg-[var(--accent-bright)] text-white"
                      : "bg-[#33322C] text-[#D8D4C9]"
                  }`}
                >
                  <Scale className="h-3 w-3" strokeWidth={2} />
                  SLOT 03
                </span>
                <span className="text-[16px] font-bold tracking-[-0.02em] text-[#FAF9F5]">
                  DEEPSEEK-R1-32B
                </span>
              </div>
              <OpmlDualStatusBadge opmlProbe={opmlProbe} seated={opmlSeated} />
            </div>

            <div className="font-mono-data mt-2 text-[10px] font-semibold tracking-[0.03em] text-[var(--accent-bright)]">
              32B · PROTOCOL 25 POSEIDON2 · OPML + AI ARBITER
            </div>

            <p className="mt-1.5 text-[12.5px] leading-snug text-[#C7C3B8]">
              Frontier{" "}
              <span className="font-mono-data text-[11.5px] text-[#FAF9F5]">
                DeepSeek-R1-32B
              </span>{" "}
              with 6-round BN254 Poseidon2 bisection, native INT8 WASM slashing &amp;{" "}
              <span className="font-mono-data text-[11.5px] text-[#6EE7B7]">ai-arbiter</span>{" "}
              autonomous escrow.
            </p>
          </div>

          <div>
            <div className="font-mono-data mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-[#9A968A]">
              <span>
                {opmlProbe.judgeConfig?.numLayers ?? 64}L d={opmlProbe.judgeConfig?.dModel ?? 5120}
              </span>
              <span className="text-[#4F4D46]">·</span>
              <span>36.9M CPU P25</span>
              {opmlRootShort && (
                <>
                  <span className="text-[#4F4D46]">·</span>
                  <span className="text-[#6EE7B7]">p2 {opmlRootShort}</span>
                </>
              )}
            </div>

            <ContactPinStrip seated={opmlSeated} variant="expansion" />
          </div>
        </button>
      </div>
    </section>
  );
}
