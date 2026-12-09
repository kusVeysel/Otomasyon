import { EngineError } from '@otonom/shared';
import { FORBIDDEN_KEYS, LIMITS, type BinaryOp, type Expr, type LogicalOp, type RootName } from './ast.js';
import { FUNCTIONS } from './functions.js';
import { invalidAt, tokenize, type Token } from './tokenizer.js';

const ROOTS: Readonly<Record<string, RootName>> = { $trigger: 'trigger', $nodes: 'nodes', $vars: 'vars', $secrets: 'secrets' };

const BINARY_PRECEDENCE: Readonly<Record<string, number>> = {
  '??': 1,
  '||': 2,
  '&&': 3,
  '==': 4,
  '!=': 4,
  '<': 5,
  '<=': 5,
  '>': 5,
  '>=': 5,
  '+': 6,
  '-': 6,
  '*': 7,
  '/': 7,
  '%': 7,
};

/**
 * Precedence-climbing parser producing a closed, side-effect-free AST. There is no way to express
 * assignment, arbitrary calls, `new`, `this`, globals or prototype access in this grammar.
 */
class Parser {
  private pos = 0;
  private depth = 0;

  constructor(private readonly tokens: Token[]) {}

  parse(): Expr {
    const expr = this.parseExpression();
    const t = this.peek();
    if (t.type !== 'eof') throw invalidAt('Unexpected trailing input', t.pos);
    return expr;
  }

  private peek(): Token {
    return this.tokens[this.pos] as Token;
  }

  private next(): Token {
    const t = this.tokens[this.pos] as Token;
    if (t.type !== 'eof') this.pos += 1;
    return t;
  }

  private isPunct(value: string): boolean {
    const t = this.peek();
    return t.type === 'punct' && t.value === value;
  }

  private expectPunct(value: string): void {
    const t = this.next();
    if (t.type !== 'punct' || t.value !== value) throw invalidAt(`Expected "${value}"`, t.pos);
  }

  private nested<T>(pos: number, fn: () => T): T {
    this.depth += 1;
    if (this.depth > LIMITS.maxDepth) throw invalidAt('Expression nesting too deep', pos);
    try {
      return fn();
    } finally {
      this.depth -= 1;
    }
  }

  private parseExpression(): Expr {
    return this.nested(this.peek().pos, () => {
      const test = this.parseBinary(0);
      if (!this.isPunct('?')) return test;
      this.next();
      const consequent = this.parseExpression();
      this.expectPunct(':');
      const alternate = this.parseExpression();
      return { kind: 'conditional', test, consequent, alternate };
    });
  }

  private parseBinary(minPrec: number): Expr {
    let left = this.parseUnary();
    for (;;) {
      const t = this.peek();
      if (t.type !== 'punct') return left;
      const prec = BINARY_PRECEDENCE[t.value];
      if (prec === undefined || prec <= minPrec) return left;
      this.next();
      const right = this.nested(t.pos, () => this.parseBinary(prec));
      left =
        t.value === '&&' || t.value === '||' || t.value === '??'
          ? { kind: 'logical', op: t.value as LogicalOp, left, right }
          : { kind: 'binary', op: t.value as BinaryOp, left, right };
    }
  }

  private parseUnary(): Expr {
    const t = this.peek();
    if (t.type === 'punct' && (t.value === '!' || t.value === '-' || t.value === '+')) {
      this.next();
      const argument = this.nested(t.pos, () => this.parseUnary());
      return { kind: 'unary', op: t.value, argument };
    }
    return this.parsePostfix(this.parsePrimary());
  }

  private parsePostfix(base: Expr): Expr {
    let expr = base;
    for (;;) {
      if (this.isPunct('.')) {
        const dot = this.next();
        const name = this.next();
        if (name.type !== 'ident') throw invalidAt('Expected property name after "."', dot.pos);
        if (FORBIDDEN_KEYS.has(name.value)) throw invalidAt(`Access to "${name.value}" is forbidden`, name.pos);
        expr = { kind: 'member', object: expr, property: name.value };
      } else if (this.isPunct('[')) {
        const open = this.next();
        const index = this.nested(open.pos, () => this.parseExpression());
        this.expectPunct(']');
        if (index.kind === 'literal' && typeof index.value === 'string') {
          if (FORBIDDEN_KEYS.has(index.value)) throw invalidAt(`Access to "${index.value}" is forbidden`, open.pos);
          expr = { kind: 'member', object: expr, property: index.value };
        } else {
          if (rootOf(expr) === 'secrets') throw invalidAt('Dynamic indexing into $secrets is not allowed', open.pos);
          expr = { kind: 'index', object: expr, index };
        }
      } else if (this.isPunct('(')) {
        throw invalidAt('Only whitelisted functions may be called', this.peek().pos);
      } else {
        return expr;
      }
    }
  }

  private parseCall(callee: string, pos: number): Expr {
    const fn = FUNCTIONS.get(callee);
    if (!fn) throw invalidAt(`Function "${callee}" is not whitelisted`, pos);
    this.expectPunct('(');
    const args: Expr[] = [];
    if (!this.isPunct(')')) {
      for (;;) {
        args.push(this.parseExpression());
        if (args.length > LIMITS.maxCallArgs) throw invalidAt('Too many arguments', pos);
        if (!this.isPunct(',')) break;
        this.next();
      }
    }
    this.expectPunct(')');
    if (args.length < fn.minArgs || args.length > fn.maxArgs) {
      throw invalidAt(`${callee}() expects ${fn.minArgs}..${fn.maxArgs} arguments, got ${args.length}`, pos);
    }
    return { kind: 'call', callee, args };
  }

  private parsePrimary(): Expr {
    const t = this.next();
    switch (t.type) {
      case 'number':
      case 'string':
        return { kind: 'literal', value: t.value };
      case 'ident': {
        if (t.value === 'true') return { kind: 'literal', value: true };
        if (t.value === 'false') return { kind: 'literal', value: false };
        if (t.value === 'null') return { kind: 'literal', value: null };
        const root = ROOTS[t.value];
        if (root) return { kind: 'root', name: root };
        if (t.value === 'math') {
          this.expectPunct('.');
          const member = this.next();
          if (member.type !== 'ident') throw invalidAt('Expected math function name', member.pos);
          return this.parseCall(`math.${member.value}`, t.pos);
        }
        if (FUNCTIONS.has(t.value) && this.isPunct('(')) return this.parseCall(t.value, t.pos);
        throw invalidAt(`Unknown identifier "${t.value}" (allowed roots: $trigger, $nodes, $vars, $secrets)`, t.pos);
      }
      case 'punct': {
        if (t.value === '(') {
          const inner = this.parseExpression();
          this.expectPunct(')');
          return inner;
        }
        if (t.value === '[') {
          const elements: Expr[] = [];
          if (!this.isPunct(']')) {
            for (;;) {
              elements.push(this.parseExpression());
              if (elements.length > LIMITS.maxArrayLiteral) throw invalidAt('Array literal too long', t.pos);
              if (!this.isPunct(',')) break;
              this.next();
            }
          }
          this.expectPunct(']');
          return { kind: 'array', elements };
        }
        throw invalidAt(`Unexpected "${t.value}"`, t.pos);
      }
      case 'eof':
        throw invalidAt('Unexpected end of expression', t.pos);
    }
  }
}

export function rootOf(expr: Expr): RootName | null {
  if (expr.kind === 'root') return expr.name;
  if (expr.kind === 'member' || expr.kind === 'index') return rootOf(expr.object);
  return null;
}

export function parseExpression(source: string): Expr {
  if (source.length > LIMITS.maxTemplateLength) throw new EngineError('EXPRESSION_INVALID', 'Expression too long');
  return new Parser(tokenize(source)).parse();
}
