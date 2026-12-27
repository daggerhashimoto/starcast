/**
 * The directory's HTTP and WebSocket server.
 *
 *   POST /v1/manifests               a seller publishes its signed manifest
 *   GET  /v1/offerings               buyers find sellers
 *   GET  /v1/telemetry/quality       what probes found, also about sellers that are not listed
 *   GET  /v1/health
 *   WSS  /v1/tunnel                  a seller connects from behind NAT
 *   POST /v1/route/:sellerId/infer   buyer requests, passed on through the seller's tunnel
 *   POST /v1/route/:sellerId/voucher
 *   POST /v1/route/:sellerId/close
 *   POST /v1/testnet/faucet          demo USDC for new visitors, if the operator turned it on
 */

import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  BodyTooLargeError,
  E2EE_HEADER,
  type ErrorBody,
  HttpSellerTransport,
  MAX_BODY_BYTES,
  ManifestError,
  OFFERING_SORTS,
  type OfferingFilter,
  type OfferingSpec,
  type OfferingsResponse,
  type PublishResponse,
  SELLER_OPS,
  SSE_CONTENT_TYPE,
  SellerConnection,
  type SellerOp,
  type SettlementChain,
  TUNNEL_PATH,
  VERIFICATION_TIERS,
  ValidationError,
  parseJsonBody,
  readFinite,
  readInteger,
  readOneOf,
  readRecord,
  readTextBody,
  sendJson,
  streamText,
} from "@starcast/protocol";
import { CorsPolicy, ORIGIN_NOT_ALLOWED } from "./cors.js";
import { type OfferingTelemetry, type QualityPolicy, QualityTracker } from "./quality.js";
import { Registry, RegistryError, type SellerEntry, findOfferings } from "./registry.js";
import { SecretShopper, SellerBudgetError, ShopperError, type ShopperOptions } from "./shopper.js";
import { StateFile } from "./state_file.js";
import {
  FaucetError,
  TestnetFaucet,
  type TestnetFaucetOptions,
  type TrustedIpHeader,
  clientIp,
  readTrustedIpHeader,
} from "./testnet_faucet.js";
import {
  TunnelBroker,
  type TunnelBrokerOptions,
  TunnelError,
  type TunnelErrorCode,
  pickHeaders,
} from "./tunnel_broker.js";

export interface DirectoryOptions {
  chain: SettlementChain;
  /** Address that nodes and buyers use, such as `https://directory.example.com`. */
  publicUrl?: string;
  /** Buys probes. Without it nothing is listed, unless `allowUnprobed` is set. */
  shopper?: ShopperOptions;
  /** List offerings that were never probed. */
  allowUnprobed?: boolean;
  /** Accept `direct` sellers on local hosts. For development only. */
  allowLocalEndpoints?: boolean;
  maxSellers?: number;
  quality?: Partial<QualityPolicy>;
  tunnel?: Omit<TunnelBrokerOptions, "audiences" | "now">;
  /** How often to look for due probes. 0 leaves it to `runDueProbes`. */
  probeTickMs?: number;
  /** How often to get back reserves that sellers did not release. 0 leaves it to `reclaimChannels`. */
  reclaimTickMs?: number;
  /** Keeps what the probes found, and the shopper's open channels, across restarts. */
  stateFile?: string;
  /** Web apps that may call this server from a browser, such as `https://app.example.com`. */
  corsOrigins?: readonly string[];
  /** Gives demo USDC to new visitors. Only for `stellar-testnet`. */
  testnetFaucet?: TestnetFaucetOptions;
  /**
   * The header in which a proxy on this machine passes on the visitor's IP, for the faucet's limits. It
   * has to overwrite what visitors send, or for `x-forwarded-for` add to it. No header is read without it.
   */
  trustedIpHeader?: TrustedIpHeader;
  now?: () => number;
  log?: (message: string) => void;
}

/** The answer of `GET /v1/telemetry/quality`. */
export interface QualityTelemetryResponse {
  generated_at_unix: number;
  /** Whether this directory probes at all. */
  probing: boolean;
  offerings: OfferingTelemetry[];
}

/** Room for `MAX_OFFERINGS` offerings of usual size. */
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_FAUCET_BODY_BYTES = 1_024;
const STATE_VERSION = 1;
const MAX_CONCURRENT_PROBES = 4;
const DEFAULT_LIMIT = 100;

const FORWARDED_RESPONSE_HEADERS = ["content-type", "retry-after", E2EE_HEADER];
/** What sellers answer with. Anything else, such as a web page, would get to run as the directory's own. */
const SELLER_CONTENT_TYPES = ["application/json", SSE_CONTENT_TYPE];
const UNKNOWN_CONTENT_TYPE = "application/octet-stream";

const TUNNEL_STATUS: Record<TunnelErrorCode, number> = {
  body_too_large: 413,
  seller_offline: 503,
  seller_timeout: 504,
  too_many_streams: 429,
  tunnel_error: 502,
};

interface DueProbe {
  seller: SellerEntry;
  serviceId: string;
  dueAt: number;
  isExpiring: boolean;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
    readonly retryAfterSec?: number,
  ) {
    super(message);
  }
}

export class DirectoryServer {
  readonly quality: QualityTracker;
  readonly #registry: Registry;
  readonly #broker: TunnelBroker;
  readonly #shopper: SecretShopper | null;
  readonly #cors: CorsPolicy;
  readonly #faucet: TestnetFaucet | null;
  readonly #trustedIpHeader: TrustedIpHeader | undefined;
  readonly #http: Server;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  /** Sellers that are being probed right now. */
  readonly #probing = new Set<string>();
  /** The one of them that got the place kept for offerings about to drop off the list. */
  #renewing: string | null = null;
  readonly #state: StateFile | null;
  #audiences: string[] = [];
  readonly #ticks: NodeJS.Timeout[] = [];

  constructor(private readonly options: DirectoryOptions) {
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => {});
    if (options.testnetFaucet && options.chain !== "stellar-testnet") {
      throw new Error(`A Testnet faucet cannot run on ${options.chain}`);
    }
    this.#faucet = options.testnetFaucet
      ? new TestnetFaucet(options.testnetFaucet, this.#now, this.#log)
      : null;
    this.#trustedIpHeader = readTrustedIpHeader(options.trustedIpHeader);
    this.#cors = new CorsPolicy(options.corsOrigins);
    this.#shopper = options.shopper
      ? new SecretShopper(
          { now: this.#now, ...options.shopper },
          { save: async () => this.#state?.save(), log: this.#log },
        )
      : null;
    this.quality = new QualityTracker({
      initialStatus: options.allowUnprobed ? "listed" : "pending",
      now: this.#now,
      ...(options.quality ? { policy: options.quality } : {}),
    });
    this.#state = options.stateFile ? this.#openState(options.stateFile) : null;
    this.#registry = new Registry({
      chain: options.chain,
      allowLocalEndpoints: options.allowLocalEndpoints ?? false,
      maxSellers: options.maxSellers ?? 1_000,
      now: this.#now,
    });
    this.#broker = new TunnelBroker({
      ...options.tunnel,
      audiences: () => this.#audiences,
      now: this.#now,
    });
    this.#http = createServer((request, response) => void this.#handle(request, response));
    this.#http.on("upgrade", (request, socket, head) => {
      // Node takes its own listener off an upgraded socket, and an error nobody hears ends the process.
      socket.on("error", () => socket.destroy());
      if (pathOf(request) === TUNNEL_PATH) {
        this.#broker.handleUpgrade(request, socket, head);
      } else {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      }
    });
  }

  #openState(path: string): StateFile {
    const saved = StateFile.read(path);
    let shopperState: unknown = null;
    if (saved !== null) {
      try {
        const raw = readRecord(saved, "state");
        readInteger(raw.version, "version", STATE_VERSION, STATE_VERSION);
        this.quality.restore(raw.quality);
        shopperState = raw.shopper ?? null;
        if (shopperState !== null) this.#shopper?.restore(shopperState);
      } catch (err) {
        throw new Error(`${path} cannot be used: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return new StateFile(path, () => ({
      version: STATE_VERSION,
      quality: this.quality.state(),
      // A run without a shopper must not forget the reserves that an earlier one left locked.
      shopper: this.#shopper ? this.#shopper.state() : shopperState,
    }));
  }

  /** Starts listening and returns the local URL. */
  async listen(port = 0, host = "127.0.0.1"): Promise<string> {
    // Now rather than after the first probe, so that a wrong path is noticed.
    await this.#state?.save();
    await new Promise<void>((resolve, reject) => {
      this.#http.once("error", reject);
      this.#http.listen(port, host, () => {
        this.#http.off("error", reject);
        resolve();
      });
    });
    const { port: actualPort } = this.#http.address() as AddressInfo;
    const local = ["127.0.0.1", "localhost", "[::1]"].map((name) => `${name}:${actualPort}`);
    this.#audiences = this.options.publicUrl ? [new URL(this.options.publicUrl).host] : local;
    const every = (ms: number, run: () => Promise<void>) => {
      if (this.#shopper && ms > 0) this.#ticks.push(setInterval(() => void run(), ms));
    };
    every(this.options.probeTickMs ?? 5_000, () => this.runDueProbes());
    every(this.options.reclaimTickMs ?? 60_000, () => this.reclaimChannels());
    return `http://${host.includes(":") ? `[${host}]` : host}:${actualPort}`;
  }

  async close(): Promise<void> {
    for (const tick of this.#ticks) clearInterval(tick);
    this.#broker.close();
    await new Promise<void>((resolve) => {
      this.#http.close(() => resolve());
      this.#http.closeAllConnections();
    });
    await this.#saveState();
  }

  async #saveState(): Promise<void> {
    await this.#state?.save().catch((err: unknown) => {
      this.#log(`WARNING: the state is not on disk: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  // --- Probing -------------------------------------------------------------

  #isOnline({ sellerId, manifest }: SellerEntry): boolean {
    return manifest.endpoint_mode === "direct" || this.#broker.isOnline(sellerId);
  }

  #connect({ sellerId, manifest }: SellerEntry): SellerConnection {
    return new SellerConnection(
      manifest.endpoint_url
        ? new HttpSellerTransport(`${manifest.endpoint_url}/v1`)
        : this.#broker.transportFor(sellerId),
    );
  }

  /**
   * Probes what is due, one offering per seller at a time. Sellers take turns, but one place goes
   * first to an offering that is about to drop off the list: new sellers would otherwise always come
   * before it. Resolves when those probes are done.
   */
  async runDueProbes(): Promise<void> {
    const shopper = this.#shopper;
    if (!shopper) return;
    this.quality.prune();
    const free = Math.max(MAX_CONCURRENT_PROBES - this.#probing.size, 0);
    if (free === 0) return;
    const due = this.#dueProbes(shopper);
    const renewal = this.#renewing === null ? due.find(({ isExpiring }) => isExpiring) : undefined;
    if (renewal) this.#renewing = renewal.seller.sellerId;
    const started = [...(renewal ? [renewal] : []), ...due.filter((probe) => probe !== renewal)]
      .slice(0, free)
      .map(async ({ seller, serviceId }) => {
        const { sellerId } = seller;
        this.#probing.add(sellerId);
        try {
          await this.#probe(shopper, seller, serviceId);
        } finally {
          this.#probing.delete(sellerId);
          if (this.#renewing === sellerId) this.#renewing = null;
        }
      });
    if (started.length === 0) return;
    await Promise.all(started);
    await this.#saveState();
  }

  /**
   * One offering of each seller that can be probed now: one that is about to drop off the list, or
   * else the most overdue. The seller whose last turn is longest ago comes first.
   */
  #dueProbes(shopper: SecretShopper): DueProbe[] {
    const now = this.#now();
    const { quality } = this;
    return this.#registry
      .entries()
      .flatMap((seller) => {
        const { sellerId, manifest } = seller;
        if (this.#probing.has(sellerId) || quality.isResting(sellerId) || !this.#isOnline(seller)) return [];
        const due = manifest.offerings
          .filter((offering) => !this.#dropTooDear(shopper, sellerId, offering))
          .map(({ service_id }) => ({
            seller,
            serviceId: service_id,
            dueAt: quality.dueAt(sellerId, service_id),
            isExpiring: quality.isExpiring(sellerId, service_id),
          }))
          .filter(({ dueAt }) => dueAt <= now)
          .sort((a, b) => Number(b.isExpiring) - Number(a.isExpiring) || a.dueAt - b.dueAt);
        return due.slice(0, 1);
      })
      .sort(
        (a, b) =>
          quality.sellerProbedAt(a.seller.sellerId) - quality.sellerProbedAt(b.seller.sellerId) ||
          a.dueAt - b.dueAt,
      );
  }

  /** Its score was earned at a lower price and can no longer be checked, so it does not count. */
  #dropTooDear(shopper: SecretShopper, sellerId: string, offering: OfferingSpec): boolean {
    if (!shopper.isTooDear(offering)) return false;
    const { service_id } = offering;
    if (this.quality.get(sellerId, service_id).status === "listed" && !this.options.allowUnprobed) {
      this.#log(`${service_id} at ${sellerId} costs too much to test and is no longer listed`);
    }
    this.quality.unlist(sellerId, service_id);
    return true;
  }

  /** Gets back what probes left locked at sellers who did not close their channel. */
  async reclaimChannels(): Promise<void> {
    await this.#shopper?.reclaim();
  }

  async #probe(shopper: SecretShopper, seller: SellerEntry, serviceId: string): Promise<void> {
    const { sellerId, manifest } = seller;
    const offering = manifest.offerings.find((o) => o.service_id === serviceId)!;
    const before = this.quality.get(sellerId, serviceId).status;
    try {
      const result = await shopper.probe(this.#connect(seller), manifest, offering);
      if (result === "busy") {
        this.quality.recordBusy(sellerId, serviceId);
        return;
      }
      this.quality.record(sellerId, serviceId, result, offering.verification_tier);
      if (result.failure) {
        this.#log(`Probe of ${serviceId} at ${sellerId} failed: ${result.failure} ${result.detail ?? ""}`.trim());
      }
    } catch (err) {
      const isOurs = err instanceof ShopperError || err instanceof SellerBudgetError;
      this.#log(`Could not probe ${serviceId} at ${sellerId}: ${isOurs ? err.message : String(err)}`);
      if (err instanceof SellerBudgetError) this.quality.skip(sellerId, serviceId);
      // The shopper's own trouble, which must not count against any seller.
      else this.quality.postpone(sellerId, serviceId);
    }
    const after = this.quality.get(sellerId, serviceId).status;
    if (after !== before) this.#log(`${serviceId} at ${sellerId} is now ${after}`);
  }

  // --- HTTP ----------------------------------------------------------------

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (this.#cors.handle(request, response)) return;
      await this.#dispatch(request, response);
    } catch (err) {
      const error = toHttpError(err);
      if (error.status === 500) this.#log(`Internal error: ${err instanceof Error ? err.stack : String(err)}`);
      if (response.headersSent) {
        // The status is out, so only a broken connection can tell the buyer that this is not the end.
        response.destroy();
        return;
      }
      if (error.retryAfterSec !== undefined) response.setHeader("retry-after", error.retryAfterSec);
      const body: ErrorBody = {
        error: {
          code: error.code,
          message: error.message,
          retryable: error.status === 429 || error.status >= 500,
          ...error.details,
        },
      };
      sendJson(response, error.status, body);
    }
  }

  async #dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = pathOf(request);
    const route = /^\/v1\/route\/([0-9a-f]{64})\/([a-z]+)$/.exec(path);
    if (route && (SELLER_OPS as readonly string[]).includes(route[2]!)) {
      requireMethod(request, "POST");
      await this.#route(route[1]!, route[2] as SellerOp, request, response);
    } else if (path === "/v1/manifests") {
      requireMethod(request, "POST");
      sendJson(response, 200, this.#publish(parseJsonBody(await readTextBody(request, MAX_MANIFEST_BYTES))));
    } else if (path === "/v1/offerings") {
      requireMethod(request, "GET");
      sendJson(response, 200, this.#offerings(new URL(request.url!, "http://directory").searchParams));
    } else if (path === "/v1/telemetry/quality") {
      requireMethod(request, "GET");
      sendJson(response, 200, this.#telemetry());
    } else if (path === "/v1/health") {
      requireMethod(request, "GET");
      sendJson(response, 200, this.#health());
    } else if (path === "/v1/testnet/faucet" && this.#faucet) {
      requireMethod(request, "POST");
      if (!this.#cors.allows(request)) {
        throw new HttpError(403, ORIGIN_NOT_ALLOWED.code, ORIGIN_NOT_ALLOWED.message);
      }
      // Browsers send other types for any page without a preflight, and without an origin at times.
      if (mediaType(request.headers["content-type"]) !== "application/json") {
        throw new HttpError(415, "unsupported_media_type", "The content-type must be application/json");
      }
      const readBody = async () => parseJsonBody(await readTextBody(request, MAX_FAUCET_BODY_BYTES));
      sendJson(response, 200, await this.#faucet.drip(clientIp(request, this.#trustedIpHeader), readBody));
    } else {
      throw new HttpError(404, "not_found", "No such route");
    }
  }

  #publish(value: unknown): PublishResponse {
    const { sellerId, manifest } = this.#registry.publish(value);
    return {
      seller_id: sellerId,
      expires_at_unix: manifest.issued_at_unix + manifest.ttl_sec,
      offerings: manifest.offerings.map((offering) => {
        const { service_id } = offering;
        this.quality.seen(sellerId, service_id, offering.verification_tier);
        if (this.#shopper) this.#dropTooDear(this.#shopper, sellerId, offering);
        const { status, lastFailure } = this.quality.get(sellerId, service_id);
        return {
          service_id,
          status,
          ...(status !== "listed" && lastFailure ? { reason: lastFailure } : {}),
        };
      }),
    };
  }

  #offerings(params: URLSearchParams): OfferingsResponse {
    const online = this.#registry.entries().filter((seller) => this.#isOnline(seller));
    return {
      generated_at_unix: Math.floor(this.#now() / 1000),
      offerings: findOfferings(online, this.quality, readFilter(params)),
    };
  }

  #telemetry(): QualityTelemetryResponse {
    return {
      generated_at_unix: Math.floor(this.#now() / 1000),
      probing: this.#shopper !== null,
      offerings: this.quality.telemetrySnapshot(),
    };
  }

  #health() {
    const sellers = this.#registry.entries();
    const statuses = sellers.flatMap(({ sellerId, manifest }) =>
      manifest.offerings.map((offering) => this.quality.get(sellerId, offering.service_id).status),
    );
    const count = (status: string) => statuses.filter((s) => s === status).length;
    return {
      ok: true,
      protocol_version: 2,
      settlement_chain: this.options.chain,
      probing: this.#shopper !== null,
      testnet_faucet: this.#faucet !== null,
      sellers: sellers.length,
      sellers_online: sellers.filter((seller) => this.#isOnline(seller)).length,
      tunnels: this.#broker.onlineCount,
      offerings: { listed: count("listed"), pending: count("pending"), suspended: count("suspended") },
    };
  }

  async #route(
    sellerId: string,
    op: SellerOp,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const seller = this.#registry.get(sellerId);
    if (seller?.manifest.endpoint_url) {
      throw new HttpError(409, "seller_is_direct", "This seller takes requests at its own address", {
        endpoint_url: seller.manifest.endpoint_url,
      });
    }
    // An open tunnel is enough: a buyer must be able to pay a seller whose manifest just ran out.
    if (!seller && !this.#broker.isOnline(sellerId)) {
      throw new HttpError(404, "seller_not_found", "No such seller");
    }
    const body = await readTextBody(request, MAX_BODY_BYTES);
    const buyerLeft = new AbortController();
    response.once("close", () => buyerLeft.abort());

    const reply = await this.#broker.request(sellerId, op, {
      headers: request.headers,
      body,
      signal: buyerLeft.signal,
    });
    const headers = pickHeaders(reply.headers, FORWARDED_RESPONSE_HEADERS);
    // Buyers take a reply without a type for a stream, too.
    const type = mediaType(headers["content-type"] ?? SSE_CONTENT_TYPE);
    headers["content-type"] = SELLER_CONTENT_TYPES.includes(type) ? type : UNKNOWN_CONTENT_TYPE;
    await streamText(response, reply.status, headers, reply.body);
  }
}

// ---------------------------------------------------------------------------

function toHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  if (err instanceof FaucetError) {
    return new HttpError(err.status, err.code, err.message, err.details, err.retryAfterSec);
  }
  if (err instanceof TunnelError) return new HttpError(TUNNEL_STATUS[err.code], err.code, err.message);
  if (err instanceof ManifestError) return new HttpError(400, `manifest_${err.reason}`, err.message);
  if (err instanceof BodyTooLargeError) return new HttpError(413, "body_too_large", err.message);
  if (err instanceof ValidationError) return new HttpError(400, "invalid_request", err.message);
  if (err instanceof RegistryError) {
    return new HttpError(err.code === "directory_full" ? 503 : 409, err.code, err.message);
  }
  return new HttpError(500, "internal_error", "The directory hit an internal error");
}

function readFilter(params: URLSearchParams): OfferingFilter {
  const filter: OfferingFilter = {
    sort: readOneOf(params.get("sort") ?? "price", "sort", OFFERING_SORTS),
    limit: readInteger(Number(params.get("limit") ?? DEFAULT_LIMIT), "limit", 1, 1_000),
  };
  const model = params.get("model");
  if (model) filter.model = model;
  const tier = params.get("tier");
  if (tier) filter.tier = readOneOf(tier, "tier", VERIFICATION_TIERS);
  const maxOutput = params.get("max_output_nusd");
  if (maxOutput) filter.max_output_nusd = readInteger(Number(maxOutput), "max_output_nusd");
  const minQuality = params.get("min_quality");
  if (minQuality) filter.min_quality = readFinite(Number(minQuality), "min_quality", 0, 1);
  return filter;
}

/** Without parameters such as the charset. */
function mediaType(contentType: string | undefined): string {
  return (contentType ?? "").split(";", 1)[0]!.trim().toLowerCase();
}

function pathOf(request: IncomingMessage): string {
  return (request.url ?? "/").split("?", 1)[0]!;
}

function requireMethod(request: IncomingMessage, method: string): void {
  if (request.method !== method) throw new HttpError(405, "method_not_allowed", `Use ${method}`);
}
