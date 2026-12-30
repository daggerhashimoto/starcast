import { type RefObject, useEffect, useState } from "react";
import { CopyButton } from "../components/ui.js";
import { parseAmount } from "../lib/amounts.js";
import type { Transfer } from "../lib/transfers.js";
import { errorText } from "../lib/validate.js";
import { Address } from "./FirstStart.js";
import { exact } from "./money.js";
import { Facts, Popover, Sheet } from "./parts.js";
import { SettleResults, type Settling } from "./settling.js";
import type { MoneyHook } from "./useMoney.js";
import { sentence } from "./words.js";

interface PurseProps {
  anchor: RefObject<HTMLElement | null>;
  money: MoneyHook;
  settling: Settling;
  /** Why the balance could not be read, or why the last transaction failed. */
  error: string | null;
  /** The wallet can take money in and out. */
  isReady: boolean;
  onRefresh: () => void;
  onAdd: () => void;
  onWithdraw: () => void;
  onClose: () => void;
}

export function Purse({ anchor, money, settling, error, isReady, onRefresh, onAdd, onWithdraw, onClose }: PurseProps) {
  const { balance, held, arriving, kept, hasStuck } = money;
  const withdrawal = money.unconfirmed.some(item => item.move === "withdraw");
  return (
    <Popover anchor={anchor} label="Balance" className="funds" onClose={onClose}>
      <Facts rows={[
        ["Balance", balance === null ? "–" : `${exact(balance)} USDC`],
        ["Held for open chats", `${exact(held)} USDC`],
        arriving > 0n && ["On its way in", `${exact(arriving)} USDC`],
        kept > 0n && [withdrawal ? "Kept in wallet" : "Withdrawn", `${exact(kept)} USDC`],
      ]} />
      {money.unconfirmed.length > 0 ? (
        <div className="hint" role="status">
          <p>Automatic deposits are paused until you check the last transfer.</p>
          <button type="button" className="btn" onClick={withdrawal ? onWithdraw : onAdd}>Review Transfer…</button>
        </div>
      ) : money.withdrawalReview ? (
        <div className="hint" role="status">
          <p>Automatic deposits are paused. Check how much to leave in your wallet.</p>
          <button type="button" className="btn" onClick={onWithdraw}>Review Withdrawal…</button>
        </div>
      ) : hasStuck && money.depositsPaused ? (
        <div className="hint" role="status">
          <p>Check your wallet before adding {exact(arriving)} USDC.</p>
          <button type="button" className="btn" onClick={onAdd}>Review Deposit…</button>
        </div>
      ) : hasStuck ? (
        <div className="hint" role="alert">
          <p>{exact(arriving)} USDC arrived in your wallet but couldn’t be added to your chat balance. {error && sentence(error)}</p>
          <button type="button" className="btn" onClick={money.retry}>Try Again</button>
        </div>
      ) : error && (
        <div className="hint" role="alert">
          <p>{balance === null ? "Can’t read your balance." : sentence(error)}</p>
          <button type="button" className="btn" onClick={onRefresh}>Refresh</button>
        </div>
      )}
      <SettleResults settling={settling} />
      <button type="button" className="link channels-link" onClick={() => settling.inspect()}>Manage Channels…</button>
      <div className="pair">
        <button type="button" className="btn" onClick={onAdd}>Add Funds…</button>
        <button type="button" className="btn" disabled={!withdrawal && (!isReady || (balance === 0n && kept === 0n))} onClick={onWithdraw}>Withdraw…</button>
      </div>
    </Popover>
  );
}

function TransferRecovery({ money, resolved }: { money: MoneyHook; resolved?: () => void }) {
  const [review, setReview] = useState("");
  const [outcome, setOutcome] = useState("");
  const withdrawal = money.withdrawalReview;
  const name = (item: Transfer) => item.move === "withdraw" ? "Withdrawal" : "Deposit";
  const resolve = async (item: Transfer, action: "clear" | "check") => {
    setReview("");
    setOutcome("");
    const status = await money.resolveTransfer(item, action);
    if (status !== "unknown" && item.move === "withdraw") resolved?.();
    setOutcome(status === "confirmed" ? `${name(item)} confirmed on Testnet. Check the updated balance.` :
      status === "failed" ? `${name(item)} failed on Testnet. Check your balance before trying again.` :
      status === "cleared" ? "Reminder cleared. Clearing it didn’t send or reverse a transaction." :
      "We can’t confirm this transfer yet. It may have gone through. Check again before retrying.");
  };
  return <>
    {money.unconfirmed.map(item => (
      <section className="transfer-recovery" key={item.hash} aria-label="Check transaction">
        <strong>{name(item)} awaiting confirmation</strong>
        <p>Automatic deposits are paused. Repeating this transfer could move the money twice.</p>
        {item.temporary && <p className="warn">This reminder disappears when you close the window. Copy the transaction ID now.</p>}
        <div className="addr">
          <span className="mono" title={item.hash}>{item.hash}</span>
          <CopyButton value={item.hash} label="transaction hash" text />
        </div>
        {review === item.hash ? <>
          <p>Only clear this reminder if you’ve checked the transaction elsewhere. Clearing won’t cancel or reverse it.
            {item.move === "withdraw" && " Clearing won’t move funds back into your chat balance."}</p>
          <div className="transfer-actions">
            <button type="button" className="btn" disabled={!!money.checking} onClick={() => void resolve(item, "clear")}>Clear reminder</button>
            <button type="button" className="link" onClick={() => setReview("")}>Keep reminder</button>
          </div>
        </> : <div className="transfer-actions">
          <button type="button" className="btn" disabled={!!money.checking} onClick={() => void resolve(item, "check")}>
            {money.checking?.hash === item.hash ? "Checking…" : "Check status"}
          </button>
          <button type="button" className="link" disabled={!!money.checking} onClick={() => setReview(item.hash)}>I checked it elsewhere</button>
        </div>}
      </section>
    ))}
    {outcome && <p className="hint" role="status">{outcome}</p>}
    {withdrawal && !money.unconfirmed.length && !money.checking && (
      <section className="transfer-recovery" aria-label="Review withdrawal">
        <strong>Automatic deposits are paused</strong>
        <p>Starcast couldn’t check how much to leave in your wallet. Wait for any withdrawals to arrive before resuming.
          Later payments to this wallet will go into your chat balance.</p>
        {withdrawal.inAccount === null ? <p>Refreshing your wallet balance…</p> : (
          <div className="transfer-actions">
            {withdrawal.inAccount > 0n && <button type="button" className="btn" onClick={() => withdrawal.resume(true)}>
              Keep {exact(withdrawal.inAccount)} USDC in wallet and resume
            </button>}
            <button type="button" className="link" onClick={() => withdrawal.resume(false)}>
              {money.arriving > 0n ? `Add ${exact(money.arriving)} USDC and resume` : "Resume automatic deposits"}
            </button>
          </div>
        )}
      </section>
    )}
    {money.keptTemporarily && money.kept > 0n &&
      <p className="hint warn">After a restart, withdrawn funds may move back into your chat balance automatically.</p>}
  </>;
}

const WATCH_EVERY_MS = 5_000;

/** Looks for money more often while the user waits for it. */
export function useWatch(refresh: () => Promise<void>, isWaiting: boolean): void {
  useEffect(() => {
    if (!isWaiting) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, WATCH_EVERY_MS);
    return () => clearInterval(timer);
  }, [refresh, isWaiting]);
}

export function AddFunds({ address, money, faucetUrl, error, onClose }: {
  address: string; money: MoneyHook; faucetUrl: string; error: string | null; onClose: () => void;
}) {
  const [before] = useState(money.balance ?? 0n);
  const [finishing, setFinishing] = useState(false);
  const [failed, setFailed] = useState(false);
  const added = (money.balance ?? 0n) - before;
  async function finish() {
    setFinishing(true);
    try { setFailed(!await money.finishSetup()); }
    finally { setFinishing(false); }
  }
  return (
    <Sheet label="Add funds" className="money" onClose={onClose}>
      <h2>Add funds</h2>
      <TransferRecovery money={money} />
      <p>Send Testnet USDC to this address.{!money.unconfirmed.length && !money.depositsPaused && " Starcast adds it to your chat balance automatically."}</p>
      <Address address={address} />
      {!money.unconfirmed.length && !money.checking && !money.withdrawalReview && money.setupPaused && (
        <div className="hint" role="status">
          <p>Finish setup to approve chat payments and add remaining funds. If the first deposit failed, setup may deposit 0.20 Testnet USDC again.</p>
          {failed && <p className="warn">Setup didn’t finish. Check your wallet balance before continuing.
            {money.kept > 0n && " Withdrawn funds stay in your wallet. Add 0.20 more Testnet USDC to deposit again."}</p>}
          <button type="button" className="btn" disabled={finishing} onClick={() => void finish()}>
            {finishing ? "Finishing setup…" : "Finish setup"}
          </button>
        </div>
      )}
      {!money.unconfirmed.length && !money.checking && !money.withdrawalReview && !money.setupPaused && <p className="hint" role="status">
        {money.hasStuck && money.depositsPaused ? "Check the wallet balance before adding these funds again."
          : money.hasStuck ? `${exact(money.arriving)} USDC arrived in your wallet but couldn’t be added to your chat balance. ${error ? sentence(error) : ""}`
          : money.arriving > 0n ? `Adding ${exact(money.arriving)} USDC…`
          : added > 0n ? `${exact(added)} USDC added.` : "Waiting for USDC…"}
        {money.hasStuck && <button type="button" className="link" onClick={money.retry}>
          {money.depositsPaused ? `Add ${exact(money.arriving)} USDC` : "Try Again"}
        </button>}
      </p>}
      <div className="answers">
        <a className="btn big" href={faucetUrl} target="_blank" rel="noreferrer">Open Circle’s Faucet</a>
        <button type="button" className="btn main-btn big" autoFocus onClick={onClose}>Done</button>
      </div>
    </Sheet>
  );
}

export function Withdraw({ address, money, isPending, error, onShowSecret, onClose }: {
  address: string; money: MoneyHook; isPending: boolean; error: string | null; onShowSecret: () => void; onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [state, setState] = useState<"asking" | "review" | "moving" | "done" | "failed">("asking");
  const [problem, setProblem] = useState<string | null>(null);
  const available = money.balance ?? 0n;
  const waiting = money.unconfirmed.some(item => item.move === "withdraw");
  const disabled = state === "moving" || isPending || waiting || !!money.checking;

  async function submit(allowTemporary = false) {
    if (disabled) return;
    try {
      if (parseAmount(text) > available) throw new Error(`You can withdraw up to ${exact(available)} USDC`);
    } catch (err) {
      setState("asking");
      setProblem(sentence(errorText(err)));
      return;
    }
    setProblem(null);
    setState("moving");
    const result = await money.withdraw(text, allowTemporary);
    setState(result === "review" ? "review" : result ? "done" : "failed");
  }

  return (
    <Sheet label="Withdraw" className="money" {...(state === "moving" ? {} : { onClose })}>
      <h2>Withdraw</h2>
      <TransferRecovery money={money} resolved={() => { setText(""); setState("asking"); setProblem(null); }} />
      {state === "review" ? <>
        <p className="warn" role="alert">This device couldn’t save the amount to keep in your wallet.
          After a restart, automatic deposits could move the {exact(parseAmount(text))} USDC back into your chat balance.</p>
        <div className="answers">
          <button type="button" className="btn big" autoFocus onClick={() => setState("asking")}>Go Back</button>
          <button type="button" className="btn big" disabled={disabled} onClick={() => void submit(true)}>Withdraw anyway</button>
        </div>
      </> : state === "done" ? (
        <>
          <p role="status">{exact(parseAmount(text))} USDC moved from your chat balance to your wallet.
            {!money.keptTemporarily && " Starcast won’t spend it."}</p>
          <Address address={address} />
          <p className="hint">To send these funds elsewhere, open the wallet in a Stellar app you trust. Keep your secret key private.</p>
          <div className="answers">
            <button type="button" className="btn big" onClick={onShowSecret}>Show Secret Key…</button>
            <button type="button" className="btn main-btn big" autoFocus onClick={onClose}>Done</button>
          </div>
        </>
      ) : (
        <form onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}>
          <p>Move USDC from your chat balance to your wallet. You can then send it using a Stellar wallet app.</p>
          <label className="amount">
            <span>Amount</span>
            <input className="in num" inputMode="decimal" autoComplete="off" autoFocus placeholder="0.00" value={text}
              disabled={disabled} aria-invalid={problem !== null} onChange={(event) => setText(event.target.value)} />
            <span>USDC</span>
            <button type="button" className="btn" disabled={disabled || available === 0n} onClick={() => setText(exact(available))}>All</button>
          </label>
          {!waiting && !money.checking && <p className="hint" role={problem || state === "failed" ? "alert" : undefined}>
            {problem ?? (state === "failed" ? sentence(error ?? "The withdrawal failed") : `${exact(available)} USDC in your balance.${money.held > 0n ? ` ${exact(money.held)} USDC is reserved for open chats.` : ""}`)}
          </p>}
          {money.kept > 0n && !money.unconfirmed.length && !money.checking && !money.withdrawalReview && (
            <p className="hint">{exact(money.kept)} USDC is already in your wallet.
              <button type="button" className="link" disabled={isPending || money.depositsPaused} onClick={() => {
                money.returnKept();
                onClose();
              }}>Add to Chat Balance</button>
            </p>
          )}
          <div className="answers">
            <button type="button" className="btn big" disabled={state === "moving"} onClick={onClose}>Cancel</button>
            <button type="submit" className="btn main-btn big" disabled={disabled || text.trim() === ""}>
              {state === "moving" ? "Withdrawing…" : "Withdraw"}
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}
