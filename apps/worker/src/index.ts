import { createLlmClient } from '@otonom/agent-runtime';
import {
  BullJobQueue,
  createPool,
  createRedis,
  DLQ_QUEUE,
  Engine,
  NODE_QUEUE,
  PgAuditSink,
  PgCredentialStore,
  PgFileStore,
  Scheduler,
  WebhookApprovalNotifier,
  type JobPayload,
} from '@otonom/orchestrator';
import { SandboxClient } from '@otonom/sandbox-protocol';
import { createLogger, newTraceId, runWithContext } from '@otonom/shared';
import { CredentialVault, loadKeyringFromEnv } from '@otonom/vault';
import { Worker, type Job } from 'bullmq';
import { loadWorkerConfig } from './config.js';
import { initTelemetry } from './telemetry.js';

const logger = createLogger({ service: 'orchestrator-worker' });

async function main(): Promise<void> {
  const shutdownTelemetry = initTelemetry('orchestrator-worker', logger);
  const config = loadWorkerConfig();

  const pool = createPool({ connectionString: config.databaseUrl, applicationName: 'orchestrator-worker', max: Math.max(4, config.concurrency + 2) });
  const redis = createRedis(config.redisUrl);
  const queue = new BullJobQueue(redis);
  const keyring = loadKeyringFromEnv();
  const vault = new CredentialVault(keyring, new PgCredentialStore(pool));
  const audit = new PgAuditSink(pool);

  // `engine` is referenced lazily by describeSubworkflows, which only runs after construction.
  const engineRef: { current: Engine | null } = { current: null };
  const engine = new Engine({
    pool,
    queue,
    audit,
    logger,
    services: {
      sandbox: new SandboxClient({ socketPath: config.sandboxSocketPath }),
      llm: createLlmClient({ provider: config.llm.provider, baseUrl: config.llm.baseUrl, defaultModel: config.llm.model, apiKey: config.llm.apiKey }),
      vault,
      egress: config.egress,
      files: new PgFileStore(pool),
      describeSubworkflows: (ids) => (engineRef.current as Engine).describeSubworkflows(ids),
      logger,
    },
    ...(config.approvalNotify
      ? { notifier: new WebhookApprovalNotifier(config.approvalNotify.url, config.approvalNotify.secret, config.egress, config.publicBaseUrl) }
      : {}),
    config: { maxSubworkflowDepth: config.maxSubworkflowDepth },
  });
  engineRef.current = engine;

  const worker = new Worker<JobPayload>(
    NODE_QUEUE,
    async (job: Job<JobPayload>) => {
      await engine.handleJob(job.data);
    },
    { connection: createRedis(config.redisUrl), concurrency: config.concurrency, lockDuration: 60_000, stalledInterval: 30_000, maxStalledCount: 2 },
  );

  // Dead-letter handling: once infrastructure retries are exhausted the job moves to the DLQ and the
  // affected execution is failed (with compensation) so it never hangs silently.
  worker.on('failed', (job, err) => {
    if (!job) return;
    const attempts = job.opts.attempts ?? 1;
    logger.warn('job attempt failed', { job_id: job.id, kind: job.data.kind, attempts_made: job.attemptsMade, error: err.message });
    if (job.attemptsMade < attempts) return;
    void runWithContext({ trace_id: job.data.trace_id ?? newTraceId() }, async () => {
      try {
        await queue.deadLetter({
          original_queue: NODE_QUEUE,
          original_job_id: job.id ?? null,
          job: job.data,
          failed_reason: err.message.slice(0, 2_000),
          attempts_made: job.attemptsMade,
          failed_at: new Date().toISOString(),
        });
        logger.error('job moved to dead-letter queue', { job_id: job.id, kind: job.data.kind, dlq: DLQ_QUEUE });
        await engine.failFromDeadLetter(job.data, err.message);
      } catch (dlqErr) {
        logger.fatal('failed to dead-letter job', { job_id: job.id, error: dlqErr instanceof Error ? dlqErr.message : String(dlqErr) });
      }
    });
  });
  worker.on('error', (err) => logger.error('worker error', { error: err.message }));

  const sweeper = setInterval(() => {
    void runWithContext({ trace_id: newTraceId() }, async () => {
      try {
        const { requeued } = await engine.sweep();
        if (requeued > 0) logger.warn('sweeper re-enqueued stale work', { requeued });
      } catch (err) {
        logger.error('sweeper failed', { error: err instanceof Error ? err.message : String(err) });
      }
    });
  }, config.sweepIntervalMs);

  // Cron-triggered workflows. Safe to run in every worker: each slot has a fixed idempotency key.
  const scheduler = new Scheduler({ pool, engine, logger });
  scheduler.start();

  logger.info('orchestrator worker started', { concurrency: config.concurrency, llm_provider: config.llm.provider, sandbox: config.sandboxSocketPath });

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.info('worker shutting down', { signal });
    clearInterval(sweeper);
    scheduler.stop();
    const force = setTimeout(() => process.exit(1), 30_000);
    force.unref();
    try {
      await worker.close();
      await queue.close();
      redis.disconnect();
      await pool.end();
      keyring.destroy();
      await shutdownTelemetry();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err: unknown) => {
  logger.fatal('worker failed to start', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
