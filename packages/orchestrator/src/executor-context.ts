import type { AgentState, LlmClient, SubworkflowDescriptor } from '@otonom/agent-runtime';
import { collectTemplates, resolveDeep, type EvaluationScope, type ExprValue } from '@otonom/expression-engine';
import type { SandboxClient } from '@otonom/sandbox-protocol';
import { EngineError, isPlainObject, type ErrorInfo, type Logger, type Redactor } from '@otonom/shared';
import type { CredentialVault } from '@otonom/vault';
import type { FileStore } from './files.js';
import type { EgressPolicy } from './http-client.js';
import type { ExecutionRow, NodeRunRow } from './repository.js';
import type { NodeDefinition } from './workflow-schema.js';

export interface ExecutorServices {
  sandbox: SandboxClient;
  llm: LlmClient;
  vault: CredentialVault;
  egress: EgressPolicy;
  /** Files uploaded from the UI, referenced as dosya://<id>/<name>. */
  files: FileStore;
  describeSubworkflows(ids: string[]): Promise<SubworkflowDescriptor[]>;
  logger: Logger;
}

export type ResumeData =
  | { kind: 'approval'; approved: boolean; expired: boolean; comment: string | null; decided_by: string }
  | { kind: 'subworkflow'; status: 'COMPLETED' | 'FAILED' | 'CANCELLED'; output: unknown; error: ErrorInfo | null };

export interface NodeExecutionContext {
  node: NodeDefinition;
  nodeRun: NodeRunRow;
  execution: ExecutionRow;
  /** Evaluation scope WITHOUT secrets. */
  scope: EvaluationScope;
  attempt: number;
  idempotencyKey: string;
  timeoutMs: number;
  redactor: Redactor;
  services: ExecutorServices;
  resume?: ResumeData;
  /** Already-resolved values merged over resolved params (compensation_input_map). */
  paramOverrides?: Record<string, unknown>;
}

export interface ApprovalSpec {
  kind: 'agent_action' | 'node_gate';
  reason: string;
  request: Record<string, unknown>;
  timeout_s: number;
}

export type ExecutorResult =
  | { kind: 'ok'; payload: unknown; input: unknown; sandboxed: boolean; agent_state?: AgentState }
  | { kind: 'error'; error: ErrorInfo; input: unknown; sandboxed: boolean; agent_state?: AgentState }
  | { kind: 'suspend_approval'; approval: ApprovalSpec; input: unknown; agent_state?: AgentState }
  | { kind: 'suspend_subworkflow'; workflow_id: string; payload: Record<string, unknown>; input: unknown; agent_state: AgentState };

export type NodeExecutor = (ctx: NodeExecutionContext) => Promise<ExecutorResult>;

/** Secret names in the reserved system namespace are never resolvable from workflows. */
const RESERVED_SECRET_PREFIXES = ['webhook:', 'system:'];

function registerLiterals(redactor: Redactor, value: unknown): void {
  if (typeof value === 'string') redactor.registerSecret(value);
  else if (Array.isArray(value)) value.forEach((v) => registerLiterals(redactor, v));
  else if (isPlainObject(value)) Object.values(value).forEach((v) => registerLiterals(redactor, v));
}

/** Resolves a parameter value WITHOUT secrets (safe for persistence and LLM context). */
export function resolvePublic(ctx: NodeExecutionContext, value: unknown): ExprValue {
  return resolveDeep(value, ctx.scope);
}

/**
 * Resolves a parameter value WITH secrets. This is the single authorised injection point: secret
 * values are fetched from the vault, registered with the execution redactor (so they are masked in
 * any output or log) and never persisted.
 */
export async function resolveWithSecrets(ctx: NodeExecutionContext, value: unknown): Promise<ExprValue> {
  const names = new Set<string>();
  for (const { template } of collectTemplates(value)) template.secretNames.forEach((n) => names.add(n));
  const secrets: Record<string, unknown> = {};
  for (const name of names) {
    if (RESERVED_SECRET_PREFIXES.some((p) => name.startsWith(p))) {
      throw new EngineError('SECRET_NOT_FOUND', `Secret "${name}" is in a reserved namespace`);
    }
    const resolved = await ctx.services.vault.resolve(name);
    registerLiterals(ctx.redactor, resolved);
    secrets[name] = resolved;
  }
  return resolveDeep(value, { ...ctx.scope, secrets });
}

/** Validates resolved params against a runtime schema, converting zod issues to an engine error. */
export function parseOrThrow<T>(
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } },
  value: unknown,
  what: string,
): T {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw new EngineError('VALIDATION_FAILED', `Invalid ${what} after expression resolution`, {
      details: { issues: r.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })) },
    });
  }
  return r.data;
}

/** Merges compensation overrides (already resolved values) over resolved params. */
export function applyOverrides(ctx: NodeExecutionContext, resolved: Record<string, unknown>): Record<string, unknown> {
  return ctx.paramOverrides ? { ...resolved, ...ctx.paramOverrides } : resolved;
}

/**
 * Resolves all params for persistence: secret-bearing keys keep their raw template text (which
 * contains no secret material), raw keys (code) are kept verbatim.
 */
export function persistableParams(ctx: NodeExecutionContext, secretKeys: readonly string[], rawKeys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ctx.node.params)) {
    if (secretKeys.includes(k) || rawKeys.includes(k)) out[k] = v;
    else out[k] = resolvePublic(ctx, v);
  }
  return ctx.redactor.redact({ ...out, ...(ctx.paramOverrides ?? {}) });
}
