import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import {
  encodeFrame,
  errorResult,
  ExecuteNodeRequestSchema,
  FrameDecoder,
  PROTOCOL_LIMITS,
  type NodeResult,
} from '@otonom/sandbox-protocol';
import { runWithContext, newTraceId, type Logger } from '@otonom/shared';
import { runIsolated, type RunnerConfig } from './runner.js';

export interface ServerConfig extends RunnerConfig {
  socketPath: string;
  maxConcurrency: number;
}

const MAX_REQUEST_FRAME = PROTOCOL_LIMITS.maxInputBytes + PROTOCOL_LIMITS.maxCodeBytes + PROTOCOL_LIMITS.frameOverheadBytes;

/**
 * Listens on a Unix domain socket (named pipe on Windows). One request per connection; a bounded
 * number of executions run concurrently and excess requests are rejected as retryable SANDBOX_BUSY.
 */
export function startSandboxServer(config: ServerConfig, logger: Logger): Promise<Server> {
  let active = 0;

  const handle = (socket: Socket): void => {
    let handled = false;
    const decoder = new FrameDecoder(MAX_REQUEST_FRAME);
    const reply = (res: NodeResult): void => {
      if (!socket.destroyed) socket.end(encodeFrame(res));
    };
    socket.setTimeout(PROTOCOL_LIMITS.maxTimeoutMs + 10_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk: Buffer) => decoder.push(chunk));

    decoder.on('oversize', () => {
      reply(errorResult('unknown', { code: 'PROTOCOL_ERROR', message: 'Request frame too large', retryable: false, details: {} }));
    });
    decoder.on('error', (err) => reply(errorResult('unknown', err.toInfo())));
    decoder.on('frame', (message) => {
      if (handled) return;
      handled = true;
      const parsed = ExecuteNodeRequestSchema.safeParse(message);
      if (!parsed.success) {
        const reqId = typeof (message as { request_id?: unknown })?.request_id === 'string' ? String((message as { request_id: string }).request_id) : 'unknown';
        reply(
          errorResult(reqId, {
            code: 'PROTOCOL_ERROR',
            message: 'Invalid EXECUTE_NODE request',
            retryable: false,
            details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
          }),
        );
        return;
      }
      const request = parsed.data;
      if (active >= config.maxConcurrency) {
        reply(errorResult(request.request_id, { code: 'SANDBOX_BUSY', message: 'Sandbox runner at capacity', retryable: true, details: { max_concurrency: config.maxConcurrency } }));
        return;
      }
      active += 1;
      void runWithContext({ trace_id: newTraceId(), request_id: request.request_id }, async () => {
        try {
          logger.info('sandbox execution started', { timeout_ms: request.timeout_ms, allow_network: request.limits.allow_network });
          const res = await runIsolated(request, config, logger);
          logger.info('sandbox execution finished', { status: res.status, code: res.error?.code, duration_ms: res.metrics.duration_ms, peak_memory_kb: res.metrics.peak_memory_kb });
          reply(res);
        } finally {
          active -= 1;
        }
      });
    });
  };

  return new Promise((resolve, reject) => {
    const isPipe = config.socketPath.startsWith('\\\\.\\pipe\\');
    if (!isPipe && existsSync(config.socketPath)) unlinkSync(config.socketPath);
    const server = createServer({ allowHalfOpen: false }, handle);
    server.on('error', reject);
    server.listen(config.socketPath, () => {
      // Owner + group only: the worker shares the group via the IPC volume.
      if (!isPipe && process.platform !== 'win32') chmodSync(config.socketPath, 0o660);
      server.off('error', reject);
      resolve(server);
    });
  });
}
