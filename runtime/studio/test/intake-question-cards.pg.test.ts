import { createServer } from 'node:http';
import { aroundAll, describe, expect, it } from 'vitest';
import { createPropagationHooks } from '../../../kernel/src/derivations/propagation.ts';
import { createCommandHandler } from '../../../kernel/src/commands/handle.ts';
import { commandId, factId, type Revision, type Tick } from '../../../kernel/src/declarations/ids.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { completeVisionExtraction, completeVisionIntakeCommand, failedVisionExtraction, materialType, type IntakeExtraction } from '../../../modules/capture/intake-values.ts';
import type { StructuredPaperOcr } from '../../../modules/capture/vision-paper-ocr.ts';
import { intakeQuestionId } from '../../../modules/content/intake-question-bank.ts';
import { verificationSteps } from '../../../modules/content/question-effects.ts';
import { evaluateQuestionVerification, questionVerificationKey, questionVerificationMethodVersion, questionVerificationType } from '../../../modules/content/question-state.ts';
import { localVerificationExecution, numericQuestion } from '../../../modules/content/samples/fixtures/question.ts';
import { handleIntakeRequest, intakeWriteTargets, openIntake, type IntakeMetadata } from '../intake.ts';
import { intakeIdFor } from '../intake-lifecycle.ts';
import { openOrganizer } from '../organizer.ts';
import { serve } from '../http.ts';
import { openTransparency } from '../transparency.ts';
import { openWorkbook } from '../workbook.ts';
import { stableId, studioLearner } from '../identity.ts';
import { loadStudioTestModule } from './modules.ts';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC', 'base64');
const ocr = (wrong: boolean): StructuredPaperOcr => ({
  version: 'vision-paper-ocr-v1', paperTitle: '视觉试卷', subject: '数学', pageNote: null,
  questions: [{ index: 1, number: '1', questionType: 'calculation', stem: '计算 1+1', options: [],
    studentAnswer: { status: 'present', text: '3' },
    redInk: { verdict: wrong ? 'wrong' : 'correct', marks: [], correction: wrong ? '2' : null, score: wrong ? '0' : '1' },
    unclearSegments: [] }],
  freeformText: null, warnings: [],
});

describe.skipIf(!testDatabaseUrl)('intake question cards in PostgreSQL', () => {
  let origin = '', intake: ReturnType<typeof openIntake>, workbook: ReturnType<typeof openWorkbook>, organizer: ReturnType<typeof openOrganizer>, db: Parameters<typeof openIntake>[0];
  aroundAll(run => withLearnerDatabase(studioLearner, async database => {
    db = database;
    const [activity, plan, capture, content] = await Promise.all([
      loadStudioTestModule('activity'), loadStudioTestModule('plan'), loadStudioTestModule('capture'), loadStudioTestModule('content'),
    ]);
    if (!activity || !plan || !capture || !content) throw new Error('missing test module');
    const hooks = createPropagationHooks([]);
    workbook = openWorkbook(db, activity, { capture });
    intake = openIntake(db, capture, content, hooks);
    organizer = openOrganizer(db, activity, plan, hooks);
    const server = createServer((request, response) => void handleIntakeRequest(
      intake, request, response, new URL(request.url!, 'http://127.0.0.1').pathname, request.method, undefined, workbook,
    ));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
    try { await run(); } finally { await new Promise(resolve => server.close(resolve)); }
  }));
  async function finish(key: string, extraction: IntakeExtraction) {
    const form = new FormData();
    form.set('requestId', 'request-' + key); form.set('deletionWatermark', (await intake.lifecycle.state()).watermark);
    form.set('file', new Blob([png], { type: 'image/png' }), key + '.png'); form.set('purposePreset', 'learning');
    const receipt = await (await fetch(origin + '/api/intake', { method: 'POST', body: form })).json() as IntakeMetadata;
    const material = factId(receipt.id);
    await createCommandHandler(db, {
      modules: await Promise.all([loadStudioTestModule('capture'), loadStudioTestModule('content')]),
      hooks: { onFactsChanged: async () => {} }, crossModuleWrites: intakeWriteTargets,
    })({ learner: studioLearner, actor: 'learner', purpose: 'storage', type: completeVisionIntakeCommand,
      id: commandId(stableId('test-complete', key)), input: { intakeId: intakeIdFor(material), expectedRev: receipt.revision, expectedMaterialRev: 1, extraction } });
    return { receipt: await intake.metadata(material), id: receipt.id };
  }
  async function post(id: string, body: unknown, path = 'confirm-drafts') {
    const response = await fetch(`${origin}/api/materials/${id}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { response, body: await response.json() as Record<string, unknown> };
  }
  const findToday = async (id: string) => {
    const today = await organizer.today(new URLSearchParams({ timeZone: 'Asia/Tokyo' }));
    return [...today.protectedItems, ...today.alternatives, ...today.items.map(item => item.candidate)].find(item => item.open?.id === id);
  };

  it('retries failed vision, rejects stale or manual states, and exposes exact card revisions', async () => {
    const failed = await finish('failed', failedVisionExtraction('failed'));
    expect((await post(failed.id, { requestId: 'retry-failed-0001', expectedRev: failed.receipt.revision, expectedMaterialRev: failed.receipt.revision }, 'retry-vision')).response.status).toBe(202);
    expect((await post(failed.id, { requestId: 'retry-stale-0001', expectedRev: failed.receipt.revision }, 'retry-vision')).response.status).toBe(409);
    const corrected = await finish('manual', completeVisionExtraction(ocr(false)));
    await intake.correct({ materialId: corrected.id, expectedRev: corrected.receipt.revision, text: '人工更正', requestId: 'manual-0001' });
    expect((await post(corrected.id, { requestId: 'retry-manual', expectedRev: corrected.receipt.revision + 1 }, 'retry-vision')).response.status).toBe(409);
  });

  it('confirms workbooks and bank questions with consent, idempotence and a complete erasure closure', async () => {
    const material = await finish('cards', completeVisionExtraction(ocr(true)));
    const bundle = await (await fetch(`${origin}/api/materials/${material.id}/question-cards`)).json() as {
      materialId: string; materialRev: number; intakeRev: number; title: string; questionCards: { draftId: string; isRedPenError: boolean }[];
    };
    expect(bundle).toMatchObject({ materialId: material.id, materialRev: 2, intakeRev: 2, title: 'cards' });
    const draftId = bundle.questionCards[0]!.draftId;
    const item = { draftId, title: '第 1 题', stem: '计算 1+1', options: [{ label: 'A', text: '1' }] };
    expect((await post(material.id, { requestId: 'bank-no-0001', mode: 'bank', expectedMaterialRev: bundle.materialRev, items: [item] })).response.status).toBe(400);
    const saved = await post(material.id, { requestId: 'bank-1-00000001', mode: 'bank', confirmedByLearner: true, expectedMaterialRev: bundle.materialRev, purpose: 'storage', items: [item] });
    expect(saved.response.status).toBe(201);
    expect((await post(material.id, { requestId: 'bank-2-00000001', mode: 'bank', confirmedByLearner: true, expectedMaterialRev: bundle.materialRev, purpose: 'storage', items: [item] })).body).toMatchObject({ savedCount: 0, skippedCount: 1 });
    const written = new Set([...saved.body.questionIds.map((id: string) => String(id)), ...saved.body.conceptIds.map((id: string) => String(id))]);
    const paper = await post(material.id, { requestId: 'workbook-00001', mode: 'workbook', items: [draftId] });
    expect(paper.response.status).toBe(201);
    expect(await workbook.get(String(paper.body.paperId))).toMatchObject({ id: paper.body.paperId, title: 'cards（错题复盘）' });
    // F2 继承 P1：确认入题库后永久删除，题干、概念、边、命令与参考答案零明文残留。
    expect((await post(material.id, { requestId: 'bank-erase-source', expectedRev: material.receipt.revision, confirmation: 'permanently-delete-original' }, 'erasure')).response.status).toBe(200);
    const erasedIds = [material.id, ...written];
    expect((await db.query("SELECT id FROM facts WHERE learner_id=$1 AND id=ANY($2::text[])", [studioLearner, erasedIds])).rows).toEqual([]);
    expect((await db.query("SELECT fact_id FROM fact_revs WHERE learner_id=$1 AND fact_id=ANY($2::text[])", [studioLearner, erasedIds])).rows).toEqual([]);
    expect((await db.query("SELECT id FROM commands WHERE learner_id=$1 AND input #>> '{input,materialId}'=$2", [studioLearner, material.id])).rows).toEqual([]);
  });

  it('updates Today after correcting an answer and saving a practice paper', async () => {
    const material = await finish('fresh', completeVisionExtraction(ocr(true)));
    expect(await findToday(material.id)).toMatchObject({ title: '复盘刚拍《fresh》里的 1 道错题', open: { rev: 2 }, freshMaterial: { questionCount: 1, redPenErrorCount: 1 } });
    const draftId = material.receipt.questionCards![0]!.draftId;
    expect((await post(material.id, { requestId: 'fresh-fix-answer', draftId, expectedRev: 2, text: '2' }, 'correction')).response.status).toBe(200);
    expect(await findToday(material.id)).toMatchObject({ open: { rev: 3 }, freshMaterial: { redPenErrorCount: 1 } });
    const fresh = await post(material.id, { requestId: 'fresh-checked-paper', mode: 'workbook', expectedIntakeRev: 3, items: [{ draftId, confirmedAnswer: 2 }] });
    const paperId = String(fresh.body.paperId);
    expect(await workbook.get(paperId)).toMatchObject({ id: paperId });
    const paper = await workbook.get(paperId);
    expect((await workbook.submit(paperId, { requestId: 'fresh-practice-attempt', paperRev: paper.revision, deletionWatermark: (await intake.lifecycle.state()).watermark, answers: { [paper.questions[0]!.id]: '2' } })).attempts[0]?.feedback[0]?.result).toBe('correct');
  });

  it('regrades historical answers and retires the review without claiming independence', async () => {
    const material = await finish('regrade', completeVisionExtraction(ocr(true)));
    const draftId = material.receipt.questionCards![0]!.draftId;
    const cards = () => intake.questionCards(material.id);
    const waiting = async () => [...(await organizer.today(new URLSearchParams({ timeZone: 'Asia/Tokyo' }))).alternatives,
      ...(await organizer.today(new URLSearchParams({ timeZone: 'Asia/Tokyo' }))).items.flatMap(item => [item.candidate])]
      .find(candidate => candidate.id.startsWith('captured-review:' + material.id));
    const item = { draftId, title: '加法', stem: '计算 1+1', conceptTags: ['加法重判验收'], confirmedAnswer: '2' };
    expect((await post(material.id, { requestId: 'paper-reference', mode: 'bank', expectedMaterialRev: 2, confirmedByLearner: true, purpose: 'teaching', linkConcepts: true, items: [item] })).response.status).toBe(201);
    expect((await cards()).questionCards[0]).toMatchObject({ historicalGrade: { verdict: 'incorrect', basis: 'confirmed-reference' } });
    expect(await waiting()).toMatchObject({ open: { id: material.id, rev: 2 } });
    expect((await post(material.id, { requestId: 'paper-regrade', draftId, expectedRev: 2, text: '2' }, 'correction')).response.status).toBe(200);
    expect((await cards()).questionCards[0]).toMatchObject({ studentAnswer: { text: '2', learnerCorrected: true }, historicalGrade: { verdict: 'correct' } });
    expect(await waiting()).toBeUndefined();
    const changeReference = { requestId: 'paper-ref-change', mode: 'bank', expectedMaterialRev: 3, confirmedByLearner: true, purpose: 'teaching', items: [{ ...item, confirmedAnswer: '3', expectedReferenceRev: 1 }] };
    expect((await post(material.id, changeReference)).response.status).toBe(201);
    expect((await cards()).questionCards[0]).toMatchObject({ historicalGrade: { verdict: 'incorrect' }, referenceRev: 2 });
    expect((await post(material.id, { requestId: 'paper-regrade-erase', expectedRev: 3, confirmation: 'permanently-delete-original' }, 'erasure')).response.status).toBe(200);
    expect(await waiting()).toBeUndefined();
    const remaining = await db.query("SELECT value FROM derivations WHERE slot_key=$1 AND slot_type='activity.capturedPaperGrade' AND value IS NOT NULL", [intakeIdFor(factId(material.id))]);
    expect(remaining.rows).toEqual([]);
  });

  it('waits for a current verification slot and keeps unverified red marks in Today', async () => {
    const single = ocr(true), first = single.questions[0]!;
    const material = await finish('verified-paper', completeVisionExtraction({ ...single, questions: [first, ...[2, 3].map(index => ({ ...first, index, number: String(index), stem: '计算 1+' + index }))] }));
    const draftId = material.receipt.questionCards![0]!.draftId;
    const questionId = await intakeQuestionId(factId(material.id), draftId);
    const rev = 1 as Revision, accessEpoch = '0' as Tick, recheck = 0;
    const handle = createCommandHandler(db, { modules: [await loadStudioTestModule('content')], hooks: createPropagationHooks([]) });
    await handle({ learner: studioLearner, actor: 'learner', purpose: 'storage', type: 'content.saveQuestion',
      id: commandId(stableId('paper-verification-fixture', questionId)), input: { id: questionId, purpose: 'teaching',
        asset: { ...numericQuestion('加法', '计算 1+1', 'sum', 2, []), basis: [{ id: material.id, rev: 2, epoch: accessEpoch, type: materialType }] } } });
    const link = await post(material.id, { requestId: 'paper-frozen-link', mode: 'bank', expectedMaterialRev: 2, confirmedByLearner: true, purpose: 'teaching', linkConcepts: true, items: [{ draftId, title: '加法', stem: first.stem, conceptTags: ['冻结标准回退验收'] }] });
    expect(link.response.status).toBe(201);
    const key = questionVerificationKey({ id: questionId, rev, recheck });
    const checks = verificationSteps.map(({ stepKey }, index) => ({ invocationId: stepKey, execution: localVerificationExecution(String(index + 1)), result: { answerKey: '2', conditionKey: 'single-sum', reasoning: '1+1=2', eligible: true } }));
    await db.tx({ learner: studioLearner }, async tx => {
      const { rows: [clock] } = await tx.query<{ tick: string }>('SELECT clock::text AS tick FROM learners WHERE id=$1', [studioLearner]);
      const manifest = { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: clock!.tick, inputs: [{ kind: 'fact', mode: 'following', id: questionId, rev, accessEpoch }] };
      await tx.query(`INSERT INTO derivations(learner_id,id,slot_type,slot_key,deriver,scope_keys,value,lifecycle,freshness,gather_tick,effective_tick,manifest)
        VALUES ($1,$2,$3,$4,'content/question-verification','{}',$5,'effective','current',$6,$6,$7)`,
        [studioLearner, questionId, questionVerificationType, key, JSON.stringify({ kind: 'value', value: evaluateQuestionVerification({ id: questionId, rev, accessEpoch, recheck, methodVersion: questionVerificationMethodVersion }, checks) }), clock!.tick, JSON.stringify(manifest)]);
      await tx.query("INSERT INTO slot_state(learner_id,slot_type,slot_key,current_id,scope_keys) VALUES ($1,$2,$3,$4,'{}')", [studioLearner, questionVerificationType, key, questionId]);
    });
    expect((await intake.questionCards(material.id)).questionCards[0]).toMatchObject({ historicalGrade: { verdict: 'incorrect', basis: 'verified-question' } });
    const findCaptured = async (min: number, reason: string) => {
      const today = await organizer.today(new URLSearchParams({ timeZone: 'Asia/Tokyo' }));
      const candidates = [...today.protectedItems, ...today.alternatives, ...today.items.flatMap(item => [item.candidate])];
      expect(candidates.find(candidate => candidate.id.startsWith('captured-review:' + material.id))).toMatchObject({ minutes: min, reason });
    };
    await findCaptured(9, '第 1 题核验判错。第 2、3 题有原卷红笔标记，待核对。');
    expect((await post(material.id, { requestId: 'paper-frozen-rubric', draftId, expectedRev: 2, text: '2' }, 'correction')).response.status).toBe(200);
    expect((await intake.questionCards(material.id)).questionCards[0]).toMatchObject({ historicalGrade: { verdict: 'correct', basis: 'verified-question' } });
    await findCaptured(6, '第 2、3 题有原卷红笔标记，待核对。');
  });
});
