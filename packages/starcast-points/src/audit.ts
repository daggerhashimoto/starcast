/**
 * The anti-wash-trade audit of one epoch.
 *
 * It asks whether a buyer and a seller look like the same person, from the USDC that moved between
 * wallets during the epoch:
 *
 *   circular_wash_loop    seller -> X -> buyer, or seller -> buyer for at least half of what the
 *                         buyer spent. The seller loses the epoch.
 *   direct_transfer_link  buyer -> seller outside the protocol, or a smaller seller -> buyer, which
 *                         is most likely a refund. The pair earns nothing.
 *   common_funder_link    one wallet reaches both within two transfers. The pair earns nothing.
 *
 * Money links two wallets only if enough of it moved on every hop: `minLinkStroops`, and also
 * `minLinkShareBps` of what the pair settled in the epoch. Otherwise anybody could frame a seller by
 * sending dust to it and its buyers.
 *
 * Without a link, a pair must still have been open to inspection. It earns nothing if it was not:
 *
 *   transfer_history_too_busy    the buyer or the seller has too many payments to read
 *   unreadable_transfer_history  the buyer or the seller is a contract wallet, or one funded them
 *
 * A pair gets the first of these five that fits. And a channel of any pair earns nothing if it
 * settled for less than $0.005 (`micro_channel_spam`). A buyer outside the loop keeps the points for
 * fees paid to a seller that forfeits, because that buyer did nothing wrong.
 *
 * Exchanges and the protocol's own addresses pay everybody, so no path may start at one or lead
 * through one. The order of transfers in time is ignored: a wallet can front the money first and
 * be paid back later.
 */

import type { Epoch } from "./epochs.js";
import { canonicalHashHex, compareText } from "./json.js";
import { MIN_PASS_RATE_PPM, qualityEntry, qualityHashHex, summarizeQuality } from "./quality.js";
import type { TransferGraph, TransferGraphSource } from "./transfers.js";
import {
  type EpochAudit,
  type EpochAuditReport,
  type ExcludedChannel,
  type ExcludedPair,
  type ExclusionReason,
  type ForfeitedSeller,
  type SellerQualityEntry,
  type SellerQualitySample,
  type SettledChannelEvent,
  type TransferEvidence,
  type UsdcTransfer,
  settledEventToJson,
} from "./types.js";

/** $0.005. */
export const MIN_CHANNEL_STROOPS = 50_000n;
/** $1. */
export const DEFAULT_MIN_LINK_STROOPS = 10_000_000n;
/** 10%. */
export const DEFAULT_MIN_LINK_SHARE_BPS = 1_000;
/** 50%. */
export const WASH_LOOP_SHARE_BPS = 5_000;

export interface AuditOptions {
  /** Wallets that pay unrelated people: exchanges, Circle, faucets, liquidity pools. */
  exchangeAllowlist: ReadonlySet<string>;
  /** Every `starcast-deposits` that still pays anybody, old versions included. */
  depositsContracts: readonly string[];
  treasury: string | null;
  /** The least that must move from one wallet to another within the epoch to count as a link. */
  minLinkStroops?: bigint;
  /** The same as a share of what the pair settled in the epoch, in hundredths of a percent. */
  minLinkShareBps?: number;
}

const protocolAddresses = ({ depositsContracts, treasury }: AuditOptions) => [
  ...new Set(treasury === null ? depositsContracts : [...depositsContracts, treasury]),
];

const exemptAddresses = (options: AuditOptions): ReadonlySet<string> =>
  new Set([...options.exchangeAllowlist, ...protocolAddresses(options)]);

/** Rounded up, so that a share is never met by less. */
const shareOf = (amount: bigint, bps: number) => (amount * BigInt(bps) + 9_999n) / 10_000n;

const isPresent = <T>(value: T | undefined): value is T => value !== undefined;
const sum = (values: bigint[]) => values.reduce((total, value) => total + value, 0n);
const pairKey = (buyer: string, seller: string) => `${buyer}:${seller}`;
const isMicro = (event: SettledChannelEvent) => event.spentStroops < MIN_CHANNEL_STROOPS;

function compareEvents(a: SettledChannelEvent, b: SettledChannelEvent): number {
  return a.ledger - b.ledger || compareText(a.txHash, b.txHash) || compareText(a.channelIdHex, b.channelIdHex);
}

// ---------------------------------------------------------------------------
// Transfers
// ---------------------------------------------------------------------------

/**
 * Reads the transfers of every buyer and seller, and then those of the wallets one step away: who
 * funded a buyer or a seller, and whom a seller paid. That covers every path the rules look for.
 *
 * Buyers and sellers must be known to the source, or a source for the wrong network would make every
 * pair look honest. Those of micro channels only are not checked. Such a channel can settle for
 * nothing at all, which leaves no trace, and must not be able to hold up everybody's audit.
 */
export async function collectTransferGraph(
  source: TransferGraphSource,
  epoch: Epoch,
  events: readonly SettledChannelEvent[],
  options: AuditOptions,
  signal?: AbortSignal,
): Promise<TransferGraph> {
  const exempt = exemptAddresses(options);
  const sellers = new Set(events.map((event) => event.seller));
  const participants = new Set([...sellers, ...events.map((event) => event.buyer)]);
  const mustExist = new Set(
    events.filter((event) => !isMicro(event)).flatMap(({ buyer, seller }) => [buyer, seller]),
  );
  const read = (addresses: Iterable<string>) =>
    source.getRecentUsdcTransfers(
      [...addresses].filter((address) => !exempt.has(address)).sort(compareText),
      epoch.startUnix,
      epoch.endUnix,
      mustExist,
      signal,
    );

  const near = await read(participants);
  const neighbours = new Set<string>();
  for (const { from, to, total } of sumEdges(distinctTransfers(near.transfers, epoch))) {
    // Too little for any link, so nothing is lost. Or a thousand senders of dust could stall the audit.
    if (total < (options.minLinkStroops ?? DEFAULT_MIN_LINK_STROOPS)) continue;
    if (participants.has(to)) neighbours.add(from);
    if (sellers.has(from)) neighbours.add(to);
  }
  const far = await read([...neighbours].filter((address) => !participants.has(address)));
  return {
    transfers: [...near.transfers, ...far.transfers],
    unreadable: [...near.unreadable, ...far.unreadable],
    tooBusy: [...near.tooBusy, ...far.tooBusy],
  };
}

const transferKey = (t: UsdcTransfer) =>
  [
    String(t.timestampUnix).padStart(12, "0"),
    ...[t.txHash, t.operationId, t.changeIndex, t.from, t.to, t.amountStroops],
  ].join(":");

/** Sorted, and each transfer once: both of its ends report it. */
function distinctTransfers(transfers: readonly UsdcTransfer[], epoch: Epoch): UsdcTransfer[] {
  const byKey = new Map(
    transfers
      .filter((t) => t.timestampUnix >= epoch.startUnix && t.timestampUnix <= epoch.endUnix)
      .map((t) => [transferKey(t), t]),
  );
  return [...byKey.entries()].sort(([a], [b]) => compareText(a, b)).map(([, transfer]) => transfer);
}

/** All that moved from one wallet to another within the epoch. */
interface Edge {
  from: string;
  to: string;
  firstTxHash: string;
  total: bigint;
}

/**
 * In address order, so that a report does not depend on the order of the input. `transfers` must be
 * in time order.
 */
function sumEdges(transfers: readonly UsdcTransfer[]): Edge[] {
  const edges = new Map<string, Edge>();
  for (const { from, to, txHash, amountStroops } of transfers) {
    if (from === to) continue;
    const edge = edges.get(`${from}:${to}`);
    if (edge) edge.total += amountStroops;
    else edges.set(`${from}:${to}`, { from, to, firstTxHash: txHash, total: amountStroops });
  }
  return [...edges].sort(([a], [b]) => compareText(a, b)).map(([, edge]) => edge);
}

/** By one address and then the other, both in address order. */
type EdgeIndex = Map<string, Map<string, Edge>>;

/** How the money of one wallet reaches another. */
interface FundingPath {
  edges: Edge[];
  /** The least that moved on any hop. */
  weakest: bigint;
}

class LinkGraph {
  readonly #out: EdgeIndex = new Map();
  readonly #in: EdgeIndex = new Map();
  readonly #funders = new Map<string, Map<string, FundingPath>>();

  /** `transfers` must be in time order. */
  constructor(
    transfers: readonly UsdcTransfer[],
    private readonly exempt: ReadonlySet<string>,
  ) {
    const add = (index: EdgeIndex, a: string, b: string, edge: Edge) => {
      const known = index.get(a);
      if (known) known.set(b, edge);
      else index.set(a, new Map([[b, edge]]));
    };
    for (const edge of sumEdges(transfers)) {
      add(this.#out, edge.from, edge.to, edge);
      add(this.#in, edge.to, edge.from, edge);
    }
  }

  direct(from: string, to: string, min: bigint): Edge | undefined {
    const edge = this.#out.get(from)?.get(to);
    return edge && edge.total >= min ? edge : undefined;
  }

  /** From the seller to the buyer with one wallet in between. */
  loop(seller: string, buyer: string, min: bigint): Edge[] | undefined {
    for (const [middle, first] of this.#out.get(seller) ?? []) {
      if (first.total < min || this.exempt.has(middle)) continue;
      const second = this.direct(middle, buyer, min);
      if (second) return [first, second];
    }
    return undefined;
  }

  commonFunder(buyer: string, seller: string, min: bigint): { funder: string; edges: Edge[] } | undefined {
    const ofSeller = this.#fundersOf(seller);
    for (const [funder, path] of this.#fundersOf(buyer)) {
      const otherPath = ofSeller.get(funder);
      if (!otherPath || path.weakest < min || otherPath.weakest < min) continue;
      if (funder !== buyer && funder !== seller) return { funder, edges: [...path.edges, ...otherPath.edges] };
    }
    return undefined;
  }

  /** What one of `wallets` paid to `address`. */
  fundedBy(wallets: ReadonlySet<string>, address: string, min: bigint): Edge | undefined {
    return [...(this.#in.get(address)?.values() ?? [])].find(
      (edge) => edge.total >= min && wallets.has(edge.from),
    );
  }

  /**
   * Every wallet whose money reaches `address` in one or two transfers, nearest first, each with the
   * path on which the most got through. If that is not enough for a link, no other path is.
   */
  #fundersOf(address: string): Map<string, FundingPath> {
    const cached = this.#funders.get(address);
    if (cached) return cached;
    const near = [...(this.#in.get(address)?.values() ?? [])].filter((edge) => !this.exempt.has(edge.from));
    const funders = new Map(
      near.map((edge): [string, FundingPath] => [edge.from, { edges: [edge], weakest: edge.total }]),
    );
    for (const last of near) {
      for (const [far, first] of this.#in.get(last.from) ?? []) {
        if (this.exempt.has(far)) continue;
        const weakest = first.total < last.total ? first.total : last.total;
        const known = funders.get(far);
        if (!known || weakest > known.weakest) funders.set(far, { edges: [first, last], weakest });
      }
    }
    this.#funders.set(address, funders);
    return funders;
  }
}

const toEvidence = ({ from, to, firstTxHash, total }: Edge): TransferEvidence => ({
  from,
  to,
  tx_hash: firstTxHash,
  total_stroops: total.toString(),
});

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export interface AuditInput {
  epoch: Epoch;
  events: readonly SettledChannelEvent[];
  graph: TransferGraph;
  /** What the directory measured during the epoch. */
  samples: readonly SellerQualitySample[];
  options: AuditOptions;
}

interface Pair {
  buyer: string;
  seller: string;
  /** All that the pair settled in the epoch. */
  spentStroops: bigint;
}

/** The same input gives the same report and hash, whatever order it comes in. */
export function auditEpoch({ epoch, events: unsorted, graph, samples, options }: AuditInput): EpochAudit {
  const events = [...unsorted].sort(compareEvents);
  const transfers = distinctTransfers(graph.transfers, epoch);
  const exempt = exemptAddresses(options);
  const links = new LinkGraph(transfers, exempt);
  const {
    minLinkStroops = DEFAULT_MIN_LINK_STROOPS,
    minLinkShareBps = DEFAULT_MIN_LINK_SHARE_BPS,
  } = options;
  const unreadable = new Set(graph.unreadable.filter((address) => !exempt.has(address)));
  const tooBusy = new Set(graph.tooBusy.filter((address) => !exempt.has(address)));

  const pairs = new Map<string, Pair>();
  for (const { buyer, seller, spentStroops } of events) {
    const pair = pairs.get(pairKey(buyer, seller));
    if (pair) pair.spentStroops += spentStroops;
    else pairs.set(pairKey(buyer, seller), { buyer, seller, spentStroops });
  }
  const excludedPairs = [...pairs.values()]
    .map((pair) => {
      const share = shareOf(pair.spentStroops, minLinkShareBps);
      const min = share > minLinkStroops ? share : minLinkStroops;
      return findLink(links, pair, min) ?? findBlindSpot(links, pair, min, unreadable, tooBusy);
    })
    .filter(isPresent)
    .sort((a, b) => compareText(a.seller, b.seller) || compareText(a.buyer, b.buyer));

  const pairReasons = new Map(excludedPairs.map((pair) => [pairKey(pair.buyer, pair.seller), pair.reason]));
  const reasonOf = (event: SettledChannelEvent): ExclusionReason | undefined =>
    isMicro(event) ? "micro_channel_spam" : pairReasons.get(pairKey(event.buyer, event.seller));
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
  const measured = summarizeQuality(samples);
  const sellerQuality = sellers.map((seller) => qualityEntry(seller, measured));
  const forfeited = sellerQuality.flatMap((quality) => auditSeller(quality, excludedPairs));

  const report: EpochAuditReport = {
    report_version: 2,
    epoch_id: epoch.id,
    start_unix: epoch.startUnix,
    end_unix: epoch.endUnix,
    rules: {
      min_channel_stroops: MIN_CHANNEL_STROOPS.toString(),
      min_link_stroops: minLinkStroops.toString(),
      min_link_share_bps: minLinkShareBps,
      wash_loop_share_bps: WASH_LOOP_SHARE_BPS,
      min_pass_rate_ppm: MIN_PASS_RATE_PPM,
      exchange_allowlist: [...options.exchangeAllowlist].sort(compareText),
      protocol_addresses: protocolAddresses(options).sort(compareText),
    },
    events_hash: canonicalHashHex(events.map(settledEventToJson)),
    transfers_hash: canonicalHashHex(transfers.map(transferToJson)),
    quality_hash: qualityHashHex(samples),
    unreadable_addresses: [...unreadable].sort(compareText),
    too_busy_addresses: [...tooBusy].sort(compareText),
    seller_quality: sellerQuality,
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

/** `min` is what has to move on every hop. */
function findLink(links: LinkGraph, pair: Pair, min: bigint): ExcludedPair | undefined {
  const { buyer, seller, spentStroops } = pair;
  const exclude = (reason: ExcludedPair["reason"], edges: Edge[], funder: string | null = null) => ({
    ...{ buyer, seller, reason, common_funder: funder },
    evidence: edges.map(toEvidence),
  });
  const sentBack = links.direct(seller, buyer, min);
  if (sentBack && sentBack.total >= shareOf(spentStroops, WASH_LOOP_SHARE_BPS)) {
    return exclude("circular_wash_loop", [sentBack]);
  }
  // Before the refund, or a small one would hide the loop.
  const loop = links.loop(seller, buyer, min);
  if (loop) return exclude("circular_wash_loop", loop);
  const direct = sentBack ?? links.direct(buyer, seller, min);
  if (direct) return exclude("direct_transfer_link", [direct]);
  const common = links.commonFunder(buyer, seller, min);
  return common && exclude("common_funder_link", common.edges, common.funder);
}

/**
 * Where a link could be that nobody can see. It takes a contract wallet that funded one of the two,
 * as whoever funded the contract stays unknown. What a seller pays to a contract hides nothing: if it
 * goes on to the buyer, the buyer's own history shows it.
 *
 * A wallet in between that is only too busy to read costs the pair nothing. It is most likely an
 * exchange that is not on the allowlist, and the report names it.
 */
function findBlindSpot(
  links: LinkGraph,
  { buyer, seller }: Pair,
  min: bigint,
  unreadable: ReadonlySet<string>,
  tooBusy: ReadonlySet<string>,
): ExcludedPair | undefined {
  const exclude = (reason: ExcludedPair["reason"], edges: Edge[] = []): ExcludedPair => ({
    ...{ buyer, seller, reason, common_funder: null },
    evidence: edges.map(toEvidence),
  });
  if (tooBusy.has(buyer) || tooBusy.has(seller)) return exclude("transfer_history_too_busy");
  if (unreadable.has(buyer) || unreadable.has(seller)) return exclude("unreadable_transfer_history");
  const hop = links.fundedBy(unreadable, buyer, min) ?? links.fundedBy(unreadable, seller, min);
  return hop && exclude("unreadable_transfer_history", [hop]);
}

function auditSeller(quality: SellerQualityEntry, excludedPairs: readonly ExcludedPair[]): ForfeitedSeller[] {
  const { seller, pass_rate_ppm } = quality;
  const forfeit = (reason: ForfeitedSeller["reason"], buyers: string[] = []): ForfeitedSeller => ({
    seller,
    reason,
    buyers,
    pass_rate_ppm,
  });
  const loops = excludedPairs.filter((pair) => pair.seller === seller && pair.reason === "circular_wash_loop");
  return [
    ...(loops.length > 0 ? [forfeit("circular_wash_loop", loops.map((pair) => pair.buyer))] : []),
    ...(quality.fingerprint_failed ? [forfeit("fingerprint_failed")] : []),
    ...(pass_rate_ppm !== null && pass_rate_ppm < MIN_PASS_RATE_PPM ? [forfeit("quality_below_minimum")] : []),
  ];
}

const transferToJson = (transfer: UsdcTransfer) => ({
  from: transfer.from,
  to: transfer.to,
  amount_stroops: transfer.amountStroops.toString(),
  timestamp_unix: transfer.timestampUnix,
  tx_hash: transfer.txHash,
  operation_id: transfer.operationId,
  change_index: transfer.changeIndex,
});
