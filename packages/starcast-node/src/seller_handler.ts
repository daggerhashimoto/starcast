/**
 * Answers buyers. It has the same shape as a buyer's `SellerTransport`, so the tunnel, the direct
 * HTTP server and tests all call it the same way.
 */

import {
  AUTH_HEADER,
  type BuyerAccount,
  type CanonicalInferRequest,
  E2EE_HEADER,
  E2EE_REPLY,
  type E2eeHeader,
  E2eeResponseEncryptor,
  type E2eeTurn,
  type FinishReason,
  MAX_CLOCK_SKEW_SEC,
  MAX_REQUEST_AGE_SEC,
  NDJSON_CONTENT_TYPE,
  type OfferingSpec,
  RESERVE_HEADER,
  ResponseHasher,
  SSE_CONTENT_TYPE,
  type SellerOp,
  type SellerRequest,
  type SellerResponse,
  type SellerTransport,
  type SignedRequestAuth,
  type SignedReserveAuth,
  type StreamEvent,
  TOP_UP_HEADER,
  type Usage,
  VOUCHER_HEADER,
  ValidationError,
  WrongDomainError,
  type X25519KeyPair,
  ZERO_USAGE,
  decodeHeaderJson,
  decryptInferRequest,
  deriveE2eeKeys,
  formatStreamEvent,
  parseJsonBody,
  pricingHashHex,
  readE2eeHeader,
  readHex,
  readInferRequest,
  readPluginEvent,
  readRecord,
  readRequestAuth,
  reserveAuthFromJson,
  sha256Hex,
  spendingAuthFromJson,
  topUpAuthFromJson,
  turnCeilingNanodollars,
  verifyRequestAuth,
  type WireDomain,
} from "@starcast/protocol";
import { type Channel, type ChannelBook, type Turn, badAuth } from "./channel_book.js";
import { PluginError, type SellerPlugin } from "./plugin.js";
import { SellerError } from "./seller_error.js";

export interface ServedOffering {
  offering: OfferingSpec;
  plugin: SellerPlugin;
}

export interface SellerHandlerOptions {
  book: ChannelBook;
  domain: WireDomain;
  /** The key that signs manifests and receipts. */
  sellerEd25519PkHex: string;
  /** The key in the manifest that buyers encrypt to. Without it, encrypted requests are refused. */
  e2ee?: X25519KeyPair;
  /** What is on sale right now, by `service_id`. */
  offerings: () => ReadonlyMap<string, ServedOffering>;
  /** Admission can stop while the voucher and close paths stay open. */
  accepting?: () => boolean;
  keepAliveMs: number;
  /** See `SellerPolicy`. */
  cancelDrainTimeoutMs: number;
  now: () => number;
  log: (message: string) => void;
}

/** What is known of a request by the time it is answered, or refused. */
interface Exchange {
  /** Set once the buyer of an encrypted request can read what is encrypted with it. */
  e2ee?: E2eeTurn;
}

export class SellerHandler implements SellerTransport {
  /** Turns that are still being served, so that a stopping node can wait for them. */
  readonly #running = new Set<Promise<void>>();
  readonly #admitting = new Set<Promise<SellerResponse>>();
  readonly #stop = new AbortController();
  #accepting = true;

  constructor(private readonly options: SellerHandlerOptions) {}

  async request(op: SellerOp, request: SellerRequest): Promise<SellerResponse> {
    const exchange: Exchange = {};
    try {
      if (op === "infer") {
        const pending = this.#infer(request, exchange);
        this.#admitting.add(pending);
        try {
          return await pending;
        } finally {
          this.#admitting.delete(pending);
        }
      }
      return jsonResponse(
        200,
        op === "voucher" ? await this.#voucher(request) : await this.#close(request, exchange),
      );
    } catch (err) {
      const error = this.#toSellerError(err);
      return jsonResponse(error.status, error.toBody(exchange.e2ee), error.headers);
    }
  }

  /** Refuses new turns, lets running ones finish for `drainMs`, and then cancels them. */
  async drain(drainMs: number): Promise<void> {
    this.#accepting = false;
    const timer = setTimeout(() => this.#stop.abort(), drainMs);
    await this.finishActive();
    clearTimeout(timer);
    // Channels still waiting to be opened are of no use any more.
    this.#stop.abort();
  }

  async finishActive(): Promise<void> {
    await Promise.allSettled(this.#admitting);
    await Promise.all(this.#running);
  }

  #requireAdmission(): void {
    if (!this.#accepting || this.options.accepting?.() === false) {
      throw new SellerError("overloaded", "This seller is not accepting new work");
    }
  }

  #toSellerError(err: unknown): SellerError {
    if (err instanceof SellerError) return err;
    if (err instanceof WrongDomainError) return new SellerError("wrong_domain", err.message);
    if (err instanceof ValidationError) return new SellerError("invalid_request", err.message);
    this.options.log(`Internal error: ${err instanceof Error ? err.stack : String(err)}`);
    return new SellerError("internal_error", "The seller hit an internal error");
  }

  // --- infer ---------------------------------------------------------------

  async #infer(request: SellerRequest, exchange: Exchange): Promise<SellerResponse> {
    const { book, domain } = this.options;
    const { headers } = request;
    if (!headers[E2EE_HEADER]) this.#requireAdmission();
    const auth = this.#readAuth(request, "infer");
    const { body, e2ee, account } = await this.#decrypt(request, auth);
    exchange.e2ee = e2ee;
    // Bind a pre-execution refusal to the encrypted request. It must never authorize
    // re-routing a request that already reached a plugin.
    this.#requireAdmission();
    const inferRequest = readInferRequest(parseJsonBody(body));
    if (inferRequest.request_id !== auth.request_id) throw badAuth("The signature is for another request_id");

    const served = this.options.offerings().get(inferRequest.service_id);
    if (!served) {
      throw new SellerError("unknown_service", `This seller does not serve ${inferRequest.service_id}`);
    }
    const { offering } = served;
    const { privateRoute } = served.plugin;
    if (privateRoute) {
      const buyer = book.find(auth.channel_id)?.state.buyer ?? account?.buyer;
      if (!e2ee || !buyer || !privateRoute.admits(buyer)) {
        throw new SellerError("invalid_auth", "This route requires encrypted access and prior processor consent");
      }
      if (inferRequest.tools?.length || inferRequest.tool_choice || inferRequest.messages.some((message) =>
        message.content.some((block) => block.type !== "text"))) {
        throw new ValidationError("This route only accepts text without tools");
      }
    }
    if (offering.supports_tools === false && (inferRequest.tools?.length || inferRequest.tool_choice ||
        inferRequest.messages.some((message) => message.content.some((block) =>
          block.type === "tool_result" || block.type === "tool_call")))) {
      throw new ValidationError("This offer does not accept tools");
    }
    if (auth.pricing_hash !== pricingHashHex(offering.pricing_nusd, e2ee?.keys.hashKey)) {
      throw new SellerError("price_changed", "The buyer agreed to other prices than the current ones", {
        pricing_nusd: offering.pricing_nusd,
      });
    }
    if (inferRequest.max_output_tokens > offering.max_output_tokens) {
      throw new ValidationError(`max_output_tokens must be at most ${offering.max_output_tokens}`);
    }

    const bodyBytes = Buffer.byteLength(body, "utf8");
    const maxOutputTokens = inferRequest.max_output_tokens;
    const ceilingNusd = turnCeilingNanodollars(bodyBytes, maxOutputTokens, offering.pricing_nusd);
    this.#requireAdmission();
    const channel = book.find(auth.channel_id) ?? (await this.#open(request, auth, ceilingNusd, account));
    if (!verifyRequestAuth(channel.state.buyerPkHex, auth)) throw badAuth();
    const topUp = headers[TOP_UP_HEADER];
    if (topUp) await this.#topUp(channel, decodeHeaderJson(topUp, TOP_UP_HEADER), domain);
    const voucher = headers[VOUCHER_HEADER];
    if (voucher) await this.#acceptVoucher(channel, decodeHeaderJson(voucher, VOUCHER_HEADER), domain);

    const turn: Turn = {
      requestId: inferRequest.request_id,
      requestHash: auth.request_hash,
      encrypted: e2ee !== undefined,
      serviceId: inferRequest.service_id,
      bodyBytes,
      maxOutputTokens,
      pricing: offering.pricing_nusd,
      ceilingNusd,
      cancel: new AbortController(),
    };
    this.#requireAdmission();
    const current = this.options.offerings().get(inferRequest.service_id);
    if (!current || current.plugin !== served.plugin) throw new SellerError("unknown_service", "This route is unavailable");
    if (auth.pricing_hash !== pricingHashHex(current.offering.pricing_nusd, e2ee?.keys.hashKey)) {
      throw new SellerError("price_changed", "Terms changed before admission", { pricing_nusd: current.offering.pricing_nusd });
    }
    await book.beginTurn(channel, turn);

    const contentType = headers.accept?.includes(NDJSON_CONTENT_TYPE) ? NDJSON_CONTENT_TYPE : SSE_CONTENT_TYPE;
    const reply = new TextQueue();
    const encryptor = e2ee && new E2eeResponseEncryptor(e2ee.keys.resKey, e2ee.context);
    const hasher = new ResponseHasher(e2ee?.keys.hashKey);
    const running = this.#serve(channel, turn, served.plugin, inferRequest, hasher, request.signal, (event) =>
      reply.push(formatStreamEvent(encryptor ? encryptor.encrypt(event) : event, contentType)),
    );
    const keepAlive = setInterval(
      () => reply.push(contentType === SSE_CONTENT_TYPE ? ": keep-alive\n\n" : "\n"),
      this.options.keepAliveMs,
    );
    const finished = running
      .catch((err: unknown) => this.#toSellerError(err))
      .then(() => {
        clearInterval(keepAlive);
        reply.end();
        this.#running.delete(finished);
      });
    this.#running.add(finished);
    return {
      status: 200,
      headers: { "content-type": contentType, ...(encryptor ? { [E2EE_HEADER]: E2EE_REPLY } : {}) },
      body: reply,
    };
  }

  /**
   * The request's body in plain text and, if the buyer encrypted it, the keys for the answer. Anyone can
   * send something to decrypt, also something that a buyer has sent before, so all that can be checked
   * without the body is checked first.
   */
  async #decrypt(
    request: SellerRequest,
    auth: SignedRequestAuth,
  ): Promise<{ body: string; e2ee?: E2eeTurn; account?: BuyerAccount }> {
    const { book } = this.options;
    const header = this.#readE2eeHeader(request);
    if (!header) return { body: request.body };
    const channel = book.find(auth.channel_id);
    let account: BuyerAccount | undefined;
    if (channel) {
      if (!verifyRequestAuth(channel.state.buyerPkHex, auth)) throw badAuth();
      book.checkNew(channel, auth.request_id);
    } else {
      account = await book.checkBuyer(this.#readReserve(request, auth), auth);
    }
    try {
      const e2ee = this.#deriveKeys(header, auth);
      return { body: decryptInferRequest(e2ee.keys.reqKey, e2ee.context, request.body), e2ee, account };
    } catch {
      throw new ValidationError("Could not decrypt the request body");
    }
  }

  /** Undefined for a request that is not encrypted. */
  #readE2eeHeader({ headers }: SellerRequest): E2eeHeader | undefined {
    const { e2ee } = this.options;
    const value = headers[E2EE_HEADER];
    if (value === undefined) return undefined;
    const header = readE2eeHeader(value);
    // No newer manifest will help with that, so it is not the error below.
    if (!e2ee) throw new ValidationError("This seller does not take encrypted requests");
    if (header.seller_x25519_pk !== e2ee.publicKeyHex) {
      // The new key is not in here: nobody signed this error, so a buyer could not trust it.
      throw new SellerError(
        "encryption_key_rotated",
        "The seller rotated its encryption key; refresh the manifest and retry",
      );
    }
    return header;
  }

  #deriveKeys(header: E2eeHeader, auth: SignedRequestAuth): E2eeTurn {
    const { e2ee, sellerEd25519PkHex } = this.options;
    const { channel_id: channelIdHex, request_id: requestId } = auth;
    const keys = deriveE2eeKeys({
      sharedSecret: e2ee!.deriveSharedSecret(header.buyer_x25519_pk),
      buyerPkHex: header.buyer_x25519_pk,
      sellerPkHex: header.seller_x25519_pk,
      channelIdHex,
      requestId,
    });
    return { keys, context: { channelIdHex, requestId, sellerEd25519Pk: sellerEd25519PkHex } };
  }

  #open(
    request: SellerRequest,
    auth: SignedRequestAuth,
    ceilingNusd: bigint,
    account?: BuyerAccount,
  ): Promise<Channel> {
    const reserve = this.#readReserve(request, auth);
    const ends = AbortSignal.any([this.#stop.signal, ...(request.signal ? [request.signal] : [])]);
    return this.options.book.open(reserve, auth, ceilingNusd, ends, account);
  }

  /** The reserve that opens this request's channel. Its signature is not checked yet. */
  #readReserve({ headers }: SellerRequest, auth: SignedRequestAuth): SignedReserveAuth {
    const { book, domain } = this.options;
    if (book.closedAck(auth.channel_id)) {
      throw new SellerError("channel_closed", "This channel is closed; open a new one");
    }
    const header = headers[RESERVE_HEADER];
    if (!header) {
      throw new SellerError("reserve_required", "Send a signed reserve to open this channel", {
        min_reserve_stroops: book.minReserveStroops.toString(),
      });
    }
    const reserve = reserveAuthFromJson(domain, decodeHeaderJson(header, RESERVE_HEADER));
    if (reserve.channelIdHex !== auth.channel_id) throw new ValidationError("The reserve is for another channel");
    return reserve;
  }

  /**
   * Runs one turn until it is billed or dropped. When the buyer leaves, the reply goes on for a
   * moment if that is what it takes to learn its token counts.
   */
  async #serve(
    channel: Channel,
    turn: Turn,
    plugin: SellerPlugin,
    request: CanonicalInferRequest,
    hasher: ResponseHasher,
    buyerLeft: AbortSignal | undefined,
    send: (event: StreamEvent) => void,
  ): Promise<void> {
    const { book, log, cancelDrainTimeoutMs } = this.options;
    let usage: Usage | null = null;
    let finishReason: FinishReason | null = null;
    /** Whether `usage` covers everything that the model server has done so far. */
    let isCounted = true;
    const mustEnd = AbortSignal.any([this.#stop.signal, turn.cancel.signal]);
    const drained = new AbortController();
    let drainTimer: NodeJS.Timeout | undefined;
    const drain = () => {
      if (isCounted) drained.abort();
      else drainTimer = setTimeout(() => drained.abort(), cancelDrainTimeoutMs);
    };
    buyerLeft?.addEventListener("abort", drain, { once: true });
    if (buyerLeft?.aborted) drain();
    const signal = AbortSignal.any([mustEnd, drained.signal]);
    const start = (abort: AbortSignal) => {
      isCounted = false;
      return plugin.infer(request, abort, {
        channelId: channel.state.channelIdHex,
        requestId: turn.requestId,
        source: plugin.privateRoute ? "private_trial" : "unclassified",
      });
    };
    try {
      for await (const raw of untilAborted(start, signal)) {
        // Buyers hash what they can read, so nothing else may be hashed or sent.
        const event = readPluginEvent(raw);
        if (event.type === "delta") {
          hasher.add(event);
          isCounted = false;
        }
        if (event.type === "usage") {
          const { type: _type, ...counts } = event;
          usage = counts;
          isCounted = true;
        }
        if (event.type === "done") {
          if (event.finish_reason === "error") throw new PluginError("The model server failed", true);
          finishReason = event.finish_reason;
        }
        send(event);
        if (isCounted && buyerLeft?.aborted) finishReason ??= "cancelled";
        if (finishReason) break;
      }
      if (!finishReason) throw new PluginError("The model server broke off the reply", true);
    } catch (err) {
      if (!signal.aborted) {
        await book.unbilled(channel, turn, "failed");
        if (!(err instanceof PluginError)) this.#toSellerError(err);
        const error =
          err instanceof PluginError
            ? { code: "upstream_error", message: err.message, retryable: err.retryable }
            : { code: "internal_error", message: "The seller hit an internal error", retryable: true };
        send({ type: "error", error });
        return;
      }
      finishReason ??= "cancelled";
    } finally {
      clearTimeout(drainTimer);
      buyerLeft?.removeEventListener("abort", drain);
    }

    if (!usage) log(`${plugin.name} reported no token counts for ${turn.requestId}, so it is not billed`);
    const receipt = await book.finishTurn(channel, turn, {
      usage: usage ?? ZERO_USAGE,
      finishReason,
      responseHash: hasher.digestHex(),
      isUncounted: (buyerLeft?.aborted ?? false) && !isCounted && !mustEnd.aborted,
    });
    if (receipt) send({ type: "receipt", receipt });
  }

  // --- voucher and close ---------------------------------------------------

  async #voucher(request: SellerRequest): Promise<unknown> {
    const { book, domain } = this.options;
    const raw = readRecord(parseJsonBody(request.body), "body");
    const payments = [raw.topup, raw.voucher].filter((payment) => payment !== undefined);
    if (payments.length === 0) throw new ValidationError("Send a voucher, a topup, or both");
    const [id, other = id] = payments.map((payment) =>
      readHex(readRecord(payment, "payment").channel_id, "channel_id", 32),
    );
    if (id !== other) throw new ValidationError("The voucher and the topup are for different channels");

    const channel = book.require(id!);
    if (raw.topup !== undefined) await this.#topUp(channel, raw.topup, domain);
    if (raw.voucher !== undefined) await this.#acceptVoucher(channel, raw.voucher, domain);
    return book.ack(channel);
  }

  async #close(request: SellerRequest, exchange: Exchange): Promise<unknown> {
    const { book } = this.options;
    const auth = this.#readAuth(request, "close");
    const { channel_id: id } = readRecord(parseJsonBody(request.body), "body");
    if (id !== auth.channel_id) throw badAuth("The signature is for another channel");
    const closed = book.closedAck(auth.channel_id);
    if (closed) return closed;
    const channel = book.require(auth.channel_id);
    if (!verifyRequestAuth(channel.state.buyerPkHex, auth)) throw badAuth();
    // The signature covers this header, so its key is the buyer's, and nobody else can read a refusal.
    const header = this.#readE2eeHeader(request);
    if (header) {
      try {
        exchange.e2ee = this.#deriveKeys(header, auth);
      } catch {
        throw new ValidationError(`The key in ${E2EE_HEADER} cannot be used`);
      }
    }
    return book.closeForBuyer(channel, header !== undefined);
  }

  async #topUp(channel: Channel, value: unknown, domain: WireDomain): Promise<void> {
    const topUp = topUpAuthFromJson(domain, value);
    if (topUp.channelIdHex !== channel.state.channelIdHex) {
      throw new ValidationError("The topup is for another channel");
    }
    await this.options.book.topUp(channel, topUp);
  }

  async #acceptVoucher(channel: Channel, value: unknown, domain: WireDomain): Promise<void> {
    const voucher = spendingAuthFromJson(domain, value);
    if (voucher.channelIdHex !== channel.state.channelIdHex) {
      throw new ValidationError("The voucher is for another channel");
    }
    await this.options.book.acceptVoucher(channel, voucher);
  }

  /**
   * Checks everything about the signed header but the signature, which needs the channel's key. No key
   * may be derived from the encryption header before both are done.
   */
  #readAuth(request: SellerRequest, op: SignedRequestAuth["op"]): SignedRequestAuth {
    const header = request.headers[AUTH_HEADER];
    if (!header) throw badAuth(`The ${AUTH_HEADER} header is missing`);
    let auth: SignedRequestAuth;
    try {
      auth = readRequestAuth(decodeHeaderJson(header, AUTH_HEADER));
    } catch (err) {
      throw badAuth(err instanceof Error ? err.message : undefined);
    }
    const age = this.options.now() / 1000 - auth.issued_at_unix;
    if (auth.op !== op) throw badAuth("The signature is for another operation");
    if (age > MAX_REQUEST_AGE_SEC || age < -MAX_CLOCK_SKEW_SEC) {
      throw badAuth("The signature is too old, or the buyer's clock is wrong");
    }
    if (auth.request_hash !== sha256Hex(request.body)) throw badAuth("The signature is for another body");
    const e2eeHeader = request.headers[E2EE_HEADER];
    if (auth.e2ee_hash === undefined) {
      if (e2eeHeader !== undefined) throw badAuth("The encryption header is not covered by the signature");
    } else if (e2eeHeader === undefined || sha256Hex(e2eeHeader) !== auth.e2ee_hash) {
      throw badAuth("The signature does not match the encryption header");
    }
    return auth;
  }
}

// ---------------------------------------------------------------------------

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): SellerResponse {
  const reply = new TextQueue();
  reply.push(JSON.stringify(body));
  reply.end();
  return { status, headers: { "content-type": "application/json", ...headers }, body: reply };
}

/** Text on its way to one reader. A reply's length is bounded by the tokens the buyer asked for. */
class TextQueue implements AsyncIterable<string> {
  #chunks: string[] = [];
  #ended = false;
  #wake: () => void = () => {};

  push(text: string): void {
    this.#chunks.push(text);
    this.#wake();
  }

  end(): void {
    this.#ended = true;
    this.#wake();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string> {
    for (;;) {
      if (this.#chunks.length > 0) {
        const text = this.#chunks.join("");
        this.#chunks = [];
        yield text;
      } else if (this.#ended) {
        return;
      } else {
        await new Promise<void>((resolve) => {
          this.#wake = resolve;
        });
      }
    }
  }
}

/** Stops at once when `signal` aborts, even if the source does not listen to it. */
async function* untilAborted<T>(
  start: (signal: AbortSignal) => AsyncIterable<T>,
  signal: AbortSignal,
): AsyncGenerator<T> {
  signal.throwIfAborted();
  const stop = new AbortController();
  const aborted = new Promise<never>((_, reject) => {
    stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true });
  });
  aborted.catch(() => {});
  const abort = () => stop.abort();
  signal.addEventListener("abort", abort, { once: true });
  const iterator = start(stop.signal)[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted]);
      if (next.done) return;
      yield next.value;
    }
  } finally {
    signal.removeEventListener("abort", abort);
    // Also frees the model server when a reply ends early for any other reason.
    stop.abort();
    Promise.resolve(iterator.return?.()).catch(() => {});
  }
}
