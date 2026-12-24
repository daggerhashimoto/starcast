import { useState } from "react";
import { useActions, useSwarm } from "./useSwarm";
import { timeOf, usdc } from "./words";

/** Asks where to send everything that this device has. */
export function SendForm({ onSent }: { onSent: () => void }) {
  const actions = useActions();
  const [address, setAddress] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const send = async () => {
    setBusy(true);
    const problem = await actions!.payOut!(address.trim()).catch(() => "This did not work. Try again in a moment.");
    setBusy(false);
    setProblem(problem);
    if (!problem) onSent();
  };

  return (
    <>
      <form
        className="sw-ask"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <input
          autoFocus
          value={address}
          aria-label="Your address on Stellar"
          placeholder="Your address on Stellar"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          onChange={(event) => setAddress(event.target.value)}
        />
        <button className="sc-primary" disabled={!address.trim() || busy}>
          {busy ? "Sending" : "Send"}
        </button>
      </form>
      {problem && (
        <p className="sw-problem" role="alert">
          {problem}
        </p>
      )}
    </>
  );
}

/** What is on its way to its owner, or has arrived. */
export function Payout({ brief = false }: { brief?: boolean }) {
  const payout = useSwarm((s) => s.payout);
  const isDue = useSwarm((s) => s.payout !== null && Date.now() >= s.payout.due);
  if (!payout) return null;
  const money = `${usdc(payout.amount)} USDC`;
  const where = <code>{`${payout.to.slice(0, 4)}…${payout.to.slice(-4)}`}</code>;
  if (payout.isPaid)
    return (
      <p>
        {money} went to {where}.
      </p>
    );
  return (
    <p>
      You get {money} {isDue ? "right now" : `at ${timeOf(payout.due)}`}, in {where}.
      {!isDue &&
        !brief &&
        " Until then, somebody can still prove that a number was wrong. You can close this page: if it is closed at that time, the money goes out at your next visit."}
    </p>
  );
}
