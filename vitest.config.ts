import { defineConfig } from 'vitest/config';

// Two workers: most tests start git or node processes of their own.
export default defineConfig({
  define: { __VERSION__: '"test"' },
  test: { include: ['test/**/*.test.ts'], testTimeout: 30_000, maxWorkers: 2 },
});
