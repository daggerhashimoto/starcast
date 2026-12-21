import { useState } from "react";
import { Icon, Star } from "./Icon";
import { CopyButton, Notice, PanelLink, Sheet } from "./Controls";
import { formatBalanceUsdc, stellarExpertAccountUrl, truncateId } from "../config/contracts";
import type { WalletMode, WalletState } from "../types/soroban";
import type { VaultController } from "../lib/useVault";
import type { Navigation } from "./chat/navigation";
import { VaultPill } from "./chat/VaultPanels";

interface TopInstrumentBarProps {
  vault: VaultController;
  nav: Navigation;
  wallet: WalletState;
  orbit: boolean;
}

export function TopInstrumentBar({ nav, wallet, orbit, vault }: TopInstrumentBarProps) {
  const toggle = (next: "history" | "activity" | "wallet" | "config" | "orbit") =>
    nav.show(nav.panel === next ? null : next);
  return (
    <header className={`sc-header${vault.enabled ? " has-vault" : ""}`}>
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
          aria-label={nav.panel === "history" || nav.pinned ? "Collapse chats" : "Open chats"}
          aria-expanded={nav.panel === "history" || nav.pinned}
          title="Search chats (⌘ K or Ctrl K)"
          onClick={() => (nav.pinned ? nav.togglePin?.() : toggle("history"))}
        >
          <Icon name="chats" size={17} />
          Chats
        </button>
        <button
          className="sc-desktop-nav"
          aria-expanded={nav.panel === "activity"}
          onClick={() => toggle("activity")}
        >
          <Icon name="ledger" size={17} />
          Activity
        </button>
        <i className="sc-divider sc-desktop-nav" />
        <button
          className="sc-network"
          aria-label={wallet.networkMatch ? "Stellar Testnet" : "Wrong network"}
          title="Provider and contract settings"
          onClick={() => toggle("config")}
        >
          <i className={wallet.networkMatch ? "sc-led" : "sc-led is-warning"} />
          {wallet.networkMatch ? (
            <span>
              <span className="sc-desktop-only">Stellar </span>Testnet
            </span>
          ) : (
            "Wrong network"
          )}
        </button>
        <VaultPill vault={vault} nav={nav} />
        <button
          className="sc-wallet"
          onClick={() => toggle("wallet")}
          aria-label="Wallet menu"
          aria-expanded={nav.panel === "wallet"}
        >
          <Icon
            name={wallet.busy ? "loading" : "wallet"}
            className={wallet.busy ? "sc-spin" : ""}
            size={18}
          />
          <span>
            {wallet.mode === "session"
              ? "Session wallet"
              : wallet.address
                ? truncateId(wallet.address, 4, 4)
                : "Connect wallet"}
          </span>
          <Icon name="down" size={14} />
        </button>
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
  return (
    <Sheet title="Wallet" icon="wallet" onClose={() => nav.show(null)}>
      <div className="sc-choices" aria-label="Wallet type">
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
      <section className="sc-wallet-balance">
        <div className="sc-split">
          <span className="sc-row sc-small">
            <i className={wallet.networkMatch ? "sc-led" : "sc-led is-warning"} />
            {wallet.networkMatch ? "Stellar Testnet" : "Wrong network"}
          </span>
          <button
            className="sc-icon-button"
            aria-label="Refresh wallet balance"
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
            <Icon name="refresh" size={16} className={refreshing ? "sc-spin" : ""} />
          </button>
        </div>
        <strong>
          {wallet.trustline === false
            ? "No USDC"
            : wallet.paymentUnits !== null
              ? formatBalanceUsdc(wallet.paymentUnits)
              : "—"}{" "}
          {wallet.trustline !== false && <small>USDC</small>}
        </strong>
        {wallet.funded && (
          <span className="sc-small">
            {wallet.trustline === false ? "No USDC trustline yet · " : ""}
            {wallet.balanceXlm?.replace(/(\.\d{2}\d*?)0+$/, "$1") ?? "—"} XLM for fees
          </span>
        )}
        {wallet.address ? (
          <div className="sc-row">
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
        ) : (
          <p>Wallet disconnected</p>
        )}
      </section>
      {(wallet.error || buyError) && (
        <div className="sc-error" role="alert">
          {wallet.error || buyError}
        </div>
      )}
      {wallet.address &&
        wallet.funded &&
        (wallet.trustline === false || wallet.paymentUnits === 0n) && (
          <button
            className="sc-button"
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
      <div className="sc-stack">
        <h3>{session ? "This browser holds your key" : "Freighter holds your key"}</h3>
        <p>
          {session
            ? "This wallet is for Testnet. Starcast encrypts the key in this browser. Before your first message it gets free test XLM from Friendbot for fees and swaps some for test USDC."
            : "Connect Freighter on Stellar Testnet and approve the deposit in your wallet. Payments are in USDC; Starcast never swaps for you without asking. This tab signs vouchers with an in-memory session key—settle before reloading or closing."}
        </p>
      </div>
      {session ? (
        <>
          {!wallet.funded && (
            <button
              className="sc-primary"
              disabled={waiting || wallet.funded}
              onClick={onFundSessionWallet}
            >
              <Icon name={wallet.funded ? "check" : "plus"} size={16} />
              {wallet.busy ? "Funding…" : wallet.funded ? "Wallet funded" : "Fund with test XLM and USDC"}
            </button>
          )}
          {holdsVault && !locked && (
            <p className="sc-small">
              This key owns your vault. Withdraw its balance before you replace the key.
            </p>
          )}
          {!locked &&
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
        </>
      ) : (
        <>
          <button className="sc-primary" disabled={waiting || locked} onClick={onConnectFreighter}>
            {wallet.busy
              ? "Connecting…"
              : wallet.address
                ? "Reconnect Freighter"
                : "Connect Freighter"}{" "}
            <Icon name="wallet" />
          </button>
          {!wallet.freighterAvailable && (
            <p className="sc-small">No extension detected. You can also use a session wallet.</p>
          )}
        </>
      )}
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
      {locked && (
        <div className="sc-stack">
          <div className="sc-row">
            <Icon name="guard" size={17} />
            Wallet changes locked
          </div>
          <p>Settle open channels before changing wallets or replacing a session key.</p>
        </div>
      )}
    </Sheet>
  );
}
