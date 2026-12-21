import "../index.css";
import { useState } from "react";
import {
  Archive,
  ExternalLink,
  Scale,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { stellarLabContractUrl, truncateId } from "../config/contracts";
import type {
  CartridgeProbeState,
  ContractConfig,
  OpmlProbeState,
  TxLogEntry,
  WalletSigner,
  WalletState,
} from "../types/soroban";
import { BitGuardWorkbench } from "./BitGuardWorkbench";
import { BitNet2BWorkbench } from "./BitNet2BWorkbench";
import { TinyStoryWorkbench } from "./TinyStoryWorkbench";

export type ArchivedExperimentSlot = "bitguard" | "tinystory" | "arbiter";

interface ArchivedRdViewProps {
  config: ContractConfig;
  wallet: WalletState;
  bitguardProbe: CartridgeProbeState;
  tinystoryProbe: CartridgeProbeState;
  opmlProbe: OpmlProbeState;
  getSignerOrAutoFund: (onStatus?: (msg: string) => void) => Promise<WalletSigner>;
  onBalanceRefresh: () => void;
  onLogTx: (entry: TxLogEntry) => void;
  onReprobeOpml: () => void;
  onOpenConfig: () => void;
}

const ARCHIVED_META: Record<
  ArchivedExperimentSlot,
  {
    code: string;
    title: string;
    proved: string;
    whyDeprecated: string;
  }
> = {
  bitguard: {
    code: "SLOT 01",
    title: "BitGuard-133K + GuardedVault",
    proved:
      "First 100% native zero-float 1.58-bit BitNet Transformer running directly inside Soroban WASM (95.92% test acc, 99.75% phishing recall, +4.59% vs storage-matched INT8, 50/50 bit-exact parity).",
    whyDeprecated:
      "Our live audit of 1,000 Stellar Mainnet transactions showed 94.7% have memo_type=none, only 3.0% carry text memos, and classic payments bypass Soroban completely. Preserved here for technical reproducibility.",
  },
  tinystory: {
    code: "SLOT 02",
    title: "TinyStory-400K Native On-Chain LLM",
    proved:
      "First autoregressive causal BitNet Transformer with on-chain INT8 KV-cache in Soroban Temporary storage (400K params, 7.86 Val PPL, 80/80 bit-exact steps, 30M–36.6M CPU/token).",
    whyDeprecated:
      "Empirically established the hard capability ceiling of native L1 WASM LLMs: fitting under Soroban's 100M CPU / ~200 KiB entry limits restricts native models to ~400K params (simple children's stories only).",
  },
  arbiter: {
    code: "V4 PROTOTYPE",
    title: "DeepSeek-32B OpML + AI Escrow Arbiter",
    proved:
      "First 32B reasoning fraud-proof slashing on Soroban via Protocol 25 native BN254 Poseidon2 (36.94M CPU) atomically blocking a 50 USDC bribed escrow payout (EscrowFraudBlocked).",
    whyDeprecated:
      "Real freelance disputes rely on messy, subjective off-chain context (Figma, Slack, repos) that is trivial to cherry-pick or prompt-inject. Superseded by Path A (MPP Pay-Per-Token Streaming), where opml-judge v2 directly protects AI buyers.",
  },
};

const DEPRECATED_DOC_URL =
  "https://github.com/kimbotai1337/bitsoroban/blob/main/docs/DEPRECATED_EXPERIMENTS.md";

export function ArchivedRdView({
  config,
  wallet,
  bitguardProbe,
  tinystoryProbe,
  opmlProbe,
  getSignerOrAutoFund,
  onBalanceRefresh,
  onLogTx,
  onReprobeOpml,
  onOpenConfig,
}: ArchivedRdViewProps) {
  const [activeSlot, setActiveSlot] =
    useState<ArchivedExperimentSlot>("bitguard");

  const currentMeta = ARCHIVED_META[activeSlot];

  return (
    <div className="animate-cartridge-seat space-y-5">
      {/* Honest Archived R&D Banner */}
      <section
        aria-label="Archived R&D Experiments Notice"
        className="overflow-hidden rounded-[10px] border border-[var(--spam-border)] bg-[var(--surface)]"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--spam-border)] bg-[var(--spam-bg)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <Archive
              className="h-4 w-4 shrink-0 text-[var(--spam-ink)]"
              strokeWidth={2}
            />
            <div>
              <h1 className="text-[16px] font-bold tracking-[-0.015em] text-[var(--ink)]">
                Archived R&amp;D Experiments (Deprecated as End-User Products)
              </h1>
              <p className="mt-0.5 text-[12px] text-[var(--ink-secondary)]">
                All 3 earlier prototypes remain 100% live and interactive on
                Stellar Testnet for research transparency. Their verified integer
                kernels (<span className="font-mono-data text-[11px]">bitnet-core</span>)
                and Protocol 25{" "}
                <span className="font-mono-data text-[11px]">opml-judge</span> v2
                power our flagship Path A MPP Streaming console.
              </p>
            </div>
          </div>

          <a
            href={DEPRECATED_DOC_URL}
            target="_blank"
            rel="noreferrer"
            className="font-mono-data inline-flex items-center gap-1 rounded border border-[var(--spam-border)] bg-white px-2.5 py-1 text-[11px] font-semibold text-[var(--spam-ink)] hover:underline"
          >
            docs/DEPRECATED_EXPERIMENTS.md
            <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
          </a>
        </div>

        {/* 3-Tab Experiment Selector */}
        <div className="grid grid-cols-1 divide-y divide-[var(--border)] bg-[var(--chassis-well)] md:grid-cols-3 md:divide-x md:divide-y-0">
          <button
            type="button"
            onClick={() => setActiveSlot("bitguard")}
            aria-pressed={activeSlot === "bitguard"}
            className={`flex cursor-pointer flex-col justify-between p-4 text-left transition-colors ${
              activeSlot === "bitguard"
                ? "bg-[var(--surface)]"
                : "bg-[#ECE9E0] hover:bg-[var(--surface-subtle)]"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span
                className={`font-mono-data inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                  activeSlot === "bitguard"
                    ? "bg-[var(--accent)] text-white"
                    : "bg-[#DAD5C9] text-[var(--ink-secondary)]"
                }`}
              >
                <ShieldCheck className="h-3 w-3" strokeWidth={2} />
                SLOT 01 · ARCHIVED
              </span>
              <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                133.6K Native WASM
              </span>
            </div>
            <div className="mt-2 text-[14px] font-bold text-[var(--ink)]">
              BitGuard-133K + GuardedVault
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--ink-secondary)]">
              1-tx memo classifier &amp; atomic revert vault
            </div>
          </button>

          <button
            type="button"
            onClick={() => setActiveSlot("tinystory")}
            aria-pressed={activeSlot === "tinystory"}
            className={`flex cursor-pointer flex-col justify-between p-4 text-left transition-colors ${
              activeSlot === "tinystory"
                ? "bg-[var(--surface)]"
                : "bg-[#ECE9E0] hover:bg-[var(--surface-subtle)]"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span
                className={`font-mono-data inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                  activeSlot === "tinystory"
                    ? "bg-[var(--accent)] text-white"
                    : "bg-[#DAD5C9] text-[var(--ink-secondary)]"
                }`}
              >
                <Sparkles className="h-3 w-3" strokeWidth={2} />
                SLOT 02 · ARCHIVED
              </span>
              <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                400K Native KV-Cache
              </span>
            </div>
            <div className="mt-2 text-[14px] font-bold text-[var(--ink)]">
              TinyStory-400K On-Chain LLM
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--ink-secondary)]">
              Autoregressive token-per-tx Soroban mini-LLM
            </div>
          </button>

          <button
            type="button"
            onClick={() => setActiveSlot("arbiter")}
            aria-pressed={activeSlot === "arbiter"}
            className={`flex cursor-pointer flex-col justify-between p-4 text-left transition-colors ${
              activeSlot === "arbiter"
                ? "bg-[var(--surface)]"
                : "bg-[#ECE9E0] hover:bg-[var(--surface-subtle)]"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span
                className={`font-mono-data inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                  activeSlot === "arbiter"
                    ? "bg-[var(--accent)] text-white"
                    : "bg-[#DAD5C9] text-[var(--ink-secondary)]"
                }`}
              >
                <Scale className="h-3 w-3" strokeWidth={2} />
                V4 PROTOTYPE · ARCHIVED
              </span>
              <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                ai-arbiter Escrow
              </span>
            </div>
            <div className="mt-2 text-[14px] font-bold text-[var(--ink)]">
              DeepSeek-32B OpML + AI Arbiter
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--ink-secondary)]">
              Batch 32B OpML verification &amp; freelance escrow prototype
            </div>
          </button>
        </div>

        {/* Specific Experiment Deprecation Rationale */}
        <div className="grid grid-cols-1 gap-3 border-t border-[var(--border)] bg-white px-5 py-3.5 text-[12px] md:grid-cols-2">
          <div>
            <div className="font-mono-data text-[10px] font-semibold text-[var(--safe-ink)] uppercase">
              What {currentMeta.code} Technically Proved
            </div>
            <p className="mt-1 leading-relaxed text-[var(--ink-secondary)]">
              {currentMeta.proved}
            </p>
          </div>
          <div>
            <div className="font-mono-data text-[10px] font-semibold text-[var(--spam-ink)] uppercase">
              Why Deprecated as a Product
            </div>
            <p className="mt-1 leading-relaxed text-[var(--ink-secondary)]">
              {currentMeta.whyDeprecated}
            </p>
          </div>
        </div>

        {/* Archived Contract Links */}
        <div className="font-mono-data flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-[var(--border)] bg-[var(--surface-subtle)] px-5 py-2 text-[11px] text-[var(--ink-muted)]">
          <span>Archived Testnet Contracts:</span>
          <a
            href={stellarLabContractUrl(config.engineId)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[var(--ink-secondary)] hover:text-[var(--accent)]"
          >
            Engine: {truncateId(config.engineId, 6, 6)}
            <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
          </a>
          <a
            href={stellarLabContractUrl(config.vaultId)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[var(--ink-secondary)] hover:text-[var(--accent)]"
          >
            Vault: {truncateId(config.vaultId, 6, 6)}
            <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
          </a>
          <a
            href={stellarLabContractUrl(config.aiArbiterId)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[var(--ink-secondary)] hover:text-[var(--accent)]"
          >
            AI Arbiter: {truncateId(config.aiArbiterId, 6, 6)}
            <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
          </a>
        </div>
      </section>

      {/* Preserved 100% Interactive Legacy Workbenches */}
      {activeSlot === "bitguard" ? (
        <BitGuardWorkbench
          config={config}
          wallet={wallet}
          cartridgeProbe={bitguardProbe}
          getSignerOrAutoFund={getSignerOrAutoFund}
          onBalanceRefresh={onBalanceRefresh}
          onLogTx={onLogTx}
        />
      ) : activeSlot === "tinystory" ? (
        <TinyStoryWorkbench
          config={config}
          cartridgeProbe={tinystoryProbe}
          getSignerOrAutoFund={getSignerOrAutoFund}
          onBalanceRefresh={onBalanceRefresh}
          onLogTx={onLogTx}
          onOpenConfig={onOpenConfig}
        />
      ) : (
        <BitNet2BWorkbench
          config={config}
          wallet={wallet}
          opmlProbe={opmlProbe}
          getSignerOrAutoFund={getSignerOrAutoFund}
          onBalanceRefresh={onBalanceRefresh}
          onLogTx={onLogTx}
          onReprobeOpml={onReprobeOpml}
          onOpenConfig={onOpenConfig}
        />
      )}
    </div>
  );
}
