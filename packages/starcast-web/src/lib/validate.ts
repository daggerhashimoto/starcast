/** Field readers for untrusted JSON. Each throws a `ValidationError` that names the field. */

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export type JsonRecord = Record<string, unknown>;

export const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function readRecord(value: unknown, label: string): JsonRecord {
  if (!isRecord(value)) throw new ValidationError(`${label} must be a JSON object`);
  return value;
}

export function readArray(value: unknown, label: string, maxLength: number): unknown[] {
  if (!Array.isArray(value)) throw new ValidationError(`${label} must be an array`);
  if (value.length > maxLength) {
    throw new ValidationError(`${label} has ${value.length} entries, at most ${maxLength} are allowed`);
  }
  return value;
}

export function readString(value: unknown, label: string, maxLength = 256): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError(`${label} must be a non-empty string`);
  }
  if (value.length > maxLength) {
    throw new ValidationError(`${label} is longer than ${maxLength} characters`);
  }
  return value;
}

export function readText(value: unknown, label: string): string {
  if (typeof value !== "string") throw new ValidationError(`${label} must be a string`);
  return value;
}

export function readBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new ValidationError(`${label} must be true or false`);
  return value;
}

export function readInteger(value: unknown, label: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ValidationError(`${label} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function readFinite(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new ValidationError(`${label} must be a number from ${min} to ${max}`);
  }
  return value;
}

/** Lowercase hex of exactly `bytes` bytes. */
export function readHex(value: unknown, label: string, bytes: number): string {
  if (typeof value !== "string" || value.length !== bytes * 2 || !/^[0-9a-f]+$/.test(value)) {
    throw new ValidationError(`${label} must be ${bytes * 2} lowercase hex characters`);
  }
  return value;
}

/** A non-negative integer written as a decimal string, the form of every u64 and i128 in JSON. */
export function readDecimal(value: unknown, label: string, max: bigint): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,38})$/.test(value)) {
    throw new ValidationError(`${label} must be a non-negative integer written as a decimal string`);
  }
  const parsed = BigInt(value);
  if (parsed > max) throw new ValidationError(`${label} is too large`);
  return parsed;
}

export function readOneOf<T extends string>(value: unknown, label: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ValidationError(`${label} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

export function optional<T>(value: unknown, read: (present: unknown) => T): T | undefined {
  return value === undefined || value === null ? undefined : read(value);
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
