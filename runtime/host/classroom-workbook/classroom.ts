import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { syncTeachingGraph } from '../knowledge/teaching-cascade.ts';
import { guidedFailure } from '@mangekyo/executor-agent-platform';
import { allowedConcepts, bindLessonConcepts, pageConcepts } from '../knowledge/classroom-concepts.ts';
import { readExampleContrasts } from '../knowledge/example-contrast.ts';
import { inspectQuestion } from '../knowledge/iqdb-read.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { openKnowledgeEdge, resolveSource, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { readCuriosity } from '../knowledge/curiosity.ts';
import { withTurnHints } from '../core/dialogue-pacing.ts';
import { evaluateCrisisSupport } from '@mangekyo/teaching/crisis-support';
import * as k from '@mangekyo/kernel/host-api';
import { bindClassroomRead, type AuthorizedClassroomSnapshot } from '@mangekyo/module-activity/views/classroom-command-read';
import * as ho from '@mangekyo/module-activity/views/classroom-handout';
import * as cls from '@mangekyo/module-activity/views/classroom-values';
import * as clsView from '@mangekyo/module-activity/views/classroom';
import { helpExposureRequest } from '@mangekyo/module-activity/views/help-exposure-values';
import { recordWorkbookPresentationCommand } from '@mangekyo/module-activity/views/workbook-presentation-values';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { isInt32Revision, tryOr } from '@mangekyo/module-activity/views/validation';
import {
  assetType, formatQuestionPromptWithSharedMaterials, publicQuestionBlocks, questionAsset,
  questionContractHints, resolveQuestionSharedMaterials,
} from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { listKnowledgeEdgeCandidateIds } from '@mangekyo/module-content/views/knowledge-edge-candidates';
import { numericAnswerRational } from '@mangekyo/module-content/views/parse';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { assertCurrentLessonSource, resolveLesson, prepareLesson, classroomCommandId } from './classroom-start.ts';
import {
  CLASSROOM_PREP_CONTEXT_LABEL, prepareClassroomHandout, recordClassroomPrepContextReceipt, validConceptId, verifyClassroomStartContext,
  type PreparedClassroomHandout,
} from '../knowledge/classroom-prep.ts';
import * as hc from '../core/index.ts';
import { handoutCare, readClassroomFocus } from './classroom-focus.ts';
import { readSessionHistory } from '../knowledge/session-history.ts';
import { authorizedOrigin, authorizedReply, readTurn, unavailable, unconfirmedLesson } from '../knowledge/classroom-authority.ts';
import type { openTextbook } from '../knowledge/textbook.ts';
import { classroomMountEvidence, turnArtifacts } from './presentation-store.ts';
import { hasUnansweredClassroomQuestion } from './sealed-practice.ts';
import { asRecord, externalScope } from './shared.ts';

export const factId = k.factId;
const conflict = (msg: string) => new hc.RequestError(409, msg);
const classroomId = (session: string) => k.factId(k.stableId('classroom', session));
const classroomSession = (request: string) => k.factId(k.stableId('classroom-session', request));
function includeReading(state: cls.Classroom, lesson?: PreparedClassroomHandout): cls.Classroom {
  if (!lesson?.reading || state.handout?.source !== 'model') return state;
  return { ...state, handout: { ...state.handout, reading: lesson.reading } };
}

const prepAttempt = (request: string, retryOf?: string) =>
  retryOf ? k.stableId('classroom-prep-retry', request, retryOf) : request;

function rejectCruiseFields(raw: Record<string, unknown>) {
  if (raw.backgroundCruise !== undefined || raw.budgetUsd !== undefined || raw.sources !== undefined) {
    throw conflict('请从后台巡航发起此任务。');
  }
}

function rejectUntrustedLesson(raw: Record<string, unknown>) {
  if (raw.currentLearningObject !== undefined || raw.studySteps !== undefined || raw.studyMethodPlan !== undefined
    || (raw.blocks !== undefined && (raw.currentObject || raw.studyMethodTemplateId))) {
    throw new hc.RequestError(400, '请仅提交随课材料和学法的引用。');
  }
}

function preparationStart(raw: Record<string, unknown>) {
  const start = hc.parseRequest(() => cls.classroomStart(raw), '备课参数无效。');
  const conceptId = validConceptId(raw.conceptId);
  return { ...start, ...(conceptId && { conceptId }) };
}

function samePrep(previous: Record<string, unknown>, next: Record<string, unknown>) {
  return ['topic', 'minutes', 'rationale', 'conceptId', 'conceptIds', 'blocks', 'currentObject', 'studyMethodTemplateId',
    'studyMethodTemplateVersion', 'route', 'binding', 'backgroundCruise', 'budgetUsd', 'sources']
    .every(key => isDeepStrictEqual(previous[key], next[key]));
}

const ensureHandout = (state: cls.Classroom) =>
  state.handout ?? ho.buildFallbackHandout(state.topic, state.steps.map(step => step.title), state.studyMethodPlan);
const tryHandout = (blocks?: readonly unknown[]) =>
  blocks?.length ? tryOr(() => ho.buildHandoutFromDrafts(blocks, { presentFirst: true, source: 'model' })) : undefined;
const startTurnData = (
  sessionId: k.FactId, state: cls.Classroom,
  s: { activeProviderId: string; protocol: string; model: string; baseUrl: string; reasoningEffort: string },
  extra: Record<string, unknown> = {},
  mode: 'start' | 'prepared' = 'start',
  rationale?: string,
) => {
  const prompt = clsView.classroomPrompt('start', state);
  return studyTurn({
    caseId: 'companion', sessionId, parentId: null, answer: rationale ? `${prompt}\n题目与背景：${rationale}` : prompt,
    classroom: { mode, evidence: [] }, agentVersion: 1, ...extra,
    providerId: s.activeProviderId, protocol: s.protocol, model: s.model, baseUrl: s.baseUrl, reasoningEffort: s.reasoningEffort,
  });
};

function patchedBlockIds(
  before: ho.HandoutDocument | undefined,
  after: ho.HandoutDocument | undefined,
): readonly string[] {
  if (!before || !after || after.rev === before.rev) return [];
  const afterIds = new Set(after.blocks.map(b => b.id));
  const changed = [
    ...after.blocks.filter(b => b.updatedByAiRev === after.rev || b.frozenAtRev === after.rev).map(b => b.id),
    ...before.blocks.filter(b => !afterIds.has(b.id)).map(b => b.id),
  ];
  return [...new Set(changed)];
}

type PatchHandoutInternalOptions = {
  readonly strictQuestionRef?: boolean;
  readonly allowBankQuestions?: boolean;
  readonly authorize?: (tx: k.ReadTransaction) => Promise<void>;
  readonly maySend?: WorkspaceSourceRecipient;
  readonly track?: (witness: hc.WorkspaceWitness) => void;
  readonly handoutGuard?: {
    readonly expectedHandoutRev?: number;
    readonly presentedIds?: readonly string[];
    readonly answeredIds?: readonly string[];
  };
};

async function resolveApprovedBankQuestion(
  tx: k.ReadTransaction,
  ref: { readonly id: string; readonly rev: number },
  sessionId: k.FactId,
  check: k.ExternalSourceCheck,
  options: Pick<PatchHandoutInternalOptions, 'maySend' | 'track'>,
): Promise<Record<string, unknown>> {
  if (!hc.ulidExact.test(ref.id) || !isInt32Revision(ref.rev)) {
    throw new ho.ClassroomValidationError('questionRef 必须包含有效的题目 ID 与版本号。');
  }
  const qId = k.factId(ref.id);
  const held = await listMemoryHolds(tx);
  if (held.has(qId)) throw new clsView.ClassroomConflict('引用的题目已暂缓或不可用。', 'access_revoked');
  const fact = await k.readAvailable(() => hc.teachingRead(tx).fact(qId, { mode: 'following' }));
  if (!fact) {
    const stored = await k.readAvailable(() => hc.storageRead(tx).fact(qId, { mode: 'following' }));
    throw new clsView.ClassroomConflict(
      stored ? '引用的题目未获准教学使用。' : '找不到引用的题目。',
      stored ? 'access_revoked' : 'not_found',
    );
  }
  if (fact.type !== assetType || asRecord(fact.value).kind !== 'question') {
    throw new clsView.ClassroomConflict('找不到引用的题目。', 'not_found');
  }
  if (isCuriosityIsolated(fact)) throw new clsView.ClassroomConflict('引用的题目不可用于课堂。', 'access_revoked');
  if (fact.ref.rev !== ref.rev) throw new clsView.ClassroomConflict('引用的题目版本已更新。', 'basis_stale');
  const bank = await inspectQuestion(tx, qId, fact.ref.rev, false);
  if (!bank || bank.public.status !== 'release_ready') {
    throw new clsView.ClassroomConflict('只能引用已核准入库的题面。', 'access_revoked');
  }
  const asset = questionAsset(fact.value);
  if ((asset.basis ?? []).some(b => held.has(b.id))) {
    throw new clsView.ClassroomConflict('题目来源已暂缓。', 'access_revoked');
  }
  const maySend = options.maySend ?? hc.externalSourceRecipient(undefined);
  if (!maySend(fact)) throw new clsView.ClassroomConflict('引用的题目未获准发送。', 'access_revoked');
  const witnesses = [
    hc.toWitness(fact, 'pinned'),
    ...(asset.basis ?? []).map(b => ({ ...b, mode: 'pinned' as const })),
  ];
  try {
    await hc.externalSourceSendBasis(tx, witnesses, maySend, check);
  } catch (error) {
    if (k.isExternalSourceTransientError(error) || k.isFactUnavailable(error)) {
      throw new clsView.ClassroomConflict('题目外部来源未确认或已失效。', 'basis_stale');
    }
    throw error;
  }
  const reader = hc.purposeReader(tx, f => !held.has(f.ref.id) && maySend(f));
  const sharedMaterials = await resolveQuestionSharedMaterials(reader, asset);
  const expectedShared = publicQuestionBlocks(asset).filter(b => b.body.kind === 'sharedMaterial').length;
  if (sharedMaterials.length !== expectedShared) {
    throw new clsView.ClassroomConflict('题目共用材料不可用。', 'basis_stale');
  }
  const conceptCandidates = new Set<string>((asset.basis ?? []).map(b => b.id));
  const edgeRows = await listKnowledgeEdgeCandidateIds(
    tx, knowledgeEdgeType, hc.purpose, ['targets_concept'], JSON.stringify([qId]), 'outbound', false,
  );
  for (const row of edgeRows.rows) {
    const edge = await openKnowledgeEdge(tx, row.id, { recipient: 'workspace', maySend }).catch(() => undefined);
    if (
      edge?.value.kind === 'targets_concept' &&
      edge.from.id === qId &&
      edge.from.rev === fact.ref.rev &&
      edge.to.kind === 'concept'
    ) {
      conceptCandidates.add(edge.to.id);
    }
  }
  const conceptIds = await allowedConcepts(tx, [...conceptCandidates], sessionId);
  const prompt = formatQuestionPromptWithSharedMaterials({
    prompt: bank.public.prompt,
    sharedMaterials,
  }).slice(0, 4000);
  const hints = questionContractHints(asset);
  const rawChoices = asset.intakeStructure?.choices;
  const choices = rawChoices?.length && !asset.intakeStructure?.multiple && rawChoices.length <= 8
    ? rawChoices.map(c => `${c.label}. ${c.text}`)
    : undefined;
  const kind = choices ? 'choice' : hints.answer && numericAnswerRational(hints.answer) ? 'short-answer' : 'rubric';
  const expected = hints.answer?.slice(0, 1000);
  const explanation = hints.rubric?.slice(0, 4000);
  const tracked = new Map<string, hc.WorkspaceWitness>();
  const addTracked = (w: hc.WorkspaceWitness) =>
    tracked.set(`${w.id}:${w.rev}:${w.epoch}:${w.type}:${w.mode ?? 'pinned'}`, w);
  for (const w of witnesses) addTracked(w);
  for (const item of sharedMaterials) {
    const src = asRecord(item.source);
    if (
      typeof src.id === 'string' && typeof src.rev === 'number' &&
      typeof src.epoch === 'string' && typeof src.type === 'string'
    ) {
      addTracked({ id: src.id, rev: src.rev, epoch: src.epoch, type: src.type, mode: 'pinned' });
    }
  }
  for (const w of tracked.values()) options.track?.(w);
  return {
    kind: 'question',
    title: bank.public.title.slice(0, 180),
    questionRef: { id: qId, rev: fact.ref.rev, source: 'iqdb' },
    snapshot: {
      prompt,
      kind,
      ...(choices ? { choices } : {}),
      ...(conceptIds.length ? { conceptIds } : {}),
    },
    ...(expected || explanation
      ? { gradingKey: { ...(expected ? { expected } : {}), ...(explanation ? { explanation } : {}) } }
      : {}),
  };
}

async function resolvePatchBankQuestions(
  tx: k.ReadTransaction,
  operations: readonly unknown[],
  sessionId: k.FactId,
  check: k.ExternalSourceCheck,
  options: PatchHandoutInternalOptions,
) {
  const forbiddenBankFields = [
    'snapshot', 'gradingKey', 'markdown', 'source', 'fallback', 'view', 'teachBack',
    'prompt', 'choices', 'conceptId', 'conceptIds',
  ];
  const isPlainObj = (v: unknown) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
  const resolved = new Map<string, Record<string, unknown>>();
  for (const rawOp of operations) {
    const op = asRecord(rawOp);
    if (op.op !== 'insert' && op.op !== 'replace') continue;
    if (op.questionRef !== undefined && !isPlainObj(op.questionRef)) {
      throw new ho.ClassroomValidationError('questionRef 必须是对象。');
    }
    const opRef = op.questionRef ? asRecord(op.questionRef) : undefined;
    const block = isPlainObj(op.block) ? asRecord(op.block) : undefined;
    if (block?.questionRef !== undefined && !isPlainObj(block.questionRef)) {
      throw new ho.ClassroomValidationError('questionRef 必须是对象。');
    }
    const blockRef = block?.questionRef ? asRecord(block.questionRef) : undefined;
    if (opRef && blockRef) throw new ho.ClassroomValidationError('请仅在一处提供 questionRef。');
    const ref = opRef ?? blockRef;
    const usesBank = Boolean(ref && (options.strictQuestionRef || opRef || ref.source !== 'inline'));
    if (!usesBank || !ref) continue;
    if (
      block && (
        forbiddenBankFields.some(field => block[field] !== undefined) ||
        (block.kind !== undefined && block.kind !== 'question')
      )
    ) {
      throw new ho.ClassroomValidationError('引用题库题目时不能改写题面或评分依据。');
    }
    if (options.allowBankQuestions === false) {
      throw new clsView.ClassroomConflict('当前课堂未获准引用题库题面。', 'access_revoked');
    }
    const id = typeof ref.id === 'string' ? ref.id.trim() : '';
    const rev = typeof ref.rev === 'number' ? ref.rev : 0;
    const key = `${id}:${rev}`;
    if (resolved.has(key)) continue;
    resolved.set(key, await resolveApprovedBankQuestion(tx, { id, rev }, sessionId, check, options));
  }
  return resolved.size ? resolved : undefined;
}

const classroomListSummary = (id: k.FactId, rev: k.Revision, state: cls.Classroom) => {
  return {
    id, rev, sessionId: state.sessionId, topic: state.topic, minutes: state.minutes,
    stepCount: state.steps.length,
    ...clsView.classroomProgress(state),
    ...ho.projectHandoutStatus(state.handout),
    ...(state.handout?.preparedByJobId ? { preparedByJobId: state.handout.preparedByJobId } : {}),
  };
};

async function rawClassroom(tx: k.ReadTransaction, id: k.FactId) {
  const fact = await hc.teachingRead(tx).fact(id, { mode: 'following' });
  if (fact.type !== cls.classroomType) throw unavailable();
  return { ...fact, value: cls.classroomFact(fact.value) };
}

async function resolveClassroom(tx: k.ReadTransaction, id: k.FactId) {
  try {
    return await rawClassroom(tx, id);
  } catch (error) {
    if (!(k.isFactUnavailable(error) || (error instanceof hc.RequestError && error.status === 404))) throw error;
    const bySession = await rawClassroom(tx, classroomId(id));
    if (bySession.value.sessionId !== id) throw unavailable();
    return bySession;
  }
}

export async function assertClassroomAction(tx: k.ReadTransaction, session: string, turn: string) {
  if (!(await readTurn(tx, k.factId(session))).classroom) return;
  const { value: state } = await rawClassroom(tx, classroomId(session));
  const active = clsView.activeClassroomStep(state)?.turnId ?? (state.pending?.kind === 'start' ? state.pending.turnId : undefined);
  if (state.status !== 'active' || state.pending?.kind === 'adjust' || active !== turn) throw conflict('此课堂步骤已停止接收新操作。');
}

async function resolvePendingPlan(tx: k.ReadTransaction, state: cls.Classroom, check: k.ExternalSourceCheck, intro: boolean) {
  const request = state.pending;
  if (!request) return { state };
  const reply = await authorizedReply(tx, request.turnId, check);
  const carePause = reply.status === 'ready' && reply.carePause;
  if (request.kind === 'adjust' && (reply.status === 'failed' || carePause)) {
    const rejected = await readTurn(tx, request.turnId);
    if (rejected.sessionId !== state.sessionId || rejected.classroom?.mode !== 'adjust' || !rejected.parentId) throw unavailable();
    return { state: clsView.recoverClassroomAdjustment(state, rejected.parentId), adjustmentFailed: reply.status === 'failed', carePause };
  }
  const firstLesson = request.kind === 'start' && intro;
  if (reply.status !== 'ready') {
    if (firstLesson && (reply.status === 'failed' || !reply.hasSlot)) return { state: clsView.seedFirstLesson(state) };
    return { state, generation: reply.status, failedStart: !intro && reply.failed && clsView.emptyClassroomStart(state) };
  }
  if (carePause) {
    const { pending: _dropped, ...rest } = state;
    return { state: rest, carePause, startCrisis: true };
  }
  if (firstLesson) {
    const generated = tryHandout(reply.handoutBlocks);
    const lesson = clsView.seedFirstLesson(state, generated?.blocks);
    return { state: { ...lesson, plans: [{ turnId: request.turnId, derivationId: reply.derivationId }] } };
  }
  if (!reply.steps) throw unavailable();
  return { state: clsView.classroomPlan(state, reply.steps, reply.derivationId, tryHandout(reply.handoutBlocks)) };
}

async function readClassroom(tx: k.ReadTransaction, id: k.FactId, check: k.ExternalSourceCheck) {
  const fact = await resolveClassroom(tx, id);
  const { origin, material, materialBasis } = await authorizedOrigin(tx, fact.value, check);
  const intro = clsView.isIntroLesson(fact.value) &&
    (fact.value.firstLesson || (await clsView.day1Classrooms(tx)).includes(fact.ref.id));
  const plan = await resolvePendingPlan(tx, fact.value, check, intro);
  let state: cls.Classroom = plan.state;
  if (fact.value.pending && !state.pending) state = await bindLessonConcepts(tx, state);
  const care = await handoutCare(tx, state.sessionId, state.topic);
  if (care.hideTopic || plan.startCrisis) state = { ...state, topic: '安全支持对话' };
  const active = clsView.activeClassroomStep(state);
  const step = active?.turnId && !state.handout ? await authorizedReply(tx, active.turnId, check) : undefined;
  const carePause = Boolean(plan.carePause || (step?.status === 'ready' && step.carePause) || care.paused);
  const generation = plan.startCrisis || (state.handout && !state.pending) ? ('ready' as const) : (plan.generation ?? step?.status);
  return {
    fact, state, origin, material, materialBasis, generation, intro,
    canRetryStart: Boolean(plan.failedStart && !carePause && origin.classroom?.mode === 'start'),
    adjustmentFailed: plan.adjustmentFailed ?? false, carePause,
  };
}
type LoadedClassroom = Awaited<ReturnType<typeof readClassroom>>;

async function adjustmentEvidence(tx: k.ReadTransaction, check: k.ExternalSourceCheck, state: cls.Classroom, note?: string) {
  const evidenceTurn = clsView.activeClassroomStep(state)?.turnId;
  const evidence = evidenceTurn ? await classroomMountEvidence(tx, state.sessionId, evidenceTurn, check) : [];
  if (!evidence.length && !note) throw conflict('请说明希望调整的内容，或先完成课堂作品。');
  return { mode: 'adjust' as const, evidence, ...(!evidence.length ? { noteOnly: true } : {}), evidenceTurn };
}

export function openClassrooms(
  db: k.Db, activity: LoadedModule, hooks: k.CommandHooks,
  abandonInteraction?: (session: string, turn: string) => Promise<boolean>,
) {
  const host = hc.studioHost(db);
  const readScope = <T>(readOnly: boolean, fn: (tx: k.ReadTransaction, check: k.ExternalSourceCheck) => Promise<T>) =>
    externalScope(db, { readOnly }).read(fn);
  const handleErrors = <T>(run: () => Promise<T>) => run().catch(error => {
    if (k.isExternalSourceUnconfirmed(error)) throw unconfirmedLesson();
    if (k.isFactUnavailable(error)) throw Object.defineProperty(unavailable(), 'cause', { value: error });
    if (error instanceof ho.ClassroomValidationError) throw new hc.RequestError(400, error.message);
    if (error instanceof clsView.ClassroomConflict)
      throw Object.defineProperty(conflict(error.message), 'cause', { value: error });
    throw k.mapKernelError(error, { duplicate_command: () => conflict('这次课堂操作和上次不同，请刷新后重试。') });
  });

  const classroomWriter = (
    tx: k.DbTransaction,
    readAuthorized: (tx: k.DbTransaction) => Promise<AuthorizedClassroomSnapshot>,
    commandHooks = hooks,
    afterWrite?: (tx: k.DbTransaction) => Promise<void>,
  ) => async (requestId: string, body: k.Json) => {
    let written: k.FactId | undefined;
    const dispatch = host.boundHandler([activity], commandHooks, tx, {
      bindCommandRead: (locked, _req, base) => bindClassroomRead(base, id => {
        written = id;
        return readAuthorized(locked);
      }, state => bindLessonConcepts(locked, state)),
    });
    const id = classroomCommandId(requestId);
    await dispatch({ purpose: hc.purpose, id, type: cls.classroomCommand, input: body });
    if (written) {
      await syncTeachingGraph(db, tx, hooks, written, id);
      await afterWrite?.(tx);
    }
  };

  const runClassroomCommand = (
    requestId: string,
    body: k.Json,
    readAuthorized: (tx: k.DbTransaction, check: k.ExternalSourceCheck) => Promise<AuthorizedClassroomSnapshot>,
    commandHooks = hooks,
    afterWrite?: (tx: k.DbTransaction) => Promise<void>,
    signal?: AbortSignal,
  ) => handleErrors(() => {
    const id = classroomCommandId(requestId);
    return externalScope(db, signal ? { signal } : undefined).publishAfterChecks(
      async (tx, check) => (await k.readRecordedCommand(tx, id)) ? undefined : readAuthorized(tx, check),
      (tx, snapshot) => classroomWriter(
        tx,
        async () => {
          if (!snapshot) throw unavailable();
          return snapshot;
        },
        commandHooks,
        afterWrite,
      )(requestId, body),
    );
  });

  const view = async (tx: k.ReadTransaction, id: k.FactId, check: k.ExternalSourceCheck, printing = false) => {
    const { fact, state, origin, material, generation, adjustmentFailed, carePause, intro, canRetryStart } =
      await readClassroom(tx, id, check);
    if (printing) await assertCurrentLessonSource(tx, origin.currentObject);
    const bound = await bindLessonConcepts(tx, state);
    const { conceptIds } = bound;
    let handout = bound.handout;
    if (handout) {
      const blocks = await Promise.all(handout.blocks.map(async block => {
        if (block.kind === 'question' || !block.distilledToPageId) return block;
        const { distilledToPageId, ...withoutLink } = block;
        const live = await resolveSource(tx, distilledToPageId, {
          recipient: 'workspace', maySend: f => f.ref.learner === tx.learner, rootType: 'content.textbookPage',
        });
        return live ? block : withoutLink;
      }));
      handout = { ...handout, blocks };
    }
    const exampleContrasts = !printing && !carePause && state.status !== 'archived' && handout
      ? await readExampleContrasts(tx, handout.blocks.flatMap(block =>
          block.kind === 'explanation' && block.conceptId
            ? [{ id: block.id, text: block.markdown, concepts: [block.conceptId] }] : []), new Date().toISOString())
      : undefined;
    const curiosityEcho = printing || carePause || state.status === 'active' ? null : (await readCuriosity(tx, [
      state.topic, ...state.steps.map(s => s.title), ...state.handout?.blocks.map(b => b.title) ?? [],
    ])).echo;
    return {
      ...(printing ? {} : { curiosityEcho }),
      ...(!printing && !carePause && material && { material }),
      ...(exampleContrasts && { exampleContrasts }),
      id: fact.ref.id, rev: fact.ref.rev, ...(state.version === 2 ? { version: 2 as const } : {}),
      ...(intro ? { isDay1FirstLesson: true as const } : {}),
      ...(canRetryStart && { canRetryStart: true as const }),
      topic: state.topic, minutes: state.minutes, sessionId: state.sessionId, status: state.status,
      conceptIds, steps: state.steps, activeStepId: clsView.activeClassroomStep(state)?.id ?? null,
      ...clsView.classroomProgress(state),
      ...ho.projectHandoutStatus(handout),
      ...(handout ? { handout: ho.projectPublicHandout(handout) } : {}),
      ...(state.studyMethodPlan === undefined ? {} : { studyMethodPlan: state.studyMethodPlan }),
      ...(generation ? { generation } : {}), ...(adjustmentFailed ? { adjustmentFailed: true as const } : {}),
      ...(carePause ? { carePause: true as const } : {}),
    };
  };
  const readView = (id: k.FactId, readOnly = false) => handleErrors(() => readScope(readOnly, (tx, check) => view(tx, id, check)));

  const updateClassroom = async (
    id: k.FactId,
    requestId: string,
    body: k.Json,
    buildSnapshot: (loaded: LoadedClassroom, tx: k.DbTransaction, check: k.ExternalSourceCheck) =>
      AuthorizedClassroomSnapshot | Promise<AuthorizedClassroomSnapshot> = loaded => ({
      kind: 'existing',
      rev: loaded.fact.ref.rev,
      state: loaded.state,
      origin: loaded.origin,
      generation: loaded.generation,
    }),
    commandHooks = hooks,
    afterWrite?: (tx: k.DbTransaction) => Promise<void>,
    signal?: AbortSignal,
  ) => {
    await runClassroomCommand(requestId, body, async (tx, check) =>
      buildSnapshot(await readClassroom(tx, id, check), tx, check), commandHooks, afterWrite, signal);
    return readView(id);
  };
  const printInSnapshot = async (tx: k.ReadTransaction, id: k.FactId, check: k.ExternalSourceCheck) => {
    const classroom = await view(tx, id, check, true);
    const timeline = await readSessionHistory(tx, classroom.sessionId, check);
    const last = timeline.at(-1);
    if (!last) throw new hc.RequestError(404, '这次学习会话不存在。');
    const visible = timeline.filter(row => row.feedback || (row === last && row.status === 'pending'));
    const mounts = new Map(
      await Promise.all(visible.map(async row => [row.id, await turnArtifacts(tx, classroom.sessionId, row.id, check)] as const)),
    );
    const session = {
      id: last.submission.sessionId,
      status: last.status,
      currentTurnId: last.id,
      artifacts: mounts.get(last.id)?.snapshots ?? [],
      turns: timeline.flatMap(row => {
        const artifacts = mounts.get(row.id)?.snapshots;
        const carePause = (row.feedback as { carePause?: unknown } | null)?.carePause;
        return row.feedback || artifacts
          ? [{
              turnId: row.id,
              ...(row.feedback?.message ? { message: row.feedback.message } : {}),
              artifacts: artifacts ?? [],
              ...(carePause ? { carePause } : {}),
            }]
          : [];
      }),
    };
    return { classroom, session };
  };

  const scanClassrooms = <Item>(
    query: Omit<k.FactIdsQuery, 'types' | 'order'>,
    project: (id: k.FactId, loaded: LoadedClassroom) => Item | undefined, limit?: number,
  ) => readScope(true, async (tx, check) => {
    const items: Item[] = [];
    let unconfirmed = false;
    for (const id of await k.listFactIds(tx, { types: [cls.classroomType], order: 'changed_desc', ...query })) {
      if (limit !== undefined && items.length >= limit) break;
      try {
        const item = project(id, await readClassroom(tx, id, check));
        if (item !== undefined) items.push(item);
      } catch (error) {
        if (k.isFactUnavailable(error) || (error instanceof hc.RequestError && error.status === 404)) continue;
        if (error instanceof hc.RequestError && error.status === 503) {
          unconfirmed = true;
          continue;
        }
        throw error;
      }
    }
    const first = query.jsonField?.[1] === 'active' && await clsView.isFirstClassroom(tx);
    return {
      items, ...(!items.length && unconfirmed ? { retryable: true as const } : {}),
      ...(first && { firstLessonMinutes: clsView.firstLessonSettings.minutes }),
    };
  });

  async function createClassroom(
    requestId: string,
    start: ReturnType<typeof cls.classroomStart>,
    bodyFor: (id: k.FactId, start: ReturnType<typeof cls.classroomStart>) => k.Json,
    build: (
      tx: k.DbTransaction,
      sessionId: k.FactId,
      start: ReturnType<typeof cls.classroomStart>,
      check: k.ExternalSourceCheck,
    ) => Promise<Extract<AuthorizedClassroomSnapshot, { kind: 'create' }>>,
    afterWrite?: (tx: k.DbTransaction) => Promise<void>,
    signal?: AbortSignal,
  ) {
    const sessionId = classroomSession(requestId);
    const id = classroomId(sessionId);
    await runClassroomCommand(requestId, bodyFor(id, start), async (tx, check) => {
      const created = await build(tx, sessionId, start, check);
      if (start.conceptIds) created.state.conceptIds = start.conceptIds;
      else if (start.currentObject?.kind === 'page') created.state.conceptIds = await pageConcepts(tx, start.currentObject.id);
      return created.state.handout?.source === 'fallback' && start.rationale
        ? { ...created, state: { ...created.state, prepRationale: start.rationale } } : created;
    }, hooks, afterWrite, signal);
    return readView(id);
  }

  const committedPrep = (request: string, expected?: { binding?: string; topic: string; conceptIds?: string[] }) =>
    handleErrors(() => readScope(true, async (tx, check) => {
      const command = await k.readRecordedCommand(tx, classroomCommandId(request));
      if (!command) return;
      const input = asRecord(asRecord(command.input).input);
      if (command.state !== 'done' || input.op !== 'prep') throw unavailable();
      if (expected && (input.binding !== expected.binding || input.topic !== expected.topic
        || !isDeepStrictEqual(input.conceptIds, expected.conceptIds))) throw conflict('备课请求不一致。');
      return view(tx, classroomId(classroomSession(request)), check);
    }));

  const prepareJob = async (raw: Record<string, unknown>, jobs?: k.DurableJobManager) => {
    rejectCruiseFields(raw);
    const start = preparationStart(raw);
    const route = hc.parseRequest(() => cls.classroomRoute(raw.route), '模型配置无效。');
    const retryOf = raw.retryOf === undefined ? undefined : hc.clientRequest(raw.retryOf);
    const root = hc.clientRequest(raw.prepRequestId ?? raw.requestId);
    const requestId = prepAttempt(root, retryOf);
    const bound = !!(start.currentObject || start.studyMethodTemplateId || route);
    rejectUntrustedLesson(raw);
    if (requestId !== raw.requestId || (raw.blocks !== undefined && bound)) {
      throw conflict('请仅提交随课材料和学法的引用。');
    }
    const binding = bound ? await host.lockedTx(async tx =>
      (await resolveLesson(tx, classroomSession(root), start, route)).binding) : undefined;
    if (raw.binding !== undefined && raw.binding !== binding) throw conflict('备课依据已变更。');
    const intro = !(Array.isArray(raw.blocks) && raw.blocks.length) && await host.snapshot(clsView.isFirstClassroom);
    const input = {
      ...start, requestId, prepRequestId: root, ...(retryOf && { retryOf }), ...(route && { route }), ...(binding && { binding }),
      effectiveMinutes: intro ? clsView.firstLessonSettings.minutes : start.minutes,
      ...(intro && { firstLesson: true }),
      ...(Array.isArray(raw.blocks) && { blocks: raw.blocks }),
    };
    if (retryOf) {
      const previous = await jobs?.get(retryOf);
      if (!previous || previous.kind !== 'classroom_prep' || !['failed', 'cancelled'].includes(previous.status)
        || (previous.input.prepRequestId ?? previous.requestId) !== root || !samePrep(previous.input, input)) {
        throw conflict('请先核对上次备课结果。');
      }
    }
    return { requestId, input };
  };

  const prepInBackground = async (
    raw: Record<string, unknown>, prepared?: PreparedClassroomHandout, check?: (tx: k.ReadTransaction) => Promise<void>,
    signal?: AbortSignal, queued = false,
  ) => {
    rejectUntrustedLesson(raw);
    const attempt = hc.clientRequest(raw.requestId ?? k.stableId('cls-prep', String(raw.topic ?? 'topic'), String(Date.now())));
    // A cancelled worker can still commit. All attempts share one creation command and classroom.
    const requestId = raw.retryOf ? hc.clientRequest(raw.prepRequestId) : attempt;
    if (raw.retryOf && attempt !== prepAttempt(requestId, hc.clientRequest(raw.retryOf))) throw conflict('备课请求不一致。');
    const start = preparationStart(raw);
    const route = hc.parseRequest(() => cls.classroomRoute(raw.route), '模型配置无效。');
    const binding = typeof raw.binding === 'string' ? raw.binding : undefined;
    if ((raw.backgroundCruise && !prepared) || Boolean(binding) !== Boolean(start.currentObject || start.studyMethodTemplateId || route)
      || (binding && (prepared || raw.backgroundCruise))) throw conflict('缺少有效的备课依据，请重新提交。');
    const identity = { topic: start.topic, ...(start.conceptIds && { conceptIds: start.conceptIds }), ...(binding && { binding }) };
    const existing = await committedPrep(requestId, identity);
    if (existing) return existing;
    const first = raw.firstLesson === true;
    const needsEffect = binding || (queued && !(Array.isArray(raw.blocks) && raw.blocks.length));
    const resolved = needsEffect
      ? await handleErrors(() => prepareLesson(db, requestId, start, route, signal, undefined, {
          ...(binding && { binding }), first, queued,
        })) : undefined;
    if (needsEffect && !resolved) {
      const committed = await committedPrep(requestId, identity);
      if (!committed) throw unavailable();
      return committed;
    }
    const lesson = resolved ?? prepared ?? await prepareClassroomHandout({
      ...start, conceptId: undefined, blocks: raw.blocks,
    }, { db, requestId, ...(first && { intro: true }), ...(signal && { signal }) });
    const jobTag = typeof raw.jobId === 'string' && raw.jobId.trim() ? raw.jobId.trim() : `prep-${requestId.slice(0, 16)}`;
    let prepReceipt: Parameters<typeof recordClassroomPrepContextReceipt>[1] | undefined;
    return createClassroom(
      requestId, start, id => ({ id, op: 'prep', ...identity }),
      async (tx, sessionId, start, extCheck) => {
        prepReceipt = undefined;
        await check?.(tx);
        const context = await resolved?.check(tx, extCheck);
        const loadedSettings = context?.settings ?? await hc.loadSettings('companion').catch(() => undefined);
        const settings = loadedSettings ?? {
          activeProviderId: 'local', protocol: 'openai', model: 'prepared',
          baseUrl: 'http://127.0.0.1', reasoningEffort: 'low',
        };
        signal?.throwIfAborted();
        const plan = context?.plan;
        let contextOk = context?.contextValid !== false;
        if (contextOk && !resolved && lesson.source === 'model' && lesson.context) {
          const rev = loadedSettings
            ? await hc.workspaceRouteRevision(loadedSettings).catch(() => undefined)
            : undefined;
          if (!loadedSettings || !rev) {
            contextOk = false;
          } else {
            const rec = hc.externalSourceRecipient(hc.modelRecipientId(loadedSettings, rev));
            contextOk = await verifyClassroomStartContext(tx, lesson.context, rec, extCheck);
          }
        }
        const blocks = lesson.source === 'model' && !contextOk
          ? clsView.buildDegradedHandoutBlocks(
            start.topic, start.rationale, start.conceptIds?.[0], lesson.isDay1FirstLesson,
          )
          : lesson.blocks;
        const sourceKind = lesson.source === 'model' && !contextOk ? 'fallback' : lesson.source;
        if (sourceKind !== 'caller' && (queued || lesson.context || lesson.reason === 'context_invalidated' || !contextOk)) {
          prepReceipt = {
            ownerId: sessionId,
            stepKey: requestId,
            path: 'prep',
            outcome: sourceKind,
            reason: !contextOk ? 'context_invalidated' : lesson.reason,
            receipt: lesson.context,
          };
        }
        const seed = lesson.isDay1FirstLesson
          ? clsView.seedFirstLesson(
              { topic: start.topic, sessionId, ...(plan && { studyMethodPlan: plan }) }, blocks, jobTag, sourceKind,
            )
          : clsView.seedClassroom(start, sessionId, plan,
            ho.buildHandoutFromDrafts(blocks, { presentFirst: true, preparedByJobId: jobTag, source: sourceKind }));
        const state = includeReading(seed, sourceKind === 'model' ? lesson : undefined);
        if (context?.source?.conceptIds.length) state.conceptIds = context.source.conceptIds;
        const data = startTurnData(sessionId, state, settings, context?.extra, 'prepared');
        return { kind: 'create', state, turn: { id: sessionId, data } };
      },
      async tx => {
        if (prepReceipt) await recordClassroomPrepContextReceipt(tx, prepReceipt);
      },
      signal,
    );
  };
  const runPreparation = async (ctx: Parameters<k.DurableJobHandler['run']>[0]) => {
    // Old classroom_prep rows cannot distinguish an internal dispatch from an HTTP submission.
    rejectCruiseFields(ctx.input);
    const input = { ...ctx.input, requestId: ctx.requestId, jobId: `job-${ctx.requestId}` };
    await ctx.setStage('preparing');
    const room = await prepInBackground(input, undefined, undefined, ctx.signal, true);
    const { id, topic, minutes, handoutReady, handoutDegraded, carePause } = room;
    const receipt = await host.snapshot(tx => k.readEffectReceipt(tx, {
      ownerKind: 'session', ownerId: room.sessionId, stepKey: hc.clientRequest(ctx.input.prepRequestId ?? ctx.requestId),
      label: CLASSROOM_PREP_CONTEXT_LABEL,
    }));
    const { outcome, reason } = asRecord(receipt?.result);
    return {
      id, topic, minutes, handoutReady, handoutDegraded, carePause,
      delivery: typeof outcome === 'string' ? outcome : room.handoutSource,
      reason: typeof reason === 'string' ? reason : 'completed',
    };
  };
  return {
    get: (id: k.FactId) => readView(id, true),
    recordQuestionDisplay: (id: k.FactId, itemId: string, raw: Record<string, unknown>) =>
      handleErrors(() => externalScope(db).publishAfterChecks(
        async (tx, check) => {
          const { fact, state, carePause } = await readClassroom(tx, id, check);
          const block = state.handout?.blocks.find(b => b.id === itemId);
          if (carePause || state.status !== 'active' || raw.rev !== fact.ref.rev ||
              block?.kind !== 'question' || block.questionRef.source !== 'iqdb' || block.status === 'skipped') {
            throw unavailable();
          }
          return fact.ref.rev;
        },
        async (tx, rev) => {
          const data = { kind: 'classroom', owner: { id, rev }, itemId };
          const key = k.commandId(hc.stableId(recordWorkbookPresentationCommand, JSON.stringify(data)));
          await host.boundHandler([activity], hooks, tx)({
            purpose: hc.purpose, id: key, type: recordWorkbookPresentationCommand, input: { id: key, data },
          });
          return { ok: true };
        },
      )),
    listActive: () => scanClassrooms({ jsonField: ['status', 'active'] }, (id, { fact, state, generation, carePause }) => {
      const step = clsView.activeClassroomStep(state);
      if (state.status !== 'active' || generation !== 'ready' || (!step && !state.handout) || carePause) return undefined;
      return {
        ...classroomListSummary(id, fact.ref.rev, state),
        activeStepTitle: step?.title ?? state.handout?.blocks[0]?.title ?? state.topic,
      };
    }),
    list: (options?: { readonly status?: string | null; readonly limit?: number }) => {
      const req = options?.status?.trim().toLowerCase();
      const status = req === 'active' || req === 'finished' || req === 'archived' ? req : undefined;
      const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 20)));
      return scanClassrooms(
        { ...(status ? { jsonField: ['status', status] as const } : {}), limit: Math.min(200, limit * 2) },
        (id, { fact, state, generation }) => ({
          ...classroomListSummary(id, fact.ref.rev, state), status: state.status,
          activeStepTitle: clsView.activeClassroomStep(state)?.title ?? null, ...(generation ? { generation } : {}),
        }),
        limit,
      );
    },
    printInSnapshot,
    print: (id: k.FactId) => handleErrors(async () => {
      try {
        return await readScope(true, (tx, check) => printInSnapshot(tx, id, check));
      } catch (error) {
        if (k.isExternalSourceTransientError(error)) {
          throw Object.defineProperty(unconfirmedLesson(), 'cause', { value: error });
        }
        throw error;
      }
    }),
    start: async (raw: Record<string, unknown>, signal?: AbortSignal) => {
      rejectUntrustedLesson(raw);
      const requestId = hc.clientRequest(raw.requestId);
      const route = hc.parseRequest(() => cls.classroomRoute(raw.route), '课堂输入无效。');
      const start = hc.parseRequest(() => cls.classroomStart(raw), '课堂输入无效。');
      const customHandout = Array.isArray(raw.blocks) && raw.blocks.length > 0
        ? hc.parseRequest(() => ho.buildHandoutFromDrafts(raw.blocks as readonly unknown[], {
            presentFirst: true, source: 'caller',
          }), '活讲义块格式无效。')
        : undefined;
      const lesson = customHandout || evaluateCrisisSupport(start.topic) ? undefined
        : await handleErrors(() => prepareLesson(db, requestId, start, route, signal));
      let startReceipt: Parameters<typeof recordClassroomPrepContextReceipt>[1] | undefined;
      return createClassroom(
        requestId, start, (id, start) => ({ id, op: 'start', start, route: route ?? null }) as k.Json,
        async (tx, sessionId, start, extCheck) => {
          startReceipt = undefined;
          const checked = lesson
            ? await lesson.check(tx, extCheck)
            : { ...await resolveLesson(tx, sessionId, start, route), contextValid: true };
          const { settings, extra, plan, source, contextValid } = checked;
          const first = lesson?.isDay1FirstLesson;
          const firstBlocks = first && lesson.source === 'model' && !contextValid
            ? clsView.buildDegradedHandoutBlocks(start.topic, start.rationale, undefined, true)
            : lesson?.blocks;
          const firstSource = first && lesson.source === 'model' && !contextValid ? 'fallback' : lesson?.source;
          if (
            first && firstSource && firstSource !== 'caller' &&
            (lesson.context || lesson.reason === 'context_invalidated' || !contextValid)
          ) {
            startReceipt = {
              ownerId: sessionId,
              stepKey: requestId,
              path: 'start',
              outcome: firstSource,
              reason: !contextValid ? 'context_invalidated' : lesson.reason,
              receipt: lesson.context,
            };
          }
          const seed = first
            ? clsView.seedFirstLesson(
                { topic: start.topic, sessionId, ...(plan ? { studyMethodPlan: plan } : {}) },
                firstBlocks, undefined, firstSource,
              )
            : clsView.seedClassroom(start, sessionId, plan, customHandout);
          const state = includeReading(seed, first && firstSource === 'model' ? lesson : undefined);
          if (source?.conceptIds.length) state.conceptIds = source.conceptIds;
          const data = startTurnData(sessionId, state, settings, extra, state.handout ? 'prepared' : 'start', start.rationale);
          return { kind: 'create', state, turn: { id: sessionId, data } };
        },
        async tx => {
          if (startReceipt) await recordClassroomPrepContextReceipt(tx, startReceipt);
        },
        signal,
      );
    },
    mutate: async (id: k.FactId, op: cls.ClassroomOperation, raw: Record<string, unknown>) => {
      const requestId = hc.clientRequest(raw.requestId);
      const mutation = hc.parseRequest(() => cls.classroomMutation(raw, op), '课堂输入无效。');
      const turnId = k.factId(k.stableId('classroom-turn', id, requestId));
      const load = async (tx: k.ReadTransaction, check: k.ExternalSourceCheck): Promise<AuthorizedClassroomSnapshot> => {
        const { fact, state, origin, generation } = await readClassroom(tx, id, check);
        const canTransition =
          state.status === 'active' &&
          !state.pending &&
          Boolean(clsView.activeClassroomStep(state)) &&
          state.steps.some(step => step.status === 'pending');
        const willNeedTurn = (op === 'adjust' || (!state.handout && (op === 'advance' || op === 'skip'))) && canTransition;
        let adjustMeta: Extract<AuthorizedClassroomSnapshot, { kind: 'existing' }>['adjustMeta'];
        let routeMatches: boolean | undefined;
        if (willNeedTurn && fact.ref.rev === mutation.expectedRev && generation !== 'pending') {
          if (op === 'adjust') adjustMeta = await adjustmentEvidence(tx, check, state, mutation.note);
          routeMatches = await hc.sameRoute(origin, await hc.loadSettings('companion'));
        }
        return {
          kind: 'existing',
          rev: fact.ref.rev,
          state,
          origin,
          generation,
          ...(routeMatches !== undefined ? { routeMatches } : {}),
          ...(adjustMeta ? { adjustMeta } : {}),
        };
      };
      await runClassroomCommand(requestId, { id, op, ...mutation, turnId } as k.Json, (tx, check) => load(tx, check));
      return readView(id);
    },
    reprepareHandout: (id: k.FactId, raw: Record<string, unknown>, signal?: AbortSignal) => handleErrors(async () => {
      const expectedRev = raw.expectedRev;
      if (!isInt32Revision(expectedRev)) throw new hc.RequestError(400, '请指定当前课堂版本。');
      const requestId = k.stableId('classroom-reprepare', id, String(expectedRev), hc.clientRequest(raw.requestId));
      const current = await readScope(true, async (tx, check) => {
        if (await k.readRecordedCommand(tx, classroomCommandId(requestId))) return;
        return readClassroom(tx, id, check);
      });
      if (!current) return readView(id);
      const { state, origin, fact } = current;
      if (fact.ref.rev !== expectedRev) throw conflict('课堂已更新，请刷新。');
      if (!current.canRetryStart &&
          (current.carePause || state.status !== 'active' || state.pending || state.handout?.source !== 'fallback')) {
        throw conflict('只能重新准备进行中的自查草稿。');
      }
      const route = origin.workspaceRevision || origin.accountRevision ? cls.classroomRoute(origin) : undefined;
      const start = {
        topic: state.topic, minutes: state.minutes,
        ...(state.conceptIds?.length ? { conceptIds: [...state.conceptIds] } : {}),
        ...(state.prepRationale ? { rationale: state.prepRationale } : {}),
        ...(origin.currentObject ? { currentObject: origin.currentObject } : {}),
      };
      // Competing retries of the same failed turn share a single paid effect, even across browser tabs.
      const effectId = current.canRetryStart ? k.stableId('classroom-retry-start', fact.ref.id, String(expectedRev)) : requestId;
      const lesson = await prepareLesson(db, effectId, start, route, signal, {
        id: fact.ref.id, expectedRev, state, intro: current.intro,
        ...(origin.currentObject ? { basisDigest: origin.currentObject.basisDigest } : {}),
      });
      if (!lesson || lesson.source === 'caller' || (!current.canRetryStart && lesson.source !== 'model')) {
        if (lesson && lesson.source !== 'caller' && (lesson.context || lesson.reason === 'context_invalidated')) {
          const outcome = lesson.source;
          await host.lockedTx(tx => recordClassroomPrepContextReceipt(tx, {
            ownerId: state.sessionId,
            stepKey: requestId,
            path: 'reprepare',
            outcome,
            reason: lesson.reason,
            receipt: lesson.context,
          }));
        }
        return readView(id);
      }
      const source = lesson.source === 'model' ? 'model' : 'fallback';
      let invalidated = false;
      return updateClassroom(fact.ref.id, requestId, {
        id: fact.ref.id, op: 'reprepare_handout', expectedRev,
      }, async (loaded, tx, check) => {
        invalidated = false;
        if (loaded.carePause || loaded.canRetryStart !== current.canRetryStart) throw conflict('课堂状态已变化，请刷新。');
        const checked = await lesson.check(tx, check);
        if (!checked.contextValid) {
          invalidated = true;
          throw conflict('备课上下文依据已变化，请重试。');
        }
        return {
          kind: 'existing', rev: loaded.fact.ref.rev, state: loaded.state, origin: loaded.origin,
          generation: loaded.generation, ...(loaded.canRetryStart && { failedStart: source }),
          repreparedBlocks: lesson.blocks,
          ...(lesson.reading && { reading: lesson.reading }),
        };
      }, hooks, async tx => {
        if (lesson.context) {
          await recordClassroomPrepContextReceipt(tx, {
            ownerId: state.sessionId,
            stepKey: requestId,
            path: 'reprepare',
            outcome: source,
            reason: lesson.reason,
            receipt: lesson.context,
          });
        }
      }, signal).catch(async error => {
        if (invalidated) {
          await host.lockedTx(tx => recordClassroomPrepContextReceipt(tx, {
            ownerId: state.sessionId,
            stepKey: requestId,
            path: 'reprepare',
            outcome: 'fallback',
            reason: 'context_invalidated',
            receipt: lesson.context,
          })).catch(() => {});
        }
        throw error;
      });
    }),
    patchHandout: async (
      id: k.FactId,
      raw: Record<string, unknown>,
      options: PatchHandoutInternalOptions = {},
    ) => {
      const parseRevField = (v: unknown, label: string) => {
        if (v === undefined) return undefined;
        if (typeof v !== 'number' || !isInt32Revision(v)) throw new hc.RequestError(400, `${label}无效。`);
        return v;
      };
      const expectedRev = parseRevField(raw.expectedRev, '课堂版本号');
      const expectedHandoutRev = parseRevField(raw.expectedHandoutRev, '讲义版本号');
      const parseIdList = (v: unknown, label: string) => {
        if (v === undefined) return undefined;
        if (!Array.isArray(v) || v.length > 32 || !v.every(item => typeof item === 'string' && item.trim())) {
          throw new hc.RequestError(400, `${label}无效。`);
        }
        return v.map(item => item.trim());
      };
      const expectedPresentedIds = parseIdList(raw.expectedPresentedIds, '已呈现块集合');
      const expectedAnsweredIds = parseIdList(raw.expectedAnsweredIds, '已作答块集合');
      if (!Array.isArray(raw.operations)) throw new hc.RequestError(400, '请提供有效的讲义修订操作列表。');
      let beforeHandout: ho.HandoutDocument | undefined;
      let replayed = true;
      let trackedWitnesses: hc.WorkspaceWitness[] = [];
      const body = {
        id,
        op: 'patch_handout',
        ...(expectedRev !== undefined ? { expectedRev } : {}),
        ...(expectedHandoutRev !== undefined ? { expectedHandoutRev } : {}),
        ...(expectedPresentedIds !== undefined ? { expectedPresentedIds } : {}),
        ...(expectedAnsweredIds !== undefined ? { expectedAnsweredIds } : {}),
        operations: raw.operations,
      } as k.Json;
      const checkEditable = async (tx: k.ReadTransaction, loaded: LoadedClassroom) => {
        if (options.authorize) await options.authorize(tx);
        const held = await listMemoryHolds(tx);
        if (held.has(loaded.fact.ref.id) || held.has(loaded.state.sessionId)) {
          throw new clsView.ClassroomConflict('当前课堂已暂缓。', 'access_revoked');
        }
        if (options.strictQuestionRef && (loaded.carePause || loaded.state.pending)) {
          throw new clsView.ClassroomConflict('当前课堂不可编辑讲义。', 'access_revoked');
        }
      };
      await runClassroomCommand(hc.clientRequest(raw.requestId), body, async (tx, check) => {
        trackedWitnesses = [];
        const loaded = await readClassroom(tx, id, check);
        await checkEditable(tx, loaded);
        beforeHandout = ensureHandout(loaded.state);
        const resolvedQuestions = await resolvePatchBankQuestions(
          tx, raw.operations as readonly unknown[], loaded.state.sessionId, check,
          { ...options, ...(options.track ? { track: w => trackedWitnesses.push(w) } : {}) },
        );
        return {
          kind: 'existing',
          rev: loaded.fact.ref.rev,
          state: loaded.state,
          origin: loaded.origin,
          generation: loaded.generation,
          ...(resolvedQuestions ? { resolvedQuestions } : {}),
          ...(options.strictQuestionRef ? { strictQuestionRef: true } : {}),
          ...(options.handoutGuard ? { handoutGuard: options.handoutGuard } : {}),
        };
      }, hooks, async () => {
        replayed = false;
        for (const w of trackedWitnesses) options.track?.(w);
      });
      if (replayed && (options.strictQuestionRef || options.authorize)) {
        await handleErrors(() => readScope(true, async (tx, check) => {
          const loaded = await readClassroom(tx, id, check);
          await checkEditable(tx, loaded);
          if (loaded.state.status !== 'active' || loaded.state.handout?.archivedSnapshot) {
            throw new clsView.ClassroomConflict('已结课或已归档的课堂讲义已冻结，不可再修改。', 'access_revoked');
          }
        }));
      }
      const classroom = await readView(id);
      return {
        ...classroom,
        ...(replayed ? { replayed: true as const } : {}),
        changedBlockIds: patchedBlockIds(beforeHandout, classroom.handout),
      };
    },
    presentBlock: (id: k.FactId, blockId: string, raw: Record<string, unknown>) =>
      updateClassroom(id, hc.clientRequest(raw.requestId), { id, op: 'present_block', blockId } as k.Json),
    submitBlock: async (id: k.FactId, blockId: string, raw: Record<string, unknown>) => {
      const requestId = hc.clientRequest(raw.requestId);
      const snapshot = await handleErrors(() => readScope(true, (tx, check) => readClassroom(tx, id, check)));
      const roomId = snapshot.fact.ref.id;
      const target = snapshot.state.handout?.blocks.find(b => b.id === blockId);
      const effectiveHelpExposed = raw.helpExposed === true || (target?.kind === 'question' && target.helpExposed === true);
      if (effectiveHelpExposed && snapshot.state.status !== 'archived' && target?.kind === 'question' && target.status !== 'answered') {
        const exposureId = k.factId(k.stableId('classroom-help-exposure', roomId, blockId));
        await handleErrors(() => host.boundHandler([activity], hooks)({
          ...helpExposureRequest(
            exposureId, ho.buildClassroomHelpExposure({ classroomId: roomId, classroomRev: 1 as k.Revision, block: target }),
          ),
          purpose: hc.purpose,
        }));
      }
      const submissionId = k.factId(k.stableId('classroom-submission', roomId, blockId, requestId));
      const answer = typeof raw.answer === 'string' ? raw.answer : '';
      const classroom = await updateClassroom(roomId, requestId, {
        id: roomId,
        op: 'submit_block',
        blockId,
        answer,
        requestId,
        submissionId,
        helpExposed: effectiveHelpExposed,
      } as k.Json);
      return { classroom, checkId: submissionId };
    },
    updateBlockState: (id: k.FactId, blockId: string, raw: Record<string, unknown>) => {
      if (!raw.patch || typeof raw.patch !== 'object' || Array.isArray(raw.patch))
        throw new hc.RequestError(400, '交互状态补丁必须是对象。');
      const patch = asRecord(raw.patch) as k.Json & Record<string, k.Json>;
      return updateClassroom(id, hc.clientRequest(raw.requestId), { id, op: 'block_state', blockId, patch } as k.Json);
    },
    distillBlock: async (
      id: k.FactId, blockId: string, raw: Record<string, unknown>, textbook?: ReturnType<typeof openTextbook>,
    ) => {
      if (!textbook) throw new hc.RequestError(503, '个人教材服务未就绪。');
      const requestId = hc.clientRequest(raw.requestId);
      const targetPageId = typeof raw.targetPageId === 'string' ? raw.targetPageId.trim() || undefined : undefined;
      if (targetPageId && !hc.ulidExact.test(targetPageId))
        throw hc.fieldError('targetPageId', '教材标识无效。', targetPageId);
      const receipt = await handleErrors(() => externalScope(db).publishAfterChecks(
        async (tx, check) => {
          const loaded = await readClassroom(tx, id, check);
          const { state, generation, carePause } = loaded;
          if (carePause || generation !== 'ready' || state.pending) throw conflict('请先等课堂编排完成。');
          const doc = state.handout;
          const block = doc?.blocks.find(b => b.id === blockId);
          if (!doc || !block) throw unavailable();
          if (!doc.source || doc.source === 'fallback')
            throw new hc.RequestError(409, '请先重新备课。', 'handout_degraded');
          if (!block.frozenAtRev || (block.status !== 'presented' && block.status !== 'answered'))
            throw new hc.RequestError(409, '请先学习这个讲义块。', 'block_not_presented');
          if (block.kind === 'question' && (block.status !== 'answered' || !block.answerState?.answer.trim()))
            throw new hc.RequestError(409, '请先提交作答。', 'question_unanswered');
          return loaded;
        },
        async (tx, loaded) => {
          const { fact, state, origin, generation, materialBasis } = loaded;
          const doc = state.handout!;
          const block = doc.blocks.find(b => b.id === blockId)!;
          let room = fact;
          const writeRoom = classroomWriter(tx, async () => ({
            kind: 'existing', rev: room.ref.rev, state, origin, generation,
          }));
          if (fact.value.pending) {
            await writeRoom(`${requestId}-plan`, { id: fact.ref.id, op: 'resolve_plan' });
            room = await rawClassroom(tx, fact.ref.id);
          }
          const sources: k.FactSnapshot[] = [];
          if (block.kind === 'question') {
            const focus = await readClassroomFocus(tx, state.sessionId, blockId, room.ref.rev, undefined, 'distill');
            if (!focus || !('receipt' in focus) || !focus.receipt) throw unavailable();
            sources.push(...focus.pinned, focus.receipt);
          }
          const read = hc.teachingRead(tx);
          for (const turn of new Set([state.sessionId, ...state.plans.map(plan => plan.turnId)]))
            sources.push(await read.fact(turn, { mode: 'following' }));
          for (const witness of materialBasis ?? [])
            sources.push(await read.fact(k.factId(witness.id), { mode: 'pinned', rev: witness.rev as k.Revision }));
          const { companionId, replayed, ...result } = await textbook.collectLesson(tx, {
            room, topic: state.topic, block, blocks: doc.blocks, requestId, target: targetPageId, sources,
          });
          const markSelected = block.kind !== 'question' && block.distilledToPageId !== result.pageId;
          if (!replayed && state.status !== 'archived' && (markSelected || companionId)) {
            await writeRoom(`${requestId}-mark`, {
              id: fact.ref.id, op: 'distill_mark', blockId, pageId: result.pageId,
              ...(companionId && { companionId }),
            });
          }
          return result;
        },
      ));
      return { ...receipt, classroom: await readView(id) };
    },
    chat: async (id: k.FactId, raw: Record<string, unknown>) => {
      const requestId = hc.clientRequest(raw.requestId);
      const message = typeof raw.message === 'string' ? raw.message.trim() : '';
      if (!message || message.length > 4000) throw new hc.RequestError(400, '请输入 1 至 4000 字的课堂追问。');
      const blockId = typeof raw.blockId === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(raw.blockId) ? raw.blockId : undefined;
      const block = blockId ? { blockId } : {};
      const turnId = k.factId(k.stableId('classroom-chat', id, requestId));
      if (abandonInteraction) {
        const { state } = await handleErrors(() => readScope(true, (tx, check) => readClassroom(tx, id, check)));
        if (state.lastTurnId !== turnId) await abandonInteraction(state.sessionId, state.lastTurnId);
      }
      const classroom = await updateClassroom(
        id,
        requestId,
        { id, op: 'chat', message, ...block, turnId } as k.Json,
        async (loaded, tx) => {
          const scopeIds = [loaded.fact.ref.id, loaded.state.sessionId, ...(blockId ? [blockId] : [])];
          return {
            kind: 'existing',
            rev: loaded.fact.ref.rev,
            state: loaded.state,
            origin: loaded.origin,
            generation: loaded.generation,
            sealed: await hasUnansweredClassroomQuestion(tx, scopeIds),
          };
        },
        withTurnHints(hooks, turnId, raw.pacing, [id, blockId]),
      );
      return { classroom, turnId };
    },
    prepInBackground, prepareJob, runPreparation,
    prepStatus: async (request: string, previous: string | null) => {
      const id = hc.clientRequest(request);
      const attempt = prepAttempt(id, previous === null ? undefined : hc.clientRequest(previous));
      const job = await readScope(true, tx => k.readDurableJobRequest(tx, 'classroom_prep', attempt));
      const room = !job || job.status === 'failed' || job.status === 'cancelled' ? await committedPrep(id) : undefined;
      if (!room) return { jobId: job?.id ?? null };
      const { topic, minutes, handoutReady, handoutDegraded, carePause } = room;
      return { jobId: job?.id ?? null, classroom: { id: room.id, topic, minutes, handoutReady, handoutDegraded, carePause } };
    },
    prep: async (raw: Record<string, unknown>, jobs?: k.DurableJobManager) => {
      const requestId = hc.clientRequest(raw.requestId);
      const retryOf = raw.retryOf === undefined ? undefined : hc.clientRequest(raw.retryOf);
      const { input } = await handleErrors(() => prepareJob({
        ...raw, prepRequestId: requestId, requestId: prepAttempt(requestId, retryOf),
      }, jobs));
      if (retryOf) {
        const classroom = await committedPrep(requestId, input);
        if (classroom) return { mode: 'ready' as const, classroom };
      }
      if (!jobs) return { mode: 'ready' as const, classroom: await prepInBackground(input) };
      const job = await jobs.start('classroom_prep', input);
      if (!samePrep(job.input, input) || job.input.retryOf !== retryOf) throw conflict('备课请求不一致。');
      return { mode: 'queued' as const, job };
    },
  };
}

export type EditableHandoutBaseline = {
  readonly classroomId: k.FactId;
  readonly rev: k.Revision;
  readonly handoutRev: number;
  readonly presentedIds: readonly string[];
  readonly answeredIds: readonly string[];
};

export async function readEditableHandoutBaseline(
  db: k.Db,
  sessionId: string,
): Promise<EditableHandoutBaseline | undefined> {
  return externalScope(db, { readOnly: true }).read(async (tx, check) => {
    const loaded = await readClassroom(tx, classroomId(sessionId), check);
    const held = await listMemoryHolds(tx);
    const doc = loaded.state.handout;
    if (
      loaded.carePause ||
      loaded.state.status !== 'active' ||
      loaded.state.pending ||
      !doc ||
      doc.archivedSnapshot ||
      held.has(loaded.fact.ref.id) ||
      held.has(loaded.state.sessionId)
    ) {
      return undefined;
    }
    return {
      classroomId: loaded.fact.ref.id,
      rev: loaded.fact.ref.rev,
      handoutRev: doc.rev,
      presentedIds: doc.blocks.filter(b => b.status === 'presented').map(b => b.id),
      answeredIds: doc.blocks.filter(b => b.status === 'answered').map(b => b.id),
    };
  }).catch(() => undefined);
}

export type EditHandoutBlocksToolOptions = {
  readonly requestId?: string;
  readonly expectedRev?: number;
  readonly expectedHandoutRev?: number;
  readonly expectedPresentedIds?: readonly string[];
  readonly expectedAnsweredIds?: readonly string[];
  readonly allowBankQuestions?: boolean;
  readonly authorize?: (tx: k.ReadTransaction) => Promise<void>;
  readonly maySend?: WorkspaceSourceRecipient;
  readonly track?: (witness: hc.WorkspaceWitness) => void;
};

export async function executeEditHandoutBlocksTool(
  db: k.Db,
  sessionId: string,
  args: Record<string, unknown>,
  options: EditHandoutBlocksToolOptions = {},
): Promise<string> {
  const fail = (code: Parameters<typeof guidedFailure>[1], field = 'operations') =>
    guidedFailure('edit_handout_blocks', code, field).content;
  if (!Array.isArray(args.operations) || !args.operations.length) return fail('invalid_args');
  if (args.operations.length > 8) return fail('limit_exceeded');
  if (args.operations.some(op => asRecord(op).op === 'present')) return fail('invalid_args');
  try {
    const classrooms = openClassrooms(db, await hc.studioModule('activity'), hc.createStudioCommandHooks());
    const reqId = options.requestId ?? k.stableId('ai-handout-patch', sessionId, randomUUID());
    const expectedRev = args.expectedRev ?? options.expectedRev;
    const expectedHandoutRev = args.expectedHandoutRev ?? options.expectedHandoutRev;
    const updated = await classrooms.patchHandout(
      classroomId(sessionId),
      {
        requestId: reqId,
        ...(expectedRev !== undefined ? { expectedRev } : {}),
        ...(expectedHandoutRev !== undefined ? { expectedHandoutRev } : {}),
        ...(options.expectedPresentedIds !== undefined ? { expectedPresentedIds: options.expectedPresentedIds } : {}),
        ...(options.expectedAnsweredIds !== undefined ? { expectedAnsweredIds: options.expectedAnsweredIds } : {}),
        operations: args.operations,
      },
      {
        strictQuestionRef: true,
        ...(options.allowBankQuestions !== undefined ? { allowBankQuestions: options.allowBankQuestions } : {}),
        ...(options.authorize ? { authorize: options.authorize } : {}),
        ...(options.maySend ? { maySend: options.maySend } : {}),
        ...(options.track ? { track: options.track } : {}),
        handoutGuard: {
          ...(options.expectedHandoutRev !== undefined ? { expectedHandoutRev: options.expectedHandoutRev } : {}),
          ...(options.expectedPresentedIds !== undefined ? { presentedIds: options.expectedPresentedIds } : {}),
          ...(options.expectedAnsweredIds !== undefined ? { answeredIds: options.expectedAnsweredIds } : {}),
        },
      },
    );
    return JSON.stringify({
      ok: true,
      classroomId: updated.id,
      rev: updated.rev,
      handoutRev: updated.handout?.rev,
      changedBlockIds: updated.changedBlockIds,
      ...(updated.replayed ? { replayed: true } : {}),
      summary: typeof args.summary === 'string' ? args.summary : '已原地更新未呈现讲义块。',
    });
  } catch (error) {
    if (error instanceof hc.RequestError) {
      if (error.cause instanceof clsView.ClassroomConflict) return fail(error.cause.reason);
      const code = error.responseCode;
      if (code === 'access_revoked' || code === 'not_found' || code === 'basis_stale' ||
          code === 'limit_exceeded' || code === 'evidence_not_opened') return fail(code);
      if (error.status === 400) return fail('invalid_args');
      if (error.status === 403) return fail('access_revoked');
      if (error.status === 404) return fail(k.isFactReadDenied(error.cause) ? 'access_revoked' : 'not_found');
      if (error.status === 409) return fail('version_conflict');
    }
    return fail('access_revoked');
  }
}
