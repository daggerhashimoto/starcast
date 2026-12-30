/**
 * Stellar Testnet and the Starcast services as one `fetch`: Soroban RPC, Horizon, Friendbot, a
 * directory with a faucet, sellers, Points and the free relay. The contracts are the in-memory ledger of
 * `starcast-protocol`. Every transaction needs the right signature and sequence number.
 */

import { canonicalHashHex, createWireDomain as nodeWireDomain, manifestExpiresAt } from "@starcast/protocol";
import { IndexedLedger } from "./indexed_ledger.js";
import {
  Keypair,
  SorobanDataBuilder,
  type Transaction,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { formatStroops } from "../src/lib/amounts.js";
import { bytesToHex, hexToBytes } from "../src/lib/bytes.js";
import { STARCAST_CONFIG } from "../src/lib/config.js";
import { FakeRelay } from "./relay.js";
import { type SellerOptions, TestSeller } from "./support.js";

export const config = STARCAST_CONFIG;

interface Account {
  sequence: bigint;
  xlm: bigint;
  /** Null without a trustline. */
  usdc: bigint | null;
}

interface Landed {
  envelope: string;
  isOk: boolean;
}

/** A contract's refusal, by its number. */
class Refusal extends Error {
  constructor(readonly number: number) {
    super(`Contract error ${number}`);
  }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const refuse = (status: number, code: string, headers: Record<string, string> = {}) =>
  json({ error: { code, message: `Refused: ${code}`, retryable: false } }, status, headers);

const metaXdr = xdr.TransactionMeta.v3(
  new xdr.TransactionMetaV3({
    ext: xdr.ExtensionPoint.v0(),
    txChangesBefore: [],
    operations: [],
    txChangesAfter: [],
    sorobanMeta: null,
  }),
).toXdr("base64");
const resultXdr = (result: xdr.TransactionResultResult) =>
  new xdr.TransactionResult({ feeCharged: 100n, result, ext: xdr.TransactionResultExt.v0() }).toXdr("base64");
const { txBadSeq, txFailed, txSuccess } = xdr.TransactionResultResult;

const scv = {
  address: (value: string) => nativeToScVal(value, { type: "address" }),
  bytes: (hex: string) => nativeToScVal(hexToBytes(hex, 32, "bytes"), { type: "bytes" }),
  i128: (value: bigint) => nativeToScVal(value, { type: "i128" }),
  u64: (value: bigint) => nativeToScVal(value, { type: "u64" }),
  u32: (value: number) => nativeToScVal(value, { type: "u32" }),
  bool: (value: boolean) => nativeToScVal(value),
  struct: (fields: Record<string, xdr.ScVal>) =>
    xdr.ScVal.scvMap(
      Object.entries(fields).map(([name, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val })),
    ),
};

export class FakeTestnet {
  readonly ledger = new IndexedLedger({ domain: nodeWireDomain(config.networkPassphrase, config.channelsContract) });
  readonly accounts = new Map<string, Account>();
  readonly sellers: TestSeller[] = [];
  readonly relay = new FakeRelay();
  /** What changed something, in order: contract functions, `change_trust`, `friendbot` and `faucet`. */
  readonly writes: string[] = [];
  faucet: "pays" | "missing" | "limited" | "unconfirmed" | "already_funded" = "pays";
  /** Comes in place of the real answer, as long as it returns something. */
  trouble: (call: string) => Response | "offline" | undefined = () => undefined;
  /** Takes transactions, but the answer to the sender gets lost. */
  losesSendReplies = false;
  /** So many reads of an account still show its last sequence number. */
  staleReads = 0;
  tokenContract: string = config.usdcContract;
  moduleFrozen = false;
  readonly #landed = new Map<string, Landed>();

  readonly fetch = async (url: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const target = new URL(url instanceof Request ? url.url : String(url));
    const body = typeof init.body === "string" ? init.body : "";
    const call = this.#nameOf(target, body);
    const trouble = this.trouble(call);
    if (trouble === "offline") throw new TypeError("fetch failed");
    if (trouble) return trouble;
    switch (target.origin) {
      case config.rpcUrl:
        return this.#rpc(body);
      case config.horizonUrl:
        return this.#horizon(target, body);
      case config.friendbotUrl:
        return this.#friendbot(target.searchParams.get("addr") ?? "");
      case config.directoryUrl:
        return this.#directory(target, { ...init, body });
      case config.pointsUrl:
        return this.ledger.history(target) ?? points(target);
      case config.relayUrl:
        return this.relay.respond(target, body);
    }
    throw new TypeError(`No such host: ${target.host}`);
  };

  addSeller(options: SellerOptions = {}): TestSeller {
    const seller = new TestSeller(this.ledger, options);
    this.sellers.push(seller);
    return seller;
  }

  /** An account that has everything but a deposit. */
  fund(address: string, usdc: bigint | null = 10_000_000n, xlm = 100_000_000_000n): Account {
    const account = { sequence: 41n, xlm, usdc };
    this.accounts.set(address, account);
    this.ledger.revokeModuleApproval(address);
    return account;
  }

  #nameOf(url: URL, body: string): string {
    if (url.origin !== config.rpcUrl) return url.pathname;
    const { method, params } = JSON.parse(body) as { method: string; params?: { transaction: string } };
    return method === "simulateTransaction" ? decode(params!.transaction).fn : method;
  }

  // --- Soroban RPC ---------------------------------------------------------

  #rpc(body: string): Response {
    const { id, method, params } = JSON.parse(body) as {
      id: number;
      method: string;
      params: { transaction: string; hash: string; keys: string[] };
    };
    const latestLedger = this.ledger.sequence;
    const result = ((): unknown => {
      switch (method) {
        case "getLatestLedger":
          return { id: "00".repeat(32), protocolVersion: 30, sequence: latestLedger };
        case "getLedgerEntries":
          return { latestLedger, entries: this.#accountEntries(params.keys) };
        case "simulateTransaction":
          return { latestLedger, ...this.#simulate(params.transaction) };
        case "sendTransaction":
          return { latestLedger, latestLedgerCloseTime: 1, ...this.#send(params.transaction) };
        case "getTransaction": {
          const landed = this.#landed.get(params.hash);
          if (!landed) return { status: "NOT_FOUND", latestLedger };
          return {
            status: landed.isOk ? "SUCCESS" : "FAILED",
            latestLedger,
            envelopeXdr: landed.envelope,
            resultXdr: resultXdr(landed.isOk ? txSuccess([]) : txFailed([])),
            resultMetaXdr: metaXdr,
          };
        }
      }
      throw new Error(`The fake RPC server does not know ${method}`);
    })();
    if (method === "sendTransaction" && this.losesSendReplies) throw new TypeError("fetch failed");
    return json({ jsonrpc: "2.0", id, result });
  }

  #accountEntries(keys: string[]) {
    return [...this.accounts].flatMap(([address, account]) => {
      const accountId = Keypair.fromPublicKey(address).xdrPublicKey();
      const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })).toXdr("base64");
      if (!keys.includes(key)) return [];
      const isStale = this.staleReads > 0;
      if (isStale) this.staleReads -= 1;
      const entry = new xdr.AccountEntry({
        accountId,
        balance: account.xlm,
        seqNum: account.sequence - (isStale ? 1n : 0n),
        numSubEntries: 0,
        inflationDest: null,
        flags: 0,
        homeDomain: "",
        thresholds: new Uint8Array([1, 0, 0, 0]),
        signers: [],
        ext: xdr.AccountEntryExt.v0(),
      });
      return [{ key, xdr: xdr.LedgerEntryData.account(entry).toXdr("base64"), lastModifiedLedgerSeq: 1 }];
    });
  }

  #simulate(transactionXdr: string) {
    const { source, fn, args } = decode(transactionXdr);
    try {
      const value = this.#read(fn, args) ?? this.#write(source, fn, args, false);
      return {
        minResourceFee: "100",
        transactionData: new SorobanDataBuilder().build().toXdr("base64"),
        results: [{ auth: [], xdr: value.toXdr("base64") }],
        events: [],
      };
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      return { error: `HostError: Error(Contract, #${err.number})\n\nEvent log (newest first):\n  Error(Contract, #99)` };
    }
  }

  #send(transactionXdr: string) {
    const { hash, source, transaction, fn, args } = decode(transactionXdr);
    if (this.#landed.has(hash)) return { hash, status: "DUPLICATE" };
    if (!this.#admit(transaction, source)) return { hash, status: "ERROR", errorResultXdr: resultXdr(txBadSeq()) };
    let isOk = true;
    try {
      this.#write(source, fn, args, true);
      this.writes.push(fn);
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      isOk = false;
    }
    this.#landed.set(hash, { envelope: transactionXdr, isOk });
    this.ledger.sequence += 1;
    return { hash, status: "PENDING" };
  }

  /** False for a wrong sequence number. A wrong signature is a mistake in the code under test. */
  #admit(transaction: Transaction, source: string): boolean {
    const isSigned = transaction.signatures.some(({ signature }) =>
      Keypair.fromPublicKey(source).verify(transaction.hash(), signature),
    );
    if (!isSigned) throw new Error("The transaction is not signed by its source account");
    const account = this.accounts.get(source);
    if (!account || BigInt(transaction.sequence) !== account.sequence + 1n) return false;
    account.sequence += 1n;
    return true;
  }

  // --- The contracts -------------------------------------------------------

  #read(fn: string, args: unknown[]): xdr.ScVal | null {
    const { ledger } = this;
    const [first] = args;
    switch (fn) {
      case "get_config":
        // Both contracts are asked for theirs, and the fields of both are in here.
        return scv.struct({
          close_timeout_ledgers: scv.u32(180),
          deposits_contract: scv.address(config.depositsContract),
          max_session_ttl_ledgers: scv.u32(17_280),
          protocol_fee_bps: scv.u32(250),
          token: scv.address(this.tokenContract),
        });
      case "is_authorized_module":
        return scv.bool(first === config.channelsContract);
      case "is_module_frozen":
        return scv.bool(this.moduleFrozen);
      case "is_module_approved":
        return scv.bool(ledger.getBuyer(first as string) !== null && ledger.isModuleApproved(first as string));
      case "get_buyer": {
        const buyer = ledger.getBuyer(first as string);
        if (!buyer) throw new Refusal(5);
        return scv.struct({
          active_channels: scv.u32(buyer.activeChannels),
          available: scv.i128(buyer.availableStroops),
          buyer_ed25519_pk: scv.bytes(buyer.buyerPkHex),
          locked: scv.i128(buyer.lockedStroops),
          reserve_nonce_floor: scv.u64(buyer.reserveNonceFloor),
        });
      }
      case "get_channel": {
        const channel = ledger.getChannel(bytesToHex(first as Uint8Array));
        if (!channel) throw new Refusal(12);
        return scv.struct({
          buyer: scv.address(channel.buyer),
          buyer_ed25519_pk: scv.bytes(channel.buyerPkHex),
          close_requested_ledger: scv.u32(channel.closeRequestedLedger ?? 0),
          expiry_ledger: scv.u32(channel.expiryLedger),
          highest_seq: scv.u64(channel.highestSeq),
          opened_ledger: scv.u32(channel.openedLedger),
          reserved_stroops: scv.i128(channel.reservedStroops),
          seller: scv.address(channel.seller),
          status: scv.u32(["active", "close_requested", "closed"].indexOf(channel.status)),
        });
      }
    }
    return null;
  }

  /** Throws a `Refusal` like the contract would, and changes the ledger only if `commit` is set. */
  #write(source: string, fn: string, args: unknown[], commit: boolean): xdr.ScVal {
    const { ledger } = this;
    const account = this.accounts.get(source)!;
    const buyer = ledger.getBuyer(source);
    const run = (change: () => void) => {
      if (commit) change();
      return xdr.ScVal.scvVoid();
    };
    if (fn === "request_close" || fn === "finalize_timeout_close") {
      const id = bytesToHex(args[0] as Uint8Array);
      const channel = ledger.getChannel(id);
      if (!channel) throw new Refusal(12);
      if (channel.status === "closed") throw new Refusal(13);
      if (fn === "request_close") {
        if (channel.buyer !== source) throw new Refusal(15);
        return run(() => ledger.requestClose(source, id));
      }
      const requested = channel.closeRequestedLedger;
      const unlock = requested === null ? channel.expiryLedger + 1 : Math.min(requested + 180, channel.expiryLedger + 1);
      if (ledger.sequence < unlock) throw new Refusal(18);
      return run(() => ledger.finalizeTimeoutClose(id));
    }
    if (args[0] !== source) throw new Error("The call is for another account than the one that signs");
    switch (fn) {
      case "deposit": {
        const key = bytesToHex(args[1] as Uint8Array);
        const amount = args[2] as bigint;
        const isNewKey = buyer !== null && buyer.buyerPkHex !== key;
        if (isNewKey && buyer.activeChannels > 0) throw new Refusal(4);
        if (account.usdc === null || account.usdc < amount) throw new Refusal(19);
        return run(() => {
          if (isNewKey) ledger.rotateSigningKey(source, key);
          ledger.deposit(source, key, amount);
          account.usdc! -= amount;
        });
      }
      case "withdraw": {
        const amount = args[1] as bigint;
        if (!buyer) throw new Refusal(5);
        if (buyer.availableStroops < amount) throw new Refusal(6);
        return run(() => {
          ledger.withdraw(source, amount);
          account.usdc! += amount;
        });
      }
      case "rotate_signing_key":
        if (!buyer) throw new Refusal(5);
        return run(() => ledger.rotateSigningKey(source, bytesToHex(args[1] as Uint8Array)));
      case "bump_nonce_floor":
        if (!buyer) throw new Refusal(5);
        if ((args[1] as bigint) <= buyer.reserveNonceFloor) throw new Refusal(7);
        return run(() => ledger.bumpNonceFloor(source, args[1] as bigint));
      case "approve_module":
        if (args[1] !== config.channelsContract) throw new Refusal(12);
        return run(() => ledger.approveModule(source));
    }
    throw new Error(`The fake contracts do not know ${fn}`);
  }

  // --- Horizon and Friendbot -----------------------------------------------

  #horizon(url: URL, body: string): Response {
    if (url.pathname === "/transactions") {
      const transaction = TransactionBuilder.fromXDR(new URLSearchParams(body).get("tx")!, config.networkPassphrase);
      if ("innerTransaction" in transaction) throw new Error("unexpected fee bump");
      const [operation] = transaction.operations;
      if (operation?.type !== "changeTrust" || !("code" in operation.line)) throw new Error("unexpected operation");
      if (operation.line.code !== "USDC" || operation.line.issuer !== config.usdcIssuer) throw new Error("wrong asset");
      if (!this.#admit(transaction, transaction.source)) return json({ status: 400 }, 400);
      this.accounts.get(transaction.source)!.usdc ??= 0n;
      this.writes.push("change_trust");
      return json({ hash: bytesToHex(transaction.hash()) });
    }
    const id = url.pathname.split("/").at(-1)!;
    const account = this.accounts.get(id);
    if (!account) return json({ status: 404 }, 404);
    const usdc = { asset_type: "credit_alphanum4", asset_code: "USDC" };
    const decimal = (stroops: bigint) => Number(formatStroops(stroops)).toFixed(7);
    return json({
      id,
      sequence: String(account.sequence),
      balances: [
        // Somebody else's token of the same name.
        { ...usdc, asset_issuer: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey(), balance: "999.0000000" },
        ...(account.usdc === null ? [] : [{ ...usdc, asset_issuer: config.usdcIssuer, balance: decimal(account.usdc) }]),
        { asset_type: "native", balance: decimal(account.xlm) },
      ],
    });
  }

  #friendbot(address: string): Response {
    if (this.accounts.has(address)) return json({ detail: "account already funded" }, 400);
    this.writes.push("friendbot");
    this.fund(address, null);
    return json({ successful: true });
  }

  // --- Directory -----------------------------------------------------------

  #directory(url: URL, init: RequestInit & { body: string }): Promise<Response> | Response {
    const now = Math.floor(Date.now() / 1000);
    const sellers = this.sellers.map((seller) => ({ seller, manifest: seller.manifest() }));
    if (url.pathname === "/v1/models/history") {
      const model = url.searchParams.get("model");
      const pk = url.searchParams.get("seller_id");
      const rows = sellers.flatMap(({ manifest }, id) =>
        manifest.offerings.filter(o => o.service_id === model && (!pk || pk === manifest.seller_ed25519_pk)).map(() => ({
          revision: id + 1, observed_at_unix: manifest.issued_at_unix, service_id: model, seller_id: manifest.seller_ed25519_pk,
          issued_at_unix: manifest.issued_at_unix, expires_at_unix: manifestExpiresAt(manifest), manifest,
          manifest_digest: canonicalHashHex(manifest),
        })));
      return json({ generated_at_unix: now, settlement_chain: config.chain, source: "signed_publications", service_id: model,
        observations: rows.reverse(), truncated: false, next_before: null });
    }
    if (url.pathname.startsWith("/v1/sellers/")) {
      const pk = url.pathname.split("/").at(-1);
      const match = sellers.find(({ seller }) => seller.signer.publicKeyHex === pk);
      if (!match) return json({ listed: false });
      const { manifest } = match;
      return json({
        manifest, seller_id: pk, generated_at_unix: now, expires_at_unix: manifestExpiresAt(manifest),
        settlement_chain: config.chain, paused: false, online: true, offerings: manifest.offerings.map(offer => ({
          service_id: offer.service_id, status: "listed", last_probe_at_unix: now, probing: false,
          over_probe_limit: false, last_failure: null, probe_max_stroops: "100000", last_probe_stroops: "1000",
          evidence: { busy: false, tools: "untested", probes_total: 10, last_pass_at_unix: now, fresh_until_unix: now + 60,
            next_probe_at_unix: now + 50 },
        })),
      });
    }
    if (url.pathname === "/v1/offerings") {
      const model = url.searchParams.get("model");
      const offerings = sellers.flatMap(({ manifest }) =>
          manifest.offerings.filter(o => !model || o.service_id === model).map((offering) => ({
            seller_id: manifest.seller_ed25519_pk,
            offering,
            quality_score: 0.9,
            ttft_ms: 210,
            tokens_per_sec: 55.5,
            last_probe_at_unix: now,
            manifest,
          })),
        );
      return json({ generated_at_unix: now, snapshot_id: "local-directory", settlement_chain: config.chain,
        offset: 0, total: offerings.length, next_cursor: null, complete: true, offerings });
    }
    if (url.pathname === "/v1/telemetry/quality") {
      return json({
        generated_at_unix: now,
        probing: true,
        offerings: sellers.map(({ manifest }) => ({
          seller_id: manifest.seller_ed25519_pk,
          seller_address: manifest.seller_address,
          service_id: manifest.offerings[0]!.service_id,
          verification_tier: "community",
          status: "listed",
          quality_score: 0.9,
          probes_total: 10,
          probes_passed: 9,
          pass_rate: 0.9,
          uptime_ratio: 1,
          fingerprint_failed: false,
          last_failure: null,
          last_probe_at_unix: now,
        })),
      });
    }
    if (url.pathname === "/v1/health") {
      return json({
        ok: true,
        protocol_version: 2,
        settlement_chain: "stellar-testnet",
        probing: true,
        sellers: sellers.length,
        sellers_online: sellers.length,
        tunnels: sellers.length,
        offerings: { listed: sellers.length, pending: 0, suspended: 0 },
        ...(this.faucet === "missing" ? {} : { testnet_faucet: true }),
      });
    }
    if (url.pathname === "/v1/testnet/faucet") return this.#drip((JSON.parse(init.body) as { address: string }).address);
    const seller = this.sellers.find((candidate) => url.pathname.includes(`/${candidate.signer.publicKeyHex}/`));
    return seller ? seller.respond(url.href, init) : refuse(404, "not_found");
  }

  #drip(address: string): Response {
    const account = this.accounts.get(address);
    if (this.faucet === "missing") return refuse(404, "not_found");
    if (this.faucet === "limited") return refuse(429, "ip_limit", { "retry-after": "3600" });
    if (this.faucet === "already_funded") return refuse(409, "already_funded");
    if (!account) return refuse(400, "account_not_funded");
    if (account.usdc === null) return refuse(400, "missing_usdc_trustline");
    account.usdc += 2_500_000n;
    this.writes.push("faucet");
    if (this.faucet === "unconfirmed") return refuse(502, "payment_unconfirmed");
    return json({ ok: true, address, amount_usdc: "0.25", tx_hash: "ab".repeat(32) });
  }
}

function decode(transactionXdr: string) {
  const transaction = TransactionBuilder.fromXDR(transactionXdr, config.networkPassphrase);
  if ("innerTransaction" in transaction) throw new Error("unexpected fee bump");
  const [operation] = transaction.operations;
  if (operation?.type !== "invokeHostFunction" || operation.func.type !== "hostFunctionTypeInvokeContract") {
    throw new Error("unexpected operation");
  }
  const { functionName, args } = operation.func.value;
  return {
    transaction,
    hash: bytesToHex(transaction.hash()),
    source: transaction.source,
    fn: functionName.toString(),
    args: args.map((arg) => scValToNative(arg) as unknown),
  };
}

// --- Points ----------------------------------------------------------------

export const TOP_SELLER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
export const TOP_BUYER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();

function points(url: URL): Response {
  const notice = "Protocol loyalty and reputation score only; no monetary value or redemption guarantee.";
  const seller = {
    address: TOP_SELLER,
    points: 120,
    channels: 7,
    distinct_buyers: 3,
    effective_buyers_ppm: 2_500_000,
    protocol_fee_stroops: "1574",
    credited_fee_stroops: "236",
    quality_multiplier_ppm: 1_200_000,
    diversity_multiplier_ppm: 200_000,
    tier_bonus_ppm: 1_000_000,
    forfeited: false,
    forfeit_reasons: [],
  };
  const buyer = {
    address: TOP_BUYER,
    points: 45,
    channels: 5,
    distinct_sellers: 2,
    protocol_fee_stroops: "90",
    multiplier_ppm: 1_000_000,
  };
  const epoch = { epoch_id: "2026-W52", status: "active", history_complete: true, audit_hash: "35".repeat(32) };
  if (url.pathname === "/v1/health") {
    return json({
      ok: true,
      stale: false,
      last_sync_error: null,
      indexer_cursor: "0027676996888690687-4294967295",
      indexed_through_unix: 1_798_243_919,
      indexed_events: 24,
      finalized_epochs: 1,
      blocked_epochs: [],
    });
  }
  if (url.pathname === "/v1/epochs") {
    const summary = { channels: 24, buyers: 4, sellers: 2, seller_points: 120, buyer_points: 45 };
    const older = { ...epoch, epoch_id: "2026-W51", status: "finalized", start_unix: 1_797_206_400, end_unix: 1_797_811_199 };
    return json({
      notice,
      epochs: [
        { ...epoch, start_unix: 1_797_811_200, end_unix: 1_798_415_999, computed_at_unix: 1_798_243_902, summary },
        { ...older, computed_at_unix: 1_797_811_300, summary: null },
      ],
    });
  }
  const leaderboard = /^\/v1\/epochs\/(2026-W5[12])\/leaderboard$/.exec(url.pathname);
  if (leaderboard) {
    const role = url.searchParams.get("role");
    const entries = [{ rank: 1, ...(role === "seller" ? seller : buyer) }];
    return json({ notice, ...epoch, epoch_id: leaderboard[1], role, total: 1, entries });
  }
  const account = /^\/v1\/accounts\/(G[A-Z2-7]{55})\/points$/.exec(url.pathname)?.[1];
  if (!account) return refuse(404, "not_found");
  return json({
    notice,
    address: account,
    cumulative: { seller_points: 80, buyer_points: 0 },
    provisional: { seller_points: 120, buyer_points: 0 },
    epochs: [
      {
        ...epoch,
        seller: { ...seller, address: account },
        buyer: null,
        flags: [{ role: "seller", reason: "micro_channel_spam", effect: "excluded", counterparty: TOP_BUYER, channels: 4 }],
      },
    ],
  });
}
