import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['kernel/src/**/*.pg.test.ts', 'executors/**/*.pg.test.ts', 'runtime/**/test/**/*.pg.test.ts'],
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
