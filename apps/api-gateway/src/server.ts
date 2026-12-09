import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { apiTokens, type BullJobQueue, type Engine, type PgAuditSink, type PgCredentialStore } from '@otonom/orchestrator';
import { createLogger, EngineError, engineMetrics, isTraceId, newId, newTraceId, redact, runWithContext, sha256, type Logger } from '@otonom/shared';
import type { CredentialVault } from '@otonom/vault';
import { z } from 'zod';
import type { GatewayConfig } from './config.js';
import { registerRoutes } from './routes.js';
import { hasPermission, RateLimiter, type Permission, type Principal } from './security.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
    principal?: Principal;
    traceId: string;
  }
}

export interface GatewayDeps {
  config: GatewayConfig;
  pool: pg.Pool;
  redis: Redis;
  engine: Engine;
  queue: BullJobQueue;
  vault: CredentialVault;
  credentialStore: PgCredentialStore;
  audit: PgAuditSink;
  logger?: Logger;
}

export interface RouteHelpers {
  deps: GatewayDeps;
  logger: Logger;
  limiter: RateLimiter;
  /** preHandler factory enforcing authentication + permission. */
  require(permission: Permission): (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T>;
  audit(req: FastifyRequest, action: string, resourceType: string, resourceId: string | null, outcome: 'success' | 'failure' | 'denied', details?: Record<string, unknown>): Promise<void>;
}

const ENGINE_STATUS: Partial<Record<EngineError['code'], number>> = {
  VALIDATION_FAILED: 400,
  WORKFLOW_INVALID: 422,
  EXPRESSION_INVALID: 422,
  SECRET_NOT_FOUND: 404,
  VAULT_ERROR: 500,
};

function rejectPrototypeKeys(key: string, value: unknown): unknown {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    throw new EngineError('VALIDATION_FAILED', `Forbidden JSON key "${key}"`, { details: { status: 400 } });
  }
  return value;
}

export function buildServer(deps: GatewayDeps): FastifyInstance {
  const logger = deps.logger ?? createLogger({ service: 'api-gateway' });
  const limiter = new RateLimiter(deps.redis);
  const app = Fastify({
    logger: false,
    bodyLimit: deps.config.bodyLimitBytes,
    trustProxy: deps.config.trustProxy,
    genReqId: () => newId(),
    return503OnClosing: true,
    routerOptions: { ignoreTrailingSlash: true, maxParamLength: 200 },
  });

  app.decorateRequest('traceId', '');

  // Keep the raw body for HMAC verification and parse JSON defensively.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body: Buffer, done) => {
    req.rawBody = body;
    if (body.length === 0) {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(body.toString('utf8'), rejectPrototypeKeys));
    } catch (err) {
      done(err instanceof EngineError ? err : new EngineError('VALIDATION_FAILED', 'Request body is not valid JSON', { details: { status: 400 } }), undefined);
    }
  });

  // Correlation: honour a valid W3C traceparent, otherwise start a new trace.
  app.addHook('onRequest', (req, reply, done) => {
    const tp = req.headers.traceparent;
    const fromHeader = typeof tp === 'string' ? tp.split('-')[1] : undefined;
    req.traceId = fromHeader && isTraceId(fromHeader) ? fromHeader : newTraceId();
    reply.header('x-trace-id', req.traceId);
    reply.header('x-request-id', req.id);
    runWithContext({ trace_id: req.traceId, request_id: req.id }, done);
  });

  // Global per-IP rate limit.
  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/healthz' || req.url === '/readyz') return;
    const r = await limiter.hit(`ip:${req.ip}`, deps.config.rateLimit.perIp, deps.config.rateLimit.windowMs);
    reply.header('x-ratelimit-remaining', r.remaining);
    if (!r.allowed) {
      reply.header('retry-after', Math.ceil(r.resetMs / 1000));
      throw new EngineError('VALIDATION_FAILED', 'Rate limit exceeded', { details: { status: 429 } });
    }
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    return payload;
  });

  app.addHook('onResponse', async (req, reply) => {
    engineMetrics.httpRequests.add(1, { route: req.routeOptions.url ?? 'unknown', method: req.method, status: reply.statusCode });
    logger.info('request', { method: req.method, route: req.routeOptions.url, status: reply.statusCode, duration_ms: Math.round(reply.elapsedTime), principal: req.principal?.name });
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof EngineError) {
      const explicit = typeof err.details.status === 'number' ? err.details.status : undefined;
      const status = explicit ?? ENGINE_STATUS[err.code] ?? 500;
      const { status: _s, ...details } = err.details;
      if (status >= 500) logger.error('request failed', { code: err.code, message: err.message });
      void reply.status(status).send({ error: { code: err.code, message: status >= 500 ? 'Internal error' : err.message, details: status >= 500 ? {} : redact(details) }, trace_id: req.traceId });
      return;
    }
    if (err instanceof z.ZodError) {
      void reply.status(400).send({ error: { code: 'VALIDATION_FAILED', message: 'Invalid request', details: { issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } }, trace_id: req.traceId });
      return;
    }
    const statusCode = (err as { statusCode?: number }).statusCode;
    if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
      void reply.status(statusCode).send({ error: { code: 'VALIDATION_FAILED', message: (err as Error).message }, trace_id: req.traceId });
      return;
    }
    logger.error('unhandled error', { error: err instanceof Error ? err.message : String(err) });
    void reply.status(500).send({ error: { code: 'INTERNAL_ERROR', message: 'Internal error' }, trace_id: req.traceId });
  });

  app.setNotFoundHandler((req, reply) => {
    void reply.status(404).send({ error: { code: 'VALIDATION_FAILED', message: 'Route not found' }, trace_id: req.traceId });
  });

  const audit: RouteHelpers['audit'] = async (req, action, resourceType, resourceId, outcome, details = {}) => {
    try {
      await deps.audit.append({ actor: req.principal ? `token:${req.principal.name}` : `anonymous:${req.ip}`, action, resource_type: resourceType, resource_id: resourceId, outcome, details: { ...details, ip: req.ip }, trace_id: req.traceId });
    } catch (err) {
      logger.error('audit append failed', { action, error: err instanceof Error ? err.message : String(err) });
    }
  };

  const authenticate = async (req: FastifyRequest): Promise<Principal> => {
    if (req.principal) return req.principal;
    const header = req.headers.authorization;
    const m = typeof header === 'string' ? /^Bearer\s+([A-Za-z0-9._~+/=-]{20,512})$/.exec(header) : null;
    if (!m?.[1]) throw new EngineError('VALIDATION_FAILED', 'Missing or malformed bearer token', { details: { status: 401 } });
    const row = await apiTokens.findActive(deps.pool, sha256(m[1]));
    if (!row) {
      await audit(req, 'auth.token', 'api_token', null, 'denied', {});
      throw new EngineError('VALIDATION_FAILED', 'Invalid, expired or revoked token', { details: { status: 401 } });
    }
    req.principal = { id: row.id, name: row.name, role: row.role };
    const r = await limiter.hit(`token:${row.id}`, deps.config.rateLimit.perToken, deps.config.rateLimit.windowMs);
    if (!r.allowed) throw new EngineError('VALIDATION_FAILED', 'Rate limit exceeded', { details: { status: 429 } });
    return req.principal;
  };

  const helpers: RouteHelpers = {
    deps,
    logger,
    limiter,
    require: (permission) => async (req) => {
      const principal = await authenticate(req);
      if (!hasPermission(principal.role, permission)) {
        await audit(req, 'auth.authorize', 'permission', permission, 'denied', { role: principal.role });
        throw new EngineError('VALIDATION_FAILED', `Role "${principal.role}" lacks permission "${permission}"`, { details: { status: 403 } });
      }
    },
    parse: (schema, value) => {
      const r = schema.safeParse(value);
      if (!r.success) {
        throw new EngineError('VALIDATION_FAILED', 'Invalid request', { details: { status: 400, issues: r.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })) } });
      }
      return r.data;
    },
    audit,
  };

  registerRoutes(app, helpers);
  return app;
}
