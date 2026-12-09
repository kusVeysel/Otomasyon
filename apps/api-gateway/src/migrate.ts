import { resolve } from 'node:path';
import { createPool, runMigrations } from '@otonom/orchestrator';
import { createLogger, envString } from '@otonom/shared';

/** Standalone migration runner: `pnpm migrate` (uses DATABASE_URL and MIGRATIONS_DIR). */
const logger = createLogger({ service: 'migrate' });

async function main(): Promise<void> {
  const pool = createPool({ connectionString: envString('DATABASE_URL'), applicationName: 'migrate', max: 1 });
  try {
    const applied = await runMigrations(pool, resolve(envString('MIGRATIONS_DIR', 'migrations')), logger);
    logger.info('migrations complete', { applied });
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  logger.fatal('migration failed', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
