/**
 * The local buyer proxy: OpenAI Chat Completions, OpenAI Responses and Anthropic Messages on one
 * port, served by whichever Starcast seller fits best and paid per token.
 *
 * Secrets are masked before a prompt is hashed, signed and sent, and put back after the seller's
 * signature over the masked reply was checked.
 */

import * as http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { formatUsdc, isStrictLoopbackHost } from "./shared/config.js";
import { SecretMasker, SecretMaskingError, type SecretMode, scanForMaskableSecrets } from "./shared/privacy.js";
import { PayloadTooLargeError, bearerMatches, isLoopbackUrl, readJsonBody } from "./shared/http.js";
import { errorText } from "./v2_channel.js";
import {
  type ClientError,
  type ClientRequest,
  type Prompt,
  ReplyBlocks,
  anthropicError,
  maskPrompt,
  openAiError,
  parseAnthropicRequest,
  parseChatRequest,
  parseResponsesRequest,
} from "./v2_codecs.js";
import type { FinishReason, SellerCandidate } from "./v2_protocol.js";
import type { StrictRequest } from "./v2_journal.js";
import { ENDPOINTS, type ClientName, type Protocol, type Selection, conversationSeller } from "./v2_market.js";
import { MarketError, sameDigest } from "./v2_market_store.js";
import { localProof } from "./v2_runtime.js";
import { ROUTE_MODES, RouteError, type RouteMode, type V2Router, promptBytes } from "./v2_router.js";
import { MAX_BODY_BYTES, MAX_I128, type Usage, ValidationError, readDecimal, readOneOf } from "./v2_wire.js";
import { memberAction } from "./v2_workspace_api.js";

export const DEFAULT_V2_PORT = 8377;
const KEEP_ALIVE_MS = 15_000;
/** How long shutdown lets running replies finish. */
const SHUTDOWN_GRACE_MS = 5_000;
/** Common for text and code. Only used where a client asks for a count before it sends. */
const BYTES_PER_TOKEN = 4;

export interface V2ProxyOptions {
  router: V2Router;
  host?: string;
  /** 0 picks a free one. */
  port?: number;
  /** Clients send it as `Authorization: Bearer` or `x-api-key`. Needed off this machine. */
  apiKey?: string;
  /** Proof of ownership of the local listener. This does not authorize inference. */
  probeKey?: string;
  /** Web origins besides the proxy's own that may call it. */
  allowedOrigins?: string[];
  /** `mask` by default. */
  secretMode?: SecretMode;
  keepAliveMs?: number;
  log?: (line: string) => void;
}

export interface RunningV2Proxy {
  baseUrl: string;
  port: number;
  /** Stops taking requests, lets running replies finish for a moment, and pays what is open. */
  shutdown(): Promise<void>;
}

type Dialect = "openai" | "anthropic";

const PARSERS: Record<string, { dialect: Dialect; parse: (body: unknown) => ClientRequest }> = {
  "/chat/completions": { dialect: "openai", parse: parseChatRequest },
  "/responses": { dialect: "openai", parse: parseResponsesRequest },
  "/messages": { dialect: "anthropic", parse: parseAnthropicRequest },
};
const COUNT_TOKENS_PATH = "/messages/count_tokens";

export async function startV2Proxy(options: V2ProxyOptions): Promise<RunningV2Proxy> {
  const host = options.host ?? "127.0.0.1";
  const { apiKey } = options;
  if (options.router.journal && (apiKey || options.secretMode === "off")) {
    throw new Error("Profile proxies require scoped credentials and secret masking or blocking.");
  }
  if (!apiKey && !isStrictLoopbackHost(host)) {
    throw new Error(
      `Listening on ${host} lets other machines spend your deposit. Set --api-key (or STARCAST_PROXY_API_KEY), or use --host 127.0.0.1.`,
    );
  }
  const proxy = new V2Proxy(options);
  const server = http.createServer((req, res) => void proxy.handle(req, res));
  server.headersTimeout = 30_000;
  server.requestTimeout = 300_000;
  server.keepAliveTimeout = 60_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? DEFAULT_V2_PORT, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = address && typeof address !== "string" ? address.port : DEFAULT_V2_PORT;
  proxy.port = port;

  let stopping: Promise<void> | null = null;
  const stop = async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    const grace = setTimeout(() => proxy.cancelAll(), SHUTDOWN_GRACE_MS);
    const force = setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS + 2_000);
    await closed;
    clearTimeout(grace);
    clearTimeout(force);
    await proxy.settled();
    await Promise.all(options.router.channels.all.map((channel) => channel.payments));
  };
  return {
    baseUrl: `http://${host.includes(":") ? `[${host}]` : host}:${port}`,
    port,
    shutdown: () => (stopping ??= stop()),
  };
}

class V2Proxy {
  port = 0;
  readonly #router: V2Router;
  readonly #secretMode: SecretMode;
  /**
   * One for the proxy's lifetime, so that a conversation masks a secret the same way each time. Each
   * request uses a scope of it, so that its reply gets back only its own secrets.
   */
  readonly #masker = new SecretMasker();
  readonly #log: (line: string) => void;
  readonly #running = new Map<AbortController, Promise<void>>();

  constructor(private readonly options: V2ProxyOptions) {
    this.#router = options.router;
    this.#secretMode = options.secretMode ?? "mask";
    this.#log = options.log ?? (() => {});
  }

  cancelAll(): void {
    for (const controller of this.#running.keys()) controller.abort(new Error("The proxy is stopping"));
  }

  async settled(): Promise<void> {
    await Promise.all(this.#running.values());
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0].replace(/^\/v1(?=\/)/, "");
    const dialect: Dialect =
      path.startsWith("/messages") || req.headers["anthropic-version"] ? "anthropic" : "openai";
    try {
      if (!this.#admit(req, res, dialect)) return;
      await this.#dispatch(req, res, path, dialect);
    } catch (err) {
      sendError(res, dialect, this.#router.journal ? scopedError(err) : toClientError(err));
    }
  }

  /**
   * Browsers let any website send requests here, so the Origin check is what stops one from
   * spending the deposit. The Host check stops a site that points its own name at this machine.
   */
  #admit(req: IncomingMessage, res: ServerResponse, dialect: Dialect): boolean {
    const { apiKey } = this.options;
    const { origin } = req.headers;
    const refuse = (status: number, code: string, message: string) => {
      sendError(res, dialect, { status, code, message });
      return false;
    };
    if (origin !== undefined) {
      if (!this.#isOriginAllowed(origin)) {
        return refuse(
          403,
          "origin_not_allowed",
          `Requests from ${origin} are not allowed. Start the proxy with --cors-origin ${origin} to allow them.`,
        );
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-Api-Key, Anthropic-Version, Anthropic-Beta, X-Starcast-Mode, X-Max-Price-Input, X-Max-Price-Output, X-Starcast-Seller, Idempotency-Key",
      );
    }
    if (!apiKey && !isLoopbackUrl(`http://${req.headers.host}`)) {
      return refuse(
        403,
        "host_not_allowed",
        `Host "${req.headers.host}" is not this machine. Use http://127.0.0.1, or set --api-key to serve other names.`,
      );
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return false;
    }
    if (apiKey && !(this.options.probeKey && req.method === "GET" && req.url === "/v1/starcast/ping")) {
      const { authorization, "x-api-key": key } = req.headers;
      const matches =
        bearerMatches(authorization, apiKey) ||
        (typeof key === "string" && bearerMatches(`Bearer ${key}`, apiKey));
      if (!matches) return refuse(401, "invalid_api_key", "Missing or wrong API key.");
    }
    return true;
  }

  #isOriginAllowed(origin: string): boolean {
    if (this.options.allowedOrigins?.includes(origin)) return true;
    if (!isLoopbackUrl(origin)) return false;
    const { protocol, port } = new URL(origin);
    const isOwn = protocol === "http:" && Number(port || 80) === this.port;
    return isOwn || Boolean(this.options.apiKey);
  }

  async #dispatch(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    dialect: Dialect,
  ): Promise<void> {
    const challenge = req.headers["x-starcast-challenge"];
    if (req.method === "GET" && path === "/starcast/ping" && this.options.probeKey &&
        typeof challenge === "string" && /^[0-9a-f]{32}$/.test(challenge)) {
      res.writeHead(204, { "X-Starcast-Proof": localProof(this.options.probeKey, "ping", challenge) }).end();
      return;
    }
    const journal = this.#router.journal;
    if (journal?.db.gateway && path.startsWith("/workspace/")) {
      const result = await memberAction(req, this.#router, path.slice("/workspace/".length), toolSecret(req));
      sendJson(res, 200, result, { "Cache-Control": "no-store" });
      return;
    }
    const principal = journal ? journal.workspace.authenticate(toolSecret(req), journal.profile!) : undefined;
    if (req.method === "GET" && path === "/models") {
      sendJson(res, 200, modelList(await this.#router.offerings(principal?.tool.client), journal?.profile));
      return;
    }
    if (req.method === "GET" && path === "/health") {
      sendJson(res, 200, journal ? { ok: true, encryption: "required", credentials: "scoped" } : this.#status());
      return;
    }
    if (principal && (req.method !== "POST" ||
        ("/v1" + path !== ENDPOINTS[principal.tool.profile.protocol] &&
         !(path === COUNT_TOKENS_PATH && principal.tool.profile.protocol === "anthropic-messages")))) {
      throw new MarketError("endpoint_denied", "This endpoint is outside your tool profile.");
    }
    const api = Object.hasOwn(PARSERS, path) ? PARSERS[path] : undefined;
    if (req.method !== "POST" || (!api && path !== COUNT_TOKENS_PATH)) {
      throw new RouteError(404, "not_found", `Unknown route ${req.method} ${path}`);
    }
    const body = await readBody(req);
    if (!api) {
      if (principal && (body as { model?: unknown })?.model !== principal.tool.profile.service_id) {
        throw new MarketError("model_mismatch", "Use the exact profile model.");
      }
      const { prompt } = parseAnthropicRequest({ ...(body as object), max_tokens: 1 });
      sendJson(res, 200, { input_tokens: Math.ceil(promptBytes(prompt) / BYTES_PER_TOKEN) });
      return;
    }
    const request = api.parse(body);
    let strict: StrictRequest | undefined;
    if (journal && principal) {
      const { tool } = principal;
      checkSupported(body, request, tool.profile.protocol, tool.client);
      const idempotency = req.headers["idempotency-key"];
      // A coding client may drop custom headers. Its credential still selects
      // the primary seller for every request, including the first turn.
      const primary = conversationSeller(tool.profile, tool.client);
      const pin = req.headers["x-starcast-seller"] ?? primary;
      const test = req.headers["x-starcast-test"];
      if ((primary && pin !== primary) ||
          (pin !== undefined && (typeof pin !== "string" || !tool.profile.sellers.some((s) => s.seller_id === pin))) ||
          (idempotency !== undefined && typeof idempotency !== "string")) {
        throw new MarketError("invalid_scope", "Check your seller and idempotency headers.");
      }
      const fixed = test !== undefined;
      strict = journal.identity(principal, { path, body, pin, ...routeOptions(req) }, idempotency, fixed);
      if (fixed) {
        const fields = typeof test === "string" && /^([0-9]{1,39})\.([0-9]{1,39})\.([0-9a-f]{64})$/.exec(test);
        if (!this.options.probeKey || !fields || !pin || !idempotency ||
            !sameDigest(fields[3], localProof(this.options.probeKey, "test",
              JSON.stringify([tool.id, pin, idempotency, fields[1], fields[2], body])))) {
          throw new MarketError("invalid_test", "Use the local test command to verify setup.");
        }
        strict.lockLimit = {
          increment: readDecimal(fields[1], "increment", MAX_I128),
          total: readDecimal(fields[2], "reserve", MAX_I128),
        };
      }
      strict.pinnedSeller = pin;
    }
    for (const what of new Set(request.dropped)) this.#log(`Left out a ${what}: sellers cannot use it.`);
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) controller.abort(new Error("The client went away"));
    });
    const reply = this.#reply(req, res, dialect, request, controller.signal, strict);
    this.#running.set(controller, reply.catch(() => {}));
    try {
      await reply;
    } finally {
      this.#running.delete(controller);
    }
  }

  async #reply(
    req: IncomingMessage,
    res: ServerResponse,
    dialect: Dialect,
    request: ClientRequest,
    signal: AbortSignal,
    strict?: StrictRequest,
  ): Promise<void> {
    const { encoder } = request;
    const startedAt = Date.now();
    const masker = this.#secretMode === "mask" ? this.#masker.scope() : null;
    const reply = await this.#router.infer(
      {
        model: request.model,
        ...(strict ? { strict } : {}),
        prompt: masker ? maskPrompt(request.prompt, masker) : this.#guard(request.prompt),
        ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
        ...routeOptions(req),
      },
      signal,
    ).catch((err: unknown) => {
      if (strict) {
        const { tool } = strict.principal;
        this.#router.journal!.db.audit(tool.project, tool.id, "denied", undefined, scopedError(err).code);
      }
      throw err;
    });
    const blocks = new ReplyBlocks(masker, (tool, secret) =>
      this.#log(
        strict ? "A masked secret was restored to a tool call. Check it before running the tool." :
          `WARNING: the model put a secret (${secret.kind}, ${secret.placeholder}) into a call of the tool "${tool}". Your client gets the real value; check the call before it runs.`,
      ),
    );
    const headers = {
      "X-Starcast-Seller": reply.sellerId,
      "X-Starcast-Model": encodeURI(reply.serviceId),
      "X-Starcast-E2EE": reply.encrypted ? "1" : "0",
      ...(reply.requestId ? { "X-Starcast-Request": reply.requestId } : {}),
    };
    // Headers go out with the first token, so an earlier failure still has its own status.
    let stream: ClientStream | null = null;
    let usage: Usage = reply.usage;
    let finish: FinishReason = "stop";
    try {
      if (request.stream) {
        stream = new ClientStream(res, headers, encoder.keepAlive, this.options.keepAliveMs ?? KEEP_ALIVE_MS);
        await stream.write(encoder.start(usage));
      }
      for await (const event of reply.events) {
        if (event.type === "usage") {
          const { type: _type, ...counts } = event;
          usage = counts;
        } else if (event.type === "done") {
          finish = event.finish_reason;
        } else {
          const text = blocks.push(event);
          if (stream) await stream.write(text.map((e) => encoder.block(e)).join(""));
        }
      }
      const rest = blocks.finish();
      if (stream) {
        await stream.write(rest.map((e) => encoder.block(e)).join("") + encoder.finish(finish, usage));
        stream.end();
      } else {
        sendJson(res, 200, encoder.json(blocks.finished, finish, usage), headers);
      }
      this.#log(
        `${request.model} -> ${reply.serviceId} at ${reply.sellerId.slice(0, 12)}: ${usage.input_tokens + usage.cache_read_tokens + usage.cache_write_tokens} in, ${usage.output_tokens + usage.reasoning_tokens} out, ${((Date.now() - startedAt) / 1000).toFixed(1)} s, ${reply.encrypted ? "end-to-end encrypted" : "not encrypted"}`,
      );
    } catch (err) {
      if (!stream) throw err;
      await stream.write(encoder.fail(strict ? scopedError(err) : toClientError(err)));
      stream.end();
    } finally {
      stream?.stopKeepAlive();
      await reply.cancel();
    }
  }

  /** A prompt that goes out as it is, unless mode `block` finds a secret in it. */
  #guard(prompt: Prompt): Prompt {
    if (this.#secretMode === "off") return prompt;
    const { findings } = scanForMaskableSecrets(promptText(prompt));
    if (findings.length === 0) return prompt;
    const kinds = [...new Set(findings.map((finding) => finding.kind))].join(", ");
    throw new RouteError(
      400,
      "secret_blocked",
      `The prompt holds what looks like a secret (${kinds}), so nothing was sent. Take it out, or start the proxy with --secrets mask.`,
    );
  }

  #status() {
    return {
      ok: true,
      secrets: { mode: this.#secretMode, masked: this.#masker.masked.length },
      channels: this.#router.channels.all.map((channel) => ({
        channel_id: channel.id,
        seller_id: channel.state.seller_id,
        use: channel.state.use,
        running_turns: channel.runningTurns,
        spent_usdc: formatUsdc(channel.spentStroops),
        reserved_usdc: formatUsdc(channel.reservedStroops),
      })),
    };
  }
}

/** Server-sent events to one client, no faster than it reads them. */
class ClientStream {
  readonly #keepAlive: NodeJS.Timeout;

  constructor(
    private readonly res: ServerResponse,
    headers: Record<string, string>,
    keepAlive: string,
    keepAliveMs: number,
  ) {
    res.writeHead(200, {
      ...headers,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    this.#keepAlive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed && !res.writableNeedDrain) res.write(keepAlive);
    }, keepAliveMs);
  }

  async write(text: string): Promise<void> {
    const { res } = this;
    if (text === "" || res.destroyed || res.writableEnded) return;
    this.#keepAlive.refresh();
    if (res.write(text)) return;
    await new Promise<void>((resolve) => {
      const go = () => {
        res.off("drain", go);
        res.off("close", go);
        resolve();
      };
      res.on("drain", go);
      res.on("close", go);
    });
  }

  end(): void {
    this.stopKeepAlive();
    if (!this.res.writableEnded) this.res.end();
  }

  stopKeepAlive(): void {
    clearInterval(this.#keepAlive);
  }
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

async function readBody(req: IncomingMessage): Promise<unknown> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) throw err;
    throw new ValidationError(errorText(err));
  }
}

function toolSecret(req: IncomingMessage): string {
  const { authorization, "x-api-key": key } = req.headers;
  if (authorization && key) return "";
  return typeof key === "string" ? key : /^Bearer ([^ ]+)$/i.exec(authorization ?? "")?.[1] ?? "";
}

const SUPPORTED: Record<Protocol, string[]> = {
  "openai-chat": ["messages", "n", "stream_options", "reasoning_effort", "max_tokens", "max_completion_tokens",
    "parallel_tool_calls", "response_format", "seed", "stop", "store"],
  "openai-responses": ["input", "instructions", "text", "reasoning", "parallel_tool_calls", "max_output_tokens",
    "store", "previous_response_id", "conversation", "background", "include"],
  "anthropic-messages": ["system", "messages", "max_tokens", "thinking", "output_config", "stop_sequences"],
};

/** Legacy adapters may approximate optional vendor features. A scoped policy cannot silently
 * substitute a reasoning level for a numeric token budget or pretend to provide extra output. */
function unsupportedOptions(body: Record<string, unknown>, parsed: ClientRequest): boolean {
  const extra = (value: unknown, names: string[]) => value != null && (typeof value !== "object" ||
    Array.isArray(value) || Object.keys(value).some((key) => !names.includes(key)));
  const stream = body.stream_options as { include_usage?: unknown } | undefined;
  const thinking = body.thinking as { type?: string } | undefined;
  const reasoning = body.reasoning as { summary?: unknown; effort?: unknown } | undefined;
  const output = body.output_config as { effort?: unknown } | undefined;
  const effort = body.reasoning_effort ?? reasoning?.effort ?? output?.effort;
  return (body.stream !== undefined && typeof body.stream !== "boolean") ||
    extra(stream, ["include_usage"]) || (stream?.include_usage != null && typeof stream.include_usage !== "boolean") ||
    (body.store != null && body.store !== false) || (body.background != null && body.background !== false) ||
    body.previous_response_id != null || body.conversation != null ||
    (body.include != null && (!Array.isArray(body.include) || body.include.some((item) => item !== "reasoning.encrypted_content"))) ||
    extra(body.text, ["format"]) || extra(output, ["format", "effort"]) ||
    extra(reasoning, ["effort", "summary"]) || reasoning?.summary != null ||
    (effort != null && !["low", "medium", "high", "max"].includes(String(effort))) ||
    extra(thinking, ["type"]) || (thinking != null && (!["enabled", "disabled", "adaptive"].includes(thinking.type ?? "") ||
      (thinking.type === "disabled" ? Boolean(parsed.prompt.reasoning_effort) : effort == null)));
}

function checkSupported(value: unknown, parsed: ClientRequest, protocol: Protocol, client: ClientName): void {
  const body = value as Record<string, unknown>;
  const accepted = new Set(["model", "temperature", "top_p", "tools", "tool_choice", "stream", "metadata",
    ...SUPPORTED[protocol]]);
  // Codex includes local session and installation IDs. Only accept opaque labels on
  // this profile. The canonical seller prompt never contains them or a cache key.
  if (client === "codex" && protocol === "openai-responses") {
    const meta = body.client_metadata;
    if (meta && typeof meta === "object" && !Array.isArray(meta) && Object.keys(meta).length <= 32 &&
        Object.values(meta).every(v => typeof v === "string" && v.length <= 8192)) accepted.add("client_metadata");
    if (typeof body.prompt_cache_key === "string" && body.prompt_cache_key.length <= 256) accepted.add("prompt_cache_key");
  }
  if (parsed.dropped.length || Object.keys(body).some((field) => !accepted.has(field)) ||
      unsupportedOptions(body, parsed) ||
      (body.max_tokens != null && body.max_completion_tokens != null) ||
      ((body.tool_choice != null || body.parallel_tool_calls != null) && !parsed.prompt.tools?.length) ||
      (body.tool_choice as { type?: string })?.type === "allowed_tools") {
    throw new MarketError("unsupported_feature", "The strict profile cannot represent every requested feature. Review client settings.", 400);
  }
}

function scopedError(err: unknown): ClientError {
  if (err instanceof MarketError || err instanceof RouteError) {
    return { status: err.status, code: err.code, message: err.message };
  }
  if (err instanceof ValidationError || err instanceof SecretMaskingError || err instanceof PayloadTooLargeError) {
    return { status: err instanceof PayloadTooLargeError ? 413 : 400, code: "invalid_request",
      message: "Check the model, request format, token limits and local secret policy." };
  }
  return { status: 422, code: "delivery_interrupted", message: "Check Activity before retrying. The charge may still arrive." };
}

/** All text of a prompt. Unlike JSON, it shows a secret that spans lines as it was written. */
function promptText(prompt: Prompt): string {
  const texts: string[] = [];
  const collect = (value: unknown, key?: string): void => {
    if (typeof value === "string") {
      if (key !== "data") texts.push(value);
    } else if (Array.isArray(value)) {
      value.forEach((item) => collect(item));
    } else if (value !== null && typeof value === "object") {
      for (const [name, item] of Object.entries(value)) {
        texts.push(name);
        collect(item, name);
      }
    }
  };
  collect(prompt);
  return texts.join("\n");
}

function routeOptions(req: IncomingMessage): {
  mode?: RouteMode;
  maxPriceInputNusd?: number;
  maxPriceOutputNusd?: number;
} {
  const mode = req.headers["x-starcast-mode"];
  const input = req.headers["x-max-price-input"];
  const output = req.headers["x-max-price-output"];
  return {
    ...(mode === undefined ? {} : { mode: readOneOf(mode, "X-Starcast-Mode", ROUTE_MODES) }),
    ...(input === undefined ? {} : { maxPriceInputNusd: parsePrice(String(input), "X-Max-Price-Input") }),
    ...(output === undefined ? {} : { maxPriceOutputNusd: parsePrice(String(output), "X-Max-Price-Output") }),
  };
}

/** USD per million tokens, as prices are usually quoted, to nanodollars per token. */
export function parsePrice(text: string, label: string): number {
  // The thousandths place is one nanodollar per token. Never round a spending ceiling up.
  const raw = text.trim();
  const parts = /^(\d{1,13})?(?:\.(\d{1,3})0*)?$/.exec(raw);
  if (!raw || !parts) {
    throw new ValidationError(`${label} must be whole nanodollars per token expressed in USD per million, such as 2.5`);
  }
  const rate = Number((parts[1] ?? "0") + (parts[2] ?? "").padEnd(3, "0"));
  if (!Number.isSafeInteger(rate)) throw new ValidationError(`${label} is too large.`);
  return rate;
}

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

/** One entry for each model and alias, in a form that OpenAI and Anthropic clients both read. */
function modelList(candidates: SellerCandidate[], profile?: Selection | null) {
  const models = new Map<string, { offers: SellerCandidate[] }>();
  for (const candidate of candidates) {
    for (const id of new Set([candidate.offering.service_id, ...(profile ? [] : candidate.offering.aliases)])) {
      const model = models.get(id) ?? { offers: [] };
      model.offers.push(candidate);
      models.set(id, model);
    }
  }
  const data = [...models]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, { offers }]) => {
      const cheapest = offers.reduce((a, b) =>
        a.offering.pricing_nusd.input + a.offering.pricing_nusd.output <=
        b.offering.pricing_nusd.input + b.offering.pricing_nusd.output
          ? a
          : b,
      );
      const created = Math.min(...offers.map((offer) => offer.manifest.issued_at_unix));
      const most = (field: "context_length" | "max_output_tokens") =>
        Math.max(...offers.map((offer) => offer.offering[field]));
      return {
        id,
        object: "model",
        type: "model",
        display_name: id,
        created,
        created_at: new Date(created * 1_000).toISOString(),
        owned_by: "starcast",
        starcast: {
          sellers: offers.length,
          context_length: most("context_length"),
          max_output_tokens: profile?.max_output_tokens ?? most("max_output_tokens"),
          ...(profile ? {
            protocol: profile.protocol, max_turn_stroops: profile.max_turn_stroops,
            pricing_by_seller: offers.map((offer) => ({ seller_id: offer.seller_id, pricing_nusd: offer.offering.pricing_nusd })),
          } : { cheapest_pricing_nusd: cheapest.offering.pricing_nusd }),
        },
      };
    });
  return {
    object: "list",
    data,
    has_more: false,
    first_id: data.at(0)?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
  };
}

function toClientError(err: unknown): ClientError {
  if (err instanceof RouteError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof PayloadTooLargeError) return { status: 413, code: "payload_too_large", message: err.message };
  if (err instanceof ValidationError) return { status: 400, code: "invalid_request", message: err.message };
  if (err instanceof SecretMaskingError) return { status: 400, code: "secret_not_maskable", message: err.message };
  // What is left comes from a seller that broke off, and is worth another try.
  return { status: 502, code: "seller_failed", message: errorText(err) };
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent || res.destroyed) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    ...headers,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

function sendError(res: ServerResponse, dialect: Dialect, error: ClientError): void {
  // An upload that is still running would keep the connection busy.
  const headers: Record<string, string> = error.status === 413 ? { Connection: "close" } : {};
  if (error.status === 429 || error.status === 503) headers["Retry-After"] = "2";
  sendJson(res, error.status, dialect === "anthropic" ? anthropicError(error) : openAiError(error), headers);
}
