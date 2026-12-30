import { useState } from "react";
import { formatStroops } from "../lib/amounts.js";
import { readDiagnostic } from "../lib/developerDiagnostics.js";
import { type Selection, TOOLS, type Tool } from "../lib/selection.js";
import { errorText } from "../lib/validate.js";
import { Command } from "./Command.js";
import { commandsFor } from "./commands.js";
import { dateTime, number, plural } from "./format.js";
import { Icon } from "./StarcastIcon.js";
import { Notice } from "./ui.js";

type Report = Awaited<ReturnType<typeof readDiagnostic>>;

function Snapshot({ report }: { report: Report }) {
  const { running, guarded, masking, issues, fits, approved, hasAvailable, coverage } = report;
  return <div role="status" className="diagnosis-result">
    <h3>Testnet check</h3>
    <p>{report.matchedDownload
      ? "The profile ID, spending limits and sellers match your latest download."
      : "No profile selected here. Check the profile and limits in your terminal."}
      {" "}Use a signed receipt to verify charges.</p>
    {issues.length ? <><h3>What to check</h3><ul>{issues.map((message, i) => <li key={i}>{message}</li>)}</ul></>
      : <p>No issues reported. Run the check again if your setup or offers change.</p>}
    <dl className="data-list">
      <div><dt>Versions</dt><dd>CLI {report.cli} · Node {report.node}</dd></div>
      <div><dt>Proxy</dt><dd>{!running ? "Stopped" : !guarded ? "Review proxy settings" :
        `Limited key · encryption required · ${masking === "mask" ? "masks" : "blocks"} known secrets`}</dd></div>
      <div><dt>Wallet</dt><dd>{hasAvailable === null ? "Balance unknown" : hasAvailable ? "Deposit available" : "No available deposit"}
        {" · "}{approved === null ? "approval unknown" : approved ? "payment contract approved" : "approval missing"}</dd></div>
      <div><dt>Directory</dt><dd>{coverage ? <>{plural(report.inspected, "offer")} checked · {number(report.eligible)} eligible · {" "}
        {coverage === "legacy" ? "partial listing" : "complete listing"}<br />{dateTime(report.fetched)}</> : "Unavailable"}</dd></div>
      <div><dt>Profile limits</dt><dd>{number(report.output)} output tokens · {formatStroops(report.cap)} USDC per request · {" "}
        {formatStroops(report.daily)} USDC daily</dd></div>
      <div><dt>Key budget</dt><dd>{fits === null ? "No key checked" :
        fits ? "The estimated request fits these limits" : "No seller fits these limits"}</dd></div>
    </dl>
  </div>;
}

export function DeveloperDiagnostics({ client, port, model, profile, openGuide }: {
  client: Tool; port: number; model: string; profile?: Selection; openGuide: (guide: "Local setup" | "Tool keys") => void;
}) {
  const [key, checkKey] = useState(false);
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const commands = commandsFor(client, port);
  async function inspect(file: File) {
    setReport(undefined);
    setError("");
    setReading(true);
    try { setReport(await readDiagnostic(file, client, port, model, profile)); }
    catch (e) { setError(errorText(e)); }
    finally { setReading(false); }
  }

  return <section className="developer-section" aria-labelledby="diagnose-title">
    <h2 id="diagnose-title">Check {TOOLS[client].name} without spending</h2>
    <p>Run this in your private folder to check the proxy, directory and Testnet wallet. The CLI sends no prompt.
      This page never connects to your proxy.</p>
    <label className="extra-seller"><input type="checkbox" checked={key} disabled={reading} onChange={e => {
      checkKey(e.target.checked); setError(""); setReport(undefined);
    }} />Also check agent.key on this computer</label>
    <Command value={`umask 077 && ${key ? commands.inspectKey : commands.diagnose} > starcast-diagnose.json`} label="diagnostic export" />
    <div className="proof-import diagnosis-import">
      <label className="btn import-file"><Icon name="attach" size={16} />Read diagnostic file
        <input type="file" accept=".json,application/json" aria-describedby="diagnostic-hint" disabled={reading} onChange={e => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void inspect(file);
        }} />
      </label>
      <p id="diagnostic-hint">Choose <code>starcast-diagnose.json</code> only. It may include balances and tool details.
        The report stays on this page and won’t appear in Activity.</p>
      {reading && <span role="status">Reading the file…</span>}
      {error && <Notice>{error}</Notice>}
      {report && <><Snapshot report={report} />
        <button type="button" className="text-link" onClick={() => setReport(undefined)}>Clear report</button></>}
    </div>
    <div className="developer-links">
      <button type="button" className="text-link" onClick={() => openGuide("Local setup")}>Back to local setup</button>
      <button type="button" className="text-link" onClick={() => openGuide("Tool keys")}>Review key limits</button>
    </div>
  </section>;
}
