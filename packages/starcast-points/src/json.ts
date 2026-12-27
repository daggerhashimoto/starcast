/**
 * Canonical JSON, field readers for untrusted JSON, and a bounded JSON client.
 *
 * `canonicalJson` and the readers behave like those in `@starcast/protocol`. They are repeated here
 * so that this package installs on its own: a linked `@starcast/protocol` has to be built first.
 */

import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { DEFAULT_CALL_TIMEOUT_MS, within } from "./deadline.js";

export const USER_AGENT = "starcast-points/1.0";
export const MAX_U64 = (1n << 64n) - 1n;
export const MAX_I128 = (1n << 127n) - 1n;

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

/** The one JSON form that is hashed: keys sorted, no whitespace, and only integers as numbers. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`Canonical JSON only holds safe integers, got ${value}`);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(",")}}`;
  }
  throw new TypeError(`Canonical JSON cannot hold a ${typeof value}`);
}

export function canonicalHashHex(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Orders strings by UTF-16 code unit, so that no locale can change a report. */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export type JsonRecord = Record<string, unknown>;

export function readRecord(value: unknown, label: string): JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(`${label} must be a JSON object`);
  }
  return value as JsonRecord;
}

export function readArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new ValidationError(`${label} must be an array`);
  return value;
}

export function readString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError(`${label} must be a non-empty string`);
  }
  return value;
}

export function readBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new ValidationError(`${label} must be true or false`);
  return value;
}

export function readOneOf<T extends string>(value: unknown, label: string, known: readonly T[]): T {
  const found = known.find((option) => option === value);
  if (found === undefined) throw new ValidationError(`${label} must be one of: ${known.join(", ")}`);
  return found;
}

export function readInteger(
  value: unknown,
  label: string,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ValidationError(`${label} must be an integer from ${min} to ${max}`);
  }
  return value;
}

/** A share, 0 to 1. */
export function readRatio(value: unknown, label: string): number {
  if (typeof value !== "number" || !(value >= 0 && value <= 1)) {
    throw new ValidationError(`${label} must be a number from 0 to 1`);
  }
  return value;
}

/** Lowercase hex of exactly 32 bytes. */
export function readHex32(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw new ValidationError(`${label} must be 64 lowercase hex characters`);
  }
  return value;
}

/** A non-negative integer written as a decimal string. */
export function readDecimal(value: unknown, label: string, max: bigint): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,38})$/.test(value) || BigInt(value) > max) {
    throw new ValidationError(`${label} must be an integer from 0 to ${max}, written as a string`);
  }
  return BigInt(value);
}

/** Whole seconds of an ISO 8601 time. */
export function readTime(value: unknown, label: string): number {
  const ms = Date.parse(readString(value, label));
  if (Number.isNaN(ms)) throw new ValidationError(`${label} must be an ISO 8601 time`);
  return Math.floor(ms / 1_000);
}

/** A Stellar account (`G...`) or contract (`C...`). */
export function readAddress(value: unknown, label: string): string {
  if (typeof value === "string" && (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value))) {
    return value;
  }
  throw new ValidationError(`${label} must be a Stellar address (G... or C...)`);
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopbackUrl(url: string): boolean {
  return LOOPBACK_HOSTS.has(new URL(url).hostname);
}

/** A base URL without a trailing slash. Plain http is for this machine only. */
export function readServiceUrl(value: unknown, label: string): string {
  const raw = readString(value, label);
  if (!URL.canParse(raw)) throw new ValidationError(`${label} is not a valid URL`);
  const url = new URL(raw);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackUrl(raw))) {
    throw new ValidationError(`${label} must use https`);
  }
  if (url.search || url.hash) throw new ValidationError(`${label} must not have a query or fragment`);
  return url.href.replace(/\/+$/, "");
}

export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    /** From `Retry-After`, if the server sent one in seconds. */
    readonly retryAfterSec: number | null,
    host: string,
  ) {
    super(`${host} answered with HTTP ${status}`);
    this.name = "HttpStatusError";
  }
}

/** The deadline covers the whole reply, and not only its first byte. */
export async function fetchJson(
  url: string,
  timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  outer?: AbortSignal,
): Promise<unknown> {
  const { host } = new URL(url);
  const request = async (signal: AbortSignal): Promise<unknown> => {
    const response = await fetch(url, {
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      const retryAfter = response.headers.get("retry-after");
      throw new HttpStatusError(
        response.status,
        retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : null,
        host,
      );
    }
    return response.json();
  };
  return within(request, { ms: timeoutMs, what: `Request to ${host}`, signal: outer });
}
