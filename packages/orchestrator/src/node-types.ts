import { AgentDefinitionSchema } from '@otonom/agent-runtime';
import { PROTOCOL_LIMITS } from '@otonom/sandbox-protocol';
import { z } from 'zod';
import type { NodeType } from './workflow-schema.js';
import { ANY, typeOfLiteral, type TypeDescriptor } from './types.js';

const TEMPLATE_RE = /\{\{[\s\S]*\}\}/;
/** Accepts either a concrete value of `schema` or a template string resolved at runtime. */
function orTemplate<T extends z.ZodTypeAny>(schema: T) {
  return z.union([schema, z.string().regex(TEMPLATE_RE, 'expected a value or a {{ template }}')]);
}

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

export const TransformParamsSchema = z.object({ output: z.unknown() }).strict();

export const CodeParamsSchema = z
  .object({
    /** Raw JavaScript function body. Never template-processed (that would be code injection). */
    code: z.string().min(1).max(PROTOCOL_LIMITS.maxCodeBytes),
    input: z.unknown().optional(),
    /** name -> "{{ $secrets.x }}" templates; resolved only at the sandbox injection point. */
    secrets: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/), z.string()).optional(),
    allow_network: z.boolean().default(false),
    max_output_bytes: z.number().int().min(1).max(PROTOCOL_LIMITS.maxOutputBytes).default(1_048_576),
    memory_mb: z.number().int().min(16).max(4_096).optional(),
  })
  .strict();

export const HttpRequestParamsSchema = z
  .object({
    method: orTemplate(z.enum(HTTP_METHODS)).default('GET'),
    url: z.string().min(1).max(8_192),
    headers: z.record(z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/), z.string().max(8_192)).optional(),
    query: z.record(z.string(), orTemplate(z.union([z.string(), z.number(), z.boolean()]))).optional(),
    body: z.unknown().optional(),
    expected_status: z.array(z.number().int().min(100).max(599)).max(32).optional(),
    response_type: z.enum(['auto', 'json', 'text']).default('auto'),
  })
  .strict();

export const HttpRequestRuntimeSchema = z
  .object({
    method: z.enum(HTTP_METHODS),
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).optional(),
    query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    body: z.unknown().optional(),
    expected_status: z.array(z.number().int()).optional(),
    response_type: z.enum(['auto', 'json', 'text']),
  })
  .strict();

export const HumanApprovalParamsSchema = z
  .object({
    message: z.string().min(1).max(4_000),
    details: z.unknown().optional(),
    timeout_s: z.number().int().min(60).max(30 * 86_400).default(86_400),
  })
  .strict();

const ToolCredentialsSchema = z
  .object({
    http_request: z.object({ headers: z.record(z.string(), z.string()) }).strict().optional(),
    http_get: z.object({ headers: z.record(z.string(), z.string()) }).strict().optional(),
  })
  .strict();

export const AgentParamsSchema = AgentDefinitionSchema.extend({
  tool_credentials: ToolCredentialsSchema.optional(),
  approval_timeout_s: z.number().int().min(60).max(30 * 86_400).default(86_400),
}).strict();

export interface NodeTypeSpec {
  paramsSchema: z.ZodTypeAny;
  /** Top-level param keys in which `$secrets.*` may appear (authorised injection points). */
  secretParamKeys: readonly string[];
  /** Top-level param keys excluded from template processing entirely. */
  rawParamKeys: readonly string[];
  /** Expected types of top-level params for static type checking of bare references. */
  paramTypes: Readonly<Record<string, TypeDescriptor>>;
  /** Output payload type (before refinement by `output_schema`). */
  outputType: (params: Record<string, unknown>) => TypeDescriptor;
  sandboxed: boolean;
}

export const NODE_TYPE_SPECS: Readonly<Record<NodeType, NodeTypeSpec>> = {
  transform: {
    paramsSchema: TransformParamsSchema,
    secretParamKeys: [],
    rawParamKeys: [],
    paramTypes: {},
    outputType: (p) => typeOfLiteral(p.output),
    sandboxed: false,
  },
  code: {
    paramsSchema: CodeParamsSchema,
    secretParamKeys: ['secrets'],
    rawParamKeys: ['code'],
    paramTypes: { allow_network: { type: 'boolean' }, max_output_bytes: { type: 'number' } },
    outputType: () => ANY,
    sandboxed: true,
  },
  http_request: {
    paramsSchema: HttpRequestParamsSchema,
    secretParamKeys: ['headers'],
    rawParamKeys: [],
    paramTypes: { url: { type: 'string' }, method: { type: 'string' } },
    outputType: () => ({
      type: 'object',
      properties: { status: { type: 'number' }, headers: { type: 'object' }, body: ANY },
      additional: false,
    }),
    sandboxed: false,
  },
  human_approval: {
    paramsSchema: HumanApprovalParamsSchema,
    secretParamKeys: [],
    rawParamKeys: [],
    paramTypes: { message: { type: 'string' }, timeout_s: { type: 'number' } },
    outputType: () => ({
      type: 'object',
      properties: {
        approved: { type: 'boolean' },
        comment: { type: 'union', anyOf: [{ type: 'string' }, { type: 'null' }] },
        decided_by: { type: 'string' },
      },
      additional: false,
    }),
    sandboxed: false,
  },
  autonomous_agent: {
    paramsSchema: AgentParamsSchema,
    secretParamKeys: ['tool_credentials'],
    rawParamKeys: [],
    paramTypes: { goal: { type: 'string' }, max_steps: { type: 'number' }, max_duration_ms: { type: 'number' } },
    outputType: () => ({
      type: 'object',
      properties: { result: { type: 'object' }, steps: { type: 'number' }, history: { type: 'array' } },
      additional: false,
    }),
    sandboxed: false,
  },
};

/**
 * Definition-time params schema: agent/approval/code params may hold templates in place of
 * concrete values, so they are checked loosely here and strictly after resolution.
 */
export function definitionParamsSchema(type: NodeType): z.ZodTypeAny {
  switch (type) {
    case 'autonomous_agent':
      return z
        .object({
          goal: z.string().min(1),
          context: z.unknown().optional(),
          model: z.string().optional(),
          allowed_tools: z.array(z.string()).optional(),
          allowed_subworkflows: z.array(z.string()).optional(),
          max_steps: orTemplate(z.number().int().min(1).max(50)).optional(),
          max_duration_ms: orTemplate(z.number().int().min(1_000).max(3_600_000)).optional(),
          min_confidence_threshold: orTemplate(z.number().min(0).max(1)).optional(),
          temperature: z.number().min(0).max(2).optional(),
          llm_timeout_ms: z.number().int().min(1_000).max(600_000).optional(),
          approval_required_tools: z.array(z.string()).optional(),
          tool_credentials: ToolCredentialsSchema.optional(),
          approval_timeout_s: z.number().int().min(60).max(30 * 86_400).optional(),
        })
        .strict();
    case 'human_approval':
      return HumanApprovalParamsSchema.extend({ timeout_s: orTemplate(z.number().int().min(60).max(30 * 86_400)).optional() });
    default:
      return NODE_TYPE_SPECS[type].paramsSchema;
  }
}
