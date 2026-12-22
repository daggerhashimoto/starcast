import { useEffect, useRef, useState, type FormEvent } from "react";
import { Icon } from "../../components/Icon";
import { createBudget, getSim, model, rate, USD, useSim } from "../sim";
import { ModelPicker } from "../ui/ModelPicker";
import { Connect } from "./Connect";
import { budgetSpot, fly, walletSpot } from "./money";
import { plain } from "./pace";

const choices = ["0.50", "1.00", "2.00", "5.00"];

export function NewBudget({ onClose }: { onClose: () => void }) {
  const wallet = useSim((s) => s.wallet);
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("2.00");
  const [modelId, setModelId] = useState("gpt-6.2-sol");
  const [tried, setTried] = useState(false);
  const [made, setMade] = useState<string | null>(null);
  const first = useRef<HTMLInputElement>(null);
  const done = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const target = made ? done.current : first.current;
    target?.focus({ preventScroll: true });
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    target
      ?.closest("section")
      ?.scrollIntoView({ block: "nearest", behavior: calm ? "auto" : "smooth" });
  }, [made]);

  const cap = /^\d*\.?\d+$/.test(amount.trim()) ? Math.round(Number(amount) * USD) : 0;
  const noName = name.trim() ? null : "Give it a name first.";
  const badCap =
    cap < 0.01 * USD
      ? `Enter an amount from ${plain(0.01 * USD)}.`
      : cap > wallet
        ? `Your wallet has ${plain(wallet)}. Take money back from another budget to go higher.`
        : null;

  function create(event: FormEvent) {
    event.preventDefault();
    setTried(true);
    if (noName || badCap) return;
    const id = createBudget({ name: name.trim(), cap, modelId });
    if (!id) return;
    setMade(id);
    requestAnimationFrame(() => fly(walletSpot, budgetSpot(id), plain(cap)));
  }
  if (made) {
    const budget = getSim().budgets[made];
    if (!budget) return null;
    return (
      <section className="nx-bud-new is-made nx-card" aria-labelledby="nx-bud-new">
        <div>
          <h2 id="nx-bud-new" ref={done} tabIndex={-1}>
            {budget.name} has {plain(cap)}
          </h2>
          <p>
            It is on the board now, and it can never spend more than you gave it. Nothing is
            connected in this prototype, so it runs scripted work to show you the money moving.
          </p>
          <button type="button" className="sc-primary" onClick={onClose}>
            Done
          </button>
        </div>
        <div>
          <h3>Then point your agent at it</h3>
          <Connect name={budget.name} />
        </div>
      </section>
    );
  }
  const { input, output } = model(modelId);
  return (
    <section
      className="nx-bud-new nx-card"
      aria-labelledby="nx-bud-new"
      onKeyDown={(e) => {
        // The model list closes itself on Escape first.
        if (e.key === "Escape" && !e.defaultPrevented && e.target instanceof HTMLInputElement)
          onClose();
      }}
    >
      <header>
        <h2 id="nx-bud-new">New agent budget</h2>
        <button type="button" className="sc-icon-button" aria-label="Close" onClick={onClose}>
          <Icon name="close" />
        </button>
      </header>
      <form onSubmit={create} noValidate>
        <div className="nx-bud-field">
          <label htmlFor="nx-bud-n">Name</label>
          <input
            id="nx-bud-n"
            ref={first}
            value={name}
            maxLength={40}
            autoComplete="off"
            placeholder="Docs agent"
            aria-invalid={tried && !!noName}
            aria-describedby="nx-bud-n-help"
            onChange={(e) => setName(e.target.value)}
          />
          <p id="nx-bud-n-help" className={tried && noName ? "is-wrong" : ""}>
            {(tried && noName) || "So you can tell your agents apart."}
          </p>
        </div>
        <div className="nx-bud-field">
          <label htmlFor="nx-bud-c">The most it can spend</label>
          <div className="nx-bud-amount">
            <span aria-hidden="true">$</span>
            <input
              id="nx-bud-c"
              className="nx-money"
              value={amount}
              inputMode="decimal"
              autoComplete="off"
              aria-invalid={!!badCap && (tried || amount !== "")}
              aria-describedby="nx-bud-c-help"
              onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))}
            />
            {choices.map((c) => (
              <button
                key={c}
                type="button"
                className="nx-money"
                aria-pressed={Number(amount) === Number(c)}
                onClick={() => setAmount(c)}
              >
                {plain(Number(c) * USD)}
              </button>
            ))}
          </div>
          <p id="nx-bud-c-help" className={badCap && (tried || amount !== "") ? "is-wrong" : ""}>
            {badCap ?? `Leaves ${plain(wallet - cap)} in your wallet.`}
          </p>
        </div>
        <div className="nx-bud-field">
          <span className="nx-bud-label">Model</span>
          <ModelPicker value={modelId} onChange={setModelId} label="Model for this agent" />
          <p>
            <span className="nx-money">{rate(input)}</span> in,{" "}
            <span className="nx-money">{rate(output)}</span> out per 1M tokens.
          </p>
        </div>
        <button type="submit" className="sc-primary">
          {badCap ? "Create budget" : `Create with ${plain(cap)}`}
        </button>
      </form>
    </section>
  );
}
