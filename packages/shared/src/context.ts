import { AsyncLocalStorage } from 'node:async_hooks';

/** Correlation identifiers propagated across every layer, log line and span. */
export interface CorrelationContext {
  trace_id: string;
  workflow_id?: string;
  workflow_version?: number;
  execution_id?: string;
  node_id?: string;
  node_run_id?: string;
  request_id?: string;
  actor?: string;
}

const storage = new AsyncLocalStorage<CorrelationContext>();

export function runWithContext<T>(ctx: CorrelationContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/** Runs `fn` with the current context extended by `patch`. */
export function withContext<T>(patch: Partial<CorrelationContext>, fn: () => T): T {
  const current = storage.getStore();
  const merged: CorrelationContext = { ...(current ?? { trace_id: patch.trace_id ?? '' }), ...patch } as CorrelationContext;
  return storage.run(merged, fn);
}

export function currentContext(): CorrelationContext | undefined {
  return storage.getStore();
}
