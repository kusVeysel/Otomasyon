#!/usr/bin/env node
// Sends an HMAC-SHA256 signed webhook to the gateway.
// Usage: node scripts/send-webhook.mjs <webhook-url> <secret> '<json payload>' [idempotency-key]
import { createHmac } from 'node:crypto';

const [url, secret, json = '{}', idempotencyKey] = process.argv.slice(2);
if (!url || !secret) {
  console.error("usage: node scripts/send-webhook.mjs <webhook-url> <secret> '<json>' [idempotency-key]");
  process.exit(2);
}
const body = Buffer.from(JSON.stringify(JSON.parse(json)), 'utf8');
const timestamp = Math.floor(Date.now() / 1000).toString();
const signature = createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');
const headers = { 'content-type': 'application/json', 'x-timestamp': timestamp, 'x-signature': `sha256=${signature}` };
if (idempotencyKey) headers['x-idempotency-key'] = idempotencyKey;

const res = await fetch(url, { method: 'POST', headers, body });
console.log(res.status, await res.text());
