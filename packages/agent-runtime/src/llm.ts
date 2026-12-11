import { EngineError } from '@otonom/shared';

export interface ChatImage {
  /** Media type, e.g. image/png. */
  mime: string;
  /** Base64 data without a data: prefix. */
  data: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  /** Images attached to the message (vision models only). */
  images?: ChatImage[] | undefined;
}

export interface CompletionRequest {
  messages: ChatMessage[];
  schemaName: string;
  jsonSchema: Record<string, unknown>;
  temperature: number;
  timeoutMs: number;
  model?: string | undefined;
}

export interface CompletionResult {
  content: string;
  model: string;
  prompt_tokens?: number | undefined;
  completion_tokens?: number | undefined;
}

/** Port for local model servers. Every call carries a JSON Schema the server must enforce. */
export interface LlmClient {
  complete(request: CompletionRequest): Promise<CompletionResult>;
}

export interface LlmClientConfig {
  provider: 'ollama' | 'openai_compatible';
  baseUrl: string;
  defaultModel: string;
  apiKey?: string | undefined;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
}

async function postJson(url: string, body: unknown, timeoutMs: number, headers: Record<string, string>): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new EngineError(timeout ? 'UPSTREAM_TIMEOUT' : 'LLM_ERROR', timeout ? `LLM call timed out after ${timeoutMs}ms` : 'LLM server unreachable', {
      retryable: true,
      details: { url: new URL(url).origin },
    });
  }
  const text = await res.text();
  if (!res.ok) {
    throw new EngineError('LLM_ERROR', `LLM server responded with HTTP ${res.status}`, {
      retryable: isRetryableStatus(res.status),
      details: { status: res.status, body: text.slice(0, 500) },
    });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new EngineError('LLM_ERROR', 'LLM server returned non-JSON response', { retryable: true });
  }
}

/** Ollama native API: `format` accepts a JSON Schema and constrains decoding to it. */
export class OllamaClient implements LlmClient {
  constructor(private readonly config: LlmClientConfig) {}

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const model = request.model ?? this.config.defaultModel;
    const body = {
      model,
      // Ollama takes images as a list of bare base64 strings on the message.
      messages: request.messages.map((m) => (m.images?.length ? { role: m.role, content: m.content, images: m.images.map((i) => i.data) } : { role: m.role, content: m.content })),
      stream: false,
      format: request.jsonSchema,
      options: { temperature: request.temperature },
    };
    const json = (await postJson(new URL('/api/chat', this.config.baseUrl).toString(), body, request.timeoutMs, {})) as {
      message?: { content?: unknown };
      prompt_eval_count?: number;
      eval_count?: number;
    };
    const content = json.message?.content;
    if (typeof content !== 'string') throw new EngineError('LLM_ERROR', 'Ollama response missing message.content', { retryable: true });
    return { content, model, prompt_tokens: json.prompt_eval_count, completion_tokens: json.eval_count };
  }
}

/** OpenAI-compatible local servers (vLLM, llama.cpp server, LM Studio, LocalAI) via `response_format`. */
export class OpenAICompatibleClient implements LlmClient {
  constructor(private readonly config: LlmClientConfig) {}

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const model = request.model ?? this.config.defaultModel;
    const body = {
      model,
      // OpenAI-style multimodal content: text part + image_url parts with data URLs.
      messages: request.messages.map((m) =>
        m.images?.length
          ? { role: m.role, content: [{ type: 'text', text: m.content }, ...m.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } }))] }
          : { role: m.role, content: m.content },
      ),
      temperature: request.temperature,
      response_format: {
        type: 'json_schema',
        json_schema: { name: request.schemaName, strict: true, schema: request.jsonSchema },
      },
    };
    const headers: Record<string, string> = this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {};
    const base = this.config.baseUrl.endsWith('/') ? this.config.baseUrl : `${this.config.baseUrl}/`;
    const json = (await postJson(new URL('chat/completions', base).toString(), body, request.timeoutMs, headers)) as {
      choices?: { message?: { content?: unknown } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const content = json.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new EngineError('LLM_ERROR', 'Completion response missing choices[0].message.content', { retryable: true });
    return { content, model, prompt_tokens: json.usage?.prompt_tokens, completion_tokens: json.usage?.completion_tokens };
  }
}

export function createLlmClient(config: LlmClientConfig): LlmClient {
  return config.provider === 'ollama' ? new OllamaClient(config) : new OpenAICompatibleClient(config);
}
