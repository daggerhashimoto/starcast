import { useState } from "react";
import type { DirectoryHook, DirectoryOffering, PointsHook, SellerView } from "../hooks/index.js";
import { AccountSummary, useAccount } from "./Account.js";
import { CodeBlock } from "./CodeBlock.js";
import { Command } from "./Command.js";
import {
  BUILD_CLI, BUILD_SELLER, claudeCode, codex, curl, INIT_WALLET, type Language, LOCAL_ORIGIN, sdkSnippet, SELL, START_PROXY,
} from "./commands.js";
import { Earnings } from "./Earnings.js";
import { dateTime, gpuName, gpuSpecs, number, percent, pretty, shorten } from "./format.js";
import { Icon } from "./StarcastIcon.js";
import { CopyValue, Encryption, Notice, Spinner } from "./ui.js";

/** Each client and the API that it speaks. */
const tools = {
  "Claude Code": "anthropic-messages",
  Cursor: "openai-chat",
  Codex: "openai-responses",
  "OpenAI SDK": "openai-chat",
  "Anthropic SDK": "anthropic-messages",
  cURL: "openai-chat",
} as const;
type Tool = keyof typeof tools;
const EXAMPLE_MODEL = "qwen/qwen4-35b-a3b";

interface ConnectProps {
  /** The page for sellers, and not the one for buyers. */
  selling: boolean;
  directory: DirectoryHook;
  points: PointsHook;
  selected: DirectoryOffering | null;
}

export function Connect({ selling, directory, points, selected }: ConnectProps) {
  return (
    <div className="page-scroll">
      <section className="page connect-page" aria-labelledby="connect-title">
        <nav className="segmented" aria-label="Connect or sell">
          <a href="#connect" aria-current={selling ? undefined : "page"}>Connect your tools</a>
          <a href="#sell" aria-current={selling ? "page" : undefined}>Sell your GPU</a>
        </nav>
        <div className="page-title">
          {selling ? (
            <div><h1 id="connect-title">Sell your GPU</h1>
              <p>Starcast finds Ollama, LM Studio, vLLM or SGLang on your machine and opens an encrypted outbound tunnel. No inbound port
                has to be open.</p></div>
          ) : (
            <div><h1 id="connect-title">Connect your tools</h1>
              <p>Point your editor, agent or code at encrypted GPUs that you pay by the token.</p></div>
          )}
        </div>
        {selling ? (
          <ol className="guide seller-setup">
            <li>
              <h2>Build the seller node</h2>
              <p>Needs Node.js 22.12 or later. Builds the protocol, directory, node and CLI in that order.</p>
              <Command value={BUILD_SELLER} />
            </li>
            <li>
              <h2>Set a price and start</h2>
              <p>See what your GPU could earn, then run the command that comes out from the repository root.</p>
              <Earnings offerings={directory.offerings} />
              <details className="flags">
                <summary>Other ways to start it<Icon name="down" size={14} /></summary>
                <p>Without prices it asks which model to sell and at what price.</p>
                <Command value={SELL} />
                <p>Set <code>--backend</code> to your server. Prices use whole nanodollars per token.
                  This example charges $0.08 for 1M input tokens and $0.24 for 1M output tokens.</p>
                <Command value={`${SELL} --backend ollama --price-in 80 --price-out 240`} />
              </details>
            </li>
            <li><SellerCheck directory={directory} points={points} /></li>
          </ol>
        ) : (
          <ol className="guide buyer-setup">
            <li>
              <h2>Build the CLI and fund a wallet</h2>
              <p>Needs Node.js 22.12 or later. The second line makes a wallet and deposits Testnet USDC.</p>
              <Command value={BUILD_CLI} />
              <Command value={INIT_WALLET} />
            </li>
            <li>
              <h2>Start the encrypted proxy</h2>
              <p>Leave it running. It only talks to sellers that take end-to-end encrypted requests.</p>
              <Command value={START_PROXY} />
            </li>
            <li><Configurator directory={directory} selected={selected} /></li>
          </ol>
        )}
      </section>
    </div>
  );
}

function Configurator({ directory, selected }: Pick<ConnectProps, "directory" | "selected">) {
  const [tool, setTool] = useState<Tool>("Claude Code");
  const [language, setLanguage] = useState<Language>("TypeScript");
  const [choice, setChoice] = useState<string>();
  // The proxy only uses sellers that encrypt.
  const usable = directory.offerings.filter(item => item.supportsE2ee && item.offering.protocols.includes(tools[tool]));
  const names = [...new Set(usable.map(item => item.offering.service_id))];
  const preferred = [choice, selected?.offering.service_id].find(name => name && names.includes(name));
  const model = preferred ?? names[0];
  const nodes = usable.filter(item => item.offering.service_id === model);
  return (
    <>
      <div className="configurator-title">
        <h2>Set up your client</h2>
        <p>Choose a client and a live model. The snippet is ready to paste.</p>
        <label className="select-shell">
          <select aria-label="Model" value={model ?? ""} disabled={!names.length} onChange={event => setChoice(event.target.value)}>
            {names.length ? names.map(name => <option key={name} value={name}>{name}</option>) :
              <option value="">{directory.loading ? "Checking listings…" : "No live model for this client"}</option>}
          </select>
          <Icon name="down" size={14} />
        </label>
      </div>
      <div className="configurator panel">
        <div className="tool-tabs" role="group" aria-label="Client">
          {(Object.keys(tools) as Tool[]).map(name => <button type="button" key={name} aria-pressed={name === tool}
            onClick={() => setTool(name)}>{name}</button>)}
        </div>
        <div className="configurator-body">
          {tool === "Claude Code" || tool === "Codex" ? (
            <>
              <p>Run it in a second terminal.{!model && " Add --model with the name of a listed model."}</p>
              <Command value={tool === "Claude Code" ? claudeCode(model) : codex(model)} />
            </>
          ) : tool === "Cursor" ? (
            <>
              <p>In Cursor’s model settings, override the OpenAI base URL and add the model by name.</p>
              <dl className="data-list cursor-config">
                {[
                  ["Base URL", `${LOCAL_ORIGIN}/v1`],
                  ["API key", "local"],
                  ["Model name", model],
                ].map(([label, value]) => (
                  <div key={label}><dt>{label}</dt><dd>
                    {value ? <CopyValue value={value} label={label!} full /> : "No encrypted model listed"}
                  </dd></div>
                ))}
              </dl>
            </>
          ) : (
            <>
              <div className="between">
                <p>{model ? tool === "cURL" ? "A quick test of the proxy." : `Works with the official ${tool}.` :
                  "Replace the example model with a live encrypted listing before you run this."}</p>
                {tool !== "cURL" && (
                  <div className="segmented" role="group" aria-label="SDK language">
                    {(["TypeScript", "Python"] as const).map(name => (
                      <button type="button" key={name} aria-pressed={name === language}
                        onClick={() => setLanguage(name)}>{name}</button>
                    ))}
                  </div>
                )}
              </div>
              {tool === "cURL" ? <CodeBlock language="bash" label="Terminal" value={curl(model ?? EXAMPLE_MODEL)} /> :
                <CodeBlock language={language.toLowerCase()} label={language} value={sdkSnippet(tool, language, model ?? EXAMPLE_MODEL)} />}
            </>
          )}
          <p className="configurator-foot">
            {nodes[0] && <span>Served by {gpuName(nodes[0])}{nodes.length > 1 && ` and ${nodes.length - 1} more`}</span>}
            <a className="text-link" href="#models">Compare models</a>
          </p>
        </div>
      </div>
    </>
  );
}

function SellerCheck({ directory, points }: Pick<ConnectProps, "directory" | "points">) {
  const [input, setInput] = useState("");
  const [checked, setChecked] = useState("");
  const candidates = [...new Set(directory.offerings.map(item => item.sellerAddress))].slice(0, 5);
  const seller = checked ? directory.lookupSeller(checked) : null;
  const address = seller?.sellerAddress ?? (/^G[A-Z2-7]{55}$/.test(checked) ? checked : "");
  const account = useAccount(points, address);
  function check(raw: string) {
    const value = raw.trim();
    const normalized = value.length === 56 ? value.toUpperCase() : value.toLowerCase();
    if (checked === normalized) {
      account.retry();
      void directory.refresh();
    }
    setInput(normalized);
    setChecked(normalized);
  }
  const checking = directory.loading && !seller;
  const probe = seller?.telemetry[0];
  const checks: [string, boolean | null, string][] = checked ? [
    ["Listed in the directory", checking ? null : !!seller?.offerings.length,
      seller?.offerings.length ? `${seller.offerings.length} signed ${seller.offerings.length === 1 ? "listing" : "listings"}` : "No live listing found"],
    ["Encryption key verified", checking ? null : !!seller?.offerings.length && seller.offerings.every(item => item.supportsE2ee),
      seller?.offerings.some(item => item.supportsE2ee) ? "X25519 key in the signed manifest" : "No encryption key in a manifest"],
    ["Passes test requests", checking || (seller && probe?.passRate == null) ? null :
      !!seller && seller.telemetry.every(entry => (entry.passRate ?? 1) >= 0.8 && !entry.fingerprintFailed),
      probe ? `${probe.probesPassed} of ${probe.probesTotal} passed` : "No test results yet"],
    ["Earns points", !account.account ? null : account.account.epochs.length > 0,
      account.account ? account.account.epochs.length ? `${account.account.epochs.length} ${account.account.epochs.length === 1 ? "epoch" : "epochs"} on record` :
        "Nothing settled yet" : account.failed ? "Couldn’t load its points" : address ? "Looking it up" : "Needs the Stellar address"],
  ] : [];
  return (
    <section className="seller-check" aria-labelledby="check-title">
      <h2 id="check-title">Check your node</h2>
      <p>See what buyers see: listing, encryption, test results and points.</p>
      <form className="search-form" onSubmit={event => { event.preventDefault(); check(input); }}>
        <label className="input-shell">
          <Icon name="search" size={15} />
          <input type="search" className="mono" autoCapitalize="off" spellCheck={false} autoComplete="off" value={input}
            aria-label="Stellar address or seller public key" placeholder="G… address or hex key"
            onChange={event => { setInput(event.target.value); setChecked(""); }} />
        </label>
        <button className="btn" type="submit" disabled={!input.trim() || account.loading}>Check</button>
      </form>
      {candidates.length > 0 && (
        <div className="seller-chips">
          <span>Live now</span>
          {candidates.map(id => <button type="button" key={id} onClick={() => check(id)}
            title={id} className="pill mono" aria-pressed={id === address}>{shorten(id, 5, 4)}</button>)}
        </div>
      )}
      {directory.error && <Notice tone="warning">{directory.error}</Notice>}
      {checked && !address && !seller && !/^[a-f0-9]{64}$/.test(checked) ? (
        <p>Enter a Stellar G address or a 64-character public key in hex.</p>
      ) : checked && (
        <>
          <ul className="checks" aria-label="Diagnostics">
            {checks.map(([name, passed, detail]) => (
              <li key={name} data-result={passed === null ? "pending" : passed ? "passed" : "failed"}>
                <span className="check-mark">{passed !== null && <Icon name={passed ? "check" : "close"} size={12} />}</span>
                <strong>{name}<span className="sr-only">{passed === null ? ": not known yet" : passed ? ": passed" : ": failed"}</span></strong>
                <span>{detail}</span>
              </li>
            ))}
          </ul>
          <div className="seller-result">
            <div>{seller && <NodeStatus seller={seller} />}</div>
            <div>
              {account.loading && <p role="status" className="inline"><Spinner />Looking up seller points…</p>}
              {account.failed && <Notice>This account’s points couldn’t be loaded.</Notice>}
              {account.account && <AccountSummary account={account.account} sellerOnly />}
              {!address && <p>Enter the Stellar G address to see points.</p>}
            </div>
          </div>
        </>
      )}
    </section>
  );
}

function NodeStatus({ seller }: { seller: SellerView }) {
  const models = new Map(seller.offerings.map(item => [item.id, item]));
  const probes = new Map(seller.telemetry.map(probe => [probe.id, probe]));
  const ids = new Set([...models.keys(), ...probes.keys()]);
  return [...ids].map(id => {
    const item = models.get(id);
    const probe = probes.get(id);
    return (
      <div className="node-model" key={id}>
        <div>
          <h3>{item?.offering.service_id ?? probe?.serviceId}</h3>
          <p>{item ? `${gpuName(item)} · ${gpuSpecs(item)}` : "Not listed right now"}</p>
        </div>
        <div className="badges">
          {item && <Encryption active={item.supportsE2ee} />}
          <span className="badge">{probe ? pretty(probe.status) : "Not tested yet"}</span>
          {item && !item.isReachable && <span className="badge warning">Unreachable from a browser</span>}
          {probe?.fingerprintFailed && <span className="badge failed">Replies don’t match the model</span>}
        </div>
        <dl className="data-list">
          <div><dt>Score</dt><dd>{percent(item?.qualityScore ?? probe?.qualityScore)}</dd></div>
          <div><dt>Tests passed</dt><dd>{percent(probe?.passRate)} {probe && `(${probe.probesPassed}/${probe.probesTotal})`}</dd></div>
          <div><dt>Uptime</dt><dd>{percent(probe?.uptimeRatio)}</dd></div>
          <div><dt>First token after</dt><dd>{number(item?.ttftMs)} ms</dd></div>
          <div><dt>Speed</dt><dd>{number(item?.tokensPerSec)} tok/s</dd></div>
          <div><dt>Last test</dt><dd>{dateTime(probe?.lastProbeAtUnix ?? item?.lastProbeAtUnix ?? null)}</dd></div>
          {probe && <div><dt>Last failure</dt><dd>{probe.lastFailure || "None reported"}</dd></div>}
        </dl>
      </div>
    );
  });
}
