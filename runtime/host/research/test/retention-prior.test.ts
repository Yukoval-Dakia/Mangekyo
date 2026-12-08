import { describe, expect, it } from 'vitest';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openRetentionComparison, studioPythonRetentionDerive } from '../retention.ts';

describe('MAN-74 retentionComparison priorBundle validation and PythonDeriver passthrough', () => {
  it('validates priorBundle on start and forwards persisted priorBundle to PythonDeriverHost', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const comparison = openRetentionComparison(db);
      const reconKey = stableId('man74-recon-key');

      await expect(
        comparison.start({
          method: 'cognition@6.1',
          reconciliationKeys: [reconKey],
          priorBundle: 'invalid',
          requestId: 'man74-bad-prior',
        }),
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        comparison.start({
          method: 'cognition@6.1',
          reconciliationKeys: [reconKey],
          priorBundle: 'builtin',
          requestId: 'man74-valid-prior',
        }),
      ).rejects.toMatchObject({ status: 409 });

      const deriveCalls: { deriver: string; options: unknown }[] = [];
      const mockPython = {
        derive: async (deriver: string, _input: unknown, options?: unknown) => {
          deriveCalls.push({ deriver, options });
          return { kind: 'ok' as const, outcome: { kind: 'value' as const, value: { ok: true } } };
        },
      };
      await studioPythonRetentionDerive(mockPython as never, 'builtin')({} as never, 'cognition@6.1');
      expect(deriveCalls).toEqual([{ deriver: 'learner/cognition@6.1', options: { priorBundle: 'builtin' } }]);
    }, { postgres: Boolean(testDatabaseUrl) });
  }, 30_000);
});
