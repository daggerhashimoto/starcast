import { useEffect, useState } from "react";
import type { V2ChatHook, VaultHook, WalletHook } from "../hooks/index.js";
import { amount, percent, plural, shorten } from "./format.js";
import { Faucet, needsSetup, Quickstart } from "./Quickstart.js";
import { Icon } from "./StarcastIcon.js";
import { CopyValue, Drawer, Notice, Refresh, Spinner } from "./ui.js";

interface VaultProps {
  wallet: WalletHook;
  vault: VaultHook;
  chat: V2ChatHook;
  onClose: () => void;
  openReceipts: () => void;
}

function Allocation({ available, reserved }: { available: number; reserved: number }) {
  const total = available + reserved;
  const share = total > 0 ? available / total : 0;
  return (
    <div className="allocation">
      <div className="allocation-bar" aria-hidden="true">
        {total > 0 && <><span style={{ flexGrow: share }} /><span className="reserved" style={{ flexGrow: 1 - share }} /></>}
      </div>
      <div className="between">
        <span>{total > 0 ? `${percent(share)} free to spend` : "Nothing deposited yet"}</span>
        {total > 0 && <span>{percent(1 - share)} held for sellers</span>}
      </div>
    </div>
  );
}

export function Vault({ wallet, vault, chat, onClose, openReceipts }: VaultProps) {
  const setup = needsSetup(wallet);
  const busy = wallet.isConnecting || Boolean(vault.pending) || chat.isSettling || chat.isStreaming;
  return (
    <Drawer title="Vault & Wallet" onClose={onClose}>
      {setup && (
        <section className="drawer-section wallet-setup">
          <h3>{wallet.active ? "Finish setting up your wallet" : "Connect to Stellar Testnet"}</h3>
          <p>Try a demo wallet in this browser or use your own Freighter account. Payments use Testnet USDC.</p>
          <Quickstart wallet={wallet} />
        </section>
      )}
      {wallet.address && (
        <>
          <section className="drawer-section">
            <div className="between">
              <h3 className="inline"><Icon name="wallet" size={18} />{wallet.mode === "demo" ? "Demo wallet" : "Freighter"}</h3>
              <button type="button" className="text-link" onClick={wallet.disconnect} disabled={busy}>
                <Icon name="close" size={12} />Disconnect
              </button>
            </div>
            <CopyValue value={wallet.address} label="Stellar address" full />
            {wallet.sessionPkHex && <p>Session public key <span className="mono">{shorten(wallet.sessionPkHex, 12)}</span></p>}
            {wallet.mode === "freighter" && (
              <Notice tone="warning">
                Freighter’s session key lives in memory. <button className="text-link" onClick={openReceipts}>
                  Settle open channels
                </button> before disconnecting or reloading this page.
              </Notice>
            )}
            {!setup && wallet.error && <Notice>{wallet.error}</Notice>}
          </section>
          <section className="drawer-section" aria-label="Vault">
            <div className="between">
              <h3 className="inline"><Icon name="ledger" size={18} />Balances</h3>
              <Refresh loading={vault.loading} refresh={vault.refresh} />
            </div>
            {vault.availableUsdc !== null && <Allocation available={vault.availableUsdc} reserved={vault.lockedUsdc ?? 0} />}
            <dl className="balance-grid">
              <div><dt>Available</dt><dd className="positive">{amount(vault.availableUsdc)} <span>USDC</span></dd></div>
              <div><dt>Reserved</dt><dd>{amount(vault.lockedUsdc)} <span>USDC</span></dd></div>
              <div><dt>Wallet USDC</dt><dd>{amount(vault.walletUsdc)} <span>USDC</span></dd></div>
              <div><dt>Wallet XLM</dt><dd>{amount(vault.walletXlm)} <span>XLM</span></dd></div>
            </dl>
            <button className="text-link" onClick={openReceipts}>
              {vault.status ? plural(vault.activeChannels, "open channel") : "View channels"} · Receipts & settlement
            </button>
            {vault.error && <Notice>{vault.error}</Notice>}
            {vault.status?.account && !(vault.moduleApproved && vault.sessionAuthorized) && (
              <>
                <p>Authorize this session key and the channels contract to use your deposit for replies.</p>
                <button className="btn primary" disabled={busy} onClick={() => void vault.approveModule()}>
                  {vault.pending === "approve" ? <Spinner /> : <Icon name="signature" size={17} />} Approve Session
                </button>
              </>
            )}
          </section>
          <Transfer vault={vault} busy={busy} />
        </>
      )}
      {wallet.hasDemoWallet && (
        <DemoControls key={wallet.mode} wallet={wallet} busy={busy} />
      )}
      {!setup && <div className="drawer-section"><Faucet /></div>}
    </Drawer>
  );
}

function Transfer({ vault, busy }: { vault: VaultHook; busy: boolean }) {
  const [value, setValue] = useState("0.1");
  const [confirmation, setConfirmation] = useState("");
  const disabled = busy || !vault.status || !value.trim();

  async function transfer(action: "deposit" | "withdraw") {
    setConfirmation("");
    const normalized = value.trim().replace(/^\./, "0.");
    if (await vault[action](normalized)) {
      setConfirmation(`${action === "deposit" ? "Deposited" : "Withdrew"} ${normalized} USDC`);
    }
  }
  return (
    <section className="drawer-section">
      <h3 className="inline"><Icon name="credits" size={18} />Move USDC</h3>
      <p>Deposit from your wallet to pay for replies. You can withdraw the available balance at any time.</p>
      <label className="input-shell">
        <input aria-label="USDC" inputMode="decimal" value={value} disabled={busy} placeholder="0.00" autoComplete="off"
          onChange={e => { setValue(e.target.value); setConfirmation(""); }} />
        <span>USDC</span>
      </label>
      <div className="presets">
        {["0.1", "0.25", "0.5", "1.0"].map(n => (
          <button type="button" key={n} className="btn secondary compact" disabled={busy} aria-pressed={value === n}
            onClick={() => { setValue(n); setConfirmation(""); }}>{n}</button>
        ))}
      </div>
      <div className="button-pair">
        <button type="button" className="btn primary" disabled={disabled} onClick={() => void transfer("deposit")}>
          {vault.pending === "deposit" ? <Spinner /> : <Icon name="credits" size={17} />}Deposit
        </button>
        <button type="button" className="btn secondary" disabled={disabled} onClick={() => void transfer("withdraw")}>
          {vault.pending === "withdraw" ? <Spinner /> : <Icon name="refund" size={16} />}Withdraw
        </button>
      </div>
      {confirmation && <p className="positive inline" role="status"><Icon name="check" size={13} />{confirmation}</p>}
    </section>
  );
}

function DemoControls({ wallet, busy }: { wallet: WalletHook; busy: boolean }) {
  const [secret, setSecret] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [working, setWorking] = useState(false);
  useEffect(() => {
    const hide = () => { if (document.hidden) setSecret(null); };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, []);
  async function reveal() {
    setWorking(true);
    const result = await wallet.exportDemoSecret();
    if (!document.hidden) setSecret(result);
    setWorking(false);
  }
  async function remove() {
    setWorking(true);
    await wallet.clearDemoWallet();
    setWorking(false);
    setConfirm(false);
  }
  return (
    <section className="drawer-section">
      <h3 className="inline"><Icon name="signature" size={18} />Demo wallet keys</h3>
      <p>Anyone with the secret key can use this account. Keep it private and back it up somewhere safe.</p>
      {secret && <code className="secret" translate="no">{secret}</code>}
      {!confirm ? (
        <>
          <button className="btn secondary" disabled={busy || working} onClick={() => secret ? setSecret(null) : void reveal()}>
            {secret ? <><Icon name="guard" size={16} />Hide secret key</> : <><Icon name="exposed" size={16} />Export Secret Key</>}
          </button>
          <button className="text-link danger" disabled={busy || working} onClick={() => { setSecret(null); setConfirm(true); }}>
            <Icon name="remove" size={14} />Delete Demo Wallet
          </button>
        </>
      ) : (
        <>
          <Notice tone="warning">Delete this browser’s demo wallet? Without the secret key you will lose access to its funds.</Notice>
          <div className="button-pair">
            <button className="btn secondary" onClick={() => setConfirm(false)} disabled={working}>Cancel</button>
            <button className="btn destructive" disabled={busy || working} onClick={() => void remove()}>
              {working && <Spinner />}Confirm deletion
            </button>
          </div>
        </>
      )}
    </section>
  );
}
