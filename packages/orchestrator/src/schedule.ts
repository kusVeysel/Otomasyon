import { EngineError } from '@otonom/shared';

/**
 * Minimal 5-field cron ("minute hour day-of-month month day-of-week") evaluated in an IANA time zone.
 * Supports "*", lists ("1,15"), ranges ("1-5"), steps ("*\/15", "8-18/2"). Day-of-week 0 and 7 are Sunday.
 * As in classic cron, when both day fields are restricted a day matches if EITHER matches.
 */
export interface CronSpec {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

const FIELDS: { name: string; min: number; max: number }[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 },
];

function parseField(text: string, f: { name: string; min: number; max: number }): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const m = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!m) throw new EngineError('VALIDATION_FAILED', `cron ${f.name}: invalid part "${part}"`);
    const [, range, stepText] = m as unknown as [string, string, string | undefined];
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1) throw new EngineError('VALIDATION_FAILED', `cron ${f.name}: step must be >= 1`);
    let lo = f.min;
    let hi = f.max;
    if (range !== '*') {
      const [a, b] = range.split('-').map(Number) as [number, number | undefined];
      lo = a;
      hi = b ?? (stepText === undefined ? a : f.max);
    }
    if (lo < f.min || hi > f.max || lo > hi) throw new EngineError('VALIDATION_FAILED', `cron ${f.name}: "${part}" is outside ${f.min}-${f.max}`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): CronSpec {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new EngineError('VALIDATION_FAILED', 'cron must have 5 fields: minute hour day-of-month month day-of-week');
  const [minute, hour, dom, month, dow] = parts.map((p, i) => parseField(p, FIELDS[i] as (typeof FIELDS)[number])) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  if (dow.has(7)) dow.add(0);
  return { minute, hour, dom, month, dow, domRestricted: parts[2] !== '*', dowRestricted: parts[4] !== '*' };
}

export function assertTimeZone(tz: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new EngineError('VALIDATION_FAILED', `unknown time zone "${tz}"`);
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Wall-clock parts of `date` in `tz`. */
export function zonedParts(date: Date, tz: string): { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number } {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short' });
    formatters.set(tz, f);
  }
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(date)) p[part.type] = part.value;
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour),
    minute: Number(p.minute),
    second: Number(p.second),
    weekday: WEEKDAYS[p.weekday ?? 'Sun'] ?? 0,
  };
}

export function cronMatches(spec: CronSpec, date: Date, tz: string): boolean {
  const z = zonedParts(date, tz);
  if (!spec.minute.has(z.minute) || !spec.hour.has(z.hour) || !spec.month.has(z.month)) return false;
  const domOk = spec.dom.has(z.day);
  const dowOk = spec.dow.has(z.weekday);
  if (spec.domRestricted && spec.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}

/**
 * Minute slots in (from, to] at which the schedule fires, oldest first. The window is clamped to
 * `maxMinutes` so a long outage never causes a burst of catch-up runs.
 */
export function dueSlots(spec: CronSpec, tz: string, from: Date, to: Date, maxMinutes = 10): Date[] {
  const MIN = 60_000;
  const end = Math.floor(to.getTime() / MIN) * MIN;
  let t = Math.max(Math.floor(from.getTime() / MIN) * MIN + MIN, end - (maxMinutes - 1) * MIN);
  const out: Date[] = [];
  for (; t <= end; t += MIN) {
    const d = new Date(t);
    if (cronMatches(spec, d, tz)) out.push(d);
  }
  return out;
}

/** Next firing time after `after` (searches up to ~1 year); null if the expression never fires. */
export function nextRun(spec: CronSpec, tz: string, after: Date): Date | null {
  const MIN = 60_000;
  let t = Math.floor(after.getTime() / MIN) * MIN + MIN;
  for (let i = 0; i < 366 * 24 * 60; i++, t += MIN) {
    const d = new Date(t);
    if (cronMatches(spec, d, tz)) return d;
  }
  return null;
}
