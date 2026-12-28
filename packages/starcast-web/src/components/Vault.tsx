import { useEffect, useState } from "react";
import type { V2ChatHook, VaultHook, WalletHook } from "../hooks/index.js";
import { amount, plural, shorten } from "./format.js";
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

export function Vault({ wallet, vault, chat, onClose, openReceipts }: VaultProps) {
  const setup = needsSetup(wallet);
  const firstStep = !wallet.active && !wallet.isConnecting && !wallet.error;
  const busy = wallet.isConnecting || Boolean(vault.pending) || chat.isSettling || chat.isStreaming;
  return (
    <Drawer title="Wallet" onClose={onClose}>
      {setup && (
        <section className="drawer-section wallet-setup" data-start={firstStep}>
          {firstStep && <img src="/starcast/jewel.png" width={78} height={78} alt="" />}
          <h3>{wallet.active ? "Finish setting up your wallet" : "Connect to Stellar Testnet"}</h3>
          <p>Pay for replies with Testnet USDC. Use a demo wallet in this browser or connect your Freighter account.</p>
          <Quickstart wallet={wallet} />
        </section>
      )}
      {wallet.address && (
        <>
          <section className="drawer-section wallet-identity">
            <div className="between">
              <h3>{wallet.mode === "demo" ? "Demo wallet" : "Freighter"}</h3>
              <button type="button" className="text-link" onClick={wallet.disconnect} disabled={busy}>
                Disconnect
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
          <section className="drawer-section wallet-balance" aria-label="Balance">
            <div className="between">
              <h3>Balance</h3>
              <Refresh loading={vault.loading} refresh={vault.refresh} />
            </div>
            <p className="big-amount">{amount(vault.availableUsdc)} <span>USDC to spend on replies</span></p>
            <dl className="data-list">
              <div><dt>Reserved for open channels</dt><dd>{amount(vault.lockedUsdc)} USDC</dd></div>
              <div><dt>In your wallet</dt><dd>{amount(vault.walletUsdc)} USDC</dd></div>
              <div><dt>For network fees</dt><dd>{amount(vault.walletXlm)} XLM</dd></div>
            </dl>
            <button className="text-link" onClick={openReceipts}>
              <Icon name="voucher" size={16} />
              {vault.status ? `${plural(vault.activeChannels, "open channel")} · Receipts` : "Receipts"}
            </button>
            {vault.error && <Notice>{vault.error}</Notice>}
            {vault.status?.account && !(vault.moduleApproved && vault.sessionAuthorized) && (
              <>
                <p>Authorize this session key and the channels contract to use your deposit for replies.</p>
                <button className="btn primary" disabled={busy} onClick={() => void vault.approveModule()}>
                  {vault.pending === "approve" && <Spinner />}Approve this session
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
      <h3>Move USDC</h3>
      <p>Deposit from your wallet to pay for replies. You can withdraw the available balance at any time.</p>
      <label className="input-shell">
        <input aria-label="USDC" inputMode="decimal" value={value} disabled={busy} placeholder="0.00" autoComplete="off"
          onChange={e => { setValue(e.target.value); setConfirmation(""); }} />
        <span>USDC</span>
      </label>
      <div className="presets">
        {["0.1", "0.25", "0.5", "1.0"].map(n => (
          <button type="button" key={n} className="btn compact" disabled={busy} aria-pressed={value === n}
            onClick={() => { setValue(n); setConfirmation(""); }}>{n}</button>
        ))}
      </div>
      <div className="button-pair">
        <button type="button" className="btn primary" disabled={disabled} onClick={() => void transfer("deposit")}>
          {vault.pending === "deposit" && <Spinner />}Deposit
        </button>
        <button type="button" className="btn" disabled={disabled} onClick={() => void transfer("withdraw")}>
          {vault.pending === "withdraw" && <Spinner />}Withdraw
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
      <h3>Demo wallet key</h3>
      <p>Anyone with the secret key can use this account. Keep it private and back it up somewhere safe.</p>
      {secret && <code className="secret" translate="no">{secret}</code>}
      {!confirm ? (
        <>
          <button className="btn" disabled={busy || working} onClick={() => secret ? setSecret(null) : void reveal()}>
            {secret ? "Hide secret key" : "Export secret key"}
          </button>
          <button className="text-link danger" disabled={busy || working} onClick={() => { setSecret(null); setConfirm(true); }}>
            Delete demo wallet
          </button>
        </>
      ) : (
        <>
          <Notice tone="warning">Delete this browser’s demo wallet? Without the secret key you will lose access to its funds.</Notice>
          <div className="button-pair">
            <button className="btn" onClick={() => setConfirm(false)} disabled={working}>Cancel</button>
            <button className="btn destructive" disabled={busy || working} onClick={() => void remove()}>
              {working && <Spinner />}Confirm deletion
            </button>
          </div>
        </>
      )}
    </section>
  );
}
