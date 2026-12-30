import { useState } from "react";
import { marketLink, pointsLink, type Filter } from "../lib/navigation.js";
import { TOOLS, TOOL_IDS, type Tool } from "../lib/selection.js";
import { Icon } from "./StarcastIcon.js";
import { CopyButton } from "./ui.js";

export function Introduction({ filters }: { filters: Filter[] }) {
  return (
    <>
      <h1>The inference marketplace <em>on Stellar.</em></h1>
      <p>Chat with a model or earn USDC by running one.</p>
      <div className="home-links">
        <a href={filters.length ? marketLink({ filters }) : "#market?section=all"}><Icon name="model" size={17} />Compare models</a>
        <a href={pointsLink("rules")}><Icon name="gem" size={17} />How points work</a>
      </div>
    </>
  );
}

const modes = [
  { id: "chat", name: "Chat", short: "Chat", icon: "chat" },
  { id: "api", name: "Use the API", short: "API", icon: "terminal" },
  { id: "agents", name: "Agent setup", short: "Agents", icon: "spark" },
  { id: "sell", name: "Sell access", short: "Sell", icon: "benchmarks" },
] as const;
const clients = TOOL_IDS.filter(id => !TOOLS[id].tools);
const agents = TOOL_IDS.filter(id => TOOLS[id].tools);
export type StartMode = typeof modes[number]["id"];

export function StartModes({ mode, choose, filters }: {
  mode: StartMode;
  choose: (value: StartMode) => void;
  filters: Filter[];
}) {
  const [client, setClient] = useState<Tool>("openai");
  return (
    <>
      <div className="start-modes" role="group" aria-label="Get started">
        {modes.map(({ id, name, short, icon }, i) => (
          <button type="button" key={id} aria-label={name} aria-pressed={mode === id} onClick={() => choose(id)}
            onKeyDown={event => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              const next = (i + (event.key === "ArrowLeft" ? -1 : 1) + modes.length) % modes.length;
              const button = event.currentTarget.parentElement?.children[next];
              if (button instanceof HTMLButtonElement) button.focus();
              choose(modes[next]!.id);
            }}>
            <Icon name={icon} size={17} /><span>{name}</span><span className="mode-short">{short}</span>
          </button>
        ))}
      </div>
      {mode === "api" && <StartTools client={client} setClient={setClient} filters={filters} />}
      {mode === "agents" && <StartAgents filters={filters} />}
      {mode === "sell" && <StartSelling />}
    </>
  );
}

/** Only the public client name and model requirements travel to the guide. */
function StartTools({ client, setClient, filters }: { client: Tool; setClient: (client: Tool) => void; filters: Filter[] }) {
  return (
    <section className="start-action" aria-label="Use the API">
      <h2>Connect your app</h2>
      <p>Choose an SDK or try a request with cURL.</p>
      <div className="start-actions">
        <label className="select-shell">
          <select aria-label="Client" value={client} onChange={e => setClient(e.target.value as Tool)}>
            {clients.map(key => <option key={key} value={key}>{TOOLS[key].name}</option>)}
          </select>
          <Icon name="down" size={14} />
        </label>
        <a className="btn primary" href={marketLink({ client, filters }, "developers")}>Open setup <Icon name="send" size={16} /></a>
      </div>
    </section>
  );
}

function StartAgents({ filters }: { filters: Filter[] }) {
  const guide = (client: Tool) => marketLink({ client, filters }, "developers");
  const prompt = [
    "Help me connect my coding agent to Starcast on Stellar Testnet. Ask which agent I use and open its guide.",
    ...agents.map(id => TOOLS[id].name + " — https://app.0ai.run/" + guide(id)),
    "Check which sellers support that agent. Let me choose the model, seller and spending limits.",
    "Use a private folder outside my project for the profile and CLI setup. Keep all keys local.",
    "Show me the access preview. Ask before changing any settings, creating a wallet or key, or sending a paid request.",
  ].join("\n");
  return (
    <section className="start-action start-agents" aria-label="Agent setup">
      <div className="between">
        <h2>Connect your agent</h2>
        <CopyButton label="setup prompt" text="Copy prompt" value={prompt} />
      </div>
      <p>Open a guide or copy the prompt for your agent.</p>
      <div className="start-actions">
        {agents.map(id => (
          <a key={id} className="btn" href={guide(id)}>{TOOLS[id].name}<Icon name="send" size={15} /></a>
        ))}
      </div>
    </section>
  );
}

function StartSelling() {
  return (
    <section className="start-action" aria-label="Sell access">
      <h2>Set your own rates</h2>
      <p>Run a model locally or use a hosted API.</p>
      <div className="start-actions">
        <a className="btn primary" href="#sell">Create an offer <Icon name="send" size={16} /></a>
        <a className="text-link" href="#sell?section=manage">Manage a node <Icon name="launch" size={14} /></a>
      </div>
    </section>
  );
}
