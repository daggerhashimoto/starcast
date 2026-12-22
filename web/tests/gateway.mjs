import { createHash, createPublicKey, verify as ed25519Verify } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "vite";
import { answer, Refusal, vaultFixture } from "./vault.mjs";

const hash = (text) => createHash("sha256").update(text).digest("hex");
/** Circle's Testnet USDC contract, which the app pays in by default. */
export const USDC_TOKEN = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
/** The native XLM contract that hosts from before the move to USDC charged in. */
export const XLM_TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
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
    supports_reasoning_effort: true,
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
    supports_reasoning_effort: true,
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

export async function launchTestServer() {
  const state = {};
  let vault;
  const reset = () => {
    vault?.reset();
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
      thinking: "",
      delay: 0,
      // Most tokens the host sends before it needs a voucher, when that is fewer than the app asks for.
      cadence: Infinity,
      dropAfter: undefined,
      zeroTrace: false,
      wrongHash: false,
      topUpNotFound: false,
      contextExceeded: false,
      maxNewTokensCap: undefined,
      voucherVersion: undefined,
      networkPassphrase: undefined,
      networkIdHexOverride: undefined,
      providerAddress: undefined,
      // A live host checks deposits on chain; a simulated one takes any channel.
      live: false,
      bedrockUnilateralV2: false,
      price: 1000,
      // The token hosts advertise; null leaves `token_contract_id` out, like an older host.
      token: USDC_TOKEN,
      model: { ...SLOT_3_MODEL },
      slot4Price: 1500,
      bedrockModels: BEDROCK_RELAY_MODELS.map((m) => ({ ...m })),
    });
  };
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
            if (pathname.startsWith("/fixture/") || pathname.startsWith("/api/vault/")) {
              vaultRequest(pathname, req, res).catch((e) => res.destroy(e));
              return;
            }
            if (pathname.startsWith("/slot4/api/")) {
              respond(
                pathname.slice(6),
                req,
                res,
                SLOT_4_MODEL,
                state.slot4Price,
                state.slot4Price,
                false,
                "/slot4",
              ).catch((e) => res.destroy(e));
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
                "/bedrock",
              ).catch((e) => res.destroy(e));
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
  vault = vaultFixture({ config, lib: await vite.ssrLoadModule("/src/lib/vault.ts") });
  state.vault = vault.state;
  await vite.listen();
  const origin = "http://127.0.0.1:" + vite.httpServer.address().port;

  async function read(req) {
    let body = "";
    for await (const chunk of req) body += chunk;
    return body;
  }

  /** `/fixture/vaults` is how the simulated contract in the page tells the Coordinator its state. */
  async function vaultRequest(path, req, res) {
    const body = await read(req);
    if (path === "/fixture/vaults") {
      const { ledger, vaults, claims } = JSON.parse(body);
      vault.state.ledger = ledger;
      vault.state.vaults = new Map(vaults.map((v) => [v.id, v]));
      for (const lease of vault.state.leases)
        lease.claimed = claims.includes(`${lease.vault_id}:${lease.provider}:${lease.lease_id}`);
      return res.end("{}");
    }
    if (path === "/fixture/router") return res.end(JSON.stringify(vault.routerKeys()));
    return vault.coordinator(req, res, path, body);
  }

  function protocolAdvertisements(isRelay, name) {
    const activeVersion =
      state.voucherVersion !== undefined
        ? state.voucherVersion
        : isRelay && state.bedrockUnilateralV2
          ? 2
          : undefined;
    const passphrase = state.networkPassphrase ?? config.networkPassphrase;
    const networkIdHex = state.networkIdHexOverride ?? hash(passphrase);
    return {
      ...(state.token !== null ? { token_contract_id: state.token, asset_code: "USDC" } : {}),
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
      ...vault.advertise(name),
    };
  }

  async function respond(
    path,
    req,
    res,
    activeModel,
    infoPrice,
    challengePrice,
    isRelay = false,
    name = "",
  ) {
    const body = await read(req);
    if (vault.state.hosts[name].offline) return res.destroy();
    const p = JSON.parse(body || "{}");
    const json = (value, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const proto = protocolAdvertisements(isRelay, name);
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
            supports_reasoning_effort: m.supports_reasoning_effort,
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
        mock_mode: !state.live,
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
    if (path === "/api/mpp/lease/release")
      return answer(res, () => vault.release(name, req, path, body));
    if (path === "/api/mpp/voucher" && p.vault_id !== undefined)
      return answer(res, () => vault.voucher(name, p, activeModel.model_slot));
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
    if (p.channel_id === undefined && !p.vault_lease) {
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

    let lease;
    if (p.vault_lease) {
      try {
        if (p.price_per_token_stroops < (relaySpec?.price_per_token_stroops ?? challengePrice))
          throw new Refusal(400, "price_below_minimum", { detail: "Offer refused." });
        lease = await vault.begin(name, p, isRelay);
      } catch (error) {
        return answer(res, () => Promise.reject(error));
      }
    }
    if (p.channel_id !== undefined && p.client_ed25519_pk_hex) {
      state.channelKeys.set(p.channel_id, p.client_ed25519_pk_hex);
    }
    state.streams.push(p);
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    const stream_id = "fixture-" + state.streams.length;
    const prior = lease ? 0 : p.expected_prior_channel_tokens;
    const meta = {
      ...effectiveModel,
      stream_id,
      ...(lease
        ? lease.meta
        : {
            channel_id: p.channel_id,
            turn_index: state.streams.filter((s) => s.channel_id === p.channel_id).length,
            deposit_stroops: p.deposit_stroops,
            prior_channel_tokens: prior,
          }),
      price_per_token_stroops: p.price_per_token_stroops,
      simulate_fraud: isRelay ? false : p.simulate_fraud,
      voucher_cadence_tokens: Math.min(p.voucher_cadence_tokens, state.cadence),
      max_new_tokens: p.max_new_tokens,
    };
    const emit = (event, data) =>
      res.write("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n");
    emit("meta", meta);
    let full_text = "",
      think_text = "",
      answer_text = "",
      turn_tokens = 0;
    const price = p.price_per_token_stroops;
    const limit = Math.min(
      p.max_new_tokens,
      lease ? lease.limit : p.deposit_stroops / price - prior,
    );
    if (lease) res.on("close", () => (lease.lease.busy = false));
    const thinkTokens = state.thinking ? (state.thinking.match(/\S+\s*|\s+/g) ?? []) : [];
    const answerTokens = state.reply.match(/\S+\s*|\s+/g) ?? [];
    const streamItems = [
      ...thinkTokens.map((t) => ({ token_text: t, in_think: true })),
      ...answerTokens.map((t) => ({ token_text: t, in_think: false })),
    ];
    for (const { token_text, in_think } of streamItems.slice(0, limit)) {
      if (res.destroyed) return;
      if (state.stopped.has(stream_id)) break;
      if (turn_tokens === state.dropAfter) {
        await new Promise((r) => setTimeout(r, 50)); // Let the page receive what was sent.
        return res.destroy();
      }
      full_text += token_text;
      if (in_think) think_text += token_text;
      else answer_text += token_text;
      turn_tokens++;
      const cumulative_tokens = prior + turn_tokens;
      emit("token", {
        stream_id,
        turn_tokens,
        token_text,
        in_think,
        ...(lease
          ? lease.bill(price)
          : { cumulative_tokens, cumulative_amount_stroops: cumulative_tokens * price }),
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
      ...(state.thinking ? { think_text: think_text.trim(), answer_text: answer_text.trim() } : {}),
      turn_tokens,
      layer_hashes,
      tok_per_sec: 66.67,
      stopped: state.stopped.has(stream_id),
      turn_amount_stroops: turn_tokens * price,
      ...(lease
        ? lease.totals()
        : {
            cumulative_amount_stroops: total * price,
            channel_cumulative_amount_stroops: total * price,
            channel_cumulative_tokens: total,
          }),
      tokens_streamed: total,
      bait_and_switch_tampered: isRelay ? false : p.simulate_fraud,
      // The live gateway reports the audited coordinates even for honest replies.
      tampered_layer: p.fraud_layer,
      tampered_row: p.fraud_row,
      prompt_hash: hash(p.messages.at(-1).content),
      trace_root: state.zeroTrace ? "0".repeat(64) : hash(stream_id),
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
    if (lease) lease.lease.busy = false;
    emit("receipt", receipt);
    res.end();
  }
  return {
    origin,
    state,
    reset,
    vault,
    loadModule: (id) => vite.ssrLoadModule(id),
    close: () => vite.close(),
  };
}
