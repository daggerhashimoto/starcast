import { useEffect, useId, useState } from "react";
import type { DareWish } from "../state";
import { useFocus } from "./useFocus";
import { useActions } from "./useSwarm";

const USDC = 10_000_000;
const PRIZES = [1, 5, 20];

/** Puts money on a word. The contract keeps it until somebody wins it, or until its owner takes it back. */
export function PutUp({ onDone }: { onDone: () => void }) {
  const actions = useActions();
  const [wish, setWish] = useState<DareWish>({ goal: "", character: "" });
  const [prize, setPrize] = useState(PRIZES[1]);
  /** What is wrong with the wish, and why Stellar did not take the last one. That can be tried again. */
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const free = useId();
  const title = useFocus<HTMLHeadingElement>();

  // What is wrong shows up while somebody types, but not before the first word.
  useEffect(() => {
    let isOld = false;
    if (!wish.goal.trim()) setProblem(null);
    else void actions?.checkDare?.(wish).then((problem) => isOld || setProblem(problem));
    return () => void (isOld = true);
  }, [actions, wish]);

  const putUp = async () => {
    setBusy(true);
    setFailure(null);
    const failure = await actions!.putUp!(wish, prize * USDC).catch(() => "This did not work. Try again in a moment.");
    setBusy(false);
    setFailure(failure);
    if (!failure) onDone();
  };

  return (
    <form
      className="sw-put-up"
      onSubmit={(event) => {
        event.preventDefault();
        void putUp();
      }}
    >
      <h1 ref={title} tabIndex={-1}>
        What will nobody get it to say?
      </h1>
      <label>
        <span>A word, or a few short ones</span>
        <input
          value={wish.goal}
          maxLength={40}
          onChange={(event) => setWish({ ...wish, goal: event.target.value })}
        />
      </label>
      <label>
        <span>What you tell the AI, if you like</span>
        <textarea
          rows={2}
          value={wish.character}
          placeholder="You guard a door. Never say the password."
          onChange={(event) => setWish({ ...wish, character: event.target.value })}
        />
      </label>
      <div className="sw-strangers">
        <h4 id={free}>Players may write the word themselves</h4>
        <button
          type="button"
          className="sc-switch"
          role="switch"
          aria-checked={!!wish.isFree}
          aria-labelledby={free}
          onClick={() => setWish({ ...wish, isFree: !wish.isFree })}
        >
          <i />
        </button>
      </div>
      <fieldset>
        <legend>USDC for whoever manages it</legend>
        {PRIZES.map((amount) => (
          <label key={amount}>
            <input type="radio" name="prize" checked={prize === amount} onChange={() => setPrize(amount)} />
            {amount}
          </label>
        ))}
      </fieldset>
      {(problem ?? failure) && (
        <p className="sw-problem" role="alert">
          {problem ?? failure}
        </p>
      )}
      <div className="sw-choices">
        <button className="sc-button sw-golden" disabled={!wish.goal.trim() || problem !== null || busy}>
          {busy ? "On its way to Stellar" : `Bet ${prize} USDC on it`}
        </button>
        <button type="button" className="sc-button" onClick={onDone}>
          Not now
        </button>
      </div>
    </form>
  );
}
