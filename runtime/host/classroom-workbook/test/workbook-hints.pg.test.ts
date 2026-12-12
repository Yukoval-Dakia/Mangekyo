import { expect } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel/host-api';
import { questionMetaDraftId } from '@mangekyo/module-content/views/question-state';
import { studioHost, stableId, studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import {
  mutateFactAccess, questionAssessmentContract, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { readyVerification, readVerificationContext, seedVerification } from '../../companion/test/fixtures/question-verification.ts';
import { openWorkbook } from '../workbook.ts';
import { openTakeaway } from '../takeaway.ts';

studioPgTest('MAN-222 题库卷按当前修订和题项逐阶交付提示，提交后允许复盘', async db => {
  const [activity, content] = await loadStudioTestModules('activity', 'content');
  const { send } = studioTestCommands(db, [activity, content], 'hint-test', 'teaching');
  const host = studioHost(db), wb = openWorkbook(db, activity), takeaways = openTakeaway(db, activity);
  const id = factId(stableId('hint-source')), rev = 1 as Revision;
  await send('content.saveQuestion', id, {
    id, purpose: 'teaching', asset: { ...simpleQuestionAsset('数值题', '求 2-1'), ...questionAssessmentContract('1') },
  });
  const { tick, recheck } = await readVerificationContext(db, studioLearner, id);
  const version = { id, rev, accessEpoch: '0' as const, recheck };
  await seedVerification(db, studioLearner, version, tick, 'content/question-verification', readyVerification(version, '1'), true);
  const draft = await questionMetaDraftId({ learner: studioLearner, id, rev });
  const hints = { l1: '先看符号', l2: '机密步骤：向左移动一格', l3: '机密答案：落在数字一' };
  await send('content.proposeQuestionMeta', 'add-hints', {
    id, expectedRev: rev, basis: [{ id, rev, epoch: '0', type: 'content.asset' }],
    append_metadata: { tags: [], solutions: [], hint_ladder: { ...hints, source_ref: id } },
  });
  const paper = await host.lockedTx(tx => wb.issueBank(tx, { requestId: 'hint-bank-paper', questionRefs: [{ id, rev }] }));
  const detail = await wb.get(paper.id);
  const itemId = detail.questions[0]!.id;
  expect(JSON.stringify(detail)).not.toContain('机密');
  expect(detail).toMatchObject({ hintLadders: { [itemId]: { l1: hints.l1, available: ['l2', 'solution'] } } });
  expect(detail).not.toHaveProperty('masterFirst30s');
  const request = (level: string, changes = {}) =>
    takeaways.recordHintExposure(paper.id, { paperRev: 1, itemId, level, ...changes });
  await expect(request('solution', { paperRev: 2 })).rejects.toThrow();
  await expect(request('solution', { itemId: 'not-on-paper' })).rejects.toThrow();
  const level2 = await request('hint_l2');
  expect(level2).toMatchObject({ recorded: true, itemId, level: 'hint_l2', text: hints.l2 });
  expect(JSON.stringify(level2)).not.toContain(hints.l3);
  expect(await request('hint_l2')).toEqual(level2);
  expect(await request('solution')).toMatchObject({ recorded: true, text: hints.l3 });
  const submitted = await wb.submit(paper.id, { requestId: 'hint-submit', answers: { [itemId]: '1' } });
  expect(submitted).toMatchObject({ hintLadders: { [itemId]: { l2: hints.l2, solution: hints.l3 } } });
  expect(JSON.stringify((submitted as { masterFirst30s?: unknown }).masterFirst30s)).not.toContain(hints.l3);
  await mutateFactAccess(db, draft, { purpose: ['storage'] });
  expect(JSON.stringify(await wb.get(paper.id))).not.toContain('机密');
  await expect(request('solution')).rejects.toThrow();
  await mutateFactAccess(db, draft, { retract: true });
  expect(JSON.stringify(await wb.get(paper.id))).not.toContain('机密');
  await expect(request('solution')).rejects.toThrow();
});
