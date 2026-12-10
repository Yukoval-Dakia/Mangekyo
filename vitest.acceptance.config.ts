import { defineConfig } from 'vitest/config';

// Optional/nightly acceptance lane (MAN-196). It is deliberately not part of
// `pnpm test`; the CI `acceptance` job installs Chromium and sets
// MANGEKYO_ACCEPTANCE_BROWSER=1 before running this config.
export default defineConfig({
  test: {
    include: ['scripts/acceptance/**/*.e2e.mjs'],
    testTimeout: 900_000,
    hookTimeout: 120_000,
    maxWorkers: 1,
  },
});
