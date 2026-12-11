import { EngineError, isPlainObject } from '@otonom/shared';
import {
  applyOverrides,
  parseOrThrow,
  persistableParams,
  resolvePublic,
  resolveWithSecrets,
  type ExecutorResult,
  type NodeExecutionContext,
  type NodeExecutor,
} from './executor-context.js';
import { httpStatusError, safeHttpRequest } from './http-client.js';
import type { ChatImage } from '@otonom/agent-runtime';
import { decodeBase64Input, describeBinaryParams, loadBinary } from './document-nodes.js';
import {
  EmailSendParamsSchema,
  IMAGE_MAX_BYTES,
  ImageAnalyzeParamsSchema,
  LlmChatParamsSchema,
  NODE_TYPE_SPECS,
  WhatsAppSendParamsSchema,
  type LlmProvider,
} from './node-types.js';
import { sendMail } from './smtp-client.js';

/**
 * Integration nodes: hosted LLMs (OpenAI, Gemini, Claude), the local LLM, Gmail (SMTP) and
 * WhatsApp (Cloud API). Every outbound call goes through the same egress policy as http_request;
 * credentials come from the vault via the node's `credential` template and are registered with
 * the redactor before use, so they never appear in persisted input/output or logs.
 */

export const DEFAULT_MODELS: Readonly<Record<Exclude<LlmProvider, 'local'>, string>> = {
  openai: 'gpt-5-mini',
  gemini: 'gemini-flash-latest',
  anthropic: 'claude-opus-5-5',
};
const ANTHROPIC_VERSION = '2026-10-21';
const WHATSAPP_GRAPH_VERSION = 'v23.0';
const JSON_INSTRUCTION = 'Respond with a single valid JSON object only, without any surrounding text or code fences.';

// ---- helpers ------------------------------------------------------------------------------------

function publicParams(ctx: NodeExecutionContext): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ctx.node.params)) if (k !== 'credential') out[k] = resolvePublic(ctx, v);
  return applyOverrides(ctx, out);
}

async function credentialOf(ctx: NodeExecutionContext, what: string): Promise<unknown> {
  const raw = ctx.node.params.credential;
  if (raw === undefined) throw new EngineError('SECRET_NOT_FOUND', `${what}: no credential selected`);
  return resolveWithSecrets(ctx, raw);
}

function field(cred: unknown, key: string): string | undefined {
  if (!isPlainObject(cred)) return undefined;
  const v = cred[key];
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : typeof v === 'number' ? String(v) : undefined;
}

function apiKeyOf(cred: unknown, what: string): string {
  if (typeof cred === 'string' && cred.trim() !== '') return cred.trim();
  const key = field(cred, 'api_key');
  if (key) return key;
  throw new EngineError('VALIDATION_FAILED', `${what}: credential must be an API key string or {"api_key": "..."}`);
}

/** Templates resolving to objects/arrays are rendered as JSON so they can be used in prompts. */
function asText(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
}

function numberOrUndefined(v: unknown): unknown {
  if (v === '' || v === null || v === undefined) return undefined;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return v;
}

function providerErrorMessage(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: unknown; error_data?: { details?: unknown } } | string; message?: unknown };
    if (typeof j.error === 'string') return j.error;
    const parts = [j.error?.message, j.error?.error_data?.details, j.message].filter((p): p is string => typeof p === 'string' && p !== '');
    return parts.join(' — ');
  } catch {
    return body.slice(0, 200);
  }
}

/**
 * How long to wait before retrying an overloaded (503) or rate-limited (429) provider: its Retry-After header
 * (seconds or an HTTP date), else 15 s. A 1-2 s retry right after "high demand" almost always fails again.
 */
export function retryAfterMs(header: string | undefined, fallbackMs = 15_000): number {
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(Math.round(secs * 1000), 300_000);
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.min(Math.max(at - Date.now(), 0), 300_000);
  }
  return fallbackMs;
}

/** POSTs JSON through the egress policy and returns the parsed JSON response. */
async function postJson(ctx: NodeExecutionContext, what: string, url: string, headers: Record<string, string>, body: unknown): Promise<unknown> {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  const res = await safeHttpRequest(
    { method: 'POST', url, headers: { 'content-type': 'application/json', 'user-agent': 'otonom-workflow/1.0', ...headers }, body: payload, timeoutMs: ctx.timeoutMs },
    ctx.services.egress,
  );
  const text = res.body.toString('utf8');
  if (res.status < 200 || res.status >= 300) {
    const detail = ctx.redactor.redactString(providerErrorMessage(text)).slice(0, 400);
    const classified = httpStatusError(res.status, undefined, '');
    throw new EngineError('UPSTREAM_HTTP_ERROR', `${what} responded with HTTP ${res.status}${detail ? `: ${detail}` : ''}`, {
      retryable: classified?.retryable ?? false,
      details: { status: res.status, ...(res.status === 429 || res.status === 503 ? { retry_after_ms: retryAfterMs(res.headers['retry-after']) } : {}) },
    });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new EngineError('UPSTREAM_HTTP_ERROR', `${what} returned a non-JSON response`, { retryable: true, details: { status: res.status } });
  }
}

/** Parses model output as JSON, tolerating code fences and leading/trailing prose. */
export function parseModelJson(text: string): unknown {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(stripped) as unknown;
  } catch {
    const m = /[[{][\s\S]*[\]}]/.exec(stripped);
    if (m) {
      try {
        return JSON.parse(m[0]) as unknown;
      } catch {
        /* fall through */
      }
    }
  }
  throw new EngineError('LLM_ERROR', 'The model output is not valid JSON', { retryable: true, details: { excerpt: text.slice(0, 300) } });
}

// ---- llm_chat -----------------------------------------------------------------------------------

interface LlmReply {
  text: string;
  model: string;
  input_tokens: number | null;
  output_tokens: number | null;
}

interface LlmCall {
  model: string | undefined;
  system: string | undefined;
  prompt: string;
  temperature: number | undefined;
  maxTokens: number | undefined;
  json: boolean;
  /** Images for vision-capable models (image_analyze). */
  images?: ChatImage[] | undefined;
}

async function callOpenAI(ctx: NodeExecutionContext, cred: unknown, c: LlmCall): Promise<LlmReply> {
  const key = apiKeyOf(cred, 'OpenAI');
  // An OpenAI-compatible base URL (Groq, OpenRouter, …) may be set on the credential.
  const base = (field(cred, 'base_url') ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = c.model ?? DEFAULT_MODELS.openai;
  const messages: { role: string; content: unknown }[] = [];
  const system = [c.system, c.json ? JSON_INSTRUCTION : undefined].filter(Boolean).join('\n\n');
  if (system) messages.push({ role: 'system', content: system });
  messages.push({
    role: 'user',
    content: c.images?.length
      ? [{ type: 'text', text: c.prompt }, ...c.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } }))]
      : c.prompt,
  });
  const body: Record<string, unknown> = { model, messages };
  if (c.temperature !== undefined) body.temperature = c.temperature;
  if (c.maxTokens !== undefined) body.max_completion_tokens = c.maxTokens;
  if (c.json) body.response_format = { type: 'json_object' };
  const j = (await postJson(ctx, 'OpenAI', `${base}/chat/completions`, { authorization: `Bearer ${key}` }, body)) as {
    model?: string;
    choices?: { message?: { content?: unknown; refusal?: unknown } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const msg = j.choices?.[0]?.message;
  if (typeof msg?.content !== 'string') {
    const refusal = typeof msg?.refusal === 'string' ? `: ${msg.refusal}` : '';
    throw new EngineError('LLM_ERROR', `OpenAI returned no text${refusal}`, { retryable: false });
  }
  return { text: msg.content, model: j.model ?? model, input_tokens: j.usage?.prompt_tokens ?? null, output_tokens: j.usage?.completion_tokens ?? null };
}

/**
 * When no model is chosen and Gemini answers "high demand" (503) or a per-model rate/quota limit (429), the
 * call moves on to lighter models instead of failing the node. An explicitly chosen model is respected.
 */
// Only rolling aliases: fixed versions (e.g. gemini-2.5-flash) get retired for new keys (404).
export const GEMINI_FALLBACK_MODELS = ['gemini-flash-latest', 'gemini-flash-lite-latest'] as const;
/**
 * Default for images: the lite model answered in ~10 s where flash took 30-70 s under load, and it still
 * transcribes screenshot text correctly.
 */
export const GEMINI_VISION_MODEL = 'gemini-flash-lite-latest';

function isGeminiBusy(err: unknown): boolean {
  if (!(err instanceof EngineError)) return false;
  const status = (err.details as { status?: unknown } | undefined)?.status;
  return status === 503 || status === 429;
}

async function callGemini(ctx: NodeExecutionContext, cred: unknown, c: LlmCall): Promise<LlmReply> {
  const first = (c.model ?? (c.images?.length ? GEMINI_VISION_MODEL : DEFAULT_MODELS.gemini)).replace(/^models\//, '');
  const models = c.model ? [first] : [first, ...GEMINI_FALLBACK_MODELS.filter((m) => m !== first)];
  let busy: unknown;
  for (const [i, model] of models.entries()) {
    try {
      return await callGeminiModel(ctx, cred, c, model);
    } catch (err) {
      // The first (requested) model's own errors are final; a fallback failing for another reason (e.g. the
      // alias is unavailable for this key) must not hide the retryable "busy" error.
      if (!isGeminiBusy(err) && i === 0) throw err;
      busy ??= err;
      if (i < models.length - 1) ctx.services.logger.warn('gemini model busy; trying a lighter model', { node_id: ctx.node.id, model, next: models[i + 1] });
    }
  }
  throw busy;
}

async function callGeminiModel(ctx: NodeExecutionContext, cred: unknown, c: LlmCall, model: string): Promise<LlmReply> {
  const key = apiKeyOf(cred, 'Gemini');
  const parts: Record<string, unknown>[] = [...(c.images ?? []).map((i) => ({ inlineData: { mimeType: i.mime, data: i.data } })), { text: c.prompt }];
  const body: Record<string, unknown> = { contents: [{ role: 'user', parts }] };
  if (c.system) body.systemInstruction = { parts: [{ text: c.system }] };
  const gen: Record<string, unknown> = {};
  if (c.temperature !== undefined) gen.temperature = c.temperature;
  if (c.maxTokens !== undefined) gen.maxOutputTokens = c.maxTokens;
  if (c.json) gen.responseMimeType = 'application/json';
  if (Object.keys(gen).length > 0) body.generationConfig = gen;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const j = (await postJson(ctx, 'Gemini', url, { 'x-goog-api-key': key }, body)) as {
    modelVersion?: string;
    candidates?: { content?: { parts?: { text?: unknown }[] }; finishReason?: string }[];
    promptFeedback?: { blockReason?: string };
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  };
  const cand = j.candidates?.[0];
  if (!cand) {
    throw new EngineError('LLM_ERROR', `Gemini returned no answer${j.promptFeedback?.blockReason ? ` (blocked: ${j.promptFeedback.blockReason})` : ''}`, { retryable: false });
  }
  const text = (cand.content?.parts ?? []).map((p) => (typeof p.text === 'string' ? p.text : '')).join('');
  if (!text) throw new EngineError('LLM_ERROR', `Gemini returned an empty answer (finishReason: ${cand.finishReason ?? 'unknown'})`, { retryable: false });
  return { text, model: j.modelVersion ?? model, input_tokens: j.usageMetadata?.promptTokenCount ?? null, output_tokens: j.usageMetadata?.candidatesTokenCount ?? null };
}

async function callAnthropic(ctx: NodeExecutionContext, cred: unknown, c: LlmCall): Promise<LlmReply> {
  const key = apiKeyOf(cred, 'Claude');
  const model = c.model ?? DEFAULT_MODELS.anthropic;
  // API version 2026-10-21: max_tokens is required; temperature/top_p/top_k are rejected (400).
  const content = c.images?.length
    ? [...c.images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data } })), { type: 'text', text: c.prompt }]
    : c.prompt;
  const body: Record<string, unknown> = { model, max_tokens: c.maxTokens ?? 2048, messages: [{ role: 'user', content }] };
  const system = [c.system, c.json ? JSON_INSTRUCTION : undefined].filter(Boolean).join('\n\n');
  if (system) body.system = system;
  const j = (await postJson(ctx, 'Claude', 'https://api.anthropic.com/v1/messages', { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION }, body)) as {
    model?: string;
    content?: { type?: string; text?: unknown }[];
    stop_reason?: string;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const text = (j.content ?? []).filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text as string).join('');
  if (!text) throw new EngineError('LLM_ERROR', `Claude returned no text (stop_reason: ${j.stop_reason ?? 'unknown'})`, { retryable: false });
  return { text, model: j.model ?? model, input_tokens: j.usage?.input_tokens ?? null, output_tokens: j.usage?.output_tokens ?? null };
}

/** The configured local model server (Ollama by default), reached without the public egress path. */
async function callLocal(ctx: NodeExecutionContext, c: LlmCall): Promise<LlmReply> {
  // The local client always constrains decoding with a JSON Schema; plain text is wrapped in {"text"}.
  const schema = c.json ? { type: 'object' } : { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false };
  const wrap = c.json ? JSON_INSTRUCTION : 'Respond as a JSON object of the form {"text": "<your full answer>"}; put your entire answer in "text".';
  const res = await ctx.services.llm.complete({
    messages: [
      { role: 'system', content: [c.system, wrap].filter(Boolean).join('\n\n') },
      { role: 'user', content: c.prompt, images: c.images },
    ],
    schemaName: 'llm_chat',
    jsonSchema: schema,
    temperature: c.temperature ?? 0.7,
    timeoutMs: ctx.timeoutMs,
    model: c.model,
  });
  let text = res.content;
  if (!c.json) {
    try {
      const parsed = JSON.parse(res.content) as { text?: unknown };
      if (typeof parsed.text === 'string') text = parsed.text;
    } catch {
      /* keep raw content */
    }
  }
  return { text, model: res.model, input_tokens: res.prompt_tokens ?? null, output_tokens: res.completion_tokens ?? null };
}

async function callProvider(ctx: NodeExecutionContext, provider: LlmProvider, call: LlmCall): Promise<LlmReply> {
  switch (provider) {
    case 'local':
      return callLocal(ctx, call);
    case 'openai':
      return callOpenAI(ctx, await credentialOf(ctx, 'OpenAI'), call);
    case 'gemini':
      return callGemini(ctx, await credentialOf(ctx, 'Gemini'), call);
    case 'anthropic':
      return callAnthropic(ctx, await credentialOf(ctx, 'Claude'), call);
  }
}

export const llmChat: NodeExecutor = async (ctx): Promise<ExecutorResult> => {
  const input = persistableParams(ctx, NODE_TYPE_SPECS.llm_chat.secretParamKeys, []);
  const p = publicParams(ctx);
  const params = parseOrThrow(
    LlmChatParamsSchema,
    {
      ...p,
      system: asText(p.system) || undefined,
      prompt: asText(p.prompt) ?? '',
      model: typeof p.model === 'string' && p.model.trim() !== '' ? p.model.trim() : undefined,
      temperature: numberOrUndefined(p.temperature),
      max_tokens: numberOrUndefined(p.max_tokens),
    },
    'llm_chat params',
  );
  const call: LlmCall = {
    model: params.model,
    system: params.system,
    prompt: params.prompt,
    temperature: params.provider === 'anthropic' ? undefined : params.temperature,
    maxTokens: params.max_tokens,
    json: params.json,
  };
  const reply = await callProvider(ctx, params.provider, call);
  const json = params.json ? parseModelJson(reply.text) : null;
  return {
    kind: 'ok',
    payload: ctx.redactor.redact({
      text: reply.text,
      json,
      model: reply.model,
      provider: params.provider,
      // Key names avoid "token": the redactor masks any field whose name contains it.
      usage: { input: reply.input_tokens, output: reply.output_tokens },
    }),
    input,
    sandboxed: false,
  };
};

// ---- image_analyze ------------------------------------------------------------------------------

/** Vision model used with the local provider when none is set (small, multimodal; `ollama pull gemma3:4b`). */
export const LOCAL_VISION_MODEL = 'gemma3:4b';
export const DEFAULT_IMAGE_PROMPT = 'Bu görselde ne var? Türkçe ve ayrıntılı anlat. Görselde yazı varsa aynen aktar.';

/** Identifies the image format from its first bytes; only formats every provider accepts are allowed. */
export function sniffImage(bytes: Buffer): string {
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && bytes.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  const head = bytes.subarray(4, 12).toString('latin1');
  if (/^ftyp(heic|heix|mif1|hevc)/.test(head)) throw new EngineError('VALIDATION_FAILED', 'HEIC images are not supported; convert the photo to JPEG or PNG');
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') throw new EngineError('VALIDATION_FAILED', 'This is a PDF, not an image; use the pdf_text node');
  throw new EngineError('VALIDATION_FAILED', 'Unsupported image format (use PNG, JPEG, GIF or WebP)');
}

export const imageAnalyze: NodeExecutor = async (ctx): Promise<ExecutorResult> => {
  const input = describeBinaryParams(persistableParams(ctx, NODE_TYPE_SPECS.image_analyze.secretParamKeys, []), ['image_base64'], ['image_url']);
  const p = publicParams(ctx);
  const params = parseOrThrow(
    ImageAnalyzeParamsSchema,
    {
      ...p,
      image_url: asText(p.image_url)?.trim() || undefined,
      image_base64: asText(p.image_base64)?.trim() || undefined,
      system: asText(p.system) || undefined,
      prompt: asText(p.prompt)?.trim() || DEFAULT_IMAGE_PROMPT,
      model: typeof p.model === 'string' && p.model.trim() !== '' ? p.model.trim() : undefined,
      temperature: numberOrUndefined(p.temperature),
      max_tokens: numberOrUndefined(p.max_tokens),
    },
    'image_analyze params',
  );

  let bytes: Buffer;
  let source: string;
  if (params.image_base64) {
    bytes = decodeBase64Input(params.image_base64, 'image_base64', IMAGE_MAX_BYTES).bytes;
    source = 'base64';
  } else if (params.image_url) {
    ({ bytes, source } = await loadBinary(ctx, params.image_url, { accept: 'image/png,image/jpeg,image/webp,image/gif;q=0.9,*/*;q=0.5', maxBytes: IMAGE_MAX_BYTES, field: 'image_url' }));
  } else {
    throw new EngineError('VALIDATION_FAILED', 'Give the image as image_url or image_base64');
  }
  const mime = sniffImage(bytes);

  const call: LlmCall = {
    model: params.model ?? (params.provider === 'local' ? LOCAL_VISION_MODEL : undefined),
    system: params.system,
    prompt: params.prompt,
    temperature: params.provider === 'anthropic' ? undefined : params.temperature,
    maxTokens: params.max_tokens,
    json: params.json,
    images: [{ mime, data: bytes.toString('base64') }],
  };
  let reply: LlmReply;
  try {
    reply = await callProvider(ctx, params.provider, call);
  } catch (err) {
    // A missing local model is the most likely first-run problem: say how to fix it.
    // Ollama answers 404 with {"error":"model '…' not found"}; the body is in the error details.
    const detail = err instanceof Error ? `${err.message} ${JSON.stringify((err as { details?: unknown }).details ?? '')}` : '';
    if (params.provider === 'local' && /not found|pull/i.test(detail)) {
      throw new EngineError('LLM_ERROR', `The local vision model "${call.model}" is not installed. Run: ollama pull ${call.model} (or pick a cloud provider)`, { retryable: false });
    }
    throw err;
  }
  // One image → one object: models sometimes wrap the requested object in a one-element list ([{…}]),
  // which would leave {{ $nodes.x.data.payload.json.field }} empty downstream.
  let json = params.json ? parseModelJson(reply.text) : null;
  if (Array.isArray(json) && json.length === 1 && isPlainObject(json[0])) json = json[0];
  return {
    kind: 'ok',
    payload: ctx.redactor.redact({
      text: reply.text,
      json,
      model: reply.model,
      provider: params.provider,
      usage: { input: reply.input_tokens, output: reply.output_tokens },
      image: { mime, bytes: bytes.length, source },
    }),
    input,
    sandboxed: false,
  };
};

// ---- email_send (Gmail / SMTP) ------------------------------------------------------------------

const EMAIL_RE = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;

function addressList(v: string | string[] | undefined, what: string): string[] {
  if (v === undefined) return [];
  const list = (Array.isArray(v) ? v : v.split(/[,;]/)).map((a) => a.trim()).filter(Boolean);
  for (const a of list) if (!EMAIL_RE.test(a)) throw new EngineError('VALIDATION_FAILED', `${what}: "${a}" is not a valid e-mail address`);
  return list;
}

export const emailSend: NodeExecutor = async (ctx): Promise<ExecutorResult> => {
  const input = persistableParams(ctx, NODE_TYPE_SPECS.email_send.secretParamKeys, []);
  const p = publicParams(ctx);
  const params = parseOrThrow(
    EmailSendParamsSchema,
    {
      ...p,
      subject: asText(p.subject) ?? '',
      text: asText(p.text) || undefined,
      html: asText(p.html) || undefined,
      ...(p.count === undefined || p.count === null || p.count === '' ? { count: undefined } : { count: Number(p.count) }),
    },
    'email_send params',
  );
  const to = addressList(params.to, 'to');
  const cc = addressList(params.cc, 'cc');
  if (to.length === 0) throw new EngineError('VALIDATION_FAILED', 'to: at least one recipient is required');

  const cred = await credentialOf(ctx, 'E-mail');
  const user = field(cred, 'user');
  const password = field(cred, 'password') ?? field(cred, 'app_password');
  if (!user || !password) throw new EngineError('VALIDATION_FAILED', 'E-mail credential must be {"user": "you@gmail.com", "password": "<app password>"}');
  if (!EMAIL_RE.test(user)) throw new EngineError('VALIDATION_FAILED', 'E-mail credential "user" must be the sender e-mail address');
  const host = field(cred, 'host') ?? 'smtp.gmail.com';
  const port = Number(field(cred, 'port') ?? 465);

  const count = params.count;
  const server = { host, port, user, password: password.replace(/\s+/g, ''), timeoutMs: Math.max(5_000, Math.floor(ctx.timeoutMs / count)) };
  let res: { accepted: string[]; response: string } = { accepted: [], response: '' };
  let messageId = '';
  for (let i = 1; i <= count; i++) {
    // A dotless right-hand side keeps the id out of the e-mail redaction pattern, so it stays readable.
    messageId = count === 1 ? `<${ctx.nodeRun.id}.${ctx.attempt}@otonom>` : `<${ctx.nodeRun.id}.${ctx.attempt}.${i}@otonom>`;
    const subject = count === 1 ? params.subject : `${params.subject} (${i}/${count})`;
    try {
      res = await sendMail({ ...server }, { from: user, fromName: params.from_name, to, cc, subject, text: params.text, html: params.html, messageId }, ctx.services.egress);
    } catch (err) {
      if (i === 1) throw err;
      // Some copies already went out: a retry would send them again, so this failure is final.
      const e = err instanceof EngineError ? err : new EngineError('SMTP_ERROR', String(err));
      throw new EngineError(e.code, `${e.message} (after ${i - 1} of ${count} copies were sent)`, { retryable: false, details: { ...e.details, sent: i - 1 } });
    }
    if (i < count) await new Promise((r) => setTimeout(r, EMAIL_REPEAT_GAP_MS));
  }
  return { kind: 'ok', payload: ctx.redactor.redact({ accepted: res.accepted, message_id: messageId, response: res.response, sent: count }), input, sandboxed: false };
};

/** Pause between repeated copies; keeps well under Gmail's sending-rate limits. */
export const EMAIL_REPEAT_GAP_MS = 1_000;

// ---- whatsapp_send (WhatsApp Cloud API) ---------------------------------------------------------

export const whatsappSend: NodeExecutor = async (ctx): Promise<ExecutorResult> => {
  const input = persistableParams(ctx, NODE_TYPE_SPECS.whatsapp_send.secretParamKeys, []);
  const p = publicParams(ctx);
  const params = parseOrThrow(
    WhatsAppSendParamsSchema,
    { ...p, to: String(p.to ?? '').replace(/[^\d]/g, ''), text: asText(p.text) || undefined },
    'whatsapp_send params',
  );
  const cred = await credentialOf(ctx, 'WhatsApp');
  const phoneNumberId = field(cred, 'phone_number_id');
  const token = field(cred, 'access_token');
  if (!phoneNumberId || !token) throw new EngineError('VALIDATION_FAILED', 'WhatsApp credential must be {"phone_number_id": "...", "access_token": "..."}');
  const version = field(cred, 'api_version') ?? WHATSAPP_GRAPH_VERSION;
  if (!/^v\d+\.\d+$/.test(version)) throw new EngineError('VALIDATION_FAILED', 'WhatsApp api_version must look like v23.0');

  const body =
    params.message_type === 'template'
      ? { messaging_product: 'whatsapp', to: params.to, type: 'template', template: { name: params.template_name, language: { code: params.template_language } } }
      : { messaging_product: 'whatsapp', recipient_type: 'individual', to: params.to, type: 'text', text: { body: params.text, preview_url: params.preview_url } };

  let j: { messages?: { id?: string; message_status?: string }[] };
  try {
    j = (await postJson(ctx, 'WhatsApp', `https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/messages`, { authorization: `Bearer ${token}` }, body)) as typeof j;
  } catch (err) {
    // The Graph API has no idempotency key: after a timeout or dropped connection the message may
    // already be on its way, so never let the engine retry it into a duplicate.
    if (err instanceof EngineError && (err.code === 'UPSTREAM_TIMEOUT' || err.code === 'NETWORK_ERROR')) {
      throw new EngineError(err.code, `${err.message} (not retried automatically: the message may already have been sent)`, { retryable: false, details: err.details });
    }
    throw err;
  }
  const id = j.messages?.[0]?.id;
  if (!id) throw new EngineError('UPSTREAM_HTTP_ERROR', 'WhatsApp did not return a message id', { retryable: false });
  return { kind: 'ok', payload: ctx.redactor.redact({ message_id: id, to: params.to, status: j.messages?.[0]?.message_status ?? 'accepted' }), input, sandboxed: false };
};
