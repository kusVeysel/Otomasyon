import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { CompletionRequest, LlmClient } from '@otonom/agent-runtime';
import {
  cleanFileName,
  decodeBase64Input,
  fileRef,
  parseFileRef,
  retryAfterMs,
  sniffUpload,
  type FileStore,
  runExecutor,
  sniffImage,
  validateWorkflow,
  type EgressPolicy,
  type NodeExecutionContext,
  type NodeType,
} from '@otonom/orchestrator';
import { createLogger, EngineError, isEngineError, Redactor } from '@otonom/shared';

const LOCAL: EgressPolicy = { allowlist: ['127.0.0.1'], allowPrivateNetworks: true, maxResponseBytes: 1_000_000 };
const DENY_ALL: EgressPolicy = { allowlist: [], allowPrivateNetworks: false, maxResponseBytes: 1_000_000 };
const noLlm: LlmClient = { complete: () => Promise.reject(new Error('the local LLM should not be called here')) };

function makeCtx(
  type: NodeType,
  params: Record<string, unknown>,
  opts: { secrets?: Record<string, unknown>; egress?: EgressPolicy; llm?: LlmClient; files?: Record<string, { name: string; content: Buffer }> } = {},
): NodeExecutionContext {
  const secrets = opts.secrets ?? {};
  return {
    node: { id: 'n1', type, depends_on: ['$trigger'], params, retry: { max_attempts: 1, base_delay_ms: 10, max_delay_ms: 10, jitter_ms: 0 }, on_error: 'stop' },
    nodeRun: { id: '00000000-0000-4000-8000-000000000001', agent_state: null },
    execution: { trace_id: null },
    scope: { trigger: {}, nodes: {}, vars: {} },
    attempt: 1,
    idempotencyKey: 'test-key',
    timeoutMs: 10_000,
    redactor: new Redactor(),
    services: {
      sandbox: {},
      llm: opts.llm ?? noLlm,
      vault: { resolve: (name: string) => (name in secrets ? Promise.resolve(secrets[name]) : Promise.reject(new Error(`unknown secret ${name}`))) },
      egress: opts.egress ?? LOCAL,
      files: {
        get: (id: string) => {
          const f = opts.files?.[id];
          return Promise.resolve(f ? { id, name: f.name, mime: 'application/pdf', size_bytes: f.content.length, sha256: '', expires_at: new Date(), content: f.content } : null);
        },
      } satisfies FileStore,
      describeSubworkflows: () => Promise.resolve([]),
      logger: createLogger({ service: 'test', level: 'error', sink: () => undefined }),
    },
  } as unknown as NodeExecutionContext;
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

/** A small, valid PDF (Helvetica, one text line per entry) with correct xref offsets. */
function makePdf(pages: string[][], title?: string): Buffer {
  const esc = (s: string): string => s.replace(/[\\()]/g, '\\$&');
  const objs: string[] = [];
  const n = pages.length;
  // 1 catalog, 2 pages, 3 font, 4 info, then (page, content) pairs.
  const pageIds = pages.map((_, i) => 5 + i * 2);
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${n} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  objs.push(`<< /Title (${esc(title ?? '')}) >>`);
  pages.forEach((lines, i) => {
    const stream = `BT /F1 12 Tf 72 720 Td ${lines.map((l, j) => `${j ? '0 -16 Td ' : ''}(${esc(l)}) Tj`).join(' ')} ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageIds[i]! + 1} 0 R >>`);
    objs.push(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 4 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// 1x1 transparent PNG.
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

async function expectError(p: Promise<unknown>, re: RegExp): Promise<void> {
  try {
    const r = (await p) as { kind?: string; error?: { message?: string } };
    if (r && r.kind === 'error') {
      expect(r.error?.message ?? '').toMatch(re);
      return;
    }
  } catch (err) {
    expect(isEngineError(err) || err instanceof Error).toBe(true);
    expect((err as Error).message).toMatch(re);
    return;
  }
  throw new Error(`expected an error matching ${re}`);
}

describe('base64 input and image sniffing', () => {
  it('accepts data URLs and plain base64, rejects junk and oversize', () => {
    const plain = decodeBase64Input(PNG_1PX.toString('base64'), 'x', 1_000);
    expect(plain.bytes.equals(PNG_1PX)).toBe(true);
    const url = decodeBase64Input(`data:image/png;base64,${PNG_1PX.toString('base64')}`, 'x', 1_000);
    expect(url.mime).toBe('image/png');
    expect(url.bytes.equals(PNG_1PX)).toBe(true);
    expect(() => decodeBase64Input('not base64 !!', 'x', 1_000)).toThrow(/not valid base64/);
    expect(() => decodeBase64Input(PNG_1PX.toString('base64'), 'x', 10)).toThrow(/larger than/);
  });

  it('recognises PNG/JPEG/GIF/WebP and explains HEIC and PDF', () => {
    expect(sniffImage(PNG_1PX)).toBe('image/png');
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('image/jpeg');
    expect(sniffImage(Buffer.from('GIF89a......', 'latin1'))).toBe('image/gif');
    expect(sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1'))).toBe('image/webp');
    expect(() => sniffImage(Buffer.from('\0\0\0\x18ftypheic\0\0', 'latin1'))).toThrow(/HEIC/);
    expect(() => sniffImage(Buffer.from('%PDF-1.4\n', 'latin1'))).toThrow(/pdf_text/);
    expect(() => sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toThrow(/Unsupported image format/);
  });
});

describe('pdf_text', () => {
  it('extracts text, page counts and title from base64', async () => {
    const pdf = makePdf([['Merhaba Dunya', 'Fatura no: 2026-15'], ['Ikinci sayfa']], 'Test belgesi');
    const r = await runExecutor('pdf_text', makeCtx('pdf_text', { data_base64: pdf.toString('base64') }));
    expect(r.kind).toBe('ok');
    const p = (r as { payload: Record<string, unknown> }).payload;
    expect(p.text).toContain('Merhaba Dunya');
    expect(p.text).toContain('Ikinci sayfa');
    expect(p).toMatchObject({ pages: 2, total_pages: 2, has_text: true, truncated: false, title: 'Test belgesi', source: 'base64' });
    // The document itself is not persisted with the run input.
    expect(String((r as { input: Record<string, unknown> }).input.data_base64)).toMatch(/^<base64, ~\d+ KB>$/);
  });

  it('respects max_pages and max_chars', async () => {
    const pdf = makePdf([['Birinci'], ['Ikinci'], ['Ucuncu']]);
    const r = await runExecutor('pdf_text', makeCtx('pdf_text', { data_base64: pdf.toString('base64'), max_pages: 2, max_chars: 100 }));
    const p = (r as { payload: Record<string, unknown> }).payload;
    expect(p).toMatchObject({ pages: 2, total_pages: 3, truncated: true });
    expect(p.text).toContain('Ikinci');
    expect(p.text).not.toContain('Ucuncu');
  });

  it('reports has_text = false for a PDF without a text layer', async () => {
    const r = await runExecutor('pdf_text', makeCtx('pdf_text', { data_base64: makePdf([[]]).toString('base64') }));
    expect((r as { payload: Record<string, unknown> }).payload).toMatchObject({ has_text: false, text: '' });
  });

  it('downloads from a URL through the egress policy and rejects non-PDFs', async () => {
    const pdf = makePdf([['Uzaktan gelen belge']]);
    await withHttpServer(
      (req, res) => {
        if (req.url === '/belge.pdf') {
          res.writeHead(200, { 'content-type': 'application/pdf' });
          res.end(pdf);
        } else {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<html>not a pdf</html>');
        }
      },
      async (base) => {
        const ok = await runExecutor('pdf_text', makeCtx('pdf_text', { url: `${base}/belge.pdf` }));
        expect((ok as { payload: Record<string, unknown> }).payload).toMatchObject({ source: `${base}/belge.pdf`, has_text: true });
        await expectError(runExecutor('pdf_text', makeCtx('pdf_text', { url: `${base}/sayfa` })), /not a PDF/);
        await expectError(runExecutor('pdf_text', makeCtx('pdf_text', { url: `${base}/belge.pdf` }, { egress: DENY_ALL })), /not in the egress allowlist/);
      },
    );
  });

  it('is validated at definition time', () => {
    const r = validateWorkflow({ name: 't', trigger: { type: 'manual' }, nodes: [{ id: 'p', type: 'pdf_text', depends_on: ['$trigger'], params: {} }] });
    expect(r.ok).toBe(false);
    expect(r.ok ? [] : r.issues.map((i) => i.message)).toContain('give the PDF as url or data_base64');
  });
});

describe('image_analyze', () => {
  it('sends the image to the local model and uses the vision default model', async () => {
    let seen: CompletionRequest | undefined;
    const llm: LlmClient = {
      complete: (req) => {
        seen = req;
        return Promise.resolve({ content: JSON.stringify({ text: 'Bir piksel.' }), model: req.model ?? '?' });
      },
    };
    const r = await runExecutor('image_analyze', makeCtx('image_analyze', { provider: 'local', image_base64: PNG_1PX.toString('base64') }, { llm }));
    expect(r.kind).toBe('ok');
    const p = (r as { payload: Record<string, unknown> }).payload;
    expect(p).toMatchObject({ text: 'Bir piksel.', model: 'gemma3:4b', provider: 'local', image: { mime: 'image/png', bytes: PNG_1PX.length, source: 'base64' } });
    const user = seen?.messages.find((m) => m.role === 'user');
    expect(user?.images).toEqual([{ mime: 'image/png', data: PNG_1PX.toString('base64') }]);
    expect(user?.content).toMatch(/Bu görselde ne var/);
  });

  it('explains a missing local vision model', async () => {
    // The shape the Ollama client really throws: a generic message, the reason in details.body.
    const llm: LlmClient = {
      complete: () =>
        Promise.reject(new EngineError('LLM_ERROR', 'LLM server responded with HTTP 404', { retryable: false, details: { status: 404, body: '{"error":"model \'gemma3:4b\' not found"}' } })),
    };
    await expectError(runExecutor('image_analyze', makeCtx('image_analyze', { provider: 'local', image_base64: PNG_1PX.toString('base64') }, { llm })), /ollama pull gemma3:4b/);
  });

  it('downloads the image and sends it to an OpenAI-compatible API as a data URL', async () => {
    let body: Record<string, unknown> = {};
    await withHttpServer(
      (req, res) => {
        if (req.url === '/foto.png') {
          res.writeHead(200, { 'content-type': 'image/png' });
          res.end(PNG_1PX);
          return;
        }
        let s = '';
        req.on('data', (c: Buffer) => (s += c.toString('utf8')));
        req.on('end', () => {
          body = JSON.parse(s) as Record<string, unknown>;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ model: 'vision-test', choices: [{ message: { content: '{"nesne":"piksel"}' } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
        });
      },
      async (base) => {
        const r = await runExecutor(
          'image_analyze',
          makeCtx(
            'image_analyze',
            { provider: 'openai', image_url: `${base}/foto.png`, prompt: 'Ne görüyorsun?', json: true, credential: '{{ $secrets.o }}' },
            { secrets: { o: { api_key: 'sk-test', base_url: `${base}/v1` } } },
          ),
        );
        expect((r as { payload: Record<string, unknown> }).payload).toMatchObject({ json: { nesne: 'piksel' }, model: 'vision-test', image: { mime: 'image/png' } });
      },
    );
    const messages = body.messages as { role: string; content: unknown }[];
    const user = messages.find((m) => m.role === 'user');
    expect(user?.content).toEqual([
      { type: 'text', text: 'Ne görüyorsun?' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_1PX.toString('base64')}` } },
    ]);
  });

  it('rejects unsupported formats and requires an image and a credential at definition time', async () => {
    await expectError(runExecutor('image_analyze', makeCtx('image_analyze', { provider: 'local', image_base64: Buffer.from('<svg/>').toString('base64') })), /Unsupported image format/);
    const r = validateWorkflow({ name: 't', trigger: { type: 'manual' }, nodes: [{ id: 'g', type: 'image_analyze', depends_on: ['$trigger'], params: { provider: 'gemini', prompt: 'x' } }] });
    const msgs = r.ok ? [] : r.issues.map((i) => i.message);
    expect(msgs).toContain('give the image as image_url or image_base64');
    expect(msgs).toContain('a credential is required for provider "gemini"');
    // The prompt may be left empty: the node then describes the image (default question).
    const noPrompt = validateWorkflow({ name: 't', trigger: { type: 'manual' }, nodes: [{ id: 'g', type: 'image_analyze', depends_on: ['$trigger'], params: { provider: 'local', image_url: '{{ $trigger.gorsel_adresi }}' } }] });
    expect(noPrompt.ok ? [] : noPrompt.issues.map((i) => i.message)).toEqual([]);
  });
});

describe('uploaded files (📎 Dosya seç)', () => {
  const ID = '11111111-2222-4333-8444-555555555555';

  it('parses dosya:// references and sniffs upload types', () => {
    expect(parseFileRef(fileRef(ID, 'Fatura Kasım.pdf'))).toBe(ID);
    expect(parseFileRef(`dosya://${ID.toUpperCase()}`)).toBe(ID);
    expect(parseFileRef('https://example.com/a.pdf')).toBeNull();
    expect(parseFileRef('dosya://not-a-uuid/x.pdf')).toBeNull();
    expect(sniffUpload(PNG_1PX)).toBe('image/png');
    expect(sniffUpload(Buffer.from('%PDF-1.7\n'))).toBe('application/pdf');
    expect(sniffUpload(Buffer.from('MZ\x90\x00 not allowed'))).toBeNull();
    expect(cleanFileName('C:\\Users\\a\\İndirilenler\\fatura<1>.pdf')).toBe('fatura1.pdf');
  });

  it('pdf_text reads an uploaded file through its reference and keeps only the name in the run record', async () => {
    const pdf = makePdf([['Yerel dosyadan okundu']], 'Yerel');
    const ctx = makeCtx('pdf_text', { url: fileRef(ID, 'fatura.pdf') }, { files: { [ID]: { name: 'fatura.pdf', content: pdf } } });
    const out = await runExecutor('pdf_text', ctx);
    expect(out.kind).toBe('ok');
    const payload = (out as { payload: { text: string; source: string } }).payload;
    expect((out as { input: Record<string, unknown> }).input.url).toBe(fileRef(ID, 'fatura.pdf'));
    expect(payload.text).toContain('Yerel dosyadan okundu');
    expect(payload.source).toBe('dosya:fatura.pdf');
  });

  it('explains expired uploads and computer paths', async () => {
    await expectError(runExecutor('pdf_text', makeCtx('pdf_text', { url: fileRef(ID, 'x.pdf') })), /not found or has expired/);
    for (const p of ['~/veysel/İndirilenler/İzmir.png', 'C:\\Users\\v\\a.pdf', '/home/v/a.pdf', 'file:///C:/a.pdf']) {
      await expectError(runExecutor('image_analyze', makeCtx('image_analyze', { provider: 'local', image_url: p, prompt: 'x' })), /path on your computer.*Dosya seç/);
    }
  });

  it('image_analyze accepts a data: URL in image_url and does not persist it', async () => {
    let sent: CompletionRequest | undefined;
    const llm: LlmClient = { complete: (req) => { sent = req; return Promise.resolve({ content: 'bir nokta', model: 'gemma3:4b' }); } };
    const ctx = makeCtx('image_analyze', { provider: 'local', image_url: `data:image/png;base64,${PNG_1PX.toString('base64')}`, prompt: 'ne var?' }, { llm });
    const out = await runExecutor('image_analyze', ctx);
    expect(out.kind).toBe('ok');
    expect(sent?.messages.at(-1)?.images?.[0]?.mime).toBe('image/png');
    expect(String((out as { input: Record<string, unknown> }).input.image_url)).toMatch(/^<base64, ~\d+ KB>$/);
  });
});

describe('image_analyze JSON output', () => {
  it('unwraps a one-element list around the requested object', async () => {
    const llm: LlmClient = { complete: () => Promise.resolve({ content: '[{"baslik": "Karınca", "etiketler": ["böcek"]}]', model: 'gemma3:4b' }) };
    const r = await runExecutor('image_analyze', makeCtx('image_analyze', { provider: 'local', image_base64: PNG_1PX.toString('base64'), prompt: 'JSON ver', json: true }, { llm }));
    expect(r.kind).toBe('ok');
    expect((r as { payload: { json: unknown } }).payload.json).toEqual({ baslik: 'Karınca', etiketler: ['böcek'] });
  });
});

describe('provider overload handling', () => {
  it('turns Retry-After into a retry delay, defaulting to 15 s', () => {
    expect(retryAfterMs(undefined)).toBe(15_000);
    expect(retryAfterMs('7')).toBe(7_000);
    expect(retryAfterMs('100000')).toBe(300_000);
    expect(retryAfterMs('garbage')).toBe(15_000);
    const inTen = new Date(Date.now() + 10_000).toUTCString();
    expect(retryAfterMs(inTen)).toBeGreaterThan(8_000);
  });
});
