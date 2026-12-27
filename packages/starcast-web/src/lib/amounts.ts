/**
 * Amounts of money. The ledger counts USDC and XLM in stroops of 0.0000001, and sellers bill in
 * nanodollars. All arithmetic is done on those as bigints; plain numbers are only for showing.
 */

import { ValidationError } from "./validate.js";

const DECIMALS = 7;
const STROOPS_PER_UNIT = 10n ** BigInt(DECIMALS);

/** `"1.25"` or `1.25` to 12,500,000. Refuses anything that is not a plain amount above zero. */
export function parseAmount(value: string | number): bigint {
  const text = typeof value === "number" ? numberToText(value) : value.trim();
  const match = /^(\d{1,20})(?:\.(\d{1,7}))?$/.exec(text);
  if (!match) throw new ValidationError("Enter an amount such as 0.25, with at most 7 decimals");
  const stroops = BigInt(match[1]!) * STROOPS_PER_UNIT + BigInt((match[2] ?? "").padEnd(DECIMALS, "0"));
  if (stroops === 0n) throw new ValidationError("The amount must be above zero");
  return stroops;
}

function numberToText(value: number): string {
  // 0.1 + 0.2 has 17 decimals, but means 0.3.
  return Number.isFinite(value) && value >= 0 ? value.toFixed(DECIMALS) : "";
}

/** A decimal string of the ledger, such as Horizon's `"12.3450000"`. Zero is fine here. */
export function decimalToStroops(value: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(value);
  if (!match) throw new ValidationError(`Not an amount: ${value.slice(0, 40)}`);
  return BigInt(match[1]!) * STROOPS_PER_UNIT + BigInt((match[2] ?? "").padEnd(DECIMALS, "0"));
}

/** For showing and comparing in a UI. Exact up to 900 million. */
export function stroopsToNumber(stroops: bigint): number {
  return Number(stroops) / Number(STROOPS_PER_UNIT);
}

/** 12,500,000 to `"1.25"`, exactly. */
export function formatStroops(stroops: bigint): string {
  const sign = stroops < 0n ? "-" : "";
  const absolute = stroops < 0n ? -stroops : stroops;
  const fraction = (absolute % STROOPS_PER_UNIT).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  return `${sign}${absolute / STROOPS_PER_UNIT}${fraction ? `.${fraction}` : ""}`;
}

export function nanodollarsToNumber(nusd: bigint): number {
  return Number(nusd) / 1e9;
}
