import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/**/*.e2e-spec.ts'],
    globalSetup: ['./test/global-setup.ts'],
    env: { NODE_ENV: 'test' },
    // All files share one test schema and one rate-limit address.
    fileParallelism: false,
    // The database is remote, so the longest tests take over a minute.
    testTimeout: 180_000,
    hookTimeout: 240_000,
  },
});
