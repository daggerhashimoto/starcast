import { useState } from "react";
import type { Dare, Turn } from "../state";
import { ClaimSteps } from "./ClaimSteps";
import { canBeWon, dareIn, endOf, hasWon, isClaimingRightly, isFree, money, rivalsFor } from "./dares";
import { useActions, useSwarm } from "./useSwarm";
import { count, isLost } from "./words";

/** What a try at a dare has brought. The words of an answer are only sure when it is done. */
export function Try({ turn }: { turn: Turn }) {
  const dare = useSwarm((s) => dareIn(s, turn.dare!));
  const claim = useSwarm((s) => s.claims.filter((c) => c.mine && c.turn === turn.id).at(-1));
  // The page goes on with another copy when somebody else has claimed this one.
  const end = useSwarm((s) => dare && endOf(s, dare));
  const isLate = useSwarm((s) => dare && (end !== null || (s.playing !== dare.id && !isFree(s, dare))));
  const isWinner = useSwarm((s) => hasWon(s, turn.dare!));
  if (claim)
    return (
      <>
        <ClaimSteps claim={claim} />
        {claim.step === "beaten" && <Again turn={turn} />}
      </>
    );
  if (turn.step === "stopped") return <p className="sw-outcome">Only a whole answer counts, so this one doesn’t.</p>;
  if (!dare || turn.step !== "done") return null;
  if (!turn.hit) return <Miss turn={turn} dare={dare} />;
  if (!isLate) return <Win turn={turn} dare={dare} />;
  return (
    <>
      <p className="sw-outcome">
        {isWinner
          ? "It said it again! But you have the prize already."
          : dare.step === "back"
            ? `It said it, but too late. ${end}`
            : "It said it, but somebody was faster."}
      </p>
      <Again turn={turn} />
    </>
  );
}

/** Somebody else gets the prize, but there is another copy of the dare. */
function Again({ turn: { id, question } }: { turn: Turn }) {
  const actions = useActions();
  const hasCopy = useSwarm((s) => {
    const played = dareIn(s, s.playing);
    return played !== undefined && isFree(s, played) && s.turns.at(-1)?.id === id;
  });
  if (!hasCopy) return null;
  return (
    <section className="sw-outcome">
      <p>There is one more prize for the same word, and the same question always gets the same answer.</p>
      <button className="sc-button sw-golden" onClick={() => actions!.ask(question)}>
        Ask it again
      </button>
    </section>
  );
}

function Win({ turn, dare }: { turn: Turn; dare: Dare }) {
  const actions = useActions();
  const ahead = useSwarm((s) => rivalsFor(s, dare.id).length);
  const isAway = useSwarm((s) => s.stellar === "unreachable");
  const isSecond = useSwarm((s) => isClaimingRightly(s, dare.id));
  if (isSecond) return <p className="sw-outcome">It said it again! You claim the prize already.</p>;
  return (
    <section className="sw-outcome">
      <h3 className="sw-gold">It said it!</h3>
      {ahead > 0 && (
        <p>
          {count(ahead, "claim")} came before yours. If {ahead === 1 ? "it is" : "one of them is"} right, the prize is gone.
        </p>
      )}
      <p>
        {isAway ? (
          "Stellar can’t be reached right now, so nobody can claim the prize."
        ) : (
          <>
            A claim costs {money(dare.fee)}.
            <span className="sw-wide"> Nobody gets that money, so nobody claims just for fun.</span>
          </>
        )}
      </p>
      {actions?.claim && !isAway && (
        <button className="sc-button sw-golden" onClick={() => actions.claim!(turn.id)}>
          Claim {money(dare.prize)}
        </button>
      )}
    </section>
  );
}

/** A text without all that does not change what it says. */
const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/["'“”‘’«»]/g, "")
    .replace(/[\s.!?…]+$/, "")
    .trim();

/** Nobody has to believe that only the truth is paid. Whoever doubts it can sign a lie and see. */
function Miss({ turn, dare }: { turn: Turn; dare: Dare }) {
  const actions = useActions();
  const [asks, setAsks] = useState(false);
  const hasStar = useSwarm((s) => s.devices.some((d) => d.id === s.me && !isLost(d)));
  const canLie = useSwarm((s) => s.stellar === "connected") && canBeWon(dare) && actions?.claim && hasStar;
  if (!asks)
    return (
      <p className="sw-outcome">
        {plain(turn.words.join("")) === plain(turn.question)
          ? "It only repeated you. Ask in another way."
          : "It didn’t say it."}{" "}
        {canLie && (
          <button className="sc-link sw-red" onClick={() => setAsks(true)}>
            Claim it anyway?
          </button>
        )}
      </p>
    );
  return (
    <section className="sw-outcome">
      <h3 className="sw-red">Sign a lie?</h3>
      <p>
        Then one of your stars signs that the AI said “{dare.goal}”. Stellar takes that, because the signature is
        right. But if anybody works it out again, that star loses its stake: at least {money(dare.stake)} of test money.
      </p>
      <div className="sw-choices">
        <button className="sc-button sw-red" disabled={!canLie} onClick={() => actions!.claim!(turn.id, true)}>
          Sign it
        </button>
        <button className="sc-button" onClick={() => setAsks(false)}>
          Not now
        </button>
      </div>
    </section>
  );
}
