/** The free relay as `ml/bedrock_relay_server.py` speaks: its info, its quota and its frames. */

import { createHash, createPublicKey, verify } from "node:crypto";

export type Frame = [event: string, data: Record<string, unknown>];

export interface StreamBody {
  model: string;
  messages: { role: string; content: string }[];
  max_new_tokens: number;
  free_tier: boolean;
  reasoning_effort?: string;
  tools?: unknown[];
  tool_choice?: string;
  free_wallet_pk_hex?: string;
  free_wallet_sig_hex?: string;
  free_wallet_day?: string;
}

export interface Reply {
  /** Each is one token. */
  tokens: string[];
  thoughts?: string[];
  /** Steps of the search before the first token. */
  steps?: Record<string, unknown>[];
  sources?: Record<string, unknown>[];
}

export const RELAY_MODEL = "GLM-4.7-Flash";

const model = (change: Record<string, unknown> = {}) => ({
  id: "open-glm-4.7-flash",
  display_name: RELAY_MODEL,
  is_abliterated: false,
  provider: "starcast",
  upstream_model_id: "zai/glm-4.7-flash",
  max_context_tokens: 131_072,
  max_output_tokens: 8_192,
  supports_tools: true,
  supports_reasoning_effort: false,
  free_tier_enabled: true,
  guest_daily_turns: 25,
  guest_max_tokens: 2_048,
  wallet_daily_turns: 120,
  wallet_max_tokens: 4_096,
  ...change,
});

const STREAM = "stream-1";

/** The frames of a whole reply. Tests may change them. */
export function framesOf({ tokens, thoughts = [], steps = [], sources = [] }: Reply, quota: unknown): Frame[] {
  const all = [...thoughts.map((text) => ({ text, in_think: true })), ...tokens.map((text) => ({ text, in_think: false }))];
  const whole = all.map(({ text }) => text).join("");
  const stream_id = STREAM;
  return [
    ["meta", { stream_id, free_tier: true, channel_id: null, price_per_token_stroops: 0, free_quota: quota }],
    ...steps.map((step): Frame => ["status", { stream_id, type: "search", ...step }]),
    ...(sources.length ? [["sources", { stream_id, sources }] as Frame] : []),
    ...all.map(({ text, in_think }, i): Frame => [
      "token", { stream_id, turn_tokens: i + 1, token_text: text, in_think, cumulative_amount_stroops: 0 },
    ]),
    ["receipt", {
      stream_id,
      free_tier: true,
      turn_tokens: all.length,
      turn_amount_stroops: 0,
      response_hash: createHash("sha256").update(whole.trim()).digest("hex"),
      full_text: whole,
      finish_reason: "stop",
      tok_per_sec: 62.5,
      sources,
      free_quota: quota,
    }],
  ];
}

export const toSse = (frames: readonly Frame[]) => frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export class FakeRelay {
  /** Gives nothing away until a test turns it on, as a relay without free models does. */
  isOn = false;
  searches = true;
  models = [
    model(),
    model({ id: "llama-3.1-8b-abliterated", display_name: "Llama 3.1 8B (abliterated)", is_abliterated: true, max_context_tokens: 32_768,
      supports_tools: false, guest_daily_turns: 50, wallet_daily_turns: 200 }),
  ];
  readonly requests: StreamBody[] = [];
  /** Counted apart for guests and for each key. */
  readonly used = new Map<string, number>();
  /** Echoes, unless a test wants something else. */
  answer: (question: string, body: StreamBody) => Reply = (question) => ({ tokens: `You said: ${question}`.split(/(?<= )/) });
  /** Changes what goes over the wire. */
  edit: (frames: Frame[]) => Frame[] = (frames) => frames;

  respond(url: URL, text: string): Response {
    if (url.pathname === "/api/mpp/info") return json(this.info());
    const body = JSON.parse(text) as StreamBody;
    if (url.pathname === "/api/mpp/free/quota") return json(this.#quota(body));
    if (url.pathname !== "/api/mpp/stream") return json({ detail: "Not Found" }, 404);
    this.requests.push(body);
    const quota = this.#quota(body);
    if (quota.turns_remaining === 0) {
      return json({ error: "Free replies used up", error_code: `free_${quota.mode}_quota_exceeded`, detail: "Used up", free_quota: quota }, 429);
    }
    this.used.set(this.#who(body), (this.used.get(this.#who(body)) ?? 0) + 1);
    const frames = framesOf(this.answer(body.messages.at(-1)!.content, body), this.#quota(body));
    return new Response(toSse(this.edit(frames)), { headers: { "content-type": "text/event-stream" } });
  }

  info() {
    return {
      ready: true,
      network: "stellar-testnet",
      free_tier: { enabled: this.isOn, only: true, turnstile_required: false, global_cap_reached: false },
      web_search: this.searches
        ? { enabled: true, mode: "tool", provider_name: "Self-hosted search (SearXNG)", privacy_url: "", max_results: 8 }
        : { enabled: false },
      models: this.isOn ? this.models : [],
    };
  }

  /** Also checks the signature: a wrong one is a mistake in the code under test. */
  #who(body: StreamBody): string {
    const { free_wallet_pk_hex: key, free_wallet_sig_hex: signature, free_wallet_day: day } = body;
    if (!key) return `guest ${body.model}`;
    const raw = Buffer.from(key, "hex");
    const today = new Date().toISOString().slice(0, 10);
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
    const signed = Buffer.concat([Buffer.from("STARCAST_FREE_QUOTA_V1\0"), raw, Buffer.from(today)]);
    const isValid = verify(null, signed, createPublicKey({ key: spki, format: "der", type: "spki" }), Buffer.from(signature!, "hex"));
    if (day !== today || !isValid) throw new Error("The proof for free replies is wrong");
    return `${key} ${body.model}`;
  }

  #quota(body: StreamBody) {
    const offer = this.models.find(({ id }) => id === body.model)!;
    const mode = body.free_wallet_pk_hex ? "wallet" : "guest";
    const left = Math.max(0, offer[`${mode}_daily_turns`] - (this.used.get(this.#who(body)) ?? 0));
    return {
      utc_day: new Date().toISOString().slice(0, 10),
      mode,
      turns_remaining: left,
      [`${mode}_turns_remaining`]: left,
      [`${mode}_search_turns_remaining`]: mode === "guest" ? 5 : 20,
      global_cap_reached: false,
    };
  }
}
