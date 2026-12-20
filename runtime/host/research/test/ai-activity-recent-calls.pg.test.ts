import { describe, expect, it } from 'vitest';
import { recordCompletedEffect, type Tick } from '@mangekyo/kernel/host-api';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { studioLearner } from '../../core/identity.ts';
import { openTransparency } from '../transparency.ts';

describe('MAN-555 aiActivity recentCalls occurredAt projection', () => {
  it('projects verified wall-clock timestamps and omits logical ticks', () =>
    withLearnerDatabase(studioLearner, async db => {
      const ranAtMs = Date.parse('2026-12-20T09:30:00.000Z');
      await db.tx({ learner: studioLearner }, tx =>
        tx.withLearnerWrite(async (tick: Tick) => {
          await recordCompletedEffect(tx, tick, {
            ownerKind: 'session', ownerId: 'sess-with-time', stepKey: 's1', label: 'knowledge-maintenance-v1',
            input: { model: 'deepseek-chat' }, providerEffectId: 'pe-1', result: { ranAtMs, model: 'deepseek-chat' },
          });
          await recordCompletedEffect(tx, tick, {
            ownerKind: 'session', ownerId: 'sess-no-time', stepKey: 's2', label: 'teaching-model',
            input: { model: 'deepseek-chat' }, providerEffectId: 'pe-2', result: { at: 42, model: 'deepseek-chat' },
          });
        }));
      const calls = (await openTransparency(db).aiActivity()).usage.recentCalls;
      const withTime = calls.find(c => c.ownerId === 'sess-with-time');
      const noTime = calls.find(c => c.ownerId === 'sess-no-time');
      expect(withTime?.occurredAt).toBe('2026-12-20T09:30:00.000Z');
      expect(noTime?.occurredAt).toBeUndefined();
    }, { postgres: Boolean(testDatabaseUrl) }), 20_000);
});
