import { describe, expect, it } from 'vitest';
import { assertTransition, canTransition, computeBackoffMs, deriveActiveStatus, isRetryableHttpStatus, shouldRetry } from '@otonom/orchestrator';

describe('execution state machine', () => {
  it('allows the specified lifecycle', () => {
    expect(canTransition('PENDING', 'RUNNING')).toBe(true);
    expect(canTransition('RUNNING', 'WAITING_APPROVAL')).toBe(true);
    expect(canTransition('RUNNING', 'RETRYING')).toBe(true);
    expect(canTransition('RUNNING', 'COMPENSATING')).toBe(true);
    expect(canTransition('COMPENSATING', 'FAILED')).toBe(true);
    expect(canTransition('WAITING_APPROVAL', 'RUNNING')).toBe(true);
  });

  it('forbids illegal transitions', () => {
    expect(canTransition('COMPLETED', 'RUNNING')).toBe(false);
    expect(canTransition('PENDING', 'COMPLETED')).toBe(false);
    expect(canTransition('COMPENSATING', 'COMPLETED')).toBe(false);
    expect(() => assertTransition('FAILED', 'RUNNING')).toThrow(/Illegal/);
  });

  it('derives the active sub-state from in-flight runs', () => {
    expect(deriveActiveStatus(['RUNNING', 'WAITING_APPROVAL'])).toBe('RUNNING');
    expect(deriveActiveStatus(['RETRYING', 'WAITING_APPROVAL'])).toBe('RETRYING');
    expect(deriveActiveStatus(['WAITING_APPROVAL'])).toBe('WAITING_APPROVAL');
  });
});

describe('retry policy', () => {
  const policy = { base_delay_ms: 1_000, max_delay_ms: 10_000, jitter_ms: 100, max_attempts: 4 };

  it('implements min(max_delay, base * 2^(attempt-1)) + jitter', () => {
    const noJitter = () => 0;
    expect(computeBackoffMs(policy, 1, noJitter)).toBe(1_000);
    expect(computeBackoffMs(policy, 2, noJitter)).toBe(2_000);
    expect(computeBackoffMs(policy, 3, noJitter)).toBe(4_000);
    expect(computeBackoffMs(policy, 5, noJitter)).toBe(10_000);
    expect(computeBackoffMs(policy, 1, () => 100)).toBe(1_100);
    for (let i = 0; i < 50; i += 1) {
      const d = computeBackoffMs(policy, 2);
      expect(d).toBeGreaterThanOrEqual(2_000);
      expect(d).toBeLessThanOrEqual(2_100);
    }
  });

  it('retries only retryable errors within max_attempts', () => {
    const retryable = { code: 'UPSTREAM_TIMEOUT' as const, message: '', retryable: true, details: {} };
    expect(shouldRetry(retryable, 3, policy)).toBe(true);
    expect(shouldRetry(retryable, 4, policy)).toBe(false);
    expect(shouldRetry({ ...retryable, retryable: false }, 1, policy)).toBe(false);
  });

  it('classifies transient HTTP statuses', () => {
    for (const s of [408, 429, 502, 503, 504]) expect(isRetryableHttpStatus(s)).toBe(true);
    for (const s of [400, 401, 404, 500]) expect(isRetryableHttpStatus(s)).toBe(false);
  });
});
