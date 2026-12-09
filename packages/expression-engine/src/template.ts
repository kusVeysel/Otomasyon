import { EngineError, isPlainObject } from '@otonom/shared';
import { LIMITS, type Expr, type Reference } from './ast.js';
import { evaluateExpr, stringify, type EvaluationScope } from './evaluator.js';
import type { ExprValue } from './functions.js';
import { parseExpression } from './parser.js';

export interface CompiledTemplate {
  source: string;
  /** Literal text and expressions in order. */
  parts: (string | Expr)[];
  /** True when the template is exactly one `{{ expr }}`: evaluation preserves the value's type. */
  single: boolean;
  references: Reference[];
  secretNames: string[];
}

export interface TemplateLocation {
  path: string[];
  template: CompiledTemplate;
}

const cache = new Map<string, CompiledTemplate>();
const CACHE_MAX = 5_000;

export function hasExpressions(value: string): boolean {
  return value.includes('{{');
}

function collectReferences(expr: Expr, out: Reference[]): void {
  switch (expr.kind) {
    case 'root':
    case 'member':
    case 'index': {
      const chain: Expr[] = [];
      let cur: Expr = expr;
      while (cur.kind === 'member' || cur.kind === 'index') {
        chain.unshift(cur);
        cur = cur.object;
      }
      for (const link of chain) if (link.kind === 'index') collectReferences(link.index, out);
      if (cur.kind !== 'root') {
        collectReferences(cur, out);
        return;
      }
      const path: (string | number)[] = [];
      let dynamic = false;
      for (const link of chain) {
        if (dynamic) break;
        if (link.kind === 'member') path.push(link.property);
        else if (link.kind === 'index' && link.index.kind === 'literal' && typeof link.index.value === 'number') path.push(link.index.value);
        else dynamic = true;
      }
      out.push({ root: cur.name, path, dynamic });
      return;
    }
    case 'call':
      expr.args.forEach((a) => collectReferences(a, out));
      return;
    case 'array':
      expr.elements.forEach((a) => collectReferences(a, out));
      return;
    case 'unary':
      collectReferences(expr.argument, out);
      return;
    case 'binary':
    case 'logical':
      collectReferences(expr.left, out);
      collectReferences(expr.right, out);
      return;
    case 'conditional':
      collectReferences(expr.test, out);
      collectReferences(expr.consequent, out);
      collectReferences(expr.alternate, out);
      return;
    case 'literal':
      return;
  }
}

/** Compiles (and caches) a template string. Throws EXPRESSION_INVALID on any disallowed construct. */
export function compileTemplate(source: string): CompiledTemplate {
  const cached = cache.get(source);
  if (cached) return cached;
  if (source.length > LIMITS.maxTemplateLength) throw new EngineError('EXPRESSION_INVALID', 'Template too long');

  const parts: (string | Expr)[] = [];
  let i = 0;
  while (i < source.length) {
    const open = source.indexOf('{{', i);
    if (open === -1) {
      parts.push(source.slice(i));
      break;
    }
    if (open > i) parts.push(source.slice(i, open));
    const close = source.indexOf('}}', open + 2);
    if (close === -1) throw new EngineError('EXPRESSION_INVALID', `Unclosed "{{" at position ${open}`);
    const inner = source.slice(open + 2, close);
    if (inner.trim().length === 0) throw new EngineError('EXPRESSION_INVALID', `Empty expression at position ${open}`);
    parts.push(parseExpression(inner));
    i = close + 2;
  }

  const references: Reference[] = [];
  for (const p of parts) if (typeof p !== 'string') collectReferences(p, references);

  const secretNames = new Set<string>();
  for (const ref of references) {
    if (ref.root !== 'secrets') continue;
    const first = ref.path[0];
    if (typeof first !== 'string') throw new EngineError('EXPRESSION_INVALID', '$secrets must be accessed as $secrets.<name>');
    secretNames.add(first);
  }

  const exprCount = parts.filter((p) => typeof p !== 'string').length;
  const single = exprCount === 1 && parts.every((p) => typeof p !== 'string' || p.trim() === '');
  const compiled: CompiledTemplate = { source, parts, single, references, secretNames: [...secretNames] };
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(source, compiled);
  return compiled;
}

export function renderTemplate(compiled: CompiledTemplate, scope: EvaluationScope): ExprValue {
  if (compiled.single) {
    const expr = compiled.parts.find((p): p is Expr => typeof p !== 'string');
    if (!expr) throw new EngineError('EXPRESSION_INVALID', 'Template has no expression');
    return evaluateExpr(expr, scope);
  }
  let out = '';
  for (const p of compiled.parts) {
    out += typeof p === 'string' ? p : stringify(evaluateExpr(p, scope));
    if (out.length > LIMITS.maxStringLength) throw new EngineError('EXPRESSION_RUNTIME_ERROR', 'Rendered template too large');
  }
  return out;
}

export function evaluateTemplate(source: string, scope: EvaluationScope): ExprValue {
  return renderTemplate(compileTemplate(source), scope);
}

/** Walks an arbitrary JSON parameter tree and compiles every template it contains (with its path). */
export function collectTemplates(value: unknown, path: string[] = [], out: TemplateLocation[] = []): TemplateLocation[] {
  if (typeof value === 'string') {
    if (hasExpressions(value)) out.push({ path, template: compileTemplate(value) });
  } else if (Array.isArray(value)) {
    value.forEach((v, idx) => collectTemplates(v, [...path, String(idx)], out));
  } else if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) collectTemplates(v, [...path, k], out);
  }
  return out;
}

/** Deeply resolves all templates in a parameter tree. Non-template values are copied verbatim. */
export function resolveDeep(value: unknown, scope: EvaluationScope): ExprValue {
  if (typeof value === 'string') return hasExpressions(value) ? evaluateTemplate(value, scope) : value;
  if (Array.isArray(value)) return value.map((v) => resolveDeep(v, scope));
  if (isPlainObject(value)) {
    const out: Record<string, ExprValue> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = resolveDeep(v, scope);
    }
    return out;
  }
  if (value === undefined || value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  throw new EngineError('EXPRESSION_RUNTIME_ERROR', 'Unsupported parameter value type');
}
