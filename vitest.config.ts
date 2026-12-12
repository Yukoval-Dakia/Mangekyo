import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    ...(!process.env.CI && { maxWorkers: 2 }),
    include: [
      'kernel/src/**/*.test.ts',
      'packages/**/*.test.ts',
      'modules/**/*.test.ts',
      'executors/**/*.test.ts',
      'ops/**/*.test.ts',
      'runtime/**/test/**/*.test.ts',
      'runtime/**/test/**/*.test.mjs',
      'scripts/**/*.test.mjs',
      'surfaces/shared/**/*.test.mjs',
      'surfaces/shared/**/*.test.ts',
      'surfaces/web/src/**/*.test.ts',
      'surfaces/web/src/**/*.test.tsx',
      'surfaces/web/src/**/*.test.mjs',
    ],
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.pg.test.ts', 'scripts/acceptance/**'],
  },
});
