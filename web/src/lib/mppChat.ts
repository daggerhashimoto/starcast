import type { Keypair } from "@stellar/stellar-sdk";
import type {
  ContractConfig,
  ExecutionMeta,
  MppChatMessage,
  MppPriorVoucherPayload,
  MppSignedVoucher,
  MppStreamReceiptEvent,
  OpmlModelConfig,
  WalletSigner,
} from "../types/soroban";
import {
  DEFAULT_NETWORK_PASSPHRASE,
  formatStroopsToXlm,
} from "../config/contracts";
import {
  describeOnChainModel,
  isUnverifiedRelay,
  resolveModelWorkerUrl,
} from "../config/models";
import { fetchAccountBalance, fundWithFriendbot } from "./wallet";
import { invokeMppOpenChannel, probeOpmlJudgeConfig, sha256Hex } from "./stellar";
import {
  ZERO_HASH_32_HEX,
  getKeypairEd25519PkHex,
  postMppVoucher,
  probeMpp402Challenge,
  signMppVoucher,
  streamMppInference,
} from "./mpp";

export interface ChatChannel {
  channelId: bigint;
  config: ContractConfig;
  model: OpmlModelConfig;
  buyer: WalletSigner;
  provider: WalletSigner;
  key: Keypair;
  deposit: bigint;
  price: bigint;
  opening: ExecutionMeta;
  before: Balances;
  unverifiedRelay?: boolean;
  relayModelId?: string;
  bedrockModelId?: string;
  bedrockRegion?: string;
}

export interface ChatTurn {
  action?: "regenerate" | "continue";
  prompt: string;
  streamId: string;
  answer: string;
  tokens: number;
  rate: number;
  modelSlot?: number;
  modelLabel?: string;
  receipt?: MppStreamReceiptEvent;
}

export interface TurnSettings {
  maxTokens: number;
  cadence: number;
  fraud: boolean;
  layer: number;
  row: number;
}

export type Balances = { buyer: bigint | null; provider: bigint | null };

export async function balances(
  config: ContractConfig,
  buyer: WalletSigner,
  provider: WalletSigner,
): Promise<Balances> {
  const [a, b] = await Promise.all(
    [buyer, provider].map((s) => fetchAccountBalance(s.address, config.rpcUrl)),
  );
  return { buyer: a.balanceStroops, provider: b.balanceStroops };
}

export function parseDeposit(value: string): bigint {
  const trimmed = value.trim();
  const normalized = trimmed.startsWith(".") ? `0${trimmed}` : trimmed;
  if (!/^\d+(\.\d{0,7})?$/.test(normalized)) return 0n;
  const [whole, frac = ""] = normalized.split(".");
  const amount = BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
  return amount <= BigInt(Number.MAX_SAFE_INTEGER) - 20_000_000n ? amount : 0n;
}

export class PriceChange extends Error {
  constructor(
    readonly previous: bigint,
    readonly current: bigint,
  ) {
    super("The token rate changed");
  }
}

// The channel pays for whole tokens. A fractional remainder stays in the deposit.
export function replyCap(limit: number, price: bigint, available: bigint) {
  if (price <= 0n || available < price) return 0n;
  return (BigInt(limit) < available / price ? BigInt(limit) : available / price) * price;
}

interface OpenParams {
  config: ContractConfig;
  deposit: bigint;
  expectedPrice: bigint;
  maxTokens: number;
  selectedModel?: string;
  bedrockRegion?: string;
  getSignerOrAutoFund: (status: (msg: string) => void) => Promise<WalletSigner>;
  provider: WalletSigner;
  key: Keypair;
  status: (msg: string) => void;
}

export async function openChatChannel({
  config,
  deposit,
  expectedPrice,
  maxTokens,
  selectedModel,
  bedrockRegion,
  provider,
  key,
  getSignerOrAutoFund,
  status,
}: OpenParams): Promise<ChatChannel> {
  if (config.networkPassphrase !== DEFAULT_NETWORK_PASSPHRASE)
    throw new Error("Select Stellar Testnet before opening a demo channel.");
  const workerUrl = resolveModelWorkerUrl(config, config.opmlModelSlot);
  status("Checking the provider’s price…");
  const { challenge } = await probeMpp402Challenge(
    workerUrl,
    "MPP channel discovery",
    maxTokens,
    10_000,
    selectedModel,
  );
  const unverifiedRelay = isUnverifiedRelay(challenge);
  if (
    challenge.channel_contract_id !== config.mppChannelId ||
    challenge.opml_judge_id !== config.opmlJudgeId ||
    !Number.isSafeInteger(challenge.model_slot) ||
    challenge.model_slot < 1 ||
    (!unverifiedRelay && challenge.model_slot !== config.opmlModelSlot) ||
    !/^[a-f0-9]{64}$/i.test(challenge.weights_root) ||
    !Number.isSafeInteger(challenge.price_per_token_stroops) ||
    challenge.price_per_token_stroops < 1
  ) {
    if (
      !unverifiedRelay &&
      Number.isSafeInteger(challenge.model_slot) &&
      challenge.model_slot > 0 &&
      challenge.model_slot !== config.opmlModelSlot
    ) {
      throw new Error(
        `Gateway is serving Model Slot #${challenge.model_slot}, not selected Slot #${config.opmlModelSlot}. Switch models or check the provider URL.`,
      );
    }
    throw new Error("Gateway challenge differs from the configured Stellar contracts or price.");
  }
  const price = BigInt(challenge.price_per_token_stroops);
  if (price !== expectedPrice) throw new PriceChange(expectedPrice, price);
  if (deposit < price) throw new Error("Deposit must cover at least one token.");
  status(
    unverifiedRelay
      ? "Checking Testnet wallets for relay channel…"
      : "Checking Testnet wallets and model weights…",
  );
  const buyer = await getSignerOrAutoFund(status);
  let model: OpmlModelConfig;
  let relayModelId: string | undefined;
  if (unverifiedRelay) {
    relayModelId = selectedModel || challenge.model_id || `relay-slot-${challenge.model_slot}`;
    model = {
      modelSlot: challenge.model_slot,
      modelId: relayModelId,
      modelWeightsRootHex: challenge.weights_root,
      numLayers: 0,
      dModel: 0,
      quantScheme: 0,
      minStakeStroops: 100_000_000n,
      minStakeXlm: "10.0000",
    };
  } else {
    model = await probeOpmlJudgeConfig(config, buyer.address, challenge.model_slot);
    if (
      model.modelSlot !== challenge.model_slot ||
      model.modelWeightsRootHex.toLowerCase() !== challenge.weights_root.toLowerCase() ||
      model.numLayers < 1 ||
      model.dModel < 1 ||
      model.quantScheme !== 1
    )
      throw new Error("Provider weights or dimensions differ from the on-chain model.");
  }
  const channelConfig: ContractConfig = {
    ...config,
    opmlWorkerUrl: workerUrl,
    opmlModelSlot: model.modelSlot,
    deepseekWeightsRoot: model.modelWeightsRootHex,
    ...(relayModelId ? { selectedRelayModel: relayModelId } : {}),
  };
  const before = await balances(channelConfig, buyer, provider);
  for (const role of ["buyer", "provider"] as const) {
    if (before[role] !== null) continue;
    status(`Funding Testnet ${role} via Friendbot…`);
    const signer = role === "buyer" ? buyer : provider;
    before[role] = (await fundWithFriendbot(signer.address, channelConfig)).balanceStroops;
    if (before[role] === null) throw new Error(`Could not confirm ${role} funding. Try again.`);
  }
  status(`Opening a channel with ${formatStroopsToXlm(deposit)} test XLM…`);
  const { channelId, meta } = await invokeMppOpenChannel({
    config: channelConfig,
    client: buyer.address,
    clientEd25519PkHex: getKeypairEd25519PkHex(key),
    provider: provider.address,
    modelSlot: model.modelSlot,
    depositStroops: deposit,
    pricePerTokenStroops: price,
    signer: buyer,
  });
  return {
    channelId,
    config: channelConfig,
    model,
    buyer,
    provider,
    key,
    deposit,
    price,
    opening: meta,
    before,
    ...(unverifiedRelay
      ? {
          unverifiedRelay: true,
          relayModelId,
          bedrockModelId: challenge.bedrock_model_id,
          bedrockRegion: bedrockRegion ?? challenge.bedrock_region,
        }
      : {}),
  };
}

// Allocate sequence numbers synchronously, serialize delivery independently of
// the SSE reader, and require an acknowledged final signature before closing.
export function voucherQueue(
  channel: ChatChannel,
  initialSeq: number,
  onChange: (v: MppSignedVoucher) => void,
) {
  let seq = initialSeq;
  let pending = Promise.resolve();
  const enqueue = (streamId: string, tokens: number, receipt?: MppStreamReceiptEvent) => {
    const fields = {
      channelId: channel.channelId,
      voucherSeq: ++seq,
      cumulativeTokens: tokens,
      cumulativeAmountStroops: BigInt(tokens) * channel.price,
      traceRootHex: receipt?.trace_root ?? ZERO_HASH_32_HEX,
      responseHashHex: receipt?.response_hash ?? ZERO_HASH_32_HEX,
    };
    if (fields.cumulativeAmountStroops > channel.deposit)
      throw new Error("Channel limit exceeded.");
    const { clientSigHex } = signMppVoucher(channel.key, fields);
    const voucher: MppSignedVoucher = {
      ...fields,
      streamId,
      clientSigHex,
      isFinal: !!receipt,
      verifiedByServer: false,
      signedAtMs: Date.now(),
    };
    onChange(voucher);
    const delivery = pending.then(async () => {
      const ack = await postMppVoucher(channel.config.opmlWorkerUrl, {
        channel_id: Number(channel.channelId),
        stream_id: streamId,
        voucher_seq: fields.voucherSeq,
        cumulative_tokens: tokens,
        cumulative_amount_stroops: Number(fields.cumulativeAmountStroops),
        trace_root_hex: fields.traceRootHex,
        response_hash_hex: fields.responseHashHex,
        client_sig_hex: clientSigHex,
      });
      if (
        !ack.ok ||
        !ack.verified_ed25519 ||
        ack.voucher_seq !== fields.voucherSeq ||
        ack.is_final_settlement_voucher !== voucher.isFinal ||
        ack.cumulative_tokens !== tokens ||
        ack.cumulative_amount_stroops !== Number(fields.cumulativeAmountStroops)
      )
        throw new Error("Gateway returned a mismatched voucher acknowledgement.");
      const confirmed = { ...voucher, verifiedByServer: true };
      onChange(confirmed);
      return confirmed;
    });
    // A later cumulative voucher supersedes a failed interim delivery.
    pending = delivery.then(
      () => undefined,
      () => undefined,
    );
    return delivery;
  };
  return { enqueue, drain: () => pending };
}

interface StreamParams {
  channel: ChatChannel;
  settings: TurnSettings;
  prior: number;
  priorVoucher?: MppPriorVoucherPayload;
  signal?: AbortSignal;
  messages: MppChatMessage[];
  queue: ReturnType<typeof voucherQueue>;
  update: (turn: ChatTurn) => void;
  status: (message: string) => void;
}

export async function streamTurn({
  channel,
  settings,
  messages,
  prior,
  priorVoucher,
  signal,
  queue,
  update,
  status,
}: StreamParams) {
  const { channelId, config, deposit, price, key, model } = channel;
  const effectiveFraud = channel.unverifiedRelay ? false : settings.fraud;
  const turnModel = describeOnChainModel(model, {
    unverifiedRelay: channel.unverifiedRelay,
    bedrockModelId: channel.bedrockModelId,
    region: channel.bedrockRegion,
  });
  const turn: ChatTurn = {
    prompt: messages[messages.length - 1].content,
    streamId: "",
    answer: "",
    tokens: 0,
    rate: 0,
    modelSlot: model.modelSlot,
    modelLabel: turnModel.name,
  };
  const { meta, receipt } = await streamMppInference({
    workerUrl: config.opmlWorkerUrl,
    messages,
    channelId,
    priorChannelTokens: prior,
    priorVoucher,
    model: channel.unverifiedRelay ? channel.relayModelId : undefined,
    clientEd25519PkHex: getKeypairEd25519PkHex(key),
    depositStroops: deposit,
    pricePerTokenStroops: price,
    maxNewTokens: settings.maxTokens,
    voucherCadenceTokens: settings.cadence,
    simulateFraud: effectiveFraud,
    fraudLayer: settings.layer,
    fraudRow: settings.row,
    fraudDeltaQ10: 500,
    signal,
    onMeta(m) {
      if (
        m.channel_id !== Number(channelId) ||
        m.prior_channel_tokens !== prior ||
        m.price_per_token_stroops !== Number(price) ||
        m.deposit_stroops !== Number(deposit) ||
        m.model_slot !== channel.model.modelSlot ||
        m.weights_root.toLowerCase() !== channel.model.modelWeightsRootHex.toLowerCase() ||
        m.voucher_cadence_tokens !== settings.cadence ||
        Boolean(m.simulate_fraud) !== effectiveFraud ||
        !m.stream_id ||
        m.max_new_tokens > settings.maxTokens
      )
        throw new Error("Gateway returned inconsistent channel metadata. No voucher signed.");
      turn.streamId = m.stream_id;
      update({ ...turn });
      status(`Streaming turn #${m.turn_index} · signing every ${settings.cadence} tokens`);
    },
    onToken(frame) {
      const total = prior + turn.tokens + 1;
      if (
        !turn.streamId ||
        frame.stream_id !== turn.streamId ||
        frame.turn_tokens !== turn.tokens + 1 ||
        frame.turn_tokens > settings.maxTokens ||
        frame.cumulative_tokens !== total ||
        BigInt(frame.cumulative_amount_stroops) !== BigInt(total) * price ||
        BigInt(total) * price > deposit
      )
        throw new Error("Unexpected token counter or price. Voucher signing stopped.");
      turn.answer += frame.token_text;
      turn.tokens++;
      turn.rate = (turn.tokens * 1000) / Math.max(1, frame.elapsed_ms);
      update({ ...turn });
      if (turn.tokens % settings.cadence === 0) void queue.enqueue(turn.streamId, total);
    },
  });
  const total = prior + turn.tokens;
  const expectedLayers = channel.unverifiedRelay ? 0 : channel.model.numLayers;
  if (
    !meta ||
    !receipt ||
    receipt.stream_id !== turn.streamId ||
    receipt.channel_id !== Number(channelId) ||
    receipt.turn_index !== meta.turn_index ||
    receipt.turn_tokens !== turn.tokens ||
    receipt.channel_cumulative_tokens !== total ||
    receipt.prior_channel_tokens !== prior ||
    receipt.tokens_streamed !== total ||
    Boolean(receipt.bait_and_switch_tampered) !== effectiveFraud ||
    (effectiveFraud &&
      (receipt.tampered_layer !== settings.layer || receipt.tampered_row !== settings.row)) ||
    BigInt(receipt.turn_amount_stroops) !== BigInt(turn.tokens) * price ||
    BigInt(receipt.cumulative_amount_stroops) !== BigInt(total) * price ||
    receipt.channel_cumulative_amount_stroops !== receipt.cumulative_amount_stroops ||
    receipt.weights_root.toLowerCase() !== meta.weights_root.toLowerCase() ||
    receipt.model_slot !== meta.model_slot ||
    !Array.isArray(receipt.layer_hashes) ||
    receipt.layer_hashes.length !== expectedLayers ||
    !/^[a-f0-9]{64}$/i.test(receipt.trace_root) ||
    receipt.full_text !== turn.answer.trim() ||
    receipt.response_hash !== (await sha256Hex(receipt.full_text))
  )
    throw new Error("Incomplete or inconsistent turn receipt. Final voucher withheld.");
  update({ ...turn, receipt, answer: receipt.full_text, rate: receipt.tok_per_sec });
  status("Confirming cumulative Ed25519 voucher…");
  await queue.enqueue(turn.streamId, total, receipt);
}
