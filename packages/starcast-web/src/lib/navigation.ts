/** A link describes public work. It never changes the wallet, network, host, spending policy or consent. */
import { TOOL_IDS, type Tool } from "./selection.js";
import { SHORT_CHAT, type TokenPlan, type Requirements, planUsage } from "./market.js";

export const VIEWS = ["chat", "market", "points", "sell", "developers", "activity"] as const;
export type View = typeof VIEWS[number];
export const ACTIVITY_TABS = ["requests", "channels", "seller", "network"] as const;
export type ActivityTab = typeof ACTIVITY_TABS[number];
// The old tab links now jump to sections of the same weekly page.
const POINTS_SECTIONS = ["overview", "rankings", "wallet", "rules", "audit"] as const;
type PointsSection = typeof POINTS_SECTIONS[number];
export const MARKET_SOURCES = ["all", "paid", "free", "saved"] as const;
const GUIDES = ["setup", "diagnose", "keys", "gateway"] as const;
export type GuideId = typeof GUIDES[number];
export const FILTERS = ["Encrypted", "Reasoning", "Tools", "Verified TEE", "Local"] as const;
export type Filter = typeof FILTERS[number];
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const SELLER = /^[0-9a-f]{64}$/;
const KEYS = { total_input: "in", cached_included: "read", cache_write: "write", output: "out" } as const;

export function rulesFor(filters: Filter[], encrypted: boolean): Requirements {
  return { encrypted: encrypted || filters.includes("Encrypted"), verified_tee: filters.includes("Verified TEE"),
    tools: filters.includes("Tools"), reasoning: filters.includes("Reasoning"), local_only: filters.includes("Local") };
}

export interface MarketLink {
  client?: Tool;
  model?: string;
  seller?: string;
  plan?: TokenPlan;
  outputLimit?: number;
  filters?: Filter[];
}

export interface Route extends MarketLink {
  view: View;
  activity: ActivityTab;
  front: boolean;
  invalid: boolean;
  start?: boolean;
  source?: typeof MARKET_SOURCES[number];
  guide?: GuideId;
  workspace?: "check" | "manage";
  pointsSection?: PointsSection;
  epoch?: string;
  role?: "buyer" | "seller";
}

export function readRoute(hash: string, pathname = ""): Route {
  // The public page shares the app origin so an existing wallet never needs to move.
  const fragment = (hash || (/^\/buy\/?$/.test(pathname) ? "#buy" : "")).replace(/^#/, "");
  const [path = "", query = ""] = fragment.split("?", 2);
  const [name = "", part, extra] = path.split("/");
  const aliases: Record<string, View> = { models: "market", buy: "market", home: "market", connect: "developers",
    channels: "activity", receipts: "activity" };
  const view = name === "activity" && part === "points" ? "points" :
    VIEWS.find(v => v === name) ?? (Object.hasOwn(aliases, name) ? aliases[name]! : "chat");
  const activity = ACTIVITY_TABS.find(t => t === (name === "activity" ? part : name)) ?? "requests";
  const route: Route = { view, activity, front: !part && (name === "buy" || name === "home"), invalid: false };
  const params = new URLSearchParams(query);
  const [candidate, duplicate] = params.getAll("section");
  const section = duplicate === undefined ? candidate : undefined;
  if (path === "chat" && section === "start") route.start = true;
  if (view === "points") {
    const target = POINTS_SECTIONS.find(t => t === section);
    if (target) route.pointsSection = target;
    const epoch = params.get("epoch"), role = params.get("role");
    if (epoch && params.getAll("epoch").length === 1 && /^\d{4}-W(0[1-9]|[1-4][0-9]|5[0-3])$/.test(epoch)) route.epoch = epoch;
    if (params.getAll("role").length === 1 && (role === "buyer" || role === "seller")) route.role = role;
  }
  if (view === "sell" && (section === "check" || section === "manage")) route.workspace = section;
  if (view !== "market" && view !== "developers") return route;
  if (view === "market" && !part && !route.front) {
    const source = MARKET_SOURCES.find(s => s === section);
    if (source) route.source = source;
  }
  if (view === "developers") {
    const guide = GUIDES.find(g => g === section);
    if (guide) route.guide = guide;
  }
  try {
    if (extra !== undefined || fragment.indexOf("?") !== fragment.lastIndexOf("?")) throw new Error();
    for (const key of ["seller", "limit", ...Object.values(KEYS)]) {
      if (params.getAll(key).length > 1) throw new Error();
    }
    if (view === "developers" && params.has("client")) {
      const client = TOOL_IDS.find(id => id === params.get("client"));
      if (!client || params.getAll("client").length !== 1) throw new Error();
      route.client = client;
    }
    if (part) {
      const id = decodeURIComponent(part);
      if (!MODEL.test(id)) throw new Error();
      route.model = id;
    }
    if (params.has("seller")) {
      const seller = params.get("seller")!;
      if (!route.model || !SELLER.test(seller)) throw new Error();
      route.seller = seller;
    }
    if (Object.values(KEYS).some(k => params.has(k))) {
      const plan = { ...SHORT_CHAT };
      for (const field of Object.keys(KEYS) as (keyof TokenPlan)[]) {
        const value = params.get(KEYS[field]);
        if (value === null) continue;
        if (!/^(0|[1-9][0-9]{0,8})$/.test(value)) throw new Error();
        plan[field] = Number(value);
      }
      planUsage(plan);
      route.plan = plan;
    }
    if (params.has("limit")) {
      const cap = params.get("limit")!;
      if (!/^[1-9][0-9]{0,7}$/.test(cap) || Number(cap) < (route.plan ?? SHORT_CHAT).output || Number(cap) > 10_000_000) throw new Error();
      route.outputLimit = Number(cap);
    }
    if (params.has("require")) {
      const names = params.getAll("require");
      const filters = FILTERS.filter(f => names.includes(f));
      if (filters.length !== names.length) throw new Error();
      route.filters = filters;
    }
  } catch {
    return { view, activity, front: route.front, invalid: true };
  }
  return route;
}

/** Links never carry an account search, a wallet or any chat text. */
export function pointsLink(section: PointsSection = "overview", role?: Route["role"], epoch?: string): string {
  const params = new URLSearchParams();
  if (section !== "overview") params.set("section", section);
  if (role) params.set("role", role);
  if (epoch) params.set("epoch", epoch);
  return "#points" + (params.size ? "?" + params : "");
}

export function marketLink({ model, seller, plan, outputLimit, filters, client }: MarketLink, destination: "market" | "developers" = "market"): string {
  if (model && !MODEL.test(model)) throw new Error("Invalid model");
  if (seller && (!model || !SELLER.test(seller))) throw new Error("Invalid seller");
  const params = new URLSearchParams();
  if (seller) params.set("seller", seller);
  if (client && destination === "developers") params.set("client", client);
  if (plan) {
    planUsage(plan);
    for (const field of Object.keys(KEYS) as (keyof TokenPlan)[]) params.set(KEYS[field], String(plan[field]));
  }
  if (outputLimit != null && outputLimit !== plan?.output) {
    if (!Number.isSafeInteger(outputLimit) || outputLimit < (plan ?? SHORT_CHAT).output || outputLimit > 10_000_000) {
      throw new Error("Invalid output limit");
    }
    params.set("limit", String(outputLimit));
  }
  for (const filter of FILTERS) if (filters?.includes(filter)) params.append("require", filter);
  return `#${destination}${model ? "/" + encodeURIComponent(model) : ""}${params.size ? "?" + params : ""}`;
}

/** A guide is a section of the current setup. Preserve only public selection fields. */
export function guideLink(guide: GuideId, setup: MarketLink = {}): string {
  const link = marketLink(setup, "developers");
  return link + (link.includes("?") ? "&" : "?") + "section=" + guide;
}

export function publicLink(link: MarketLink, here: Pick<Location, "origin" | "pathname">): string {
  return here.origin + here.pathname + marketLink(link);
}
