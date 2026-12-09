import { readFileSync } from 'node:fs';

/** Small strict environment readers. Configuration errors fail fast at startup. */
export function envString(name: string, fallback?: string): string {
  const raw = process.env[name];
  if (raw !== undefined && raw !== '') return raw;
  const fileRef = process.env[`${name}_FILE`];
  if (fileRef) return readFileSync(fileRef, 'utf8').trim();
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing required environment variable ${name}`);
}

export function envOptional(name: string): string | undefined {
  const raw = process.env[name];
  if (raw !== undefined && raw !== '') return raw;
  const fileRef = process.env[`${name}_FILE`];
  if (fileRef) return readFileSync(fileRef, 'utf8').trim();
  return undefined;
}

export function envInt(name: string, fallback: number, bounds: { min?: number; max?: number } = {}): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || String(n) !== raw.trim()) throw new Error(`Environment variable ${name} must be an integer`);
  if (bounds.min !== undefined && n < bounds.min) throw new Error(`${name} must be >= ${bounds.min}`);
  if (bounds.max !== undefined && n > bounds.max) throw new Error(`${name} must be <= ${bounds.max}`);
  return n;
}

export function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  throw new Error(`Environment variable ${name} must be a boolean`);
}

export function envList(name: string): string[] {
  const raw = process.env[name];
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}
