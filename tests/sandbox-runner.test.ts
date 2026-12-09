import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, SandboxClient, type ExecuteNodeRequest } from '@otonom/sandbox-protocol';
import { createLogger, newId } from '@otonom/shared';
import { runIsolated } from '../apps/sandbox-runner/src/runner.js';
import { startSandboxServer } from '../apps/sandbox-runner/src/server.js';

// The executor must be the compiled single-file CommonJS artefact (permission model restricts reads to it).
const executorPath = fileURLToPath(new URL('../apps/sandbox-runner/dist/executor.cjs', import.meta.url));
const logger = createLogger({ service: 'test', level: 'fatal' });
const config = { defaultMemoryMb: 64, egressAllowlist: [], executorPath };

const request = (code: string, extra: Partial<ExecuteNodeRequest['limits']> = {}, timeout = 2_000): ExecuteNodeRequest => ({
  protocol_version: PROTOCOL_VERSION,
  type: 'EXECUTE_NODE',
  request_id: newId(),
  timeout_ms: timeout,
  limits: { max_output_bytes: 4_096, allow_network: false, ...extra },
  node: { type: 'code', code, input: { a: 2, b: 5 }, injected_secrets: { TOKEN: 'secret-token-value' } },
});

describe.skipIf(!existsSync(executorPath))('sandbox runner (real isolated child process)', () => {
  beforeAll(() => {
    expect(existsSync(executorPath)).toBe(true);
  });

  it('executes code with input and injected secrets', async () => {
    const r = await runIsolated(request('return { sum: input.a + input.b, has: typeof secrets.TOKEN };'), config, logger);
    expect(r.status).toBe('ok');
    expect(r.output).toEqual({ sum: 7, has: 'string' });
    expect(r.metrics.peak_memory_kb).toBeGreaterThan(0);
  });

  it('exposes no host capabilities', async () => {
    const r = await runIsolated(request('return [typeof require, typeof process, typeof fetch, typeof setTimeout, typeof Buffer];'), config, logger);
    expect(r.output).toEqual(['undefined', 'undefined', 'undefined', 'undefined', 'undefined']);
  });

  it('blocks constructor-based escapes (code generation disabled)', async () => {
    const r = await runIsolated(request('return this.constructor.constructor("return process")().pid;'), config, logger);
    expect(r.status).toBe('error');
    expect(r.error?.code).toBe('SANDBOX_CODE_ERROR');
    expect(r.error?.message).toMatch(/Code generation from strings disallowed/);
  });

  it('blocks __proto__ access', async () => {
    const r = await runIsolated(request('return ({}).__proto__;'), config, logger);
    expect(r.error?.code).toBe('SANDBOX_CODE_ERROR');
  });

  it('SIGKILLs infinite loops at timeout_ms', async () => {
    const started = Date.now();
    const r = await runIsolated(request('while (true) {}', {}, 800), config, logger);
    expect(r.error?.code).toBe('SANDBOX_TIMEOUT');
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('truncates oversized output with OUTPUT_LIMIT_EXCEEDED', async () => {
    const r = await runIsolated(request('return "x".repeat(10000);'), config, logger);
    expect(r.error?.code).toBe('OUTPUT_LIMIT_EXCEEDED');
  });

  it('reports user exceptions without host stack traces', async () => {
    const r = await runIsolated(request('throw new Error("boom")'), config, logger);
    expect(r.error).toMatchObject({ code: 'SANDBOX_CODE_ERROR', message: 'boom', retryable: false });
  });

  it('serves requests over the socket protocol end-to-end', async () => {
    const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\otonom-test-${process.pid}` : `/tmp/otonom-test-${process.pid}.sock`;
    const server = await startSandboxServer({ ...config, socketPath, maxConcurrency: 2 }, logger);
    try {
      const client = new SandboxClient({ socketPath });
      const r = await client.execute(request('return input.a * input.b;'));
      expect(r).toMatchObject({ type: 'NODE_RESULT', status: 'ok', output: 10 });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
