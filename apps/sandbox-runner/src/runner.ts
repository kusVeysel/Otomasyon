import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeFrame, errorResult, FrameDecoder, NodeResultSchema, PROTOCOL_LIMITS, type ExecuteNodeRequest, type NodeResult } from '@otonom/sandbox-protocol';
import { engineMetrics, redactString, type Logger } from '@otonom/shared';

export interface RunnerConfig {
  /** Default V8 heap cap per execution when the request does not specify one. */
  defaultMemoryMb: number;
  /** Hostnames user code may reach when a request sets allow_network (empty = deny all). */
  egressAllowlist: string[];
  executorPath?: string;
}

const MAX_STDERR_BYTES = 128 * 1024;

export function defaultExecutorPath(): string {
  return fileURLToPath(new URL('./executor.cjs', import.meta.url));
}

/** `--permission` is stable from Node 22.13 / 23.5; older 22.x lines need the experimental flag. */
export function permissionFlag(version: string = process.versions.node): string {
  const [major = 0, minor = 0] = version.split('.').map((n) => Number.parseInt(n, 10));
  if (major > 23 || (major === 23 && minor >= 5) || (major === 22 && minor >= 13)) return '--permission';
  return '--experimental-permission';
}

/**
 * Executes exactly one request in a fresh, hardened child process and enforces the hard limits
 * (SIGKILL on timeout, frame-size cap on output) from the outside.
 */
export function runIsolated(request: ExecuteNodeRequest, config: RunnerConfig, logger: Logger): Promise<NodeResult> {
  const executor = config.executorPath ?? defaultExecutorPath();
  const memoryMb = request.limits.max_memory_mb ?? config.defaultMemoryMb;
  const args = [
    permissionFlag(),
    `--allow-fs-read=${executor}`,
    '--disallow-code-generation-from-strings',
    '--disable-proto=throw',
    '--no-addons',
    `--max-old-space-size=${memoryMb}`,
    '--max-semi-space-size=16',
    '--stack-size=984',
    executor,
  ];
  if (request.limits.allow_network && config.egressAllowlist.length > 0) {
    args.push(`--egress-allow=${config.egressAllowlist.join(',')}`);
  }

  // Empty environment: user code must never observe host configuration or credentials.
  const env: NodeJS.ProcessEnv = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {};
  const startedAt = Date.now();

  return new Promise<NodeResult>((resolve) => {
    let settled = false;
    let stderrBytes = 0;
    const stderrChunks: Buffer[] = [];
    const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true, shell: false });

    const settle = (res: NodeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      engineMetrics.sandboxDuration.record(Date.now() - startedAt, { status: res.status, code: res.error?.code ?? 'OK' });
      if (stderrChunks.length > 0) {
        logger.debug('sandbox user output', { request_id: request.request_id, stderr: redactString(Buffer.concat(stderrChunks).toString('utf8')) });
      }
      resolve(res);
    };

    const metrics = (): NodeResult['metrics'] => ({ duration_ms: Date.now() - startedAt, peak_memory_kb: 0 });

    const killTimer = setTimeout(() => {
      child.kill('SIGKILL');
      settle(
        errorResult(
          request.request_id,
          { code: 'SANDBOX_TIMEOUT', message: `Execution exceeded ${request.timeout_ms}ms and was killed`, retryable: false, details: { timeout_ms: request.timeout_ms } },
          metrics(),
        ),
      );
    }, request.timeout_ms);

    const decoder = new FrameDecoder(request.limits.max_output_bytes + PROTOCOL_LIMITS.frameOverheadBytes);
    decoder.on('frame', (message) => {
      const parsed = NodeResultSchema.safeParse(message);
      if (!parsed.success) {
        settle(errorResult(request.request_id, { code: 'PROTOCOL_ERROR', message: 'Executor produced a malformed NODE_RESULT', retryable: false, details: {} }, metrics()));
        return;
      }
      settle({ ...parsed.data, request_id: request.request_id });
    });
    decoder.on('oversize', (declared) => {
      child.kill('SIGKILL');
      settle(
        errorResult(
          request.request_id,
          {
            code: 'OUTPUT_LIMIT_EXCEEDED',
            message: `Output frame of ${declared} bytes exceeds the ${request.limits.max_output_bytes}-byte limit`,
            retryable: false,
            details: { limit_bytes: request.limits.max_output_bytes, declared_bytes: declared },
          },
          metrics(),
        ),
      );
    });
    decoder.on('error', (err) => {
      child.kill('SIGKILL');
      settle(errorResult(request.request_id, err.toInfo(), metrics()));
    });

    child.stdout.on('data', (chunk: Buffer) => decoder.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      stderrBytes += chunk.length;
      stderrChunks.push(chunk.subarray(0, Math.max(0, MAX_STDERR_BYTES - (stderrBytes - chunk.length))));
    });
    child.on('error', (err) => {
      settle(errorResult(request.request_id, { code: 'SANDBOX_CRASHED', message: `Failed to spawn executor: ${err.message}`, retryable: true, details: {} }, metrics()));
    });
    child.on('exit', (code, signal) => {
      // Give the stdout pipe a tick to flush a final frame before declaring a crash.
      setImmediate(() =>
        settle(
          errorResult(
            request.request_id,
            {
              code: 'SANDBOX_CRASHED',
              message: `Executor exited without a result (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
              retryable: false,
              details: { exit_code: code, signal, hint: code === 134 || signal === 'SIGABRT' ? 'possible heap limit exceeded' : undefined },
            },
            metrics(),
          ),
        ),
      );
    });

    child.stdin.on('error', () => {
      /* executor may exit before reading everything; handled by the exit path */
    });
    child.stdin.end(encodeFrame(request));
  });
}
