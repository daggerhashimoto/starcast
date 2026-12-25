/**
 * Community plugins: any program that serves three endpoints over HTTP.
 *
 *   GET  /plugin/manifest  -> { plugin_version, offerings: [OfferingSpec] }
 *   GET  /plugin/health    -> { ok, queue_depth, vram_free_mb? }
 *   POST /plugin/infer     CanonicalInferRequest -> delta, usage and done events, as SSE or NDJSON
 *
 * A plugin that cannot finish sends `{ "type": "error", "error": { "message", "retryable" } }`.
 * `createPluginServer` serves any `SellerPlugin` this way, for plugins written in TypeScript.
 */

import { timingSafeEqual } from "node:crypto";
import { type Server, type ServerResponse, createServer } from "node:http";
import {
  BodyTooLargeError,
  type CanonicalInferRequest,
  MAX_BODY_BYTES,
  NDJSON_CONTENT_TYPE,
  type OfferingSpec,
  type PluginEvent,
  ValidationError,
  formatStreamEvent,
  optional,
  parseJsonBody,
  readArray,
  readBoolean,
  readInferRequest,
  readInteger,
  readOffering,
  readPluginEvent,
  readTextBody,
  sendJson,
  sha256,
} from "@starcast/protocol";
import { PluginError, type PluginHealth, type SellerPlugin } from "../plugin.js";
import { type Upstream, objectOf } from "./upstream.js";

export const PLUGIN_VERSION = "1";

export class ExternalPlugin implements SellerPlugin {
  readonly name = "external-http";

  constructor(private readonly upstream: Upstream) {}

  async health(): Promise<PluginHealth> {
    const raw = await this.upstream.getJson("plugin/health");
    const vram = optional(raw.vram_free_mb, (v) => readInteger(v, "vram_free_mb"));
    return {
      ok: readBoolean(raw.ok, "ok"),
      queue_depth: readInteger(raw.queue_depth, "queue_depth"),
      ...(vram === undefined ? {} : { vram_free_mb: vram }),
    };
  }

  async offerings(): Promise<OfferingSpec[]> {
    const raw = await this.upstream.getJson("plugin/manifest");
    return readArray(raw.offerings, "offerings", 64).map((o, i) => readOffering(o, `offerings[${i}]`));
  }

  async *infer(request: CanonicalInferRequest, signal: AbortSignal): AsyncGenerator<PluginEvent> {
    for await (const raw of this.upstream.stream("plugin/infer", request, signal)) {
      if (raw.type === "error") {
        const error = objectOf(raw.error);
        const { message } = this.upstream.streamError(error);
        throw new PluginError(message, error.retryable === true);
      }
      let event: PluginEvent;
      try {
        event = readPluginEvent(raw);
      } catch (err) {
        console.error(`[starcast-node] Bad plugin event: ${err instanceof Error ? err.message : String(err)}`);
        throw new PluginError("The model server sent a malformed reply", true);
      }
      yield event;
      if (event.type === "done") return;
    }
    throw new PluginError("The model server broke off the reply", true);
  }
}

export interface PluginServerOptions {
  /** If set, callers must send it as `Authorization: Bearer <token>`. */
  token?: string;
}

/** An HTTP server with the three endpoints. Call `listen` on it, preferably on a loopback address. */
export function createPluginServer(plugin: SellerPlugin, options: PluginServerOptions = {}): Server {
  const authorized = (header = "") =>
    !options.token || timingSafeEqual(sha256(header), sha256(`Bearer ${options.token}`));

  return createServer((request, response) => {
    const answer = async (): Promise<void> => {
      if (!authorized(request.headers.authorization)) {
        sendJson(response, 401, { error: { message: "Wrong token" } });
      } else if (request.method === "GET" && request.url === "/plugin/health") {
        sendJson(response, 200, await plugin.health());
      } else if (request.method === "GET" && request.url === "/plugin/manifest") {
        const offerings = await plugin.offerings();
        sendJson(response, 200, { plugin_version: PLUGIN_VERSION, offerings });
      } else if (request.method === "POST" && request.url === "/plugin/infer") {
        const body = parseJsonBody(await readTextBody(request, MAX_BODY_BYTES));
        await streamInference(plugin, readInferRequest(body), response);
      } else {
        sendJson(response, 404, { error: { message: "No such endpoint" } });
      }
    };
    answer().catch((err: unknown) => {
      if (response.headersSent) return void response.destroy();
      const isBadRequest = err instanceof ValidationError || err instanceof BodyTooLargeError;
      if (!isBadRequest) console.error(err);
      const message = isBadRequest ? err.message : "The plugin failed";
      sendJson(response, isBadRequest ? 400 : 500, { error: { message } });
    });
  });
}

async function streamInference(
  plugin: SellerPlugin,
  request: CanonicalInferRequest,
  response: ServerResponse,
): Promise<void> {
  const abort = new AbortController();
  response.once("close", () => abort.abort());
  response.writeHead(200, { "content-type": NDJSON_CONTENT_TYPE });
  response.flushHeaders();
  try {
    for await (const event of plugin.infer(request, abort.signal)) {
      response.write(formatStreamEvent(event, NDJSON_CONTENT_TYPE));
    }
  } catch (err) {
    if (abort.signal.aborted) return;
    if (!(err instanceof PluginError)) console.error(err);
    const error =
      err instanceof PluginError
        ? { message: err.message, retryable: err.retryable }
        : { message: "The plugin failed", retryable: true };
    response.write(formatStreamEvent({ type: "error", error } as { type: string }, NDJSON_CONTENT_TYPE));
  }
  response.end();
}
