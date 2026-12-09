import { envBool, envInt, envList, envOptional, envString } from '@otonom/shared';

export interface WorkerConfig {
  databaseUrl: string;
  redisUrl: string;
  concurrency: number;
  sandboxSocketPath: string;
  llm: { provider: 'ollama' | 'openai_compatible'; baseUrl: string; model: string; apiKey: string | undefined };
  egress: { allowlist: string[]; allowPrivateNetworks: boolean; maxResponseBytes: number };
  approvalNotify: { url: string; secret: string } | null;
  publicBaseUrl: string | undefined;
  sweepIntervalMs: number;
  maxSubworkflowDepth: number;
}

export function loadWorkerConfig(): WorkerConfig {
  const provider = envString('LLM_PROVIDER', 'ollama');
  if (provider !== 'ollama' && provider !== 'openai_compatible') throw new Error('LLM_PROVIDER must be "ollama" or "openai_compatible"');
  const notifyUrl = envOptional('APPROVAL_NOTIFY_URL');
  return {
    databaseUrl: envString('DATABASE_URL'),
    redisUrl: envString('REDIS_URL'),
    concurrency: envInt('WORKER_CONCURRENCY', 8, { min: 1, max: 256 }),
    sandboxSocketPath: envString('SANDBOX_SOCKET_PATH', process.platform === 'win32' ? '\\\\.\\pipe\\otonom-sandbox' : '/run/sandbox/sandbox.sock'),
    llm: {
      provider,
      baseUrl: envString('LLM_BASE_URL', provider === 'ollama' ? 'http://localhost:11434' : 'http://localhost:8000/v1'),
      model: envString('LLM_MODEL', 'llama3.1:8b'),
      apiKey: envOptional('LLM_API_KEY'),
    },
    egress: {
      allowlist: envList('HTTP_EGRESS_ALLOWLIST'),
      allowPrivateNetworks: envBool('HTTP_ALLOW_PRIVATE_NETWORKS', false),
      maxResponseBytes: envInt('HTTP_MAX_RESPONSE_BYTES', 5 * 1024 * 1024, { min: 1024, max: 64 * 1024 * 1024 }),
    },
    approvalNotify: notifyUrl ? { url: notifyUrl, secret: envString('APPROVAL_NOTIFY_SECRET') } : null,
    publicBaseUrl: envOptional('PUBLIC_BASE_URL'),
    sweepIntervalMs: envInt('SWEEP_INTERVAL_MS', 60_000, { min: 5_000 }),
    maxSubworkflowDepth: envInt('MAX_SUBWORKFLOW_DEPTH', 5, { min: 1, max: 16 }),
  };
}
