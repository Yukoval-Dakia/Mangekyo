import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    ...(!process.env.CI && { maxWorkers: 2 }),
    include: [
      'kernel/src/**/*.test.ts',
      'modules/**/*.test.ts',
      'executors/**/*.test.ts',
      'ops/**/*.test.ts',
      'runtime/**/test/**/*.test.ts',
      'scripts/**/*.test.mjs',
      'surfaces/shared/**/*.test.mjs',
      'surfaces/web/src/**/*.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.pg.test.ts'],
  },
});
