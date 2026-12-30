import { useState, useSyncExternalStore } from "react";
import { services } from "../hooks/services.js";
import { importTests, TOOLS } from "../lib/selection.js";
import { errorText } from "../lib/validate.js";
import { dateTime, number, plural, shorten } from "./format.js";
import { Icon } from "./StarcastIcon.js";
import { Notice } from "./ui.js";

/** Accept only matching signed evidence. Never connect to a wallet or localhost from this page. */
export function TestEvidence({ showTestBill, selectionId: latest }: {
  showTestBill: (id: string) => void; selectionId?: string;
}) {
  const { history, activity } = services();
  const local = useSyncExternalStore(history.subscribe, history.getSnapshot);
  const activityState = useSyncExternalStore(activity.subscribe, activity.getSnapshot);
  const recent = activityState.entries.filter(entry => entry.source === "tool" && entry.stage === "imported" &&
    entry.testedProfile && entry.bill && entry.requestId.startsWith(`sct_${entry.testedProfile}_${entry.client}_`)).slice(0, 10);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [report, setReport] = useState<Awaited<ReturnType<typeof importTests>>>();
  async function check(file: File) {
    setReading(true);
    setError("");
    setReport(undefined);
    try { setReport(await importTests(history, activity, file)); }
    catch (e) { setError(errorText(e)); }
    finally { setReading(false); }
  }

  return <div className="proof-import">
    <label className="btn import-file"><Icon name="attach" size={16} />Import test receipts
      <input type="file" accept=".json,application/json" aria-describedby="receipt-hint" disabled={reading} onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (file) void check(file);
      }} />
    </label>
    <p id="receipt-hint">Choose the JSON receipt file. Never select your key. This device checks the seller’s signed bill.
      Check the reply, app compatibility and final payment separately.</p>
    {(!local.isEnabled || !local.isSaved || !activityState.saved) && <Notice tone="warning">History won’t be saved when you close this tab.</Notice>}
    {reading && <span role="status">Checking the seller’s signature…</span>}
    {error && <Notice>{error}</Notice>}
    {report && <div role="status">
      {report.completed.length ? <><strong>Verified test receipts</strong>
        <ul>{report.completed.slice(0, 10).map(({ client, selectionId, receipt }) =>
          <li key={receipt.request_id}>{TOOLS[client].name} · {receipt.service_id} · profile {shorten(selectionId)}
            {" · "}seller {shorten(receipt.seller_ed25519_pk)} · {selectionId === latest ? "latest download" : "saved profile"}
            {" · "}policy v1 · {dateTime(receipt.issued_at_unix)}</li>)}</ul></>
        : <strong>Incomplete test. Import the tool call and its follow-up reply in one file.</strong>}
      <p>{plural(report.total, "receipt")} checked · {number(report.added)} added. <a className="text-link" href="#activity/requests">View in Activity</a></p>
    </div>}
    {!!recent.length && <details className="tested-profiles">
      <summary>Recent profile tests ({recent.length})</summary>
      <p>These bills matched when you imported them. Check the seller and price before sending another request.</p>
      <ul>{recent.map(item => <li key={item.requestId}>
        <button type="button" className="text-link" onClick={() => showTestBill(item.requestId)}>
          {item.client === "web" || item.client === "desktop" ? item.client : TOOLS[item.client].name}
          {" · "}{item.serviceId} · {shorten(item.testedProfile!)}{item.sellerPk ? " · seller " + shorten(item.sellerPk) : ""}
          {" · "}{dateTime(item.startedAt / 1000)}
        </button>
      </li>)}</ul>
    </details>}
  </div>;
}
