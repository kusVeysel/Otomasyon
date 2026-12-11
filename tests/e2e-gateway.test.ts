/**
 * Gateway HTTP tests (real PostgreSQL via E2E_DATABASE_URL, Fastify inject, minimal Redis fake for
 * the rate limiter). Exercises authentication, RBAC, HMAC webhooks, idempotent responses,
 * approvals over HTTP and credential handling.
 */
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiTokens, createPool, Engine, jobIdFor, PgAuditSink, PgCredentialStore, PgFileStore, runMigrations, type BullJobQueue, type JobPayload, type JobQueue } from '@otonom/orchestrator';
import { SandboxClient } from '@otonom/sandbox-protocol';
import { createLogger, newId, sha256 } from '@otonom/shared';
import { CredentialVault, Keyring } from '@otonom/vault';
import { buildServer } from '../apps/api-gateway/src/server.js';
import { computeSignature } from '../apps/api-gateway/src/security.js';

const DB = process.env.E2E_DATABASE_URL;
const logger = createLogger({ service: 'e2e-gw', level: 'fatal' });

class FakeRedis {
  private readonly kv = new Map<string, string>();
  multi() {
    const ops: (() => [null, unknown])[] = [];
    const chain = {
      incr: (k: string) => {
        ops.push(() => {
          const v = Number(this.kv.get(k) ?? 0) + 1;
          this.kv.set(k, String(v));
          return [null, v];
        });
        return chain;
      },
      pexpire: () => {
        ops.push(() => [null, 1]);
        return chain;
      },
      pttl: () => {
        ops.push(() => [null, 60_000]);
        return chain;
      },
      exec: async () => ops.map((op) => op()),
    };
    return chain;
  }
  async set(k: string, v: string, ..._args: unknown[]) {
    if (this.kv.has(k)) return null;
    this.kv.set(k, v);
    return 'OK';
  }
  async get(k: string) {
    return this.kv.get(k) ?? null;
  }
  async ping() {
    return 'PONG';
  }
}

class SyncQueue implements JobQueue {
  engine: Engine | null = null;
  private readonly seen = new Set<string>();
  private chain: Promise<void> = Promise.resolve();
  async enqueue(job: JobPayload, delayMs = 0): Promise<void> {
    if (job.kind === 'approval_timeout' || this.seen.has(jobIdFor(job))) return;
    this.seen.add(jobIdFor(job));
    this.chain = this.chain.then(async () => {
      await new Promise((r) => setTimeout(r, Math.min(delayMs, 20)));
      await (this.engine as Engine).handleJob(job);
    });
  }
  /** Waits until no job is running and none was appended meanwhile. */
  async idle(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.chain;
      await current;
    } while (current !== this.chain);
  }
  async close(): Promise<void> {}
}

describe.skipIf(!DB)('api gateway (HTTP)', () => {
  let app: FastifyInstance;
  let pool: pg.Pool;
  let queue: SyncQueue;
  const admin = `admin-${randomBytes(24).toString('hex')}`;
  const viewer = `viewer-${randomBytes(24).toString('hex')}`;
  const auth = (t: string) => ({ authorization: `Bearer ${t}` });

  beforeAll(async () => {
    const c = new pg.Client({ connectionString: DB });
    await c.connect();
    await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await c.end();
    pool = createPool({ connectionString: DB as string, applicationName: 'e2e-gw', max: 10 });
    await runMigrations(pool, fileURLToPath(new URL('../migrations', import.meta.url)), logger);
    await apiTokens.upsertBootstrap(pool, newId(), sha256(admin));
    await apiTokens.insert(pool, { id: newId(), name: 'viewer', token_hash: sha256(viewer), role: 'viewer', created_by: 'test', expires_at: null });

    const store = new PgCredentialStore(pool);
    const vault = new CredentialVault(new Keyring([{ version: 1, key: randomBytes(32) }], 1), store);
    queue = new SyncQueue();
    const audit = new PgAuditSink(pool);
    const engine = new Engine({
      pool,
      queue,
      audit,
      logger,
      services: {
        sandbox: new SandboxClient({ socketPath: '\\\\.\\pipe\\unused' }),
        llm: { complete: async () => ({ content: '{}', model: 'none' }) },
        vault,
        egress: { allowlist: [], allowPrivateNetworks: false, maxResponseBytes: 1000 },
        files: new PgFileStore(pool),
        describeSubworkflows: async () => [],
        logger,
      },
    });
    queue.engine = engine;
    app = buildServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        databaseUrl: DB as string,
        redisUrl: 'redis://unused',
        runMigrations: false,
        migrationsDir: 'migrations',
        bootstrapAdminToken: undefined,
        trustProxy: false,
        publicBaseUrl: 'http://localhost:8080',
        bodyLimitBytes: 1_048_576,
        fileRetentionDays: 7,
        signatureToleranceSeconds: 300,
        rateLimit: { windowMs: 60_000, perIp: 10_000, perToken: 10_000, perWebhook: 10_000 },
      },
      pool,
      redis: new FakeRedis() as unknown as Redis,
      engine,
      queue: queue as unknown as BullJobQueue,
      vault,
      credentialStore: store,
      audit,
      logger,
    });
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it('requires authentication and enforces RBAC', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/workflows' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/workflows', headers: auth('x'.repeat(40)) })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/workflows', headers: auth(viewer) })).statusCode).toBe(200);
    const denied = await app.inject({ method: 'POST', url: '/v1/workflows', headers: auth(viewer), payload: {} });
    expect(denied.statusCode).toBe(403);
    expect(denied.headers['x-trace-id']).toMatch(/^[0-9a-f]{32}$/);
    expect(denied.headers['cache-control']).toBe('no-store');
  });

  it('rejects invalid workflows with precise issues and prototype-pollution payloads', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/workflows', headers: auth(admin), payload: { name: 'x', trigger: { type: 'manual' }, nodes: [{ id: 'a', type: 'transform', params: { output: 1 } }] } });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.details.issues[0].message).toMatch(/orphan/);
    const p = await app.inject({ method: 'POST', url: '/v1/workflows/validate', headers: { ...auth(admin), 'content-type': 'application/json' }, payload: '{"__proto__":{"polluted":true}}' });
    expect(p.statusCode).toBe(400);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('accepts signed webhooks, dedupes by idempotency key and rejects bad signatures', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/workflows',
      headers: auth(admin),
      payload: { name: 'hook', trigger: { type: 'webhook' }, nodes: [{ id: 'echo', type: 'transform', depends_on: ['$trigger'], params: { output: { got: '{{ $trigger.msg }}' } } }] },
    });
    expect(created.statusCode).toBe(201);
    const { workflow, webhook } = created.json();
    expect(webhook.secret).toBeTruthy();
    // The webhook secret is stored encrypted, never in plaintext.
    const raw = await pool.query("SELECT ciphertext FROM encrypted_credentials WHERE name = $1", [`webhook:${workflow.id}`]);
    expect(raw.rows[0].ciphertext.toString('utf8')).not.toContain(webhook.secret);

    const body = JSON.stringify({ msg: 'merhaba' });
    const ts = String(Math.floor(Date.now() / 1000));
    const headers = { 'content-type': 'application/json', 'x-timestamp': ts, 'x-signature': `sha256=${computeSignature(webhook.secret, ts, Buffer.from(body))}`, 'x-idempotency-key': 'evt-1' };

    const bad = await app.inject({ method: 'POST', url: `/v1/webhooks/${workflow.id}`, headers: { ...headers, 'x-signature': `sha256=${'0'.repeat(64)}` }, payload: body });
    expect(bad.statusCode).toBe(401);

    const first = await app.inject({ method: 'POST', url: `/v1/webhooks/${workflow.id}`, headers, payload: body });
    expect(first.statusCode).toBe(202);
    await queue.idle();
    const again = await app.inject({ method: 'POST', url: `/v1/webhooks/${workflow.id}`, headers, payload: body });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ execution_id: first.json().execution_id, status: 'COMPLETED', duplicate: true, result: { outputs: { echo: { got: 'merhaba' } } } });

    const replay = await app.inject({ method: 'POST', url: `/v1/webhooks/${workflow.id}`, headers: { ...headers, 'x-idempotency-key': 'evt-2' }, payload: body });
    expect(replay.statusCode).toBe(409);

    const detail = await app.inject({ method: 'GET', url: `/v1/executions/${first.json().execution_id}`, headers: auth(viewer) });
    expect(detail.json().node_runs[0]).toMatchObject({ node_id: 'echo', status: 'COMPLETED' });
  });

  it('stores uploaded PDFs/images and returns a dosya:// reference', async () => {
    const pdf = Buffer.from('%PDF-1.4\n% test\n').toString('base64');
    const denied = await app.inject({ method: 'POST', url: '/v1/files', headers: auth(viewer), payload: { name: 'a.pdf', data_base64: pdf } });
    expect(denied.statusCode).toBe(403);
    const ok = await app.inject({ method: 'POST', url: '/v1/files', headers: auth(admin), payload: { name: 'C:\\Users\\x\\Fatura Kasım.pdf', data_base64: `data:application/pdf;base64,${pdf}` } });
    expect(ok.statusCode).toBe(201);
    const file = ok.json().file as { id: string; name: string; mime: string; ref: string };
    expect(file.name).toBe('Fatura Kasım.pdf');
    expect(file.mime).toBe('application/pdf');
    expect(file.ref).toBe(`dosya://${file.id}/${encodeURIComponent('Fatura Kasım.pdf')}`);
    const stored = await new PgFileStore(pool).get(file.id);
    expect(stored?.content.toString('latin1').startsWith('%PDF-')).toBe(true);
    // Anything that is not a PDF or a supported image is refused, whatever its name says.
    const exe = await app.inject({ method: 'POST', url: '/v1/files', headers: auth(admin), payload: { name: 'x.pdf', data_base64: Buffer.from('MZ\x90\x00binary').toString('base64') } });
    expect(exe.statusCode).toBe(415);
    const junk = await app.inject({ method: 'POST', url: '/v1/files', headers: auth(admin), payload: { name: 'x.pdf', data_base64: 'not base64!!' } });
    expect(junk.statusCode).toBe(400);
  });

  it('drives a human approval over HTTP', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/workflows',
      headers: auth(admin),
      payload: { name: 'gate', trigger: { type: 'manual' }, nodes: [{ id: 'g', type: 'human_approval', depends_on: ['$trigger'], params: { message: 'ok?' } }] },
    });
    const wfId = created.json().workflow.id;
    const started = await app.inject({ method: 'POST', url: `/v1/workflows/${wfId}/executions`, headers: { ...auth(admin), 'idempotency-key': 'run-1' }, payload: { payload: {} } });
    expect(started.statusCode).toBe(202);
    await queue.idle();
    const list = await app.inject({ method: 'GET', url: '/v1/approvals?status=PENDING', headers: auth(admin) });
    const approval = list.json().items[0];
    expect(approval).toMatchObject({ status: 'PENDING', kind: 'node_gate' });
    expect(JSON.stringify(approval)).not.toContain('token_hash');

    expect((await app.inject({ method: 'POST', url: `/v1/approvals/${approval.id}/token`, headers: auth(viewer) })).statusCode).toBe(403);
    const tok = await app.inject({ method: 'POST', url: `/v1/approvals/${approval.id}/token`, headers: auth(admin) });
    const decision = await app.inject({ method: 'POST', url: `/v1/approvals/${approval.id}/decision`, headers: auth(admin), payload: { token: tok.json().token, decision: 'approve', comment: 'go' } });
    expect(decision.statusCode).toBe(200);
    const reuse = await app.inject({ method: 'POST', url: `/v1/approvals/${approval.id}/decision`, headers: auth(admin), payload: { token: tok.json().token, decision: 'approve' } });
    expect(reuse.statusCode).toBe(409);
    await queue.idle();
    const exec = await app.inject({ method: 'GET', url: `/v1/executions/${started.json().execution_id}`, headers: auth(viewer) });
    expect(exec.json().execution.status).toBe('COMPLETED');
  });

  it('manages credentials and tokens without ever returning secret material', async () => {
    const put = await app.inject({ method: 'PUT', url: '/v1/credentials/stripe_key', headers: auth(admin), payload: { type: 'api_key', value: 'sk_live_abcdefghijklmnop' } });
    expect(put.statusCode).toBe(200);
    expect((await app.inject({ method: 'PUT', url: '/v1/credentials/webhook:evil', headers: auth(admin), payload: { value: 'x' } })).statusCode).toBe(403);
    const list = await app.inject({ method: 'GET', url: '/v1/credentials', headers: auth(admin) });
    expect(list.body).not.toContain('sk_live_');
    expect(list.json().items.map((i: { name: string }) => i.name)).toContain('stripe_key');

    const tok = await app.inject({ method: 'POST', url: '/v1/tokens', headers: auth(admin), payload: { name: 'ci', role: 'operator', expires_in_days: 7 } });
    expect(tok.statusCode).toBe(201);
    const opToken = tok.json().token as string;
    expect((await app.inject({ method: 'GET', url: '/v1/executions', headers: auth(opToken) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/v1/credentials', headers: auth(opToken) })).statusCode).toBe(403);
    await app.inject({ method: 'DELETE', url: `/v1/tokens/${tok.json().id}`, headers: auth(admin) });
    expect((await app.inject({ method: 'GET', url: '/v1/executions', headers: auth(opToken) })).statusCode).toBe(401);

    const verify = await app.inject({ method: 'GET', url: '/v1/audit/verify', headers: auth(admin) });
    expect(verify.json()).toMatchObject({ ok: true });
  });
});
