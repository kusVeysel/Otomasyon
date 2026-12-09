import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@otonom/shared': src('./packages/shared/src/index.ts'),
      '@otonom/vault': src('./packages/vault/src/index.ts'),
      '@otonom/expression-engine': src('./packages/expression-engine/src/index.ts'),
      '@otonom/sandbox-protocol': src('./packages/sandbox-protocol/src/index.ts'),
      '@otonom/agent-runtime': src('./packages/agent-runtime/src/index.ts'),
      '@otonom/orchestrator': src('./packages/orchestrator/src/index.ts'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 20_000,
    pool: 'forks',
    // e2e suites share one database and reset its schema; run files sequentially.
    fileParallelism: false,
  },
});
