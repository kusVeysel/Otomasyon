import type { ToolDescriptor } from '@otonom/agent-runtime';
import { PROTOCOL_VERSION } from '@otonom/sandbox-protocol';
import { EngineError, newId } from '@otonom/shared';
import { z } from 'zod';
import { resolveWithSecrets, type NodeExecutionContext } from './executor-context.js';
import { httpStatusError, safeHttpRequest } from './http-client.js';

const MAX_TOOL_BODY_CHARS = 16_000;

interface ToolImpl {
  descriptor: ToolDescriptor;
  args: z.ZodTypeAny;
  run(args: unknown, ctx: NodeExecutionContext, credentials: Record<string, string>): Promise<unknown>;
}

const HttpGetArgs = z.object({ url: z.string().url(), headers: z.record(z.string(), z.string()).optional() }).strict();
const HttpRequestArgs = z
  .object({
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.unknown().optional(),
  })
  .strict();
const RunCodeArgs = z.object({ code: z.string().min(1).max(32_000), input: z.unknown().optional() }).strict();

async function httpTool(
  ctx: NodeExecutionContext,
  method: string,
  url: string,
  headers: Record<string, string>,
  credentials: Record<string, string>,
  body: unknown,
): Promise<unknown> {
  // Model-supplied headers can never override credential headers.
  const merged: Record<string, string> = { 'user-agent': 'otonom-agent/1.0', ...headers, ...credentials };
  let payload: Buffer | undefined;
  if (body !== undefined && method !== 'GET') {
    payload = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    if (typeof body !== 'string') merged['content-type'] = 'application/json';
  }
  const res = await safeHttpRequest({ method, url, headers: merged, body: payload, timeoutMs: Math.min(ctx.timeoutMs, 30_000) }, ctx.services.egress);
  const text = res.body.toString('utf8');
  const err = httpStatusError(res.status, undefined, text);
  let parsed: unknown = text.slice(0, MAX_TOOL_BODY_CHARS);
  if ((res.headers['content-type'] ?? '').includes('json')) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      /* keep text */
    }
  }
  return { status: res.status, ok: err === null, content_type: res.headers['content-type'] ?? null, body: parsed };
}

const TOOLS: Readonly<Record<string, ToolImpl>> = {
  current_time: {
    descriptor: { name: 'current_time', description: 'Returns the current UTC time in ISO-8601.', input_schema: { type: 'object', properties: {}, additionalProperties: false }, critical: false },
    args: z.object({}).strict(),
    run: async () => ({ now: new Date().toISOString() }),
  },
  http_get: {
    descriptor: {
      name: 'http_get',
      description: 'HTTP GET against an allow-listed host. Returns status and body (JSON parsed when possible).',
      input_schema: { type: 'object', required: ['url'], properties: { url: { type: 'string' }, headers: { type: 'object' } }, additionalProperties: false },
      critical: false,
    },
    args: HttpGetArgs,
    run: async (raw, ctx, creds) => {
      const a = HttpGetArgs.parse(raw);
      return httpTool(ctx, 'GET', a.url, a.headers ?? {}, creds, undefined);
    },
  },
  http_request: {
    descriptor: {
      name: 'http_request',
      description: 'State-changing HTTP request (POST/PUT/PATCH/DELETE) against an allow-listed host. Always requires human approval.',
      input_schema: {
        type: 'object',
        required: ['method', 'url'],
        properties: { method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }, url: { type: 'string' }, headers: { type: 'object' }, body: {} },
        additionalProperties: false,
      },
      critical: true,
    },
    args: HttpRequestArgs,
    run: async (raw, ctx, creds) => {
      const a = HttpRequestArgs.parse(raw);
      return httpTool(ctx, a.method, a.url, a.headers ?? {}, creds, a.body);
    },
  },
  run_code: {
    descriptor: {
      name: 'run_code',
      description: 'Runs a JavaScript function body in the isolated sandbox (no network). `input` is available as a global; return a JSON value.',
      input_schema: { type: 'object', required: ['code'], properties: { code: { type: 'string' }, input: {} }, additionalProperties: false },
      critical: false,
    },
    args: RunCodeArgs,
    run: async (raw, ctx) => {
      const a = RunCodeArgs.parse(raw);
      const res = await ctx.services.sandbox.execute({
        protocol_version: PROTOCOL_VERSION,
        type: 'EXECUTE_NODE',
        request_id: newId(),
        timeout_ms: Math.min(10_000, ctx.timeoutMs),
        limits: { max_output_bytes: 65_536, allow_network: false },
        node: { type: 'code', code: a.code, input: a.input ?? null, injected_secrets: {} },
      });
      if (res.status === 'error' && res.error) throw new EngineError(res.error.code, res.error.message, { details: res.error.details });
      return res.output;
    },
  },
};

export const TOOL_NAMES = Object.keys(TOOLS);

/**
 * Builds the tool port for one agent run. Credential headers (templates with $secrets) are
 * resolved lazily, only when a tool that uses them actually executes.
 */
export function createToolPort(ctx: NodeExecutionContext, credentialTemplates: Partial<Record<string, { headers: Record<string, string> }>>) {
  return {
    describe(names: string[]): ToolDescriptor[] {
      return names.map((n) => TOOLS[n]?.descriptor).filter((d): d is ToolDescriptor => d !== undefined);
    },
    async execute(name: string, args: Record<string, unknown>): Promise<unknown> {
      const tool = TOOLS[name];
      if (!tool) throw new EngineError('AGENT_TARGET_NOT_ALLOWED', `Unknown tool "${name}"`);
      const parsed = tool.args.safeParse(args);
      if (!parsed.success) {
        throw new EngineError('VALIDATION_FAILED', `Invalid arguments for ${name}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
      }
      const template = credentialTemplates[name];
      const creds = template ? ((await resolveWithSecrets(ctx, template.headers)) as Record<string, string>) : {};
      return tool.run(parsed.data, ctx, creds);
    },
  };
}
