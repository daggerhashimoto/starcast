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
  SessionClosedError,
  TopUpSyncError,
  VoucherIntegrityError,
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

function parseOptionalPositiveIntLimit(val: unknown, fieldName: string): number | undefined {
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "number" || !Number.isInteger(val) || val < 1 || val > 2048) {
    throw new Error(`Field '${fieldName}' must be an integer between 1 and 2048.`);
  }
  return val;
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

  // Never open an on-chain channel until the HTTP listener has successfully bound its port.
  // Otherwise a busy port (EADDRINUSE) would leave a freshly funded deposit locked on-chain.
  const session = await MppChannelSession.init({
    ...opts,
    eagerOpen: false,
    logger: log,
  });

  let ready = false;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method || "GET").toUpperCase();
    const urlPath = (req.url || "/").split("?")[0];

    if (method === "OPTIONS") {
      setCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }

    if (!ready) {
      sendOpenAiError(
        res,
        503,
        "Starcast proxy is starting and opening its MPP channel.",
        "server_error",
        "proxy_starting",
      );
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
        const body = (await readJsonBody(req)) as {
          extra_xlm?: number | string;
          sync_only?: boolean;
          operation_id?: string;
        };
        const syncOnly = Boolean(body.sync_only);
        const operationId =
          typeof body.operation_id === "string" && body.operation_id.trim().length > 0
            ? body.operation_id.trim()
            : undefined;
        if (!syncOnly && body.extra_xlm === undefined) {
          sendOpenAiError(
            res,
            400,
            "Missing required field 'extra_xlm' (or set 'sync_only': true to retry a confirmed top-up sync).",
            "invalid_request_error",
            "missing_extra_xlm",
          );
          return;
        }
        const topup = await session.topUp(body.extra_xlm, { syncOnly, operationId });
        sendJson(res, 200, {
          ok: true,
          channel_id: Number(topup.channelId),
          extra_stroops: Number(topup.extraStroops),
          deposit_stroops: Number(topup.newDepositStroops),
          deposit_xlm: formatStroopsToXlm(topup.newDepositStroops),
          remaining_xlm: formatStroopsToXlm(session.remainingStroops),
          tx_hash: topup.txHash,
          gateway_synced: topup.gatewaySynced,
          retried_sync_only: topup.retriedSyncOnly,
        });
      } catch (err) {
        if (err instanceof SessionClosedError) {
          sendOpenAiError(res, 409, err.message, "conflict_error", "channel_closed");
          return;
        }
        if (err instanceof TopUpSyncError) {
          sendOpenAiError(res, 502, err.message, "upstream_sync_error", "topup_sync_failed", {
            tx_hash: err.txHash,
            tx_confirmed: err.txConfirmed,
            ...(err.confirmedDepositStroops !== null
              ? {
                  confirmed_deposit_stroops: Number(err.confirmedDepositStroops),
                  confirmed_deposit_xlm: formatStroopsToXlm(err.confirmedDepositStroops),
                }
              : {
                  expected_deposit_stroops: Number(err.expectedDepositStroops),
                  expected_deposit_xlm: formatStroopsToXlm(err.expectedDepositStroops),
                }),
          });
          return;
        }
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
          disputed: result.disputed,
          discrepancy_found: result.discrepancyFound,
          reason: result.reason ?? null,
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
        if (err instanceof SessionClosedError) {
          sendOpenAiError(res, 409, err.message, "conflict_error", "channel_closed");
          return;
        }
        sendOpenAiError(
          res,
          400,
          err instanceof Error ? err.message : String(err),
          "invalid_request_error",
          "dispute_failed",
          session.activeDisputeJobId !== null
            ? { active_dispute_job_id: Number(session.activeDisputeJobId) }
            : undefined,
        );
      }
      return;
    }

    if (method === "POST" && urlPath === "/v1/mpp/close") {
      try {
        const closed = await session.close();
        sendJson(res, 200, {
          ok: true,
          already_closed: closed.alreadyClosed,
          settled_on_chain: closed.settledOnChain,
          settlement_state: closed.settlementState,
          channel_id: closed.channelId !== null ? Number(closed.channelId) : null,
          cumulative_tokens: Number(closed.cumulativeTokens),
          usage_xlm: formatStroopsToXlm(closed.usageAmountStroops),
          settled_paid_xlm:
            closed.settledPaidStroops !== null ? formatStroopsToXlm(closed.settledPaidStroops) : null,
          settled_refund_xlm:
            closed.settledRefundStroops !== null
              ? formatStroopsToXlm(closed.settledRefundStroops)
              : null,
          spent_xlm:
            closed.settledPaidStroops !== null ? formatStroopsToXlm(closed.settledPaidStroops) : null,
          refund_xlm:
            closed.settledRefundStroops !== null
              ? formatStroopsToXlm(closed.settledRefundStroops)
              : null,
          expected_spent_xlm: formatStroopsToXlm(closed.expectedSpentStroops),
          expected_refund_xlm: formatStroopsToXlm(closed.expectedRefundStroops),
          expiry_ledger: closed.expiryLedger,
          cooperative_close_tx_hash: closed.cooperativeCloseTxHash ?? null,
          settlement_tx_hash: closed.settlementTxHash ?? null,
          note: closed.note,
        });
      } catch (err) {
        const snap = session.getStatusSnapshot();
        const extra: Record<string, unknown> = {};
        if (snap.pending_open_tx !== null) {
          extra.pending_open_tx = snap.pending_open_tx;
        }
        if (snap.unreconciled_voucher_seq !== null) {
          extra.unreconciled_voucher_seq = snap.unreconciled_voucher_seq;
          extra.unreconciled_tokens = snap.unreconciled_tokens;
          extra.unreconciled_xlm = snap.unreconciled_xlm;
        }
        if (snap.active_dispute_job_id !== null) {
          extra.active_dispute_job_id = snap.active_dispute_job_id;
        }
        sendOpenAiError(
          res,
          500,
          err instanceof Error ? err.message : String(err),
          "server_error",
          "close_failed",
          Object.keys(extra).length > 0 ? extra : undefined,
        );
      }
      return;
    }

    if (method === "POST" && (urlPath === "/v1/chat/completions" || urlPath === "/chat/completions")) {
      let parsed: OpenAiChatCompletionRequest;
      let messages: MppChatMessage[];
      let maxTokens: number;
      try {
        parsed = (await readJsonBody(req)) as OpenAiChatCompletionRequest;
        messages = normalizeOpenAiMessages(parsed.messages);
        const maxCompletionTokens = parseOptionalPositiveIntLimit(
          parsed.max_completion_tokens,
          "max_completion_tokens",
        );
        const maxTokensField = parseOptionalPositiveIntLimit(parsed.max_tokens, "max_tokens");
        maxTokens = maxCompletionTokens ?? maxTokensField ?? session.defaultMaxTokens;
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
          if (turnRes.abortedByClient || res.writableEnded || res.destroyed) {
            log(
              `[proxy] aborted turn #${turnRes.turn.turnIndex} ch=#${session.channelId} accounted +${completionTokens} tok (total ${turnRes.turn.cumulativeTokens} tok)`,
            );
            return;
          }
          log(
            `[proxy] turn #${turnRes.turn.turnIndex} ch=#${session.channelId} +${completionTokens} tok (total ${turnRes.turn.cumulativeTokens} tok, ${formatStroopsToXlm(turnRes.turn.cumulativeAmountStroops)} XLM spent, ${turnRes.turn.tokPerSec} tok/s, finish=${turnRes.turn.finishReason}, trace ${turnRes.turn.traceRoot.slice(0, 12)}...)`,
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
                finish_reason: turnRes.turn.finishReason,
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
          if (res.writableEnded || res.destroyed) {
            return;
          }
          if (err instanceof SessionClosedError) {
            sendOpenAiError(res, 409, err.message, "conflict_error", "channel_closed");
            return;
          }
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
          if (err instanceof VoucherIntegrityError) {
            sendOpenAiError(res, 502, err.message, "voucher_integrity_error", "voucher_mismatch");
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
        if (!res.writableEnded && !res.destroyed) {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
      };

      const startSseIfNeeded = (channelId: bigint, streamId?: string) => {
        if (headersSent || res.writableEnded || res.destroyed) return;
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

        const completionTokens = turnRes.turn.turnTokens;
        if (turnRes.abortedByClient || res.writableEnded || res.destroyed) {
          log(
            `[proxy] aborted stream turn #${turnRes.turn.turnIndex} ch=#${session.channelId} accounted +${completionTokens} tok (total ${turnRes.turn.cumulativeTokens} tok)`,
          );
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
          return;
        }

        if (session.channelId !== null) {
          startSseIfNeeded(session.channelId, turnRes.turn.streamId);
        }
        log(
          `[proxy] stream turn #${turnRes.turn.turnIndex} ch=#${session.channelId} +${completionTokens} tok (total ${turnRes.turn.cumulativeTokens} tok, ${formatStroopsToXlm(turnRes.turn.cumulativeAmountStroops)} XLM spent, ${turnRes.turn.tokPerSec} tok/s, finish=${turnRes.turn.finishReason}, trace ${turnRes.turn.traceRoot.slice(0, 12)}...)`,
        );

        const starcastMeta = {
          channel_id: Number(session.channelId),
          stream_id: turnRes.turn.streamId,
          turn_index: turnRes.turn.turnIndex,
          voucher_seq: Number(turnRes.turn.finalVoucher.voucherSeq),
          cumulative_tokens: turnRes.turn.cumulativeTokens,
          spent_xlm: formatStroopsToXlm(turnRes.turn.cumulativeAmountStroops),
          remaining_xlm: formatStroopsToXlm(session.remainingStroops),
          trace_root: turnRes.turn.traceRoot,
          tampered: turnRes.turn.tampered,
        };

        // OpenAI streaming spec: finish choice chunk first (no usage), then optional separate
        // usage chunk with `choices: []` when `stream_options.include_usage` is true.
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
              finish_reason: turnRes.turn.finishReason,
            },
          ],
          ...(includeUsage ? {} : { starcast: starcastMeta }),
        });

        if (includeUsage) {
          writeChunk({
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: responseModel,
            choices: [],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            },
            starcast: starcastMeta,
          });
        }

        if (!res.writableEnded && !res.destroyed) {
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } catch (err) {
        if (res.writableEnded || res.destroyed) {
          return;
        }
        if (!headersSent) {
          if (err instanceof SessionClosedError) {
            sendOpenAiError(res, 409, err.message, "conflict_error", "channel_closed");
            return;
          }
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
          if (err instanceof VoucherIntegrityError) {
            sendOpenAiError(res, 502, err.message, "voucher_integrity_error", "voucher_mismatch");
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
            type: err instanceof VoucherIntegrityError ? "voucher_integrity_error" : "stream_error",
          },
        });
        if (!res.writableEnded && !res.destroyed) {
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

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(requestedPort, host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
  } catch (err) {
    session.releasePendingOpenOwnership();
    throw err;
  }

  if (opts.eagerOpen) {
    try {
      await session.ensureOpen();
    } catch (err) {
      session.releasePendingOpenOwnership();
      session.releaseChannelOwnership();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      throw err;
    }
  }
  ready = true;

  const addr = server.address();
  const actualPort = addr && typeof addr !== "string" ? addr.port : requestedPort;
  const baseUrl = `http://${host}:${actualPort}`;

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const serverClosed = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    server.closeIdleConnections?.();
    try {
      const closed = await session.close();
      if (closed.settlementTxHash && closed.settledPaidStroops !== null && closed.settledRefundStroops !== null) {
        log(
          `[proxy] Settled channel #${closed.channelId} (${closed.settlementState}): paid ${formatStroopsToXlm(closed.settledPaidStroops)} XLM, refunded ${formatStroopsToXlm(closed.settledRefundStroops)} XLM | ${txExplorerUrl(closed.settlementTxHash)}`,
        );
      } else if (
        closed.settlementState === "pending_provider_close" ||
        closed.settlementState === "closing_pending"
      ) {
        log(
          `[proxy] Local shutdown complete (${closed.settlementState}) | usage ${formatStroopsToXlm(closed.usageAmountStroops)} XLM, expected refund ${formatStroopsToXlm(closed.expectedRefundStroops)} XLM | ${closed.note}`,
        );
      } else {
        log(
          `[proxy] Shutdown complete (${closed.note}) | usage ${formatStroopsToXlm(closed.usageAmountStroops)} XLM, remaining ${formatStroopsToXlm(closed.expectedRefundStroops)} XLM`,
        );
      }
    } catch (err) {
      log(`[proxy] Warning during channel close: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      session.releasePendingOpenOwnership();
      session.releaseChannelOwnership();
    }
    server.closeIdleConnections?.();
    await serverClosed;
  };

  return { server, session, host, port: actualPort, baseUrl, shutdown };
}
