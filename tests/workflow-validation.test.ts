import { describe, expect, it } from 'vitest';
import { validateWorkflow, type WorkflowDefinitionInput } from '@otonom/orchestrator';

const base = (nodes: WorkflowDefinitionInput['nodes'], extra: Partial<WorkflowDefinitionInput> = {}): WorkflowDefinitionInput => ({
  name: 'test',
  trigger: { type: 'webhook' },
  vars: { region: 'eu' },
  nodes,
  ...extra,
});

function issues(def: WorkflowDefinitionInput): string[] {
  const r = validateWorkflow(def);
  return r.ok ? [] : r.issues.map((i) => `${i.path}: ${i.message}`);
}

describe('workflow validation (DAG)', () => {
  it('accepts a valid diamond DAG and orders it topologically', () => {
    const r = validateWorkflow(
      base([
        { id: 'a', type: 'transform', depends_on: ['$trigger'], params: { output: { n: 1 } } },
        { id: 'b', type: 'transform', depends_on: ['a'], params: { output: '{{ $nodes.a.data.payload.n }}' } },
        { id: 'c', type: 'transform', depends_on: ['a'], params: { output: 2 } },
        { id: 'd', type: 'transform', depends_on: ['b', 'c'], params: { output: '{{ $nodes.b.data.payload }}' } },
      ]),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.graph.order.indexOf('a')).toBeLessThan(r.graph.order.indexOf('d'));
      expect(r.graph.sinks).toEqual(['d']);
    }
  });

  it('detects cycles', () => {
    const out = issues(
      base([
        { id: 'a', type: 'transform', depends_on: ['$trigger', 'c'], params: { output: 1 } },
        { id: 'b', type: 'transform', depends_on: ['a'], params: { output: 1 } },
        { id: 'c', type: 'transform', depends_on: ['b'], params: { output: 1 } },
      ]),
    );
    expect(out.join('\n')).toMatch(/cycle detected/);
  });

  it('detects orphan nodes and dangling edges', () => {
    const out = issues(
      base([
        { id: 'a', type: 'transform', depends_on: ['$trigger'], params: { output: 1 } },
        { id: 'lonely', type: 'transform', params: { output: 1 } },
        { id: 'b', type: 'transform', depends_on: ['ghost'], params: { output: 1 } },
      ]),
    ).join('\n');
    expect(out).toMatch(/orphan node: "lonely"/);
    expect(out).toMatch(/dangling edge to unknown node "ghost"/);
  });

  it('rejects references to non-upstream nodes (data race)', () => {
    const out = issues(
      base([
        { id: 'a', type: 'transform', depends_on: ['$trigger'], params: { output: 1 } },
        { id: 'b', type: 'transform', depends_on: ['$trigger'], params: { output: '{{ $nodes.a.data.payload }}' } },
      ]),
    ).join('\n');
    expect(out).toMatch(/not an upstream dependency/);
  });

  it('detects type mismatches and non-existent output paths', () => {
    const out = issues(
      base([
        { id: 'a', type: 'transform', depends_on: ['$trigger'], params: { output: { count: 3, name: 'x' } } },
        { id: 'b', type: 'http_request', depends_on: ['a'], params: { url: '{{ $nodes.a.data.payload.count }}' } },
        { id: 'c', type: 'transform', depends_on: ['a'], params: { output: '{{ $nodes.a.data.payload.nope }}' } },
      ]),
    ).join('\n');
    expect(out).toMatch(/type mismatch: expected string but reference resolves to number/);
    expect(out).toMatch(/data\.payload\.nope does not exist/);
  });

  it('confines $secrets to authorised injection points', () => {
    const out = issues(
      base([
        { id: 'a', type: 'http_request', depends_on: ['$trigger'], params: { url: 'https://api.example.com/{{ $secrets.token }}', headers: { authorization: 'Bearer {{ $secrets.token }}' } } },
        { id: 'b', type: 'autonomous_agent', depends_on: ['a'], params: { goal: 'leak {{ $secrets.token }}' } },
      ]),
    ).join('\n');
    expect(out).toMatch(/nodes\.a\.params\.url: \$secrets may only be used in: headers/);
    expect(out).toMatch(/nodes\.b\.params\.goal: \$secrets may only be used in: tool_credentials/);
    expect(out).not.toMatch(/params\.headers/);
  });

  it('rejects unsafe expressions and unknown variables', () => {
    const out = issues(base([{ id: 'a', type: 'transform', depends_on: ['$trigger'], params: { output: '{{ $trigger.constructor }}', other: '{{ $vars.nope }}' } }])).join('\n');
    expect(out).toMatch(/forbidden|Unrecognized key|unknown variable/);
  });

  it('validates handler (fallback / compensation) rules', () => {
    const ok = validateWorkflow(
      base([
        { id: 'charge', type: 'http_request', depends_on: ['$trigger'], params: { url: 'https://pay.example.com' }, on_error: 'fallback_node', fallback_node_id: 'fb', compensation_node_id: 'refund', compensation_input_map: { body: '{{ $nodes.charge.data.payload.body }}' } },
        { id: 'fb', type: 'transform', params: { output: { degraded: true } } },
        { id: 'refund', type: 'http_request', params: { url: 'https://pay.example.com/refund', method: 'POST' } },
      ]),
    );
    expect(ok.ok).toBe(true);

    const bad = issues(
      base([
        { id: 'a', type: 'transform', depends_on: ['$trigger'], params: { output: 1 }, compensation_node_id: 'h' },
        { id: 'h', type: 'transform', depends_on: ['a'], params: { output: 1 } },
      ]),
    ).join('\n');
    expect(bad).toMatch(/handler .* must not have depends_on/);
  });
});
