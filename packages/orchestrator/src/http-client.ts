import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { EngineError } from '@otonom/shared';
import { isRetryableHttpStatus } from './state-machine.js';

export interface EgressPolicy {
  /** Hostnames (exact or "*.suffix"); a single "*" allows any public host. Empty = deny all. */
  allowlist: string[];
  allowPrivateNetworks: boolean;
  maxResponseBytes: number;
}

export interface HttpCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: Buffer | undefined;
  timeoutMs: number;
}

export interface HttpResult {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
] as const) {
  PRIVATE.addSubnet(net, prefix, 'ipv6');
}

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return PRIVATE.check(address, 'ipv4');
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped?.[1]) return PRIVATE.check(mapped[1], 'ipv4');
    return PRIVATE.check(address, 'ipv6');
  }
  return true;
}

export function hostAllowed(hostname: string, allowlist: string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return allowlist.some((raw) => {
    const entry = raw.toLowerCase();
    if (entry === '*') return true;
    if (entry.startsWith('*.')) return host.endsWith(entry.slice(1)) && host.length > entry.length - 1;
    return host === entry;
  });
}

/** DNS lookup that refuses private/internal targets; the validated address is the one dialled. */
export function guardedLookup(policy: EgressPolicy): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true, verbatim: true }, (err, addresses) => {
      if (err) {
        callback(err, '', 0);
        return;
      }
      const list = (Array.isArray(addresses) ? addresses : [addresses]) as LookupAddress[];
      const allowed = policy.allowPrivateNetworks ? list : list.filter((a) => !isPrivateAddress(a.address));
      if (allowed.length === 0) {
        const denied = Object.assign(new Error(`Egress to private address of ${hostname} denied`), { code: 'EGRESS_DENIED' });
        callback(denied, '', 0);
        return;
      }
      if ((options as { all?: boolean }).all) {
        (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, allowed);
      } else {
        const first = allowed[0] as LookupAddress;
        callback(null, first.address, first.family);
      }
    });
  };
}

const RETRYABLE_NET = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNABORTED']);

/**
 * Egress-controlled HTTP(S) request: allowlisted hosts only, private ranges blocked at connect time
 * (defeats DNS rebinding), no redirects followed, bounded response size, hard timeout.
 */
export function safeHttpRequest(call: HttpCall, policy: EgressPolicy): Promise<HttpResult> {
  let url: URL;
  try {
    url = new URL(call.url);
  } catch {
    return Promise.reject(new EngineError('VALIDATION_FAILED', 'Invalid URL'));
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return Promise.reject(new EngineError('EGRESS_DENIED', `Protocol ${url.protocol} is not allowed`));
  if (url.username || url.password) return Promise.reject(new EngineError('EGRESS_DENIED', 'Credentials in URLs are not allowed; use headers with $secrets'));
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!hostAllowed(hostname, policy.allowlist)) {
    return Promise.reject(new EngineError('EGRESS_DENIED', `Host ${hostname} is not in the egress allowlist`, { details: { host: hostname } }));
  }
  if (isIP(hostname) && !policy.allowPrivateNetworks && isPrivateAddress(hostname)) {
    return Promise.reject(new EngineError('EGRESS_DENIED', `Private address ${hostname} is not allowed`, { details: { host: hostname } }));
  }

  const transport = url.protocol === 'https:' ? https : http;
  return new Promise<HttpResult>((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = transport.request(
      url,
      {
        method: call.method,
        headers: { ...call.headers, ...(call.body ? { 'content-length': String(call.body.length) } : {}) },
        lookup: guardedLookup(policy),
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > policy.maxResponseBytes) {
            req.destroy();
            done(() =>
              reject(new EngineError('OUTPUT_LIMIT_EXCEEDED', `Response exceeds ${policy.maxResponseBytes} bytes`, { details: { limit_bytes: policy.maxResponseBytes } })),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : v;
          done(() => resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks, size) }));
        });
        res.on('error', (err) => done(() => reject(new EngineError('NETWORK_ERROR', err.message, { retryable: true }))));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      done(() => reject(new EngineError('UPSTREAM_TIMEOUT', `HTTP request timed out after ${call.timeoutMs}ms`, { retryable: true, details: { timeout_ms: call.timeoutMs } })));
    }, call.timeoutMs);
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EGRESS_DENIED') {
        done(() => reject(new EngineError('EGRESS_DENIED', err.message)));
        return;
      }
      const retryable = err.code !== undefined && RETRYABLE_NET.has(err.code);
      done(() => reject(new EngineError('NETWORK_ERROR', `Network error: ${err.code ?? err.message}`, { retryable, details: { code: err.code ?? null } })));
    });
    if (call.body) req.write(call.body);
    req.end();
  });
}

/** Maps a completed HTTP response to an engine error when its status is not acceptable. */
export function httpStatusError(status: number, expected: number[] | undefined, bodyExcerpt: string): EngineError | null {
  const ok = expected && expected.length > 0 ? expected.includes(status) : status >= 200 && status < 400;
  if (ok) return null;
  return new EngineError('UPSTREAM_HTTP_ERROR', `Upstream responded with HTTP ${status}`, {
    retryable: isRetryableHttpStatus(status),
    details: { status, body_excerpt: bodyExcerpt.slice(0, 500) },
  });
}
