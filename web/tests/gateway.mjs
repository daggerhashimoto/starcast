import { createHash, createPublicKey, verify as ed25519Verify } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "vite";

const hash = (text) => createHash("sha256").update(text).digest("hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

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

export const BEDROCK_RELAY_MODELS = [
  {
    id: "claude-sonnet-4-6",
    alias: "claude-sonnet-4-6",
    bedrock_model_id: "eu.anthropic.claude-sonnet-4-6-v1:0",
    provider: "anthropic",
    region: "eu-north-1",
    max_context_tokens: 200000,
    max_output_tokens: 8192,
    supports_tools: true,
    supports_prompt_caching: true,
    price_per_token_stroops: 2500,
    verification_mode: "unverified_relay",
  },
  {
    id: "deepseek-r1",
    alias: "deepseek-r1",
    bedrock_model_id: "eu.deepseek.r1-v1:0",
    provider: "deepseek",
    region: "eu-north-1",
    max_context_tokens: 128000,
    max_output_tokens: 4096,
    supports_tools: false,
    supports_prompt_caching: false,
    price_per_token_stroops: 1200,
    verification_mode: "unverified_relay",
  },
];

export const BEDROCK_RELAY_MODEL = {
  model_slot: 3,
  model_id: "claude-sonnet-4-6",
  bedrock_model_id: "eu.anthropic.claude-sonnet-4-6-v1:0",
  bedrock_region: "eu-north-1",
  verification_mode: "unverified_relay",
  supports_opml_dispute: false,
  privacy_tier: "UNVERIFIED_RELAY",
  num_layers: 0,
  d_model: 0,
  quant_scheme: 0,
  weights_root: "0".repeat(64),
  gpu_name: "Amazon Bedrock (eu-north-1)",
};

export const FREE_RELAY_MODELS = [
  {
    id: "glm-4.7-flash",
    alias: "glm-4.7-flash",
    display_name: "GLM-4.7-Flash",
    upstream_model_id: "zai-org/GLM-4.7-Flash",
    provider: "Featherless",
    region: "global",
    max_context_tokens: 202752,
    max_output_tokens: 4096,
    supports_tools: true,
    free_tier_enabled: true,
    is_abliterated: false,
    guest_daily_turns: 2,
    guest_max_tokens: 2048,
    wallet_daily_turns: 5,
    wallet_max_tokens: 4096,
    price_per_token_stroops: 22,
    verification_mode: "unverified_relay",
  },
  {
    id: "gemma-4-31b-abliterated",
    alias: "gemma-4-31b-abliterated",
    display_name: "Gemma 4 31B Abliterated",
    upstream_model_id: "huihui-ai/Huihui-gemma-4-31B-it-abliterated-v2",
    provider: "Featherless",
    region: "global",
    max_context_tokens: 32768,
    max_output_tokens: 4096,
    supports_tools: true,
    free_tier_enabled: true,
    is_abliterated: true,
    guest_daily_turns: 2,
    guest_max_tokens: 2048,
    wallet_daily_turns: 5,
    wallet_max_tokens: 4096,
    price_per_token_stroops: 24,
    verification_mode: "unverified_relay",
  },
  {
    id: "llama-3.3-70b-abliterated",
    alias: "llama-3.3-70b-abliterated",
    display_name: "Llama 3.3 70B Abliterated",
    upstream_model_id: "huihui-ai/Llama-3.3-70B-Instruct-abliterated",
    provider: "Featherless",
    region: "global",
    max_context_tokens: 32768,
    max_output_tokens: 4096,
    supports_tools: true,
    free_tier_enabled: true,
    is_abliterated: true,
    guest_daily_turns: 1,
    guest_max_tokens: 1024,
    wallet_daily_turns: 3,
    wallet_max_tokens: 2048,
    price_per_token_stroops: 76,
    verification_mode: "unverified_relay",
  },
];

export const FREE_RELAY_MODEL = {
  model_slot: 3,
  model_id: "glm-4.7-flash",
  upstream_model_id: "zai-org/GLM-4.7-Flash",
  verification_mode: "unverified_relay",
  supports_opml_dispute: false,
  privacy_tier: "UNVERIFIED_RELAY",
  num_layers: 0,
  d_model: 0,
  quant_scheme: 0,
  weights_root: "1".repeat(64),
  gpu_name: "OpenAI Relay Mock (Featherless)",
};

export async function launchTestServer() {
  const state = {};
  const reset = () =>
    Object.assign(state, {
      streams: [],
      vouchers: [],
      challenges: [],
      toppedUp: [],
      disputeBundleRequests: [],
      omitLayerProofs: false,
      bundles: new Map(),
      stopped: new Set(),
      channelKeys: new Map(),
      verifiedV2Vouchers: 0,
      reply: "Test answer",
      delay: 0,
      wrongHash: false,
      topUpNotFound: false,
      contextExceeded: false,
      maxNewTokensCap: undefined,
      voucherVersion: undefined,
      networkPassphrase: undefined,
      networkIdHexOverride: undefined,
      providerAddress: undefined,
      bedrockUnilateralV2: false,
      price: 1000,
      model: { ...SLOT_3_MODEL },
      slot4Price: 1500,
      bedrockModels: BEDROCK_RELAY_MODELS.map((m) => ({ ...m })),
      freeRelayModels: FREE_RELAY_MODELS.map((m) => ({ ...m })),
      freeGuestUsedByModel: {},
      freeWalletUsedByModel: {},
      verifiedFreeWalletProofs: 0,
      freeStreams: [],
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
            if (pathname.startsWith("/bedrock/api/") || pathname === "/bedrock/v1/models") {
              respond(
                pathname.slice(8),
                req,
                res,
                BEDROCK_RELAY_MODEL,
                state.bedrockModels[0].price_per_token_stroops,
                state.bedrockModels[0].price_per_token_stroops,
                true,
              ).catch((e) => res.destroy(e));
              return;
            }
            if (pathname.startsWith("/free-relay/api/") || pathname === "/free-relay/v1/models") {
              respondFreeRelay(pathname.slice(11), req, res).catch((e) => res.destroy(e));
              return;
            }
            if (!pathname.startsWith("/api/")) return next();
            respond(pathname, req, res, state.model, 1000, state.price, false).catch((e) =>
              res.destroy(e),
            );
          });
        },
      },
    ],
  });
  const { DEFAULT_CONTRACT_CONFIG: config } = await vite.ssrLoadModule("/src/config/contracts.ts");
  const { buildVoucherPreimageV2 } = await vite.ssrLoadModule("/src/lib/mpp.ts");
  await vite.listen();
  const origin = "http://127.0.0.1:" + vite.httpServer.address().port;

  function protocolAdvertisements(isRelay) {
    const activeVersion =
      state.voucherVersion !== undefined
        ? state.voucherVersion
        : isRelay && state.bedrockUnilateralV2
          ? 2
          : undefined;
    const passphrase = state.networkPassphrase ?? config.networkPassphrase;
    const networkIdHex = state.networkIdHexOverride ?? hash(passphrase);
    return {
      ...(activeVersion !== undefined
        ? {
            voucher_version: activeVersion,
            network_passphrase: passphrase,
            network_id_hex: networkIdHex,
          }
        : {}),
      ...(isRelay && state.bedrockUnilateralV2
        ? {
            channel_tier: "unverified_relay",
            settlement_mode: "unilateral_relay_v2",
          }
        : {}),
      ...(state.providerAddress !== undefined
        ? { provider_address: state.providerAddress }
        : {}),
    };
  }

  async function respondFreeRelay(path, req, res) {
    let body = "";
    for await (const chunk of req) body += chunk;
    const p = JSON.parse(body || "{}");
    const json = (value, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const today = new Date().toISOString().slice(0, 10);
    const verifyWallet = (payload) => {
      const pkHex = payload.free_wallet_pk_hex;
      const sigHex = payload.free_wallet_sig_hex;
      const day = payload.free_wallet_day;
      if (!pkHex && !sigHex && !day) return null;
      if (day !== today) return false;
      const preimage = Buffer.concat([
        Buffer.from("STARCAST_FREE_QUOTA_V1\0", "utf8"),
        Buffer.from(pkHex, "hex"),
        Buffer.from(day, "ascii"),
      ]);
      const pubKey = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pkHex, "hex")]),
        format: "der",
        type: "spki",
      });
      const ok = ed25519Verify(null, preimage, pubKey, Buffer.from(sigHex, "hex"));
      if (ok) state.verifiedFreeWalletProofs++;
      return ok ? pkHex : false;
    };
    const resolveFreeSpec = (modelId) =>
      state.freeRelayModels.find((m) => m.id === modelId || m.alias === modelId) ??
      state.freeRelayModels[0];
    const quotaSnap = (walletUnlocked, spec) => {
      const gUsed = state.freeGuestUsedByModel[spec.id] ?? 0;
      const wUsed = state.freeWalletUsedByModel[spec.id] ?? 0;
      const gLim = spec.guest_daily_turns;
      const wLim = spec.wallet_daily_turns;
      return {
        enabled: true,
        utc_day: today,
        model_id: spec.id,
        mode: walletUnlocked ? "wallet" : "guest",
        wallet_unlocked: walletUnlocked,
        turns_used: walletUnlocked ? wUsed : gUsed,
        turns_limit: walletUnlocked ? wLim : gLim,
        turns_remaining: walletUnlocked ? Math.max(0, wLim - wUsed) : Math.max(0, gLim - gUsed),
        max_tokens: walletUnlocked ? spec.wallet_max_tokens : spec.guest_max_tokens,
        guest_turns_used: gUsed,
        guest_turns_limit: gLim,
        guest_turns_remaining: Math.max(0, gLim - gUsed),
        guest_max_tokens: spec.guest_max_tokens,
        wallet_turns_used: wUsed,
        wallet_turns_limit: wLim,
        wallet_turns_remaining: Math.max(0, wLim - wUsed),
        wallet_max_tokens: spec.wallet_max_tokens,
        turnstile_required: false,
        identity_cap_reached: false,
        global_cap_reached: false,
      };
    };
    if (path === "/v1/models") {
      return json({
        object: "list",
        data: state.freeRelayModels.map((m) => ({
          id: m.id,
          object: "model",
          owned_by: `starcast-relay-${m.provider.toLowerCase()}`,
          starcast: { ...m },
        })),
      });
    }
    if (path === "/api/opml/health") return json({ ready: true });
    if (path === "/api/mpp/info") {
      const defSpec = state.freeRelayModels[0];
      return json({
        ready: true,
        mock_mode: true,
        price_per_token_stroops: defSpec.price_per_token_stroops,
        models: state.freeRelayModels,
        free_tier: {
          enabled: true,
          per_model_quotas: true,
          guest_daily_turns: defSpec.guest_daily_turns,
          guest_max_tokens: defSpec.guest_max_tokens,
          wallet_daily_turns: defSpec.wallet_daily_turns,
          wallet_max_tokens: defSpec.wallet_max_tokens,
          turnstile_required: false,
          global_cap_reached: false,
        },
        ...FREE_RELAY_MODEL,
        ...protocolAdvertisements(true),
      });
    }
    if (path === "/api/mpp/free/quota") {
      const spec = resolveFreeSpec(p.model);
      const walletPk = verifyWallet(p);
      if (walletPk === false) return json({ detail: "Invalid wallet proof" }, 401);
      return json(quotaSnap(Boolean(walletPk), spec));
    }
    if (path === "/api/mpp/stream" && p.free_tier && p.channel_id === undefined) {
      const spec = resolveFreeSpec(p.model);
      const walletPk = verifyWallet(p);
      if (walletPk === false) return json({ detail: "Invalid wallet proof" }, 401);
      const isWallet = Boolean(walletPk);
      const gUsed = state.freeGuestUsedByModel[spec.id] ?? 0;
      const wUsed = state.freeWalletUsedByModel[spec.id] ?? 0;
      if (isWallet && wUsed >= spec.wallet_daily_turns) {
        return json(
          {
            error: "free_wallet_quota_exceeded",
            error_code: "free_wallet_quota_exceeded",
            detail: `Free wallet daily limit reached (${spec.wallet_daily_turns} turns/day).`,
            free_quota: quotaSnap(true, spec),
            mpp_challenge: {
              channel_contract_id: config.mppChannelId,
              opml_judge_id: config.opmlJudgeId,
              price_per_token_stroops: spec.price_per_token_stroops,
              ...FREE_RELAY_MODEL,
              model_id: spec.id,
              ...protocolAdvertisements(true),
            },
          },
          402,
        );
      }
      if (!isWallet && gUsed >= spec.guest_daily_turns) {
        return json(
          {
            error: "free_guest_quota_exceeded",
            error_code: "free_guest_quota_exceeded",
            detail: `Free guest daily limit reached (${spec.guest_daily_turns} turns/day).`,
            free_quota: quotaSnap(false, spec),
            mpp_challenge: {
              channel_contract_id: config.mppChannelId,
              opml_judge_id: config.opmlJudgeId,
              price_per_token_stroops: spec.price_per_token_stroops,
              ...FREE_RELAY_MODEL,
              model_id: spec.id,
              ...protocolAdvertisements(true),
            },
          },
          402,
        );
      }
      if (isWallet) state.freeWalletUsedByModel[spec.id] = wUsed + 1;
      else state.freeGuestUsedByModel[spec.id] = gUsed + 1;
      state.freeStreams.push({ ...p, model: spec.id, mode: isWallet ? "wallet" : "guest" });
      const snap = quotaSnap(isWallet, spec);
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      const stream_id = "free-" + state.freeStreams.length;
      const emit = (event, data) =>
        res.write("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n");
      const meta = {
        ...FREE_RELAY_MODEL,
        model_id: spec.id,
        stream_id,
        channel_id: 0,
        turn_index: state.freeStreams.length,
        prior_channel_tokens: 0,
        price_per_token_stroops: 0,
        deposit_stroops: 0,
        voucher_cadence_tokens: 8,
        strict_vouchers: false,
        max_new_tokens: p.max_new_tokens ?? 512,
        simulate_fraud: false,
        free_tier: true,
        free_tier_mode: isWallet ? "wallet" : "guest",
        free_quota: snap,
        is_abliterated: spec.is_abliterated,
      };
      emit("meta", meta);
      const replyText = `${spec.display_name}: ${state.reply}`;
      const tokens = replyText.match(/\S+\s*|\s+/g) ?? [];
      let full_text = "";
      let turn_tokens = 0;
      for (const token_text of tokens) {
        full_text += token_text;
        turn_tokens++;
        emit("token", {
          stream_id,
          seq: turn_tokens,
          token_text,
          turn_tokens,
          cumulative_tokens: turn_tokens,
          cumulative_amount_stroops: 0,
          elapsed_ms: turn_tokens * 10,
          in_think: false,
          needs_voucher: false,
        });
      }
      emit("receipt", {
        ...meta,
        full_text: full_text.trim(),
        think_text: "",
        answer_text: full_text.trim(),
        turn_tokens,
        tokens_streamed: turn_tokens,
        channel_cumulative_tokens: turn_tokens,
        turn_amount_stroops: 0,
        cumulative_amount_stroops: 0,
        channel_cumulative_amount_stroops: 0,
        layer_hashes: [],
        tok_per_sec: 80,
        stopped: false,
        bait_and_switch_tampered: false,
        tampered_layer: null,
        tampered_row: null,
        fraud_delta_q10: 0,
        prompt_hash: hash(p.messages.at(-1).content),
        trace_root: hash(stream_id),
        response_hash: hash(full_text.trim()),
      });
      res.end();
      return;
    }
    return respond(
      path,
      req,
      res,
      FREE_RELAY_MODEL,
      state.freeRelayModels[0].price_per_token_stroops,
      state.freeRelayModels[0].price_per_token_stroops,
      true,
    );
  }

  async function respond(path, req, res, activeModel, infoPrice, challengePrice, isRelay = false) {
    let body = "";
    for await (const chunk of req) body += chunk;
    const p = JSON.parse(body || "{}");
    const json = (value, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const proto = protocolAdvertisements(isRelay);
    if (path === "/v1/models" && isRelay) {
      return json({
        object: "list",
        data: state.bedrockModels.map((m) => ({
          id: m.id,
          object: "model",
          owned_by: `starcast-bedrock-${m.provider}`,
          starcast: {
            bedrock_model_id: m.bedrock_model_id,
            bedrock_region: m.region,
            max_context_tokens: m.max_context_tokens,
            max_output_tokens: m.max_output_tokens,
            supports_tools: m.supports_tools,
            supports_prompt_caching: m.supports_prompt_caching,
            price_per_token_stroops: m.price_per_token_stroops,
            verification_mode: m.verification_mode,
          },
        })),
      });
    }
    if (path === "/api/opml/health") return json({ ready: true });
    if (path === "/api/mpp/info")
      return json({
        ready: true,
        mock_mode: true,
        price_per_token_stroops: infoPrice,
        ...(state.maxNewTokensCap ? { max_new_tokens_cap: state.maxNewTokensCap } : {}),
        ...(isRelay ? { models: state.bedrockModels } : {}),
        ...activeModel,
        ...proto,
      });
    if (path === "/api/mpp/dispute-bundle" && req.method === "POST") {
      const streamId = String(p.stream_id ?? "");
      state.disputeBundleRequests.push({ method: req.method, path, stream_id: streamId });
      const bundle = state.bundles.get(streamId);
      if (!bundle) return json({ detail: "Dispute bundle not found" }, 404);
      return json(bundle);
    }
    if (path.startsWith("/api/mpp/dispute-bundle/")) {
      const streamId = path.split("/").at(-1);
      state.disputeBundleRequests.push({ method: req.method, path, stream_id: streamId });
      return json(state.bundles.get(streamId));
    }
    if (path.endsWith("/stop")) {
      state.stopped.add(path.split("/").at(-2));
      return json({ ok: true });
    }
    if (path === "/api/mpp/channel/topup") {
      state.toppedUp.push(p);
      if (state.topUpNotFound) {
        return json({ detail: "Channel not found in memory" }, 404);
      }
      const current = state.vouchers.filter((v) => v.channel_id === p.channel_id).at(-1);
      return json({
        ok: true,
        channel_id: p.channel_id,
        deposit_stroops: p.new_deposit_stroops,
        remaining_stroops: p.new_deposit_stroops - (current?.cumulative_amount_stroops ?? 0),
      });
    }
    if (path === "/api/mpp/voucher") {
      if (proto.voucher_version === 2) {
        const pkHex = state.channelKeys.get(p.channel_id);
        if (!pkHex) {
          return json({ detail: "Unknown channel public key for v2 verification" }, 401);
        }
        const preimage = buildVoucherPreimageV2({
          networkPassphrase: proto.network_passphrase,
          channelContractId: config.mppChannelId,
          channelId: BigInt(p.channel_id),
          voucherSeq: BigInt(p.voucher_seq),
          cumulativeTokens: BigInt(p.cumulative_tokens),
          cumulativeAmountStroops: BigInt(p.cumulative_amount_stroops),
          traceRootHex: p.trace_root_hex,
          responseHashHex: p.response_hash_hex,
        });
        const pubKey = createPublicKey({
          key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pkHex, "hex")]),
          format: "der",
          type: "spki",
        });
        const valid = ed25519Verify(
          null,
          Buffer.from(preimage),
          pubKey,
          Buffer.from(p.client_sig_hex, "hex"),
        );
        if (!valid) {
          return json({ detail: "Invalid v2 (184-byte BTSR_MPP_VOUCH_2) Ed25519 signature" }, 401);
        }
        state.verifiedV2Vouchers++;
      }
      state.vouchers.push(p);
      return json({
        ...p,
        verified_ed25519: true,
        ok: true,
        is_final_settlement_voucher: p.trace_root_hex !== "0".repeat(64),
      });
    }
    if (path !== "/api/mpp/stream") return json({}, 404);
    const relaySpec = isRelay
      ? (state.bedrockModels.find((m) => m.id === p.model || m.alias === p.model) ??
        state.bedrockModels[0])
      : null;
    const effectiveModel = relaySpec
      ? {
          ...activeModel,
          model_id: relaySpec.id,
          bedrock_model_id: relaySpec.bedrock_model_id,
          bedrock_region: relaySpec.region,
        }
      : activeModel;
    const effectiveChallengePrice = relaySpec ? relaySpec.price_per_token_stroops : challengePrice;
    if (p.channel_id === undefined) {
      state.challenges.push(p);
      res.setHeader("WWW-Authenticate", "MPP fixture");
      return json(
        {
          mpp_challenge: {
            channel_contract_id: config.mppChannelId,
            opml_judge_id: config.opmlJudgeId,
            price_per_token_stroops: effectiveChallengePrice,
            ...effectiveModel,
            ...proto,
          },
        },
        402,
      );
    }

    if (state.contextExceeded) {
      return json(
        {
          error: "context_length_exceeded",
          detail: "Prompt length (9000 tokens) exceeds max_model_len (8192).",
          prompt_tokens: 9000,
          max_model_len: 8192,
        },
        400,
      );
    }

    if (p.channel_id !== undefined && p.client_ed25519_pk_hex) {
      state.channelKeys.set(p.channel_id, p.client_ed25519_pk_hex);
    }
    state.streams.push(p);
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    const stream_id = "fixture-" + state.streams.length;
    const prior = p.expected_prior_channel_tokens;
    const meta = {
      ...effectiveModel,
      stream_id,
      channel_id: p.channel_id,
      turn_index: state.streams.filter((s) => s.channel_id === p.channel_id).length,
      price_per_token_stroops: p.price_per_token_stroops,
      deposit_stroops: p.deposit_stroops,
      prior_channel_tokens: prior,
      simulate_fraud: isRelay ? false : p.simulate_fraud,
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
    const layerCount = isRelay ? 0 : (activeModel.num_layers ?? 48);
    const layer_hashes = Array.from({ length: layerCount }, (_, i) => hash(String(i)));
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
      bait_and_switch_tampered: isRelay ? false : p.simulate_fraud,
      // The live gateway reports the audited coordinates even for honest replies.
      tampered_layer: p.fraud_layer,
      tampered_row: p.fraud_row,
      prompt_hash: hash(p.messages.at(-1).content),
      trace_root: hash(stream_id),
      response_hash: hash(state.wrongHash ? "wrong" : full_text.trim()),
    };
    if (!isRelay && p.simulate_fraud) {
      state.bundles.set(stream_id, {
        ...receipt,
        tampered: true,
        worker_trace_root: receipt.trace_root,
        worker_layer_hashes: layer_hashes,
        honest_layer_hashes: layer_hashes.map((h, i) =>
          i < p.fraud_layer ? h : hash("other" + i),
        ),
        ...(state.omitLayerProofs
          ? {}
          : { worker_layer_proofs: layer_hashes.map((h) => Array(6).fill(h)) }),
        fraud_proof: { layer_idx: p.fraud_layer, row_idx: p.fraud_row },
      });
    }
    emit("receipt", receipt);
    res.end();
  }
  return {
    origin,
    state,
    reset,
    loadModule: (id) => vite.ssrLoadModule(id),
    close: () => vite.close(),
  };
}
