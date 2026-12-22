import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Icon } from "../../components/Icon";
import { paths } from "../route";
import {
  createBudget,
  LAYERS,
  models,
  raceable,
  rate,
  scripts,
  send,
  useBudget,
  useReply,
  usd,
  type Units,
} from "../sim";

export function Sections() {
  return (
    <div className="nx-home-more">
      <Limits />
      <Wall />
      <Second />
      <Real />
    </div>
  );
}

function Strip({ wrong }: { wrong?: number }) {
  return (
    <span className="nx-home-strip" aria-hidden="true">
      {Array.from({ length: LAYERS }, (_, i) => (
        <i key={i} className={i === wrong ? "is-wrong" : undefined} />
      ))}
    </span>
  );
}

const relayed = models.filter((m) => m.tier === "relay").length;

function Limits() {
  return (
    <section className="nx-home-limits" aria-labelledby="nx-home-limits">
      <h2 id="nx-home-limits">
        It checks the sums,
        <br />
        not the truth.
      </h2>
      <div>
        <figure>
          <blockquote>The Moon is bigger than the Sun.</blockquote>
          <Strip />
          <figcaption>
            <b>You’d lose this challenge.</b> The answer is wrong, but the model really did come up
            with it. Every sum is right.
          </figcaption>
        </figure>
        <figure>
          <blockquote>The Sun is about 400 times wider than the Moon.</blockquote>
          <Strip wrong={30} />
          <figcaption>
            <b>You’d win this one.</b> The answer is right, but the provider changed a number on the
            way to it.
          </figcaption>
        </figure>
      </div>
      <p>
        A challenge adds up one row in one layer again. It can prove the provider changed a number.
        It can’t tell you if a reply is true, or useful, or even about your question. And it only
        works on Qwen3&nbsp;30B. Replies from the other {relayed} models are resold: you sign for what
        you paid, and you can’t dispute them.
      </p>
    </section>
  );
}

const LIMIT: Units = 640;

/** A real budget in the simulation, too small for the job on purpose. */
function Wall() {
  const [run, setRun] = useState<{ budgetId: string; replyId: string } | null>(null);
  const reply = useReply(run?.replyId ?? null);
  const budget = useBudget(run?.budgetId ?? "");
  const spent = budget?.spent ?? 0;
  const hit = reply?.phase === "capped";
  function start() {
    const budgetId = createBudget({
      name: "Coding agent",
      kind: "you",
      cap: LIMIT,
      modelId: "qwen3-30b",
      demo: true,
    });
    const replyId =
      budgetId && send({ budgetId, modelId: "qwen3-30b", prompt: scripts[2].prompt });
    if (budgetId && replyId) setRun({ budgetId, replyId });
  }
  const code = reply?.text.replace(/^```\w*\n?/gm, "") ?? "";
  return (
    <section className={`nx-home-wall${hit ? " is-hit" : ""}`} aria-labelledby="nx-home-wall">
      <div>
        <h2 id="nx-home-wall">Give an agent a budget. It stops there.</h2>
        <p>
          Not a warning, not a bill later. When the next word would cost more than what’s left, it
          doesn’t get written.
        </p>
        <div className="nx-home-buttons">
          <button
            type="button"
            className="sc-button"
            onClick={start}
            disabled={!!reply && !reply.endedAt}
          >
            {hit ? "Run it again" : `Give an agent ${usd(LIMIT)}`}
          </button>
          <a className="sc-text-action" href={paths.budgets}>
            See all budgets <Icon name="send" size={14} />
          </a>
        </div>
      </div>
      <div className="nx-home-terminal">
        <p className="nx-home-task">
          <span>{scripts[2].prompt}</span>
        </p>
        <pre tabIndex={reply ? 0 : undefined} aria-label="What the agent wrote">
          {code}
          {reply && <i />}
        </pre>
        <div className="nx-home-gauge">
          <i style={{ transform: `scaleX(${Math.min(1, spent / LIMIT)})` }} />
        </div>
        <p className="nx-home-spent">
          <span role="status">
            {hit
              ? "Stopped mid-line. The budget is used up."
              : reply
                ? "Working"
                : "Ready. It hasn’t spent anything."}
          </span>
          <b className="nx-money">
            {usd(spent, "live")} of {usd(LIMIT, "live")}
          </b>
        </p>
      </div>
    </section>
  );
}

const EACH = 4;
const lanes = [...raceable].sort((a, b) => b.speed! - a.speed!);
const marks = (speed: number) => Math.round(speed / EACH);
const longest = marks(lanes[0].speed!);

/** Marks appear at the measured speed, so the animation takes exactly one second. */
function Second() {
  const ref = useRef<HTMLElement>(null);
  const [play, setPlay] = useState(0);
  useEffect(() => {
    const watcher = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        setPlay((n) => n || 1);
        watcher.disconnect();
      },
      { threshold: 0.6 },
    );
    watcher.observe(ref.current!);
    return () => watcher.disconnect();
  }, []);
  return (
    <section ref={ref} className="nx-home-second" aria-labelledby="nx-home-second">
      <header>
        <h2 id="nx-home-second">One second of writing.</h2>
        <button type="button" className="sc-text-action" onClick={() => setPlay(play + 1)}>
          <Icon name="again" size={15} /> Play that second again
        </button>
      </header>
      <ul key={play} className={play ? "is-playing" : undefined}>
        {lanes.map((m) => (
          <li key={m.id} style={{ "--share": marks(m.speed!) / longest } as CSSProperties}>
            <span>{m.name}</span>
            <i
              aria-hidden="true"
              style={{ "--of": longest } as CSSProperties}
            />
            <b>{m.speed} tokens</b>
            <small>{rate(m.output)} per million</small>
          </li>
        ))}
      </ul>
      <footer>
        <p>
          Each mark is {EACH} tokens, about three words. These speeds come from real replies. We
          only show the four models we’ve timed.
        </p>
        <a className="sc-button" href={paths.race}>
          Race them <Icon name="send" size={15} />
        </a>
      </footer>
    </section>
  );
}

function Real() {
  return (
    <section className="nx-home-real" aria-labelledby="nx-home-real">
      <h2 id="nx-home-real">What’s pretend here, and what isn’t.</h2>
      <div>
        <div>
          <h3>On this page</h3>
          <ul>
            <li>The replies are scripted. No model runs.</li>
            <li>The dollars are made up and gone when you close the tab.</li>
            <li>
              The 48 layers are smaller than the real ones, with 32 multiplications in a row instead
              of 2,048. But your browser really does the sums, the search and the signatures.
            </li>
          </ul>
        </div>
        <div className="is-live">
          <h3>In the live app today</h3>
          <ul>
            <li>Real models write the replies.</li>
            <li>You pay with test dollars on Stellar’s test network. They have no cash value.</li>
            <li>
              You pay for reply tokens only. Charging for what you send is planned, and this
              prototype shows how it would look.
            </li>
          </ul>
          <a className="sc-text-action sc-mint" href="/">
            Open the live app <Icon name="launch" size={14} />
          </a>
        </div>
      </div>
    </section>
  );
}
