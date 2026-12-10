import { isEngineError, newTraceId, runWithContext, type Logger } from '@otonom/shared';
import type { Queryable } from './db.js';
import type { Engine } from './engine.js';
import { workflows } from './repository.js';
import { dueSlots, parseCron } from './schedule.js';

/**
 * Starts executions for workflows with a `schedule` trigger. Every firing uses the idempotency key
 * `schedule:<minute ISO>`, so several workers (or a restart inside the same minute) can never start
 * the same slot twice. Missed slots are caught up for at most `catchUpMinutes`.
 */
export class Scheduler {
  private last: Date;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly deps: { pool: Queryable; engine: Pick<Engine, 'createExecution'>; logger: Logger },
    private readonly opts: { intervalMs?: number; catchUpMinutes?: number; now?: () => Date } = {},
  ) {
    this.last = new Date(this.now().getTime() - (this.opts.catchUpMinutes ?? 2) * 60_000);
  }

  private now(): Date {
    return this.opts.now ? this.opts.now() : new Date();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.opts.intervalMs ?? 20_000);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One scheduling pass; returns the number of executions created. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    const now = this.now();
    const from = this.last;
    let created = 0;
    try {
      const rows = await workflows.listScheduled(this.deps.pool);
      for (const wf of rows) {
        const schedule = wf.definition.trigger.schedule;
        if (!schedule) continue;
        let slots: Date[];
        try {
          slots = dueSlots(parseCron(schedule.cron), schedule.timezone, from, now, this.opts.catchUpMinutes ?? 2);
        } catch (err) {
          this.deps.logger.warn('invalid schedule skipped', { workflow_id: wf.id, error: err instanceof Error ? err.message : String(err) });
          continue;
        }
        for (const slot of slots) {
          await runWithContext({ trace_id: newTraceId() }, async () => {
            try {
              const res = await this.deps.engine.createExecution({
                workflowId: wf.id,
                triggerType: 'schedule',
                payload: schedule.payload ?? {},
                idempotencyKey: `schedule:${slot.toISOString()}`,
                actor: 'scheduler',
              });
              if (res.created) {
                created++;
                this.deps.logger.info('scheduled execution started', { workflow_id: wf.id, slot: slot.toISOString(), execution_id: res.execution.id });
              }
            } catch (err) {
              this.deps.logger.error('scheduled execution failed to start', {
                workflow_id: wf.id,
                slot: slot.toISOString(),
                error: isEngineError(err) ? err.message : err instanceof Error ? err.message : String(err),
              });
            }
          });
        }
      }
      this.last = now;
    } catch (err) {
      // Keep `last` so the next pass retries the same window.
      this.deps.logger.error('scheduler pass failed', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.running = false;
    }
    return created;
  }
}
