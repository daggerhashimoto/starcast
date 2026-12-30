import { readPricing } from "../lib/metering.js";
import { isAccount } from "../lib/strkey.js";
import { readArray, readBoolean, readInteger, readOneOf, readRecord } from "../lib/validate.js";
import { economics, rateFlags, scaled, type Scenario } from "./sellerEconomics.js";

export const SELL = "node cli/dist/index.js sell";
export const MANAGE = "node packages/starcast-node/dist/cli.js manage";
export const BUILD = 'for p in packages/starcast-protocol packages/starcast-directory packages/starcast-node cli; do (cd "$p" && npm ci && npm run build) || break; done';
export const BACKENDS = ["ollama", "lmstudio", "vllm", "sglang"] as const;
export type Backend = typeof BACKENDS[number];
export const LABELS = { ollama: "Ollama", lmstudio: "LM Studio", vllm: "vLLM", sglang: "SGLang" };
export const DEFAULT_DRAFT = {
  backend: "ollama" as Backend, model: "", context: "4096", output: "512", concurrency: "1",
  channels: "12", reserve: "0.01", tools: false,
};
export type Draft = typeof DEFAULT_DRAFT;

export const publicId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(value) &&
  !/(?:^|\/)(?:sk-|xai-|AIza|hf_)|S[A-Z2-7]{55}|:\/\//i.test(value);

export function localOffer(draft: Draft, scenario: Scenario, reportedContext?: number | null) {
  if (!BACKENDS.includes(draft.backend) || draft.model && (!publicId(draft.model) || draft.model.length > 113)) {
    throw new Error("Enter the exact public model ID, up to 113 characters. Keep keys and file paths out of this page.");
  }
  const limit = (text: string, max: number, name: string) => {
    try { return Number(scaled(text, 0, max, 1)); } catch { throw new Error(`Set ${name} between 1 and ${max.toLocaleString("en-US")}.`); }
  };
  const context = limit(draft.context, 100_000_000, "the context");
  if (reportedContext != null && context > reportedContext) {
    throw new Error(`The server reported ${reportedContext.toLocaleString("en-US")} context tokens. Lower the context limit or reload the model and refresh the model list.`);
  }
  const maxOutput = limit(draft.output, Math.min(context, 10_000_000), "the output limit");
  const concurrency = limit(draft.concurrency, 10_000, "concurrency");
  const channels = limit(draft.channels, 720, "open channels");
  let reserve: bigint;
  try { reserve = scaled(draft.reserve, 7, Number.MAX_SAFE_INTEGER, 1); } catch {
    throw new Error("Enter a minimum reserve above zero with up to seven decimal places.");
  }
  let estimate: ReturnType<typeof economics>;
  try { estimate = economics(scenario); } catch { throw new Error("Check your rates, usage and costs."); }
  if (estimate.pricing.long_context_threshold >= context) throw new Error("The long-request threshold must be below the context limit.");
  if (estimate.input + estimate.out > context || estimate.out > maxOutput) {
    throw new Error("The example exceeds the context or reply limit. Use fewer tokens per request.");
  }
  const model = draft.model ? " --model " + draft.model : "";
  const command = `${SELL} --chain stellar-testnet --source local --backend ${draft.backend}${model}` +
    ` --context-length ${context} --max-output ${maxOutput} --concurrency ${concurrency}` +
    ` --max-channels ${channels} --min-reserve ${reserve} ${rateFlags(estimate.pricing)}` + (draft.tools ? " --tools" : "");
  return { command, context, maxOutput, concurrency, channels, reserve, estimate };
}

/** Parse allowlisted fields only. Neither the original JSON nor credentials go into app state. */
export function discovery(value: unknown) {
  const raw = readRecord(value, "report");
  if (raw.kind !== "seller_discovery" || raw.version !== 1) throw new Error("Choose seller-discovery.json from this machine.");
  return readArray(raw.servers, "servers", 4).flatMap((server) => {
    const entry = readRecord(server, "server");
    const backend = readOneOf(entry.backend, "backend", BACKENDS);
    return readArray(entry.models, "models", 1024).map((model) => {
      const row = readRecord(model, "model");
      if (!publicId(row.service_id)) throw new Error("Use a public model name");
      return {
        backend, id: row.service_id, exact: row.exact === true && row.service_id.length <= 113,
        context: row.reported_context === null ? null : readInteger(row.reported_context, "context", 1, 100_000_000),
      };
    });
  });
}

type Terms = ReturnType<typeof localOffer>;
export function localReport(value: unknown, draft: Draft, terms: Terms) {
  const raw = readRecord(value, "report");
  const offer = readRecord(raw.offer, "offer");
  const policy = readRecord(raw.policy, "policy");
  if (raw.kind !== "seller_plan" || raw.version !== 1 || raw.chain !== "stellar-testnet" ||
      raw.endpoint_mode !== "tunnel" || raw.published !== false || raw.paid_probe !== false ||
      raw.source !== "local" || raw.backend !== draft.backend || offer.processor !== "seller" ||
      !publicId(offer.service_id) || offer.service_id.length > 113 || draft.model && draft.model !== offer.service_id ||
      offer.context_length !== terms.context || offer.max_output_tokens !== terms.maxOutput ||
      (raw.reported_context != null && readInteger(raw.reported_context, "context", 1, 100_000_000) < terms.context) ||
      offer.supports_tools !== draft.tools || policy.max_concurrent_turns !== terms.concurrency ||
      policy.max_open_channels !== terms.channels || policy.min_reserve_stroops !== String(terms.reserve) ||
      JSON.stringify(readPricing(offer.pricing_nusd)) !== JSON.stringify(readPricing(terms.estimate.pricing))) {
    throw new Error("This report doesn’t match your settings. Run the command again.");
  }
  const [entry] = readArray(raw.tests, "tests", 1);
  const result = { model: offer.service_id, address: typeof raw.seller_address === "string" &&
    isAccount(raw.seller_address) ? raw.seller_address : null };
  if (!entry) return { ...result, test: null };
  const test = readLocalTest(entry);
  if (test.service !== offer.service_id || (test.tools !== "not_requested") !== draft.tools) {
    throw new Error("The tests in this report don’t match your draft.");
  }
  return { ...result, test };
}

export function readLocalTest(entry: unknown) {
  const t = readRecord(entry, "trial");
  if (!publicId(t.service_id) || t.source !== "local_test" || typeof t.checked_at !== "string" ||
      !Number.isFinite(Date.parse(t.checked_at)) || typeof t.simulated_stroops !== "string" ||
      !/^\d{1,39}$/.test(t.simulated_stroops)) throw new Error("Invalid test result");
  const tools = readOneOf(t.tools, "tools", ["passed", "failed", "not_requested"] as const);
  const measured = readInteger(t.measured_requests, "requests", 0, 5);
  if ((tools === "not_requested" && measured > 3) ||
      (tools === "passed" && measured !== 5)) throw new Error("The tests in this report don’t match your draft.");
  const checks = [
    ["Encrypted stream", t.encrypted === true && t.streaming === true], ["Measured usage", t.meter === true],
    ["Code question", t.repository === true], ["Follow-up request", t.repeated === true], ["Cancellation", t.cancelled === true],
  ] as const;
  return {
    service: t.service_id, at: Date.parse(t.checked_at), checks, tools,
    passed: readBoolean(t.passed, "passed") && measured >= 3 && checks.every(([, pass]) => pass),
    measured, cost: BigInt(t.simulated_stroops),
    throughput: typeof t.output_tokens_per_second === "number" && t.output_tokens_per_second > 0 &&
      t.output_tokens_per_second <= 1_000_000 ? t.output_tokens_per_second : null,
  };
}

export async function readLocalFile(file: File): Promise<unknown> {
  if (!file.size || file.size > 4_194_304) throw new Error("Choose a report up to 4 MiB.");
  const text = await file.text();
  if (/\bS[A-Z2-7]{55}\b|"(?:(?:api|private)_key|secret|seed|passphrase|authorization)"\s*:/i.test(text)) {
    throw new Error("Unsafe file");
  }
  return JSON.parse(text);
}
