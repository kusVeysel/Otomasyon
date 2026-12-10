import type pg from 'pg';
import type { StoredCredential, CredentialStore } from '@otonom/vault';
import { buildAuditRecord, chainHash, EngineError, type AuditEvent, type AuditRecord, type AuditSink, type ErrorInfo } from '@otonom/shared';
import { withTransaction, type Queryable } from './db.js';
import type { ExecutionStatus, NodeRunStatus } from './state-machine.js';
import type { WorkflowDefinition } from './workflow-schema.js';

// ---- Row types -----------------------------------------------------------------------------

export interface WorkflowRow {
  id: string;
  version: number;
  name: string;
  description: string | null;
  definition: WorkflowDefinition;
  enabled: boolean;
  created_by: string;
  created_at: Date;
}

export type TriggerType = 'webhook' | 'manual' | 'subworkflow' | 'schedule';

export interface ExecutionRow {
  id: string;
  workflow_id: string;
  workflow_version: number;
  trace_id: string;
  idempotency_key: string;
  status: ExecutionStatus;
  trigger_type: TriggerType;
  trigger_payload: unknown;
  result: unknown;
  error: (ErrorInfo & { compensation_failures?: unknown[] }) | null;
  compensation_target: 'FAILED' | 'CANCELLED' | null;
  parent_execution_id: string | null;
  parent_node_run_id: string | null;
  depth: number;
  started_by: string;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  updated_at: Date;
}

export type NodeRunPhase = 'main' | 'fallback' | 'compensation';

export interface NodeRunRow {
  id: string;
  execution_id: string;
  node_id: string;
  run_key: string;
  phase: NodeRunPhase;
  for_node_id: string | null;
  node_type: string;
  status: NodeRunStatus;
  attempt: number;
  continued_on_error: boolean;
  recovered_by_fallback: boolean;
  input: unknown;
  output: unknown;
  error: ErrorInfo | null;
  agent_state: unknown;
  child_execution_id: string | null;
  next_attempt_at: Date | null;
  queued_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  updated_at: Date;
}

export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';

export interface ApprovalRow {
  id: string;
  execution_id: string;
  node_run_id: string;
  kind: 'agent_action' | 'node_gate';
  reason: string;
  status: ApprovalStatus;
  request: Record<string, unknown>;
  decision_comment: string | null;
  decided_by: string | null;
  created_at: Date;
  expires_at: Date;
  decided_at: Date | null;
}

export type Role = 'admin' | 'editor' | 'operator' | 'approver' | 'viewer';

export interface ApiTokenRow {
  id: string;
  name: string;
  role: Role;
  created_by: string;
  created_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
}

const json = (v: unknown): string | null => (v === undefined ? null : JSON.stringify(v));

type ColumnKind = 'plain' | 'json';

/** Builds a parameterised `SET` clause from a whitelisted patch object. */
function buildSet(patch: Record<string, unknown>, columns: Record<string, ColumnKind>, startIndex: number): { sql: string; values: unknown[] } {
  const parts: string[] = [];
  const values: unknown[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const kind = columns[key];
    if (!kind) throw new EngineError('INTERNAL_ERROR', `Column ${key} is not updatable`);
    values.push(kind === 'json' ? json(value) : value);
    parts.push(`${key} = $${startIndex + values.length - 1}${kind === 'json' ? '::jsonb' : ''}`);
  }
  return { sql: parts.join(', '), values };
}

// ---- Workflows ---------------------------------------------------------------------------------

const WF_COLS = 'id, version, name, description, definition, enabled, created_by, created_at';

export const workflows = {
  async nextVersion(client: pg.PoolClient, id: string): Promise<number> {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [id]);
    const { rows } = await client.query<{ v: number | null }>('SELECT max(version) AS v FROM workflows WHERE id = $1', [id]);
    return (rows[0]?.v ?? 0) + 1;
  },

  async insert(q: Queryable, row: Omit<WorkflowRow, 'created_at' | 'enabled'>): Promise<WorkflowRow> {
    const { rows } = await q.query<WorkflowRow>(
      `INSERT INTO workflows (id, version, name, description, definition, created_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING ${WF_COLS}`,
      [row.id, row.version, row.name, row.description, json(row.definition), row.created_by],
    );
    return rows[0] as WorkflowRow;
  },

  async latest(q: Queryable, id: string): Promise<WorkflowRow | null> {
    const { rows } = await q.query<WorkflowRow>(`SELECT ${WF_COLS} FROM workflows WHERE id = $1 ORDER BY version DESC LIMIT 1`, [id]);
    return rows[0] ?? null;
  },

  async version(q: Queryable, id: string, version: number): Promise<WorkflowRow | null> {
    const { rows } = await q.query<WorkflowRow>(`SELECT ${WF_COLS} FROM workflows WHERE id = $1 AND version = $2`, [id, version]);
    return rows[0] ?? null;
  },

  async list(q: Queryable, limit: number, offset: number): Promise<WorkflowRow[]> {
    const { rows } = await q.query<WorkflowRow>(
      `SELECT * FROM (SELECT DISTINCT ON (id) ${WF_COLS} FROM workflows ORDER BY id, version DESC) latest
       ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    return rows;
  },

  /** Latest versions of enabled workflows with a schedule trigger. */
  async listScheduled(q: Queryable): Promise<WorkflowRow[]> {
    const { rows } = await q.query<WorkflowRow>(
      `SELECT * FROM (SELECT DISTINCT ON (id) ${WF_COLS} FROM workflows ORDER BY id, version DESC) latest
       WHERE enabled AND definition->'trigger'->>'type' = 'schedule'`,
    );
    return rows;
  },

  async describeMany(q: Queryable, ids: string[]): Promise<WorkflowRow[]> {
    if (ids.length === 0) return [];
    const { rows } = await q.query<WorkflowRow>(
      `SELECT DISTINCT ON (id) ${WF_COLS} FROM workflows WHERE id = ANY($1::uuid[]) ORDER BY id, version DESC`,
      [ids],
    );
    return rows;
  },

  async setEnabled(q: Queryable, id: string, enabled: boolean): Promise<boolean> {
    const res = await q.query(
      `UPDATE workflows SET enabled = $2 WHERE id = $1 AND version = (SELECT max(version) FROM workflows WHERE id = $1)`,
      [id, enabled],
    );
    return (res.rowCount ?? 0) > 0;
  },
};

// ---- Executions --------------------------------------------------------------------------------

export interface NewExecution {
  id: string;
  workflow_id: string;
  workflow_version: number;
  trace_id: string;
  idempotency_key: string;
  trigger_type: TriggerType;
  trigger_payload: unknown;
  parent_execution_id: string | null;
  parent_node_run_id: string | null;
  depth: number;
  started_by: string;
}

const EXEC_UPDATABLE: Record<string, ColumnKind> = {
  status: 'plain',
  result: 'json',
  error: 'json',
  compensation_target: 'plain',
  started_at: 'plain',
  finished_at: 'plain',
};

export const executions = {
  /** Inserts unless (workflow_id, idempotency_key) exists; returns null on conflict. */
  async insertIfAbsent(q: Queryable, e: NewExecution): Promise<ExecutionRow | null> {
    const { rows } = await q.query<ExecutionRow>(
      `INSERT INTO workflow_executions
         (id, workflow_id, workflow_version, trace_id, idempotency_key, status, trigger_type, trigger_payload,
          parent_execution_id, parent_node_run_id, depth, started_by)
       VALUES ($1, $2, $3, $4, $5, 'PENDING', $6, $7::jsonb, $8, $9, $10, $11)
       ON CONFLICT ON CONSTRAINT uq_execution_idempotency DO NOTHING
       RETURNING *`,
      [
        e.id,
        e.workflow_id,
        e.workflow_version,
        e.trace_id,
        e.idempotency_key,
        e.trigger_type,
        json(e.trigger_payload),
        e.parent_execution_id,
        e.parent_node_run_id,
        e.depth,
        e.started_by,
      ],
    );
    return rows[0] ?? null;
  },

  async byIdempotencyKey(q: Queryable, workflowId: string, key: string): Promise<ExecutionRow | null> {
    const { rows } = await q.query<ExecutionRow>('SELECT * FROM workflow_executions WHERE workflow_id = $1 AND idempotency_key = $2', [workflowId, key]);
    return rows[0] ?? null;
  },

  async get(q: Queryable, id: string): Promise<ExecutionRow | null> {
    const { rows } = await q.query<ExecutionRow>('SELECT * FROM workflow_executions WHERE id = $1', [id]);
    return rows[0] ?? null;
  },

  /** Row lock serialising all scheduling decisions for one execution. */
  async lock(client: pg.PoolClient, id: string): Promise<ExecutionRow | null> {
    const { rows } = await client.query<ExecutionRow>('SELECT * FROM workflow_executions WHERE id = $1 FOR UPDATE', [id]);
    return rows[0] ?? null;
  },

  async update(q: Queryable, id: string, patch: Partial<Pick<ExecutionRow, 'status' | 'result' | 'error' | 'compensation_target' | 'started_at' | 'finished_at'>>): Promise<void> {
    const set = buildSet(patch, EXEC_UPDATABLE, 2);
    if (!set.sql) return;
    await q.query(`UPDATE workflow_executions SET ${set.sql}, updated_at = now() WHERE id = $1`, [id, ...set.values]);
  },

  async list(q: Queryable, filter: { workflow_id?: string | undefined; status?: string | undefined; limit: number; offset: number }): Promise<ExecutionRow[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    if (filter.workflow_id) {
      values.push(filter.workflow_id);
      where.push(`workflow_id = $${values.length}`);
    }
    if (filter.status) {
      values.push(filter.status);
      where.push(`status = $${values.length}`);
    }
    values.push(filter.limit, filter.offset);
    const { rows } = await q.query<ExecutionRow>(
      `SELECT * FROM workflow_executions ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY created_at DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );
    return rows;
  },

  async stalePending(q: Queryable, olderThanMs: number): Promise<ExecutionRow[]> {
    const { rows } = await q.query<ExecutionRow>(
      `SELECT * FROM workflow_executions WHERE status = 'PENDING' AND created_at < now() - ($1::double precision * interval '1 millisecond') LIMIT 500`,
      [olderThanMs],
    );
    return rows;
  },
};

// ---- Node runs ---------------------------------------------------------------------------------

export interface NewNodeRun {
  id: string;
  execution_id: string;
  node_id: string;
  run_key: string;
  phase: NodeRunPhase;
  for_node_id: string | null;
  node_type: string;
  status: NodeRunStatus;
  output?: unknown;
  input?: unknown;
  error?: ErrorInfo | null;
}

const NODE_UPDATABLE: Record<string, ColumnKind> = {
  status: 'plain',
  attempt: 'plain',
  continued_on_error: 'plain',
  recovered_by_fallback: 'plain',
  input: 'json',
  output: 'json',
  error: 'json',
  agent_state: 'json',
  child_execution_id: 'plain',
  next_attempt_at: 'plain',
  started_at: 'plain',
  finished_at: 'plain',
};

export type NodeRunPatch = Partial<
  Pick<
    NodeRunRow,
    | 'status'
    | 'attempt'
    | 'continued_on_error'
    | 'recovered_by_fallback'
    | 'input'
    | 'output'
    | 'error'
    | 'agent_state'
    | 'child_execution_id'
    | 'next_attempt_at'
    | 'started_at'
    | 'finished_at'
  >
>;

export const nodeRuns = {
  async insertIfAbsent(q: Queryable, n: NewNodeRun): Promise<NodeRunRow | null> {
    const terminal = n.status === 'SKIPPED' || n.status === 'CANCELLED' || n.status === 'COMPLETED' || n.status === 'FAILED';
    const { rows } = await q.query<NodeRunRow>(
      `INSERT INTO node_runs (id, execution_id, node_id, run_key, phase, for_node_id, node_type, status, input, output, error, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11::jsonb, ${terminal ? 'now()' : 'NULL'})
       ON CONFLICT ON CONSTRAINT uq_node_run_key DO NOTHING
       RETURNING *`,
      [n.id, n.execution_id, n.node_id, n.run_key, n.phase, n.for_node_id, n.node_type, n.status, json(n.input), json(n.output), json(n.error ?? null)],
    );
    return rows[0] ?? null;
  },

  async get(q: Queryable, id: string): Promise<NodeRunRow | null> {
    const { rows } = await q.query<NodeRunRow>('SELECT * FROM node_runs WHERE id = $1', [id]);
    return rows[0] ?? null;
  },

  async listForExecution(q: Queryable, executionId: string): Promise<NodeRunRow[]> {
    const { rows } = await q.query<NodeRunRow>('SELECT * FROM node_runs WHERE execution_id = $1 ORDER BY queued_at, run_key', [executionId]);
    return rows;
  },

  /**
   * Atomically claims a run for attempt `attempt`. Succeeds for a fresh/retrying run, or for a
   * redelivered job of the same attempt (at-least-once semantics after a worker crash).
   */
  async claim(q: Queryable, id: string, attempt: number): Promise<NodeRunRow | null> {
    const { rows } = await q.query<NodeRunRow>(
      `UPDATE node_runs
          SET status = 'RUNNING', attempt = $2, started_at = COALESCE(started_at, now()), next_attempt_at = NULL, updated_at = now()
        WHERE id = $1
          AND ((status IN ('QUEUED', 'RETRYING') AND attempt = $2 - 1) OR (status = 'RUNNING' AND attempt = $2))
        RETURNING *`,
      [id, attempt],
    );
    return rows[0] ?? null;
  },

  /** Claims a suspended run for resumption (approval decided / sub-workflow finished). */
  async claimSuspended(q: Queryable, id: string, from: NodeRunStatus): Promise<NodeRunRow | null> {
    const { rows } = await q.query<NodeRunRow>(
      `UPDATE node_runs SET status = 'RUNNING', updated_at = now() WHERE id = $1 AND status = $2 RETURNING *`,
      [id, from],
    );
    return rows[0] ?? null;
  },

  async update(q: Queryable, id: string, patch: NodeRunPatch): Promise<void> {
    const set = buildSet(patch, NODE_UPDATABLE, 2);
    if (!set.sql) return;
    await q.query(`UPDATE node_runs SET ${set.sql}, updated_at = now() WHERE id = $1`, [id, ...set.values]);
  },

  async cancelInFlight(q: Queryable, executionId: string, statuses: NodeRunStatus[]): Promise<number> {
    const res = await q.query(
      `UPDATE node_runs SET status = 'CANCELLED', finished_at = now(), updated_at = now()
        WHERE execution_id = $1 AND status = ANY($2::text[])`,
      [executionId, statuses],
    );
    return res.rowCount ?? 0;
  },

  async staleQueued(q: Queryable, olderThanMs: number): Promise<NodeRunRow[]> {
    const { rows } = await q.query<NodeRunRow>(
      `SELECT nr.* FROM node_runs nr JOIN workflow_executions e ON e.id = nr.execution_id
        WHERE nr.status = 'QUEUED' AND nr.queued_at < now() - ($1::double precision * interval '1 millisecond')
          AND e.status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
        LIMIT 500`,
      [olderThanMs],
    );
    return rows;
  },

  async staleRetrying(q: Queryable, graceMs: number): Promise<NodeRunRow[]> {
    const { rows } = await q.query<NodeRunRow>(
      `SELECT * FROM node_runs WHERE status = 'RETRYING' AND next_attempt_at < now() - ($1::double precision * interval '1 millisecond') LIMIT 500`,
      [graceMs],
    );
    return rows;
  },
};

// ---- Approvals ---------------------------------------------------------------------------------

const APPROVAL_COLS = 'id, execution_id, node_run_id, kind, reason, status, request, decision_comment, decided_by, created_at, expires_at, decided_at';

export const approvals = {
  async insert(
    q: Queryable,
    a: { id: string; execution_id: string; node_run_id: string; kind: ApprovalRow['kind']; reason: string; token_hash: Buffer; request: Record<string, unknown>; expires_at: Date },
  ): Promise<ApprovalRow> {
    const { rows } = await q.query<ApprovalRow>(
      `INSERT INTO approval_requests (id, execution_id, node_run_id, kind, reason, token_hash, status, request, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', $7::jsonb, $8) RETURNING ${APPROVAL_COLS}`,
      [a.id, a.execution_id, a.node_run_id, a.kind, a.reason, a.token_hash, json(a.request), a.expires_at],
    );
    return rows[0] as ApprovalRow;
  },

  async get(q: Queryable, id: string): Promise<ApprovalRow | null> {
    const { rows } = await q.query<ApprovalRow>(`SELECT ${APPROVAL_COLS} FROM approval_requests WHERE id = $1`, [id]);
    return rows[0] ?? null;
  },

  async list(q: Queryable, filter: { status?: ApprovalStatus | undefined; execution_id?: string | undefined; limit: number; offset: number }): Promise<ApprovalRow[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    if (filter.status) {
      values.push(filter.status);
      where.push(`status = $${values.length}`);
    }
    if (filter.execution_id) {
      values.push(filter.execution_id);
      where.push(`execution_id = $${values.length}`);
    }
    values.push(filter.limit, filter.offset);
    const { rows } = await q.query<ApprovalRow>(
      `SELECT ${APPROVAL_COLS} FROM approval_requests ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY created_at DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );
    return rows;
  },

  /** Single-use token check + decision in one atomic statement. */
  async decide(q: Queryable, id: string, tokenHash: Buffer, decision: 'APPROVED' | 'REJECTED', comment: string | null, decidedBy: string): Promise<ApprovalRow | null> {
    const { rows } = await q.query<ApprovalRow>(
      `UPDATE approval_requests
          SET status = $3, decision_comment = $4, decided_by = $5, decided_at = now()
        WHERE id = $1 AND token_hash = $2 AND status = 'PENDING' AND expires_at > now()
        RETURNING ${APPROVAL_COLS}`,
      [id, tokenHash, decision, comment, decidedBy],
    );
    return rows[0] ?? null;
  },

  async rotateToken(q: Queryable, id: string, tokenHash: Buffer): Promise<boolean> {
    const res = await q.query(`UPDATE approval_requests SET token_hash = $2 WHERE id = $1 AND status = 'PENDING' AND expires_at > now()`, [id, tokenHash]);
    return (res.rowCount ?? 0) > 0;
  },

  async expire(q: Queryable, id: string): Promise<ApprovalRow | null> {
    const { rows } = await q.query<ApprovalRow>(
      `UPDATE approval_requests SET status = 'EXPIRED', decided_at = now(), decided_by = 'system'
        WHERE id = $1 AND status = 'PENDING' AND expires_at <= now() RETURNING ${APPROVAL_COLS}`,
      [id],
    );
    return rows[0] ?? null;
  },

  async cancelPendingForExecution(q: Queryable, executionId: string): Promise<number> {
    const res = await q.query(
      `UPDATE approval_requests SET status = 'CANCELLED', decided_at = now(), decided_by = 'system'
        WHERE execution_id = $1 AND status = 'PENDING'`,
      [executionId],
    );
    return res.rowCount ?? 0;
  },
};

// ---- Credentials (vault storage port) ---------------------------------------------------------

export class PgCredentialStore implements CredentialStore {
  constructor(private readonly pool: pg.Pool) {}

  async insert(r: StoredCredential & { created_by: string }): Promise<void> {
    await this.pool.query(
      `INSERT INTO encrypted_credentials (id, name, type, ciphertext, wrapped_dek, iv, auth_tag, key_version, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [r.id, r.name, r.type, r.ciphertext, r.wrapped_dek, r.iv, r.auth_tag, r.key_version, r.created_by],
    );
  }

  async update(r: StoredCredential): Promise<void> {
    await this.pool.query(
      `UPDATE encrypted_credentials
          SET type = $2, ciphertext = $3, wrapped_dek = $4, iv = $5, auth_tag = $6, key_version = $7, updated_at = now()
        WHERE id = $1`,
      [r.id, r.type, r.ciphertext, r.wrapped_dek, r.iv, r.auth_tag, r.key_version],
    );
  }

  async findByName(name: string): Promise<StoredCredential | null> {
    const { rows } = await this.pool.query<StoredCredential>(
      'SELECT id, name, type, ciphertext, wrapped_dek, iv, auth_tag, key_version FROM encrypted_credentials WHERE name = $1',
      [name],
    );
    return rows[0] ?? null;
  }

  async listAll(): Promise<StoredCredential[]> {
    const { rows } = await this.pool.query<StoredCredential>('SELECT id, name, type, ciphertext, wrapped_dek, iv, auth_tag, key_version FROM encrypted_credentials');
    return rows;
  }

  async listMetadata(): Promise<{ id: string; name: string; type: string; key_version: number; created_by: string; created_at: Date; updated_at: Date }[]> {
    const { rows } = await this.pool.query<{ id: string; name: string; type: string; key_version: number; created_by: string; created_at: Date; updated_at: Date }>(
      `SELECT id, name, type, key_version, created_by, created_at, updated_at FROM encrypted_credentials
        WHERE name NOT LIKE 'webhook:%' ORDER BY name`,
    );
    return rows;
  }

  async delete(name: string): Promise<boolean> {
    const res = await this.pool.query('DELETE FROM encrypted_credentials WHERE name = $1', [name]);
    return (res.rowCount ?? 0) > 0;
  }
}

// ---- Audit (append-only, hash chained) ---------------------------------------------------------

const AUDIT_LOCK_KEY = 7_419_220_002;

interface AuditDbRow {
  id: string;
  occurred_at: Date;
  actor: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  outcome: AuditRecord['outcome'];
  trace_id: string | null;
  execution_id: string | null;
  details: Record<string, unknown>;
  prev_hash: Buffer | null;
  hash: Buffer;
}

function rowToRecord(r: AuditDbRow): AuditRecord {
  return {
    actor: r.actor,
    action: r.action,
    resource_type: r.resource_type,
    resource_id: r.resource_id,
    outcome: r.outcome,
    details: r.details,
    trace_id: r.trace_id,
    execution_id: r.execution_id,
    occurred_at: r.occurred_at.toISOString(),
  };
}

export class PgAuditSink implements AuditSink {
  constructor(private readonly pool: pg.Pool) {}

  async append(event: AuditEvent): Promise<void> {
    const record = buildAuditRecord(event);
    await withTransaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [AUDIT_LOCK_KEY]);
      const { rows } = await client.query<{ hash: Buffer }>('SELECT hash FROM audit_logs ORDER BY id DESC LIMIT 1');
      const prev = rows[0]?.hash ?? null;
      const hash = chainHash(prev, record);
      await client.query(
        `INSERT INTO audit_logs (occurred_at, actor, action, resource_type, resource_id, outcome, trace_id, execution_id, details, prev_hash, hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)`,
        [record.occurred_at, record.actor, record.action, record.resource_type, record.resource_id, record.outcome, record.trace_id, record.execution_id, json(record.details), prev, hash],
      );
    });
  }

  async list(filter: { execution_id?: string | undefined; actor?: string | undefined; limit: number; before_id?: number | undefined }): Promise<(AuditRecord & { id: string; hash: string })[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    if (filter.execution_id) {
      values.push(filter.execution_id);
      where.push(`execution_id = $${values.length}`);
    }
    if (filter.actor) {
      values.push(filter.actor);
      where.push(`actor = $${values.length}`);
    }
    if (filter.before_id) {
      values.push(filter.before_id);
      where.push(`id < $${values.length}`);
    }
    values.push(filter.limit);
    const { rows } = await this.pool.query<AuditDbRow>(
      `SELECT * FROM audit_logs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT $${values.length}`,
      values,
    );
    return rows.map((r) => ({ id: String(r.id), hash: r.hash.toString('hex'), ...rowToRecord(r) }));
  }

  /** Recomputes the whole chain; returns the first broken row id, if any. */
  async verify(batchSize = 1_000): Promise<{ ok: boolean; checked: number; broken_at: string | null }> {
    let prev: Buffer | null = null;
    let lastId = 0;
    let checked = 0;
    for (;;) {
      const { rows }: { rows: AuditDbRow[] } = await this.pool.query<AuditDbRow>('SELECT * FROM audit_logs WHERE id > $1 ORDER BY id LIMIT $2', [lastId, batchSize]);
      if (rows.length === 0) break;
      for (const r of rows) {
        const expectedPrev = prev;
        const linkOk = expectedPrev === null ? r.prev_hash === null : r.prev_hash !== null && r.prev_hash.equals(expectedPrev);
        if (!linkOk || !chainHash(r.prev_hash, rowToRecord(r)).equals(r.hash)) return { ok: false, checked, broken_at: String(r.id) };
        prev = r.hash;
        lastId = Number(r.id);
        checked += 1;
      }
    }
    return { ok: true, checked, broken_at: null };
  }
}

// ---- API tokens --------------------------------------------------------------------------------

export const apiTokens = {
  async insert(q: Queryable, t: { id: string; name: string; token_hash: Buffer; role: Role; created_by: string; expires_at: Date | null }): Promise<void> {
    await q.query(
      `INSERT INTO api_tokens (id, name, token_hash, role, created_by, expires_at) VALUES ($1, $2, $3, $4, $5, $6)`,
      [t.id, t.name, t.token_hash, t.role, t.created_by, t.expires_at],
    );
  },

  async upsertBootstrap(q: Queryable, id: string, tokenHash: Buffer): Promise<void> {
    await q.query(
      `INSERT INTO api_tokens (id, name, token_hash, role, created_by) VALUES ($1, 'bootstrap-admin', $2, 'admin', 'system')
       ON CONFLICT (token_hash) DO NOTHING`,
      [id, tokenHash],
    );
  },

  async findActive(q: Queryable, tokenHash: Buffer): Promise<ApiTokenRow | null> {
    const { rows } = await q.query<ApiTokenRow>(
      `UPDATE api_tokens SET last_used_at = now()
        WHERE token_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
        RETURNING id, name, role, created_by, created_at, expires_at, revoked_at, last_used_at`,
      [tokenHash],
    );
    return rows[0] ?? null;
  },

  async list(q: Queryable): Promise<ApiTokenRow[]> {
    const { rows } = await q.query<ApiTokenRow>('SELECT id, name, role, created_by, created_at, expires_at, revoked_at, last_used_at FROM api_tokens ORDER BY created_at DESC');
    return rows;
  },

  async revoke(q: Queryable, id: string): Promise<boolean> {
    const res = await q.query('UPDATE api_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [id]);
    return (res.rowCount ?? 0) > 0;
  },
};
