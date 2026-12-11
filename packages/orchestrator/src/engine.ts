import type pg from 'pg';
import type { SubworkflowDescriptor } from '@otonom/agent-runtime';
import { evaluateTemplate, resolveDeep, truthy, type EvaluationScope } from '@otonom/expression-engine';
import {
  canonicalJson,
  EngineError,
  engineMetrics,
  errorEnvelope,
  isPlainObject,
  newId,
  newOpaqueToken,
  newTraceId,
  okEnvelope,
  Redactor,
  runWithContext,
  sha256,
  sha256Hex,
  toErrorInfo,
  withContext,
  withSpan,
  type AuditSink,
  type EnvelopeIdentity,
  type ErrorInfo,
  type Logger,
  type NodeExecutionEnvelope,
} from '@otonom/shared';
import { withTransaction } from './db.js';
import type { ExecutorResult, ExecutorServices, NodeExecutionContext, ResumeData } from './executor-context.js';
import { DEFAULT_TIMEOUTS_MS, runExecutor } from './executors.js';
import type { JobPayload, JobQueue } from './queues.js';
import {
  approvals,
  executions,
  nodeRuns,
  workflows,
  type ApprovalRow,
  type ExecutionRow,
  type NewExecution,
  type NodeRunPhase,
  type NodeRunRow,
  type TriggerType,
  type WorkflowRow,
} from './repository.js';
import { assertTransition, computeBackoffMs, deriveActiveStatus, IN_FLIGHT_NODE_RUN, shouldRetry, TERMINAL_EXECUTION, type ExecutionStatus } from './state-machine.js';
import { assertValidWorkflow, type WorkflowGraph } from './validation.js';
import { TRIGGER_REF, triggerId, type NodeDefinition, type WorkflowDefinition } from './workflow-schema.js';

export interface ApprovalNotification {
  approval_id: string;
  token: string;
  execution_id: string;
  workflow_id: string;
  node_id: string;
  kind: ApprovalRow['kind'];
  reason: string;
  request: Record<string, unknown>;
  expires_at: string;
}

/** Delivers single-use approval tokens out-of-band (e.g. signed webhook to a chat bridge). */
export interface ApprovalNotifier {
  notify(n: ApprovalNotification): Promise<void>;
}

export interface EngineConfig {
  maxSubworkflowDepth: number;
  staleQueuedMs: number;
  stalePendingMs: number;
}

export interface EngineDeps {
  pool: pg.Pool;
  queue: JobQueue;
  audit: AuditSink;
  logger: Logger;
  /** Required only in the worker (node execution); the gateway uses creation/control APIs. */
  services?: ExecutorServices;
  notifier?: ApprovalNotifier;
  config?: Partial<EngineConfig>;
}

interface LoadedWorkflow {
  row: WorkflowRow;
  definition: WorkflowDefinition;
  graph: WorkflowGraph;
  byId: Map<string, NodeDefinition>;
}

/** Work that must happen only after the surrounding transaction committed. */
type PostCommit = () => Promise<void>;

const SETTLED_FOR_SCHEDULING = (r: NodeRunRow | undefined): boolean =>
  r !== undefined && (r.status === 'COMPLETED' || r.status === 'SKIPPED' || (r.status === 'FAILED' && r.continued_on_error));

/**
 * The orchestration engine. Every scheduling decision for an execution happens under a row lock
 * on `workflow_executions`, so concurrent workers completing parallel branches never race.
 */
export class Engine {
  private readonly definitions = new Map<string, LoadedWorkflow>();
  private readonly config: EngineConfig;

  constructor(private readonly deps: EngineDeps) {
    this.config = { maxSubworkflowDepth: 5, staleQueuedMs: 120_000, stalePendingMs: 60_000, ...(deps.config ?? {}) };
  }

  // =============================================================================================
  // Definitions
  // =============================================================================================

  async loadWorkflow(id: string, version: number): Promise<LoadedWorkflow> {
    const key = `${id}@${version}`;
    const cached = this.definitions.get(key);
    if (cached) return cached;
    const row = await workflows.version(this.deps.pool, id, version);
    if (!row) throw new EngineError('WORKFLOW_INVALID', `Workflow ${id} v${version} not found`);
    const { definition, graph } = assertValidWorkflow(row.definition);
    const loaded: LoadedWorkflow = { row, definition, graph, byId: new Map(definition.nodes.map((n) => [n.id, n])) };
    if (this.definitions.size > 1_000) this.definitions.clear();
    this.definitions.set(key, loaded);
    return loaded;
  }

  async describeSubworkflows(ids: string[]): Promise<SubworkflowDescriptor[]> {
    const rows = await workflows.describeMany(this.deps.pool, ids.filter((id) => /^[0-9a-f-]{36}$/i.test(id)));
    return rows.filter((r) => r.enabled).map((r) => ({ id: r.id, name: r.name, description: r.definition.agent_description ?? r.description ?? r.name }));
  }

  // =============================================================================================
  // Execution creation (gateway, sub-workflows)
  // =============================================================================================

  static computeIdempotencyKey(workflowId: string, trigger: string, payload: unknown): string {
    return sha256Hex(`${workflowId}${trigger}${canonicalJson(payload)}`);
  }

  /**
   * Creates an execution or returns the existing one for the same (workflow, idempotency key).
   * `created === false` signals a duplicate request.
   */
  async createExecution(params: {
    workflowId: string;
    triggerType: TriggerType;
    payload: unknown;
    idempotencyKey?: string | undefined;
    actor: string;
    traceId?: string | undefined;
  }): Promise<{ created: boolean; execution: ExecutionRow }> {
    const wf = await workflows.latest(this.deps.pool, params.workflowId);
    if (!wf) throw new EngineError('WORKFLOW_INVALID', 'Workflow not found', { details: { status: 404 } });
    if (!wf.enabled) throw new EngineError('WORKFLOW_INVALID', 'Workflow is disabled', { details: { status: 409 } });
    if (params.triggerType !== 'subworkflow' && wf.definition.trigger.type !== params.triggerType && params.triggerType !== 'manual') {
      throw new EngineError('WORKFLOW_INVALID', `Workflow is not triggerable via ${params.triggerType}`, { details: { status: 409 } });
    }
    const key = params.idempotencyKey ?? Engine.computeIdempotencyKey(wf.id, triggerId(wf.definition), params.payload);
    const row: NewExecution = {
      id: newId(),
      workflow_id: wf.id,
      workflow_version: wf.version,
      trace_id: params.traceId ?? newTraceId(),
      idempotency_key: key,
      trigger_type: params.triggerType,
      trigger_payload: params.payload ?? null,
      parent_execution_id: null,
      parent_node_run_id: null,
      depth: 0,
      started_by: params.actor,
    };
    const inserted = await executions.insertIfAbsent(this.deps.pool, row);
    if (!inserted) {
      const existing = await executions.byIdempotencyKey(this.deps.pool, wf.id, key);
      if (!existing) throw new EngineError('INTERNAL_ERROR', 'Idempotency conflict without an existing execution');
      return { created: false, execution: existing };
    }
    await this.deps.queue.enqueue({ kind: 'start_execution', execution_id: inserted.id, trace_id: inserted.trace_id });
    engineMetrics.executionsStarted.add(1, { trigger: params.triggerType });
    await this.audit(params.actor, 'execution.created', 'execution', inserted.id, 'success', { workflow_id: wf.id, workflow_version: wf.version, trigger: params.triggerType }, inserted);
    return { created: true, execution: inserted };
  }

  // =============================================================================================
  // Job dispatch (worker)
  // =============================================================================================

  async handleJob(job: JobPayload): Promise<void> {
    await runWithContext({ trace_id: job.trace_id }, async () => {
      switch (job.kind) {
        case 'start_execution':
          await this.startExecution(job.execution_id);
          return;
        case 'run_node':
          await this.runNode(job.execution_id, job.node_run_id, job.attempt);
          return;
        case 'resume_node':
          await this.resumeNode(job.execution_id, job.node_run_id, job.source);
          return;
        case 'approval_timeout':
          await this.expireApproval(job.approval_id);
          return;
      }
    });
  }

  private async startExecution(executionId: string): Promise<void> {
    const exec = await executions.get(this.deps.pool, executionId);
    if (!exec || exec.status !== 'PENDING') return;
    const wf = await this.loadWorkflow(exec.workflow_id, exec.workflow_version);
    const post = await this.inExecutionTx(executionId, async (client, locked, post) => {
      if (locked.status !== 'PENDING') return;
      this.setStatus(locked, 'RUNNING');
      await executions.update(client, locked.id, { status: 'RUNNING', started_at: new Date() });
      await this.scheduleReady(client, locked, wf, post);
    });
    await this.flush(post);
    this.deps.logger.info('execution started', { execution_id: executionId, workflow_id: exec.workflow_id });
  }

  // =============================================================================================
  // Node execution
  // =============================================================================================

  private async runNode(executionId: string, nodeRunId: string, attempt: number): Promise<void> {
    const exec = await executions.get(this.deps.pool, executionId);
    const run = await nodeRuns.get(this.deps.pool, nodeRunId);
    if (!exec || !run) return;

    if (TERMINAL_EXECUTION.has(exec.status) || (exec.status === 'COMPENSATING' && run.phase !== 'compensation')) {
      const post = await this.inExecutionTx(executionId, async (client, locked, post) => {
        const fresh = await nodeRuns.get(client, nodeRunId);
        if (fresh && (fresh.status === 'QUEUED' || fresh.status === 'RETRYING')) {
          await nodeRuns.update(client, fresh.id, { status: 'CANCELLED', finished_at: new Date() });
        }
        if (locked.status === 'COMPENSATING') await this.advanceCompensation(client, locked, await this.loadWorkflow(locked.workflow_id, locked.workflow_version), post);
      });
      await this.flush(post);
      return;
    }

    const claimed = await nodeRuns.claim(this.deps.pool, nodeRunId, attempt);
    if (!claimed) {
      this.deps.logger.debug('node run already claimed or finished; skipping duplicate delivery', { node_run_id: nodeRunId, attempt });
      return;
    }
    const wf = await this.loadWorkflow(exec.workflow_id, exec.workflow_version);
    await this.refreshActiveStatus(executionId);

    const node = wf.byId.get(claimed.node_id);
    if (!node) throw new EngineError('INTERNAL_ERROR', `Node ${claimed.node_id} missing from workflow definition`);
    const scope = await this.buildScope(exec, wf);

    if (claimed.phase === 'main' && node.run_if !== undefined) {
      let shouldRun: boolean;
      try {
        shouldRun = truthy(evaluateTemplate(node.run_if, scope));
      } catch (err) {
        await this.applyResult(exec.id, claimed, node, wf, { kind: 'error', error: toErrorInfo(err, 'EXPRESSION_RUNTIME_ERROR'), input: { run_if: node.run_if }, sandboxed: false }, 0);
        return;
      }
      if (!shouldRun) {
        const post = await this.inExecutionTx(executionId, async (client, locked, post) => {
          await nodeRuns.update(client, claimed.id, { status: 'SKIPPED', finished_at: new Date(), input: { run_if: node.run_if, evaluated: false } });
          await this.afterSettled(client, locked, wf, { ...claimed, status: 'SKIPPED' }, post);
        });
        await this.flush(post);
        return;
      }
    }

    let paramOverrides: Record<string, unknown> | undefined;
    if (claimed.phase === 'compensation' && claimed.for_node_id) {
      const target = wf.byId.get(claimed.for_node_id);
      if (target?.compensation_input_map) {
        const resolved = resolveDeep(target.compensation_input_map, scope);
        if (isPlainObject(resolved)) paramOverrides = resolved;
      }
    }

    await this.executeAndApply(exec, claimed, node, wf, scope, attempt, undefined, paramOverrides);
  }

  private async executeAndApply(
    exec: ExecutionRow,
    run: NodeRunRow,
    node: NodeDefinition,
    wf: LoadedWorkflow,
    scope: EvaluationScope,
    attempt: number,
    resume: ResumeData | undefined,
    paramOverrides?: Record<string, unknown>,
  ): Promise<void> {
    const services = this.requireServices();
    const redactor = new Redactor();
    const timeoutMs =
      node.timeout_ms ?? (node.type === 'autonomous_agent' && typeof node.params.max_duration_ms === 'number' ? node.params.max_duration_ms + 30_000 : DEFAULT_TIMEOUTS_MS[node.type]);
    const ctx: NodeExecutionContext = {
      node,
      nodeRun: run,
      execution: exec,
      scope,
      attempt,
      idempotencyKey: sha256Hex(`${exec.idempotency_key}|${exec.id}|${run.run_key}`),
      timeoutMs,
      redactor,
      services,
      ...(resume ? { resume } : {}),
      ...(paramOverrides ? { paramOverrides } : {}),
    };
    const started = Date.now();
    const result = await withContext({ execution_id: exec.id, workflow_id: exec.workflow_id, workflow_version: exec.workflow_version, node_id: run.node_id, node_run_id: run.id }, () =>
      withSpan(`node.${node.type}`, { 'otonom.node_type': node.type, 'otonom.attempt': attempt, 'otonom.phase': run.phase }, async (span) => {
        const r = await this.withHardTimeout(runExecutor(node.type, ctx), node.type === 'human_approval' ? 30_000 : timeoutMs + 15_000);
        span.setAttribute('otonom.result', r.kind);
        return r;
      }),
    );
    const duration = Date.now() - started;
    engineMetrics.nodeDuration.record(duration, { node_type: node.type, result: result.kind });
    engineMetrics.nodeRuns.add(1, { node_type: node.type, result: result.kind === 'error' ? result.error.code : result.kind });
    await this.applyResult(exec.id, { ...run, attempt }, node, wf, result, duration);
  }

  /** Last-resort guard so a misbehaving executor can never pin a worker slot forever. */
  private async withHardTimeout(p: Promise<ExecutorResult>, ms: number): Promise<ExecutorResult> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<ExecutorResult>((resolve) => {
      timer = setTimeout(
        () => resolve({ kind: 'error', error: { code: 'UPSTREAM_TIMEOUT', message: `Node exceeded hard timeout of ${ms}ms`, retryable: true, details: {} }, input: null, sandboxed: false }),
        ms,
      );
    });
    try {
      return await Promise.race([p, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private identity(exec: ExecutionRow, run: NodeRunRow, nodeId = run.node_id): EnvelopeIdentity {
    return {
      trace_id: exec.trace_id,
      workflow_id: exec.workflow_id,
      workflow_version: exec.workflow_version,
      execution_id: exec.id,
      node_id: nodeId,
      node_run_id: run.id,
    };
  }

  private async applyResult(executionId: string, run: NodeRunRow, node: NodeDefinition, wf: LoadedWorkflow, result: ExecutorResult, durationMs: number): Promise<void> {
    const post = await this.inExecutionTx(executionId, async (client, exec, post) => {
      const current = await nodeRuns.get(client, run.id);
      if (!current || current.status !== 'RUNNING') return; // cancelled meanwhile
      const meta = {
        duration_ms: Math.max(0, Math.round(durationMs)),
        attempt: Math.max(1, run.attempt),
        sandboxed: 'sandboxed' in result ? result.sandboxed : false,
        idempotency_key: sha256Hex(`${exec.idempotency_key}|${exec.id}|${run.run_key}`),
      };
      const agentState = 'agent_state' in result && result.agent_state ? { agent_state: result.agent_state } : {};

      // The execution stopped being active while this node ran: never open new suspensions.
      if ((result.kind === 'suspend_approval' || result.kind === 'suspend_subworkflow') && (exec.status === 'COMPENSATING' || TERMINAL_EXECUTION.has(exec.status))) {
        await nodeRuns.update(client, run.id, { status: 'CANCELLED', input: result.input, finished_at: new Date(), ...agentState });
        await this.advanceCompensation(client, exec, wf, post);
        return;
      }

      switch (result.kind) {
        case 'ok': {
          const envelope = okEnvelope(this.identity(exec, run), result.payload ?? null, meta);
          await nodeRuns.update(client, run.id, { status: 'COMPLETED', output: envelope, input: result.input, error: null, finished_at: new Date(), ...agentState });
          await this.afterSettled(client, exec, wf, { ...current, status: 'COMPLETED', output: envelope }, post);
          return;
        }
        case 'suspend_approval': {
          const token = newOpaqueToken();
          const expiresAt = new Date(Date.now() + result.approval.timeout_s * 1_000);
          const approval = await approvals.insert(client, {
            id: newId(),
            execution_id: exec.id,
            node_run_id: run.id,
            kind: result.approval.kind,
            reason: result.approval.reason,
            token_hash: sha256(token),
            request: result.approval.request,
            expires_at: expiresAt,
          });
          await nodeRuns.update(client, run.id, { status: 'WAITING_APPROVAL', input: result.input, ...agentState });
          await this.updateActiveStatus(client, exec);
          post.push(async () => {
            await this.deps.queue.enqueue({ kind: 'approval_timeout', approval_id: approval.id, trace_id: exec.trace_id }, expiresAt.getTime() - Date.now());
            await this.audit('system', 'approval.requested', 'approval', approval.id, 'success', { node_id: run.node_id, kind: approval.kind, reason: approval.reason }, exec);
            await this.notifyApproval(approval, token, exec, run.node_id);
          });
          return;
        }
        case 'suspend_subworkflow': {
          if (exec.depth + 1 > this.config.maxSubworkflowDepth) {
            await this.failRun(client, exec, wf, current, node, {
              code: 'SUBWORKFLOW_FAILED',
              message: `Maximum sub-workflow depth ${this.config.maxSubworkflowDepth} exceeded`,
              retryable: false,
              details: {},
            }, result.input, meta, post);
            return;
          }
          const target = await workflows.latest(client, result.workflow_id);
          if (!target || !target.enabled) {
            await this.failRun(client, exec, wf, current, node, { code: 'SUBWORKFLOW_FAILED', message: `Sub-workflow ${result.workflow_id} not found or disabled`, retryable: false, details: {} }, result.input, meta, post);
            return;
          }
          const child = await executions.insertIfAbsent(client, {
            id: newId(),
            workflow_id: target.id,
            workflow_version: target.version,
            trace_id: exec.trace_id,
            idempotency_key: sha256Hex(`subworkflow|${run.id}|${result.agent_state.step}`),
            trigger_type: 'subworkflow',
            trigger_payload: result.payload,
            parent_execution_id: exec.id,
            parent_node_run_id: run.id,
            depth: exec.depth + 1,
            started_by: `execution:${exec.id}`,
          });
          const childRow = child ?? (await executions.byIdempotencyKey(client, target.id, sha256Hex(`subworkflow|${run.id}|${result.agent_state.step}`)));
          if (!childRow) throw new EngineError('INTERNAL_ERROR', 'Failed to create sub-workflow execution');
          await nodeRuns.update(client, run.id, { status: 'WAITING_SUBWORKFLOW', child_execution_id: childRow.id, input: result.input, agent_state: result.agent_state });
          await this.updateActiveStatus(client, exec);
          post.push(async () => {
            await this.deps.queue.enqueue({ kind: 'start_execution', execution_id: childRow.id, trace_id: childRow.trace_id });
            await this.audit('system', 'subworkflow.started', 'execution', childRow.id, 'success', { parent_execution_id: exec.id, node_id: run.node_id }, exec);
          });
          return;
        }
        case 'error': {
          const stillActive = !TERMINAL_EXECUTION.has(exec.status) && (exec.status !== 'COMPENSATING' || run.phase === 'compensation');
          if (stillActive && shouldRetry(result.error, run.attempt, node.retry)) {
            // A provider's Retry-After hint (details.retry_after_ms, e.g. Gemini "high demand") wins over a shorter backoff.
            const hinted = Number((result.error.details as { retry_after_ms?: unknown } | undefined)?.retry_after_ms);
            const delay = Math.max(computeBackoffMs(node.retry, run.attempt), Number.isFinite(hinted) && hinted > 0 ? Math.min(hinted, node.retry.max_delay_ms) : 0);
            await nodeRuns.update(client, run.id, { status: 'RETRYING', error: result.error, input: result.input, next_attempt_at: new Date(Date.now() + delay), ...agentState });
            await this.updateActiveStatus(client, exec);
            post.push(async () => {
              await this.deps.queue.enqueue({ kind: 'run_node', execution_id: exec.id, node_run_id: run.id, attempt: run.attempt + 1, trace_id: exec.trace_id }, delay);
              this.deps.logger.warn('node attempt failed; retry scheduled', { node_id: run.node_id, attempt: run.attempt, delay_ms: delay, code: result.error.code });
            });
            return;
          }
          if (Object.keys(agentState).length > 0) await nodeRuns.update(client, run.id, agentState);
          await this.failRun(client, exec, wf, current, node, result.error, result.input, meta, post);
          return;
        }
      }
    });
    await this.flush(post);
  }

  /** Permanent failure of a run: applies on_error for main runs, bookkeeping for handler runs. */
  private async failRun(
    client: pg.PoolClient,
    exec: ExecutionRow,
    wf: LoadedWorkflow,
    run: NodeRunRow,
    node: NodeDefinition,
    error: ErrorInfo,
    input: unknown,
    meta: { duration_ms: number; attempt: number; sandboxed: boolean; idempotency_key: string },
    post: PostCommit[],
  ): Promise<void> {
    const envelope = errorEnvelope(this.identity(exec, run), error, meta);
    const now = new Date();

    if (run.phase === 'compensation') {
      await nodeRuns.update(client, run.id, { status: 'FAILED', error, output: envelope, input, finished_at: now });
      const failures = [...((exec.error?.compensation_failures as unknown[] | undefined) ?? []), { node_id: run.node_id, for_node_id: run.for_node_id, error }];
      const base = exec.error ?? { code: 'INTERNAL_ERROR', message: 'Compensation failure', retryable: false, details: {} };
      exec.error = { ...base, compensation_failures: failures };
      await executions.update(client, exec.id, { error: exec.error });
      post.push(() => this.audit('system', 'compensation.failed', 'node_run', run.id, 'failure', { node_id: run.node_id, for_node_id: run.for_node_id, code: error.code }, exec));
      await this.advanceCompensation(client, exec, wf, post);
      return;
    }

    if (run.phase === 'fallback') {
      await nodeRuns.update(client, run.id, { status: 'FAILED', error, output: envelope, input, finished_at: now });
      const mainRun = (await nodeRuns.listForExecution(client, exec.id)).find((r) => r.phase === 'main' && r.node_id === run.for_node_id);
      if (mainRun) await nodeRuns.update(client, mainRun.id, { status: 'FAILED', finished_at: now });
      await this.failExecution(client, exec, wf, { ...error, details: { ...error.details, failed_node: run.for_node_id, fallback_node: run.node_id } }, 'FAILED', true, post);
      return;
    }

    // A main run that fails after the execution already stopped: record it and keep compensating.
    if (exec.status === 'COMPENSATING' || TERMINAL_EXECUTION.has(exec.status)) {
      await nodeRuns.update(client, run.id, { status: 'FAILED', error, output: envelope, input, finished_at: now });
      await this.advanceCompensation(client, exec, wf, post);
      return;
    }

    switch (node.on_error) {
      case 'continue':
        await nodeRuns.update(client, run.id, { status: 'FAILED', continued_on_error: true, error, output: envelope, input, finished_at: now });
        await this.afterSettled(client, exec, wf, { ...run, status: 'FAILED', continued_on_error: true, output: envelope }, post);
        return;
      case 'fallback_node': {
        const fallbackId = node.fallback_node_id as string;
        const fallbackNode = wf.byId.get(fallbackId);
        if (!fallbackNode) throw new EngineError('INTERNAL_ERROR', `Fallback node ${fallbackId} missing`);
        // The failed run keeps RUNNING (logically in progress) and exposes its error envelope.
        await nodeRuns.update(client, run.id, { error, output: envelope, input });
        const fb = await nodeRuns.insertIfAbsent(client, {
          id: newId(),
          execution_id: exec.id,
          node_id: fallbackId,
          run_key: `fallback:${run.node_id}`,
          phase: 'fallback',
          for_node_id: run.node_id,
          node_type: fallbackNode.type,
          status: 'QUEUED',
        });
        if (fb) post.push(() => this.deps.queue.enqueue({ kind: 'run_node', execution_id: exec.id, node_run_id: fb.id, attempt: 1, trace_id: exec.trace_id }));
        post.push(() => this.audit('system', 'node.fallback_started', 'node_run', run.id, 'failure', { node_id: run.node_id, fallback_node_id: fallbackId, code: error.code }, exec));
        return;
      }
      case 'stop':
        await nodeRuns.update(client, run.id, { status: 'FAILED', error, output: envelope, input, finished_at: now });
        await this.failExecution(client, exec, wf, { ...error, details: { ...error.details, failed_node: run.node_id } }, 'FAILED', true, post);
        return;
    }
  }

  // =============================================================================================
  // Scheduling
  // =============================================================================================

  /** Called (under lock) whenever any run reaches a settled state. */
  private async afterSettled(client: pg.PoolClient, exec: ExecutionRow, wf: LoadedWorkflow, run: NodeRunRow, post: PostCommit[]): Promise<void> {
    if (run.phase === 'compensation') {
      post.push(() => this.audit('system', 'compensation.completed', 'node_run', run.id, 'success', { node_id: run.node_id, for_node_id: run.for_node_id }, exec));
      await this.advanceCompensation(client, exec, wf, post);
      return;
    }
    if (run.phase === 'fallback' && run.status === 'COMPLETED' && run.for_node_id) {
      const mainRun = (await nodeRuns.listForExecution(client, exec.id)).find((r) => r.phase === 'main' && r.node_id === run.for_node_id);
      if (mainRun) {
        const fbEnvelope = run.output as NodeExecutionEnvelope;
        const recovered = okEnvelope(this.identity(exec, mainRun), fbEnvelope.status === 'ok' ? fbEnvelope.data.payload : null, fbEnvelope.meta);
        await nodeRuns.update(client, mainRun.id, { status: 'COMPLETED', recovered_by_fallback: true, output: recovered, finished_at: new Date() });
        post.push(() => this.audit('system', 'node.recovered_by_fallback', 'node_run', mainRun.id, 'success', { node_id: mainRun.node_id, fallback_node_id: run.node_id }, exec));
      }
    }
    if (exec.status === 'COMPENSATING') {
      await this.advanceCompensation(client, exec, wf, post);
      return;
    }
    if (TERMINAL_EXECUTION.has(exec.status)) return;
    await this.scheduleReady(client, exec, wf, post);
  }

  /** Queues every main node whose dependencies are settled; completes the execution when done. */
  private async scheduleReady(client: pg.PoolClient, exec: ExecutionRow, wf: LoadedWorkflow, post: PostCommit[]): Promise<void> {
    const runs = await nodeRuns.listForExecution(client, exec.id);
    const main = new Map(runs.filter((r) => r.phase === 'main').map((r) => [r.node_id, r]));
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of wf.graph.order) {
        if (main.has(id)) continue;
        const node = wf.byId.get(id) as NodeDefinition;
        const deps = node.depends_on.filter((d) => d !== TRIGGER_REF);
        if (!deps.every((d) => SETTLED_FOR_SCHEDULING(main.get(d)))) continue;
        const allSkipped = deps.length > 0 && deps.every((d) => main.get(d)?.status === 'SKIPPED');
        const inserted = await nodeRuns.insertIfAbsent(client, {
          id: newId(),
          execution_id: exec.id,
          node_id: id,
          run_key: id,
          phase: 'main',
          for_node_id: null,
          node_type: node.type,
          status: allSkipped ? 'SKIPPED' : 'QUEUED',
          ...(allSkipped ? { input: { skipped_reason: 'all upstream dependencies were skipped' } } : {}),
        });
        if (!inserted) continue;
        main.set(id, inserted);
        changed = true;
        if (!allSkipped) {
          post.push(() => this.deps.queue.enqueue({ kind: 'run_node', execution_id: exec.id, node_run_id: inserted.id, attempt: 1, trace_id: exec.trace_id }));
        }
      }
    }

    const allSettled = wf.graph.order.every((id) => SETTLED_FOR_SCHEDULING(main.get(id)));
    if (allSettled) {
      const outputs: Record<string, unknown> = {};
      for (const sink of wf.graph.sinks) {
        const env = main.get(sink)?.output as NodeExecutionEnvelope | null | undefined;
        if (env) outputs[sink] = env.status === 'ok' ? env.data.payload : { error: env.error };
      }
      this.setStatus(exec, 'COMPLETED');
      await executions.update(client, exec.id, { status: 'COMPLETED', result: { outputs }, finished_at: new Date() });
      post.push(() => this.onFinished({ ...exec, status: 'COMPLETED', result: { outputs } }));
      return;
    }
    await this.updateActiveStatus(client, exec, [...main.values()]);
  }

  // =============================================================================================
  // Failure, cancellation & Saga compensation
  // =============================================================================================

  private async failExecution(client: pg.PoolClient, exec: ExecutionRow, wf: LoadedWorkflow, error: ErrorInfo, target: 'FAILED' | 'CANCELLED', compensate: boolean, post: PostCommit[]): Promise<void> {
    if (TERMINAL_EXECUTION.has(exec.status)) return;
    if (exec.status === 'COMPENSATING') {
      await this.advanceCompensation(client, exec, wf, post);
      return;
    }
    const runs = await nodeRuns.listForExecution(client, exec.id);
    // Stop everything that has not started executing; RUNNING runs finish and are then compensated.
    await nodeRuns.cancelInFlight(client, exec.id, ['QUEUED', 'RETRYING', 'WAITING_APPROVAL', 'WAITING_SUBWORKFLOW']);
    await approvals.cancelPendingForExecution(client, exec.id);
    // Main runs parked behind a fallback that will now never run are failed explicitly.
    for (const fb of runs.filter((r) => r.phase === 'fallback' && (r.status === 'QUEUED' || r.status === 'RETRYING'))) {
      const owner = runs.find((r) => r.phase === 'main' && r.node_id === fb.for_node_id && r.status === 'RUNNING');
      if (owner) await nodeRuns.update(client, owner.id, { status: 'FAILED', finished_at: new Date() });
    }
    for (const r of runs) {
      if (r.status === 'WAITING_SUBWORKFLOW' && r.child_execution_id) {
        const childId = r.child_execution_id;
        post.push(async () => {
          try {
            await this.cancelExecution(childId, false, 'system');
          } catch {
            /* child may already be terminal */
          }
        });
      }
    }
    const compensable = runs.some((r) => r.phase === 'main' && r.status === 'COMPLETED' && wf.byId.get(r.node_id)?.compensation_node_id);
    exec.error = error;
    if (compensate && compensable) {
      this.setStatus(exec, 'COMPENSATING');
      exec.compensation_target = target;
      await executions.update(client, exec.id, { status: 'COMPENSATING', compensation_target: target, error });
      post.push(() => this.audit('system', 'execution.compensating', 'execution', exec.id, 'failure', { code: error.code }, exec));
      await this.advanceCompensation(client, exec, wf, post);
      return;
    }
    this.setStatus(exec, target);
    await executions.update(client, exec.id, { status: target, error, finished_at: new Date() });
    post.push(() => this.onFinished({ ...exec, status: target, error }));
  }

  /**
   * Runs compensation handlers one at a time in reverse chronological order of completion.
   * Waits while main runs are still executing so their side effects are compensated as well.
   */
  private async advanceCompensation(client: pg.PoolClient, exec: ExecutionRow, wf: LoadedWorkflow, post: PostCommit[]): Promise<void> {
    if (exec.status !== 'COMPENSATING') return;
    const runs = await nodeRuns.listForExecution(client, exec.id);
    if (runs.some((r) => r.phase !== 'compensation' && r.status === 'RUNNING')) return;
    if (runs.some((r) => r.phase === 'compensation' && IN_FLIGHT_NODE_RUN.has(r.status))) return;

    const done = new Set(runs.filter((r) => r.phase === 'compensation').map((r) => r.for_node_id));
    const next = runs
      .filter((r) => r.phase === 'main' && r.status === 'COMPLETED' && !done.has(r.node_id) && wf.byId.get(r.node_id)?.compensation_node_id)
      .sort((a, b) => (b.finished_at?.getTime() ?? 0) - (a.finished_at?.getTime() ?? 0))[0];

    if (next) {
      const handlerId = wf.byId.get(next.node_id)?.compensation_node_id as string;
      const handler = wf.byId.get(handlerId) as NodeDefinition;
      const comp = await nodeRuns.insertIfAbsent(client, {
        id: newId(),
        execution_id: exec.id,
        node_id: handlerId,
        run_key: `compensation:${next.node_id}`,
        phase: 'compensation',
        for_node_id: next.node_id,
        node_type: handler.type,
        status: 'QUEUED',
      });
      if (comp) post.push(() => this.deps.queue.enqueue({ kind: 'run_node', execution_id: exec.id, node_run_id: comp.id, attempt: 1, trace_id: exec.trace_id }));
      return;
    }

    const final = exec.compensation_target ?? 'FAILED';
    this.setStatus(exec, final);
    await executions.update(client, exec.id, { status: final, finished_at: new Date() });
    post.push(() => this.onFinished({ ...exec, status: final }));
  }

  async cancelExecution(executionId: string, compensate: boolean, actor: string): Promise<ExecutionRow> {
    const exec = await executions.get(this.deps.pool, executionId);
    if (!exec) throw new EngineError('VALIDATION_FAILED', 'Execution not found', { details: { status: 404 } });
    const wf = await this.loadWorkflow(exec.workflow_id, exec.workflow_version);
    let result: ExecutionRow = exec;
    const post = await this.inExecutionTx(executionId, async (client, locked, post) => {
      if (TERMINAL_EXECUTION.has(locked.status) || locked.status === 'COMPENSATING') {
        throw new EngineError('VALIDATION_FAILED', `Execution is already ${locked.status}`, { details: { status: 409 } });
      }
      await this.failExecution(client, locked, wf, { code: 'EXECUTION_CANCELLED', message: `Cancelled by ${actor}`, retryable: false, details: {} }, 'CANCELLED', compensate, post);
      result = locked;
      post.push(() => this.audit(actor, 'execution.cancel', 'execution', executionId, 'success', { compensate }, locked));
    });
    await this.flush(post);
    return result;
  }

  // =============================================================================================
  // Approvals & resumption
  // =============================================================================================

  async decideApproval(approvalId: string, token: string, decision: 'approve' | 'reject', comment: string | null, actor: string): Promise<ApprovalRow> {
    const decided = await approvals.decide(this.deps.pool, approvalId, sha256(token), decision === 'approve' ? 'APPROVED' : 'REJECTED', comment, actor);
    if (!decided) {
      const existing = await approvals.get(this.deps.pool, approvalId);
      await this.audit(actor, 'approval.decide', 'approval', approvalId, 'denied', { reason: !existing ? 'not_found' : existing.status !== 'PENDING' ? `already_${existing.status.toLowerCase()}` : existing.expires_at <= new Date() ? 'expired' : 'invalid_token' });
      if (!existing) throw new EngineError('VALIDATION_FAILED', 'Approval request not found', { details: { status: 404 } });
      if (existing.status !== 'PENDING') throw new EngineError('VALIDATION_FAILED', `Approval request is already ${existing.status}`, { details: { status: 409 } });
      throw new EngineError('VALIDATION_FAILED', 'Invalid or expired approval token', { details: { status: 403 } });
    }
    const exec = await executions.get(this.deps.pool, decided.execution_id);
    await this.audit(actor, 'approval.decide', 'approval', approvalId, 'success', { decision: decided.status, comment_present: comment !== null }, exec ?? undefined);
    if (exec) {
      await this.deps.queue.enqueue({ kind: 'resume_node', execution_id: exec.id, node_run_id: decided.node_run_id, trace_id: exec.trace_id, source: { type: 'approval', approval_id: decided.id } });
    }
    return decided;
  }

  /** Issues a fresh single-use token for a pending approval (invalidates any previous token). */
  async reissueApprovalToken(approvalId: string, actor: string): Promise<{ token: string; approval: ApprovalRow }> {
    const token = newOpaqueToken();
    const ok = await approvals.rotateToken(this.deps.pool, approvalId, sha256(token));
    const approval = await approvals.get(this.deps.pool, approvalId);
    if (!ok || !approval) {
      await this.audit(actor, 'approval.token_issue', 'approval', approvalId, 'denied', {});
      throw new EngineError('VALIDATION_FAILED', 'Approval request is not pending', { details: { status: approval ? 409 : 404 } });
    }
    await this.audit(actor, 'approval.token_issue', 'approval', approvalId, 'success', {});
    return { token, approval };
  }

  private async expireApproval(approvalId: string): Promise<void> {
    const expired = await approvals.expire(this.deps.pool, approvalId);
    if (!expired) return;
    const exec = await executions.get(this.deps.pool, expired.execution_id);
    if (!exec) return;
    await this.audit('system', 'approval.expired', 'approval', approvalId, 'success', {}, exec);
    await this.deps.queue.enqueue({ kind: 'resume_node', execution_id: exec.id, node_run_id: expired.node_run_id, trace_id: exec.trace_id, source: { type: 'approval', approval_id: expired.id } });
  }

  private async resumeNode(executionId: string, nodeRunId: string, source: Extract<JobPayload, { kind: 'resume_node' }>['source']): Promise<void> {
    const exec = await executions.get(this.deps.pool, executionId);
    if (!exec || TERMINAL_EXECUTION.has(exec.status) || exec.status === 'COMPENSATING') return;

    let resume: ResumeData;
    let from: 'WAITING_APPROVAL' | 'WAITING_SUBWORKFLOW';
    if (source.type === 'approval') {
      const approval = await approvals.get(this.deps.pool, source.approval_id);
      if (!approval || approval.node_run_id !== nodeRunId || approval.status === 'PENDING' || approval.status === 'CANCELLED') return;
      resume = { kind: 'approval', approved: approval.status === 'APPROVED', expired: approval.status === 'EXPIRED', comment: approval.decision_comment, decided_by: approval.decided_by ?? 'system' };
      from = 'WAITING_APPROVAL';
    } else {
      const child = await executions.get(this.deps.pool, source.child_execution_id);
      if (!child || !TERMINAL_EXECUTION.has(child.status)) return;
      resume = { kind: 'subworkflow', status: child.status as 'COMPLETED' | 'FAILED' | 'CANCELLED', output: child.result, error: child.error ? { code: child.error.code, message: child.error.message, retryable: false, details: {} } : null };
      from = 'WAITING_SUBWORKFLOW';
    }

    const claimed = await nodeRuns.claimSuspended(this.deps.pool, nodeRunId, from);
    if (!claimed) return;
    await this.refreshActiveStatus(executionId);
    const wf = await this.loadWorkflow(exec.workflow_id, exec.workflow_version);
    const node = wf.byId.get(claimed.node_id);
    if (!node) throw new EngineError('INTERNAL_ERROR', `Node ${claimed.node_id} missing from workflow definition`);
    const scope = await this.buildScope(exec, wf);
    await this.executeAndApply(exec, claimed, node, wf, scope, Math.max(1, claimed.attempt), resume);
  }

  // =============================================================================================
  // Maintenance
  // =============================================================================================

  /** Re-enqueues work whose queue message may have been lost (all job ids are deterministic). */
  async sweep(): Promise<{ requeued: number }> {
    let requeued = 0;
    for (const exec of await executions.stalePending(this.deps.pool, this.config.stalePendingMs)) {
      await this.deps.queue.enqueue({ kind: 'start_execution', execution_id: exec.id, trace_id: exec.trace_id });
      requeued += 1;
    }
    for (const run of await nodeRuns.staleQueued(this.deps.pool, this.config.staleQueuedMs)) {
      const exec = await executions.get(this.deps.pool, run.execution_id);
      if (!exec) continue;
      await this.deps.queue.enqueue({ kind: 'run_node', execution_id: run.execution_id, node_run_id: run.id, attempt: run.attempt + 1, trace_id: exec.trace_id });
      requeued += 1;
    }
    for (const run of await nodeRuns.staleRetrying(this.deps.pool, this.config.staleQueuedMs)) {
      const exec = await executions.get(this.deps.pool, run.execution_id);
      if (!exec) continue;
      await this.deps.queue.enqueue({ kind: 'run_node', execution_id: run.execution_id, node_run_id: run.id, attempt: run.attempt + 1, trace_id: exec.trace_id });
      requeued += 1;
    }
    return { requeued };
  }

  /** Called when a job exhausted its infrastructure retries and was moved to the DLQ. */
  async failFromDeadLetter(job: JobPayload, reason: string): Promise<void> {
    const executionId = 'execution_id' in job ? job.execution_id : null;
    if (!executionId) return;
    const exec = await executions.get(this.deps.pool, executionId);
    if (!exec || TERMINAL_EXECUTION.has(exec.status)) return;
    const wf = await this.loadWorkflow(exec.workflow_id, exec.workflow_version);
    const error: ErrorInfo = { code: 'INTERNAL_ERROR', message: 'Job moved to dead-letter queue after repeated infrastructure failures', retryable: false, details: { job_kind: job.kind, reason: reason.slice(0, 500) } };
    const post = await this.inExecutionTx(executionId, async (client, locked, post) => {
      if ('node_run_id' in job) {
        const run = await nodeRuns.get(client, job.node_run_id);
        if (run && !['COMPLETED', 'FAILED', 'SKIPPED', 'CANCELLED'].includes(run.status)) {
          await nodeRuns.update(client, run.id, { status: 'FAILED', error, finished_at: new Date() });
        }
      }
      if (locked.status === 'COMPENSATING') await this.advanceCompensation(client, locked, wf, post);
      else await this.failExecution(client, locked, wf, error, 'FAILED', true, post);
    });
    await this.flush(post);
  }

  // =============================================================================================
  // Helpers
  // =============================================================================================

  private requireServices(): ExecutorServices {
    if (!this.deps.services) throw new EngineError('INTERNAL_ERROR', 'Executor services are not configured in this process');
    return this.deps.services;
  }

  private async buildScope(exec: ExecutionRow, wf: LoadedWorkflow): Promise<EvaluationScope> {
    const runs = await nodeRuns.listForExecution(this.deps.pool, exec.id);
    const nodes: Record<string, unknown> = {};
    for (const r of runs) if (r.phase === 'main' && r.output) nodes[r.node_id] = r.output;
    return { trigger: exec.trigger_payload, nodes, vars: wf.definition.vars };
  }

  private setStatus(exec: ExecutionRow, to: ExecutionStatus): void {
    assertTransition(exec.status, to);
    exec.status = to;
  }

  private async updateActiveStatus(client: pg.PoolClient, exec: ExecutionRow, knownRuns?: NodeRunRow[]): Promise<void> {
    if (TERMINAL_EXECUTION.has(exec.status) || exec.status === 'COMPENSATING' || exec.status === 'PENDING') return;
    const runs = knownRuns ?? (await nodeRuns.listForExecution(client, exec.id));
    const next = deriveActiveStatus(runs.filter((r) => IN_FLIGHT_NODE_RUN.has(r.status)).map((r) => r.status));
    if (next !== exec.status) {
      this.setStatus(exec, next);
      await executions.update(client, exec.id, { status: next });
    }
  }

  private async refreshActiveStatus(executionId: string): Promise<void> {
    const post = await this.inExecutionTx(executionId, async (client, locked) => {
      await this.updateActiveStatus(client, locked);
    });
    await this.flush(post);
  }

  private async inExecutionTx(executionId: string, fn: (client: pg.PoolClient, exec: ExecutionRow, post: PostCommit[]) => Promise<void>): Promise<PostCommit[]> {
    const post: PostCommit[] = [];
    await withTransaction(this.deps.pool, async (client) => {
      const locked = await executions.lock(client, executionId);
      if (!locked) throw new EngineError('INTERNAL_ERROR', `Execution ${executionId} vanished`);
      await fn(client, locked, post);
    });
    return post;
  }

  private async flush(post: PostCommit[]): Promise<void> {
    for (const action of post) await action();
  }

  private async onFinished(exec: ExecutionRow): Promise<void> {
    engineMetrics.executionsFinished.add(1, { status: exec.status });
    this.deps.logger.info('execution finished', { execution_id: exec.id, status: exec.status, error_code: exec.error?.code });
    await this.audit('system', 'execution.finished', 'execution', exec.id, exec.status === 'COMPLETED' ? 'success' : 'failure', { status: exec.status, error_code: exec.error?.code ?? null }, exec);
    if (exec.parent_execution_id && exec.parent_node_run_id) {
      await this.deps.queue.enqueue({
        kind: 'resume_node',
        execution_id: exec.parent_execution_id,
        node_run_id: exec.parent_node_run_id,
        trace_id: exec.trace_id,
        source: { type: 'subworkflow', child_execution_id: exec.id },
      });
    }
  }

  private async notifyApproval(approval: ApprovalRow, token: string, exec: ExecutionRow, nodeId: string): Promise<void> {
    if (!this.deps.notifier) {
      this.deps.logger.info('approval pending; no notifier configured — an approver must issue a token via POST /v1/approvals/:id/token', { approval_id: approval.id });
      return;
    }
    try {
      await this.deps.notifier.notify({
        approval_id: approval.id,
        token,
        execution_id: exec.id,
        workflow_id: exec.workflow_id,
        node_id: nodeId,
        kind: approval.kind,
        reason: approval.reason,
        request: approval.request,
        expires_at: approval.expires_at.toISOString(),
      });
    } catch (err) {
      this.deps.logger.warn('approval notification failed', { approval_id: approval.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async audit(actor: string, action: string, resourceType: string, resourceId: string | null, outcome: 'success' | 'failure' | 'denied', details: Record<string, unknown>, exec?: ExecutionRow): Promise<void> {
    try {
      await this.deps.audit.append({ actor, action, resource_type: resourceType, resource_id: resourceId, outcome, details, trace_id: exec?.trace_id ?? null, execution_id: exec?.id ?? null });
    } catch (err) {
      // Audit failures must be visible but must not corrupt orchestration state.
      this.deps.logger.error('audit append failed', { action, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

export type { NodeRunPhase };
