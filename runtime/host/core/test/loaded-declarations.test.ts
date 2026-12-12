import { describe, expect, it } from 'vitest';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { studioLearner, studioModule } from '../identity.ts';

describe('MAN-218 organizer uses the declarations supplied by the module loader', () => {
  it('refuses to open with a missing or incompatible declaration before a learner operation starts', async () => {
    const [activity, plan] = await Promise.all([studioModule('activity'), studioModule('plan')]);
    await withLearnerDatabase(studioLearner, async db => {
      const open = (changes: Partial<typeof plan>) => () => openOrganizer(db, activity, { ...plan, ...changes });
      expect(open({})).not.toThrow();
      expect(open({ commands: new Map() })).toThrow(/plan.saveRule/);
      const withoutGoal = new Map(plan.commands);
      withoutGoal.delete('plan.setGoalStatus');
      expect(open({ commands: withoutGoal })).toThrow(/plan.setGoalStatus/);
      expect(open({ derivers: new Map() })).toThrow(/plan\/today/);
      expect(open({ slots: new Map() })).toThrow(/plan.today/);
      expect(open({ definition: activity.definition })).toThrow(/plan/);
      const today = plan.derivers.get('plan/today')!;
      for (const change of [{ version: '2' }, { slot: 'activity.capturedPaperGrade' }, { name: 'plan/other' }, { gather: undefined }]) {
        const derivers = new Map(plan.derivers);
        derivers.set('plan/today', { ...today, ...change });
        expect(open({ derivers })).toThrow(/plan\/today/);
      }
    }, { postgres: false });
  });
});
