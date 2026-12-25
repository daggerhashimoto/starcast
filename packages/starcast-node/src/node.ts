/** The seller daemon: plugins on one side, buyers on the other, and the ledger behind. */

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  DirectoryDiscoveryAdapter,
  type DiscoveryAdapter,
  type Ed25519Signer,
  MANIFEST_VERSION,
  type OfferingManifest,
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
import type { SellerPlugin } from "./plugin.js";
import { SellerHandler, type ServedOffering } from "./seller_handler.js";
import { type ChannelStore, MemoryChannelStore } from "./store.js";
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
  policy?: Partial<SellerPolicy>;
  heartbeatMs?: number;
  sweepMs?: number;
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
  #sweeping = false;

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

  async start(): Promise<void> {
    await this.#book.load();
    if (this.#book.size > 0) this.#log(`Found ${this.#book.size} open channels from the last run`);
    await this.#refreshOfferings();

    const { signer, directoryUrl, tunnelRetryMs } = this.#options;
    if (this.#endpoint.mode === "direct") {
      await this.#listen(this.#endpoint);
      await this.heartbeat();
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
    for (const timer of this.#timers.splice(0)) clearInterval(timer);
    await this.#handler.drain(drainMs);
    if (settle) await this.#book.settleAll();
    this.#tunnel?.stop();
    const server = this.#server;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  }

  /** Signs what is on sale now and sends it to the directory. */
  async heartbeat(): Promise<void> {
    await this.#refreshOfferings();
    if (!this.#discovery) return;
    if (this.#offerings.size === 0) {
      this.#log("Nothing to offer: no model server is ready");
      return;
    }
    try {
      const { offerings } = await this.#discovery.publish(this.#manifest());
      for (const { service_id, status, reason } of offerings) {
        const text = reason ? `${status} (last test: ${reason})` : status;
        if (this.#statuses.get(service_id) !== text) this.#log(`${service_id} is ${text} in the directory`);
        this.#statuses.set(service_id, text);
      }
    } catch (err) {
      this.#log(`The directory did not take the manifest: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Settles the channels that are due. Runs every minute by itself. */
  async sweep(): Promise<void> {
    if (this.#sweeping) return;
    this.#sweeping = true;
    try {
      await this.#book.sweep();
    } catch (err) {
      this.#log(`Could not check the channels: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.#sweeping = false;
    }
  }

  #manifest(): SignedOfferingManifest {
    const { signer, settlement } = this.#options;
    const direct = this.#endpoint.mode === "direct";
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
      issued_at_unix: Math.floor(this.#now() / 1000),
      ttl_sec: MANIFEST_TTL_SEC,
    };
    return signManifest(signer, manifest);
  }

  async #refreshOfferings(): Promise<void> {
    const found = await Promise.all(
      this.#options.plugins.map(async (plugin) => {
        try {
          const health = await plugin.health();
          if (!health.ok) throw new Error("not ready");
          const offerings = await plugin.offerings();
          return offerings.map((offering) => ({ offering: readOffering(offering), plugin }));
        } catch (err) {
          this.#log(`${plugin.name}: ${err instanceof Error ? err.message : String(err)}`);
          return [];
        }
      }),
    );
    const byId = new Map<string, ServedOffering>();
    for (const served of found.flat()) {
      const id = served.offering.service_id;
      if (byId.has(id)) this.#log(`${id} is offered by two plugins; only the first one serves it`);
      else byId.set(id, served);
    }
    this.#offerings = byId;
  }

  async #listen({ host = "127.0.0.1", port = 0, publicUrl }: NodeEndpoint & { mode: "direct" }): Promise<void> {
    const server = createDirectServer(this.#handler, () => ({
      ok: this.#offerings.size > 0,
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
