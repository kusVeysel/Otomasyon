#!/usr/bin/env node
// OtonomSistem yerel web arayüzü.
// Çalıştırma (proje klasöründe):  node ui/server.mjs   →  http://127.0.0.1:3000
//
// - Statik dosyaları (index.html, app.js, style.css) sunar.
// - /api/v1/* isteklerini api-gateway'e iletir ve Bearer token'ı sunucu tarafında ekler;
//   token tarayıcıya hiç gönderilmez.
// - Yalnızca 127.0.0.1'de dinler. Başka sitelerin bu sunucuyu kullanmasını engellemek için:
//   Host başlığı kontrolü (DNS rebinding), Origin kontrolü ve her API isteğinde zorunlu
//   `x-otonom-ui` başlığı (tarayıcı bunu çapraz sitede preflight olmadan gönderemez; preflight'a
//   cevap verilmez).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.UI_PORT ?? 3000);
// Varsayılan yalnızca bu bilgisayar. Docker içinde 0.0.0.0 verilir; dışarıya yine yalnızca 127.0.0.1:3000 açılır (compose ports).
const HOST = process.env.UI_HOST ?? '127.0.0.1';
const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const MAX_BODY = 2 * 1024 * 1024;
// 📎 Dosya seç: PDF en fazla 25 MB, base64 ile ~34 MB.
const MAX_UPLOAD_BODY = 35 * 1024 * 1024;

async function readEnvToken() {
  if (process.env.OTONOM_TOKEN) return process.env.OTONOM_TOKEN;
  const text = await readFile(join(ROOT, '..', '.env'), 'utf8');
  const m = /^BOOTSTRAP_ADMIN_TOKEN=(.*)$/m.exec(text);
  const token = m?.[1]?.trim().replace(/^"|"$/g, '');
  if (!token) throw new Error('.env içinde BOOTSTRAP_ADMIN_TOKEN yok (ya da OTONOM_TOKEN ortam değişkenini verin)');
  return token;
}

const TOKEN = await readEnvToken();
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/nodes.js': ['nodes.js', 'text/javascript; charset=utf-8'],
  '/node-docs.js': ['node-docs.js', 'text/javascript; charset=utf-8'],
  '/credentials.js': ['credentials.js', 'text/javascript; charset=utf-8'],
  '/files.js': ['files.js', 'text/javascript; charset=utf-8'],
  '/editor.js': ['editor.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': type });
  res.end(body);
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!ALLOWED_HOSTS.has(req.headers.host ?? '')) return send(res, 403, JSON.stringify({ error: { message: 'Host not allowed' } }));
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);

    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      return send(res, 200, await readFile(join(ROOT, file)), type);
    }

    if (url.pathname.startsWith('/api/v1/')) {
      const origin = req.headers.origin;
      if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, JSON.stringify({ error: { message: 'Origin not allowed' } }));
      if (req.headers['x-otonom-ui'] !== '1') return send(res, 403, JSON.stringify({ error: { message: 'Missing x-otonom-ui header' } }));
      if (!['GET', 'POST', 'PUT', 'DELETE'].includes(req.method ?? '')) return send(res, 405, JSON.stringify({ error: { message: 'Method not allowed' } }));

      const body = req.method === 'GET' ? undefined : await readBody(req, url.pathname === '/api/v1/files' ? MAX_UPLOAD_BODY : MAX_BODY);
      const target = `${GATEWAY}${url.pathname.slice(4)}${url.search}`;
      // Her "Çalıştır" tıklaması benzersiz bir anahtar gönderir; iletilmezse gateway anahtarı girdiden
      // türetir ve aynı girdiyle yeni çalıştırma yerine eskisinin sonucunu döndürür.
      const idem = req.headers['x-idempotency-key'];
      const upstream = await fetch(target, {
        method: req.method,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          ...(body && body.length > 0 ? { 'content-type': 'application/json' } : {}),
          ...(typeof idem === 'string' && /^[\x21-\x7e]{1,255}$/.test(idem) ? { 'x-idempotency-key': idem } : {}),
        },
        body: body && body.length > 0 ? body : undefined,
      });
      const text = await upstream.text();
      return send(res, upstream.status, text || '{}', upstream.headers.get('content-type') ?? 'application/json; charset=utf-8');
    }

    send(res, 404, JSON.stringify({ error: { message: 'Not found' } }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const down = /ECONNREFUSED|fetch failed/i.test(msg);
    send(res, down ? 502 : 500, JSON.stringify({ error: { message: down ? 'api-gateway erişilemiyor (docker compose up -d çalışıyor mu?)' : msg } }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`OtonomSistem arayüzü: http://127.0.0.1:${PORT}  (gateway: ${GATEWAY})`);
  console.log('Durdurmak için Ctrl+C.');
});
