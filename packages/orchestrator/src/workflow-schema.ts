import { z } from 'zod';
import { assertTimeZone, parseCron } from './schedule.js';
import { TypeDescriptorSchema } from './types.js';

export const NODE_TYPES = [
  'transform',
  'code',
  'http_request',
  'human_approval',
  'autonomous_agent',
  'llm_chat',
  'email_send',
  'whatsapp_send',
  'condition',
  'web_page',
  'rss_read',
  'datetime',
  'pdf_text',
  'image_analyze',
] as const;
export type NodeType = (typeof NODE_TYPES)[number];

export const TRIGGER_REF = '$trigger';
const NODE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export const RetryPolicySchema = z
  .object({
    max_attempts: z.number().int().min(1).max(20).default(3),
    base_delay_ms: z.number().int().min(10).max(3_600_000).default(1_000),
    max_delay_ms: z.number().int().min(10).max(86_400_000).default(60_000),
    jitter_ms: z.number().int().min(0).max(60_000).default(250),
  })
  .strict()
  .refine((r) => r.max_delay_ms >= r.base_delay_ms, { message: 'max_delay_ms must be >= base_delay_ms' });

export type RetryPolicy = z.infer<typeof RetryPolicySchema>;

export const NodeDefinitionSchema = z
  .object({
    id: z.string().regex(NODE_ID_RE, 'node id must match ^[A-Za-z][A-Za-z0-9_-]{0,63}$'),
    name: z.string().min(1).max(200).optional(),
    type: z.enum(NODE_TYPES),
    /** Upstream node ids; "$trigger" marks an entry node. Handler nodes have none. */
    depends_on: z.array(z.string()).max(64).default([]),
    params: z.record(z.string(), z.unknown()).default({}),
    /** Optional template; when it evaluates falsy the node is SKIPPED. */
    run_if: z.string().max(4_096).optional(),
    retry: RetryPolicySchema.default({ max_attempts: 3, base_delay_ms: 1_000, max_delay_ms: 60_000, jitter_ms: 250 }),
    on_error: z.enum(['stop', 'continue', 'fallback_node']).default('stop'),
    fallback_node_id: z.string().regex(NODE_ID_RE).optional(),
    compensation_node_id: z.string().regex(NODE_ID_RE).optional(),
    compensation_input_map: z.record(z.string(), z.unknown()).optional(),
    timeout_ms: z.number().int().min(100).max(3_600_000).optional(),
    output_schema: TypeDescriptorSchema.optional(),
  })
  .strict()
  .superRefine((n, ctx) => {
    if (n.on_error === 'fallback_node' && !n.fallback_node_id) {
      ctx.addIssue({ code: 'custom', path: ['fallback_node_id'], message: 'fallback_node_id is required when on_error is "fallback_node"' });
    }
    if (n.on_error !== 'fallback_node' && n.fallback_node_id) {
      ctx.addIssue({ code: 'custom', path: ['fallback_node_id'], message: 'fallback_node_id is only valid with on_error "fallback_node"' });
    }
    if (n.compensation_input_map && !n.compensation_node_id) {
      ctx.addIssue({ code: 'custom', path: ['compensation_input_map'], message: 'compensation_input_map requires compensation_node_id' });
    }
  });

export type NodeDefinition = z.infer<typeof NodeDefinitionSchema>;

export const ScheduleSchema = z
  .object({
    /** 5-field cron: minute hour day-of-month month day-of-week (e.g. "0 8 * * 1-5"). */
    cron: z.string().min(9).max(120),
    timezone: z.string().min(1).max(64).default('Europe/Istanbul'),
    /** Payload every scheduled run receives as $trigger. */
    payload: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    const checks: [string, () => unknown][] = [
      ['cron', () => parseCron(s.cron)],
      ['timezone', () => assertTimeZone(s.timezone)],
    ];
    for (const [path, check] of checks) {
      try {
        check();
      } catch (err) {
        ctx.addIssue({ code: 'custom', path: [path], message: err instanceof Error ? err.message : String(err) });
      }
    }
  });

export const TriggerSchema = z
  .object({
    type: z.enum(['webhook', 'manual', 'schedule']),
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    /** Optional structural description of the trigger payload for static type checks. */
    payload_schema: TypeDescriptorSchema.optional(),
    schedule: ScheduleSchema.optional(),
  })
  .strict()
  .superRefine((t, ctx) => {
    if (t.type === 'schedule' && !t.schedule) ctx.addIssue({ code: 'custom', path: ['schedule'], message: 'schedule ({ cron, timezone }) is required for a schedule trigger' });
    if (t.type !== 'schedule' && t.schedule) ctx.addIssue({ code: 'custom', path: ['schedule'], message: 'schedule is only valid with trigger type "schedule"' });
  });

const CanvasPositionSchema = z
  .object({ x: z.number().finite().min(-1e6).max(1e6), y: z.number().finite().min(-1e6).max(1e6) })
  .strict();

/**
 * Visual-editor metadata. Purely presentational: the engine never reads it, it is not scanned for
 * expressions, and it does not influence validation or execution.
 */
export const WorkflowUiSchema = z
  .object({
    trigger: CanvasPositionSchema.optional(),
    nodes: z.record(z.string().regex(NODE_ID_RE), CanvasPositionSchema).optional(),
    /** Example trigger payload shown in the editor / run form. */
    sample_input: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const WorkflowDefinitionSchema = z
  .object({
    name: z.string().min(1).max(200),
    description: z.string().max(2_000).optional(),
    trigger: TriggerSchema,
    vars: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/), z.unknown()).default({}),
    nodes: z.array(NodeDefinitionSchema).min(1).max(200),
    /** Agent-callable description (used when this workflow is an allowed sub-workflow). */
    agent_description: z.string().max(1_000).optional(),
    ui: WorkflowUiSchema.optional(),
  })
  .strict();

export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;
export type WorkflowDefinitionInput = z.input<typeof WorkflowDefinitionSchema>;

export function triggerId(def: WorkflowDefinition): string {
  return def.trigger.id ?? def.trigger.type;
}
