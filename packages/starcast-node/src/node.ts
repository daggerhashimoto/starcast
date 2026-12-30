/** The seller daemon: plugins on one side, buyers on the other, and the ledger behind. */

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  DirectoryDiscoveryAdapter,
  type DiscoveryAdapter,
  type Ed25519Signer,
  MANIFEST_VERSION,
  type OfferingManifest,
  type PricingNusd,
  type SettlementAdapter,
  type SignedOfferingManifest,
  type X25519KeyPair,
  generateX25519KeyPair,
  readOffering,
  signManifest,
  tunnelIdFor,
} from "@starcast/protocol";
import { ChannelBook, DEFAULT_SELLER_POLICY, type SellerPolicy } from "./channel_book.js";
import { createDirectServer } from "./direct_server.js";
import { type Writer, acquireWriter, writePrivate } from "./local_state.js";
import {
  type Instructions, PRICE_REVIEW, initialInstructions, instructions, priceConflicts,
  rememberDirectoryIssue, saveInstructions, sellerState,
} from "./operator.js";
import type { SellerPlugin } from "./plugin.js";
import { type Qualification, qualifyLocal } from "./qualify.js";
import { SellerHandler, type ServedOffering } from "./seller_handler.js";
import { type ChannelStore, FileChannelStore, MemoryChannelStore } from "./store.js";
import { TunnelClient } from "./tunnel_client.js";

export type NodeEndpoint =
  /** Buyers come through the directory. Needs no open port. */
  | { mode: "tunnel" }
  /** Buyers connect to `publicUrl`, which must lead to this server. */
  | { mode: "direct"; host?: string; port?: number; publicUrl?: string };

export interface StarcastNodeOptions {
  /** Signs manifests and receipts, and owns the account that is paid. */
  signer: Ed25519Signer;
  settlement: SettlementAdapter;
  plugins: SellerPlugin[];
  /** Needed for `tunnel`. A direct node without one serves only buyers who know its address. */
  directoryUrl?: string;
  endpoint?: NodeEndpoint;
  /**
   * Decrypts requests. A new one is made for every node and never leaves its memory, so that nobody
   * can read old requests with a key they get hold of later. For tests only.
   */
  e2ee?: X25519KeyPair;
  /** Without a store, open vouchers are lost when the process ends. */
  store?: ChannelStore;
  /** Supervised installations require a matching marker from setup or a restored backup. */
  requireState?: boolean;
  /** A guided seller with saved obligations restores its channel book before model checks. */
  qualifyOnAdmission?: boolean;
  /** A guided launch must never silently replace the prices in the reviewed setup. */
  reviewedPrices?: ReadonlyMap<string, PricingNusd>;
  localTests?: Qualification[];
  policy?: Partial<SellerPolicy>;
  heartbeatMs?: number;
  sweepMs?: number;
  /** Local control poll interval. File-backed sellers only. */
  operatorMs?: number;
  drainMs?: number;
  keepAliveMs?: number;
  /** First wait before connecting to the directory again. It doubles up to 30 seconds. */
  tunnelRetryMs?: number;
  now?: () => number;
  log?: (message: string) => void;
  /** The directory refused this node. It serves nobody until it is started again. */
  onRefused?: (reason: string) => void;
}

export interface StopOptions {
  /** Settle every channel now. Without it they stay in the store for the next start. */
  settle?: boolean;
  /** How long running requests may take to finish. */
  drainMs?: number;
}

const MANIFEST_TTL_SEC = 300;

export class StarcastNode {
  readonly #options: StarcastNodeOptions;
  readonly #endpoint: NodeEndpoint;
  readonly #e2ee: X25519KeyPair;
  readonly #book: ChannelBook;
  readonly #handler: SellerHandler;
  readonly #discovery: DiscoveryAdapter | null;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  #offerings: ReadonlyMap<string, ServedOffering> = new Map();
  /** Last status the directory gave each offering, to log only changes. */
  readonly #statuses = new Map<string, string>();
  #server: Server | null = null;
  #tunnel: TunnelClient | null = null;
  #publicUrl: string | null = null;
  readonly #timers: NodeJS.Timeout[] = [];
  #sweeping?: Promise<void>;
  readonly #tests = new Map<SellerPlugin, Map<string, Qualification>>();
  #owner?: Writer;
  #instructions: Instructions = initialInstructions();
  #priceConflicts = new Set<string>();
  #stopping = false;
  #blocked = false;
  #withdrawn = false;
  #lastIssue = 0;
  #lastPublication: number | null = null;
  #poll?: Promise<void>;
  #heartbeat?: Promise<void>;
  #nextStatusAt = 0;
  #nextOperationAt = 0;
  #pendingOperation?: Promise<void>;
  #health: { plugin: string; ok: boolean; queue_depth: number; services: string[] }[] = [];

  constructor(options: StarcastNodeOptions) {
    const { signer, settlement } = options;
    this.#options = options;
    this.#endpoint = options.endpoint ?? { mode: "tunnel" };
    this.#e2ee = options.e2ee ?? generateX25519KeyPair();
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => {});
    if (settlement.sellerAddress !== signer.stellarAddress) {
      throw new Error("The settlement account must be the account of the node's signing key");
    }
    if (this.#endpoint.mode === "tunnel" && !options.directoryUrl) {
      throw new Error("Tunnel mode needs a directory URL");
    }
    if (options.plugins.some((plugin) => plugin.privateRoute)) {
      // The in-process test directory also binds to IPv4 loopback. Config files never permit staging tunnels.
      const loopback = (url: string) => new URL(url).hostname === "127.0.0.1";
      if (settlement.chain !== "stellar-testnet" || (options.directoryUrl && !loopback(options.directoryUrl)) ||
          (this.#endpoint.mode === "direct" && ((this.#endpoint.host ?? "127.0.0.1") !== "127.0.0.1" ||
            this.#endpoint.publicUrl && !loopback(this.#endpoint.publicUrl)))) {
        throw new Error("Private adapters only support loopback Testnet operation");
      }
    }
    this.#discovery = options.directoryUrl ? new DirectoryDiscoveryAdapter(options.directoryUrl) : null;
    const policy = { ...DEFAULT_SELLER_POLICY, ...options.policy };
    this.#book = new ChannelBook({
      signer,
      settlement,
      store: options.store ?? new MemoryChannelStore(),
      policy,
      now: this.#now,
      log: this.#log,
    });
    this.#handler = new SellerHandler({
      book: this.#book,
      domain: settlement.domain,
      sellerEd25519PkHex: signer.publicKeyHex,
      e2ee: this.#e2ee,
      offerings: () => this.#offerings,
      accepting: () => this.#accepting(),
      keepAliveMs: options.keepAliveMs ?? 15_000,
      cancelDrainTimeoutMs: policy.cancelDrainTimeoutMs,
      now: this.#now,
      log: this.#log,
    });
  }

  get sellerId(): string {
    return this.#options.signer.publicKeyHex;
  }

  get sellerAddress(): string {
    return this.#options.signer.stellarAddress;
  }

  /** Where buyers reach a direct node. Null in tunnel mode. */
  get publicUrl(): string | null {
    return this.#publicUrl;
  }

  get openChannels(): number {
    return this.#book.size;
  }

  #accepting(): boolean {
    return this.#instructions.mode === "accepting" && !this.#blocked && !this.#stopping;
  }

  #disk(): FileChannelStore | undefined {
    const { store } = this.#options;
    return store instanceof FileChannelStore ? store : undefined;
  }

  async start(): Promise<void> {
    const disk = this.#disk();
    if (disk) {
      this.#owner = await acquireWriter(disk.directory, "seller");
      disk.owner = this.#owner;
      try {
        const state = await sellerState(this.#options, this.#options.requireState ? "require" : "initialize");
        if (state.lastIssue) this.#lastIssue = state.lastIssue + 1;
      } catch (error) {
        await this.#owner.release();
        this.#owner = undefined;
        throw error;
      }
    }
    try {
      if (disk) {
        this.#instructions = await instructions(disk.directory);
        // Recheck under ownership in case an operator changed a rate after the preview.
        this.#priceConflicts = new Set(priceConflicts(this.#instructions, this.#options.reviewedPrices));
        if (this.#priceConflicts.size) this.#log(PRICE_REVIEW);
      }
      await this.#start();
      if (disk) {
        await this.#status(true);
        this.#timers.push(setInterval(() => void this.checkOperations(), this.#options.operatorMs ?? 1_000));
        await this.checkOperations();
      }
    } catch (err) {
      await this.stop({ settle: false });
      throw err;
    }
  }

  async #start(): Promise<void> {
    await this.#book.load();
    if (this.#book.size > 0) this.#log(`Found ${this.#book.size} open channels from the last run`);
    const restoring = this.#book.size > 0 || this.#book.pendingOpenings > 0;
    if (restoring && !["draining", "retiring"].includes(this.#instructions.mode)) void this.sweep();
    if (!this.#options.qualifyOnAdmission) await this.#refreshOfferings();

    const { signer, directoryUrl, tunnelRetryMs } = this.#options;
    if (this.#endpoint.mode === "direct") {
      await this.#listen(this.#endpoint);
      if (this.#options.qualifyOnAdmission) void this.heartbeat();
      else await this.heartbeat();
    } else {
      this.#tunnel = new TunnelClient({
        directoryUrl: directoryUrl!,
        signer,
        handler: this.#handler,
        onOnline: () => {
          this.#log(`Connected to ${directoryUrl}`);
          // A directory that was restarted has forgotten the manifest.
          void this.heartbeat();
        },
        onRefused: (reason) => {
          this.#log(`The directory refused this node: ${reason}`);
          this.#options.onRefused?.(reason);
        },
        now: this.#now,
        log: this.#log,
        ...(tunnelRetryMs === undefined ? {} : { minRetryMs: tunnelRetryMs }),
      });
      this.#tunnel.start();
    }
    this.#timers.push(
      setInterval(() => void this.heartbeat(), this.#options.heartbeatMs ?? 60_000),
      setInterval(() => void this.sweep(), this.#options.sweepMs ?? 60_000),
    );
  }

  async stop({ settle = true, drainMs = 10_000 }: StopOptions = {}): Promise<void> {
    this.#stopping = true;
    for (const timer of this.#timers.splice(0)) clearInterval(timer);
    await this.#handler.drain(drainMs);
    await Promise.allSettled([this.#poll, this.#pendingOperation, this.#heartbeat, this.#sweeping]);
    if (settle) await this.#book.settleAll();
    this.#tunnel?.stop();
    const server = this.#server;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
    if (this.#owner) {
      await this.#status(false).catch(() => {});
      await this.#owner.release();
      this.#owner = undefined;
    }
  }

  /** Status files are local snapshots. Only a live, recent owner can report active streams. */
  async #status(running: boolean): Promise<void> {
    const disk = this.#disk();
    if (!disk) return;
    await this.#owner?.check();
    const policy = { ...DEFAULT_SELLER_POLICY, ...this.#options.policy };
    const capturedAt = this.#now();
    await writePrivate(join(disk.directory, "status.json"), JSON.stringify({
      version: 1, running, captured_at: capturedAt, seller: this.sellerAddress, mode: this.#instructions.mode,
      applied_revision: this.#instructions.revision, accepting: running && this.#accepting() && this.#offerings.size > 0,
      withheld_for_price: [...this.#priceConflicts],
      tunnel: this.#endpoint.mode === "direct" ? null : running && !!this.#tunnel?.online,
      last_publication: this.#lastPublication, withdrawn: this.#withdrawn, plugins: this.#health,
      local_tests: this.#options.localTests ?? [...this.#tests.values()].flatMap((tests) => [...tests.values()]),
      offers: [...this.#offerings.values()].map(({ offering }) => ({
        service_id: offering.service_id, pricing_nusd: offering.pricing_nusd,
        last_directory_status: this.#statuses.get(offering.service_id) ?? null,
      })),
      active_streams: this.#book.turnsInFlight, concurrency: policy.maxConcurrentTurns,
      open_channels: this.#book.size, max_channels: policy.maxOpenChannels,
      pending_openings: this.#book.pendingOpenings,
    }));
    this.#nextStatusAt = capturedAt + 5_000;
  }

  /** Read the latest locally confirmed intent. Keep admission closed if ownership or storage is uncertain. */
  async checkOperations(): Promise<void> {
    const disk = this.#disk();
    if (!disk || this.#stopping) return;
    this.#poll ??= this.#apply(disk.directory).catch((err: unknown) => {
      this.#blocked = true;
      this.#log(`Admission paused. Unable to apply seller state: ${err instanceof Error ? err.message : "unknown"}`);
    }).finally(() => { this.#poll = undefined; });
    await this.#poll;
  }

  async #apply(dir: string): Promise<void> {
    await this.#owner!.check();
    await sellerState(this.#options, "require");
    const desired = await instructions(dir);
    if (desired.revision < this.#instructions.revision) throw new Error("Stale seller revision");
    const revised = desired.revision !== this.#instructions.revision;
    if (!revised && JSON.stringify(desired) !== JSON.stringify(this.#instructions)) {
      throw new Error("Unversioned seller instruction change");
    }
    const changed = this.#blocked || revised;
    if (revised && this.#lastIssue > 0 && !this.#withdrawn) this.#lastIssue++;
    if (revised && this.#priceConflicts.size) {
      // A pause or resume cannot approve a stale price. After the initial conflict
      // is resolved, explicit live repricing remains available.
      const conflicts = priceConflicts(desired, this.#options.reviewedPrices);
      for (const id of this.#priceConflicts) if (!conflicts.includes(id)) this.#priceConflicts.delete(id);
    }
    this.#blocked = false;
    this.#instructions = desired;
    if (changed) {
      // Clear all old terms synchronously, before starting the asynchronous health checks.
      this.#offerings = new Map();
      this.#statuses.clear();
      await this.#status(true);
      if (this.#heartbeat) await this.#heartbeat;
      await this.heartbeat();
    }
    if (!this.#pendingOperation && (changed || this.#now() >= this.#nextOperationAt) &&
        (desired.mode === "draining" || desired.mode === "retiring" || desired.settlement)) {
      this.#nextOperationAt = this.#now() + 5_000;
      this.#pendingOperation = this.#complete(dir, desired).catch(() => {
        this.#log("An operation still needs settlement. Keeping its instructions for retry.");
      }).finally(() => { this.#pendingOperation = undefined; });
    }
    if (changed || this.#now() >= this.#nextStatusAt) await this.#status(true);
  }

  async #complete(dir: string, desired: Instructions): Promise<void> {
    if (desired.mode === "draining" || desired.mode === "retiring") {
      const timer = setTimeout(() => this.#book.cancelActive(), this.#options.drainMs ?? 60_000);
      try {
        await this.#handler.finishActive();
      } finally {
        clearTimeout(timer);
      }
      await this.#owner!.check();
      await this.#book.settleAll();
      if (this.#book.size || this.#book.pendingOpenings) return;
      await saveInstructions(dir, desired, { mode: desired.mode === "retiring" ? "retired" : "paused", settlement: null });
    } else if (desired.settlement && await this.#book.settleWhenIdle(desired.settlement)) {
      await saveInstructions(dir, desired, { settlement: null });
    }
  }

  /** Signs what is on sale now and sends it to the directory. */
  async heartbeat(): Promise<void> {
    if (this.#stopping) return;
    this.#heartbeat ??= this.#publish().catch(() => {
      this.#blocked = true;
      this.#log("Admission paused. The seller writer could not be verified.");
    }).finally(() => { this.#heartbeat = undefined; });
    await this.#heartbeat;
  }

  async #publish(): Promise<void> {
    await this.#owner?.check();
    const revision = this.#instructions.revision;
    await this.#refreshOfferings();
    if (this.#stopping || revision !== this.#instructions.revision) return;
    if (!this.#discovery) {
      const disk = this.#disk();
      if (disk) await writePrivate(join(disk.directory, "manifest.json"), JSON.stringify(this.#offerings.size ? this.#manifest() : null));
      return;
    }
    if (this.#offerings.size === 0) {
      this.#log("Nothing to offer: no model server is ready");
      if (!this.#withdrawn && (this.#lastIssue || !this.#accepting() || this.#instructions.paused.length)) {
        await this.#withdraw();
      }
      return;
    }
    const manifest = this.#manifest();
    await rememberDirectoryIssue(this.#options, manifest.issued_at_unix);
    if (this.#stopping || revision !== this.#instructions.revision) return;
    try {
      this.#withdrawn = false;
      const { offerings } = await this.#discovery.publish(manifest);
      this.#lastPublication = this.#now();
      if (revision !== this.#instructions.revision) return;
      for (const { service_id, status, reason } of offerings) {
        const text = reason ? `${status} (last test: ${reason})` : status;
        if (this.#statuses.get(service_id) !== text) this.#log(`${service_id} is ${text} in the directory`);
        this.#statuses.set(service_id, text);
      }
    } catch (err) {
      this.#log(`The directory did not take the manifest: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async #withdraw(): Promise<void> {
    const { directoryUrl, signer } = this.#options;
    const audience = new URL(directoryUrl!).host;
    const issued_at_unix = Math.max(Math.floor(this.#now() / 1_000), this.#lastIssue);
    await rememberDirectoryIssue(this.#options, issued_at_unix);
    const seller_id = this.sellerId;
    const data = `STARCAST_WITHDRAW_V1\n${audience}\n${seller_id}\n${issued_at_unix}`;
    const sig = signer.signHex(Buffer.from(data, "ascii"));
    try {
      const response = await fetch(`${directoryUrl}/v1/withdrawals`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
        headers: { "content-type": "application/json", "user-agent": "starcast-node/0.1" },
        body: JSON.stringify({ seller_id, issued_at_unix, audience, sig }),
      });
      const reply = await response.json() as { seller_id: string; withdrawn_at_unix: number };
      if (!response.ok || reply.seller_id !== seller_id || reply.withdrawn_at_unix !== issued_at_unix) throw new Error();
      this.#withdrawn = true;
      this.#lastIssue = issued_at_unix + 1;
    } catch {
      this.#log("Admission stopped locally. Withdrawal is unconfirmed until the directory refreshes or the manifest expires.");
    }
  }

  /** Settles the channels that are due. Runs every minute by itself. */
  async sweep(): Promise<void> {
    this.#sweeping ??= (async () => {
      await this.#owner?.check();
      await this.#book.sweep();
    })().catch((err: unknown) => {
      this.#log(`Could not check the channels: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(() => { this.#sweeping = undefined; });
    await this.#sweeping;
  }

  #manifest(): SignedOfferingManifest {
    const { signer, settlement } = this.#options;
    const direct = this.#endpoint.mode === "direct";
    this.#lastIssue = Math.max(this.#lastIssue, Math.floor(this.#now() / 1_000));
    const manifest: OfferingManifest = {
      manifest_version: MANIFEST_VERSION,
      seller_address: signer.stellarAddress,
      seller_ed25519_pk: signer.publicKeyHex,
      settlement_chains: [settlement.chain],
      endpoint_mode: this.#endpoint.mode,
      tunnel_id: direct ? null : tunnelIdFor(signer.publicKeyHex),
      endpoint_url: direct ? this.#publicUrl : null,
      encryption_x25519_pk: this.#e2ee.publicKeyHex,
      offerings: [...this.#offerings.values()].map(({ offering }) => offering),
      issued_at_unix: this.#lastIssue,
      ttl_sec: MANIFEST_TTL_SEC,
    };
    return signManifest(signer, manifest);
  }

  async #refreshOfferings(): Promise<void> {
    const version = this.#instructions.revision;
    if (!this.#accepting()) {
      this.#offerings = new Map();
      return;
    }
    const found = await Promise.all(
      this.#options.plugins.map(async (plugin) => {
        try {
          const health = await plugin.health();
          if (!health.ok) throw new Error(health.reason ?? "not ready");
          const offerings = await plugin.offerings();
          return offerings.map((offering) => ({ offering: readOffering(offering), plugin, queue: health.queue_depth }));
        } catch (err) {
          this.#log(`${plugin.name}: ${err instanceof Error ? err.message : String(err)}`);
          return [];
        }
      }),
    );
    if (version !== this.#instructions.revision || !this.#accepting()) return;
    this.#health = found.map((list, i) => ({
      plugin: this.#options.plugins[i]!.name, ok: list.length > 0, queue_depth: list[0]?.queue ?? 0,
      services: list.map(({ offering }) => offering.service_id),
    }));
    const byId = new Map<string, ServedOffering>();
    for (const served of found.flat()) {
      const id = served.offering.service_id;
      if (this.#instructions.paused.includes(id) || this.#priceConflicts.has(id)) continue;
      if (!served.plugin.privateRoute && Object.hasOwn(this.#instructions.prices, id)) {
        served.offering = { ...served.offering, pricing_nusd: this.#instructions.prices[id]! };
      }
      if (this.#options.qualifyOnAdmission) {
        const tests = this.#tests.get(served.plugin) ?? new Map<string, Qualification>();
        this.#tests.set(served.plugin, tests);
        let result = tests.get(id);
        if (!result) {
          result = await qualifyLocal(served.plugin, served.offering, this.#options.settlement.domain);
          tests.set(id, result);
          this.#log(`Local test: ${JSON.stringify(result)}`);
          if (version !== this.#instructions.revision || !this.#accepting()) return;
        }
        if (!result.passed) continue;
        served.offering = { ...served.offering, supports_tools: served.offering.supports_tools === true && result.tools === "passed" };
      }
      if (byId.has(id)) this.#log(`${id} is offered by two plugins; only the first one serves it`);
      else byId.set(id, served);
    }
    this.#offerings = byId;
  }

  async #listen({ host = "127.0.0.1", port = 0, publicUrl }: NodeEndpoint & { mode: "direct" }): Promise<void> {
    const server = createDirectServer(this.#handler, () => ({
      ok: this.#accepting() && this.#offerings.size > 0,
      seller_id: this.sellerId,
      offerings: [...this.#offerings.keys()],
      turns_in_flight: this.#book.turnsInFlight,
    }));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
    this.#server = server;
    this.#publicUrl = publicUrl ?? `http://${host}:${(server.address() as AddressInfo).port}`;
    this.#log(`Listening on ${host}:${(server.address() as AddressInfo).port}`);
  }
}
