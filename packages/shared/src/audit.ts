import { canonicalJson, sha256 } from './canonical-json.js';
import { currentContext } from './context.js';
import { redact } from './redaction.js';

/** An append-only, hash-chained audit event. Persisted rows are immutable (enforced by DB triggers). */
export interface AuditEvent {
  actor: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  outcome: 'success' | 'failure' | 'denied';
  details: Record<string, unknown>;
  trace_id?: string | null;
  execution_id?: string | null;
}

export interface AuditRecord extends Required<Omit<AuditEvent, 'trace_id' | 'execution_id'>> {
  trace_id: string | null;
  execution_id: string | null;
  occurred_at: string;
}

export interface AuditSink {
  append(event: AuditEvent): Promise<void>;
}

/** Normalises an event: fills correlation ids from context and redacts details. */
export function buildAuditRecord(event: AuditEvent, now: Date = new Date()): AuditRecord {
  const ctx = currentContext();
  return {
    actor: event.actor,
    action: event.action,
    resource_type: event.resource_type,
    resource_id: event.resource_id,
    outcome: event.outcome,
    details: redact(event.details),
    trace_id: event.trace_id ?? ctx?.trace_id ?? null,
    execution_id: event.execution_id ?? ctx?.execution_id ?? null,
    occurred_at: now.toISOString(),
  };
}

/** hash_n = SHA-256(prev_hash || canonical_json(record)). A broken chain proves tampering. */
export function chainHash(prevHash: Buffer | null, record: AuditRecord): Buffer {
  const prev = prevHash ?? Buffer.alloc(32, 0);
  return sha256(Buffer.concat([prev, Buffer.from(canonicalJson(record), 'utf8')]));
}
