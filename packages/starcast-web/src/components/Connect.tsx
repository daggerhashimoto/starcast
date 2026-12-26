import { useState } from "react";
import { ArrowUpRight, Check, Search, Server, Terminal } from "lucide-react";
import type { DirectoryHook, DirectoryOffering, PointsHook, SellerView } from "../hooks/index.js";
import { AccountSummary, useAccount } from "./Account.js";
import { CodeBlock } from "./CodeBlock.js";
import { dateTime, number, percent, pretty, shorten } from "./format.js";
import { CopyButton, CopyValue, Encryption, Notice, Spinner } from "./ui.js";

const origin = "http://127.0.0.1:8787";
const clone = "git clone https://github.com/kimbotai1337/starcast.git";
const buildCli = `${clone} && cd starcast/cli && npm install && npm run build`;
const buildSeller = `${clone} && cd starcast && for p in packages/starcast-protocol packages/starcast-directory packages/starcast-node cli; do (cd "$p" && npm install && npm run build) || break; done`;
const proxy = "node dist/index.js v2-proxy --directory https://directory.0ai.run --require-e2ee --port 8787";
const tools = ["Claude Code", "Cursor", "Codex", "OpenAI SDK", "Anthropic SDK"] as const;
type Tool = (typeof tools)[number];
type Language = "TypeScript" | "Python";

interface ConnectProps {
  directory: DirectoryHook;
  points: PointsHook;
  selected: DirectoryOffering | null;
}

export function Connect({ directory, points, selected }: ConnectProps) {
  const [tool, setTool] = useState<Tool>("Claude Code");
  const [language, setLanguage] = useState<Language>("TypeScript");
  const protocol = tool === "Anthropic SDK" || tool === "Claude Code" ? "anthropic-messages" : "openai-chat";
  const supports = (item: DirectoryOffering) => item.supportsE2ee && item.offering.protocols.includes(protocol);
  const current = selected && supports(selected) ? selected : directory.offerings.find(supports);
  const model = current?.offering.service_id;

  return (
    <div className="page-scroll">
      <section className="page connect-page" aria-labelledby="connect-title">
        <div className="page-title">
          <div><h1 id="connect-title">Connect & Sell</h1><p>Use Starcast from your tools or run a seller on your own GPU.</p></div>
        </div>
        <div className="connect-columns">
          <section className="buyer-setup">
            <h2><Terminal size={20} />Connect your tools</h2>
            <ol className="guide">
              <li>
                <h3>Clone and initialize the CLI</h3>
                <p>Use Node.js 22.12 or later to build the CLI from the Starcast repository.</p>
                <Command value={buildCli} />
                <p>In the same terminal, set up a local wallet and deposit Testnet USDC.</p>
                <Command value="node dist/index.js init" />
              </li>
              <li>
                <h3>Start the encrypted proxy</h3>
                <p>Leave this terminal running. The proxy only connects to sellers with E2EE.</p>
                <Command value={proxy} />
              </li>
              <li>
                <h3>Configure your client</h3>
                <div className="tool-tabs" role="group" aria-label="Client">
                  {tools.map(name => <button type="button" key={name} aria-pressed={name === tool}
                    onClick={() => setTool(name)}>{name}</button>)}
                </div>
                {tool === "Claude Code" || tool === "Codex" ? (
                  <>
                    <p>Run in a second terminal.</p>
                    <Command value={tool === "Claude Code" ?
                      `ANTHROPIC_BASE_URL=${origin} ANTHROPIC_AUTH_TOKEN=local claude` :
                      `OPENAI_BASE_URL=${origin}/v1 OPENAI_API_KEY=local codex`} />
                  </>
                ) : tool === "Cursor" ? (
                  <>
                    <p>In Cursor’s model settings, override the OpenAI base URL and add the model by name.</p>
                    <dl className="data-list cursor-config">
                      {[
                        ["Base URL", `${origin}/v1`],
                        ["API key", "local"],
                        ["Model", model],
                      ].map(([label, value]) => (
                        <div key={label}><dt>{label}</dt><dd>
                          {value ? <CopyValue value={value} label={label!} full /> : "No encrypted model listed"}
                        </dd></div>
                      ))}
                    </dl>
                  </>
                ) : (
                  <>
                    <div className="segmented" role="group" aria-label="SDK language">
                      {(["TypeScript", "Python"] as const).map(name => (
                        <button type="button" key={name} aria-pressed={name === language}
                          onClick={() => setLanguage(name)}>{name}</button>
                      ))}
                    </div>
                    {!model && <p>Replace the example model with a live encrypted listing before running this snippet.</p>}
                    <CodeBlock language={language.toLowerCase()} label={language}
                      value={snippet(tool, language, model ?? "qwen/qwen4-35b-a3b")} />
                  </>
                )}
                <a className="text-link" href="#models">View available models <ArrowUpRight size={14} /></a>
              </li>
            </ol>
          </section>
          <section className="seller-setup">
            <h2><Server size={19} />Sell your GPU</h2>
            <p>Run a model locally. Starcast detects Ollama, LM Studio, vLLM and SGLang, then opens an encrypted
              outbound tunnel to the directory. No inbound ports required.</p>
            <p>With Node.js 22.12 or later, clone the repository and build the protocol, directory, seller node
              and CLI in that order.</p>
            <Command value={buildSeller} />
            <p>Start the seller from the repository root.</p>
            <Command value="node cli/dist/index.js sell" />
            <details className="flags">
              <summary>Optional pricing and backend flags</summary>
              <p>Set <code>--backend</code> to your server. Prices use whole nanodollars per token.
                This example charges $0.08 for 1M input tokens and $0.24 for 1M output tokens.</p>
              <Command value="node cli/dist/index.js sell --backend ollama --price-in 80 --price-out 240" />
            </details>
            <SellerCheck directory={directory} points={points} />
          </section>
        </div>
      </section>
    </div>
  );
}

function Command({ value }: { value: string }) {
  return (
    <div className="command">
      <span className="mono" aria-hidden="true">$</span>
      <code tabIndex={0}>{value}</code>
      <CopyButton value={value} label="command" />
    </div>
  );
}

function snippet(tool: "OpenAI SDK" | "Anthropic SDK", language: Language, model: string) {
  const openai = tool === "OpenAI SDK";
  const client = openai ? "OpenAI" : "Anthropic";
  const url = openai ? `${origin}/v1` : origin;
  const method = openai ? "chat.completions" : "messages";
  if (language === "Python") return `from ${client.toLowerCase()} import ${client}

client = ${client}(
    base_url="${url}",
    api_key="local",
)
reply = client.${method}.create(
    model="${model}",
    max_tokens=256,
    messages=[{"role": "user", "content": "Hello!"}],
)
print(${openai ? "reply.choices[0].message.content" : "reply.content[0].text"})`;
  return `import ${client} from "${openai ? "openai" : "@anthropic-ai/sdk"}";

const client = new ${client}({
  baseURL: "${url}",
  apiKey: "local",
});
const reply = await client.${method}.create({
  model: "${model}",
  max_tokens: 256,
  messages: [{ role: "user", content: "Hello!" }],
});
console.log(${openai ? "reply.choices[0]?.message.content" : "reply.content"});`;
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
  return (
    <section className="seller-check panel">
      <h3>Check My Seller Node</h3>
      <p>Check a seller’s listings, probe results and points.</p>
      <form className="search-form" onSubmit={event => { event.preventDefault(); check(input); }}>
        <label className="input-shell">
          <Search size={15} />
          <input type="search" className="mono" autoCapitalize="off" spellCheck={false} autoComplete="off" value={input}
            aria-label="Stellar address or seller public key" placeholder="G… address or hex key"
            onChange={event => { setInput(event.target.value); setChecked(""); }} />
        </label>
        <button className="btn primary" type="submit" disabled={!input.trim() || account.loading}>Check</button>
      </form>
      {candidates.length > 0 && (
        <div className="seller-chips">
          <span>Try a seller</span>
          {candidates.map(id => <button type="button" key={id} onClick={() => check(id)}
            title={id} className="mono" aria-pressed={id === address}>{shorten(id, 5, 4)}</button>)}
        </div>
      )}
      {directory.error && <Notice tone="warning">{directory.error}</Notice>}
      {checked && (
        <div className="seller-result">
          {seller ? <NodeStatus seller={seller} /> : (
            directory.loading ? <span role="status">Checking directory…</span> :
              <p>{!address && !/^[a-f0-9]{64}$/.test(checked) ? "Enter a Stellar G address or a 64-character public key in hex." : (
                <>
                  {directory.error ? "Couldn’t check this seller’s listings." : "No listings or probes found for this seller."}
                  {!address && " Enter the Stellar G address to check points."}
                </>
              )}</p>
          )}
          {account.loading && <p role="status" className="inline"><Spinner />Looking up seller points…</p>}
          {account.error && <Notice>{account.error}</Notice>}
          {account.account && <AccountSummary account={account.account} sellerOnly />}
        </div>
      )}
    </section>
  );
}

function NodeStatus({ seller }: { seller: SellerView }) {
  const models = new Map(seller.offerings.map(item => [item.id, item]));
  const probes = new Map(seller.telemetry.map(probe => [probe.id, probe]));
  const ids = new Set([...models.keys(), ...probes.keys()]);
  return (
    <>
      <div className="between">
        <CopyValue value={seller.sellerAddress} label="seller address" />
        {models.size > 0 ? <span className="badge secure"><Check size={12} />{models.size} listed</span> :
          <span className="badge warning">Not listed</span>}
      </div>
      {[...ids].map(id => {
        const item = models.get(id);
        const probe = probes.get(id);
        return (
          <div className="node-model" key={id}>
            <div className="between">
              <strong>{item?.offering.service_id ?? probe?.serviceId}</strong>
              {item && <Encryption active={item.supportsE2ee} />}
            </div>
            <p>{probe ? pretty(probe.status) : "No probe data"}{item && !item.isReachable && " · Unreachable in browser"}</p>
            <dl className="data-list">
              <div><dt>Secret Shopper score</dt><dd>{percent(item?.qualityScore ?? probe?.qualityScore)}</dd></div>
              <div><dt>Pass rate</dt><dd>{percent(probe?.passRate)} {probe && `(${probe.probesPassed}/${probe.probesTotal})`}</dd></div>
              <div><dt>Uptime</dt><dd>{percent(probe?.uptimeRatio)}</dd></div>
              <div><dt>TTFT</dt><dd>{number(item?.ttftMs)} ms</dd></div>
              <div><dt>Throughput</dt><dd>{number(item?.tokensPerSec)} tok/s</dd></div>
              <div><dt>Last probe</dt><dd>{dateTime(probe?.lastProbeAtUnix ?? item?.lastProbeAtUnix ?? null)}</dd></div>
            </dl>
            {probe?.fingerprintFailed && <p className="danger">Fingerprint failed</p>}
            {probe && <p>Last failure · {probe.lastFailure || "None reported"}</p>}
          </div>
        );
      })}
    </>
  );
}
