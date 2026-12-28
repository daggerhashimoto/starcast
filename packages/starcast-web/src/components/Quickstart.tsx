import { type ReactNode, useEffect, useRef, useState } from "react";
import type { DemoProvisionStep, FreeRelayHook, RelayModel, WalletHook } from "../hooks/index.js";
import { daily, firstFree } from "./relayWords.js";
import { Icon } from "./StarcastIcon.js";
import { Bar, CopyValue, Notice, Spinner } from "./ui.js";

/** What happens in each step, for somebody who has never used Stellar. */
const steps = [
  ["creating", "Making a key in this browser"],
  ["friendbot", "Getting XLM for network fees"],
  ["trustline", "Letting it hold USDC"],
  ["faucet", "Getting test USDC"],
  ["depositing", "Moving USDC into your balance"],
  ["approving", "Letting this browser pay per token"],
  ["ready", "Done"],
] as const;

export function Faucet({ url }: { url?: string | null }) {
  return (
    <a href={url ?? "https://faucet.circle.com"} className="text-link faucet" target="_blank" rel="noreferrer">
      Circle Testnet Faucet <Icon name="launch" size={13} />
    </a>
  );
}

function Progress({ step }: { step: DemoProvisionStep }) {
  const manual = step === "needs_manual_faucet";
  const index = steps.findIndex(([key]) => key === (manual ? "faucet" : step));
  if (index === -1) return null;
  return (
    <div className="setup-progress" role="status" data-step={step}>
      <div className="between">
        <strong>{manual ? "Add Testnet USDC to continue" : step === "ready" ? "Your wallet is ready" : "Setting up your wallet"}</strong>
        {!manual && <span>{steps[index]![1]}</span>}
      </div>
      <Bar share={(index + 1) / steps.length} />
    </div>
  );
}

export function needsSetup(wallet: WalletHook) {
  return !wallet.active || wallet.isConnecting || (wallet.mode === "demo" && wallet.demoProvisionStep !== "ready");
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
        <button type="button" className="btn" onClick={() => setConfirm(false)}>Cancel</button>
      </div>
    </>
  ) : (
    <>
      <Notice>{UNREADABLE}{wallet.error && wallet.error !== UNREADABLE && ` ${wallet.error}`}</Notice>
      <div className="setup-buttons">
        <button type="button" className="btn primary" onClick={() => setConfirm(true)}>Start a new demo wallet</button>
        <button type="button" className="btn" onClick={() => void wallet.connectFreighter()}>Connect Freighter</button>
      </div>
    </>
  );
}

interface QuickstartProps {
  wallet: WalletHook;
  /** What starts it, while nothing is going on. */
  children?: ReactNode;
}

/** The setup of a wallet, wherever it is shown: how far it is, what is missing, and what starts it. */
export function Quickstart({ wallet, children }: QuickstartProps) {
  const step = wallet.demoProvisionStep;
  const manual = step === "needs_manual_faucet";
  const pending = wallet.isConnecting;
  if (wallet.isDemoUnreadable && !pending) {
    return <section className="quickstart" aria-label="Wallet setup"><ReplaceDemo wallet={wallet} /></section>;
  }
  return (
    <section className="quickstart" aria-label="Wallet setup">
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
      {!pending && (manual ? (
        <div className="setup-buttons"><button type="button" className="btn primary" onClick={() => void wallet.startDemo()}>Resume setup</button></div>
      ) : children ?? (
        <div className="setup-buttons">
          <button type="button" className="btn primary" onClick={() => void wallet.startDemo()}>
            {step === "error" ? "Retry setup" : wallet.hasDemoWallet ? "Resume demo wallet" : "Create a demo wallet"}
          </button>
          <button type="button" className="btn" onClick={() => void wallet.connectFreighter()}>Connect Freighter</button>
        </div>
      ))}
    </section>
  );
}

interface StartProps {
  wallet: WalletHook;
  relay: FreeRelayHook;
  /** Somebody tried to send before they chose. */
  asked: boolean;
  encrypted: boolean;
  canQueue: boolean;
  edit: () => void;
  free: (model: RelayModel) => void;
  demo: () => void;
  freighter: () => void;
}

/** Each choice says who can read the messages. Nothing leaves until the user chooses. */
export function Start({ wallet, relay, asked, encrypted, canQueue, edit, free, demo, freighter }: StartProps) {
  const model = firstFree(relay.models);
  const guest = model?.guest;
  const step = wallet.demoProvisionStep;
  const sendAction = wallet.hasDemoWallet ? "Resume & send" : "Set up & send";
  const choices = useRef<HTMLDivElement>(null);
  // Bring the options into view above a phone keyboard. Enter alone must never select one.
  useEffect(() => { if (asked) choices.current?.focus(); }, [asked]);
  // Until the relay has answered once, its place stays free, so that nothing moves when it does.
  const [hasAnswered, setHasAnswered] = useState(!relay.loading);
  useEffect(() => { if (!relay.loading) setHasAnswered(true); }, [relay.loading]);
  return (
    <Quickstart wallet={wallet}>
      <div className="choices" role="group" aria-label="How to start" data-asked={asked} ref={choices} tabIndex={-1}
        onKeyDown={event => { if (asked && event.key === "Escape") edit(); }}>
        <button type="button" className="choice" onClick={demo}>
          <Icon name={encrypted ? "guard" : "exposed"} size={22} className={encrypted ? "choice-icon" : "choice-icon warning"} />
          <span className="choice-name">
            <strong>{encrypted ? "Private" : "Demo wallet"}</strong>
            <span className={encrypted ? "positive" : "warning"}>{encrypted ? "End-to-end encrypted" : "Plaintext"}</span>
          </span>
          <span className="choice-detail">{step === "error" ? "Retry wallet setup." : wallet.hasDemoWallet ? "Resume the demo wallet in this browser." :
            encrypted ? "Encrypted between you and the seller. Start with test USDC in a demo wallet." :
            "This model doesn’t encrypt messages. Set up a wallet with test USDC."}</span>
          <span className="choice-action">{asked && (canQueue ? sendAction : "Set up wallet")}<Icon name="send" size={18} /></span>
        </button>
        {guest && (
          <button type="button" className="choice" onClick={() => free(model)}>
            <Icon name="relay" size={22} className="choice-icon warning" />
            <span className="choice-name"><strong>Free</strong><span className="warning">Not end-to-end encrypted</span></span>
            <span className="choice-detail">{daily(guest)} without a wallet. Starcast’s relay can read your messages.</span>
            <span className="choice-action">{asked && "Send"}<Icon name="send" size={18} /></span>
          </button>
        )}
        {!guest && !hasAnswered && <span className="choice choice-gap" aria-hidden="true" />}
      </div>
      <p className="setup-hint">{!asked && "Already have a wallet? "}<button type="button" className="text-link" onClick={freighter}>Connect Freighter</button>
        {asked && <button type="button" className="text-link" onClick={edit}>Edit message</button>}
      </p>
    </Quickstart>
  );
}
