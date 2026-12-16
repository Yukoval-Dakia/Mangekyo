import { expect } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { workbookRubricVersion } from '@mangekyo/module-activity/views/workbook-values';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { mutateFactAccess, seedRubricAssessment, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { openWorkbook } from '../workbook.ts';

studioPgTest('MAN-541 错题按原作答展示本人改答，区分待判与失败，重做不继承', async db => {
  const [activity] = await loadStudioTestModules('activity');
  const workbook = openWorkbook(db, activity);
  const rubric = '说明依据';
  const { id } = await workbook.save({
    requestId: 'review-paper', title: '练习', questions: [
      { id: 'q1', kind: 'rubric', prompt: '解释结论', rubric, rubricVersion: workbookRubricVersion },
      { id: 'q2', kind: 'exact', prompt: '计算', answers: ['4'], selfCheck: false },
    ],
  });
  const submit = (b: string) => workbook.submit(id, { requestId: 'submission-' + b, answers: { q1: '原答', q2: b } });
  const attemptId = factId((await submit('1')).attempts[0]!.id);
  await seedRubricAssessment(db, {
    paperId: factId(id), attemptId, questionId: 'q1', rubric, verdict: 'partial', mode: 'following', evidence: ['原答'],
  });
  const target = { attemptRev: 1, itemId: 'q1', note: '私人反思' };
  const saved = await workbook.correct(id, attemptId, { ...target, answer: '本人改答' }, '0');
  await workbook.correct(id, attemptId, { attemptRev: 1, itemId: 'q2', answer: '3' }, '0');
  const [a, b] = await workbook.review();
  expect(a?.correction).toEqual({ completed: true, verdict: 'pending', correctedAnswer: '本人改答' });
  expect(b?.correction).toEqual({ completed: false, verdict: 'incorrect', correctedAnswer: '3' });
  await workbook.setTeaching(id, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
  await workbook.setTeaching(id, attemptId, { paperRev: 2, attemptRev: 2, enabled: false });
  await submit('2');
  const reopened = await workbook.review();
  expect(reopened[0]).toMatchObject({ questionId: 'q2', answer: '2' });
  expect(reopened[0]?.correction).toBeUndefined();
  expect(reopened[1]).toMatchObject({ attemptId, answer: '原答', correction: a?.correction });
  await mutateFactAccess(db, saved.id, { purpose: ['teaching'] });
  await submit('4');
  const remaining = await workbook.review();
  expect(remaining.map(item => item.questionId)).toEqual(['q1']);
  expect(remaining[0]?.correction).toBeUndefined();
});
