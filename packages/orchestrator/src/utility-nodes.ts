import { EngineError } from '@otonom/shared';
import { applyOverrides, parseOrThrow, persistableParams, resolvePublic, type ExecutorResult, type NodeExecutionContext, type NodeExecutor } from './executor-context.js';
import { httpStatusError, safeHttpRequest } from './http-client.js';
import {
  ConditionParamsSchema,
  DateTimeParamsSchema,
  RssReadParamsSchema,
  WebPageParamsSchema,
  type ConditionOperator,
} from './node-types.js';
import { assertTimeZone, zonedParts } from './schedule.js';

function resolvedParams(ctx: NodeExecutionContext): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ctx.node.params)) out[k] = resolvePublic(ctx, v);
  return applyOverrides(ctx, out);
}

/** Numeric strings from forms and templates ("3", "0,5") become numbers; everything else is kept. */
function numeric(v: unknown): unknown {
  if (typeof v === 'string' && /^\s*-?\d+(?:[.,]\d+)?\s*$/.test(v)) return Number(v.trim().replace(',', '.'));
  return v;
}

function optionalNumber(v: unknown): unknown {
  return v === undefined || v === null || v === '' ? undefined : numeric(v);
}

// ---- condition ------------------------------------------------------------------------------------

const TRUE_WORDS = new Set(['true', '1', 'evet', 'yes', 'doğru', 'dogru', 'on', 'açık', 'acik']);

function asNumber(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^\s*-?\d+(?:[.,]\d+)?\s*$/.test(v)) return Number(v.trim().replace(',', '.'));
  return Number.NaN;
}

function asComparable(v: unknown, caseSensitive: boolean): string {
  const s = v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return caseSensitive ? s.trim() : s.trim().toLocaleLowerCase('tr');
}

function isEmpty(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'object') return Object.keys(v).length === 0;
  return false;
}

function looseEquals(a: unknown, b: unknown, cs: boolean): boolean {
  const na = asNumber(a);
  const nb = asNumber(b);
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return na === nb;
  if (typeof a === 'boolean' || typeof b === 'boolean') return isTrue(a) === isTrue(b);
  return asComparable(a, cs) === asComparable(b, cs);
}

function isTrue(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  return TRUE_WORDS.has(asComparable(v, false));
}

function order(a: unknown, b: unknown, cs: boolean): number {
  const na = asNumber(a);
  const nb = asNumber(b);
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
  return asComparable(a, cs).localeCompare(asComparable(b, cs), 'tr');
}

/** Evaluates a condition the way a non-programmer expects: numbers compare as numbers, text ignores case. */
export function evaluateCondition(value: unknown, operator: ConditionOperator, compare: unknown, caseSensitive = false): boolean {
  const cs = caseSensitive;
  switch (operator) {
    case 'equals':
      return looseEquals(value, compare, cs);
    case 'not_equals':
      return !looseEquals(value, compare, cs);
    case 'contains':
      return Array.isArray(value) ? value.some((x) => looseEquals(x, compare, cs)) : asComparable(value, cs).includes(asComparable(compare, cs));
    case 'not_contains':
      return !evaluateCondition(value, 'contains', compare, cs);
    case 'starts_with':
      return asComparable(value, cs).startsWith(asComparable(compare, cs));
    case 'ends_with':
      return asComparable(value, cs).endsWith(asComparable(compare, cs));
    case 'gt':
      return order(value, compare, cs) > 0;
    case 'gte':
      return order(value, compare, cs) >= 0;
    case 'lt':
      return order(value, compare, cs) < 0;
    case 'lte':
      return order(value, compare, cs) <= 0;
    case 'is_empty':
      return isEmpty(value);
    case 'is_not_empty':
      return !isEmpty(value);
    case 'is_true':
      return isTrue(value);
    case 'is_false':
      return !isTrue(value);
  }
}

export const condition: NodeExecutor = async (ctx): Promise<ExecutorResult> => {
  const input = persistableParams(ctx, [], []);
  const params = parseOrThrow(ConditionParamsSchema, resolvedParams(ctx), 'condition params');
  const passed = evaluateCondition(params.value, params.operator, params.compare, params.case_sensitive);
  return { kind: 'ok', payload: ctx.redactor.redact({ passed, failed: !passed, value: params.value ?? null }), input, sandboxed: false };
};

// ---- HTML / XML text extraction ---------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™', euro: '€',
  deg: '°', times: '×', ccedil: 'ç', Ccedil: 'Ç', ouml: 'ö', Ouml: 'Ö', uuml: 'ü', Uuml: 'Ü', iacute: 'í', eacute: 'é',
  aacute: 'á', agrave: 'à', egrave: 'è', acirc: 'â', icirc: 'î', ucirc: 'û', szlig: 'ß', shy: '',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return NAMED_ENTITIES[e] ?? m;
  });
}

function stripCdata(s: string): string {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

function tidy(text: string): string {
  return text
    .replace(/[ \t\f\v ]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Blanks "<" and ">" inside quoted attribute values (e.g. data-mw='{"html":"<span>…"}'), so that the
 * simple tag patterns below always end a tag at its real closing bracket. Single linear scan.
 */
function neutralizeAttributes(html: string): string {
  let out = '';
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    const next = html.charCodeAt(lt + 1);
    const isTag = (next >= 65 && next <= 90) || (next >= 97 && next <= 122) || next === 47; // letter or "/"
    if (!isTag) {
      out += '<';
      i = lt + 1;
      continue;
    }
    let j = lt + 1;
    let quote = '';
    let tag = '<';
    for (; j < n; j++) {
      const c = html[j] as string;
      if (quote) {
        if (c === quote) quote = '';
        tag += c === '<' || c === '>' ? ' ' : c;
      } else if (c === '"' || c === "'") {
        quote = c;
        tag += c;
      } else if (c === '>') {
        tag += c;
        break;
      } else tag += c;
    }
    out += tag;
    i = j + 1;
  }
  return out;
}

const visibleLength =(html: string): number => decodeEntities(html.replace(/<[^>]+>/g, '')).replace(/\s+/g, '').length;

/**
 * Removes navigation-like blocks: lists that are mostly links (language pickers, menus, tag clouds),
 * footnote markers and "edit" links. Innermost lists are judged first so nested menus go too.
 */
function dropBoilerplate(html: string): string {
  let out = html
    .replace(/<sup\b[^>]*class=["'][^"']*reference[^"']*["'][^>]*>[\s\S]*?<\/sup>/gi, '')
    .replace(/<span\b[^>]*class=["'][^"']*(?:mw-editsection|noprint)[^"']*["'][^>]*>[\s\S]*?<\/span>/gi, '');
  for (let pass = 0; pass < 3; pass++) {
    const next = out.replace(/<(ul|ol)\b[^>]*>((?:(?!<(?:ul|ol)\b)[\s\S])*?)<\/\1>/gi, (block: string, _tag: string, inner: string) => {
      const items = (inner.match(/<li\b/gi) ?? []).length;
      const total = visibleLength(inner);
      if (items < 4 || total === 0) return block;
      const linked = (inner.match(/<a\b[^>]*>[\s\S]*?<\/a>/gi) ?? []).reduce((n, a) => n + visibleLength(a), 0);
      // Mostly links with short items: navigation, not content.
      return linked / total > 0.75 && total / items < 60 ? ' ' : block.replace(/<(\/?)(ul|ol)\b/gi, '<$1x$2');
    });
    if (next === out) break;
    out = next;
  }
  // Lists kept on an earlier pass were renamed so the outer pass can see them; restore the names.
  return out.replace(/<(\/?)x(ul|ol)\b/gi, '<$1$2');
}

/** Readable text from an HTML document or fragment (no DOM; good enough for summarising with an LLM). */
export function htmlToText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? tidy(decodeEntities(stripCdata(titleMatch[1] ?? '').replace(/<[^>]+>/g, ''))).replace(/\n/g, ' ') : '';
  let body = neutralizeAttributes(html.replace(/<!--[\s\S]*?-->/g, ' '));
  for (const tag of ['head', 'script', 'style', 'noscript', 'svg', 'template', 'iframe', 'nav', 'footer', 'form', 'button', 'select']) {
    body = body.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), ' ');
  }
  // Prefer the main content when the page marks it.
  const main = /<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(body);
  if (main && (main[2] ?? '').replace(/<[^>]+>/g, '').trim().length > 200) body = main[2] ?? body;
  body = dropBoilerplate(body);
  body = body
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n• ')
    .replace(/<\/(p|div|section|article|header|h[1-6]|li|tr|table|ul|ol|blockquote|pre|dd|dt|figure|figcaption)>/gi, '\n')
    .replace(/<(p|div|section|h[1-6]|tr|table|ul|ol|blockquote|pre)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, ' ');
  return { title, text: tidy(decodeEntities(stripCdata(body))) };
}

function firstTag(xml: string, names: string[]): string | undefined {
  for (const name of names) {
    const re = new RegExp(`<${name.replace(':', '\\:')}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name.replace(':', '\\:')}>`, 'i');
    const m = re.exec(xml);
    if (m && (m[1] ?? '').trim() !== '') return m[1];
  }
  return undefined;
}

function plain(fragment: string | undefined): string {
  if (fragment === undefined) return '';
  const unwrapped = stripCdata(fragment);
  // Escaped HTML inside RSS descriptions is decoded first, then stripped.
  return htmlToText(decodeEntities(unwrapped)).text.replace(/\n+/g, ' ');
}

export interface FeedItem {
  title: string;
  link: string;
  date: string;
  summary: string;
}

/** Parses RSS 2.0 / RSS 1.0 / Atom without a DOM. */
export function parseFeed(xml: string, limit: number): { title: string; items: FeedItem[] } {
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) ?? [];
  const firstBlock = blocks[0] ? xml.indexOf(blocks[0]) : xml.length;
  const head = xml.slice(0, firstBlock);
  const items: FeedItem[] = [];
  for (const b of blocks.slice(0, limit)) {
    let link = plain(firstTag(b, ['link'])).trim();
    if (!link) {
      const alt = /<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i.exec(b) ?? /<link\b[^>]*href=["']([^"']+)["']/i.exec(b);
      link = alt ? decodeEntities(alt[1] ?? '') : '';
    }
    if (!link) link = plain(firstTag(b, ['guid', 'id'])).trim();
    const summary = plain(firstTag(b, ['description', 'summary', 'content:encoded', 'content']));
    items.push({
      title: plain(firstTag(b, ['title'])).trim(),
      link,
      date: plain(firstTag(b, ['pubDate', 'published', 'updated', 'dc:date'])).trim(),
      summary: summary.length > 500 ? `${summary.slice(0, 500)}…` : summary,
    });
  }
  return { title: plain(firstTag(head, ['title'])).trim(), items };
}

// ---- fetching ------------------------------------------------------------------------------------------

function charsetOf(contentType: string, body: Buffer): string {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
  if (fromHeader) return fromHeader;
  const head = body.subarray(0, 2048).toString('latin1');
  return /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ?? /<\?xml[^>]+encoding=["']([\w-]+)/i.exec(head)?.[1] ?? 'utf-8';
}

function decodeBody(body: Buffer, contentType: string): string {
  try {
    return new TextDecoder(charsetOf(contentType, body)).decode(body);
  } catch {
    return body.toString('utf8');
  }
}

/** GET with up to 5 redirects; every hop is re-checked against the egress policy. */
/**
 * GET with up to 5 redirects, each hop re-checked by the egress policy. Returns the raw body; HTTP errors throw.
 * `maxBytes` may raise the response limit for binary documents (PDFs) without changing it globally.
 */
export async function fetchBinary(
  ctx: NodeExecutionContext,
  rawUrl: string,
  accept: string,
  maxBytes?: number,
): Promise<{ url: string; status: number; contentType: string; body: Buffer }> {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new EngineError('VALIDATION_FAILED', `url: "${rawUrl}" is not a valid address (it must start with https://)`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new EngineError('VALIDATION_FAILED', 'url must use http or https');
  const policy = maxBytes === undefined ? ctx.services.egress : { ...ctx.services.egress, maxResponseBytes: Math.max(ctx.services.egress.maxResponseBytes, maxBytes) };
  for (let hop = 0; hop <= 5; hop++) {
    const res = await safeHttpRequest(
      {
        method: 'GET',
        url: url.toString(),
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; OtonomSistem/1.0)', accept, 'accept-language': 'tr,en;q=0.8' },
        timeoutMs: ctx.timeoutMs,
      },
      policy,
    );
    const location = res.headers.location;
    if (res.status >= 300 && res.status < 400 && location) {
      url = new URL(location, url);
      continue;
    }
    const contentType = res.headers['content-type'] ?? '';
    const err = httpStatusError(res.status, undefined, ctx.redactor.redactString(decodeBody(res.body.subarray(0, 500), contentType)));
    if (err) throw err;
    return { url: url.toString(), status: res.status, contentType, body: res.body };
  }
  throw new EngineError('UPSTREAM_HTTP_ERROR', 'Too many redirects (more than 5)');
}

export async function fetchDocument(ctx: NodeExecutionContext, rawUrl: string, accept: string): Promise<{ url: string; status: number; contentType: string; text: string }> {
  const doc = await fetchBinary(ctx, rawUrl, accept);
  return { url: doc.url, status: doc.status, contentType: doc.contentType, text: decodeBody(doc.body, doc.contentType) };
}

export const webPage: NodeExecutor = async (ctx): Promise<ExecutorResult> => {
  const input = persistableParams(ctx, [], []);
  const p = resolvedParams(ctx);
  const params = parseOrThrow(WebPageParamsSchema, { ...p, url: String(p.url ?? ''), max_chars: optionalNumber(p.max_chars) }, 'web_page params');
  const doc = await fetchDocument(ctx, params.url, 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5');
  if (!/html|text\/plain|xml/i.test(doc.contentType) && doc.contentType !== '') {
    throw new EngineError('VALIDATION_FAILED', `The address returned "${doc.contentType}", not a web page`);
  }
  const { title, text } = /html|xml/i.test(doc.contentType) || /<html|<body|<p[\s>]/i.test(doc.text.slice(0, 4096)) ? htmlToText(doc.text) : { title: '', text: tidy(doc.text) };
  const truncated = text.length > params.max_chars;
  return {
    kind: 'ok',
    payload: ctx.redactor.redact({ url: doc.url, status: doc.status, title, text: truncated ? `${text.slice(0, params.max_chars)}…` : text, length: text.length, truncated }),
    input,
    sandboxed: false,
  };
};

export const rssRead: NodeExecutor = async (ctx): Promise<ExecutorResult> => {
  const input = persistableParams(ctx, [], []);
  const p = resolvedParams(ctx);
  const params = parseOrThrow(RssReadParamsSchema, { ...p, url: String(p.url ?? ''), limit: optionalNumber(p.limit) }, 'rss_read params');
  const doc = await fetchDocument(ctx, params.url, 'application/rss+xml,application/atom+xml,application/xml,text/xml;q=0.9,*/*;q=0.5');
  const feed = parseFeed(doc.text, params.limit);
  if (feed.items.length === 0 && !/<(rss|feed|rdf:RDF)\b/i.test(doc.text)) {
    throw new EngineError('VALIDATION_FAILED', 'The address did not return an RSS or Atom feed');
  }
  // A compact numbered list ready to drop into an LLM prompt or an e-mail.
  const text = feed.items.map((it, i) => `${i + 1}. ${it.title}${it.summary ? ` — ${it.summary}` : ''}${it.link ? `\n   ${it.link}` : ''}`).join('\n');
  return { kind: 'ok', payload: ctx.redactor.redact({ title: feed.title, count: feed.items.length, items: feed.items, text }), input, sandboxed: false };
};

// ---- datetime ----------------------------------------------------------------------------------------

const WEEKDAYS_TR = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
const MONTHS_TR = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
const pad = (n: number): string => String(n).padStart(2, '0');

export function describeDateTime(at: Date, timezone: string): Record<string, string | number> {
  const z = zonedParts(at, timezone);
  const weekday = WEEKDAYS_TR[z.weekday] ?? '';
  const monthName = MONTHS_TR[z.month - 1] ?? '';
  return {
    iso: at.toISOString(),
    date: `${pad(z.day)}.${pad(z.month)}.${z.year}`,
    time: `${pad(z.hour)}:${pad(z.minute)}`,
    text: `${z.day} ${monthName} ${z.year} ${weekday}, ${pad(z.hour)}:${pad(z.minute)}`,
    weekday,
    month_name: monthName,
    day: z.day,
    month: z.month,
    year: z.year,
    hour: z.hour,
    minute: z.minute,
    unix: Math.floor(at.getTime() / 1000),
    timezone,
  };
}

export const dateTime: NodeExecutor = async (ctx): Promise<ExecutorResult> => {
  const input = persistableParams(ctx, [], []);
  const p = resolvedParams(ctx);
  const params = parseOrThrow(
    DateTimeParamsSchema,
    { ...p, timezone: p.timezone === '' || p.timezone === null ? undefined : p.timezone, add_days: optionalNumber(p.add_days), add_hours: optionalNumber(p.add_hours) },
    'datetime params',
  );
  assertTimeZone(params.timezone);
  const at = new Date(Date.now() + params.add_days * 86_400_000 + params.add_hours * 3_600_000);
  return { kind: 'ok', payload: describeDateTime(at, params.timezone), input, sandboxed: false };
};
