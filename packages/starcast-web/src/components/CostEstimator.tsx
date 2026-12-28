import { useState } from "react";
import type { DirectoryOffering } from "../hooks/index.js";
import { compareCosts, REFERENCES, type Workload, WORKLOADS, workloadUsd } from "./estimates.js";
import { compact, estimate, gpuName, number, percent } from "./format.js";
import { Bar, Slider } from "./ui.js";

/** Round steps, so that a slider covers a chat message as well as a whole repository. */
const INPUT_STEPS = [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 100_000, 128_000, 200_000, 256_000];
const OUTPUT_STEPS = [100, 250, 500, 1_000, 2_000, 4_000, 8_000, 15_000, 32_000];
const stepOf = (steps: number[], value: number) => Math.max(0, steps.indexOf(value));

export function CostEstimator({ offerings }: { offerings: DirectoryOffering[] }) {
  const [work, setWork] = useState<Workload>(WORKLOADS[1]);
  const change = (part: Partial<Workload>) => setWork(old => ({ ...old, ...part }));
  const rows = compareCosts(work, offerings);
  const references = REFERENCES.map(({ name, pricing }) => ({ name, usd: workloadUsd(work, pricing) }));
  const best = rows.find(row => !row.limit);
  const most = Math.max(...references.map(({ usd }) => usd), ...rows.map(({ usd }) => usd));
  const frontier = references[0]!;
  const saving = best && best.usd < frontier.usd ? 1 - best.usd / frontier.usd : null;
  return (
    <section className="estimator" aria-label="Token cost estimator">
      <div className="estimator-inputs">
      <div className="segmented" role="group" aria-label="Workload">
        {WORKLOADS.map(preset => (
          <button type="button" key={preset.name} title={`${compact(preset.inputTokens)} in, ${compact(preset.outputTokens)} out`}
            aria-pressed={preset.inputTokens === work.inputTokens && preset.outputTokens === work.outputTokens && preset.cachePercent === work.cachePercent}
            onClick={() => setWork(preset)}>{preset.name}</button>
        ))}
      </div>
      <div className="sliders">
        <Slider label="Input tokens" value={stepOf(INPUT_STEPS, work.inputTokens)} max={INPUT_STEPS.length - 1}
          display={number(work.inputTokens)} onChange={i => change({ inputTokens: INPUT_STEPS[i]! })} />
        <Slider label="Output tokens" value={stepOf(OUTPUT_STEPS, work.outputTokens)} max={OUTPUT_STEPS.length - 1}
          display={number(work.outputTokens)} onChange={i => change({ outputTokens: OUTPUT_STEPS[i]! })} />
        <Slider label="Cached input" value={work.cachePercent} max={100} step={5}
          display={`${work.cachePercent}%`} onChange={cachePercent => change({ cachePercent })} />
      </div>
      </div>
      <div className="estimator-result">
      <ul className="costs" aria-label="Cost per request">
        {rows.map(({ item, usd, isLong, limit }) => (
          <li key={item.id} className={limit ? "limited" : item === best?.item ? "best" : ""}>
            <span className="cost-name"><strong>{item.offering.service_id}</strong>
              <small>{limit === "context" ? "Too long for its context window" : limit === "output" ? "Over its output limit" :
                `${gpuName(item)}${isLong ? ", long-context rate" : ""}`}</small></span>
            <span className="mono">${estimate(usd)}</span>
            <Bar share={usd / most} />
          </li>
        ))}
        {rows.length === 0 && <li className="limited">No live listings to compare.</li>}
        {references.map(({ name, usd }) => (
          <li key={name} className="reference">
            <span className="cost-name"><strong>{name}</strong><small>For comparison</small></span>
            <span className="mono">${estimate(usd)}</span>
            <Bar share={usd / most} tone="neutral" />
          </li>
        ))}
      </ul>
      {best && (
        <p className="saving" role="status">
          1,000 of these cost <strong>${estimate(best.usd * 1_000)}</strong> on {gpuName(best.item)}
          {saving !== null && <>, <strong>{percent(Math.floor(saving * 1_000) / 1_000)}</strong> below the frontier reference</>}.
        </p>
      )}
      <p className="fine-print">Sellers’ costs use their signed prices. The references are illustrative list prices of $3 / $15 and
        $0.50 / $1.50 per 1M tokens, not a vendor’s quote, and the models differ in quality.</p>
      </div>
    </section>
  );
}
