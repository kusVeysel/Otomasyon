import { collectTemplates, type CompiledTemplate, type Expr } from '@otonom/expression-engine';
import { EngineError, isEngineError } from '@otonom/shared';
import { definitionParamsSchema, NODE_TYPE_SPECS } from './node-types.js';
import { ANY, describe, isAssignable, typeAtPath, type TypeDescriptor } from './types.js';
import { TRIGGER_REF, WorkflowDefinitionSchema, type NodeDefinition, type WorkflowDefinition } from './workflow-schema.js';

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface WorkflowGraph {
  /** Main (DAG) nodes in a valid topological order. */
  order: string[];
  /** Handler (fallback / compensation) node ids — not part of the main DAG. */
  handlers: Set<string>;
  /** node id -> direct downstream main nodes. */
  dependents: Map<string, string[]>;
  /** node id -> transitive upstream main nodes. */
  ancestors: Map<string, Set<string>>;
  /** Main nodes without dependents: their outputs form the execution result. */
  sinks: string[];
  outputTypes: Map<string, TypeDescriptor>;
}

export type ValidationResult = { ok: true; definition: WorkflowDefinition; graph: WorkflowGraph } | { ok: false; issues: ValidationIssue[] };

const ENVELOPE_KEYS = new Set([
  'contract_version',
  'trace_id',
  'workflow_id',
  'workflow_version',
  'execution_id',
  'node_id',
  'node_run_id',
  'timestamp',
  'status',
  'data',
  'meta',
  'error',
]);

function isBareReference(t: CompiledTemplate): Expr | null {
  if (!t.single) return null;
  const expr = t.parts.find((p): p is Expr => typeof p !== 'string');
  if (!expr) return null;
  return expr.kind === 'member' || expr.kind === 'index' || expr.kind === 'root' ? expr : null;
}

/**
 * Full static validation: schema, graph shape (cycles, orphans, dangling edges, handler rules),
 * expression safety, secret confinement, reference reachability and type compatibility.
 */
export function validateWorkflow(input: unknown): ValidationResult {
  const parsed = WorkflowDefinitionSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues.map((i) => ({ path: i.path.join('.') || '(root)', message: i.message })) };
  }
  const def = parsed.data;
  const issues: ValidationIssue[] = [];
  const add = (path: string, message: string): void => {
    issues.push({ path, message });
  };

  // ---- Identity ------------------------------------------------------------------------------
  const byId = new Map<string, NodeDefinition>();
  def.nodes.forEach((n, idx) => {
    if (byId.has(n.id)) add(`nodes.${idx}.id`, `duplicate node id "${n.id}"`);
    byId.set(n.id, n);
  });

  // ---- Handlers ------------------------------------------------------------------------------
  const handlers = new Set<string>();
  for (const n of def.nodes) {
    for (const [field, ref] of [
      ['fallback_node_id', n.fallback_node_id],
      ['compensation_node_id', n.compensation_node_id],
    ] as const) {
      if (!ref) continue;
      if (!byId.has(ref)) add(`nodes.${n.id}.${field}`, `references unknown node "${ref}"`);
      else if (ref === n.id) add(`nodes.${n.id}.${field}`, 'a node cannot handle itself');
      else handlers.add(ref);
    }
  }
  for (const h of handlers) {
    const node = byId.get(h) as NodeDefinition;
    if (node.depends_on.length > 0) add(`nodes.${h}.depends_on`, 'handler (fallback/compensation) nodes must not have depends_on');
    if (node.fallback_node_id || node.compensation_node_id) add(`nodes.${h}`, 'handler nodes cannot declare their own fallback or compensation');
    if (node.type === 'human_approval' || node.type === 'autonomous_agent') add(`nodes.${h}.type`, `${node.type} cannot be used as a handler node`);
  }

  // ---- Edges / orphans -----------------------------------------------------------------------
  const mainNodes = def.nodes.filter((n) => !handlers.has(n.id));
  const dependents = new Map<string, string[]>(mainNodes.map((n) => [n.id, []]));
  for (const n of mainNodes) {
    if (n.depends_on.length === 0) add(`nodes.${n.id}.depends_on`, `orphan node: "${n.id}" has no inbound edge (use "${TRIGGER_REF}" for entry nodes)`);
    const seen = new Set<string>();
    for (const dep of n.depends_on) {
      if (seen.has(dep)) add(`nodes.${n.id}.depends_on`, `duplicate dependency "${dep}"`);
      seen.add(dep);
      if (dep === TRIGGER_REF) continue;
      if (dep === n.id) add(`nodes.${n.id}.depends_on`, 'a node cannot depend on itself');
      else if (!byId.has(dep)) add(`nodes.${n.id}.depends_on`, `dangling edge to unknown node "${dep}"`);
      else if (handlers.has(dep)) add(`nodes.${n.id}.depends_on`, `cannot depend on handler node "${dep}"`);
      else dependents.get(dep)?.push(n.id);
    }
  }

  // ---- Cycle detection (Kahn) ----------------------------------------------------------------
  const indegree = new Map<string, number>();
  for (const n of mainNodes) indegree.set(n.id, n.depends_on.filter((d) => d !== TRIGGER_REF && dependents.has(d)).length);
  const queue = mainNodes.filter((n) => indegree.get(n.id) === 0).map((n) => n.id);
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    order.push(id);
    for (const d of dependents.get(id) ?? []) {
      const left = (indegree.get(d) ?? 0) - 1;
      indegree.set(d, left);
      if (left === 0) queue.push(d);
    }
  }
  if (order.length !== mainNodes.length) {
    const cyclic = mainNodes.filter((n) => !order.includes(n.id)).map((n) => n.id);
    add('nodes', `cycle detected among nodes: ${cyclic.join(', ')}`);
  }

  // ---- Reachability from the trigger ---------------------------------------------------------
  const reachable = new Set<string>();
  const frontier = mainNodes.filter((n) => n.depends_on.includes(TRIGGER_REF)).map((n) => n.id);
  while (frontier.length > 0) {
    const id = frontier.pop() as string;
    if (reachable.has(id)) continue;
    reachable.add(id);
    frontier.push(...(dependents.get(id) ?? []));
  }
  for (const n of mainNodes) {
    if (n.depends_on.length > 0 && !reachable.has(n.id)) add(`nodes.${n.id}`, `orphan node: "${n.id}" is not reachable from ${TRIGGER_REF}`);
  }

  if (issues.length > 0) return { ok: false, issues };

  // ---- Ancestors -----------------------------------------------------------------------------
  const ancestors = new Map<string, Set<string>>();
  for (const id of order) {
    const node = byId.get(id) as NodeDefinition;
    const set = new Set<string>();
    for (const dep of node.depends_on) {
      if (dep === TRIGGER_REF) continue;
      set.add(dep);
      for (const a of ancestors.get(dep) ?? []) set.add(a);
    }
    ancestors.set(id, set);
  }

  // ---- Params & output types -----------------------------------------------------------------
  const outputTypes = new Map<string, TypeDescriptor>();
  for (const n of def.nodes) {
    const spec = NODE_TYPE_SPECS[n.type];
    const p = definitionParamsSchema(n.type).safeParse(n.params);
    if (!p.success) {
      for (const i of p.error.issues) add(`nodes.${n.id}.params.${i.path.join('.')}`, i.message);
      continue;
    }
    const base = spec.outputType(n.params);
    if (n.output_schema && !isAssignable(n.output_schema, base)) {
      add(`nodes.${n.id}.output_schema`, `declared output_schema (${describe(n.output_schema)}) is incompatible with ${n.type} output (${describe(base)})`);
    }
    outputTypes.set(n.id, n.output_schema ?? base);
  }
  if (issues.length > 0) return { ok: false, issues };

  // ---- Expressions: safety, secret confinement, references, types ----------------------------
  const triggerType = def.trigger.payload_schema ?? ANY;
  for (const n of def.nodes) {
    const spec = NODE_TYPE_SPECS[n.type];
    const isHandler = handlers.has(n.id);
    const sources: { label: string; value: unknown; secretsAllowed: boolean; expected?: TypeDescriptor }[] = [];
    for (const [key, value] of Object.entries(n.params)) {
      if (spec.rawParamKeys.includes(key)) continue;
      const expected = spec.paramTypes[key];
      sources.push({ label: `params.${key}`, value, secretsAllowed: spec.secretParamKeys.includes(key), ...(expected ? { expected } : {}) });
    }
    if (n.run_if !== undefined) sources.push({ label: 'run_if', value: n.run_if, secretsAllowed: false });
    if (n.compensation_input_map) sources.push({ label: 'compensation_input_map', value: n.compensation_input_map, secretsAllowed: false });

    for (const src of sources) {
      let templates;
      try {
        templates = collectTemplates(src.value);
      } catch (err) {
        add(`nodes.${n.id}.${src.label}`, isEngineError(err) ? err.message : String(err));
        continue;
      }
      for (const { path, template } of templates) {
        const where = `nodes.${n.id}.${[src.label, ...path].join('.')}`;
        if (template.secretNames.length > 0 && !src.secretsAllowed) {
          add(where, `$secrets may only be used in: ${spec.secretParamKeys.join(', ') || '(nowhere for this node type)'}`);
        }
        for (const ref of template.references) {
          if (ref.root === 'vars') {
            const name = ref.path[0];
            if (typeof name === 'string' && !(name in def.vars)) add(where, `unknown variable $vars.${name}`);
          } else if (ref.root === 'trigger') {
            if (typeAtPath(triggerType, ref.path) === null) add(where, `path $trigger.${ref.path.join('.')} does not exist in trigger payload_schema`);
          } else if (ref.root === 'nodes') {
            const target = ref.path[0];
            if (typeof target !== 'string') {
              add(where, '$nodes must be accessed as $nodes.<node_id>');
              continue;
            }
            if (!byId.has(target)) {
              add(where, `reference to unknown node "${target}"`);
              continue;
            }
            if (handlers.has(target)) {
              add(where, `cannot reference handler node "${target}"`);
              continue;
            }
            // Main nodes may only read their ancestors' outputs; handlers run after main nodes and may read any main node.
            const useForCompensation = src.label === 'compensation_input_map';
            if (!isHandler && !useForCompensation && !(ancestors.get(n.id)?.has(target) ?? false)) {
              add(where, `node "${n.id}" references "${target}" which is not an upstream dependency`);
              continue;
            }
            const field = ref.path[1];
            if (field === undefined) continue;
            if (typeof field !== 'string' || !ENVELOPE_KEYS.has(field)) {
              add(where, `"${String(field)}" is not a field of the node execution envelope`);
              continue;
            }
            if (field === 'data' && ref.path.length >= 3) {
              if (ref.path[2] !== 'payload') {
                add(where, 'envelope data only contains "payload"');
                continue;
              }
              const t = typeAtPath(outputTypes.get(target) ?? ANY, ref.path.slice(3));
              if (t === null) add(where, `path data.payload.${ref.path.slice(3).join('.')} does not exist on output of "${target}" (${describe(outputTypes.get(target) ?? ANY)})`);
            }
          }
        }
        // Type compatibility of bare references used as a whole parameter value.
        if (src.expected && path.length === 0) {
          const bare = isBareReference(template);
          if (bare) {
            const ref = template.references[template.references.length - 1];
            let actual: TypeDescriptor | null = ANY;
            if (ref && ref.root === 'nodes' && ref.path[1] === 'data' && ref.path[2] === 'payload' && !ref.dynamic) {
              actual = typeAtPath(outputTypes.get(String(ref.path[0])) ?? ANY, ref.path.slice(3));
            } else if (ref && ref.root === 'trigger' && !ref.dynamic) {
              actual = typeAtPath(triggerType, ref.path);
            } else if (ref && ref.root === 'vars' && !ref.dynamic && ref.path.length === 1) {
              const v = def.vars[String(ref.path[0])];
              actual = v === undefined ? ANY : typeof v === 'string' ? { type: 'string' } : typeof v === 'number' ? { type: 'number' } : typeof v === 'boolean' ? { type: 'boolean' } : ANY;
            }
            if (actual && !isAssignable(actual, src.expected)) {
              add(where, `type mismatch: expected ${describe(src.expected)} but reference resolves to ${describe(actual)}`);
            }
          } else if (!template.single && !isAssignable({ type: 'string' }, src.expected)) {
            add(where, `type mismatch: interpolated string used where ${describe(src.expected)} is required`);
          }
        }
      }
    }
  }

  if (issues.length > 0) return { ok: false, issues };
  const sinks = order.filter((id) => (dependents.get(id)?.length ?? 0) === 0);
  return { ok: true, definition: def, graph: { order, handlers, dependents, ancestors, sinks, outputTypes } };
}

/** Throws WORKFLOW_INVALID with all issues attached. */
export function assertValidWorkflow(input: unknown): { definition: WorkflowDefinition; graph: WorkflowGraph } {
  const result = validateWorkflow(input);
  if (!result.ok) {
    throw new EngineError('WORKFLOW_INVALID', `Workflow definition is invalid (${result.issues.length} issue(s))`, { details: { issues: result.issues } });
  }
  return { definition: result.definition, graph: result.graph };
}
