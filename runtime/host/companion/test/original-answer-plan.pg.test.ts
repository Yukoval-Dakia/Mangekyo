import { expect } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { completeVisionExtraction, completeVisionIntakeCommand } from '@mangekyo/module-capture/views/intake-document';
import { tomorrowWarmupDay } from '@mangekyo/module-plan/views/today-extras';
import { createPropagationHooks } from '../../../../kernel/src/derivations/propagation.ts';
import { createPythonDeriverHost } from '../../../../executors/python-deriver/host.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { studioLearner } from '../../core/identity.ts';
import { intakeWriteTargets, openIntake, type IntakeMetadata } from '../../core/intake.ts';
import { intakeIdFor } from '../../core/intake-lifecycle.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openStudio } from '../sessions.ts';
import { intakePng, startStudioHttp, studioJsonApi, uploadForm } from './fixtures/studio-http.ts';
import { studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

const options = ['A', 'B', 'C', 'D'].map((label, index) => ({ label, text: String(index + 1) }));
const extraction = completeVisionExtraction({
  version: 'vision-paper-ocr-v1', paperTitle: '加法卷', subject: '数学', pageNote: null, freeformText: null, warnings: [],
  questions: [{
    index: 3, number: '3', questionType: 'single_choice', stem: '计算 1+1', options,
    studentAnswer: { status: 'present', text: 'D' }, unclearSegments: [],
    redInk: { verdict: 'wrong', marks: [], correction: 'B', score: '0' },
  }],
});

for (const entry of ['题卡', '同伴']) {
  studioPgTest(`MAN-214 ${entry}更正第 3 题后次日已排回练退场，保留锁定的热身，独立作答仍缺证`, async db => {
    const [activity, plan, capture, content] = await loadStudioTestModules('activity', 'plan', 'capture', 'content');
    const hooks = createPropagationHooks([]);
    const intake = openIntake(db, capture, content, hooks);
    const workbook = openWorkbook(db, activity, { capture });
    const now = new Date();
    const timeZone = now.getUTCHours() >= 12 ? 'America/Los_Angeles' : 'Asia/Tokyo';
    const target = tomorrowWarmupDay(now.toISOString(), timeZone);
    const organizer = openOrganizer(db, activity, plan, hooks, undefined, undefined, () => now.toISOString());
    // 明早热身是今天的预览。次日完整排程用同一学习者、同一时区在次日零点的真实「今天」复验。
    const nextDay = openOrganizer(db, activity, plan, hooks, undefined, undefined, () => target.startsAt);
    const app = await startStudioHttp(db, { intake, workbook, organizer }, { sessions: await openStudio(db, activity) });
    const api = studioJsonApi<Record<string, any>>(app.origin, { strict: true });
    const python = createPythonDeriverHost();
    const graph = openTransparency(db, { python, backtrace: () => async () => null });
    try {
      const body = uploadForm({
        requestId: 'original-intake', deletionWatermark: (await intake.lifecycle.state()).watermark, purposePreset: 'learning',
      }, [{ filename: '加法卷.png', content: intakePng, mediaType: 'image/png' }]);
      const receipt = await (await fetch(app.origin + '/api/intake', { method: 'POST', body })).json() as IntakeMetadata;
      const materialId = factId(receipt.id);
      const intakeId = intakeIdFor(materialId);
      const { send } = studioTestCommands(db, [capture, content], 'original-plan', 'storage', { crossModuleWrites: intakeWriteTargets });
      await send(completeVisionIntakeCommand, 'complete', { intakeId, expectedRev: receipt.revision, expectedMaterialRev: 1, extraction });
      const card = async () => (await intake.questionCards(materialId)).questionCards[0]!;
      const { draftId } = await card();
      const path = '/api/materials/' + materialId;
      expect((await api('POST', path + '/confirm-drafts', {
        requestId: 'original-bank', mode: 'bank', confirmedByLearner: true, expectedMaterialRev: 2, purpose: 'teaching',
        linkConcepts: true, items: [{ draftId, title: '第 3 题', stem: '计算 1+1', options, confirmedAnswer: 'B', conceptTags: ['加法'] }],
      })).status).toBe(201);

      // 对照卷独立于本次交入。只锁住真实建议的开场，不把它当作第 3 题的替代项。
      const control = await workbook.save({
        requestId: 'warmup-control', title: '单词卷', questions: [{ id: 'q1', kind: 'exact', prompt: '苹果', answers: ['apple'] }],
      });
      const preview = async () => (await api('GET', '/api/today?timeZone=' + encodeURIComponent(timeZone))).body.tomorrowWarmup;
      const warmup = await preview();
      expect(warmup).toMatchObject({
        state: 'suggested', day: target.day, activityId: control.id + '@1', open: { kind: 'activity', id: control.id, rev: 1 },
      });
      expect((await api('POST', '/api/today/rules', {
        requestId: 'original-warmup-lock', expectedRev: null,
        data: { kind: 'lock', date: target.day, activityId: warmup.activityId, warmup: { timeZone, open: warmup.open } },
      })).status).toBe(200);
      const observe = async (rev: number, correct: number) => {
        expect(await preview()).toEqual({ ...warmup, state: 'locked' });
        const node = (await graph.knowledgeGraph()).nodes.find(n => n.title === '加法');
        expect(node?.mastery).toMatchObject({
          status: 'unknown', independentCount: 0, retrievability: null, basisRefs: [],
          recentPaperReview: { correct, incorrect: 1 - correct, independence: 'unknown', basisRefs: [{ id: intakeId, rev }] },
        });
        const view = await nextDay.today(new URLSearchParams({ timeZone }));
        expect(view.day).toBe(target.day);
        expect(view.protectedItems[0]).toMatchObject({ id: warmup.activityId, open: warmup.open });
        const selected = view.items.find(entry => entry.candidate.open?.id === materialId);
        const item = selected?.candidate;
        expect(item?.open).toEqual({ kind: 'material', id: materialId, rev });
        const opened = await api('GET', `/api/today/open?kind=material&id=${materialId}&rev=${rev}`);
        expect(opened.body.href).toBe('/materials/saved/' + materialId);
        return { item, why: selected?.why[0], ids: view.items.map(entry => entry.candidate.id), protectedItems: view.protectedItems };
      };

      const before = await observe(2, 0);
      expect(before.item).toMatchObject({
        id: 'captured-review:' + materialId + '@2', reason: '第 3 题核验判错。', evidence: expect.arrayContaining([intakeId + '@2']),
      });
      let edit = { requestId: 'original-card-edit', draftId, expectedRev: 2, text: 'B' };
      if (entry === '同伴') {
        const response = await api('POST', '/api/sessions', {
          caseId: 'companion', requestId: 'original-chat-edit', question: '第 3 题我选的是 B，不是 D',
        });
        expect(response.body).toMatchObject({ kind: 'intake-correction', proposal: {
          materialId, original: 'D', number: '3', edit: { draftId, text: 'B', expectedRev: 2 },
        } });
        edit = response.body.proposal.edit;
      }
      expect(await card()).toMatchObject({ studentAnswer: { text: 'D' }, historicalGrade: { verdict: 'incorrect' } });
      expect((await api('POST', path + '/correction', edit)).status).toBe(200);
      expect(await card()).toMatchObject({ studentAnswer: { text: 'B', learnerCorrected: true }, historicalGrade: { verdict: 'correct' } });
      const after = await observe(3, 1);
      expect(after.item).toMatchObject({ id: 'material:' + materialId + '@3', freshMaterial: { redPenErrorCount: 0 } });
      expect(after.protectedItems).toEqual(before.protectedItems);
      expect(before.why).not.toContain('因为你更正');
      expect(after.why).toContain('因为你更正了第 3 题');
      expect(after.item?.evidence).toContain(intakeId + '@3');
      expect(after.why).not.toContain('掌握');
      expect(before.ids.filter(id => !after.ids.includes(id))).toEqual([before.item!.id]);
      expect(after.ids.filter(id => !before.ids.includes(id))).toEqual([after.item!.id]);
      const late = await send(completeVisionIntakeCommand, 'late-complete', {
        intakeId, expectedRev: receipt.revision, expectedMaterialRev: 1, extraction,
      });
      expect(late.wrote).toEqual([]);
      const history = await db.query(
        `SELECT rev, author, sticky, data #>> '{extraction,drafts,questions,0,studentAnswer,text}' AS answer
         FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev>=2 ORDER BY rev`, [studioLearner, intakeId],
      );
      expect(history.rows).toEqual([
        { rev: 2, author: 'learner', sticky: true, answer: 'D' },
        { rev: 3, author: 'learner', sticky: true, answer: 'B' },
      ]);
    } finally {
      await python.close();
      await app.close();
    }
  });
}
