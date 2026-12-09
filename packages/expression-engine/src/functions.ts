import { EngineError } from '@otonom/shared';
import { LIMITS } from './ast.js';

/** Value domain of the expression language (JSON-compatible + undefined for missing paths). */
export type ExprValue = string | number | boolean | null | undefined | ExprValue[] | { [key: string]: ExprValue };

export interface FunctionSpec {
  minArgs: number;
  maxArgs: number;
  impl: (args: ExprValue[]) => ExprValue;
}

function runtimeError(message: string): EngineError {
  return new EngineError('EXPRESSION_RUNTIME_ERROR', message);
}

function expectString(fn: string, v: ExprValue): string {
  if (typeof v !== 'string') throw runtimeError(`${fn}() expects a string argument`);
  return v;
}

function expectNumber(fn: string, v: ExprValue): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw runtimeError(`${fn}() expects finite number arguments`);
  return v;
}

function finite(fn: string, n: number): number {
  if (!Number.isFinite(n)) throw runtimeError(`${fn}() produced a non-finite result`);
  return n;
}

const pad = (n: number, width: number): string => String(n).padStart(width, '0');

/** Pure, UTC-only date formatter. Tokens: YYYY YY MM DD HH mm ss SSS; `[text]` is literal. */
function formatDate(args: ExprValue[]): ExprValue {
  const [value, patternArg] = args;
  let date: Date;
  if (typeof value === 'number' || typeof value === 'string') date = new Date(value);
  else throw runtimeError('formatDate() expects an ISO-8601 string or epoch milliseconds');
  if (Number.isNaN(date.getTime())) throw runtimeError('formatDate() received an invalid date');
  const pattern = patternArg === undefined ? 'YYYY-MM-DD[T]HH:mm:ss.SSS[Z]' : expectString('formatDate', patternArg);
  if (pattern.length > 128) throw runtimeError('formatDate() pattern too long');
  return pattern.replace(/\[([^\]]*)\]|YYYY|YY|MM|DD|HH|mm|ss|SSS/g, (tok: string, literal: string | undefined) => {
    if (literal !== undefined) return literal;
    switch (tok) {
      case 'YYYY':
        return pad(date.getUTCFullYear(), 4);
      case 'YY':
        return pad(date.getUTCFullYear() % 100, 2);
      case 'MM':
        return pad(date.getUTCMonth() + 1, 2);
      case 'DD':
        return pad(date.getUTCDate(), 2);
      case 'HH':
        return pad(date.getUTCHours(), 2);
      case 'mm':
        return pad(date.getUTCMinutes(), 2);
      case 'ss':
        return pad(date.getUTCSeconds(), 2);
      case 'SSS':
        return pad(date.getUTCMilliseconds(), 3);
      default:
        return tok;
    }
  });
}

function jsonParse(args: ExprValue[]): ExprValue {
  const text = expectString('jsonParse', args[0]);
  if (Buffer.byteLength(text, 'utf8') > LIMITS.maxJsonParseBytes) throw runtimeError('jsonParse() input too large');
  try {
    // Drop prototype-pollution keys entirely; JSON.parse never calls setters but we keep data clean.
    return JSON.parse(text, (key, val: unknown) =>
      key === '__proto__' || key === 'constructor' || key === 'prototype' ? undefined : val,
    ) as ExprValue;
  } catch {
    throw runtimeError('jsonParse() received invalid JSON');
  }
}

function nonZero(fn: string, v: ExprValue): number {
  const d = expectNumber(fn, v);
  if (d === 0) throw runtimeError(`${fn}() division by zero`);
  return d;
}

const MATH: Record<string, FunctionSpec> = {
  add: { minArgs: 1, maxArgs: LIMITS.maxCallArgs, impl: (a) => finite('math.add', a.reduce<number>((s, v) => s + expectNumber('math.add', v), 0)) },
  sub: { minArgs: 2, maxArgs: 2, impl: (a) => finite('math.sub', expectNumber('math.sub', a[0]) - expectNumber('math.sub', a[1])) },
  mul: { minArgs: 1, maxArgs: LIMITS.maxCallArgs, impl: (a) => finite('math.mul', a.reduce<number>((s, v) => s * expectNumber('math.mul', v), 1)) },
  div: { minArgs: 2, maxArgs: 2, impl: (a) => finite('math.div', expectNumber('math.div', a[0]) / nonZero('math.div', a[1])) },
  mod: { minArgs: 2, maxArgs: 2, impl: (a) => expectNumber('math.mod', a[0]) % nonZero('math.mod', a[1]) },
  pow: { minArgs: 2, maxArgs: 2, impl: (a) => finite('math.pow', expectNumber('math.pow', a[0]) ** expectNumber('math.pow', a[1])) },
  round: {
    minArgs: 1,
    maxArgs: 2,
    impl: (a) => {
      const x = expectNumber('math.round', a[0]);
      const digits = a[1] === undefined ? 0 : expectNumber('math.round', a[1]);
      if (!Number.isInteger(digits) || digits < 0 || digits > 15) throw runtimeError('math.round() digits must be 0..15');
      const f = 10 ** digits;
      return Math.round(x * f) / f;
    },
  },
  floor: { minArgs: 1, maxArgs: 1, impl: (a) => Math.floor(expectNumber('math.floor', a[0])) },
  ceil: { minArgs: 1, maxArgs: 1, impl: (a) => Math.ceil(expectNumber('math.ceil', a[0])) },
  abs: { minArgs: 1, maxArgs: 1, impl: (a) => Math.abs(expectNumber('math.abs', a[0])) },
  sqrt: { minArgs: 1, maxArgs: 1, impl: (a) => finite('math.sqrt', Math.sqrt(expectNumber('math.sqrt', a[0]))) },
  min: { minArgs: 1, maxArgs: LIMITS.maxCallArgs, impl: (a) => Math.min(...a.map((v) => expectNumber('math.min', v))) },
  max: { minArgs: 1, maxArgs: LIMITS.maxCallArgs, impl: (a) => Math.max(...a.map((v) => expectNumber('math.max', v))) },
  sum: {
    minArgs: 1,
    maxArgs: 1,
    impl: (a) => {
      const list = a[0];
      if (!Array.isArray(list)) throw runtimeError('math.sum() expects an array');
      return finite('math.sum', list.reduce<number>((s, v) => s + expectNumber('math.sum', v), 0));
    },
  },
};

/** The complete whitelist of pure transformers. Anything not listed here fails at compile time. */
export const FUNCTIONS: ReadonlyMap<string, FunctionSpec> = new Map<string, FunctionSpec>([
  ['jsonParse', { minArgs: 1, maxArgs: 1, impl: jsonParse }],
  ['toUpper', { minArgs: 1, maxArgs: 1, impl: (a) => expectString('toUpper', a[0]).toUpperCase() }],
  ['formatDate', { minArgs: 1, maxArgs: 2, impl: formatDate }],
  ['coalesce', { minArgs: 1, maxArgs: LIMITS.maxCallArgs, impl: (a) => a.find((v) => v !== null && v !== undefined) ?? null }],
  ...Object.entries(MATH).map(([name, spec]): [string, FunctionSpec] => [`math.${name}`, spec]),
]);
