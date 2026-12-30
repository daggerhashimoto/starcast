import { type ReactNode, useEffect, useRef, useState } from "react";
import type { DemoProvisionStep, FreeRelayHook, RelayModel, WalletHook } from "../hooks/index.js";
import { number } from "./format.js";
import { availableGuest, daily } from "./relayWords.js";
import { Icon } from "./StarcastIcon.js";
import { Bar, CopyValue, Notice, Spinner } from "./ui.js";

/** What happens in each step, for somebody who has never used Stellar. */
const steps = [
  ["creating", "Creating your wallet in this browser"],
  ["friendbot", "Getting XLM for network fees"],
  ["trustline", "Enabling USDC in your wallet"],
  ["faucet", "Getting test USDC"],
  ["depositing", "Depositing test USDC"],
  ["approving", "Authorizing payments from this browser"],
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
        Delete this demo wallet? Try reloading first. After deletion, you’ll need its secret key to access the funds.
      </Notice>
      <div className="setup-buttons">
        <button type="button" className="btn destructive" onClick={() => void replace()}>Delete wallet and start over</button>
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
          <p>Copy your address. Choose Stellar Testnet on Circle’s site and request test USDC. Resume setup once you have at least 0.20 USDC.</p>
          <CopyValue value={wallet.address} label="wallet address" full />
          <Faucet url={wallet.manualFaucetUrl} />
        </div>
      )}
      {wallet.error && <Notice tone={manual ? "warning" : "error"}>
        {manual ? "We couldn’t add test USDC automatically." : wallet.error}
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
  checkDeposit?: () => void;
  edit: () => void;
  free: (model: RelayModel) => void;
  demo: () => void;
  freighter: () => void;
}

export function Start({ wallet, relay, asked, encrypted, canQueue, checkDeposit, edit, free, demo, freighter }: StartProps) {
  const model = availableGuest(relay);
  const guest = model?.guest;
  const left = model && relay.quota(model)?.turnsLeft;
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
      <div className="choices" role="group" aria-label="How to start" data-asked={asked} ref={choices} tabIndex={-1}>
        {checkDeposit ? <button type="button" className="choice" onClick={checkDeposit} aria-haspopup="dialog">
          <Icon name="wallet" size={22} className="choice-icon warning" />
          <span className="choice-name"><strong>Check deposit</strong></span>
          <span className="choice-detail">Check your last deposit in Wallet before continuing.</span>
          <span className="choice-action"><Icon name="launch" size={18} /></span>
        </button> : <button type="button" className="choice" onClick={demo}>
          <Icon name="wallet" size={22} className="choice-icon" />
          <span className="choice-name">
            <strong>Demo wallet</strong>
            {encrypted && <span className="positive">Encrypted</span>}
          </span>
          <span className="choice-detail">{step === "error" ? "Retry wallet setup." : wallet.hasDemoWallet ? "Resume the demo wallet in this browser." :
            "Try paid models with test USDC."}</span>
          <span className="choice-action">{asked && (canQueue ? sendAction : "Set up wallet")}<Icon name="send" size={18} /></span>
        </button>}
        {guest && (
          <button type="button" className="choice" onClick={() => free(model)}>
            <Icon name="relay" size={22} className="choice-icon" />
            <span className="choice-name"><strong>Free</strong></span>
            <span className="choice-detail">{left == null ? daily(guest) :
              `${number(left)} free ${left === 1 ? "reply" : "replies"} left today`}. No wallet needed.</span>
            <span className="choice-action">{asked && "Send free"}<Icon name="send" size={18} /></span>
          </button>
        )}
        {!guest && !hasAnswered && <span className="choice choice-gap" aria-hidden="true" />}
      </div>
      <p className="setup-hint">{!asked && "Have a wallet? "}<button type="button" className="text-link" onClick={freighter}>Connect Freighter</button>
        {asked && <button type="button" className="text-link" onClick={edit}>Edit message</button>}
      </p>
    </Quickstart>
  );
}
