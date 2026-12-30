import { useId, useState } from "react";
import { type TokenPlan, SHORT_CHAT, planUsage } from "../lib/market.js";
import { errorText, readInteger } from "../lib/validate.js";
import { number } from "./format.js";
import { Icon } from "./StarcastIcon.js";

const labels = {
  total_input: "Total input", cached_included: "Cache reads", cache_write: "Cache writes",
  output: "Expected output", limit: "Output limit",
};
export type PlanFields = Record<keyof typeof labels, string>;
export const editPlan = (plan: TokenPlan, outputLimit = plan.output): PlanFields => ({
  total_input: String(plan.total_input), cached_included: String(plan.cached_included), cache_write: String(plan.cache_write),
  output: String(plan.output), limit: String(outputLimit),
});
const defaults = editPlan(SHORT_CHAT);
export function isDefaultPlan(fields: PlanFields) {
  return (Object.keys(defaults) as (keyof PlanFields)[]).every(key => fields[key] === defaults[key]);
}

export function readPlan(fields: PlanFields) {
  const count = (key: keyof PlanFields) => {
    const value = fields[key].trim();
    if (!/^[0-9]{1,9}$/.test(value)) throw new Error(`Enter a whole number for ${labels[key].toLowerCase()}.`);
    return Number(value);
  };
  try {
    const plan = { total_input: count("total_input"), cached_included: count("cached_included"),
      cache_write: count("cache_write"), output: count("output") };
    planUsage(plan);
    const outputLimit = readInteger(count("limit"), "Output limit", plan.output, 10_000_000);
    return { plan, outputLimit, error: null };
  } catch (e) {
    return { plan: null, outputLimit: null, error: errorText(e) };
  }
}

/** The controls and the market share a single plan. Invalid edits never leave a stale result on screen. */
export function CostEstimator({ fields, change, compactView = false }: {
  fields: PlanFields; change: (value: PlanFields) => void; compactView?: boolean;
}) {
  const { error, plan, outputLimit } = readPlan(fields);
  const [expanded, setExpanded] = useState(false);
  const controls = useId();
  // Keep the discount assumption visible whenever a comparison includes cache usage.
  const hasCache = plan && (plan.cached_included > 0 || plan.cache_write > 0);
  const setField = (name: keyof PlanFields, value: string) => {
    const next = { ...fields, [name]: value };
    if (name === "output" && fields.limit === fields.output) next.limit = value;
    change(next);
  };
  return (
    <section className="workload" aria-label="Token cost estimator">
      {!compactView && <h2>Price a request</h2>}
      {compactView && <button type="button" className="btn token-summary" aria-controls={controls} aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>
        {expanded ? "Hide fields" : "Edit tokens"}<Icon name={expanded ? "up" : "down"} size={13} />
      </button>}
      {compactView && !expanded && plan && !isDefaultPlan(fields) && <p className="token-counts">
        <span>{number(plan.total_input)} in · {number(plan.output)} out
          {outputLimit !== plan.output && <> · {number(outputLimit)} max</>}</span>
        {hasCache && <span>{number(plan.cached_included)} cached · {number(plan.cache_write)} written</span>}
      </p>}
      <div id={controls} className="token-fields" hidden={compactView && !expanded}>
        {(Object.keys(labels) as (keyof PlanFields)[]).map(name =>
          <label key={name}>
            {labels[name]}
            <input inputMode="numeric" autoComplete="off" maxLength={10} value={fields[name]}
              aria-describedby={controls + "-hint"} onChange={e => setField(name, e.target.value)} />
          </label>)}
      </div>
      <p id={controls + "-hint"} className={error ? "warning" : ""} role={error ? "alert" : undefined}
        hidden={compactView && !expanded && !error}>
        {error ? <><Icon name="info" size={15} /> {error}</> :
          "Count cached tokens in total input. The estimate uses expected output. The output limit includes reasoning."}
      </p>
    </section>
  );
}
