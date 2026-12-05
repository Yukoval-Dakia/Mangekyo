import { expect, it } from 'vitest';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { studioLearner } from '../../host-core/identity.ts';
import { openStrategicAlignment } from '../strategic-alignment.ts';

it('serializes strategic patches, rejects stale revisions and undoes through the committed receipt', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const first = openStrategicAlignment(db);
    const second = openStrategicAlignment(db);
    await Promise.all([
      first.saveTriage({ scopeId: 'math', tier: 'focus' }),
      second.saveTriage({ scopeId: 'chemistry', tier: 'focus' }),
    ]);
    expect((await first.getAlignment()).triagePolicy.entries.map(row => row.scopeId).sort()).toEqual(['chemistry', 'math']);
    const saved = await first.saveCampaign({ phase: 'shield', expectedRev: null });
    await expect(second.saveCampaign({ phase: 'reset', expectedRev: null })).rejects.toMatchObject({ status: 409 });
    const later = await second.saveCampaign({ phase: 'reset', expectedRev: 1 });
    const undo = (undoToken: string) => openStrategicAlignment(db).saveCampaign({ action: 'undo', undoToken });
    if (!('undoToken' in saved) || typeof saved.undoToken !== 'string' ||
        !('undoToken' in later) || typeof later.undoToken !== 'string') throw new Error('Missing strategic undo receipt');
    await expect(undo(saved.undoToken)).rejects.toMatchObject({ status: 409 });
    expect((await undo(later.undoToken)).campaignArc.phase).toBe('shield');
    expect((await db.query("SELECT type FROM commands WHERE type LIKE 'plan.%' ORDER BY tick DESC LIMIT 1")).rows)
      .toEqual([{ type: 'plan.undoStrategicAlignment' }]);
  }, { postgres: Boolean(testDatabaseUrl) });
});
