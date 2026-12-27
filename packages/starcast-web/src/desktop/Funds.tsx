import { type RefObject, useEffect, useState } from "react";
import { parseAmount } from "../lib/amounts.js";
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
  return (
    <Popover anchor={anchor} label="Balance" className="funds" onClose={onClose}>
      <Facts rows={[
        ["Balance", balance === null ? "–" : `${exact(balance)} USDC`],
        ["Held for open chats", `${exact(held)} USDC`],
        arriving > 0n && ["On its way in", `${exact(arriving)} USDC`],
        kept > 0n && ["Withdrawn", `${exact(kept)} USDC`],
      ]} />
      {hasStuck ? (
        <div className="hint" role="alert">
          <p>{exact(arriving)} USDC came in but couldn’t be added. {error && sentence(error)}</p>
          <button type="button" className="btn" onClick={money.retry}>Try Again</button>
        </div>
      ) : error && (
        <div className="hint" role="alert">
          <p>{balance === null ? "Can’t read your balance." : sentence(error)}</p>
          <button type="button" className="btn" onClick={onRefresh}>Refresh</button>
        </div>
      )}
      <SettleResults settling={settling} />
      <div className="pair">
        <button type="button" className="btn" onClick={onAdd}>Add Funds…</button>
        <button type="button" className="btn" disabled={!isReady || (balance === 0n && kept === 0n)} onClick={onWithdraw}>Withdraw…</button>
      </div>
    </Popover>
  );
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
  const added = (money.balance ?? 0n) - before;
  return (
    <Sheet label="Add funds" className="money" onClose={onClose}>
      <h2>Add funds</h2>
      <p>Send Testnet USDC to this address. It’s added to your balance by itself.</p>
      <Address address={address} />
      <p className="hint" role="status">
        {money.hasStuck ? `${exact(money.arriving)} USDC came in but couldn’t be added. ${error ? sentence(error) : ""}`
          : money.arriving > 0n ? `Adding ${exact(money.arriving)} USDC…`
          : added > 0n ? `${exact(added)} USDC added.` : "Waiting for USDC…"}
        {money.hasStuck && <button type="button" className="link" onClick={money.retry}>Try Again</button>}
      </p>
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
  const [state, setState] = useState<"asking" | "moving" | "done" | "failed">("asking");
  const [problem, setProblem] = useState<string | null>(null);
  const available = money.balance ?? 0n;

  async function submit() {
    try {
      if (parseAmount(text) > available) throw new Error(`You can withdraw up to ${exact(available)} USDC`);
    } catch (err) {
      setProblem(sentence(errorText(err)));
      return;
    }
    setProblem(null);
    setState("moving");
    setState((await money.withdraw(text)) ? "done" : "failed");
  }

  return (
    <Sheet label="Withdraw" className="money" {...(state === "moving" ? {} : { onClose })}>
      <h2>Withdraw</h2>
      {state === "done" ? (
        <>
          <p role="status">{exact(parseAmount(text))} USDC left your balance. It’s in your wallet’s own account now, and Starcast won’t spend it.</p>
          <Address address={address} />
          <p className="hint">To send it on, open this wallet in another app with its secret key, which is in Settings.</p>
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
          <p>Takes USDC out of your balance into your wallet’s own account. From there you can send it on with any Stellar wallet app.</p>
          <label className="amount">
            <span>Amount</span>
            <input className="in num" inputMode="decimal" autoComplete="off" autoFocus placeholder="0.00" value={text}
              disabled={state === "moving"} aria-invalid={problem !== null} onChange={(event) => setText(event.target.value)} />
            <span>USDC</span>
            <button type="button" className="btn" disabled={state === "moving" || available === 0n} onClick={() => setText(exact(available))}>All</button>
          </label>
          <p className="hint" role={problem || state === "failed" ? "alert" : undefined}>
            {problem ?? (state === "failed" ? sentence(error ?? "The withdrawal failed") : `${exact(available)} USDC in your balance.${money.held > 0n ? ` ${exact(money.held)} more is held for open chats.` : ""}`)}
          </p>
          {money.kept > 0n && (
            <p className="hint">{exact(money.kept)} USDC is withdrawn already.
              <button type="button" className="link" disabled={isPending} onClick={() => {
                money.returnKept();
                onClose();
              }}>Put It Back</button>
            </p>
          )}
          <div className="answers">
            <button type="button" className="btn big" disabled={state === "moving"} onClick={onClose}>Cancel</button>
            <button type="submit" className="btn main-btn big" disabled={state === "moving" || isPending || text.trim() === ""}>
              {state === "moving" ? "Withdrawing…" : "Withdraw"}
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}
