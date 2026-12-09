import { z } from 'zod';

/**
 * Minimal structural type system used for static validation of data flowing between nodes.
 * Node types declare output descriptors; workflows may refine them with `output_schema`.
 */
export type TypeDescriptor =
  | { type: 'any' }
  | { type: 'string' }
  | { type: 'number' }
  | { type: 'boolean' }
  | { type: 'null' }
  | { type: 'array'; items?: TypeDescriptor }
  | { type: 'object'; properties?: Record<string, TypeDescriptor>; additional?: boolean }
  | { type: 'union'; anyOf: TypeDescriptor[] };

export const TypeDescriptorSchema: z.ZodType<TypeDescriptor> = z.lazy(() =>
  z.union([
    z.object({ type: z.literal('any') }).strict(),
    z.object({ type: z.literal('string') }).strict(),
    z.object({ type: z.literal('number') }).strict(),
    z.object({ type: z.literal('boolean') }).strict(),
    z.object({ type: z.literal('null') }).strict(),
    z.object({ type: z.literal('array'), items: TypeDescriptorSchema.optional() }).strict(),
    z
      .object({
        type: z.literal('object'),
        properties: z.record(z.string(), TypeDescriptorSchema).optional(),
        additional: z.boolean().optional(),
      })
      .strict(),
    z.object({ type: z.literal('union'), anyOf: z.array(TypeDescriptorSchema).min(1).max(16) }).strict(),
  ]),
);

export const ANY: TypeDescriptor = { type: 'any' };

export function describe(t: TypeDescriptor): string {
  switch (t.type) {
    case 'array':
      return `array<${t.items ? describe(t.items) : 'any'}>`;
    case 'union':
      return t.anyOf.map(describe).join(' | ');
    default:
      return t.type;
  }
}

/**
 * Resolves a static access path against a descriptor. Returns `null` when the path provably does
 * not exist (closed object without that property, or indexing into a scalar).
 */
export function typeAtPath(t: TypeDescriptor, path: (string | number)[]): TypeDescriptor | null {
  let cur: TypeDescriptor = t;
  for (const seg of path) {
    switch (cur.type) {
      case 'any':
        return ANY;
      case 'object': {
        if (seg === 'length') return cur.properties?.length ?? (cur.additional === false ? null : ANY);
        const prop = cur.properties?.[String(seg)];
        if (prop) cur = prop;
        else if (cur.additional === false) return null;
        else return ANY;
        break;
      }
      case 'array':
        if (seg === 'length') cur = { type: 'number' };
        else if (typeof seg === 'number' || /^\d+$/.test(String(seg))) cur = cur.items ?? ANY;
        else return null;
        break;
      case 'string':
        if (seg === 'length') cur = { type: 'number' };
        else return null;
        break;
      case 'union': {
        const options = cur.anyOf.map((o) => typeAtPath(o, [seg])).filter((o): o is TypeDescriptor => o !== null);
        if (options.length === 0) return null;
        cur = options.length === 1 ? (options[0] as TypeDescriptor) : { type: 'union', anyOf: options };
        break;
      }
      default:
        return null;
    }
  }
  return cur;
}

/** True when a value of type `actual` may be used where `expected` is required. */
export function isAssignable(actual: TypeDescriptor, expected: TypeDescriptor): boolean {
  if (expected.type === 'any' || actual.type === 'any') return true;
  if (actual.type === 'union') return actual.anyOf.some((a) => isAssignable(a, expected));
  if (expected.type === 'union') return expected.anyOf.some((e) => isAssignable(actual, e));
  if (actual.type !== expected.type) return false;
  if (actual.type === 'array' && expected.type === 'array') {
    return !actual.items || !expected.items || isAssignable(actual.items, expected.items);
  }
  if (actual.type === 'object' && expected.type === 'object') {
    for (const [k, v] of Object.entries(expected.properties ?? {})) {
      const a = actual.properties?.[k];
      if (a && !isAssignable(a, v)) return false;
      if (!a && actual.additional === false) return false;
    }
  }
  return true;
}

/** Infers a descriptor from a literal JSON value (templates are typed separately). */
export function typeOfLiteral(value: unknown): TypeDescriptor {
  if (value === null || value === undefined) return { type: 'null' };
  if (typeof value === 'string') return value.includes('{{') ? ANY : { type: 'string' };
  if (typeof value === 'number') return { type: 'number' };
  if (typeof value === 'boolean') return { type: 'boolean' };
  if (Array.isArray(value)) return { type: 'array' };
  if (typeof value === 'object') {
    const properties: Record<string, TypeDescriptor> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) properties[k] = typeOfLiteral(v);
    return { type: 'object', properties, additional: false };
  }
  return ANY;
}
