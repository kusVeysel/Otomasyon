import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  cronMatches,
  describeDateTime,
  dueSlots,
  evaluateCondition,
  htmlToText,
  nextRun,
  parseCron,
  parseFeed,
  runExecutor,
  Scheduler,
  validateWorkflow,
  type EgressPolicy,
  type NodeExecutionContext,
  type NodeType,
} from '@otonom/orchestrator';
import { createLogger, Redactor } from '@otonom/shared';

const LOCAL: EgressPolicy = { allowlist: ['127.0.0.1'], allowPrivateNetworks: true, maxResponseBytes: 1_000_000 };
const DENY_ALL: EgressPolicy = { allowlist: [], allowPrivateNetworks: false, maxResponseBytes: 1_000_000 };
const silent = createLogger({ service: 'test', level: 'error', sink: () => undefined });

function makeCtx(type: NodeType, params: Record<string, unknown>, opts: { egress?: EgressPolicy; trigger?: unknown } = {}): NodeExecutionContext {
  return {
    node: { id: 'n1', type, depends_on: ['$trigger'], params, retry: { max_attempts: 1, base_delay_ms: 10, max_delay_ms: 10, jitter_ms: 0 }, on_error: 'stop' },
    nodeRun: { id: '00000000-0000-4000-8000-000000000001', agent_state: null },
    execution: { trace_id: null },
    scope: { trigger: opts.trigger ?? {}, nodes: {}, vars: {} },
    attempt: 1,
    idempotencyKey: 'test-key',
    timeoutMs: 5_000,
    redactor: new Redactor(),
    services: { sandbox: {}, llm: {}, vault: {}, egress: opts.egress ?? LOCAL, describeSubworkflows: () => Promise.resolve([]), logger: silent },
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

const issuesOf = (def: unknown): string[] => {
  const r = validateWorkflow(def);
  return r.ok ? [] : r.issues.map((i) => `${i.path}: ${i.message}`);
};

// ---- schedule ------------------------------------------------------------------------------------------

describe('cron schedule', () => {
  const IST = 'Europe/Istanbul'; // UTC+3, no DST

  it('parses lists, ranges and steps and rejects malformed fields', () => {
    const s = parseCron('*/15 8-18/2 * * 1-5');
    expect([...s.minute]).toEqual([0, 15, 30, 45]);
    expect([...s.hour]).toEqual([8, 10, 12, 14, 16, 18]);
    expect([...s.dow]).toEqual([1, 2, 3, 4, 5]);
    expect(parseCron('0 9 * * 7').dow.has(0)).toBe(true);
    for (const bad of ['* * * *', '60 * * * *', '* 24 * * *', '5-1 * * * *', 'a * * * *', '*/0 * * * *']) expect(() => parseCron(bad)).toThrow();
  });

  it('matches wall-clock time in the given time zone', () => {
    const spec = parseCron('0 8 * * *');
    expect(cronMatches(spec, new Date('2026-12-10T05:00:00Z'), IST)).toBe(true); // 08:00 in Istanbul
    expect(cronMatches(spec, new Date('2026-12-10T08:00:00Z'), IST)).toBe(false);
    expect(cronMatches(spec, new Date('2026-12-10T08:00:00Z'), 'UTC')).toBe(true);
  });

  it('uses OR semantics when both day fields are restricted', () => {
    const spec = parseCron('0 0 1 * 1'); // the 1st of the month OR any Monday
    expect(cronMatches(spec, new Date('2026-12-01T00:00:00Z'), 'UTC')).toBe(true); // Tuesday the 1st
    expect(cronMatches(spec, new Date('2026-12-07T00:00:00Z'), 'UTC')).toBe(true); // Monday
    expect(cronMatches(spec, new Date('2026-12-08T00:00:00Z'), 'UTC')).toBe(false);
  });

  it('computes due slots in a half-open window, clamped against long outages', () => {
    const every5 = parseCron('*/5 * * * *');
    const slots = dueSlots(every5, 'UTC', new Date('2026-12-10T10:00:00Z'), new Date('2026-12-10T10:10:30Z'), 60);
    expect(slots.map((d) => d.toISOString())).toEqual(['2026-12-10T10:05:00.000Z', '2026-12-10T10:10:00.000Z']);
    const clamped = dueSlots(parseCron('* * * * *'), 'UTC', new Date('2026-12-09T00:00:00Z'), new Date('2026-12-10T10:10:00Z'), 3);
    expect(clamped.map((d) => d.toISOString())).toEqual(['2026-12-10T10:08:00.000Z', '2026-12-10T10:09:00.000Z', '2026-12-10T10:10:00.000Z']);
    expect(nextRun(parseCron('30 7 * * *'), IST, new Date('2026-12-10T05:00:00Z'))?.toISOString()).toBe('2026-12-11T04:30:00.000Z');
  });

  it('validates the schedule trigger shape', () => {
    const node = { id: 'a', type: 'datetime', depends_on: ['$trigger'], params: {} };
    expect(issuesOf({ name: 'x', trigger: { type: 'schedule', schedule: { cron: '0 8 * * *' } }, nodes: [node] })).toEqual([]);
    expect(issuesOf({ name: 'x', trigger: { type: 'schedule' }, nodes: [node] }).join()).toMatch(/schedule .*required/);
    expect(issuesOf({ name: 'x', trigger: { type: 'schedule', schedule: { cron: '0 25 * * *' } }, nodes: [node] }).join()).toMatch(/trigger.schedule.cron/);
    expect(issuesOf({ name: 'x', trigger: { type: 'schedule', schedule: { cron: '0 8 * * *', timezone: 'Mars/Base' } }, nodes: [node] }).join()).toMatch(/time zone/);
    expect(issuesOf({ name: 'x', trigger: { type: 'manual', schedule: { cron: '0 8 * * *' } }, nodes: [node] }).join()).toMatch(/only valid/);
  });

  it('scheduler starts each slot once with a slot-derived idempotency key', async () => {
    let now = new Date('2026-12-10T04:58:30Z');
    const def = { name: 's', trigger: { type: 'schedule', schedule: { cron: '0 8 * * *', timezone: 'Europe/Istanbul', payload: { sehir: 'İzmir' } } }, nodes: [] };
    const pool = { query: () => Promise.resolve({ rows: [{ id: 'wf-1', version: 1, enabled: true, definition: def }] }) };
    const seen = new Set<string>();
    const calls: { key: string; payload: unknown; triggerType: string }[] = [];
    const engine = {
      createExecution: (p: { idempotencyKey?: string; payload: unknown; triggerType: string }) => {
        const key = p.idempotencyKey ?? '';
        const created = !seen.has(key);
        seen.add(key);
        if (created) calls.push({ key, payload: p.payload, triggerType: p.triggerType });
        return Promise.resolve({ created, execution: { id: `e-${calls.length}` } });
      },
    };
    const sched = new Scheduler({ pool, engine, logger: silent } as never, { now: () => now });
    expect(await sched.tick()).toBe(0);
    now = new Date('2026-12-10T05:00:10Z');
    expect(await sched.tick()).toBe(1);
    expect(await sched.tick()).toBe(0); // same minute again
    // A second scheduler (another worker / a restart) cannot start the slot again.
    const other = new Scheduler({ pool, engine, logger: silent } as never, { now: () => now });
    expect(await other.tick()).toBe(0);
    expect(calls).toEqual([{ key: 'schedule:2026-12-10T05:00:00.000Z', payload: { sehir: 'İzmir' }, triggerType: 'schedule' }]);
  });
});

// ---- condition ---------------------------------------------------------------------------------------

describe('condition node', () => {
  it('compares numbers as numbers and text without case (Turkish aware)', () => {
    expect(evaluateCondition('10', 'gt', 9)).toBe(true);
    expect(evaluateCondition('9', 'gt', '10')).toBe(false);
    expect(evaluateCondition('2,5', 'equals', 2.5)).toBe(true);
    expect(evaluateCondition('YÜKSEK', 'equals', 'yüksek')).toBe(true);
    expect(evaluateCondition('İade talebi', 'contains', 'iade')).toBe(true);
    expect(evaluateCondition('İade', 'equals', 'iade', true)).toBe(false);
    expect(evaluateCondition(['a', 'b'], 'contains', 'B')).toBe(true);
    expect(evaluateCondition('kargo', 'not_contains', 'iade')).toBe(true);
    expect(evaluateCondition('', 'is_empty', undefined)).toBe(true);
    expect(evaluateCondition({}, 'is_empty', undefined)).toBe(true);
    expect(evaluateCondition([1], 'is_not_empty', undefined)).toBe(true);
    expect(evaluateCondition('evet', 'is_true', undefined)).toBe(true);
    expect(evaluateCondition(false, 'is_false', undefined)).toBe(true);
    expect(evaluateCondition('2026-12-10', 'gte', '2026-12-01')).toBe(true);
  });

  it('runs as a node, outputs passed/failed and is usable in run_if', async () => {
    const res = await runExecutor('condition', makeCtx('condition', { value: '{{ $trigger.aciliyet }}', operator: 'equals', compare: 'yüksek' }, { trigger: { aciliyet: 'Yüksek' } }));
    expect(res.kind === 'ok' && res.payload).toEqual({ passed: true, failed: false, value: 'Yüksek' });
    const def = {
      name: 'dallar',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'k', type: 'condition', depends_on: ['$trigger'], params: { value: '{{ $trigger.puan }}', operator: 'gte', compare: 50 } },
        { id: 'evet', type: 'transform', depends_on: ['k'], run_if: '{{ $nodes.k.data.payload.passed }}', params: { output: { sonuc: 'geçti' } } },
        { id: 'hayir', type: 'transform', depends_on: ['k'], run_if: '{{ $nodes.k.data.payload.failed }}', params: { output: { sonuc: 'kaldı' } } },
      ],
    };
    expect(issuesOf(def)).toEqual([]);
    expect(issuesOf({ ...def, nodes: [{ ...def.nodes[0], params: { value: 'x', operator: 'equals' } }] }).join()).toMatch(/needs a value/);
  });
});

// ---- web page / RSS ----------------------------------------------------------------------------------

const PAGE = `<!doctype html><html><head><title>Örnek &amp; Sayfa</title><style>p{color:red}</style>
<script>var secret = "x";</script></head><body><nav>Menü Ana sayfa</nav>
<article><h1>Başlık</h1><p>Birinci paragraf &ccedil;ok &#252;zg&uuml;n.</p><ul><li>bir</li><li>iki</li></ul>
<p>${'Uzun metin. '.repeat(30)}</p></article><footer>Telif</footer></body></html>`;

const RSS = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Haberler</title>
<item><title><![CDATA[Birinci haber]]></title><link>https://ornek.com/1</link><pubDate>Thu, 10 Dec 2026 07:00:00 GMT</pubDate>
<description>&lt;p&gt;Özet &lt;b&gt;bir&lt;/b&gt;&lt;/p&gt;</description></item>
<item><title>İkinci haber</title><link>https://ornek.com/2</link><description>Özet iki</description></item>
<item><title>Üçüncü</title><link>https://ornek.com/3</link></item></channel></rss>`;

const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Blog</title><entry><title>Yazı</title>
<link rel="alternate" href="https://blog.ornek.com/yazi"/><updated>2026-12-09T10:00:00Z</updated><summary>Kısa özet</summary></entry></feed>`;

describe('web page and RSS nodes', () => {
  it('extracts readable text: drops scripts/styles/nav, decodes entities, prefers <article>', () => {
    const { title, text } = htmlToText(PAGE);
    expect(title).toBe('Örnek & Sayfa');
    expect(text).toContain('Başlık');
    expect(text).toContain('Birinci paragraf çok üzgün.');
    expect(text).toContain('• bir');
    expect(text).not.toMatch(/secret|color:red|Menü|Telif/);
  });

  it('drops link-only lists (language pickers, menus) and footnote markers but keeps content lists', () => {
    const langs = Array.from({ length: 30 }, (_, i) => `<li><a href="/x${i}">Dil ${i}</a></li>`).join('');
    const html = `<main><h1>İzmir</h1><div><ul class="langs">${langs}</ul></div>
      <p>İzmir Ege'nin incisidir.<sup class="reference"><a href="#c1">[1]</a></sup><span class="mw-editsection">[düzenle]</span></p>
      <ul><li>Konak ilçesi merkezdedir ve tarihî çarşıyı barındırır.</li><li>Bornova üniversiteleriyle bilinir.</li>
      <li>Karşıyaka sahil şeridiyle ünlüdür.</li><li>Buca hızla büyüyen bir ilçedir.</li></ul>
      <ul><li><a href="/a">Menü 1</a><ul><li><a href="/b">Alt 1</a></li><li><a href="/c">Alt 2</a></li><li><a href="/d">Alt 3</a></li><li><a href="/e">Alt 4</a></li></ul></li>
      <li><a href="/f">Menü 2</a></li><li><a href="/g">Menü 3</a></li><li><a href="/h">Menü 4</a></li></ul>${'<p>Dolgu metni. </p>'.repeat(20)}</main>`;
    const { text } = htmlToText(html);
    expect(text).not.toMatch(/Dil \d|Menü|Alt \d|\[1\]|düzenle/);
    expect(text).toContain("İzmir Ege'nin incisidir.");
    expect(text).toContain('• Bornova üniversiteleriyle bilinir.');
  });

  it('is not fooled by ">" inside quoted attribute values', () => {
    const html = `<p data-mw='{"html":"<span id=\\"c\\">gizli</span>"}' title="a > b">Görünen metin</p><p>ikinci</p>`;
    expect(htmlToText(html).text).toBe('Görünen metin\n\nikinci');
  });

  it('parses RSS 2.0 and Atom', () => {
    const rss = parseFeed(RSS, 2);
    expect(rss.title).toBe('Haberler');
    expect(rss.items).toEqual([
      { title: 'Birinci haber', link: 'https://ornek.com/1', date: 'Thu, 10 Dec 2026 07:00:00 GMT', summary: 'Özet bir' },
      { title: 'İkinci haber', link: 'https://ornek.com/2', date: '', summary: 'Özet iki' },
    ]);
    const atom = parseFeed(ATOM, 10);
    expect(atom).toEqual({ title: 'Blog', items: [{ title: 'Yazı', link: 'https://blog.ornek.com/yazi', date: '2026-12-09T10:00:00Z', summary: 'Kısa özet' }] });
  });

  it('web_page follows redirects, truncates and respects egress', async () => {
    await withHttpServer(
      (req, res) => {
        if (req.url === '/eski') {
          res.writeHead(301, { location: '/yeni' });
          res.end();
        } else if (req.url === '/yeni') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(PAGE);
        } else if (req.url === '/pdf') {
          res.writeHead(200, { 'content-type': 'application/pdf' });
          res.end('%PDF');
        } else {
          res.writeHead(404);
          res.end('yok');
        }
      },
      async (base) => {
        const ok = await runExecutor('web_page', makeCtx('web_page', { url: `${base}/eski`, max_chars: 100 }));
        expect(ok.kind).toBe('ok');
        const p = ok.kind === 'ok' ? (ok.payload as Record<string, unknown>) : {};
        expect(p.url).toBe(`${base}/yeni`);
        expect(p.title).toBe('Örnek & Sayfa');
        expect(p.truncated).toBe(true);
        expect(String(p.text).length).toBeLessThanOrEqual(101);
        const missing = await runExecutor('web_page', makeCtx('web_page', { url: `${base}/nope` }));
        expect(missing.kind === 'error' && missing.error.code).toBe('UPSTREAM_HTTP_ERROR');
        const pdf = await runExecutor('web_page', makeCtx('web_page', { url: `${base}/pdf` }));
        expect(pdf.kind === 'error' && pdf.error.message).toMatch(/not a web page/);
        const denied = await runExecutor('web_page', makeCtx('web_page', { url: `${base}/yeni` }, { egress: DENY_ALL }));
        expect(denied.kind === 'error' && denied.error.code).toBe('EGRESS_DENIED');
        const bad = await runExecutor('web_page', makeCtx('web_page', { url: 'ornek.com' }));
        expect(bad.kind === 'error' && bad.error.message).toMatch(/not a valid address/);
      },
    );
  });

  it('rss_read returns items and a prompt-ready text list', async () => {
    await withHttpServer(
      (req, res) => {
        res.writeHead(200, { 'content-type': req.url === '/html' ? 'text/html' : 'application/rss+xml' });
        res.end(req.url === '/html' ? '<html><body>değil</body></html>' : RSS);
      },
      async (base) => {
        const res = await runExecutor('rss_read', makeCtx('rss_read', { url: `${base}/rss`, limit: '2' }));
        const p = res.kind === 'ok' ? (res.payload as { count: number; text: string }) : { count: -1, text: '' };
        expect(p.count).toBe(2);
        expect(p.text).toBe('1. Birinci haber — Özet bir\n   https://ornek.com/1\n2. İkinci haber — Özet iki\n   https://ornek.com/2');
        const notFeed = await runExecutor('rss_read', makeCtx('rss_read', { url: `${base}/html` }));
        expect(notFeed.kind === 'error' && notFeed.error.message).toMatch(/RSS or Atom/);
      },
    );
  });
});

// ---- datetime ------------------------------------------------------------------------------------------

describe('datetime node', () => {
  it('formats in Turkish for the given time zone', () => {
    expect(describeDateTime(new Date('2026-12-10T05:07:00Z'), 'Europe/Istanbul')).toMatchObject({
      date: '10.12.2026',
      time: '08:07',
      text: '10 Aralık 2026 Perşembe, 08:07',
      weekday: 'Perşembe',
      month_name: 'Aralık',
      hour: 8,
    });
  });

  it('applies offsets and rejects unknown time zones', async () => {
    const res = await runExecutor('datetime', makeCtx('datetime', { add_days: '1' }));
    const p = res.kind === 'ok' ? (res.payload as { unix: number }) : { unix: 0 };
    expect(Math.abs(p.unix - (Date.now() / 1000 + 86_400))).toBeLessThan(5);
    const bad = await runExecutor('datetime', makeCtx('datetime', { timezone: 'Mars/Base' }));
    expect(bad.kind === 'error' && bad.error.message).toMatch(/time zone/);
  });
});
