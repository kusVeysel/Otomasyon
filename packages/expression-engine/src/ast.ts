export type RootName = 'trigger' | 'nodes' | 'vars' | 'secrets';

export type BinaryOp = '+' | '-' | '*' | '/' | '%' | '==' | '!=' | '<' | '<=' | '>' | '>=';
export type LogicalOp = '&&' | '||' | '??';
export type UnaryOp = '!' | '-' | '+';

export type Expr =
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'root'; name: RootName }
  | { kind: 'member'; object: Expr; property: string }
  | { kind: 'index'; object: Expr; index: Expr }
  | { kind: 'call'; callee: string; args: Expr[] }
  | { kind: 'unary'; op: UnaryOp; argument: Expr }
  | { kind: 'binary'; op: BinaryOp; left: Expr; right: Expr }
  | { kind: 'logical'; op: LogicalOp; left: Expr; right: Expr }
  | { kind: 'conditional'; test: Expr; consequent: Expr; alternate: Expr }
  | { kind: 'array'; elements: Expr[] };

/** A statically-known access path, e.g. `$nodes.fetch.data.payload.items[0]`. */
export interface Reference {
  root: RootName;
  /** Static segments. Collection stops at the first dynamic index (then `dynamic` is true). */
  path: (string | number)[];
  dynamic: boolean;
}

export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

export const LIMITS = {
  maxTemplateLength: 16_384,
  maxTokens: 2_000,
  maxDepth: 48,
  maxCallArgs: 16,
  maxArrayLiteral: 64,
  maxEvaluationSteps: 10_000,
  maxStringLength: 1_048_576,
  maxJsonParseBytes: 1_048_576,
} as const;
