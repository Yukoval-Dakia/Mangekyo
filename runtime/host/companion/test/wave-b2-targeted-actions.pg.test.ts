import { expect } from 'vitest';
import {
  acknowledgeStartedWork, factId, relayPending, type Db, type FactId, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { classroomFact } from '@mangekyo/module-activity/views/classroom-values';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { recordWorkbookCorrection } from '@mangekyo/module-activity/views/workbook-correction-values';
import { workbookPaper, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { structuredClaim } from '@mangekyo/module-companion/views/claim';
import { createKnowledgeEdgeCommand } from '@mangekyo/module-content/views/knowledge-edge';
import { verificationSteps } from '@mangekyo/module-content/views/question-effects';
import {
  evaluateQuestionVerification, questionVerificationMethodVersion,
} from '@mangekyo/module-content/views/question-state';
import { readPracticeStudyMarks } from '@mangekyo/module-learner/views/study-mark-read';
import { workbookStudyReaders } from '@mangekyo/module-activity/views/workbook-study-source';
import { numericQuestion, localVerificationExecution } from '../../../../modules/content/samples/fixtures/question.ts';
import { openWorkbookAssessment } from '../../classroom-workbook/workbook-assessment.ts';
import { readCognitionEvents } from '../../classroom-workbook/test/workbook-evidence.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import {
  stableId, storageRead, studioHost, studioLearner as learner, teachingRead,
} from '../../core/identity.ts';
import { saveQuestionCommand } from '../../knowledge/authoring.ts';
import { vocabularyReader } from '../../knowledge/source-read.ts';
import { decideActivityProposal, readActivitySurface, undoActivityAction } from '../activity-management.ts';
import { currentPrompt, respondToInteraction } from '../interactions.ts';
import { decideTakeawayProposal, readTakeawaySurface, undoTakeawayAction } from '../takeaway-tools.ts';
import {
  issueTargetedAction, readSurfaceTargetedActions, readTargetedActionStatus, undoTargetedActionCandidate,
} from '../targeted-actions.ts';
import { execLearningTool as execTool, openLearningTestTools as openTools } from './companion-test-helpers.ts';
import { readVerificationContext, seedVerification } from './fixtures/question-verification.ts';
import {
  conceptAsset, expectNoLeaks, holdSeed, mutateFactAccess, seedStudioFacts, studioPgTest,
} from './fixtures/studio-pg.ts';
import { checks, openInteraction } from './interactive-harness.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

const STORE = ['storage'] as const;
const TEACH = ['storage', 'teaching'] as const;
const seedHold = (db: Db, key: string, target: string) => {
  const id = factId(stableId(key));
  return seedStudioFacts(db, [holdSeed(id, target)]).then(() => id);
};
async function readEpoch(db: Db, id: FactId): Promise<{ rev: Revision; accessEpoch: Tick }> {
  const snap = await studioHost(db).snapshot(tx => storageRead(tx).fact(id, { mode: 'following' }));
  return { rev: snap.ref.rev, accessEpoch: snap.accessEpoch };
}

async function seedBankQuestion(db: Db, id: FactId, title: string, prompt: string, answer: number) {
  const [content] = await loadStudioTestModules('content');
  const { send } = studioTestCommands(db, [content], 'b2-q', 'storage', { hooks: createStudioCommandHooks() });
  const asset = numericQuestion(title, prompt, 'ans', answer, [
    { id: 'solution', parentId: null, body: { kind: 'text', text: `PRIVATE_SPOILER_${answer}` } },
  ]);
  await send(saveQuestionCommand, id, { id, purpose: 'teaching', asset });
  const { rev, accessEpoch } = await readEpoch(db, id);
  const ctx = await readVerificationContext(db, learner, id);
  const basis = { id, rev, accessEpoch, recheck: ctx.recheck, methodVersion: questionVerificationMethodVersion };
  const stepChecks = verificationSteps.map(({ stepKey }, idx) => ({
    invocationId: `${id}:${stepKey}`, execution: localVerificationExecution((idx + 1).toString(16)),
    result: { answerKey: String(answer), conditionKey: title, reasoning: 'PRIVATE', eligible: true },
  }));
  await seedVerification(
    db, learner, { id, rev, accessEpoch, recheck: ctx.recheck }, ctx.tick,
    'content/question-verification', evaluateQuestionVerification(basis, stepChecks),
  );
  return { id, rev, accessEpoch };
}

async function seedTargetedFixture(db: Db) {
  const [content, activity] = await loadStudioTestModules('content', 'activity');
  const assessment = openWorkbookAssessment(db);
  const { send: sendContent } = studioTestCommands(
    db, [content], 'b2-c', 'storage', { hooks: createStudioCommandHooks() },
  );
  const { send: sendActivity } = studioTestCommands(
    db, [activity], 'b2-a', 'storage',
    { hooks: createStudioCommandHooks({ afterFactsChanged: assessment.afterFactsChanged }) },
  );
  const srcQ = await seedBankQuestion(db, factId(stableId('b2-src-q')), '速度源题', '2秒走10米求速度', 5);
  const varQ = await seedBankQuestion(db, factId(stableId('b2-var-q')), '速度变式', '3秒走18米求速度', 6);
  const peerQ = await seedBankQuestion(db, factId(stableId('b2-peer-q')), '同概念题', '4秒走20米求速度', 5);

  const conceptId = factId(stableId('b2-concept'));
  await sendContent('content.createKnowledgeEntity', 'concept', {
    id: conceptId, purpose: 'teaching',
    entity: { kind: 'concept', canonicalName: '匀速直线运动', aliases: [] },
    resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [srcQ] },
  });
  const cNode = { kind: 'concept', sourceUse: { id: conceptId, ...(await readEpoch(db, conceptId)) } };
  const qNode = (q: typeof srcQ) => ({ kind: 'question', sourceUse: q });
  const addEdge = (
    key: string, kind: string, from: { sourceUse: object }, to: { sourceUse: object }, variant?: object,
  ) => sendContent(createKnowledgeEdgeCommand, key, {
    id: factId(stableId('b2-edge', key)), purpose: 'teaching',
    edge: {
      kind, from, to, sourceUses: [from.sourceUse, to.sourceUse], scope: 'motion', ...(variant ? { variant } : {}),
    },
  });
  await addEdge('tc-src', 'targets_concept', qNode(srcQ), cNode);
  await addEdge('tc-peer', 'targets_concept', qNode(peerQ), cNode);
  await addEdge('var', 'variant_of', qNode(varQ), qNode(srcQ), {
    familyId: 'motion-speed', relation: 'numbers_only',
    preserved: ['路程时间求速度'], changed: ['数值'], spoilsNext: 'none',
  });

  const paperId = factId(stableId('b2-paper'));
  const attemptId = factId(stableId('b2-attempt'));
  const paperData = workbookPaper({
    title: '力学诊断卷', materialId: null, savedAt: '2026-06-15T08:00:00.000Z',
    questions: [{
      id: 'q1', kind: 'numeric', prompt: '2秒走10米求速度', answer: 5, tolerance: 0, unit: null, explanation: null,
      conceptIds: [conceptId], sourceQuestionRef: { id: srcQ.id, rev: srcQ.rev },
    }],
  });
  await seedStudioFacts(db, [[paperId, workbookPaperType, paperData, TEACH]]);
  await sendActivity('activity.submitWorkbookAttempt', 'anchor-att', {
    id: attemptId,
    data: { paperId, requestId: 'b2-anchor-att', submittedAt: '2026-06-15T08:10:00.000Z', answers: { q1: '9' } },
  });
  await sendActivity('activity.setWorkspaceTeaching', 'grant-att', { id: attemptId, expectedRev: 1, enabled: true });
  const pRef = await readEpoch(db, paperId);
  const aRef = await readEpoch(db, attemptId);
  return {
    srcQ, varQ, peerQ, conceptId, paperId, paperRev: pRef.rev, attemptId, attemptRev: aRef.rev,
    sendActivity, activity, assessment,
  };
}

studioPgTest('MAN-633 B2 靶向微卷/同构变式/靶向课堂严格分账、原表面回写与越权兜底', async db => {
  const fx = await seedTargetedFixture(db);
  const tools = openTools(db, stableId('b2-ta-turn'));
  const prep = (args: Record<string, unknown>, step: number) => execTool(tools, 'prepare_targeted_action', args, step);
  const anchor = {
    paperId: fx.paperId, paperRev: fx.paperRev, attemptId: fx.attemptId, attemptRev: fx.attemptRev, itemId: 'q1',
  };

  expect(await prep({ kind: 'micro_paper', anchor }, 1)).toMatchObject({ ok: false, code: 'evidence_not_opened' });
  await execTool(tools, 'open_learning', { refs: [fx.paperId] }, 20);
  expect(await prep({ kind: 'micro_paper', anchor }, 21)).toMatchObject({ ok: false, code: 'evidence_not_opened' });
  await execTool(tools, 'open_learning', { refs: [fx.paperId, fx.attemptId] }, 2);

  const okAttId = factId(stableId('b2-ok-att'));
  await fx.sendActivity('activity.submitWorkbookAttempt', 'ok-att', {
    id: okAttId, data: {
      paperId: fx.paperId, requestId: 'b2-ok-att', submittedAt: '2026-06-15T08:12:00.000Z', answers: { q1: '5' },
    },
  });
  await fx.sendActivity('activity.setWorkspaceTeaching', 'grant-ok-att', {
    id: okAttId, expectedRev: 1, enabled: true,
  });
  await execTool(tools, 'open_learning', { refs: [okAttId] }, 22);
  expect(await prep({ kind: 'micro_paper', anchor: { ...anchor, attemptId: okAttId, attemptRev: 2 } }, 23))
    .toMatchObject({ ok: false, code: 'invalid_args', field: 'anchor' });

  await fx.sendActivity(recordWorkbookCorrection, 'pre-issue-anchor-corr', {
    id: factId(stableId('b2-pre-corr')), data: {
      paperId: fx.paperId, attempt: { id: fx.attemptId, rev: fx.attemptRev }, itemId: 'q1',
      correctedAnswer: '5', note: '历史订正',
    },
  });

  const prepVar = await prep({ kind: 'isomorphic_variant', anchor }, 3);
  expect([
    prepVar.ok, (prepVar.data!.items as { questionId: string }[]).map(i => i.questionId),
    (await undoTargetedActionCandidate(db, prepVar.data!.undo_token as string)).state,
    await readTargetedActionStatus(db, prepVar.data!.candidateId as string),
  ]).toEqual([true, [fx.varQ.id], 'done', null]);

  const prepMicro = await prep({ kind: 'micro_paper', anchor, count: 2 }, 4);
  expectNoLeaks(prepMicro.data, ['PRIVATE_SPOILER']);
  expect([
    prepMicro.ok, prepMicro.data,
    (await db.query("SELECT id FROM facts WHERE type='activity.workbookPaper'")).rows.length,
  ]).toMatchObject([true, {
    kind: 'micro_paper', stage: 'candidate', autonomy: 'yellow', level: 2, confirmationRequired: true,
    accounting: { prepared: true, issued: false, answered: false, graded: false, corrected: false },
  }, 1]);
  const microId = prepMicro.data!.candidateId as string;
  const microRev = prepMicro.data!.rev as number;

  const issued = await issueTargetedAction(db, { candidateId: microId, expectedRev: microRev, requestId: 'issue-m1' });
  expect(issued).toMatchObject({
    stage: 'issued', issuance: { kind: 'paper' },
    accounting: { prepared: true, issued: true, answered: false, graded: false, corrected: false },
  });
  const issuedPaperId = issued.issuance!.kind === 'paper' ? issued.issuance!.paperId : '';

  const bankAns = (v: number) => JSON.stringify([
    { slotId: 'answer', path: '', value: { kind: 'numeric', value: v, unit: null } },
  ]);
  const issuedAttemptId = factId(stableId('b2-issued-att'));
  await fx.sendActivity('activity.submitWorkbookAttempt', 'issued-att', {
    id: issuedAttemptId, data: {
      paperId: issuedPaperId, requestId: 'b2-issued-att',
      submittedAt: '2026-06-15T09:00:00.000Z', answers: { q1: bankAns(999), q2: bankAns(999) },
    },
  });
  expect(await readTargetedActionStatus(db, microId)).toMatchObject({
    stage: 'answered', accounting: { prepared: true, issued: true, answered: true, graded: false, corrected: false },
  });
  await relayPending(db, async (_, intent) => {
    const ref = await acknowledgeStartedWork(db, intent, 'pending');
    if (ref) await fx.assessment.execute(ref);
  }, 'pending');
  expect(await readTargetedActionStatus(db, microId)).toMatchObject({
    stage: 'graded', accounting: { prepared: true, issued: true, answered: true, graded: true, corrected: false },
  });
  const issuedAttRef = await readEpoch(db, issuedAttemptId);
  await fx.sendActivity(recordWorkbookCorrection, 'issued-corr', {
    id: factId(stableId('b2-issued-corr')), data: {
      paperId: issuedPaperId, attempt: { id: issuedAttemptId, rev: issuedAttRef.rev }, itemId: 'q1',
      correctedAnswer: bankAns(5), note: '重算通过',
    },
  });
  const surfaceRows = await readSurfaceTargetedActions(db, {
    kind: 'paper', id: fx.paperId, rev: fx.paperRev, itemId: 'q1',
  });
  expect([
    await readTargetedActionStatus(db, microId),
    surfaceRows.items.some(r => r.candidateId === microId && r.stage === 'corrected'), surfaceRows.truncated,
  ]).toMatchObject([
    { stage: 'corrected', accounting: { prepared: true, issued: true, answered: true, graded: true, corrected: true } },
    true, false,
  ]);

  for (const [step, args] of [
    [5, { kind: 'isomorphic_variant', anchor }],
    [24, { kind: 'micro_paper', anchor }],
    [25, { kind: 'micro_paper', anchor, candidateQuestionIds: [fx.peerQ.id] }],
  ] as const) expect(await prep({ ...args }, step)).toMatchObject({ ok: false, code: 'not_found' });

  const matId = factId(stableId('b2-cls-mat'));
  await seedStudioFacts(db, [[matId, 'activity.textMaterial', {
    title: '运动学讲义', text: '匀速直线运动满足 s = v * t。',
  }, TEACH]]);
  await execTool(tools, 'open_learning', { refs: [matId] }, 26);
  const prepRoom = await prep({
    kind: 'targeted_classroom',
    anchor: { ...anchor, surfaceKind: 'material', surfaceId: matId, surfaceRev: 1 },
    minutes: 15, topic: '速度薄弱题位靶向课', rationale: '从速度定义切入纠偏',
  }, 6);
  expect(prepRoom.ok, JSON.stringify(prepRoom)).toBe(true);
  const roomIssued = await issueTargetedAction(db, {
    candidateId: prepRoom.data!.candidateId as string, expectedRev: prepRoom.data!.rev as number,
    requestId: 'issue-room-1',
  });
  expect(roomIssued).toMatchObject({
    stage: 'issued', accounting: { corrected: false }, issuance: { kind: 'classroom' },
  });
  if (roomIssued.issuance?.kind === 'classroom') {
    const { classroomId, sessionId } = roomIssued.issuance;
    const saved = await studioHost(db).snapshot(async tx => ({
      room: classroomFact((await teachingRead(tx).fact(classroomId, { mode: 'following' })).value),
      turn: studyTurn((await teachingRead(tx).fact(sessionId, { mode: 'following' })).value),
    }));
    expect([saved.room, saved.turn.currentObject]).toMatchObject([
      { prepRationale: '从速度定义切入纠偏', currentObject: { kind: 'material', id: matId, rev: 1 } },
      { kind: 'material', id: matId, rev: 1 },
    ]);
  }

  for (const badToken of [stableId('not-a-targeted-cmd'), prepRoom.data!.undo_token as string]) {
    await expect(undoTargetedActionCandidate(db, badToken)).rejects.toThrow();
  }

  const prepRefTest = await prep({ kind: 'targeted_classroom', anchor, minutes: 10, topic: '待验拒绝与封卷' }, 27);
  expect(prepRefTest.ok).toBe(true);
  const offRefId = factId(stableId('b2-offering-refusal'));
  await seedStudioFacts(db, [[offRefId, 'companion.claim', structuredClaim({
    action: 'remember', origin: 'learner', category: 'refusal', authority: 'directive',
    text: '别再推该知识点练习', scope: { kind: 'general' }, valid_until: null, supersedes: null, evidence_refs: [],
    refusal: {
      goal: factId(stableId('b2-ref-goal')),
      intent_key: stableId('offering-intent', fx.conceptId, 'practice'),
      reopen_condition: { kind: 'learner_request' },
    },
  }), TEACH]]);
  expect(await prep({ kind: 'targeted_classroom', anchor, minutes: 10, topic: '应被offering拒绝拦截' }, 28))
    .toMatchObject({ ok: false, code: 'access_revoked' });
  const refIssueReq = {
    candidateId: prepRefTest.data!.candidateId as string, expectedRev: prepRefTest.data!.rev as number,
  };
  await expect(issueTargetedAction(db, { ...refIssueReq, requestId: 'issue-refused' })).rejects.toThrow(/拒绝/);
  await mutateFactAccess(db, offRefId, { retract: true });

  const sealId = factId(stableId('b2-seal-ret'));
  await seedStudioFacts(db, [[sealId, 'activity.retentionPosttest', { paper: { id: fx.paperId } }, STORE]]);
  await expect(issueTargetedAction(db, { ...refIssueReq, requestId: 'issue-sealed' })).rejects.toThrow(/封闭测评/);
  await mutateFactAccess(db, sealId, { retract: true });

  await fx.sendActivity('activity.setWorkspaceTeaching', 'drift-issued-paper', {
    id: issuedPaperId, expectedRev: 1, enabled: true,
  });
  expect([
    (await readTargetedActionStatus(db, microId))?.accounting.issued,
    (await readSurfaceTargetedActions(db, { kind: 'paper', id: fx.paperId }, 1)).truncated,
    await prep({ kind: 'micro_paper', anchor: { ...anchor, paperRev: fx.paperRev + 1 } }, 7),
  ]).toMatchObject([false, true, { ok: false, code: 'version_conflict' }]);

  const [companion] = await loadStudioTestModules('companion');
  const care = openCarePause(db, companion);
  await care.pause('b2-care-pause');
  expect(await prep({ kind: 'micro_paper', anchor }, 8)).toMatchObject({ ok: false, code: 'access_revoked' });
  await care.resume();

  await seedHold(db, 'b2-hold-paper', fx.paperId);
  expect([
    await prep({ kind: 'micro_paper', anchor }, 9),
    await readTargetedActionStatus(db, microId),
    await readSurfaceTargetedActions(db, { kind: 'paper', id: fx.paperId }),
  ]).toMatchObject([{ ok: false, code: 'access_revoked' }, null, { items: [], truncated: false }]);
});

studioPgTest('MAN-633 B2 ask_learner 轻量单选与带单位数值检查点，跳过/停问/恢复严格幂等零重复记分', async db => {
  const conceptId = factId(stableId('b2-ask-concept'));
  await seedStudioFacts(db, [[conceptId, 'content.asset', conceptAsset('匀速运动'), TEACH]]);
  let askMode: 'single_choice' | 'numeric_with_unit' | 'stop' = 'single_choice';
  const prompts = {
    single_choice: {
      kind: 'single_choice', prompt: '速度单位正确的是哪项？',
      options: [{ id: 'a', label: 'm/s' }, { id: 'b', label: 'm·s' }],
      intent: 'micro_check', expectedOptionId: 'a', conceptIds: [conceptId],
    },
    numeric_with_unit: {
      kind: 'numeric_with_unit', prompt: '2 秒走 10 米，求速度。',
      unit: 'm/s', acceptedUnits: ['m/s'], expectedValue: 5, tolerance: 0.1,
      intent: 'micro_check', conceptIds: [conceptId],
    },
    stop: {
      kind: 'single_choice', prompt: '继续检查吗？',
      options: [{ id: 'y', label: '是' }, { id: 'n', label: '否' }],
      intent: 'micro_check', skippable: false, expectedOptionId: 'y', conceptIds: [conceptId],
    },
  } as const;
  await using interaction = await openInteraction(db, r => (r % 2 === 1 ? `已收到回复-${askMode}` : prompts[askMode]));
  const { start, respond, runWorker, canAsk } = interaction;
  const pendingCheckId = (turnId: string) => studioHost(db).snapshot(tx => currentPrompt(tx, turnId));

  const p1 = (await pendingCheckId(await start('b2-sc-req', '出一道单选题')))!;
  expect(p1, JSON.stringify([...interaction.results.entries()])).toBeTruthy();
  const scAns = {
    requestId: 'req-sc-idem-1',
    answers: [{ slotId: 'choice', path: '', value: { kind: 'structured', value: { kind: 'selection', ids: ['a'] } } }],
  };
  expect([
    await respond(p1.checkId, scAns), await respond(p1.checkId, scAns),
    (await respond(p1.checkId, { ...scAns, evilExtra: 1 })).status,
    (await respond(p1.checkId, {
      requestId: 'req-sc-idem-1',
      answers: [{
        slotId: 'choice', path: '', value: { kind: 'structured', value: { kind: 'selection', ids: ['b'] } },
      }],
    })).status,
  ]).toMatchObject([
    { status: 202, body: { accepted: true } }, { status: 202, body: { accepted: true, duplicate: true } }, 400, 409,
  ]);
  await expect(respondToInteraction(
    db, interaction.activity, p1.checkId, scAns, async () => {}, async () => false,
  )).rejects.toMatchObject({ status: 409 });
  await runWorker();
  expect([(await checks(db)).rows.length, (await readCognitionEvents(db)).length]).toEqual([1, 1]);

  askMode = 'numeric_with_unit';
  const p2 = (await pendingCheckId(await start('b2-nu-req', '出一道带单位数值题')))!;
  const nuAns = {
    requestId: 'req-nu-idem-1',
    answers: [{ slotId: 'answer', path: '', value: { kind: 'numeric', value: 5.05, unit: 'm/s' } }],
  };
  const [r2a, r2b] = await Promise.all([respond(p2.checkId, nuAns), respond(p2.checkId, nuAns)]);
  await runWorker();
  expect([
    r2a.status, r2b.status, [r2a.body, r2b.body].map(b => (b as Record<string, unknown>).duplicate === true).sort(),
    (await checks(db)).rows.length, (await readCognitionEvents(db)).length,
  ]).toEqual([202, 202, [false, true], 2, 2]);

  askMode = 'stop';
  const p3 = (await pendingCheckId(await start('b2-stop-req', '测试停问')))!;
  expect([
    (await respond(p3.checkId, { skipped: true })).status,
    await respond(p3.checkId, { requestId: 'req-stop-1', stopped: true }),
    await respond(p3.checkId, { requestId: 'req-stop-1', stopped: true }),
  ]).toMatchObject([
    400, { status: 202, body: { accepted: true } }, { status: 202, body: { accepted: true, duplicate: true } },
  ]);
  await runWorker();
  expect([canAsk.at(-1), (await checks(db)).rows.length, (await readCognitionEvents(db)).length])
    .toEqual([false, 3, 2]);
});

studioPgTest('MAN-633 B2 propose_takeaway 本人逐字引文校验、黄灯 L2 采纳回读与绿灯 L1 撤回闭环', async db => {
  const fx = await seedTargetedFixture(db);
  const learnerTurnId = stableId('b2-tk-turn');
  const companionNoteId = stableId('b2-tk-comp-note');
  const materialId = stableId('b2-tk-mat');
  const turnText = '请帮我把先画受力图再列式记成助记，顺便把 velocity 标成生词。';
  const mnemonicSlice = '先画受力图再列式';
  const mStart = turnText.indexOf(mnemonicSlice);
  const reqSlice = '请帮我把先画受力图再列式记成助记';
  const matText = 'Average velocity equals displacement divided by time.';
  const vStart = matText.indexOf('velocity');
  const turnMeta = {
    caseId: 'companion', parentId: null, answer: turnText, model: 'm',
    providerId: 'p', protocol: 'openai', baseUrl: 'http://localhost',
  };
  await seedStudioFacts(db, [
    [learnerTurnId, 'activity.studyTurn', { ...turnMeta, sessionId: learnerTurnId }, TEACH, { author: 'learner' }],
    [companionNoteId, 'activity.organizerNote',
      { title: '伴学草稿', markdown: mnemonicSlice, source: null }, TEACH, { author: 'companion' }],
    [materialId, 'activity.textMaterial', { title: '物理讲义', text: matText }, TEACH, { author: 'learner' }],
  ]);

  const tools = openTools(db, learnerTurnId);
  const prop = (args: Record<string, unknown>, step: number) => execTool(tools, 'propose_takeaway', args, step);
  await execTool(tools, 'open_learning', { refs: [fx.paperId, fx.attemptId, materialId] }, 1);
  const validQuote = {
    sourceId: learnerTurnId, sourceRev: 1, start: mStart, end: mStart + mnemonicSlice.length, excerpt: mnemonicSlice,
  };
  const validReq = { sourceId: learnerTurnId, sourceRev: 1, start: 0, end: reqSlice.length, excerpt: reqSlice };
  const baseTk = {
    paperId: fx.paperId, paperRev: fx.paperRev, attemptId: fx.attemptId, attemptRev: fx.attemptRev, itemId: 'q1',
  };

  for (const [step, quote, code] of [
    [2, { ...validQuote, sourceId: companionNoteId, start: 0, end: mnemonicSlice.length }, 'invalid_args'],
    [3, { ...validQuote, excerpt: '篡改后的口诀' }, 'invalid_args'],
    [4, { ...validQuote, sourceRev: 2 }, 'version_conflict'],
  ] as const) {
    expect(await prop({ kind: 'own_words_takeaway', ...baseTk, quote }, step))
      .toMatchObject({ ok: false, code, field: 'quote' });
  }

  const readOwn = () => readTakeawaySurface(db, {
    kind: 'own_words', paperId: fx.paperId, attemptId: fx.attemptId, itemId: 'q1',
  });
  const prop1 = await prop({
    kind: 'own_words_takeaway', ...baseTk, quote: validQuote, learnerRequested: true, requestQuote: validReq,
  }, 5);
  expect([prop1, await readOwn()]).toMatchObject([
    { ok: true, data: { status: 'proposed', autonomy: 'yellow', level: 2 } }, null,
  ]);
  await decideTakeawayProposal(db, prop1.data!.proposal_id as string, 'reject');
  expect(await readOwn()).toBeNull();

  const l1Mnem = await prop({
    kind: 'mnemonic', ...baseTk, quote: validQuote, learnerRequested: true, requestQuote: validReq,
  }, 6);
  const mnemRow = await db.query(
    'SELECT f.sticky, r.data FROM facts f JOIN fact_revs r ' +
      'ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev) WHERE f.id=$1',
    [l1Mnem.data!.takeawayId as string],
  );
  expect([l1Mnem, mnemRow.rows[0], await readOwn()]).toMatchObject([
    { ok: true, data: { status: 'saved', autonomy: 'green', level: 1, sticky: false } },
    { sticky: false, data: { sticky: false } }, { text: mnemonicSlice, sticky: false },
  ]);
  const cHoldId = await seedHold(db, 'b2-tk-hold-concept', fx.conceptId);
  expect(await readOwn()).toBeNull();
  await mutateFactAccess(db, cHoldId, { retract: true });
  await undoTakeawayAction(db, l1Mnem.data!.undo_token as string);
  expect(await readOwn()).toBeNull();
  await expect(undoTakeawayAction(db, stableId('arbitrary-cmd'))).rejects.toThrow();

  const propStale = await prop({ kind: 'own_words_takeaway', ...baseTk, quote: validQuote }, 15);
  await mutateFactAccess(db, factId(learnerTurnId), { purpose: STORE });
  await expect(decideTakeawayProposal(db, propStale.data!.proposal_id as string, 'accept'))
    .rejects.toMatchObject({ status: 409 });
  await mutateFactAccess(db, factId(learnerTurnId), { purpose: TEACH });
  await db.query(
    "UPDATE proposals SET input=jsonb_set(input, '{basis}', '[]'::jsonb) WHERE command_id=$1",
    [propStale.data!.proposal_id as string],
  );
  await expect(decideTakeawayProposal(db, propStale.data!.proposal_id as string, 'accept'))
    .rejects.toMatchObject({ status: 409 });
  const prop2 = await prop({ kind: 'own_words_takeaway', ...baseTk, quote: validQuote }, 7);
  await decideTakeawayProposal(db, prop2.data!.proposal_id as string, 'accept');
  expect(await readOwn()).toMatchObject({ text: mnemonicSlice, sticky: true });

  const turnOnlyId = stableId('b2-tk-turn-only');
  await seedStudioFacts(db, [[
    turnOnlyId, 'activity.studyTurn',
    { ...turnMeta, sessionId: turnOnlyId, turnOnly: true }, TEACH, { author: 'learner' },
  ]]);
  const turnOnlyTools = openTools(db, turnOnlyId);
  await execTool(turnOnlyTools, 'open_learning', { refs: [fx.paperId, fx.attemptId] }, 1);
  expect(await execTool(turnOnlyTools, 'propose_takeaway', {
    kind: 'own_words_takeaway', ...baseTk, quote: validQuote,
  }, 2)).toMatchObject({ ok: false, code: 'access_revoked' });

  const markArgs = {
    kind: 'vocab_mark', quote: validQuote, targetKind: 'material', materialId, materialRev: 1,
    language: 'en', region: 'passage', start: vStart, end: vStart + 'velocity'.length, head: 'velocity',
  };
  const l1Mark = await prop({ ...markArgs, learnerRequested: true, requestQuote: validReq }, 9);
  const markId = l1Mark.data!.markId as string;
  const practiceMarks = await studioHost(db).snapshot(tx => {
    const study = workbookStudyReaders(tx, storageRead(tx), vocabularyReader(tx, teachingRead(tx)));
    return readPracticeStudyMarks(tx, study, study.answer);
  });
  expect([
    await prop(markArgs, 8), l1Mark,
    await readTakeawaySurface(db, { kind: 'vocab_mark', markId }), practiceMarks.length,
  ]).toMatchObject([
    { ok: true, data: { status: 'proposed', autonomy: 'yellow', level: 2 } },
    { ok: true, data: { status: 'saved', autonomy: 'green', level: 1, purpose: 'storage' } },
    { id: markId, purpose: ['storage'] }, 0,
  ]);
  const matHoldId = await seedHold(db, 'b2-tk-hold-mat', materialId);
  expect([
    await readTakeawaySurface(db, { kind: 'vocab_mark', markId }),
    await readTakeawaySurface(db, { kind: 'vocab_mark' }),
  ]).toEqual([null, { entries: [], truncated: false }]);
  await mutateFactAccess(db, matHoldId, { retract: true });
  await undoTakeawayAction(db, l1Mark.data!.undo_token as string);
  expect(await readTakeawaySurface(db, { kind: 'vocab_mark', markId })).toBeNull();
});

studioPgTest('MAN-633 B2 manage_activity L1/L2/L3 分级、红灯禁直落与撤回原表面恢复闭环', async db => {
  const privateMat = stableId('b2-act-priv-mat');
  await seedStudioFacts(db, [[privateMat, 'activity.textMaterial', { title: '仅存储机密材料', text: '绝密内容' }, STORE]]);
  const tools = openTools(db, stableId('b2-act-turn'));
  const act = (args: Record<string, unknown>, step: number) => execTool(tools, 'manage_activity', args, step);
  const overloadBase = {
    action: 'report_overload', appliesToLearner: true, severity: 'overload',
    date: '2026-06-15', until: '2026-06-15', timeZone: 'UTC',
  };

  for (const [step, args, field, idKey] of [
    [1, { action: 'create_todo', title: '整理物理错题', date: '2026-06-16', learnerAuthorized: true }, 'tasks', 'taskId'],
    [2, { action: 'create_note', title: '受力分析笔记', markdown: '先画重力再画弹力', learnerAuthorized: true }, 'notes', 'noteId'],
    [3, { ...overloadBase, learnerAuthorized: true, sentence: '本周考试太多压力大' }, 'rules', 'ruleId'],
  ] as const) {
    const res = await act({ ...args }, step);
    expect([res, (await readActivitySurface(db))[field].some(x => x.id === res.data![idKey])])
      .toMatchObject([{ ok: true, data: { status: 'saved', autonomy: 'green', level: 1 } }, true]);
    await undoActivityAction(db, res.data!.undo_token as string);
    expect((await readActivitySurface(db))[field].some(x => x.id === res.data![idKey])).toBe(false);
  }
  await expect(undoActivityAction(db, stableId('arbitrary-act-cmd'))).rejects.toThrow();

  expect([
    await act({ action: 'create_note', title: '超长笔记', markdown: '字'.repeat(8001), learnerAuthorized: true }, 20),
    await act({ ...overloadBase, sentence: '未授权过载' }, 21),
    await act({ action: 'reconcile_schoolwork', topic: '力学作业', learnerAuthorized: false }, 4),
  ]).toMatchObject([
    { ok: false, code: 'invalid_args', field: 'markdown' },
    { ok: false, code: 'access_revoked', field: 'learnerAuthorized' },
    { ok: false, code: 'access_revoked' },
  ]);

  const [companion] = await loadStudioTestModules('companion');
  const care = openCarePause(db, companion);
  await care.pause('b2-act-care');
  expect(await act({ ...overloadBase, learnerAuthorized: true, sentence: '暂停期过载' }, 22))
    .toMatchObject({ ok: false, code: 'access_revoked' });
  await care.resume();

  const todoProp = await act({ action: 'create_todo', title: '复习动能定理', date: '2026-06-17' }, 5);
  expect([todoProp, (await readActivitySurface(db)).tasks.length])
    .toMatchObject([{ ok: true, data: { status: 'proposed', autonomy: 'yellow', level: 2 } }, 0]);
  await decideActivityProposal(db, todoProp.data!.proposal_id as string, 'accept');
  const savedTask = (await readActivitySurface(db)).tasks[0]!;
  const doneProp = await act(
    { action: 'complete_todo', taskId: savedTask.id, expectedRev: savedTask.rev, done: true }, 7,
  );
  expect([
    await act({ action: 'complete_todo', taskId: savedTask.id, expectedRev: savedTask.rev + 1, done: true }, 6),
    doneProp,
  ]).toMatchObject([
    { ok: false, code: 'version_conflict' },
    { ok: true, data: { status: 'proposed', autonomy: 'yellow', level: 2 } },
  ]);
  const missingRevProp = await act(
    { action: 'complete_todo', taskId: savedTask.id, expectedRev: savedTask.rev, done: true }, 25,
  );
  await db.query(
    "UPDATE proposals SET input=input - 'expectedRev' WHERE command_id=$1",
    [missingRevProp.data!.proposal_id as string],
  );
  await expect(decideActivityProposal(db, missingRevProp.data!.proposal_id as string, 'accept'))
    .rejects.toMatchObject({ status: 409 });
  await decideActivityProposal(db, doneProp.data!.proposal_id as string, 'accept');
  expect((await readActivitySurface(db)).tasks[0]!.done).toBe(true);

  const [examProp, goalProp, lockProp] = await Promise.all([
    act({ action: 'draft_exam', date: '2026-07-01', scope: ['力学'], title: '期末物理', learnerAuthorized: true }, 8),
    act({ action: 'draft_goal', goalText: '两周攻克动力学', learnerAuthorized: true }, 9),
    act({ action: 'draft_lock', date: '2026-06-18', activityId: savedTask.id, learnerAuthorized: true }, 10),
  ]);
  for (const p of [examProp, goalProp, lockProp]) {
    expect(p).toMatchObject({
      ok: true, data: { status: 'proposed', autonomy: 'red', level: 3, confirmationRequired: true },
    });
  }
  expect(await readActivitySurface(db)).toMatchObject({ rules: [], goal: { state: 'empty' } });

  await decideActivityProposal(db, examProp.data!.proposal_id as string, 'reject');
  await decideActivityProposal(db, goalProp.data!.proposal_id as string, 'accept', { confirmed: true });
  const lockHoldId = await seedHold(db, 'b2-act-hold-lock-target', savedTask.id);
  await expect(decideActivityProposal(db, lockProp.data!.proposal_id as string, 'accept', { confirmed: true }))
    .rejects.toMatchObject({ status: 409 });
  await mutateFactAccess(db, lockHoldId, { retract: true });
  await decideActivityProposal(db, lockProp.data!.proposal_id as string, 'accept', { confirmed: true });
  const afterConfirm = await readActivitySurface(db);
  expect([afterConfirm.goal, afterConfirm.rules.map(r => r.data.kind)])
    .toMatchObject([{ state: 'set', text: '两周攻克动力学' }, ['lock']]);

  const pubMat = factId(stableId('b2-act-pub-mat'));
  await seedStudioFacts(db, [[pubMat, 'activity.textMaterial', { title: '公开笔记源材料', text: '正文' }, TEACH]]);
  await execTool(tools, 'open_learning', { refs: [pubMat] }, 23);
  const srcNote = await act(
    { action: 'create_note', title: '带来源笔记', markdown: '要点', materialId: pubMat, learnerAuthorized: true }, 24,
  );
  expect([srcNote.ok, (await readActivitySurface(db)).notes.some(n => n.id === srcNote.data!.noteId)])
    .toEqual([true, true]);
  const matHoldId = await seedHold(db, 'b2-act-hold-pub-mat', pubMat);
  const afterMatHold = await readActivitySurface(db);
  expect(afterMatHold.notes.some(n => n.id === srcNote.data!.noteId)).toBe(false);
  expectNoLeaks(afterMatHold, ['公开笔记源材料']);
  await mutateFactAccess(db, matHoldId, { retract: true });

  await execTool(tools, 'open_learning', { refs: privateMat }, 11);
  const badNote = await act(
    { action: 'create_note', title: '引用测试', markdown: '测试', materialId: privateMat, learnerAuthorized: true }, 12,
  );
  expect(badNote.ok).toBe(false);
  expectNoLeaks(badNote, ['仅存储机密材料']);
});
