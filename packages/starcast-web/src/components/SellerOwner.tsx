import { useState } from "react";
import { STARCAST_CONFIG } from "../lib/config.js";
import { exactUsdc } from "../lib/market.js";
import { isAccount } from "../lib/strkey.js";
import { readArray, readBoolean, readHex, readInteger, readOneOf, readRecord } from "../lib/validate.js";
import { plural } from "./format.js";
import { Command } from "./Command.js";
import { SellerFile } from "./SellerFile.js";
import { Icon } from "./StarcastIcon.js";
import { MANAGE, publicId, readLocalTest } from "./sellerDraft.js";
import { sellerAttribution } from "./sellerAttribution.js";
import { fixed, validField } from "./sellerEconomics.js";
import { CopyValue } from "./ui.js";

const units = (value: unknown) => {
  if (typeof value !== "string" || !/^\d{1,40}$/.test(value)) throw new Error();
  return BigInt(value);
};
const test = (value: unknown) => value == null ? "Unverified" : fixed(units(value), 10_000_000n, 7);
const count = (value: unknown) => readInteger(value, "count");
const modes = ["accepting", "paused", "draining", "retiring", "retired"] as const;
const operation = (value: unknown) => readOneOf(value, "mode", modes);
const id = (value: unknown) => { if (!publicId(value)) throw new Error(); return value; };

function readOwner(value: unknown) {
  const raw = readRecord(value, "snapshot");
  if (raw.version !== 1 || raw.network !== STARCAST_CONFIG.chain || typeof raw.seller !== "string" || !isAccount(raw.seller)) throw new Error();
  const seller = raw.seller;
  const scoped = raw.contract === STARCAST_CONFIG.channelsContract;
  if (raw.contract !== undefined && !scoped) throw new Error();
  if (raw.desired) {
    const desired = readRecord(raw.desired, "desired");
    const snap = raw.last_snapshot ? readRecord(raw.last_snapshot, "owner") : null;
    if (snap && snap.seller !== seller) throw new Error();
    const captured = snap ? count(snap.captured_at) : 0;
    const age = Date.now() - captured;
    return {
      type: "status" as const, seller, scoped, revision: count(desired.revision), mode: operation(desired.mode),
      paused: readArray(desired.paused, "paused", 2048).map(id),
      conflicts: readArray(raw.price_conflicts ?? [], "price conflicts", 2048).map(id),
      last: snap ? {
        revision: count(snap.applied_revision), mode: operation(snap.mode), active: readBoolean(snap.running, "running"),
        accepting: readBoolean(snap.accepting, "accepting"), captured,
        tunnel: snap.tunnel === null ? null : readBoolean(snap.tunnel, "tunnel"),
        stale: raw.fresh !== true || age >= 15_000 || age < 0,
        withheld: readArray(snap.withheld_for_price ?? [], "withheld", 2048).map(id),
        streams: count(snap.active_streams), channels: count(snap.open_channels), pending: count(snap.pending_openings),
        capacity: count(snap.concurrency), max: count(snap.max_channels),
        services: readArray(snap.offers, "offers", 2048).map(row => id(readRecord(row, "service").service_id)),
        tests: readArray(snap.local_tests ?? [], "local_tests", 2048).map(readLocalTest),
      } : null,
    };
  }
  if (raw.coverage !== "local_channels" || !scoped ||
      typeof raw.as_of !== "string" || !Number.isFinite(Date.parse(raw.as_of))) throw new Error();
  const expenses = readArray(raw.expenses, "expenses", 64).map(row => {
    const report = readRecord(row, "budget");
    const attempts = readArray(report.attempts, "attempts", 100_000).map(item => {
      const attempt = readRecord(item, "attempt");
      const final = attempt.resolution ?? attempt.charge;
      return { held: units(attempt.held_micro), amount: final ? readRecord(final, "charge").actual_micro : null,
        source: attempt.source, outcome: attempt.charge ? readRecord(attempt.charge, "charge").outcome : null };
    });
    return { name: id(report.provider), ...costs(attempts, 1_000n) };
  });
  if (raw.shim) {
    const attempts = readArray(readRecord(raw.shim, "shim").attempts, "attempts", 100_000).map(item => {
      const row = readRecord(item, "attempt");
      return { held: units(row.held_nusd), amount: row.actual_nusd, source: row.source, outcome: row.outcome };
    });
    expenses.push({ name: "phala", ...costs(attempts, 1n) });
  }
  const channels = readArray(raw.channels, "channels", 20_000).map(item => {
    const c = readRecord(item, "channel");
    const details = readArray(c.receipts, "receipts", 100_000).map(row => readRecord(row, "receipt"));
    const allocation = sellerAttribution(c, details);
    const receipts = details.map(r => {
      return { model: id(r.service_id), amount: fixed(units(r.turn_nusd), 1_000_000_000n, 9),
        probe: r.source === "directory_probe", covered: r.covered === true };
    });
    return {
      id: readHex(c.channel_id, "channel", 32),
      state: readOneOf(c.status, "status", ["open", "settlement_pending", "settled", "cancelled", "refunded"] as const),
      expiry: count(c.expiry_ledger), close: c.close_requested_ledger == null ? null : count(c.close_requested_ledger),
      issued: test(c.issued_stroops), voucher: test(c.voucher_stroops), gross: test(c.gross_settled_stroops),
      released: test(c.released_stroops), unpaid: test(c.uncollected_stroops), outstanding: test(c.unvouchered_stroops),
      fee: test(c.protocol_fee_stroops), payout: test(c.seller_payout_stroops),
      deferred: c.treasury_deferred === true, attempts: count(c.settlement_attempts), receipts,
      allocation, failed: !!c.last_settlement_failure,
      confirming: c.pending_settlement_stroops == null ? null : units(c.pending_settlement_stroops),
      unbilled: readArray(c.unbilled, "unbilled", 100_000).length,
    };
  });
  return {
    type: "earnings" as const, seller, scoped, at: Date.parse(raw.as_of), issued: test(raw.issued_stroops),
    open: test(raw.open_receivable_stroops), gross: test(raw.gross_settled_stroops), payout: test(raw.verified_payout_stroops),
    fee: test(raw.verified_fee_stroops), lost: test(raw.uncollected_stroops), unmatched: count(raw.unmatched_settlements),
    pending: count(raw.pending_opens), channels, expenses,
    confirming: test(raw.pending_settlement_stroops),
  };
}

function costs(attempts: { held: bigint; amount: unknown; source: unknown; outcome: unknown }[], factor: bigint) {
  let committed = 0n, held = 0n, probes = 0n, cancellations = 0, errors = 0;
  for (const row of attempts) {
    if (row.amount == null) held += row.held;
    else committed += units(row.amount);
    if (row.source === "directory_probe" || row.source === "local_test") probes += row.amount == null ? row.held : units(row.amount);
    if (row.outcome === "cancelled") cancellations++;
    if (row.outcome === "late_error") errors++;
  }
  return { committed: fixed(committed * factor, 1_000_000_000n, 9), held: fixed(held * factor, 1_000_000_000n, 9),
    probes: fixed(probes * factor, 1_000_000_000n, 9), cancellations, errors };
}

type Report = ReturnType<typeof readOwner>;
function OwnerReport({ report }: { report: Report }) {
  return <div className="sell-stack">
    <h3>{report.type === "status" ? "Node status" : "Earnings"}</h3>
    <dl className="sell-total">
      <div><dt>Seller</dt><dd><CopyValue value={report.seller} label="seller address" /></dd></div>
      {report.scoped && <div><dt>Testnet channels contract</dt><dd>
        <CopyValue value={STARCAST_CONFIG.channelsContract} label="Testnet channels contract" />
      </dd></div>}
    </dl>
    {!report.scoped && <p className="warning">This report is missing the contract address. Export a new status report to make changes.</p>}
    {report.type === "status" ? <>
      <p>Requested settings · revision {report.revision} · {report.mode}. {report.paused.length ? "Paused offers · " + report.paused.join(", ") : ""}</p>
      {report.conflicts.length > 0 && <div>
        <p className="warning">Saved prices differ from the setup for {report.conflicts.join(", ")}. Review these offers before restarting.</p>
        <p>To restore your previous rates, choose Reprice and use the complete rates file. To keep the new rates, update your setup.</p>
      </div>}
      {!report.last ? <p>No status from the running node yet.</p> : <>
        <p>Captured {new Date(report.last.captured).toLocaleString()} · revision {report.last.revision} · {report.last.mode}.
          {" "}This file does not update automatically.</p>
        {report.last.stale && <p className="warning">This report was already out of date when you opened it. Run the status command again.</p>}
        {report.last.withheld.length > 0 && <p className="warning">Paused because prices differed · {report.last.withheld.join(", ")}. You can still collect payment on open channels.</p>}
        {report.last.revision !== report.revision && <p className="warning">The node hasn’t confirmed this change yet.</p>}
        <dl className="sell-total">
          <div><dt>New requests at report time</dt><dd>{report.last.active && report.last.accepting ? "Accepting" : "Stopped"}</dd></div>
          <div><dt>Tunnel</dt><dd>{report.last.tunnel === null ? "Direct" : report.last.tunnel ? "Connected" : "Offline"}</dd></div>
          <div><dt>Streams</dt><dd>{report.last.streams} / {report.last.capacity}</dd></div>
          <div><dt>Channels</dt><dd>{report.last.channels} / {report.last.max}</dd></div>
          <div><dt>Opening</dt><dd>{report.last.pending}</dd></div>
        </dl>
        {report.last.services.map(service => <CopyValue key={service} value={service} label="local service ID" full />)}
        {report.last.tests.length > 0 && <div className="sell-stack">
          <h3>Local test results</h3>
          <p>Local tests simulate payments. Use Check listing to see Starcast’s test results.</p>
          {report.last.tests.map((trial, i) => <details key={i}>
            <summary>{trial.service} · {trial.passed ? "Text passed" : "Text failed"}
              {trial.tools === "failed" ? " · Tool calls disabled" : trial.passed && trial.tools === "passed" ? " · Tools passed" : ""}</summary>
            <p>{new Date(trial.at).toLocaleString()} · {trial.measured} measured requests · {exactUsdc(trial.cost)} simulated USDC</p>
            <dl className="sell-total">{trial.checks.map(([label, ok]) =>
              <div key={label}><dt>{label}</dt><dd>{ok ? "Passed" : "No pass recorded"}</dd></div>)}</dl>
          </details>)}
        </div>}
      </>}
    </> : <>
      <p>Local channels · {new Date(report.at).toLocaleString()} · Testnet USDC</p>
      <p>This page checks the totals on your device using only the Stellar records in the file.</p>
      <dl className="sell-total">
        <div><dt>Receipts issued</dt><dd>{report.issued}</dd></div>
        <div><dt>Approved but uncollected</dt><dd>{report.open}</dd></div>
        <div><dt>Awaiting confirmation</dt><dd>{report.confirming}</dd></div>
        <div><dt>Collected before fees</dt><dd>{report.gross}</dd></div>
        <div><dt>Verified fees</dt><dd>{report.fee}</dd></div>
        <div><dt>Verified payout</dt><dd>{report.payout}</dd></div>
        <div><dt>Unpaid work</dt><dd>{report.lost}</dd></div>
      </dl>
      {!!report.unmatched && <p className="warning">We couldn’t verify {plural(report.unmatched, "payment")}. Totals include only verified fees and payouts.</p>}
      {!!report.pending && <p>Still opening {plural(report.pending, "channel")}. Keep the seller running.</p>}
      {report.expenses.map((cost, i) => <div key={i}>
        <h3>{cost.name} · Real USD</h3>
        <p>${cost.committed} reported · ${cost.held} pending · ${cost.probes} for tests, including holds.
          {" "}{plural(cost.cancellations, "cancellation")} · {plural(cost.errors, "late error")}.</p>
      </div>)}
      {!report.expenses.length && <p>No provider costs in this report. Operating costs are separate.</p>}
      <h3>Channel payments and deadlines</h3>
      {report.channels.map(channel => <details key={channel.id}>
        <summary>{channel.id.slice(0, 10)}… · {channel.state === "settlement_pending" ? "Payment pending" : channel.state === "settled" ? "Paid" : channel.state} · expires at ledger {channel.expiry}</summary>
        <CopyValue value={channel.id} label="channel ID" />
        {channel.close && <p className="warning">Close requested at ledger {channel.close}. Check the payment now.</p>}
        {channel.confirming ? <p className="warning">{exactUsdc(channel.confirming)} USDC awaits confirmation.
          Keep the signed voucher and check the payment on Stellar before retrying.</p> : channel.failed &&
          <p className="warning">Check the last payment on Stellar before retrying.</p>}
        <p>Billed {channel.issued} · Buyer approved {channel.voucher} · Awaiting approval {channel.outstanding}</p>
        <p>Collected {channel.gross} · Released {channel.released} · Unpaid {channel.unpaid} · {plural(channel.attempts, "collection attempt")}</p>
        <p>Fee {channel.fee} · Seller payout {channel.payout}{channel.deferred ? " · Treasury fee pending" : ""}</p>
        <p>{plural(channel.unbilled, "request")} without a bill. Totals count each signed approval once.</p>
        {channel.allocation === null ? <p>Can’t show totals by model. Receipts are missing or don’t match.</p> :
          channel.allocation.length > 0 && <section className="sell-stack" aria-label="Gross by model">
            <h3>Gross by model</h3>
            <p>Each receipt adds the change in the rounded total. Fees and payouts apply to the whole channel.</p>
            {channel.allocation.map(row => <div key={row.model}>
              <strong>{row.model}</strong>
              <dl className="sell-total">
                <div><dt>Receipts</dt><dd>{row.count}</dd></div>
                <div><dt>Billed</dt><dd>{exactUsdc(row.issued)}</dd></div>
                <div><dt>Approved by buyer</dt><dd>{exactUsdc(row.covered)}</dd></div>
                <div><dt>Collected before fees</dt><dd>{exactUsdc(row.gross)}</dd></div>
              </dl>
            </div>)}
          </section>}
        {channel.receipts.map((receipt, i) => <p key={i}>{receipt.model} · {receipt.amount} · {receipt.probe ? "Directory test" : "Source unknown"}
          {" "}· {receipt.covered ? "Buyer approved" : "No buyer approval"}</p>)}
      </details>)}
      {!report.channels.length && <p>No local channels in this report.</p>}
    </>}
  </div>;
}

const actions = {
  pause: "Stop taking new requests. Active replies can finish and buyers can still approve payment.",
  resume: "Check the node and publish current terms again. Resume individually paused models separately.",
  price: "Set prices for new requests. Changing only input and output prices keeps your cache and long-request rates.",
  drain: "Stop taking requests, finish active replies, collect outstanding payments and stay paused.",
  retire: "Finish active work and permanently retire this seller. Keep backups and check final payouts.",
  settle: "Collect the latest amount the buyer approved on an idle channel.",
  recover: "Stop the node first. Recover pending payments without listing the seller again.",
};

export function SellerOwner() {
  const [report, setReport] = useState<Report>();
  const [action, setAction] = useState<keyof typeof actions>("pause");
  const [service, setService] = useState("");
  const [channel, setChannel] = useState("");
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [fullRates, setFullRates] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const clearReport = () => {
    setReport(undefined); setReviewed(false); setAction("pause");
    setService(""); setChannel(""); setInput(""); setOutput(""); setFullRates(false);
  };
  const scope = ["pause", "resume", "price"].includes(action);
  const valid = (!scope || (!service && action !== "price") || publicId(service)) &&
    (action !== "price" || fullRates || [input, output].every(v => /^\d{1,10}$/.test(v) && validField(v, 0, 1_000_000_000))) &&
    (action !== "settle" || /^[a-f0-9]{64}$/.test(channel));
  const revision = report?.type === "status" && action !== "recover" ? " --if-revision " + report.revision : "";
  const target = report?.scoped ? " --seller-address " + report.seller + " --chain " + STARCAST_CONFIG.chain +
    " --channels-contract " + STARCAST_CONFIG.channelsContract + revision : "";
  const rates = fullRates ? " --rates rates.json" : " --price-in " + input + " --price-out " + output;
  const command = MANAGE + " " + action + (scope && service ? " --service " + service : "") +
    (action === "price" ? rates : "") +
    (action === "settle" ? " --channel " + channel : "") + target;
  return <div className="seller-setup sell-owner">
    <section className="sell-section panel" aria-label="Local seller reports">
      <div className="sell-heading">
        <h2>Review your node</h2>
        {report && <button type="button" className="text-link" onClick={clearReport}>Clear report</button>}
      </div>
      <SellerFile label="Open local report" hint="Choose a status or earnings JSON file. It stays on this device."
        begin={clearReport} load={value => setReport(readOwner(value))} />
      <details className="sell-detail" open={!report}>
        <summary>Export a local report</summary>
        <p>Run these commands in the seller’s Starcast checkout with the same <code>STARCAST_STATE_DIR</code> as setup.</p>
        <p>For a custom config, add <code>--config FILE</code> to every command before redirecting output.</p>
        <Command value={MANAGE + " status > seller-status.json"} label="local status" />
        <Command value={MANAGE + " earnings > seller-earnings.json"} label="local earnings" />
        <details>
          <summary>Check fees, test requests and provider costs</summary>
          <p>Add trusted exports from the channels index, directory operator and billing shim. Skip missing exports. Keep prompts and buyer data on the node.</p>
          <Command value={MANAGE + " earnings --ledger channels.json --probes probes.json --shim shim.json > seller-earnings.json"} label="reconcile earnings" />
        </details>
      </details>
      {report && <OwnerReport report={report} />}
    </section>
    <section className="sell-section panel" aria-label="Node settings">
      <h2>Prepare a change</h2>
      <p>Check the address, network and channels contract in the preview. Changes take effect only when you run the command on your node.</p>
      <label><span>Operation</span>
        <span className="select-shell"><select aria-label="Operation" value={action} onChange={event => {
          setAction(event.target.value as keyof typeof actions); setReviewed(false);
        }}>
          {Object.keys(actions).map(name => <option key={name} value={name}>
            {name === "price" ? "Reprice" : name[0]!.toUpperCase() + name.slice(1)}
          </option>)}
        </select><Icon name="down" size={14} /></span>
      </label>
      <p className={action === "retire" ? "warning" : "sell-hint"}>{actions[action]}</p>
      {scope && <label><span>Exact service ID {action !== "price" && "· blank for the entire node"}</span>
        <span className="input-shell"><input value={service} spellCheck={false} autoComplete="off" maxLength={128}
          onChange={event => { setService(event.target.value); setReviewed(false); }} /></span></label>}
      {action === "settle" && <label><span>Channel ID</span><span className="input-shell">
        <input value={channel} maxLength={64} spellCheck={false} autoComplete="off"
          onChange={event => { setChannel(event.target.value); setReviewed(false); }} /></span></label>}
      {action === "price" && <label className="sell-switch">
        <input type="checkbox" checked={fullRates} onChange={event => { setFullRates(event.target.checked); setReviewed(false); }} />
        Use a complete rate file on the seller machine
      </label>}
      {action === "price" && fullRates && <p>Save just the model’s <code>pricing_nusd</code> object in <code>rates.json</code> in the directory where you run the command.
        {" "}Review all prices in the preview, including cache and long-context rates. Keep the file unchanged when applying.</p>}
      {action === "price" && !fullRates && <div className="sell-model">
        {([["Input", input, setInput], ["Output", output, setOutput]] as const).map(([label, value, set]) => (
          <label key={label}><span>{label} · nUSD per token</span>
            <span className="input-shell"><input inputMode="numeric" value={value}
              onChange={event => { set(event.target.value); setReviewed(false); }} /></span>
          </label>))}
      </div>}
      {valid ? <>
        <Command value={command} label="operation preview" />
        {target && revision && <p>The command stops if local settings have changed since this status report. Open a new report to review again.</p>}
        {target ? <>
          <label className="sell-switch">
            <input type="checkbox" checked={reviewed} onChange={event => setReviewed(event.target.checked)} />
            I checked the preview and want to apply these changes.
          </label>
          {reviewed && <Command value={command + " --apply"} label="apply operation locally" />}
        </> : <p>Open a recent report to confirm which Testnet seller this command will update.</p>}
      </> : <p role="status">Enter a valid ID and the required values to preview this change.</p>}
      <details className="sell-detail">
        <summary>Work entirely in the terminal</summary>
        <p>Run <code>manage status</code> and verify the three public values. Add <code>--seller-address</code>, <code>--chain</code> and <code>--channels-contract</code> with those values to the preview. After review, repeat the same command with <code>--apply</code>.</p>
      </details>
      {target && <p>Export a new status report to confirm the change.</p>}
    </section>
  </div>;
}
