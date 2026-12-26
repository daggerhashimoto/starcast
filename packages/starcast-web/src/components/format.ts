import type { DirectoryOffering } from "../hooks/index.js";

export function shorten(value: string, first = 7, last = 5) {
  return value.length > first + last + 1 ? `${value.slice(0, first)}…${value.slice(-last)}` : value;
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

export function hardware({ offering }: DirectoryOffering) {
  const hint = offering.hardware_hint;
  if (!hint) return "Hardware unspecified";
  return [hint.gpu, `${hint.vram_gb} GB`, hint.quantization?.toUpperCase()].filter(Boolean).join(" · ");
}

export const gpuName = ({ offering }: DirectoryOffering) =>
  offering.hardware_hint?.gpu.replace(/^NVIDIA\s+(?=\S)/i, "") ?? "Unspecified GPU";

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
