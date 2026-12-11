import { EngineError } from '@otonom/shared';
import { applyOverrides, parseOrThrow, persistableParams, resolvePublic, type ExecutorResult, type NodeExecutionContext, type NodeExecutor } from './executor-context.js';
import { parseFileRef } from './files.js';
import { PDF_MAX_BYTES, PdfTextParamsSchema } from './node-types.js';
import { fetchBinary } from './utility-nodes.js';

/**
 * pdf_text: extracts the text layer of a PDF (from a URL or base64) with pdf.js (via `unpdf`, a build
 * without eval / new Function). Scanned PDFs have no text layer: the node reports has_text = false
 * instead of failing, so a flow can branch to image_analyze.
 */

function resolvedParams(ctx: NodeExecutionContext): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ctx.node.params)) out[k] = resolvePublic(ctx, v);
  return applyOverrides(ctx, out);
}

function optionalNumber(v: unknown): unknown {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'string' && /^\s*-?\d+([.,]\d+)?\s*$/.test(v)) return Number(v.replace(',', '.'));
  return v;
}

const optionalText = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

/**
 * Decodes a base64 value that may carry a data: URL prefix and whitespace.
 * Returns the bytes and the media type named in the prefix (if any).
 */
export function decodeBase64Input(raw: string, field: string, maxBytes: number): { bytes: Buffer; mime: string | undefined } {
  let data = raw.trim();
  let mime: string | undefined;
  const m = /^data:([\w.+-]+\/[\w.+-]+)?(?:;[^,]*)?;base64,/i.exec(data);
  if (m) {
    mime = m[1]?.toLowerCase();
    data = data.slice(m[0].length);
  }
  data = data.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(data) || data.length === 0) {
    throw new EngineError('VALIDATION_FAILED', `${field} is not valid base64`);
  }
  const bytes = Buffer.from(data, data.includes('-') || data.includes('_') ? 'base64url' : 'base64');
  if (bytes.length > maxBytes) throw new EngineError('VALIDATION_FAILED', `${field} is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
  return { bytes, mime };
}

/**
 * Persisted input must not carry the (large, possibly personal) document itself. `keys` always hold
 * base64; `urlKeys` are only replaced when they carry a data: URL (web addresses and dosya:// stay).
 */
export function describeBinaryParams(input: Record<string, unknown>, keys: readonly string[], urlKeys: readonly string[] = []): Record<string, unknown> {
  const out = { ...input };
  const describe = (v: string): string => `<base64, ~${Math.round((v.length * 3) / 4 / 1024)} KB>`;
  for (const k of keys) {
    const v = out[k];
    if (typeof v === 'string' && v.length > 0) out[k] = describe(v);
  }
  for (const k of urlKeys) {
    const v = out[k];
    if (typeof v === 'string' && /^\s*data:/i.test(v)) out[k] = describe(v);
  }
  return out;
}

/**
 * Loads a document from a dosya:// reference (uploaded in the UI), a data: URL or a web address
 * (egress-checked). Returns the bytes and where they came from.
 */
export async function loadBinary(
  ctx: NodeExecutionContext,
  ref: string,
  opts: { accept: string; maxBytes: number; field: string },
): Promise<{ bytes: Buffer; source: string; name?: string | undefined }> {
  const id = parseFileRef(ref);
  if (id) {
    const file = await ctx.services.files.get(id);
    if (!file) {
      throw new EngineError('VALIDATION_FAILED', `${opts.field}: the uploaded file was not found or has expired (uploads are kept for a limited time); pick the file again`);
    }
    if (file.content.length > opts.maxBytes) throw new EngineError('VALIDATION_FAILED', `${opts.field}: the file is larger than ${Math.round(opts.maxBytes / 1024 / 1024)} MB`);
    return { bytes: file.content, source: `dosya:${file.name}`, name: file.name };
  }
  if (/^\s*data:/i.test(ref)) return { bytes: decodeBase64Input(ref, opts.field, opts.maxBytes).bytes, source: 'base64' };
  if (/^\s*(?:[a-z]:[\\/]|[\\/~]|file:)/i.test(ref)) {
    throw new EngineError(
      'VALIDATION_FAILED',
      `${opts.field}: "${ref.slice(0, 120)}" is a path on your computer; the server cannot read it. Use the "📎 Dosya seç" button to upload the file`,
    );
  }
  const doc = await fetchBinary(ctx, ref, opts.accept, opts.maxBytes);
  return { bytes: doc.body, source: doc.url };
}

const tidyPdfText = (s: string): string =>
  s
    .replace(/\u0000/g, '')
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** pdf.js signals a password with a PasswordException. */
const isPasswordError = (err: unknown): boolean => err instanceof Error && (err.name === 'PasswordException' || /password/i.test(err.message));

export const pdfText: NodeExecutor = async (ctx): Promise<ExecutorResult> => {
  const input = describeBinaryParams(persistableParams(ctx, [], []), ['data_base64'], ['url']);
  const p = resolvedParams(ctx);
  const params = parseOrThrow(
    PdfTextParamsSchema,
    {
      url: optionalText(p.url),
      data_base64: optionalText(p.data_base64),
      max_pages: optionalNumber(p.max_pages),
      max_chars: optionalNumber(p.max_chars),
    },
    'pdf_text params',
  );

  let bytes: Buffer;
  let source: string;
  if (params.data_base64) {
    bytes = decodeBase64Input(params.data_base64, 'data_base64', PDF_MAX_BYTES).bytes;
    source = 'base64';
  } else if (params.url) {
    ({ bytes, source } = await loadBinary(ctx, params.url, { accept: 'application/pdf,*/*;q=0.5', maxBytes: PDF_MAX_BYTES, field: 'url' }));
  } else {
    throw new EngineError('VALIDATION_FAILED', 'Give the PDF as url or data_base64');
  }
  // A PDF starts with "%PDF-" (some writers put a few junk bytes first).
  if (!bytes.subarray(0, 1_024).includes('%PDF-')) {
    throw new EngineError('VALIDATION_FAILED', 'The file is not a PDF (it does not start with %PDF-)');
  }

  const { getDocumentProxy, extractText, getMeta } = await import('unpdf');
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    pdf = await getDocumentProxy(new Uint8Array(bytes), { disableFontFace: true, stopAtErrors: false });
  } catch (err) {
    if (isPasswordError(err)) throw new EngineError('VALIDATION_FAILED', 'The PDF is password protected');
    throw new EngineError('VALIDATION_FAILED', `The PDF could not be read: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400));
  }
  try {
    const total = pdf.numPages;
    const count = Math.min(total, params.max_pages);
    const pages = Array.from({ length: count }, (_, i) => i + 1);
    const { text: pageTexts } = await extractText(pdf, { pages, mergePages: false });
    const text = tidyPdfText(pageTexts.map((t) => tidyPdfText(t)).filter(Boolean).join('\n\n'));
    let title = '';
    try {
      const meta = await getMeta(pdf);
      const t = meta.info.Title;
      if (typeof t === 'string') title = t.trim().slice(0, 500);
    } catch {
      /* metadata is optional */
    }
    const truncated = text.length > params.max_chars || count < total;
    return {
      kind: 'ok',
      payload: ctx.redactor.redact({
        text: text.length > params.max_chars ? `${text.slice(0, params.max_chars)}…` : text,
        title,
        pages: count,
        total_pages: total,
        length: text.length,
        truncated,
        // Scanned documents have no text layer; analyse their pages as images instead.
        has_text: text.replace(/\s/g, '').length > 0,
        source,
      }),
      input,
      sandboxed: false,
    };
  } finally {
    // Frees the worker-side document and its caches.
    await pdf.loadingTask.destroy().catch(() => undefined);
  }
};
