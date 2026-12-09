import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { validateWorkflow } from '@otonom/orchestrator';

const dir = fileURLToPath(new URL('../examples/', import.meta.url));

describe('example workflows', () => {
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    it(`${file} passes full static validation`, () => {
      const result = validateWorkflow(JSON.parse(readFileSync(dir + file, 'utf8')));
      expect(result.ok ? [] : result.issues).toEqual([]);
    });
  }

  it('wp-bridge/akis.json (WhatsApp agent) passes full static validation', () => {
    const file = fileURLToPath(new URL('../wp-bridge/akis.json', import.meta.url));
    const result = validateWorkflow(JSON.parse(readFileSync(file, 'utf8')));
    expect(result.ok ? [] : result.issues).toEqual([]);
  });
});
