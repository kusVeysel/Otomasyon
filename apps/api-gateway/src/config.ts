import { envBool, envInt, envOptional, envString } from '@otonom/shared';

export interface GatewayConfig {
  host: string;
  port: number;
  databaseUrl: string;
  redisUrl: string;
  runMigrations: boolean;
  migrationsDir: string;
  bootstrapAdminToken: string | undefined;
  trustProxy: boolean;
  publicBaseUrl: string;
  bodyLimitBytes: number;
  /** Days an uploaded file (📎 Dosya seç) stays usable before it is deleted. */
  fileRetentionDays: number;
  signatureToleranceSeconds: number;
  rateLimit: { windowMs: number; perIp: number; perToken: number; perWebhook: number };
}

export function loadGatewayConfig(): GatewayConfig {
  const port = envInt('GATEWAY_PORT', 8080, { min: 1, max: 65_535 });
  const bootstrap = envOptional('BOOTSTRAP_ADMIN_TOKEN');
  if (bootstrap !== undefined && bootstrap.length < 32) throw new Error('BOOTSTRAP_ADMIN_TOKEN must be at least 32 characters');
  // The .env.example placeholder is public (and long enough to pass the length check): never accept it.
  if (bootstrap !== undefined && /CHANGE_ME/i.test(bootstrap)) throw new Error('BOOTSTRAP_ADMIN_TOKEN still has the .env.example placeholder; generate a random value');
  for (const name of ['DATABASE_URL', 'REDIS_URL'] as const) {
    if (/CHANGE_ME/i.test(process.env[name] ?? '')) throw new Error(`${name} contains a .env.example placeholder password; set POSTGRES_PASSWORD / REDIS_PASSWORD to random values`);
  }
  return {
    host: envString('GATEWAY_HOST', '0.0.0.0'),
    port,
    databaseUrl: envString('DATABASE_URL'),
    redisUrl: envString('REDIS_URL'),
    runMigrations: envBool('RUN_MIGRATIONS', true),
    migrationsDir: envString('MIGRATIONS_DIR', 'migrations'),
    bootstrapAdminToken: bootstrap,
    trustProxy: envBool('TRUST_PROXY', false),
    publicBaseUrl: envString('PUBLIC_BASE_URL', `http://localhost:${port}`),
    bodyLimitBytes: envInt('GATEWAY_BODY_LIMIT_BYTES', 1_048_576, { min: 1_024, max: 16 * 1_048_576 }),
    fileRetentionDays: envInt('FILE_RETENTION_DAYS', 7, { min: 1, max: 365 }),
    signatureToleranceSeconds: envInt('WEBHOOK_SIGNATURE_TOLERANCE_S', 300, { min: 30, max: 3_600 }),
    rateLimit: {
      windowMs: envInt('RATE_LIMIT_WINDOW_MS', 60_000, { min: 1_000 }),
      perIp: envInt('RATE_LIMIT_PER_IP', 300, { min: 1 }),
      perToken: envInt('RATE_LIMIT_PER_TOKEN', 600, { min: 1 }),
      perWebhook: envInt('RATE_LIMIT_PER_WEBHOOK', 120, { min: 1 }),
    },
  };
}
