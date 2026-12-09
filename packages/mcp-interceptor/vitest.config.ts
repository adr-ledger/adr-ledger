// Interceptor tests run against the in-memory fake ledger (sdks/typescript/test/fake-ledger); no database needed.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@adr-ledger/core': fileURLToPath(new URL('../core/src/index.ts', import.meta.url)),
      '@adr-ledger/anchor-verify': fileURLToPath(new URL('../../packages/anchor-verify/src/index.ts', import.meta.url)),
      '@adr-ledger/sdk': fileURLToPath(new URL('../../sdks/typescript/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
