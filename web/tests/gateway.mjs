import { createHash, createPublicKey, verify as ed25519Verify } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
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

/** Rates that fit claude-sonnet-4-6's 2500 units a token: a relay with a final charge publishes them. */
export const USAGE_RATES = {
  input_stroops_per_1m: 500_000_000,
  cache_read_stroops_per_1m: 50_000_000,
  cache_write_stroops_per_1m: 625_000_000,
  output_stroops_per_1m: 2_500_000_000,
  long_prompt: null,
};

/** The signed headers a relay asks of a channel request that agrees to a charge. */
function keyProblem(headers, p, key_hex) {
  const at = headers["x-mpp-timestamp"],
    signature = headers["x-mpp-signature"],
    pk = headers["x-mpp-client-pk"];
  if (!at || !signature || !pk) return 400;
  const preimage = Buffer.alloc(32);
  preimage.write("BTSR_MPP_STATUS1", "ascii");
  preimage.writeBigUInt64BE(BigInt(p.channel_id), 16);
  preimage.writeBigUInt64BE(BigInt(at), 24);
  const key = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(key_hex, "hex")]),
    format: "der",
    type: "spki",
  });
  if (
    pk !== key_hex ||
    Math.abs(Date.now() / 1000 - Number(at)) > 300 ||
    !ed25519Verify(null, preimage, key, Buffer.from(signature, "hex"))
  )
    return 401;
}

/** The charge as docs/SPEC.md defines it, worked out here without the app's code. */
function finalCharge(rates, price, usage, limit, streamed, room) {
  const input = usage.input_tokens + usage.cache_read_tokens + usage.cache_write_tokens;
  const long = !!rates.long_prompt && input > rates.long_prompt.over_tokens;
  const tier = long ? rates.long_prompt : rates;
  const cost = Math.ceil(
    (usage.input_tokens * tier.input_stroops_per_1m +
      usage.cache_read_tokens * tier.cache_read_stroops_per_1m +
      usage.cache_write_tokens * tier.cache_write_stroops_per_1m +
      Math.min(usage.output_tokens, limit) * tier.output_stroops_per_1m) /
      1_000_000,
  );
  const units = Math.min(Math.max(0, Math.ceil((cost - streamed * price) / price)), room);
  return { long, cost, units };
}

/**
 * A charged reply the relay is still producing or, once its buyer has `left`, still closing. Until it
 * is `closed`, new requests from its key and requests for its receipt wait.
 */
function runningReply(key, { channel_id, vault_lease }) {
  const reply = { key, channelId: channel_id, leaseId: vault_lease?.lease_id, left: false };
  reply.gone = new Promise((resolve) => {
    reply.leave = () => {
      reply.left = true;
      resolve();
    };
  });
  reply.closed = new Promise((resolve) => (reply.close = resolve));
  return reply;
}

/** The relay keeps room for the input before it starts, then limits the reply to what is left. */
function affordableTokens(rates, p, price, remaining) {
  const json = JSON.stringify({ messages: p.messages, tools: [] });
  const tokens = Math.ceil(Buffer.byteLength(json) / 3);
  const tier = rates.long_prompt && tokens > rates.long_prompt.over_tokens ? rates.long_prompt : rates;
  const reserve = Math.ceil(
    (tokens * Math.max(tier.input_stroops_per_1m, tier.cache_write_stroops_per_1m)) / 1_000_000,
  );
  const unit = Math.max(price * 1_000_000, tier.output_stroops_per_1m);
  return Math.floor(((remaining - reserve) * 1_000_000) / unit);
}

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

const FREE_FIELDS = [
  "free_tier_enabled",
  "guest_daily_turns",
  "guest_max_tokens",
  "wallet_daily_turns",
  "wallet_max_tokens",
];
const freeFields = (model) =>
  Object.fromEntries(FREE_FIELDS.filter((f) => f in model).map((f) => [f, model[f]]));

/** Who a free request is counted as. The proof is put together from docs/SPEC.md, not the app's code. */
function freeCaller({ free_wallet_pk_hex: pk, free_wallet_sig_hex: signature, free_wallet_day: day }) {
  const today = new Date().toISOString().slice(0, 10);
  if (!pk && !signature && !day) return { day: today, mode: "guest", key: "guest" };
  if (!/^[0-9a-f]{64}$/.test(pk) || !/^[0-9a-f]{128}$/.test(signature)) return undefined;
  const raw = Buffer.from(pk, "hex");
  const preimage = Buffer.concat([Buffer.from("STARCAST_FREE_QUOTA_V1\0"), raw, Buffer.from(day)]);
  const key = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
  if (
    day !== today ||
    preimage.length !== 65 ||
    !ed25519Verify(null, preimage, key, Buffer.from(signature, "hex"))
  )
    return undefined;
  return { day: today, mode: "wallet", key: pk };
}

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
      /** By id: a channel's replies, what they delivered, and the last voucher taken on it. */
      channels: new Map(),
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
      /** A relay's root is a hash of its list of models. */
      catalogRoot: BEDROCK_RELAY_MODEL.weights_root,
      // The relay's MPP_FINAL_CHARGE: "off", "optional" or "required".
      finalCharge: "off",
      // What the provider reports, besides the streamed pieces.
      usage: {
        input_tokens: 200,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        hidden_thinking_tokens: 0,
      },
      // A way to cheat: "meta", "input", "output", "rates", "units", "totals", "verified" or "unasked".
      cheat: undefined,
      // A charged reply goes quiet after this many pieces, until its buyer leaves.
      pauseAfter: undefined,
      // A promise: how long the provider goes on after the buyer of a charged reply has left.
      closing: null,
      // That provider takes longer than the relay waits for it, so there is no charge.
      outlasts: false,
      running: new Map(),
      // The connection of a charged reply breaks before any of it arrives. The relay stops writing.
      loseAnswer: false,
      // Cut the connection where the receipt would arrive.
      loseReceipt: false,
      // Lose the next reply's last piece and receipt: the relay stored both before sending them.
      cutLastPiece: false,
      // How many requests for a lost receipt fail first.
      receiptDown: 0,
      // Cheats in a receipt: a piece count, or another text.
      inflate: 0,
      rewrite: null,
      // A charge owed for a reply nobody here knows about.
      strayDebt: false,
      // A promise: the relay finishes and charges, and the reader waits one piece short of the end.
      hold: null,
      // For each stream request, whether it carried the signed headers.
      signed: [],
      refused: [],
      receipts: new Map(),
      receiptRequests: [],
      // Replies with a charge, the keys that owe one, and the final voucher each charge got.
      charges: new Map(),
      /** By reply. The one that has waited longest is asked for first. */
      owing: new Map(),
      // What a relay with free replies says about them. A model takes part with its own limits.
      freeTier: null,
      // Automatic model-driven web search config for free replies on the `/bedrock` relay fixture.
      webSearch: null,
      webSearchUsed: new Map(),
      // Boolean or `(reqBody) => boolean`: whether the mock model calls `web_search` on this turn.
      webSearchTrigger: false,
      // Optional Pass 1 thinking or preamble text emitted BEFORE `event: status {"stage":"searching"}`.
      webSearchPreThinking: "",
      webSearchPreAnswer: "",
      // Optional sequence of structured `event: status` frames (`planning`/`searching`/`reading`/etc.).
      webSearchStatuses: null,
      // Optional hop-2 `{ statuses?, sources, delay? }` simulating 2-hop `[1..N] -> [1..M]` expansion.
      webSearchHop2: null,
      webSearchSources: [
        {
          index: 1,
          title: "Stellar Protocol 30 Docs",
          url: "https://developers.stellar.org/docs",
          domain: "developers.stellar.org",
          published_at: "2026-12-01",
        },
      ],
      webSearchError: undefined,
      webSearchDelay: 0,
      /** By model and person: how many of today's free replies are used. */
      freeUsed: new Map(),
      freeStreams: [],
      freeQuotaRequests: [],
      // Refuses the next free message with this code.
      freeRefusal: undefined,
      /** The error that the next free reply ends with before its first word. */
      freeOutage: undefined,
      // Charges a finished reply again from `usage` as it now stands.
      rebills: new Map(),
      // Gives the next replies this stream id, as only a dishonest relay would.
      reuse: undefined,
      settled: [],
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
              const primary = state.bedrockModels[0];
              respond(
                pathname.slice(8),
                req,
                res,
                {
                  ...BEDROCK_RELAY_MODEL,
                  model_id: primary.id,
                  bedrock_model_id: primary.bedrock_model_id ?? BEDROCK_RELAY_MODEL.bedrock_model_id,
                  bedrock_region: primary.region ?? BEDROCK_RELAY_MODEL.bedrock_region,
                  weights_root: state.catalogRoot,
                },
                primary.price_per_token_stroops,
                primary.price_per_token_stroops,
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
            ...(m.display_name ? { display_name: m.display_name } : {}),
            ...(m.is_abliterated !== undefined ? { is_abliterated: m.is_abliterated } : {}),
            ...(m.usage_rates ? { usage_rates: m.usage_rates } : {}),
            ...freeFields(m),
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
        ...(isRelay && state.freeTier ? { free_tier: state.freeTier } : {}),
        ...(isRelay && state.webSearch
          ? {
              web_search: {
                enabled: !!state.webSearch.enabled,
                mode: state.webSearch.enabled ? "tool" : "off",
                provider_name: state.webSearch.provider_name ?? "",
                privacy_url: state.webSearch.privacy_url ?? "",
                max_results: state.webSearch.max_results ?? 5,
              },
            }
          : {}),
        ...(isRelay && state.finalCharge !== "off" ? { final_charge: state.finalCharge } : {}),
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
      const id = path.split("/").at(-2);
      state.stopped.add(id);
      state.running.get(id)?.leave();
      return json({ ok: true });
    }
    if (path === "/api/mpp/channel/topup") {
      state.toppedUp.push(p);
      if (state.topUpNotFound) {
        return json({ detail: "Channel not found in memory" }, 404);
      }
      const current = state.vouchers.filter((v) => v.channel_id === p.channel_id).at(-1);
      // It counts what it delivered, signed for or not.
      const last = [...state.receipts.values()].filter((r) => r.channel_id === p.channel_id).at(-1);
      const delivered = Math.max(
        current?.cumulative_amount_stroops ?? 0,
        state.charges.get(last?.stream_id)?.streamed ?? 0,
      );
      return json({
        ok: true,
        channel_id: p.channel_id,
        deposit_stroops: p.new_deposit_stroops,
        remaining_stroops: p.new_deposit_stroops - delivered,
      });
    }
    if (path === "/api/mpp/lease/release")
      return answer(res, async () => {
        const released = await vault.release(name, req, path, body);
        const reply = [...state.running.values()].find((r) => r.leaseId === p.lease_id);
        if (!reply) return released;
        reply.leave();
        throw new Refusal(409, "lease_busy");
      });
    if (path === "/api/mpp/receipt" && req.method === "POST") {
      state.receiptRequests.push(p.stream_id);
      if (state.receiptDown > 0) {
        state.receiptDown--;
        return json({ detail: "Try again later." }, 503);
      }
      // Whoever asks has lost the reply, even if its connection still looks open.
      const running = state.running.get(p.stream_id);
      running?.leave();
      await running?.closed;
      const receipt = state.receipts.get(p.stream_id);
      return receipt ? json(receipt) : json({ detail: "No receipt for this stream." }, 404);
    }
    // A final voucher pays a charge with the full total, or declines it with the streamed one.
    const charge = state.charges.get(p.stream_id);
    const settles = path === "/api/mpp/voucher" && charge && p.trace_root_hex !== "0".repeat(64);
    if (settles && ![charge.full, charge.streamed].includes(p.cumulative_amount_stroops))
      return json({ detail: "Final voucher cumulative amount does not match the receipt" }, 400);
    const settle = () => {
      const paid = p.cumulative_amount_stroops === charge.full;
      if (paid) state.owing.delete(p.stream_id);
      state.settled.push({
        stream_id: p.stream_id,
        total: paid ? "full" : "streamed",
        amount: p.cumulative_amount_stroops,
      });
    };
    if (path === "/api/mpp/voucher" && p.vault_id !== undefined)
      return answer(res, async () => {
        const ack = await vault.voucher(name, p, activeModel.model_slot);
        if (settles) settle();
        return ack;
      });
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
      const refused = refuseVoucher(p);
      if (refused) return json({ detail: refused[1] }, refused[0]);
      if (settles) settle();
      state.vouchers.push(p);
      return json({
        ...p,
        verified_ed25519: true,
        ok: true,
        is_final_settlement_voucher: p.trace_root_hex !== "0".repeat(64),
      });
    }
    const relaySpec = isRelay
      ? (state.bedrockModels.find((m) => m.id === p.model || m.alias === p.model) ??
        state.bedrockModels[0])
      : null;
    if (path === "/api/mpp/free/quota" && isRelay) {
      state.freeQuotaRequests.push(p);
      const caller = freeCaller(p);
      if (!caller) return json({ detail: "Invalid free-reply wallet signature" }, 401);
      return json(freeQuota(caller, relaySpec));
    }
    if (path !== "/api/mpp/stream") return json({}, 404);
    const effectiveModel = relaySpec
      ? {
          ...activeModel,
          model_id: relaySpec.id,
          bedrock_model_id: relaySpec.bedrock_model_id,
          bedrock_region: relaySpec.region,
        }
      : activeModel;
    const effectiveChallengePrice = relaySpec ? relaySpec.price_per_token_stroops : challengePrice;
    if (p.free_tier && isRelay && p.channel_id === undefined && !p.vault_lease)
      return freeReply(p, res, json, relaySpec, effectiveModel);
    if (isRelay && state.freeTier?.only) {
      const code = "free_replies_only";
      const detail = "This relay only gives free replies and takes no payment. Start a new chat to use them.";
      return json({ error: code, error_code: code, detail }, 403);
    }
    if (p.channel_id === undefined && !p.vault_lease) {
      state.challenges.push(p);
      res.setHeader("WWW-Authenticate", "MPP fixture");
      return json(
        {
          mpp_challenge: {
            channel_contract_id: config.mppChannelId,
            opml_judge_id: config.opmlJudgeId,
            price_per_token_stroops: effectiveChallengePrice,
            ...(isRelay && state.finalCharge !== "off"
              ? { final_charge: state.finalCharge, usage_rates: relaySpec.usage_rates }
              : {}),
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

    const mode = isRelay ? state.finalCharge : "off";
    const refuse = (error_code, extra = {}) =>
      json({ error: error_code, error_code, detail: `Fixture: ${error_code}`, ...extra }, 402);
    if (mode === "required" && !p.usage_rates) return refuse("app_update_required");
    if (mode !== "off" && p.usage_rates && !isDeepStrictEqual(p.usage_rates, relaySpec.usage_rates))
      return refuse("usage_rates_changed", {
        mpp_challenge: {
          price_per_token_stroops: effectiveChallengePrice,
          usage_rates: relaySpec.usage_rates,
          final_charge: mode,
        },
      });
    const chargesUsage = mode !== "off" && !!p.usage_rates;
    state.signed.push("x-mpp-signature" in req.headers);
    if (chargesUsage && !p.vault_lease) {
      // The relay reads the channel's key from the chain. Here it is the one first seen.
      const channelKey = state.channelKeys.get(p.channel_id) ?? p.client_ed25519_pk_hex;
      const status = keyProblem(req.headers, p, channelKey);
      if (status) return json({ detail: "Channel key headers missing or invalid." }, status);
    }
    // Only a lease ticket or the signed headers show who is asking, so only then is the reply named.
    const unpaid = (stream_id, amount) => {
      state.refused.push("final_charge_unpaid");
      return refuse("final_charge_unpaid", {
        ...(chargesUsage || p.vault_lease ? { unpaid_stream_id: stream_id } : {}),
        unpaid_amount_stroops: amount,
      });
    };
    if (state.strayDebt) return unpaid("fixture-elsewhere", 5000);
    const running = isRelay ? [...state.running.values()] : [];
    // A copy of this request may still be running because the relay hasn't seen its buyer leave. The
    // relay gives that a moment, then says it is busy.
    const twin = running.find((r) =>
      p.vault_lease ? r.leaseId === p.vault_lease.lease_id : r.channelId === p.channel_id,
    );
    if (twin) await Promise.race([twin.gone, delay(100)]);
    for (const reply of running)
      if (reply.left && reply.key === p.client_ed25519_pk_hex) await reply.closed;
    const owed = [...state.owing.values()].find((o) => o.key === p.client_ed25519_pk_hex);
    if (owed) {
      // A lost final voucher arrives again as the prior one, and pays before totals are compared.
      const prior = p.prior_voucher;
      const { stream_id, channelId, leaseId } = owed;
      if (
        channelId === p.channel_id &&
        leaseId === p.vault_lease?.lease_id &&
        prior?.cumulative_amount_stroops === owed.full &&
        (leaseId || !refuseVoucher({ ...prior, stream_id, channel_id: channelId }))
      ) {
        const held = vault.state.leases.find((l) => l.lease_id === owed.leaseId);
        if (held && held.spent < owed.full) {
          held.spent = owed.full;
          held.tokens += owed.units;
          held.offered = 0;
        }
        state.owing.delete(owed.stream_id);
      } else return unpaid(owed.stream_id, owed.amount);
    }

    if (!p.vault_lease && !twin?.left && [...state.running.values()].includes(twin))
      return json({ detail: "A turn is still streaming on this channel" }, 409);

    // A gateway that has restarted knows a channel from the voucher that comes with the request.
    const { cumulative_tokens: known = 0, voucher_seq = 0 } = p.prior_voucher ?? {};
    const channel = p.vault_lease
      ? undefined
      : (state.channels.get(p.channel_id) ?? {
          streams: [],
          delivered: known,
          signed: known,
          seq: voucher_seq,
        });
    if (channel && p.expected_prior_channel_tokens !== channel.delivered)
      return json(
        { detail: "Channel total changed. Check the last receipt before continuing." },
        409,
      );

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
    let maxTokens = p.max_new_tokens;
    if (chargesUsage) {
      const price = p.price_per_token_stroops;
      const remaining = lease
        ? lease.meta.cap_stroops - lease.meta.prior_lease_amount_stroops
        : p.deposit_stroops - p.expected_prior_channel_tokens * price;
      const affordable = affordableTokens(relaySpec.usage_rates, p, price, remaining);
      if (affordable < 1) {
        if (lease) lease.lease.busy = false;
        return refuse(lease ? "lease_exhausted" : "insufficient_deposit");
      }
      maxTokens = Math.min(maxTokens, affordable);
    }
    state.streams.push(p);
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    const stream_id = state.reuse ?? "fixture-" + state.streams.length;
    channel?.streams.push(stream_id);
    if (channel) state.channels.set(p.channel_id, channel);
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
      max_new_tokens: maxTokens,
      ...(chargesUsage
        ? {
            usage_rates:
              state.cheat === "meta"
                ? { ...relaySpec.usage_rates, cache_read_stroops_per_1m: 1 }
                : relaySpec.usage_rates,
          }
        : {}),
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
      maxTokens,
      lease ? lease.limit : p.deposit_stroops / price - prior,
    );
    const reply = runningReply(p.client_ed25519_pk_hex, p);
    reply.cut = () => res.destroy();
    const finish = () => {
      state.running.delete(stream_id);
      if (lease) lease.lease.busy = false;
      reply.close();
    };
    if (chargesUsage) state.running.set(stream_id, reply);
    res.on("close", chargesUsage ? reply.leave : finish);
    if (state.loseAnswer) {
      reply.leave();
      res.destroy();
    }
    const thinkTokens = state.thinking ? (state.thinking.match(/\S+\s*|\s+/g) ?? []) : [];
    const answerTokens = state.reply.match(/\S+\s*|\s+/g) ?? [];
    const streamItems = [
      ...thinkTokens.map((t) => ({ token_text: t, in_think: true })),
      ...answerTokens.map((t) => ({ token_text: t, in_think: false })),
    ];
    const sending = streamItems.slice(0, limit);
    let held;
    const cut = state.cutLastPiece;
    state.cutLastPiece = false;
    for (const [index, { token_text, in_think }] of sending.entries()) {
      if (chargesUsage && turn_tokens === state.pauseAfter) await reply.gone;
      if (chargesUsage && reply.left) break;
      if (res.destroyed) return;
      if (state.stopped.has(stream_id)) break;
      if (turn_tokens === state.dropAfter) {
        await new Promise((r) => setTimeout(r, 50)); // Let the page receive what was sent.
        finish();
        return res.destroy();
      }
      full_text += token_text;
      if (in_think) think_text += token_text;
      else answer_text += token_text;
      turn_tokens++;
      if (channel) channel.delivered++;
      const cumulative_tokens = prior + turn_tokens;
      const billed = lease
        ? lease.bill(price)
        : { cumulative_tokens, cumulative_amount_stroops: cumulative_tokens * price };
      // The relay has billed the lost piece: it left, and never arrived.
      if (cut && index === sending.length - 1) break;
      const frame = {
        stream_id,
        turn_tokens,
        token_text,
        in_think,
        ...billed,
        elapsed_ms: turn_tokens * 15,
      };
      if (state.hold && index === sending.length - 1) held = frame;
      else emit("token", frame);
      if (state.delay) await delay(state.delay);
    }
    const { left } = reply;
    if (chargesUsage && left) {
      if (!res.destroyed) res.write(": keepalive\n\n");
      await state.closing;
      // Nothing is due then. A stopped reply gets a receipt all the same, a dropped one doesn't.
      if (state.outlasts && !state.stopped.has(stream_id)) return finish();
    }
    while (state.inflate > turn_tokens) {
      turn_tokens++;
      if (channel) channel.delivered++;
      lease?.bill(price);
    }
    if (state.rewrite) full_text = state.rewrite;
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
      stopped: chargesUsage ? left : state.stopped.has(stream_id),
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
    const cheats = state.cheat === "verified" ? !isRelay : state.cheat === "unasked" && isRelay;
    // Only a reply the provider finished by itself is charged, whether or not its buyer waited.
    if (cheats || (chargesUsage && !(left && state.outlasts))) {
      // The lease's totals as this reply left them, whatever has run on it since.
      const billed = lease && { spent: lease.lease.spent, tokens: lease.lease.tokens };
      const charge = () =>
        addCharge(receipt, {
          p,
          lease,
          billed,
          rates:
            (chargesUsage ? relaySpec.usage_rates : null) ?? relaySpec?.usage_rates ?? USAGE_RATES,
          price,
          limit: maxTokens,
          streamed: turn_tokens,
          prior,
        });
      charge();
      state.rebills.set(stream_id, charge);
    }
    state.receipts.set(stream_id, receipt);
    finish();
    if (state.hold && held) {
      await state.hold;
      if (res.destroyed) return;
      emit("token", held);
    }
    if (state.loseReceipt || cut) {
      await new Promise((r) => setTimeout(r, 50));
      return res.destroy();
    }
    if (res.destroyed) return;
    emit("receipt", receipt);
    res.end();
  }

  /** What `/api/mpp/free/quota` and every free frame say, in the relay's own words. */
  function freeQuota(caller, model) {
    const searchEnabled = !!state.webSearch?.enabled;
    const left = (mode) => {
      const [turns, max_tokens] = [model[`${mode}_daily_turns`] ?? 0, model[`${mode}_max_tokens`] ?? 0];
      const turns_used =
        mode === caller.mode ? (state.freeUsed.get(`${model.id} ${caller.key}`) ?? 0) : 0;
      const closed = state.freeTier?.global_cap_reached;
      const turns_remaining = closed ? 0 : Math.max(0, turns - turns_used);
      const search_turns_limit = searchEnabled
        ? (state.webSearch[`${mode}_daily_searches`] ?? (mode === "wallet" ? 20 : 5))
        : 0;
      const search_turns_used =
        mode === caller.mode ? (state.webSearchUsed.get(caller.key) ?? 0) : 0;
      const search_turns_remaining =
        !searchEnabled || closed || turns_remaining <= 0
          ? 0
          : Math.max(0, search_turns_limit - search_turns_used);
      return {
        turns_used,
        turns_limit: turns,
        turns_remaining,
        max_tokens,
        ...(searchEnabled
          ? { search_turns_used, search_turns_limit, search_turns_remaining }
          : {}),
      };
    };
    const [guest, wallet] = [left("guest"), left("wallet")];
    const named = (mode, values) =>
      Object.fromEntries(Object.entries(values).map(([name, value]) => [`${mode}_${name}`, value]));
    return {
      enabled: !!state.freeTier?.enabled && !!model.free_tier_enabled,
      utc_day: caller.day,
      model_id: model.id,
      mode: caller.mode,
      wallet_unlocked: caller.mode === "wallet",
      ...(caller.mode === "wallet" ? wallet : guest),
      ...named("guest", guest),
      ...named("wallet", wallet),
      turnstile_required: !!state.freeTier?.turnstile_required,
      identity_cap_reached: false,
      global_cap_reached: !!state.freeTier?.global_cap_reached,
    };
  }

  /** A reply that the relay pays for: the frames of a paid one, at a price of 0 and with no vouchers. */
  async function freeReply(p, res, json, model, served) {
    const refuse = (status, error_code, detail, extra = {}) =>
      json({ error: error_code, error_code, detail, ...extra }, status);
    // Every 402 of the relay carries its offer to sell the reply instead, if it sells any.
    const offer = { mpp_challenge: { price_per_token_stroops: model.price_per_token_stroops } };
    if (!state.freeTier?.enabled || !model.free_tier_enabled)
      return refuse(402, "free_tier_unavailable", `${model.id} has no free replies on this relay.`, offer);
    const caller = freeCaller(p);
    if (!caller) return json({ detail: "Invalid free-reply wallet signature" }, 401);
    if (state.freeTier.turnstile_required && caller.mode === "guest")
      return json({ detail: "Free replies for guests need a Turnstile check." }, 403);
    const quota = () => freeQuota(caller, model);
    if (state.freeRefusal) {
      const code = state.freeRefusal;
      state.freeRefusal = undefined;
      return refuse(429, code, "Too many free messages at once. Wait a minute and try again.", {
        free_quota: quota(),
      });
    }
    if (!quota().turns_remaining)
      return refuse(
        state.freeTier.only ? 429 : 402,
        state.freeTier.global_cap_reached ? "free_global_cap_reached" : `free_${caller.mode}_quota_exceeded`,
        "You have used today's free replies for this model.",
        { free_quota: quota(), ...(state.freeTier.only ? {} : offer) },
      );
    const modelTriggeredSearch =
      !!state.webSearch?.enabled &&
      (typeof state.webSearchTrigger === "function"
        ? Boolean(state.webSearchTrigger(p))
        : Boolean(state.webSearchTrigger));
    const used = `${model.id} ${caller.key}`;
    state.freeUsed.set(used, (state.freeUsed.get(used) ?? 0) + 1);
    state.freeStreams.push(p);
    const stream_id = "fixture-free-" + state.freeStreams.length;
    const turn = {
      ...served,
      stream_id,
      channel_id: 0,
      prior_channel_tokens: 0,
      turn_index: state.freeUsed.get(used),
      free_tier: true,
      free_tier_mode: caller.mode,
    };
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    const emit = (event, data) =>
      res.write("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n");
    const max_new_tokens = Math.min(p.max_new_tokens, model[`${caller.mode}_max_tokens`]);
    emit("meta", {
      ...turn,
      price_per_token_stroops: 0,
      deposit_stroops: 0,
      voucher_cadence_tokens: 0,
      strict_vouchers: false,
      max_new_tokens,
      simulate_fraud: false,
      free_quota: quota(),
    });
    if (state.freeOutage) {
      const error = state.freeOutage;
      state.freeOutage = undefined;
      await delay(state.delay);
      state.freeUsed.set(used, state.freeUsed.get(used) - 1);
      emit("error", { stream_id, error, detail: "The upstream provider failed.", free_quota: quota() });
      return res.end();
    }
    let turn_tokens = 0;
    const text = { true: "", false: "" };
    let full_text = "";
    let didSearch = false;
    let searchProvider;
    const prePieces = modelTriggeredSearch
      ? [
          ...(state.webSearchPreThinking.match(/\S+\s*|\s+/g) ?? []).map((piece) => [piece, true]),
          ...(state.webSearchPreAnswer.match(/\S+\s*|\s+/g) ?? []).map((piece) => [piece, false]),
        ]
      : [];
    for (const [token_text, in_think] of prePieces.slice(0, max_new_tokens)) {
      if (res.destroyed) return;
      if (state.stopped.has(stream_id)) break;
      full_text += token_text;
      text[in_think] += token_text;
      turn_tokens++;
      emit("token", {
        stream_id,
        seq: turn_tokens,
        token_text,
        turn_tokens,
        cumulative_tokens: turn_tokens,
        cumulative_amount_stroops: 0,
        elapsed_ms: turn_tokens * 15,
        in_think,
        needs_voucher: false,
      });
    }
    let finalSources = state.webSearchSources;
    if (modelTriggeredSearch) {
      const hop1Statuses = Array.isArray(state.webSearchStatuses) && state.webSearchStatuses.length
        ? state.webSearchStatuses
        : [{ stage: "searching" }];
      for (const st of hop1Statuses) {
        if (res.destroyed) return;
        const { delay: stDelay, ...fields } = st;
        emit("status", { stream_id, ...fields });
        const waitMs = stDelay ?? state.webSearchDelay;
        if (waitMs) await delay(waitMs);
      }
      if (res.destroyed) return;
      const searchErr = state.webSearchError;
      state.webSearchError = undefined;
      // On search outage or exhausted daily search quota, fall back gracefully without failing the reply.
      if (!searchErr && quota().search_turns_remaining > 0) {
        state.webSearchUsed.set(caller.key, (state.webSearchUsed.get(caller.key) ?? 0) + 1);
        didSearch = true;
        searchProvider = state.webSearch.provider_name ?? "SearXNG";
        finalSources = state.webSearchSources;
        emit("sources", {
          stream_id,
          provider: searchProvider,
          sources: finalSources,
        });
        if (state.webSearchHop2 && quota().search_turns_remaining > 0) {
          const hop2 = state.webSearchHop2;
          const hop2Statuses = Array.isArray(hop2.statuses) && hop2.statuses.length
            ? hop2.statuses
            : [{ stage: "searching", hop: 2 }];
          for (const st of hop2Statuses) {
            if (res.destroyed) return;
            const { delay: stDelay, ...fields } = st;
            emit("status", { stream_id, ...fields });
            const waitMs = stDelay ?? hop2.delay ?? state.webSearchDelay;
            if (waitMs) await delay(waitMs);
          }
          if (res.destroyed) return;
          state.webSearchUsed.set(caller.key, (state.webSearchUsed.get(caller.key) ?? 0) + 1);
          finalSources = hop2.sources ?? finalSources;
          emit("sources", {
            stream_id,
            provider: searchProvider,
            sources: finalSources,
          });
        }
      }
    }
    const pieces = [
      ...(state.thinking.match(/\S+\s*|\s+/g) ?? []).map((piece) => [piece, true]),
      ...(state.reply.match(/\S+\s*|\s+/g) ?? []).map((piece) => [piece, false]),
    ];
    for (const [token_text, in_think] of pieces.slice(0, Math.max(0, max_new_tokens - turn_tokens))) {
      if (res.destroyed) return;
      if (state.stopped.has(stream_id)) break;
      if (turn_tokens === state.dropAfter) {
        await delay(50); // Let the page receive what was sent.
        return res.destroy();
      }
      full_text += token_text;
      text[in_think] += token_text;
      turn_tokens++;
      emit("token", {
        stream_id,
        seq: turn_tokens,
        token_text,
        turn_tokens,
        cumulative_tokens: turn_tokens,
        cumulative_amount_stroops: 0,
        elapsed_ms: turn_tokens * 15,
        in_think,
        needs_voucher: false,
      });
      if (state.delay) await delay(state.delay);
    }
    emit("receipt", {
      ...turn,
      turn_tokens,
      tokens_streamed: turn_tokens,
      channel_cumulative_tokens: turn_tokens,
      turn_amount_stroops: 0,
      channel_cumulative_amount_stroops: 0,
      cumulative_amount_stroops: 0,
      stopped: state.stopped.has(stream_id),
      finish_reason: "stop",
      latest_voucher: null,
      prompt_hash: hash(p.messages.at(-1).content),
      response_hash: hash(state.wrongHash ? "wrong" : full_text.trim()),
      trace_root: hash(stream_id),
      layer_hashes: [],
      elapsed_ms: Math.max(1, turn_tokens * 15),
      tok_per_sec: 66.67,
      bait_and_switch_tampered: false,
      tampered_layer: null,
      tampered_row: null,
      full_text: full_text.trim(),
      think_text: text.true.trim(),
      answer_text: text.false.trim(),
      free_quota: quota(),
      ...(didSearch ? { sources: finalSources, search_provider: searchProvider } : {}),
    });
    res.end();
  }

  /** Takes a channel's voucher, or tells why both real gateways would refuse it. */
  function refuseVoucher(p) {
    const channel = state.channels.get(p.channel_id);
    if (!channel?.streams.includes(p.stream_id)) return [404, "Unknown stream_id"];
    if (p.stream_id !== channel.streams.at(-1))
      return [400, "Cannot submit voucher for a superseded stream_id"];
    const owed = state.owing.get(p.stream_id);
    const pays = p.cumulative_amount_stroops === owed?.full;
    if (p.cumulative_tokens > channel.delivered + (pays ? owed.units : 0))
      return [400, "Voucher exceeds delivered tokens"];
    if (p.voucher_seq <= channel.seq) return [400, "Non-monotonic voucher_seq"];
    if (p.cumulative_tokens < channel.signed)
      return [400, "Cumulative tokens/amount must be non-decreasing"];
    if (pays) channel.delivered = p.cumulative_tokens;
    channel.signed = p.cumulative_tokens;
    channel.seq = p.voucher_seq;
  }

  /** Puts a final charge on a finished reply, honest unless `state.cheat` says how not to be. */
  function addCharge(receipt, { p, lease, billed, rates, price, limit, streamed, prior }) {
    const total = prior + streamed;
    const streamedAmount = lease ? billed.spent : total * price;
    const hidden = state.usage.hidden_thinking_tokens;
    const output = Math.min(streamed + hidden, limit);
    const usage = {
      ...state.usage,
      output_tokens: output,
      hidden_thinking_tokens: Math.min(hidden, output),
    };
    let used = rates;
    let counted = limit;
    if (state.cheat === "input") usage.input_tokens = 5_000_000;
    if (state.cheat === "output") {
      usage.output_tokens = counted = limit + 1000;
      usage.hidden_thinking_tokens = usage.output_tokens - streamed;
    }
    if (state.cheat === "rates")
      used = { ...rates, input_stroops_per_1m: rates.input_stroops_per_1m * 4 };
    const room = lease
      ? Math.floor((lease.meta.cap_stroops - streamedAmount) / price)
      : Math.floor(p.deposit_stroops / price) - total;
    // A dishonest host does not stop at what the deposit covers.
    const honest = finalCharge(used, price, usage, counted, streamed, state.cheat ? 1e9 : room);
    const units = honest.units + (state.cheat === "units" ? 50 : 0);
    const amount = units * price;
    const more = state.cheat === "totals" ? 25 * price : 0;
    const full = streamedAmount + amount + more;
    const tokens = (lease ? billed.tokens : total) + units;
    Object.assign(receipt, {
      turn_amount_stroops: streamed * price + amount + more,
      cumulative_amount_stroops: full,
      tokens_streamed: tokens,
      ...(lease
        ? {
            lease_cumulative_amount_stroops: full,
            lease_cumulative_tokens: tokens,
            lease_remaining_stroops: lease.meta.cap_stroops - full,
          }
        : { channel_cumulative_amount_stroops: full, channel_cumulative_tokens: tokens }),
      final_charge: {
        units,
        amount_stroops: amount,
        cost_stroops: honest.cost,
        streamed_cumulative_tokens: lease ? billed.tokens : total,
        streamed_cumulative_amount_stroops: streamedAmount,
        usage,
        usage_rates: used,
        long_prompt_applied: honest.long,
      },
    });
    if (!units) return;
    state.charges.set(receipt.stream_id, { full, streamed: streamedAmount });
    state.owing.set(receipt.stream_id, {
      key: p.client_ed25519_pk_hex,
      stream_id: receipt.stream_id,
      full,
      amount,
      units,
      channelId: p.channel_id,
      leaseId: lease?.lease.lease_id,
    });
    if (lease) lease.lease.offered = full - streamedAmount;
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
