import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import Answer from "../../components/chat/Answer";
import { Icon } from "../../components/Icon";
import { paths } from "../route";
import { estimate, models, raceable, rate, scripts, usd } from "../sim";
import { Meter, Money } from "../ui/kit";
import { ProofBadge } from "../ui/ProofBadge";
import { isOver, judge, pace, secondsOf, showSeconds, tokensOf, type Lane } from "./result";
import { Stream, useSmooth } from "./Stream";
import { usePhone } from "./usePhone";
import { LIMIT, useRace } from "./useRace";
import "./race.css";

/** Thinnest first, so the lanes read as a progression. */
const lineup = [...raceable].sort((a, b) => pace(a) - pace(b));
const MOST_LANES = 3;
const number = ["no", "one", "two", "three"];

const Stop = () => <i className="nx-race-dot" aria-hidden="true" />;

function Legend() {
  return (
    <p className="nx-race-legend">
      <span>
        <i className="is-words" /> Words you read
      </span>
      <span>
        <i className="is-hidden" /> Hidden thinking, also billed
      </span>
    </p>
  );
}

interface Choice {
  prompt: string;
  picked: string[];
  tight: boolean;
}

function Setup({
  choice: { prompt, picked, tight },
  onChange,
  onStart,
}: {
  choice: Choice;
  onChange: (patch: Partial<Choice>) => void;
  onStart: (cap: number) => boolean;
}) {
  const [broke, setBroke] = useState(false);
  const chosen = lineup.filter((m) => picked.includes(m.id));
  const mostOf = (m: (typeof lineup)[number]) => estimate(m, { prompt, maxOutput: LIMIT }).most;
  const most = chosen.reduce((sum, m) => sum + mostOf(m), 0);
  const fifth = Math.ceil(most / 5);
  const full = picked.length >= MOST_LANES;
  const problem = !prompt.trim()
    ? "Write a question first."
    : chosen.length < 2
      ? "Pick at least two models."
      : broke
        ? "There isn’t enough in your wallet for this race."
        : null;
  const known = scripts.some((s) => s.prompt === prompt.trim());
  const start = () => {
    if (prompt.trim() && chosen.length > 1) setBroke(!onStart(tight ? fifth : most));
  };

  return (
    <div className="nx-page nx-race-setup">
      <header>
        <h1>
          Same question, up to three models, one budget
          <Stop />
        </h1>
        <p>Watch speed and price happen together, instead of reading them in a table.</p>
      </header>

      <div className="nx-race-ask">
        <label className="nx-race-label" htmlFor="nx-race-prompt">
          The question
        </label>
        <textarea
          id="nx-race-prompt"
          rows={2}
          maxLength={400}
          value={prompt}
          placeholder="Ask anything"
          onChange={(event) => onChange({ prompt: event.target.value })}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            start();
          }}
        />
        <div className="nx-race-ideas">
          {scripts.map((s) => (
            <button
              key={s.label}
              type="button"
              aria-pressed={prompt.trim() === s.prompt}
              onClick={() => onChange({ prompt: s.prompt })}
            >
              {s.label}
            </button>
          ))}
        </div>
        {!known && prompt.trim() && (
          <p className="nx-race-stock">
            No model runs here, so your own question gets a stock reply.
          </p>
        )}
      </div>

      <fieldset className="nx-race-lineup">
        <legend className="nx-race-label">
          The models <small>{full ? "Three is the most, so take one out to swap." : "Pick two or three."} Only these
            four have a measured speed.</small>
        </legend>
        {lineup.map((m) => {
          const on = picked.includes(m.id);
          return (
            <label key={m.id} className={`nx-race-row${on ? " is-on" : ""}`}>
              <input
                type="checkbox"
                className="nx-race-check"
                checked={on}
                disabled={!on && full}
                onChange={() =>
                  onChange({ picked: on ? picked.filter((id) => id !== m.id) : [...picked, m.id] })
                }
              />
              <span className="nx-race-who">
                <b>{m.name}</b>
                <span>
                  {m.speed} tokens/s, {rate(m.output)} per 1M
                </span>
              </span>
              <span className="nx-race-track">
                <Stream thick={pace(m) / pace(lineup.at(-1)!)} flow={on ? m.speed! : undefined} />
              </span>
              <span className="nx-race-sum">
                {on ? (
                  <>
                    <Money units={mostOf(m)} />
                    <small>at most</small>
                  </>
                ) : (
                  <small>Not racing</small>
                )}
              </span>
            </label>
          );
        })}
        <p className="nx-race-how">
          Thickness is dollars per second and length is time, <b>so the area is your bill.</b> How long
          each one runs is what the race finds out.
        </p>
      </fieldset>

      <div className="nx-race-go">
        <div className="nx-race-budget" role="radiogroup" aria-label="Budget for the race">
          {[false, true].map((small) => (
            <label key={String(small)} className={tight === small ? "is-on" : ""}>
              <input
                type="radio"
                name="nx-race-budget"
                checked={tight === small}
                onChange={() => onChange({ tight: small })}
              />
              <span>
                <Money units={small ? fifth : most} />
                <small>
                  {small ? "Too little, to see it run out" : "The most this race can cost"}
                </small>
              </span>
            </label>
          ))}
        </div>
        <button type="button" className="sc-primary" disabled={!!problem} onClick={start}>
          Start race <Icon name="send" size={17} />
        </button>
        <p className="nx-race-fine" role="status">
          {problem ??
            `One budget pays for all ${number[chosen.length]}. Each reply stops at ${LIMIT} tokens, thinking included.`}
        </p>
      </div>

      <p className="nx-race-others">
        The other {models.length - raceable.length} models can’t race yet. Nobody has measured their
        speed, and we don’t guess. <a href={paths.pricing}>See what they cost</a>
      </p>
    </div>
  );
}

const STEPS = [3, 6, 9, 12, 18, 30, 60];

function Axis({ seconds }: { seconds: number }) {
  const step = seconds > 24 ? 10 : seconds > 10 ? 2 : seconds < 1.5 ? 0.5 : 1;
  const marks = [];
  // The first label is wide, so skip a mark that would sit on top of it.
  for (let s = step; s <= seconds; s += step)
    if (s / seconds > (innerWidth < 1250 ? 0.25 : 0.11)) marks.push(s);
  return (
    <div className="nx-race-axis" aria-hidden="true">
      <div>
        <span>First token</span>
        {marks.map((s) => (
          <span key={s} style={{ left: `${(s / seconds) * 100}%` }}>
            {s} s
          </span>
        ))}
      </div>
    </div>
  );
}

/** What a lane is doing, in a few words. */
function doing({ reply }: Lane) {
  if (!reply) return "There wasn’t enough left to start";
  if (reply.phase === "reading") return "Reading the question";
  if (reply.phase === "thinking") return "Thinking, nothing to read yet";
  if (reply.phase === "writing") return "Writing";
  return "";
}

/** One slanted mark for every hidden token, where the first words should have been. */
function Marks({ count }: { count: number }) {
  const rows = Math.floor(count / 40);
  const rest = count % 40;
  return (
    <span className="nx-race-marks" aria-hidden="true">
      {rows > 0 && <i style={{ height: rows * 13 }} />}
      {rest > 0 && (
        <i style={{ height: 13, width: `${rest * 2.5}%`, backgroundSize: `${100 / rest}% 13px` }} />
      )}
    </span>
  );
}

function ReplyColumn({ lane, onStop }: { lane: Lane; onStop: () => void }) {
  const { model, reply } = lane;
  const over = isOver(reply);
  const thinking = reply?.usage.thinking ?? 0;
  return (
    <>
      <div className="nx-race-reply-head">
        <h3>{model.name}</h3>
        {over ? (
          reply && <ProofBadge proof={reply.proof} tier={model.tier} />
        ) : (
          <button type="button" className="sc-text-action" aria-label={`Stop ${model.name}`} onClick={onStop}>
            <Icon name="stop" size={14} /> Stop
          </button>
        )}
      </div>
      {thinking > 0 && (
        <div className="nx-race-thought">
          <Marks count={thinking} />
          <p>
            <b>{thinking} tokens</b> of thinking you can’t read,{" "}
            <Money units={reply!.cost.thinking} style={over ? "cost" : "live"} />
          </p>
        </div>
      )}
      {reply?.text ? (
        <div className={`nx-race-prose${over ? "" : " is-live"}`}>
          <Answer text={reply.text} streaming={!over} />
        </div>
      ) : (
        <p className="nx-race-empty">
          {over
            ? "It stopped before the first word."
            : thinking > 0
              ? "No words yet."
              : doing(lane)}
        </p>
      )}
    </>
  );
}

function Stage({
  lanes,
  prompt,
  over,
  away,
  cap,
  spent,
  returned,
  onStop,
  onStopAll,
  onAgain,
  onChange,
  onTakeBack,
}: {
  lanes: Lane[];
  prompt: string;
  over: boolean;
  away: boolean;
  /** What the race started with. */
  cap: number;
  spent: number;
  returned: number | null;
  onStop: (replyId: string) => void;
  onStopAll: () => void;
  onAgain: () => void;
  onChange: () => void;
  onTakeBack: () => void;
}) {
  const small = usePhone();
  const [openLane, setOpenLane] = useState(0);
  const open = Math.min(openLane, lanes.length - 1);
  const result = judge(lanes, away);
  const thickest = Math.max(...lanes.map((l) => pace(l.model)));
  const longest = Math.max(...lanes.map(secondsOf));
  // Zooms out in steps while they run, then fits the slowest one exactly.
  const span = over ? Math.max(0.5, longest) : (STEPS.find((s) => longest < s * 0.95) ?? longest * 1.2);
  const [shownSpan, ...shown] = useSmooth([
    span,
    ...lanes.flatMap((l) => [(l.reply?.usage.thinking ?? 0) / (l.model.speed ?? 1), secondsOf(l)]),
  ]);

  // "Stop all" turns into "Race again" under the pointer, so a late click must not start a new race.
  const overAt = useRef(0);
  useEffect(() => {
    if (over) overAt.current = performance.now();
  }, [over]);
  const main = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    main.current?.focus({ preventScroll: true });
    scrollTo(0, 0);
  }, []);
  const left = cap - spent;
  const capped = lanes.some((l) => l.reply?.phase === "capped");

  const row = (lane: Lane, i: number) => {
    const { model, reply } = lane;
    const ended = isOver(reply);
    return (
      <>
        <span className="nx-race-who">
          <b>{model.name}</b>
          <span
            className={
              reply?.phase === "thinking" || reply?.phase === "capped"
                ? "is-warm"
                : over && result.compared && reply?.phase === "done"
                  ? "is-verdict"
                  : ""
            }
          >
            {over || (ended && reply?.phase !== "done")
              ? result.verdicts[i]
              : ended
                ? "Finished"
                : doing(lane)}
          </span>
        </span>
        <span className="nx-race-track">
          <Stream
            thick={pace(model) / thickest}
            hidden={shown[i * 2] / shownSpan}
            total={shown[i * 2 + 1] / shownSpan}
            state={ended ? "over" : "running"}
          />
        </span>
        <span className="nx-race-sum">
          <Money units={reply?.cost.total ?? 0} style={ended ? "cost" : "live"} />
          <small>
            {showSeconds(secondsOf(lane))}, {tokensOf(reply)} tokens
          </small>
        </span>
      </>
    );
  };

  return (
    <div className={`nx-page nx-race-stage${over ? " is-over" : ""}`}>
      <header>
        <div className="nx-race-title">
          <p className="nx-race-asked">{over ? prompt : "Everyone got the same question"}</p>
          <h1>
            {over ? result.headline : prompt}
            {over && <Stop />}
          </h1>
          {over && (
            <p>
              {result.aside}{" "}
              {result.compared &&
                "Every lane had the same scripted words, and the amount of thinking is made up. This compares speed and price only."}
            </p>
          )}
        </div>
        <div className="nx-race-control">
          <p>
            {over ? "The whole race cost" : "Spent so far"}
            <Money units={result.total} style={over ? "cost" : "live"} />
          </p>
          <Meter left={left} cap={cap} label="Race budget left" />
          <div>
            <button
              ref={main}
              type="button"
              className={over ? "sc-primary" : "sc-button"}
              onClick={() => {
                if (!over) onStopAll();
                else if (performance.now() - overAt.current > 700) onAgain();
              }}
            >
              <Icon name={over ? "again" : "stop"} size={16} />
              {over ? "Race again" : "Stop all"}
            </button>
            {over && (
              <button type="button" className="sc-button" onClick={onChange}>
                Change the race
              </button>
            )}
          </div>
        </div>
      </header>

      <div
        className="nx-race-lanes"
        style={{ "--seconds": shownSpan } as CSSProperties}
        role={small ? "tablist" : "group"}
        aria-label="Lanes"
      >
        {lanes.map((lane, i) =>
          small ? (
            <button
              key={lane.model.id}
              type="button"
              role="tab"
              id={`nx-race-tab-${i}`}
              aria-selected={i === open}
              aria-controls="nx-race-panel"
              tabIndex={i === open ? 0 : -1}
              className="nx-race-row is-on"
              onClick={() => setOpenLane(i)}
              onKeyDown={(event) => {
                const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
                if (!step) return;
                event.preventDefault();
                const next = (i + step + lanes.length) % lanes.length;
                setOpenLane(next);
                document.getElementById(`nx-race-tab-${next}`)?.focus();
              }}
            >
              {row(lane, i)}
            </button>
          ) : (
            <div key={lane.model.id} className="nx-race-row is-on">
              {row(lane, i)}
            </div>
          ),
        )}
        <Axis seconds={shownSpan} />
        <Legend />
      </div>

      {over && (
        <div className="nx-race-after">
          {result.hidden && <p>{result.hidden}</p>}
          <p className="nx-race-back">
            {returned === null ? (
              capped ? (
                `The budget is used up${left > 0 ? `, down to the last ${usd(left)}` : ""}.`
              ) : left > 0 ? (
                <button type="button" className="sc-text-action sc-mint" onClick={onTakeBack}>
                  <Icon name="returned" size={17} /> Take back {usd(left)}
                </button>
              ) : (
                "The budget is used up."
              )
            ) : returned > 0 ? (
              `${usd(returned)} is back in your wallet.`
            ) : (
              "Nothing was left to take back."
            )}
          </p>
        </div>
      )}

      {small ? (
        <section
          id="nx-race-panel"
          role="tabpanel"
          aria-labelledby={`nx-race-tab-${open}`}
          className="nx-race-reply"
        >
          <ReplyColumn
            key={open}
            lane={lanes[open]}
            onStop={() => lanes[open].reply && onStop(lanes[open].reply.id)}
          />
        </section>
      ) : (
        <div className="nx-race-replies">
          {lanes.map((lane) => (
            <section key={lane.model.id} className="nx-race-reply" aria-label={`${lane.model.name} reply`}>
              <ReplyColumn lane={lane} onStop={() => lane.reply && onStop(lane.reply.id)} />
            </section>
          ))}
        </div>
      )}

      <details className="nx-race-details">
        <summary>
          What is real here, and what isn’t <Icon name="down" size={14} />
        </summary>
        <ul>
          <li>
            The speeds are real. Each one was measured on a real run of that model. The prices are
            Starcast’s, but the live app charges only for the words it sends back. Charging for the question and for hidden thinking is new here.
          </li>
          <li>
            The replies are scripted. No model runs here, and every lane gets the same words. How much each
            one thinks first is made up for the script too. That is why nobody wins: this says nothing about which
            reply is better.
          </li>
          <li>
            The clock starts at the first token. The wait before it is the same for everyone in this
            simulation, so it is left out.
          </li>
        </ul>
      </details>
      <p className="sr-only" role="status">
        {over ? `${result.headline}. The whole race cost ${usd(result.total)}.` : "The race is on."}
      </p>
    </div>
  );
}

export default function RaceView() {
  const { race, budget, lanes, over, start, stopAll, stopOne, takeBack, reset } = useRace();
  const [choice, setChoice] = useState<Choice>(() => ({
    prompt: race?.prompt ?? scripts[2].prompt,
    picked: race?.lanes.map((l) => l.modelId) ?? ["qwen3-30b", "deepseek-flash", "gpt-6.2-sol"],
    tight: false,
  }));
  const [round, setRound] = useState(0);
  const go = (cap: number) => {
    // Lanes run in the same order as the line-up, whatever order they were ticked in.
    const ids = lineup.filter((m) => choice.picked.includes(m.id)).map((m) => m.id);
    const started = start(choice.prompt.trim(), ids, cap);
    if (started) setRound(round + 1);
    return started;
  };
  if (!race || !budget)
    return (
      <Setup
        choice={choice}
        onChange={(patch) => setChoice({ ...choice, ...patch })}
        onStart={go}
      />
    );
  return (
    <Stage
      key={round}
      lanes={lanes}
      prompt={race.prompt}
      over={over}
      away={race.away}
      cap={race.cap}
      spent={budget.spent}
      returned={race.returned}
      onStop={stopOne}
      onStopAll={stopAll}
      onAgain={() => !go(race.cap) && reset()}
      onChange={() => {
        reset();
        scrollTo(0, 0);
      }}
      onTakeBack={takeBack}
    />
  );
}
