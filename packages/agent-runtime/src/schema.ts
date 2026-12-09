import { z } from 'zod';

export const AGENT_ACTIONS = ['CALL_TOOL', 'TRIGGER_SUBWORKFLOW', 'REQUEST_HUMAN_APPROVAL', 'FINISH'] as const;
export type AgentAction = (typeof AGENT_ACTIONS)[number];

/** The only shape an agent step may produce. Unknown fields are a schema violation. */
export const AgentDecisionSchema = z
  .object({
    thought_summary: z.string().max(500),
    action: z.enum(AGENT_ACTIONS),
    target: z.string().min(1).max(200).nullable(),
    arguments: z.record(z.string(), z.unknown()),
    confidence: z.number().min(0).max(1),
  })
  .strict()
  .superRefine((d, ctx) => {
    if ((d.action === 'CALL_TOOL' || d.action === 'TRIGGER_SUBWORKFLOW') && d.target === null) {
      ctx.addIssue({ code: 'custom', path: ['target'], message: `target is required for ${d.action}` });
    }
  });

export type AgentDecision = z.infer<typeof AgentDecisionSchema>;

/** JSON Schema handed to the model server as a hard structured-output constraint. */
export const AGENT_DECISION_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['thought_summary', 'action', 'target', 'arguments', 'confidence'],
  properties: {
    thought_summary: { type: 'string', maxLength: 500, description: 'Brief rationale for this step (no secrets).' },
    action: { type: 'string', enum: [...AGENT_ACTIONS] },
    target: { type: ['string', 'null'], description: 'Tool name or sub-workflow id; null for FINISH / REQUEST_HUMAN_APPROVAL.' },
    arguments: { type: 'object', description: 'Tool/sub-workflow arguments, approval context, or the final result for FINISH.' },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
  },
} as const;

/** Validated agent node parameters (after expression resolution). */
export const AgentDefinitionSchema = z
  .object({
    goal: z.string().min(1).max(8_000),
    context: z.unknown().optional(),
    model: z.string().min(1).max(200).optional(),
    allowed_tools: z.array(z.string().min(1).max(100)).max(32).default([]),
    allowed_subworkflows: z.array(z.string().min(1).max(100)).max(32).default([]),
    max_steps: z.number().int().min(1).max(50).default(8),
    max_duration_ms: z.number().int().min(1_000).max(3_600_000).default(120_000),
    min_confidence_threshold: z.number().min(0).max(1).default(0.6),
    temperature: z.number().min(0).max(2).default(0),
    llm_timeout_ms: z.number().int().min(1_000).max(600_000).default(60_000),
    /** Tools that always require a human decision before execution, in addition to registry-critical tools. */
    approval_required_tools: z.array(z.string().min(1).max(100)).max(32).default([]),
  })
  .strict();

export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;
export type AgentDefinitionInput = z.input<typeof AgentDefinitionSchema>;
