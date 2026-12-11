import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  apiTokens,
  approvals,
  assertValidWorkflow,
  Engine,
  executions,
  FILE_MAX_BYTES,
  fileRef,
  jobIdFor,
  nodeRuns,
  PgFileStore,
  TERMINAL_EXECUTION,
  validateWorkflow,
  withTransaction,
  workflows,
  type ApprovalRow,
  type ExecutionRow,
  type NodeRunRow,
  type Role,
  type WorkflowRow,
} from '@otonom/orchestrator';
import { EngineError, newId, newOpaqueToken, sha256 } from '@otonom/shared';
import { CredentialVault } from '@otonom/vault';
import { z } from 'zod';
import type { RouteHelpers } from './server.js';
import { readIdempotencyKey, SIGNATURE_HEADER, TIMESTAMP_HEADER, verifySignature } from './security.js';

const Uuid = z.uuid();
const IdParams = z.object({ id: Uuid }).strict();
const Paging = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).max(100_000).default(0) });

const webhookSecretName = (workflowId: string): string => `webhook:${workflowId}`;

function workflowView(row: WorkflowRow) {
  return { id: row.id, version: row.version, name: row.name, description: row.description, enabled: row.enabled, created_by: row.created_by, created_at: row.created_at, definition: row.definition };
}

function executionView(e: ExecutionRow) {
  return {
    id: e.id,
    workflow_id: e.workflow_id,
    workflow_version: e.workflow_version,
    trace_id: e.trace_id,
    status: e.status,
    trigger_type: e.trigger_type,
    idempotency_key: e.idempotency_key,
    result: e.result,
    error: e.error,
    parent_execution_id: e.parent_execution_id,
    started_by: e.started_by,
    created_at: e.created_at,
    started_at: e.started_at,
    finished_at: e.finished_at,
  };
}

function nodeRunView(r: NodeRunRow) {
  const state = r.agent_state as { step?: number; history?: unknown[] } | null;
  return {
    id: r.id,
    node_id: r.node_id,
    phase: r.phase,
    for_node_id: r.for_node_id,
    node_type: r.node_type,
    status: r.status,
    attempt: r.attempt,
    continued_on_error: r.continued_on_error,
    recovered_by_fallback: r.recovered_by_fallback,
    input: r.input,
    output: r.output,
    error: r.error,
    agent: state ? { steps: state.step ?? 0, history: state.history ?? [] } : null,
    child_execution_id: r.child_execution_id,
    queued_at: r.queued_at,
    started_at: r.started_at,
    finished_at: r.finished_at,
  };
}

function approvalView(a: ApprovalRow) {
  return { ...a };
}

export function registerRoutes(app: FastifyInstance, h: RouteHelpers): void {
  const { deps } = h;

  // ===== Health ===============================================================================
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_req, reply) => {
    try {
      await deps.pool.query('SELECT 1');
      await deps.redis.ping();
      return { status: 'ready' };
    } catch {
      return reply.status(503).send({ status: 'unavailable' });
    }
  });

  // ===== Webhook trigger ======================================================================
  app.post('/v1/webhooks/:id', async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = h.parse(IdParams, req.params);
    const rl = await h.limiter.hit(`webhook:${id}:${req.ip}`, deps.config.rateLimit.perWebhook, deps.config.rateLimit.windowMs);
    if (!rl.allowed) {
      reply.header('retry-after', Math.ceil(rl.resetMs / 1000));
      throw new EngineError('VALIDATION_FAILED', 'Rate limit exceeded', { details: { status: 429 } });
    }
    let secret: string;
    try {
      const value = await deps.vault.resolve(webhookSecretName(id));
      if (typeof value !== 'string') throw new Error('bad secret type');
      secret = value;
    } catch {
      // Do not reveal whether the workflow exists.
      await h.audit(req, 'webhook.receive', 'workflow', id, 'denied', { reason: 'no_webhook_secret' });
      throw new EngineError('VALIDATION_FAILED', 'Invalid signature', { details: { status: 401 } });
    }
    const signatureHeader = req.headers[SIGNATURE_HEADER];
    const timestampHeader = req.headers[TIMESTAMP_HEADER];
    try {
      verifySignature({
        secret,
        signatureHeader: typeof signatureHeader === 'string' ? signatureHeader : undefined,
        timestampHeader: typeof timestampHeader === 'string' ? timestampHeader : undefined,
        rawBody: req.rawBody ?? Buffer.alloc(0),
        toleranceSeconds: deps.config.signatureToleranceSeconds,
      });
    } catch (err) {
      await h.audit(req, 'webhook.receive', 'workflow', id, 'denied', { reason: err instanceof Error ? err.message : 'invalid' });
      throw err;
    }

    const payload: unknown = req.body ?? {};
    const explicitKey = readIdempotencyKey(req.headers);
    const latest = await workflows.latest(deps.pool, id);
    if (!latest) throw new EngineError('VALIDATION_FAILED', 'Workflow not found', { details: { status: 404 } });
    const key = explicitKey ?? Engine.computeIdempotencyKey(id, latest.definition.trigger.id ?? latest.definition.trigger.type, payload);

    // A captured signed request may only be replayed with its original idempotency key.
    const firstKey = await h.limiter.rememberSignature(String(signatureHeader), key, deps.config.signatureToleranceSeconds * 2);
    if (firstKey !== null && firstKey !== key) {
      await h.audit(req, 'webhook.receive', 'workflow', id, 'denied', { reason: 'signature_replay' });
      throw new EngineError('VALIDATION_FAILED', 'Signature replay with a different idempotency key', { details: { status: 409 } });
    }

    const { created, execution } = await deps.engine.createExecution({ workflowId: id, triggerType: 'webhook', payload, idempotencyKey: key, actor: `webhook:${req.ip}`, traceId: req.traceId });
    return sendExecutionAck(reply, created, execution);
  });

  // ===== Workflows ============================================================================
  app.post('/v1/workflows/validate', { preHandler: h.require('workflows:write') }, async (req) => {
    const result = validateWorkflow(req.body);
    return result.ok ? { ok: true, order: result.graph.order, sinks: result.graph.sinks } : { ok: false, issues: result.issues };
  });

  app.post('/v1/workflows', { preHandler: h.require('workflows:write') }, async (req, reply) => {
    const { definition } = assertValidWorkflow(req.body);
    const id = newId();
    const actor = `token:${req.principal?.name}`;
    const row = await workflows.insert(deps.pool, { id, version: 1, name: definition.name, description: definition.description ?? null, definition, created_by: actor });
    let webhook: { url: string; secret: string; signature: string } | null = null;
    if (definition.trigger.type === 'webhook') webhook = await issueWebhookSecret(h, id, actor);
    await h.audit(req, 'workflow.create', 'workflow', id, 'success', { version: 1, name: definition.name });
    return reply.status(201).send({ workflow: workflowView(row), webhook });
  });

  app.put('/v1/workflows/:id', { preHandler: h.require('workflows:write') }, async (req) => {
    const { id } = h.parse(IdParams, req.params);
    const { definition } = assertValidWorkflow(req.body);
    const actor = `token:${req.principal?.name}`;
    const row = await withTransaction(deps.pool, async (client) => {
      const version = await workflows.nextVersion(client, id);
      if (version === 1) throw new EngineError('VALIDATION_FAILED', 'Workflow not found', { details: { status: 404 } });
      const previous = await workflows.latest(client, id);
      const inserted = await workflows.insert(client, { id, version, name: definition.name, description: definition.description ?? null, definition, created_by: actor });
      // A paused workflow stays paused when edited (otherwise saving would silently restart its schedule).
      if (previous && !previous.enabled) {
        await workflows.setEnabled(client, id, false);
        return { ...inserted, enabled: false };
      }
      return inserted;
    });
    let webhook = null;
    if (definition.trigger.type === 'webhook' && !(await deps.credentialStore.findByName(webhookSecretName(id)))) webhook = await issueWebhookSecret(h, id, actor);
    await h.audit(req, 'workflow.update', 'workflow', id, 'success', { version: row.version });
    return { workflow: workflowView(row), webhook };
  });

  app.get('/v1/workflows', { preHandler: h.require('workflows:read') }, async (req) => {
    const q = h.parse(Paging, req.query);
    const rows = await workflows.list(deps.pool, q.limit, q.offset);
    return { items: rows.map((r) => ({ ...workflowView(r), definition: undefined, node_count: r.definition.nodes.length, trigger: r.definition.trigger.type })) };
  });

  app.get('/v1/workflows/:id', { preHandler: h.require('workflows:read') }, async (req) => {
    const { id } = h.parse(IdParams, req.params);
    const { version } = h.parse(z.object({ version: z.coerce.number().int().positive().optional() }), req.query);
    const row = version ? await workflows.version(deps.pool, id, version) : await workflows.latest(deps.pool, id);
    if (!row) throw new EngineError('VALIDATION_FAILED', 'Workflow not found', { details: { status: 404 } });
    return { workflow: workflowView(row) };
  });

  for (const [action, enabled] of [
    ['enable', true],
    ['disable', false],
  ] as const) {
    app.post(`/v1/workflows/:id/${action}`, { preHandler: h.require('workflows:write') }, async (req) => {
      const { id } = h.parse(IdParams, req.params);
      if (!(await workflows.setEnabled(deps.pool, id, enabled))) throw new EngineError('VALIDATION_FAILED', 'Workflow not found', { details: { status: 404 } });
      await h.audit(req, `workflow.${action}`, 'workflow', id, 'success');
      return { id, enabled };
    });
  }

  app.post('/v1/workflows/:id/webhook-secret', { preHandler: h.require('credentials:manage') }, async (req) => {
    const { id } = h.parse(IdParams, req.params);
    const wf = await workflows.latest(deps.pool, id);
    if (!wf) throw new EngineError('VALIDATION_FAILED', 'Workflow not found', { details: { status: 404 } });
    if (wf.definition.trigger.type !== 'webhook') throw new EngineError('VALIDATION_FAILED', 'Workflow does not use a webhook trigger', { details: { status: 409 } });
    const webhook = await issueWebhookSecret(h, id, `token:${req.principal?.name}`);
    await h.audit(req, 'workflow.webhook_secret_rotate', 'workflow', id, 'success');
    return { webhook };
  });

  app.post('/v1/workflows/:id/executions', { preHandler: h.require('executions:write') }, async (req, reply) => {
    const { id } = h.parse(IdParams, req.params);
    const body = h.parse(z.object({ payload: z.unknown().default({}) }).strict(), req.body ?? {});
    const key = readIdempotencyKey(req.headers);
    const { created, execution } = await deps.engine.createExecution({ workflowId: id, triggerType: 'manual', payload: body.payload, idempotencyKey: key, actor: `token:${req.principal?.name}`, traceId: req.traceId });
    return sendExecutionAck(reply, created, execution);
  });

  // ===== Uploaded files ========================================================================
  // The UI's "📎 Dosya seç" sends a PDF or image here (as base64 JSON, so the usual JSON parser,
  // prototype-key guard and proxy checks apply). The answer is a dosya://<id>/<name> reference that
  // goes into the trigger payload; only the worker's pdf_text / image_analyze nodes read the bytes.
  app.post(
    '/v1/files',
    { preHandler: h.require('executions:write'), bodyLimit: Math.ceil((FILE_MAX_BYTES * 4) / 3) + 64 * 1024 },
    async (req, reply) => {
      const body = h.parse(
        z.object({ name: z.string().min(1).max(500), data_base64: z.string().min(1).max(Math.ceil((FILE_MAX_BYTES * 4) / 3) + 8) }).strict(),
        req.body ?? {},
      );
      const b64 = body.data_base64.replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new EngineError('VALIDATION_FAILED', 'data_base64 is not valid base64', { details: { status: 400 } });
      const store = new PgFileStore(deps.pool);
      await store.purgeExpired();
      const file = await store.put({ name: body.name, content: Buffer.from(b64, 'base64'), createdBy: `token:${req.principal?.name}`, retentionDays: deps.config.fileRetentionDays });
      await h.audit(req, 'file.upload', 'file', file.id, 'success');
      reply.code(201);
      return { file: { id: file.id, name: file.name, mime: file.mime, size_bytes: file.size_bytes, expires_at: file.expires_at, ref: fileRef(file.id, file.name) } };
    },
  );

  // ===== Executions ===========================================================================
  app.get('/v1/executions', { preHandler: h.require('executions:read') }, async (req) => {
    const q = h.parse(
      Paging.extend({
        workflow_id: Uuid.optional(),
        status: z.enum(['PENDING', 'RUNNING', 'WAITING_APPROVAL', 'RETRYING', 'COMPENSATING', 'COMPLETED', 'FAILED', 'CANCELLED']).optional(),
      }),
      req.query,
    );
    const rows = await executions.list(deps.pool, q);
    return { items: rows.map(executionView) };
  });

  app.get('/v1/executions/:id', { preHandler: h.require('executions:read') }, async (req) => {
    const { id } = h.parse(IdParams, req.params);
    const exec = await executions.get(deps.pool, id);
    if (!exec) throw new EngineError('VALIDATION_FAILED', 'Execution not found', { details: { status: 404 } });
    const runs = await nodeRuns.listForExecution(deps.pool, id);
    const pending = await approvals.list(deps.pool, { execution_id: id, limit: 50, offset: 0 });
    return { execution: executionView(exec), node_runs: runs.map(nodeRunView), approvals: pending.map(approvalView) };
  });

  app.post('/v1/executions/:id/cancel', { preHandler: h.require('executions:write') }, async (req) => {
    const { id } = h.parse(IdParams, req.params);
    const body = h.parse(z.object({ compensate: z.boolean().default(false) }).strict(), req.body ?? {});
    const exec = await deps.engine.cancelExecution(id, body.compensate, `token:${req.principal?.name}`);
    return { execution: executionView(exec) };
  });

  // ===== Approvals (Human-in-the-Loop) ========================================================
  app.get('/v1/approvals', { preHandler: h.require('approvals:read') }, async (req) => {
    const q = h.parse(Paging.extend({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED']).optional(), execution_id: Uuid.optional() }), req.query);
    const rows = await approvals.list(deps.pool, q);
    return { items: rows.map(approvalView) };
  });

  app.get('/v1/approvals/:id', { preHandler: h.require('approvals:read') }, async (req) => {
    const { id } = h.parse(IdParams, req.params);
    const row = await approvals.get(deps.pool, id);
    if (!row) throw new EngineError('VALIDATION_FAILED', 'Approval not found', { details: { status: 404 } });
    return { approval: approvalView(row) };
  });

  app.post('/v1/approvals/:id/token', { preHandler: h.require('approvals:decide') }, async (req) => {
    const { id } = h.parse(IdParams, req.params);
    const { token, approval } = await deps.engine.reissueApprovalToken(id, `token:${req.principal?.name}`);
    return { approval_id: approval.id, token, expires_at: approval.expires_at, note: 'Single-use token. Any previously issued token for this approval is now invalid.' };
  });

  app.post('/v1/approvals/:id/decision', { preHandler: h.require('approvals:decide') }, async (req) => {
    const { id } = h.parse(IdParams, req.params);
    const body = h.parse(
      z.object({ token: z.string().min(20).max(200), decision: z.enum(['approve', 'reject']), comment: z.string().max(2_000).nullable().default(null) }).strict(),
      req.body,
    );
    const decided = await deps.engine.decideApproval(id, body.token, body.decision, body.comment, `token:${req.principal?.name}`);
    return { approval: approvalView(decided) };
  });

  // ===== Credentials (vault) ==================================================================
  app.get('/v1/credentials', { preHandler: h.require('credentials:manage') }, async () => ({ items: await deps.credentialStore.listMetadata() }));

  app.put('/v1/credentials/:name', { preHandler: h.require('credentials:manage') }, async (req) => {
    const { name } = h.parse(z.object({ name: z.string() }).strict(), req.params);
    CredentialVault.assertName(name);
    if (/^(webhook|system):/.test(name)) throw new EngineError('VALIDATION_FAILED', 'Reserved credential namespace', { details: { status: 403 } });
    const body = h.parse(z.object({ type: z.string().min(1).max(64).default('generic'), value: z.json() }).strict(), req.body);
    await deps.vault.put({ id: newId(), name, type: body.type, value: body.value as never, actor: `token:${req.principal?.name}` });
    await h.audit(req, 'credential.put', 'credential', name, 'success', { type: body.type });
    return { name, type: body.type };
  });

  app.delete('/v1/credentials/:name', { preHandler: h.require('credentials:manage') }, async (req) => {
    const { name } = h.parse(z.object({ name: z.string() }).strict(), req.params);
    CredentialVault.assertName(name);
    if (/^(webhook|system):/.test(name)) throw new EngineError('VALIDATION_FAILED', 'Reserved credential namespace', { details: { status: 403 } });
    if (!(await deps.credentialStore.delete(name))) throw new EngineError('VALIDATION_FAILED', 'Credential not found', { details: { status: 404 } });
    await h.audit(req, 'credential.delete', 'credential', name, 'success');
    return { deleted: name };
  });

  app.post('/v1/credentials/rotate', { preHandler: h.require('credentials:manage') }, async (req) => {
    const rewrapped = await deps.vault.rotate();
    await h.audit(req, 'credential.rotate_master_key', 'vault', null, 'success', { rewrapped });
    return { rewrapped };
  });

  // ===== API tokens ===========================================================================
  app.get('/v1/tokens', { preHandler: h.require('tokens:manage') }, async () => ({ items: await apiTokens.list(deps.pool) }));

  app.post('/v1/tokens', { preHandler: h.require('tokens:manage') }, async (req, reply) => {
    const body = h.parse(
      z
        .object({
          name: z.string().min(1).max(100),
          role: z.enum(['admin', 'editor', 'operator', 'approver', 'viewer']),
          expires_in_days: z.number().int().min(1).max(3_650).optional(),
        })
        .strict(),
      req.body,
    );
    const token = `otk_${newOpaqueToken(32)}`;
    const id = newId();
    await apiTokens.insert(deps.pool, {
      id,
      name: body.name,
      token_hash: sha256(token),
      role: body.role as Role,
      created_by: `token:${req.principal?.name}`,
      expires_at: body.expires_in_days ? new Date(Date.now() + body.expires_in_days * 86_400_000) : null,
    });
    await h.audit(req, 'token.create', 'api_token', id, 'success', { role: body.role, name: body.name });
    return reply.status(201).send({ id, name: body.name, role: body.role, token, note: 'Store this token now; it cannot be retrieved again.' });
  });

  app.delete('/v1/tokens/:id', { preHandler: h.require('tokens:manage') }, async (req) => {
    const { id } = h.parse(IdParams, req.params);
    if (!(await apiTokens.revoke(deps.pool, id))) throw new EngineError('VALIDATION_FAILED', 'Token not found or already revoked', { details: { status: 404 } });
    await h.audit(req, 'token.revoke', 'api_token', id, 'success');
    return { revoked: id };
  });

  // ===== Dead-letter queue ====================================================================
  app.get('/v1/dlq', { preHandler: h.require('dlq:manage') }, async (req) => {
    const q = h.parse(Paging, req.query);
    const jobs = await deps.queue.dlq.getJobs(['waiting', 'delayed', 'prioritized'], q.offset, q.offset + q.limit - 1);
    return { items: jobs.map((j) => ({ id: j.id, ...j.data })) };
  });

  app.post('/v1/dlq/:jobId/retry', { preHandler: h.require('dlq:manage') }, async (req) => {
    const { jobId } = h.parse(z.object({ jobId: z.string().min(1).max(300) }).strict(), req.params);
    const job = await deps.queue.dlq.getJob(jobId);
    if (!job) throw new EngineError('VALIDATION_FAILED', 'Dead-letter entry not found', { details: { status: 404 } });
    const original = job.data.job;
    if ('execution_id' in original) {
      const exec = await executions.get(deps.pool, original.execution_id);
      if (exec && TERMINAL_EXECUTION.has(exec.status)) throw new EngineError('VALIDATION_FAILED', `Execution is already ${exec.status}; replay would have no effect`, { details: { status: 409 } });
    }
    await deps.queue.queue.add(original.kind, original, { jobId: `${jobIdFor(original)}.replay${Date.now()}` });
    await job.remove();
    await h.audit(req, 'dlq.retry', 'job', jobId, 'success', { kind: original.kind });
    return { requeued: jobId };
  });

  // ===== Audit ================================================================================
  app.get('/v1/audit', { preHandler: h.require('audit:read') }, async (req) => {
    const q = h.parse(
      z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), execution_id: Uuid.optional(), actor: z.string().max(200).optional(), before_id: z.coerce.number().int().positive().optional() }),
      req.query,
    );
    return { items: await deps.audit.list(q) };
  });

  app.get('/v1/audit/verify', { preHandler: h.require('audit:read') }, async () => deps.audit.verify());
}

function sendExecutionAck(reply: FastifyReply, created: boolean, execution: ExecutionRow) {
  const base = { execution_id: execution.id, status: execution.status, trace_id: execution.trace_id, duplicate: !created };
  if (created) return reply.status(202).send(base);
  if (execution.status === 'COMPLETED') return reply.status(200).send({ ...base, result: execution.result });
  if (execution.status === 'FAILED' || execution.status === 'CANCELLED') return reply.status(409).send({ ...base, error: execution.error });
  return reply.status(202).send(base);
}

async function issueWebhookSecret(h: RouteHelpers, workflowId: string, actor: string): Promise<{ url: string; secret: string; signature: string }> {
  const secret = newOpaqueToken(32);
  await h.deps.vault.put({ id: newId(), name: webhookSecretName(workflowId), type: 'webhook_hmac', value: secret, actor });
  return {
    url: `${h.deps.config.publicBaseUrl.replace(/\/$/, '')}/v1/webhooks/${workflowId}`,
    secret,
    signature: 'X-Signature: sha256=hex(HMAC_SHA256(secret, X-Timestamp + "." + raw_body)), X-Timestamp: unix seconds',
  };
}
