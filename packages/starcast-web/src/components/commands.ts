/** Only static or validated public inputs belong in a command. The CLI handles credentials locally. */
import { parseAmount } from "../lib/amounts.js";
import { loopbackOrigin, PORT, TOOL_IDS, type Tool } from "../lib/selection.js";
import { readHex, readInteger, readOneOf } from "../lib/validate.js";

const PROFILE = "--profile ./starcast-selection.json";
const KEY = "--key-file ./agent.key";
const DESTINATION = "--out ./starcast-client";
export const CLI_VERSION = "0.1.0";
const CLI_PREFIX = `$HOME/starcast-${CLI_VERSION}`;
export const BUILD_CLI = `node cli/scripts/installer.mjs from-source "${CLI_PREFIX}"`;
export const ACTIVATE_CLI = `export PATH="${CLI_PREFIX}/node_modules/.bin:$PATH" && command -v starcast && starcast --version`;
export function initWallet(port = PORT) {
  return `starcast init ${PROFILE} ${portFlag(port)}`;
}
export const RUN = "starcast run --config ./starcast-client";
export const RESTORE = `starcast setup restore ${DESTINATION}`;
export const UNINSTALL = `node cli/scripts/installer.mjs uninstall "${CLI_PREFIX}"`;

const portFlag = (port: number) => `--port ${readInteger(port, "port", 1, 65_535)}`;
const clientFlag = (tool: Tool) => `--client ${readOneOf(tool, "client", TOOL_IDS)}`;
export function exportProofCommand(tool: Tool, selectionId: string) {
  const id = readHex(selectionId, "profile", 16);
  return `umask 077 && starcast activity export --proof --selection-id ${id} ${clientFlag(tool)} > starcast-receipts.json`;
}

export function proxyCommand(port = PORT) {
  return `starcast proxy ${PROFILE} ${portFlag(port)} --require-e2ee --evidence encrypted`;
}
export const START_PROXY = proxyCommand();

export function commandsFor(tool: Tool, port = PORT) {
  const client = clientFlag(tool);
  const listener = portFlag(port);
  const diagnose = `starcast diagnose ${PROFILE} ${client} ${listener}`;
  return {
    diagnose, inspectKey: `${diagnose} ${KEY}`,
    preview: `starcast tools preview ${PROFILE} ${client} ${listener}`,
    issue: `starcast tools issue ${PROFILE} ${client} ${listener} --out ./agent.key`,
    setup: `starcast setup ${client} ${KEY} ${listener} ${DESTINATION}`,
    test: `starcast test ${client} ${KEY} ${listener}`,
    setupReplacement: `starcast setup ${client} --key-file ./replacement.key ${listener} ${DESTINATION}`,
    inspectReplacement: `${diagnose} --key-file ./replacement.key`,
  };
}

export const DEFAULT_KEY_LIMITS = { budget: "", rpm: "60", concurrent: "4", hour: false };
export type KeyLimits = typeof DEFAULT_KEY_LIMITS;

export function limitedKeyCommand(tool: Tool, port: number, profileBudget: string, limits: KeyLimits) {
  const ceiling = parseAmount(profileBudget);
  const budget = limits.budget === "" ? ceiling : parseAmount(limits.budget);
  if (budget > ceiling) throw new Error("The tool budget cannot exceed the profile’s daily limit.");
  const count = (value: string, label: string, max: number) =>
    readInteger(/^[1-9][0-9]?$/.test(value) ? Number(value) : 0, label, 1, max);
  const rpm = count(limits.rpm, "Requests per minute", 60);
  const concurrent = count(limits.concurrent, "Active requests", 4);
  const issue = commandsFor(tool, port).issue;
  if (!limits.budget && limits.rpm === DEFAULT_KEY_LIMITS.rpm && limits.concurrent === DEFAULT_KEY_LIMITS.concurrent &&
    !limits.hour) return issue;
  // Resolve the relative expiry in the operator’s shell at issuance. The CLI rejects any extension past the profile.
  const expiry = limits.hour ? ' --expires-at-unix "$(( $(date +%s) + 3600 ))"' : "";
  return `${issue} --daily-stroops ${budget} --rpm ${rpm} --concurrent ${concurrent}${expiry}`;
}

const GATEWAY = '--state-dir "$HOME/team-gateway"';
export function gatewayCommands(tool: Tool, port: number) {
  const profile = `${GATEWAY} ${PROFILE} ${portFlag(port)}`;
  return {
    init: `starcast gateway init ${GATEWAY}`,
    status: `starcast gateway vault status ${GATEWAY}`,
    create: `starcast gateway workspace create ${GATEWAY} --project build --owner alex --daily-stroops 100000 --out ./owner.invite`,
    accept: `starcast gateway workspace accept ${GATEWAY} --invite-file ./owner.invite --out ./owner.member`,
    start: `starcast gateway start ${profile} --require-e2ee --evidence encrypted`,
    preview: `starcast gateway tools preview ${profile} --project build ${clientFlag(tool)}`,
    issue: `starcast gateway tools issue ${profile} --project build --owner alex ${clientFlag(tool)} --out ./build.key`,
    members: `starcast gateway workspace list ${GATEWAY} --member-file ./owner.member`,
    budget: `starcast gateway workspace budget ${GATEWAY} --member-file ./owner.member --daily-stroops 50000`,
    invite: `starcast gateway workspace invite ${GATEWAY} --member-file ./owner.member --name pat --role developer --out ./pat.invite`,
    remove: `starcast gateway workspace remove ${GATEWAY} --member-file ./owner.member --name pat`,
    tools: `starcast gateway tools list ${GATEWAY} --project build`,
    audit: `starcast gateway activity audit ${GATEWAY} --project build`,
    activity: `starcast gateway activity export ${GATEWAY} --project build`,
  };
}

export type Language = "TypeScript" | "Python";

/** Match the pinned loopback suite in cli/test-clients. These versions say nothing about a user's installation. */
export const SDK_PINS = {
  openai: { TypeScript: "openai@7.82.1", Python: "openai==3.76.1" },
  anthropic: { TypeScript: "@anthropic-ai/sdk@1.25.0", Python: "anthropic==2.25.0" },
} as const;

export function sdkSnippet(tool: "openai" | "anthropic", language: Language, model: string, limit: number, port = PORT) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(model) ||
    !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000_000) throw new Error("Invalid profile");
  const openai = tool === "openai";
  const client = openai ? "OpenAI" : "Anthropic";
  const url = loopbackOrigin(port) + (openai ? "/v1" : "");
  const method = openai ? "chat.completions" : "messages";
  const output = Math.min(256, limit);
  if (language === "Python") return `from pathlib import Path
from ${client.toLowerCase()} import ${client}

client = ${client}(
    base_url="${url}",
    api_key=Path("agent.key").read_text().strip(),
    max_retries=0,
)
reply = client.${method}.create(
    model="${model}",
    max_tokens=${output},
    messages=[{"role": "user", "content": "Hello!"}],
)
print(${openai ? "reply.choices[0].message.content" : "reply.content[0].text"})`;
  return `import { readFileSync } from "node:fs";
import ${client} from "${openai ? "openai" : "@anthropic-ai/sdk"}";

const client = new ${client}({
  baseURL: "${url}",
  apiKey: readFileSync("./agent.key", "utf8").trim(),
  maxRetries: 0,
});
const reply = await client.${method}.create({
  model: "${model}",
  max_tokens: ${output},
  messages: [{ role: "user", content: "Hello!" }],
});
console.log(${openai ? "reply.choices[0]?.message.content" : "reply.content"});`;
}
