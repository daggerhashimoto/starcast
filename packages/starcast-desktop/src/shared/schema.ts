/**
 * Small validators for what crosses between the page and the main process. Each one returns a clean
 * copy or throws, and the types of the contract are read off them, so that the two cannot drift apart.
 *
 * Error messages name the field and never the value, which may be something secret that was pasted.
 */

export type Schema<T> = (value: unknown, path: string) => T;
export type Infer<S> = S extends Schema<infer T> ? T : never;

export class SchemaError extends Error {
  override readonly name = "SchemaError";
}

export const text =
  ({ max, pattern }: { max: number; pattern?: RegExp }): Schema<string> =>
  (value, path) => {
    if (typeof value !== "string" || value.length > max || (pattern && !pattern.test(value))) {
      throw new SchemaError(`${path} is not a valid text`);
    }
    return value;
  };

export const integer =
  (min: number, max: number): Schema<number> =>
  (value, path) => {
    if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
      throw new SchemaError(`${path} is not a whole number from ${min} to ${max}`);
    }
    return value as number;
  };

export const flag: Schema<boolean> = (value, path) => {
  if (typeof value !== "boolean") throw new SchemaError(`${path} is not true or false`);
  return value;
};

export const oneOf =
  <const T extends string | number>(...allowed: T[]): Schema<T> =>
  (value, path) => {
    if (!allowed.includes(value as T)) throw new SchemaError(`${path} is not one of the allowed values`);
    return value as T;
  };

export const nullable =
  <T>(schema: Schema<T>): Schema<T | null> =>
  (value, path) =>
    value === null ? null : schema(value, path);

export const list =
  <T>(schema: Schema<T>, max: number): Schema<T[]> =>
  (value, path) => {
    if (!Array.isArray(value) || value.length > max) throw new SchemaError(`${path} is not a list of at most ${max}`);
    return value.map((entry, i) => schema(entry, `${path}[${i}]`));
  };

type Fields = Record<string, Schema<unknown>>;
type FieldsOf<F extends Fields> = { [K in keyof F]: Infer<F[K]> };

/** Exactly these fields. One too many is an error as well: it would be ignored without anybody noticing. */
export const record =
  <F extends Fields>(fields: F): Schema<FieldsOf<F>> =>
  (value, path) => {
    const raw = plainObject(value, path);
    for (const key of Object.keys(raw)) {
      if (!Object.hasOwn(fields, key)) throw new SchemaError(`${path} has a field that it should not have`);
    }
    return Object.fromEntries(
      Object.entries(fields).map(([key, schema]) => [key, schema(raw[key], `${path}.${key}`)]),
    ) as FieldsOf<F>;
  };

type Variants = Record<string, Fields>;
type VariantOf<V extends Variants> = { [S in keyof V]: { status: S } & FieldsOf<V[S]> }[keyof V];

/** One of several records, told apart by their `status`. */
export const variants =
  <V extends Variants>(cases: V): Schema<VariantOf<V>> =>
  (value, path) => {
    const { status, ...rest } = plainObject(value, path);
    if (typeof status !== "string" || !Object.hasOwn(cases, status)) {
      throw new SchemaError(`${path}.status is not one of the allowed values`);
    }
    return { status, ...record(cases[status]!)(rest, path) } as VariantOf<V>;
  };

/** For calls and answers that carry nothing. */
export const nothing: Schema<void> = (value, path) => {
  if (value !== undefined && value !== null) throw new SchemaError(`${path} should be empty`);
};

function plainObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SchemaError(`${path} is not an object`);
  }
  return value as Record<string, unknown>;
}
