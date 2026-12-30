import { useEffect, useState } from "react";
import type { V2ChatHook, VaultHook, WalletHook } from "../hooks/index.js";
import { formatStroops, parseAmount } from "../lib/amounts.js";
import { STARCAST_CONFIG } from "../lib/config.js";
import type { Transfer as PendingTransfer } from "../lib/transfers.js";
import { errorText } from "../lib/validate.js";
import { amount, plural, shorten } from "./format.js";
import { Faucet, needsSetup, Quickstart } from "./Quickstart.js";
import { Icon } from "./StarcastIcon.js";
import { CopyValue, Drawer, DrawerDetails, Notice, Refresh, Spinner } from "./ui.js";

interface VaultProps {
  wallet: WalletHook;
  vault: VaultHook;
  chat: V2ChatHook;
  onClose: () => void;
  openReceipts: () => void;
}

export function Vault({ wallet, vault, chat, onClose, openReceipts }: VaultProps) {
  const setup = needsSetup(wallet);
  const checkingSetup = setup && vault.unconfirmed.some(item => item.move === "deposit");
  const firstStep = !wallet.active && !wallet.isConnecting && !wallet.error;
  const busy = wallet.isConnecting || Boolean(vault.pending) || chat.isSettling || chat.isStreaming;
  return (
    <Drawer title="Wallet" onClose={onClose}>
      {wallet.address && <TransferChecks key={wallet.address} vault={vault} busy={busy} />}
      {setup && !checkingSetup && (
        <section className="drawer-section wallet-setup" data-start={firstStep}>
          {firstStep && <img src="/starcast/jewel.png" width={78} height={78} alt="" />}
          <h3>{wallet.active ? "Finish setting up your wallet" : "Connect to Stellar Testnet"}</h3>
          <p>Use test USDC to pay for replies. Create a demo wallet in this browser or connect Freighter.</p>
          <Quickstart wallet={wallet} />
          {firstStep && <p className="fine-print">Freighter may ask to let this tab use an earlier deposit. You can decline and still withdraw your available funds.</p>}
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
            <CopyValue value={wallet.address} label="Stellar address" />
            {wallet.mode === "freighter" && (
              <Notice tone="warning">
                Reloading or disconnecting clears this tab’s signing key. <button className="text-link" onClick={openReceipts}>
                  Review open payments
                </button> before disconnecting or reloading this page.
              </Notice>
            )}
            {!setup && wallet.error && (wallet.mode !== "freighter" || !vault.sessionAuthorized || !vault.moduleApproved) &&
              <Notice>{wallet.error} {wallet.mode === "freighter" && "You can retry approval below without depositing again."}</Notice>}
          </section>
          <section className="drawer-section wallet-balance" aria-label="Balance">
            <div className="between">
              <h3>Available balance</h3>
              <Refresh loading={vault.loading} refresh={vault.refresh} />
            </div>
            <p className="big-amount">{amount(vault.availableUsdc)} <span>USDC to spend on replies</span></p>
            <dl className="data-list">
              <div><dt>Reserved for open channels</dt><dd>{amount(vault.lockedUsdc)} USDC</dd></div>
              <div><dt>In your wallet</dt><dd>{amount(vault.walletUsdc)} USDC</dd></div>
            </dl>
            <div className="wallet-links">
              <button className="text-link" onClick={openReceipts}>
                <Icon name="voucher" size={16} />
                {vault.status && vault.activeChannels ? `${plural(vault.activeChannels, "open channel")} · Receipts` : "Receipts"}
              </button>
              {!!vault.activeChannels && <a className="text-link" href="#activity/channels" onClick={onClose}>Manage channels</a>}
            </div>
            {vault.error && <Notice>{vault.error}</Notice>}
            <FundingState vault={vault} />
            {!checkingSetup && vault.status?.account && vault.status.moduleFrozen === false && vault.status.moduleApproved !== null &&
              !(vault.moduleApproved && vault.sessionAuthorized) && (
              <>
                <p>Allow this session and the payment contract to use your deposit for replies.</p>
                <button className="btn primary" disabled={busy} onClick={() => void vault.approveModule()}>
                  {vault.pending === "approve" && <Spinner />}Approve this session
                </button>
              </>
            )}
          </section>
          <Transfer key={wallet.address} address={wallet.address} vault={vault} busy={busy} />
          <DrawerDetails title="Account and permissions">
            <dl className="data-list wallet-permissions" aria-label="Payment permissions">
              <div><dt>Network</dt><dd>Stellar Testnet</dd></div>
              <div><dt>For network fees</dt><dd>{amount(vault.walletXlm)} XLM</dd></div>
              <div><dt>Stellar address</dt><dd className="mono">{wallet.address}</dd></div>
              {wallet.sessionPkHex && <div><dt>Session public key</dt><dd><CopyValue value={wallet.sessionPkHex} label="session public key" /></dd></div>}
              {vault.status && <>
                <div><dt>Session key</dt><dd>{!vault.status.account ? "No deposit" : vault.sessionAuthorized ? "Authorized" : "Another key"}</dd></div>
                <div><dt>Channel approval</dt><dd>{vault.status.moduleApproved == null ? "Unknown" :
                  vault.status.moduleApproved ? "Approved by wallet" : "Approval needed"}</dd></div>
              </>}
            </dl>
            <p>A payment channel sets aside USDC for one seller. You pay for the tokens you use. The rest becomes available when the channel closes.</p>
          </DrawerDetails>
          <DrawerDetails title="Testnet contracts">
            <dl className="data-list">
              <div><dt>Deposits</dt><dd><CopyValue label="deposits contract" value={STARCAST_CONFIG.depositsContract} /></dd></div>
              <div><dt>Channels</dt><dd><CopyValue label="channels contract" value={STARCAST_CONFIG.channelsContract} /></dd></div>
              <div><dt>USDC</dt><dd><CopyValue label="USDC contract" value={STARCAST_CONFIG.usdcContract} /></dd></div>
            </dl>
          </DrawerDetails>
        </>
      )}
      {wallet.hasDemoWallet && (
        <DemoControls key={wallet.mode} wallet={wallet} busy={busy} />
      )}
      {!setup && <div className="drawer-section"><Faucet /></div>}
    </Drawer>
  );
}

function FundingState({ vault }: { vault: VaultHook }) {
  const { status, sessionAuthorized } = vault;
  if (!status) return vault.loading ? <p role="status">Reading Testnet balances…</p> :
    <p>Couldn’t load your balance. Refresh to try again before moving funds.</p>;
  const { account, moduleApproved, moduleFrozen } = status;
  return <>
    <div className="between payment-state">
      <span>New payment channels</span>
      <span className={moduleFrozen === false && moduleApproved && sessionAuthorized ? "positive" : "warning"}>
        {moduleFrozen ? "Frozen" : moduleApproved == null || moduleFrozen == null ? "Unknown" : !moduleApproved ? "Not approved" :
          !sessionAuthorized ? "Session approval needed" : "Approved"}
      </span>
    </div>
    {moduleFrozen ? <Notice tone="warning">You can still pay sellers, close existing channels and withdraw available USDC.</Notice> :
      (moduleFrozen == null || moduleApproved == null) && <Notice tone="warning">Couldn’t check channel permissions. Refresh to retry. Withdrawal is still available.</Notice>}
    {!status.exists || status.xlmStroops === 0n ? <p>Add Testnet XLM to this address for fees, then refresh.</p> :
      status.usdcStroops === null ? <p>Add a trustline for Circle Testnet USDC in your wallet, then refresh.</p> :
      !account && <p>Deposit test USDC first. You may need a second signature to approve the channel contract.</p>}
    {account && !sessionAuthorized && <p>Approving this session replaces the signing key for new channels. Open channels keep their original keys.</p>}
  </>;
}

function TransferChecks({ vault, busy }: { vault: VaultHook; busy: boolean }) {
  const [checking, check] = useState<string>();
  const [review, ask] = useState<string>();
  const [outcome, setOutcome] = useState("");
  const waiting = vault.unconfirmed;
  async function verify(transfer: PendingTransfer) {
    check(transfer.hash);
    ask(undefined);
    try {
      const status = await vault.checkTransfer(transfer);
      const name = transfer.move === "deposit" ? "Deposit" : "Withdrawal";
      setOutcome(status === "confirmed" ? `${name} confirmed on Testnet. Check the updated balance.` :
        status === "failed" ? `${name} failed on Testnet. Review the balance before trying again.` :
        "We can’t confirm this transfer yet. It may still go through.");
    } finally { check(undefined); }
  }
  useEffect(() => {
    if (busy) { setOutcome(""); ask(undefined); }
  }, [busy]);
  if (busy || (!waiting.length && !outcome)) return null;
  return (
    <section className="drawer-section" aria-label="Transfer status">
      {waiting.map(item => <div className="transfer-check" key={item.hash} role="region" aria-label="Check transaction">
        <strong>{item.move === "deposit" ? "Deposit" : "Withdrawal"} awaiting confirmation</strong>
        <CopyValue label="transaction hash" value={item.hash} />
        {item.temporary && <p role="alert">This reminder disappears when you leave. Save the transaction ID now.</p>}
        <p>Check the status before trying again. Both transfers could go through.</p>
        <button type="button" className="btn" disabled={busy || !!checking} onClick={() => void verify(item)}>
          {checking === item.hash && <Spinner />}Check status</button>
        {review !== item.hash ? <button type="button" className="text-link" disabled={busy || !!checking}
          onClick={() => ask(item.hash)}>I checked it elsewhere</button> :
          <>
            <p>Only clear this reminder if you’ve checked the transaction elsewhere.
              Clearing it won’t cancel or reverse the payment.</p>
            <div className="button-pair">
              <button type="button" className="btn" disabled={busy || !!checking}
                onClick={() => { vault.clearTransfer(item); ask(undefined); setOutcome(""); }}>Clear reminder</button>
              <button type="button" className="btn" onClick={() => ask(undefined)}>Cancel</button>
            </div>
          </>}
      </div>)}
      {outcome && <p role="status">{outcome}</p>}
    </section>
  );
}

function Transfer({ vault, busy, address }: { vault: VaultHook; busy: boolean; address: string }) {
  const [value, setValue] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const waiting = vault.unconfirmed;
  const normalized = value.trim().replace(/^\./, "0.");
  let requested: bigint | undefined;
  let problem = "";
  try { requested = parseAmount(normalized); } catch (err) { if (value.trim()) problem = errorText(err); }
  const status = vault.status;
  const available = status?.account?.availableStroops ?? 0n;
  const disabled = busy || !status || !requested;
  const enough = !!requested && requested <= available;
  const canDeposit = !!requested && !!status && status.moduleFrozen === false && status.moduleApproved !== null &&
    status.usdcStroops !== null && requested <= status.usdcStroops;

  async function transfer(action: "deposit" | "withdraw") {
    setConfirmation("");
    if (await vault[action](normalized)) {
      setConfirmation(`${action === "deposit" ? "Deposited" : "Withdrew"} ${normalized} USDC`);
    }
  }
  return (
    <section className="drawer-section wallet-transfer">
      <h3>Move USDC</h3>
      <p>Deposit from your wallet or withdraw available funds back to it.</p>
      <label className="input-shell">
        <input aria-label="USDC" inputMode="decimal" value={value} disabled={busy} placeholder="Enter an amount" autoComplete="off"
          onChange={e => { setValue(e.target.value); setConfirmation(""); }} />
        <span>USDC</span>
      </label>
      <div className="presets">
        {["0.05", "0.1", "0.25", "0.5", "1.0"].map(n => (
          <button type="button" key={n} className="btn compact" disabled={busy} aria-pressed={value === n}
            onClick={() => { setValue(n); setConfirmation(""); }}>{n}</button>
        ))}
      </div>
      {available > 0n && <button className="text-link use-available" type="button" disabled={busy}
        onClick={() => { setValue(formatStroops(available)); setConfirmation(""); }}>
        Use available amount · {formatStroops(available)} USDC</button>}
      {problem && <p className="warning" role="alert">{problem}</p>}
      {status && requested && !enough && available > 0n && <p className="fine-print">You can withdraw up to {formatStroops(available)} USDC.</p>}
      {status && requested && status.usdcStroops !== null && requested > status.usdcStroops &&
        <p className="fine-print">You can deposit up to {formatStroops(status.usdcStroops)} USDC.</p>}
      {requested && (enough || canDeposit) && <p className="transfer-preview">
        {formatStroops(requested)} Testnet USDC · Wallet {shorten(address)} · Deposit contract {shorten(STARCAST_CONFIG.depositsContract)}
      </p>}
      <div className="button-pair">
        <button type="button" className="btn" disabled={disabled || !canDeposit || waiting.some(t => t.move === "deposit")} onClick={() => void transfer("deposit")}>
          {vault.pending === "deposit" && <Spinner />}Deposit
        </button>
        <button type="button" className="btn" disabled={disabled || !enough || waiting.some(t => t.move === "withdraw")} onClick={() => void transfer("withdraw")}>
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
      <p>This key controls your demo wallet. Keep a private backup.</p>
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
          <Notice tone="warning">Delete this demo wallet from the browser? You’ll need its secret key to access the funds again.</Notice>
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
