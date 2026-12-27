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
import { ROUTE_MODES, RouteError, type RouteMode, type V2Router, promptBytes } from "./v2_router.js";
import { MAX_BODY_BYTES, type Usage, ValidationError, readOneOf } from "./v2_wire.js";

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
      sendError(res, dialect, toClientError(err));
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
        "Content-Type, Authorization, X-Api-Key, Anthropic-Version, Anthropic-Beta, X-Starcast-Mode, X-Max-Price-Input, X-Max-Price-Output",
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
    if (apiKey) {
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
    if (req.method === "GET" && path === "/models") {
      sendJson(res, 200, modelList(await this.#router.offerings()));
      return;
    }
    if (req.method === "GET" && path === "/health") {
      sendJson(res, 200, this.#status());
      return;
    }
    const api = Object.hasOwn(PARSERS, path) ? PARSERS[path] : undefined;
    if (req.method !== "POST" || (!api && path !== COUNT_TOKENS_PATH)) {
      throw new RouteError(404, "not_found", `Unknown route ${req.method} ${path}`);
    }
    const body = await readBody(req);
    if (!api) {
      const { prompt } = parseAnthropicRequest({ ...(body as object), max_tokens: 1 });
      sendJson(res, 200, { input_tokens: Math.ceil(promptBytes(prompt) / BYTES_PER_TOKEN) });
      return;
    }
    const request = api.parse(body);
    for (const what of new Set(request.dropped)) this.#log(`Left out a ${what}: sellers cannot use it.`);
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) controller.abort(new Error("The client went away"));
    });
    const reply = this.#reply(req, res, dialect, request, controller.signal);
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
  ): Promise<void> {
    const { encoder } = request;
    const startedAt = Date.now();
    const masker = this.#secretMode === "mask" ? this.#masker.scope() : null;
    const reply = await this.#router.infer(
      {
        model: request.model,
        prompt: masker ? maskPrompt(request.prompt, masker) : this.#guard(request.prompt),
        ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
        ...routeOptions(req),
      },
      signal,
    );
    const blocks = new ReplyBlocks(masker, (tool, secret) =>
      this.#log(
        `WARNING: the model put a secret (${secret.kind}, ${secret.placeholder}) into a call of the tool "${tool}". Your client gets the real value; check the call before it runs.`,
      ),
    );
    const headers = {
      "X-Starcast-Seller": reply.sellerId,
      "X-Starcast-Model": encodeURI(reply.serviceId),
      "X-Starcast-E2EE": reply.encrypted ? "1" : "0",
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
      await stream.write(encoder.fail(toClientError(err)));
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
  const usdPerMillion = text.trim() === "" ? NaN : Number(text);
  if (!Number.isFinite(usdPerMillion) || usdPerMillion < 0) {
    throw new ValidationError(`${label} must be a price in USD per million tokens, such as 2.5`);
  }
  return usdPerMillion * 1_000;
}

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

/** One entry for each model and alias, in a form that OpenAI and Anthropic clients both read. */
function modelList(candidates: SellerCandidate[]) {
  const models = new Map<string, { offers: SellerCandidate[] }>();
  for (const candidate of candidates) {
    for (const id of new Set([candidate.offering.service_id, ...candidate.offering.aliases])) {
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
          max_output_tokens: most("max_output_tokens"),
          cheapest_pricing_nusd: cheapest.offering.pricing_nusd,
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
