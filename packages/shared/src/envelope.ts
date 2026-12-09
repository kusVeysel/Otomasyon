import { z } from 'zod';
import { ErrorCodes, type ErrorInfo } from './errors.js';

export const CONTRACT_VERSION = '1.0' as const;

export const ErrorInfoSchema = z
  .object({
    code: z.enum(ErrorCodes),
    message: z.string(),
    retryable: z.boolean(),
    details: z.record(z.string(), z.unknown()),
  })
  .strict();

export const EnvelopeMetaSchema = z
  .object({
    duration_ms: z.number().int().nonnegative(),
    attempt: z.number().int().positive(),
    sandboxed: z.boolean(),
    idempotency_key: z.string().min(1),
  })
  .strict();

const EnvelopeBase = z.object({
  contract_version: z.literal(CONTRACT_VERSION),
  trace_id: z.string().min(1),
  workflow_id: z.string().min(1),
  workflow_version: z.number().int().positive(),
  execution_id: z.string().min(1),
  node_id: z.string().min(1),
  node_run_id: z.string().min(1),
  timestamp: z.iso.datetime(),
  meta: EnvelopeMetaSchema,
});

export const OkEnvelopeSchema = EnvelopeBase.extend({
  status: z.literal('ok'),
  data: z.object({ payload: z.unknown() }).strict(),
  error: z.null(),
}).strict();

export const ErrorEnvelopeSchema = EnvelopeBase.extend({
  status: z.literal('error'),
  data: z.null(),
  error: ErrorInfoSchema,
}).strict();

export const NodeExecutionEnvelopeSchema = z.discriminatedUnion('status', [OkEnvelopeSchema, ErrorEnvelopeSchema]);

export type EnvelopeMeta = z.infer<typeof EnvelopeMetaSchema>;
export type OkEnvelope = z.infer<typeof OkEnvelopeSchema>;
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;
export type NodeExecutionEnvelope = OkEnvelope | ErrorEnvelope;

export interface EnvelopeIdentity {
  trace_id: string;
  workflow_id: string;
  workflow_version: number;
  execution_id: string;
  node_id: string;
  node_run_id: string;
}

export function okEnvelope(identity: EnvelopeIdentity, payload: unknown, meta: EnvelopeMeta): OkEnvelope {
  return {
    contract_version: CONTRACT_VERSION,
    ...identity,
    timestamp: new Date().toISOString(),
    status: 'ok',
    data: { payload },
    meta,
    error: null,
  };
}

export function errorEnvelope(identity: EnvelopeIdentity, error: ErrorInfo, meta: EnvelopeMeta): ErrorEnvelope {
  return {
    contract_version: CONTRACT_VERSION,
    ...identity,
    timestamp: new Date().toISOString(),
    status: 'error',
    data: null,
    error,
    meta,
  };
}
