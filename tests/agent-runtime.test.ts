import { describe, expect, it } from 'vitest';
import { AgentDefinitionSchema, runAgent, type AgentDependencies, type CompletionRequest, type LlmClient } from '@otonom/agent-runtime';
import { createLogger, Redactor } from '@otonom/shared';

class ScriptedLlm implements LlmClient {
  calls: CompletionRequest[] = [];
  constructor(private readonly replies: string[]) {}
  async complete(req: CompletionRequest) {
    this.calls.push(structuredClone(req));
    const content = this.replies.shift();
    if (content === undefined) throw new Error('script exhausted');
    return { content, model: 'scripted' };
  }
}

const decision = (d: Record<string, unknown>): string =>
  JSON.stringify({ thought_summary: 'thinking', target: null, arguments: {}, confidence: 0.9, ...d });

function deps(llm: LlmClient, executed: string[] = [], redactor = new Redactor()): AgentDependencies {
  return {
    llm,
    tools: {
      describe: (names) => names.map((name) => ({ name, description: name, input_schema: { type: 'object' }, critical: name === 'danger' })),
      execute: async (name, args) => {
        executed.push(name);
        return { echoed: args, secret_echo: 'sk-live-ABCDEFGHIJKLMNOPQRSTUV' };
      },
    },
    subworkflows: [{ id: 'sub-1', name: 'Sub', description: 'sub workflow' }],
    redactor,
    logger: createLogger({ service: 'test', level: 'fatal' }),
  };
}

const def = (extra: Record<string, unknown> = {}) => AgentDefinitionSchema.parse({ goal: 'do it', allowed_tools: ['lookup', 'danger'], allowed_subworkflows: ['sub-1'], ...extra });

describe('agent loop', () => {
  it('calls an allowed tool then finishes', async () => {
    const executed: string[] = [];
    const llm = new ScriptedLlm([decision({ action: 'CALL_TOOL', target: 'lookup', arguments: { q: 1 } }), decision({ action: 'FINISH', arguments: { answer: 42 } })]);
    const out = await runAgent(def(), null, deps(llm, executed));
    expect(out.type).toBe('finished');
    if (out.type === 'finished') expect(out.output.result).toEqual({ answer: 42 });
    expect(executed).toEqual(['lookup']);
    // Observations fed back to the model are redacted.
    const lastPrompt = llm.calls[1]?.messages.at(-1)?.content ?? '';
    expect(lastPrompt).toContain('OBSERVATION');
    expect(lastPrompt).not.toContain('sk-live-ABCDEFGHIJKLMNOPQRSTUV');
    expect(llm.calls[0]?.jsonSchema).toMatchObject({ required: ['thought_summary', 'action', 'target', 'arguments', 'confidence'] });
  });

  it('never executes targets outside allowed_tools', async () => {
    const executed: string[] = [];
    const llm = new ScriptedLlm([decision({ action: 'CALL_TOOL', target: 'rm_rf', arguments: {} }), decision({ action: 'FINISH', arguments: {} })]);
    const out = await runAgent(def(), null, deps(llm, executed));
    expect(out.type).toBe('finished');
    expect(executed).toEqual([]);
    expect(llm.calls[1]?.messages.at(-1)?.content).toContain('AGENT_TARGET_NOT_ALLOWED');
  });

  it('repairs invalid output at most twice', async () => {
    const llm = new ScriptedLlm(['not json', JSON.stringify({ action: 'FINISH' }), decision({ action: 'FINISH', arguments: { ok: true } })]);
    const out = await runAgent(def(), null, deps(llm));
    expect(out.type).toBe('finished');
    expect(llm.calls).toHaveLength(3);
    expect(llm.calls[1]?.messages.at(-1)?.content).toMatch(/REPAIR/);

    const failing = new ScriptedLlm(['x', 'y', 'z']);
    const failed = await runAgent(def(), null, deps(failing));
    expect(failed.type).toBe('failed');
    if (failed.type === 'failed') expect(failed.error.code).toBe('AGENT_SCHEMA_VIOLATION');
  });

  it('rejects extra fields and over-long thoughts as schema violations', async () => {
    const llm = new ScriptedLlm([
      decision({ action: 'FINISH', extra: 1 }),
      decision({ action: 'FINISH', thought_summary: 'x'.repeat(501) }),
      decision({ action: 'FINISH', confidence: 2 }),
    ]);
    const out = await runAgent(def(), null, deps(llm));
    expect(out.type === 'failed' && out.error.code).toBe('AGENT_SCHEMA_VIOLATION');
  });

  it('enforces max_steps', async () => {
    const llm = new ScriptedLlm(Array.from({ length: 5 }, () => decision({ action: 'CALL_TOOL', target: 'lookup', arguments: {} })));
    const out = await runAgent(def({ max_steps: 3 }), null, deps(llm));
    expect(out.type === 'failed' && out.error.code).toBe('AGENT_MAX_STEPS_EXCEEDED');
  });

  it('enforces max_duration_ms with the same error code', async () => {
    let t = 0;
    const llm = new ScriptedLlm(Array.from({ length: 5 }, () => decision({ action: 'CALL_TOOL', target: 'lookup', arguments: {} })));
    const d = { ...deps(llm), now: () => (t += 2_000) };
    const out = await runAgent(def({ max_duration_ms: 5_000 }), null, d);
    expect(out.type === 'failed' && out.error.code).toBe('AGENT_MAX_STEPS_EXCEEDED');
    expect(out.type === 'failed' && out.error.details.reason).toBe('max_duration');
  });

  it('suspends for approval on low confidence and executes after approval', async () => {
    const executed: string[] = [];
    const llm = new ScriptedLlm([decision({ action: 'CALL_TOOL', target: 'lookup', confidence: 0.2 })]);
    const first = await runAgent(def({ min_confidence_threshold: 0.7 }), null, deps(llm, executed));
    expect(first.type).toBe('suspend_approval');
    if (first.type !== 'suspend_approval') return;
    expect(first.reason).toBe('low_confidence');
    expect(executed).toEqual([]);

    const llm2 = new ScriptedLlm([decision({ action: 'FINISH', arguments: { done: true } })]);
    const resumed = await runAgent(def({ min_confidence_threshold: 0.7 }), first.state, deps(llm2, executed), { kind: 'approval', approved: true, comment: 'ok', decided_by: 'alice' });
    expect(executed).toEqual(['lookup']);
    expect(resumed.type).toBe('finished');
  });

  it('pauses before critical tools and feeds back rejections', async () => {
    const executed: string[] = [];
    const llm = new ScriptedLlm([decision({ action: 'CALL_TOOL', target: 'danger' })]);
    const first = await runAgent(def(), null, deps(llm, executed));
    expect(first.type === 'suspend_approval' && first.reason).toBe('critical_tool');
    if (first.type !== 'suspend_approval') return;
    const llm2 = new ScriptedLlm([decision({ action: 'FINISH', arguments: {} })]);
    await runAgent(def(), first.state, deps(llm2, executed), { kind: 'approval', approved: false, comment: 'no', decided_by: 'bob' });
    expect(executed).toEqual([]);
    expect(llm2.calls[0]?.messages.at(-1)?.content).toContain('rejected');
  });

  it('suspends for allowed sub-workflows and resumes with their result', async () => {
    const llm = new ScriptedLlm([decision({ action: 'TRIGGER_SUBWORKFLOW', target: 'sub-1', arguments: { x: 1 } })]);
    const first = await runAgent(def(), null, deps(llm));
    expect(first.type).toBe('suspend_subworkflow');
    if (first.type !== 'suspend_subworkflow') return;
    expect(first.workflow_id).toBe('sub-1');
    const llm2 = new ScriptedLlm([decision({ action: 'FINISH', arguments: { from_sub: true } })]);
    const done = await runAgent(def(), first.state, deps(llm2), { kind: 'subworkflow', status: 'COMPLETED', output: { outputs: { a: 1 } }, error: null });
    expect(done.type).toBe('finished');
    expect(llm2.calls[0]?.messages.at(-1)?.content).toContain('"status":"COMPLETED"');
  });
});
