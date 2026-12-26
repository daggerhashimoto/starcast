import { ArrowUpRight, Check, Wallet, Zap } from "lucide-react";
import type { DemoProvisionStep, WalletHook } from "../hooks/index.js";
import { CopyValue, Notice, Spinner } from "./ui.js";

const stages = [
  ["creating", "Creating your demo wallet"],
  ["friendbot", "Getting Testnet XLM from Friendbot"],
  ["trustline", "Adding the USDC trustline"],
  ["faucet", "Requesting Testnet USDC"],
  ["depositing", "Depositing USDC in your vault"],
  ["approving", "Approving this session"],
  ["ready", "Demo wallet ready"],
] as const;

export function Faucet({ url }: { url?: string | null }) {
  return (
    <a href={url ?? "https://faucet.circle.com"} className="text-link faucet" target="_blank" rel="noreferrer">
      Circle Testnet Faucet <ArrowUpRight size={13} />
    </a>
  );
}

function Progress({ step }: { step: DemoProvisionStep }) {
  const index = stages.findIndex(([key]) => key === (step === "needs_manual_faucet" ? "faucet" : step));
  if (index === -1) return null;
  const ready = step === "ready";
  const manual = step === "needs_manual_faucet";
  return (
    <div className="setup-progress" role="status" data-step={step}>
      <div className="between">
        <span className="inline">{ready ? <Check size={16} /> : !manual && <Spinner />}
          {manual ? "Add Testnet USDC to continue" : stages[index]?.[1]}</span>
        <span className="mono">{index + 1}/{stages.length}</span>
      </div>
      <div className="segments" aria-hidden="true">
        {stages.map(([key, label], i) => (
          <span key={key} title={label} className={i < index || ready ? "done" : i === index ? "current" : ""} />
        ))}
      </div>
    </div>
  );
}

export function needsSetup(wallet: WalletHook) {
  return !wallet.active || wallet.isConnecting || (wallet.mode === "demo" && wallet.demoProvisionStep !== "ready");
}

export function Quickstart({ wallet, compact, openVault }: { wallet: WalletHook; compact?: boolean; openVault?: () => void }) {
  const step = wallet.demoProvisionStep;
  const manual = step === "needs_manual_faucet";
  const retry = step === "error";
  const pending = wallet.isConnecting;
  const start = () => void wallet.startDemo();
  if (compact && (manual || wallet.error)) {
    return (
      <div className="resume">
        <span>{manual ? "Add Testnet USDC to continue." : "Wallet setup needs attention."}</span>
        <button type="button" className="text-link" onClick={openVault}>Open wallet</button>
      </div>
    );
  }
  return (
    <section className={compact ? "quickstart compact-setup" : "quickstart"} aria-label="Wallet">
      <Progress step={step} />
      {manual && wallet.address && (
        <div className="faucet-recovery">
          <p>Copy this address and select Stellar Testnet at Circle. Resume once you have at least 0.20 USDC.</p>
          <CopyValue value={wallet.address} label="wallet address" full />
          <Faucet url={wallet.manualFaucetUrl} />
        </div>
      )}
      {wallet.error && <Notice tone={manual ? "warning" : "error"}>
        {manual ? "The automatic faucet couldn’t fund this wallet." : wallet.error}
      </Notice>}
      {pending && step === "idle" && <div className="inline" role="status"><Spinner />Connecting wallet…</div>}
      {!pending && (
        <div className="setup-buttons">
          <button type="button" className="btn primary" onClick={start} title="Set up a demo wallet with Testnet USDC">
            <Zap size={16} />{manual ? "Resume setup" : retry ? "Retry setup" :
              wallet.hasDemoWallet ? "Resume demo wallet" : "Start Private Chat in 10s"}
          </button>
          {!manual && (
            <button type="button" className="btn secondary" onClick={() => void wallet.connectFreighter()}>
              <Wallet size={16} />Connect Freighter
            </button>
          )}
        </div>
      )}
      {!manual && !pending && !compact && <Faucet />}
    </section>
  );
}
