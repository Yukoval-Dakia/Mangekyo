import {
  assertDeletionWatermark, assertUnburned, commandId, createAuthorizedFactReader, factId,
  listFactIds, readAvailable, readEdgeDirectory, stableId, undoCommand,
  type Db, type FactId, type FactSnapshot, type Json, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import {
  buildDegradedHandoutBlocks, seedClassroom,
} from '@mangekyo/module-activity/views/classroom';
import { bindClassroomRead } from '@mangekyo/module-activity/views/classroom-command-read';
import { buildHandoutFromDrafts, classroomPaperId } from '@mangekyo/module-activity/views/classroom-handout';
import { classroomCommand, classroomFact, classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { interactiveCheck, interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { materialType, storagePurpose } from '@mangekyo/module-activity/views/library-values';
import {
  projectSurfaceTargetedActions, projectTargetedActionLedger,
  type TargetedActionAccounting, type TargetedAttemptEvidence, type TargetedCorrectionEvidence,
} from '@mangekyo/module-activity/views/targeted-action';
import {
  issueTargetedActionCommand, isTargetedActionValue, prepareTargetedActionCommand, targetedAction,
  targetedActionKinds, targetedActionType,
  type TargetedAction, type TargetedActionKind, type TargetedBasisRef, type TargetedCandidateItem,
  type TargetedSurfaceRef,
} from '@mangekyo/module-activity/views/targeted-action-values';
import { studyTurn, studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import {
  allowsPurpose, isPositiveRevision, isUlid, ITEM_ID_PATTERN, optionalRecord, tryOr,
} from '@mangekyo/module-activity/views/validation';
import { workbookCorrection, workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { isPracticeWorkbookTx } from '@mangekyo/module-activity/views/workbook-operations';
import { feedbackOf, questionOf } from '@mangekyo/module-activity/views/workbook-read-helpers';
import {
  sameWorkbookJson, saveWorkbookPaperCommand, workbookAttempt, workbookAttemptType,
  workbookPaper, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import { assetType, questionAsset } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType, parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { findUnexposedVariantInPool, type VariantPoolEdge } from '@mangekyo/module-content/views/variant-pool';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { learningToolFallback, toolFailure, type LearningError } from '@mangekyo/teaching/learning-tools';
import { sealedAssessment } from '../classroom-workbook/sealed-practice.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import { confirmExternalSourceRead, createExternalSourceReader } from '../core/external-source-host.ts';
import {
  purpose, RequestError, stableId as hostStableId, storageRead, studioHost, studioLearner, studioModule, teachingRead,
  toWitness,
} from '../core/identity.ts';
import { readOwnStudyTurn } from '../core/reading.ts';
import { readWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import { bindLessonConcepts } from '../knowledge/classroom-concepts.ts';
import { readCurrentLearningObject } from '../knowledge/current-learning-object.ts';
import { inspectQuestion, loadExposedQuestionIds, readCurrentQuestionVerification } from '../knowledge/iqdb.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import type { WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import {
  isRefusedInTx, isTurnOnlyFact, verifyUndoCommandScope,
} from './action-guards.ts';
import { parseQuoteArg, verifyLearnerVerbatimQuote } from './takeaway-tools.ts';

type PrepareScope = Readonly<{
  turn: string;
  step: number;
  maySend: WorkspaceSourceRecipient;
  authorize: (tx: ReadTransaction) => Promise<void>;
  known: (id: string) => boolean;
  track: (w: WorkspaceWitness) => void;
  allowUnverifiedPractice?: boolean;
}>;

const TARGETED_LIST_LIMIT = 64;
const carePauseId = () => factId(hostStableId('care-pause', studioLearner));
const retryPrepare = (kind?: string) =>
  kind ? { tool: 'prepare_targeted_action', args: { kind } } : learningToolFallback('prepare_targeted_action');

function surfaceHref(kind: 'paper' | 'classroom' | 'material', id: FactId): string {
  if (kind === 'paper') return `/papers/${id}`;
  if (kind === 'classroom') return `/classroom/${id}`;
  return `/materials/saved/${id}`;
}

function isValidSurfaceFact(kind: TargetedSurfaceRef['kind'], fact: FactSnapshot): boolean {
  if (kind === 'paper') return fact.type === workbookPaperType;
  if (kind === 'classroom') return fact.type === classroomType;
  return fact.type === materialType || fact.type === intakeFactType || fact.type === captureSourceType;
}

function collectActionRefusalTargets(action: TargetedAction, extra: readonly string[] = []): Set<string> {
  const ids = new Set<string>([
    action.anchor.paperId,
    action.anchor.attemptId,
    action.anchor.surface.id,
    ...(action.anchor.sourceQuestionRef ? [action.anchor.sourceQuestionRef.id] : []),
    ...action.anchor.conceptIds,
    ...(action.items ?? []).flatMap(item => [item.questionId, ...(item.edgeId ? [item.edgeId] : [])]),
    ...(action.classroomDraft?.conceptIds ?? []),
    ...(action.classroomDraft?.currentObject ? [action.classroomDraft.currentObject.id] : []),
    ...action.basis.map(b => b.id),
    ...extra,
  ]);
  return ids;
}

async function isWeakAttemptItem(
  tx: ReadTransaction,
  attemptFact: FactSnapshot,
  attempt: ReturnType<typeof workbookAttempt>,
  itemId: string,
): Promise<boolean> {
  const fb = feedbackOf(attempt, itemId);
  if (!fb) return false;
  if (fb.result === 'incorrect' || fb.result === 'partial') return true;
  if (fb.result !== 'pending' || !attempt.paper.assessmentRelease) return false;
  const formal = await readWorkbookAssessment(tx, attempt.paper.assessmentRelease, attemptFact.ref)
    .catch(() => undefined);
  const outcomes = formal && 'result' in formal ? formal.result.outcomes : undefined;
  const scored = outcomes?.filter(o => o.itemId === itemId && o.state === 'scored') ?? [];
  if (!scored.length) return false;
  return scored.some(hit => {
    if (hit.state !== 'scored') return false;
    const max = attempt.paper.assessmentRelease?.items
      .find(i => i.itemId === itemId)?.criteria
      .find(c => c.criterionId === hit.criterionId)?.maximum ?? 1;
    return hit.earned < max;
  });
}

async function isQuestionEligibleForRelease(
  tx: ReadTransaction,
  read: Pick<ReadContext, 'fact'>,
  qId: FactId,
  maySend: WorkspaceSourceRecipient,
  held: ReadonlySet<string>,
  exposed: ReadonlySet<string>,
  allowUnverified: boolean,
): Promise<{ fact: FactSnapshot; prompt: string } | undefined> {
  if (held.has(qId) || exposed.has(qId)) return undefined;
  const qFact = await readAvailable(() => read.fact(qId, { mode: 'following' }));
  if (!qFact || qFact.type !== assetType || !maySend(qFact) || isCuriosityIsolated(qFact)) return undefined;
  if (!allowsPurpose(qFact.purpose, purpose)) return undefined;
  const asset = tryOr(() => questionAsset(qFact.value));
  if (!asset) return undefined;
  const inspected = await inspectQuestion(tx, qId, qFact.ref.rev, allowUnverified).catch(() => undefined);
  if (!inspected) return undefined;
  const ready = inspected.public.status === 'release_ready' ||
    (allowUnverified && Boolean(inspected.unverifiedBankContract));
  if (!ready) return undefined;
  return { fact: qFact, prompt: inspected.public.prompt.slice(0, 200) };
}

type PreparedSelection =
  | { readonly fail: LearningError }
  | {
      readonly ok: true;
      readonly data: TargetedAction;
      readonly witnesses: readonly WorkspaceWitness[];
      readonly publicItems: readonly Readonly<{ questionId: string; rev: number; prompt: string }>[];
    };

export async function executePrepareTargetedAction(
  db: Db,
  args: Record<string, unknown>,
  scope: PrepareScope,
) {
  const kind = args.kind;
  if (!targetedActionKinds.includes(kind as TargetedActionKind)) {
    return toolFailure('invalid_args', '请选择有效的靶向行动类型。', retryPrepare(), 'kind');
  }
  const actionKind = kind as TargetedActionKind;
  const rawAnchor = optionalRecord(args.anchor);
  if (
    !rawAnchor ||
    typeof rawAnchor.paperId !== 'string' || !isUlid(rawAnchor.paperId) ||
    !isPositiveRevision(rawAnchor.paperRev) ||
    typeof rawAnchor.attemptId !== 'string' || !isUlid(rawAnchor.attemptId) ||
    !isPositiveRevision(rawAnchor.attemptRev) ||
    typeof rawAnchor.itemId !== 'string' || !ITEM_ID_PATTERN.test(rawAnchor.itemId)
  ) {
    return toolFailure('invalid_args', '请提供有效的薄弱题位锚点（原卷、作答、版本与题位）。',
      retryPrepare(actionKind), 'anchor');
  }
  const hasSurface = rawAnchor.surfaceKind !== undefined || rawAnchor.surfaceId !== undefined ||
    rawAnchor.surfaceRev !== undefined;
  if (hasSurface && (
    (rawAnchor.surfaceKind !== 'paper' && rawAnchor.surfaceKind !== 'classroom' &&
      rawAnchor.surfaceKind !== 'material') ||
    typeof rawAnchor.surfaceId !== 'string' || !isUlid(rawAnchor.surfaceId) ||
    !isPositiveRevision(rawAnchor.surfaceRev)
  )) {
    return toolFailure('invalid_args', '目标表面引用格式无效。', retryPrepare(actionKind), 'anchor');
  }
  const requestQuote = args.requestQuote === undefined ? undefined : parseQuoteArg(args.requestQuote, 240);
  if (args.requestQuote !== undefined && !requestQuote) {
    return toolFailure('invalid_args', 'requestQuote 须为有效的本轮学习者逐字原话位置。',
      retryPrepare(actionKind), 'requestQuote');
  }
  if (actionKind === 'targeted_classroom') {
    if (args.count !== undefined || args.candidateQuestionIds !== undefined) {
      return toolFailure('invalid_args', '靶向课堂不接受题数或题号列表参数。', retryPrepare(actionKind), 'count');
    }
    if (args.minutes !== undefined &&
        (typeof args.minutes !== 'number' || !Number.isSafeInteger(args.minutes) ||
          args.minutes < 5 || args.minutes > 90)) {
      return toolFailure('invalid_args', '靶向课堂时长须在 5–90 分钟之间。', retryPrepare(actionKind), 'minutes');
    }
  } else {
    if (args.count !== undefined &&
        (typeof args.count !== 'number' || !Number.isSafeInteger(args.count) ||
          args.count < 1 || args.count > 5)) {
      return toolFailure('invalid_args', '靶向微卷与同构变式题数须为 1–5 题。', retryPrepare(actionKind), 'count');
    }
    if (args.candidateQuestionIds !== undefined) {
      if (
        !Array.isArray(args.candidateQuestionIds) ||
        args.candidateQuestionIds.length < 1 ||
        args.candidateQuestionIds.length > 5 ||
        !args.candidateQuestionIds.every(v => typeof v === 'string' && isUlid(v)) ||
        new Set(args.candidateQuestionIds).size !== args.candidateQuestionIds.length
      ) {
        return toolFailure('invalid_args', '候选题目列表须为 1–5 个不重复的有效题目 ID。',
          retryPrepare(actionKind), 'candidateQuestionIds');
      }
      if (typeof args.count === 'number' && args.count !== args.candidateQuestionIds.length) {
        return toolFailure('invalid_args', '题数与候选题目列表长度不一致。', retryPrepare(actionKind), 'count');
      }
    }
  }
  const paperId = factId(rawAnchor.paperId);
  const paperRev = rawAnchor.paperRev as Revision;
  const attemptId = factId(rawAnchor.attemptId);
  const attemptRev = rawAnchor.attemptRev as Revision;
  const itemId = rawAnchor.itemId;
  if (!scope.known(attemptId) || !scope.known(paperId)) {
    return toolFailure('evidence_not_opened', '请先打开该原卷与对应作答，再准备靶向行动候选。',
      { tool: 'open_learning', args: { refs: !scope.known(paperId) ? paperId : attemptId } }, 'anchor');
  }
  if (hasSurface && !scope.known(rawAnchor.surfaceId as string)) {
    return toolFailure('evidence_not_opened', '请先打开目标表面对象，再准备靶向行动候选。',
      { tool: 'open_learning', args: { refs: rawAnchor.surfaceId as string } }, 'anchor');
  }

  const selection = await confirmExternalSourceRead<PreparedSelection>(db, studioLearner, async (tx, check) => {
    await scope.authorize(tx);
    if ((await readCarePause(storageRead(tx), carePauseId())).active) {
      return { fail: toolFailure('access_revoked', '当前处于关怀暂停期，暂不准备靶向行动候选。', retryPrepare(actionKind)) };
    }
    const turnFact = await readAvailable(() => readOwnStudyTurn(tx, scope.turn));
    if (isTurnOnlyFact(turnFact)) {
      return { fail: toolFailure('access_revoked', '仅本轮对话不支持持久化靶向行动候选。', retryPrepare(actionKind)) };
    }
    const held = await listMemoryHolds(tx);
    if (
      held.has(paperId) ||
      held.has(attemptId) ||
      (hasSurface && held.has(rawAnchor.surfaceId as string)) ||
      (requestQuote && held.has(requestQuote.sourceId))
    ) {
      return { fail: toolFailure('access_revoked', '所选题位或其来源当前不可用于生成候选。', retryPrepare(actionKind)) };
    }
    if (requestQuote) {
      const checked = await verifyLearnerVerbatimQuote(tx, requestQuote, held, scope.maySend, scope.turn);
      if (!checked.ok) {
        return { fail: toolFailure(checked.code, checked.message, retryPrepare(actionKind), 'requestQuote') };
      }
    }
    const initialSealIds = [paperId, attemptId, ...(hasSurface ? [rawAnchor.surfaceId as string] : [])];
    const sealed = await isPracticeWorkbookTx(tx, paperId) ||
      (hasSurface && rawAnchor.surfaceKind === 'paper' && rawAnchor.surfaceId !== paperId &&
        await isPracticeWorkbookTx(tx, factId(rawAnchor.surfaceId as string))) ||
      await sealedAssessment(tx, initialSealIds, { includeClassroom: true, filterUlids: false });
    if (sealed) {
      return { fail: toolFailure('access_revoked', '封闭测评不支持生成靶向练习或课堂候选。', retryPrepare(actionKind)) };
    }
    const reader = createExternalSourceReader(tx, { purpose, recipient: scope.maySend, check });
    const paperFact = await readAvailable(() => reader.fact(paperId, { mode: 'following' }));
    if (!paperFact || paperFact.type !== workbookPaperType || isCuriosityIsolated(paperFact) ||
        !scope.maySend(paperFact)) {
      return { fail: toolFailure('access_revoked', '原卷当前未获教学授权或不可读取。', retryPrepare(actionKind)) };
    }
    if (paperFact.ref.rev !== paperRev) {
      return { fail: toolFailure('version_conflict', '原卷版本已变化，请重新打开后再准备候选。',
        { tool: 'open_learning', args: { refs: paperId } }, 'anchor') };
    }
    const paper = tryOr(() => workbookPaper(paperFact.value));
    const paperItem = paper && questionOf(paper, itemId);
    if (!paper || !paperItem) {
      return { fail: toolFailure('not_found', '原卷当前版本中不存在所选题位。', retryPrepare(actionKind), 'anchor') };
    }
    const attemptFact = await readAvailable(() => reader.fact(attemptId, { mode: 'following' }));
    if (!attemptFact || attemptFact.type !== workbookAttemptType ||
        isCuriosityIsolated(attemptFact) || !scope.maySend(attemptFact)) {
      return { fail: toolFailure('access_revoked', '原答当前未获教学授权或不可读取。', retryPrepare(actionKind)) };
    }
    if (attemptFact.ref.rev !== attemptRev) {
      return { fail: toolFailure('version_conflict', '作答版本已变化，请重新打开后再准备候选。',
        { tool: 'open_learning', args: { refs: attemptId } }, 'anchor') };
    }
    const attempt = tryOr(() => workbookAttempt(attemptFact.value));
    if (!attempt || attempt.paperId !== paperId || !sameWorkbookJson(attempt.paper, paper) ||
        !questionOf(attempt.paper, itemId) || !feedbackOf(attempt, itemId)) {
      return { fail: toolFailure('basis_stale', '作答与当前原卷题位不匹配。', retryPrepare(actionKind), 'anchor') };
    }
    if (!(await isWeakAttemptItem(tx, attemptFact, attempt, itemId))) {
      return {
        fail: toolFailure(
          'invalid_args',
          '所选题位不是薄弱题位（须为错题或部分正确），无法作为靶向行动锚点。',
          retryPrepare(actionKind),
          'anchor',
        ),
      };
    }

    const basisMap = new Map<string, TargetedBasisRef>();
    const witnessMap = new Map<string, WorkspaceWitness>();
    const addBasis = (fact: FactSnapshot) => {
      const ref: TargetedBasisRef = {
        id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, type: fact.type,
      };
      basisMap.set(fact.ref.id, ref);
      witnessMap.set(fact.ref.id, toWitness(fact, 'following'));
    };
    addBasis(paperFact);
    addBasis(attemptFact);

    let sourceQuestionRef: TargetedAction['anchor']['sourceQuestionRef'];
    if (paperItem.sourceQuestionRef) {
      const srcId = factId(paperItem.sourceQuestionRef.id);
      if (held.has(srcId)) {
        return { fail: toolFailure('access_revoked', '所选题位的题目来源当前不可用。', retryPrepare(actionKind)) };
      }
      const srcFact = await readAvailable(() => reader.fact(srcId, { mode: 'following' }));
      if (!srcFact || srcFact.type !== assetType || isCuriosityIsolated(srcFact) || !scope.maySend(srcFact)) {
        return { fail: toolFailure('access_revoked', '题位来源题当前未获教学授权。', retryPrepare(actionKind)) };
      }
      if (srcFact.ref.rev !== paperItem.sourceQuestionRef.rev) {
        return { fail: toolFailure('version_conflict', '题位对应的题库题版已漂移，请刷新后重试。',
          retryPrepare(actionKind), 'anchor') };
      }
      sourceQuestionRef = { id: srcId, rev: srcFact.ref.rev, accessEpoch: srcFact.accessEpoch };
      addBasis(srcFact);
    }

    const rawConceptIds = new Set<string>(paperItem.conceptIds ?? []);
    if (sourceQuestionRef) {
      const targetEdges = await readEdgeDirectory(tx, {
        anchors: [sourceQuestionRef.id], direction: 'out', relations: ['targets_concept'],
        purpose, limit: 32,
      });
      for (const row of targetEdges) {
        if (held.has(row.id)) continue;
        const parsed = tryOr(() => parseKnowledgeEdge(row.data));
        if (parsed?.kind === 'targets_concept' && parsed.to.kind === 'concept') {
          rawConceptIds.add(parsed.to.sourceUse.id);
        }
      }
    }
    const conceptIds: FactId[] = [];
    for (const rawId of rawConceptIds) {
      if (held.has(rawId)) continue;
      const cId = factId(rawId);
      const cFact = await readAvailable(() => reader.fact(cId, { mode: 'following' }));
      if (!cFact || cFact.type !== assetType || isCuriosityIsolated(cFact) || !scope.maySend(cFact)) continue;
      const cVal = optionalRecord(cFact.value);
      if (cVal?.kind !== 'concept' || cVal.mergedInto) continue;
      conceptIds.push(cId);
      addBasis(cFact);
      if (conceptIds.length >= 12) break;
    }

    let surface: TargetedSurfaceRef = {
      kind: 'paper', id: paperId, rev: paperRev, itemId, href: surfaceHref('paper', paperId),
    };
    let surfaceFact: FactSnapshot = paperFact;
    if (hasSurface) {
      const sKind = rawAnchor.surfaceKind as 'paper' | 'classroom' | 'material';
      const sId = factId(rawAnchor.surfaceId as string);
      const sRev = rawAnchor.surfaceRev as Revision;
      const sFact = await readAvailable(() => reader.fact(sId, { mode: 'following' }));
      if (!sFact || !isValidSurfaceFact(sKind, sFact) || isCuriosityIsolated(sFact) || !scope.maySend(sFact)) {
        return { fail: toolFailure('access_revoked', '指定的目标表面类型无效或未获教学授权。', retryPrepare(actionKind)) };
      }
      if (sFact.ref.rev !== sRev) {
        return { fail: toolFailure('version_conflict', '目标表面版本已变化。', retryPrepare(actionKind), 'anchor') };
      }
      surfaceFact = sFact;
      addBasis(sFact);
      surface = {
        kind: sKind, id: sId, rev: sRev,
        ...(sKind === 'paper' ? { itemId } : {}),
        href: surfaceHref(sKind, sId),
      };
    }

    const nowIso = new Date().toISOString();
    const anchor: TargetedAction['anchor'] = {
      paperId, paperRev, paperAccessEpoch: paperFact.accessEpoch,
      attemptId, attemptRev, attemptAccessEpoch: attemptFact.accessEpoch,
      itemId,
      ...(sourceQuestionRef ? { sourceQuestionRef } : {}),
      conceptIds,
      surface,
    };

    if (actionKind === 'targeted_classroom') {
      let currentObject: NonNullable<TargetedAction['classroomDraft']>['currentObject'];
      if (surface.kind === 'material') {
        currentObject = {
          kind: 'material',
          id: surface.id,
          rev: surfaceFact.ref.rev,
          accessEpoch: surfaceFact.accessEpoch,
        };
      }
      if (!conceptIds.length && !currentObject) {
        return { fail: toolFailure('not_found', '该题位没有可用的获准知识点或材料依据，无法准备靶向课堂候选。',
          retryPrepare(actionKind)) };
      }
      const topic = typeof args.topic === 'string' && args.topic.trim()
        ? args.topic.trim().slice(0, 160) : `${paper.title} · 题位 ${itemId} 靶向突破`;
      const minutes = typeof args.minutes === 'number' ? args.minutes : 20;
      const rationale = typeof args.rationale === 'string' && args.rationale.trim()
        ? args.rationale.trim().slice(0, 240) : undefined;
      const title = typeof args.title === 'string' && args.title.trim()
        ? args.title.trim().slice(0, 160) : topic;
      const data: TargetedAction = {
        version: 1,
        kind: 'targeted_classroom',
        stage: 'candidate',
        title,
        anchor,
        classroomDraft: {
          topic, minutes, conceptIds,
          ...(rationale ? { rationale } : {}),
          ...(currentObject ? { currentObject } : {}),
        },
        issuance: null,
        basis: [...basisMap.values()],
        createdAt: nowIso,
        ...(isUlid(scope.turn) ? { turnId: factId(scope.turn) } : {}),
      };
      const refusalIds = collectActionRefusalTargets(
        data, requestQuote ? [requestQuote.sourceId] : [],
      );
      if (await isRefusedInTx(tx, refusalIds)) {
        return {
          fail: toolFailure('access_revoked', '学习者已明确拒绝该主题或目标表面推荐，暂不生成候选。',
            retryPrepare(actionKind)),
        };
      }
      return { ok: true, data, witnesses: [...witnessMap.values()], publicItems: [] };
    }

    const requestedIds = Array.isArray(args.candidateQuestionIds)
      ? (args.candidateQuestionIds as string[]).map(id => factId(id))
      : undefined;
    const explicitCount = typeof args.count === 'number' ? args.count : undefined;
    const desiredCount = explicitCount ??
      (requestedIds ? requestedIds.length : actionKind === 'isomorphic_variant' ? 1 : 3);
    const exposed = await loadExposedQuestionIds(tx);
    const allowUnverified = scope.allowUnverifiedPractice === true;
    const chosen: TargetedCandidateItem[] = [];
    const publicItems: { questionId: string; rev: number; prompt: string }[] = [];

    if (actionKind === 'isomorphic_variant') {
      if (!sourceQuestionRef) {
        return { fail: toolFailure('not_found', '该题位没有绑定的源题，无法查找同构变式。', retryPrepare(actionKind)) };
      }
      const rawEdges = await readEdgeDirectory(tx, {
        anchors: [sourceQuestionRef.id], direction: 'both', relations: ['variant_of'],
        purpose, limit: 64,
      });
      const poolEdges: VariantPoolEdge[] = [];
      const edgeFacts = new Map<FactId, FactSnapshot>();
      for (const row of rawEdges) {
        if (held.has(row.id)) continue;
        const eFact = await readAvailable(() => reader.fact(row.id, { mode: 'following' }));
        if (!eFact || eFact.type !== knowledgeEdgeType || !scope.maySend(eFact)) continue;
        const parsed = tryOr(() => parseKnowledgeEdge(eFact.value));
        if (!parsed || parsed.kind !== 'variant_of') continue;
        poolEdges.push({ id: eFact.ref.id, edge: parsed });
        edgeFacts.set(eFact.ref.id, eFact);
      }
      const exclude = new Set<string>();
      const requestedSet = requestedIds ? new Set<string>(requestedIds) : undefined;
      while (chosen.length < desiredCount) {
        const pick = await findUnexposedVariantInPool({
          sourceQuestionId: sourceQuestionRef.id,
          edges: poolEdges,
          excludeIds: exclude,
          isExposed: async qId => exposed.has(qId) || held.has(qId) ||
            (requestedSet !== undefined && !requestedSet.has(qId)),
        });
        if (!pick) break;
        exclude.add(pick.questionId);
        const eligible = await isQuestionEligibleForRelease(
          tx, reader, pick.questionId, scope.maySend, held, exposed, allowUnverified,
        );
        if (!eligible) continue;
        const eFact = edgeFacts.get(pick.edgeId);
        if (!eFact) continue;
        addBasis(eligible.fact);
        addBasis(eFact);
        chosen.push({
          questionId: eligible.fact.ref.id,
          rev: eligible.fact.ref.rev,
          accessEpoch: eligible.fact.accessEpoch,
          relation: 'variant_of',
          edgeId: eFact.ref.id,
          edgeRev: eFact.ref.rev,
          edgeAccessEpoch: eFact.accessEpoch,
        });
        publicItems.push({ questionId: eligible.fact.ref.id, rev: eligible.fact.ref.rev, prompt: eligible.prompt });
      }
      if (
        !chosen.length ||
        (explicitCount !== undefined && chosen.length < explicitCount) ||
        (requestedIds && chosen.length !== requestedIds.length)
      ) {
        return { fail: toolFailure('not_found', '当前没有符合防剧透与未曝光条件的合格同构变式，未补造题目。',
          retryPrepare(actionKind)) };
      }
    } else {
      const candidatePool = new Map<FactId, { relation: TargetedCandidateItem['relation']; edge?: FactSnapshot }>();
      if (conceptIds.length) {
        const edges = await readEdgeDirectory(tx, {
          anchors: conceptIds, direction: 'in', relations: ['targets_concept'], purpose, limit: 64,
        });
        for (const row of edges) {
          if (held.has(row.id)) continue;
          const eFact = await readAvailable(() => reader.fact(row.id, { mode: 'following' }));
          if (!eFact || eFact.type !== knowledgeEdgeType || !scope.maySend(eFact)) continue;
          const parsed = tryOr(() => parseKnowledgeEdge(eFact.value));
          if (!parsed || parsed.kind !== 'targets_concept' || parsed.from.kind !== 'question') continue;
          const qId = parsed.from.sourceUse.id;
          if (!candidatePool.has(qId)) candidatePool.set(qId, { relation: 'same_concept', edge: eFact });
        }
      }
      if (sourceQuestionRef) {
        const vEdges = await readEdgeDirectory(tx, {
          anchors: [sourceQuestionRef.id], direction: 'both', relations: ['variant_of'], purpose, limit: 32,
        });
        for (const row of vEdges) {
          if (held.has(row.id)) continue;
          const eFact = await readAvailable(() => reader.fact(row.id, { mode: 'following' }));
          if (!eFact || eFact.type !== knowledgeEdgeType || !scope.maySend(eFact)) continue;
          const parsed = tryOr(() => parseKnowledgeEdge(eFact.value));
          if (!parsed || parsed.kind !== 'variant_of') continue;
          const other = parsed.from.sourceUse.id === sourceQuestionRef.id
            ? parsed.to.sourceUse.id : parsed.from.sourceUse.id;
          if (other !== sourceQuestionRef.id && !candidatePool.has(other)) {
            candidatePool.set(other, { relation: 'variant_of', edge: eFact });
          }
        }
      }
      const orderedIds = requestedIds
        ? requestedIds
        : [...candidatePool.keys()].filter(id => !exposed.has(id)).sort((a, b) => a.localeCompare(b));
      for (const qId of orderedIds) {
        if (chosen.length >= desiredCount) break;
        if (exposed.has(qId)) continue;
        const meta = candidatePool.get(qId);
        if (!meta) continue;
        if (sourceQuestionRef && qId === sourceQuestionRef.id) continue;
        const eligible = await isQuestionEligibleForRelease(
          tx, reader, qId, scope.maySend, held, exposed, allowUnverified,
        );
        if (!eligible) continue;
        addBasis(eligible.fact);
        if (meta.edge) addBasis(meta.edge);
        chosen.push({
          questionId: eligible.fact.ref.id,
          rev: eligible.fact.ref.rev,
          accessEpoch: eligible.fact.accessEpoch,
          relation: meta.relation,
          ...(meta.edge
            ? { edgeId: meta.edge.ref.id, edgeRev: meta.edge.ref.rev, edgeAccessEpoch: meta.edge.accessEpoch }
            : {}),
        });
        publicItems.push({ questionId: eligible.fact.ref.id, rev: eligible.fact.ref.rev, prompt: eligible.prompt });
      }
      if (
        !chosen.length ||
        (explicitCount !== undefined && chosen.length < explicitCount) ||
        (requestedIds && chosen.length !== requestedIds.length)
      ) {
        return { fail: toolFailure('not_found', '当前没有足够的合格未曝光题库题目可组成微卷，未补造题目。',
          retryPrepare(actionKind)) };
      }
    }

    const defaultTitle = actionKind === 'isomorphic_variant'
      ? `${paper.title} · 题位 ${itemId} 同构变式`
      : `${paper.title} · 题位 ${itemId} 靶向微卷`;
    const title = typeof args.title === 'string' && args.title.trim()
      ? args.title.trim().slice(0, 160) : defaultTitle;
    const data: TargetedAction = {
      version: 1,
      kind: actionKind,
      stage: 'candidate',
      title,
      anchor,
      items: chosen,
      issuance: null,
      basis: [...basisMap.values()],
      createdAt: nowIso,
      ...(isUlid(scope.turn) ? { turnId: factId(scope.turn) } : {}),
    };
    const itemSeal = await sealedAssessment(
      tx, chosen.map(item => item.questionId), { includeClassroom: true, filterUlids: false },
    );
    if (itemSeal) {
      return { fail: toolFailure('access_revoked', '候选题目涉及封闭测评，暂不生成候选。', retryPrepare(actionKind)) };
    }
    const refusalIds = collectActionRefusalTargets(data, requestQuote ? [requestQuote.sourceId] : []);
    if (await isRefusedInTx(tx, refusalIds)) {
      return {
        fail: toolFailure('access_revoked', '学习者已明确拒绝相关主题、题目或表面推荐，暂不生成候选。',
          retryPrepare(actionKind)),
      };
    }
    return { ok: true, data, witnesses: [...witnessMap.values()], publicItems };
  });

  if ('fail' in selection) return selection.fail;
  const host = studioHost(db, { actor: 'companion' });
  const cmdId = commandId(hostStableId('prepare-targeted-action', scope.turn, String(scope.step)));
  const candidateId = factId(hostStableId('targeted-action', cmdId));
  const activity = await studioModule('activity');
  return host.lockedTx(async tx => {
    await scope.authorize(tx);
    if ((await readCarePause(storageRead(tx), carePauseId())).active) {
      return toolFailure('access_revoked', '当前处于关怀暂停期，未写入靶向行动。', retryPrepare(actionKind));
    }
    if (isTurnOnlyFact(await readAvailable(() => readOwnStudyTurn(tx, scope.turn)))) {
      return toolFailure('access_revoked', '仅本轮对话不支持持久化靶向行动候选。', retryPrepare(actionKind));
    }
    const held = await listMemoryHolds(tx);
    const refusalIds = collectActionRefusalTargets(
      selection.data, requestQuote ? [requestQuote.sourceId] : [],
    );
    if ([...refusalIds].some(id => held.has(id))) {
      return toolFailure('access_revoked', '候选依据已暂缓，未写入靶向行动。', retryPrepare(actionKind));
    }
    if (await isRefusedInTx(tx, refusalIds)) {
      return toolFailure('access_revoked', '存在有效拒绝约束，未写入靶向行动。', retryPrepare(actionKind));
    }
    const sealIds = [
      selection.data.anchor.paperId,
      selection.data.anchor.attemptId,
      selection.data.anchor.surface.id,
      ...(selection.data.items ?? []).map(i => i.questionId),
    ];
    if (
      await isPracticeWorkbookTx(tx, selection.data.anchor.paperId) ||
      await sealedAssessment(tx, sealIds, { includeClassroom: true, filterUlids: false })
    ) {
      return toolFailure('access_revoked', '封闭测评状态已变化，未写入靶向行动。', retryPrepare(actionKind));
    }
    if (selection.data.items?.length) {
      const exposedNow = await loadExposedQuestionIds(tx);
      if (selection.data.items.some(item => exposedNow.has(item.questionId))) {
        return toolFailure('not_found', '候选题目已曝光，未写入靶向行动。', retryPrepare(actionKind));
      }
    }
    const surfaceClassroomId = selection.data.anchor.surface.kind === 'classroom'
      ? selection.data.anchor.surface.id : undefined;
    const handle = host.boundHandler([activity], createStudioCommandHooks(), tx, surfaceClassroomId ? {
      bindCommandRead: (locked, _req, base) => ({
        ...base,
        fact: (id, opts) => id === surfaceClassroomId ? teachingRead(locked).fact(id, opts) : base.fact(id, opts),
      }),
    } : undefined);
    const receipt = await handle({
      actor: 'companion',
      id: cmdId,
      type: prepareTargetedActionCommand,
      purpose: storagePurpose,
      input: { id: candidateId, data: selection.data } as Json,
    });
    const written = receipt.wrote[0];
    if (receipt.state !== 'done' || written?.id !== candidateId) {
      return toolFailure('execution_failed', '靶向候选未写入。', retryPrepare(actionKind));
    }
    selection.witnesses.forEach(scope.track);
    return {
      ok: true as const,
      data: {
        candidateId,
        rev: written.rev,
        kind: selection.data.kind,
        title: selection.data.title,
        stage: 'candidate' as const,
        autonomy: 'yellow' as const,
        level: 2 as const,
        confirmationRequired: true,
        accounting: {
          prepared: true,
          issued: false,
          answered: false,
          graded: false,
          corrected: false,
        },
        anchor: {
          paperId: selection.data.anchor.paperId,
          paperRev: selection.data.anchor.paperRev,
          attemptId: selection.data.anchor.attemptId,
          attemptRev: selection.data.anchor.attemptRev,
          itemId: selection.data.anchor.itemId,
          surface: selection.data.anchor.surface,
        },
        ...(selection.publicItems.length ? { items: selection.publicItems } : {}),
        ...(selection.data.classroomDraft ? { classroomDraft: selection.data.classroomDraft } : {}),
        undo_token: cmdId,
      },
    };
  });
}

async function verifyActionBasisCurrent(
  tx: ReadTransaction,
  action: TargetedAction,
  held: ReadonlySet<string>,
  requireTeaching: boolean,
): Promise<boolean> {
  const ids = new Set<FactId>([
    action.anchor.paperId,
    action.anchor.attemptId,
    action.anchor.surface.id,
    ...(action.anchor.sourceQuestionRef ? [action.anchor.sourceQuestionRef.id] : []),
    ...action.anchor.conceptIds,
    ...(action.items ?? []).flatMap(item => [item.questionId, ...(item.edgeId ? [item.edgeId] : [])]),
    ...(action.classroomDraft?.conceptIds ?? []),
    ...(action.classroomDraft?.currentObject ? [action.classroomDraft.currentObject.id] : []),
    ...action.basis.map(b => b.id),
  ]);
  for (const id of ids) {
    if (held.has(id)) return false;
  }
  try {
    await assertUnburned(tx, 'fact', [...ids]);
  } catch {
    return false;
  }
  const reader = createAuthorizedFactReader(tx, requireTeaching ? purpose : storagePurpose, () => true);
  for (const b of action.basis) {
    const fact = await readAvailable(() => reader.fact(b.id, { mode: 'following' }));
    if (!fact || fact.type !== b.type || fact.ref.rev !== b.rev || fact.accessEpoch !== b.accessEpoch) {
      return false;
    }
    if (isCuriosityIsolated(fact)) return false;
  }
  return true;
}

async function readTargetedActionInTx(
  tx: ReadTransaction,
  candidateId: FactId,
): Promise<TargetedActionAccounting | null> {
  const held = await listMemoryHolds(tx);
  if (held.has(candidateId)) return null;
  const fact = await readAvailable(() => storageRead(tx).fact(candidateId, { mode: 'following' }));
  if (!fact || fact.type !== targetedActionType || !isTargetedActionValue(fact.value)) return null;
  const action = targetedAction(fact.value);
  if (!(await verifyActionBasisCurrent(tx, action, held, true))) return null;
  let issuedValid = false;
  const attempts: TargetedAttemptEvidence[] = [];
  const corrections: TargetedCorrectionEvidence[] = [];
  let classroomProgress: { exists: boolean; answeredCount: number; gradedCount: number } | undefined;

  if (action.stage === 'issued' && action.issuance) {
    const issuedAtMs = Date.parse(action.issuance.issuedAt);
    if (action.issuance.kind === 'paper') {
      const issuedPaperId = action.issuance.paperId;
      if (held.has(issuedPaperId)) return null;
      const issuedPaper = await readAvailable(() =>
        storageRead(tx).fact(issuedPaperId, { mode: 'following' }));
      if (
        issuedPaper &&
        issuedPaper.type === workbookPaperType &&
        issuedPaper.ref.rev === action.issuance.paperRev &&
        !held.has(issuedPaper.ref.id)
      ) {
        issuedValid = true;
        const attemptIds = await listFactIds(tx, {
          types: [workbookAttemptType],
          purpose: storagePurpose,
          jsonField: ['paperId', issuedPaper.ref.id],
          order: 'created_desc',
          limit: 20,
        });
        const issuedAttemptIds = new Set<string>();
        for (const aId of attemptIds) {
          if (held.has(aId)) continue;
          const aFact = await readAvailable(() => storageRead(tx).fact(aId, { mode: 'following' }));
          if (!aFact || aFact.type !== workbookAttemptType) continue;
          const att = tryOr(() => workbookAttempt(aFact.value));
          if (!att || att.paperId !== issuedPaper.ref.id) continue;
          issuedAttemptIds.add(aId);
          const formal = att.paper.assessmentRelease
            ? await readWorkbookAssessment(tx, att.paper.assessmentRelease, aFact.ref).catch(() => undefined)
            : undefined;
          const formalOutcomes = formal && 'result' in formal ? formal.result.outcomes : undefined;
          const outcomes = att.feedback.map(fb => {
            if (fb.result !== 'pending') return { itemId: fb.questionId, result: fb.result };
            const hit = formalOutcomes?.find(o => o.itemId === fb.questionId && o.state === 'scored');
            if (!hit || hit.state !== 'scored') return { itemId: fb.questionId, result: fb.result };
            const max = att.paper.assessmentRelease?.items
              .find(i => i.itemId === fb.questionId)?.criteria
              .find(c => c.criterionId === hit.criterionId)?.maximum ?? 1;
            const verdict = hit.earned >= max ? 'correct' : hit.earned > 0 ? 'partial' : 'incorrect';
            return { itemId: fb.questionId, result: verdict };
          });
          attempts.push({
            attemptId: aFact.ref.id,
            attemptRev: aFact.ref.rev,
            submittedAt: att.submittedAt,
            outcomes,
          });
        }
        if (issuedAttemptIds.size > 0) {
          const corrIds = await listFactIds(tx, {
            types: [workbookCorrectionType],
            purpose: storagePurpose,
            jsonField: ['paperId', issuedPaper.ref.id],
            order: 'created_desc',
            limit: 64,
          });
          for (const cId of corrIds) {
            if (held.has(cId)) continue;
            const cFact = await readAvailable(() => storageRead(tx).fact(cId, { mode: 'following' }));
            if (!cFact || cFact.type !== workbookCorrectionType) continue;
            const corr = tryOr(() => workbookCorrection(cFact.value));
            if (!corr || corr.paperId !== issuedPaper.ref.id) continue;
            if (!issuedAttemptIds.has(corr.attempt.id)) continue;
            if (Number.isFinite(issuedAtMs) && Date.parse(corr.correctedAt) < issuedAtMs) continue;
            corrections.push({
              correctionId: cFact.ref.id,
              attemptId: corr.attempt.id,
              itemId: corr.itemId,
              correctedAt: corr.correctedAt,
            });
          }
        }
      }
    } else {
      const { classroomId, sessionId, classroomRev } = action.issuance;
      if (held.has(classroomId) || held.has(sessionId)) return null;
      const room = await readAvailable(() => teachingRead(tx).fact(classroomId, { mode: 'following' }));
      const pinnedRoom = room && room.ref.rev >= classroomRev
        ? await readAvailable(() => teachingRead(tx).fact(classroomId, { mode: 'pinned', rev: classroomRev }))
        : undefined;
      const turnFact = await readAvailable(() => teachingRead(tx).fact(sessionId, { mode: 'following' }));
      const parsedRoom = room?.type === classroomType ? tryOr(() => classroomFact(room.value)) : undefined;
      const parsedPinned = pinnedRoom?.type === classroomType
        ? tryOr(() => classroomFact(pinnedRoom.value)) : undefined;
      const parsedTurn = turnFact?.type === studyTurnType ? tryOr(() => studyTurn(turnFact.value)) : undefined;
      if (
        parsedRoom &&
        parsedPinned &&
        parsedTurn &&
        parsedRoom.sessionId === sessionId &&
        parsedPinned.sessionId === sessionId &&
        parsedTurn.sessionId === sessionId
      ) {
        issuedValid = true;
        const checkIds = await listFactIds(tx, {
          types: [interactiveCheckType],
          purpose: storagePurpose,
          jsonField: ['sessionId', sessionId],
          limit: 32,
        });
        const sessionChecks: { id: FactId; outcome: string; occurredAt: string }[] = [];
        let answeredCount = 0;
        let gradedCount = 0;
        for (const cid of checkIds) {
          if (held.has(cid)) continue;
          const cFact = await readAvailable(() => storageRead(tx).fact(cid, { mode: 'following' }));
          if (!cFact) continue;
          const parsed = tryOr(() => interactiveCheck(cFact.value));
          if (!parsed || parsed.outcome === 'skipped') continue;
          if (Number.isFinite(issuedAtMs) && Date.parse(parsed.occurredAt) < issuedAtMs) continue;
          answeredCount += 1;
          if (parsed.outcome === 'correct' || parsed.outcome === 'incorrect') {
            gradedCount += 1;
            sessionChecks.push({ id: cFact.ref.id, outcome: parsed.outcome, occurredAt: parsed.occurredAt });
          }
        }
        classroomProgress = { exists: true, answeredCount, gradedCount };
        sessionChecks.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
        let sawIncorrect = false;
        for (const chk of sessionChecks) {
          if (chk.outcome === 'incorrect') {
            sawIncorrect = true;
          } else if (sawIncorrect && chk.outcome === 'correct') {
            corrections.push({
              correctionId: chk.id,
              attemptId: sessionId,
              itemId: action.anchor.itemId,
              correctedAt: chk.occurredAt,
            });
          }
        }
        const roomPaperIds = (parsedRoom.handout?.blocks ?? [])
          .filter(b => b.kind === 'question')
          .map(b => classroomPaperId(classroomId, b.id));
        for (const rpId of roomPaperIds) {
          if (held.has(rpId)) continue;
          const corrIds = await listFactIds(tx, {
            types: [workbookCorrectionType],
            purpose: storagePurpose,
            jsonField: ['paperId', rpId],
            limit: 16,
          });
          for (const cId of corrIds) {
            if (held.has(cId)) continue;
            const cFact = await readAvailable(() => storageRead(tx).fact(cId, { mode: 'following' }));
            if (!cFact) continue;
            const corr = tryOr(() => workbookCorrection(cFact.value));
            if (!corr || corr.paperId !== rpId || held.has(corr.attempt.id)) continue;
            if (Number.isFinite(issuedAtMs) && Date.parse(corr.correctedAt) < issuedAtMs) continue;
            corrections.push({
              correctionId: cFact.ref.id,
              attemptId: corr.attempt.id,
              itemId: corr.itemId,
              correctedAt: corr.correctedAt,
            });
          }
        }
      }
    }
  }

  return projectTargetedActionLedger({
    candidateId: fact.ref.id,
    candidateRev: fact.ref.rev,
    action,
    issuedValid,
    attempts,
    corrections,
    ...(classroomProgress ? { classroomProgress } : {}),
  });
}

export async function issueTargetedAction(
  db: Db,
  input: Readonly<{
    candidateId: string;
    expectedRev: number;
    requestId: string;
    deletionWatermark?: string;
    allowUnverifiedPractice?: boolean;
  }>,
): Promise<TargetedActionAccounting> {
  if (!isUlid(input.candidateId)) throw new RequestError(400, '靶向候选标识无效。');
  if (!isPositiveRevision(input.expectedRev)) throw new RequestError(400, '靶向候选版本无效。');
  if (!input.requestId.trim()) throw new RequestError(400, '发放请求标识无效。');
  const candidateId = factId(input.candidateId);
  const expectedRev = input.expectedRev as Revision;
  const host = studioHost(db, { actor: 'learner' });
  const activity = await studioModule('activity');
  const hooks = createStudioCommandHooks();

  return host.lockedTx(async tx => {
    if (input.deletionWatermark !== undefined) await assertDeletionWatermark(tx, input.deletionWatermark);
    await assertUnburned(tx, 'fact', [candidateId]);
    if ((await readCarePause(storageRead(tx), carePauseId())).active) {
      throw new RequestError(409, '关怀暂停期间暂不发放靶向练习或课堂。');
    }
    const fact = await readAvailable(() => storageRead(tx).fact(candidateId, { mode: 'following' }));
    if (!fact || fact.type !== targetedActionType || !isTargetedActionValue(fact.value)) {
      throw new RequestError(404, '找不到该靶向行动候选。');
    }
    if (fact.ref.rev !== expectedRev) {
      throw new RequestError(409, '靶向候选版本已变化，请刷新后重试。');
    }
    const action = targetedAction(fact.value);
    if (action.stage !== 'candidate' || action.issuance !== null) {
      throw new RequestError(409, '该靶向候选已发放或不可再次发放。');
    }
    const held = await listMemoryHolds(tx);
    if (held.has(candidateId) || !(await verifyActionBasisCurrent(tx, action, held, true))) {
      throw new RequestError(409, '题位版本、授权或记忆暂缓状态已变化，无法发放。');
    }

    const issueTargets: string[] = [candidateId];
    const targetPaperId = action.kind === 'targeted_classroom'
      ? undefined
      : factId(stableId('workbook-paper', 'targeted', candidateId, input.requestId));
    const targetSessionId = action.kind === 'targeted_classroom'
      ? factId(stableId('targeted-classroom-session', candidateId, input.requestId))
      : undefined;
    const targetClassroomId = targetSessionId
      ? factId(stableId('classroom', targetSessionId))
      : undefined;
    if (targetPaperId) issueTargets.push(targetPaperId);
    if (targetSessionId) issueTargets.push(targetSessionId);
    if (targetClassroomId) issueTargets.push(targetClassroomId);

    const refusalIds = collectActionRefusalTargets(action, issueTargets);
    if (await isRefusedInTx(tx, refusalIds)) {
      throw new RequestError(403, '该主题或关联对象已设置拒绝，取消发放。');
    }

    const sealIds = [
      action.anchor.paperId,
      action.anchor.attemptId,
      action.anchor.surface.id,
      ...(action.anchor.sourceQuestionRef ? [action.anchor.sourceQuestionRef.id] : []),
      ...(action.items ?? []).map(item => item.questionId),
      ...(action.classroomDraft?.currentObject ? [action.classroomDraft.currentObject.id] : []),
      ...(action.turnId ? [action.turnId] : []),
      ...issueTargets,
    ];
    const isPractice = await isPracticeWorkbookTx(tx, action.anchor.paperId) ||
      (action.anchor.surface.kind === 'paper' && action.anchor.surface.id !== action.anchor.paperId &&
        await isPracticeWorkbookTx(tx, action.anchor.surface.id));
    if (isPractice || await sealedAssessment(tx, sealIds, { includeClassroom: true, filterUlids: false })) {
      throw new RequestError(409, '关联原卷、作答或课堂处于封闭测评状态，取消发放。');
    }
    if (action.items?.length) {
      const exposed = await loadExposedQuestionIds(tx);
      if (action.items.some(item => exposed.has(item.questionId))) {
        throw new RequestError(409, '候选题目已曝光，无法发放。');
      }
    }

    const nowIso = new Date().toISOString();
    const wm = input.deletionWatermark === undefined ? {} : { deletionWatermark: input.deletionWatermark };

    let issuance: NonNullable<TargetedAction['issuance']>;
    if (action.kind === 'targeted_classroom') {
      const draft = action.classroomDraft!;
      const sessionId = targetSessionId!;
      const classroomId = targetClassroomId!;
      let currentObjectSelection:
        | { kind: 'page' | 'material' | 'attempt'; id: string; rev: number; itemId?: string }
        | undefined;
      let boundCurrentObject:
        | { kind: 'page' | 'material' | 'attempt'; id: string; rev: number; itemId?: string; basisDigest: string }
        | undefined;
      if (draft.currentObject) {
        currentObjectSelection = {
          kind: draft.currentObject.kind,
          id: draft.currentObject.id,
          rev: draft.currentObject.rev,
          ...(draft.currentObject.itemId ? { itemId: draft.currentObject.itemId } : {}),
        };
        const opened = await readCurrentLearningObject(
          tx, currentObjectSelection, f => !held.has(f.ref.id), undefined, purpose, undefined, held,
        );
        if (!opened) {
          throw new RequestError(409, '靶向课堂挂载的学习对象当前不可读取，无法发放。');
        }
        boundCurrentObject = { ...currentObjectSelection, basisDigest: opened.basisDigest };
      }
      const blocks = buildDegradedHandoutBlocks(draft.topic, draft.rationale, draft.conceptIds[0], false);
      const handout = buildHandoutFromDrafts(blocks, { presentFirst: true, source: 'fallback' });
      const state = seedClassroom({
        topic: draft.topic,
        minutes: draft.minutes,
        ...(draft.rationale ? { rationale: draft.rationale } : {}),
        ...(draft.conceptIds.length ? { conceptIds: [...draft.conceptIds] } : {}),
        ...(currentObjectSelection ? { currentObject: currentObjectSelection } : {}),
      }, sessionId, undefined, handout);
      const turnData = studyTurn({
        caseId: 'companion',
        sessionId,
        parentId: null,
        answer: draft.rationale ? `${draft.topic}\n备课说明：${draft.rationale}` : draft.topic,
        classroom: { mode: 'prepared', evidence: [] },
        ...(boundCurrentObject ? { currentObject: boundCurrentObject } : {}),
        agentVersion: 1,
        providerId: 'local',
        protocol: 'openai',
        model: 'prepared',
        baseUrl: 'http://localhost',
        reasoningEffort: 'medium',
      });
      const handleRoom = host.boundHandler([activity], hooks, tx, {
        bindCommandRead: (locked, _req, base) => bindClassroomRead(
          base,
          async () => ({ kind: 'create' as const, state, turn: { id: sessionId, data: turnData } }),
          s => bindLessonConcepts(locked, s),
        ),
      });
      const roomReceipt = await handleRoom({
        actor: 'learner',
        purpose: purpose,
        id: commandId(stableId('issue-targeted-classroom', candidateId, input.requestId)),
        type: classroomCommand,
        input: { id: classroomId, op: 'prep' } as Json,
        ...wm,
      });
      const roomWritten = roomReceipt.wrote.find(w => w.id === classroomId);
      if (roomReceipt.state !== 'done' || !roomWritten) {
        throw new RequestError(409, '靶向课堂创建未完成。');
      }
      issuance = {
        kind: 'classroom',
        classroomId,
        sessionId,
        classroomRev: roomWritten.rev,
        issuedAt: nowIso,
        href: `/classroom/${sessionId}`,
      };
    } else {
      const paperId = targetPaperId!;
      const bankDraft = {
        title: action.title,
        materialId: null,
        questions: (action.items ?? []).map(item => ({
          sourceQuestionRef: { id: item.questionId, rev: item.rev },
          ...(action.anchor.conceptIds.length ? { conceptIds: [...action.anchor.conceptIds] } : {}),
        })),
      };
      const handlePaper = host.boundHandler([activity], hooks, tx, {
        bindCommandRead: (inner, _req, base) => ({
          ...base,
          slot: readCurrentQuestionVerification(inner),
        }),
      });
      const paperReceipt = await handlePaper({
        actor: 'learner',
        purpose: storagePurpose,
        id: commandId(stableId('issue-targeted-paper', candidateId, input.requestId)),
        type: saveWorkbookPaperCommand,
        input: {
          id: paperId,
          bankDraft,
          savedAt: nowIso,
          ...(input.allowUnverifiedPractice ? { allowUnverifiedPractice: true } : {}),
        } as Json,
        ...wm,
      });
      const paperWritten = paperReceipt.wrote.find(w => w.id === paperId);
      if (paperReceipt.state !== 'done' || !paperWritten) {
        throw new RequestError(409, '靶向试卷发放未完成。');
      }
      issuance = {
        kind: 'paper',
        paperId,
        paperRev: paperWritten.rev,
        issuedAt: nowIso,
        href: `/papers/${paperId}`,
      };
    }

    const teachingIds = new Set<string>([
      ...(issuance.kind === 'classroom' ? [issuance.classroomId] : []),
      ...(action.anchor.surface.kind === 'classroom' ? [action.anchor.surface.id] : []),
    ]);
    const issueHandle = host.boundHandler([activity], hooks, tx, teachingIds.size ? {
      bindCommandRead: (locked, _req, base) => ({
        ...base,
        fact: (id, opts) => teachingIds.has(id) ? teachingRead(locked).fact(id, opts) : base.fact(id, opts),
      }),
    } : undefined);
    const issuedReceipt = await issueHandle({
      actor: 'learner',
      purpose: storagePurpose,
      id: commandId(stableId('issue-targeted-action', candidateId, input.requestId)),
      type: issueTargetedActionCommand,
      input: { id: candidateId, expectedRev, issuance } as Json,
      ...wm,
    });
    if (issuedReceipt.state !== 'done') throw new RequestError(409, '靶向行动发放状态更新失败。');
    const updated = await readTargetedActionInTx(tx, candidateId);
    if (!updated) throw new RequestError(409, '靶向行动发放回执不可读。');
    return updated;
  });
}

export async function readTargetedActionStatus(
  db: Db,
  candidateId: string,
): Promise<TargetedActionAccounting | null> {
  if (!isUlid(candidateId)) return null;
  return studioHost(db).snapshot(tx => readTargetedActionInTx(tx, factId(candidateId)));
}

export async function readSurfaceTargetedActions(
  db: Db,
  surface: Readonly<{ kind: 'paper' | 'classroom' | 'material'; id: string; rev?: number; itemId?: string }>,
  limit = TARGETED_LIST_LIMIT,
): Promise<Readonly<{ items: readonly TargetedActionAccounting[]; truncated: boolean }>> {
  if (!isUlid(surface.id)) return { items: [], truncated: false };
  const surfaceId = factId(surface.id);
  const cap = Math.max(1, Math.min(TARGETED_LIST_LIMIT, Math.trunc(limit)));
  return studioHost(db).snapshot(async tx => {
    const held = await listMemoryHolds(tx);
    if (held.has(surfaceId)) return { items: [], truncated: false };
    const ids = await listFactIds(tx, {
      types: [targetedActionType],
      purpose: storagePurpose,
      order: 'created_desc',
      limit: cap + 1,
    });
    const truncated = ids.length > cap;
    const ledgers: TargetedActionAccounting[] = [];
    for (const id of ids.slice(0, cap)) {
      const ledger = await readTargetedActionInTx(tx, id);
      if (ledger) ledgers.push(ledger);
    }
    const items = projectSurfaceTargetedActions(ledgers, {
      kind: surface.kind,
      id: surfaceId,
      ...(surface.rev !== undefined ? { rev: surface.rev as Revision } : {}),
      ...(surface.itemId !== undefined ? { itemId: surface.itemId } : {}),
    });
    return { items, truncated };
  });
}

export async function undoTargetedActionCandidate(
  db: Db,
  undoToken: string,
  requestId?: string,
) {
  const token = await verifyUndoCommandScope(
    db,
    undoToken,
    [prepareTargetedActionCommand],
    fact => fact.type === targetedActionType && isTargetedActionValue(fact.value) &&
      targetedAction(fact.value).stage === 'candidate',
    '找不到可撤回的靶向行动候选。',
  );
  return undoCommand(db, {
    learner: studioLearner,
    commandId: token,
    actor: 'learner',
    requestId: requestId?.trim() || hostStableId('undo-targeted-candidate', token),
    hooks: createStudioCommandHooks(),
  });
}

export async function listTargetedActionsForAnchor(
  tx: ReadTransaction,
  paperId: FactId,
  itemId?: string,
  limit = TARGETED_LIST_LIMIT,
): Promise<Readonly<{ items: readonly TargetedActionAccounting[]; truncated: boolean }>> {
  const held = await listMemoryHolds(tx);
  if (held.has(paperId)) return { items: [], truncated: false };
  const cap = Math.max(1, Math.min(TARGETED_LIST_LIMIT, Math.trunc(limit)));
  const ids = await listFactIds(tx, {
    types: [targetedActionType],
    purpose: storagePurpose,
    jsonField: [['anchor', 'paperId'], paperId],
    order: 'created_desc',
    limit: cap + 1,
  });
  const truncated = ids.length > cap;
  const items: TargetedActionAccounting[] = [];
  for (const id of ids.slice(0, cap)) {
    const item = await readTargetedActionInTx(tx, id);
    if (item && item.anchor.paperId === paperId && (itemId === undefined || item.anchor.itemId === itemId)) {
      items.push(item);
    }
  }
  return { items, truncated };
}
