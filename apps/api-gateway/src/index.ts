import { resolve } from 'node:path';
import { apiTokens, BullJobQueue, createPool, createRedis, Engine, PgAuditSink, PgCredentialStore, runMigrations } from '@otonom/orchestrator';
import { createLogger, newId, sha256 } from '@otonom/shared';
import { CredentialVault, loadKeyringFromEnv } from '@otonom/vault';
import { loadGatewayConfig } from './config.js';
import { buildServer } from './server.js';
import { initTelemetry } from './telemetry.js';

const logger = createLogger({ service: 'api-gateway' });

async function main(): Promise<void> {
  const shutdownTelemetry = initTelemetry('api-gateway', logger);
  const config = loadGatewayConfig();
  const pool = createPool({ connectionString: config.databaseUrl, applicationName: 'api-gateway', max: 20 });

  if (config.runMigrations) await runMigrations(pool, resolve(config.migrationsDir), logger);

  if (config.bootstrapAdminToken) {
    await apiTokens.upsertBootstrap(pool, newId(), sha256(config.bootstrapAdminToken));
    logger.warn('bootstrap admin token is active; create named tokens and unset BOOTSTRAP_ADMIN_TOKEN for production');
  }

  const redis = createRedis(config.redisUrl);
  const queue = new BullJobQueue(redis);
  const keyring = loadKeyringFromEnv();
  const credentialStore = new PgCredentialStore(pool);
  const vault = new CredentialVault(keyring, credentialStore);
  const audit = new PgAuditSink(pool);
  const engine = new Engine({ pool, queue, audit, logger });

  const app = buildServer({ config, pool, redis, engine, queue, vault, credentialStore, audit, logger });
  await app.listen({ host: config.host, port: config.port });
  logger.info('api gateway listening', { host: config.host, port: config.port });

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.info('gateway shutting down', { signal });
    const force = setTimeout(() => process.exit(1), 15_000);
    force.unref();
    try {
      await app.close();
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
  logger.fatal('gateway failed to start', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
