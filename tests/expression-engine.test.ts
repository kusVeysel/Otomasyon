import { describe, expect, it } from 'vitest';
import { collectTemplates, compileTemplate, evaluateTemplate, resolveDeep, type EvaluationScope } from '@otonom/expression-engine';

const scope: EvaluationScope = {
  trigger: { user: { name: 'ayşe', age: 31 }, items: [1, 2, 3], raw: '{"a":1}' },
  nodes: { fetch: { status: 'ok', data: { payload: { total: 42, tags: ['x', 'y'] } } } },
  vars: { region: 'eu', limit: 10 },
};

describe('expression engine: evaluation', () => {
  it('preserves types for single expressions and interpolates strings', () => {
    expect(evaluateTemplate('{{ $nodes.fetch.data.payload.total }}', scope)).toBe(42);
    expect(evaluateTemplate('Hi {{ $trigger.user.name }} ({{ $vars.region }})', scope)).toBe('Hi ayşe (eu)');
    expect(evaluateTemplate('{{ $trigger.items }}', scope)).toEqual([1, 2, 3]);
  });

  it('supports whitelisted pure transformers', () => {
    expect(evaluateTemplate('{{ toUpper($trigger.user.name) }}', scope)).toBe('AYŞE');
    expect(evaluateTemplate('{{ jsonParse($trigger.raw).a }}', scope)).toBe(1);
    expect(evaluateTemplate('{{ coalesce($trigger.missing, $vars.limit) }}', scope)).toBe(10);
    expect(evaluateTemplate('{{ math.round(math.div(10, 3), 2) }}', scope)).toBe(3.33);
    expect(evaluateTemplate('{{ math.sum($trigger.items) }}', scope)).toBe(6);
    expect(evaluateTemplate("{{ formatDate('2026-12-09T08:05:03.120Z', 'YYYY/MM/DD HH:mm') }}", scope)).toBe('2026/12/09 08:05');
  });

  it('supports operators without coercion', () => {
    expect(evaluateTemplate('{{ $trigger.user.age >= 18 && $vars.region == "eu" }}', scope)).toBe(true);
    expect(evaluateTemplate('{{ $trigger.missing ?? "default" }}', scope)).toBe('default');
    expect(evaluateTemplate('{{ $vars.limit > 5 ? "big" : "small" }}', scope)).toBe('big');
    expect(() => evaluateTemplate('{{ $vars.limit < "a" }}', scope)).toThrow(/two numbers or two strings/);
  });

  it('returns undefined for missing paths instead of throwing', () => {
    expect(evaluateTemplate('{{ $trigger.a.b.c }}', scope)).toBeUndefined();
  });
});

describe('expression engine: security', () => {
  const blocked = [
    '{{ $trigger.__proto__ }}',
    '{{ $trigger.constructor }}',
    "{{ $trigger['constructor'] }}",
    '{{ $trigger.prototype }}',
    '{{ process.env }}',
    '{{ eval("1") }}',
    '{{ Function("return 1") }}',
    '{{ require("fs") }}',
    '{{ globalThis }}',
    '{{ this }}',
    '{{ $trigger.user.name.toString() }}',
    '{{ new Date() }}',
    '{{ $trigger = 1 }}',
    '{{ `tpl` }}',
  ];
  for (const t of blocked) {
    it(`rejects ${t} at compile time`, () => {
      expect(() => compileTemplate(t)).toThrow();
    });
  }

  it('blocks dynamic prototype access at runtime', () => {
    const s: EvaluationScope = { ...scope, vars: { key: '__proto__' } };
    expect(() => evaluateTemplate('{{ $trigger[$vars.key] }}', s)).toThrow(/forbidden/);
  });

  it('never reads inherited properties', () => {
    expect(evaluateTemplate('{{ $trigger.hasOwnProperty }}', scope)).toBeUndefined();
    expect(evaluateTemplate('{{ $trigger.toString }}', scope)).toBeUndefined();
  });

  it('refuses $secrets when no secrets are provided', () => {
    expect(() => evaluateTemplate('{{ $secrets.api_key }}', scope)).toThrow(/not available/);
    expect(evaluateTemplate('Bearer {{ $secrets.api_key }}', { ...scope, secrets: { api_key: 's3cr3t' } })).toBe('Bearer s3cr3t');
  });

  it('rejects dynamic indexing into $secrets', () => {
    expect(() => compileTemplate('{{ $secrets[$vars.region] }}')).toThrow(/Dynamic indexing/);
  });

  it('reports static references and secret names', () => {
    const t = compileTemplate('{{ $nodes.fetch.data.payload.tags[0] }} {{ $secrets.token }}');
    expect(t.secretNames).toEqual(['token']);
    expect(t.references).toContainEqual({ root: 'nodes', path: ['fetch', 'data', 'payload', 'tags', 0], dynamic: false });
  });

  it('bounds evaluation work', () => {
    const deep = '{{ ' + '('.repeat(60) + '1' + ')'.repeat(60) + ' }}';
    expect(() => compileTemplate(deep)).toThrow(/too deep/);
  });

  it('resolves nested parameter trees and strips pollution keys', () => {
    const out = resolveDeep({ a: '{{ $vars.limit }}', b: ['{{ $vars.region }}'], c: { d: 1 } }, scope);
    expect(out).toEqual({ a: 10, b: ['eu'], c: { d: 1 } });
    expect(collectTemplates({ x: { y: '{{ $vars.limit }}' } })[0]?.path).toEqual(['x', 'y']);
  });
});
