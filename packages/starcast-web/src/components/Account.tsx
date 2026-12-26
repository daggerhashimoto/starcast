import { useEffect, useState } from "react";
import type { AccountPoints, PointsHook } from "../hooks/index.js";
import { number, plural, pretty } from "./format.js";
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
    error: valid && !result.account ? points.error ?? "Could not load points for this address." : null,
    retry: () => { setResult(undefined); setAttempt(n => n + 1); },
  };
}

export function AccountSummary({ account, sellerOnly = false }: { account: AccountPoints; sellerOnly?: boolean }) {
  return (
    <div className="account-summary">
      {!sellerOnly && <CopyValue value={account.address} label="account address" />}
      <dl className="data-list">
        <div><dt>Cumulative seller points</dt><dd>{number(account.sellerPoints)}</dd></div>
        <div><dt>Provisional seller points</dt><dd>{number(account.provisionalSellerPoints)}</dd></div>
        {!sellerOnly && (
          <>
            <div><dt>Cumulative buyer points</dt><dd>{number(account.buyerPoints)}</dd></div>
            <div><dt>Provisional buyer points</dt><dd>{number(account.provisionalBuyerPoints)}</dd></div>
          </>
        )}
      </dl>
      {account.epochs.length === 0 ? <p>No epoch history yet.</p> : (
        <div className="account-epochs">
          <h4>Epoch history & eligibility</h4>
          {account.epochs.map(epoch => {
            const flags = epoch.flags.filter(flag => !sellerOnly || flag.role === "seller");
            return (
              <div key={epoch.epochId}>
                <strong>{epoch.epochId}</strong> · {pretty(epoch.status)}
                <p>Seller {number(epoch.sellerPoints)}{!sellerOnly && ` · Buyer ${number(epoch.buyerPoints)}`}</p>
                {flags.length === 0 ? <small>No eligibility flags</small> : flags.map((flag, index) => (
                  <p key={index} className="warning">
                    {flag.role} · {pretty(flag.reason)} · {pretty(flag.effect)} · {plural(flag.channels, "channel")}
                  </p>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
