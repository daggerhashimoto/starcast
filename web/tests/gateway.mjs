import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "vite";

const hash = (text) => createHash("sha256").update(text).digest("hex");

export const SLOT_3_MODEL = {
  model_slot: 3,
  model_id: "Qwen/Qwen3-30B-A3B-Instruct-2507",
  num_layers: 48,
  d_model: 2048,
  quant_scheme: 1,
  weights_root: "1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87",
  gpu_name: "NVIDIA L4 (fixture)",
};

export const SLOT_4_MODEL = {
  model_slot: 4,
  model_id: "huihui-ai/Huihui-Qwen3-14B-abliterated-v2",
  num_layers: 40,
  d_model: 5120,
  quant_scheme: 1,
  weights_root: "2dd563e5cf6298205f59848903db243fed782f40f549ae329137ce926c619347",
  gpu_name: "NVIDIA L4 (Slot 4 fixture)",
};

export async function launchTestServer() {
  const state = {};
  const reset = () =>
    Object.assign(state, {
      streams: [],
      vouchers: [],
      challenges: [],
      toppedUp: [],
      bundles: new Map(),
      stopped: new Set(),
      reply: "Test answer",
      delay: 0,
      wrongHash: false,
      price: 1000,
      model: { ...SLOT_3_MODEL },
      slot4Price: 1500,
    });
  reset();
  const vite = await createServer({
    server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
    logLevel: "error",
    plugins: [
      {
        name: "starcast-ui-fixtures",
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            const { pathname, searchParams } = new URL(req.url, "http://127.0.0.1");
            if (
              /^\/src\/lib\/(stellar|wallet)\.ts$/.test(pathname) &&
              !searchParams.has("original")
            ) {
              res.setHeader("Content-Type", "text/javascript");
              return res.end('export * from "/tests/ledger.mjs"');
            }
            if (pathname.startsWith("/slot4/api/")) {
              respond(pathname.slice(6), req, res, SLOT_4_MODEL, state.slot4Price, state.slot4Price).catch(
                (e) => res.destroy(e),
              );
              return;
            }
            if (!pathname.startsWith("/api/")) return next();
            respond(pathname, req, res, state.model, 1000, state.price).catch((e) =>
              res.destroy(e),
            );
          });
        },
      },
    ],
  });
  const { DEFAULT_CONTRACT_CONFIG: config } = await vite.ssrLoadModule("/src/config/contracts.ts");
  await vite.listen();
  const origin = "http://127.0.0.1:" + vite.httpServer.address().port;

  async function respond(path, req, res, activeModel, infoPrice, challengePrice) {
    let body = "";
    for await (const chunk of req) body += chunk;
    const p = JSON.parse(body || "{}");
    const json = (value, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (path === "/api/opml/health") return json({ ready: true });
    if (path === "/api/mpp/info")
      return json({
        ready: true,
        mock_mode: true,
        price_per_token_stroops: infoPrice,
        ...activeModel,
      });
    if (path.startsWith("/api/mpp/dispute-bundle/"))
      return json(state.bundles.get(path.split("/").at(-1)));
    if (path.endsWith("/stop")) {
      state.stopped.add(path.split("/").at(-2));
      return json({ ok: true });
    }
    if (path === "/api/mpp/channel/topup") {
      state.toppedUp.push(p);
      const current = state.vouchers.filter((v) => v.channel_id === p.channel_id).at(-1);
      return json({
        ok: true,
        channel_id: p.channel_id,
        deposit_stroops: p.new_deposit_stroops,
        remaining_stroops: p.new_deposit_stroops - (current?.cumulative_amount_stroops ?? 0),
      });
    }
    if (path === "/api/mpp/voucher") {
      state.vouchers.push(p);
      return json({
        ...p,
        verified_ed25519: true,
        ok: true,
        is_final_settlement_voucher: p.trace_root_hex !== "0".repeat(64),
      });
    }
    if (path !== "/api/mpp/stream") return json({}, 404);
    if (p.channel_id === undefined) {
      state.challenges.push(p);
      res.setHeader("WWW-Authenticate", "MPP fixture");
      return json(
        {
          mpp_challenge: {
            channel_contract_id: config.mppChannelId,
            opml_judge_id: config.opmlJudgeId,
            price_per_token_stroops: challengePrice,
            ...activeModel,
          },
        },
        402,
      );
    }

    state.streams.push(p);
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    const stream_id = "fixture-" + state.streams.length;
    const prior = p.expected_prior_channel_tokens;
    const meta = {
      ...activeModel,
      stream_id,
      channel_id: p.channel_id,
      turn_index: state.streams.filter((s) => s.channel_id === p.channel_id).length,
      price_per_token_stroops: p.price_per_token_stroops,
      deposit_stroops: p.deposit_stroops,
      prior_channel_tokens: prior,
      simulate_fraud: p.simulate_fraud,
      voucher_cadence_tokens: p.voucher_cadence_tokens,
      max_new_tokens: p.max_new_tokens,
    };
    const emit = (event, data) =>
      res.write("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n");
    emit("meta", meta);
    let full_text = "",
      turn_tokens = 0;
    const price = p.price_per_token_stroops;
    const limit = Math.min(p.max_new_tokens, p.deposit_stroops / price - prior);
    const tokens = state.reply.match(/\S+\s*|\s+/g) ?? [];
    for (const token_text of tokens.slice(0, limit)) {
      if (res.destroyed) return;
      if (state.stopped.has(stream_id)) break;
      full_text += token_text;
      turn_tokens++;
      const cumulative_tokens = prior + turn_tokens;
      emit("token", {
        stream_id,
        turn_tokens,
        token_text,
        cumulative_tokens,
        cumulative_amount_stroops: cumulative_tokens * price,
        elapsed_ms: turn_tokens * 15,
      });
      if (state.delay) await delay(state.delay);
    }
    const total = prior + turn_tokens;
    const layer_hashes = Array.from({ length: activeModel.num_layers ?? 48 }, (_, i) =>
      hash(String(i)),
    );
    const receipt = {
      ...meta,
      full_text: full_text.trim(),
      turn_tokens,
      layer_hashes,
      tok_per_sec: 66.67,
      stopped: state.stopped.has(stream_id),
      turn_amount_stroops: turn_tokens * price,
      cumulative_amount_stroops: total * price,
      channel_cumulative_amount_stroops: total * price,
      channel_cumulative_tokens: total,
      tokens_streamed: total,
      bait_and_switch_tampered: p.simulate_fraud,
      // The live gateway reports the audited coordinates even for honest replies.
      tampered_layer: p.fraud_layer,
      tampered_row: p.fraud_row,
      prompt_hash: hash(p.messages.at(-1).content),
      trace_root: hash(stream_id),
      response_hash: hash(state.wrongHash ? "wrong" : full_text.trim()),
    };
    if (p.simulate_fraud) {
      state.bundles.set(stream_id, {
        ...receipt,
        tampered: true,
        worker_trace_root: receipt.trace_root,
        worker_layer_hashes: layer_hashes,
        honest_layer_hashes: layer_hashes.map((h, i) =>
          i < p.fraud_layer ? h : hash("other" + i),
        ),
        fraud_proof: { layer_idx: p.fraud_layer, row_idx: p.fraud_row },
      });
    }
    emit("receipt", receipt);
    res.end();
  }
  return { origin, state, reset, close: () => vite.close() };
}
