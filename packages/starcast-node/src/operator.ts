/** Local proposals only. There is no management endpoint on either seller transport. */
import { lstatSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type PricingNusd, readArray, readInteger, readOneOf, readPricing, readRecord, readString } from "@starcast/protocol";
import { readText, withWriter, writePrivate } from "./local_state.js";
import type { StarcastNodeOptions } from "./node.js";
import { FileChannelStore } from "./store.js";

const modes = ["accepting", "paused", "draining", "retiring", "retired"] as const;
const actions = ["pause", "resume", "drain", "retire", "price", "settle"] as const;

export const SELLER_STATE_VERSION = 2;

/** Offline inventory and initialization only. Never take a writer lock through a link. */
export function providerFolders(root: string): string[] {
  if (!lstatSync(join(root, "providers"), { throwIfNoEntry: false })) return [];
  function children(parent: string): string[] {
    const directory = join(root, parent);
    if (!lstatSync(directory).isDirectory()) throw new Error("Invalid provider folder or link");
    const entries = readdirSync(directory).sort();
    if (!entries.length || entries.some((name) => !/^[a-z0-9][a-z0-9.-]{0,127}$/.test(name) ||
        !lstatSync(join(directory, name)).isDirectory())) {
      throw new Error("Missing provider folder or unexpected entry");
    }
    return entries.map((name) => join(parent, name));
  }
  return children("providers").flatMap(children);
}

/** The daemon compares against the approved config. The backup compares against
 * the actual folders, so a lost mount cannot look like an unused provider. */
export function readSellerMarker(value: unknown, expected: {
  seller: string; network: string; contract: string; provider_journals: string[];
}) {
  const identity = readRecord(value, "seller identity");
  const version = identity.version;
  if ((version !== 1 && version !== SELLER_STATE_VERSION) || identity.seller !== expected.seller ||
      identity.network !== expected.network || identity.contract !== expected.contract) {
    throw new Error("Stored seller identity or network mismatch. Restore the correct seller data.");
  }
  if (version === SELLER_STATE_VERSION) {
    const journals = readArray(identity.provider_journals, "provider journals", 32);
    if (journals.length !== expected.provider_journals.length ||
        journals.some((name, index) => name !== expected.provider_journals[index])) {
      throw new Error("Stored provider journals do not match. Check the configuration and restore the seller backup.");
    }
  } else if (identity.provider_journals !== undefined) {
    throw new Error("Unexpected provider journals in a legacy seller identity");
  }
  const lastIssue = version === 1 && identity.last_directory_issue === undefined ? 0 :
    readInteger(identity.last_directory_issue, "last directory issue", 0);
  return { version, lastIssue };
}

/** The state path itself is not proof that the intended disk was restored or mounted. */
export async function sellerState(options: StarcastNodeOptions, mode: "inspect" | "require" | "initialize" | "upgrade") {
  const { signer, settlement, store } = options;
  if (!(store instanceof FileChannelStore)) throw new Error("A persistent seller is required");
  const path = join(store.directory, "seller-state.json");
  const budgets = options.plugins.flatMap((plugin) => plugin.budget ? [plugin.budget] : []);
  const journals = budgets.map((budget) => relative(store.directory, budget.directory).split(sep).join("/")).sort();
  if (journals.length > 32 || new Set(journals).size !== journals.length ||
      journals.some((name) => !/^providers(?:\/[a-z0-9][a-z0-9.-]{0,127}){2}$/.test(name))) {
    throw new Error("Each provider must have a distinct journal inside the seller state directory");
  }
  if ((mode === "initialize" || mode === "upgrade") &&
      providerFolders(store.directory).some((folder) => !journals.includes(folder.split(sep).join("/")))) {
    throw new Error("An existing provider journal is absent from this configuration. Check the original seller configuration.");
  }
  const expected = {
    seller: signer.stellarAddress, network: settlement.chain, contract: settlement.domain.channelsContractId,
    provider_journals: journals,
  };
  const raw = await readText(path);
  let version = SELLER_STATE_VERSION;
  let lastIssue = 0;
  if (raw !== null) {
    ({ version, lastIssue } = readSellerMarker(JSON.parse(raw), expected));
    if (mode !== "inspect") {
      if (version === 1 && mode !== "upgrade") {
        throw new Error("Upgrade the seller marker offline using the original config and manage initialize --upgrade --apply.");
      }
      if (mode === "upgrade" && version !== 1) throw new Error("Only a version 1 seller marker can be upgraded");
      for (const budget of budgets) await budget.requireState();
      if (mode === "upgrade") {
        // Never provision a new allowance while upgrading an existing seller.
        if (!store.owner) throw new Error("A seller writer is required");
        await store.owner.check();
        version = SELLER_STATE_VERSION;
        await writePrivate(path, JSON.stringify({ version, ...expected, last_directory_issue: lastIssue }));
      }
    }
  } else if (mode === "require" || mode === "upgrade") {
    throw new Error("Missing seller-state.json. Check the data mount and restore the seller backup before starting.");
  } else if (mode === "initialize") {
    if (!store.owner) throw new Error("A seller writer is required");
    await store.owner.check();
    for (const budget of budgets) await budget.initialize();
    await writePrivate(path, JSON.stringify({ version, ...expected, last_directory_issue: lastIssue }));
  }
  return { version, ...expected, initialized: raw !== null || mode === "initialize", lastIssue };
}

/** Persist the timestamp before sending. A crash after the directory accepts a
 * withdrawal must not make the next signed manifest older than the withdrawal. */
export async function rememberDirectoryIssue(options: StarcastNodeOptions, issue: number): Promise<void> {
  const store = options.store;
  if (!(store instanceof FileChannelStore)) return;
  if (!store.owner) throw new Error("A seller writer is required");
  await store.owner.check();
  const { initialized, lastIssue, ...identity } = await sellerState(options, "require");
  readInteger(issue, "last directory issue", 0);
  if (!initialized || issue < lastIssue) throw new Error("Directory timestamp went backwards");
  if (issue > lastIssue) await writePrivate(join(store.directory, "seller-state.json"),
    JSON.stringify({ ...identity, last_directory_issue: issue }));
}

/** An existing seller can need to accept vouchers even with every model offline. */
export async function recoveryPlan(options: StarcastNodeOptions) {
  const { store } = options;
  if (!(store instanceof FileChannelStore) || !(await sellerState(options, "inspect")).initialized) return null;
  const desired = await instructions(store.directory);
  const channels = (await store.load()).length;
  const openings = (await store.loadOpenings()).length;
  if (desired.mode === "accepting" && !desired.paused.length && !channels && !openings) return null;
  return { operation: "seller_recovery", mode: desired.mode, open_channels: channels, pending_openings: openings };
}
export type Mode = (typeof modes)[number];
export type Action = (typeof actions)[number];

export interface Instructions {
  revision: number;
  mode: Mode;
  paused: string[];
  prices: Record<string, PricingNusd>;
  settlement: string | null;
}

export const initialInstructions = (): Instructions => ({
  revision: 0, mode: "accepting", paused: [], prices: {}, settlement: null,
});

function serviceId(value: unknown): string {
  const id = readString(value, "service", 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/.test(id)) throw new Error("Expected the exact service ID");
  return id;
}

const channelId = (value: unknown) => {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new Error("Expected a channel ID");
  return value;
};

export function priceConflicts(saved: Instructions, reviewed?: ReadonlyMap<string, PricingNusd>): string[] {
  if (!reviewed) return [];
  return Object.keys(saved.prices).filter(id => reviewed.has(id) && !isDeepStrictEqual(saved.prices[id], reviewed.get(id)));
}

export const PRICE_REVIEW = "Saved rates differ from the reviewed offer. Check manage status and use manage price --service ID --rates FILE to match the full rates before listing.";

export async function instructions(dir: string): Promise<Instructions> {
  const text = await readText(join(dir, "instructions.json"));
  if (text === null) {
    if (await readText(join(dir, "managed"))) throw new Error("Missing seller instructions. Recover local state before admission.");
    return initialInstructions();
  }
  const raw = readRecord(JSON.parse(text), "instructions");
  return {
    revision: readInteger(raw.revision, "revision", 0),
    mode: readOneOf(raw.mode, "mode", modes),
    paused: readArray(raw.paused, "paused", 64).map(serviceId),
    prices: Object.fromEntries(Object.entries(readRecord(raw.prices, "prices")).map(([id, price]) => [serviceId(id), readPricing(price)])),
    settlement: raw.settlement === null ? null : channelId(raw.settlement),
  };
}

export async function saveInstructions(dir: string, current: Instructions, change: Partial<Instructions>): Promise<Instructions> {
  return withWriter(dir, "operator", async () => {
    const latest = await instructions(dir);
    if (current.revision !== latest.revision) throw new Error("Seller instructions changed. Review the new status first.");
    const proposal = { ...current, ...change, revision: current.revision + 1 };
    await writePrivate(join(dir, "instructions.json"), JSON.stringify(proposal));
    await writePrivate(join(dir, "managed"), "1");
    return proposal;
  });
}

export interface Operation {
  action: string;
  ifRevision?: string;
  service?: string;
  channel?: string;
  rates?: string;
  input?: string;
  output?: string;
  apply?: boolean;
}

export async function changeInstructions(dir: string, config: unknown, op: Operation) {
  const current = await instructions(dir);
  // A second operator or the daemon may have changed admission since the user read status.
  // saveInstructions checks again while holding the writer lock.
  if (op.ifRevision !== undefined && op.ifRevision !== String(current.revision)) {
    throw new Error("Seller instructions changed. Review the new status first.");
  }
  const action = readOneOf(op.action, "action", actions);
  const offers = readArray(readRecord(config, "config").plugins, "plugins", 32).flatMap((entry) => {
    const plugin = readRecord(entry, "plugin");
    return readArray(plugin.offerings ?? [], "offerings", 64).map((item) => ({
      private: false, offer: readRecord(item, "offer"),
    }));
  });
  const { service } = op;
  const selected = service ? offers.find(({ offer }) => offer.service_id === serviceId(service)) : null;
  if (service !== undefined && (!selected || !["pause", "resume", "price"].includes(action))) {
    throw new Error("Select a configured service for pause, resume or price");
  }
  if ((op.rates || op.input || op.output) && action !== "price") throw new Error("Only price accepts new rates");
  if (op.channel !== undefined && action !== "settle") throw new Error("Only settle accepts a channel");
  const proposal: Partial<Instructions> = {};
  let previousPrice: PricingNusd | null = null;
  if (action === "settle") {
    if (current.settlement) throw new Error("A settlement is already pending");
    proposal.settlement = channelId(op.channel);
  } else if (current.mode === "retired" || current.mode === "retiring" || current.mode === "draining") {
    throw new Error("Wait for obligations to settle. A retired seller cannot resume.");
  } else if (action === "price") {
    if (!service || !selected || selected.private) throw new Error("Price needs a configured self-operated service");
    previousPrice = Object.hasOwn(current.prices, service) ? current.prices[service]! : readPricing(selected.offer.pricing_nusd);
    if (op.rates && (op.input || op.output)) throw new Error("Use a rates file or individual prices");
    const parse = (raw: string) => {
      if (!/^\d{1,10}$/.test(raw)) throw new Error("Use whole nUSD per token");
      return readInteger(Number(raw), "price", 0, 1_000_000_000);
    };
    const rates = op.rates ? readPricing(JSON.parse(await readFile(op.rates, "utf8"))) : {
      ...previousPrice, input: parse(op.input ?? ""), output: parse(op.output ?? ""),
    };
    if (rates.long_context_threshold && typeof selected.offer.context_length === "number" &&
        rates.long_context_threshold >= selected.offer.context_length) throw new Error("Long pricing must fit the model context");
    if (JSON.stringify(previousPrice) === JSON.stringify(rates)) throw new Error("These rates are unchanged");
    proposal.prices = { ...current.prices, [service]: rates };
  } else if (service) {
    proposal.paused = current.paused.filter((id) => id !== service);
    if (action === "pause") proposal.paused.push(service);
  } else {
    proposal.mode = action === "pause" ? "paused" : action === "resume" ? "accepting" : action === "drain" ? "draining" : "retiring";
  }
  return {
    applied: op.apply === true, current, previous_price_nusd: previousPrice,
    requested: op.apply ? await saveInstructions(dir, current, proposal) : { ...current, ...proposal, revision: current.revision + 1 },
    message: op.apply ? "Saved locally. Check status for the running owner's applied revision." :
      "Preview only. Add --apply to save this change locally.",
  };
}
