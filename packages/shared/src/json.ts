/** JSON value type used instead of `any` for untyped-but-serialisable data. */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Deep-clones a value via JSON, guaranteeing a plain, prototype-safe, serialisable structure. */
export function toJsonValue(value: unknown): JsonValue {
  const text = JSON.stringify(value ?? null);
  return text === undefined ? null : (JSON.parse(text) as JsonValue);
}

export function byteLengthOfJson(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value ?? null), 'utf8');
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
