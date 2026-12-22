import { useState } from "react";
import { BOND, useSim, type Entry } from "../sim";
import { clock, plain } from "./pace";

function sentence(kind: Entry["kind"], name: string): string {
  switch (kind) {
    case "fund":
      return `You put this into ${name} to start it.`;
    case "raise":
      return `You added this to ${name}.`;
    case "withdraw":
      return `You took this back from ${name}.`;
    case "challenge":
      return `You put this down as a deposit to challenge a reply in ${name}.`;
    case "refund":
      return `The provider was wrong, so the cost of the reply went back into ${name}.`;
    case "award":
      return `The provider’s deposit went to you, and your own ${plain(BOND)} came back with it.`;
    case "forfeit":
      return "The provider was right, so it kept your deposit.";
  }
}
const SHORT = 6;
const weekday = (t: number) => new Date(t).toLocaleDateString("en-US", { weekday: "short" });

export function Ledger() {
  const entries = useSim((s) => s.entries);
  const budgets = useSim((s) => s.budgets);
  const [all, setAll] = useState(false);
  const shown = entries.filter((e) => budgets[e.budgetId] && !budgets[e.budgetId].demo);
  const today = new Date().toDateString();
  return (
    <section className="nx-bud-ledger" aria-labelledby="nx-bud-ledger" data-flip="ledger">
      <h2 id="nx-bud-ledger">Money in and out</h2>
      <ol>
        {shown.slice(0, all ? undefined : SHORT).map((e) => (
          <li key={e.id} className="nx-bud-grid">
            <time dateTime={new Date(e.at).toISOString()}>
              {new Date(e.at).toDateString() !== today && `${weekday(e.at)} `}
              {clock(e.at)}
            </time>
            <span className="nx-money">{plain(e.amount)}</span>
            <span>{sentence(e.kind, budgets[e.budgetId].name)}</span>
          </li>
        ))}
      </ol>
      {shown.length > SHORT && (
        <button
          type="button"
          className="sc-text-action"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? "Show fewer" : `Show all ${shown.length}`}
        </button>
      )}
    </section>
  );
}
