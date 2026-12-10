import { isIP } from 'node:net';
import tls from 'node:tls';
import { EngineError } from '@otonom/shared';
import { guardedLookup, hostAllowed, isPrivateAddress, type EgressPolicy } from './http-client.js';

/**
 * Minimal SMTP submission client (implicit TLS, AUTH PLAIN) for sending one message.
 *
 * Egress rules match the HTTP client: the host must be allow-listed, private addresses are refused
 * at connect time, and the whole exchange has a hard timeout. The connection is TLS from the first
 * byte (SMTPS, port 465), so credentials never cross the wire unencrypted.
 */

export interface MailMessage {
  from: string;
  fromName?: string | undefined;
  to: string[];
  cc: string[];
  subject: string;
  text?: string | undefined;
  html?: string | undefined;
  messageId: string;
  date?: Date;
}

export interface SmtpServer {
  host: string;
  port: number;
  user: string;
  password: string;
  timeoutMs: number;
  /** Test hook only: trust this CA instead of the system store. */
  ca?: string | Buffer;
}

export interface SmtpResult {
  accepted: string[];
  response: string;
}

const CRLF = '\r\n';

/** Encodes a header value as RFC 2047 encoded-words when it is not plain printable ASCII. */
export function encodeHeaderValue(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  // Keep each encoded-word within the 75-character limit and never split a UTF-8 sequence.
  const words: string[] = [];
  let chunk = '';
  for (const ch of value) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join(`${CRLF} `);
}

function base64Lines(text: string): string {
  return (Buffer.from(text, 'utf8').toString('base64').match(/.{1,76}/g) ?? []).join(CRLF);
}

function formatAddress(name: string | undefined, address: string): string {
  if (!name) return address;
  const safe = /^[\x20-\x7e]*$/.test(name) ? `"${name.replace(/["\\]/g, '\\$&')}"` : encodeHeaderValue(name);
  return `${safe} <${address}>`;
}

/** Builds the RFC 5322 message (headers + MIME body), CRLF line endings, not yet dot-stuffed. */
export function buildMimeMessage(msg: MailMessage): string {
  for (const [field, v] of [
    ['subject', msg.subject],
    ['from_name', msg.fromName ?? ''],
    ...msg.to.map((a) => ['to', a] as const),
    ...msg.cc.map((a) => ['cc', a] as const),
  ] as const) {
    if (/[\r\n]/.test(v)) throw new EngineError('VALIDATION_FAILED', `Line breaks are not allowed in ${field}`);
  }
  const headers = [
    `From: ${formatAddress(msg.fromName, msg.from)}`,
    `To: ${msg.to.join(', ')}`,
    ...(msg.cc.length > 0 ? [`Cc: ${msg.cc.join(', ')}`] : []),
    `Subject: ${encodeHeaderValue(msg.subject)}`,
    `Date: ${(msg.date ?? new Date()).toUTCString()}`,
    `Message-ID: ${msg.messageId}`,
    'MIME-Version: 1.0',
  ];
  const part = (type: string, body: string): string =>
    [`Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '', base64Lines(body)].join(CRLF);

  let body: string;
  if (msg.text && msg.html) {
    const boundary = `=_otonom_${Buffer.from(msg.messageId).toString('hex').slice(0, 24)}`;
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    body = [`--${boundary}`, part('text/plain', msg.text), `--${boundary}`, part('text/html', msg.html), `--${boundary}--`, ''].join(CRLF);
  } else {
    const [type, content] = msg.html ? ['text/html', msg.html] : ['text/plain', msg.text ?? ''];
    headers.push(`Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64');
    body = base64Lines(content);
  }
  return `${headers.join(CRLF)}${CRLF}${CRLF}${body}`;
}

/** SMTP transparency (RFC 5321 §4.5.2): lines starting with "." get an extra ".". */
function dotStuff(data: string): string {
  return data.replace(/(^|\r\n)\./g, '$1..');
}

interface Reply {
  code: number;
  text: string;
}

/** Sends one message. Throws EngineError; `retryable` is false once the message may have been accepted. */
export function sendMail(server: SmtpServer, msg: MailMessage, policy: EgressPolicy): Promise<SmtpResult> {
  const host = server.host.toLowerCase();
  if (!hostAllowed(host, policy.allowlist)) {
    return Promise.reject(new EngineError('EGRESS_DENIED', `Host ${host} is not in the egress allowlist`, { details: { host } }));
  }
  if (isIP(host) && !policy.allowPrivateNetworks && isPrivateAddress(host)) {
    return Promise.reject(new EngineError('EGRESS_DENIED', `Private address ${host} is not allowed`, { details: { host } }));
  }
  // The connection is always TLS from the first byte; STARTTLS ports expect plain text first.
  if (server.port === 25 || server.port === 587) {
    return Promise.reject(new EngineError('VALIDATION_FAILED', `SMTP port ${server.port} needs STARTTLS, which is not supported; use port 465 (SSL/TLS)`));
  }
  const rcpts = [...msg.to, ...msg.cc];
  const data = dotStuff(buildMimeMessage(msg));

  return new Promise<SmtpResult>((resolve, reject) => {
    let settled = false;
    // Once the final "." is written the server may already have accepted the message: from then
    // on no failure is retryable, so a retry can never send a duplicate.
    let dataSent = false;
    let buffer = '';
    let lines: string[] = [];
    let waiter: ((r: Reply) => void) | null = null;
    const pending: Reply[] = [];

    const socket = tls.connect({
      host,
      port: server.port,
      ...(isIP(host) ? {} : { servername: host }),
      lookup: guardedLookup(policy),
      minVersion: 'TLSv1.2',
      ...(server.ca ? { ca: server.ca } : {}),
    });

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn();
    };
    const fail = (err: EngineError): void => finish(() => reject(err));

    const timer = setTimeout(() => {
      fail(new EngineError('UPSTREAM_TIMEOUT', `SMTP exchange timed out after ${server.timeoutMs}ms`, { retryable: !dataSent, details: { timeout_ms: server.timeoutMs } }));
    }, server.timeoutMs);

    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        lines.push(line);
        // "250-..." continues a multi-line reply; "250 ..." ends it.
        if (/^\d{3}(?: |$)/.test(line)) {
          const reply: Reply = { code: Number(line.slice(0, 3)), text: lines.map((l) => l.slice(4)).join(' ').trim() };
          lines = [];
          if (waiter) {
            const w = waiter;
            waiter = null;
            w(reply);
          } else {
            pending.push(reply);
          }
        }
      }
      if (buffer.length > 64_000) fail(new EngineError('PROTOCOL_ERROR', 'SMTP server sent an oversized line'));
    });
    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EGRESS_DENIED') return fail(new EngineError('EGRESS_DENIED', err.message));
      fail(new EngineError('NETWORK_ERROR', `SMTP connection error: ${err.code ?? err.message}`, { retryable: !dataSent, details: { code: err.code ?? null } }));
    });
    socket.on('close', () => {
      fail(new EngineError('NETWORK_ERROR', 'SMTP server closed the connection unexpectedly', { retryable: !dataSent }));
    });

    const next = (): Promise<Reply> =>
      new Promise((res) => {
        const ready = pending.shift();
        if (ready) res(ready);
        else waiter = res;
      });
    const expect = async (step: string, ok: number[]): Promise<Reply> => {
      const reply = await next();
      if (!ok.includes(reply.code)) {
        let hint = '';
        if (reply.code === 535 || reply.code === 534) {
          hint = ' (Gmail: use a 16-character App Password from myaccount.google.com/apppasswords; 2-Step Verification must be on)';
        }
        throw new EngineError('SMTP_ERROR', `SMTP ${step} failed: ${reply.code} ${reply.text}${hint}`.slice(0, 600), {
          retryable: !dataSent && reply.code >= 400 && reply.code < 500,
          details: { step, code: reply.code },
        });
      }
      return reply;
    };
    const send = (line: string): void => {
      socket.write(line + CRLF);
    };

    void (async () => {
      await expect('greeting', [220]);
      send('EHLO otonom.local');
      await expect('EHLO', [250]);
      send(`AUTH PLAIN ${Buffer.from(`\0${server.user}\0${server.password}`, 'utf8').toString('base64')}`);
      await expect('AUTH', [235]);
      send(`MAIL FROM:<${msg.from}>`);
      await expect('MAIL FROM', [250]);
      for (const rcpt of rcpts) {
        send(`RCPT TO:<${rcpt}>`);
        await expect(`RCPT TO <${rcpt}>`, [250, 251]);
      }
      send('DATA');
      await expect('DATA', [354]);
      dataSent = true;
      socket.write(`${data}${CRLF}.${CRLF}`);
      const accepted = await expect('message body', [250]);
      send('QUIT');
      finish(() => resolve({ accepted: rcpts, response: `${accepted.code} ${accepted.text}`.slice(0, 500) }));
    })().catch((err: unknown) => {
      fail(err instanceof EngineError ? err : new EngineError('SMTP_ERROR', err instanceof Error ? err.message : String(err), { retryable: false }));
    });
  });
}
