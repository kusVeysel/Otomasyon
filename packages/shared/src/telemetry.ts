import { metrics, trace, SpanStatusCode, type Attributes, type Span } from '@opentelemetry/api';
import { currentContext } from './context.js';

const TRACER_NAME = '@otonom/engine';

export function tracer() {
  return trace.getTracer(TRACER_NAME, '1.0.0');
}

export function meter() {
  return metrics.getMeter(TRACER_NAME, '1.0.0');
}

function correlationAttributes(): Attributes {
  const ctx = currentContext();
  if (!ctx) return {};
  const attrs: Attributes = { 'otonom.trace_id': ctx.trace_id };
  if (ctx.workflow_id) attrs['otonom.workflow_id'] = ctx.workflow_id;
  if (ctx.execution_id) attrs['otonom.execution_id'] = ctx.execution_id;
  if (ctx.node_id) attrs['otonom.node_id'] = ctx.node_id;
  if (ctx.node_run_id) attrs['otonom.node_run_id'] = ctx.node_run_id;
  return attrs;
}

/** Runs `fn` inside an active span carrying all correlation ids; records exceptions and status. */
export async function withSpan<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  return tracer().startActiveSpan(name, { attributes: { ...correlationAttributes(), ...attributes } }, async (span) => {
    try {
      const result = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err) {
      span.recordException(err instanceof Error ? err : new Error(String(err)));
      span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      span.end();
    }
  });
}

/** Lazily-created engine metrics (no-ops unless an SDK MeterProvider is registered). */
export const engineMetrics = {
  get executionsStarted() {
    return meter().createCounter('otonom_executions_started_total', { description: 'Workflow executions started' });
  },
  get executionsFinished() {
    return meter().createCounter('otonom_executions_finished_total', { description: 'Workflow executions finished by status' });
  },
  get nodeRuns() {
    return meter().createCounter('otonom_node_runs_total', { description: 'Node runs by type and status' });
  },
  get nodeDuration() {
    return meter().createHistogram('otonom_node_duration_ms', { description: 'Node run duration', unit: 'ms' });
  },
  get sandboxDuration() {
    return meter().createHistogram('otonom_sandbox_duration_ms', { description: 'Sandbox execution duration', unit: 'ms' });
  },
  get httpRequests() {
    return meter().createCounter('otonom_gateway_requests_total', { description: 'Gateway HTTP requests' });
  },
  get agentSteps() {
    return meter().createCounter('otonom_agent_steps_total', { description: 'Autonomous agent steps by action' });
  },
};
