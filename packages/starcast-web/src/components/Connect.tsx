import { useState } from "react";
import { ArrowUpRight, Check, ChevronDown, Minus, Search, X } from "lucide-react";
import type { DirectoryHook, DirectoryOffering, PointsHook, SellerView } from "../hooks/index.js";
import { AccountSummary, AccountUnavailable, useAccount } from "./Account.js";
import { CodeBlock } from "./CodeBlock.js";
import { Command } from "./Command.js";
import {
  BUILD_CLI, BUILD_SELLER, claudeCode, codex, curl, INIT_WALLET, type Language, LOCAL_ORIGIN, sdkSnippet, SELL, START_PROXY,
} from "./commands.js";
import { Earnings } from "./Earnings.js";
import { dateTime, gpuName, gpuSpecs, number, percent, pretty, shorten } from "./format.js";
import { usePreference } from "./preference.js";
import { CopyValue, Encryption, Gauge, Kite, Notice, Spinner } from "./ui.js";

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
  directory: DirectoryHook;
  points: PointsHook;
  selected: DirectoryOffering | null;
}

export function Connect({ directory, points, selected }: ConnectProps) {
  const [section, setSection] = usePreference("connect", ["all", "agents", "gpu"]);
  return (
    <div className="page-scroll">
      <section className="page connect-page" aria-labelledby="connect-title">
        <div className="page-title">
          <div><h1 id="connect-title">Connect & sell<Kite /></h1>
            <p>Point your coding agents at encrypted, pay-per-token GPUs, or put your own GPU to work.</p></div>
          <div className="segmented" role="group" aria-label="Show">
            {([["all", "All"], ["agents", "Connect Your Agents"], ["gpu", "Sell Your GPU"]] as const).map(([id, label]) => (
              <button type="button" key={id} aria-pressed={section === id} onClick={() => setSection(id)}>{label}</button>
            ))}
          </div>
        </div>
        {section !== "gpu" && (
          <section className="buyer-setup" aria-labelledby="buyer-title">
            <h2 id="buyer-title">Connect your agents</h2>
            <ol className="guide">
              <li>
                <h3>Build the CLI and fund a wallet</h3>
                <p>You need Node.js 22.12 or later. The second command makes a wallet and deposits Testnet USDC.</p>
                <Command value={BUILD_CLI} />
                <Command value={INIT_WALLET} />
              </li>
              <li>
                <h3>Start the encrypted proxy</h3>
                <p>Leave it running. It only talks to sellers that take end-to-end encrypted requests.</p>
                <Command value={START_PROXY} />
              </li>
              <li><Configurator directory={directory} selected={selected} /></li>
            </ol>
          </section>
        )}
        {section !== "agents" && (
          <section className="seller-setup" aria-labelledby="seller-title">
            <h2 id="seller-title">Sell your GPU</h2>
            <p className="section-intro">Starcast finds Ollama, LM Studio, vLLM or SGLang on your machine and opens an encrypted
              outbound tunnel, so no inbound port has to be open.</p>
            <ol className="guide">
              <li>
                <h3>Build the seller node</h3>
                <p>You need Node.js 22.12 or later. This builds the protocol, directory, node and CLI in that order.</p>
                <Command value={BUILD_SELLER} />
              </li>
              <li>
                <h3>Start selling</h3>
                <p>Run it from the repository root. It asks which model to sell and at what price.</p>
                <Command value={SELL} />
                <details className="flags">
                  <summary>Optional pricing and backend flags</summary>
                  <p>Set <code>--backend</code> to your server. Prices use whole nanodollars per token.
                    This example charges $0.08 for 1M input tokens and $0.24 for 1M output tokens.</p>
                  <Command value={`${SELL} --backend ollama --price-in 80 --price-out 240`} />
                </details>
              </li>
              <li>
                <h3>Set a price</h3>
                <p>Try prices and volumes, then start the node with the command that comes out.</p>
                <Earnings offerings={directory.offerings} />
              </li>
              <li><SellerCheck directory={directory} points={points} /></li>
            </ol>
          </section>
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
      <h3>Configure your client</h3>
      <p>Choose a client and a live model. The snippet is ready to paste.</p>
      <div className="configurator plate">
        <div className="configurator-head">
          <div className="tool-tabs" role="group" aria-label="Client">
            {(Object.keys(tools) as Tool[]).map(name => <button type="button" key={name} aria-pressed={name === tool}
              onClick={() => setTool(name)}>{name}</button>)}
          </div>
          <label className="select-shell">
            <select aria-label="Model" value={model ?? ""} disabled={!names.length} onChange={event => setChoice(event.target.value)}>
              {names.length ? names.map(name => <option key={name} value={name}>{name}</option>) :
                <option value="">{directory.loading ? "Checking listings…" : "No live model for this client"}</option>}
            </select>
            <ChevronDown size={14} />
          </label>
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
            <a className="text-link" href="#models">Compare models <ArrowUpRight size={14} /></a>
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
    ["Directory Listed", checking ? null : !!seller?.offerings.length,
      seller?.offerings.length ? `${seller.offerings.length} signed ${seller.offerings.length === 1 ? "listing" : "listings"}` : "No live listing found"],
    ["E2EE Key Verified", checking ? null : !!seller?.offerings.length && seller.offerings.every(item => item.supportsE2ee),
      seller?.offerings.some(item => item.supportsE2ee) ? "X25519 key in the signed manifest" : "No encryption key in a manifest"],
    ["Secret-Shopper Probe", checking || (seller && probe?.passRate == null) ? null :
      !!seller && seller.telemetry.every(entry => (entry.passRate ?? 1) >= 0.8 && !entry.fingerprintFailed),
      probe ? `${probe.probesPassed}/${probe.probesTotal} probes passed` : "No probe results yet"],
    ["Points Indexed", !account.account ? null : account.account.epochs.length > 0,
      account.account ? account.account.epochs.length ? `${account.account.epochs.length} ${account.account.epochs.length === 1 ? "epoch" : "epochs"} on record` :
        "Nothing settled yet" : account.failed ? "Couldn’t load its points" : address ? "Looking it up" : "Needs the Stellar address"],
  ] : [];
  return (
    <section className="seller-check" aria-labelledby="check-title">
      <h3 id="check-title">Check My Seller Node</h3>
      <p>See what buyers see: listing, encryption, probes and points.</p>
      <div className="plate console">
      <form className="search-form" onSubmit={event => { event.preventDefault(); check(input); }}>
        <label className="input-shell">
          <Search size={15} />
          <input type="search" className="mono" autoCapitalize="off" spellCheck={false} autoComplete="off" value={input}
            aria-label="Stellar address or seller public key" placeholder="G… address or hex key"
            onChange={event => { setInput(event.target.value); setChecked(""); }} />
        </label>
        <button className="btn secondary" type="submit" disabled={!input.trim() || account.loading}>Check</button>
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
                <span className="check-mark">{passed === null ? <Minus size={13} /> : passed ? <Check size={13} strokeWidth={2.6} /> :
                  <X size={13} strokeWidth={2.6} />}</span>
                <strong>{name}<span className="sr-only">{passed === null ? ": not known yet" : passed ? ": passed" : ": failed"}</span></strong>
                <span>{detail}</span>
              </li>
            ))}
          </ul>
          <div className="seller-result">
            <div>{seller && <NodeStatus seller={seller} />}</div>
            <div>
              {account.loading && <p role="status" className="inline"><Spinner />Looking up seller points…</p>}
              {account.failed && <AccountUnavailable points={points} address={address} />}
              {account.account && <AccountSummary account={account.account} sellerOnly />}
              {!address && <p>Enter the Stellar G address to see points.</p>}
            </div>
          </div>
        </>
      )}
      </div>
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
        <div className="node-head">
          <Gauge value={item?.qualityScore ?? probe?.qualityScore} label="Secret Shopper score" size={84} />
          <div>
            <h4>{item?.offering.service_id ?? probe?.serviceId}</h4>
            <p>{item ? `${gpuName(item)} · ${gpuSpecs(item)}` : "Not listed right now"}</p>
            <div className="badges">
              {item && <Encryption active={item.supportsE2ee} />}
              <span className={probe?.status === "listed" ? "badge secure" : "badge"}>{probe ? pretty(probe.status) : "No probe data"}</span>
              {item && !item.isReachable && <span className="badge warning">Unreachable from a browser</span>}
              {probe?.fingerprintFailed && <span className="badge failed">Fingerprint mismatch</span>}
            </div>
          </div>
        </div>
        <dl className="data-list">
          <div><dt>Pass rate</dt><dd>{percent(probe?.passRate)} {probe && `(${probe.probesPassed}/${probe.probesTotal})`}</dd></div>
          <div><dt>Uptime</dt><dd>{percent(probe?.uptimeRatio)}</dd></div>
          <div><dt>Time to first token</dt><dd>{number(item?.ttftMs)} ms</dd></div>
          <div><dt>Throughput</dt><dd>{number(item?.tokensPerSec)} tok/s</dd></div>
          <div><dt>Last probe</dt><dd>{dateTime(probe?.lastProbeAtUnix ?? item?.lastProbeAtUnix ?? null)}</dd></div>
          {probe && <div><dt>Last failure</dt><dd>{probe.lastFailure || "None reported"}</dd></div>}
        </dl>
      </div>
    );
  });
}
