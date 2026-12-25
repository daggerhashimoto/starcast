import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { type IncomingMessage, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { Address, Keypair, ScInt, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  type AuditOptions,
  type SellerQualitySample,
  type SettledChannelEvent,
  type UsdcTransfer,
  auditEpoch,
  collectTransferGraph,
  epochById,
  MemoryTransferGraphSource,
  scoreEpoch,
  summarizeQuality,
} from "../src/index.js";

export const EPOCH = epochById("2026-W52");
/** An hour into the epoch. */
export const NOON = EPOCH.startUnix + 3_600;
export const USD = 10_000_000n;

const digest = (text: string) => createHash("sha256").update(text).digest();
export const hash = (text: string) => digest(text).toString("hex");
/** The same name always gives the same address. */
export const wallet = (name: string) => Keypair.fromRawEd25519Seed(digest(name)).publicKey();
export const contract = (name: string) => StrKey.encodeContract(digest(name));

export const DEPOSITS = contract("starcast-deposits");
export const CHANNELS = contract("starcast-channels");
export const TREASURY = wallet("treasury");

/** A channel with $1 of fees, unless told otherwise. `n` tells channels of one pair apart. */
export function channel(
  buyer: string,
  seller: string,
  extra: Partial<SettledChannelEvent> & { n?: number } = {},
): SettledChannelEvent {
  const { n = 0, ...fields } = extra;
  const fee = fields.protocolFeeStroops ?? USD;
  const spent = fields.spentStroops ?? fee * 40n;
  return {
    ledger: 1_000 + n,
    ledgerClosedAtUnix: NOON,
    txHash: hash(`tx ${buyer} ${seller} ${n}`),
    channelIdHex: hash(`channel ${buyer} ${seller} ${n}`),
    buyer,
    seller,
    seq: 1n,
    spentStroops: spent,
    sellerPayoutStroops: spent - fee,
    protocolFeeStroops: fee,
    usageHashHex: hash("usage"),
    receiptHashHex: hash("receipt"),
    ...fields,
  };
}

export const transfer = (from: string, to: string, extra: Partial<UsdcTransfer> = {}): UsdcTransfer => ({
  from,
  to,
  amountStroops: 5n * USD,
  timestampUnix: NOON,
  txHash: hash(`transfer ${from} ${to}`),
  ...extra,
});

export const sample = (seller: string, extra: Partial<SellerQualitySample> = {}): SellerQualitySample => ({
  seller,
  timestampUnix: NOON,
  qualityScore: 1,
  passRate: 1,
  uptimeRatio: null,
  fingerprintFailed: false,
  verificationTier: "community",
  ...extra,
});

export const buyers = (count: number) => Array.from({ length: count }, (_, i) => wallet(`buyer ${i}`));

export const AUDIT_OPTIONS: AuditOptions = {
  exchangeAllowlist: new Set(),
  depositsContract: DEPOSITS,
  treasury: TREASURY,
};

/** Audits and scores one epoch, reading the transfers the way the service does. */
export async function evaluate(input: {
  events: SettledChannelEvent[];
  transfers?: UsdcTransfer[];
  samples?: SellerQualitySample[];
  options?: Partial<AuditOptions>;
}) {
  const options = { ...AUDIT_OPTIONS, ...input.options };
  const quality = summarizeQuality(input.samples ?? []);
  const source = new MemoryTransferGraphSource(input.transfers ?? []);
  const graph = await collectTransferGraph(source, EPOCH, input.events, options);
  const audit = auditEpoch({ epoch: EPOCH, events: input.events, graph, quality, options });
  const scores = scoreEpoch({ events: input.events, audit: audit.report, quality });
  const find = <T extends { address: string }>(list: T[], address: string) => {
    const score = list.find((entry) => entry.address === address);
    if (!score) throw new Error(`No score for ${address}`);
    return score;
  };
  return {
    ...audit,
    scores,
    seller: (address: string) => find(scores.sellers, address),
    buyer: (address: string) => find(scores.buyers, address),
    pairReasons: () => audit.report.excluded_pairs.map((pair) => pair.reason),
  };
}

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "starcast-points-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}

/** A server on this machine that answers with whatever `respond` returns. Null leaves it hanging. */
export async function serve(
  t: TestContext,
  respond: (request: IncomingMessage, body: string) => Reply | null,
): Promise<string> {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const reply = respond(request, body);
      if (!reply) return;
      response.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
      response.end(JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// ---------------------------------------------------------------------------
// A Soroban RPC
// ---------------------------------------------------------------------------

const symbol = (name: string) => xdr.ScVal.scvSymbol(name);

function settledValue(event: SettledChannelEvent): string {
  const bytes = (hex: string) => nativeToScVal(Buffer.from(hex, "hex"), { type: "bytes" });
  const address = (value: string) => Address.fromString(value).toScVal();
  const fields: Record<string, xdr.ScVal> = {
    channel_id: bytes(event.channelIdHex),
    buyer: address(event.buyer),
    seller: address(event.seller),
    seq: new ScInt(event.seq).toU64(),
    spent_stroops: new ScInt(event.spentStroops).toI128(),
    seller_payout: new ScInt(event.sellerPayoutStroops).toI128(),
    protocol_fee: new ScInt(event.protocolFeeStroops).toI128(),
    usage_hash: bytes(event.usageHashHex),
    receipt_hash: bytes(event.receiptHashHex),
  };
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((name) => new xdr.ScMapEntry({ key: symbol(name), val: fields[name]! })),
  ).toXDR("base64");
}

const position = (ledger: number) => BigInt(ledger) << 32n;
const cursorAt = (toid: bigint, index: number) =>
  `${String(toid).padStart(19, "0")}-${String(index).padStart(10, "0")}`;

export interface MockRpc {
  oldestLedger: number;
  latestLedger: number;
  latestCloseUnix: number;
  events: SettledChannelEvent[];
  /** Methods and parameters, in order. */
  calls: { method: string; params: any; userAgent: string | undefined }[];
}

/** Answers `getHealth` and `getEvents` as stellar-rpc does, 10_000 ledgers at a time. */
export async function serveRpc(t: TestContext, rpc: MockRpc): Promise<string> {
  return serve(t, (request, text) => {
    const { id, method, params } = JSON.parse(text);
    rpc.calls.push({ method, params, userAgent: request.headers["user-agent"] });
    const answer = (result: unknown) => ({ body: { jsonrpc: "2.0", id, result } });
    if (method === "getHealth") {
      return answer({
        status: "healthy",
        latestLedger: rpc.latestLedger,
        oldestLedger: rpc.oldestLedger,
        ledgerRetentionWindow: 120_960,
      });
    }
    const { cursor, limit } = params.pagination;
    const first = cursor ? Number(BigInt(cursor.split("-")[0]) >> 32n) : params.startLedger;
    if (first < rpc.oldestLedger || first > rpc.latestLedger) {
      const range = `${rpc.oldestLedger} - ${rpc.latestLedger}`;
      const message = `startLedger must be within the ledger range: ${range}`;
      return { body: { jsonrpc: "2.0", id, error: { code: -32600, message } } };
    }
    const last = Math.min(first + 9_999, rpc.latestLedger);
    const found = rpc.events
      .map((event, i) => ({ event, id: cursorAt(position(event.ledger), i) }))
      .filter((e) => e.event.ledger >= first && e.event.ledger <= last && (!cursor || e.id > cursor))
      .slice(0, limit);
    return answer({
      events: found.map(({ event, id: eventId }) => ({
        type: "contract",
        ledger: event.ledger,
        ledgerClosedAt: new Date(event.ledgerClosedAtUnix * 1_000).toISOString().replace(".000", ""),
        contractId: CHANNELS,
        id: eventId,
        transactionIndex: 1,
        operationIndex: 0,
        txHash: event.txHash,
        topic: [symbol("channel_settled").toXDR("base64")],
        value: settledValue(event),
      })),
      cursor: found.length === limit ? found.at(-1)!.id : cursorAt(position(last + 1) - 1n, 4_294_967_295),
      latestLedger: rpc.latestLedger,
      oldestLedger: rpc.oldestLedger,
      latestLedgerCloseTime: String(rpc.latestCloseUnix),
      oldestLedgerCloseTime: String(rpc.latestCloseUnix - (rpc.latestLedger - rpc.oldestLedger) * 5),
    });
  });
}
