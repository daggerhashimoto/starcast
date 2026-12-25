/**
 * The anti-wash-trade audit of one epoch.
 *
 * It asks whether a buyer and a seller look like the same person, from the USDC that moved between
 * wallets during the epoch:
 *
 *   circular_wash_loop    seller -> buyer, or seller -> X -> buyer. The seller loses the epoch.
 *   direct_transfer_link  buyer -> seller, outside the protocol. The pair earns nothing.
 *   common_funder_link    one wallet reaches both within two transfers. The pair earns nothing.
 *   micro_channel_spam    the channel settled for less than $0.005. The channel earns nothing.
 *
 * A pair gets the first of the first three that fits. A buyer outside the loop keeps the points for
 * fees paid to a seller that forfeits, because that buyer did nothing wrong.
 *
 * Exchanges and the protocol's own addresses pay everybody, so no path may start at one or lead
 * through one. The order of transfers in time is ignored: a wallet can front the money first and
 * be paid back later.
 */

import type { Epoch } from "./epochs.js";
import { canonicalHashHex, compareText } from "./json.js";
import {
  type EpochAudit,
  type EpochAuditReport,
  type ExcludedChannel,
  type ExcludedPair,
  type ExclusionReason,
  type ForfeitedSeller,
  type SellerQuality,
  type SettledChannelEvent,
  type TransferEvidence,
  type UsdcTransfer,
  settledEventToJson,
} from "./types.js";
import type { TransferGraph, TransferGraphSource } from "./transfers.js";

/** $0.005. */
export const MIN_CHANNEL_STROOPS = 50_000n;
/** 80%. Below it a seller loses the epoch. */
export const MIN_PASS_RATE_PPM = 800_000;

export interface AuditOptions {
  /** Wallets that pay unrelated people: exchanges, Circle, faucets, liquidity pools. */
  exchangeAllowlist: ReadonlySet<string>;
  depositsContract: string | null;
  treasury: string | null;
  /**
   * The least that must move from one wallet to another within the epoch to count as a link.
   * By default any amount does. Raise it if somebody sends dust to frame honest sellers.
   */
  minLinkStroops?: bigint;
}

const protocolAddresses = ({ depositsContract, treasury }: AuditOptions) =>
  [depositsContract, treasury].filter((address) => address !== null);

const exemptAddresses = (options: AuditOptions): ReadonlySet<string> =>
  new Set([...options.exchangeAllowlist, ...protocolAddresses(options)]);

const isPresent = <T>(value: T | undefined): value is T => value !== undefined;
const sum = (values: bigint[]) => values.reduce((total, value) => total + value, 0n);
const pairKey = (buyer: string, seller: string) => `${buyer}:${seller}`;

function compareEvents(a: SettledChannelEvent, b: SettledChannelEvent): number {
  return a.ledger - b.ledger || compareText(a.txHash, b.txHash) || compareText(a.channelIdHex, b.channelIdHex);
}

// ---------------------------------------------------------------------------
// Transfers
// ---------------------------------------------------------------------------

/**
 * Reads the transfers of every buyer and seller, and then those of the wallets one step away: who
 * funded a buyer or a seller, and whom a seller paid. That covers every path the rules look for.
 */
export async function collectTransferGraph(
  source: TransferGraphSource,
  epoch: Epoch,
  events: readonly SettledChannelEvent[],
  options: AuditOptions,
): Promise<TransferGraph> {
  const exempt = exemptAddresses(options);
  const sellers = new Set(events.map((event) => event.seller));
  const participants = new Set([...sellers, ...events.map((event) => event.buyer)]);
  const read = (addresses: Iterable<string>) =>
    source.getRecentUsdcTransfers(
      [...addresses].filter((address) => !exempt.has(address)).sort(compareText),
      epoch.startUnix,
      epoch.endUnix,
    );

  const near = await read(participants);
  const neighbours = new Set<string>();
  for (const { from, to } of near.transfers) {
    if (participants.has(to)) neighbours.add(from);
    if (sellers.has(from)) neighbours.add(to);
  }
  const far = await read([...neighbours].filter((address) => !participants.has(address)));
  return {
    transfers: [...near.transfers, ...far.transfers],
    unreadable: [...near.unreadable, ...far.unreadable],
  };
}

const transferKey = (t: UsdcTransfer) =>
  `${String(t.timestampUnix).padStart(12, "0")}:${t.txHash}:${t.from}:${t.to}:${t.amountStroops}`;

/** Sorted, and each transfer once: both of its ends report it. */
function distinctTransfers(transfers: readonly UsdcTransfer[], epoch: Epoch): UsdcTransfer[] {
  const byKey = new Map(
    transfers
      .filter((t) => t.timestampUnix >= epoch.startUnix && t.timestampUnix <= epoch.endUnix)
      .map((t) => [transferKey(t), t]),
  );
  return [...byKey.entries()].sort(([a], [b]) => compareText(a, b)).map(([, transfer]) => transfer);
}

/** The first transfer between two addresses, by one and then the other. */
type EdgeIndex = Map<string, Map<string, TransferEvidence>>;

class LinkGraph {
  readonly #out: EdgeIndex = new Map();
  readonly #in: EdgeIndex = new Map();
  readonly #funders = new Map<string, Map<string, TransferEvidence[]>>();

  /** `transfers` must be in time order. */
  constructor(
    transfers: readonly UsdcTransfer[],
    minStroops: bigint,
    private readonly exempt: ReadonlySet<string>,
  ) {
    const edges = new Map<string, { evidence: TransferEvidence; total: bigint }>();
    for (const { from, to, txHash, amountStroops } of transfers) {
      if (from === to) continue;
      const edge = edges.get(`${from}:${to}`);
      if (edge) edge.total += amountStroops;
      else edges.set(`${from}:${to}`, { evidence: { from, to, tx_hash: txHash }, total: amountStroops });
    }
    const add = (index: EdgeIndex, a: string, b: string, evidence: TransferEvidence) => {
      const known = index.get(a);
      if (known) known.set(b, evidence);
      else index.set(a, new Map([[b, evidence]]));
    };
    for (const { evidence, total } of edges.values()) {
      if (total < minStroops) continue;
      add(this.#out, evidence.from, evidence.to, evidence);
      add(this.#in, evidence.to, evidence.from, evidence);
    }
  }

  direct(from: string, to: string): TransferEvidence | undefined {
    return this.#out.get(from)?.get(to);
  }

  /** The shortest path from the seller to the buyer with at most one wallet in between. */
  loop(seller: string, buyer: string): TransferEvidence[] | undefined {
    const direct = this.direct(seller, buyer);
    if (direct) return [direct];
    for (const [middle, first] of neighbours(this.#out, seller)) {
      const second = this.exempt.has(middle) ? undefined : this.direct(middle, buyer);
      if (second) return [first, second];
    }
    return undefined;
  }

  commonFunder(buyer: string, seller: string): Pick<ExcludedPair, "common_funder" | "evidence"> | undefined {
    const ofSeller = this.#fundersOf(seller);
    for (const [funder, path] of this.#fundersOf(buyer)) {
      const otherPath = ofSeller.get(funder);
      if (otherPath && funder !== buyer && funder !== seller) {
        return { common_funder: funder, evidence: [...path, ...otherPath] };
      }
    }
    return undefined;
  }

  /** Every wallet whose money reaches `address` in one or two transfers, nearest first. */
  #fundersOf(address: string): Map<string, TransferEvidence[]> {
    const cached = this.#funders.get(address);
    if (cached) return cached;
    const funders = new Map<string, TransferEvidence[]>();
    for (const [near, last] of neighbours(this.#in, address)) {
      if (!this.exempt.has(near)) funders.set(near, [last]);
    }
    for (const [near, [last]] of [...funders]) {
      for (const [far, first] of neighbours(this.#in, near)) {
        if (!this.exempt.has(far) && !funders.has(far)) funders.set(far, [first, last!]);
      }
    }
    this.#funders.set(address, funders);
    return funders;
  }
}

/** In address order, so that the evidence in a report does not depend on the order of the input. */
function neighbours(index: EdgeIndex, address: string) {
  return [...(index.get(address) ?? [])].sort(([a], [b]) => compareText(a, b));
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export interface AuditInput {
  epoch: Epoch;
  events: readonly SettledChannelEvent[];
  graph: TransferGraph;
  quality: ReadonlyMap<string, SellerQuality>;
  options: AuditOptions;
}

/** The same input gives the same report and hash, whatever order it comes in. */
export function auditEpoch({ epoch, events: unsorted, graph, quality, options }: AuditInput): EpochAudit {
  const events = [...unsorted].sort(compareEvents);
  const transfers = distinctTransfers(graph.transfers, epoch);
  const minLinkStroops = options.minLinkStroops ?? 1n;
  const links = new LinkGraph(transfers, minLinkStroops, exemptAddresses(options));

  const pairs = new Map(events.map(({ buyer, seller }) => [pairKey(buyer, seller), { buyer, seller }]));
  const excludedPairs = [...pairs.values()]
    .map(({ buyer, seller }) => auditPair(links, buyer, seller))
    .filter(isPresent)
    .sort((a, b) => compareText(a.seller, b.seller) || compareText(a.buyer, b.buyer));

  const pairReasons = new Map(excludedPairs.map((pair) => [pairKey(pair.buyer, pair.seller), pair.reason]));
  const reasonOf = (event: SettledChannelEvent): ExclusionReason | undefined =>
    event.spentStroops < MIN_CHANNEL_STROOPS
      ? "micro_channel_spam"
      : pairReasons.get(pairKey(event.buyer, event.seller));
  const excludedChannels = events.flatMap((event): ExcludedChannel[] => {
    const reason = reasonOf(event);
    if (!reason) return [];
    return [
      {
        channel_id: event.channelIdHex,
        tx_hash: event.txHash,
        buyer: event.buyer,
        seller: event.seller,
        spent_stroops: event.spentStroops.toString(),
        protocol_fee_stroops: event.protocolFeeStroops.toString(),
        reason,
      },
    ];
  });

  const sellers = [...new Set(events.map((event) => event.seller))].sort(compareText);
  const forfeited = sellers.flatMap((seller) => auditSeller(seller, excludedPairs, quality.get(seller)));

  const report: EpochAuditReport = {
    report_version: 1,
    epoch_id: epoch.id,
    start_unix: epoch.startUnix,
    end_unix: epoch.endUnix,
    rules: {
      min_channel_stroops: MIN_CHANNEL_STROOPS.toString(),
      min_link_stroops: minLinkStroops.toString(),
      min_pass_rate_ppm: MIN_PASS_RATE_PPM,
      exchange_allowlist: [...options.exchangeAllowlist].sort(compareText),
      protocol_addresses: protocolAddresses(options).sort(compareText),
    },
    events_hash: canonicalHashHex(events.map(settledEventToJson)),
    transfers_hash: canonicalHashHex(transfers.map(transferToJson)),
    unreadable_addresses: [...new Set(graph.unreadable)].sort(compareText),
    forfeited_sellers: forfeited,
    excluded_pairs: excludedPairs,
    excluded_channels: excludedChannels,
    summary: {
      channels: events.length,
      buyers: new Set(events.map((event) => event.buyer)).size,
      sellers: sellers.length,
      spent_stroops: sum(events.map((event) => event.spentStroops)).toString(),
      protocol_fee_stroops: sum(events.map((event) => event.protocolFeeStroops)).toString(),
      excluded_channels: excludedChannels.length,
      excluded_pairs: excludedPairs.length,
      forfeited_sellers: new Set(forfeited.map(({ seller }) => seller)).size,
      qualifying_protocol_fee_stroops: sum(
        events.filter((event) => !reasonOf(event)).map((event) => event.protocolFeeStroops),
      ).toString(),
    },
  };
  return { report, auditHashHex: canonicalHashHex(report) };
}

function auditPair(links: LinkGraph, buyer: string, seller: string): ExcludedPair | undefined {
  const loop = links.loop(seller, buyer);
  if (loop) return { buyer, seller, reason: "circular_wash_loop", common_funder: null, evidence: loop };
  const direct = links.direct(buyer, seller);
  if (direct) return { buyer, seller, reason: "direct_transfer_link", common_funder: null, evidence: [direct] };
  const funder = links.commonFunder(buyer, seller);
  return funder && { buyer, seller, reason: "common_funder_link", ...funder };
}

function auditSeller(
  seller: string,
  excludedPairs: readonly ExcludedPair[],
  quality: SellerQuality | undefined,
): ForfeitedSeller[] {
  const passRate = quality?.passRatePpm ?? null;
  const forfeit = (reason: ForfeitedSeller["reason"], buyers: string[] = []): ForfeitedSeller => ({
    seller,
    reason,
    buyers,
    pass_rate_ppm: passRate,
  });
  const loops = excludedPairs.filter((pair) => pair.seller === seller && pair.reason === "circular_wash_loop");
  return [
    ...(loops.length > 0 ? [forfeit("circular_wash_loop", loops.map((pair) => pair.buyer))] : []),
    ...(quality?.fingerprintFailed ? [forfeit("fingerprint_failed")] : []),
    ...(passRate !== null && passRate < MIN_PASS_RATE_PPM ? [forfeit("quality_below_minimum")] : []),
  ];
}

const transferToJson = (transfer: UsdcTransfer) => ({
  from: transfer.from,
  to: transfer.to,
  amount_stroops: transfer.amountStroops.toString(),
  timestamp_unix: transfer.timestampUnix,
  tx_hash: transfer.txHash,
});
