import type { DirectoryOffering } from "../lib/directory.js";
import { providerName, rateCeilings } from "../lib/market.js";
import { ENDPOINTS, TOOLS, type Tool } from "../lib/selection.js";
import { errorText } from "../lib/validate.js";
import { Command } from "./Command.js";
import { commandsFor, type KeyLimits, limitedKeyCommand, RESTORE } from "./commands.js";
import { number, plural, rate } from "./format.js";
import { Icon } from "./StarcastIcon.js";
import { Notice } from "./ui.js";

interface KeyProps {
  client: Tool;
  port: number;
  daily: string;
  limits: KeyLimits;
}

export function KeyIssue({ client, port, daily, limits }: KeyProps) {
  try { return <Command value={limitedKeyCommand(client, port, daily, limits)} label="issue key" />; }
  catch (e) { return <Notice tone="warning">{errorText(e)}</Notice>; }
}

interface KeyGuideProps extends KeyProps {
  change: (limits: KeyLimits) => void;
  sellers: DirectoryOffering[];
  limit: number | null;
}

export function DeveloperKeys({ client, port, daily, sellers, limit, limits, change }: KeyGuideProps) {
  const { budget, rpm, concurrent, hour } = limits;
  const commands = commandsFor(client, port);
  const selected = sellers[0]?.offering;
  const provider = selected && providerName(selected);
  const scope = TOOLS[client].tools ? sellers.slice(0, 1) : sellers;
  const rates = scope.map(item => rateCeilings(item.offering.pricing_nusd));

  return <section className="developer-section" aria-labelledby="keys-title">
    <h2 id="keys-title">Manage tool keys</h2>
    <p>Give each tool its own key and spending limit. A key can pay for requests. It can’t sign for your wallet,
      withdraw funds, create keys or manage sellers.</p>
    <Command value="starcast tools list" label="list tool keys" />
    <p className="developer-note">Keep this list private. Review each key’s ID, expiry, last use, spending and pending charges.</p>
    <details className="flags">
      <summary>Preview access and issue a key <Icon name="down" size={14} /></summary>
      <p>Start the proxy with your latest profile. Check the preview against the settings below.
        Don’t issue a key if the terms differ or no seller qualifies.</p>
      <Command value={commands.preview} label="preview key policy" />
      {selected && limit ? <>
        <dl className="data-list">
          <div><dt>{TOOLS[client].name}</dt><dd>{ENDPOINTS[TOOLS[client].protocol]}</dd></div>
          <div><dt>Only this model</dt><dd>{selected.service_id} · {plural(scope.length, "seller")}
            {scope.length < sellers.length && " · primary only"}</dd></div>
          {provider && <div><dt>Provider</dt><dd>{provider}</dd></div>}
          <div><dt>Max price per 1M tokens</dt><dd>{rate(Math.max(...rates.map(r => r.input)))} in · {" "}
            {rate(Math.max(...rates.map(r => r.output)))} out</dd></div>
          <div><dt>Output limit</dt><dd>{number(limit)} tokens including reasoning</dd></div>
        </dl>
        <h3>Key limits</h3>
        <p>Leave the daily budget blank to use the profile limit. The CLI stops spending when the wallet,
          project or tool reaches its limit.</p>
        <div className="key-limits">
          <label>Daily USDC <span className="input-shell"><input value={budget} placeholder={daily} inputMode="decimal"
            autoComplete="off" onChange={e => change({ ...limits, budget: e.target.value })} /></span></label>
          <label>Requests per minute <span className="input-shell"><input value={rpm} inputMode="numeric"
            autoComplete="off" onChange={e => change({ ...limits, rpm: e.target.value })} /></span></label>
          <label>Simultaneous requests <span className="input-shell"><input value={concurrent} inputMode="numeric"
            autoComplete="off" onChange={e => change({ ...limits, concurrent: e.target.value })} /></span></label>
        </div>
        <label className="extra-seller"><input type="checkbox" checked={hour} onChange={e => change({ ...limits, hour: e.target.checked })} />
          Expire this key after one hour</label>
        <p className="developer-note">{hour ? "The profile must stay valid for at least an hour." : "The key expires with the profile."}
          {" "}These limits also apply in Local setup.</p>
        <h3>Issue and check the key</h3>
        <p>The CLI writes the key once to a new private file. Keep it on this machine.</p>
        <KeyIssue client={client} port={port} daily={daily} limits={limits} />
        <Command value={commands.inspectKey} label="inspect limited key" />
        <Command value={commands.setup} label="configure limited key" />
      </> : <Notice tone="info">Choose a compatible model and seller above to create a key.</Notice>}
    </details>
    <details className="flags">
      <summary>Rotate a key <Icon name="down" size={14} /></summary>
      <p>Stop the client. Enter the tool ID in your terminal. Never paste the key itself.
        The old key stops working immediately. Existing charges and holds stay in place.</p>
      <Command value="printf 'Tool ID to rotate ' && read -r tool_id" label="read rotation ID" />
      <Command value={'starcast tools rotate --id "$tool_id" --out ./replacement.key'} label="rotate key" />
      <p>Use the original profile and client. Check the replacement and update your launcher. In application code, change
        the key file to <code>replacement.key</code> before testing again.</p>
      <Command value={commands.inspectReplacement} label="check replacement" />
      <Command value={commands.setupReplacement} label="configure replacement" />
    </details>
    <details className="flags">
      <summary>Revoke access and disconnect <Icon name="down" size={14} /></summary>
      <p>Stop the client and check its tool ID. Revoking the key stops new and queued requests.
        You may still be charged for requests already sent.</p>
      <Command value="printf 'Tool ID to revoke ' && read -r tool_id" label="read revocation ID" />
      <Command value={'starcast tools revoke --id "$tool_id"'} label="revoke key" />
      <p>Restore the generated launcher file or its backup. Remove manual editor settings separately.
        This leaves the wallet, channel recovery and accounting records intact.</p>
      <Command value={RESTORE} label="restore launcher" />
    </details>
    <details className="flags">
      <summary>Review charges and pending holds <Icon name="down" size={14} /></summary>
      <p>Before sending a request, the CLI sets aside its maximum cost. A verified bill replaces that hold.
        Holds are separate from channel funds and carry over after restarts and daily resets. Other devices can spend independently.</p>
      <Command value="starcast activity" label="review local charges" />
      <Command value="starcast activity audit" label="review key history" />
      <p>If a reply never arrived, check Activity before retrying. This preview keeps holds in place.</p>
      <Command value="starcast activity reconcile" label="preview pending payments" />
    </details>
  </section>;
}
