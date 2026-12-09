import { expect, it } from 'vitest';
import { factId } from '../../../../kernel/src/declarations/ids.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { workbookCorrectionType } from '../../../../modules/activity/workbook-correction.ts';
import { allAssessments } from '../../../../modules/activity/learning-attempt-read.ts';
import { collectPendingCorrectionSources } from '../../../../modules/activity/today-values.ts';
import { workbookAttemptType, workbookPaperType, workbookRubricAssessmentType, workbookRubricVersion } from '../../../../modules/activity/views/workbook-values.ts';
import { projectPendingCorrectionCandidates } from '../../../../modules/plan/views/pending-corrections.ts';
import { readFactCollection } from '../../../../kernel/src/commands/fact-collection.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { seedRubricAssessment } from '../../companion/test/fixtures/studio-pg.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { studioHost, studioLearner } from '../../core/identity.ts';
import { openOrganizer } from '../organizer.ts';

const hooks = { onFactsChanged: async () => {} };

it('MAN-114: 同卷最新独立作答含 rubric 全对后，/today 与 /review 同时核销旧错题', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, plan] = await loadStudioTestModules('activity', 'plan');
    const workbook = openWorkbook(db, activity, { onResearchFactsChanged: hooks.onFactsChanged });
    const organizer = openOrganizer(db, activity, plan, hooks, undefined, undefined, () => '2026-12-11T09:00:00.000Z');
    const paper = await workbook.save({
      requestId: 'man114-paper',
      title: '线代与算法综合自测卷 #1',
      questions: [
        { id: 'q1', kind: 'numeric', prompt: '1 + 1 = ?', answer: 2, tolerance: 0 },
        { id: 'q2', kind: 'rubric', prompt: '解释等式', rubric: '说明算理', rubricVersion: workbookRubricVersion },
      ],
    });
    const first = await workbook.submit(paper.id, {
      requestId: 'man114-attempt-1',
      answers: { q1: '9', q2: '接近' },
    });
    const firstAttempt = first.attempts[0]!;
    await seedRubricAssessment(db, {
      paperId: factId(paper.id),
      attemptId: factId(firstAttempt.id),
      questionId: 'q2',
      requestId: 'man114-rubric-1',
      rubric: '说明算理',
      verdict: 'incorrect',
      feedback: '未说明算理',
      evidence: ['接近'],
    });
    const correctionId = `correction:${paper.id}@1`;
    const params = new URLSearchParams({ timeZone: 'UTC' });
    expect((await organizer.today(params)).items.some(item => item.candidate.id === correctionId)).toBe(true);
    expect(await workbook.review()).toHaveLength(2);

    const mixed = await workbook.submit(paper.id, {
      requestId: 'man114-attempt-2',
      answers: { q1: '2', q2: null },
    });
    const mixedAttempt = mixed.attempts.find(attempt => attempt.requestId === 'man114-attempt-2')!;
    expect(mixedAttempt.id).not.toBe(firstAttempt.id);
    const mixedSources = await studioHost(db).snapshot(async tx => {
      const read = studioHost(db).read(tx, 'storage');
      const facts = [];
      for await (const fact of readFactCollection(tx, read, [workbookPaperType, workbookAttemptType, workbookRubricAssessmentType, workbookCorrectionType])) facts.push(fact);
      return collectPendingCorrectionSources(facts, await allAssessments(tx), read);
    });
    const mixedCandidates = projectPendingCorrectionCandidates(mixedSources);
    expect((await workbook.review()).map(item => item.questionId)).toEqual(['q2']);
    expect(mixedCandidates).toHaveLength(1);
    expect(mixedCandidates[0]?.pendingCorrection?.itemIds).toEqual(['q2']);

    const corrected = await workbook.submit(paper.id, {
      requestId: 'man114-attempt-3',
      answers: { q1: '2', q2: '完整说明算理' },
    });
    const correctedAttempt = corrected.attempts.find(attempt => attempt.requestId === 'man114-attempt-3')!;
    await seedRubricAssessment(db, {
      paperId: factId(paper.id),
      attemptId: factId(correctedAttempt.id),
      questionId: 'q2',
      requestId: 'man114-rubric-3',
      rubric: '说明算理',
      verdict: 'correct',
      feedback: '完整',
      evidence: ['完整说明算理'],
    });

    const reviewAfter = await workbook.review();
    const todayAfter = await organizer.today(params);
    const direct = await studioHost(db).snapshot(async tx => {
      const read = studioHost(db).read(tx, 'storage');
      const facts = [];
      for await (const fact of readFactCollection(tx, read, [workbookPaperType, workbookAttemptType, workbookRubricAssessmentType, workbookCorrectionType])) facts.push(fact);
      const sources = await collectPendingCorrectionSources(facts, await allAssessments(tx), read);
      return { sources, candidates: projectPendingCorrectionCandidates(sources) };
    });
    expect(reviewAfter).toEqual([]);
    expect(direct.candidates).toEqual([]);
    expect(todayAfter.items.some(item => item.candidate.id === correctionId)).toBe(false);
  }, { postgres: false });
}, 25_000);
