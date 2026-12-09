import { currentContext } from './context.js';
import { redact } from './redaction.js';

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

const LEVELS: Record<LogLevel, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };

export interface Logger {
  trace(msg: string, fields?: Record<string, unknown>): void;
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  fatal(msg: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  service: string;
  level?: LogLevel;
  /** Defaults to process.stdout. Sandbox executors must log to stderr since stdout carries IPC frames. */
  sink?: (line: string) => void;
  bindings?: Record<string, unknown>;
}

function parseLevel(value: string | undefined): LogLevel {
  const v = (value ?? '').toLowerCase();
  return v in LEVELS ? (v as LogLevel) : 'info';
}

/** Structured JSON logger: one JSON object per line with correlation ids and automatic redaction. */
export function createLogger(options: LoggerOptions): Logger {
  const threshold = LEVELS[options.level ?? parseLevel(process.env.LOG_LEVEL)];
  const sink = options.sink ?? ((line: string) => process.stdout.write(line + '\n'));
  const bindings = options.bindings ?? {};

  const emit = (level: LogLevel, msg: string, fields?: Record<string, unknown>): void => {
    if (LEVELS[level] < threshold) return;
    const ctx = currentContext();
    const record: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      service: options.service,
      msg,
      ...bindings,
      ...(ctx ?? {}),
      ...(fields ?? {}),
    };
    let line: string;
    try {
      line = JSON.stringify(redact(record));
    } catch {
      line = JSON.stringify({ ts: record.ts, level, service: options.service, msg, log_error: 'unserialisable_fields' });
    }
    sink(line);
  };

  return {
    trace: (m, f) => emit('trace', m, f),
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    fatal: (m, f) => emit('fatal', m, f),
    child: (extra) => createLogger({ ...options, bindings: { ...bindings, ...extra } }),
  };
}
