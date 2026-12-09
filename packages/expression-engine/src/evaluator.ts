import { EngineError, isPlainObject } from '@otonom/shared';
import { FORBIDDEN_KEYS, LIMITS, type BinaryOp, type Expr } from './ast.js';
import { FUNCTIONS, type ExprValue } from './functions.js';

export interface EvaluationScope {
  trigger: unknown;
  nodes: Record<string, unknown>;
  vars: Record<string, unknown>;
  /**
   * Pre-resolved secrets. `undefined` means secrets are NOT available in this evaluation context
   * (persisted inputs, LLM context, conditions) and any `$secrets` reference fails.
   */
  secrets?: Record<string, unknown>;
}

function runtimeError(message: string): EngineError {
  return new EngineError('EXPRESSION_RUNTIME_ERROR', message);
}

/** Safe property read: own properties of plain objects/arrays only; never walks a prototype chain. */
export function safeGet(target: unknown, key: string | number): ExprValue {
  if (typeof key === 'string' && FORBIDDEN_KEYS.has(key)) throw runtimeError(`Access to "${key}" is forbidden`);
  if (Array.isArray(target)) {
    if (key === 'length') return target.length;
    const idx = typeof key === 'number' ? key : /^\d+$/.test(key) ? Number(key) : Number.NaN;
    if (!Number.isInteger(idx) || idx < 0) return undefined;
    return target[idx] as ExprValue;
  }
  if (typeof target === 'string') return key === 'length' ? target.length : undefined;
  if (isPlainObject(target)) {
    const k = String(key);
    return Object.prototype.hasOwnProperty.call(target, k) ? (target[k] as ExprValue) : undefined;
  }
  return undefined;
}

export function truthy(v: ExprValue): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v !== null && typeof v === 'object') return Object.keys(v).length > 0;
  return Boolean(v);
}

export function stringify(v: ExprValue): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

function looseNullEqual(l: ExprValue, r: ExprValue): boolean {
  return l === r || ((l === undefined || l === null) && (r === undefined || r === null));
}

function binary(op: BinaryOp, l: ExprValue, r: ExprValue): ExprValue {
  switch (op) {
    case '==':
      return looseNullEqual(l, r);
    case '!=':
      return !looseNullEqual(l, r);
    case '+': {
      if (typeof l === 'number' && typeof r === 'number') return l + r;
      if (typeof l === 'string' || typeof r === 'string') {
        const s = stringify(l) + stringify(r);
        if (s.length > LIMITS.maxStringLength) throw runtimeError('String result too large');
        return s;
      }
      throw runtimeError('"+" expects numbers or strings');
    }
    case '-':
    case '*':
    case '/':
    case '%': {
      if (typeof l !== 'number' || typeof r !== 'number') throw runtimeError(`"${op}" expects numbers`);
      if ((op === '/' || op === '%') && r === 0) throw runtimeError('Division by zero');
      const v = op === '-' ? l - r : op === '*' ? l * r : op === '/' ? l / r : l % r;
      if (!Number.isFinite(v)) throw runtimeError('Arithmetic produced a non-finite result');
      return v;
    }
    case '<':
    case '<=':
    case '>':
    case '>=': {
      const ok = (typeof l === 'number' && typeof r === 'number') || (typeof l === 'string' && typeof r === 'string');
      if (!ok) throw runtimeError(`"${op}" expects two numbers or two strings`);
      const a = l as number | string;
      const b = r as number | string;
      return op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b;
    }
  }
}

class Evaluator {
  private steps = 0;

  constructor(private readonly scope: EvaluationScope) {}

  eval(expr: Expr): ExprValue {
    this.steps += 1;
    if (this.steps > LIMITS.maxEvaluationSteps) throw runtimeError('Expression evaluation budget exceeded');
    switch (expr.kind) {
      case 'literal':
        return expr.value;
      case 'root':
        if (expr.name === 'secrets') {
          if (this.scope.secrets === undefined) throw new EngineError('EXPRESSION_INVALID', '$secrets are not available in this context');
          return this.scope.secrets as ExprValue;
        }
        return this.scope[expr.name] as ExprValue;
      case 'member':
        return safeGet(this.eval(expr.object), expr.property);
      case 'index': {
        const obj = this.eval(expr.object);
        const idx = this.eval(expr.index);
        if (typeof idx !== 'string' && typeof idx !== 'number') throw runtimeError('Index must be a string or number');
        return safeGet(obj, idx);
      }
      case 'array':
        return expr.elements.map((e) => this.eval(e));
      case 'call': {
        const fn = FUNCTIONS.get(expr.callee);
        if (!fn) throw runtimeError(`Function "${expr.callee}" is not whitelisted`);
        return fn.impl(expr.args.map((a) => this.eval(a)));
      }
      case 'unary': {
        const v = this.eval(expr.argument);
        if (expr.op === '!') return !truthy(v);
        if (typeof v !== 'number') throw runtimeError(`Unary "${expr.op}" expects a number`);
        return expr.op === '-' ? -v : v;
      }
      case 'logical': {
        const left = this.eval(expr.left);
        if (expr.op === '&&') return truthy(left) ? this.eval(expr.right) : left;
        if (expr.op === '||') return truthy(left) ? left : this.eval(expr.right);
        return left === null || left === undefined ? this.eval(expr.right) : left;
      }
      case 'conditional':
        return truthy(this.eval(expr.test)) ? this.eval(expr.consequent) : this.eval(expr.alternate);
      case 'binary':
        return binary(expr.op, this.eval(expr.left), this.eval(expr.right));
    }
  }
}

export function evaluateExpr(expr: Expr, scope: EvaluationScope): ExprValue {
  return new Evaluator(scope).eval(expr);
}
