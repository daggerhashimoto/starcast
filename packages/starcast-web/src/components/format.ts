import type { Filter } from "../lib/navigation.js";
import type { DirectoryOffering, PointsEpoch } from "../hooks/index.js";
import { providerName } from "../lib/market.js";

/** Keep the filter names in shared links independent of the labels people see. */
export function filterLabel(filter: Filter) {
  if (filter === "Verified TEE") return "Verified hardware";
  if (filter === "Local") return "Run by seller";
  return filter;
}

export function shorten(value: string, first = 7, last = 5) {
  return value.length > first + last + 1 ? `${value.slice(0, first)}…${value.slice(-last)}` : value;
}

const dates = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
export function weekLabel(week: PointsEpoch) {
  const from = new Date(week.startUnix * 1000);
  const to = new Date((week.endUnix - 1) * 1000);
  return from <= to ? dates.formatRange(from, to) : week.epochId;
}

const numbers = new Intl.NumberFormat("en-US", { maximumFractionDigits: 9 });
const money = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 9 });
const perMillion = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 3,
});
const percentages = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });

export const number = (n: number | null | undefined) => n == null ? "—" : numbers.format(n);
export const amount = (n: number | null) => n === null ? "—" : money.format(n);
export const rate = (nusd: number) => perMillion.format(nusd / 1_000);
export const percent = (n: number | null | undefined) => n == null ? "—" : percentages.format(n);
const short = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const dollars = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const smallAmount = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3 });
/** 262144 to "262.1K". */
export const compact = (n: number | null | undefined) => n == null ? "—" : short.format(n);
/** An estimate: cents for larger amounts and three digits for the small ones. */
export const estimate = (n: number) => n === 0 || n >= 1 ? dollars.format(n) : smallAmount.format(n);
/** "close_requested" to "Close requested". */
export const pretty = (value: string) => value.charAt(0).toUpperCase() + value.slice(1).replaceAll("_", " ");
export const plural = (n: number, word: string) => `${number(n)} ${word}${n === 1 ? "" : "s"}`;

export function inputSummary(tokens: number, earlier: number, files = 0) {
  const parts = [];
  if (files > 0) parts.push(plural(files, "file"));
  if (earlier > 0) parts.push(plural(earlier, "earlier message"));
  return `About ${plural(tokens, "input token")}${parts.length ? " including " + parts.join(" and ") : ""}.`;
}

/** So many page numbers or ranges are named, and the rest is counted. */
const PAGES_NAMED = 12;

/** "pages 2, 4–9 had no selectable text", from numbers in order. */
export function blankPagesNote(pages: readonly number[]): string {
  const runs: [first: number, last: number][] = [];
  for (const page of pages) {
    const run = runs.at(-1);
    if (run && page === run[1] + 1) run[1] = page;
    else runs.push([page, page]);
  }
  const named = runs.slice(0, PAGES_NAMED);
  const rest = runs.slice(PAGES_NAMED).reduce((sum, [first, last]) => sum + last - first + 1, 0);
  const list = named.map(([first, last]) => (first === last ? `${first}` : last === first + 1 ? `${first}, ${last}` : `${first}–${last}`)).join(", ");
  return `${pages.length === 1 ? "page" : "pages"} ${list}${rest ? ` and ${number(rest)} more` : ""} had no selectable text`;
}

/** A seller-declared route in the signed aliases. It does not attest the provider's identity. */
export function providerSource(item: DirectoryOffering | null): string | null {
  return item ? providerName(item.offering) : null;
}

export function hardware(item: DirectoryOffering) {
  const { offering } = item;
  const source = providerSource(item);
  if (source) return source;
  const hint = offering.hardware_hint;
  if (!hint) return "Hardware not listed";
  return [hint.gpu, `${hint.vram_gb} GB`, hint.quantization?.toUpperCase()].filter(Boolean).join(" · ");
}

export const gpuName = (item: DirectoryOffering) =>
  providerSource(item) ?? item.offering.hardware_hint?.gpu.replace(/^NVIDIA\s+(?=\S)/i, "") ?? "GPU not listed";

export function gpuSpecs({ offering }: DirectoryOffering) {
  const hint = offering.hardware_hint;
  return hint ? [`${hint.vram_gb} GB`, hint.quantization?.toUpperCase()].filter(Boolean).join(" · ") : "No hardware listed";
}

export function dateTime(seconds: number | null, time = true) {
  if (seconds === null) return "Unknown";
  const date = new Date(seconds * 1000);
  if (!Number.isFinite(date.valueOf())) return "Unknown";
  return date.toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
    ...(time && { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }),
  });
}
