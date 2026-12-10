import http from 'node:http';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import { describe, expect, it } from 'vitest';
import type { CompletionRequest, LlmClient } from '@otonom/agent-runtime';
import {
  buildMimeMessage,
  EmailSendParamsSchema,
  encodeHeaderValue,
  parseModelJson,
  runExecutor,
  sendMail,
  validateWorkflow,
  type EgressPolicy,
  type NodeExecutionContext,
  type NodeType,
} from '@otonom/orchestrator';
import { createLogger, isEngineError, Redactor } from '@otonom/shared';

// Self-signed certificate for 127.0.0.1, generated for this test file only (no other use).
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBkDCCATagAwIBAgIUD88WdBRymTN9gmmbuE6eif5CxJ4wCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MTIxMDE1NTM0NFoYDzIxMjYxMTE2
MTU1MzQ0WjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAAS00cHwQ5qxMTzKDz3haYU8Iv4wDT39XUGmkZMIefMUzUrPgUoP5rM+
YwgDrHQzenUQuJbkoBwOG/ZiFiSvwyEzo2QwYjAdBgNVHQ4EFgQU7YeTsmxuHd/T
gSrDDPN4wQo/6iMwHwYDVR0jBBgwFoAU7YeTsmxuHd/TgSrDDPN4wQo/6iMwDwYD
VR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMAoGCCqGSM49BAMCA0gAMEUC
IQDTsJ2WeqmLg3aQgMEy8coxwItdxsvpyr6kTv+0nuYSCwIgTzUcRgJCfNvzSWk+
EqjwkJ4XkeAKwL8RX5t378A8XPY=
-----END CERTIFICATE-----`;
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgzmvs7y4BCfIOIil1
inWjobjsunC0d7MTqifNyeGmruqhRANCAAS00cHwQ5qxMTzKDz3haYU8Iv4wDT39
XUGmkZMIefMUzUrPgUoP5rM+YwgDrHQzenUQuJbkoBwOG/ZiFiSvwyEz
-----END PRIVATE KEY-----`;

const LOCAL: EgressPolicy = { allowlist: ['127.0.0.1'], allowPrivateNetworks: true, maxResponseBytes: 1_000_000 };
const DENY_ALL: EgressPolicy = { allowlist: [], allowPrivateNetworks: false, maxResponseBytes: 1_000_000 };

const noLlm: LlmClient = {
  complete: () => Promise.reject(new Error('the local LLM should not be called here')),
};

function makeCtx(
  type: NodeType,
  params: Record<string, unknown>,
  opts: { secrets?: Record<string, unknown>; egress?: EgressPolicy; llm?: LlmClient; trigger?: unknown } = {},
): NodeExecutionContext {
  const secrets = opts.secrets ?? {};
  return {
    node: { id: 'n1', type, depends_on: ['$trigger'], params, retry: { max_attempts: 1, base_delay_ms: 10, max_delay_ms: 10, jitter_ms: 0 }, on_error: 'stop' },
    nodeRun: { id: '00000000-0000-4000-8000-000000000001', agent_state: null },
    execution: { trace_id: null },
    scope: { trigger: opts.trigger ?? {}, nodes: {}, vars: {} },
    attempt: 1,
    idempotencyKey: 'test-key',
    timeoutMs: 5_000,
    redactor: new Redactor(),
    services: {
      sandbox: {},
      llm: opts.llm ?? noLlm,
      vault: {
        resolve: (name: string) => (name in secrets ? Promise.resolve(secrets[name]) : Promise.reject(new Error(`unknown secret ${name}`))),
      },
      egress: opts.egress ?? LOCAL,
      describeSubworkflows: () => Promise.resolve([]),
      logger: createLogger({ service: 'test', level: 'error', sink: () => undefined }),
    },
  } as unknown as NodeExecutionContext;
}

function wf(nodes: unknown[], extra: Record<string, unknown> = {}): unknown {
  return { name: 'test', trigger: { type: 'manual' }, nodes, ...extra };
}

function issuesOf(def: unknown): string[] {
  const r = validateWorkflow(def);
  return r.ok ? [] : r.issues.map((i) => `${i.path}: ${i.message}`);
}

async function withHttpServer<T>(handler: http.RequestListener, fn: (base: string) => Promise<T>): Promise<T> {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c: Buffer) => (s += c.toString('utf8')));
    req.on('end', () => resolve(JSON.parse(s) as Record<string, unknown>));
  });
}

// ---- static validation ---------------------------------------------------------------------------

describe('integration nodes: static validation', () => {
  it('requires a credential for hosted LLM providers but not for the local one', () => {
    expect(issuesOf(wf([{ id: 'gpt', type: 'llm_chat', depends_on: ['$trigger'], params: { provider: 'openai', prompt: 'hi' } }]))).toEqual([
      'nodes.gpt.params.credential: a credential is required for provider "openai"',
    ]);
    expect(issuesOf(wf([{ id: 'yerel', type: 'llm_chat', depends_on: ['$trigger'], params: { provider: 'local', prompt: '{{ $trigger.soru }}' } }]))).toEqual([]);
  });

  it('rejects temperature for Claude (API version 2026-10-21 does not accept it)', () => {
    const issues = issuesOf(
      wf([{ id: 'c', type: 'llm_chat', depends_on: ['$trigger'], params: { provider: 'anthropic', prompt: 'hi', temperature: 0.2, credential: '{{ $secrets.claude }}' } }]),
    );
    expect(issues).toEqual(['nodes.c.params.temperature: temperature is not supported by the Claude API (2026-10-21)']);
  });

  it('confines $secrets to the credential param, which must be a single template', () => {
    const leak = issuesOf(
      wf([{ id: 'g', type: 'llm_chat', depends_on: ['$trigger'], params: { provider: 'gemini', prompt: 'key={{ $secrets.gemini }}', credential: '{{ $secrets.gemini }}' } }]),
    );
    expect(leak.join('\n')).toMatch(/\$secrets may only be used in: credential/);
    const literal = issuesOf(wf([{ id: 'g', type: 'llm_chat', depends_on: ['$trigger'], params: { provider: 'gemini', prompt: 'x', credential: 'AIza-not-a-template' } }]));
    expect(literal.join('\n')).toMatch(/credential must be a single \{\{ \$secrets\.<name> \}\} template/);
  });

  it('checks email_send and whatsapp_send params', () => {
    expect(
      issuesOf(wf([{ id: 'mail', type: 'email_send', depends_on: ['$trigger'], params: { to: 'a@example.com', subject: 's', credential: '{{ $secrets.gmail }}' } }])),
    ).toEqual(['nodes.mail.params.text: text or html is required']);
    expect(
      issuesOf(
        wf([{ id: 'wp', type: 'whatsapp_send', depends_on: ['$trigger'], params: { to: '905321234567', message_type: 'template', credential: '{{ $secrets.wa }}' } }]),
      ),
    ).toEqual(['nodes.wp.params.template_name: template_name is required for message_type "template"']);
  });

  it('type-checks references to llm_chat output and accepts editor layout metadata', () => {
    const nodes = (field: string) => [
      { id: 'yerel', type: 'llm_chat', depends_on: ['$trigger'], params: { provider: 'local', prompt: 'hi' } },
      { id: 'sonuc', type: 'transform', depends_on: ['yerel'], params: { output: { cevap: `{{ $nodes.yerel.data.payload.${field} }}` } } },
    ];
    const ui = { ui: { trigger: { x: 0, y: 0 }, nodes: { yerel: { x: 260, y: 0 }, sonuc: { x: 520, y: 0 } }, sample_input: { soru: 'selam' } } };
    expect(issuesOf(wf(nodes('text'), ui))).toEqual([]);
    expect(issuesOf(wf(nodes('nope'), ui)).join('\n')).toMatch(/data\.payload\.nope does not exist/);
    expect(issuesOf(wf(nodes('text'), { ui: { nodes: { 'bad id!': { x: 0, y: 0 } } } })).length).toBeGreaterThan(0);
  });
});

// ---- llm_chat --------------------------------------------------------------------------------------

describe('llm_chat executor', () => {
  it('uses the configured local model and unwraps {"text"}', async () => {
    const seen: CompletionRequest[] = [];
    const llm: LlmClient = {
      complete: (req) => {
        seen.push(req);
        return Promise.resolve({ content: '{"text":"Merhaba İzmir"}', model: 'llama3.1:8b', prompt_tokens: 12, completion_tokens: 4 });
      },
    };
    const r = await runExecutor('llm_chat', makeCtx('llm_chat', { provider: 'local', prompt: 'Selamla: {{ $trigger.sehir }}' }, { llm, trigger: { sehir: 'İzmir' } }));
    expect(r.kind).toBe('ok');
    expect(r.kind === 'ok' && r.payload).toEqual({ text: 'Merhaba İzmir', json: null, model: 'llama3.1:8b', provider: 'local', usage: { input: 12, output: 4 } });
    expect(seen[0]?.messages.at(-1)).toEqual({ role: 'user', content: 'Selamla: İzmir' });
  });

  it('calls an OpenAI-compatible endpoint with the vault key and never leaks it into the output', async () => {
    const key = 'sk-test-0123456789abcdefXYZ';
    await withHttpServer(
      (req, res) => {
        void readJson(req).then((body) => {
          expect(req.url).toBe('/v1/chat/completions');
          expect(req.headers.authorization).toBe(`Bearer ${key}`);
          expect(body.model).toBe('test-model');
          expect(body).not.toHaveProperty('temperature');
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ model: 'test-model', choices: [{ message: { content: `echo ${key}` } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));
        });
      },
      async (base) => {
        const ctx = makeCtx(
          'llm_chat',
          { provider: 'openai', model: 'test-model', prompt: 'hi', credential: '{{ $secrets.openai }}' },
          { secrets: { openai: { api_key: key, base_url: `${base}/v1` } } },
        );
        const r = await runExecutor('llm_chat', ctx);
        expect(r.kind).toBe('ok');
        const out = JSON.stringify(r.kind === 'ok' ? r.payload : null) + JSON.stringify(r.input);
        expect(out).not.toContain(key);
        expect(r.kind === 'ok' && (r.payload as { text: string }).text).toBe('echo [REDACTED]');
        // The persisted input keeps no trace of the credential, not even its template.
        expect((r.input as { credential: unknown }).credential).toBe('[REDACTED]');
      },
    );
  });

  it('parses JSON output and surfaces provider errors with their message', async () => {
    let calls = 0;
    await withHttpServer(
      (req, res) => {
        calls += 1;
        res.setHeader('content-type', 'application/json');
        if (calls === 1) {
          res.end(JSON.stringify({ choices: [{ message: { content: '```json\n{"skor": 7, "etiket": "olumlu"}\n```' } }] }));
        } else {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
        }
      },
      async (base) => {
        const params = { provider: 'openai', prompt: 'x', json: true, credential: '{{ $secrets.o }}' };
        const secrets = { o: { api_key: 'abcd-1234', base_url: base } };
        const ok = await runExecutor('llm_chat', makeCtx('llm_chat', params, { secrets }));
        expect(ok.kind === 'ok' && (ok.payload as { json: unknown }).json).toEqual({ skor: 7, etiket: 'olumlu' });
        const bad = await runExecutor('llm_chat', makeCtx('llm_chat', params, { secrets }));
        expect(bad.kind).toBe('error');
        if (bad.kind === 'error') {
          expect(bad.error.code).toBe('UPSTREAM_HTTP_ERROR');
          expect(bad.error.message).toContain('Incorrect API key provided');
          expect(bad.error.retryable).toBe(false);
        }
      },
    );
  });

  it('is subject to the egress allowlist', async () => {
    const r = await runExecutor(
      'llm_chat',
      makeCtx('llm_chat', { provider: 'gemini', prompt: 'x', credential: '{{ $secrets.g }}' }, { secrets: { g: 'AIza-test-key' }, egress: DENY_ALL }),
    );
    expect(r.kind === 'error' && r.error.code).toBe('EGRESS_DENIED');
  });

  it('tolerates prose around model JSON', () => {
    expect(parseModelJson('Tabii! İşte: {"a": [1, 2]} umarım yardımcı olur')).toEqual({ a: [1, 2] });
    expect(() => parseModelJson('json yok')).toThrow(/not valid JSON/);
  });
});

// ---- e-mail ------------------------------------------------------------------------------------------

describe('email (SMTP)', () => {
  it('encodes non-ASCII headers in short encoded-words and blocks header injection', () => {
    const encoded = encodeHeaderValue('Sipariş özeti: çok güzel bir gün, İstanbul’dan selamlar ve teşekkürler');
    for (const word of encoded.split('\r\n ')) expect(word.length).toBeLessThanOrEqual(75);
    const msg = { from: 'me@example.com', to: ['a@example.com'], cc: [], subject: 'x', text: 'y', messageId: '<1@otonom>' };
    expect(() => buildMimeMessage({ ...msg, subject: 'hi\r\nBcc: evil@example.com' })).toThrow(/Line breaks/);
    const both = buildMimeMessage({ ...msg, html: '<b>y</b>' });
    expect(both).toMatch(/multipart\/alternative/);
  });

  function fakeSmtp(authOk: boolean) {
    const commands: string[] = [];
    let data = '';
    const server = tls.createServer({ key: TEST_KEY, cert: TEST_CERT }, (sock) => {
      sock.setEncoding('utf8');
      sock.on('error', () => undefined);
      let inData = false;
      let buf = '';
      sock.write('220 fake ESMTP ready\r\n');
      sock.on('data', (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (inData) {
            if (line === '.') {
              inData = false;
              sock.write('250 2.0.0 OK queued as 42\r\n');
            } else data += `${line.startsWith('..') ? line.slice(1) : line}\r\n`;
            continue;
          }
          commands.push(line);
          if (line.startsWith('EHLO')) sock.write('250-fake.example\r\n250 AUTH PLAIN LOGIN\r\n');
          else if (line.startsWith('AUTH PLAIN')) sock.write(authOk ? '235 2.7.0 Accepted\r\n' : '535 5.7.8 Username and Password not accepted\r\n');
          else if (line.startsWith('MAIL FROM') || line.startsWith('RCPT TO')) sock.write('250 2.1.0 OK\r\n');
          else if (line === 'DATA') {
            inData = true;
            sock.write('354 Go ahead\r\n');
          } else if (line === 'QUIT') {
            sock.end('221 bye\r\n');
          } else sock.write('502 5.5.1 Unrecognized command\r\n');
        }
      });
    });
    return { server, commands, data: () => data };
  }

  async function withSmtp<T>(authOk: boolean, fn: (port: number, fake: ReturnType<typeof fakeSmtp>) => Promise<T>): Promise<T> {
    const fake = fakeSmtp(authOk);
    await new Promise<void>((r) => fake.server.listen(0, '127.0.0.1', r));
    try {
      return await fn((fake.server.address() as AddressInfo).port, fake);
    } finally {
      await new Promise<void>((r) => fake.server.close(() => r()));
    }
  }

  it('authenticates over TLS and delivers a well-formed message', async () => {
    await withSmtp(true, async (port, fake) => {
      const res = await sendMail(
        { host: '127.0.0.1', port, user: 'me@example.com', password: 'abcd efgh', timeoutMs: 5_000, ca: TEST_CERT },
        { from: 'me@example.com', fromName: 'Veysel K.', to: ['a@example.com', 'b@example.com'], cc: ['c@example.com'], subject: 'Günlük özet', text: 'Merhaba,\nrapor hazır.', messageId: '<42.1@otonom>' },
        LOCAL,
      );
      expect(res.accepted).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
      expect(res.response).toMatch(/^250 /);
      const auth = fake.commands.find((c) => c.startsWith('AUTH PLAIN')) ?? '';
      expect(Buffer.from(auth.slice('AUTH PLAIN '.length), 'base64').toString('utf8')).toBe('\0me@example.com\0abcd efgh');
      expect(fake.commands.filter((c) => c.startsWith('RCPT TO'))).toEqual(['RCPT TO:<a@example.com>', 'RCPT TO:<b@example.com>', 'RCPT TO:<c@example.com>']);
      const data = fake.data();
      expect(data).toContain('To: a@example.com, b@example.com\r\n');
      expect(data).toContain('Cc: c@example.com\r\n');
      expect(data).toContain(`Subject: =?UTF-8?B?${Buffer.from('Günlük özet').toString('base64')}?=`);
      expect(data).toContain('From: "Veysel K." <me@example.com>');
      const body = data.split('\r\n\r\n')[1]?.replace(/\r\n/g, '') ?? '';
      expect(Buffer.from(body, 'base64').toString('utf8')).toBe('Merhaba,\nrapor hazır.');
    });
  });

  it('reports a rejected login as a non-retryable SMTP error with a Gmail hint', async () => {
    await withSmtp(false, async (port) => {
      const err = await sendMail(
        { host: '127.0.0.1', port, user: 'me@example.com', password: 'wrong', timeoutMs: 5_000, ca: TEST_CERT },
        { from: 'me@example.com', to: ['a@example.com'], cc: [], subject: 's', text: 't', messageId: '<1@otonom>' },
        LOCAL,
      ).catch((e: unknown) => e);
      expect(isEngineError(err) && err.code).toBe('SMTP_ERROR');
      expect(isEngineError(err) && err.retryable).toBe(false);
      expect(String((err as Error).message)).toMatch(/535.*App Password/);
    });
  });

  it('email_send count is optional, accepts a template and is capped at 10', () => {
    expect(EmailSendParamsSchema.parse({ to: 'a@example.com', subject: 's', text: 't' }).count).toBe(1);
    expect(EmailSendParamsSchema.safeParse({ to: 'a@example.com', subject: 's', text: 't', count: 10 }).success).toBe(true);
    expect(EmailSendParamsSchema.safeParse({ to: 'a@example.com', subject: 's', text: 't', count: 11 }).success).toBe(false);
    const def = (count: unknown) => ({
      name: 'mail',
      trigger: { type: 'manual' },
      nodes: [{ id: 'mail', type: 'email_send', depends_on: ['$trigger'], params: { to: '{{ $trigger.alicilar }}', subject: 's', text: 't', count, credential: '{{ $secrets.gmail }}' } }],
    });
    expect(validateWorkflow(def('{{ $trigger.adet }}')).ok).toBe(true);
    expect(validateWorkflow(def(3)).ok).toBe(true);
    expect(validateWorkflow(def(50)).ok).toBe(false);
  });

  it('email_send enforces egress and refuses STARTTLS ports', async () => {
    const params = { to: 'a@example.com', subject: 's', text: 't', credential: '{{ $secrets.gmail }}' };
    const denied = await runExecutor('email_send', makeCtx('email_send', params, { secrets: { gmail: { user: 'me@gmail.com', password: 'x' } }, egress: DENY_ALL }));
    expect(denied.kind === 'error' && denied.error.code).toBe('EGRESS_DENIED');
    const starttls = await runExecutor(
      'email_send',
      makeCtx('email_send', params, { secrets: { gmail: { user: 'me@gmail.com', password: 'x', host: 'smtp.gmail.com', port: 587 } }, egress: { ...LOCAL, allowlist: ['smtp.gmail.com'] } }),
    );
    expect(starttls.kind === 'error' && starttls.error.message).toMatch(/STARTTLS/);
    const badTo = await runExecutor('email_send', makeCtx('email_send', { ...params, to: 'not-an-address' }, { secrets: { gmail: { user: 'me@gmail.com', password: 'x' } } }));
    expect(badTo.kind === 'error' && badTo.error.message).toMatch(/not a valid e-mail address/);
  });
});

// ---- WhatsApp ----------------------------------------------------------------------------------------

describe('whatsapp_send executor', () => {
  it('normalises the number, validates it and enforces egress', async () => {
    const secrets = { wa: { phone_number_id: '1234567890', access_token: 'EAAG-test-token' } };
    const denied = await runExecutor(
      'whatsapp_send',
      makeCtx('whatsapp_send', { to: '+90 532 123 45 67', text: 'selam', credential: '{{ $secrets.wa }}' }, { secrets, egress: DENY_ALL }),
    );
    expect(denied.kind === 'error' && denied.error.code).toBe('EGRESS_DENIED');
    const bad = await runExecutor('whatsapp_send', makeCtx('whatsapp_send', { to: '12', text: 'selam', credential: '{{ $secrets.wa }}' }, { secrets }));
    expect(bad.kind === 'error' && bad.error.code).toBe('VALIDATION_FAILED');
  });
});
