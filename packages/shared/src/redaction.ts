/**
 * Automatic secret / PII masking. Applied to every structured log line, audit record, persisted
 * node input and every payload that is ever handed to an LLM.
 */
export const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_RE =
  /(pass(word|wd|phrase)?|secret|token|api[-_]?key|authorization|auth[-_]?header|cookie|set-cookie|private[-_]?key|credential|client[-_]?secret|session|signature|wrapped[-_]?dek|master[-_]?key|^dek$|otp|pin$|cvv|cvc|iban|tckn|ssn)/i;

interface PatternRule {
  name: string;
  re: RegExp;
  validate?: (match: string) => boolean;
}

const PATTERNS: readonly PatternRule[] = [
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { name: 'bearer', re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi },
  { name: 'private_key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { name: 'aws_key', re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'generic_api_key', re: /\b(sk|pk|rk|ghp|gho|ghs|xox[abpr])[-_][A-Za-z0-9_-]{16,}\b/g },
  { name: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { name: 'iban', re: /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}(?:\s?[A-Z0-9]{1,4})?\b/g },
  { name: 'card', re: /\b(?:\d[ -]?){13,19}\b/g, validate: luhnValid },
  { name: 'phone', re: /(?<![\w.])\+\d{1,3}[\s-]?\(?\d{2,4}\)?[\s-]?\d{3}[\s-]?\d{2,4}(?:[\s-]?\d{2})?(?![\w.])/g },
];

function luhnValid(raw: string): boolean {
  const digits = raw.replace(/[^\d]/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

/**
 * A redactor that additionally masks *known* secret literal values (e.g. secrets that were resolved
 * for a particular execution), so they can never leak through outputs or logs even under an
 * innocuous key.
 */
export class Redactor {
  private readonly literals = new Set<string>();

  registerSecret(value: string): void {
    // Very short values would cause catastrophic over-masking; they are still protected by key rules.
    if (value.length >= 4) this.literals.add(value);
  }

  get secretCount(): number {
    return this.literals.size;
  }

  redactString(input: string): string {
    let out = input;
    for (const literal of this.literals) {
      if (out.includes(literal)) out = out.split(literal).join(REDACTED);
    }
    for (const rule of PATTERNS) {
      out = out.replace(rule.re, (m) => (rule.validate && !rule.validate(m) ? m : `[REDACTED:${rule.name}]`));
    }
    return out;
  }

  redact<T>(value: T, maxDepth = 32): T {
    return this.walk(value, maxDepth, new WeakSet()) as T;
  }

  private walk(value: unknown, depth: number, seen: WeakSet<object>): unknown {
    if (typeof value === 'string') return this.redactString(value);
    if (value === null || typeof value !== 'object') return value;
    if (depth <= 0) return '[TRUNCATED]';
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    if (Array.isArray(value)) return value.map((v) => this.walk(v, depth - 1, seen));
    if (value instanceof Error) {
      return { name: value.name, message: this.redactString(value.message) };
    }
    if (Buffer.isBuffer(value)) return REDACTED;
    if (value instanceof Date) return value.toISOString();
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSensitiveKey(k) && v !== null && v !== undefined && typeof v !== 'boolean' ? REDACTED : this.walk(v, depth - 1, seen);
    }
    return out;
  }
}

const defaultRedactor = new Redactor();

export function redact<T>(value: T): T {
  return defaultRedactor.redact(value);
}

export function redactString(value: string): string {
  return defaultRedactor.redactString(value);
}
