/**
 * The directory's HTTP and WebSocket server.
 *
 *   POST /v1/manifests               a seller publishes its signed manifest
 *   POST /v1/withdrawals             a seller pauses new work while settling old channels
 *   GET  /v1/sellers/:sellerId       per-model admission and test evidence
 *   GET  /v1/models                  exact service IDs and links to signed offers
 *   GET  /v1/models/history          signed publications with a change of terms for one exact ID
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
import { resolve as resolvePath } from "node:path";
import {
  BodyTooLargeError,
  E2EE_HEADER,
  type ErrorBody,
  HttpSellerTransport,
  MAX_BODY_BYTES,
  ManifestError,
  MAX_CLOCK_SKEW_SEC,
  OFFERING_SORTS,
  type OfferingFilter,
  type OfferingSpec,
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
  readHex,
  readInteger,
  readOneOf,
  readRecord,
  readString,
  readTextBody,
  sendJson,
  streamText,
  verifyEd25519,
} from "@starcast/protocol";
import { Catalog, CursorError, models } from "./catalog.js";
import { CorsPolicy, ORIGIN_NOT_ALLOWED } from "./cors.js";
import { OfferHistory } from "./history.js";
import { type OfferingTelemetry, type QualityPolicy, QualityTracker } from "./quality.js";
import { Registry, RegistryError, type SellerEntry, listedOfferings } from "./registry.js";
import { REPLICA_REFRESH_MS, ReadReplica, ReplicaPublisher } from "./replica.js";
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
  /** Keep public price and capability changes separately from private probe accounting. */
  historyFile?: string;
  /** Require existing recovery state on every supervised restart. */
  requireState?: boolean;
  /** Local administrator export, never exposed by this server. */
  probeExportFile?: string;
  /** Publish compact discovery snapshots to read workers on this host. */
  replicateTo?: string;
  /** Serve only catalog reads from an authoritative directory, with no keys or tunnel handling. */
  readReplica?: string;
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
  readonly #catalog: Catalog;
  readonly #history: OfferHistory;
  readonly #broker: TunnelBroker;
  readonly #shopper: SecretShopper | null;
  readonly #cors: CorsPolicy;
  readonly #faucet: TestnetFaucet | null;
  readonly #trustedIpHeader: TrustedIpHeader | undefined;
  readonly #http: Server;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  /** Sellers that are being probed right now. */
  readonly #probing = new Map<string, string>();
  /** The one of them that got the place kept for offerings about to drop off the list. */
  #renewing: string | null = null;
  readonly #state: StateFile | null;
  readonly #probeExport: StateFile | null;
  readonly #reader: ReadReplica | null;
  #publisher: ReplicaPublisher | undefined;
  #replicaRevision: string | undefined;
  #audiences: string[] = [];
  readonly #ticks: NodeJS.Timeout[] = [];
  #closed = false;
  #fenced = false;
  readonly #running = new Set<Promise<void>>();

  constructor(private readonly options: DirectoryOptions) {
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => {});
    if (options.readReplica && (options.replicateTo || options.shopper || options.stateFile ||
        options.testnetFaucet || options.probeExportFile || options.historyFile)) {
      throw new Error("Read replicas cannot own state, keys or probes");
    }
    if (options.replicateTo && !options.stateFile) throw new Error("The publisher needs a durable state file");
    const files = [options.stateFile, options.probeExportFile, options.replicateTo, options.historyFile]
      .flatMap((p) => p ? [resolvePath(p)] : []);
    if (new Set(files.flatMap((p) => [p, p + ".writer"])).size !== files.length * 2) {
      throw new Error("Directory outputs and locks require distinct paths");
    }
    this.#reader = options.readReplica ?
      new ReadReplica(options.readReplica, options.chain, options.allowLocalEndpoints ?? false) : null;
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
          { save: () => this.#checkpointShopper(), ownerActive: () => this.#active(), log: this.#log },
        )
      : null;
    this.quality = new QualityTracker({
      initialStatus: options.allowUnprobed ? "listed" : "pending",
      now: this.#now,
      ...(options.quality ? { policy: options.quality } : {}),
    });
    this.#registry = new Registry({
      chain: options.chain,
      allowLocalEndpoints: options.allowLocalEndpoints ?? false,
      maxSellers: options.maxSellers ?? 1_000,
      now: this.#now,
    });
    this.#catalog = new Catalog(options.chain, this.#now);
    this.#history = new OfferHistory(options.chain, this.#log, options.historyFile, options.allowLocalEndpoints);
    this.#state = options.stateFile ? this.#openState(options.stateFile) : null;
    if (options.requireState && !this.#state) throw new Error("A state file is required");
    if (options.probeExportFile && (!this.#shopper || !options.stateFile ||
        resolvePath(options.probeExportFile) === resolvePath(options.stateFile))) {
      throw new Error("A probe export needs a shopper, durable state and a separate output file");
    }
    this.#probeExport = options.probeExportFile ?
      new StateFile(options.probeExportFile, () => this.#shopper!.probeExport(options.chain)) : null;
    this.#broker = new TunnelBroker({
      ...options.tunnel,
      ownerActive: () => this.#active(),
      audiences: () => this.#audiences,
      onOwnershipChange: (id) => {
        this.#invalidate();
        const seller = this.#registry.get(id);
        if (seller?.manifest.endpoint_mode !== "direct") this.quality.requalifySeller(id);
      },
      now: this.#now,
    });
    this.#http = createServer((request, response) => void this.#handle(request, response));
    this.#http.on("upgrade", (request, socket, head) => {
      // Node takes its own listener off an upgraded socket, and an error nobody hears ends the process.
      socket.on("error", () => socket.destroy());
      if (!this.#reader && pathOf(request) === TUNNEL_PATH) {
        this.#broker.handleUpgrade(request, socket, head);
      } else {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      }
    });
  }

  #openState(path: string): StateFile {
    const saved = StateFile.read(path);
    if (this.options.requireState && saved === null) throw new Error("Missing directory state. Restore before startup");
    let shopperState: unknown = null;
    if (saved !== null) {
      try {
        const raw = readRecord(saved, "state");
        readInteger(raw.version, "version", STATE_VERSION, STATE_VERSION);
        if (raw.network !== undefined && raw.network !== this.options.chain) throw new Error("Wrong directory network");
        this.quality.restore(raw.quality);
        this.#registry.restoreWithdrawals(raw.withdrawals ?? []);
        if (!("shopper" in raw)) throw new Error("Missing shopper state");
        shopperState = raw.shopper;
        if (shopperState !== null) this.#shopper?.restore(shopperState);
      } catch (err) {
        throw new Error(`${path} cannot be used: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return new StateFile(path, () => ({
      version: STATE_VERSION,
      network: this.options.chain,
      withdrawals: this.#registry.withdrawals(),
      quality: this.quality.state(),
      // A run without a shopper must not forget the reserves that an earlier one left locked.
      shopper: this.#shopper ? this.#shopper.state() : shopperState,
    }), { value: saved });
  }

  #active(): boolean {
    if (this.#closed || this.#fenced) return false;
    if ((!this.#state || this.#state.active()) && (!this.#publisher || this.#publisher.active())) return true;
    // A fresh projection must not outlive the process's right to publish it.
    // Never resume a fenced generation, even if its old marker reappears.
    this.#fenced = true;
    this.#publisher?.close();
    this.#catalog.invalidate();
    this.#log("Directory ownership lost. Stop this process and verify the local writer before restarting");
    return false;
  }

  #requireOwner(): void {
    if (!this.#active()) throw new HttpError(503, "owner_lost", "Directory owner unavailable");
  }

  async #checkpointShopper(): Promise<void> {
    this.#requireOwner();
    await this.#state?.save();
    this.#requireOwner();
    await this.#probeExport?.save();
    this.#requireOwner();
  }

  #invalidate(): void {
    this.#catalog.invalidate();
    this.#publisher?.withdraw();
  }

  refreshReplica(): void {
    if (this.#publisher && this.#active()) {
      this.#publisher.publish(this.options.chain, this.#now(), this.#listed());
    }
  }

  /** Provision offline. Do not accept clients, start a shopper or advertise any seller. */
  async initializeState(): Promise<void> {
    if (!this.#state || this.#http.listening) throw new Error("Initialize an offline directory with --state-file");
    this.#state.claim();
    try {
      this.#history.claim();
      this.#probeExport?.claim();
      await this.#state.save();
      await this.#probeExport?.save();
      await this.#history.flush();
    } finally {
      this.#history.release();
      this.#probeExport?.release();
      this.#state.release();
    }
  }

  /** Starts listening and returns the local URL. */
  async listen(port = 0, host = "127.0.0.1"): Promise<string> {
    // Now rather than after the first probe, so that a wrong path is noticed.
    this.#state?.claim();
    try {
      this.#history.claim();
      this.#probeExport?.claim();
      if (this.options.replicateTo) this.#publisher = new ReplicaPublisher(this.options.replicateTo);
      await this.#state?.save();
      await this.#probeExport?.save();
      this.refreshReplica();
      await new Promise<void>((resolve, reject) => {
        this.#http.once("error", reject);
        this.#http.listen(port, host, () => {
          this.#http.off("error", reject);
          resolve();
        });
      });
    } catch (err) {
      this.#publisher?.close();
      this.#history.release();
      this.#state?.release();
      this.#probeExport?.release();
      throw err;
    }
    const { port: actualPort } = this.#http.address() as AddressInfo;
    const local = ["127.0.0.1", "localhost", "[::1]"].map((name) => `${name}:${actualPort}`);
    this.#audiences = this.options.publicUrl ? [new URL(this.options.publicUrl).host] : local;
    const every = (ms: number, run: () => Promise<void>) => {
      if (this.#shopper && ms > 0) {
        this.#ticks.push(setInterval(() => void run().catch(() => this.#log("Directory maintenance stopped")), ms));
      }
    };
    every(this.options.probeTickMs ?? 5_000, () => this.runDueProbes());
    every(this.options.reclaimTickMs ?? 60_000, () => this.reclaimChannels());
    if (this.#publisher) {
      this.#ticks.push(setInterval(() => {
        try {
          this.refreshReplica();
        } catch {
          this.#log("WARNING: discovery replica unavailable");
        }
      }, REPLICA_REFRESH_MS));
    }
    return `http://${host.includes(":") ? `[${host}]` : host}:${actualPort}`;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#publisher?.close();
    for (const tick of this.#ticks) clearInterval(tick);
    this.#broker.close();
    await new Promise<void>((resolve) => {
      this.#http.close(() => resolve());
      this.#http.closeAllConnections();
    });
    await Promise.allSettled(this.#running);
    if (!this.#fenced && this.#state?.active()) {
      await this.#saveState();
      if (this.#probeExport?.active()) await this.#probeExport.save()
        .catch(() => this.#log("WARNING: refresh of the operator probe export failed"));
    }
    if (!this.#fenced) await this.#history.flush();
    this.#history.release();
    this.#probeExport?.release();
    this.#state?.release();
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
    return this.#run(() => this.#runDueProbes());
  }

  async #run(work: () => Promise<void>): Promise<void> {
    if (this.#closed) return;
    if (!this.#http.listening) {
      this.#state?.claim();
      this.#probeExport?.claim();
    }
    if (!this.#active()) throw new Error("The writer no longer owns this state");
    const running = work();
    this.#running.add(running);
    try {
      await running;
    } finally {
      this.#running.delete(running);
    }
  }

  async #runDueProbes(): Promise<void> {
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
        this.#probing.set(sellerId, serviceId);
        try {
          await this.#probe(shopper, seller, serviceId);
        } finally {
          this.#probing.delete(sellerId);
          if (this.#renewing === sellerId) this.#renewing = null;
        }
      });
    if (started.length === 0) return;
    await Promise.all(started);
    if (this.#active()) await this.#saveState();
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
    await this.#run(async () => this.#shopper?.reclaim());
  }

  async #probe(shopper: SecretShopper, seller: SellerEntry, serviceId: string): Promise<void> {
    const { sellerId, manifest } = seller;
    const offering = manifest.offerings.find((o) => o.service_id === serviceId)!;
    const before = this.quality.get(sellerId, serviceId).status;
    const owner = this.#broker.generation(sellerId);
    const current = () =>
      this.#active() &&
      (manifest.endpoint_mode === "direct" || (owner !== null && owner === this.#broker.generation(sellerId))) &&
      !this.#registry.isPaused(sellerId) &&
      this.#registry.get(sellerId)?.manifest.encryption_x25519_pk === manifest.encryption_x25519_pk &&
      this.#registry.get(sellerId)?.terms.get(serviceId) === seller.terms.get(serviceId);
    try {
      const result = await shopper.probe(this.#connect(seller), manifest, offering);
      if (!current()) return;
      if (result === "busy") {
        this.quality.recordBusy(sellerId, serviceId);
        this.#invalidate();
        return;
      }
      this.quality.record(sellerId, serviceId, result, offering.verification_tier);
      if (result.failure) {
        this.#invalidate();
        this.#log(`Probe of ${serviceId} at ${sellerId} failed: ${result.failure} ${result.detail ?? ""}`.trim());
      }
    } catch (err) {
      if (!current()) return;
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
    this.#requireOwner();
    const path = pathOf(request);
    if (this.#reader) {
      requireMethod(request, "GET");
      let copy: ReturnType<ReadReplica["read"]>;
      try {
        copy = this.#reader.read(this.#now());
      } catch {
        this.#catalog.invalidate();
        throw new HttpError(503, "replica_stale", "The authoritative directory is unavailable");
      }
      if (this.#replicaRevision !== copy.revision) this.#catalog.invalidate();
      this.#replicaRevision = copy.revision;
      const source = { replica_at_unix: Math.floor(copy.at / 1000), settlement_chain: this.options.chain };
      if (path === "/v1/health") sendJson(response, 200, { ...source, ok: true, read_only: true });
      else if (path === "/v1/models") sendJson(response, 200, {
        ...source, generated_at_unix: Math.floor(this.#now() / 1000), models: models(copy.rows),
      });
      else if (path === "/v1/offerings") {
        const params = new URL(request.url!, "http://directory").searchParams;
        sendJson(response, 200, {
          ...source, ...this.#catalog.read(readFilter(params), params.get("cursor"), () => copy.rows),
        });
      } else throw new HttpError(404, "read_only", "This replica serves only discovery");
      return;
    }
    const route = /^\/v1\/route\/([0-9a-f]{64})\/([a-z]+)$/.exec(path);
    const seller = /^\/v1\/sellers\/([0-9a-f]{64})$/.exec(path);
    if (route && (SELLER_OPS as readonly string[]).includes(route[2]!)) {
      requireMethod(request, "POST");
      await this.#route(route[1]!, route[2] as SellerOp, request, response);
    } else if (path === "/v1/manifests") {
      requireMethod(request, "POST");
      sendJson(response, 200, this.#publish(parseJsonBody(await readTextBody(request, MAX_MANIFEST_BYTES))));
    } else if (path === "/v1/withdrawals") {
      requireMethod(request, "POST");
      const result = this.#withdraw(parseJsonBody(await readTextBody(request, 2048)));
      await this.#state?.save();
      sendJson(response, 200, result);
    } else if (seller) {
      requireMethod(request, "GET");
      sendJson(response, 200, this.#seller(seller[1]!));
    } else if (path === "/v1/models/history") {
      requireMethod(request, "GET");
      const query = new URL(request.url!, "http://directory").searchParams;
      sendJson(response, 200, this.#history.read(query, Math.floor(this.#now() / 1000)));
    } else if (path === "/v1/models") {
      requireMethod(request, "GET");
      sendJson(response, 200, {
        settlement_chain: this.options.chain,
        generated_at_unix: Math.floor(this.#now() / 1000),
        models: models(this.#listed()),
      });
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
    this.#requireOwner();
    const entry = this.#registry.publish(value);
    const { sellerId, manifest, terms } = entry;
    this.#history.record(entry, Math.floor(this.#now() / 1000));
    return {
      seller_id: sellerId,
      expires_at_unix: manifest.issued_at_unix + manifest.ttl_sec,
      offerings: manifest.offerings.map((offering) => {
        const { service_id } = offering;
        if (this.#shopper) this.#dropTooDear(this.#shopper, sellerId, offering);
        this.quality.seen(sellerId, service_id, offering.verification_tier, terms.get(service_id));
        const { lastFailure } = this.quality.get(sellerId, service_id);
        const status = this.#status(sellerId, offering);
        return {
          service_id,
          status,
          ...(status !== "listed" && lastFailure ? { reason: lastFailure } : {}),
        };
      }),
    };
  }

  #withdraw(value: unknown) {
    this.#requireOwner();
    const data = readRecord(value, "withdrawal");
    const sellerId = readHex(data.seller_id, "seller_id", 32);
    const issued = readInteger(data.issued_at_unix, "issued_at_unix");
    const audience = readString(data.audience, "audience");
    const sig = readHex(data.sig, "sig", 64);
    const command = Buffer.from(`STARCAST_WITHDRAW_V1\n${audience}\n${sellerId}\n${issued}`, "ascii");
    if (Math.abs(Math.floor(this.#now() / 1000) - issued) > MAX_CLOCK_SKEW_SEC ||
        !this.#audiences.includes(audience) || !verifyEd25519(sellerId, command, sig)) {
      throw new HttpError(403, "withdrawal_rejected", "A fresh withdrawal from this seller for this directory is required");
    }
    this.#registry.withdraw(sellerId, issued);
    this.#invalidate();
    for (const offering of this.#registry.get(sellerId)?.manifest.offerings ?? []) {
      this.quality.unlist(sellerId, offering.service_id);
    }
    return { seller_id: sellerId, withdrawn_at_unix: issued };
  }

  #status(id: string, offering: OfferingSpec) {
    const { status } = this.quality.get(id, offering.service_id);
    return status === "listed" && !this.quality.admissible(id, offering) ? "pending" : status;
  }

  #seller(id: string) {
    const seller = this.#registry.get(id);
    if (!seller) throw new HttpError(404, "seller_not_found", "No current listing");
    const paused = this.#registry.isPaused(id);
    const online = this.#isOnline(seller);
    const { manifest } = seller;
    return {
      generated_at_unix: Math.floor(this.#now() / 1000),
      settlement_chain: this.options.chain,
      seller_id: id, expires_at_unix: manifest.issued_at_unix + manifest.ttl_sec,
      online, paused, endpoint_mode: manifest.endpoint_mode, manifest: seller.raw,
      policy: this.quality.policy,
      offerings: manifest.offerings.map((offering) => {
        const service = offering.service_id;
        const measured = this.quality.get(id, service);
        const tooDear = this.#shopper?.isTooDear(offering) ?? false;
        return {
          service_id: service,
          status: this.#status(id, offering),
          probing: this.#probing.get(id) === service,
          evidence: this.quality.evidence(id, offering, !!this.#shopper && online && !paused && !tooDear),
          last_failure: measured.lastFailure, last_probe_at_unix: measured.lastProbeAtUnix,
          probe_max_stroops: this.#shopper?.reserveFor(offering).toString() ?? null,
          last_probe_stroops: this.#shopper?.lastProbe(id, service) ?? null,
          over_probe_limit: tooDear,
          samples: this.quality.samples(id, service),
        };
      }),
    };
  }

  #listed() {
    const online = this.#registry.entries().filter((seller) => this.#isOnline(seller));
    return listedOfferings(online, this.quality, this.#shopper !== null);
  }

  #offerings(params: URLSearchParams) {
    // An elapsed monotonic lease invalidates even cached pages before we return one.
    if (params.has("cursor")) void this.#broker.onlineCount;
    return this.#catalog.read(readFilter(params), params.get("cursor"), () => this.#listed());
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
      manifest.offerings.map((offering) => this.#status(sellerId, offering)),
    );
    const count = (status: string) => statuses.filter((s) => s === status).length;
    return {
      ok: true,
      protocol_version: 2,
      settlement_chain: this.options.chain,
      probing: this.#shopper !== null,
      unresolved_probe_channels: this.#shopper?.openChannels ?? null,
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
    const owner = this.#broker.generation(sellerId);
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
    this.#requireOwner();
    if (op === "infer" && this.#registry.isPaused(sellerId)) {
      throw new HttpError(409, "seller_paused", "This seller paused new work");
    }
    const buyerLeft = new AbortController();
    response.once("close", () => buyerLeft.abort());

    const reply = await this.#broker.request(sellerId, op, {
      headers: request.headers,
      body,
      signal: buyerLeft.signal,
    }, owner);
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
  if (err instanceof CursorError) return new HttpError(409, err.code, err.message);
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
  for (const name of new Set(params.keys())) {
    if (params.getAll(name).length !== 1) throw new ValidationError("Repeated discovery parameter");
  }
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
