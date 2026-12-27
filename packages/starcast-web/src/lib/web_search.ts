/**
 * What a relay says about its web search. All of it comes from pages that anybody can write, so
 * nothing gets out of here but plain text and links that a browser can follow without harm.
 */

import { isRecord } from "./validate.js";

const CONTROL = /[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
/** Private, local, shared, documentation, benchmark, multicast and reserved addresses. */
const RESERVED_IPV4 =
  /^(?:0|10|127|169\.254|192\.168|192\.0\.[02]|198\.1[89]|198\.51\.100|203\.0\.113|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|172\.(?:1[6-9]|2\d|3[01])|22[4-9]|2[34]\d|25[0-5])\./;
const LOCAL_NAME = /(?:^|\.)(?:localhost|local|internal|arpa|lan|home|corp)$/;
const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/;

/** One line without control characters. */
export function plainLine(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  const line = value.slice(0, maxLength * 4).replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  return line.length > maxLength ? `${line.slice(0, maxLength - 1).trimEnd()}…` : line;
}

function isPublicHost(host: string): boolean {
  // `URL` has already turned 0x7f.1 and 2130706433 into 127.0.0.1. It leaves an IPv6 address in brackets.
  return IPV4.test(host) ? !RESERVED_IPV4.test(host) : DOMAIN.test(host) && !LOCAL_NAME.test(host);
}

/** An address on the public web, or null. */
export function parseSafeHttpUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > 2_048) return null;
  const text = value.trim();
  if (!/^https?:\/\//i.test(text) || /\s/.test(text) || text.search(CONTROL) >= 0) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  return isPublicHost(url.hostname.toLowerCase()) ? url : null;
}

export interface WebSource {
  /** Its number in the reply, as in "[1]". */
  index: number;
  title: string;
  url: string;
  domain: string;
}

const MAX_SOURCES = 16;
const MAX_INDEX = 20;
const domainOf = (host: string) => host.toLowerCase().replace(/^www\./, "");
const readCount = (value: unknown, min: number, max: number) =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max ? (value as number) : undefined;

/** Leaves out what is not safe to follow, and what the page said: only a title and an address are kept. */
export function readWebSources(value: unknown): WebSource[] {
  if (!Array.isArray(value)) return [];
  const byIndex = new Map<number, WebSource>();
  const seen = new Set<string>();
  for (const [position, entry] of value.slice(0, 100).entries()) {
    if (byIndex.size >= MAX_SOURCES) break;
    const url = isRecord(entry) ? parseSafeHttpUrl(entry.url) : null;
    if (!url || seen.has(url.href)) continue;
    const { index: number, title } = entry as Record<string, unknown>;
    // Without its number a source has its place in the list, so that "[2]" never leads to the third.
    const index = readCount(number, 1, MAX_INDEX) ?? position + 1;
    if (byIndex.has(index)) continue;
    seen.add(url.href);
    const domain = domainOf(url.hostname);
    byIndex.set(index, { index, title: plainLine(title, 160) || domain, url: url.href, domain });
  }
  return [...byIndex.values()];
}

const STAGES = ["planning", "searching", "reading", "following_up", "verifying"] as const;
export type SearchStage = (typeof STAGES)[number];

export interface SearchProgress {
  stage: SearchStage;
  queries: string[];
  domains: string[];
  /** How many pages it has found. */
  count: number | null;
}

/** Null for anything but a step that the page knows. */
export function parseSearchProgress(value: unknown): SearchProgress | null {
  if (!isRecord(value)) return null;
  const stage = STAGES.find((name) => name === value.stage);
  if (!stage) return null;
  const list = (items: unknown, most: number, read: (item: unknown) => string) =>
    Array.isArray(items) ? [...new Set(items.slice(0, most).map(read).filter(Boolean))] : [];
  return {
    stage,
    queries: list(value.queries, 3, (query) => plainLine(query, 80)),
    domains: list(value.domains, 5, (domain) => {
      const name = typeof domain === "string" ? domainOf(domain.trim()) : "";
      return isPublicHost(name) ? name : "";
    }),
    count: readCount(value.count, 0, 1_000) ?? null,
  };
}

export interface WebSearchInfo {
  provider: string;
  privacyUrl: string | null;
}

/** Null where the relay does not search. */
export function parseWebSearchInfo(value: unknown): WebSearchInfo | null {
  if (!isRecord(value) || value.enabled !== true) return null;
  const privacy = parseSafeHttpUrl(value.privacy_url);
  return {
    provider: plainLine(value.provider_name, 80) || "a web search",
    privacyUrl: privacy?.protocol === "https:" ? privacy.href : null,
  };
}
