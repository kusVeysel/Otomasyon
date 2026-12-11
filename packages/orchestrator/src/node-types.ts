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

// ---- Integration nodes -------------------------------------------------------------------------
// Each one takes a `credential` param holding a single `{{ $secrets.<name> }}` template. It is the
// only param in which secrets may appear, and it is resolved at the call site only.

const CREDENTIAL_TEMPLATE = z.string().regex(/^\s*\{\{\s*\$secrets\.[A-Za-z_][A-Za-z0-9_]*\s*\}\}\s*$/, 'credential must be a single {{ $secrets.<name> }} template');

export const LLM_PROVIDERS = ['local', 'openai', 'gemini', 'anthropic'] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

export const LlmChatParamsSchema = z
  .object({
    provider: z.enum(LLM_PROVIDERS),
    model: z.string().min(1).max(200).optional(),
    system: z.string().max(200_000).optional(),
    prompt: z.string().min(1, 'prompt is empty after expression resolution').max(500_000),
    temperature: z.number().min(0).max(2).optional(),
    max_tokens: z.number().int().min(1).max(128_000).optional(),
    json: z.boolean().default(false),
    credential: z.unknown().optional(),
  })
  .strict();

const LlmChatDefinitionSchema = z
  .object({
    provider: z.enum(LLM_PROVIDERS),
    model: z.string().min(1).max(200).optional(),
    system: z.string().max(200_000).optional(),
    prompt: z.string().min(1).max(500_000),
    temperature: orTemplate(z.number().min(0).max(2)).optional(),
    max_tokens: orTemplate(z.number().int().min(1).max(128_000)).optional(),
    json: z.boolean().optional(),
    credential: CREDENTIAL_TEMPLATE.optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (p.provider !== 'local' && !p.credential) {
      ctx.addIssue({ code: 'custom', path: ['credential'], message: `a credential is required for provider "${p.provider}"` });
    }
    if (p.provider === 'anthropic' && p.temperature !== undefined) {
      // Claude API version 2026-10-21 rejects sampling parameters with HTTP 400.
      ctx.addIssue({ code: 'custom', path: ['temperature'], message: 'temperature is not supported by the Claude API (2026-10-21)' });
    }
  });

export const EMAIL_MAX_COUNT = 10;

const ADDRESS_LIST = z.union([z.string().min(1).max(8_000), z.array(z.string().min(3).max(320)).min(1).max(100)]);

export const EmailSendParamsSchema = z
  .object({
    to: ADDRESS_LIST,
    cc: ADDRESS_LIST.optional(),
    subject: z.string().max(900),
    text: z.string().max(2_000_000).optional(),
    html: z.string().max(2_000_000).optional(),
    from_name: z.string().max(200).optional(),
    /** How many copies to send (sequentially, 1 s apart). Hard-capped to limit abuse. */
    count: z.number().int().min(1).max(EMAIL_MAX_COUNT).default(1),
    credential: z.unknown().optional(),
  })
  .strict()
  .refine((p) => (p.text !== undefined && p.text !== '') || (p.html !== undefined && p.html !== ''), { path: ['text'], message: 'text or html is required' });

const EmailSendDefinitionSchema = z
  .object({
    to: ADDRESS_LIST,
    cc: ADDRESS_LIST.optional(),
    subject: z.string().max(900),
    text: z.string().max(2_000_000).optional(),
    html: z.string().max(2_000_000).optional(),
    from_name: z.string().max(200).optional(),
    count: orTemplate(z.number().int().min(1).max(EMAIL_MAX_COUNT)).optional(),
    credential: CREDENTIAL_TEMPLATE,
  })
  .strict()
  .refine((p) => Boolean(p.text) || Boolean(p.html), { path: ['text'], message: 'text or html is required' });

export const WhatsAppSendParamsSchema = z
  .object({
    to: z.string().regex(/^\d{8,15}$/, 'to must be a phone number with country code, digits only (e.g. 905321234567)'),
    message_type: z.enum(['text', 'template']).default('text'),
    text: z.string().max(4_096).optional(),
    template_name: z.string().min(1).max(512).optional(),
    template_language: z.string().min(2).max(15).default('en_US'),
    preview_url: z.boolean().default(false),
    credential: z.unknown().optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (p.message_type === 'text' && !p.text) ctx.addIssue({ code: 'custom', path: ['text'], message: 'text is required for message_type "text"' });
    if (p.message_type === 'template' && !p.template_name) ctx.addIssue({ code: 'custom', path: ['template_name'], message: 'template_name is required for message_type "template"' });
  });

const WhatsAppSendDefinitionSchema = z
  .object({
    to: z.union([z.string().min(1).max(64), z.number().int().positive()]),
    message_type: z.enum(['text', 'template']).optional(),
    text: z.string().max(4_096).optional(),
    template_name: z.string().min(1).max(512).optional(),
    template_language: z.string().min(2).max(15).optional(),
    preview_url: z.boolean().optional(),
    credential: CREDENTIAL_TEMPLATE,
  })
  .strict()
  .superRefine((p, ctx) => {
    const type = p.message_type ?? 'text';
    if (type === 'text' && !p.text) ctx.addIssue({ code: 'custom', path: ['text'], message: 'text is required for message_type "text"' });
    if (type === 'template' && !p.template_name) ctx.addIssue({ code: 'custom', path: ['template_name'], message: 'template_name is required for message_type "template"' });
  });

// ---- utility nodes ---------------------------------------------------------------------------------

export const CONDITION_OPERATORS = [
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_empty',
  'is_not_empty',
  'is_true',
  'is_false',
] as const;
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];
export const UNARY_CONDITION_OPERATORS: readonly ConditionOperator[] = ['is_empty', 'is_not_empty', 'is_true', 'is_false'];

export const ConditionParamsSchema = z
  .object({
    value: z.unknown(),
    operator: z.enum(CONDITION_OPERATORS),
    compare: z.unknown().optional(),
    case_sensitive: z.boolean().default(false),
  })
  .strict();

const ConditionDefinitionSchema = z
  .object({
    value: z.unknown(),
    operator: z.enum(CONDITION_OPERATORS),
    compare: z.unknown().optional(),
    case_sensitive: z.boolean().optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (!UNARY_CONDITION_OPERATORS.includes(p.operator) && p.compare === undefined) {
      ctx.addIssue({ code: 'custom', path: ['compare'], message: `operator "${p.operator}" needs a value to compare with` });
    }
  });

export const WebPageParamsSchema = z
  .object({
    url: z.string().min(1).max(8_192),
    max_chars: z.number().int().min(100).max(200_000).default(20_000),
  })
  .strict();

const WebPageDefinitionSchema = z.object({ url: z.string().min(1).max(8_192), max_chars: orTemplate(z.number().int().min(100).max(200_000)).optional() }).strict();

export const RssReadParamsSchema = z
  .object({
    url: z.string().min(1).max(8_192),
    limit: z.number().int().min(1).max(50).default(10),
  })
  .strict();

const RssReadDefinitionSchema = z.object({ url: z.string().min(1).max(8_192), limit: orTemplate(z.number().int().min(1).max(50)).optional() }).strict();

export const DateTimeParamsSchema = z
  .object({
    timezone: z.string().min(1).max(64).default('Europe/Istanbul'),
    add_days: z.number().int().min(-3_650).max(3_650).default(0),
    add_hours: z.number().int().min(-87_600).max(87_600).default(0),
  })
  .strict();

const DateTimeDefinitionSchema = z
  .object({
    timezone: z.string().min(1).max(64).optional(),
    add_days: orTemplate(z.number().int().min(-3_650).max(3_650)).optional(),
    add_hours: orTemplate(z.number().int().min(-87_600).max(87_600)).optional(),
  })
  .strict();

// ---- pdf_text / image_analyze ------------------------------------------------------------------

/** Largest PDF downloaded or accepted as base64 (bytes). */
export const PDF_MAX_BYTES = 25 * 1024 * 1024;
/** Largest image sent to a model (bytes); 5 MB is the strictest provider limit (Claude). */
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** Base64 grows data by 4/3; allow a data: prefix and line breaks on top. */
const base64Limit = (bytes: number): number => Math.ceil((bytes * 4) / 3) + 1_024;

export const PdfTextParamsSchema = z
  .object({
    // A web address, a dosya:// reference to an uploaded file, or a data: URL.
    url: z.string().max(base64Limit(PDF_MAX_BYTES)).optional(),
    data_base64: z.string().max(base64Limit(PDF_MAX_BYTES)).optional(),
    max_pages: z.number().int().min(1).max(500).default(50),
    max_chars: z.number().int().min(100).max(500_000).default(50_000),
  })
  .strict();

const PdfTextDefinitionSchema = z
  .object({
    url: z.string().max(8_192).optional(),
    data_base64: z.string().max(base64Limit(PDF_MAX_BYTES)).optional(),
    max_pages: orTemplate(z.number().int().min(1).max(500)).optional(),
    max_chars: orTemplate(z.number().int().min(100).max(500_000)).optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (!p.url?.trim() && !p.data_base64?.trim()) ctx.addIssue({ code: 'custom', path: ['url'], message: 'give the PDF as url or data_base64' });
  });

export const ImageAnalyzeParamsSchema = z
  .object({
    provider: z.enum(LLM_PROVIDERS),
    model: z.string().min(1).max(200).optional(),
    image_url: z.string().max(base64Limit(IMAGE_MAX_BYTES)).optional(),
    image_base64: z.string().max(base64Limit(IMAGE_MAX_BYTES)).optional(),
    system: z.string().max(200_000).optional(),
    prompt: z.string().min(1, 'prompt is empty after expression resolution').max(100_000),
    temperature: z.number().min(0).max(2).optional(),
    max_tokens: z.number().int().min(1).max(128_000).optional(),
    json: z.boolean().default(false),
    credential: z.unknown().optional(),
  })
  .strict();

const ImageAnalyzeDefinitionSchema = z
  .object({
    provider: z.enum(LLM_PROVIDERS),
    model: z.string().min(1).max(200).optional(),
    image_url: z.string().max(8_192).optional(),
    image_base64: z.string().max(base64Limit(IMAGE_MAX_BYTES)).optional(),
    system: z.string().max(200_000).optional(),
    // Optional: an empty prompt means DEFAULT_IMAGE_PROMPT (describe the image, transcribe its text).
    prompt: z.string().max(100_000).optional(),
    temperature: orTemplate(z.number().min(0).max(2)).optional(),
    max_tokens: orTemplate(z.number().int().min(1).max(128_000)).optional(),
    json: z.boolean().optional(),
    credential: CREDENTIAL_TEMPLATE.optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (!p.image_url?.trim() && !p.image_base64?.trim()) ctx.addIssue({ code: 'custom', path: ['image_url'], message: 'give the image as image_url or image_base64' });
    if (p.provider !== 'local' && !p.credential) {
      ctx.addIssue({ code: 'custom', path: ['credential'], message: `a credential is required for provider "${p.provider}"` });
    }
    if (p.provider === 'anthropic' && p.temperature !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['temperature'], message: 'temperature is not supported by the Claude API (2026-10-21)' });
    }
  });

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
  llm_chat: {
    paramsSchema: LlmChatParamsSchema,
    secretParamKeys: ['credential'],
    rawParamKeys: [],
    paramTypes: { temperature: { type: 'number' }, max_tokens: { type: 'number' } },
    outputType: () => ({
      type: 'object',
      properties: {
        text: { type: 'string' },
        json: ANY,
        model: { type: 'string' },
        provider: { type: 'string' },
        usage: { type: 'object' },
      },
      additional: false,
    }),
    sandboxed: false,
  },
  email_send: {
    paramsSchema: EmailSendParamsSchema,
    secretParamKeys: ['credential'],
    rawParamKeys: [],
    paramTypes: {},
    outputType: () => ({
      type: 'object',
      properties: { accepted: { type: 'array', items: { type: 'string' } }, message_id: { type: 'string' }, response: { type: 'string' }, sent: { type: 'number' } },
      additional: false,
    }),
    sandboxed: false,
  },
  whatsapp_send: {
    paramsSchema: WhatsAppSendParamsSchema,
    secretParamKeys: ['credential'],
    rawParamKeys: [],
    paramTypes: {},
    outputType: () => ({
      type: 'object',
      properties: { message_id: { type: 'string' }, to: { type: 'string' }, status: { type: 'string' } },
      additional: false,
    }),
    sandboxed: false,
  },
  condition: {
    paramsSchema: ConditionParamsSchema,
    secretParamKeys: [],
    rawParamKeys: [],
    paramTypes: {},
    outputType: () => ({ type: 'object', properties: { passed: { type: 'boolean' }, failed: { type: 'boolean' }, value: ANY }, additional: false }),
    sandboxed: false,
  },
  web_page: {
    paramsSchema: WebPageParamsSchema,
    secretParamKeys: [],
    rawParamKeys: [],
    paramTypes: { url: { type: 'string' } },
    outputType: () => ({
      type: 'object',
      properties: { url: { type: 'string' }, status: { type: 'number' }, title: { type: 'string' }, text: { type: 'string' }, length: { type: 'number' }, truncated: { type: 'boolean' } },
      additional: false,
    }),
    sandboxed: false,
  },
  rss_read: {
    paramsSchema: RssReadParamsSchema,
    secretParamKeys: [],
    rawParamKeys: [],
    paramTypes: { url: { type: 'string' } },
    outputType: () => ({
      type: 'object',
      properties: {
        title: { type: 'string' },
        count: { type: 'number' },
        items: {
          type: 'array',
          items: { type: 'object', properties: { title: { type: 'string' }, link: { type: 'string' }, date: { type: 'string' }, summary: { type: 'string' } }, additional: false },
        },
        text: { type: 'string' },
      },
      additional: false,
    }),
    sandboxed: false,
  },
  datetime: {
    paramsSchema: DateTimeParamsSchema,
    secretParamKeys: [],
    rawParamKeys: [],
    paramTypes: { timezone: { type: 'string' } },
    outputType: () => ({
      type: 'object',
      properties: Object.fromEntries(
        [
          ['iso', 'string'],
          ['date', 'string'],
          ['time', 'string'],
          ['text', 'string'],
          ['weekday', 'string'],
          ['month_name', 'string'],
          ['day', 'number'],
          ['month', 'number'],
          ['year', 'number'],
          ['hour', 'number'],
          ['minute', 'number'],
          ['unix', 'number'],
          ['timezone', 'string'],
        ].map(([k, t]) => [k, { type: t } as TypeDescriptor]),
      ),
      additional: false,
    }),
    sandboxed: false,
  },
  pdf_text: {
    paramsSchema: PdfTextParamsSchema,
    secretParamKeys: [],
    rawParamKeys: [],
    paramTypes: { url: { type: 'string' } },
    outputType: () => ({
      type: 'object',
      properties: {
        text: { type: 'string' },
        title: { type: 'string' },
        pages: { type: 'number' },
        total_pages: { type: 'number' },
        length: { type: 'number' },
        truncated: { type: 'boolean' },
        has_text: { type: 'boolean' },
        source: { type: 'string' },
      },
      additional: false,
    }),
    sandboxed: false,
  },
  image_analyze: {
    paramsSchema: ImageAnalyzeParamsSchema,
    secretParamKeys: ['credential'],
    rawParamKeys: [],
    paramTypes: { temperature: { type: 'number' }, max_tokens: { type: 'number' } },
    outputType: () => ({
      type: 'object',
      properties: {
        text: { type: 'string' },
        json: ANY,
        model: { type: 'string' },
        provider: { type: 'string' },
        usage: { type: 'object' },
        image: { type: 'object', properties: { mime: { type: 'string' }, bytes: { type: 'number' }, source: { type: 'string' } }, additional: false },
      },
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
    case 'llm_chat':
      return LlmChatDefinitionSchema;
    case 'email_send':
      return EmailSendDefinitionSchema;
    case 'whatsapp_send':
      return WhatsAppSendDefinitionSchema;
    case 'condition':
      return ConditionDefinitionSchema;
    case 'web_page':
      return WebPageDefinitionSchema;
    case 'rss_read':
      return RssReadDefinitionSchema;
    case 'datetime':
      return DateTimeDefinitionSchema;
    case 'pdf_text':
      return PdfTextDefinitionSchema;
    case 'image_analyze':
      return ImageAnalyzeDefinitionSchema;
    default:
      return NODE_TYPE_SPECS[type].paramsSchema;
  }
}
