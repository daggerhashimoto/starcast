import type {
  ContractConfig,
  MppChatMessage,
  MppStreamReceiptEvent,
  OpmlModelConfig,
  UsageRates,
} from "../types/soroban";
import {
  declinedReceipt,
  fairCount,
  judgeFinalCharge,
  MISCOUNT,
  replyRoom,
  sameRates,
  sentBytes,
  stopPaying,
  type OwnNumbers,
} from "./finalCharge";
import {
  ZERO_HASH_32_HEX,
  getKeypairEd25519PkHex,
  ContextLengthError,
  postMppVoucher,
  probeMpp402Challenge,
  StreamRejected,
  streamMppInference,
} from "./mpp";
import {
  acceptsCadence,
  PriceChange,
  VOUCHER_CADENCE,
  type ChatTurn,
  type TurnSettings,
} from "./mppChat";
import { bytesToHex, sha256Hex } from "./stellar";
import { saveCharge } from "./unpaid";
import type { LeaseHandle, VaultVoucher } from "./useVault";
import { StreamTextAccumulator } from "./thinking";
import { buildVaultVoucherPreimage, leaseWire, type LeaseTicket } from "./vault";

/** Lease problems that a new lease fixes. The gateway reports them before it bills a token. */
const staleLease = new Set([
  "lease_total_mismatch",
  "lease_busy",
  "lease_released",
  "lease_claimed",
  "lease_exhausted",
  "vault_lease_expired",
]);
export const needsNewLease = (error: unknown) =>
  error instanceof StreamRejected && staleLease.has(error.code);
const rejectsLease = (error: unknown) =>
  needsNewLease(error) ||
  (error instanceof StreamRejected && /^(vault_lease_|vault_tier_|invalid_router_)/.test(error.code));

/** Signs over the lease's running total. Voucher numbers are lease-wide, across every chat. */
export async function signVaultVoucher(
  handle: LeaseHandle,
  fields: Omit<VaultVoucher, "voucherSeq" | "clientSigHex">,
): Promise<VaultVoucher> {
  const lease = handle.current();
  if (fields.cumulativeAmount <= 0n || fields.cumulativeAmount > lease.cap)
    throw new Error("Lease limit exceeded. No voucher was signed.");
  const voucherSeq = lease.seq + 1;
  // Reserve the number before anything can fail, so it is never used twice.
  handle.save({ seq: voucherSeq, spent: fields.cumulativeAmount });
  const preimage = await buildVaultVoucherPreimage(handle.domain, { ...lease, ...fields, voucherSeq });
  return { ...fields, voucherSeq, clientSigHex: bytesToHex(handle.key.sign(preimage)) };
}

function leaseVouchers(handle: LeaseHandle, workerUrl: string, modelSlot: number) {
  let pending = Promise.resolve();
  function enqueue(
    streamId: string,
    amount: bigint,
    receipt?: MppStreamReceiptEvent,
    paysCharge?: boolean,
  ) {
    // Noted before it is sent: arrived or not, this reply is never signed for another total.
    if (receipt) saveCharge(handle, streamId, { signed: amount });
    const signed = signVaultVoucher(handle, {
      streamId,
      modelSlot,
      cumulativeAmount: amount,
      traceRootHex: receipt?.trace_root ?? ZERO_HASH_32_HEX,
      responseHashHex: receipt?.response_hash ?? ZERO_HASH_32_HEX,
    });
    const delivery = pending.then(async () => {
      const voucher = await signed;
      // The provider takes no more requests until this arrives, so the next one hands it over again.
      if (paysCharge) handle.save({ final: voucher, unsentCharge: true });
      const { vaultId, leaseId } = handle.current();
      const ack = await postMppVoucher(workerUrl, {
        stream_id: streamId,
        vault_id: Number(vaultId),
        lease_id: Number(leaseId),
        model_slot: modelSlot,
        voucher_seq: voucher.voucherSeq,
        cumulative_amount_stroops: Number(amount),
        trace_root_hex: voucher.traceRootHex,
        response_hash_hex: voucher.responseHashHex,
        client_sig_hex: voucher.clientSigHex,
      });
      if (
        !ack.ok ||
        !ack.verified_ed25519 ||
        ack.vault_id !== Number(vaultId) ||
        ack.lease_id !== Number(leaseId) ||
        ack.voucher_seq !== voucher.voucherSeq ||
        ack.cumulative_amount_stroops !== Number(amount) ||
        ack.is_final_settlement_voucher !== !!receipt
      )
        throw new Error("Gateway returned a mismatched voucher acknowledgement.");
      if (receipt) {
        handle.save({ final: voucher, renew: !!ack.lease_renew_suggested, unsentCharge: false });
        saveCharge(handle, streamId);
      }
      return voucher;
    });
    // A later cumulative voucher supersedes a failed interim delivery.
    pending = delivery.then(
      () => undefined,
      () => undefined,
    );
    return delivery;
  }
  return { enqueue, drain: () => pending };
}

/** Signs for a reply that broke off earlier, on the lease that paid for it. */
export function payLeaseReply(
  handle: LeaseHandle,
  workerUrl: string,
  modelSlot: number,
  reply: { streamId: string; total: bigint; receipt: MppStreamReceiptEvent; units: number },
) {
  return leaseVouchers(handle, workerUrl, modelSlot).enqueue(
    reply.streamId,
    reply.total,
    reply.receipt,
    reply.units > 0,
  );
}

interface VaultTurnParams {
  handle: LeaseHandle;
  config: ContractConfig;
  model: OpmlModelConfig;
  modelLabel: string;
  /** Sent as `model` to a relay that serves several. */
  relayModelId?: string;
  price: bigint;
  settings: TurnSettings;
  messages: MppChatMessage[];
  /** Agrees to a relay's final charge. Already checked against `price`. */
  usageRates?: UsageRates;
  /** The relay refused this message over an earlier reply, which has been settled since. */
  settled?: boolean;
  signal: AbortSignal;
  update: (turn: ChatTurn) => void;
  status: (message: string) => void;
}

/** One reply paid from a vault lease. Checks every total here before it signs for it. */
export async function streamVaultTurn(params: VaultTurnParams) {
  const { handle, config, model, price, settings, messages, update, status } = params;
  const workerUrl = config.opmlWorkerUrl;
  const lease = handle.current();
  const { tier, vaultId, leaseId, provider } = lease;
  const relay = tier === "UnverifiedRelay";
  const prior = lease.spent;
  const fraud = !relay && settings.fraud;
  const rates = relay ? params.usageRates : undefined;
  const bytes = sentBytes(messages);
  const affordable = rates
    ? replyRoom(rates, bytes, lease.cap - prior, price)
    : (lease.cap - prior) / price;
  const limit = BigInt(settings.maxTokens) < affordable ? settings.maxTokens : Number(affordable);
  if (limit < 1)
    throw new Error(
      rates
        ? "This lease can’t cover the input and another token."
        : "This lease can’t cover another token.",
    );
  const queue = leaseVouchers(handle, workerUrl, model.modelSlot);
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
    modelLabel: params.modelLabel,
    payment: { vaultId, leaseId, provider, tier, price, workerUrl, model },
  };
  const ticket: LeaseTicket = {
    provider,
    leaseId,
    tier,
    cap: lease.cap,
    expiryLedger: lease.expiryLedger,
    routerPkHex: lease.routerPkHex,
    routerSigHex: lease.routerSigHex,
  };
  const amountAfter = (tokens: number) => prior + BigInt(tokens) * price;
  let opened = false;
  // Set from `meta`: the rates the host took on, and the reply limit it set.
  let agreed: UsageRates | undefined;
  let replyLimit = limit;
  // A final charge has been signed for.
  let owed = false;
  // What a charge is checked against, saved on the lease, which outlives this tab. No text.
  const numbersFor = (streamId: string, maxNewTokens: number, agreedRates: UsageRates) => ({
    streamId,
    rates: agreedRates,
    price,
    bytes,
    maxNewTokens,
    priorAmount: prior,
    limit: lease.cap,
    vaultContractId: handle.domain.vaultContractId,
    modelSlot: model.modelSlot,
    weightsRoot: model.modelWeightsRootHex,
  });
  // Saved before the request goes out: the relay may charge for a reply whose response never
  // arrives. An older request still waiting keeps its place, since the relay asks about that first.
  const asking = !!rates && (params.settled || !lease.asked);
  if (asking) await handle.save({ asked: numbersFor("", limit, rates) });
  try {
    const { meta, receipt, fetched } = await streamMppInference({
      workerUrl,
      messages,
      model: params.relayModelId,
      vault: {
        lease: leaseWire(handle.domain, lease),
        priorAmount: prior,
        ...(lease.final
          ? {
              priorVoucher: {
                voucher_seq: lease.final.voucherSeq,
                cumulative_amount_stroops: Number(lease.final.cumulativeAmount),
                trace_root_hex: lease.final.traceRootHex,
                response_hash_hex: lease.final.responseHashHex,
                client_sig_hex: lease.final.clientSigHex,
                model_slot: lease.final.modelSlot,
              },
            }
          : {}),
      },
      clientEd25519PkHex: getKeypairEd25519PkHex(handle.key),
      pricePerTokenStroops: price,
      maxNewTokens: limit,
      voucherCadenceTokens: VOUCHER_CADENCE,
      simulateFraud: fraud,
      fraudLayer: settings.layer,
      fraudRow: settings.row,
      fraudDeltaQ10: 500,
      reasoningEffort:
        relay && settings.reasoningEffort && settings.reasoningEffort !== "auto"
          ? settings.reasoningEffort
          : undefined,
      usageRates: rates,
      signal: params.signal,
      onMeta(m) {
        opened = true;
        if (Number.isSafeInteger(m.price_per_token_stroops) && m.price_per_token_stroops > 0) {
          const quoted = BigInt(m.price_per_token_stroops);
          if (quoted !== price) throw new PriceChange(price, quoted);
        }
        if (
          m.price_per_token_stroops !== Number(price) ||
          m.vault_id !== Number(vaultId) ||
          m.lease_id !== Number(leaseId) ||
          m.prior_lease_amount_stroops !== Number(prior) ||
          m.model_slot !== model.modelSlot ||
          m.weights_root.toLowerCase() !== model.modelWeightsRootHex.toLowerCase() ||
          !acceptsCadence(m.voucher_cadence_tokens) ||
          Boolean(m.simulate_fraud) !== fraud ||
          !m.stream_id ||
          m.max_new_tokens > limit
        )
          throw new Error("Gateway returned inconsistent lease metadata. No voucher signed.");
        if (rates && m.usage_rates != null) {
          if (!sameRates(m.usage_rates, rates))
            throw new Error("Gateway changed the usage rates. No voucher signed.");
          agreed = rates;
        }
        if (Number.isSafeInteger(m.max_new_tokens)) replyLimit = m.max_new_tokens;
        turn.streamId = m.stream_id;
        // Written down now: should the reply break off, its charge is checked against this.
        const numbers = agreed && numbersFor(m.stream_id, replyLimit, agreed);
        if (numbers) turn.open = { ...numbers, text: "" };
        // A relay starts no reply for a key that owes it, so this replaces what was saved before.
        handle.save({ openCharge: numbers, asked: undefined });
        turn.cadence = m.voucher_cadence_tokens;
        update({ ...turn });
        status(`Streaming · signing every ${turn.cadence} tokens`);
      },
      onToken(frame) {
        const amount = amountAfter(turn.tokens + 1);
        if (
          !turn.streamId ||
          frame.stream_id !== turn.streamId ||
          frame.turn_tokens !== turn.tokens + 1 ||
          frame.turn_tokens > limit ||
          BigInt(frame.cumulative_amount_stroops) !== amount ||
          amount > lease.cap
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
        if (turn.tokens % turn.cadence! === 0) {
          queue.enqueue(turn.streamId, amount).catch(() => undefined);
        } else handle.meter(amount);
      },
    });
    const arrived = { text: acc.fullText, tokens: turn.tokens, maxNewTokens: replyLimit };
    if (fetched && meta && receipt && !fairCount(receipt, arrived)) {
      handle.retire();
      saveCharge(handle, turn.streamId);
      stopPaying(MISCOUNT, workerUrl, provider);
      throw new Error(`${MISCOUNT} Nothing was signed for it.`);
    }
    // A fetched receipt may count pieces that never arrived. Kept only once all of it checks out.
    const tokens = fetched && receipt ? receipt.turn_tokens : turn.tokens;
    const amount = amountAfter(tokens);
    // With a final charge, the receipt's totals are judged below instead. One of no units asks
    // for nothing: the pieces that arrived already covered the cost.
    const charged = receipt?.final_charge != null && !(rates && receipt.final_charge.units === 0);
    if (
      !meta ||
      !receipt ||
      receipt.stream_id !== turn.streamId ||
      receipt.vault_id !== Number(vaultId) ||
      receipt.lease_id !== Number(leaseId) ||
      receipt.turn_tokens !== tokens ||
      amount > lease.cap ||
      (!charged &&
        (BigInt(receipt.turn_amount_stroops) !== BigInt(tokens) * price ||
          BigInt(receipt.cumulative_amount_stroops) !== amount)) ||
      Boolean(receipt.bait_and_switch_tampered) !== fraud ||
      (fraud &&
        (receipt.tampered_layer !== settings.layer || receipt.tampered_row !== settings.row)) ||
      receipt.weights_root.toLowerCase() !== meta.weights_root.toLowerCase() ||
      receipt.model_slot !== meta.model_slot ||
      !Array.isArray(receipt.layer_hashes) ||
      receipt.layer_hashes.length !== (relay ? 0 : model.numLayers) ||
      !/^[a-f0-9]{64}$/i.test(receipt.trace_root) ||
      receipt.trace_root === ZERO_HASH_32_HEX ||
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
      priorAmount: prior,
      limit: lease.cap,
    };
    const verdict = charged ? judgeFinalCharge(receipt, own) : undefined;
    const units = verdict?.pay ? verdict.units : 0;
    const declined = verdict && !verdict.pay ? verdict.reason : undefined;
    if (declined) {
      handle.retire();
      saveCharge(handle, turn.streamId);
      stopPaying(declined, workerUrl, provider);
    }
    const kept = declined ? declinedReceipt(receipt, own) : receipt;
    const total = amount + BigInt(units) * price;
    const finalOut = acc.finalize(receipt);
    // On the reply too: a later reply on this lease takes over the lease's record.
    if (turn.open) turn.open = { ...turn.open, signed: total };
    const finalizedTurn: ChatTurn = {
      ...turn,
      ...(verdict ? { charge: { units, declined } } : {}),
      receipt: kept,
      thinking: finalOut.thinking || undefined,
      thinkingMs: finalOut.thinkingMs,
      isThinking: false,
      answer: finalOut.answer,
      rate: receipt.tok_per_sec,
    };
    update(finalizedTurn);
    if (total === 0n) {
      saveCharge(handle, turn.streamId);
      update({ ...finalizedTurn, open: undefined });
      return; // Nothing is payable on this lease, so there is nothing to sign.
    }
    status("Confirming the reply voucher…");
    owed = units > 0;
    const voucher = await queue.enqueue(turn.streamId, total, kept, owed);
    update({
      ...finalizedTurn,
      open: undefined,
      payment: { ...turn.payment!, lease: ticket, voucher },
    });
    // A later honest voucher would let the provider claim around this mismatch.
    if (fraud) handle.retire();
  } catch (error) {
    // A browser may send a request again by itself when its connection drops. The second copy is
    // then refused over the reply that the first one got, so these numbers are still needed.
    const unpaid = error instanceof StreamRejected && error.code === "final_charge_unpaid";
    // Refused outright, or started on terms this app won't take: nothing here to pay for.
    const refused =
      !unpaid && (error instanceof StreamRejected || error instanceof ContextLengthError);
    const waiting = handle.current().asked;
    if (asking && !turn.streamId && (opened || refused)) handle.save({ asked: undefined });
    else if (!asking && rates && !opened && !refused && !unpaid && waiting)
      handle.save({ asked: { ...waiting, crowded: true } });
    // Once a turn has opened, the provider's total for this lease may differ from ours.
    // A signed charge keeps the lease: only a request on it can deliver that voucher again.
    if (!owed && (opened || rejectsLease(error))) handle.retire();
    if (error instanceof StreamRejected && !needsNewLease(error)) {
      const quoted =
        error.challenge?.price_per_token_stroops ??
        (error.code === "price_below_minimum" || /price/i.test(error.message)
          ? await probeMpp402Challenge(workerUrl, "Price check", limit, 8_000, params.relayModelId).then(
              ({ challenge }) => challenge.price_per_token_stroops,
              () => undefined,
            )
          : undefined);
      if (quoted && Number.isSafeInteger(quoted) && BigInt(quoted) !== price)
        throw new PriceChange(price, BigInt(quoted));
    }
    throw error;
  } finally {
    await queue.drain();
    handle.save({ spent: handle.current().spent });
  }
}
