import { expect, it } from 'vitest';
import { factId, relayPending } from '@mangekyo/kernel/host-api';
import { workbookAssessmentPurpose, workbookDraft, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { readMisconceptions } from '../../knowledge/misconceptions.ts';
import { readCompanionInventory } from '../../knowledge/companion-inventory.ts';
import { openWorkbookAssessment, prepareWorkbookRelease, workbookTextEvaluator } from '../workbook-assessment.ts';
import { openWorkbook } from '../workbook.ts';

it('正式评阅按题序执行，未授权、未交和超预算题不发送', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const paperId = factId(stableId('formal-evaluation'));
    const ref = { id: paperId, rev: 1 };
    const ids = ['q1', 'q2', 'q3', 'q4', 'q5'];
    const draft = workbookDraft({
      title: '按题授权',
      questions: ids.map(id => ({ id, kind: 'rubric', prompt: id, rubric: '检查结果。' })),
    });
    const assessmentRelease = prepareWorkbookRelease({
      items: ids.map((itemId, index) => ({
        itemId, promptRef: ref, slots: [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
        criteria: [{
          criterionId: 'result', inputs: [{ slotId: 'answer', path: '' }], evaluator: workbookTextEvaluator, maximum: 1,
          missingEvidence: 'insufficient-evidence', parameters: { routeId: itemId },
          source: { kind: 'product-rubric', ref, path: `/questions/${index}/rubric` },
        }],
      })),
    }, paperId, draft);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, paperId, workbookPaperType, { ...draft, assessmentRelease, savedAt: new Date().toISOString() },
        ['storage', workbookAssessmentPurpose])));
    const events: string[] = [];
    const assessment = openWorkbookAssessment(db, {
      async resolveAssessmentRoute(id) {
        events.push(`route:${id}`);
        return {
          id,
          async reserve(_tx, charge) {
            events.push(`reserve:${id}:${charge.maxOutputTokens}`);
            return id !== 'q3';
          },
          async score({ answer }, dispatch) {
            return dispatch(async () => {
              events.push(`score:${id}:${answer}`);
              return { state: 'scored', reportedModel: 'fixture', feedback: '通过', quote: answer, earned: 1 };
            });
          },
        };
      },
    });
    const workbook = openWorkbook(db, await studioModule('activity'), { assessment });
    await workbook.submit(paperId, {
      requestId: 'formal-evaluation-attempt', answers: { q1: '甲', q2: '乙', q3: '丙', q5: '戊' },
      assessmentConsent: ['q1', 'q3', 'q5'],
    });
    await relayPending(db, ref => assessment.execute(ref));
    expect(events).toEqual([
      'route:q1', 'reserve:q1:4096', 'score:q1:甲', 'route:q3', 'reserve:q3:4096', 'route:q5', 'reserve:q5:4096', 'score:q5:戊',
    ]);
    const result = (await workbook.get(paperId)).attempts[0]?.formalAssessment;
    expect(result).toMatchObject({
      result: { outcomes: [
        { itemId: 'q1', state: 'scored', earned: 1 },
        { itemId: 'q2', state: 'blocked', reason: '本次提交缺少外发评阅授权。' },
        { itemId: 'q3', state: 'blocked', reason: '自动评估额度不足。' },
        { itemId: 'q4', state: 'unsubmitted', reason: '未交此作答位。' },
        { itemId: 'q5', state: 'scored', earned: 1 },
      ] },
    });
  }, { postgres: false });
}, 25_000);

it('MAN-273 正式评估按各项原文定位，修补回执与重读使用同一份分项依据', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const paperId = factId(stableId('formal-step-checks'));
    const ref = { id: paperId, rev: 1 };
    const draft = workbookDraft({
      title: '电磁感应', questions: [{ id: 'q1', kind: 'rubric', prompt: '推导感应电流', rubric: '总分 9 分' }],
    });
    const assessmentRelease = prepareWorkbookRelease({
      items: [{
        itemId: 'q1', promptRef: ref, slots: [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
        criteria: [{
          criterionId: 'result', inputs: [{ slotId: 'answer', path: '' }], evaluator: workbookTextEvaluator, maximum: 9,
          missingEvidence: 'insufficient-evidence', parameters: { routeId: 'physics' },
          source: { kind: 'product-rubric', ref, path: '/questions/0/rubric' },
        }],
      }],
    }, paperId, draft);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, paperId, workbookPaperType, { ...draft, assessmentRelease, savedAt: new Date().toISOString() },
        ['storage', workbookAssessmentPurpose])));
    const assessment = openWorkbookAssessment(db, {
      async resolveAssessmentRoute(id) {
        return {
          id, async reserve() { return true; },
          async score(_, dispatch) {
            return dispatch(async () => ({
              state: 'scored', reportedModel: 'fixture', feedback: '请检查列式', quote: 'E=BLv', earned: 6,
              checks: [
                { criterion: '电动势', status: 'met', evidence: 'E=BLv' },
                { criterion: '电流', status: 'unmet', evidence: 'I=ER' },
                { criterion: '能量', status: 'met', evidence: 'W=Q' },
              ],
            }));
          },
        };
      },
    });
    const workbook = openWorkbook(db, await studioModule('activity'), { assessment });
    const answers = { q1: 'E=BLv\nI=ER\nW=Q' };
    await workbook.submit(paperId, { requestId: 'step-attempt', answers, assessmentConsent: ['q1'] });
    await relayPending(db, ref => assessment.execute(ref));
    const attempt = (await workbook.get(paperId)).attempts[0]!;
    expect(attempt.stepVerdicts?.q1).toMatchObject([
      { status: 'valid' }, { stepIndex: 1, status: 'first_divergence', tentative: false }, { status: 'valid' },
    ]);
    const repair = { itemId: 'q1', attemptRev: attempt.rev, requestId: 'step-repair', revisedStepText: 'I=E/R' };
    await expect(workbook.repairStep(paperId, attempt.id, { ...repair, repairedStepIndex: 2 }, '0')).rejects.toThrow();
    const receipt = await workbook.repairStep(paperId, attempt.id, { ...repair, repairedStepIndex: 1 }, '0');
    expect(receipt).toMatchObject({ evidenceTrack: 'assisted_weak', independentStrongEvidence: false });
    expect(receipt.stepVerdicts[1]).toMatchObject({ stepIndex: 1, stepText: 'I=E/R' });
    const restored = (await workbook.get(paperId)).attempts[0]!;
    expect(restored.stepVerdicts?.q1).toEqual(receipt.stepVerdicts);
    expect(restored.answers).toEqual(answers);
  }, { postgres: false });
}, 25_000);

it('MAN-319 正式批改排队中切换同伴读取授权仍可完成批改，未授权正式错题计入提示份数', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const paperId = factId(stableId('formal-teaching-toggle'));
    const conceptId = factId(stableId('formal-teaching-concept'));
    const ref = { id: paperId, rev: 1 };
    const draft = workbookDraft({
      title: '正式批改测验', materialId: null,
      questions: [{
        id: 'q1', kind: 'rubric', prompt: '写出表达式', rubric: '列式准确', explanation: null, conceptIds: [conceptId],
      }],
    });
    const assessmentRelease = prepareWorkbookRelease({
      items: [{
        itemId: 'q1', promptRef: ref,
        slots: [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
        criteria: [{
          criterionId: 'c1', inputs: [{ slotId: 'answer', path: '' }], evaluator: workbookTextEvaluator, maximum: 10,
          missingEvidence: 'insufficient-evidence', parameters: { routeId: 'physics' },
          source: { kind: 'product-rubric', ref, path: '/questions/0/rubric' },
        }],
      }],
    }, paperId, draft);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, paperId, workbookPaperType, { ...draft, assessmentRelease, savedAt: new Date().toISOString() },
        ['storage', workbookAssessmentPurpose])));
    let scoreCalls = 0;
    const assessment = openWorkbookAssessment(db, {
      async resolveAssessmentRoute(id) {
        return {
          id, async reserve() { return true; },
          async score(_, dispatch) {
            scoreCalls += 1;
            return dispatch(async () => ({
              state: 'scored', reportedModel: 'fixture', feedback: '公式有误', quote: 'I=ER', earned: 4,
            }));
          },
        };
      },
    });
    const workbook = openWorkbook(db, await studioModule('activity'), { assessment });
    const first = (await workbook.submit(paperId, {
      requestId: 'man319-formal-1', paperRev: 1, answers: { q1: 'I=ER' }, assessmentConsent: ['q1'],
    })).attempts[0]!;
    const second = (await workbook.submit(paperId, {
      requestId: 'man319-formal-2', paperRev: 1, answers: { q1: 'I=ER' }, assessmentConsent: ['q1'],
    })).attempts.find(row => row.id !== first.id)!;
    // 正式批改尚在排队时为首份作答切换读取授权，首份及同卷其余未完成作答都应按新代次继续完成。
    const granted = await workbook.setTeaching(paperId, first.id, { paperRev: 1, attemptRev: 1, enabled: true });
    expect(granted.attempts.find(row => row.id === first.id)).toMatchObject({ teaching: true, rev: 2 });
    await relayPending(db, work => assessment.execute(work));
    const afterGrant = (await workbook.get(paperId)).attempts;
    expect(afterGrant.find(row => row.id === first.id)?.formalAssessment).toMatchObject({ state: 'complete' });
    expect(afterGrant.find(row => row.id === second.id)?.formalAssessment).toMatchObject({ state: 'complete' });
    expect(scoreCalls).toBe(2);
    const causes = () => studioHost(db).snapshot(tx => readMisconceptions(tx, () => true, [conceptId]));
    expect((await causes()).items.map(m => m.value)).toMatchObject([{
      conceptId, status: 'active', evidenceRefs: [expect.objectContaining({ id: first.id, kind: 'formal' })],
    }]);
    const inv = () => studioHost(db).snapshot(tx => readCompanionInventory(tx, () => true, Date.now(), () => {}));
    // 第二份未授权且正式批改确认为错题，应计入未授权提示份数。
    expect((await inv()).notice?.unauthorizedAttemptCount).toBe(1);
    // 撤回首份同伴读取授权后，两份已确认的正式错题均应计入未授权份数且不重跑批改。
    await workbook.setTeaching(paperId, first.id, { paperRev: 2, attemptRev: 2, enabled: false });
    await relayPending(db, work => assessment.execute(work));
    expect(scoreCalls).toBe(2);
    expect((await inv()).notice?.unauthorizedAttemptCount).toBe(2);
    expect((await causes()).items).toEqual([]);
  }, { postgres: false });
}, 25_000);
