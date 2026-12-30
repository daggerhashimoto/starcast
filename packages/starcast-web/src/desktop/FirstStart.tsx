import { type ReactNode, useEffect, useRef } from "react";
import { Star } from "../components/StarcastIcon.js";
import { CopyButton } from "../components/ui.js";
import type { WalletHook } from "../hooks/useWallet.js";
import { isMac } from "./host.js";
import { sentence, setupProgress } from "./words.js";

interface FirstStartProps {
  wallet: WalletHook;
  setUp: () => void;
  /** Goes on to the chats without a wallet that can pay. */
  later: () => void;
  removeWallet: () => void;
}

/** From nothing to a balance: one button, one bar, and a way on from everything that can go wrong. */
export function FirstStart({ wallet, setUp, later, removeWallet }: FirstStartProps) {
  const { demoProvisionStep: step, isConnecting, address, manualFaucetUrl } = wallet;
  if (wallet.isDemoUnreadable) {
    return (
      <Card title="Your wallet didn’t open"
        text={`${isMac ? "The keychain" : "This computer’s key store"} couldn’t open your wallet key. Unlock your key store and try again.`}>
        <Main onClick={setUp} disabled={isConnecting}>Try Again</Main>
        <button type="button" className="quiet" onClick={later}>View chats only</button>
        <button type="button" className="quiet" onClick={removeWallet}>Delete this wallet…</button>
      </Card>
    );
  }
  if (step === "needs_manual_faucet" && address) {
    return (
      <Card title="Add test USDC"
        text="We couldn’t add test USDC automatically. Send at least 0.20 Testnet USDC to this address. Setup will resume automatically.">
        <Address address={address} />
        <a className="btn main-btn big" href={manualFaucetUrl ?? undefined} target="_blank" rel="noreferrer">Open Circle’s Faucet</a>
        <button type="button" className="quiet" onClick={later}>Do this later</button>
      </Card>
    );
  }
  if (step === "error" && !isConnecting) {
    return (
      <Card title="Setup stopped" text={`${sentence(wallet.error ?? "Something went wrong")} Try again to resume setup.`} isAlert>
        <Main onClick={setUp}>Try Again</Main>
        <button type="button" className="quiet" onClick={later}>Do this later</button>
      </Card>
    );
  }
  if (isConnecting || step === "ready") {
    const { text, done } = setupProgress(step);
    return (
      <Card title="Setting up">
        <p role="status">{text}</p>
        <div className="track" role="progressbar" aria-label="Setup" aria-valuenow={Math.round(done * 100)}>
          <i style={{ width: `${done * 100}%` }} />
        </div>
      </Card>
    );
  }
  return (
    <Card title="Set up Starcast"
      text={`Starcast creates a wallet on this ${isMac ? "Mac" : "computer"} and requests test USDC for your first chats. The key stays in your ${isMac ? "keychain" : "system’s key store"}.`}>
      <Main onClick={setUp}>Set Up</Main>
    </Card>
  );
}

function Card({ title, text, isAlert, children }: { title: string; text?: string; isAlert?: boolean; children: ReactNode }) {
  return (
    <main className="start">
      <header className="bar" data-tauri-drag-region />
      <div className="in-start">
        <Star size={44} />
        <h1>{title}</h1>
        {text && <p role={isAlert ? "alert" : undefined}>{text}</p>}
        {children}
      </div>
    </main>
  );
}

function Main({ children, onClick, disabled }: { children: ReactNode; onClick: () => void; disabled?: boolean }) {
  const button = useRef<HTMLButtonElement>(null);
  // Return presses it, as in any dialog of the system.
  useEffect(() => button.current?.focus({ preventScroll: true }), []);
  return <button ref={button} type="button" className="btn main-btn big" disabled={disabled} onClick={onClick}>{children}</button>;
}

export function Address({ address }: { address: string }) {
  return (
    <div className="addr">
      <span className="mono text" title={address}>{address}</span>
      <CopyButton value={address} label="address" text />
    </div>
  );
}
