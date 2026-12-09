/*
 * Sandbox executor: a short-lived, single-shot child process spawned by the runner for exactly one
 * EXECUTE_NODE request. It is intentionally self-contained (Node built-ins only) so the Node
 * permission model can restrict file-system reads to this single file.
 *
 * Isolation layers (outermost first):
 *  1. Container: read-only rootfs, cap_drop ALL, no-new-privileges, pids/cpu/mem limits, no network.
 *  2. Process: `--permission` (no fs writes, no child processes, no workers, no addons),
 *     `--disallow-code-generation-from-strings`, `--disable-proto=throw`, heap cap, empty env.
 *  3. Realm: user code runs in a fresh `vm` context with code generation disabled, no `require`,
 *     no `process`, no timers; only `input`, `secrets`, a captured `console` and optional `fetch`.
 *  4. Parent: hard SIGKILL at `timeout_ms`, output frame size cap.
 */
import vm = require('node:vm');

const PROTOCOL_VERSION = '1.0';
const MAX_LOG_LINES = 200;
const MAX_LOG_BYTES = 64 * 1024;

interface ErrorInfo {
  code: string;
  message: string;
  retryable: boolean;
  details: Record<string, unknown>;
}

interface Request {
  request_id: string;
  timeout_ms: number;
  limits: { max_output_bytes: number; allow_network: boolean };
  node: { type: 'code'; code: string; input: unknown; injected_secrets: Record<string, string> };
}

const started = process.hrtime.bigint();

function elapsedMs(): number {
  return Number((process.hrtime.bigint() - started) / 1_000_000n);
}

function writeFrame(message: unknown): Promise<void> {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(body.length, 0);
  return new Promise((resolve) => {
    process.stdout.write(Buffer.concat([header, body]), () => resolve());
  });
}

function result(requestId: string, status: 'ok' | 'error', output: unknown, error: ErrorInfo | null) {
  return {
    protocol_version: PROTOCOL_VERSION,
    type: 'NODE_RESULT',
    request_id: requestId,
    status,
    output: status === 'ok' ? output : null,
    metrics: { duration_ms: elapsedMs(), peak_memory_kb: process.resourceUsage().maxRSS },
    error,
  };
}

async function finish(message: unknown): Promise<never> {
  await writeFrame(message);
  process.exit(0);
}

function readRequest(): Promise<Request> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let expected: number | null = null;
    process.stdin.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      const all = Buffer.concat(chunks, total);
      if (expected === null && all.length >= 4) expected = all.readUInt32BE(0);
      if (expected !== null && all.length >= 4 + expected) {
        process.stdin.pause();
        try {
          resolve(JSON.parse(all.subarray(4, 4 + expected).toString('utf8')) as Request);
        } catch (err) {
          reject(err);
        }
      }
    });
    process.stdin.on('end', () => reject(new Error('stdin closed before a full request frame arrived')));
  });
}

function parseEgressAllowlist(): string[] {
  const arg = process.argv.find((a) => a.startsWith('--egress-allow='));
  if (!arg) return [];
  return arg
    .slice('--egress-allow='.length)
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

function hostAllowed(hostname: string, allowlist: string[]): boolean {
  const host = hostname.toLowerCase();
  return allowlist.some((entry) => (entry.startsWith('*.') ? host.endsWith(entry.slice(1)) : host === entry));
}

/** In-context bootstrap. Everything defined here lives in the sandbox realm, not the host realm. */
const BOOTSTRAP = `
'use strict';
(() => {
  const logs = [];
  let logBytes = 0;
  const fmt = (v) => { try { return typeof v === 'string' ? v : JSON.stringify(v); } catch { return '[unserialisable]'; } };
  const push = (level, args) => {
    if (logs.length >= ${MAX_LOG_LINES} || logBytes >= ${MAX_LOG_BYTES}) return;
    const line = args.map(fmt).join(' ').slice(0, 4096);
    logBytes += line.length;
    logs.push({ level, line });
  };
  const consoleObj = Object.freeze({
    log: (...a) => push('info', a), info: (...a) => push('info', a),
    warn: (...a) => push('warn', a), error: (...a) => push('error', a), debug: (...a) => push('debug', a),
  });
  Object.defineProperty(globalThis, 'console', { value: consoleObj, enumerable: false });
  Object.defineProperty(globalThis, '__takeLogs', { value: () => JSON.stringify(logs), enumerable: false });
  Object.defineProperty(globalThis, 'input', { value: JSON.parse(globalThis.__input_json), enumerable: true });
  Object.defineProperty(globalThis, 'secrets', { value: Object.freeze(JSON.parse(globalThis.__secrets_json)), enumerable: true });
  delete globalThis.__input_json;
  delete globalThis.__secrets_json;
  const hostFetch = globalThis.__host_fetch;
  delete globalThis.__host_fetch;
  if (typeof hostFetch === 'function') {
    Object.defineProperty(globalThis, 'fetch', {
      enumerable: true,
      value: async (url, init) => {
        const raw = await hostFetch(String(url), JSON.stringify(init ?? {}));
        const res = JSON.parse(raw);
        return Object.freeze({
          ok: res.status >= 200 && res.status < 300,
          status: res.status,
          headers: Object.freeze(res.headers),
          text: async () => res.body,
          json: async () => JSON.parse(res.body),
        });
      },
    });
  }
})();
`;

async function main(): Promise<void> {
  let request: Request;
  try {
    request = await readRequest();
  } catch (err) {
    await finish(result('unknown', 'error', null, { code: 'PROTOCOL_ERROR', message: String((err as Error).message), retryable: false, details: {} }));
    return;
  }
  const reqId = request.request_id;

  // If the event loop drains while user code is still awaiting, the promise can never settle.
  process.once('beforeExit', () => {
    void finish(
      result(reqId, 'error', null, {
        code: 'SANDBOX_CODE_ERROR',
        message: 'User code returned a promise that never settled',
        retryable: false,
        details: {},
      }),
    );
  });

  const sandbox: Record<string, unknown> = {
    __input_json: JSON.stringify(request.node.input ?? null),
    __secrets_json: JSON.stringify(request.node.injected_secrets ?? {}),
  };

  if (request.limits.allow_network) {
    const allowlist = parseEgressAllowlist();
    // Host bridge: only strings cross the realm boundary in either direction.
    sandbox.__host_fetch = async (url: string, initJson: string): Promise<string> => {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('Only http(s) URLs are allowed');
      if (!hostAllowed(parsed.hostname, allowlist)) throw new Error(`Egress to ${parsed.hostname} is not allowed`);
      const init = JSON.parse(initJson) as { method?: string; headers?: Record<string, string>; body?: string };
      const res = await fetch(parsed, {
        method: init.method ?? 'GET',
        headers: init.headers ?? {},
        body: init.body ?? null,
        redirect: 'manual',
        signal: AbortSignal.timeout(request.timeout_ms),
      });
      const body = await res.text();
      if (Buffer.byteLength(body) > request.limits.max_output_bytes) throw new Error('Response body exceeds output limit');
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headers[k] = v;
      });
      return JSON.stringify({ status: res.status, headers, body });
    };
  }

  const context = vm.createContext(sandbox, {
    name: `sandbox:${reqId}`,
    codeGeneration: { strings: false, wasm: false },
  });

  const syncTimeout = Math.max(1, request.timeout_ms);
  let output: unknown;
  try {
    new vm.Script(BOOTSTRAP, { filename: 'sandbox-bootstrap.js' }).runInContext(context, { timeout: syncTimeout });
    const script = new vm.Script(`(async () => { 'use strict';\n${request.node.code}\n})()`, { filename: 'user-code.js' });
    const pending = script.runInContext(context, { timeout: syncTimeout, breakOnSigint: false }) as Promise<unknown>;
    context.__result = await pending;
    const remaining = Math.max(1, request.timeout_ms - elapsedMs());
    const json = new vm.Script('JSON.stringify(globalThis.__result === undefined ? null : globalThis.__result)').runInContext(context, {
      timeout: remaining,
    }) as string | undefined;
    const serialised = json ?? 'null';
    if (Buffer.byteLength(serialised, 'utf8') > request.limits.max_output_bytes) {
      await finish(
        result(reqId, 'error', null, {
          code: 'OUTPUT_LIMIT_EXCEEDED',
          message: `Output exceeds ${request.limits.max_output_bytes} bytes`,
          retryable: false,
          details: { limit_bytes: request.limits.max_output_bytes },
        }),
      );
      return;
    }
    output = JSON.parse(serialised) as unknown;
  } catch (err) {
    let message = 'User code failed';
    let name = 'Error';
    try {
      message = String((err as { message?: unknown }).message ?? err).slice(0, 2_000);
      name = String((err as { name?: unknown }).name ?? 'Error').slice(0, 64);
    } catch {
      /* hostile error object: keep defaults */
    }
    const timedOut = /Script execution timed out/i.test(message);
    emitLogs(context);
    await finish(
      result(reqId, 'error', null, {
        code: timedOut ? 'SANDBOX_TIMEOUT' : 'SANDBOX_CODE_ERROR',
        message,
        retryable: false,
        details: { error_name: name },
      }),
    );
    return;
  }
  emitLogs(context);
  await finish(result(reqId, 'ok', output, null));
}

/** User console output goes to stderr (stdout is reserved for protocol frames). */
function emitLogs(context: vm.Context): void {
  try {
    const raw = new vm.Script('typeof __takeLogs === "function" ? __takeLogs() : "[]"').runInContext(context, { timeout: 100 }) as string;
    process.stderr.write(raw.slice(0, MAX_LOG_BYTES * 2) + '\n');
  } catch {
    /* logs are best-effort */
  }
}

main().catch(async (err: unknown) => {
  await writeFrame(result('unknown', 'error', null, { code: 'SANDBOX_CRASHED', message: String((err as Error)?.message ?? err), retryable: false, details: {} }));
  process.exit(1);
});
