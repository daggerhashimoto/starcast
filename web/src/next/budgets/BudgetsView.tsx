import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import {
  getSim,
  raiseCap,
  resumeBudget,
  startAgents,
  stopBudget,
  useSim,
  withdraw,
  type Budget,
} from "../sim";
import { useFocusBudget } from "../ui/focus";
import { Ledger } from "./Ledger";
import { budgetSpot, fly, LeftInAll, Left, topUp, walletSpot } from "./money";
import { NewBudget } from "./NewBudget";
import { about, nothingLeft, paceOf, perMinute, plain, remember, ticks, type Pace } from "./pace";
import { Row, type Desk } from "./Row";
import "./budgets.css";

interface Notice {
  text: string;
  undo?: { label: string; run: () => void };
}

function useNow(every: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [every]);
  return now;
}

/** The button that was pressed may be gone, so the keyboard carries on from the budget itself. */
const focusRow = (id: string) =>
  document.getElementById(`nx-bud-name-${id}`)?.focus({ preventScroll: true });

/** Slides whatever moved to its new place when a row opens or a budget is added. */
function useSettle(key: string) {
  const root = useRef<HTMLDivElement>(null);
  const before = useRef({ key, tops: new Map<string, number>() });
  useLayoutEffect(() => {
    const tops = new Map<string, number>();
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (const el of root.current!.querySelectorAll<HTMLElement>("[data-flip]")) {
      const id = el.dataset.flip!;
      const top = el.getBoundingClientRect().top - root.current!.getBoundingClientRect().top;
      tops.set(id, top);
      const was = before.current.tops.get(id);
      if (calm || key === before.current.key || was === undefined || was === top) continue;
      el.animate([{ transform: `translateY(${was - top}px)` }, { transform: "none" }], {
        duration: 320,
        easing: "cubic-bezier(.22,.78,.16,1)",
      });
    }
    before.current = { key, tops };
  });
  return root;
}

export default function BudgetsView() {
  const now = useNow(500);
  const order = useSim((s) => s.budgetOrder);
  const wallet = useSim((s) => s.wallet);
  // One string, so a budget reaching its cap shows at once and spending doesn't redraw the page.
  const states = useSim((s) => s.budgetOrder.map((id) => s.budgets[id].state).join());
  const [open, setOpen] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [halted, setHalted] = useState<string[]>([]);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [arrived, setArrived] = useState<string[]>([]);
  const adder = useRef<HTMLButtonElement>(null);
  const root = useSettle(`${open}|${order.length}|${adding}`);
  useFocusBudget([hovered, open].find((id) => id && order.includes(id)) ?? null);

  useEffect(startAgents, []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 8_000);
    return () => clearTimeout(timer);
  }, [notice]);

  // Your agents first. Your own chat needs watching least.
  const all = order.map((id) => getSim().budgets[id]);
  const agents = all.filter((b) => b.kind === "agent");
  const list = [...agents, ...all.filter((b) => b.kind === "you")];
  for (const budget of list) remember(budget);

  // Only a budget that stops while you are watching gets the moment. One that had already stopped
  // when you opened the page just says so.
  const seen = useRef<Record<string, Budget["state"]>>({});
  useEffect(() => {
    const { budgets, budgetOrder } = getSim();
    const capped = budgetOrder.filter((id) => budgets[id].state === "capped");
    const fresh = capped.filter((id) => seen.current[id] === "active");
    seen.current = Object.fromEntries(budgetOrder.map((id) => [id, budgets[id].state]));
    setArrived((old) => [...old.filter((id) => capped.includes(id)), ...fresh]);
    setDismissed((old) => old.filter((id) => capped.includes(id)));
    if (fresh.length) setNotice(null);
  }, [states]);

  const desk = useMemo<Desk>(() => {
    const budget = (id: string) => getSim().budgets[id];
    const add: Desk["add"] = (id, amount) => {
      const { name, state, kind } = budget(id);
      const waiting = state === "capped" || (state === "stopped" && nothingLeft(budget(id)));
      raiseCap(id, amount);
      if (waiting) resumeBudget(id);
      fly(walletSpot, budgetSpot(id), plain(amount));
      focusRow(id);
      setNotice({
        text: !waiting
          ? `Added ${plain(amount)} to ${name}.`
          : kind === "you"
            ? `${name} has ${plain(amount)} more, so you can carry on.`
            : `${name} is working again with ${plain(amount)} more.`,
      });
    };
    const resume: Desk["resume"] = (id) => {
      resumeBudget(id);
      setNotice(null);
    };
    return {
      add,
      resume,
      stop(id) {
        const { name, cap, spent } = budget(id);
        stopBudget(id);
        setNotice({
          text: `${name} is stopped. Its ${plain(cap - spent)} stays in the budget.`,
          undo: { label: "Resume", run: () => resume(id) },
        });
      },
      takeBack(id) {
        const { name, cap, spent, state } = budget(id);
        withdraw(id);
        fly(budgetSpot(id), walletSpot, plain(cap - spent));
        setNotice({
          text: `You took back ${plain(cap - spent)} from ${name}.`,
          undo: {
            label: "Put it back",
            run() {
              raiseCap(id, cap - spent);
              if (state === "active") resumeBudget(id);
              fly(walletSpot, budgetSpot(id), plain(cap - spent));
              setNotice(null);
            },
          },
        });
      },
    };
  }, []);

  const paces = new Map(list.map((b) => [b.id, paceOf(b, now)]));
  const spending = list.filter((b) => paces.get(b.id)!.state === "spending");
  const total = spending.reduce(
    (sum, b) => sum + (paces.get(b.id) as { perMinute: number }).perMinute,
    0,
  );
  const measuring = list.some((b) => paces.get(b.id)!.state === "unknown");

  const working = agents.filter((b) => b.state === "active");
  const waiting = halted.filter((id) => {
    const b = getSim().budgets[id];
    return b?.state === "stopped" && !nothingLeft(b);
  });
  function stopAll() {
    const ids = working.map((b) => b.id);
    for (const id of ids) stopBudget(id);
    setHalted(ids);
    setNotice({
      text: `${ids.length === 1 ? "1 agent is" : `${ids.length} agents are`} stopped. The money stays in ${ids.length === 1 ? "its budget" : "their budgets"}.`,
      undo: { label: "Resume all", run: () => resumeAll(ids) },
    });
  }
  function resumeAll(ids: string[]) {
    for (const id of ids) if (getSim().budgets[id]?.state === "stopped") resumeBudget(id);
    setHalted([]);
    setNotice(null);
  }

  function closeForm() {
    setAdding(false);
    adder.current?.focus({ preventScroll: true });
  }

  return (
    <div ref={root} className={`nx-bud${list.length > 7 ? " is-dense" : ""}`}>
      <header className="nx-bud-head">
        <div>
          <h1>
            Budgets
            <i aria-hidden="true" />
          </h1>
          <p>
            Each agent has its own budget and stops when it runs out. Coding, Research and Support
            are examples.
          </p>
        </div>
        <button
          type="button"
          ref={adder}
          className="sc-primary"
          aria-expanded={adding}
          onClick={() => setAdding(true)}
        >
          <Icon name="plus" size={15} />
          New agent budget
        </button>
      </header>

      <dl className="nx-bud-totals">
        <div>
          <dt>Left in all budgets</dt>
          <dd>
            <LeftInAll />
          </dd>
        </div>
        <div>
          <dt>Going out now</dt>
          <dd>
            {spending.length > 0 ? (
              <>
                <span className="nx-money">{perMinute(total)}</span> <small>a minute</small>
              </>
            ) : (
              <small>{measuring ? "Working it out" : "Nothing"}</small>
            )}
          </dd>
        </div>
        <div>
          <dt>In your wallet</dt>
          <dd data-bud-wallet>
            <span className="nx-money">{plain(wallet)}</span>{" "}
            <small className="nx-bud-aside">not in any budget</small>
          </dd>
        </div>
      </dl>

      <Status
        list={list}
        paces={paces}
        notice={notice}
        arrived={arrived}
        dismissed={dismissed}
        step={topUp(wallet)}
        desk={desk}
        measuring={measuring}
        onDismiss={(id) => {
          setDismissed((old) => [...old, id]);
          focusRow(id);
        }}
      />

      {adding && <NewBudget onClose={closeForm} />}

      <section className="nx-bud-board" aria-label="Your budgets" data-flip="board">
        <div className="nx-bud-grid nx-bud-axis">
          <span>Budget</span>
          <span>Left</span>
          <div className="nx-bud-lane">
            <div className="nx-bud-past">Last minute</div>
            <div className="nx-bud-next">
              {ticks.map((tick) => (
                <span key={tick.label} style={{ left: `${tick.at * 100}%` }}>
                  {tick.label}
                </span>
              ))}
            </div>
            <b>Now</b>
          </div>
          <span>Per minute</span>
          <span>Requests</span>
          <div>
            {working.length > 0 ? (
              <button type="button" className="sc-text-action" onClick={stopAll}>
                <Icon name="stop" size={14} />
                Stop all agents
              </button>
            ) : waiting.length > 0 ? (
              <button
                type="button"
                className="sc-text-action sc-mint"
                onClick={() => resumeAll(waiting)}
              >
                <Icon name="onward" size={14} />
                Resume {waiting.length === 1 ? "1 agent" : `${waiting.length} agents`}
              </button>
            ) : null}
          </div>
        </div>
        <ul>
          {list.map(({ id }) => (
            <Row
              key={id}
              id={id}
              now={now}
              open={open === id}
              arrived={arrived.includes(id)}
              desk={desk}
              onToggle={() => setOpen(open === id ? null : id)}
              onHover={(on) => setHovered(on ? id : null)}
            />
          ))}
        </ul>
      </section>
      <Ledger />
    </div>
  );
}

/**
 * One line that says what needs you. It counts down to the next budget to stop, holds the moment one
 * reaches its cap, and offers the way back after anything you do.
 */
function Status({
  list,
  paces,
  notice,
  arrived,
  dismissed,
  step,
  desk,
  measuring,
  onDismiss,
}: {
  list: Budget[];
  paces: Map<string, Pace>;
  notice: Notice | null;
  arrived: string[];
  dismissed: string[];
  step: number;
  desk: Desk;
  measuring: boolean;
  onDismiss: (id: string) => void;
}) {
  const stoppedAt = (b: Budget) => b.history.at(-1)?.t ?? 0;
  const capped = list
    .filter((b) => b.state === "capped" && !dismissed.includes(b.id))
    .sort((a, b) => stoppedAt(b) - stoppedAt(a));
  const [top, ...others] = capped;
  const lasts = (b: Budget) => {
    const pace = paces.get(b.id)!;
    return pace.state === "spending" ? pace.lasts : Infinity;
  };
  const next = list.reduce<Budget | null>(
    (a, b) => (lasts(b) < (a ? lasts(a) : Infinity) ? b : a),
    null,
  );
  const soon = next && lasts(next) < 60_000;

  const said = notice
    ? notice.text
    : top
      ? `${top.name} reached its ${plain(top.cap)} cap and stopped itself.`
      : "";
  return (
    <div className="nx-bud-slot">
      <div className={`nx-bud-status${soon ? " is-soon" : next || measuring ? "" : " is-still"}`}>
        <i className="nx-bud-led" />
        <p>
          {next && soon ? (
            <>
              <b>{next.name}</b> is about to reach its cap. <Left id={next.id} /> left.
            </>
          ) : next ? (
            <>
              <b>{next.name}</b> reaches its cap first, in {about(lasts(next))} at this pace.
            </>
          ) : measuring ? (
            "Watching the first few seconds to see how fast they spend."
          ) : (
            "Nothing is spending right now."
          )}
        </p>
      </div>
      <p className="sr-only" role="status">
        {said}
      </p>
      {notice ? (
        <div className="nx-bud-status is-over is-notice" key={said}>
          <Icon name="check" size={16} />
          <p>{notice.text}</p>
          {notice.undo && (
            <button type="button" className="sc-button" onClick={notice.undo.run}>
              {notice.undo.label}
            </button>
          )}
        </div>
      ) : (
        top && (
          <div
            className="nx-bud-status is-over is-capped"
            key={top.id}
            data-arrival={arrived.includes(top.id) || undefined}
          >
            <i className="nx-bud-wall" />
            <p>
              <b>{top.name} stopped itself.</b>{" "}
              <span>
                {nothingLeft(top)
                  ? `It reached its ${plain(top.cap)} cap, so it can’t spend any more.`
                  : `The ${plain(top.cap - top.spent)} left under its ${plain(top.cap)} cap is too little for its next step.`}
                {step <= 0 &&
                  " Your wallet is empty, so take money back from another budget first."}
                {others.length === 1 && ` ${others[0].name} has stopped too.`}
                {others.length > 1 && ` ${others.length} others have stopped too.`}
              </span>
            </p>
            <button type="button" className="sc-text-action" onClick={() => onDismiss(top.id)}>
              Leave it stopped
            </button>
            {step > 0 && (
              <button type="button" className="sc-primary" onClick={() => desk.add(top.id, step)}>
                Add {plain(step)}
              </button>
            )}
          </div>
        )
      )}
    </div>
  );
}
