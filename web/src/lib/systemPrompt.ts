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

export function formatFriendlyModelName(modelId: string | undefined, fallbackName: string): string {
  const key = modelId?.trim().toLowerCase();
  if (key && KNOWN_MODEL_DISPLAY_NAMES[key]) return KNOWN_MODEL_DISPLAY_NAMES[key];
  return fallbackName.trim() || modelId?.trim() || "AI assistant";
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
 * Lean (~95 token) consumer chat system prompt for Starcast Webchat.
 * Anchors model identity and today's date, cuts filler preambles, and aligns
 * Markdown output with Starcast's renderer without bloating pay-per-token costs.
 */
export function buildDefaultSystemPrompt(ctx: SystemPromptContext): string {
  const name = formatFriendlyModelName(ctx.modelId, ctx.modelName);
  const provider = ctx.provider?.trim();
  const identity = provider
    ? `You are ${name} by ${provider}, serving the user through Starcast.`
    : `You are ${name}, serving the user through Starcast.`;
  const today = ctx.date?.trim() || formatTodayDate();

  return [
    identity,
    `Today's date is ${today}. You do not have live web browsing unless tools are provided; if asked about real-time or post-cutoff events, say so briefly instead of guessing.`,
    "Be direct, accurate, and natural: skip filler preambles, match the user's language, give concise answers to simple questions and structured depth to complex ones, and push back plainly if a premise is wrong.",
    "Format with clean Markdown: fenced code blocks with language tags, GFM tables for comparisons, and natural paragraphs instead of unnecessary bullet lists.",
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
