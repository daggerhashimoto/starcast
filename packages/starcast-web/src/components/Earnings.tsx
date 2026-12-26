import { useState } from "react";
import type { DirectoryOffering } from "../hooks/index.js";
import { Command } from "./Command.js";
import { SELL } from "./commands.js";
import { averagePrice, GPU_PRESETS, projectSeller, PROTOCOL_FEE, toNanodollars } from "./estimates.js";
import { estimate, number, percent } from "./format.js";
import { Slider } from "./ui.js";

type Field = "priceIn" | "priceOut" | "volume";
const fields: [Field, string, string, number][] = [
  ["priceIn", "Input price", "USD per 1M", 1_000],
  ["priceOut", "Output price", "USD per 1M", 1_000],
  ["volume", "Daily volume", "M tokens", 100_000],
];

/** What the fields hold while they are typed in, such as "0." */
type Draft = Record<Field, string>;
const draftOf = ({ priceIn, priceOut, volume }: Record<Field, number>): Draft =>
  ({ priceIn: String(priceIn), priceOut: String(priceOut), volume: String(volume) });

const start = GPU_PRESETS[1]!;

export function Earnings({ offerings }: { offerings: DirectoryOffering[] }) {
  const [gpu, setGpu] = useState(start.name);
  const [draft, setDraft] = useState(draftOf(start));
  const [inputPercent, setInputPercent] = useState(75);
  const [buyers, setBuyers] = useState(10);
  const [isTee, setIsTee] = useState(start.isTee);
  const preset = GPU_PRESETS.find(({ name }) => name === gpu);
  const value = (field: Field, max: number) => {
    const parsed = Number(draft[field]);
    return draft[field].trim() !== "" && Number.isFinite(parsed) && parsed >= 0 && parsed <= max ? parsed : null;
  };
  const values = fields.map(([field, , , max]) => value(field, max));
  const invalid = fields.filter((_, i) => values[i] === null).map(([, label]) => label.toLowerCase());
  const [priceIn, priceOut, volume] = values.map(entry => entry ?? 0) as [number, number, number];
  // The command charges whole nanodollars, so the projection does as well.
  const [nusdIn, nusdOut] = [toNanodollars(priceIn), toNanodollars(priceOut)];
  const plan = projectSeller({ priceIn: nusdIn / 1_000, priceOut: nusdOut / 1_000, volume, inputPercent, buyers, isTee });
  const average = averagePrice(offerings, inputPercent);
  const difference = average ? plan.blendedPrice / average - 1 : null;
  const streams = preset ? Math.max(1, Math.ceil(plan.sustainedOutput / preset.tokensPerSec)) : null;

  return (
    <section className="earnings plate" aria-label="Earnings estimator">
      <div className="earnings-inputs">
        <h3>What could your GPU earn?</h3>
        <div className="gpu-chips" role="group" aria-label="GPU">
          {GPU_PRESETS.map(option => (
            <button type="button" className="pill" key={option.name} aria-pressed={option.name === gpu}
              onClick={() => { setGpu(option.name); setDraft(draftOf(option)); setIsTee(option.isTee); }}>{option.name}</button>
          ))}
          <button type="button" className="pill" aria-pressed={gpu === "Custom"}
            onClick={() => { setGpu("Custom"); setIsTee(false); }}>Custom</button>
        </div>
        <div className="earnings-fields">
          {fields.map(([field, label, unit], i) => (
            <label key={field}>
              <span>{label}</span>
              <span className="input-shell">
                <input inputMode="decimal" aria-label={label} autoComplete="off" value={draft[field]} aria-invalid={values[i] === null}
                  onChange={event => setDraft(old => ({ ...old, [field]: event.target.value }))} />
                <small>{unit}</small>
              </span>
            </label>
          ))}
        </div>
        <div className="sliders">
          <Slider label="Input share" value={inputPercent} max={100} step={5} display={`${inputPercent}% in, ${100 - inputPercent}% out`}
            onChange={setInputPercent} />
          <Slider label="Paying buyers" value={buyers} max={50} display={number(buyers)} onChange={n => setBuyers(Math.max(1, n))} />
        </div>
      </div>
      <div className="earnings-result">
        {invalid.length > 0 ? <p className="warning" role="status">Enter a number for the {invalid.join(" and ")}.</p> : (
          <>
            <dl className="revenue" aria-live="polite">
              <div className="lead"><dt>Per month</dt><dd>{estimate(plan.monthly)} <span>USDC</span></dd></div>
              <div><dt>Per day</dt><dd>{estimate(plan.daily)}</dd></div>
              <div><dt>Per year</dt><dd>{estimate(plan.annual)}</dd></div>
              <div><dt>Points per week</dt><dd>{number(plan.weeklyPoints)}</dd></div>
            </dl>
            <p>
              {difference !== null && <span className={difference > 0.005 ? "badge warning" : "badge secure"}>
                {Math.abs(difference) <= 0.005 ? "At the directory average" :
                  `${percent(Math.abs(difference))} ${difference < 0 ? "below" : "above"} the directory average`}</span>}
              <span className="badge">{isTee ? "TEE tier, points × 1.25" : "Community tier"}</span>
            </p>
            <p className="fine-print">
              Testnet USDC after the {percent(PROTOCOL_FEE)} protocol fee, at the volume you enter. Nobody guarantees demand.
              {streams !== null && ` That is ${number(Math.round(plan.sustainedOutput))} output tokens a second around the clock, or
                about ${streams} ${streams === 1 ? "stream" : "parallel streams"} at a typical ${preset!.tokensPerSec} tok/s.`}
              {" "}Points assume clean probes{isTee && ", a published attestation"} and buyers who pay about the same.
            </p>
            <Command value={`${SELL} --price-in ${nusdIn} --price-out ${nusdOut}`} label="sell command" />
          </>
        )}
      </div>
    </section>
  );
}
