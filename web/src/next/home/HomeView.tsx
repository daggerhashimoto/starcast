import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "../../components/Icon";
import { ShareReceipt } from "../receipt/ShareReceipt";
import { paths } from "../route";
import { BOND, LAYERS, useReply, useSim, usd, type Reply } from "../sim";
import { useFocusBudget } from "../ui/focus";
import { Funnel, Money, ReplyText, Tape } from "./Evidence";
import "./home.css";
import {
  actOf,
  canChallenge,
  canRun,
  challengeRun,
  leaveRun,
  settleRun,
  startOver,
  startRun,
  useReceiptLink,
  useRun,
  useSecondsLeft,
  type Act,
} from "./run";
import { Sections } from "./Sections";
import { Stack } from "./Stack";

const steps: Act[] = ["writing", "open", "search", "result", "money"];

export default function HomeView() {
  const run = useRun();
  const reply = useReply(run?.replyId ?? null);
  const wallet = useSim((s) => s.wallet);
  const act = actOf(run, reply);
  useFocusBudget(reply && run ? run.budgetId : null);

  const [teased, setTeased] = useState(false);
  const [sharing, setSharing] = useState(false);
  const link = useReceiptLink(reply, act === "money");

  // The button that was pressed is about to disappear, so hand focus to the new heading.
  const hero = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const pressed = useRef(false);
  const press = (action: () => void) => () => {
    pressed.current = true;
    action();
  };
  useEffect(() => {
    if (!pressed.current) return;
    pressed.current = false;
    heading.current?.focus({ preventScroll: true });
    if (hero.current!.getBoundingClientRect().top < 0) hero.current!.scrollIntoView();
  }, [act, run, wallet]);

  const tease = {
    onPointerEnter: () => setTeased(true),
    onPointerLeave: () => setTeased(false),
    onFocus: () => setTeased(true),
    onBlur: () => setTeased(false),
  };
  const broke = (needed: string, look = "sc-primary") => (
    <div className="nx-home-broke">
      <p>
        {needed} This test wallet has {usd(wallet, "balance")}.
      </p>
      <button type="button" className={look} onClick={press(startOver)}>
        Start over with $20
      </button>
      <p className="nx-home-fine">Free, like before. It clears every chat and budget here.</p>
    </div>
  );

  const story = tell(act, reply);
  const step = Math.max(0, steps.indexOf(act));
  return (
    <div className="nx-home">
      <section ref={hero} className={`nx-home-hero is-${act}${act === "result" && reply?.tampered ? " is-caught" : ""}`} aria-label="Demo">
        <div className="nx-home-copy">
          {act === "idle" || !reply ? (
            <>
              <h1 ref={heading} tabIndex={-1}>
                <Title text="AI without a subscription." />
              </h1>
              <p>
                Pay for each reply as it’s written. If a provider fakes the arithmetic behind a
                Qwen3&nbsp;30B reply, you can prove it and get your money back.
              </p>
            </>
          ) : (
            <>
              <h1 className="sr-only">AI without a subscription</h1>
              <div className="nx-home-steps">
                <p>
                  <span className="sr-only">Step {step + 1} of 5</span>
                  {steps.map((name, i) => (
                    <i key={name} className={i <= step ? "is-on" : undefined} />
                  ))}
                </p>
                <button type="button" className="sc-text-action" onClick={press(leaveRun)}>
                  Leave the demo
                </button>
              </div>
              {/* The heading holds focus from one act to the next, so only what is inside it changes. */}
              <div className="nx-home-act">
                <h2 ref={heading} tabIndex={-1}>
                  <span key={act}>
                    {typeof story.title === "string" ? <Title text={story.title} /> : story.title}
                  </span>
                </h2>
                {story.text && <p key={act}>{story.text}</p>}
              </div>
            </>
          )}
        </div>

        <div className="nx-home-do" key={act}>
          {(act === "idle" || !reply) &&
            (canRun(wallet) ? (
              <>
                <div className="nx-home-buttons">
                  <button
                    type="button"
                    className="sc-primary"
                    onClick={press(() => {
                      setTeased(false);
                      startRun(true);
                    })}
                    {...tease}
                  >
                    Make the provider cheat <Icon name="send" size={17} />
                  </button>
                  <a className="sc-button" href={paths.chat()}>
                    Start a chat
                  </a>
                </div>
                <p className="nx-home-fine">
                  Then catch it. About 15 seconds, with test dollars. Nothing to sign up for.
                </p>
              </>
            ) : (
              broke("The demo needs a $1 deposit.")
            ))}
          {act === "open" &&
            reply?.proof.state === "open" &&
            (canChallenge(wallet) ? (
              <Challenge
                until={reply.proof.until}
                cheated={reply.tampered}
                onChallenge={press(challengeRun)}
                onAgain={press(() => startRun(reply.tampered))}
              />
            ) : (
              broke("A challenge needs a $1 deposit.")
            ))}
          {act === "result" && (
            <button type="button" className="sc-primary nx-home-late" onClick={press(settleRun)}>
              {reply!.tampered ? "See what came back" : "See what that cost"}
              <Icon name="send" size={17} />
            </button>
          )}
          {act === "dead" && (
            <button
              type="button"
              className="sc-primary"
              onClick={press(() => startRun(reply!.tampered))}
            >
              Run it again
            </button>
          )}
          {act === "money" && (
            <Next
              cheated={reply!.tampered}
              signed={!!reply!.publicKey}
              link={link}
              canRun={canRun(wallet)}
              broke={broke("Another run needs a $1 deposit.", "sc-button")}
              onRun={(tamper) => press(() => startRun(tamper, reply!.tampered && !tamper))}
              onShare={() => setSharing(true)}
            />
          )}
        </div>

        {reply && act !== "idle" && (
          <div className="nx-home-window">
            <div>
              <header>
                <span>
                  {act === "search"
                    ? "Checks so far"
                    : act === "result"
                      ? reply.tampered
                        ? "The row, added up again"
                        : "Every check matched"
                      : act === "money"
                        ? "Where the money went"
                        : "Qwen3 30B"}
                </span>
                <Meta act={act} reply={reply} />
              </header>
              <div className="nx-home-evidence" key={act === "open" ? "writing" : act}>
                <Exhibit act={act} reply={reply} />
              </div>
              <footer>
                <span>Your test wallet</span>
                <b key={wallet} className="nx-money">
                  {usd(wallet, "balance")}
                </b>
              </footer>
            </div>
          </div>
        )}

        <div className="nx-home-machine">
          <Plates act={act} reply={reply} teased={teased} />
          <p className="nx-home-fine">
            Behind every reply from Qwen3 30B: 48 layers of multiplication.
          </p>
        </div>
        <p className="sr-only" role="status">
          {act === "open" || act === "result" || act === "money"
            ? `${typeof story.title === "string" ? story.title : ""} ${story.spoken ?? ""}`
            : ""}
        </p>
      </section>
      <Sections />
      {sharing && reply && (
        <ShareReceipt replyId={reply.id} onClose={() => setSharing(false)} />
      )}
    </div>
  );
}

/** A closing full stop becomes the slanted one. */
function Title({ text }: { text: string }) {
  if (!text.endsWith(".")) return text;
  const words = text.slice(0, -1).split(" ");
  const last = words.pop();
  return (
    <>
      {words.join(" ")}{" "}
      <span className="nx-home-last">
        {last}
        <i className="nx-home-stop" />
      </span>
    </>
  );
}

interface Story {
  title: ReactNode;
  text?: string;
  /** For screen readers, where the evidence is easier to hear as one sentence. */
  spoken?: string;
}
function tell(act: Act, reply: Reply | null): Story {
  if (!reply) return { title: "" };
  const { proof, tampered } = reply;
  if (act === "writing")
    return tampered
      ? {
          title: "This provider is about to cheat.",
          text: "It will change one number in one of the 48 layers behind this reply. Read along and see if you notice.",
        }
      : {
          title: "This provider plays fair.",
          text: "Same 48 layers, and this time nothing gets changed.",
        };
  if (act === "open")
    return tampered
      ? {
          title: "Reads fine, doesn’t it?",
          text: "One number behind it is wrong, and reading won’t show you which. Checking the sums will.",
          spoken: "You can challenge it now.",
        }
      : {
          title: "Every sum here is right.",
          text: "If you challenge it anyway, you should lose. That matters as much as catching a cheat.",
          spoken: "You can challenge it now.",
        };
  if (proof.state === "challenged") {
    const left = proof.hi - proof.lo + 1;
    return {
      title: (
        <span className="nx-home-count">
          <b key={left}>{left}</b> {left === 1 ? "layer left" : "layers left"}
        </span>
      ),
      text: "Both sides show their result for one layer. If they match, everything up to it is fine. If not, nothing after it matters.",
    };
  }
  if (proof.state === "refunded" && act === "result") {
    const { layer, row, claimed, computed, termCount } = proof.mismatch;
    return {
      title: "Caught.",
      text: `Layer ${layer}, row ${row.toLocaleString("en-US")}. It’s ${termCount} small multiplications and one total. The provider’s total is wrong.`,
      spoken: `The sum is ${computed}. The provider said ${claimed}.`,
    };
  }
  if (proof.state === "upheld" && act === "result")
    return {
      title: "Nothing to catch.",
      text: "The last layer matches too. Each result is built on the one before it, so all 48 are right.",
    };
  if (proof.state === "refunded")
    return {
      title: "You’re a dollar up.",
      text: "The reply is free, your deposit is back, and the provider’s own dollar is yours.",
    };
  if (proof.state === "upheld")
    return {
      title: "You’re a dollar down.",
      text: "The provider did nothing wrong, so it keeps your deposit. That’s why nobody challenges for fun.",
    };
  return {
    title: "That reply was stopped.",
    text: "It ended before the first word, so there is nothing to pay for and nothing to check.",
  };
}

function Meta({ act, reply }: { act: Act; reply: Reply }) {
  if (act === "search" || act === "result") {
    const { proof } = reply;
    if (proof.state === "refunded")
      return (
        <span>
          Layer {proof.mismatch.layer}, row {proof.mismatch.row.toLocaleString("en-US")}
        </span>
      );
    return <span>Your deposit: {usd(BOND)}</span>;
  }
  if (act === "money") return null;
  return (
    <span>
      {reply.usage.output} tokens <b className="nx-money">{usd(reply.cost.total, "live")}</b>
    </span>
  );
}

/** When every round agrees, the search ends by comparing the last layer. */
const lastCheck = { lo: LAYERS - 1, hi: LAYERS - 1, mid: LAYERS - 1, agree: true };

function Exhibit({ act, reply }: { act: Act; reply: Reply }) {
  const { proof } = reply;
  if (proof.state === "challenged") return <Funnel rounds={proof.rounds} />;
  if (proof.state === "refunded" || proof.state === "upheld") {
    if (act === "money") return <Money proof={proof} cost={reply.cost.total} />;
    return proof.state === "refunded" ? (
      <Tape mismatch={proof.mismatch} />
    ) : (
      <Funnel rounds={[...proof.rounds, lastCheck]} />
    );
  }
  return <ReplyText reply={reply} writing={act === "writing"} />;
}

function Plates({ act, reply, teased }: { act: Act; reply: Reply | null; teased: boolean }) {
  if (act === "idle" || !reply) return <Stack bad={teased ? 29 : null} />;
  const { proof, layers } = reply;
  if (proof.state === "challenged") {
    const { lo, hi, rounds } = proof;
    return (
      <Stack
        lo={lo}
        hi={hi}
        probe={lo < hi ? (lo + hi) >> 1 : null}
        bad={rounds.some((r) => !r.agree) ? hi : null}
        prints={layers}
      />
    );
  }
  if (proof.state === "refunded") {
    const { layer } = proof.mismatch;
    return act === "money" ? (
      <Stack bad={layer} raised />
    ) : (
      <Stack lo={layer} hi={layer} bad={layer} row={proof.mismatch.row} prints={layers} />
    );
  }
  if (proof.state === "upheld" && act === "result") return <Stack lo={LAYERS - 1} hi={LAYERS - 1} prints={layers} />;
  return <Stack live={act === "writing" && reply.phase === "writing"} />;
}

const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

function Challenge({
  until,
  cheated,
  onChallenge,
  onAgain,
}: {
  until: number;
  cheated: boolean;
  onChallenge: () => void;
  onAgain: () => void;
}) {
  const left = useSecondsLeft(until);
  if (!left)
    return (
      <>
        <button type="button" className="sc-primary" onClick={onAgain}>
          Run it again
        </button>
        <p className="nx-home-fine">The 20 minutes to challenge this reply are over.</p>
      </>
    );
  return (
    <>
      <button type="button" className="sc-primary" onClick={onChallenge}>
        {cheated ? "Challenge it" : "Challenge it anyway"} <Icon name="dispute" size={17} />
      </button>
      <p className="nx-home-fine">
        You put down a $1 deposit.{" "}
        {cheated
          ? "If you’re right, it comes back."
          : "If the provider is right, it keeps your dollar."}{" "}
        You have {clock(left)} left to decide.
      </p>
    </>
  );
}

function Next({
  cheated,
  signed,
  link,
  canRun,
  broke,
  onRun,
  onShare,
}: {
  cheated: boolean;
  signed: boolean;
  link: string | null;
  canRun: boolean;
  broke: ReactNode;
  onRun: (tamper: boolean) => () => void;
  onShare: () => void;
}) {
  const again = (
    <button
      type="button"
      className={cheated ? "sc-button" : "sc-primary"}
      onClick={onRun(!cheated)}
    >
      {cheated ? "Now try an honest provider" : "Make the provider cheat"}
    </button>
  );
  const receipt = link && (
    <a className={cheated ? "sc-primary" : "sc-button"} href={link}>
      Open the receipt
    </a>
  );
  return (
    <>
      <div className="nx-home-buttons">
        {cheated && receipt}
        {canRun && again}
        {!cheated && receipt}
      </div>
      <div className="nx-home-links">
        {link && (
          <button type="button" className="sc-text-action" onClick={onShare}>
            <Icon name="launch" size={15} /> Share it
          </button>
        )}
        {canRun && (
          <button type="button" className="sc-text-action" onClick={onRun(cheated)}>
            <Icon name="again" size={15} /> Run it again
          </button>
        )}
      </div>
      {!signed && (
        <p className="nx-home-fine">This browser can’t sign, so there is no receipt to open.</p>
      )}
      {!canRun && broke}
    </>
  );
}
