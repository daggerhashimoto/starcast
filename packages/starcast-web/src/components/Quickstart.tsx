import { useState } from "react";
import type { DemoProvisionStep, WalletHook } from "../hooks/index.js";
import { Icon } from "./StarcastIcon.js";
import { CopyValue, Notice, Spinner } from "./ui.js";

const stages = [
  ["creating", "Keygen", "Creating a wallet key in this browser"],
  ["friendbot", "Friendbot", "Getting Testnet XLM for network fees"],
  ["trustline", "Trustline", "Letting the wallet hold USDC"],
  ["faucet", "0.25 USDC Drip", "Requesting Testnet USDC"],
  ["depositing", "Vault Deposit", "Depositing USDC in your vault"],
  ["approving", "Session Key", "Approving this session to pay per token"],
  ["ready", "E2EE Ready", "Ready for a private chat"],
] as const;

export function Faucet({ url }: { url?: string | null }) {
  return (
    <a href={url ?? "https://faucet.circle.com"} className="text-link faucet" target="_blank" rel="noreferrer">
      Circle Testnet Faucet <Icon name="launch" size={13} />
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
        <span className="inline">{ready ? <Icon name="check" size={15} /> : !manual && <Spinner />}
          {manual ? "Add Testnet USDC to continue" : stages[index]![2]}</span>
        <span className="mono">{index + 1}/{stages.length}</span>
      </div>
      <ol className="stages" aria-hidden="true">
        {stages.map(([key, label], i) => (
          <li key={key} className={i < index || ready ? "done" : i === index ? (manual ? "blocked" : "current") : ""}>
            <span>{label}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function needsSetup(wallet: WalletHook) {
  return !wallet.active || wallet.isConnecting || (wallet.mode === "demo" && wallet.demoProvisionStep !== "ready");
}

function ConnectFreighter({ wallet, compact, onStart }: Pick<QuickstartProps, "wallet" | "compact" | "onStart">) {
  return (
    <button type="button" className="btn secondary" onClick={() => {
      onStart?.();
      void wallet.connectFreighter();
    }}>
      {!compact && <Icon name="wallet" size={17} />}Connect Freighter
    </button>
  );
}

/** Stays, whatever fails after it. */
const UNREADABLE = "This browser can no longer open its demo wallet.";

/** For a demo wallet that does not open. Deleting it can lose money, so this asks first. */
function ReplaceDemo({ wallet }: { wallet: WalletHook }) {
  const [confirm, setConfirm] = useState(false);
  async function replace() {
    setConfirm(false);
    if (await wallet.clearDemoWallet()) await wallet.startDemo();
  }
  return confirm ? (
    <>
      <Notice tone="warning">
        Delete the old demo wallet? Without its secret key you will lose access to its funds. Reload this page first, in case it opens again.
      </Notice>
      <div className="setup-buttons">
        <button type="button" className="btn destructive" onClick={() => void replace()}>Delete and start a new one</button>
        <button type="button" className="btn secondary" onClick={() => setConfirm(false)}>Cancel</button>
      </div>
    </>
  ) : (
    <>
      <Notice>{UNREADABLE}{wallet.error && wallet.error !== UNREADABLE && ` ${wallet.error}`}</Notice>
      <div className="setup-buttons">
        <button type="button" className="btn primary" onClick={() => setConfirm(true)}>
          <Icon name="spark" size={17} />Start a new demo wallet
        </button>
        <ConnectFreighter wallet={wallet} />
      </div>
    </>
  );
}

interface QuickstartProps {
  wallet: WalletHook;
  compact?: boolean;
  openVault?: () => void;
  /** Runs first when somebody asks for a wallet. */
  onStart?: () => void;
}

export function Quickstart({ wallet, compact, openVault, onStart }: QuickstartProps) {
  const step = wallet.demoProvisionStep;
  const manual = step === "needs_manual_faucet";
  const retry = step === "error";
  const pending = wallet.isConnecting;
  const start = () => {
    onStart?.();
    void wallet.startDemo();
  };
  if (compact && (manual || wallet.error || wallet.isDemoUnreadable)) {
    return (
      <div className="dock-setup">
        <span>{manual ? "Add Testnet USDC to continue." : "Wallet setup needs attention."}</span>
        <button type="button" className="text-link" onClick={openVault}>Open wallet</button>
      </div>
    );
  }
  if (wallet.isDemoUnreadable && !pending) {
    return <section className="quickstart" aria-label="Wallet"><ReplaceDemo wallet={wallet} /></section>;
  }
  return (
    <section className={compact ? "quickstart dock-setup" : "quickstart"} aria-label="Wallet">
      {compact && !pending && <span>Connect a wallet to continue this chat.</span>}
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
            {!compact && <Icon name="spark" size={17} />}{manual ? "Resume setup" : retry ? "Retry setup" :
              wallet.hasDemoWallet ? "Resume demo wallet" : "Start Private Chat in 10s"}
          </button>
          {!manual && <ConnectFreighter wallet={wallet} compact={compact} onStart={onStart} />}
        </div>
      )}
      {!wallet.hasDemoWallet && !pending && !compact && <p className="setup-hint">Makes a demo wallet in this browser and fills it with Testnet USDC.</p>}
    </section>
  );
}
