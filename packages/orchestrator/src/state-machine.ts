import { randomInt } from 'node:crypto';
import { EngineError, type ErrorInfo } from '@otonom/shared';
import type { RetryPolicy } from './workflow-schema.js';

export const EXECUTION_STATUSES = ['PENDING', 'RUNNING', 'WAITING_APPROVAL', 'RETRYING', 'COMPENSATING', 'COMPLETED', 'FAILED', 'CANCELLED'] as const;
export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];

export const NODE_RUN_STATUSES = ['QUEUED', 'RUNNING', 'RETRYING', 'WAITING_APPROVAL', 'WAITING_SUBWORKFLOW', 'COMPLETED', 'FAILED', 'SKIPPED', 'CANCELLED'] as const;
export type NodeRunStatus = (typeof NODE_RUN_STATUSES)[number];

export const TERMINAL_EXECUTION: ReadonlySet<ExecutionStatus> = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
export const ACTIVE_EXECUTION: ReadonlySet<ExecutionStatus> = new Set(['RUNNING', 'WAITING_APPROVAL', 'RETRYING']);
export const TERMINAL_NODE_RUN: ReadonlySet<NodeRunStatus> = new Set(['COMPLETED', 'FAILED', 'SKIPPED', 'CANCELLED']);
export const IN_FLIGHT_NODE_RUN: ReadonlySet<NodeRunStatus> = new Set(['QUEUED', 'RUNNING', 'RETRYING', 'WAITING_APPROVAL', 'WAITING_SUBWORKFLOW']);

/**
 * PENDING -> RUNNING -> (WAITING_APPROVAL | RETRYING | COMPENSATING) -> (COMPLETED | FAILED | CANCELLED)
 * RUNNING / WAITING_APPROVAL / RETRYING are the "active" sub-states and may move between each other
 * as parallel branches pause, retry and resume.
 */
const TRANSITIONS: Readonly<Record<ExecutionStatus, readonly ExecutionStatus[]>> = {
  PENDING: ['RUNNING', 'FAILED', 'CANCELLED'],
  RUNNING: ['WAITING_APPROVAL', 'RETRYING', 'COMPENSATING', 'COMPLETED', 'FAILED', 'CANCELLED'],
  WAITING_APPROVAL: ['RUNNING', 'RETRYING', 'COMPENSATING', 'COMPLETED', 'FAILED', 'CANCELLED'],
  RETRYING: ['RUNNING', 'WAITING_APPROVAL', 'COMPENSATING', 'COMPLETED', 'FAILED', 'CANCELLED'],
  COMPENSATING: ['FAILED', 'CANCELLED'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

export function canTransition(from: ExecutionStatus, to: ExecutionStatus): boolean {
  return from === to || TRANSITIONS[from].includes(to);
}

export function assertTransition(from: ExecutionStatus, to: ExecutionStatus): void {
  if (!canTransition(from, to)) {
    throw new EngineError('INTERNAL_ERROR', `Illegal execution state transition ${from} -> ${to}`, { details: { from, to } });
  }
}

/**
 * Derives the active sub-state from the statuses of in-flight node runs: any branch making
 * progress means RUNNING; otherwise a pending retry beats a pending human decision.
 */
export function deriveActiveStatus(nodeStatuses: NodeRunStatus[]): ExecutionStatus {
  if (nodeStatuses.some((s) => s === 'RUNNING' || s === 'QUEUED' || s === 'WAITING_SUBWORKFLOW')) return 'RUNNING';
  if (nodeStatuses.includes('RETRYING')) return 'RETRYING';
  if (nodeStatuses.includes('WAITING_APPROVAL')) return 'WAITING_APPROVAL';
  return 'RUNNING';
}

// ---- Retry policy -------------------------------------------------------------------------

const RETRYABLE_HTTP = new Set([408, 429, 502, 503, 504]);

export function isRetryableHttpStatus(status: number): boolean {
  return RETRYABLE_HTTP.has(status);
}

/** delay = min(max_delay, base_delay * 2^(attempt - 1)) + random_jitter */
export function computeBackoffMs(policy: Pick<RetryPolicy, 'base_delay_ms' | 'max_delay_ms' | 'jitter_ms'>, attempt: number, random: (maxExclusive: number) => number = defaultRandom): number {
  if (!Number.isInteger(attempt) || attempt < 1) throw new EngineError('INTERNAL_ERROR', 'attempt must be a positive integer');
  const exponential = policy.base_delay_ms * 2 ** Math.min(attempt - 1, 40);
  const capped = Math.min(policy.max_delay_ms, exponential);
  const jitter = policy.jitter_ms > 0 ? random(policy.jitter_ms + 1) : 0;
  return Math.round(capped + jitter);
}

function defaultRandom(maxExclusive: number): number {
  return randomInt(0, Math.max(1, maxExclusive));
}

export function shouldRetry(error: ErrorInfo, attempt: number, policy: Pick<RetryPolicy, 'max_attempts'>): boolean {
  return error.retryable && attempt < policy.max_attempts;
}
