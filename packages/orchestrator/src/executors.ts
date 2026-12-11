import { assertAgentStateShape, runAgent, type AgentDefinition, type ResumeInput } from '@otonom/agent-runtime';
import { PROTOCOL_VERSION } from '@otonom/sandbox-protocol';
import { EngineError, isPlainObject, toErrorInfo } from '@otonom/shared';
import {
  applyOverrides,
  parseOrThrow,
  persistableParams,
  resolvePublic,
  resolveWithSecrets,
  type ExecutorResult,
  type NodeExecutionContext,
  type NodeExecutor,
} from './executor-context.js';
import { httpStatusError, safeHttpRequest } from './http-client.js';
import { pdfText } from './document-nodes.js';
import { emailSend, imageAnalyze, llmChat, whatsappSend } from './integrations.js';
import { AgentParamsSchema, CodeParamsSchema, HttpRequestRuntimeSchema, HumanApprovalParamsSchema, NODE_TYPE_SPECS, TransformParamsSchema } from './node-types.js';
import { createToolPort } from './tools.js';
import { condition, dateTime, rssRead, webPage } from './utility-nodes.js';
import type { NodeType } from './workflow-schema.js';

// ---- transform: pure data mapping, evaluated in-process by the safe expression engine -----------

const transform: NodeExecutor = async (ctx) => {
  const input = persistableParams(ctx, [], []);
  const params = parseOrThrow(TransformParamsSchema, applyOverrides(ctx, { output: resolvePublic(ctx, ctx.node.params.output) }), 'transform params');
  return { kind: 'ok', payload: params.output ?? null, input, sandboxed: false };
};

// ---- code: untrusted JavaScript in the isolated sandbox runner ----------------------------------

const code: NodeExecutor = async (ctx) => {
  const spec = NODE_TYPE_SPECS.code;
  const input = persistableParams(ctx, spec.secretParamKeys, spec.rawParamKeys);
  const raw = ctx.node.params;
  const resolved = applyOverrides(ctx, {
    ...raw,
    input: raw.input === undefined ? null : resolvePublic(ctx, raw.input),
    secrets: undefined,
  });
  const params = parseOrThrow(CodeParamsSchema, resolved, 'code params');
  const injected = raw.secrets ? ((await resolveWithSecrets(ctx, raw.secrets)) as Record<string, unknown>) : {};
  const injectedSecrets: Record<string, string> = {};
  for (const [k, v] of Object.entries(injected)) injectedSecrets[k] = typeof v === 'string' ? v : JSON.stringify(v);

  const res = await ctx.services.sandbox.execute({
    protocol_version: PROTOCOL_VERSION,
    type: 'EXECUTE_NODE',
    request_id: ctx.nodeRun.id,
    timeout_ms: ctx.timeoutMs,
    limits: { max_output_bytes: params.max_output_bytes, allow_network: params.allow_network, ...(params.memory_mb ? { max_memory_mb: params.memory_mb } : {}) },
    node: { type: 'code', code: params.code, input: params.input ?? null, injected_secrets: injectedSecrets },
  });
  if (res.status === 'error' || res.error) {
    return { kind: 'error', error: res.error ?? { code: 'SANDBOX_CRASHED', message: 'Sandbox returned error without details', retryable: false, details: {} }, input, sandboxed: true };
  }
  // Never let user code echo injected secrets into persisted output.
  return { kind: 'ok', payload: ctx.redactor.redact(res.output ?? null), input, sandboxed: true };
};

// ---- http_request: egress-controlled outbound call with secret header injection -----------------

const httpRequest: NodeExecutor = async (ctx) => {
  const spec = NODE_TYPE_SPECS.http_request;
  const input = persistableParams(ctx, spec.secretParamKeys, spec.rawParamKeys);
  const raw = ctx.node.params;
  const publicPart: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) if (k !== 'headers') publicPart[k] = resolvePublic(ctx, v);
  const headers = raw.headers ? ((await resolveWithSecrets(ctx, raw.headers)) as Record<string, unknown>) : {};
  const params = parseOrThrow(HttpRequestRuntimeSchema, applyOverrides(ctx, { method: 'GET', response_type: 'auto', ...publicPart, headers }), 'http_request params');

  const url = new URL(params.url);
  for (const [k, v] of Object.entries(params.query ?? {})) url.searchParams.set(k, String(v));
  const outHeaders: Record<string, string> = { 'idempotency-key': ctx.idempotencyKey, 'user-agent': 'otonom-workflow/1.0' };
  for (const [k, v] of Object.entries(params.headers ?? {})) outHeaders[k.toLowerCase()] = v;
  if (ctx.execution.trace_id) outHeaders.traceparent = `00-${ctx.execution.trace_id}-${ctx.nodeRun.id.replace(/-/g, '').slice(0, 16)}-01`;

  let body: Buffer | undefined;
  if (params.body !== undefined && params.body !== null && params.method !== 'GET' && params.method !== 'HEAD') {
    if (typeof params.body === 'string') body = Buffer.from(params.body, 'utf8');
    else {
      body = Buffer.from(JSON.stringify(params.body), 'utf8');
      outHeaders['content-type'] ??= 'application/json';
    }
  }

  const res = await safeHttpRequest({ method: params.method, url: url.toString(), headers: outHeaders, body, timeoutMs: ctx.timeoutMs }, ctx.services.egress);
  const text = res.body.toString('utf8');
  const statusErr = httpStatusError(res.status, params.expected_status, ctx.redactor.redactString(text));
  if (statusErr) return { kind: 'error', error: statusErr.toInfo(), input, sandboxed: false };

  let parsedBody: unknown = text;
  const isJson = params.response_type === 'json' || (params.response_type === 'auto' && (res.headers['content-type'] ?? '').includes('json'));
  if (isJson && text.length > 0) {
    try {
      parsedBody = JSON.parse(text) as unknown;
    } catch {
      if (params.response_type === 'json') {
        return { kind: 'error', error: { code: 'UPSTREAM_HTTP_ERROR', message: 'Response body is not valid JSON', retryable: false, details: { status: res.status } }, input, sandboxed: false };
      }
    }
  }
  const safeHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(res.headers)) if (!/^(set-cookie|authorization|proxy-authenticate|www-authenticate)$/i.test(k)) safeHeaders[k] = v;
  return { kind: 'ok', payload: ctx.redactor.redact({ status: res.status, headers: safeHeaders, body: parsedBody }), input, sandboxed: false };
};

// ---- human_approval: static Human-in-the-Loop gate ----------------------------------------------

const humanApproval: NodeExecutor = async (ctx) => {
  const input = persistableParams(ctx, [], []);
  const resolved = applyOverrides(ctx, {
    message: resolvePublic(ctx, ctx.node.params.message),
    details: ctx.node.params.details === undefined ? undefined : resolvePublic(ctx, ctx.node.params.details),
    timeout_s: ctx.node.params.timeout_s === undefined ? undefined : resolvePublic(ctx, ctx.node.params.timeout_s),
  });
  const params = parseOrThrow(HumanApprovalParamsSchema, resolved, 'human_approval params');
  if (!ctx.resume) {
    return {
      kind: 'suspend_approval',
      approval: { kind: 'node_gate', reason: 'approval_gate', request: { message: params.message, details: params.details ?? null }, timeout_s: params.timeout_s },
      input,
    };
  }
  if (ctx.resume.kind !== 'approval') throw new EngineError('INTERNAL_ERROR', 'human_approval resumed with a non-approval event');
  if (ctx.resume.approved) {
    return { kind: 'ok', payload: { approved: true, comment: ctx.resume.comment, decided_by: ctx.resume.decided_by }, input, sandboxed: false };
  }
  return {
    kind: 'error',
    error: ctx.resume.expired
      ? { code: 'APPROVAL_EXPIRED', message: 'Approval request expired without a decision', retryable: false, details: {} }
      : { code: 'APPROVAL_REJECTED', message: 'Approval request was rejected', retryable: false, details: { comment: ctx.resume.comment, decided_by: ctx.resume.decided_by } },
    input,
    sandboxed: false,
  };
};

// ---- autonomous_agent: structured-output decision loop ------------------------------------------

const autonomousAgent: NodeExecutor = async (ctx) => {
  const spec = NODE_TYPE_SPECS.autonomous_agent;
  const input = persistableParams(ctx, spec.secretParamKeys, spec.rawParamKeys);
  const raw = ctx.node.params;
  const publicParams: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) if (k !== 'tool_credentials') publicParams[k] = resolvePublic(ctx, v);
  const params = parseOrThrow(AgentParamsSchema, applyOverrides(ctx, publicParams), 'autonomous_agent params');
  const { tool_credentials: _ignored, approval_timeout_s: approvalTimeout, ...defFields } = params;
  const def: AgentDefinition = defFields;

  const credentialTemplates = isPlainObject(raw.tool_credentials) ? (raw.tool_credentials as Partial<Record<string, { headers: Record<string, string> }>>) : {};
  const subworkflows = await ctx.services.describeSubworkflows(def.allowed_subworkflows);
  const deps = {
    llm: ctx.services.llm,
    tools: createToolPort(ctx, credentialTemplates),
    subworkflows,
    redactor: ctx.redactor,
    logger: ctx.services.logger,
  };

  const prior = ctx.nodeRun.agent_state ? assertAgentStateShape(ctx.nodeRun.agent_state) : null;
  let resume: ResumeInput | undefined;
  if (ctx.resume?.kind === 'approval') {
    resume = {
      kind: 'approval',
      approved: ctx.resume.approved,
      comment: ctx.resume.expired ? 'approval expired without a decision' : ctx.resume.comment,
      decided_by: ctx.resume.decided_by,
    };
  } else if (ctx.resume?.kind === 'subworkflow') {
    resume = { kind: 'subworkflow', status: ctx.resume.status, output: ctx.resume.output, error: ctx.resume.error };
  }
  // A retried attempt continues from the last checkpoint; a stale pending marker is discarded.
  const startState = prior && !resume && prior.pending ? { ...prior, pending: null } : prior;

  const outcome = await runAgent(def, startState, deps, resume);
  switch (outcome.type) {
    case 'finished':
      return { kind: 'ok', payload: ctx.redactor.redact(outcome.output), input, sandboxed: false, agent_state: outcome.state };
    case 'failed':
      return { kind: 'error', error: outcome.error, input, sandboxed: false, agent_state: outcome.state };
    case 'suspend_approval':
      return {
        kind: 'suspend_approval',
        approval: {
          kind: 'agent_action',
          reason: outcome.reason,
          request: ctx.redactor.redact({
            action: outcome.decision.action,
            target: outcome.decision.target,
            arguments: outcome.decision.arguments,
            confidence: outcome.decision.confidence,
            thought_summary: outcome.decision.thought_summary,
            min_confidence_threshold: def.min_confidence_threshold,
          }),
          timeout_s: approvalTimeout,
        },
        input,
        agent_state: outcome.state,
      };
    case 'suspend_subworkflow':
      return { kind: 'suspend_subworkflow', workflow_id: outcome.workflow_id, payload: outcome.input, input, agent_state: outcome.state };
  }
};

export const EXECUTORS: Readonly<Record<NodeType, NodeExecutor>> = {
  transform,
  code,
  http_request: httpRequest,
  human_approval: humanApproval,
  autonomous_agent: autonomousAgent,
  llm_chat: llmChat,
  email_send: emailSend,
  whatsapp_send: whatsappSend,
  condition,
  web_page: webPage,
  rss_read: rssRead,
  datetime: dateTime,
  pdf_text: pdfText,
  image_analyze: imageAnalyze,
};

export const DEFAULT_TIMEOUTS_MS: Readonly<Record<NodeType, number>> = {
  transform: 5_000,
  code: 30_000,
  http_request: 30_000,
  human_approval: 10_000,
  autonomous_agent: 300_000,
  // Local models can take a minute just to load; hosted APIs answer well within this.
  llm_chat: 180_000,
  email_send: 120_000,
  whatsapp_send: 30_000,
  condition: 5_000,
  web_page: 30_000,
  rss_read: 30_000,
  datetime: 5_000,
  // Download (up to 25 MB) + parsing of up to 500 pages.
  pdf_text: 90_000,
  // Vision models are slower than text, and a local one may need to load first.
  image_analyze: 240_000,
};

/** Runs an executor, converting any thrown error into an error result with a best-effort input. */
export async function runExecutor(type: NodeType, ctx: NodeExecutionContext): Promise<ExecutorResult> {
  try {
    return await EXECUTORS[type](ctx);
  } catch (err) {
    let input: unknown = null;
    try {
      input = persistableParams(ctx, NODE_TYPE_SPECS[type].secretParamKeys, NODE_TYPE_SPECS[type].rawParamKeys);
    } catch {
      input = { unresolvable: true };
    }
    return { kind: 'error', error: ctx.redactor.redact(toErrorInfo(err)), input, sandboxed: NODE_TYPE_SPECS[type].sandboxed };
  }
}
