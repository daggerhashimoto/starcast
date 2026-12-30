import type { DirectoryOffering } from "../hooks/index.js";
import { economics, fixed, SAMPLES, validField, type Scenario } from "./sellerEconomics.js";
import { Slider } from "./ui.js";

type Field = keyof Scenario;
const categories = {
  base: [["priceIn", "Input price"], ["priceOut", "Output price"]],
  cache: [["priceRead", "Cache read"], ["priceWrite", "Cache write"]],
  long: [["longIn", "Long input"], ["longOut", "Long output"], ["longRead", "Long cache read"], ["longWrite", "Long cache write"]],
  turnover: [["tps", "Output tok/s"], ["hours", "Hours per day"], ["volume", "Daily volume"]],
  usage: [["input", "Fresh input"], ["read", "Cache reads"], ["write", "Cache writes"], ["output", "Reply tokens"]],
  costs: [["watts", "Watts while active"], ["idle", "Watts while idle"], ["electricity", "USD per kWh"], ["rent", "Rent per hour"],
    ["network", "Network per day"], ["provider", "API per day"], ["probes", "Daily test budget"]],
} satisfies Record<string, [Field, string][]>;

export function fieldValid(key: Field, raw: string): boolean {
  switch (key) {
    case "hours": return validField(raw, 2, 2400);
    case "tps": return validField(raw, 3, 1_000_000_000, 1);
    case "volume": return !raw || validField(raw, 6, 100_000_000_000);
    case "input": case "read": case "write": case "output": case "threshold":
      return validField(raw, 0, 100_000_000, key === "output" || key === "threshold" ? 1 : 0);
    case "watts": case "idle": return validField(raw, 0, 1_000_000);
    case "electricity": case "rent": case "network": case "provider": case "probes":
      return validField(raw, 6, 1_000_000_000_000);
    default: return validField(raw, 3, 1_000_000_000);
  }
}

interface Props {
  offerings: DirectoryOffering[];
  model: string;
  value: Scenario;
  longRates: boolean;
  change: (next: Scenario, longRates: boolean) => void;
  problem?: string;
}

export function Earnings({ offerings, model, value: scenario, longRates, change, problem }: Props) {
  const update = (patch: Partial<Scenario>, enabled = longRates) => change({ ...scenario, ...patch }, enabled);
  const samples = offerings.filter(({ offering, tokensPerSec }) =>
    offering.service_id === model && tokensPerSec !== null && tokensPerSec > 0 && tokensPerSec <= 1_000_000);
  const recorded = SAMPLES.find((sample) => scenario.tps === sample.tps);
  const fields = (group: [Field, string][]) => (
    <div className={group === categories.turnover ? "earnings-fields sell-demand" : "earnings-fields"}>
      {group.map(([key, label]) => (
        <label key={key}>
          <span>{label}</span>
          <span className="input-shell">
            <input inputMode="decimal" aria-label={label} autoComplete="off" value={scenario[key]}
              aria-invalid={!fieldValid(key, scenario[key])} maxLength={20} placeholder={key === "volume" ? "Uncapped" : ""}
              onChange={event => update({ [key]: event.target.value })} />
          </span>
        </label>
      ))}
    </div>
  );
  const invalid = Object.values(categories).flat().find(([key]) =>
    (!key.startsWith("long") || longRates) && !fieldValid(key, scenario[key]));
  const invalidThreshold = longRates && !fieldValid("threshold", scenario.threshold);
  const projection = invalid || invalidThreshold
    ? null : economics(scenario);
  return (
    <section className="sell-estimate" aria-label="Earnings estimator">
      <div className="sell-estimate-controls">
        <div>
          <h3>Price per million tokens</h3>
          <p>Use Testnet USDC with up to three decimal places.</p>
          {fields(categories.base)}
          <details className="sell-detail">
            <summary>Cache and long requests</summary>
            <p>The seller command uses units of 0.001 test USDC per million tokens.</p>
            {fields(categories.cache)}
            <label className="sell-switch">
              <input type="checkbox" checked={longRates}
                onChange={event => update({ threshold: event.target.checked ? "2048" : "" }, event.target.checked)} />
              Price long requests separately
            </label>
            {longRates && <>
              <p>Long-request rates apply when input exceeds this threshold. Cached tokens count toward it.</p>
              {fields([["threshold", "Input threshold"]])}
              {fields(categories.long)}
            </>}
          </details>
        </div>
        <div className="sell-usage">
          <h3>Estimate demand</h3>
          <p>Enter the combined speed of all streams. Daily volume limits how many millions of tokens you can generate each day.</p>
          {fields(categories.turnover)}
          <Slider label="Utilization" value={Number(scenario.utilization)} display={scenario.utilization + "%"}
            max={100} step={1} onChange={n => update({ utilization: String(n) })} />
          {projection && <p className="sell-mobile-total" aria-hidden="true">
            Estimated daily earnings <strong>{projection.net} Testnet USDC</strong>
          </p>}
        </div>
        <details className="sell-detail">
          <summary>Try a recorded sample</summary>
          <p>A sample replaces your rates and resets usage to output tokens only.</p>
          <div className="sell-options">
            {SAMPLES.map(sample => (
              <button type="button" key={sample.title} className="pill" aria-pressed={recorded === sample}
                onClick={() => update({
                  tps: sample.tps, priceIn: "0.08", priceOut: sample.out, priceRead: "0.016", priceWrite: "0.08",
                  hours: "24", utilization: "50", volume: "", threshold: "", input: "0", read: "0", write: "0", output: "128",
                }, false)}>{sample.title}</button>
            ))}
          </div>
          {recorded && <p className="sell-note">Recorded speed for {recorded.model} on {recorded.captured}. Speed changes with load.</p>}
          {samples.length > 0 && <p>Use a seller’s measured speed and keep your rates.</p>}
          {samples.map(item => (
            <button key={item.id} type="button" className="pill" onClick={() => update({ tps: item.tokensPerSec!.toFixed(3) })}>
              Use {item.sellerAddress.slice(0, 6)}’s speed · {item.tokensPerSec!.toFixed(1)} tok/s
            </button>
          ))}
        </details>
        <details className="sell-detail">
          <summary>Tokens per request {projection && <span>{projection.input.toLocaleString("en-US")} in · {projection.out.toLocaleString("en-US")} out</span>}</summary>
          <p>Count each token once. Include reasoning in the reply total. Estimates scale with output.</p>
          {fields(categories.usage)}
        </details>
        <details className="sell-detail">
          <summary>Operating expenses · real USD</summary>
          <p>Leave unused costs at zero. Rent covers all scheduled hours. The test budget is separate.</p>
          {fields(categories.costs)}
        </details>
        {projection && problem && <p className="warning" role="status">{problem}</p>}
      </div>
      <div className="sell-estimate-result">
        {!projection ? <p className="warning" role="status">Enter a valid number for the {invalid?.[1].toLowerCase() ?? "input threshold"}.</p> : (
          <>
            <h3>Estimated Testnet USDC</h3>
            <dl className="revenue" aria-live="polite">
              <div className="lead"><dt>Per day</dt><dd>{projection.net}</dd></div>
              <div><dt>Gross</dt><dd>{fixed(projection.gross)}</dd></div>
              <div><dt>Fee estimate</dt><dd>{fixed(projection.gross * 25n, 1_000_000_000_000n)}</dd></div>
              <div><dt>Per active hour</dt><dd>{projection.hourly}</dd></div>
              <div><dt>Output per day</dt><dd>{projection.generated.toLocaleString("en-US")}</dd></div>
            </dl>
            <p>Includes an estimated 2.5% fee. Actual demand, fees and rounding may vary.</p>
            <h3>Daily earnings by utilization</h3>
            <div className="sell-sensitivity" role="group" aria-label="Daily proceeds at different utilization levels">
              {projection.sensitivity.map(item => (
                <div key={item.pct}>
                  <span>{item.pct}%</span>
                  <meter min={0} max={100} value={projection.full ? Number(item.generated * 100n / projection.full) : 0}
                    aria-label={item.pct + "% utilization"} />
                  <span>{item.net}</span>
                </div>
              ))}
            </div>
            {projection.cap !== null && projection.cap > projection.available && (
              <p className="warning">Demand exceeds capacity. This estimate is capped at {projection.available.toLocaleString("en-US")} output tokens.</p>
            )}
            {scenario.threshold && <p>{projection.long ? "Long" : "Base"} rates apply to this example.</p>}
            <h3>Real USD costs</h3>
            <dl className="sell-total">
              <div><dt>Operating cost per day</dt><dd>${fixed(projection.daily)}</dd></div>
              <div><dt>Test budget</dt><dd>${fixed(projection.allowance)}</dd></div>
            </dl>
            <p>Test USDC has no cash value. Budget separately for XLM transaction fees.</p>
          </>
        )}
      </div>
    </section>
  );
}
