import { ErrorInfoSchema } from '@otonom/shared';
import { z } from 'zod';

export const PROTOCOL_VERSION = '1.0' as const;

/** Hard upper bounds enforced by the runner regardless of what a request asks for. */
export const PROTOCOL_LIMITS = {
  maxTimeoutMs: 300_000,
  maxOutputBytes: 8 * 1024 * 1024,
  maxCodeBytes: 256 * 1024,
  maxInputBytes: 8 * 1024 * 1024,
  /** Envelope overhead tolerated on top of max_output_bytes when sizing frames. */
  frameOverheadBytes: 64 * 1024,
} as const;

export const SandboxNodeTypeSchema = z.enum(['code']);

export const ExecuteNodeRequestSchema = z
  .object({
    protocol_version: z.literal(PROTOCOL_VERSION),
    type: z.literal('EXECUTE_NODE'),
    request_id: z.string().min(1).max(128),
    timeout_ms: z.number().int().min(1).max(PROTOCOL_LIMITS.maxTimeoutMs),
    limits: z
      .object({
        max_output_bytes: z.number().int().min(1).max(PROTOCOL_LIMITS.maxOutputBytes),
        allow_network: z.boolean(),
        max_memory_mb: z.number().int().min(16).max(4096).optional(),
      })
      .strict(),
    node: z
      .object({
        type: SandboxNodeTypeSchema,
        code: z.string().max(PROTOCOL_LIMITS.maxCodeBytes),
        input: z.unknown(),
        injected_secrets: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/), z.string()),
      })
      .strict(),
  })
  .strict();

export const NodeResultSchema = z
  .object({
    protocol_version: z.literal(PROTOCOL_VERSION),
    type: z.literal('NODE_RESULT'),
    request_id: z.string().min(1).max(128),
    status: z.enum(['ok', 'error']),
    output: z.unknown(),
    metrics: z
      .object({
        duration_ms: z.number().nonnegative(),
        peak_memory_kb: z.number().nonnegative(),
      })
      .strict(),
    error: ErrorInfoSchema.nullable(),
  })
  .strict();

export type ExecuteNodeRequest = z.infer<typeof ExecuteNodeRequestSchema>;
export type NodeResult = z.infer<typeof NodeResultSchema>;

export const SandboxMessageSchema = z.discriminatedUnion('type', [ExecuteNodeRequestSchema, NodeResultSchema]);
export type SandboxMessage = ExecuteNodeRequest | NodeResult;

export function errorResult(
  requestId: string,
  error: NonNullable<NodeResult['error']>,
  metrics: NodeResult['metrics'] = { duration_ms: 0, peak_memory_kb: 0 },
): NodeResult {
  return { protocol_version: PROTOCOL_VERSION, type: 'NODE_RESULT', request_id: requestId, status: 'error', output: null, metrics, error };
}
