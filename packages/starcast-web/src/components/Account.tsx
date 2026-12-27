import { useEffect, useState } from "react";
import type { AccountPoints, PointsHook } from "../hooks/index.js";
import { describeEffect, explainReason, groupFlags } from "./eligibility.js";
import { number, pretty } from "./format.js";
import { CopyValue } from "./ui.js";

// A result belongs to the address that requested it, even when a second lookup finishes first.
export function useAccount(points: PointsHook, address: string) {
  const [result, setResult] = useState<{ address: string; account: AccountPoints | null }>();
  const [attempt, setAttempt] = useState(0);
  const lookup = points.lookupAccount;
  useEffect(() => {
    if (!address) {
      setResult(undefined);
      return;
    }
    let cancelled = false;
    void lookup(address).then(account => {
      if (!cancelled) setResult({ address, account });
    });
    return () => { cancelled = true; };
  }, [lookup, address, attempt]);

  const valid = result?.address === address;
  return {
    loading: !!address && !valid,
    account: valid ? result.account : null,
    failed: valid && !result.account,
    retry: () => { setResult(undefined); setAttempt(n => n + 1); },
  };
}

export function AccountSummary({ account, sellerOnly = false }: { account: AccountPoints; sellerOnly?: boolean }) {
  return (
    <div className="account-summary">
      {!sellerOnly && <CopyValue value={account.address} label="account address" />}
      <dl className="account-totals">
        <div><dt>{sellerOnly ? "Finalized points" : "As a seller"}</dt><dd>{number(account.sellerPoints)}</dd></div>
        <div><dt>{sellerOnly ? "This epoch so far" : "Seller, this epoch"}</dt><dd>{number(account.provisionalSellerPoints)}</dd></div>
        {!sellerOnly && (
          <>
            <div><dt>As a buyer</dt><dd>{number(account.buyerPoints)}</dd></div>
            <div><dt>Buyer, this epoch</dt><dd>{number(account.provisionalBuyerPoints)}</dd></div>
          </>
        )}
      </dl>
      {account.epochs.length === 0 ? <p>No epoch history yet.</p> : (
        <ul className="account-epochs" aria-label="Epoch history and eligibility">
          {account.epochs.map(epoch => {
            const flags = groupFlags(epoch.flags.filter(flag => !sellerOnly || flag.role === "seller"));
            return (
              <li key={epoch.epochId}>
                <div className="between">
                  <strong>{epoch.epochId}</strong>
                  <span>{pretty(epoch.status)}, {number(epoch.sellerPoints)}{sellerOnly ? " points" : ` as seller, ${number(epoch.buyerPoints)} as buyer`}</span>
                </div>
                {flags.length === 0 ? <p>No channels were filtered out.</p> : flags.map(flag => {
                  const { label, detail } = explainReason(flag.reason, flag.effect);
                  return (
                    <div className="eligibility" key={`${flag.role} ${flag.reason} ${flag.effect}`}>
                      <span className={flag.effect === "forfeited" ? "badge failed" : "badge warning"}>{label}</span>
                      <span>{describeEffect(flag)}{!sellerOnly && ` as a ${flag.role}`}</span>
                      <p>{detail}</p>
                    </div>
                  );
                })}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
