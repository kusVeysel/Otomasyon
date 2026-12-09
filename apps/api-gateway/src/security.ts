import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { EngineError } from '@otonom/shared';
import type { Role } from '@otonom/orchestrator';

// ---- HMAC-SHA256 webhook signatures ----------------------------------------------------------

export const SIGNATURE_HEADER = 'x-signature';
export const TIMESTAMP_HEADER = 'x-timestamp';

/** signature = hex(HMAC-SHA256(secret, `${timestamp}.${rawBody}`)), sent as `sha256=<hex>`. */
export function computeSignature(secret: string, timestamp: string, rawBody: Buffer): string {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
}

export function verifySignature(params: { secret: string; signatureHeader: string | undefined; timestampHeader: string | undefined; rawBody: Buffer; toleranceSeconds: number; nowMs?: number }): void {
  const { signatureHeader, timestampHeader } = params;
  if (!signatureHeader || !timestampHeader) throw new EngineError('VALIDATION_FAILED', 'Missing signature headers', { details: { status: 401 } });
  if (!/^\d{1,12}$/.test(timestampHeader)) throw new EngineError('VALIDATION_FAILED', 'Malformed timestamp', { details: { status: 401 } });
  const skew = Math.abs((params.nowMs ?? Date.now()) / 1000 - Number(timestampHeader));
  if (skew > params.toleranceSeconds) throw new EngineError('VALIDATION_FAILED', 'Signature timestamp outside tolerance window', { details: { status: 401 } });
  const m = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader.trim());
  if (!m?.[1]) throw new EngineError('VALIDATION_FAILED', 'Malformed signature', { details: { status: 401 } });
  const expected = Buffer.from(computeSignature(params.secret, timestampHeader, params.rawBody), 'hex');
  const provided = Buffer.from(m[1].toLowerCase(), 'hex');
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    throw new EngineError('VALIDATION_FAILED', 'Invalid signature', { details: { status: 401 } });
  }
}

// ---- Idempotency keys -------------------------------------------------------------------------

const IDEMPOTENCY_RE = /^[\x21-\x7e]{1,255}$/;

export function readIdempotencyKey(headers: Record<string, string | string[] | undefined>): string | undefined {
  const raw = headers['x-idempotency-key'] ?? headers['idempotency-key'];
  if (raw === undefined) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || !IDEMPOTENCY_RE.test(value)) {
    throw new EngineError('VALIDATION_FAILED', 'Idempotency key must be 1-255 printable ASCII characters', { details: { status: 400 } });
  }
  return value;
}

// ---- Rate limiting (fixed window, Redis) ------------------------------------------------------

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetMs: number;
}

export class RateLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly prefix = 'rl',
  ) {}

  async hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const k = `${this.prefix}:${key}`;
    const res = await this.redis.multi().incr(k).pexpire(k, windowMs, 'NX').pttl(k).exec();
    if (!res) throw new EngineError('INTERNAL_ERROR', 'Rate limiter transaction aborted');
    const count = Number(res[0]?.[1] ?? 0);
    const ttl = Number(res[2]?.[1] ?? windowMs);
    return { allowed: count <= limit, remaining: Math.max(0, limit - count), resetMs: ttl > 0 ? ttl : windowMs };
  }

  /** Records a webhook signature; returns the idempotency key it was first used with, if any. */
  async rememberSignature(signature: string, idempotencyKey: string, ttlSeconds: number): Promise<string | null> {
    const k = `${this.prefix}:sig:${signature}`;
    const set = await this.redis.set(k, idempotencyKey, 'EX', ttlSeconds, 'NX');
    if (set === 'OK') return null;
    return this.redis.get(k);
  }
}

// ---- RBAC ---------------------------------------------------------------------------------------

export type Permission =
  | 'workflows:read'
  | 'workflows:write'
  | 'executions:read'
  | 'executions:write'
  | 'approvals:read'
  | 'approvals:decide'
  | 'credentials:manage'
  | 'tokens:manage'
  | 'dlq:manage'
  | 'audit:read';

const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> = {
  admin: new Set<Permission>([
    'workflows:read',
    'workflows:write',
    'executions:read',
    'executions:write',
    'approvals:read',
    'approvals:decide',
    'credentials:manage',
    'tokens:manage',
    'dlq:manage',
    'audit:read',
  ]),
  editor: new Set<Permission>(['workflows:read', 'workflows:write', 'executions:read']),
  operator: new Set<Permission>(['workflows:read', 'executions:read', 'executions:write']),
  approver: new Set<Permission>(['workflows:read', 'executions:read', 'approvals:read', 'approvals:decide']),
  viewer: new Set<Permission>(['workflows:read', 'executions:read']),
};

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

export interface Principal {
  id: string;
  name: string;
  role: Role;
}
