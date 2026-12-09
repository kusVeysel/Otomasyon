import { createLogger, envInt, envList, envString } from '@otonom/shared';
import { startSandboxServer } from './server.js';

const logger = createLogger({ service: 'sandbox-runner' });

const defaultSocket = process.platform === 'win32' ? '\\\\.\\pipe\\otonom-sandbox' : '/run/sandbox/sandbox.sock';

async function main(): Promise<void> {
  const server = await startSandboxServer(
    {
      socketPath: envString('SANDBOX_SOCKET_PATH', defaultSocket),
      maxConcurrency: envInt('SANDBOX_MAX_CONCURRENCY', 4, { min: 1, max: 256 }),
      defaultMemoryMb: envInt('SANDBOX_MEMORY_MB', 128, { min: 16, max: 4096 }),
      egressAllowlist: envList('SANDBOX_EGRESS_ALLOWLIST'),
    },
    logger,
  );
  logger.info('sandbox runner listening', { socket: server.address() });

  const shutdown = (signal: string): void => {
    logger.info('sandbox runner shutting down', { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err: unknown) => {
  logger.fatal('sandbox runner failed to start', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
