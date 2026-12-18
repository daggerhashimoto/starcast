/**
 * Drop-in OpenAI-compatible local HTTP/SSE proxy backed by a single Stellar Protocol 30
 * MPP payment channel (`starcast proxy`).
 *
 * Exposes:
 *   - GET  /v1/models
 *   - POST /v1/chat/completions  (`stream: true` SSE chunks AND `stream: false` JSON)
 *   - GET  /health, GET /v1/mpp/status
 *   - POST /v1/mpp/topup
 *   - POST /v1/mpp/dispute
 *   - POST /v1/mpp/close
 */

import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { formatStroopsToXlm, txExplorerUrl } from "./config.js";
import type { MppChatMessage } from "./mpp.js";
import {
  ChannelBudgetError,
  MppChannelSession,
  PrivacyGuardError,
  type SessionInitOptions,
} from "./session.js";

export interface ProxyServerOptions extends SessionInitOptions {
  host?: string;
  port?: number;
}

interface OpenAiMessageContentPart {
  type?: string;
  text?: string;
}

interface OpenAiChatMessageInput {
  role?: string;
  content?: string | OpenAiMessageContentPart[] | null;
}

interface OpenAiChatCompletionRequest {
  model?: string;
  messages?: OpenAiChatMessageInput[];
  max_tokens?: number;
  max_completion_tokens?: number;
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Starcast-Simulate-Fraud, X-Starcast-Allow-Sensitive",
  );
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  setCorsHeaders(res);
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendOpenAiError(
  res: ServerResponse,
  status: number,
  message: string,
  type: string,
  code: string,
  extra?: Record<string, unknown>,
): void {
  sendJson(res, status, {
    error: {
      message,
      type,
      param: null,
      code,
      ...(extra ?? {}),
    },
  });
}

async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body exceeds 2 MiB limit."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
    req.on("error", reject);
  });
}

function normalizeOpenAiMessages(rawMessages: OpenAiChatMessageInput[] | undefined): MppChatMessage[] {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new Error("Field 'messages' must be a non-empty array.");
  }
  const out: MppChatMessage[] = [];
  for (const msg of rawMessages) {
    const roleRaw = (msg?.role ?? "").trim().toLowerCase();
    const role: MppChatMessage["role"] =
      roleRaw === "system" || roleRaw === "developer"
        ? "system"
        : roleRaw === "assistant"
          ? "assistant"
          : roleRaw === "user"
            ? "user"
            : (() => {
                throw new Error(`Unsupported message role: "${roleRaw}"`);
              })();

    let content = "";
    if (typeof msg.content === "string") {
      content = msg.content;
    } else if (Array.isArray(msg.content)) {
      content = msg.content
        .filter((part) => part && typeof part.text === "string")
        .map((part) => part.text as string)
        .join("\n");
    }
    if (!content.trim()) {
      throw new Error(`Message with role "${role}" has empty content.`);
    }
    out.push({ role, content });
  }
  return out;
}

function estimatePromptTokens(messages: MppChatMessage[]): number {
  const chars = messages.reduce((acc, m) => acc + m.content.length, 0);
  return Math.max(1, Math.ceil(chars / 4));
}

export interface RunningStarcastProxy {
  server: http.Server;
  session: MppChannelSession;
  host: string;
  port: number;
  baseUrl: string;
  shutdown: () => Promise<void>;
}

export async function startStarcastProxy(
  opts: ProxyServerOptions,
): Promise<RunningStarcastProxy> {
  const host = opts.host || "127.0.0.1";
  const requestedPort = opts.port ?? 8080;
  const log = opts.logger ?? ((line: string) => process.stderr.write(`${line}\n`));

  const session = await MppChannelSession.init({
    ...opts,
    logger: log,
  });

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method || "GET").toUpperCase();
    const urlPath = (req.url || "/").split("?")[0];

    if (method === "OPTIONS") {
      setCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "GET" && (urlPath === "/health" || urlPath === "/v1/mpp/status")) {
      sendJson(res, 200, session.getStatusSnapshot());
      return;
    }

    if (method === "GET" && (urlPath === "/v1/models" || urlPath === "/models")) {
      const now = Math.floor(Date.now() / 1000);
      sendJson(res, 200, {
        object: "list",
        data: [
          {
            id: session.modelId,
            object: "model",
            created: now,
            owned_by: "starcast-stellar-mpp",
            starcast: {
              model_slot: session.modelSlot,
              weights_root: session.weightsRoot,
              price_per_token_stroops: Number(session.pricePerTokenStroops),
              channel_contract_id: session.stellar.config.mppChannelId,
              opml_judge_id: session.stellar.config.opmlJudgeV2Id,
            },
          },
          {
            id: "starcast",
            object: "model",
            created: now,
            owned_by: "starcast-stellar-mpp",
          },
        ],
      });
      return;
    }

    if (method === "POST" && urlPath === "/v1/mpp/topup") {
      try {
        const body = (await readJsonBody(req)) as { extra_xlm?: number | string };
        if (body.extra_xlm === undefined) {
          sendOpenAiError(res, 400, "Missing required field 'extra_xlm'.", "invalid_request_error", "missing_extra_xlm");
          return;
        }
        const topup = await session.topUp(body.extra_xlm);
        sendJson(res, 200, {
          ok: true,
          channel_id: Number(topup.channelId),
          extra_stroops: Number(topup.extraStroops),
          deposit_stroops: Number(topup.newDepositStroops),
          deposit_xlm: formatStroopsToXlm(topup.newDepositStroops),
          remaining_xlm: formatStroopsToXlm(session.remainingStroops),
          tx_hash: topup.txHash,
        });
      } catch (err) {
        sendOpenAiError(
          res,
          400,
          err instanceof Error ? err.message : String(err),
          "invalid_request_error",
          "topup_failed",
        );
      }
      return;
    }

    if (method === "POST" && urlPath === "/v1/mpp/dispute") {
      try {
        const body = (await readJsonBody(req)) as { turn_index?: number };
        const result = await session.disputeTurn(body.turn_index);
        sendJson(res, 200, {
          ok: true,
          turn_index: result.turnIndex,
          stream_id: result.streamId,
          dry_run: result.dryRun,
          converged_layer: result.convergedLayer,
          rounds: result.rounds,
          job_id: result.jobId !== undefined ? Number(result.jobId) : null,
          slash_tx_hash: result.slashTxHash ?? null,
          settle_tx_hash: result.settleTxHash ?? null,
          settled_status: result.settledChannel?.status ?? null,
          claimed_y_q10: result.bundle.claimed_y_q10,
          computed_y_q10: result.bundle.computed_y_q10,
        });
      } catch (err) {
        sendOpenAiError(
          res,
          400,
          err instanceof Error ? err.message : String(err),
          "invalid_request_error",
          "dispute_failed",
        );
      }
      return;
    }

    if (method === "POST" && urlPath === "/v1/mpp/close") {
      try {
        const closed = await session.close();
        sendJson(res, 200, {
          ok: true,
          channel_id: closed.channelId !== null ? Number(closed.channelId) : null,
          cumulative_tokens: Number(closed.cumulativeTokens),
          spent_xlm: formatStroopsToXlm(closed.spentStroops),
          refund_xlm: formatStroopsToXlm(closed.refundStroops),
          cooperative_close_tx_hash: closed.cooperativeCloseTxHash ?? null,
          note: closed.note,
        });
      } catch (err) {
        sendOpenAiError(
          res,
          500,
          err instanceof Error ? err.message : String(err),
          "server_error",
          "close_failed",
        );
      }
      return;
    }

    if (method === "POST" && (urlPath === "/v1/chat/completions" || urlPath === "/chat/completions")) {
      let parsed: OpenAiChatCompletionRequest;
      let messages: MppChatMessage[];
      try {
        parsed = (await readJsonBody(req)) as OpenAiChatCompletionRequest;
        messages = normalizeOpenAiMessages(parsed.messages);
      } catch (err) {
        sendOpenAiError(
          res,
          400,
          err instanceof Error ? err.message : String(err),
          "invalid_request_error",
          "invalid_body",
        );
        return;
      }

      const isStream = Boolean(parsed.stream);
      const maxTokens = parsed.max_completion_tokens ?? parsed.max_tokens ?? session.defaultMaxTokens;
      const includeUsage = Boolean(parsed.stream_options?.include_usage);
      const headerFraud = String(req.headers["x-starcast-simulate-fraud"] || "").toLowerCase();
      const simulateFraud =
        headerFraud === "1" || headerFraud === "true" ? true : undefined;
      const headerAllowSensitive = String(req.headers["x-starcast-allow-sensitive"] || "").toLowerCase();
      const allowSensitive =
        headerAllowSensitive === "1" || headerAllowSensitive === "true" ? true : undefined;

      const completionId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
      const created = Math.floor(Date.now() / 1000);
      const responseModel = session.modelId;
      const promptTokens = estimatePromptTokens(messages);

      const abortController = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      });

      if (!isStream) {
        try {
          const turnRes = await session.runTurn({
            messages,
            maxTokens,
            simulateFraud,
            allowSensitive,
            signal: abortController.signal,
          });
          const completionTokens = turnRes.turn.turnTokens;
          log(
            `[proxy] turn #${turnRes.turn.turnIndex} ch=#${session.channelId} +${completionTokens} tok (total ${turnRes.turn.cumulativeTokens} tok, ${formatStroopsToXlm(turnRes.turn.cumulativeAmountStroops)} XLM spent, ${turnRes.turn.tokPerSec} tok/s, trace ${turnRes.turn.traceRoot.slice(0, 12)}...)`,
          );
          sendJson(res, 200, {
            id: completionId,
            object: "chat.completion",
            created,
            model: responseModel,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: turnRes.fullText,
                },
                logprobs: null,
                finish_reason: turnRes.turn.stopped ? "length" : "stop",
              },
            ],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            },
            starcast: {
              channel_id: Number(session.channelId),
              stream_id: turnRes.turn.streamId,
              turn_index: turnRes.turn.turnIndex,
              voucher_seq: Number(turnRes.turn.finalVoucher.voucherSeq),
              cumulative_tokens: turnRes.turn.cumulativeTokens,
              spent_xlm: formatStroopsToXlm(turnRes.turn.cumulativeAmountStroops),
              remaining_xlm: formatStroopsToXlm(session.remainingStroops),
              trace_root: turnRes.turn.traceRoot,
              response_hash: turnRes.turn.responseHash,
              tampered: turnRes.turn.tampered,
            },
          });
        } catch (err) {
          if (err instanceof PrivacyGuardError) {
            sendOpenAiError(
              res,
              400,
              err.warningText,
              "privacy_guard_blocked",
              "secret_detected",
              { findings: err.scan.findings.map((f) => ({ kind: f.kind, severity: f.severity })) },
            );
            return;
          }
          if (err instanceof ChannelBudgetError) {
            sendOpenAiError(res, 402, err.message, "insufficient_channel_budget", "budget_exhausted");
            return;
          }
          sendOpenAiError(
            res,
            502,
            err instanceof Error ? err.message : String(err),
            "upstream_error",
            "mpp_stream_failed",
          );
        }
        return;
      }

      // OpenAI SSE streaming path (`stream: true`)
      let headersSent = false;
      const writeChunk = (payload: unknown) => {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
      };

      const startSseIfNeeded = (channelId: bigint, streamId?: string) => {
        if (headersSent) return;
        headersSent = true;
        setCorsHeaders(res);
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Starcast-Channel-Id": channelId.toString(),
          "X-Starcast-Model-Slot": String(session.modelSlot),
          ...(streamId ? { "X-Starcast-Stream-Id": streamId } : {}),
        });
        writeChunk({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: responseModel,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "" },
              logprobs: null,
              finish_reason: null,
            },
          ],
        });
      };

      try {
        const turnRes = await session.runTurn(
          {
            messages,
            maxTokens,
            simulateFraud,
            allowSensitive,
            signal: abortController.signal,
          },
          {
            onStreamId: (streamId, channelId) => {
              startSseIfNeeded(channelId, streamId);
            },
            onToken: (tok) => {
              if (session.channelId !== null) {
                startSseIfNeeded(session.channelId, tok.stream_id);
              }
              writeChunk({
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model: responseModel,
                choices: [
                  {
                    index: 0,
                    delta: { content: tok.token_text },
                    logprobs: null,
                    finish_reason: null,
                  },
                ],
              });
            },
          },
        );

        if (session.channelId !== null) {
          startSseIfNeeded(session.channelId, turnRes.turn.streamId);
        }
        const completionTokens = turnRes.turn.turnTokens;
        log(
          `[proxy] stream turn #${turnRes.turn.turnIndex} ch=#${session.channelId} +${completionTokens} tok (total ${turnRes.turn.cumulativeTokens} tok, ${formatStroopsToXlm(turnRes.turn.cumulativeAmountStroops)} XLM spent, ${turnRes.turn.tokPerSec} tok/s, trace ${turnRes.turn.traceRoot.slice(0, 12)}...)`,
        );

        writeChunk({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: responseModel,
          choices: [
            {
              index: 0,
              delta: {},
              logprobs: null,
              finish_reason: turnRes.turn.stopped ? "length" : "stop",
            },
          ],
          ...(includeUsage
            ? {
                usage: {
                  prompt_tokens: promptTokens,
                  completion_tokens: completionTokens,
                  total_tokens: promptTokens + completionTokens,
                },
              }
            : {}),
          starcast: {
            channel_id: Number(session.channelId),
            stream_id: turnRes.turn.streamId,
            turn_index: turnRes.turn.turnIndex,
            voucher_seq: Number(turnRes.turn.finalVoucher.voucherSeq),
            cumulative_tokens: turnRes.turn.cumulativeTokens,
            spent_xlm: formatStroopsToXlm(turnRes.turn.cumulativeAmountStroops),
            remaining_xlm: formatStroopsToXlm(session.remainingStroops),
            trace_root: turnRes.turn.traceRoot,
            tampered: turnRes.turn.tampered,
          },
        });
        if (!res.writableEnded) {
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } catch (err) {
        if (!headersSent) {
          if (err instanceof PrivacyGuardError) {
            sendOpenAiError(
              res,
              400,
              err.warningText,
              "privacy_guard_blocked",
              "secret_detected",
            );
            return;
          }
          if (err instanceof ChannelBudgetError) {
            sendOpenAiError(res, 402, err.message, "insufficient_channel_budget", "budget_exhausted");
            return;
          }
          sendOpenAiError(
            res,
            502,
            err instanceof Error ? err.message : String(err),
            "upstream_error",
            "mpp_stream_failed",
          );
          return;
        }
        writeChunk({
          error: {
            message: err instanceof Error ? err.message : String(err),
            type: "stream_error",
          },
        });
        if (!res.writableEnded) {
          res.write("data: [DONE]\n\n");
          res.end();
        }
      }
      return;
    }

    sendOpenAiError(res, 404, `Unknown route ${method} ${urlPath}`, "invalid_request_error", "not_found");
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendOpenAiError(
          res,
          500,
          err instanceof Error ? err.message : String(err),
          "server_error",
          "internal_error",
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = addr && typeof addr !== "string" ? addr.port : requestedPort;
  const baseUrl = `http://${host}:${actualPort}`;

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    try {
      const closed = await session.close();
      if (closed.cooperativeCloseTxHash) {
        log(
          `[proxy] Settled channel #${closed.channelId}: paid ${formatStroopsToXlm(closed.spentStroops)} XLM, auto-refunded ${formatStroopsToXlm(closed.refundStroops)} XLM | ${txExplorerUrl(closed.cooperativeCloseTxHash)}`,
        );
      } else {
        log(
          `[proxy] Shutdown complete (${closed.note}) | spent ${formatStroopsToXlm(closed.spentStroops)} XLM, remaining ${formatStroopsToXlm(closed.refundStroops)} XLM`,
        );
      }
    } catch (err) {
      log(`[proxy] Warning during channel close: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return { server, session, host, port: actualPort, baseUrl, shutdown };
}
