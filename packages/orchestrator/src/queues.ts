import { Queue, type JobsOptions } from 'bullmq';
import { Redis, type RedisOptions } from 'ioredis';

export const NODE_QUEUE = 'otonom-nodes';
export const DLQ_QUEUE = 'otonom-dlq';

export type JobPayload =
  | { kind: 'start_execution'; execution_id: string; trace_id: string }
  | { kind: 'run_node'; execution_id: string; node_run_id: string; attempt: number; trace_id: string }
  | { kind: 'resume_node'; execution_id: string; node_run_id: string; trace_id: string; source: { type: 'approval'; approval_id: string } | { type: 'subworkflow'; child_execution_id: string } }
  | { kind: 'approval_timeout'; approval_id: string; trace_id: string };

export interface DeadLetter {
  original_queue: string;
  original_job_id: string | null;
  job: JobPayload;
  failed_reason: string;
  attempts_made: number;
  failed_at: string;
}

/** Infrastructure-level retries (DB/Redis hiccups). Node-level retries are scheduled explicitly. */
const INFRA_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 1_000 },
  removeOnComplete: true,
  removeOnFail: true,
};

export function createRedis(url: string, extra: RedisOptions = {}): Redis {
  return new Redis(url, { maxRetriesPerRequest: null, enableReadyCheck: true, lazyConnect: false, ...extra });
}

/** Deterministic job ids make enqueueing idempotent (BullMQ ignores duplicate ids). */
export function jobIdFor(job: JobPayload): string {
  switch (job.kind) {
    case 'start_execution':
      return `start.${job.execution_id}`;
    case 'run_node':
      return `run.${job.node_run_id}.${job.attempt}`;
    case 'resume_node':
      return `resume.${job.node_run_id}.${job.source.type === 'approval' ? job.source.approval_id : job.source.child_execution_id}`;
    case 'approval_timeout':
      return `approval-timeout.${job.approval_id}`;
  }
}

export interface JobQueue {
  enqueue(job: JobPayload, delayMs?: number): Promise<void>;
  close(): Promise<void>;
}

export class BullJobQueue implements JobQueue {
  readonly queue: Queue<JobPayload>;
  readonly dlq: Queue<DeadLetter>;

  constructor(connection: Redis) {
    this.queue = new Queue<JobPayload>(NODE_QUEUE, { connection, defaultJobOptions: INFRA_JOB_OPTIONS });
    this.dlq = new Queue<DeadLetter>(DLQ_QUEUE, { connection, defaultJobOptions: { removeOnComplete: false, removeOnFail: false } });
  }

  async enqueue(job: JobPayload, delayMs = 0): Promise<void> {
    await this.queue.add(job.kind, job, { jobId: jobIdFor(job), delay: Math.max(0, Math.round(delayMs)) });
  }

  async deadLetter(entry: DeadLetter): Promise<void> {
    await this.dlq.add('dead-letter', entry, { jobId: `dlq.${entry.original_job_id ?? Date.now().toString(36)}.${Date.now()}` });
  }

  async close(): Promise<void> {
    await this.queue.close();
    await this.dlq.close();
  }
}
