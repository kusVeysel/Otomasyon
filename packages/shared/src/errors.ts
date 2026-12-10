/**
 * Canonical error codes shared by every layer. Error envelopes always carry one of these codes.
 */
export const ErrorCodes = [
  'VALIDATION_FAILED',
  'WORKFLOW_INVALID',
  'EXPRESSION_INVALID',
  'EXPRESSION_RUNTIME_ERROR',
  'UPSTREAM_TIMEOUT',
  'UPSTREAM_HTTP_ERROR',
  'NETWORK_ERROR',
  'SMTP_ERROR',
  'EGRESS_DENIED',
  'SANDBOX_TIMEOUT',
  'SANDBOX_CRASHED',
  'SANDBOX_BUSY',
  'SANDBOX_UNAVAILABLE',
  'SANDBOX_CODE_ERROR',
  'OUTPUT_LIMIT_EXCEEDED',
  'PROTOCOL_ERROR',
  'SECRET_NOT_FOUND',
  'VAULT_ERROR',
  'AGENT_MAX_STEPS_EXCEEDED',
  'AGENT_SCHEMA_VIOLATION',
  'AGENT_TARGET_NOT_ALLOWED',
  'LLM_ERROR',
  'APPROVAL_REJECTED',
  'APPROVAL_EXPIRED',
  'SUBWORKFLOW_FAILED',
  'EXECUTION_CANCELLED',
  'NODE_TYPE_UNKNOWN',
  'INTERNAL_ERROR',
] as const;

export type ErrorCode = (typeof ErrorCodes)[number];

export interface ErrorInfo {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details: Record<string, unknown>;
}

/** Typed error used throughout the engine. Converts losslessly to an {@link ErrorInfo}. */
export class EngineError extends Error {
  public readonly code: ErrorCode;
  public readonly retryable: boolean;
  public readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, options: { retryable?: boolean; details?: Record<string, unknown>; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'EngineError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details ?? {};
  }

  toInfo(): ErrorInfo {
    return { code: this.code, message: this.message, retryable: this.retryable, details: this.details };
  }
}

export function isEngineError(value: unknown): value is EngineError {
  return value instanceof EngineError;
}

/** Normalises any thrown value into an {@link ErrorInfo} without leaking stack traces. */
export function toErrorInfo(err: unknown, fallbackCode: ErrorCode = 'INTERNAL_ERROR'): ErrorInfo {
  if (err instanceof EngineError) return err.toInfo();
  if (err instanceof Error) {
    return { code: fallbackCode, message: err.message, retryable: false, details: { name: err.name } };
  }
  return { code: fallbackCode, message: String(err), retryable: false, details: {} };
}
