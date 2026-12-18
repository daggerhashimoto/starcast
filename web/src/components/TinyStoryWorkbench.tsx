import { useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Dices,
  ExternalLink,
  FastForward,
  Loader2,
  Play,
  RotateCcw,
  Settings2,
  Sparkles,
  Square,
  StepForward,
} from "lucide-react";
import { TINYSTORY_PRESETS } from "../config/benchmarks";
import {
  formatStroopsToXlm,
  stellarExpertTxUrl,
  truncateId,
} from "../config/contracts";
import {
  bytesToHex,
  decodeTokenLabel,
  formatVisibleTokenText,
  invokeTinyStoryStart,
  invokeTinyStoryStep,
} from "../lib/stellar";
import {
  type CartridgeProbeState,
  type ContractConfig,
  type GeneratedTokenRecord,
  type TxLogEntry,
  type WalletSigner,
} from "../types/soroban";

interface TinyStoryWorkbenchProps {
  config: ContractConfig;
  cartridgeProbe: CartridgeProbeState;
  getSignerOrAutoFund: (onStatus?: (msg: string) => void) => Promise<WalletSigner>;
  onBalanceRefresh: () => void;
  onLogTx: (entry: TxLogEntry) => void;
  onOpenConfig: () => void;
}

export function TinyStoryWorkbench({
  config,
  cartridgeProbe,
  getSignerOrAutoFund,
  onBalanceRefresh,
  onLogTx,
  onOpenConfig,
}: TinyStoryWorkbenchProps) {
  const [prompt, setPrompt] = useState(TINYSTORY_PRESETS[0].prompt);
  const [tempMode, setTempMode] = useState<"greedy" | "creative">("greedy");
  const [seedStr, setSeedStr] = useState("42");

  // Active on-chain generation session
  const [sessionId, setSessionId] = useState<bigint | null>(null);
  const [sessionPrompt, setSessionPrompt] = useState<string>("");
  const [tokens, setTokens] = useState<GeneratedTokenRecord[]>([]);
  const [selectedStep, setSelectedStep] = useState<number | null>(null);
  const [isEos, setIsEos] = useState(false);

  // Execution / auto-step states
  const [busyMode, setBusyMode] = useState<"start" | "step" | "auto" | null>(
    null,
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [autoProgress, setAutoProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);

  const stopAutoRef = useRef(false);

  const tempQ10 = tempMode === "greedy" ? 0 : 768; // 0.75 * 1024 = 768
  const isCartridge2Ready = Boolean(cartridgeProbe.info?.finalized);
  const showV1Notice = cartridgeProbe.checked && !isCartridge2Ready;

  const selectedToken = useMemo(() => {
    if (tokens.length === 0) return null;
    if (selectedStep !== null) {
      const found = tokens.find((t) => t.step === selectedStep);
      if (found) return found;
    }
    return tokens[tokens.length - 1];
  }, [tokens, selectedStep]);

  const cumulativeFeeStroops = useMemo(() => {
    return tokens.reduce((acc, t) => {
      if (!t.meta.feeStroops) return acc;
      try {
        return acc + BigInt(t.meta.feeStroops);
      } catch {
        return acc;
      }
    }, 0n);
  }, [tokens]);

  const promptByteLen = useMemo(
    () => new TextEncoder().encode(prompt).length,
    [prompt],
  );

  const randomizeSeed = () => {
    const rand = Math.floor(Math.random() * 999_999) + 1;
    setSeedStr(String(rand));
  };

  const resetSession = () => {
    stopAutoRef.current = true;
    setSessionId(null);
    setSessionPrompt("");
    setTokens([]);
    setSelectedStep(null);
    setIsEos(false);
    setErrorMessage(null);
    setStatusMessage(null);
    setAutoProgress(null);
  };

  const runStartSession = async (
    signerOverride?: WalletSigner,
  ): Promise<{ sid: bigint; eos: boolean } | null> => {
    const trimmedPrompt = prompt.length > 0 ? prompt : "Once upon a time, ";
    const parsedSeed = BigInt(
      Math.max(0, Number.parseInt(seedStr.replace(/[^0-9]/g, ""), 10) || 42),
    );

    const signer =
      signerOverride ??
      (await getSignerOrAutoFund((msg) => setStatusMessage(msg)));

    setStatusMessage(
      `Submitting start_generation(cartridge=${config.tinystoryCartridgeId}, temp=${tempQ10}, seed=${parsedSeed})...`,
    );

    const { step, meta } = await invokeTinyStoryStart({
      config,
      prompt: trimmedPrompt,
      tempQ10,
      seed: parsedSeed,
      signer,
    });

    const record: GeneratedTokenRecord = {
      step: step.step,
      sessionId: step.sessionId,
      tokenId: step.tokenId,
      tokenText: step.tokenText,
      tokenHex: bytesToHex(step.tokenBytes),
      topTokens: step.topTokens,
      topLogits: step.topLogits,
      isEos: step.isEos,
      meta,
    };

    setSessionId(step.sessionId);
    setSessionPrompt(trimmedPrompt);
    setTokens([record]);
    setSelectedStep(record.step);
    setIsEos(step.isEos);

    onLogTx({
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      timestampIso: meta.timestampIso,
      contract: "bitsoroban-engine",
      contractId: config.engineId,
      method: "start_generation",
      summary: `Session #${step.sessionId.toString()} · Step #${step.step} -> ${
        step.tokenId === 2 ? "<EOS>" : formatVisibleTokenText(step.tokenText)
      }`,
      status: "SUCCESS",
      txHash: meta.txHash,
      ledger: meta.ledger,
      feeStroops: meta.feeStroops,
      feeXlm: meta.feeXlm,
    });
    onBalanceRefresh();

    return { sid: step.sessionId, eos: step.isEos };
  };

  const runStepToken = async (
    activeSid: bigint,
    signerOverride?: WalletSigner,
  ): Promise<{ eos: boolean }> => {
    const signer =
      signerOverride ??
      (await getSignerOrAutoFund((msg) => setStatusMessage(msg)));

    setStatusMessage(
      `Executing step_generation(session #${activeSid.toString()}) on Stellar Testnet...`,
    );

    const { step, meta } = await invokeTinyStoryStep({
      config,
      sessionId: activeSid,
      signer,
    });

    const record: GeneratedTokenRecord = {
      step: step.step,
      sessionId: step.sessionId,
      tokenId: step.tokenId,
      tokenText: step.tokenText,
      tokenHex: bytesToHex(step.tokenBytes),
      topTokens: step.topTokens,
      topLogits: step.topLogits,
      isEos: step.isEos,
      meta,
    };

    setTokens((prev) => [...prev, record]);
    setSelectedStep(record.step);
    setIsEos(step.isEos);

    onLogTx({
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      timestampIso: meta.timestampIso,
      contract: "bitsoroban-engine",
      contractId: config.engineId,
      method: "step_generation",
      summary: `Session #${step.sessionId.toString()} · Step #${step.step} -> ${
        step.tokenId === 2 ? "<EOS>" : formatVisibleTokenText(step.tokenText)
      }`,
      status: "SUCCESS",
      txHash: meta.txHash,
      ledger: meta.ledger,
      feeStroops: meta.feeStroops,
      feeXlm: meta.feeXlm,
    });
    onBalanceRefresh();

    return { eos: step.isEos };
  };

  const handleStart = async () => {
    setErrorMessage(null);
    setBusyMode("start");
    stopAutoRef.current = false;
    try {
      await runStartSession();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMode(null);
      setStatusMessage(null);
    }
  };

  const handleStep = async () => {
    if (sessionId === null || isEos) return;
    setErrorMessage(null);
    setBusyMode("step");
    try {
      await runStepToken(sessionId);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMode(null);
      setStatusMessage(null);
    }
  };

  const handleAutoStep5 = async () => {
    setErrorMessage(null);
    setBusyMode("auto");
    stopAutoRef.current = false;
    const total = 5;
    setAutoProgress({ done: 0, total });

    try {
      const signer = await getSignerOrAutoFund((msg) => setStatusMessage(msg));
      let activeSid = sessionId;
      let done = 0;

      // If no active session or finished, initialize session first (counts as token 1/5)
      if (activeSid === null || isEos) {
        setStatusMessage("Auto-Step 1 / 5: Initializing KV-cache session on-chain...");
        const started = await runStartSession(signer);
        if (!started) return;
        activeSid = started.sid;
        done = 1;
        setAutoProgress({ done, total });
        if (started.eos || stopAutoRef.current) return;
      }

      while (done < total && !stopAutoRef.current) {
        setStatusMessage(
          `Auto-Step ${done + 1} / ${total}: Generating next token via KV-cache...`,
        );
        const res = await runStepToken(activeSid, signer);
        done += 1;
        setAutoProgress({ done, total });
        if (res.eos) break;
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMode(null);
      setStatusMessage(null);
      setAutoProgress(null);
      stopAutoRef.current = false;
    }
  };

  const handleStopAuto = () => {
    stopAutoRef.current = true;
    setStatusMessage("Stopping after current ledger confirmation...");
  };

  // Top-5 candidate chart math
  const top5Candidates = useMemo(() => {
    if (!selectedToken) return [];
    const count = Math.min(
      5,
      selectedToken.topTokens.length,
      selectedToken.topLogits.length,
    );
    const items = Array.from({ length: count }, (_, i) => ({
      tokenId: selectedToken.topTokens[i],
      logit: selectedToken.topLogits[i],
      isChosen: selectedToken.topTokens[i] === selectedToken.tokenId,
    }));
    const maxLogit = Math.max(...items.map((x) => x.logit), 1);
    const minLogit = Math.min(...items.map((x) => x.logit), 0);
    const span = Math.max(maxLogit - minLogit, 1);

    return items.map((item) => {
      // Scale cleanly between 18% and 100% so relative logit margins are immediately legible
      const normalized =
        items.length === 1
          ? 100
          : Math.round(18 + ((item.logit - minLogit) / span) * 82);
      return { ...item, barPct: Math.max(12, Math.min(100, normalized)) };
    });
  }, [selectedToken]);

  return (
    <div className="animate-cartridge-seat space-y-5">
      {/* Graceful v1 Engine Notice (auto-disappears once v2 Engine + Cartridge #2 is finalized!) */}
      {showV1Notice && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-[var(--spam-border)] bg-[var(--spam-bg)] px-4 py-3 text-[13px] text-[var(--spam-ink)]">
          <div className="flex items-start gap-2.5">
            <AlertCircle
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--spam-ink)]"
              strokeWidth={2}
            />
            <div>
              <span className="font-semibold">
                Cartridge #{config.tinystoryCartridgeId} (TinyStory) is not finalized on Engine{" "}
                <span className="font-mono-data">{truncateId(config.engineId, 6, 6)}</span> yet.
              </span>{" "}
              <span className="text-[12px]">
                The current contract is Engine v1 (holding BitGuard Cartridge #1). Once Engine v2 +
                TinyStory Cartridge #2 is deployed, point the Engine ID here and live token-by-token
                generation activates immediately.
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={onOpenConfig}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--spam-border)] bg-white px-3 py-1.5 text-[12px] font-semibold text-[var(--spam-ink)] hover:bg-[#FFF9EE]"
          >
            <Settings2 className="h-3.5 w-3.5" strokeWidth={1.75} />
            Configure Engine ID
          </button>
        </div>
      )}

      {/* MAIN GENERATIVE DECK */}
      <section
        aria-label="TinyStory On-Chain Generative Mini-LLM"
        className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface)]"
      >
        {/* Header Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-5 py-3.5">
          <div className="flex flex-wrap items-baseline gap-3">
            <h1 className="text-[18px] font-bold tracking-[-0.02em] text-[var(--ink)]">
              TinyStory Autoregressive Mini-LLM
            </h1>
            <span className="font-mono-data text-[12px] text-[var(--ink-muted)]">
              start_generation / step_generation · INT8 Temporary KV-Cache
            </span>
          </div>
          <div className="font-mono-data flex items-center gap-3 text-[11px] text-[var(--ink-muted)]">
            <span>4L · d=96 · 6 heads · ff=256</span>
            <span className="text-[var(--border-strong)]">|</span>
            <span>SplitMix64 Top-8 Sampler</span>
          </div>
        </div>

        {/* Prompt & Sampling Controls */}
        <div className="border-b border-[var(--border)] p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor="tinystory-prompt"
              className="text-[12px] font-semibold text-[var(--ink-secondary)]"
            >
              Story Starter Prompt
            </label>
            <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
              prefill cap: 16 tokens · max story: 64 tokens · {promptByteLen} B
            </span>
          </div>

          {/* Preset Story Starters */}
          <div className="mt-2.5 flex flex-wrap gap-2">
            {TINYSTORY_PRESETS.map((preset) => {
              const active = prompt === preset.prompt;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => setPrompt(preset.prompt)}
                  className={`cursor-pointer rounded-md border px-3 py-1.5 text-[12px] font-semibold transition-colors ${
                    active
                      ? "border-[var(--ink)] bg-[var(--ink)] text-[#FAF9F5]"
                      : "border-[var(--border)] bg-white text-[var(--ink)] hover:border-[var(--border-strong)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  &ldquo;{preset.prompt}&rdquo;
                </button>
              );
            })}
          </div>

          {/* Input + Temperature + Seed Grid */}
          <div className="mt-3.5 grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="lg:col-span-6">
              <input
                id="tinystory-prompt"
                type="text"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Once upon a time, "
                className="w-full rounded-md border border-[var(--border-strong)] bg-white px-3.5 py-2.5 text-[14px] text-[var(--ink)] placeholder:text-[var(--ink-muted)]"
              />
            </div>

            {/* Temperature Selector */}
            <div className="lg:col-span-4">
              <div
                role="group"
                aria-label="Sampling temperature"
                className="grid h-full grid-cols-2 rounded-md border border-[var(--border-strong)] bg-[var(--chassis-well)] p-0.5"
              >
                <button
                  type="button"
                  onClick={() => setTempMode("greedy")}
                  className={`cursor-pointer rounded-[4px] px-2.5 py-2 text-[12px] font-semibold transition-colors ${
                    tempMode === "greedy"
                      ? "bg-white text-[var(--ink)]"
                      : "text-[var(--ink-secondary)] hover:text-[var(--ink)]"
                  }`}
                >
                  Greedy <span className="font-mono-data text-[11px] opacity-75">0.0</span>
                </button>
                <button
                  type="button"
                  onClick={() => setTempMode("creative")}
                  className={`cursor-pointer rounded-[4px] px-2.5 py-2 text-[12px] font-semibold transition-colors ${
                    tempMode === "creative"
                      ? "bg-white text-[var(--ink)]"
                      : "text-[var(--ink-secondary)] hover:text-[var(--ink)]"
                  }`}
                >
                  Creative <span className="font-mono-data text-[11px] opacity-75">0.75</span>
                </button>
              </div>
            </div>

            {/* Deterministic RNG Seed */}
            <div className="flex items-stretch gap-1.5 lg:col-span-2">
              <div className="relative flex-1">
                <label
                  htmlFor="tinystory-seed"
                  className="font-mono-data pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-[10px] font-semibold text-[var(--ink-muted)]"
                >
                  SEED
                </label>
                <input
                  id="tinystory-seed"
                  type="text"
                  inputMode="numeric"
                  value={seedStr}
                  onChange={(e) => setSeedStr(e.target.value.replace(/[^0-9]/g, ""))}
                  className="font-mono-data h-full w-full rounded-md border border-[var(--border-strong)] bg-white py-2 pr-2.5 pl-12 text-right text-[12px] text-[var(--ink)]"
                />
              </div>
              <button
                type="button"
                onClick={randomizeSeed}
                title="Randomize u64 PRNG seed"
                className="flex cursor-pointer items-center justify-center rounded-md border border-[var(--border-strong)] bg-white px-2.5 text-[var(--ink-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--ink)]"
              >
                <Dices className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </div>
          </div>

          {/* Primary Generation Actuation Row */}
          <div className="mt-4 flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={handleStart}
              disabled={busyMode !== null}
              className="inline-flex cursor-pointer items-center gap-2 rounded-md bg-[var(--accent)] px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-55"
            >
              {busyMode === "start" ? (
                <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
              ) : (
                <Play className="h-4 w-4" strokeWidth={2} />
              )}
              <span>Start On-Chain Session</span>
            </button>

            <button
              type="button"
              onClick={handleStep}
              disabled={busyMode !== null || sessionId === null || isEos}
              className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-[var(--border-strong)] bg-white px-3.5 py-2.5 text-[13px] font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--surface-subtle)] disabled:cursor-not-allowed disabled:opacity-45"
            >
              {busyMode === "step" ? (
                <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
              ) : (
                <StepForward className="h-4 w-4 text-[var(--accent)]" strokeWidth={2} />
              )}
              <span>Generate Next Token</span>
            </button>

            {busyMode === "auto" ? (
              <button
                type="button"
                onClick={handleStopAuto}
                className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-[var(--phish-border)] bg-[var(--phish-bg)] px-4 py-2.5 text-[13px] font-semibold text-[var(--phish-ink)] hover:bg-[#FAD7DC]"
              >
                <Square className="h-3.5 w-3.5 fill-current" strokeWidth={2} />
                <span>
                  Stop Auto-Step{" "}
                  {autoProgress ? `(${autoProgress.done}/${autoProgress.total})` : ""}
                </span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleAutoStep5}
                disabled={busyMode !== null}
                className="inline-flex cursor-pointer items-center gap-2 rounded-md bg-[var(--ink)] px-4 py-2.5 text-[13px] font-semibold text-[#FAF9F5] transition-colors hover:bg-[#2C2B27] disabled:cursor-not-allowed disabled:opacity-55"
              >
                <FastForward className="h-4 w-4 text-[var(--accent-bright)]" strokeWidth={2} />
                <span>Auto-Step 5 Tokens</span>
              </button>
            )}

            {sessionId !== null && (
              <button
                type="button"
                onClick={resetSession}
                disabled={busyMode === "start" || busyMode === "step"}
                className="ml-auto inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-2 text-[12px] font-semibold text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink)] disabled:opacity-50"
              >
                <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
                Reset Tape
              </button>
            )}
          </div>

          {statusMessage && (
            <div className="mt-3 flex items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-2 text-[12px] text-[var(--ink-secondary)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" strokeWidth={2} />
              <span>{statusMessage}</span>
            </div>
          )}

          {errorMessage && (
            <div className="mt-3 rounded-md border border-[var(--phish-border)] bg-[var(--phish-bg)] px-3.5 py-2.5 text-[12px] text-[var(--phish-ink)]">
              {errorMessage}
            </div>
          )}
        </div>

        {/* SPLIT STAGE: Live Interactive Story Canvas (Left 7) + Token Logits Inspector (Right 5) */}
        <div className="grid grid-cols-1 divide-y divide-[var(--border)] lg:grid-cols-12 lg:divide-x lg:divide-y-0">
          {/* Left 7 Columns: Live On-Chain Story Canvas */}
          <div className="flex flex-col justify-between p-5 lg:col-span-7">
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-[13px] font-semibold text-[var(--ink)]">
                    Live On-Chain Story Tape
                  </span>
                  {sessionId !== null && (
                    <span className="font-mono-data rounded border border-[var(--border)] bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--ink-secondary)]">
                      Session #{sessionId.toString()}
                    </span>
                  )}
                  {isEos && (
                    <span className="font-mono-data rounded border border-[var(--safe-border)] bg-[var(--safe-bg)] px-2 py-0.5 text-[11px] font-semibold text-[var(--safe-ink)]">
                      &lt;EOS&gt; COMPLETE
                    </span>
                  )}
                </div>

                {tokens.length > 0 && (
                  <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                    {tokens.length} on-chain {tokens.length === 1 ? "token" : "tokens"} ·{" "}
                    {cumulativeFeeStroops.toLocaleString("en-US")} stroops total
                  </span>
                )}
              </div>

              {/* Story Prose + Clickable Blockchain Token Pills */}
              <div className="mt-3 min-h-[190px] rounded-lg border border-[var(--border)] bg-white p-5">
                {tokens.length === 0 ? (
                  <div className="flex h-full min-h-[145px] flex-col justify-between">
                    <p className="text-[17px] leading-[1.7] text-[var(--ink)]">
                      <span>{prompt}</span>
                      <span className="ml-0.5 inline-block h-[18px] w-[2px] translate-y-[2px] bg-[var(--accent)]" />
                    </p>
                    <p className="mt-4 text-[12px] text-[var(--ink-muted)]">
                      Click <span className="font-semibold text-[var(--ink)]">Start On-Chain Session</span>{" "}
                      or <span className="font-semibold text-[var(--ink)]">Auto-Step 5 Tokens</span>{" "}
                      to prefill the prompt into Soroban Temporary KV-cache and stream verifiable
                      on-chain tokens (~5s per ledger).
                    </p>
                  </div>
                ) : (
                  <div>
                    <div className="text-[18px] leading-[1.9] text-[var(--ink)]">
                      {/* Original Prompt */}
                      <span className="whitespace-pre-wrap text-[var(--ink-secondary)]">
                        {sessionPrompt}
                      </span>

                      {/* Blockchain-Generated Clickable Token Chips */}
                      {tokens.map((tok) => {
                        const isSelected = selectedToken?.step === tok.step;
                        const isEosToken = tok.tokenId === 2;
                        return (
                          <button
                            key={`${tok.sessionId.toString()}-${tok.step}`}
                            type="button"
                            onClick={() => setSelectedStep(tok.step)}
                            title={`Step #${tok.step} · token_id=${tok.tokenId} · Click to inspect tx & Top-5 logits`}
                            className={`animate-token-drop mx-[1px] inline cursor-pointer rounded-[4px] border px-1 py-0.5 align-baseline whitespace-pre-wrap transition-colors ${
                              isEosToken
                                ? isSelected
                                  ? "font-mono-data border-[var(--safe-fill)] bg-[var(--safe-bg)] text-[12px] font-semibold text-[var(--safe-ink)]"
                                  : "font-mono-data border-[var(--safe-border)] bg-[var(--safe-bg)] text-[12px] text-[var(--safe-ink)]"
                                : isSelected
                                  ? "border-[var(--accent)] bg-[var(--accent-tint)] font-semibold text-[var(--ink)]"
                                  : "border-[#E3D3C7] bg-[#FBF4EF] text-[var(--ink)] hover:border-[var(--accent-border)] hover:bg-[var(--accent-tint)]"
                            }`}
                          >
                            {isEosToken ? "<EOS>" : tok.tokenText || `[#${tok.tokenId}]`}
                          </button>
                        );
                      })}

                      {busyMode !== null && (
                        <span className="font-mono-data ml-1.5 inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--surface-subtle)] px-1.5 py-0.5 align-middle text-[11px] text-[var(--ink-muted)]">
                          <Loader2 className="h-3 w-3 animate-spin text-[var(--accent)]" />
                          mining token
                        </span>
                      )}
                    </div>

                    <div className="mt-4 border-t border-[var(--border)] pt-2.5 text-[11px] text-[var(--ink-muted)]">
                      Click any highlighted token chip above to inspect its exact Stellar Testnet
                      transaction hash, stroop fee, and Top-5 Q10 candidate logits.
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Compact Step Timeline Strip */}
            {tokens.length > 0 && (
              <div className="mt-4">
                <div className="mb-1.5 text-[11px] font-semibold text-[var(--ink-secondary)]">
                  Step Sequence
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {tokens.map((tok) => {
                    const active = selectedToken?.step === tok.step;
                    return (
                      <button
                        key={`step-${tok.step}`}
                        type="button"
                        onClick={() => setSelectedStep(tok.step)}
                        className={`font-mono-data cursor-pointer rounded border px-2 py-1 text-[11px] transition-colors ${
                          active
                            ? "border-[var(--accent)] bg-[var(--accent)] font-semibold text-white"
                            : "border-[var(--border)] bg-white text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink)]"
                        }`}
                      >
                        #{tok.step}: {tok.tokenId === 2 ? "<EOS>" : tok.tokenText.trim() || "␣"}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Right 5 Columns: Selected Token Proof + Top-5 On-Chain Candidate Logits */}
          <div className="bg-[#F6F4EE] p-5 lg:col-span-5">
            {selectedToken ? (
              <div className="space-y-4">
                {/* Selected Token Header */}
                <div className="rounded-lg border border-[var(--border)] bg-white p-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-mono-data text-[11px] font-semibold text-[var(--accent)]">
                        STEP #{selectedToken.step} · TOKEN ID #{selectedToken.tokenId}
                      </div>
                      <div className="mt-1 text-[20px] font-bold tracking-[-0.02em] text-[var(--ink)]">
                        {selectedToken.tokenId === 2
                          ? "<EOS>"
                          : formatVisibleTokenText(selectedToken.tokenText)}
                      </div>
                    </div>
                    {selectedToken.meta.txHash && (
                      <a
                        href={stellarExpertTxUrl(selectedToken.meta.txHash)}
                        target="_blank"
                        rel="noreferrer"
                        className="font-mono-data inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--surface-subtle)] px-2 py-1 text-[11px] font-semibold text-[var(--accent)] hover:border-[var(--accent-border)]"
                      >
                        Stellar Expert
                        <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                      </a>
                    )}
                  </div>

                  <dl className="font-mono-data mt-3 grid grid-cols-2 gap-2 border-t border-[var(--border)] pt-2.5 text-[11px]">
                    <div>
                      <dt className="text-[10px] text-[var(--ink-muted)]">TX FEE CHARGED</dt>
                      <dd className="mt-0.5 font-semibold text-[var(--ink)]">
                        {selectedToken.meta.feeStroops
                          ? `${Number(selectedToken.meta.feeStroops).toLocaleString("en-US")} stroops`
                          : "—"}
                      </dd>
                      {selectedToken.meta.feeStroops && (
                        <dd className="text-[10px] text-[var(--ink-muted)]">
                          ~{formatStroopsToXlm(selectedToken.meta.feeStroops)} XLM
                        </dd>
                      )}
                    </div>
                    <div>
                      <dt className="text-[10px] text-[var(--ink-muted)]">LEDGER / UTF-8 HEX</dt>
                      <dd className="mt-0.5 font-semibold text-[var(--ink)]">
                        {selectedToken.meta.ledger
                          ? `#${selectedToken.meta.ledger.toLocaleString("en-US")}`
                          : "—"}
                      </dd>
                      <dd className="text-[10px] text-[var(--ink-muted)]">
                        0x{selectedToken.tokenHex || "00"} · {selectedToken.meta.elapsedMs} ms
                      </dd>
                    </div>
                  </dl>
                </div>

                {/* Top-5 On-Chain Candidate Logits Bar Chart */}
                <div>
                  <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-[var(--ink-secondary)]">
                    <span>Top-5 On-Chain Candidate Logits (Q10)</span>
                    <span className="font-mono-data text-[var(--ink-muted)]">
                      temp_q10={tempQ10}
                    </span>
                  </div>

                  <div className="space-y-2 rounded-md border border-[var(--border)] bg-white p-3">
                    {top5Candidates.length > 0 ? (
                      top5Candidates.map((cand, idx) => (
                        <div
                          key={`${cand.tokenId}-${idx}`}
                          className="grid grid-cols-[108px_1fr_58px] items-center gap-2"
                        >
                          <div className="truncate">
                            <span
                              className={`font-mono-data text-[11px] ${
                                cand.isChosen
                                  ? "font-semibold text-[var(--accent)]"
                                  : "text-[var(--ink-secondary)]"
                              }`}
                            >
                              {decodeTokenLabel(
                                cand.tokenId,
                                selectedToken.tokenId,
                                selectedToken.tokenText,
                              )}
                            </span>
                          </div>

                          <div className="h-4 overflow-hidden rounded-[3px] bg-[var(--chassis-well)]">
                            <div
                              className={`h-full rounded-[3px] transition-all duration-300 ${
                                cand.isChosen ? "bg-[var(--accent)]" : "bg-[#8E897E]"
                              }`}
                              style={{ width: `${cand.barPct}%` }}
                            />
                          </div>

                          <span
                            className={`font-mono-data text-right text-[11px] ${
                              cand.isChosen
                                ? "font-semibold text-[var(--ink)]"
                                : "text-[var(--ink-muted)]"
                            }`}
                          >
                            {cand.logit}
                          </span>
                        </div>
                      ))
                    ) : (
                      <div className="text-[12px] text-[var(--ink-muted)]">
                        No candidate logits returned for this step.
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              /* Standby Architecture Spec Card */
              <div className="flex h-full flex-col justify-between gap-4">
                <div>
                  <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--ink)]">
                    <Sparkles className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} />
                    <span>On-Chain Token Inspector</span>
                  </div>
                  <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                    Each generated token is computed deterministically by Stellar validators using
                    packed ternary weights and an INT8 KV-cache stored in Soroban{" "}
                    <span className="font-mono-data text-[11px] text-[var(--ink)]">Temporary</span>{" "}
                    storage.
                  </p>
                </div>

                <div className="rounded-md border border-[var(--border)] bg-white p-3.5">
                  <div className="text-[11px] font-semibold text-[var(--ink-secondary)]">
                    Cartridge #{config.tinystoryCartridgeId} Specification (SPEC_V2_GEN)
                  </div>
                  <dl className="font-mono-data mt-2 space-y-1.5 text-[11px]">
                    <div className="flex justify-between gap-2">
                      <dt className="text-[var(--ink-muted)]">Weights Blob</dt>
                      <dd className="text-[var(--ink)]">120,320 B (2 × 60.16 KiB)</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[var(--ink-muted)]">KV-Cache / Token</dt>
                      <dd className="text-[var(--ink)]">800 B (51.2 KiB @ 64 tok)</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[var(--ink-muted)]">LM Head</dt>
                      <dd className="text-[var(--ink)]">Tied INT8 E_tok (512 × 96)</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[var(--ink-muted)]">Case Mode</dt>
                      <dd className="text-[var(--ink)]">FLAG_PRESERVE_CASE (0x01)</dd>
                    </div>
                  </dl>
                </div>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
