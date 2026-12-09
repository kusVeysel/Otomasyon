import { connect, type Socket } from 'node:net';
import { EngineError } from '@otonom/shared';
import { encodeFrame, FrameDecoder } from './framing.js';
import { NodeResultSchema, PROTOCOL_LIMITS, type ExecuteNodeRequest, type NodeResult } from './messages.js';

export interface SandboxClientOptions {
  /** Unix domain socket path (or `\\.\pipe\name` on Windows). */
  socketPath: string;
  /** Extra grace period on top of the request timeout before the client gives up on the runner. */
  graceMs?: number;
  connectTimeoutMs?: number;
}

/**
 * Worker-side client. Each request uses its own short-lived connection, which keeps the protocol
 * stateless and means a misbehaving execution can never poison a shared channel.
 */
export class SandboxClient {
  constructor(private readonly options: SandboxClientOptions) {}

  execute(request: ExecuteNodeRequest): Promise<NodeResult> {
    const grace = this.options.graceMs ?? 2_000;
    const maxFrame = request.limits.max_output_bytes + PROTOCOL_LIMITS.frameOverheadBytes;

    return new Promise<NodeResult>((resolve, reject) => {
      let settled = false;
      let socket: Socket | null = null;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        clearTimeout(connectTimer);
        socket?.destroy();
        fn();
      };

      const deadline = setTimeout(
        () => finish(() => reject(new EngineError('SANDBOX_TIMEOUT', `Sandbox did not answer within ${request.timeout_ms + grace}ms`, { retryable: false }))),
        request.timeout_ms + grace,
      );
      const connectTimer = setTimeout(
        () => finish(() => reject(new EngineError('SANDBOX_UNAVAILABLE', 'Timed out connecting to sandbox runner', { retryable: true }))),
        this.options.connectTimeoutMs ?? 5_000,
      );

      const decoder = new FrameDecoder(maxFrame);
      decoder.on('frame', (message) => {
        const parsed = NodeResultSchema.safeParse(message);
        if (!parsed.success || parsed.data.request_id !== request.request_id) {
          finish(() => reject(new EngineError('PROTOCOL_ERROR', 'Malformed NODE_RESULT from sandbox runner')));
          return;
        }
        finish(() => resolve(parsed.data));
      });
      decoder.on('oversize', (len) =>
        finish(() =>
          reject(new EngineError('OUTPUT_LIMIT_EXCEEDED', `Sandbox result frame of ${len} bytes exceeds limit`, { details: { limit_bytes: request.limits.max_output_bytes } })),
        ),
      );
      decoder.on('error', (err) => finish(() => reject(err)));

      socket = connect(this.options.socketPath);
      socket.on('connect', () => {
        clearTimeout(connectTimer);
        socket?.write(encodeFrame(request));
      });
      socket.on('data', (chunk: Buffer) => decoder.push(chunk));
      socket.on('error', (err: NodeJS.ErrnoException) =>
        finish(() =>
          reject(
            new EngineError('SANDBOX_UNAVAILABLE', `Sandbox runner connection failed: ${err.code ?? err.message}`, {
              retryable: true,
            }),
          ),
        ),
      );
      socket.on('close', () => finish(() => reject(new EngineError('SANDBOX_CRASHED', 'Sandbox runner closed the connection without a result', { retryable: true }))));
    });
  }
}
