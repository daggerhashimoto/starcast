import type {
  OpmlArbitrateResponse,
  OpmlHealthResponse,
  OpmlInferResponse,
} from "../types/soroban";

export interface OpmlInferRequest {
  prompt: string;
  max_new_tokens?: number;
  tamper_mode: boolean;
  tamper_layer: number;
  tamper_row: number;
  tamper_delta: number;
}

export interface OpmlArbitrateRequest {
  rubric: string;
  submission: string;
  max_new_tokens?: number;
  tamper_mode: boolean;
  tamper_layer: number;
  tamper_row: number;
  tamper_delta: number;
}

const DEFAULT_INFER_TIMEOUT_MS = 90_000;

function cleanBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export async function fetchOpmlWorkerHealth(
  workerUrl: string,
  timeoutMs = 8_000,
): Promise<OpmlHealthResponse> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${cleanBaseUrl(workerUrl)}/api/opml/health`, {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `Worker health returned HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
      );
    }
    return (await res.json()) as OpmlHealthResponse;
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error(
        `Timed out contacting DeepSeek-R1-32B worker at ${cleanBaseUrl(workerUrl)}.`,
      );
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    window.clearTimeout(timer);
  }
}

async function postWorkerJson<T>(
  workerUrl: string,
  path: string,
  body: Record<string, unknown>,
  timeoutMs = DEFAULT_INFER_TIMEOUT_MS,
): Promise<T> {
  const base = cleanBaseUrl(workerUrl);
  const url = `${base}${path}`;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error(
        `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for DeepSeek-R1-32B worker at ${base}. Try a shorter prompt or check GPU availability.`,
      );
    }
    throw new Error(
      `Cannot reach DeepSeek-R1-32B OpML worker at ${base}. Verify the Worker URL in Contract Settings or check that the Colab GPU tunnel is active.`,
    );
  } finally {
    window.clearTimeout(timer);
  }

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const json = (await res.json()) as { detail?: string };
      if (json.detail) detail = json.detail;
    } catch {
      const txt = await res.text().catch(() => "");
      if (txt) detail = txt;
    }
    throw new Error(`OpML GPU worker error: ${detail}`);
  }

  return (await res.json()) as T;
}

export async function invokeOpmlWorkerInfer(
  workerUrl: string,
  payload: OpmlInferRequest,
  timeoutMs = DEFAULT_INFER_TIMEOUT_MS,
): Promise<OpmlInferResponse> {
  return postWorkerJson<OpmlInferResponse>(
    workerUrl,
    "/api/opml/infer",
    {
      prompt: payload.prompt,
      max_new_tokens: payload.max_new_tokens ?? 280,
      tamper_mode: payload.tamper_mode,
      tamper_layer: payload.tamper_layer,
      tamper_row: payload.tamper_row,
      tamper_delta: payload.tamper_delta,
    },
    timeoutMs,
  );
}

export async function invokeOpmlWorkerArbitrate(
  workerUrl: string,
  payload: OpmlArbitrateRequest,
  timeoutMs = DEFAULT_INFER_TIMEOUT_MS,
): Promise<OpmlArbitrateResponse> {
  return postWorkerJson<OpmlArbitrateResponse>(
    workerUrl,
    "/api/opml/arbitrate",
    {
      rubric: payload.rubric,
      submission: payload.submission,
      max_new_tokens: payload.max_new_tokens ?? 320,
      tamper_mode: payload.tamper_mode,
      tamper_layer: payload.tamper_layer,
      tamper_row: payload.tamper_row,
      tamper_delta: payload.tamper_delta,
    },
    timeoutMs,
  );
}
