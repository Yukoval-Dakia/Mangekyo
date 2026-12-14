import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

const ALL_PG_TESTS = ['kernel/src/**/*.pg.test.ts', 'executors/**/*.pg.test.ts', 'runtime/**/test/**/*.pg.test.ts'];
// Files using vi.mock, process.env / vi.stubEnv, or heavy native buffers (sharp/libvips) run in
// isolated forks so module state never leaks and native C++ memory is returned to the OS immediately.
const ISOLATED_PG_TESTS = [
  'runtime/host/research/test/packs.pg.test.ts',
  'runtime/host/research/test/builtin-science.pg.test.ts',
  'runtime/host/research/test/builtin-reading.pg.test.ts',
  'runtime/host/companion/test/interactive-check.pg.test.ts',
  'runtime/host/companion/test/intake-vision.pg.test.ts',
  'runtime/host/companion/test/transparency.pg.test.ts',
  'runtime/host/companion/test/turn-only.pg.test.ts',
  'runtime/host/companion/test/assembled-witnesses.pg.test.ts',
  'runtime/host/companion/test/w5-host.pg.test.ts',
  'executors/connectors/notion/notion-connector.pg.test.ts',
];
const HEAVY_ORDER = [
  'offline-resilience.pg.test.ts',
  'intake-vision.pg.test.ts',
  'workbook-assessment-revocation.pg.test.ts',
  'work.pg.test.ts',
  'man17-compound-bank.pg.test.ts',
  'pdf-roundtrip.pg.test.ts',
  'pdf-diagnostic.pg.test.ts',
  'research-maintenance.pg.test.ts',
  'candidate-propagation.pg.test.ts',
  'workspace-agent.pg.test.ts',
];

class HeavyFirstSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const rank = (file: TestSpecification) => {
      const idx = HEAVY_ORDER.findIndex(name => file.moduleId.endsWith(name));
      return idx === -1 ? HEAVY_ORDER.length : idx;
    };
    return [...files].sort((a, b) => rank(a) - rank(b));
  }
}

const envWorkers = Number(process.env.MANGEKYO_PG_WORKERS);
const defaultCap = process.env.CI ? 4 : 3;
const maxWorkers = Number.isInteger(envWorkers) && envWorkers >= 1 && envWorkers <= 8
  ? envWorkers
  : Math.max(2, Math.min(defaultCap, availableParallelism()));

export default defineConfig({
  test: {
    globalSetup: ['./kernel/test/pg-global-setup.ts'],
    pool: 'forks',
    execArgv: ['--max-old-space-size=384'],
    fileParallelism: true,
    maxWorkers,
    testTimeout: 20_000,
    sequence: { sequencer: HeavyFirstSequencer },
    projects: [
      {
        test: {
          name: 'pg-shared',
          include: ALL_PG_TESTS,
          exclude: ['**/node_modules/**', '**/.git/**', ...ISOLATED_PG_TESTS],
          isolate: false,
        },
      },
      {
        test: {
          name: 'pg-isolated',
          include: ISOLATED_PG_TESTS,
          isolate: true,
        },
      },
    ],
  },
});
