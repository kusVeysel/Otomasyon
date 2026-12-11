import { describe, expect, it } from 'vitest';
import { encodeFrame, FrameDecoder } from '@otonom/sandbox-protocol';
import { hostAllowed, isPrivateAddress } from '@otonom/orchestrator';
import { canonicalJson, chainHash, buildAuditRecord, Redactor, redact } from '@otonom/shared';
import { computeSignature, verifySignature } from '../apps/api-gateway/src/security.js';

describe('sandbox IPC framing (uint32be length prefix)', () => {
  it('encodes big-endian length prefixes and decodes across chunk boundaries', () => {
    const frame = encodeFrame({ hello: 'dünya' });
    expect(frame.readUInt32BE(0)).toBe(frame.length - 4);
    const got: unknown[] = [];
    const d = new FrameDecoder(1024);
    d.on('frame', (m) => got.push(m));
    const two = Buffer.concat([frame, encodeFrame([1, 2])]);
    for (let i = 0; i < two.length; i += 3) d.push(two.subarray(i, i + 3));
    expect(got).toEqual([{ hello: 'dünya' }, [1, 2]]);
  });

  it('rejects oversized frames before buffering the body', () => {
    const d = new FrameDecoder(10);
    let oversize = 0;
    d.on('oversize', (n) => (oversize = n));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(1_000_000, 0);
    d.push(header);
    expect(oversize).toBe(1_000_000);
  });
});

describe('webhook HMAC-SHA256', () => {
  const secret = 'top-secret-value';
  const body = Buffer.from('{"a":1}');
  const now = 1_800_000_000_000;
  const ts = String(now / 1000);
  const sig = `sha256=${computeSignature(secret, ts, body)}`;

  it('accepts a valid signature', () => {
    expect(() => verifySignature({ secret, signatureHeader: sig, timestampHeader: ts, rawBody: body, toleranceSeconds: 300, nowMs: now })).not.toThrow();
  });
  it('rejects tampered bodies, wrong secrets and stale timestamps', () => {
    expect(() => verifySignature({ secret, signatureHeader: sig, timestampHeader: ts, rawBody: Buffer.from('{"a":2}'), toleranceSeconds: 300, nowMs: now })).toThrow(/Invalid signature/);
    expect(() => verifySignature({ secret: 'other', signatureHeader: sig, timestampHeader: ts, rawBody: body, toleranceSeconds: 300, nowMs: now })).toThrow(/Invalid signature/);
    expect(() => verifySignature({ secret, signatureHeader: sig, timestampHeader: ts, rawBody: body, toleranceSeconds: 300, nowMs: now + 3_600_000 })).toThrow(/tolerance/);
    expect(() => verifySignature({ secret, signatureHeader: undefined, timestampHeader: ts, rawBody: body, toleranceSeconds: 300, nowMs: now })).toThrow(/Missing/);
  });
});

describe('egress controls', () => {
  it('flags private, loopback, link-local and metadata addresses', () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:10.0.0.1', '100.64.0.1']) expect(isPrivateAddress(a)).toBe(true);
    for (const a of ['1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) expect(isPrivateAddress(a)).toBe(false);
  });
  it('matches host allowlists exactly or by suffix', () => {
    expect(hostAllowed('api.github.com', ['*.github.com'])).toBe(true);
    expect(hostAllowed('evilgithub.com', ['*.github.com'])).toBe(false);
    expect(hostAllowed('example.com', [])).toBe(false);
    expect(hostAllowed('anything.io', ['*'])).toBe(true);
  });
});

describe('redaction & audit chain', () => {
  it('masks sensitive keys, PII patterns and registered secret literals', () => {
    const r = new Redactor();
    r.registerSecret('hunter2-super-secret');
    const out = r.redact({
      password: 'x',
      nested: { Authorization: 'Bearer abcdefghijklmnop' },
      note: 'mail ayse@example.com card 4111 1111 1111 1111 key hunter2-super-secret',
      count: 3,
    });
    expect(out.password).toBe('[REDACTED]');
    expect(out.nested.Authorization).toBe('[REDACTED]');
    expect(out.note).not.toContain('ayse@example.com');
    expect(out.note).not.toContain('4111 1111 1111 1111');
    expect(out.note).not.toContain('hunter2-super-secret');
    expect(out.count).toBe(3);
    expect(redact({ text: 'order 1234567890123' }).text).toBe('order 1234567890123');
  });

  it('produces deterministic canonical JSON and a tamper-evident chain', () => {
    expect(canonicalJson({ b: 1, a: [true, null, { d: 'x', c: 2 }] })).toBe('{"a":[true,null,{"c":2,"d":"x"}],"b":1}');
    const rec = buildAuditRecord({ actor: 'a', action: 'x', resource_type: 'r', resource_id: '1', outcome: 'success', details: {} }, new Date(0));
    const h1 = chainHash(null, rec);
    const h2 = chainHash(h1, rec);
    expect(h1.equals(h2)).toBe(false);
    expect(chainHash(null, { ...rec, actor: 'b' }).equals(h1)).toBe(false);
  });
});

describe('gateway config refuses public placeholder secrets', () => {
  const base = { DATABASE_URL: 'postgres://u:strong@h:5432/d', REDIS_URL: 'redis://:strong@h:6379/0' };
  const withEnv = async (env: Record<string, string>, fn: () => unknown): Promise<void> => {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
      await fn();
    } finally {
      for (const k of Object.keys(env)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  };

  it('rejects the .env.example admin token and passwords, accepts random values', async () => {
    const { loadGatewayConfig } = await import('../apps/api-gateway/src/config.js');
    await withEnv({ ...base, BOOTSTRAP_ADMIN_TOKEN: 'CHANGE_ME_at_least_32_characters_long_admin_token' }, () =>
      expect(() => loadGatewayConfig()).toThrow(/placeholder/));
    await withEnv({ ...base, DATABASE_URL: 'postgres://u:CHANGE_ME_postgres_password@h:5432/d', BOOTSTRAP_ADMIN_TOKEN: 'x'.repeat(43) }, () =>
      expect(() => loadGatewayConfig()).toThrow(/placeholder/));
    await withEnv({ ...base, BOOTSTRAP_ADMIN_TOKEN: 'k3J9vQ2mX7pL0aZ8rT5wY1nB6cD4eF2gH9iJ0kL3mN5' }, () =>
      expect(() => loadGatewayConfig()).not.toThrow());
  });
});
