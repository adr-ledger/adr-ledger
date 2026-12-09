import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Tests run against packages/core sources directly (same as packages/core's own tests).
export default defineConfig({
  resolve: { alias: { '@adr-ledger/core': fileURLToPath(new URL('../../packages/core/src/index.ts', import.meta.url)) } },
  test: { include: ['test/**/*.test.ts'], testTimeout: 30000, hookTimeout: 30000, fileParallelism: false },
});
