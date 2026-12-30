import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { DirectoryHook, DirectoryOffering } from "../hooks/index.js";
import { services } from "../hooks/services.js";
import { formatStroops, parseAmount } from "../lib/amounts.js";
import { manifestExpiresAt } from "../lib/manifest.js";
import { evaluateMarket, exactUsdc, exclusion, offerTerms, processorPath, providerName, restrictions, SHORT_CHAT, type TokenPlan } from "../lib/market.js";
import { maxBillableInputTokens } from "../lib/metering.js";
import { guideLink, marketLink, type GuideId, type Route, rulesFor } from "../lib/navigation.js";
import { developerPort, ENDPOINTS, loopbackOrigin, PORT, rememberSelection, requirementsFor, type Selection, selectionFor, selectionLimits, TOOL_IDS, TOOLS, type Tool } from "../lib/selection.js";
import { errorText } from "../lib/validate.js";
import { CostEstimator, editPlan, isDefaultPlan, readPlan } from "./CostEstimator.js";
import { DeveloperDiagnostics } from "./DeveloperDiagnostics.js";
import { DeveloperGateway } from "./DeveloperGateway.js";
import { DeveloperKeys, KeyIssue } from "./DeveloperKeys.js";
import { DEFAULT_KEY_LIMITS } from "./commands.js";
import { downloadJson } from "./download.js";
import { dateTime, filterLabel, number, plural, rate, shorten } from "./format.js";
import { Icon } from "./StarcastIcon.js";
import { TestEvidence } from "./TestEvidence.js";
import { ToolInstructions } from "./ToolInstructions.js";
import { CopyButton, Notice, Refresh } from "./ui.js";
import "../styles/developers.css";

interface ConnectProps {
  route: Route;
  switchSection: (link: string) => void;
  showTestBill: (id: string) => void;
  directory: DirectoryHook;
  selected: DirectoryOffering | null;
}
const guideNames = { setup: "Local setup", diagnose: "Diagnose", keys: "Tool keys", gateway: "Gateway" } as const satisfies Record<GuideId, string>;
const guides = Object.values(guideNames);
type Guide = typeof guides[number];
// Use the same order on desktop and in the two mobile rows.
const clientOrder = (id: Tool) => id === "curl" ? 0 : TOOLS[id].tools ? 2 : 1;
const clients = [...TOOL_IDS].sort((a, b) => clientOrder(a) - clientOrder(b));

function budgetPreview(sellers: DirectoryOffering[], plan: TokenPlan | null, output: number | null, capText: string, dailyText: string) {
  let field = "cap";
  try {
    const cap = parseAmount(capText);
    field = "daily";
    const daily = parseAmount(dailyText);
    if (daily < cap) return { field, error: "Set the daily budget at or above the per-request limit." };
    if (!sellers.length || !plan || !output) return {};
    const { planned, bytes } = selectionLimits(sellers, plan, output, cap);
    if (planned > cap) return { field: "cap", error: `This request could cost ${exactUsdc(planned)} USDC. Use fewer tokens or raise the per-request limit.` };
    if (!bytes) return { error: "No room for input tokens. Lower the output limit or choose a larger context or budget." };
    return { cap, daily, planned, bytes };
  } catch (error) {
    return { field, error: (field === "cap" ? "Max per request. " : "Daily budget. ") + errorText(error) };
  }
}

/** Preserve a pinned choice even if new supply is cheaper or the original seller goes away. */
export function Connect({ route, switchSection, directory, selected, showTestBill }: ConnectProps) {
  const [client, choose] = useState<Tool>(route.client ?? "curl");
  const clientRef = useRef<HTMLDivElement>(null);
  const guide = guideNames[route.guide ?? "setup"];
  const guidesRef = useRef<HTMLDivElement>(null);
  const { input, port } = useSyncExternalStore(developerPort.subscribe, developerPort.getSnapshot);
  const [fields, change] = useState(() => editPlan(route.plan ?? SHORT_CHAT, route.outputLimit));
  const [model, setModel] = useState(() => route.model ?? selected?.offering.service_id ?? "");
  const [seller, setSeller] = useState(() => route.model ? route.seller ?? "" : selected?.sellerPk ?? "");
  const [others, setOthers] = useState<string[]>([]);
  const [cap, setCap] = useState("0.01");
  const [daily, setDaily] = useState("0.10");
  const [keyLimits, setKeyLimits] = useState(DEFAULT_KEY_LIMITS);
  const [now, setTime] = useState(Date.now);
  const [downloaded, setDownloaded] = useState<{ profile: Selection; client: Tool }>();
  const profile = downloaded?.client === client ? downloaded.profile : undefined;
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const [accepted, accept] = useState(() => selected?.sellerPk === seller && selected.offering.service_id === model ?
    offerTerms(selected) : "");
  const { plan, outputLimit } = readPlan(fields);
  const usage = plan && !isDefaultPlan(fields) && `${number(plan.total_input)} in, ${number(plan.output)} out` +
    (plan.output !== outputLimit ? ` · ${number(outputLimit)} max` : "");
  const protocol = TOOLS[client].protocol;
  const origin = port === null ? null : loopbackOrigin(port);
  const filters = route.filters ?? [];
  const baseRules = rulesFor(filters, true);
  const rules = requirementsFor(client, baseRules);
  const listings = directory.offerings;
  const names = [...new Set(listings.map(i => i.offering.service_id))].sort();
  const sellers = listings.filter(i => i.offering.service_id === model);
  const { eligible, excluded } = plan ? evaluateMarket(sellers, rules, plan, now, outputLimit!) : { eligible: [], excluded: [] };
  const matches = [...eligible, ...excluded];
  const primary = matches.find(row => row.item.sellerPk === seller);
  const provider = primary && providerName(primary.item.offering);
  const permitted = primary && !primary.reasons.length ? primary.item : undefined;
  const alternatives = permitted ? eligible.filter(row => row.item.sellerPk !== seller &&
    JSON.stringify(processorPath(row.item.offering)) === JSON.stringify(processorPath(permitted.offering))) : [];
  const extra = alternatives.filter(row => others.includes(offerTerms(row.item))).map(row => row.item);
  const changed = primary && accepted && accepted !== offerTerms(primary.item);
  const needsReview = changed || others.length !== extra.length;
  const approved = permitted && !directory.error && !needsReview && !route.invalid ? permitted : undefined;
  const budget = budgetPreview(approved ? [approved, ...extra] : [], plan, outputLimit, cap, daily);
  const canExport = !!approved && !exporting && port !== null && !budget.error;
  const compare = plan && model ? marketLink({ model, plan, outputLimit: outputLimit!, filters }) : "#market";

  // Offer a client switch only when it preserves every market filter and the selected seller.
  const candidates = seller ? (primary ? [primary.item] : []) : model ? sellers : listings;
  const fitsClient = (id: Tool) => {
    const requirements = requirementsFor(id, baseRules);
    return plan && candidates.some(item => !restrictions(item, requirements, now, { ...plan, output: outputLimit! }).length);
  };
  const noMatch = !!plan && !!candidates.length && !directory.error && !fitsClient(client);
  const fallback = noMatch && !needsReview ? clients.find(id => !TOOLS[id].tools && fitsClient(id)) : undefined;
  const expected = approved && primary ? exactUsdc(primary.quote.expectedStroops) : null;

  useEffect(() => {
    const timer = setInterval(() => setTime(Date.now()), 5_000);
    return () => { clearInterval(timer); controller.current?.abort(); };
  }, []);
  useEffect(() => {
    setDownloaded(undefined);
    setError("");
  }, [model, seller, fields, cap, daily, client, others]);

  function pickSeller(id: string) {
    setSeller(id);
    const choice = sellers.find(i => i.sellerPk === id);
    accept(choice ? offerTerms(choice) : "");
    setOthers([]);
  }
  function pickClient(id: Tool) {
    if (id === client) return;
    choose(id);
    setOthers([]);
  }
  function focusGuide(next: Guide) {
    guidesRef.current?.querySelectorAll("button")[guides.indexOf(next)]?.focus({ preventScroll: true });
    guidesRef.current?.scrollIntoView({ block: "start" });
  }
  useLayoutEffect(() => {
    if (route.guide) focusGuide(guide);
    else guidesRef.current?.closest(".page-scroll")?.scrollTo(0, 0);
  }, [guide, route.guide]);

  function openGuide(next: Guide) {
    if (guide === next && route.guide) return focusGuide(next);
    const id = (Object.keys(guideNames) as GuideId[])[guides.indexOf(next)]!;
    switchSection(guideLink(id, route));
  }
  async function download() {
    if (!permitted || !canExport || !plan || !outputLimit || !budget.cap || !budget.daily || controller.current) return;
    const abort = controller.current = new AbortController();
    const chosen = [permitted, ...extra];
    setExporting(true);
    setError("");
    setDownloaded(undefined);
    try {
      const catalog = await services().directory.getOfferings(abort.signal, model);
      abort.signal.throwIfAborted();
      const current = chosen.map(previous => {
        const entry = catalog.offerings.find(i => i.id === previous.id);
        if (!entry || offerTerms(entry) !== offerTerms(previous)) {
          void directory.refresh();
          throw new Error("The offer changed or expired. Check the new terms and choose the seller again.");
        }
        return entry;
      });
      const profile = selectionFor({ client, requirements: rules, sellers: current, plan, outputLimit,
        cap: budget.cap, daily: budget.daily });
      rememberSelection(services().history, client, profile);
      downloadJson("starcast-selection.json", JSON.stringify(profile, null, 2) + "\n");
      setDownloaded({ profile, client });
    } catch (e) {
      if (!abort.signal.aborted) setError(errorText(e));
    } finally {
      controller.current = null;
      setExporting(false);
    }
  }

  if (route.invalid) return <div className="page-scroll">
    <section className="page connect-page developer-page">
      <h1>Connect your tools</h1>
      <Notice>This link has invalid settings. <a className="text-link" href="#developers">Start over</a></Notice>
    </section>
  </div>;

  return <div className="page-scroll">
    <section className="page connect-page developer-page" aria-labelledby="connect-title">
      <div className="page-title">
        <div><h1 id="connect-title">Connect your tools</h1>
          <p>Choose a model and a seller, then set spending limits for your tool.</p></div>
      </div>
      <div className="panel configurator">
        <fieldset disabled={exporting}>
          <div className="profile-head">
            <div className="tool-tabs" role="group" aria-label="Client" ref={clientRef}>
              {clients.map(id => <button key={id} type="button" aria-pressed={id === client}
                onClick={() => pickClient(id)}>{TOOLS[id].name}</button>)}
            </div>
            <div className="profile-actions">
              <span className="tool-requirement"><Icon name="guard" size={15} />Encryption required</span>
              <div className="tool-links">
                <a className="text-link" href={compare}>Compare offers</a>
                <Refresh loading={directory.loading} refresh={directory.refresh} />
              </div>
            </div>
          </div>
          <div className="configurator-body">
            <div className="tool-route">
              <div className="tool-fields">
                <label>Model
                  <span className="select-shell">
                    <select aria-label="Model" value={model} title={model || undefined} disabled={!names.length} onChange={e => { setModel(e.target.value); pickSeller(""); }}>
                      <option value="">{directory.loading ? "Checking listings…" : names.length ? "Choose a model" : "No listings"}</option>
                      {model && !names.includes(model) && <option value={model}>{model} · unavailable</option>}
                      {names.map(name => <option key={name} value={name}>{name}</option>)}
                    </select><Icon name="down" size={14} />
                  </span>
                </label>
                <div className="seller-field">
                  <label htmlFor="profile-seller">Seller</label>
                  <div className="seller-choice">
                    <span className="select-shell">
                      <select id="profile-seller" value={seller} title={primary?.item.sellerAddress} disabled={!matches.length}
                        onChange={e => pickSeller(e.target.value)}>
                        <option value="">Choose a seller</option>
                        {seller && !primary && <option value={seller}>{shorten(seller)} · unavailable</option>}
                        {matches.map(({ item, reasons, quote }) => <option key={item.id} value={item.sellerPk}>
                          {item.sellerPk === seller ? shorten(item.sellerAddress) :
                            shorten(item.sellerAddress, 5, 4) + " · " + (reasons[0] ? exclusion[reasons[0]] : formatStroops(quote.expectedStroops) + " USDC")}
                        </option>)}
                      </select><Icon name="down" size={14} />
                    </span>
                    {primary && <CopyButton label="Seller address" value={primary.item.sellerAddress} />}
                  </div>
                </div>
              </div>
              {primary && <div className="tool-choice">
                {provider && <p>{provider}</p>}
                <p>{rate(primary.item.offering.pricing_nusd.input)} in / {rate(primary.item.offering.pricing_nusd.output)} out per 1M tokens</p>
                <p>Offer expires {dateTime(manifestExpiresAt(primary.item.manifest))}</p>
              </div>}
              {!seller && !noMatch && !directory.error && !!candidates.length && plan &&
                <p className="developer-note" role="status">{model ?
                  `${plural(eligible.length, "seller")} available for ${TOOLS[client].name}. Choose one to see prices and terms.` :
                  `${plural(names.length, "model")} listed. Prices depend on the seller and token count.`}</p>}
              {rules.tools && !noMatch && <p className="developer-note">Your tool needs a model that supports tool calls.</p>}
              {filters.length > 0 && <p className="developer-note">Market filters · {filters.map(filterLabel).join(" · ")}</p>}
              {directory.error && <Notice>{directory.error} Refresh the offers before downloading your profile.</Notice>}
              {!directory.loading && !directory.error && (!names.length ?
                <Notice tone="info">No signed offers yet. Refresh to check again.</Notice> :
                model && !sellers.length ? <Notice>No one is offering this model. Choose another or refresh.</Notice> :
                seller && plan && !primary && <Notice>The selected seller no longer lists this model. Choose another seller.</Notice>)}
              {noMatch && <Notice tone="warning">
                {primary ? primary.reasons.map(reason => exclusion[reason]).join(". ") + "." :
                  `No ${model ? "seller for this model" : "listing"} matches ${TOOLS[client].name}${rules.tools ? " with tool support" : ""}.`}
                {" "}{fallback ? <button type="button" className="text-link" onClick={() => {
                  pickClient(fallback);
                  clientRef.current?.querySelectorAll("button")[clients.indexOf(fallback)]?.focus();
                }}>
                  Switch to {TOOLS[fallback].name}</button> : "Check your tool, token counts and seller."}
              </Notice>}
              {needsReview && <Notice tone="warning">An offer changed or is no longer available. <button type="button" className="text-link"
                onClick={() => pickSeller(seller)}>Keep this seller and clear backups</button></Notice>}
              {!!alternatives.length && <details className="flags"><summary>Allow backup sellers{extra.length > 0 && ` (${extra.length} selected)`} <Icon name="down" size={14} /></summary>
                <p>{TOOLS[client].tools
                  ? "This tool’s key only works with the primary seller. To switch, choose another primary seller and download a new profile. Other tools can use backups with their own keys."
                  : "New requests can go to any selected seller. For follow-ups, reuse the X-Starcast-Seller header to keep the conversation with the same seller."}</p>
                {alternatives.map(({ item, quote }) => {
                  const key = offerTerms(item);
                  return <label className="extra-seller" key={key}>
                    <input type="checkbox" checked={others.includes(key)} onChange={e => setOthers(e.target.checked ? [...others, key] : others.filter(v => v !== key))} />
                    {item.sellerAddress} · {exactUsdc(quote.expectedStroops)} USDC</label>;
                })}
              </details>}
              <details className="flags">
                <summary>{!plan ? "Check your token counts" : usage ? `Token estimate · ${usage}` : "Token estimate"}
                  <Icon name="down" size={14} /></summary>
                <CostEstimator fields={fields} change={change} />
                {budget.planned !== undefined && budget.bytes !== undefined && <p className="developer-note">
                  Maximum cost for these settings {exactUsdc(budget.planned)} USDC. With room for the full reply, your request can use up to
                  {" "}{number(budget.bytes)} bytes{extra.length > 0 ? " with any selected seller" : ""}. Tool definitions, instructions and history count toward this limit.
                  The CLI allows one input token per byte plus
                  {" "}{number(maxBillableInputTokens(0))} for formatting. Your remaining budget or provider may lower the limit.
                </p>}
              </details>
            </div>
            <div className="tool-export">
              <div className="tool-fields">
                <label>Max per request <span className="input-shell"><input aria-label="Max per request" value={cap}
                  aria-invalid={budget.field === "cap"} aria-describedby={budget.field === "cap" ? "budget-error" : undefined}
                  inputMode="decimal" onChange={e => setCap(e.target.value)} maxLength={29} /> USDC</span></label>
                <label>Daily budget <span className="input-shell"><input aria-label="Daily budget" value={daily}
                  aria-invalid={budget.field === "daily"} aria-describedby={budget.field === "daily" ? "budget-error" : undefined}
                  inputMode="decimal" onChange={e => setDaily(e.target.value)} maxLength={29} /> USDC</span></label>
              </div>
              {budget.error && <div id="budget-error"><Notice tone="warning">{budget.error}</Notice></div>}
              <div className="profile-estimate" role="status">
                {extra.length ? "Primary seller estimate" : "Estimated per request"}
                <strong>{expected ? expected + " USDC" : "—"}</strong>
              </div>
              <button type="button" className="btn primary" onClick={() => void download()} disabled={!canExport}>
                <Icon name="download" size={16} />{exporting ? "Rechecking terms…" : "Download profile"}</button>
              <p>Testnet profile expires in 24 hours. Budget resets at 00:00 UTC.<br />The file alone can’t spend funds.</p>
              {error && <Notice>{error}</Notice>}
            </div>
          </div>
        </fieldset>
        {profile && <div role="status" className="profile-ready">
          <p><Icon name="check" size={16} /> <span>{TOOLS[client].name} profile {shorten(profile.selection_id)} created.
            Expires {dateTime(profile.expires_at_unix)}.</span></p>
          <button type="button" className="text-link" onClick={() => openGuide(guide)}>Continue to {guide} <Icon name="down" size={14} /></button>
        </div>}
      </div>
      <div className="developer-guide-bar">
        <div className="segmented developer-guides" ref={guidesRef} role="group" aria-label="Developer guides">
          {guides.map(name => <button key={name} type="button" aria-pressed={guide === name}
            onClick={() => openGuide(name)}>{name}</button>)}
        </div>
        <div className="tool-endpoint">
          <div className="tool-address">
            <label>Local port <span className="input-shell">
              <input disabled={exporting} aria-label="Local port" aria-invalid={!origin} aria-describedby={origin ? "port-hint" : "port-error"}
                value={input} inputMode="numeric" autoComplete="off" list="loopback-ports"
                onChange={e => developerPort.change(e.target.value)} />
              <datalist id="loopback-ports"><option value={PORT} /><option value="8377" /></datalist>
            </span></label>
            <span className="sr-only" id="port-hint">Use the port shown in your terminal. Older setups may use 8377.</span>
            {origin && <span className="copy-value"><span className="mono">{origin}<wbr />{ENDPOINTS[protocol]}</span>
              <CopyButton label="Local endpoint" value={origin + ENDPOINTS[protocol]} /></span>}
          </div>
        </div>
        {!origin && <div id="port-error"><Notice tone="warning">Enter a port from 1 to 65535 without a leading zero.{" "}
          <button type="button" className="text-link" onClick={() => developerPort.change(String(PORT))}>Use {PORT}</button>
        </Notice></div>}
      </div>
      {port !== null && <>
        <div hidden={guide !== "Local setup"}>
          <ol className="guide buyer-setup">
            <ToolInstructions client={client} port={port} model={approved?.offering.service_id}
              primarySeller={extra.length ? approved?.sellerPk : undefined}
              selectionId={profile?.selection_id}
              issue={<KeyIssue client={client} port={port} daily={daily} limits={keyLimits} />}
              limit={outputLimit ?? undefined} proof={<TestEvidence showTestBill={showTestBill} selectionId={profile?.selection_id} />} openGuide={openGuide} />
          </ol>
        </div>
        {guide === "Diagnose" && <DeveloperDiagnostics client={client} port={port} model={model} profile={profile} openGuide={openGuide}
          key={JSON.stringify([client, port, model, seller, others, cap, daily, fields, profile?.selection_id])} />}
        {guide === "Tool keys" && <DeveloperKeys client={client} port={port} daily={daily}
          limits={keyLimits} change={setKeyLimits} sellers={approved ? [approved, ...extra] : []} limit={outputLimit} />}
        {guide === "Gateway" && <DeveloperGateway client={client} port={port} />}
      </>}
    </section>
  </div>;
}
