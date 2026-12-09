import { randomBytes, randomUUID } from 'node:crypto';

/** W3C trace-context compatible 128-bit trace id (32 lowercase hex chars). */
export function newTraceId(): string {
  return randomBytes(16).toString('hex');
}

export function newId(): string {
  return randomUUID();
}

/** URL-safe, high-entropy opaque token (default 256 bits). */
export function newOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

const TRACE_RE = /^[0-9a-f]{32}$/;
export function isTraceId(value: string): boolean {
  return TRACE_RE.test(value) && value !== '0'.repeat(32);
}
