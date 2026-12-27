/** Terminal commands that the page hands out. All of them build Starcast from its repository. */

export const LOCAL_ORIGIN = "http://127.0.0.1:8787";
const CLONE = "git clone https://github.com/kimbotai1337/starcast.git";

export const BUILD_CLI = `${CLONE} && cd starcast/cli && npm install && npm run build`;
export const INIT_WALLET = "node dist/index.js init";
export const START_PROXY =
  "node dist/index.js v2-proxy --directory https://directory.0ai.run --require-e2ee --port 8787";
export const BUILD_SELLER = `${CLONE} && cd starcast && for p in packages/starcast-protocol packages/starcast-directory packages/starcast-node cli; do (cd "$p" && npm install && npm run build) || break; done`;
export const SELL = "node cli/dist/index.js sell";

export type Language = "TypeScript" | "Python";

/** The model goes in when a verified one is known. The proxy asks sellers for exactly that name. */
export const claudeCode = (model?: string) =>
  `ANTHROPIC_BASE_URL=${LOCAL_ORIGIN} ANTHROPIC_AUTH_TOKEN=local claude${model ? ` --model ${model}` : ""}`;
export const codex = (model?: string) =>
  `OPENAI_BASE_URL=${LOCAL_ORIGIN}/v1 OPENAI_API_KEY=local codex${model ? ` --model ${model}` : ""}`;

export const curl = (model: string) => `curl ${LOCAL_ORIGIN}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer local" \\
  -d '{
    "model": "${model}",
    "max_tokens": 256,
    "messages": [{"role": "user", "content": "Hello!"}]
  }'`;

export function sdkSnippet(tool: "OpenAI SDK" | "Anthropic SDK", language: Language, model: string) {
  const openai = tool === "OpenAI SDK";
  const client = openai ? "OpenAI" : "Anthropic";
  const url = openai ? `${LOCAL_ORIGIN}/v1` : LOCAL_ORIGIN;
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
