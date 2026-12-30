/** HTTP to a model server: keys from the environment, no redirects, and no secrets in errors. */

import {
  type JsonRecord,
  SSE_CONTENT_TYPE,
  decodeUtf8,
  readBaseUrl,
  readJsonStream,
} from "@starcast/protocol";
import { PluginError } from "../plugin.js";
import type { ExpenseContext } from "./provider_budget.js";

const USER_AGENT = "starcast-node/0.1";
const STATUS_TIMEOUT_MS = 5_000;
const MAX_ERROR_CHARS = 300;
const SECRET_PATTERN = /(bearer\s+[\w.\-+/=]{8,}|sk-[\w-]{10,}|xai-[\w-]{10,}|AIza[\w-]{16,})/gi;

export interface UpstreamConfig {
  baseUrl: string;
  /** Name of the environment variable that holds the API key. */
  apiKeyEnv?: string;
  /** Allow a local or private address. */
  allowLocal: boolean;
  authHeader?: "bearer" | "x-api-key";
  headers?: Record<string, string>;
  /** Observe a single request's billing metadata before the protocol adapter normalizes it. */
  onResponse?: (status: number, headers: Headers) => void;
  onEvent?: (event: JsonRecord) => void;
  /** Some providers report a billing failure after the terminal API event. */
  terminalEvent?: (event: JsonRecord) => boolean;
  omitErrorDetails?: boolean;
  localExpenses?: boolean;
}

export class Upstream {
  readonly baseUrl: string;
  readonly #headers: Record<string, string>;
  readonly #secret: string | null = null;

  constructor(private readonly config: UpstreamConfig) {
    this.baseUrl = readBaseUrl(config.baseUrl, "base_url", { allowLocal: config.allowLocal });
    if (config.localExpenses && !["127.0.0.1", "[::1]"].includes(new URL(this.baseUrl).hostname)) {
      throw new Error("local_expenses requires a numeric loopback address");
    }
    this.#headers = { "user-agent": USER_AGENT, ...config.headers };
    if (config.apiKeyEnv) {
      const key = process.env[config.apiKeyEnv]?.trim();
      if (!key) throw new Error(`Environment variable ${config.apiKeyEnv} is not set`);
      this.#secret = key;
      if (config.authHeader === "x-api-key") this.#headers["x-api-key"] = key;
      else this.#headers.authorization = `Bearer ${key}`;
    }
  }

  /** Per-request metadata for an expressly configured local budget shim. Never sent to hosted APIs. */
  forAttempt(context?: ExpenseContext): Upstream {
    if (!this.config.localExpenses || !context) return this;
    return new Upstream({ ...this.config, headers: {
      ...this.config.headers,
      ...(context.channelId ? { "x-starcast-channel-id": context.channelId } : {}),
      ...(context.source === "local_test" ? { "x-starcast-local-test": "1" } : {}),
    } });
  }

  /** Reads a status page. `path` may start with `/` to leave the base URL's own path. */
  async get(path: string): Promise<Response> {
    const url = path.startsWith("/") ? new URL(path, this.baseUrl) : `${this.baseUrl}/${path}`;
    return fetch(url, {
      headers: this.#headers,
      redirect: "error",
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
  }

  async getJson(path: string): Promise<JsonRecord> {
    const response = await this.get(path);
    if (!response.ok) throw new Error(`${this.baseUrl} answered ${path} with HTTP ${response.status}`);
    return (await response.json()) as JsonRecord;
  }

  /** Posts a request and yields each event of the streamed reply, whichever of the two formats it has. */
  async *stream(path: string, body: unknown, signal: AbortSignal): AsyncGenerator<JsonRecord> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/${path}`, {
        method: "POST",
        headers: { ...this.#headers, "content-type": "application/json", accept: SSE_CONTENT_TYPE },
        body: JSON.stringify(body),
        redirect: "error",
        signal,
      });
    } catch (err) {
      signal.throwIfAborted();
      throw this.#connectionError(err);
    }
    this.config.onResponse?.(response.status, response.headers);
    if (!response.ok) {
      if (this.config.omitErrorDetails) {
        await response.body?.cancel().catch(() => {});
        throw this.#statusError(response.status, "");
      }
      throw this.#statusError(response.status, await response.text().catch(() => ""));
    }
    if (!response.body) throw new PluginError("The model server sent an empty reply", true);
    const contentType = response.headers.get("content-type") ?? SSE_CONTENT_TYPE;
    try {
      let terminal: JsonRecord | undefined;
      for await (const event of readJsonStream(decodeUtf8(response.body), contentType, "[DONE]")) {
        if (terminal) throw new PluginError("Unexpected data after terminal event", false);
        this.config.onEvent?.(event as JsonRecord);
        if (this.config.terminalEvent?.(event as JsonRecord)) {
          terminal = event as JsonRecord;
          continue;
        }
        yield event as JsonRecord;
      }
      if (terminal) yield terminal;
    } catch (err) {
      signal.throwIfAborted();
      throw err instanceof PluginError ? err : this.#connectionError(err);
    }
  }

  /** An error that the model server reported inside its stream. */
  streamError(error: unknown): PluginError {
    return new PluginError(this.#clean(errorMessage(error)) || "The model server failed", true);
  }

  #connectionError(err: unknown): PluginError {
    console.error(`[starcast-node] ${this.baseUrl}: ${this.#clean(describe(err))}`);
    return new PluginError("The model server could not be reached or broke off", true);
  }

  #statusError(status: number, body: string): PluginError {
    let detail = "";
    try {
      detail = this.#clean(errorMessage((JSON.parse(body) as JsonRecord).error ?? JSON.parse(body)));
    } catch {
      detail = this.#clean(body);
    }
    console.error(`[starcast-node] ${this.baseUrl} answered HTTP ${status}: ${detail}`);
    // Only a complaint about the request itself is the buyer's business.
    if (status === 400 || status === 413 || status === 422) {
      return new PluginError(`The model server refused the request: ${detail || `HTTP ${status}`}`, false);
    }
    if (status === 429) return new PluginError("The model server is busy", true);
    return new PluginError("The model server failed", status >= 500);
  }

  #clean(text: string): string {
    if (this.config.omitErrorDetails) return "";
    const unkeyed = this.#secret ? text.replaceAll(this.#secret, "[redacted]") : text;
    return unkeyed
      .replace(SECRET_PATTERN, "[redacted]")
      .replace(/[\x00-\x1f\x7f]+/g, " ")
      .slice(0, MAX_ERROR_CHARS)
      .trim();
  }
}

function describe(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message;
}

function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  const { message, detail } = (error ?? {}) as JsonRecord;
  if (typeof message === "string") return message;
  return typeof detail === "string" ? detail : "";
}

export function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function countOf(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function objectOf(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null ? (value as JsonRecord) : {};
}

export function listOf(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.map(objectOf) : [];
}
