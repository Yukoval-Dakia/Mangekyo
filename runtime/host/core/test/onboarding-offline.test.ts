import { expect, it } from 'vitest';
import { listLiveFactRows } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { studioLearner } from '../identity.ts';
import { openOnboarding } from '../onboarding.ts';

it('restores a withdrawn offline curriculum and preserves the original undo window', { timeout: 20_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const [plan, content, companion, learner] = await loadStudioTestModules('plan', 'content', 'companion', 'learner');
    let time = Date.parse('2026-12-01T10:00:00Z');
    const onboarding = openOnboarding(db, { plan, content, companion, learner }, {
      now: () => new Date(time),
      loadProvider: async () => { throw new Error('offline'); },
      authorizeModel: async () => {},
    });
    const run = async (requestId: string) => {
      const stages: string[] = [];
      const result = await onboarding.durableHandler().run({
        id: requestId, kind: 'onboarding', requestId, checkpoint: null, signal: new AbortController().signal,
        input: { requestId, mode: 'offline_manual', quickPrefs: {
          subjects: ['数学', '物理', '化学'], restWeekdays: [0],
          exams: [{ date: '2027-01-03', title: '期末考试', subjects: ['数学', '物理', '化学'] }],
        }, profileText: '数学物理化学，2027-01-03期末考试，每周日休整' },
        emit: async () => {}, saveCheckpoint: async () => {}, setStage: async stage => { stages.push(stage); },
      });
      expect(stages).toEqual(['parsing_profile', 'writing_workspace', 'authorizing_model', 'done']);
      expect(result).toMatchObject({
        applied: { disciplineCount: 3, conceptCount: 3, questionCount: 3 }, undoToken: `undo-ob-${requestId}`,
      });
      return { undoToken: `undo-ob-${requestId}` };
    };
    const first = await run('offline-first');
    const rules = await db.snapshot({ learner: studioLearner }, tx => listLiveFactRows(tx, { types: ['plan.rule'] }));
    expect(rules).toContainEqual(expect.objectContaining({
      data: expect.objectContaining({ kind: 'exam', weights: [33, 33, 34].map(weight => expect.objectContaining({ weight })) }),
    }));
    time += 10_000;
    const undone = await onboarding.undo(first);
    expect(await onboarding.status()).toMatchObject({ completed: false, hasMemory: false });
    const second = await run('offline-second');
    time += 10_001;
    await expect(onboarding.undo(first)).resolves.toEqual(undone);
    await expect(onboarding.undo(second)).rejects.toMatchObject({ status: 409, responseCode: 'undo_expired' });
    expect(await onboarding.status()).toMatchObject({ completed: true, hasMemory: true, conceptCount: 3 });
  }, { postgres: false }));
