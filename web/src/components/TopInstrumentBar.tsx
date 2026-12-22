import { useState } from "react";
import { Icon, Star } from "./Icon";
import { CopyButton, Notice, PanelLink, Sheet } from "./Controls";
import { formatBalanceUsdc, stellarExpertAccountUrl, truncateId } from "../config/contracts";
import type { WalletMode, WalletState } from "../types/soroban";
import type { VaultController } from "../lib/useVault";
import type { Navigation } from "./chat/navigation";
import { VaultPill } from "./chat/VaultPanels";
import { NetworkButton, WalletButton } from "./chat/WalletControls";
import "../styles/header.css";

interface TopInstrumentBarProps {
  vault: VaultController;
  nav: Navigation;
  wallet: WalletState;
  orbit: boolean;
  leaving?: boolean;
}

export function TopInstrumentBar({ nav, wallet, orbit, vault, leaving }: TopInstrumentBarProps) {
  const toggle = (next: "history" | "activity" | "orbit") =>
    nav.show(nav.panel === next ? null : next);
  return (
    <header className={`sc-header${vault.enabled ? " has-vault" : ""}`} inert={leaving}>
      <div className="sc-header-left">
        <button className="sc-brand" onClick={() => nav.go("stream")} aria-label="Starcast chat">
          <Star size={32} />
          Starcast
        </button>
        {orbit && (
          <button
            className="sc-orbit-trigger"
            aria-label="Orbit menu"
            aria-haspopup="dialog"
            aria-expanded={nav.panel === "orbit"}
            onClick={() => toggle("orbit")}
          >
            <Icon name="orbit" />
            <span>Orbit</span>
          </button>
        )}
      </div>
      <nav className="sc-header-right" aria-label="Starcast navigation">
        <button
          className="sc-desktop-nav"
          aria-label={nav.panel === "history" ? "Collapse chats" : "Open chats"}
          aria-expanded={nav.panel === "history"}
          title="Search chats (⌘ K or Ctrl K)"
          onClick={() => toggle("history")}
        >
          Chats
        </button>
        <button
          className="sc-desktop-nav"
          aria-expanded={nav.panel === "activity"}
          onClick={() => toggle("activity")}
        >
          Activity
        </button>
        <i className="sc-divider sc-desktop-nav" />
        <NetworkButton nav={nav} wallet={wallet} />
        <VaultPill vault={vault} nav={nav} />
        <WalletButton nav={nav} wallet={wallet} />
        <button
          className="sc-compact-nav sc-icon-button"
          onClick={() => nav.show("history")}
          aria-label="Open chats and navigation"
          aria-haspopup="dialog"
        >
          <Icon name="sidebar" size={19} />
        </button>
      </nav>
    </header>
  );
}

interface WalletSheetProps {
  wallet: WalletState;
  nav: Navigation;
  locked: boolean;
  /** This wallet has USDC in a vault, so its key must not be replaced. */
  holdsVault: boolean;
  busy: boolean;
  onSwitchWalletMode: (mode: WalletMode) => void;
  onFundSessionWallet: () => Promise<boolean>;
  onConnectFreighter: () => Promise<void>;
  onRefreshBalance: () => Promise<void>;
  /** Swap test XLM for test USDC. A connected wallet approves it in the extension. */
  onGetTestUsdc: () => Promise<void>;
  onRotate: () => void;
}

export function WalletSheet({
  wallet,
  nav,
  locked,
  holdsVault,
  busy,
  onSwitchWalletMode,
  onFundSessionWallet,
  onConnectFreighter,
  onRefreshBalance,
  onGetTestUsdc,
  onRotate,
}: WalletSheetProps) {
  const [refreshing, setRefreshing] = useState(false);
  const [buying, setBuying] = useState(false);
  const [buyError, setBuyError] = useState("");
  const [rotate, setRotate] = useState(false);
  const waiting = wallet.busy || busy || refreshing;
  const session = wallet.mode === "session";
  const connect = (
    <button
      className={wallet.address ? "sc-button" : "sc-primary"}
      disabled={waiting || locked}
      onClick={onConnectFreighter}
    >
      {wallet.busy ? "Connecting…" : wallet.address ? "Reconnect Freighter" : "Connect Freighter"}{" "}
      <Icon name="wallet" />
    </button>
  );
  return (
    <Sheet title="Wallet" icon="wallet" className="sc-wallet-sheet" onClose={() => nav.show(null)}>
      <section className="sc-wallet-balance">
        {wallet.address ? (
          <>
            <strong>
              {wallet.trustline === false
                ? "No USDC"
                : wallet.paymentUnits !== null
                  ? formatBalanceUsdc(wallet.paymentUnits)
                  : "—"}{" "}
              {wallet.trustline !== false && <small>USDC</small>}
            </strong>
            <p>Test USDC is free money on Stellar’s test network. It has no cash value.</p>
          </>
        ) : (
          <>
            <strong className="is-text">Wallet disconnected</strong>
            <p>Connect Freighter to pay with the test money in your own wallet.</p>
          </>
        )}
        <div className="sc-wallet-facts">
          <span>
            <i className={wallet.networkMatch ? "sc-led" : "sc-led is-warning"} />
            {wallet.networkMatch ? "Stellar Testnet" : "Wrong network"}
          </span>
          {wallet.funded && (
            <span>{wallet.balanceXlm?.replace(/(\.\d{2}\d*?)0+$/, "$1") ?? "—"} XLM for fees</span>
          )}
          {wallet.funded && wallet.trustline === false && <span>No USDC trustline yet</span>}
        </div>
        <button
          className="sc-icon-button"
          aria-label="Refresh wallet balance"
          title="Refresh wallet balance"
          disabled={waiting || !wallet.address}
          onClick={async () => {
            setRefreshing(true);
            try {
              await onRefreshBalance();
            } finally {
              setRefreshing(false);
            }
          }}
        >
          <Icon name="refresh" size={17} className={refreshing ? "sc-spin" : ""} />
        </button>
      </section>
      {(wallet.error || buyError) && (
        <div className="sc-error" role="alert">
          {wallet.error || buyError}
        </div>
      )}
      {session && !wallet.funded && (
        <button className="sc-primary" disabled={waiting} onClick={onFundSessionWallet}>
          <Icon name="plus" size={16} />
          {wallet.busy ? "Funding…" : "Fund with test XLM and USDC"}
        </button>
      )}
      {!session && !wallet.address && connect}
      {wallet.address &&
        wallet.funded &&
        (wallet.trustline === false || wallet.paymentUnits === 0n) && (
          <button
            className="sc-primary"
            disabled={waiting || buying || !wallet.networkMatch}
            onClick={async () => {
              setBuying(true);
              setBuyError("");
              try {
                await onGetTestUsdc();
              } catch (err) {
                setBuyError(err instanceof Error ? err.message : String(err));
              } finally {
                setBuying(false);
              }
            }}
          >
            <Icon name="plus" size={16} />
            {buying ? "Getting test USDC…" : "Get test USDC"}
          </button>
        )}
      <section className="sc-wallet-kind">
        <h3>Pay from</h3>
        <div className="sc-choices" role="group" aria-label="Wallet type">
          <button
            disabled={waiting || locked}
            aria-pressed={session}
            onClick={() => onSwitchWalletMode("session")}
          >
            Session wallet
          </button>
          <button
            disabled={waiting || locked}
            aria-pressed={!session}
            onClick={() => {
              setRotate(false);
              onSwitchWalletMode("freighter");
            }}
          >
            Freighter
          </button>
        </div>
        {locked && (
          <div className="sc-note">
            <Icon name="guard" size={17} />
            <div>
              <strong>Wallet changes locked</strong>
              <p>Settle open channels before changing wallets or replacing a session key.</p>
            </div>
          </div>
        )}
        <p>
          {session
            ? "This browser holds your key, encrypted. Before your first message, the wallet gets free test XLM from Friendbot for network fees and swaps some for test USDC."
            : "Set Freighter to Stellar Testnet. It holds your key and asks you to approve each deposit. Payments are in USDC; Starcast never swaps for you without asking. This tab signs each payment with a key it keeps only in memory, so settle before reloading or closing."}
        </p>
        {!session && !wallet.freighterAvailable && (
          <p>No extension detected. You can also use a session wallet.</p>
        )}
        {wallet.address && (
          <div className="sc-wallet-address">
            <a
              className="sc-link"
              href={stellarExpertAccountUrl(wallet.address)}
              target="_blank"
              rel="noreferrer"
              title={wallet.address}
            >
              {truncateId(wallet.address, 4, 4)} <Icon name="launch" size={13} />
            </a>
            <CopyButton value={wallet.address} label="Copy wallet address" />
          </div>
        )}
        {!session && wallet.address && connect}
        {session && holdsVault && !locked && (
          <p>This key owns your vault. Withdraw its balance before you replace the key.</p>
        )}
        {session &&
          !locked &&
          !holdsVault &&
          (rotate ? (
            <div className="sc-stack">
              <Notice warning>
                Replacing this key removes access to this wallet from Starcast. Its test balance
                will stay at the old address.
              </Notice>
              <div className="sc-row">
                <button className="sc-button" onClick={() => setRotate(false)}>
                  Cancel
                </button>
                <button
                  className="sc-button sc-danger"
                  disabled={waiting || locked}
                  onClick={() => {
                    onRotate();
                    setRotate(false);
                  }}
                >
                  Replace key
                </button>
              </div>
            </div>
          ) : (
            <button
              className="sc-text-action"
              disabled={waiting || locked}
              onClick={() => setRotate(true)}
            >
              <Icon name="refresh" size={15} />
              New session key
            </button>
          ))}
      </section>
      <div className="sc-settings-links">
        <PanelLink icon="ledger" onClick={() => nav.show("activity")}>
          Activity
        </PanelLink>
        <PanelLink icon="network" onClick={() => nav.show("config")}>
          Provider and contracts
        </PanelLink>
        <PanelLink icon="archive" onClick={() => nav.go("archive")}>
          Archived R&amp;D
        </PanelLink>
      </div>
    </Sheet>
  );
}
