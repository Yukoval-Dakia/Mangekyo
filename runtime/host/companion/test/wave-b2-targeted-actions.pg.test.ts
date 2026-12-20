import { expect } from 'vitest';
import {
  acknowledgeStartedWork, factId, relayPending,
  type Db, type FactId, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { classroomFact } from '@mangekyo/module-activity/views/classroom-values';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { recordWorkbookCorrection } from '@mangekyo/module-activity/views/workbook-correction-values';
import { workbookPaper, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { structuredClaim } from '@mangekyo/module-companion/views/claim';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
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
import { openLearningTools } from '../learning-tools.ts';
import { decideTakeawayProposal, readTakeawaySurface, undoTakeawayAction } from '../takeaway-tools.ts';
import {
  issueTargetedAction, readSurfaceTargetedActions, readTargetedActionStatus, undoTargetedActionCandidate,
} from '../targeted-actions.ts';
import { openWorkspaceTools } from '../workspace-agent.ts';
import { readVerificationContext, seedVerification } from './fixtures/question-verification.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { checks, openInteraction } from './interactive-harness.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

const maySend = () => true;
const authorize = async () => {};

function openTools(db: Db, turn: string, extra?: Partial<Parameters<typeof openLearningTools>[0]>) {
  const workspace = openWorkspaceTools({ db, turn, prior: [], authorize, track() {}, maySend });
  return openLearningTools({
    db, turn, workspace, manageBeliefs: false, maySend, authorize, authorizeRemote: async () => true,
    track() {}, trackRetention() {}, readContext: async () => undefined, ...extra,
  });
}

async function execTool(
  tools: ReturnType<typeof openLearningTools>,
  name: Parameters<ReturnType<typeof openLearningTools>['execute']>[0],
  args: Record<string, unknown>,
  step: number,
) {
  const res = await tools.execute(name, args, {
    step, handles: {}, receiveImage: () => {}, priorRead: Promise.resolve(),
  });
  return res as { ok: boolean; data?: Record<string, unknown>; code?: string; field?: string };
}

async function seedBankQuestion(db: Db, id: FactId, title: string, prompt: string, answer: number) {
  const [content] = await loadStudioTestModules('content');
  const { send } = studioTestCommands(db, [content], 'b2-q', 'storage', { hooks: createStudioCommandHooks() });
  const asset = numericQuestion(title, prompt, 'ans', answer, [
    { id: 'solution', parentId: null, body: { kind: 'text', text: `PRIVATE_SPOILER_${answer}` } },
  ]);
  await send(saveQuestionCommand, id, { id, purpose: 'teaching', asset });
  const snap = await studioHost(db).snapshot(tx => storageRead(tx).fact(id, { mode: 'following' }));
  const ctx = await readVerificationContext(db, learner, id);
  const basis = {
    id, rev: snap.ref.rev, accessEpoch: snap.accessEpoch, recheck: ctx.recheck,
    methodVersion: questionVerificationMethodVersion,
  };
  const stepChecks = verificationSteps.map(({ stepKey }, idx) => ({
    invocationId: `${id}:${stepKey}`,
    execution: localVerificationExecution((idx + 1).toString(16)),
    result: { answerKey: String(answer), conditionKey: title, reasoning: 'PRIVATE', eligible: true },
  }));
  await seedVerification(
    db, learner, { id, rev: snap.ref.rev, accessEpoch: snap.accessEpoch, recheck: ctx.recheck },
    ctx.tick, 'content/question-verification', evaluateQuestionVerification(basis, stepChecks),
  );
  return { id, rev: snap.ref.rev, accessEpoch: snap.accessEpoch };
}

async function readEpoch(db: Db, id: FactId): Promise<{ rev: Revision; accessEpoch: Tick }> {
  const snap = await studioHost(db).snapshot(tx => storageRead(tx).fact(id, { mode: 'following' }));
  return { rev: snap.ref.rev, accessEpoch: snap.accessEpoch };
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
  const cUse = { id: conceptId, ...(await readEpoch(db, conceptId)) };
  const addEdge = (key: string, kind: string, from: object, to: object, variant?: object) =>
    sendContent(createKnowledgeEdgeCommand, key, {
      id: factId(stableId('b2-edge', key)), purpose: 'teaching',
      edge: {
        kind, from, to,
        sourceUses: [(from as { sourceUse: object }).sourceUse, (to as { sourceUse: object }).sourceUse],
        scope: 'motion', ...(variant ? { variant } : {}),
      },
    });
  const qNode = (q: typeof srcQ) => ({ kind: 'question', sourceUse: q });
  const cNode = { kind: 'concept', sourceUse: cUse };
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
  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, paperId, workbookPaperType, paperData, ['storage', 'teaching']);
  }));
  await sendActivity('activity.submitWorkbookAttempt', 'anchor-att', {
    id: attemptId,
    data: { paperId, requestId: 'b2-anchor-att', submittedAt: '2026-06-15T08:10:00.000Z', answers: { q1: '9' } },
  });
  await sendActivity('activity.setWorkspaceTeaching', 'grant-att', {
    id: attemptId, expectedRev: 1, enabled: true,
  });
  const pRef = await readEpoch(db, paperId);
  const aRef = await readEpoch(db, attemptId);
  return {
    srcQ, varQ, peerQ, conceptId, paperId, paperRev: pRef.rev, attemptId, attemptRev: aRef.rev,
    sendActivity, activity, assessment,
  };
}

studioPgTest('MAN-633 B2 靶向微卷/同构变式/靶向课堂严格分账、原表面回写与越权兜底', async db => {
  const fx = await seedTargetedFixture(db);
  const turn = stableId('b2-ta-turn');
  const tools = openTools(db, turn);
  const anchor = {
    paperId: fx.paperId, paperRev: fx.paperRev,
    attemptId: fx.attemptId, attemptRev: fx.attemptRev, itemId: 'q1',
  };

  // S11: must open BOTH paperId and attemptId (opening only one fails!).
  const unopened = await execTool(tools, 'prepare_targeted_action', { kind: 'micro_paper', anchor }, 1);
  expect(unopened).toMatchObject({ ok: false, code: 'evidence_not_opened' });
  await execTool(tools, 'open_learning', { refs: [fx.paperId] }, 20);
  expect(await execTool(tools, 'prepare_targeted_action', { kind: 'micro_paper', anchor }, 21))
    .toMatchObject({ ok: false, code: 'evidence_not_opened' });

  await execTool(tools, 'open_learning', { refs: [fx.paperId, fx.attemptId] }, 2);

  // S11: correct item cannot pose as a weak anchor.
  const okAttId = factId(stableId('b2-ok-att'));
  await fx.sendActivity('activity.submitWorkbookAttempt', 'ok-att', {
    id: okAttId,
    data: {
      paperId: fx.paperId, requestId: 'b2-ok-att',
      submittedAt: '2026-06-15T08:12:00.000Z', answers: { q1: '5' },
    },
  });
  await fx.sendActivity('activity.setWorkspaceTeaching', 'grant-ok-att', {
    id: okAttId, expectedRev: 1, enabled: true,
  });
  await execTool(tools, 'open_learning', { refs: [okAttId] }, 22);
  expect(await execTool(tools, 'prepare_targeted_action', {
    kind: 'micro_paper', anchor: { ...anchor, attemptId: okAttId, attemptRev: 2 },
  }, 23)).toMatchObject({ ok: false, code: 'invalid_args', field: 'anchor' });

  // C1: historical correction on anchor.attemptId BEFORE issuance must NOT trigger corrected!
  await fx.sendActivity(recordWorkbookCorrection, 'pre-issue-anchor-corr', {
    id: factId(stableId('b2-pre-corr')),
    data: {
      paperId: fx.paperId, attempt: { id: fx.attemptId, rev: fx.attemptRev }, itemId: 'q1',
      correctedAnswer: '5', note: '历史订正',
    },
  });

  // 1. Isomorphic variant picks unexposed variant; undo cleanly removes candidate before issue.
  const prepVar = await execTool(tools, 'prepare_targeted_action', { kind: 'isomorphic_variant', anchor }, 3);
  expect(prepVar.ok, JSON.stringify(prepVar)).toBe(true);
  expect((prepVar.data!.items as { questionId: string }[]).map(i => i.questionId)).toEqual([fx.varQ.id]);
  const undoVar = await undoTargetedActionCandidate(db, prepVar.data!.undo_token as string);
  expect(undoVar.state).toBe('done');
  expect(await readTargetedActionStatus(db, prepVar.data!.candidateId as string)).toBeNull();

  // 2. Prepare micro_paper candidate (2 items: peerQ + varQ): prepared=true, issued=false, zero spoilers, zero paper!
  const prepMicro = await execTool(tools, 'prepare_targeted_action', { kind: 'micro_paper', anchor, count: 2 }, 4);
  expect(prepMicro.ok, JSON.stringify(prepMicro)).toBe(true);
  expect(JSON.stringify(prepMicro.data)).not.toContain('PRIVATE_SPOILER');
  expect(prepMicro.data).toMatchObject({
    kind: 'micro_paper', stage: 'candidate', autonomy: 'yellow', level: 2, confirmationRequired: true,
    accounting: { prepared: true, issued: false, answered: false, graded: false, corrected: false },
  });
  const microId = prepMicro.data!.candidateId as string;
  const microRev = prepMicro.data!.rev as number;
  const papersBefore = await db.query("SELECT id FROM facts WHERE type='activity.workbookPaper'");
  expect(papersBefore.rows).toHaveLength(1);

  // 3. Learner issues candidate -> issued=true, real workbookPaper created.
  const issued = await issueTargetedAction(db, { candidateId: microId, expectedRev: microRev, requestId: 'issue-m1' });
  expect(issued.stage).toBe('issued');
  expect(issued.accounting).toEqual({
    prepared: true, issued: true, answered: false, graded: false, corrected: false,
  });
  expect(issued.issuance?.kind).toBe('paper');
  const issuedPaperId = issued.issuance!.kind === 'paper' ? issued.issuance!.paperId : '';

  // 4. Submit -> answered (graded=false); formal grade -> graded (graded=true); correction -> corrected!
  const bankAns = (v: number) => JSON.stringify([
    { slotId: 'answer', path: '', value: { kind: 'numeric', value: v, unit: null } },
  ]);
  const issuedAttemptId = factId(stableId('b2-issued-att'));
  await fx.sendActivity('activity.submitWorkbookAttempt', 'issued-att', {
    id: issuedAttemptId,
    data: {
      paperId: issuedPaperId, requestId: 'b2-issued-att',
      submittedAt: '2026-06-15T09:00:00.000Z', answers: { q1: bankAns(999), q2: bankAns(999) },
    },
  });
  const afterAttempt = await readTargetedActionStatus(db, microId);
  expect(afterAttempt?.stage).toBe('answered');
  expect(afterAttempt?.accounting).toEqual({
    prepared: true, issued: true, answered: true, graded: false, corrected: false,
  });
  await relayPending(db, async (_, intent) => {
    const ref = await acknowledgeStartedWork(db, intent, 'pending');
    if (ref) await fx.assessment.execute(ref);
  }, 'pending');
  const afterGrade = await readTargetedActionStatus(db, microId);
  expect(afterGrade?.stage).toBe('graded');
  expect(afterGrade?.accounting).toEqual({
    prepared: true, issued: true, answered: true, graded: true, corrected: false,
  });
  const issuedAttRef = await readEpoch(db, issuedAttemptId);
  await fx.sendActivity(recordWorkbookCorrection, 'issued-corr', {
    id: factId(stableId('b2-issued-corr')),
    data: {
      paperId: issuedPaperId, attempt: { id: issuedAttemptId, rev: issuedAttRef.rev }, itemId: 'q1',
      correctedAnswer: bankAns(5), note: '重算通过',
    },
  });
  const afterCorr = await readTargetedActionStatus(db, microId);
  expect(afterCorr?.stage).toBe('corrected');
  expect(afterCorr?.accounting).toEqual({
    prepared: true, issued: true, answered: true, graded: true, corrected: true,
  });
  const surfaceRows = await readSurfaceTargetedActions(db, {
    kind: 'paper', id: fx.paperId, rev: fx.paperRev, itemId: 'q1',
  });
  expect(surfaceRows.items.some(r => r.candidateId === microId && r.stage === 'corrected')).toBe(true);
  expect(surfaceRows.truncated).toBe(false);

  // S1: exposed questions rejected by both isomorphic_variant and micro_paper (including candidateQuestionIds!).
  const noVariant = await execTool(tools, 'prepare_targeted_action', { kind: 'isomorphic_variant', anchor }, 5);
  expect(noVariant).toMatchObject({ ok: false, code: 'not_found' });
  expect(await execTool(tools, 'prepare_targeted_action', { kind: 'micro_paper', anchor }, 24))
    .toMatchObject({ ok: false, code: 'not_found' });
  expect(await execTool(tools, 'prepare_targeted_action', {
    kind: 'micro_paper', anchor, candidateQuestionIds: [fx.peerQ.id],
  }, 25)).toMatchObject({ ok: false, code: 'not_found' });

  // C2: Material-anchored targeted classroom persists currentObject (kind=material) & prepRationale!
  const matId = factId(stableId('b2-cls-mat'));
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, matId, 'activity.textMaterial', {
      title: '运动学讲义', text: '匀速直线运动满足 s = v * t。',
    }, ['storage', 'teaching']),
  ));
  await execTool(tools, 'open_learning', { refs: [matId] }, 26);
  const prepRoom = await execTool(tools, 'prepare_targeted_action', {
    kind: 'targeted_classroom',
    anchor: { ...anchor, surfaceKind: 'material', surfaceId: matId, surfaceRev: 1 },
    minutes: 15, topic: '速度薄弱题位靶向课', rationale: '从速度定义切入纠偏',
  }, 6);
  expect(prepRoom.ok, JSON.stringify(prepRoom)).toBe(true);
  const roomIssued = await issueTargetedAction(db, {
    candidateId: prepRoom.data!.candidateId as string, expectedRev: prepRoom.data!.rev as number,
    requestId: 'issue-room-1',
  });
  expect(roomIssued.stage).toBe('issued');
  expect(roomIssued.accounting.corrected).toBe(false);
  expect(roomIssued.issuance?.kind).toBe('classroom');
  if (roomIssued.issuance?.kind === 'classroom') {
    const { classroomId, sessionId } = roomIssued.issuance;
    const saved = await studioHost(db).snapshot(async tx => ({
      room: classroomFact((await teachingRead(tx).fact(classroomId, { mode: 'following' })).value),
      turn: studyTurn((await teachingRead(tx).fact(sessionId, { mode: 'following' })).value),
    }));
    expect(saved.room.prepRationale).toBe('从速度定义切入纠偏');
    expect(saved.room.currentObject).toEqual({ kind: 'material', id: matId, rev: 1 });
    expect(saved.turn.currentObject).toMatchObject({ kind: 'material', id: matId, rev: 1 });
  }

  // S10: undoTargetedActionCandidate rejects arbitrary non-whitelist commandId and already-issued candidate.
  await expect(undoTargetedActionCandidate(db, stableId('not-a-targeted-cmd'))).rejects.toThrow();
  await expect(undoTargetedActionCandidate(db, prepRoom.data!.undo_token as string)).rejects.toThrow();

  // S2 + S3: offering-scoped refusal (empty targetIds) & sealed assessment block issue/prepare!
  const prepRefTest = await execTool(tools, 'prepare_targeted_action', {
    kind: 'targeted_classroom', anchor, minutes: 10, topic: '待验拒绝与封卷',
  }, 27);
  expect(prepRefTest.ok).toBe(true);
  const offRefId = factId(stableId('b2-offering-refusal'));
  const offGoalId = factId(stableId('b2-ref-goal'));
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, offRefId, 'companion.claim', structuredClaim({
      action: 'remember', origin: 'learner', category: 'refusal', authority: 'directive',
      text: '别再推该知识点练习', scope: { kind: 'general' }, valid_until: null, supersedes: null,
      refusal: {
        goal: offGoalId,
        intent_key: stableId('offering-intent', fx.conceptId, 'practice'),
        reopen_condition: { kind: 'learner_request' },
      },
      evidence_refs: [],
    }), ['storage', 'teaching']),
  ));
  expect(await execTool(tools, 'prepare_targeted_action', {
    kind: 'targeted_classroom', anchor, minutes: 10, topic: '应被offering拒绝拦截',
  }, 28)).toMatchObject({ ok: false, code: 'access_revoked' });
  await expect(issueTargetedAction(db, {
    candidateId: prepRefTest.data!.candidateId as string, expectedRev: prepRefTest.data!.rev as number,
    requestId: 'issue-refused',
  })).rejects.toThrow(/拒绝/);
  await mutateFactAccess(db, offRefId, { retract: true });
  // S3: unsubmitted retention posttest on anchor paper seals issueTargetedAction!
  const sealId = factId(stableId('b2-seal-ret'));
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, sealId, 'activity.retentionPosttest', { paper: { id: fx.paperId } }, ['storage']),
  ));
  await expect(issueTargetedAction(db, {
    candidateId: prepRefTest.data!.candidateId as string, expectedRev: prepRefTest.data!.rev as number,
    requestId: 'issue-sealed',
  })).rejects.toThrow(/封闭测评/);
  await mutateFactAccess(db, sealId, { retract: true });

  // C1: version drift on issuedPaper invalidates issuedValid.
  await fx.sendActivity('activity.setWorkspaceTeaching', 'drift-issued-paper', {
    id: issuedPaperId, expectedRev: 1, enabled: true,
  });
  expect((await readTargetedActionStatus(db, microId))?.accounting.issued).toBe(false);

  // C6: surface listing propagates truncated when limit exceeded.
  expect((await readSurfaceTargetedActions(db, { kind: 'paper', id: fx.paperId }, 1)).truncated).toBe(true);

  // 6. Version drift, carePause, memoryHold (zero leakage of ID/count/backlink).
  const staleVer = await execTool(tools, 'prepare_targeted_action', {
    kind: 'micro_paper', anchor: { ...anchor, paperRev: fx.paperRev + 1 },
  }, 7);
  expect(staleVer).toMatchObject({ ok: false, code: 'version_conflict' });

  const [companion] = await loadStudioTestModules('companion');
  const care = openCarePause(db, companion);
  await care.pause('b2-care-pause');
  expect(await execTool(tools, 'prepare_targeted_action', { kind: 'micro_paper', anchor }, 8))
    .toMatchObject({ ok: false, code: 'access_revoked' });
  await care.resume();

  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(
      tx, tick, stableId('b2-hold-paper'), memoryHoldType, { target: fx.paperId, held: true }, ['storage'],
    ),
  ));
  expect(await execTool(tools, 'prepare_targeted_action', { kind: 'micro_paper', anchor }, 9))
    .toMatchObject({ ok: false, code: 'access_revoked' });
  expect(await readTargetedActionStatus(db, microId)).toBeNull();
  expect(await readSurfaceTargetedActions(db, { kind: 'paper', id: fx.paperId }))
    .toEqual({ items: [], truncated: false });
});

studioPgTest('MAN-633 B2 ask_learner 轻量单选与带单位数值检查点，跳过/停问/恢复严格幂等零重复记分', async db => {
  const conceptId = factId(stableId('b2-ask-concept'));
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, conceptId, 'content.asset', {
      kind: 'concept', title: '匀速运动', blocks: [],
    }, ['storage', 'teaching']),
  ));
  let askMode: 'single_choice' | 'numeric_with_unit' | 'stop' = 'single_choice';
  await using interaction = await openInteraction(db, round => {
    if (round % 2 === 1) return `已收到回复-${askMode}`;
    if (askMode === 'single_choice') {
      return {
        kind: 'single_choice', prompt: '速度单位正确的是哪项？',
        options: [{ id: 'a', label: 'm/s' }, { id: 'b', label: 'm·s' }],
        intent: 'micro_check', expectedOptionId: 'a', conceptIds: [conceptId],
      };
    }
    if (askMode === 'numeric_with_unit') {
      return {
        kind: 'numeric_with_unit', prompt: '2 秒走 10 米，求速度。',
        unit: 'm/s', acceptedUnits: ['m/s'], expectedValue: 5, tolerance: 0.1,
        intent: 'micro_check', conceptIds: [conceptId],
      };
    }
    return {
      kind: 'single_choice', prompt: '继续检查吗？',
      options: [{ id: 'y', label: '是' }, { id: 'n', label: '否' }],
      intent: 'micro_check', skippable: false, expectedOptionId: 'y', conceptIds: [conceptId],
    };
  });
  const { start, respond, runWorker, canAsk } = interaction;
  const pendingCheckId = (turnId: string) => studioHost(db).snapshot(tx => currentPrompt(tx, turnId));

  // 1. single_choice + idempotent replay + conflict on mutated payload + single cognition score.
  const s1 = await start('b2-sc-req', '出一道单选题');
  const p1 = (await pendingCheckId(s1))!;
  expect(p1, JSON.stringify([...interaction.results.entries()])).toBeTruthy();
  const scAns = {
    requestId: 'req-sc-idem-1',
    answers: [{ slotId: 'choice', path: '', value: { kind: 'structured', value: { kind: 'selection', ids: ['a'] } } }],
  };
  expect(await respond(p1.checkId, scAns)).toMatchObject({ status: 202, body: { accepted: true } });
  expect(await respond(p1.checkId, scAns)).toMatchObject({ status: 202, body: { accepted: true, duplicate: true } });
  // S9: replay rejects unknown extra fields (400) and unauthorized cross-session replay (409)!
  expect((await respond(p1.checkId, { ...scAns, evilExtra: 1 })).status).toBe(400);
  await expect(respondToInteraction(
    db, interaction.activity, p1.checkId, scAns, async () => {}, async () => false,
  )).rejects.toMatchObject({ status: 409 });
  expect((await respond(p1.checkId, {
    requestId: 'req-sc-idem-1',
    answers: [{ slotId: 'choice', path: '', value: { kind: 'structured', value: { kind: 'selection', ids: ['b'] } } }],
  })).status).toBe(409);
  await runWorker();
  expect((await checks(db)).rows).toHaveLength(1);
  expect(await readCognitionEvents(db)).toHaveLength(1);

  // 2. numeric_with_unit + tolerance + C8 concurrent same checkId+requestId race!
  askMode = 'numeric_with_unit';
  const s2 = await start('b2-nu-req', '出一道带单位数值题');
  const p2 = (await pendingCheckId(s2))!;
  const nuAns = {
    requestId: 'req-nu-idem-1',
    answers: [{ slotId: 'answer', path: '', value: { kind: 'numeric', value: 5.05, unit: 'm/s' } }],
  };
  const [r2a, r2b] = await Promise.all([respond(p2.checkId, nuAns), respond(p2.checkId, nuAns)]);
  expect([r2a.status, r2b.status]).toEqual([202, 202]);
  const dups = [r2a.body, r2b.body].map(b => (b as Record<string, unknown>).duplicate === true).sort();
  expect(dups).toEqual([false, true]);
  await runWorker();
  expect((await checks(db)).rows).toHaveLength(2);
  expect(await readCognitionEvents(db)).toHaveLength(2);

  // 3. skippable=false blocks skip, allows stop; stop closes questioning, is idempotent, zero cognition score!
  askMode = 'stop';
  const s3 = await start('b2-stop-req', '测试停问');
  const p3 = (await pendingCheckId(s3))!;
  expect((await respond(p3.checkId, { skipped: true })).status).toBe(400);
  expect(await respond(p3.checkId, { requestId: 'req-stop-1', stopped: true }))
    .toMatchObject({ status: 202, body: { accepted: true } });
  expect(await respond(p3.checkId, { requestId: 'req-stop-1', stopped: true }))
    .toMatchObject({ status: 202, body: { accepted: true, duplicate: true } });
  await runWorker();
  expect(canAsk.at(-1)).toBe(false);
  expect((await checks(db)).rows).toHaveLength(3);
  expect(await readCognitionEvents(db)).toHaveLength(2);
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

  await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, learnerTurnId, 'activity.studyTurn', {
      caseId: 'companion', sessionId: learnerTurnId, parentId: null, answer: turnText,
      model: 'm', providerId: 'p', protocol: 'openai', baseUrl: 'http://localhost',
    }, ['storage', 'teaching'], { author: 'learner' });
    await seedStudioFact(tx, tick, companionNoteId, 'activity.organizerNote', {
      title: '伴学草稿', markdown: mnemonicSlice, source: null,
    }, ['storage', 'teaching'], { author: 'companion' });
    await seedStudioFact(tx, tick, materialId, 'activity.textMaterial', {
      title: '物理讲义', text: matText,
    }, ['storage', 'teaching'], { author: 'learner' });
  }));

  const tools = openTools(db, learnerTurnId);
  await execTool(tools, 'open_learning', { refs: [fx.paperId, fx.attemptId, materialId] }, 1);
  const validQuote = {
    sourceId: learnerTurnId, sourceRev: 1, start: mStart, end: mStart + mnemonicSlice.length, excerpt: mnemonicSlice,
  };
  const validReq = { sourceId: learnerTurnId, sourceRev: 1, start: 0, end: reqSlice.length, excerpt: reqSlice };
  const baseTk = {
    paperId: fx.paperId, paperRev: fx.paperRev, attemptId: fx.attemptId, attemptRev: fx.attemptRev, itemId: 'q1',
  };

  // Reject companion-authored quote, mismatched slice, and stale rev -> zero writes!
  expect(await execTool(tools, 'propose_takeaway', {
    kind: 'own_words_takeaway', ...baseTk,
    quote: { sourceId: companionNoteId, sourceRev: 1, start: 0, end: mnemonicSlice.length, excerpt: mnemonicSlice },
  }, 2)).toMatchObject({ ok: false, code: 'invalid_args', field: 'quote' });
  expect(await execTool(tools, 'propose_takeaway', {
    kind: 'own_words_takeaway', ...baseTk,
    quote: { ...validQuote, excerpt: '篡改后的口诀' },
  }, 3)).toMatchObject({ ok: false, code: 'invalid_args', field: 'quote' });
  expect(await execTool(tools, 'propose_takeaway', {
    kind: 'own_words_takeaway', ...baseTk, quote: { ...validQuote, sourceRev: 2 },
  }, 4)).toMatchObject({ ok: false, code: 'version_conflict', field: 'quote' });

  const readOwn = () => readTakeawaySurface(db, {
    kind: 'own_words', paperId: fx.paperId, attemptId: fx.attemptId, itemId: 'q1',
  });
  // Proactive own_words_takeaway -> ALWAYS Yellow L2; reject -> zero write; accept -> reads back on surface!
  const prop1 = await execTool(tools, 'propose_takeaway', {
    kind: 'own_words_takeaway', ...baseTk, quote: validQuote, learnerRequested: true, requestQuote: validReq,
  }, 5);
  expect(prop1, JSON.stringify(prop1)).toMatchObject({
    ok: true, data: { status: 'proposed', autonomy: 'yellow', level: 2 },
  });
  expect(await readOwn()).toBeNull();
  await decideTakeawayProposal(db, prop1.data!.proposal_id as string, 'reject');
  expect(await readOwn()).toBeNull();

  // C5: Explicit learner-requested mnemonic -> Green L1 with sticky=false in BOTH kernel & data -> undo restores!
  const l1Mnem = await execTool(tools, 'propose_takeaway', {
    kind: 'mnemonic', ...baseTk, quote: validQuote, learnerRequested: true, requestQuote: validReq,
  }, 6);
  expect(l1Mnem).toMatchObject({ ok: true, data: { status: 'saved', autonomy: 'green', level: 1, sticky: false } });
  const mnemRow = await db.query(
    'SELECT f.sticky, r.data FROM facts f JOIN fact_revs r ' +
      'ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev) WHERE f.id=$1',
    [l1Mnem.data!.takeawayId as string],
  );
  expect(mnemRow.rows[0]).toMatchObject({ sticky: false, data: { sticky: false } });
  expect(await readOwn()).toMatchObject({ text: mnemonicSlice, sticky: false });
  // S6: memoryHold on concept hides own_words takeaway on surface!
  const cHoldId = factId(stableId('b2-tk-hold-concept'));
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, cHoldId, memoryHoldType, { target: fx.conceptId, held: true }, ['storage']),
  ));
  expect(await readOwn()).toBeNull();
  await mutateFactAccess(db, cHoldId, { retract: true });
  await undoTakeawayAction(db, l1Mnem.data!.undo_token as string);
  expect(await readOwn()).toBeNull();
  // S10: undoTakeawayAction rejects arbitrary non-whitelist commandId.
  await expect(undoTakeawayAction(db, stableId('arbitrary-cmd'))).rejects.toThrow();

  // Accept Yellow L2 own_words_takeaway -> reads back on original surface; S4: revoked quote teaching blocks accept!
  const propStale = await execTool(tools, 'propose_takeaway', {
    kind: 'own_words_takeaway', ...baseTk, quote: validQuote,
  }, 15);
  await mutateFactAccess(db, factId(learnerTurnId), { purpose: ['storage'] });
  await expect(decideTakeawayProposal(db, propStale.data!.proposal_id as string, 'accept'))
    .rejects.toMatchObject({ status: 409 });
  await mutateFactAccess(db, factId(learnerTurnId), { purpose: ['storage', 'teaching'] });
  // S4: malformed/missing basis on proposal fails closed with 409!
  await db.query(
    "UPDATE proposals SET input=jsonb_set(input, '{basis}', '[]'::jsonb) WHERE command_id=$1",
    [propStale.data!.proposal_id as string],
  );
  await expect(decideTakeawayProposal(db, propStale.data!.proposal_id as string, 'accept'))
    .rejects.toMatchObject({ status: 409 });
  const prop2 = await execTool(tools, 'propose_takeaway', {
    kind: 'own_words_takeaway', ...baseTk, quote: validQuote,
  }, 7);
  await decideTakeawayProposal(db, prop2.data!.proposal_id as string, 'accept');
  expect(await readOwn()).toMatchObject({ text: mnemonicSlice, sticky: true });

  // Turn-only turn refused for persistence with zero writes.
  const turnOnlyId = stableId('b2-tk-turn-only');
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, turnOnlyId, 'activity.studyTurn', {
      caseId: 'companion', sessionId: turnOnlyId, parentId: null, answer: turnText, turnOnly: true,
      model: 'm', providerId: 'p', protocol: 'openai', baseUrl: 'http://localhost',
    }, ['storage', 'teaching'], { author: 'learner' }),
  ));
  const turnOnlyTools = openTools(db, turnOnlyId);
  await execTool(turnOnlyTools, 'open_learning', { refs: [fx.paperId, fx.attemptId] }, 1);
  expect(await execTool(turnOnlyTools, 'propose_takeaway', {
    kind: 'own_words_takeaway', ...baseTk, quote: validQuote,
  }, 2)).toMatchObject({ ok: false, code: 'access_revoked' });

  // Proactive vocab_mark -> Yellow L2; explicit learner-requested vocab_mark -> Green L1 + undo restores surface!
  const markArgs = {
    kind: 'vocab_mark', quote: validQuote, targetKind: 'material', materialId, materialRev: 1,
    language: 'en', region: 'passage', start: vStart, end: vStart + 'velocity'.length, head: 'velocity',
  };
  const proMark = await execTool(tools, 'propose_takeaway', markArgs, 8);
  expect(proMark).toMatchObject({ ok: true, data: { status: 'proposed', autonomy: 'yellow', level: 2 } });
  const l1Mark = await execTool(tools, 'propose_takeaway', {
    ...markArgs, learnerRequested: true, requestQuote: validReq,
  }, 9);
  expect(l1Mark).toMatchObject({
    ok: true, data: { status: 'saved', autonomy: 'green', level: 1, purpose: 'storage' },
  });
  const markId = l1Mark.data!.markId as string;
  // C5: L1 vocab_mark has purpose=['storage'], reads back on surface, and does NOT enter teaching practice marks!
  expect(await readTakeawaySurface(db, { kind: 'vocab_mark', markId }))
    .toMatchObject({ id: markId, purpose: ['storage'] });
  const practiceMarks = await studioHost(db).snapshot(tx => {
    const study = workbookStudyReaders(tx, storageRead(tx), vocabularyReader(tx, teachingRead(tx)));
    return readPracticeStudyMarks(tx, study, study.answer);
  });
  expect(practiceMarks).toHaveLength(0);
  // S6: memoryHold on materialId hides vocab_mark completely (no title/text/sentence)!
  const matHoldId = factId(stableId('b2-tk-hold-mat'));
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, matHoldId, memoryHoldType, { target: materialId, held: true }, ['storage']),
  ));
  expect(await readTakeawaySurface(db, { kind: 'vocab_mark', markId })).toBeNull();
  expect(await readTakeawaySurface(db, { kind: 'vocab_mark' })).toEqual({ entries: [], truncated: false });
  await mutateFactAccess(db, matHoldId, { retract: true });
  await undoTakeawayAction(db, l1Mark.data!.undo_token as string);
  expect(await readTakeawaySurface(db, { kind: 'vocab_mark', markId })).toBeNull();
});

studioPgTest('MAN-633 B2 manage_activity L1/L2/L3 分级、红灯禁直落与撤回原表面恢复闭环', async db => {
  const turn = stableId('b2-act-turn');
  const privateMat = stableId('b2-act-priv-mat');
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, privateMat, 'activity.textMaterial', {
      title: '仅存储机密材料', text: '绝密内容',
    }, ['storage']),
  ));
  const tools = openTools(db, turn);

  // 1. L1 create_todo + create_note + report_overload -> real receipts & undo_token -> undo restores surface!
  const todo = await execTool(tools, 'manage_activity', {
    action: 'create_todo', title: '整理物理错题', date: '2026-06-16', learnerAuthorized: true,
  }, 1);
  expect(todo).toMatchObject({ ok: true, data: { status: 'saved', autonomy: 'green', level: 1 } });
  expect((await readActivitySurface(db)).tasks.some(t => t.id === todo.data!.taskId)).toBe(true);
  await undoActivityAction(db, todo.data!.undo_token as string);
  expect((await readActivitySurface(db)).tasks.some(t => t.id === todo.data!.taskId)).toBe(false);

  const note = await execTool(tools, 'manage_activity', {
    action: 'create_note', title: '受力分析笔记', markdown: '先画重力再画弹力', learnerAuthorized: true,
  }, 2);
  expect(note).toMatchObject({ ok: true, data: { status: 'saved', autonomy: 'green', level: 1 } });
  expect((await readActivitySurface(db)).notes.some(n => n.id === note.data!.noteId)).toBe(true);
  await undoActivityAction(db, note.data!.undo_token as string);
  expect((await readActivitySurface(db)).notes.some(n => n.id === note.data!.noteId)).toBe(false);

  // C7: create_note rejects markdown > 8000 chars before hitting command layer.
  expect(await execTool(tools, 'manage_activity', {
    action: 'create_note', title: '超长笔记', markdown: '字'.repeat(8001), learnerAuthorized: true,
  }, 20)).toMatchObject({ ok: false, code: 'invalid_args', field: 'markdown' });

  // S5: report_overload / reconcile_schoolwork require learnerAuthorized=true and enforce carePause/turn_only!
  expect(await execTool(tools, 'manage_activity', {
    action: 'report_overload', appliesToLearner: true, severity: 'overload',
    sentence: '未授权过载', date: '2026-06-15', until: '2026-06-15', timeZone: 'UTC',
  }, 21)).toMatchObject({ ok: false, code: 'access_revoked', field: 'learnerAuthorized' });
  const storm = await execTool(tools, 'manage_activity', {
    action: 'report_overload', appliesToLearner: true, severity: 'overload', learnerAuthorized: true,
    sentence: '本周考试太多压力大', date: '2026-06-15', until: '2026-06-15', timeZone: 'UTC',
  }, 3);
  expect(storm).toMatchObject({ ok: true, data: { status: 'saved', autonomy: 'green', level: 1 } });
  expect((await readActivitySurface(db)).rules.some(r => r.id === storm.data!.ruleId)).toBe(true);
  await undoActivityAction(db, storm.data!.undo_token as string);
  expect((await readActivitySurface(db)).rules.some(r => r.id === storm.data!.ruleId)).toBe(false);
  // S10: undoActivityAction rejects arbitrary non-whitelist commandId.
  await expect(undoActivityAction(db, stableId('arbitrary-act-cmd'))).rejects.toThrow();

  const [companion] = await loadStudioTestModules('companion');
  const care = openCarePause(db, companion);
  await care.pause('b2-act-care');
  expect(await execTool(tools, 'manage_activity', {
    action: 'report_overload', appliesToLearner: true, severity: 'overload', learnerAuthorized: true,
    sentence: '暂停期过载', date: '2026-06-15', until: '2026-06-15', timeZone: 'UTC',
  }, 22)).toMatchObject({ ok: false, code: 'access_revoked' });
  await care.resume();

  expect(await execTool(tools, 'manage_activity', {
    action: 'reconcile_schoolwork', topic: '力学作业', learnerAuthorized: false,
  }, 4)).toMatchObject({ ok: false, code: 'access_revoked' });

  // 2. Unauthorized create_todo -> Yellow L2; complete_todo -> Yellow L2 with expectedRev check.
  const todoProp = await execTool(tools, 'manage_activity', {
    action: 'create_todo', title: '复习动能定理', date: '2026-06-17',
  }, 5);
  expect(todoProp).toMatchObject({ ok: true, data: { status: 'proposed', autonomy: 'yellow', level: 2 } });
  expect((await readActivitySurface(db)).tasks).toHaveLength(0);
  await decideActivityProposal(db, todoProp.data!.proposal_id as string, 'accept');
  const savedTask = (await readActivitySurface(db)).tasks[0]!;
  expect(await execTool(tools, 'manage_activity', {
    action: 'complete_todo', taskId: savedTask.id, expectedRev: savedTask.rev + 1, done: true,
  }, 6)).toMatchObject({ ok: false, code: 'version_conflict' });
  const doneProp = await execTool(tools, 'manage_activity', {
    action: 'complete_todo', taskId: savedTask.id, expectedRev: savedTask.rev, done: true,
  }, 7);
  expect(doneProp).toMatchObject({ ok: true, data: { status: 'proposed', autonomy: 'yellow', level: 2 } });
  // S7: modifying proposal missing expectedRev fails closed with 409!
  const missingRevProp = await execTool(tools, 'manage_activity', {
    action: 'complete_todo', taskId: savedTask.id, expectedRev: savedTask.rev, done: true,
  }, 25);
  await db.query(
    "UPDATE proposals SET input=input - 'expectedRev' WHERE command_id=$1",
    [missingRevProp.data!.proposal_id as string],
  );
  await expect(decideActivityProposal(db, missingRevProp.data!.proposal_id as string, 'accept'))
    .rejects.toMatchObject({ status: 409 });
  await decideActivityProposal(db, doneProp.data!.proposal_id as string, 'accept');
  expect((await readActivitySurface(db)).tasks[0]!.done).toBe(true);

  // 3. Red L3: exam date, learning goal, locked task ALWAYS draft only even if learnerAuthorized=true!
  const examProp = await execTool(tools, 'manage_activity', {
    action: 'draft_exam', date: '2026-07-01', scope: ['力学'], title: '期末物理', learnerAuthorized: true,
  }, 8);
  expect(examProp).toMatchObject({
    ok: true, data: { status: 'proposed', autonomy: 'red', level: 3, confirmationRequired: true },
  });
  const goalProp = await execTool(tools, 'manage_activity', {
    action: 'draft_goal', goalText: '两周攻克动力学', learnerAuthorized: true,
  }, 9);
  expect(goalProp).toMatchObject({
    ok: true, data: { status: 'proposed', autonomy: 'red', level: 3, confirmationRequired: true },
  });
  const lockProp = await execTool(tools, 'manage_activity', {
    action: 'draft_lock', date: '2026-06-18', activityId: savedTask.id, learnerAuthorized: true,
  }, 10);
  expect(lockProp).toMatchObject({
    ok: true, data: { status: 'proposed', autonomy: 'red', level: 3, confirmationRequired: true },
  });
  // Before confirmation: zero writes!
  const beforeConfirm = await readActivitySurface(db);
  expect(beforeConfirm.rules).toHaveLength(0);
  expect(beforeConfirm.goal).toEqual({ state: 'empty' });

  // Reject exam -> zero write; S7: memoryHold on nested data.activityId blocks lock adoption!
  await decideActivityProposal(db, examProp.data!.proposal_id as string, 'reject');
  await decideActivityProposal(db, goalProp.data!.proposal_id as string, 'accept', { confirmed: true });
  const lockHoldId = factId(stableId('b2-act-hold-lock-target'));
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, lockHoldId, memoryHoldType, { target: savedTask.id, held: true }, ['storage']),
  ));
  await expect(decideActivityProposal(db, lockProp.data!.proposal_id as string, 'accept', { confirmed: true }))
    .rejects.toMatchObject({ status: 409 });
  await mutateFactAccess(db, lockHoldId, { retract: true });
  await decideActivityProposal(db, lockProp.data!.proposal_id as string, 'accept', { confirmed: true });
  const afterConfirm = await readActivitySurface(db);
  expect(afterConfirm.goal).toMatchObject({ state: 'set', text: '两周攻克动力学' });
  expect(afterConfirm.rules.map(r => r.data.kind)).toEqual(['lock']);

  // S12 + C6: readActivitySurface hides notes whose source.id is held and propagates truncated!
  const pubMat = factId(stableId('b2-act-pub-mat'));
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, pubMat, 'activity.textMaterial', {
      title: '公开笔记源材料', text: '正文',
    }, ['storage', 'teaching']),
  ));
  await execTool(tools, 'open_learning', { refs: [pubMat] }, 23);
  const srcNote = await execTool(tools, 'manage_activity', {
    action: 'create_note', title: '带来源笔记', markdown: '要点', materialId: pubMat, learnerAuthorized: true,
  }, 24);
  expect(srcNote.ok).toBe(true);
  expect((await readActivitySurface(db)).notes.some(n => n.id === srcNote.data!.noteId)).toBe(true);
  const matHoldId = factId(stableId('b2-act-hold-pub-mat'));
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, matHoldId, memoryHoldType, { target: pubMat, held: true }, ['storage']),
  ));
  const afterMatHold = await readActivitySurface(db);
  expect(afterMatHold.notes.some(n => n.id === srcNote.data!.noteId)).toBe(false);
  expect(JSON.stringify(afterMatHold)).not.toContain('公开笔记源材料');
  await mutateFactAccess(db, matHoldId, { retract: true });

  // Storage-only material refused on create_note without leaking title!
  await execTool(tools, 'open_learning', { refs: privateMat }, 11);
  const badNote = await execTool(tools, 'manage_activity', {
    action: 'create_note', title: '引用测试', markdown: '测试', materialId: privateMat, learnerAuthorized: true,
  }, 12);
  expect(badNote.ok).toBe(false);
  expect(JSON.stringify(badNote)).not.toContain('仅存储机密材料');
});
