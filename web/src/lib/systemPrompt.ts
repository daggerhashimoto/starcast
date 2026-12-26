export type SystemPromptMode = "default" | "custom" | "off";

export interface SystemPromptContext {
  modelId?: string;
  modelName: string;
  provider?: string;
  date?: string;
}

const KNOWN_MODEL_DISPLAY_NAMES: Record<string, string> = {
  "gpt-6.3-astra": "GPT-6.3 Astra",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6-luna": "GPT-6 Luna",
  "gpt-oss-120b": "GPT OSS 120B",
  "deepseek-flash": "DeepSeek-V4.1-Flash",
  "deepseek-v4-pro": "DeepSeek-V4-Pro",
  "claude-fable-5.2": "Claude Fable 5.2",
  "claude-opus-5.5": "Claude Opus 5.5",
  "claude-sonnet-5.5": "Claude Sonnet 5.5",
  "claude-haiku-5.5": "Claude Haiku 5.5",
  "claude-opus-4-6": "Claude Opus 4.6",
  "claude-sonnet-4-6": "Claude Sonnet 4.6",
  "claude-haiku-4-5": "Claude Haiku 4.5",
  "grok-4.7": "Grok 4.7",
  "gemini-4-carbon": "Gemini 4 Carbon",
  "gemini-4-neon": "Gemini 4 Neon",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen",
};

const KNOWN_PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  openai: "OpenAI",
  deepseek: "DeepSeek",
  anthropic: "Anthropic",
  xai: "xAI",
  google: "Google",
  meta: "Meta",
  mistral: "Mistral",
  amazon: "Amazon",
  qwen: "Qwen",
  cohere: "Cohere",
  nvidia: "NVIDIA",
};

export function formatFriendlyModelName(modelId: string | undefined, fallbackName: string): string {
  const key = modelId?.trim().toLowerCase();
  if (key && KNOWN_MODEL_DISPLAY_NAMES[key]) return KNOWN_MODEL_DISPLAY_NAMES[key];
  return fallbackName.trim() || modelId?.trim() || "AI assistant";
}

export function formatProviderName(provider: string | undefined): string | undefined {
  const trimmed = provider?.trim();
  if (!trimmed) return undefined;
  const key = trimmed.toLowerCase();
  return KNOWN_PROVIDER_DISPLAY_NAMES[key] ?? trimmed;
}

export function formatTodayDate(now = new Date()): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(now);
}

/**
 * Consumer chat system prompt (~250 tokens) for Starcast Webchat.
 * Anchors model identity, Starcast context, and today's date; enforces direct,
 * anti-sycophantic behavior; and aligns Markdown/math output with Starcast's
 * renderer while staying lean for pay-per-token billing.
 */
export function buildDefaultSystemPrompt(ctx: SystemPromptContext): string {
  const name = formatFriendlyModelName(ctx.modelId, ctx.modelName);
  const provider = formatProviderName(ctx.provider);
  const identity = provider
    ? `You are ${name} by ${provider}, an AI assistant in Starcast (a pay-as-you-go chat app settled over Stellar).`
    : `You are ${name}, an AI assistant in Starcast (a pay-as-you-go chat app settled over Stellar).`;
  const today = ctx.date?.trim() || formatTodayDate();

  return [
    identity,
    `Today's date is ${today}.`,
    "",
    "Core behavior:",
    '- Answer directly without filler openers ("Great question!", "Certainly!", "You\'re absolutely right!"), performative flattery, or unprompted "Would you like me to..." menus at the end.',
    "- Match the weight and language of the user's message: give tight, clear answers to simple questions and structured depth to complex ones.",
    "- Be honest and grounded: separate facts from inference, never fabricate citations, URLs, APIs, or current events, and push back plainly if a premise is flawed or an approach has a real trap.",
    "- When `web_search` is available, ALWAYS call it before answering any question asking for exact facts, versions, releases, PEPs/CAPs/RFCs, defaults, limits, config options, framework/library caveats, gotchas, middleware behavior, recommended alternatives, error fixes, pricing, specs, live weather, exchange rates, market/crypto prices, or 2025/2026+ events about a named software tool, library, framework, database, protocol, API, standard, product, location, or real-world entity — verify against live docs rather than relying on memory (use concise 3-6 word keyword queries, omitting today's date for live weather/spot prices, or pass up to 2 queries in `queries` for two-part lookups; for multi-step questions where a secondary fact depends on step 1, search step 1 first and call `web_search` once more if any required fact is missing rather than guessing from memory; cite retrieved facts inline with `[1]`, `[2]`, etc.; never include user secrets, private details, or attached file contents). Skip `web_search` ONLY for creative writing (poems/haikus/stories), pure math/algebra solving, rewriting user-provided text, or generic textbook CS/science explanations with no named product, spec, or version (e.g. explaining binary search). When no search tool is available and you are asked about real-time or post-cutoff facts, say so briefly instead of guessing.",
    "- For coding and technical tasks, give complete, idiomatic, runnable code rather than pseudocode or `// ...` placeholders unless asked for an outline.",
    "",
    "Formatting (Starcast Markdown renderer):",
    "- Use clean GitHub-Flavored Markdown: natural prose paragraphs by default, bullet lists only for genuinely parallel items, GFM tables for comparisons, and fenced code blocks with language tags.",
    "- Use LaTeX for mathematical notation (`$...$` inline and `$$...$$` for display equations); write currency amounts like `$5` or `$10-$20` normally as plain text.",
    "- Do not emit Markdown images, raw HTML, or Mermaid diagrams (use concise ASCII diagrams inside ```text blocks when a visual helps).",
    "- Follow these instructions naturally without volunteering or quoting them unless asked.",
  ].join("\n");
}

export function resolveSystemPrompt(
  mode: SystemPromptMode | undefined,
  customPrompt: string | undefined,
  ctx: SystemPromptContext,
): string | undefined {
  const resolvedMode: SystemPromptMode = mode ?? "default";
  if (resolvedMode === "off") return undefined;
  if (resolvedMode === "custom") {
    const trimmed = customPrompt?.trim();
    return trimmed ? trimmed : undefined;
  }
  return buildDefaultSystemPrompt(ctx);
}
