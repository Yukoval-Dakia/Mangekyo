import { aroundAll, describe, expect, it } from 'vitest';
import { createPropagationHooks } from '../../../../kernel/src/derivations/propagation.ts';
import { factId, type Revision, type Tick } from '../../../../kernel/src/declarations/ids.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { completeVisionExtraction, completeVisionIntakeCommand, failedVisionExtraction, materialType, type IntakeExtraction } from '@mangekyo/module-capture/views/intake-document';
import type { StructuredPaperOcr } from '@mangekyo/module-capture/views/vision-paper-ocr';
import { intakeQuestionId } from '@mangekyo/module-content/views/intake-question-bank';
import { verificationSteps } from '@mangekyo/module-content/views/question-effects';
import { evaluateQuestionVerification, questionVerificationMethodVersion } from '@mangekyo/module-content/views/question-state';
import { localVerificationExecution, numericQuestion } from '../../../../modules/content/samples/fixtures/question.ts';
import { intakeWriteTargets, openIntake, type IntakeMetadata } from '../../core/intake.ts';
import { intakeIdFor } from '../../core/intake-lifecycle.ts';
import { openStudio } from '../sessions.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { closeServer, intakePng, listenLoopback, studioJsonApi, startStudioHttp, testIntakeServer, uploadForm } from './fixtures/studio-http.ts';
import { mutateFactAccess } from './fixtures/studio-pg.ts';
import { seedVerification } from './fixtures/question-verification.ts';

const ocr = (wrong: boolean): StructuredPaperOcr => ({
  version: 'vision-paper-ocr-v1', paperTitle: '视觉试卷', subject: '数学', pageNote: null, freeformText: null, warnings: [],
  questions: [{ index: 1, number: '1', questionType: 'calculation', stem: '计算 1+1', options: [], studentAnswer: { status: 'present', text: '3' },
    redInk: { verdict: wrong ? 'wrong' : 'correct', marks: [], correction: wrong ? '2' : null, score: wrong ? '0' : '1' }, unclearSegments: [] }],
});

describe.skipIf(!testDatabaseUrl)('intake question cards in PostgreSQL', () => {
  let origin = '', intake: ReturnType<typeof openIntake>, workbook: ReturnType<typeof openWorkbook>, organizer: ReturnType<typeof openOrganizer>;
  let db: Parameters<typeof openIntake>[0], send: ReturnType<typeof studioTestCommands>['send'], api: ReturnType<typeof studioJsonApi<Record<string, any>>>;
  aroundAll(run => withLearnerDatabase(studioLearner, async database => {
    db = database;
    const [activity, plan, capture, content] = await loadStudioTestModules('activity', 'plan', 'capture', 'content');
    const hooks = createPropagationHooks([]);
    workbook = openWorkbook(db, activity, { capture });
    intake = openIntake(db, capture, content, hooks);
    organizer = openOrganizer(db, activity, plan, hooks);
    send = studioTestCommands(db, [capture, content], 'cards-cmd', 'storage', { crossModuleWrites: intakeWriteTargets }).send;
    const server = testIntakeServer(() => intake, workbook);
    origin = `http://127.0.0.1:${await listenLoopback(server)}`;
    api = studioJsonApi<Record<string, any>>(origin, { strict: true });
    try { await run(); } finally { await closeServer(server); }
  }));

  async function finish(key: string, extraction: IntakeExtraction) {
    const form = uploadForm({ requestId: 'request-' + key, deletionWatermark: (await intake.lifecycle.state()).watermark, purposePreset: 'learning' },
      [{ filename: key + '.png', content: intakePng, mediaType: 'image/png' }]);
    const receipt = await (await fetch(origin + '/api/intake', { method: 'POST', body: form })).json() as IntakeMetadata;
    const material = factId(receipt.id);
    await send(completeVisionIntakeCommand, 'complete-' + key, { intakeId: intakeIdFor(material), expectedRev: receipt.revision, expectedMaterialRev: 1, extraction });
    return { receipt: await intake.metadata(material), id: receipt.id };
  }
  const post = (id: string, body: unknown, path = 'confirm-drafts') => api('POST', `/api/materials/${id}/${path}`, body);
  const todayCandidates = async () => {
    const timeZone = new Date().getUTCHours() === 23 ? 'Asia/Tokyo' : 'UTC';
    const today = await organizer.today(new URLSearchParams({ timeZone }));
    return [...today.protectedItems, ...today.alternatives, ...today.items.map(item => item.candidate)];
  };

  it('retries failed vision, rejects stale or manual states, and exposes exact card revisions', async () => {
    const failed = await finish('failed', failedVisionExtraction('failed'));
    expect((await post(failed.id, { requestId: 'retry-failed-0001', expectedRev: failed.receipt.revision, expectedMaterialRev: failed.receipt.revision }, 'retry-vision')).status).toBe(202);
    expect((await post(failed.id, { requestId: 'retry-stale-0001', expectedRev: failed.receipt.revision }, 'retry-vision')).status).toBe(409);
    const corrected = await finish('manual', completeVisionExtraction(ocr(false)));
    await intake.correct({ materialId: corrected.id, expectedRev: corrected.receipt.revision, text: '人工更正', requestId: 'manual-0001' });
    expect((await post(corrected.id, { requestId: 'retry-manual', expectedRev: corrected.receipt.revision + 1 }, 'retry-vision')).status).toBe(409);
  });

  it('confirms workbooks and bank questions with consent, idempotence and a complete erasure closure', async () => {
    const material = await finish('cards', completeVisionExtraction(ocr(true)));
    const bundle = (await api('GET', `/api/materials/${material.id}/question-cards`)).body as { materialId: string; materialRev: number; intakeRev: number; title: string; questionCards: { draftId: string }[] };
    expect(bundle).toMatchObject({ materialId: material.id, materialRev: 2, intakeRev: 2, title: 'cards' });
    const draftId = bundle.questionCards[0]!.draftId;
    const item = { draftId, title: '第 1 题', stem: '计算 1+1', options: [{ label: 'A', text: '1' }] };
    expect((await post(material.id, { requestId: 'bank-no-0001', mode: 'bank', expectedMaterialRev: bundle.materialRev, items: [item] })).status).toBe(400);
    const saved = await post(material.id, { requestId: 'bank-1-00000001', mode: 'bank', confirmedByLearner: true, expectedMaterialRev: bundle.materialRev, purpose: 'storage', items: [item] });
    expect(saved.status).toBe(201);
    expect((await post(material.id, { requestId: 'bank-2-00000001', mode: 'bank', confirmedByLearner: true, expectedMaterialRev: bundle.materialRev, purpose: 'storage', items: [item] })).body).toMatchObject({ savedCount: 0, skippedCount: 1 });
    const receipt = saved.body as { questionIds: string[]; conceptIds?: string[] };
    const paper = await post(material.id, { requestId: 'workbook-00001', mode: 'workbook', items: [draftId] });
    expect(paper.status).toBe(201);
    expect(await workbook.get(String(paper.body.paperId))).toMatchObject({ id: paper.body.paperId, title: 'cards（错题复盘）' });
    expect((await post(material.id, { requestId: 'bank-erase-source', expectedRev: material.receipt.revision, confirmation: 'permanently-delete-original' }, 'erasure')).status).toBe(200);
    const erasedIds = [material.id, ...receipt.questionIds, ...(receipt.conceptIds ?? [])];
    expect((await db.query('SELECT id FROM facts WHERE learner_id=$1 AND id=ANY($2::text[])', [studioLearner, erasedIds])).rows).toEqual([]);
    expect((await db.query('SELECT fact_id FROM fact_revs WHERE learner_id=$1 AND fact_id=ANY($2::text[])', [studioLearner, erasedIds])).rows).toEqual([]);
    expect((await db.query("SELECT id FROM commands WHERE learner_id=$1 AND input #>> '{input,materialId}'=$2", [studioLearner, material.id])).rows).toEqual([]);
  });

  it('updates Today after correcting an answer and saving a practice paper', async () => {
    const material = await finish('fresh', completeVisionExtraction(ocr(true)));
    expect((await todayCandidates()).find(item => item.open?.id === material.id)).toMatchObject({ title: '复盘刚拍《fresh》里的 1 道错题', open: { rev: 2 }, freshMaterial: { questionCount: 1, redPenErrorCount: 1 } });
    const draftId = material.receipt.questionCards![0]!.draftId;
    expect((await post(material.id, { requestId: 'fresh-fix-answer', draftId, expectedRev: 2, text: '2' }, 'correction')).status).toBe(200);
    const after = (await todayCandidates()).find(item => item.open?.id === material.id);
    expect(after).toMatchObject({ open: { rev: 3 }, freshMaterial: { redPenErrorCount: 1 } });
    expect(after?.reason).not.toContain('因为你更正');
    const [activity, plan] = await loadStudioTestModules('activity', 'plan');
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    const nextDay = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => tomorrow);
    const scheduled = (await nextDay.today(new URLSearchParams({ timeZone: 'UTC' }))).items
      .find(entry => entry.candidate.open?.id === material.id);
    expect(scheduled?.candidate.freshMaterial).toMatchObject({ redPenErrorCount: 1 });
    expect(scheduled?.why[0]).not.toContain('因为你更正');
    const paperId = String((await post(material.id, { requestId: 'fresh-checked-paper', mode: 'workbook', expectedIntakeRev: 3, items: [{ draftId, confirmedAnswer: 2 }] })).body.paperId);
    const paper = await workbook.get(paperId);
    expect(paper).toMatchObject({ id: paperId });
    expect((await workbook.submit(paperId, { requestId: 'fresh-practice-attempt', paperRev: paper.revision, deletionWatermark: (await intake.lifecycle.state()).watermark, answers: { [paper.questions[0]!.id]: '2' } })).attempts[0]?.feedback[0]?.result).toBe('correct');
  });

  it('MAN-214 同伴核对原卷题号、原值和新值，确认沿用本人题卡更正，重放及过期编辑不能覆盖更新', async () => {
    const paper = ocr(true);
    const extraction = completeVisionExtraction({ ...paper, questions: [{
      ...paper.questions[0]!, number: '3', questionType: 'single_choice', studentAnswer: { status: 'present', text: 'D' },
      options: ['A', 'B', 'C', 'D'].map((label, index) => ({ label, text: String(index + 1) })),
    }] });
    const material = await finish('companion-edit', extraction);
    const draftId = material.receipt.questionCards![0]!.draftId;
    const item = { draftId, title: '加法', stem: '计算 1+1', options: extraction.drafts!.questions[0]!.options, confirmedAnswer: 'B' };
    expect((await post(material.id, { requestId: 'original-reference', mode: 'bank', expectedMaterialRev: 2,
      confirmedByLearner: true, purpose: 'teaching', items: [item] })).status).toBe(201);
    const cards = async () => (await intake.questionCards(material.id)).questionCards[0];
    const [activity] = await loadStudioTestModules('activity');
    const app = await startStudioHttp(db, { intake, workbook }, { sessions: await openStudio(db, activity) });
    try {
      const session = studioJsonApi<Record<string, any>>(app.origin);
      const ask = (question: string, key: string, extra = {}) => session('POST', '/api/sessions', {
        caseId: 'companion', requestId: 'companion-edit-' + key, question, ...extra,
      });
      expect((await ask('第 3 题原答应是 B', 'scratch', { scratchDraft: {} })).status).toBe(409);
      const preview = await ask('第 3 题原答应是 B', 'first');
      expect(preview.body).toMatchObject({ kind: 'intake-correction', proposal: {
        materialId: material.id, number: '3', original: 'D', edit: { draftId, expectedRev: 2, text: 'B' },
      } });
      const { edit } = preview.body.proposal;
      const stale = await ask('第 3 题我当时选的是 C，不是 D，帮我改过来。', 'second');
      expect(stale.body.proposal.edit.text).toBe('C');
      expect(await cards()).toMatchObject({ studentAnswer: { text: 'D' }, historicalGrade: { verdict: 'incorrect' } });
      expect((await ask('第3题我当时选的是 B，不是 A，帮我改过来。', 'mismatch')).body.proposal).toBeUndefined();
      const save = (data: unknown) => session('POST', `/api/materials/${material.id}/correction`, data);
      expect((await Promise.all([save(edit), save(edit)])).map(x => x.status)).toEqual([200, 200]);
      expect((await save(stale.body.proposal.edit)).status).toBe(409);
      expect(await cards()).toMatchObject({ studentAnswer: { text: 'B', learnerCorrected: true }, historicalGrade: { verdict: 'correct' } });
      const history = await db.query<{ rev: number; author: string }>(
        'SELECT rev,author FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 ORDER BY rev', [studioLearner, intakeIdFor(factId(material.id))],
      );
      expect(history.rows.map(r => r.rev)).toEqual([1, 2, 3]);
      expect(history.rows[2]?.author).toBe('learner');
      await finish('ambiguous-edit', extraction);
      const ambiguous = await ask('第 3 题原答应是 B', 'ambiguous');
      expect(ambiguous.body).toMatchObject({ kind: 'intake-correction', message: expect.stringContaining('多') });
      expect(ambiguous.body).not.toHaveProperty('proposal');
      const attachment = { id: material.id, mode: 'ask' };
      const scoped = await ask('第 3 题原答应是 C', 'scoped', { attachment });
      expect(scoped.body.proposal.original).toBe('B');
      await mutateFactAccess(db, material.id, { purpose: ['storage'], bumpEpoch: true });
      expect((await save(scoped.body.proposal.edit)).status).not.toBe(200);
      expect((await ask('第 3 题原答应是 C', 'revoked', { attachment })).body).not.toHaveProperty('proposal');
      await mutateFactAccess(db, material.id, { purpose: ['storage', 'teaching'], bumpEpoch: true });
      expect((await save(scoped.body.proposal.edit)).status).toBe(409);
      expect((await cards())?.studentAnswer.text).toBe('B');
    } finally { await app.close(); }
  });

  it('regrades historical answers and retires the review without claiming independence', async () => {
    const material = await finish('regrade', completeVisionExtraction(ocr(true)));
    const draftId = material.receipt.questionCards![0]!.draftId;
    const cards = () => intake.questionCards(material.id);
    const waiting = async () => (await todayCandidates()).find(candidate => candidate.id.startsWith('captured-review:' + material.id));
    const item = { draftId, title: '加法', stem: '计算 1+1', conceptTags: ['加法重判验收'], confirmedAnswer: '2' };
    expect((await post(material.id, { requestId: 'paper-reference', mode: 'bank', expectedMaterialRev: 2, confirmedByLearner: true, purpose: 'teaching', linkConcepts: true, items: [item] })).status).toBe(201);
    expect((await cards()).questionCards[0]).toMatchObject({ historicalGrade: { verdict: 'incorrect', basis: 'confirmed-reference' } });
    expect(await waiting()).toMatchObject({ open: { id: material.id, rev: 2 } });
    expect((await post(material.id, { requestId: 'paper-regrade', draftId, expectedRev: 2, text: '2' }, 'correction')).status).toBe(200);
    expect((await cards()).questionCards[0]).toMatchObject({ studentAnswer: { text: '2', learnerCorrected: true }, historicalGrade: { verdict: 'correct' } });
    expect(await waiting()).toBeUndefined();
    expect((await post(material.id, { requestId: 'paper-ref-change', mode: 'bank', expectedMaterialRev: 3, confirmedByLearner: true, purpose: 'teaching', items: [{ ...item, confirmedAnswer: '3', expectedReferenceRev: 1 }] })).status).toBe(201);
    expect((await cards()).questionCards[0]).toMatchObject({ historicalGrade: { verdict: 'incorrect' }, referenceRev: 2 });
    expect((await post(material.id, { requestId: 'paper-regrade-erase', expectedRev: 3, confirmation: 'permanently-delete-original' }, 'erasure')).status).toBe(200);
    expect(await waiting()).toBeUndefined();
    expect((await db.query("SELECT value FROM derivations WHERE slot_key=$1 AND slot_type='activity.capturedPaperGrade' AND value IS NOT NULL", [intakeIdFor(factId(material.id))])).rows).toEqual([]);
  });

  it('waits for a current verification slot and keeps unverified red marks in Today', async () => {
    const single = ocr(true), first = single.questions[0]!;
    const material = await finish('verified-paper', completeVisionExtraction({ ...single, questions: [first, ...[2, 3].map(index => ({ ...first, index, number: String(index), stem: '计算 1+' + index }))] }));
    const draftId = material.receipt.questionCards![0]!.draftId;
    const questionId = await intakeQuestionId(factId(material.id), draftId);
    const ref = { id: questionId, rev: 1 as Revision, accessEpoch: '0' as Tick, recheck: 0 };
    await send('content.saveQuestion', 'save-q-' + questionId, { id: questionId, purpose: 'teaching',
      asset: { ...numericQuestion('加法', '计算 1+1', 'sum', 2, []), basis: [{ id: material.id, rev: 2, epoch: '0', type: materialType }] } });
    expect((await post(material.id, { requestId: 'paper-frozen-link', mode: 'bank', expectedMaterialRev: 2, confirmedByLearner: true, purpose: 'teaching', linkConcepts: true, items: [{ draftId, title: '加法', stem: first.stem, conceptTags: ['冻结标准回退验收'] }] })).status).toBe(201);
    const checks = verificationSteps.map(({ stepKey }, i) => ({ invocationId: stepKey, execution: localVerificationExecution(String(i + 1)), result: { answerKey: '2', conditionKey: 'single-sum', reasoning: '1+1=2', eligible: true } }));
    await db.tx({ learner: studioLearner }, async tx => {
      const { rows: [clock] } = await tx.query<{ tick: string }>('SELECT clock::text AS tick FROM learners WHERE id=$1', [studioLearner]);
      await seedVerification(tx, studioLearner, ref, clock!.tick, 'content/question-verification', evaluateQuestionVerification({ ...ref, methodVersion: questionVerificationMethodVersion }, checks));
    });
    expect((await intake.questionCards(material.id)).questionCards[0]).toMatchObject({ historicalGrade: { verdict: 'incorrect', basis: 'verified-question' } });
    const findCaptured = async (minutes: number, reason: string) =>
      expect((await todayCandidates()).find(c => c.id.startsWith('captured-review:' + material.id))).toMatchObject({ minutes, reason });
    await findCaptured(9, '第 1 题核验判错。第 2、3 题有原卷红笔标记，待核对。');
    expect((await post(material.id, { requestId: 'paper-frozen-rubric', draftId, expectedRev: 2, text: '2' }, 'correction')).status).toBe(200);
    expect((await intake.questionCards(material.id)).questionCards[0]).toMatchObject({ historicalGrade: { verdict: 'correct', basis: 'verified-question' } });
    await findCaptured(6, '第 2、3 题有原卷红笔标记，待核对。');
  });
});
