import { expect, vi } from 'vitest';
import { factId, listEffectRows } from '@mangekyo/kernel/host-api';
import { questionStateId } from '@mangekyo/module-content/views/question-state';
import {
  conceptAsset, lockedWrite, seedStudioFact, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { maintenance } from './fixtures/research-pg.ts';
import { stableId, studioHost } from '../../core/identity.ts';
import { MAINTENANCE_LABEL } from '../research-maintenance.ts';

const usage = { model: 'fixture-model', durationMs: 1 };
const proposal = { shouldAct: true, rationale: '练习', suggestedEdges: [], suggestedSummaryUpdates: [] };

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
  const question = {
    conceptId, prompt: '1+2', answer: '3', explanation: '相加', rationale: '核对',
    completeness: { answerable: true, requiresDiagram: false, referents: [] },
  };
  const agent = vi.fn(async () => ({ proposal: { ...proposal, suggestedQuestions: [question] }, usage }));
  const maintain = (verificationConfigured: boolean) => maintenance(db, {
    agent, verificationConfigured,
    gardenMeta: async ({ questionId }) => ({
      draft: { questionId, rationale: '已核对', solutions: [], tags: [] }, usage,
    }),
    verifyQuestion: async () => ({
      status: 'verified', method: 'dual_solve', solverAnswers: ['3', '3'], pythonChecked: false,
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
  const host = studioHost(db), id = factId(stableId('prep-only'));
  await lockedWrite(db, (tx, tick) => seedStudioFact(tx, tick, id, 'content.asset', conceptAsset('力')));
  const suggestedPrepNote = { title: '备课', focusConceptIds: [id], summary: '复习', actionSteps: ['画图'] };
  const { run } = await maintenance(db, {
    agent: async () => ({ proposal: { ...proposal, suggestedPrepNote }, usage }),
  });
  const output = { prepNoteId: expect.any(String), zeroOutputStreak: 0, failureCodes: [] };
  expect(await run({ force: true })).toMatchObject({ ran: true, ...output });
  expect(await host.snapshot(tx => listEffectRows(tx, { label: MAINTENANCE_LABEL })))
    .toMatchObject([{ result: output }]);
});
