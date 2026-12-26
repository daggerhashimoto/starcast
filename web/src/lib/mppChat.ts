import type { Keypair } from "@stellar/stellar-sdk";
import type {
  ChannelTier,
  ContractConfig,
  ExecutionMeta,
  MppChatMessage,
  MppInfoResponse,
  MppPriorVoucherPayload,
  MppSignedVoucher,
  MppStreamMetaEvent,
  MppStreamReceiptEvent,
  OpmlModelConfig,
  ReasoningEffort,
  SearchProgressState,
  UsageRates,
  WalletSigner,
  WebSearchSource,
} from "../types/soroban";
import {
  declinedReceipt,
  fairCount,
  judgeFinalCharge,
  MISCOUNT,
  sameRates,
  sentBytes,
  stopPaying,
  type OwnNumbers,
} from "./finalCharge";
import { stillAsked, withEarlier, type OpenReply } from "./unpaid";
import {
  DEFAULT_NETWORK_PASSPHRASE,
  formatHostLabel,
  formatUsdcMeter,
  openedToken,
  XLM_TOKEN_CONTRACT_ID,
  isExternalProviderMode,
  isValidPublicKey,
  truncateId,
} from "../config/contracts";
import {
  describeOnChainModel,
  isUnverifiedRelay,
  resolveModelWorkerUrl,
} from "../config/models";
import type { AttachmentMeta } from "./attachments";
import type { FreeMode } from "./freeTier";
import { ensureSpendable } from "./payment";
import { fetchAccountBalance, fetchPaymentBalance, fundWithFriendbot } from "./wallet";
import type { VaultVoucher } from "./useVault";
import type { LeaseTicket } from "./vault";
import type { LeaseDispute } from "./vaultDispute";
import { StreamTextAccumulator } from "./thinking";
import type { SystemPromptMode } from "./systemPrompt";
import {
  invokeMppOpenChannel,
  invokeMppOpenRelayChannel,
  probeOpmlJudgeConfig,
  sha256Hex,
} from "./stellar";
import {
  assertHostPaymentToken,
  ZERO_HASH_32_HEX,
  getKeypairEd25519PkHex,
  getNetworkIdHex,
  postMppVoucher,
  probeMpp402Challenge,
  signMppVoucher,
  streamMppInference,
  StreamRejected,
  type VoucherVersion,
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
  voucherVersion?: VoucherVersion;
  channelTier?: ChannelTier;
  settlementMode?: string;
  externalProvider?: boolean;
  unverifiedRelay?: boolean;
  relayModelId?: string;
  bedrockModelId?: string;
  bedrockRegion?: string;
}

/** Which vault lease paid for a reply. Absent for a reply paid by the chat's own channel. */
export interface VaultPayment {
  vaultId: bigint;
  leaseId: bigint;
  provider: string;
  tier: ChannelTier;
  price: bigint;
  workerUrl: string;
  model: OpmlModelConfig;
  /** The signed terms and final voucher: what a dispute over this reply needs. */
  lease?: LeaseTicket;
  voucher?: VaultVoucher;
}

export interface ChatTurn {
  payment?: VaultPayment;
  /** Progress of a dispute over a lease payment. */
  dispute?: LeaseDispute;
  action?: "regenerate" | "continue";
  prompt: string;
  /** Typed user message without serialized attachment contents, when files were attached. */
  displayPrompt?: string;
  /** Metadata for files attached to this turn (their extracted text lives in `prompt`). */
  attachments?: AttachmentMeta[];
  streamId: string;
  answer: string;
  thinking?: string;
  thinkingMs?: number;
  isThinking?: boolean;
  tokens: number;
  /** Tokens per voucher in this reply, as its gateway set it. */
  cadence?: number;
  rate: number;
  modelSlot?: number;
  modelLabel?: string;
  /** The relay paid for this reply and counted it for a guest or a wallet key. It costs nothing. */
  free?: FreeMode;
  /** Transient live status while the model is running a server-side `web_search` tool call. */
  searching?: boolean;
  /** Structured live search progress (`planning` / `searching` / `reading` / `following_up` / `verifying`). */
  searchProgress?: SearchProgressState;
  /** Sanitized numbered sources returned by the relay (never raw snippets). */
  sources?: WebSearchSource[];
  searchProvider?: string;
  receipt?: MppStreamReceiptEvent;
  /** A relay's final charge: the units paid on top of `tokens`, or why the app declined it. */
  charge?: { units: number; declined?: string };
  /** Kept while the reply agreed to a charge and its final voucher isn't accepted yet. */
  open?: OpenReply;
}

/** What the buyer pays for: the tokens that arrived and any final charge. Nothing, if it was free. */
export const billedTokens = (turn: Pick<ChatTurn, "tokens" | "charge" | "free">) =>
  turn.free ? 0 : turn.tokens + (turn.charge?.units ?? 0);

/**
 * The same for all of a channel's replies. The last final voucher also covers those that this copy
 * of the chat has lost.
 */
export const billedSoFar = (turns: ChatTurn[], vouchers: MppSignedVoucher[]) =>
  Math.max(
    turns.reduce((n, t) => n + billedTokens(t), 0),
    vouchers.filter((v) => v.isFinal).at(-1)?.cumulativeTokens ?? 0,
  );

/** Tokens per voucher this app asks for. A gateway pauses for each voucher, so a shorter interval is slower. */
export const VOUCHER_CADENCE = 32;

/**
 * A gateway may ask for vouchers more often than we did, never less: it stops the reply until each
 * one arrives, so we have to sign at its interval.
 */
export function acceptsCadence(tokens: number): boolean {
  return Number.isInteger(tokens) && tokens >= 1 && tokens <= VOUCHER_CADENCE;
}

export interface TurnSettings {
  maxTokens: number;
  fraud: boolean;
  layer: number;
  row: number;
  systemPromptMode?: SystemPromptMode;
  customSystemPrompt?: string;
  reasoningEffort?: ReasoningEffort;
}

/** Balances in the channel's own token, in units; null with no trustline or when unreadable. */
export type Balances = { buyer: bigint | null; provider: bigint | null };

export async function balances(
  config: ContractConfig,
  buyer: WalletSigner,
  provider: WalletSigner,
): Promise<Balances> {
  const read = (address: string) =>
    openedToken(config) === XLM_TOKEN_CONTRACT_ID
      ? fetchAccountBalance(address, config.rpcUrl).then((b) => b.balanceStroops)
      : fetchPaymentBalance(address, config);
  const [a, b] = await Promise.all(
    [buyer, provider].map((s) => read(s.address).catch(() => null)),
  );
  return { buyer: a, provider: b };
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
  /** The token the host's `/api/mpp/info` advertised, if it was read. Checked with the 402's. */
  infoToken?: string;
  /** The host said it only simulates payments, so it takes a channel that pays the demo account. */
  mockHost?: boolean;
}

/** A live host serves only channels that pay its own account, so any other deposit would be stuck. */
export const refusesChannel = (
  host: Partial<Pick<MppInfoResponse, "mock_mode" | "provider_address">>,
  payee: string,
) => !host.mock_mode && !!host.provider_address && host.provider_address.trim() !== payee;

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
  infoToken,
  mockHost,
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

  // Never lock a deposit in a token this host would refuse. Nothing has been sent yet.
  // The fresh 402 must name the token itself; the info read earlier can only add a mismatch.
  for (const advertised of infoToken === undefined
    ? [challenge.token_contract_id]
    : [challenge.token_contract_id, infoToken])
    assertHostPaymentToken(
      formatHostLabel(workerUrl),
      [advertised],
      config.tokenContractId,
      config.assetCode,
    );

  // Negotiate v1 (legacy 120B) vs v2 (domain-separated 184B) vouchers and verify network identity.
  if (
    challenge.voucher_version !== undefined &&
    challenge.voucher_version !== 1 &&
    challenge.voucher_version !== 2
  ) {
    throw new Error(`Unsupported MPP voucher version advertised by gateway: ${String(challenge.voucher_version)}.`);
  }
  const voucherVersion: VoucherVersion = challenge.voucher_version === 2 ? 2 : 1;
  if (
    challenge.network_passphrase &&
    challenge.network_passphrase.trim() !== config.networkPassphrase
  ) {
    throw new Error("Gateway network passphrase differs from the configured Stellar network.");
  }
  const expectedNetworkIdHex = getNetworkIdHex(config.networkPassphrase);
  if (
    challenge.network_id_hex &&
    challenge.network_id_hex.trim().toLowerCase() !== expectedNetworkIdHex
  ) {
    throw new Error(
      "Gateway network_id_hex does not match the configured Stellar network. Channel funding blocked.",
    );
  }

  // Real vs Demo provider verification: external mode strictly binds to config.providerAddress
  // and verifies challenge.provider_address before funding so real payouts never route to the
  // browser-generated demo Testnet signer.
  const externalProvider = isExternalProviderMode(config);
  if (
    challenge.provider_address !== undefined &&
    !isValidPublicKey(challenge.provider_address)
  ) {
    throw new Error("Gateway challenge advertised an invalid Stellar provider_address.");
  }
  let effectiveProvider: WalletSigner = provider;
  if (externalProvider) {
    if (!isValidPublicKey(config.providerAddress)) {
      throw new Error("Configured external provider address is not a valid Stellar public key.");
    }
    if (!challenge.provider_address) {
      throw new Error(
        "External provider mode requires the gateway HTTP 402 challenge to advertise provider_address.",
      );
    }
    if (challenge.provider_address.trim() !== config.providerAddress.trim()) {
      throw new Error(
        `Gateway provider_address (${truncateId(challenge.provider_address)}) does not match configured external provider (${truncateId(config.providerAddress)}).`,
      );
    }
    const targetAddr = config.providerAddress.trim();
    effectiveProvider = {
      mode: "session",
      address: targetAddr,
      signTransactionXdr: async () => {
        throw new Error(
          `External provider payouts are settled by ${truncateId(targetAddr)}. The browser cannot sign transactions on behalf of an external provider.`,
        );
      },
    };
  }

  if (
    refusesChannel(
      { mock_mode: mockHost, provider_address: challenge.provider_address },
      effectiveProvider.address,
    )
  )
    throw new Error(
      `${formatHostLabel(workerUrl)} won’t accept a channel opened from this page, so nothing was deposited. Pay from your Starcast Vault, or choose another provider.`,
    );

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
      minStakeUsdc: "10.0000",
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
  // Accounts need test XLM for fees (and the demo provider for its USDC stake later).
  const rolesToFund = externalProvider ? (["buyer"] as const) : (["buyer", "provider"] as const);
  for (const role of rolesToFund) {
    const signer = role === "buyer" ? buyer : effectiveProvider;
    if ((await fetchAccountBalance(signer.address, channelConfig.rpcUrl)).funded) continue;
    status(`Funding Testnet ${role} via Friendbot…`);
    if (!(await fundWithFriendbot(signer.address, channelConfig)).funded)
      throw new Error(`Could not confirm ${role} funding. Try again.`);
  }
  const useRelayChannel =
    unverifiedRelay &&
    (challenge.settlement_mode === "unilateral_relay_v2" ||
      challenge.channel_tier === "unverified_relay");
  const channelTier: ChannelTier = useRelayChannel ? "UnverifiedRelay" : "OpmlVerified";
  const settlementMode =
    challenge.settlement_mode ?? (useRelayChannel ? "unilateral_relay_v2" : "opml_judge_v2");
  await ensureSpendable({
    config: channelConfig,
    signer: buyer,
    neededUnits: deposit,
    purpose: "Starting this chat",
    status,
  });
  const before = await balances(channelConfig, buyer, effectiveProvider);
  status(
    useRelayChannel
      ? `Opening a Tier B relay channel with ${formatUsdcMeter(deposit)} test USDC…`
      : `Opening a channel with ${formatUsdcMeter(deposit)} test USDC…`,
  );
  const { channelId, meta } = useRelayChannel
    ? await invokeMppOpenRelayChannel({
        config: channelConfig,
        client: buyer.address,
        clientEd25519PkHex: getKeypairEd25519PkHex(key),
        provider: effectiveProvider.address,
        modelSlot: model.modelSlot,
        depositStroops: deposit,
        pricePerTokenStroops: price,
        signer: buyer,
        status,
      })
    : await invokeMppOpenChannel({
        config: channelConfig,
        client: buyer.address,
        clientEd25519PkHex: getKeypairEd25519PkHex(key),
        provider: effectiveProvider.address,
        modelSlot: model.modelSlot,
        depositStroops: deposit,
        pricePerTokenStroops: price,
        signer: buyer,
        status,
      });
  return {
    channelId,
    config: channelConfig,
    model,
    buyer,
    provider: effectiveProvider,
    key,
    deposit,
    price,
    opening: meta,
    before,
    voucherVersion,
    channelTier,
    settlementMode,
    ...(externalProvider ? { externalProvider: true } : {}),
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

/** Adds a voucher, or replaces its earlier state. Numbers rise, but some may be missing. */
export const withVoucher = (vouchers: MppSignedVoucher[], v: MppSignedVoucher) =>
  vouchers.some((old) => old.voucherSeq === v.voucherSeq)
    ? vouchers.map((old) => (old.voucherSeq === v.voucherSeq ? v : old))
    : [...vouchers, v];

/** The highest voucher number a chat may have used. */
export const lastNumber = (chat: { vouchers: MppSignedVoucher[]; usedSeq?: number }) =>
  Math.max(chat.usedSeq ?? 0, chat.vouchers.at(-1)?.voucherSeq ?? 0);

// Allocate sequence numbers synchronously, serialize delivery independently of
// the SSE reader, and require an acknowledged final signature before closing.
export function voucherQueue(
  channel: ChatChannel,
  initialSeq: number,
  /** A voucher is sent only once this is done with it. */
  onChange: (v: MppSignedVoucher) => unknown,
) {
  let seq = initialSeq;
  let pending = Promise.resolve();
  const enqueue = (
    streamId: string,
    tokens: number,
    receipt?: MppStreamReceiptEvent,
    paysCharge?: boolean,
  ) => {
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
    const voucherVersion: VoucherVersion = channel.voucherVersion === 2 ? 2 : 1;
    const { clientSigHex } = signMppVoucher(channel.key, {
      ...fields,
      voucherVersion,
      networkPassphrase: channel.config.networkPassphrase,
      channelContractId: channel.config.mppChannelId,
    });
    const voucher: MppSignedVoucher = {
      ...fields,
      streamId,
      clientSigHex,
      voucherVersion,
      isFinal: !!receipt,
      verifiedByServer: false,
      ...(paysCharge ? { paysCharge } : {}),
      signedAtMs: Date.now(),
    };
    const noted = onChange(voucher);
    const delivery = pending.then(async () => {
      await noted;
      const ack = await postMppVoucher(channel.config.opmlWorkerUrl, {
        channel_id: Number(channel.channelId),
        stream_id: streamId,
        voucher_seq: fields.voucherSeq,
        cumulative_tokens: tokens,
        cumulative_amount_stroops: Number(fields.cumulativeAmountStroops),
        trace_root_hex: fields.traceRootHex,
        response_hash_hex: fields.responseHashHex,
        client_sig_hex: clientSigHex,
        ...(voucherVersion === 2 ? { voucher_version: 2 as const } : {}),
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
  /** Agrees to a relay's final charge. Already checked against the channel's price. */
  usageRates?: UsageRates;
  /** An earlier request on this channel that got no answer. */
  asked?: ChatTurn;
  knows: (streamId: string) => boolean;
  signal?: AbortSignal;
  messages: MppChatMessage[];
  queue: ReturnType<typeof voucherQueue>;
  update: (turn: ChatTurn) => void;
  /** Saves what a charge for a request without an answer is checked against, or drops it. */
  saveAsked: (asked?: ChatTurn) => Promise<void>;
  /** The reply broke off, and its receipt is being asked for. */
  onLost: () => void;
  status: (message: string) => void;
}

export async function streamTurn({
  channel,
  settings,
  messages,
  prior,
  priorVoucher,
  usageRates,
  asked,
  knows,
  signal,
  queue,
  update,
  saveAsked,
  onLost,
  status,
}: StreamParams) {
  const { channelId, config, deposit, price, key, model } = channel;
  const effectiveFraud = channel.unverifiedRelay ? false : settings.fraud;
  const turnModel = describeOnChainModel(model, {
    unverifiedRelay: channel.unverifiedRelay,
    bedrockModelId: channel.bedrockModelId,
    region: channel.bedrockRegion,
  });
  const relay = channel.channelTier === "UnverifiedRelay";
  const rates = relay ? usageRates : undefined;
  const bytes = sentBytes(messages);
  // Set from `meta`: the rates the host took on, and the reply limit it set.
  let agreed: UsageRates | undefined;
  let replyLimit = settings.maxTokens;
  const acc = new StreamTextAccumulator();
  const turn: ChatTurn = {
    prompt: messages[messages.length - 1].content,
    streamId: "",
    answer: "",
    thinking: "",
    isThinking: false,
    tokens: 0,
    rate: 0,
    modelSlot: model.modelSlot,
    modelLabel: turnModel.name,
  };
  let opened = false;
  const numbersFor = (agreedRates: UsageRates, m?: MppStreamMetaEvent): OpenReply => ({
    streamId: m?.stream_id ?? "",
    rates: agreedRates,
    price,
    bytes,
    maxNewTokens: replyLimit,
    priorAmount: BigInt(prior) * price,
    priorTokens: prior,
    turnIndex: m?.turn_index,
    limit: deposit,
    modelSlot: model.modelSlot,
    text: "",
  });
  // Saved before the request goes out: the relay may charge for a reply whose response never arrives.
  // The reply may be to any message without an answer, so it would be shown under all of them.
  const prompts = asked ? `${asked.prompt}\n\n${turn.prompt}` : turn.prompt;
  const again = asked && `\n\n${asked.prompt}`.endsWith(`\n\n${turn.prompt}`);
  const waiting: ChatTurn | undefined = rates && {
    ...turn,
    prompt: again ? asked.prompt : prompts,
    open: withEarlier(numbersFor(rates), asked?.open),
  };
  if (waiting) await saveAsked(waiting);
  const { meta, receipt, fetched } = await streamMppInference({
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
    voucherCadenceTokens: VOUCHER_CADENCE,
    simulateFraud: effectiveFraud,
    fraudLayer: settings.layer,
    fraudRow: settings.row,
    fraudDeltaQ10: 500,
    reasoningEffort:
      channel.unverifiedRelay &&
      settings.reasoningEffort &&
      settings.reasoningEffort !== "auto"
        ? settings.reasoningEffort
        : undefined,
    usageRates: rates,
    channelKey: key,
    signal,
    onLost,
    onMeta(m) {
      opened = true;
      if (
        m.channel_id !== Number(channelId) ||
        m.prior_channel_tokens !== prior ||
        m.price_per_token_stroops !== Number(price) ||
        m.deposit_stroops !== Number(deposit) ||
        m.model_slot !== channel.model.modelSlot ||
        // A relay's root only names its list of models, which can change while a chat is open.
        (!relay &&
          m.weights_root.toLowerCase() !== channel.model.modelWeightsRootHex.toLowerCase()) ||
        !acceptsCadence(m.voucher_cadence_tokens) ||
        Boolean(m.simulate_fraud) !== effectiveFraud ||
        !m.stream_id ||
        m.max_new_tokens > settings.maxTokens
      )
        throw new Error("Gateway returned inconsistent channel metadata. No voucher signed.");
      if (rates && m.usage_rates != null) {
        if (!sameRates(m.usage_rates, rates))
          throw new Error("Gateway changed the usage rates. No voucher signed.");
        agreed = rates;
      }
      if (Number.isSafeInteger(m.max_new_tokens)) replyLimit = m.max_new_tokens;
      turn.streamId = m.stream_id;
      // Written down now: should the reply break off, its charge is checked against this.
      if (agreed) turn.open = numbersFor(agreed, m);
      turn.cadence = m.voucher_cadence_tokens;
      update({ ...turn });
      status(`Streaming turn #${m.turn_index} · signing every ${turn.cadence} tokens`);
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
      acc.push(frame.token_text, frame.in_think, frame.elapsed_ms);
      if (turn.open) turn.open = { ...turn.open, text: acc.fullText };
      const view = acc.snapshot();
      turn.thinking = view.thinking;
      turn.answer = view.answer;
      turn.isThinking = view.isThinking;
      turn.thinkingMs = view.thinkingMs;
      turn.tokens++;
      turn.rate = (turn.tokens * 1000) / Math.max(1, frame.elapsed_ms);
      update({ ...turn });
      if (turn.tokens % turn.cadence! === 0) void queue.enqueue(turn.streamId, total);
    },
  }).catch((error) => {
    if (waiting && !turn.streamId) {
      const left = stillAsked(waiting, asked, error, opened, knows);
      // Refused over an earlier reply: that is most likely to the message before this one.
      const older = asked && error instanceof StreamRejected && !!error.unpaid;
      void saveAsked(left && older ? { ...left, prompt: asked.prompt } : left);
    }
    throw error;
  });
  const arrived = { text: acc.fullText, tokens: turn.tokens, maxNewTokens: replyLimit };
  if (fetched && meta && receipt && !fairCount(receipt, arrived)) {
    stopPaying(MISCOUNT, config.opmlWorkerUrl);
    throw new Error(`${MISCOUNT} Nothing was signed for it.`);
  }
  // A fetched receipt may count pieces that never arrived. Kept only once all of it checks out.
  const tokens = fetched && receipt ? receipt.turn_tokens : turn.tokens;
  const total = prior + tokens;
  const expectedLayers = channel.unverifiedRelay ? 0 : channel.model.numLayers;
  // With a final charge, the receipt's totals are judged below instead. One of no units asks
  // for nothing: the pieces that arrived already covered the cost.
  const charged = receipt?.final_charge != null && !(rates && receipt.final_charge.units === 0);
  if (
    !meta ||
    !receipt ||
    receipt.stream_id !== turn.streamId ||
    receipt.channel_id !== Number(channelId) ||
    receipt.turn_index !== meta.turn_index ||
    receipt.turn_tokens !== tokens ||
    BigInt(total) * price > deposit ||
    receipt.prior_channel_tokens !== prior ||
    Boolean(receipt.bait_and_switch_tampered) !== effectiveFraud ||
    (effectiveFraud &&
      (receipt.tampered_layer !== settings.layer || receipt.tampered_row !== settings.row)) ||
    (!charged &&
      (receipt.channel_cumulative_tokens !== total ||
        receipt.tokens_streamed !== total ||
        BigInt(receipt.turn_amount_stroops) !== BigInt(tokens) * price ||
        BigInt(receipt.cumulative_amount_stroops) !== BigInt(total) * price ||
        receipt.channel_cumulative_amount_stroops !== receipt.cumulative_amount_stroops)) ||
    receipt.weights_root.toLowerCase() !== meta.weights_root.toLowerCase() ||
    receipt.model_slot !== meta.model_slot ||
    !Array.isArray(receipt.layer_hashes) ||
    receipt.layer_hashes.length !== expectedLayers ||
    !/^[a-f0-9]{64}$/i.test(receipt.trace_root) ||
    (fetched && receipt.trace_root === ZERO_HASH_32_HEX) ||
    (!fetched && receipt.full_text !== acc.fullText.trim()) ||
    receipt.response_hash !== (await sha256Hex(receipt.full_text))
  )
    throw new Error("Incomplete or inconsistent turn receipt. Final voucher withheld.");
  turn.tokens = tokens;
  const own: OwnNumbers = {
    relay,
    rates: agreed,
    price,
    bytes,
    maxNewTokens: replyLimit,
    streamed: turn.tokens,
    priorAmount: BigInt(prior) * price,
    priorTokens: prior,
    limit: deposit,
  };
  const verdict = charged ? judgeFinalCharge(receipt, own) : undefined;
  const units = verdict?.pay ? verdict.units : 0;
  const declined = verdict && !verdict.pay ? verdict.reason : undefined;
  if (declined) stopPaying(declined, config.opmlWorkerUrl);
  // Settlement signs from this receipt, so a declined charge must not stay in its totals.
  const kept = declined ? declinedReceipt(receipt, own) : receipt;
  const finalOut = acc.finalize(receipt);
  const done: ChatTurn = {
    ...turn,
    ...(declined ? { charge: { units: 0, declined } } : {}),
    receipt: kept,
    thinking: finalOut.thinking || undefined,
    thinkingMs: finalOut.thinkingMs,
    isThinking: false,
    answer: finalOut.answer,
    rate: receipt.tok_per_sec,
  };
  update(done);
  status("Confirming cumulative Ed25519 voucher…");
  const delivery = queue.enqueue(turn.streamId, total + units, kept, units > 0);
  // Counted only once signed: the next turn's prior total must match what the app has signed.
  const signed: ChatTurn = verdict?.pay ? { ...done, charge: { units } } : done;
  if (verdict?.pay) update(signed);
  await delivery;
  if (signed.open) update({ ...signed, open: undefined });
}
