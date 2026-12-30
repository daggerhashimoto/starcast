import { type ReactNode, useState } from "react";
import type { DirectoryHook, PointsHook } from "../hooks/index.js";
import { isAccount } from "../lib/strkey.js";
import { Command } from "./Command.js";
import { Earnings } from "./Earnings.js";
import { SellerCheck } from "./SellerCheck.js";
import { SellerFile } from "./SellerFile.js";
import { SellerOwner } from "./SellerOwner.js";
import { Icon } from "./StarcastIcon.js";
import {
  BACKENDS, BUILD, DEFAULT_DRAFT, LABELS, SELL, discovery, localOffer, localReport, publicId, type Draft,
} from "./sellerDraft.js";
import { DEFAULT_SCENARIO, fixed, type Scenario } from "./sellerEconomics.js";
import "../styles/sell.css";

const DRAFT_KEY = "starcast:seller-draft:v1";
const initial = () => {
  const empty = { draft: DEFAULT_DRAFT, scenario: DEFAULT_SCENARIO, saved: false };
  try {
    const json = sessionStorage.getItem(DRAFT_KEY);
    if (!json) return empty;
    const raw = JSON.parse(json);
    const values = <T extends object>(defaults: T, source: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(defaults).map(([key, value]) => {
        const field = source[key];
        if (typeof field !== typeof value || (typeof field === "string" && field.length > 128)) throw new Error();
        return [key, field];
      })) as T;
    const draft = values(DEFAULT_DRAFT, raw.draft);
    const scenario = values(DEFAULT_SCENARIO, raw.scenario);
    localOffer(draft, scenario);
    return { draft, scenario, saved: true };
  } catch { return empty; }
};

const limits = [
  ["context", "Context tokens"], ["output", "Max reply tokens"], ["concurrency", "Concurrent streams"],
  ["channels", "Open channels"], ["reserve", "Minimum reserve · test USDC"],
] as const;

const steps = {
  model: "Choose a model",
  pricing: "Set your rates",
  review: "Test locally",
  publish: "Publish on Testnet",
};
type Step = keyof typeof steps;

function OfferStep({ id, detail, current, open, children }: {
  id: Step; detail: string; current: Step | null; open: (step: Step | null) => void; children: ReactNode;
}) {
  const active = current === id;
  const label = "sell-step-" + id;
  return (
    <section className="sell-section sell-step" aria-labelledby={label + "-title"}>
      <h2>
        <button type="button" id={label} aria-expanded={active} aria-controls={label + "-body"}
          onClick={() => open(active ? null : id)}>
          <span className="sell-step-name" id={label + "-title"}>{steps[id]}</span>
          <span className="sell-step-detail" aria-hidden="true">{detail}</span>
          <Icon name="down" size={16} />
        </button>
      </h2>
      <div className="sell-stack sell-step-body" id={label + "-body"} hidden={!active}>{children}</div>
    </section>
  );
}

export function Sell({ directory, points, workspace = "create", switchSection }: {
  switchSection: (link: string) => void;
  directory: DirectoryHook;
  points: PointsHook;
  workspace?: "create" | "manage" | "check";
}) {
  const [saved] = useState(initial);
  const [draft, setDraft] = useState<Draft>(saved.draft);
  const [scenario, setScenario] = useState<Scenario>(saved.scenario);
  // Clearing a threshold while typing must not silently switch the offer back to base rates.
  const [longRates, setLongRates] = useState(!!saved.scenario.threshold);
  const [note, setNote] = useState(saved.saved ? "Draft restored." : "");
  const [current, setCurrent] = useState<Step | null>("model");
  const [hosted, setHosted] = useState(false);
  const [models, setModels] = useState<ReturnType<typeof discovery>>();
  const [report, setReport] = useState<ReturnType<typeof localReport>>();
  const [rights, setRights] = useState(false);
  const [address, setAddress] = useState("");
  const [release, setRelease] = useState(false);
  const [review, setReview] = useState(false);
  const open = (step: Step | null) => {
    setCurrent(step);
    if (step) requestAnimationFrame(() => {
      const button = document.getElementById("sell-step-" + step);
      if (button?.getAttribute("aria-expanded") !== "true") return;
      button.focus({ preventScroll: true });
      button.scrollIntoView({ block: "start" });
    });
  };
  const navigation = { current, open };
  const reportedContext = models?.find(model =>
    model.exact && model.backend === draft.backend && model.id === draft.model)?.context;
  let plan: ReturnType<typeof localOffer> | undefined;
  let problem = "";
  if (longRates && !scenario.threshold) problem = "Enter a token threshold or turn off long-request pricing.";
  else {
    try { plan = localOffer(draft, scenario, reportedContext); } catch (err) { problem = (err as Error).message; }
  }
  const clearReview = () => { setReview(false); setRelease(false); setAddress(""); setReport(undefined); setNote(""); };
  const edit = (patch: Partial<Draft>) => {
    clearReview();
    if ("backend" in patch || "model" in patch) setRights(false);
    setDraft({ ...draft, ...patch });
  };
  const estimate = (next: Scenario, enabled = longRates) => {
    try {
      if ((enabled && !next.threshold) || localOffer(draft, next, reportedContext).command !== plan?.command) clearReview();
      else { setReview(false); setRelease(false); setNote(""); }
    } catch { clearReview(); }
    setLongRates(enabled);
    setScenario(next);
  };
  const store = () => {
    if (!plan || hosted) return;
    try {
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ draft, scenario }));
      setNote("Saved in this tab without your address, files or approvals.");
    } catch { setNote("This browser could not save your draft."); }
  };
  const forget = () => {
    try { sessionStorage.removeItem(DRAFT_KEY); } catch { setNote("This browser could not remove your draft."); return; }
    clearReview();
    setDraft(DEFAULT_DRAFT); setScenario(DEFAULT_SCENARIO); setLongRates(false); setModels(undefined);
    setRights(false); setNote("Draft cleared."); open("model");
  };
  const test = report?.test;
  const selected = !!draft.model && !!plan;
  const canPublish = selected && rights && test?.passed;
  const ready = canPublish && review && isAccount(address);
  const checks = draft.tools ? 6 : 4;
  const localLimits = [draft.context, draft.output].map(value => /^\d{1,9}$/.test(value) ? Number(value).toLocaleString("en-US") : "—");
  const error = !plan && <p className="warning" role="status">{problem}</p>;
  const preview = plan && (
    <div className="sell-preview">
      <div>
        <h3 className="mono">{draft.model || "First loaded model"}</h3>
        <p>Your machine · Encrypted tunnel · {test?.tools === "passed" ? "Tools passed locally" :
          draft.tools && !test ? "Tool test requested" : "Text only"}</p>
        <p>{plan.context.toLocaleString()} tokens total · {plan.maxOutput.toLocaleString()} per reply</p>
      </div>
      <dl className="sell-total">
        <div><dt>Test USDC per 1M tokens</dt><dd>Input / output</dd></div>
        <div><dt>Base rates</dt><dd>{scenario.priceIn} / {scenario.priceOut}</dd></div>
        <div><dt>Cache read / write</dt><dd>{scenario.priceRead} / {scenario.priceWrite}</dd></div>
        {scenario.threshold && <>
          <div><dt>Above {scenario.threshold} tokens</dt><dd>{scenario.longIn} / {scenario.longOut}</dd></div>
          <div><dt>Long cache read / write</dt><dd>{scenario.longRead} / {scenario.longWrite}</dd></div>
        </>}
      </dl>
    </div>
  );
  return (
    <div className="page-scroll">
      <section className="page connect-page sell-page" aria-labelledby="sell-title">
        <header className="page-title">
          <div>
            <h1 id="sell-title">Sell access to your model</h1>
            <p>Buyers pay in test USDC. You cover the real cost of running the model.</p>
          </div>
        </header>
        <div className="page-tabs sell-nav" role="group" aria-label="Seller workspace">
          <button type="button" aria-pressed={workspace === "create"} onClick={() => switchSection("#sell")}>Create an offer</button>
          <button type="button" aria-pressed={workspace === "manage"} onClick={() => switchSection("#sell?section=manage")}>Manage a node</button>
          <button type="button" aria-pressed={workspace === "check"} onClick={() => {
            switchSection("#sell?section=check");
            document.getElementById("sell-lookup")?.focus();
          }}>Check listing</button>
        </div>
        {workspace === "check" ? <SellerCheck directory={directory} points={points} /> :
          workspace === "manage" ? <SellerOwner /> : <>
          <div className="seller-setup sell-offer panel">
            <OfferStep {...navigation} id="model" detail={hosted ? "Hosted API" :
              draft.model ? LABELS[draft.backend] + " · " + draft.model : "Local server or hosted API"}>
              <div className="sell-options" role="group" aria-label="Where the model runs">
                <button className="pill" type="button" aria-pressed={!hosted} onClick={() => setHosted(false)}>
                  <Icon name="terminal" size={15} /> My machine
                </button>
                <button className="pill" type="button" aria-pressed={hosted} onClick={() => {
                  clearReview(); setHosted(true); setRights(false);
                }}><Icon name="globe" size={15} /> Hosted API</button>
              </div>
              {hosted ? <>
                <div>
                  <h3>Hosted APIs are in private testing</h3>
                  <p>Keep your keys and endpoints on this machine.</p>
                </div>
                <p>For each provider, confirm your distribution rights, get buyer consent and set separate budgets for requests and tests.</p>
                <Command value={SELL + " --help"} label="private draft options" />
                <p>Follow the seller setup guide in <code>docs/SELLERS.md</code>.</p>
              </> : <>
                <div className="sell-model">
                  <label><span>Model server</span>
                    <span className="select-shell"><select value={draft.backend} aria-label="Model server"
                      onChange={event => edit({ backend: event.target.value as Draft["backend"], model: "" })}>
                      {BACKENDS.map(id => <option value={id} key={id}>{LABELS[id]}</option>)}
                    </select><Icon name="down" size={14} /></span>
                  </label>
                  <label><span>Exact model ID</span>
                    <span className="input-shell">
                      <input aria-label="Exact model ID" autoCapitalize="off" spellCheck={false} autoComplete="off"
                        maxLength={113} value={draft.model} placeholder="e.g. qwen3:8b" aria-invalid={!!draft.model && !publicId(draft.model)}
                        aria-describedby="sell-model-help" onChange={event => edit({ model: event.target.value })} />
                    </span>
                  </label>
                </div>
                <p id="sell-model-help" className="sell-hint">{draft.model && reportedContext == null ?
                  "Check how many tokens your server supports. The 4,096-token default is an example." :
                  "Include the model revision. Leave this blank to preview the first model on your server."}</p>
                <details className="sell-detail">
                  <summary>Build the seller node and CLI <span>Discover models</span></summary>
                  <p>Start the model server. Run this from the Starcast repository with Node.js 22.13 or newer in the 22.x series, or Node.js 24 or later.</p>
                  <Command value={BUILD} label="seller build" />
                  <p>List the models on your machine. This step won’t run the model or use a wallet.</p>
                  <Command value={SELL + " --discover --json > seller-discovery.json"} label="local discovery" />
                  <SellerFile label="Open model list" hint="Select seller-discovery.json from this machine."
                    begin={() => { setModels(undefined); clearReview(); }} load={value => setModels(discovery(value))} />
                  {models && <div className="sell-options">
                    {!models.length && <p>No chat models found. Load one and run the command again.</p>}
                    {models.map(({ id, backend, context, exact }, i) =>
                      <button type="button" className="pill" key={i} disabled={!exact} aria-pressed={backend === draft.backend && id === draft.model}
                        onClick={() => edit({ backend, model: id, context: String(context ?? 4096), output: String(Math.min(context ?? 4096, 512)) })}>
                        {LABELS[backend]} · {id}{exact ? context && " · " + context.toLocaleString("en-US") : " · Set a public ID locally"}
                      </button>)}
                  </div>}
                </details>
                <details className="sell-detail">
                  <summary>Capacity limits <span>{localLimits[0]} tokens · {localLimits[1]} per reply</span></summary>
                  {reportedContext != null && <p>The server reported a limit of {reportedContext.toLocaleString("en-US")} tokens.</p>}
                  <div className="sell-limits">
                    {limits.map(([key, title]) => <label key={key}><span>{title}</span>
                      <span className="input-shell">
                        <input inputMode={key === "reserve" ? "decimal" : "numeric"} maxLength={20} value={draft[key]} autoComplete="off"
                          onChange={event => edit({ [key]: event.target.value })} />
                      </span>
                    </label>)}
                  </div>
                </details>
                <label className="sell-switch">
                  <input type="checkbox" checked={draft.tools} onChange={event => edit({ tools: event.target.checked })} />
                  Test tool calls and a follow-up reply
                </label>
                {draft.tools && <p className="sell-hint">If this test fails, you can still offer text chat. Starcast tests tools separately before listing them.</p>}
                {current === "model" && error}
                <button type="button" className="btn primary sell-next" onClick={() => open("pricing")}>
                  Continue to pricing <Icon name="send" size={16} />
                </button>
              </>}
            </OfferStep>
            {!hosted && <>
              <OfferStep {...navigation} id="pricing" detail={plan ?
                scenario.priceIn + " in · " + scenario.priceOut + " out per million" : "Review rates and limits"}>
                <Earnings offerings={directory.offerings} model={draft.model} value={scenario} longRates={longRates} change={estimate}
                  problem={current === "pricing" ? problem : undefined} />
                <button type="button" className="btn primary sell-next" disabled={!plan} onClick={() => open("review")}>
                  Review offer <Icon name="send" size={16} />
                </button>
              </OfferStep>
              <OfferStep {...navigation} id="review" detail={test ? test.passed ? "Checks passed" : "Test failed" : "Runs on your machine"}>
                {!plan ? current === "review" && error : <>
                  {current === "review" && preview}
                  <details className="sell-detail" open={!selected}>
                    <summary>Preview settings without running the model</summary>
                    <p>Run this from the Starcast repository. Open seller-plan.json below to check your settings{!selected && " and select the first loaded model"}.</p>
                    <Command value={plan.command + " --dry-run --json > seller-plan.json"} label="seller dry run" />
                  </details>
                  {selected ? <>
                    <p>Up to {checks} test requests and {Math.min(128, plan.maxOutput) * checks} reply tokens per run. Your machine runs the tests. Payments are simulated. The tests run again when you publish.</p>
                    <label className="sell-switch">
                      <input type="checkbox" checked={rights} onChange={event => { setRights(event.target.checked); setReview(false); setRelease(false); }} />
                      I run this model, have the right to offer it and agree to run these tests on my machine.
                    </label>
                    {rights && <>
                      <p>On the seller machine, run this from the Starcast repository.</p>
                      <Command value={plan.command + " --test-local --confirm-rights --json > seller-test.json"} label="local compatibility test" />
                    </>}
                  </> : <button type="button" className="text-link" onClick={() => open("model")}>
                    Enter a model ID instead
                  </button>}
                  <SellerFile label="Open plan or test" key={plan.command} begin={clearReview} hint="Select seller-plan.json or seller-test.json. Files stay on this device."
                    load={value => {
                      const next = localReport(value, draft, plan);
                      if (!draft.model) setDraft({ ...draft, model: next.model });
                      setReport(next); setReview(false); setRelease(false);
                      if (next.address) setAddress(next.address);
                    }} />
                  {report && !test && <p role="status">Plan matches {report.model}. Run the local tests next.</p>}
                  {test && <>
                    <p role="status" className={test.passed ? "positive" : "warning"}>{test.passed ? "Local checks passed" : "Local test failed"} · {new Date(test.at).toLocaleString()}</p>
                    <div className="sell-options sell-checks">
                      {test.checks.map(([name, pass]) => <span key={name}>
                        <Icon name={pass ? "check" : "close"} size={15} label={pass ? "Passed" : "Failed"} />{name}
                      </span>)}
                      {draft.tools && <span>{test.tools === "passed" ? "Tools passed" : "Tool calls disabled"}</span>}
                    </div>
                    <p>{test.measured} test requests · {fixed(test.cost, 10_000_000n, 7)} simulated USDC. Starcast checks your listing separately.</p>
                    {test.throughput && (scenario.tps === String(test.throughput)
                      ? <p role="status">Estimates use your measured speed of {test.throughput} tok/s.</p>
                      : <button type="button" className="pill" onClick={() => estimate({ ...scenario, tps: String(test.throughput) })}>
                        Use measured {test.throughput} tok/s
                      </button>)}
                    {test.passed && !rights && <p>Confirm your rights above to review your listing.</p>}
                  </>}
                  {canPublish && <button type="button" className="btn primary sell-next" onClick={() => open("publish")}>
                    Review listing <Icon name="send" size={16} />
                  </button>}
                </>}
              </OfferStep>
              <OfferStep {...navigation} id="publish" detail={canPublish ? "Review payout address" : "Pass the local test first"}>
                {!(canPublish && plan) ? <>
                  <p>Choose a model, confirm your rights and open a passing test report before publishing.</p>
                  <button type="button" className="btn" onClick={() => open("review")}>Go to local tests</button>
                </> : <>
                  <div>
                    <h3>Prepare your seller account</h3>
                    <p>This saves your settings and creates or reuses a seller key. It may contact Stellar’s Horizon and Friendbot services. Keep the key on the seller machine.</p>
                  </div>
                  <Command value={plan.command + " --write-only"} label="prepare seller account" />
                  <label><span>Public payout address from the terminal</span>
                    <span className="input-shell">
                      <textarea aria-label="Payout address" className="mono sell-address" rows={1}
                        value={address} placeholder="Stellar address starting with G" maxLength={56}
                        autoComplete="off" spellCheck={false} aria-invalid={!!address && !isAccount(address)}
                        onChange={event => { setAddress(event.target.value.trim().toUpperCase()); setReview(false); setRelease(false); }} />
                    </span>
                  </label>
                  {address && !isAccount(address) && <p className="warning" role="status">Enter the full 56-character Stellar address beginning with G.</p>}
                  {current === "publish" && preview}
                  <div>
                    <h3>Review the listing</h3>
                    <p>Publishing may fund your Testnet account through Friendbot and enable USDC through Horizon. Your node opens an outbound tunnel. Buyers can find it once it passes Starcast’s checks.</p>
                  </div>
                  <p>Check your saved prices under Manage a node. If the prices differ, Starcast pauses that listing.</p>
                  <label className="sell-switch">
                    <input type="checkbox" checked={review} disabled={!isAccount(address)}
                      onChange={event => { setReview(event.target.checked); setRelease(false); }} />
                    I checked the payout address and rates. I agree to keep running paid Testnet checks and buyer requests on my machine.
                  </label>
                  {!release ? <button type="button" className="btn primary" disabled={!ready} onClick={() => setRelease(true)}>
                    Show publish command
                  </button> : ready && <>
                    <p>Run this on the seller machine to publish. Follow the test results under Check listing.</p>
                    <Command value={plan.command + " --seller-address " + address + " --publish --confirm-rights"} label="seller publication" />
                  </>}
                </>}
              </OfferStep>
            </>}
          </div>
          {!hosted && <div className="sell-draft">
            <button type="button" className="btn compact" onClick={store} disabled={!plan}>Save draft</button>
            <button type="button" className="text-link" onClick={forget}>Clear</button>
            {note && <p role="status">{note}</p>}
          </div>}
        </>}
        <p className="fine-print seller-buyer-link">Want to use a model? <a className="text-link" href="#developers">Connect your tools</a></p>
      </section>
    </div>
  );
}
