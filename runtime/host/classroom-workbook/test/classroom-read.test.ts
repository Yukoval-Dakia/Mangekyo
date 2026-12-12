import { expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { seedStudioFact, seedStudioTurn } from '../../companion/test/fixtures/studio-pg.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openClassrooms } from '../classroom.ts';

it('开课暂停隐藏原主题，调整暂停保留原课堂和活动步骤的生成状态', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const rooms = openClassrooms(db, await studioModule('activity'), createStudioCommandHooks());
    const id = (n: number) => factId(String(n).padStart(26, '0'));
    const sessionId = id(1);
    const start = { sessionId, parentId: null, answer: '开课', classroom: { mode: 'start', evidence: [] } };
    const state = { topic: '光学', status: 'active', sessionId, lastTurnId: sessionId, plans: [], steps: [] };
    await studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioTurn(tx, tick, sessionId, id(2), start, { carePause: true });
      await seedStudioFact(tx, tick, id(3), 'activity.classroom', { ...state, pending: { kind: 'start', turnId: sessionId } });
      await seedStudioFact(tx, tick, id(4), 'activity.studyTurn', {
        ...start, sessionId: id(4), caseId: 'companion', model: 'm', baseUrl: 'http://x',
      });
      await seedStudioTurn(tx, tick, id(5), id(6), {
        sessionId: id(4), parentId: id(4), answer: '调整',
        classroom: { mode: 'adjust', evidence: [], evidenceTurn: id(4), noteOnly: true },
      }, { carePause: true });
      await seedStudioFact(tx, tick, id(7), 'activity.classroom', {
        ...state, sessionId: id(4), lastTurnId: id(5), pending: { kind: 'adjust', turnId: id(5) },
        steps: [{ id: 'one', title: '光的反射', status: 'active', turnId: id(4) }],
      });
    }));
    expect(await rooms.get(id(3))).toMatchObject({ topic: '安全支持对话', carePause: true, generation: 'ready' });
    const recovered = await rooms.get(id(7));
    expect(recovered).toMatchObject({ topic: '光学', carePause: true, generation: 'pending', activeStepId: 'one' });
    expect(recovered).not.toHaveProperty('adjustmentFailed');
  }, { postgres: false });
}, 20_000);
