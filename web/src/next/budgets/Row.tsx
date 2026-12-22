import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Icon } from "../../components/Icon";
import { getSim, model, rate, usd, useSim, USD, type Units } from "../sim";
import { paths } from "../route";
import { Ceiling } from "./Ceiling";
import { Connect } from "./Connect";
import { Lane } from "./Lane";
import { Left, LeftIn, LeftMeter, topUp } from "./money";
import { about, clock, nothingLeft, paceOf, perMinute, plain, type Pace } from "./pace";

export interface Desk {
  add: (id: string, amount: Units) => void;
  stop: (id: string) => void;
  resume: (id: string) => void;
  takeBack: (id: string) => void;
}

/** Some jobs take half a second. Hold each one long enough to read. */
function useHeld(value: string | null, hold = 2_400) {
  const [shown, setShown] = useState(value);
  const since = useRef(0);
  useEffect(() => {
    if (value === shown) return;
    const wait = value === null || shown === null ? 0 : since.current + hold - Date.now();
    const timer = setTimeout(() => {
      since.current = Date.now();
      setShown(value);
    }, wait);
    return () => clearTimeout(timer);
  }, [value, shown, hold]);
  return value === null ? null : (shown ?? value);
}

export function Row({
  id,
  now,
  open,
  arrived,
  desk,
  onToggle,
  onHover,
}: {
  id: string;
  now: number;
  open: boolean;
  arrived: boolean;
  desk: Desk;
  onToggle: () => void;
  onHover: (on: boolean) => void;
}) {
  // `now` redraws this twice a second. A change of state or cap shows at once.
  useSim((s) => s.budgets[id].state);
  useSim((s) => s.budgets[id].cap);
  const wallet = useSim((s) => s.wallet);
  const task = useHeld(useSim((s) => s.budgets[id].task));
  const budget = getSim().budgets[id];
  const { name, state, cap, kind, modelId, requests } = budget;
  const pace = paceOf(budget, now);
  const empty = state === "capped" || (state === "stopped" && nothingLeft(budget));
  const step = topUp(wallet);

  function toggle(event: MouseEvent) {
    if (!(event.target as Element).closest("a, button")) onToggle();
  }
  return (
    <li
      className={`nx-bud-row is-${state}${open ? " is-open" : ""}${empty ? " is-empty" : ""}${arrived ? " is-arrival" : ""}`}
      data-flip={id}
      onPointerEnter={(e) => e.pointerType === "mouse" && onHover(true)}
      onPointerLeave={() => onHover(false)}
    >
      <div className="nx-bud-grid nx-bud-face" onClick={toggle}>
        <div className="nx-bud-who">
          <button
            type="button"
            id={`nx-bud-name-${id}`}
            aria-expanded={open}
            aria-controls={open ? `nx-bud-more-${id}` : undefined}
            onClick={onToggle}
          >
            <i className="nx-bud-led" />
            <span>{name}</span>
            <Icon name="down" size={13} />
          </button>
          <p>
            {kind === "you" ? (
              <>
                <span>You</span>
                <a href={paths.chat(id)}>
                  Open chat <Icon name="launch" size={12} />
                </a>
              </>
            ) : (
              <>
                <span>{model(modelId).name}</span>
                {task && <span className="nx-bud-task">{task}</span>}
              </>
            )}
          </p>
        </div>
        <div className="nx-bud-left" data-bud-left={id}>
          <p>
            <Left id={id} />
            <span className="nx-money">of {plain(cap)}</span>
          </p>
          <LeftMeter id={id} name={name} />
        </div>
        <Lane budget={budget} pace={pace} now={now} arrived={arrived} />
        <p className="nx-bud-pace nx-money">
          {pace.state === "spending" && (
            <>
              <span className="sr-only">Spending </span>
              {perMinute(pace.perMinute)}
              <span className="sr-only"> a minute</span>
            </>
          )}
        </p>
        <p className="nx-bud-count nx-money">
          {requests}
          <span className="sr-only"> requests</span>
        </p>
        <div className="nx-bud-do">
          <button
            type="button"
            className={empty ? "sc-primary" : "nx-bud-add"}
            disabled={step <= 0}
            title={step <= 0 ? "Your wallet is empty" : undefined}
            onClick={() => desk.add(id, step)}
          >
            <span>
              Add <span className="nx-bud-sum">{plain(step || USD)}</span>
              <span className="sr-only"> to {name}</span>
            </span>
          </button>
          {!empty && (
            <button
              type="button"
              className="sc-button nx-bud-stop"
              onClick={() => (state === "active" ? desk.stop(id) : desk.resume(id))}
            >
              <Icon name={state === "active" ? "stop" : "onward"} size={14} />
              {state === "active" ? "Stop" : "Resume"}
              <span className="sr-only"> {name}</span>
            </button>
          )}
        </div>
      </div>
      {open && <More id={id} now={now} pace={pace} desk={desk} wallet={wallet} empty={empty} />}
    </li>
  );
}

function More({
  id,
  now,
  pace,
  desk,
  wallet,
  empty,
}: {
  id: string;
  now: number;
  pace: Pace;
  desk: Desk;
  wallet: Units;
  empty: boolean;
}) {
  const entries = useSim((s) => s.entries);
  const [connecting, setConnecting] = useState(false);
  const budget = getSim().budgets[id];
  const { name, kind, spent, requests, state, modelId } = budget;
  const { input, output, name: modelName } = model(modelId);
  const agent = kind === "agent";
  return (
    <div
      className="nx-bud-more"
      id={`nx-bud-more-${id}`}
      role="group"
      aria-labelledby={`nx-bud-name-${id}`}
    >
      <div className="nx-bud-story">
        <Ceiling budget={budget} entries={entries} now={now} />
        <dl>
          <div>
            <dt>Requests</dt>
            <dd className="nx-money">{requests}</dd>
          </div>
          <div>
            <dt>Average request</dt>
            <dd className="nx-money">
              {requests ? usd(Math.round(spent / requests)) : "None yet"}
            </dd>
          </div>
          <div>
            <dt>At this pace</dt>
            <dd>
              {pace.state === "spending"
                ? pace.lasts < 60_000 || pace.lasts > 43_200_000
                  ? `Stops in ${about(pace.lasts)}`
                  : `Stops around ${clock(now + pace.lasts)}`
                : state === "active"
                  ? "Not enough to go on"
                  : "Not spending"}
            </dd>
          </div>
          {agent && (
            <div>
              <dt>{modelName}</dt>
              <dd>
                <span className="nx-money">{rate(input)}</span> in,{" "}
                <span className="nx-money">{rate(output)}</span> out per 1M tokens
              </dd>
            </div>
          )}
        </dl>
      </div>
      <div className="nx-bud-controls">
        <section>
          <h3>Add money</h3>
          <p>
            It comes out of your wallet, which has <span className="nx-money">{plain(wallet)}</span>
            .
          </p>
          <div className="nx-bud-choices">
            {[0.5, 1, 5].map((dollars) => (
              <button
                key={dollars}
                type="button"
                className="sc-button"
                disabled={dollars * USD > wallet}
                onClick={() => desk.add(id, dollars * USD)}
              >
                <span className="sr-only">Add </span>
                {plain(dollars * USD)}
              </button>
            ))}
          </div>
        </section>
        <section>
          <h3>{state === "stopped" && !empty ? "Resume" : "Stop"}</h3>
          {empty ? (
            <p>
              {state === "capped" ? "It has already stopped itself." : "It is stopped."} Add money
              to start it again.
            </p>
          ) : state === "stopped" ? (
            <p>
              It carries on with the{" "}
              <span className="nx-money">
                <LeftIn id={id} />
              </span>{" "}
              it has left.
            </p>
          ) : (
            <p>
              It stops at once, even halfway through a reply. What is left stays in this budget.
            </p>
          )}
          {!empty && (
            <div className="nx-bud-choices">
              <button
                type="button"
                className="sc-button"
                onClick={() => (state === "active" ? desk.stop(id) : desk.resume(id))}
              >
                <Icon name={state === "active" ? "stop" : "onward"} size={14} />
                {state === "active"
                  ? agent
                    ? "Stop agent"
                    : "Stop budget"
                  : agent
                    ? "Resume agent"
                    : "Resume budget"}
              </button>
            </div>
          )}
        </section>
        <section>
          <h3>Take back</h3>
          {nothingLeft(budget) ? (
            <p>
              {budget.cap > spent
                ? `Less than ${usd(1_000)} is left, so there is nothing to take back.`
                : "There is nothing left to take back."}
            </p>
          ) : (
            <>
              <p>
                {state === "active" ? "It stops, and the money goes" : "The money goes"} to your
                wallet. Add money when you want it to start again.
              </p>
              <div className="nx-bud-choices">
                <button type="button" className="sc-button" onClick={() => desk.takeBack(id)}>
                  <Icon name="returned" size={15} />
                  <span>
                    Take back{" "}
                    <span className="nx-money">
                      <LeftIn id={id} />
                    </span>
                  </span>
                </button>
              </div>
            </>
          )}
        </section>
        {agent && (
          <section>
            <h3>Connect a tool</h3>
            {connecting ? (
              <Connect name={name} />
            ) : (
              <>
                <p>Point your own agent at this budget.</p>
                <div className="nx-bud-choices">
                  <button type="button" className="sc-button" onClick={() => setConnecting(true)}>
                    <Icon name="commands" size={14} />
                    Show how
                  </button>
                </div>
              </>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
