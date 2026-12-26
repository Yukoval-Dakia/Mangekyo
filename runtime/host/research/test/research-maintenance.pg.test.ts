import { expect } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { questionStateId } from '@mangekyo/module-content/views/question-state';
import {
  conceptAsset, lockedWrite, seedStudioFact, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import {
  effects, maintenance, maintenanceUsage as usage, prepNoteProposal, verifiedExercise,
} from './fixtures/research-pg.ts';
import { stableId } from '../../core/identity.ts';
import { MAINTENANCE_LABEL } from '../research-maintenance.ts';

studioPgTest('MAN-675 已关联但不可练的题不占库存，不阻止维护补题', async db => {
  const grant = ['storage', 'teaching'];
  const conceptId = factId(stableId('stock-concept'));
  await lockedWrite(db, async (tx, tick) => {
    await seedStudioFact(tx, tick, conceptId, 'content.asset', conceptAsset('计算'), grant);
    for (const key of ['withdrawn', 'unverified', 'incomplete']) {
      const questionId = factId(stableId('stock', key));
      const asset = simpleQuestionAsset(key, '2+2');
      if (key !== 'incomplete') asset.blocks.push({ id: 'answer', parentId: null, body: { kind: 'text', text: '4' } });
      await seedStudioFact(tx, tick, questionId, 'content.asset', {
        ...asset, basis: [{ id: conceptId, rev: 1, epoch: '0', type: 'content.asset' }],
      }, grant);
      const restrictions = key === 'withdrawn' ? [{ action: 'withdraw', scope: 'all', reason: '撤回' }] : [];
      await seedStudioFact(tx, tick, await questionStateId(questionId), 'content.questionState',
        { questionId, restrictions, recheck: 0, last: null }, grant);
    }
  });
  const { agent, verifyQuestion } = verifiedExercise(conceptId, '1+2', '3', '核对', '练习');
  const maintain = (verificationConfigured: boolean) => maintenance(db, {
    agent, verificationConfigured, verifyQuestion,
    gardenMeta: async ({ questionId }) => ({
      draft: { questionId, rationale: '已核对', solutions: [], tags: [] }, usage,
    }),
  });
  for (const verificationConfigured of [false, true]) {
    const stock = { id: conceptId, linkedQuestionCount: verificationConfigured ? 0 : 1, consumedQuestionCount: 0 };
    const { run } = await maintain(verificationConfigured);
    const result = await run({ force: true });
    expect(result).toMatchObject({ ran: true, authoredQuestions: verificationConfigured ? 1 : 0 });
    expect(agent).toHaveBeenLastCalledWith(expect.objectContaining({
      concepts: [expect.objectContaining(stock)],
    }), expect.anything());
  }
});

studioPgTest('MAN-675 仅保存备课笔记也会清零连续空产出', async db => {
  const id = factId(stableId('prep-only'));
  await lockedWrite(db, (tx, tick) => seedStudioFact(tx, tick, id, 'content.asset', conceptAsset('力')));
  const { run } = await maintenance(db, { agent: async () => ({ proposal: prepNoteProposal(id, '练习'), usage }) });
  const output = { prepNoteId: expect.any(String), zeroOutputStreak: 0, failureCodes: [] };
  expect(await run({ force: true })).toMatchObject({ ran: true, ...output });
  expect(await effects(db, MAINTENANCE_LABEL)).toMatchObject([{ result: output }]);
});
