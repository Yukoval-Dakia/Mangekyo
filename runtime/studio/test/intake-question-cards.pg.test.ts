import { createServer } from 'node:http';
import { aroundAll, describe, expect, it } from 'vitest';
import { createPropagationHooks } from '../../../kernel/src/derivations/propagation.ts';
import { createCommandHandler } from '../../../kernel/src/commands/handle.ts';
import { commandId, factId, type Revision, type Tick } from '../../../kernel/src/declarations/ids.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import {
  completeVisionExtraction,
  completeVisionIntakeCommand,
  failedVisionExtraction,
  materialType,
  type IntakeExtraction,
} from '../../../modules/capture/intake-values.ts';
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
    const [activity, plan, capture, content] = [
      await loadStudioTestModule('activity'),
      await loadStudioTestModule('plan'),
      await loadStudioTestModule('capture'),
      await loadStudioTestModule('content'),
    ];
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

  async function capture(key: string) {
    const form = new FormData();
    form.set('requestId', 'request-' + key); form.set('deletionWatermark', (await intake.lifecycle.state()).watermark);
    form.set('file', new Blob([png], { type: 'image/png' }), key + '.png');
    form.set('purposePreset', 'learning');
    const response = await fetch(origin + '/api/intake', { method: 'POST', body: form });
    return { response, receipt: await response.json() as IntakeMetadata };
  }

  async function finish(key: string, extraction: IntakeExtraction) {
    const { receipt } = await capture(key), material = factId(receipt.id);
    const before = await intake.metadata(material);
    await createCommandHandler(db, {
      modules: await Promise.all([loadStudioTestModule('capture'), loadStudioTestModule('content')]),
      hooks: { onFactsChanged: async () => {} }, crossModuleWrites: intakeWriteTargets,
    })({
      learner: studioLearner, actor: 'learner', purpose: 'storage', type: completeVisionIntakeCommand,
      id: commandId(stableId('test-complete', key)), input: {
        intakeId: intakeIdFor(material), expectedRev: receipt.revision, expectedMaterialRev: 1, extraction,
      },
    });
    return { receipt: await intake.metadata(material), id: receipt.id, before };
  }

  async function post(id: string, body: unknown, path = 'confirm-drafts') {
    const response = await fetch(`${origin}/api/materials/${id}/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { response, body: await response.json() as Record<string, unknown> };
  }

  it('retries failed vision, rejects stale or manual states, and exposes exact card revisions', async () => {
    const failed = await finish('failed', failedVisionExtraction('failed'));
    const retry = await post(failed.id, { requestId: 'retry-failed-0001', expectedRev: failed.receipt.revision, expectedMaterialRev: failed.receipt.revision }, 'retry-vision');
    expect(retry.response.status).toBe(202);
    expect(retry.body).toMatchObject({ intakeStatus: 'queued', canRetryVision: false, revision: failed.receipt.revision + 1 });
    const stale = await post(failed.id, { requestId: 'retry-stale-0001', expectedRev: failed.receipt.revision }, 'retry-vision');
    expect(stale.response.status).toBe(409);
    const corrected = await finish('manual', completeVisionExtraction(ocr(false)));
    await intake.correct({ materialId: corrected.id, expectedRev: corrected.receipt.revision, text: '人工更正', requestId: 'manual-0001' });
    const blocked = await post(corrected.id, { requestId: 'retry-manual', expectedRev: corrected.receipt.revision + 1 }, 'retry-vision');
    expect(blocked.response.status).toBe(409);
  });

  it('confirms workbooks and bank questions with explicit consent and idempotence', async () => {
    const material = await finish('cards', completeVisionExtraction(ocr(true)));
    const bundle = await (await fetch(`${origin}/api/materials/${material.id}/question-cards`)).json() as {
      materialId: string; materialRev: number; intakeRev: number; title: string;
      questionCards: { draftId: string; isRedPenError: boolean }[];
    };
    expect(bundle).toMatchObject({ materialId: material.id, materialRev: 2, intakeRev: 2, title: 'cards' });
    expect(bundle.questionCards[0]).toMatchObject({ draftId: expect.any(String), isRedPenError: true });
    expect(await (await fetch(`${origin}/api/materials/${material.id}`)).json()).toMatchObject({ questionCards: bundle.questionCards });
    const draftId = bundle.questionCards[0]!.draftId;
    const item = { draftId, title: '第 1 题', stem: '计算 1+1', options: [{ label: 'A', text: '1' }] };
    const withoutConsent = await post(material.id, { requestId: 'bank-no-0001', mode: 'bank', expectedMaterialRev: bundle.materialRev, items: [item] });
    expect(withoutConsent.response.status).toBe(400);
    const missingRequest = await post(material.id, { mode: 'bank', confirmedByLearner: true, expectedMaterialRev: bundle.materialRev, items: [item] });
    expect(missingRequest.response.status).toBe(400);
    const saved = await post(material.id, { requestId: 'bank-1-00000001', mode: 'bank', confirmedByLearner: true, expectedMaterialRev: bundle.materialRev, purpose: 'storage', items: [item] });
    expect(saved.response.status).toBe(201);
    expect(saved.body).toMatchObject({ kind: 'bank', savedCount: 1, skippedCount: 0, questionIds: [expect.any(String)] });
    const repeated = await post(material.id, { requestId: 'bank-2-00000001', mode: 'bank', confirmedByLearner: true, expectedMaterialRev: bundle.materialRev, purpose: 'storage', items: [item] });
    expect(repeated.body).toMatchObject({ kind: 'bank', savedCount: 0, skippedCount: 1, questionIds: saved.body.questionIds });
    const stale = await post(material.id, { requestId: 'bank-stale-0001', mode: 'bank', confirmedByLearner: true, expectedMaterialRev: bundle.materialRev + 1, items: [item] });
    expect(stale.response.status).toBe(409);
    const missing = await fetch(`${origin}/api/materials/${material.id.replace(/^./, 'X')}/question-cards`);
    expect(missing.status).toBe(404);
    const wrongMethodCards = await fetch(`${origin}/api/materials/${material.id}/question-cards`, {method: 'POST'});
    expect(wrongMethodCards.status).toBe(405);
    const wrongMethodDrafts = await fetch(`${origin}/api/materials/${material.id}/confirm-drafts`);
    expect(wrongMethodDrafts.status).toBe(405);
    const paper = await post(material.id, { requestId: 'workbook-00001', mode: 'workbook', items: [draftId] });
    expect(paper.response.status).toBe(201);
    expect(paper.body).toMatchObject({kind: 'workbook', paperId: expect.any(String), href: '/papers/' + paper.body.paperId, title: 'cards（错题复盘）', questionCount: 1});
    expect(await workbook.get(String(paper.body.paperId))).toMatchObject({ id: paper.body.paperId, title: 'cards（错题复盘）' });
  });

  it('updates Today after correcting an answer, saving a practice paper and revoking the source', async () => {
    const material = await finish('fresh', completeVisionExtraction(ocr(true)));
    const findToday = async (id: string) => {
      const today = await organizer.today(new URLSearchParams({ timeZone: 'Asia/Tokyo' }));
      return [...today.protectedItems, ...today.alternatives, ...today.items.map(item => item.candidate)].find(item => item.open?.id === id);
    };
    expect(await findToday(material.id)).toMatchObject({
      title: '复盘刚拍《fresh》里的 1 道错题', open: { rev: 2 }, freshMaterial: { questionCount: 1, redPenErrorCount: 1 },
    });
    const draftId = material.receipt.questionCards![0]!.draftId;
    const edit = await post(material.id, {requestId: 'fresh-fix-answer', draftId, expectedRev: 2, text: '2'}, 'correction');
    expect(edit.response.status).toBe(200);
    expect(await findToday(material.id)).toMatchObject({ open: { rev: 3 }, freshMaterial: { redPenErrorCount: 1 } });
    const stale = await post(material.id, {requestId: 'fresh-stale-paper', mode: 'workbook', expectedIntakeRev: 2, items: [draftId]});
    expect(stale.response.status).toBe(409);
    const fresh = await post(material.id, {requestId: 'fresh-checked-paper', mode: 'workbook', expectedIntakeRev: 3,
      items: [{ draftId, confirmedAnswer: 2 }]});
    expect(fresh.response.status).toBe(201);
    const paperId = String(fresh.body.paperId);
    expect(await findToday(material.id)).toBeUndefined();
    expect(await findToday(paperId)).toMatchObject({open: {kind: 'activity', id: paperId}});
    const paper = await workbook.get(paperId);
    const result = await workbook.submit(paperId, {requestId: 'fresh-practice-attempt', paperRev: paper.revision,
      answers: {[paper.questions[0]!.id]: '2'}});
    expect(result.attempts[0]?.feedback[0]?.result).toBe('correct');
    expect(await findToday(paperId)).toMatchObject({state: 'completed'});
    const erased = await post(material.id, {requestId: 'fresh-delete-source', expectedRev: 3,
      confirmation: 'permanently-delete-original'}, 'erasure');
    expect(erased.response.status).toBe(200);
    expect(await findToday(paperId)).toBeUndefined();
  });

  it('regrades the current historical answer and retires its Today review without claiming independence', async () => {
    const material = await finish('regrade', completeVisionExtraction(ocr(true)));
    const draftId = material.receipt.questionCards![0]!.draftId;
    const cards = () => intake.questionCards(material.id);
    const today = () => organizer.today(new URLSearchParams({ timeZone: 'Asia/Tokyo' }));
    const waiting = async () => {
      const view = await today();
      return [...view.items.map(item => item.candidate), ...view.alternatives]
        .find(candidate => candidate.id.startsWith('captured-review:' + material.id));
    };
    const graph = async () => (await openTransparency(db).knowledgeGraph()).nodes.find(node => node.title === '加法重判验收')?.mastery;
    expect((await cards()).questionCards[0]?.historicalGrade).toBeUndefined();
    const item = { draftId, title: '加法', stem: '计算 1+1', conceptTags: ['加法重判验收'], confirmedAnswer: '2' };
    const accepted = await post(material.id, { requestId: 'paper-reference', mode: 'bank', expectedMaterialRev: 2,
      confirmedByLearner: true, purpose: 'teaching', linkConcepts: true, items: [item] });
    expect(accepted.response.status).toBe(201);
    expect((await cards()).questionCards[0]).toMatchObject({ historicalGrade: { verdict: 'incorrect', basis: 'confirmed-reference' } });
    expect(await waiting()).toMatchObject({ open: { id: material.id, rev: 2 } });
    expect(await graph()).toMatchObject({ status: 'unknown', independentCount: 0, recentPaperReview: { incorrect: 1, correct: 0, independence: 'unknown' } });
    const original = (await cards()).questionCards[0]!.redPenMark;
    const correction = { requestId: 'paper-regrade', draftId, expectedRev: 2, text: '2' };
    const fixed = await post(material.id, correction, 'correction');
    expect(fixed.response.status).toBe(200);
    expect((await cards()).questionCards[0]).toMatchObject({ studentAnswer: { text: '2', learnerCorrected: true },
      redPenMark: original, historicalGrade: { verdict: 'correct' } });
    expect(await waiting()).toBeUndefined();
    expect(await graph()).toMatchObject({ status: 'unknown', independentCount: 0, recentPaperReview: {
      incorrect: 0, correct: 1, basisRefs: [{ id: intakeIdFor(factId(material.id)), rev: 3 }] } });
    expect((await post(material.id, correction, 'correction')).response.status).toBe(200);
    const grades = await db.query<{ lifecycle: string }>(
      "SELECT lifecycle FROM derivations WHERE slot_key=$1 AND slot_type='activity.capturedPaperGrade' ORDER BY effective_tick",
      [intakeIdFor(factId(material.id))]);
    expect(grades.rows.map(row => row.lifecycle)).toEqual(['stale', 'effective']);
    const changeReference = { requestId: 'paper-ref-change', mode: 'bank', expectedMaterialRev: 3,
      confirmedByLearner: true, purpose: 'teaching', items: [{ ...item, confirmedAnswer: '3', expectedReferenceRev: 1 }] };
    expect((await post(material.id, changeReference)).response.status).toBe(201);
    expect((await cards()).questionCards[0]).toMatchObject({ historicalGrade: { verdict: 'incorrect' }, referenceRev: 2 });
    expect(await waiting()).toMatchObject({ open: { id: material.id, rev: 3 } });
    expect((await post(material.id, { ...changeReference, requestId: 'paper-ref-old', items: [{ ...item, expectedReferenceRev: 1 }] })).response.status).toBe(409);
    const removed = await post(material.id, { requestId: 'paper-regrade-erase', expectedRev: 3,
      confirmation: 'permanently-delete-original' }, 'erasure');
    expect(removed.response.status).toBe(200);
    expect(await waiting()).toBeUndefined();
    expect((await graph())?.recentPaperReview).toBeUndefined();
    const reference = await db.query("SELECT r.data FROM fact_revs r JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id) WHERE f.type='content.intakeAnswerReference' AND r.data->>'materialId'=$1", [material.id]);
    expect(reference.rows).toEqual([]);
    const remaining = await db.query("SELECT value FROM derivations WHERE slot_key=$1 AND slot_type='activity.capturedPaperGrade' AND value IS NOT NULL", [intakeIdFor(factId(material.id))]);
    expect(remaining.rows).toEqual([]);
    const commands = await db.query("SELECT id FROM commands WHERE type='content.confirmIntakeQuestions' AND input#>>'{input,materialId}'=$1", [material.id]);
    expect(commands.rows).toEqual([]);
  });

  it('waits for a current verification slot before reusing the frozen rubric', async () => {
    const single = ocr(true), first = single.questions[0]!;
    const material = await finish('verified-paper', completeVisionExtraction({
      ...single, questions: [first, ...[2, 3].map(index => ({
        ...first, index, number: String(index), stem: '计算 1+' + index,
      }))],
    }));
    const draftId = material.receipt.questionCards![0]!.draftId;
    const questionId = await intakeQuestionId(factId(material.id), draftId);
    const rev = 1 as Revision, accessEpoch = '0' as Tick, recheck = 0;
    const handle = createCommandHandler(db, { modules: [await loadStudioTestModule('content')], hooks: createPropagationHooks([]) });
    await handle({ learner: studioLearner, actor: 'learner', purpose: 'storage', type: 'content.saveQuestion',
      id: commandId(stableId('paper-verification-fixture', questionId)), input: { id: questionId, purpose: 'teaching',
        asset: { ...numericQuestion('加法', '计算 1+1', 'sum', 2, []),
          basis: [{ id: material.id, rev: 2, epoch: accessEpoch, type: materialType }] } } });
    const card = async () => (await intake.questionCards(material.id)).questionCards[0]!;
    expect((await card()).historicalGrade).toBeUndefined();
    const link = await post(material.id, { requestId: 'paper-frozen-link', mode: 'bank', expectedMaterialRev: 2,
      confirmedByLearner: true, purpose: 'teaching', linkConcepts: true,
      items: [{ draftId, title: '加法', stem: first.stem, conceptTags: ['冻结标准回退验收'] }] });
    expect(link.response.status).toBe(201);
    const today = async () => {
      const plan = await organizer.today(new URLSearchParams({ timeZone: 'Asia/Tokyo' }));
      return [...plan.protectedItems, ...plan.items.map(row => row.candidate), ...plan.alternatives]
        .filter(candidate => candidate.open?.id === material.id);
    };
    const graph = async () => (await openTransparency(db).knowledgeGraph()).nodes
      .find(node => node.title === '冻结标准回退验收')?.mastery;
    const key = questionVerificationKey({ id: questionId, rev, recheck });
    const basis = { id: questionId, rev, accessEpoch, recheck, methodVersion: questionVerificationMethodVersion };
    const checks = verificationSteps.map(({ stepKey }, index) => ({
      invocationId: stepKey, execution: localVerificationExecution(String(index + 1)),
      result: { answerKey: '2', conditionKey: 'single-sum', reasoning: '1+1=2', eligible: true },
    }));
    const value = { kind: 'value', value: evaluateQuestionVerification(basis, checks) };
    await db.tx({ learner: studioLearner }, async tx => {
      const { rows: [clock] } = await tx.query<{tick: string}>('SELECT clock::text AS tick FROM learners WHERE id=$1', [studioLearner]);
      const tick = clock!.tick;
      const manifest = { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
        inputs: [{ kind: 'fact', mode: 'following', id: questionId, rev, accessEpoch }] };
      await tx.query(`INSERT INTO derivations(learner_id,id,slot_type,slot_key,deriver,scope_keys,value,lifecycle,freshness,gather_tick,effective_tick,manifest)
        VALUES ($1,$2,$3,$4,'content/question-verification','{}',$5,'effective','current',$6,$6,$7)`,
      [studioLearner, questionId, questionVerificationType, key, JSON.stringify(value), tick, JSON.stringify(manifest)]);
      await tx.query('INSERT INTO slot_state(learner_id,slot_type,slot_key,current_id,scope_keys) VALUES ($1,$2,$3,$4,\'{}\')',
        [studioLearner, questionVerificationType, key, questionId]);
    });
    expect((await card()).historicalGrade).toEqual({ verdict: 'incorrect', basis: 'verified-question' });
    expect(await today()).toMatchObject([{ minutes: 9, reason: '第 1 题核验判错。第 2、3 题有原卷红笔标记，待核对。' }]);
    expect(await graph()).toMatchObject({ recentPaperReview: { correct: 0, incorrect: 1, independence: 'unknown' } });
    const edit = await post(material.id, { requestId: 'paper-frozen-rubric', draftId, expectedRev: 2, text: '2' }, 'correction');
    expect(edit.response.status).toBe(200);
    expect((await card()).historicalGrade).toEqual({ verdict: 'correct', basis: 'verified-question' });
    expect(await today()).toMatchObject([{ minutes: 6, reason: '第 2、3 题有原卷红笔标记，待核对。' }]);
    expect(await graph()).toMatchObject({ recentPaperReview: { correct: 1, incorrect: 0, independence: 'unknown' } });
    await handle({ learner: studioLearner, actor: 'learner', purpose: 'storage', type: 'content.disposeQuestion',
      id: commandId(stableId('paper-verify-again', questionId)), input: { id: questionId, expectedRev: 1, stateRev: 1,
        disposition: { action: 'recheck', scope: 'assessment', reason: '核对评分标准后复验' } } });
    expect(await today()).toMatchObject([{ freshMaterial: { redPenErrorCount: 3 } }]);
    const afterRecheck = await graph();
    expect(afterRecheck).toMatchObject({ status: 'unknown', independentCount: 0, basisRefs: [] });
    expect(afterRecheck?.recentPaperReview).toBeUndefined();
    expect((await card()).historicalGrade).toBeUndefined();
    const grades = await db.query("SELECT lifecycle FROM derivations WHERE slot_key=$1 AND slot_type='activity.capturedPaperGrade' ORDER BY effective_tick", [intakeIdFor(factId(material.id))]);
    expect(grades.rows).toEqual([{ lifecycle: 'stale' }, { lifecycle: 'stale' }]);
  });

  it('links confirmed concepts and feeds graph quick papers', async () => {
    const material = await finish('flywheel', completeVisionExtraction(ocr(true)));
    const bundle = await (await fetch(`${origin}/api/materials/${material.id}/question-cards`)).json() as {
      materialRev: number; questionCards: { draftId: string; conceptTags: string[] }[];
    };
    const item = { draftId: bundle.questionCards[0]!.draftId, title: '飞轮题', stem: '计算 1+1', conceptTags: ['交变电流的产生'] };
    const confirm = async (requestId: string) => post(material.id, { requestId, mode: 'bank', confirmedByLearner: true, expectedMaterialRev: bundle.materialRev, linkConcepts: true, purpose: 'storage', items: [item] });
    const saved = await confirm('flywheel-0000001');
    expect(saved.response.status).toBe(201);
    expect(saved.body).toMatchObject({ savedCount: 1, conceptIds: [expect.any(String)], createdConceptCount: 1, linkedEdgeCount: 1 });
    const repeated = await confirm('flywheel-0000002');
    expect(repeated.body).toMatchObject({ savedCount: 0, skippedCount: 1, createdConceptCount: 0, linkedEdgeCount: 0, conceptIds: saved.body.conceptIds });
    const conceptId = String((saved.body.conceptIds as readonly string[])[0]);
    const node = (await openTransparency(db).knowledgeGraph()).nodes.find(node => node.id === conceptId);
    expect(node?.title).toBe('交变电流的产生');
    expect(node?.counts.questions).toBeGreaterThanOrEqual(1);
    const probe = createServer(); await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as {port:number}).port; await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
    const server = serve(db, {} as never, {} as never, {} as never, { workbook } as never, port);
    await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
    try {
      const quick = await fetch(`http://127.0.0.1:${port}/api/knowledge/graph/${conceptId}/quick-paper`, { method: 'POST', headers: { 'content-type': 'application/json', host: `127.0.0.1:${port}` }, body: JSON.stringify({ requestId: 'flywheel-paper' }) });
      expect(quick.status).toBe(201);
      expect(await quick.json()).toMatchObject({ kind: 'paper', questionCount: 1 });
    } finally { await new Promise(resolve => server.close(resolve)); }
    const teaching = await post(material.id, { requestId: 'flywheel-teach', mode: 'bank', confirmedByLearner: true, expectedMaterialRev: bundle.materialRev, linkConcepts: true, purpose: 'teaching', items: [item] });
    expect(teaching.response.status).toBe(409);
  });
});
