/**
 * End-to-end orchestration tests against a REAL PostgreSQL database (set E2E_DATABASE_URL).
 * The BullMQ transport is replaced by an in-process JobQueue implementing the same contract
 * (delays, deterministic job-id dedup), so the full engine — scheduling, locking, retries,
 * fallback, Saga compensation, approvals, agents, sub-workflows, sandbox — runs for real.
 */
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CompletionRequest, LlmClient } from '@otonom/agent-runtime';
import {
  approvals,
  createPool,
  Engine,
  executions,
  jobIdFor,
  nodeRuns,
  PgAuditSink,
  PgFileStore,
  PgCredentialStore,
  runMigrations,
  validateWorkflow,
  workflows,
  type ExecutionRow,
  type JobPayload,
  type JobQueue,
  type WorkflowDefinitionInput,
} from '@otonom/orchestrator';
import { SandboxClient } from '@otonom/sandbox-protocol';
import { createLogger, newId } from '@otonom/shared';
import { CredentialVault, Keyring } from '@otonom/vault';
import { startSandboxServer } from '../apps/sandbox-runner/src/server.js';

const DB = process.env.E2E_DATABASE_URL;
const logger = createLogger({ service: 'e2e', level: 'warn' });

class InMemoryQueue implements JobQueue {
  private readonly seen = new Set<string>();
  private pending = 0;
  private idleWaiters: (() => void)[] = [];
  engine: Engine | null = null;
  readonly errors: unknown[] = [];

  async enqueue(job: JobPayload, delayMs = 0): Promise<void> {
    const id = jobIdFor(job);
    if (this.seen.has(id)) return;
    this.seen.add(id);
    this.pending += 1;
    const timer = setTimeout(() => {
      if (job.kind === 'approval_timeout') this.pending += 1;
      void (this.engine as Engine)
        .handleJob(job)
        .catch((err: unknown) => this.errors.push(err))
        .finally(() => {
          this.pending -= 1;
          if (this.pending === 0) this.idleWaiters.splice(0).forEach((w) => w());
        });
    }, job.kind === 'approval_timeout' ? delayMs : Math.min(delayMs, 50)); // compress retry backoff only
    if (job.kind === 'approval_timeout') {
      this.pending -= 1; // long timers must not block idle()
      timer.unref();
    }
  }

  idle(): Promise<void> {
    return this.pending === 0 ? Promise.resolve() : new Promise((r) => this.idleWaiters.push(r));
  }

  async close(): Promise<void> {}
}

class ScriptedLlm implements LlmClient {
  replies: string[] = [];
  async complete(_req: CompletionRequest) {
    const content = this.replies.shift();
    if (!content) throw new Error('LLM script exhausted');
    return { content, model: 'scripted' };
  }
}

const say = (d: Record<string, unknown>): string => JSON.stringify({ thought_summary: 't', target: null, arguments: {}, confidence: 0.95, ...d });

describe.skipIf(!DB)('engine end-to-end (real PostgreSQL)', () => {
  let pool: pg.Pool;
  let engine: Engine;
  let queue: InMemoryQueue;
  let llm: ScriptedLlm;
  let http: Server;
  let baseUrl: string;
  let sandboxClose: () => Promise<void>;
  const calls: { method: string; url: string; headers: Record<string, unknown>; body: string }[] = [];
  let flaky = 0;

  async function createWorkflow(def: WorkflowDefinitionInput): Promise<string> {
    const v = validateWorkflow(def);
    if (!v.ok) throw new Error(JSON.stringify(v.issues));
    const id = newId();
    await workflows.insert(pool, { id, version: 1, name: v.definition.name, description: null, definition: v.definition, created_by: 'test' });
    return id;
  }

  async function run(workflowId: string, payload: unknown, key?: string): Promise<ExecutionRow> {
    const { execution } = await engine.createExecution({ workflowId, triggerType: 'manual', payload, idempotencyKey: key, actor: 'test' });
    await queue.idle();
    return (await executions.get(pool, execution.id)) as ExecutionRow;
  }

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: DB });
    await admin.connect();
    await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await admin.end();
    pool = createPool({ connectionString: DB as string, applicationName: 'e2e', max: 10 });
    await runMigrations(pool, fileURLToPath(new URL('../migrations', import.meta.url)), logger);

    http = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        calls.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
        if (req.url?.startsWith('/flaky')) {
          flaky += 1;
          res.writeHead(flaky < 3 ? 503 : 200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ attempt: flaky }));
        } else if (req.url?.startsWith('/fail')) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end('{"error":"boom"}');
        } else {
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, reservation_id: 'R-77', echo: body ? JSON.parse(body) : null }));
        }
      });
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

    const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\otonom-e2e-${process.pid}` : `/tmp/otonom-e2e-${process.pid}.sock`;
    const executorPath = fileURLToPath(new URL('../apps/sandbox-runner/dist/executor.cjs', import.meta.url));
    const sbx = await startSandboxServer({ socketPath, maxConcurrency: 4, defaultMemoryMb: 64, egressAllowlist: [], executorPath }, logger);
    sandboxClose = () => new Promise((r) => sbx.close(() => r()));

    const vault = new CredentialVault(new Keyring([{ version: 1, key: randomBytes(32) }], 1), new PgCredentialStore(pool));
    await vault.put({ id: newId(), name: 'api_token', type: 'token', value: 'tok-SECRET-VALUE-123', actor: 'test' });

    queue = new InMemoryQueue();
    llm = new ScriptedLlm();
    const ref: { e: Engine | null } = { e: null };
    engine = new Engine({
      pool,
      queue,
      audit: new PgAuditSink(pool),
      logger,
      services: {
        sandbox: new SandboxClient({ socketPath }),
        llm,
        vault,
        egress: { allowlist: ['127.0.0.1'], allowPrivateNetworks: true, maxResponseBytes: 1_000_000 },
        files: new PgFileStore(pool),
        describeSubworkflows: (ids) => (ref.e as Engine).describeSubworkflows(ids),
        logger,
      },
    });
    ref.e = engine;
    queue.engine = engine;
  }, 60_000);

  afterAll(async () => {
    await sandboxClose?.();
    http?.close();
    await pool?.end();
  });

  it('runs a DAG with sandboxed code, secret injection, branching and skip propagation', async () => {
    const wf = await createWorkflow({
      name: 'dag',
      trigger: { type: 'manual' },
      vars: { factor: 3 },
      nodes: [
        { id: 'calc', type: 'code', depends_on: ['$trigger'], params: { code: 'return { v: input.n * 2, len: secrets.T.length };', input: '{{ $trigger }}', secrets: { T: '{{ $secrets.api_token }}' } } },
        { id: 'big', type: 'transform', depends_on: ['calc'], run_if: '{{ $nodes.calc.data.payload.v > 100 }}', params: { output: 'big' } },
        { id: 'after_big', type: 'transform', depends_on: ['big'], params: { output: 'never' } },
        { id: 'post', type: 'http_request', depends_on: ['calc'], params: { method: 'POST', url: `${baseUrl}/reserve`, headers: { authorization: 'Bearer {{ $secrets.api_token }}' }, body: { v: '{{ $nodes.calc.data.payload.v }}' } } },
        { id: 'join', type: 'transform', depends_on: ['post', 'big'], params: { output: { v: '{{ math.mul($nodes.calc.data.payload.v, $vars.factor) }}', status: '{{ $nodes.post.data.payload.status }}' } } },
      ],
    });
    const exec = await run(wf, { n: 21 });
    expect(queue.errors).toEqual([]);
    expect(exec.status).toBe('COMPLETED');
    // Sinks: after_big (SKIPPED, contributes nothing) and join.
    expect(exec.result).toEqual({ outputs: { join: { v: 126, status: 201 } } });

    const runs = await nodeRuns.listForExecution(pool, exec.id);
    const byNode = Object.fromEntries(runs.map((r) => [r.node_id, r]));
    expect(byNode.big?.status).toBe('SKIPPED');
    expect(byNode.after_big?.status).toBe('SKIPPED');
    expect(byNode.calc?.output).toMatchObject({ contract_version: '1.0', status: 'ok', data: { payload: { v: 42, len: 20 } }, meta: { sandboxed: true, attempt: 1 }, error: null });
    // Secret reached the upstream header but was never persisted anywhere.
    expect(calls.at(-1)?.headers.authorization).toBe('Bearer tok-SECRET-VALUE-123');
    expect(calls.at(-1)?.headers['idempotency-key']).toMatch(/^[0-9a-f]{64}$/);
    const dump = JSON.stringify(runs);
    expect(dump).not.toContain('tok-SECRET-VALUE-123');
    const audit = await pool.query('SELECT details FROM audit_logs');
    expect(JSON.stringify(audit.rows)).not.toContain('tok-SECRET-VALUE-123');
  });

  it('is idempotent: duplicate requests return the existing execution', async () => {
    const wf = await createWorkflow({ name: 'idem', trigger: { type: 'manual' }, nodes: [{ id: 'a', type: 'transform', depends_on: ['$trigger'], params: { output: 1 } }] });
    const first = await engine.createExecution({ workflowId: wf, triggerType: 'manual', payload: { x: 1 }, actor: 'test' });
    const second = await engine.createExecution({ workflowId: wf, triggerType: 'manual', payload: { x: 1 }, actor: 'test' });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.execution.id).toBe(first.execution.id);
    await queue.idle();
    const third = await engine.createExecution({ workflowId: wf, triggerType: 'manual', payload: { x: 1 }, actor: 'test' });
    expect(third.execution.status).toBe('COMPLETED');
    const count = await pool.query('SELECT count(*)::int AS n FROM workflow_executions WHERE workflow_id = $1', [wf]);
    expect(count.rows[0].n).toBe(1);
  });

  it('retries transient upstream failures with backoff, then succeeds', async () => {
    flaky = 0;
    const wf = await createWorkflow({
      name: 'retry',
      trigger: { type: 'manual' },
      nodes: [{ id: 'call', type: 'http_request', depends_on: ['$trigger'], params: { url: `${baseUrl}/flaky` }, retry: { max_attempts: 5, base_delay_ms: 10, max_delay_ms: 20, jitter_ms: 0 } }],
    });
    const exec = await run(wf, {});
    expect(exec.status).toBe('COMPLETED');
    const [r] = await nodeRuns.listForExecution(pool, exec.id);
    expect(r?.attempt).toBe(3);
    expect(r?.output).toMatchObject({ meta: { attempt: 3 } });
  });

  it('continue / fallback_node error policies', async () => {
    const wf = await createWorkflow({
      name: 'policies',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'soft', type: 'http_request', depends_on: ['$trigger'], params: { url: `${baseUrl}/fail` }, retry: { max_attempts: 1, base_delay_ms: 10, max_delay_ms: 10, jitter_ms: 0 }, on_error: 'continue' },
        { id: 'hard', type: 'http_request', depends_on: ['$trigger'], params: { url: `${baseUrl}/fail` }, retry: { max_attempts: 1, base_delay_ms: 10, max_delay_ms: 10, jitter_ms: 0 }, on_error: 'fallback_node', fallback_node_id: 'fb' },
        { id: 'fb', type: 'transform', params: { output: { degraded: true, cause: '{{ $nodes.hard.error.code }}' } } },
        { id: 'end', type: 'transform', depends_on: ['soft', 'hard'], params: { output: { soft: '{{ $nodes.soft.status }}', hard: '{{ $nodes.hard.data.payload }}' } } },
      ],
    });
    const exec = await run(wf, {});
    expect(exec.status).toBe('COMPLETED');
    expect(exec.result).toEqual({ outputs: { end: { soft: 'error', hard: { degraded: true, cause: 'UPSTREAM_HTTP_ERROR' } } } });
    const runs = await nodeRuns.listForExecution(pool, exec.id);
    expect(runs.find((r) => r.node_id === 'hard')).toMatchObject({ status: 'COMPLETED', recovered_by_fallback: true });
    expect(runs.find((r) => r.node_id === 'soft')).toMatchObject({ status: 'FAILED', continued_on_error: true });
  });

  it('runs Saga compensation in reverse chronological order on permanent failure', async () => {
    const before = calls.length;
    const wf = await createWorkflow({
      name: 'saga',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'step1', type: 'http_request', depends_on: ['$trigger'], params: { method: 'POST', url: `${baseUrl}/step1` }, compensation_node_id: 'undo', compensation_input_map: { url: `${baseUrl}/undo/step1` } },
        { id: 'step2', type: 'http_request', depends_on: ['step1'], params: { method: 'POST', url: `${baseUrl}/step2` }, compensation_node_id: 'undo', compensation_input_map: { url: `${baseUrl}/undo/step2?r={{ $nodes.step2.data.payload.body.reservation_id }}` } },
        { id: 'step3', type: 'http_request', depends_on: ['step2'], params: { url: `${baseUrl}/fail` }, retry: { max_attempts: 2, base_delay_ms: 10, max_delay_ms: 10, jitter_ms: 0 } },
        { id: 'undo', type: 'http_request', params: { method: 'DELETE', url: `${baseUrl}/placeholder` } },
      ],
    });
    const exec = await run(wf, {});
    expect(exec.status).toBe('FAILED');
    expect(exec.error).toMatchObject({ code: 'UPSTREAM_HTTP_ERROR', details: { failed_node: 'step3' } });
    const undoCalls = calls.slice(before).filter((c) => c.method === 'DELETE').map((c) => c.url);
    expect(undoCalls).toEqual(['/undo/step2?r=R-77', '/undo/step1']);
    const comp = (await nodeRuns.listForExecution(pool, exec.id)).filter((r) => r.phase === 'compensation');
    expect(comp.map((r) => [r.for_node_id, r.status])).toEqual(expect.arrayContaining([['step2', 'COMPLETED'], ['step1', 'COMPLETED']]));
    const audit = await pool.query("SELECT action FROM audit_logs WHERE execution_id = $1 ORDER BY id", [exec.id]);
    expect(audit.rows.map((r: { action: string }) => r.action)).toEqual(expect.arrayContaining(['execution.compensating', 'compensation.completed', 'execution.finished']));
  });

  it('pauses on human approval, releases the worker, and resumes on a single-use token', async () => {
    const wf = await createWorkflow({
      name: 'approval',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'gate', type: 'human_approval', depends_on: ['$trigger'], params: { message: 'Ship {{ $trigger.release }}?' } },
        { id: 'done', type: 'transform', depends_on: ['gate'], params: { output: '{{ $nodes.gate.data.payload }}' } },
      ],
    });
    const exec = await run(wf, { release: 'v2' });
    expect(exec.status).toBe('WAITING_APPROVAL');
    const [pending] = await approvals.list(pool, { execution_id: exec.id, status: 'PENDING', limit: 10, offset: 0 });
    expect(pending?.request).toMatchObject({ message: 'Ship v2?' });

    const { token } = await engine.reissueApprovalToken(pending!.id, 'alice');
    await expect(engine.decideApproval(pending!.id, 'wrong-token-wrong-token-wrong', 'approve', null, 'mallory')).rejects.toThrow(/Invalid or expired/);
    await engine.decideApproval(pending!.id, token, 'approve', 'lgtm', 'alice');
    await expect(engine.decideApproval(pending!.id, token, 'approve', null, 'alice')).rejects.toThrow(/already APPROVED/);
    await queue.idle();
    const after = (await executions.get(pool, exec.id)) as ExecutionRow;
    expect(after.status).toBe('COMPLETED');
    expect(after.result).toEqual({ outputs: { done: { approved: true, comment: 'lgtm', decided_by: 'alice' } } });
  });

  it('runs an autonomous agent: tool call, low-confidence approval, sub-workflow, finish', async () => {
    const child = await createWorkflow({ name: 'child', trigger: { type: 'manual' }, agent_description: 'doubles x', nodes: [{ id: 'dbl', type: 'transform', depends_on: ['$trigger'], params: { output: { doubled: '{{ math.mul($trigger.x, 2) }}' } } }] });
    const wf = await createWorkflow({
      name: 'agent',
      trigger: { type: 'manual' },
      nodes: [
        {
          id: 'brain',
          type: 'autonomous_agent',
          depends_on: ['$trigger'],
          params: { goal: 'compute', allowed_tools: ['run_code'], allowed_subworkflows: [child], max_steps: 6, min_confidence_threshold: 0.5 },
        },
      ],
    });
    llm.replies = [
      say({ action: 'CALL_TOOL', target: 'forbidden_tool' }),
      say({ action: 'CALL_TOOL', target: 'run_code', arguments: { code: 'return input.a + 1', input: { a: 41 } } }),
      say({ action: 'TRIGGER_SUBWORKFLOW', target: child, arguments: { x: 21 }, confidence: 0.3 }),
    ];
    const exec = await run(wf, {});
    expect(queue.errors).toEqual([]);
    expect(exec.status).toBe('WAITING_APPROVAL');
    const [pending] = await approvals.list(pool, { execution_id: exec.id, status: 'PENDING', limit: 10, offset: 0 });
    expect(pending).toMatchObject({ kind: 'agent_action', reason: 'low_confidence' });

    llm.replies = [say({ action: 'FINISH', arguments: { answer: 42 } })];
    const { token } = await engine.reissueApprovalToken(pending!.id, 'alice');
    await engine.decideApproval(pending!.id, token, 'approve', null, 'alice');
    await queue.idle();

    const after = (await executions.get(pool, exec.id)) as ExecutionRow;
    expect(queue.errors).toEqual([]);
    expect(after.status).toBe('COMPLETED');
    const [brain] = await nodeRuns.listForExecution(pool, exec.id);
    const payload = (brain?.output as { data: { payload: { result: unknown; history: { outcome: string }[] } } }).data.payload;
    expect(payload.result).toEqual({ answer: 42 });
    expect(payload.history.map((h) => h.outcome)).toEqual(['target_not_allowed', 'tool_ok', 'awaiting_approval:low_confidence', 'subworkflow_started', 'finished']);
    const childExec = await pool.query('SELECT status, result, parent_execution_id FROM workflow_executions WHERE workflow_id = $1', [child]);
    expect(childExec.rows[0]).toMatchObject({ status: 'COMPLETED', parent_execution_id: exec.id, result: { outputs: { dbl: { doubled: 42 } } } });
  });

  it('cancels a waiting execution and keeps the audit chain verifiable', async () => {
    const wf = await createWorkflow({ name: 'cancel', trigger: { type: 'manual' }, nodes: [{ id: 'gate', type: 'human_approval', depends_on: ['$trigger'], params: { message: 'wait' } }] });
    const exec = await run(wf, { c: 1 });
    expect(exec.status).toBe('WAITING_APPROVAL');
    await engine.cancelExecution(exec.id, false, 'ops');
    const after = (await executions.get(pool, exec.id)) as ExecutionRow;
    expect(after.status).toBe('CANCELLED');
    const [a] = await approvals.list(pool, { execution_id: exec.id, limit: 10, offset: 0 });
    expect(a?.status).toBe('CANCELLED');

    const verify = await new PgAuditSink(pool).verify();
    expect(verify.ok).toBe(true);
    expect(verify.checked).toBeGreaterThan(10);
    await expect(pool.query('UPDATE audit_logs SET actor = $1', ['evil'])).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM audit_logs')).rejects.toThrow(/append-only/);
  });
});
