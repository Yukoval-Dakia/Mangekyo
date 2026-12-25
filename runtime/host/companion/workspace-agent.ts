import { propose_revision } from '../core/propose-revision.ts';
import { searchCompanionSubject } from '../knowledge/companion-inventory.ts';
import { readDocumentImage } from '@mangekyo/executor-document-extraction/image';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { terminalToolFailure, toolFailure } from '@mangekyo/teaching/learning-tools';
import type { PreparedPythonAttempts } from '@mangekyo/teaching/skills/companion-skill';
import { learningToolError } from '@mangekyo/teaching/tool-error';
import {
  observationToolInput, openLearningSearchNext, parseOpenLearningArgs, presentationTool, toolDef, validateWorkspaceToolArgs,
  workspaceStoredReceipt, workspaceWriteResult, type ImageCrop, type OpenLearningArgs, type ReceiveStudyImage,
  type StudyImage, type WorkspaceWriteReceipt,
} from '@mangekyo/teaching/workspace-tools';
import { canonicalJsonString, FactReadDeniedError } from '@mangekyo/kernel';
import { grantsPurpose, trySync } from '../core/read-support.ts';
import {
  commandId, createAuthorizedFactReader, factId, isExternalSourceUnconfirmed, isFactReadDenied,
  isFactUnavailable, isFactWitnessMismatch, isJson, isUneditedCompanionDraft, isKernelErrorKind, readable,
  readEdgeDirectory, recordLocalRead, snapshotFactReaders, stableId, type Db,
  type ExternalSourceCheck, type ExternalSourceRecipient, type FactId, type FactSnapshot, type Json, type Manifest,
  type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import type { LearnerHost } from '../core/learner-host.ts';
import { materialType } from '@mangekyo/module-activity/views/library-values';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { organizerNoteType } from '@mangekyo/module-activity/views/organizer-note';
import { parseLearningReference, sourceReference, sourceRefV1, type SourceRefV1 } from '@mangekyo/module-activity/views/source-values';
import { catchUnavailable, isUlid, optionalRecord } from '@mangekyo/module-activity/views/validation';
import { posttestSubmissionType } from '@mangekyo/module-activity/views/retention-posttest';
import { isWorkbookUnavailable } from '@mangekyo/module-activity/views/workbook-read-helpers';
import {
  workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';
import { readFrozenWorkbookRecord } from '@mangekyo/module-activity/views/workbook-bank';
import { projectOpenedLearning, type OpenedLearningRecord } from '@mangekyo/module-activity/views/workspace';
import {
  saveWorkspaceEntryCommand, workspaceAttemptTypes, workspaceEntry, workspaceEntryType,
  workspaceInput, WorkspaceInputError, workspaceProofKey, type WorkspaceWitness,
} from '@mangekyo/module-activity/views/workspace-entry-values';
import { intakeFactType, type IntakeOriginal } from '@mangekyo/module-capture/views/intake-document';
import { openedAnswerCitations } from '@mangekyo/module-companion/views/belief';
import { dedupeWitnesses } from '@mangekyo/module-companion/views/recall-budget';
import type { ActivityCitation } from '@mangekyo/module-companion/views/understanding';
import { parseQuestionMetaProposal, parseSaveQuestion, QuestionAuthoringError } from '@mangekyo/module-content/views/question-authoring';
import { AssetBasisError, assetType } from '@mangekyo/module-content/views/asset-contract';
import { previewQuestionMeta, QuestionMetaConflict, questionMetaDraftId, questionStateId } from '@mangekyo/module-content/views/question-state';
import { textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { checkQuestionRevisionSources, questionReviewGrant } from '../knowledge/question-meta-review.ts';
import { buildWorkspaceQuestionCommands } from '../knowledge/authoring.ts';
import { pickOpenLearningBatchFailure } from '@mangekyo/module-content/views/workspace-slice';
import {
  FLOW_DERIVATION_SLOT_TYPES, indexRecordFlowSnapshot, projectAgentRecordFlow,
} from '@mangekyo/module-learner/views/record-flow';
import goal from '@mangekyo/module-plan/facts/goal';
import task from '@mangekyo/module-plan/facts/organizer-task';
import { presentationCatalog } from '../../../surfaces/shared/presentation/index.ts';
import { displayArtifactSchema, mountArtifact, type ReadArtifactAssessmentWitness } from '../classroom-workbook/presentation-store.ts';
import { readWorkbookDiagnosis } from '../classroom-workbook/workbook-diagnosis.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { confirmExternalSourceRead, createExternalSourceReader } from '../core/external-source-host.ts';
import { purpose, studioHost, studioLearner, studioModule, teachingRead, toWitness } from '../core/identity.ts';
import { openIntakeObjects } from '../core/intake-lifecycle.ts';
import { intakeTextOf, readOwnStudyTurn } from '../core/reading.ts';
import { loadFlowDirectorySnapshot } from '../core/record-flow.ts';
import { openObjectiveActivity } from '@mangekyo/module-companion/views/objective-evidence';
import { readBoardLinks } from '../knowledge/board-notes.ts';
import {
  practiceDirectoryEntry, readPracticeHistory, readSubmissionCatalogPage, readSubmissionPart,
} from '../knowledge/practice-history.ts';
import { readIntakeDiagramPng } from '../knowledge/routes.ts';
import { openWorkspaceRelation } from '../knowledge/organizer.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { teachingRecipient } from '../knowledge/context-focus.ts';
import { resolveSource, type SourceTrack, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { openWorkspaceTextbook } from '../knowledge/textbook.ts';
import { readLearnerRadar, verifyRetentionBases, type RetentionBasis } from '../knowledge/learner-radar.ts';
import {
  readWorkspaceReference, workspaceAssessmentBasis, workspaceRead, workspaceSearch, workspaceToolError as toolError,
  type WorkspaceAssessmentBasis,
} from '../knowledge/workspace-read.ts';
import type { OpenedCurrentLearningObject } from '../knowledge/current-learning-object.ts';
import { readPythonAttempts } from './learning-sdk.ts';

export type DraftWitness = { id: FactId; rev: number; epoch: Tick };
type IntakeImage = {
  sourceRef: SourceRefV1; title: string; crop?: ImageCrop;
  original: Pick<IntakeOriginal, 'size' | 'sha256' | 'mediaType'>;
};

const revKey = (w: { id: string; rev: number }) => `${w.id}:${w.rev}`;
const refId = (ref: string | SourceRefV1) => (typeof ref === 'string' ? ref : ref.fact.id);

async function unreadable(tx: ReadTransaction, id: string, known: boolean, maySend: WorkspaceSourceRecipient) {
  if (!known) return learningToolError('not_found', 'refs', '未能定位可打开的学习对象。', openLearningSearchNext);
  const stale = await readable(async () => {
    const current = await teachingRead(tx).fact(factId(id), { mode: 'following' });
    return maySend(current) ? learningToolError('basis_stale', 'refs', '所选版本或其依据当前不可用。', openLearningSearchNext) : undefined;
  });
  return stale ?? learningToolError('access_revoked', 'refs', '此前读到的记录当前不可读。', openLearningSearchNext);
}

async function planIntakeImage(
  tx: ReadTransaction,
  input: string,
  crop: ImageCrop | undefined,
  access: { known: (id: string) => boolean; maySend: WorkspaceSourceRecipient; track: SourceTrack },
) {
  const ref = parseLearningReference(input);
  if (!ref || (typeof ref !== 'string' && (ref.fact.type !== materialType || ref.anchor.kind !== 'whole')))
    return learningToolError('invalid_args', 'refs', '请使用交入材料 id 或其整份 sourceRef。');
  const id = refId(ref);
  const witnesses: Parameters<SourceTrack>[] = [];
  const source = await resolveSource(tx, ref, { recipient: 'workspace', maySend: access.maySend, track: (...w) => witnesses.push(w) });
  if (!source) return unreadable(tx, id, access.known(id), access.maySend);
  const { sourceRef, title } = source;
  const document = witnesses.find(([fact]) => fact.type === intakeFactType && fact.ref.id === sourceRef.textFact?.id)?.[0];
  if (sourceRef.fact.type !== materialType || !document)
    return learningToolError('image_unavailable', 'refs', '请使用带 PNG 或 JPEG 原件的交入材料。');
  const { mediaType, size, sha256 } = intakeTextOf(document).original;
  if (mediaType !== 'image/png' && mediaType !== 'image/jpeg')
    return learningToolError('image_unavailable', 'refs', '原图裁剪目前支持 PNG 和 JPEG。');
  witnesses.forEach(([fact, , submissionOnly]) => access.track(fact, 'pinned', submissionOnly));
  return { sourceRef, title, original: { mediaType, size, sha256 }, ...(crop && { crop }) } satisfies IntakeImage;
}

async function cropIntakeImage(db: Db, { sourceRef, title, original, crop }: IntakeImage): Promise<{ value: unknown; image?: StudyImage }> {
  const unavailable = () => ({
    value: learningToolError('image_unavailable', 'refs', '无法读取这份 PNG 或 JPEG 原件，原图上限为 1600 万像素。'),
  });
  try {
    const decoded = await readDocumentImage(await openIntakeObjects(db).read(sourceRef.fact.id, original), original.mediaType, crop, {
      maxInputPixels: 16_000_000, maxCropBytes: 1100 * 1024,
    });
    if (decoded.kind === 'unavailable') return unavailable();
    if (decoded.kind === 'too_large') return { value: learningToolError('image_unavailable', 'crop', '裁剪图超过大小上限，请缩小区域。') };
    const { width, height } = decoded;
    if (decoded.kind === 'out_of_bounds') {
      return {
        value: learningToolError('invalid_args', 'crop', `裁剪区域须完全位于 ${width} × ${height} 像素的原图内。`, {
          tool: 'open_learning', args: { refs: JSON.stringify(sourceRef), part: 'image_crop' }, why: '先确认原图尺寸再选择区域。',
        }),
      };
    }
    const item = {
      id: sourceRef.fact.id, rev: sourceRef.fact.rev, title, sourceRef,
      part: { kind: 'image_crop', ...(crop && { crop }) }, width, height,
      content: crop ? '所选区域见本次工具结果配套的图像。' : '请用原件编码像素坐标选择要读取的矩形区域。',
    };
    return { value: { ok: true, items: [item] }, ...(decoded.image ? { image: decoded.image } : {}) };
  } catch {
    return unavailable();
  }
}

async function openLearningBatch(
  tx: ReadTransaction,
  args: OpenLearningArgs,
  access: {
    known: (id: string) => boolean; maySend: WorkspaceSourceRecipient; track: SourceTrack;
    board?: ((id: string) => Promise<BoardEvidence | undefined>) | undefined;
    currentObject?: { alias: string; sourceRef: SourceRefV1 } | undefined;
    trackAssessment?: ((basis: WorkspaceAssessmentBasis) => void) | undefined;
    trackRetention?: ((basis: RetentionBasis) => void) | undefined;
  },
  read: (ref: string | SourceRefV1, track: SourceTrack) => Promise<OpenedLearningRecord | undefined>,
) {
  let flowSnapPromise: ReturnType<typeof loadFlowDirectorySnapshot> | undefined;
  const resolveRef = (input: string) => {
    const selected = access.currentObject?.sourceRef;
    const current = access.currentObject?.alias === input ||
      (selected?.fact.type === organizerNoteType && input === selected.fact.id) ? selected : undefined;
    return { selected, current, ref: current ?? parseLearningReference(input) };
  };
  let heldPromise: Promise<ReadonlySet<string>> | undefined;
  const getHeld = () => (heldPromise ??= listMemoryHolds(tx));
  const flowMaySend = teachingRecipient(access.maySend);
  const getFlowSnap = () => (flowSnapPromise ??= getHeld().then(held => loadFlowDirectorySnapshot(tx, {
    purpose,
    maySend: flowMaySend,
    excludedIds: held,
    propagateHolds: true,
    workbookEvidence: true,
    includeDerivations: FLOW_DERIVATION_SLOT_TYPES,
    directory: {
      records: [...new Set(args.refs.flatMap(input => {
        const { ref } = resolveRef(input);
        return ref ? [refId(ref)] : [];
      }))],
    },
  })));
  const loadTrajectoryFlowSnap = async (root: FactSnapshot) => {
    const conceptIds = new Set<string>();
    if (root.type === assetType && optionalRecord(root.value)?.kind === 'concept') {
      conceptIds.add(root.ref.id);
    } else if (root.type === workbookAttemptType) {
      const attempt = trySync(() => workbookAttempt(root.value));
      const sourceQuestions: string[] = [];
      for (const q of attempt?.paper.questions ?? []) {
        q.conceptIds?.forEach(cid => conceptIds.add(cid));
        if (q.sourceQuestionRef?.id) sourceQuestions.push(q.sourceQuestionRef.id);
      }
      if (sourceQuestions.length) {
        const edges = await readEdgeDirectory(tx, {
          anchors: sourceQuestions, direction: 'out', relations: ['targets_concept'], purpose,
        });
        for (const row of edges) {
          const snapshot: FactSnapshot = {
            ref: { learner: tx.learner, id: factId(row.id), rev: row.currentRev as Revision },
            type: row.type, value: row.data as FactSnapshot['value'],
            purpose: [...row.purpose], accessEpoch: row.accessEpoch,
          };
          if (!flowMaySend(snapshot)) continue;
          const toId = optionalRecord(optionalRecord(optionalRecord(row.data)?.to)?.sourceUse)?.id;
          if (typeof toId === 'string' && isUlid(toId)) conceptIds.add(toId);
        }
      }
    }
    if (!conceptIds.size) return indexRecordFlowSnapshot([], []);
    const held = await getHeld();
    return (await loadFlowDirectorySnapshot(tx, {
      purpose, maySend: flowMaySend, excludedIds: held, propagateHolds: true,
      directory: { conceptPrimer: [...conceptIds] }, workbookEvidence: false,
    })).snap;
  };
  function authorizedFlow({ snap, snapshots }: Awaited<ReturnType<typeof getFlowSnap>>, id: string, pinnedPage: boolean) {
    const projection = projectAgentRecordFlow(id, snap);
    if (!projection || !projection.witnessFactIds.every(fid => snapshots.has(fid))) return;
    const { witnessFactIds, ...flow } = projection;
    for (const fid of witnessFactIds) if (!pinnedPage || fid !== id) access.track(snapshots.get(fid)!, 'following');
    return flow;
  }
  const openOne = async (input: string) => {
    const { selected, current, ref } = resolveRef(input);
    if ((input === 'current_attempt' || input === 'current_page') && !current)
      return learningToolError('not_found', 'refs', '本轮没有绑定这个当前学习对象。', openLearningSearchNext);
    if (!ref) return learningToolError('invalid_args', 'refs', '请使用 id 或 sourceRef。', openLearningSearchNext);
    const id = refId(ref);
    if (selected?.fact.type === organizerNoteType && id === selected.fact.id &&
        typeof ref !== 'string' && ref.fact.rev !== selected.fact.rev)
      return learningToolError('basis_stale', 'refs', '请使用 current_page 核对本轮选定的版本。', openLearningSearchNext);
    const witnesses: Parameters<SourceTrack>[] = [];
    const track: SourceTrack = (...w) => { witnesses.push(w); };
    if (args.lens === 'diagnose') {
      const diagnosis = await readWorkbookDiagnosis(tx, ref, {
        maySend: access.maySend, track, ...(access.trackAssessment ? { trackAssessment: access.trackAssessment } : {}),
        ...(access.trackRetention ? { trackRetention: access.trackRetention } : {}),
      });
      if (!diagnosis)
        return learningToolError(access.known(id) ? 'basis_stale' : 'not_found', 'refs', '没有可用于诊断的已交卷作答及获准题源。');
      for (const witness of witnesses) access.track(...witness);
      return { ok: true as const, ...diagnosis };
    }
    // A search catalog describes the currently shared submission. Reopening
    // its columns must not carry an earlier grant into a new one. A classroom
    // object explicitly bound to the historical turn has its own authority.
    if (!current && typeof ref !== 'string' && ref.fact.type === workbookAttemptType &&
        args.lens === 'raw' && (args.selection || args.wholeSubmission)) {
      const latest = await readable(() => teachingRead(tx).fact(factId(id), { mode: 'following' }));
      if (!latest || latest.ref.rev !== ref.fact.rev || !access.maySend(latest))
        return unreadable(tx, id, access.known(id), access.maySend);
      track(latest, 'following');
    }
    const value = await read(ref, track);
    if (!value?.sourceRef || value.error) return unreadable(tx, id, access.known(id), access.maySend);
    const root = witnesses.find(([fact]) => fact.ref.id === id && fact.ref.rev === value.sourceRef?.fact.rev)?.[0];
    const submission = root?.type === workbookAttemptType && value.sourceRef.anchor.kind === 'whole';
    if (args.wholeSubmission && !submission)
      return learningToolError('invalid_args', 'refs', '请指定交卷快照的 attempt id。', openLearningSearchNext);
    if (args.lens === 'raw' && args.selection) {
      if (root?.type === workbookPaperType && value.sourceRef.anchor.kind === 'whole') {
        for (const witness of witnesses) access.track(...witness);
        return learningToolError('invalid_args', 'refs', '此引用是发卷原件。要读交卷时的原题或原答，请选 attempt 的 id。', {
          tool: 'search_learning', args: { kind: 'attempt', query: workbookPaper(root.value).title },
          why: '按交卷时间选对应版本，保留选定的题号和栏目。',
        });
      }
      const item = submission
        ? (args.selection === 'catalog'
            ? await readSubmissionCatalogPage(tx, root, access.maySend, args.cursor)
            : readSubmissionPart(root, args.selection))
        : undefined;
      if (item && 'cursorError' in item) {
        return learningToolError(
          item.cursorError.code,
          'cursor',
          item.cursorError.message,
          item.cursorError.code === 'basis_stale'
            ? { tool: 'open_learning', args: { refs: input, lens: 'raw', part: 'catalog' }, why: '去掉旧分页位置后重读目录。' }
            : undefined,
        );
      }
      if (!item) return learningToolError('not_found', 'part', '题序不在当前授权的这版交卷中。', openLearningSearchNext);
      for (const witness of witnesses) access.track(...witness);
      return { ok: true as const, ...item };
    }
    if (args.lens === 'trajectory') {
      const history = root && await readPracticeHistory(
        tx, root, await loadTrajectoryFlowSnap(root), { ...access, track }, args.selection, args.cursor,
      );
      if (history && 'cursorError' in history) {
        return learningToolError(
          history.cursorError.code,
          'cursor',
          history.cursorError.message,
          history.cursorError.code === 'basis_stale'
            ? {
                tool: 'open_learning',
                args: { refs: input, lens: 'trajectory', ...(args.selection ? { part: args.selection } : {}) },
                why: '去掉旧分页位置后重查。',
              }
            : undefined,
        );
      }
      if (!history && args.selection && args.selection !== 'catalog') return learningToolError('not_found',
        args.selection.contrast ? 'part.contrast' : args.selection.samples ? 'part.samples' : 'part.sample',
        '当前无法核准完整选择。请重读目录后再挑选。', {
          tool: 'open_learning', args: { refs: input, lens: 'trajectory', part: 'catalog' }, why: '重新确认时间与可读版次。',
        });
      if (!history && submission) return learningToolError('not_found', 'refs', '这里没有可用的知识点对照。可改查指定的原始交卷。', {
        tool: 'open_learning', args: { refs: input, lens: 'raw', part: 'submission' }, why: '确需整份时取这一版作答。',
      });
      if (!history) return learningToolError('not_found', 'refs', '请聚焦一个可读的概念，或含可读知识点的已交作答。', openLearningSearchNext);
      for (const witness of witnesses) access.track(...witness);
      return { ok: true as const, ...history };
    }
    if (submission && value.scope !== 'submission_only' && !args.wholeSubmission && args.part.kind === 'whole') {
      for (const witness of witnesses) access.track(...witness);
      return practiceDirectoryEntry(root);
    }
    const result = root
      ? (projectOpenedLearning(value, root, args.part) ??
        learningToolError('not_found', 'part', args.part.kind === 'block' ? '未找到所选教材块。' : '没有找到所选题项。', openLearningSearchNext))
      : value;
    if (result.ok === false) return result;
    const pinnedPage = root?.type === textbookPageType;
    for (const [fact, mode, submissionOnly] of witnesses)
      access.track(fact, fact === root && pinnedPage ? 'pinned' : mode, submissionOnly);
    if (value.scope === 'submission_only') return result;
    const flow = authorizedFlow(await getFlowSnap(), id, pinnedPage);
    const board = pinnedPage || root?.type === assetType ? await access.board?.(id) : undefined;
    return { ...result, ...(flow && { flow }), ...(board && { board }) };
  };
  const items = [];
  for (const input of args.refs) items.push(await openOne(input));
  const failureCode = pickOpenLearningBatchFailure(items);
  return {
    items,
    ...(failureCode
      ? learningToolError(
          failureCode as Parameters<typeof learningToolError>[0], 'refs', '部分或全部引用未打开，详见逐项结果。', openLearningSearchNext,
        )
      : { ok: true }),
  };
}

function parseQuestionRefId(ref: string, rev: number): FactId {
  const target = parseLearningReference(ref);
  if (typeof target === 'string') return factId(target);
  if (target?.fact.type === assetType && target.fact.rev === rev) return factId(target.fact.id);
  throw new QuestionAuthoringError('invalid_args', 'ref', '题目标识无效。');
}

const questionConflict = (schema: Parameters<typeof toolFailure>[2]) =>
  toolFailure('version_conflict', '题目版本已变更，请重新打开。', schema, 'expected_rev');

function questionFailure(error: unknown, schema: Parameters<typeof toolFailure>[2]) {
  if (isFactUnavailable(error) || isExternalSourceUnconfirmed(error))
    return terminalToolFailure('access_revoked', '题目草稿的依据已不可用。', 'shared_materials');
  if (error instanceof QuestionAuthoringError) return toolFailure(error.code, error.message, schema, error.field);
  if (error instanceof AssetBasisError) {
    if (error.toolCode === 'basis_stale') return terminalToolFailure(error.toolCode, error.message, 'shared_materials');
    return toolFailure(error.toolCode, error.message, schema, 'shared_materials');
  }
  if (isKernelErrorKind(error, 'revision_conflict') || isKernelErrorKind(error, 'protected_draft'))
    return questionConflict(schema);
  if (error instanceof QuestionMetaConflict) return toolFailure('invalid_args', '题解与当前题版或依据不符。', schema, 'append_metadata');
  throw error;
}

function openWorkspaceQuestion(
  db: Db,
  turn: string,
  maySend: WorkspaceSourceRecipient,
  authorize: (tx: ReadTransaction) => Promise<void>,
  witnesses: () => DraftWitness[],
  references: ReadonlyMap<string, WorkspaceWitness>,
  receipts: Map<string, WorkspaceWriteReceipt>,
) {
  const host = studioHost(db, { actor: 'companion' });
  const schema = { tool: 'find_tools', args: { query: 'save_question' } };
  return async (args: Record<string, unknown>, step: number) => {
    try {
      const parsed = parseSaveQuestion(args);
      const id = parsed.kind === 'create'
        ? factId(stableId('learning-question', turn, String(step))) : parseQuestionRefId(parsed.ref, parsed.expected_rev);
      const fields = parsed.kind === 'create' ? parsed.question : parsed.patch;
      const meta = parsed.append_metadata;
      const pins = dedupeWitnesses(witnesses());
      const cited = [...(fields.sources ?? []), ...(fields.shared_materials ?? []),
        ...[...meta?.tags ?? [], ...meta?.solutions ?? [], meta?.hint_ladder].flatMap(item =>
          item?.source_ref && item.source_ref !== id ? [item.source_ref] : [])];
      for (const raw of cited) {
        const ref = parseLearningReference(raw);
        if (!ref) return toolFailure('invalid_args', '请使用记录 id 或 sourceRef。', schema, 'sources');
        if (typeof ref !== 'string' && ref.fact.id === id) continue;
        const pin = pins.filter(w => w.id === refId(ref) && (typeof ref === 'string' || w.rev === ref.fact.rev))
          .sort((a, b) => b.rev - a.rev)[0];
        const source = pin && references.get(revKey(pin));
        if (!source || source.epoch !== pin?.epoch || (typeof ref !== 'string' && source.type !== ref.fact.type))
          return toolFailure('evidence_not_opened', '请先打开本轮要引用的来源。', schema, 'sources');
      }
      const recheck = async (tx: ReadTransaction) => {
        await authorize(tx);
        const held = await listMemoryHolds(tx);
        if (held.has(id) || pins.some(w => held.has(w.id))) throw new AssetBasisError('题目或来源已暂缓。', 'basis_stale');
        return held;
      };
      const opened = await confirmExternalSourceRead(db, studioLearner, async (tx, check) => {
        const read = createExternalSourceReader(tx, { purpose, recipient: maySend, check });
        const held = await recheck(tx);
        const reopenPin = ({ id, rev, epoch }: DraftWitness) => read.reopen({ id, rev, accessEpoch: epoch, mode: 'pinned' });
        const reopened = await Promise.all(
          pins
            .filter(w => parsed.kind === 'create' || w.id !== id)
            .map(async w => ({ ...w, type: (await reopenPin(w)).type })),
        );
        if (parsed.kind === 'create') return { pins: reopened, commandPurpose: purpose };
        const previous = [...receipts.values()].find(w =>
          w.id === id && w.rev === parsed.expected_rev && w.question?.status === 'saved');
        const targetPin = pins.find(w => w.id === id && w.rev === parsed.expected_rev && references.has(revKey(w))) ??
          (previous && { id, rev: previous.rev, epoch: '0' as Tick });
        if (!targetPin) return { failure: [...references.values()].some(w => w.id === id)
          ? questionConflict(schema) : toolFailure('evidence_not_opened', '请先打开本轮要修订的题目。', schema) };
        let commandPurpose = purpose;
        const targetFact = await reopenPin(targetPin).catch(async error => {
          if (!isFactReadDenied(error) || error.reason !== 'purpose') throw error;
          const stored = await createAuthorizedFactReader(tx, 'storage', maySend).fact(targetPin.id, {
            mode: 'pinned', rev: targetPin.rev as Revision,
          });
          if (
            grantsPurpose(stored.purpose, purpose) || stored.type !== assetType ||
            stored.accessEpoch !== targetPin.epoch || !(await isUneditedCompanionDraft(tx, targetPin.id))
          )
            throw error;
          commandPurpose = 'storage';
          return stored;
        });
        if (targetFact.type !== assetType || targetFact.ref.rev !== parsed.expected_rev) return { failure: questionConflict(schema) };
        if (optionalRecord(targetFact.value)?.kind !== 'question')
          return { failure: toolFailure('invalid_args', '请选择题目资产。', schema, 'ref') };
        const own = createAuthorizedFactReader(tx, commandPurpose, maySend);
        const metaSnap = await checkQuestionRevisionSources(targetFact, held, own, read);
        const targetTitle = String(optionalRecord(targetFact.value)?.title ?? '题目草稿');
        return {
          pins: reopened, commandPurpose, targetTitle,
          protectedQuestion: Object.keys(parsed.patch).length > 0 && !(await isUneditedCompanionDraft(tx, id)),
          target: {
            current: targetFact.value, questionEpoch: targetFact.accessEpoch,
            ...(!Object.keys(parsed.patch).length && metaSnap ? { expectedMetaRev: metaSnap.ref.rev } : {}),
          },
        };
      });
      if (opened.failure) return opened.failure;
      const { commandPurpose } = opened;
      let commands;
      try {
        const basis = opened.pins.filter(w => w.id !== id);
        ({ commands } = buildWorkspaceQuestionCommands(parsed, { id, learner: studioLearner, basis, ...opened.target }));
      } catch (error) {
        if (error instanceof QuestionAuthoringError || error instanceof QuestionMetaConflict) throw error;
        return toolFailure('invalid_args', '请核对题面、锚点和评分契约。', schema);
      }
      const cmdKey = (k: string) => commandId(stableId('learning-question-command', turn, String(step), k));
      let rev = parsed.kind === 'revise' ? parsed.expected_rev : 1;
      let metaProposalId: string | undefined;
      const primary = commands.find(c => c.type === 'content.saveQuestion') ?? commands[0];
      const primaryId = cmdKey(primary?.key ?? 'question');
      if (opened.protectedQuestion && commands.length > 1)
        return toolFailure('invalid_args', '请先确认题面修改，再为新版本补充题解。', schema);
      const content = await studioModule('content');
      const proposal = await host.lockedTx(async tx => {
        const held = await recheck(tx);
        const reader = createExternalSourceReader(tx, { purpose, recipient: maySend });
        const draftIds = new Set([id, await questionStateId(id),
          await questionMetaDraftId({ learner: studioLearner, id, rev: rev as Revision }),
          await questionMetaDraftId({ learner: studioLearner, id, rev: (rev + 1) as Revision })]);
        const stored = createAuthorizedFactReader(tx, 'storage', maySend);
        const useStorage = commandPurpose === 'storage' || parsed.kind === 'create';
        const fact = ((fid, opts) =>
          (useStorage && draftIds.has(fid) ? stored : reader).fact(fid, opts)) as ReadContext['fact'];
        if (parsed.kind === 'revise') {
          const target = await fact(id, { mode: 'pinned', rev: parsed.expected_rev });
          await checkQuestionRevisionSources(target, held, { fact }, reader);
        }
        const handle = host.boundHandler([content], {
          ...createStudioCommandHooks({ afterFactsChanged: authorize }),
          async beforeProposal(_, request) {
            if ((await fact(id, { mode: 'following' })).ref.rev !== rev) throw new Error(`Fact revision conflict: ${id}`);
            if (request.type === 'content.proposeQuestionMeta')
              await previewQuestionMeta({ learner: studioLearner, read: { fact } }, parseQuestionMetaProposal(request.input));
          },
        }, tx, { bindCommandRead: (_tx, _req, base) => ({ ...base, fact }) });
        for (const command of commands) {
          const review = command.type === 'content.proposeQuestionMeta';
          const result = await propose_revision(handle, {
            actor: 'companion', purpose: review && useStorage ? 'storage' : commandPurpose,
            id: cmdKey(command.key), type: command.type,
            input: review && maySend.recipientId
              ? { ...command.input, reviewGrant: await questionReviewGrant(tx, maySend.recipientId) } : command.input,
          }, opened.protectedQuestion ? { impact: 'original' } : { review });
          if (result.autonomy !== 'green') {
            if (!review) return result.proposal_id;
            metaProposalId = result.proposal_id;
          }
          rev = result.receipt.wrote.find(w => w.id === id)?.rev ?? rev;
        }
        return undefined;
      });
      if (proposal) {
        receipts.set(proposal, { id, rev, title: opened.targetTitle ?? '题目', question: { status: 'proposed', proposalId: proposal } });
        return { ok: true as const, data: { status: 'proposed', ref: id, rev, proposalId: proposal, confirmationRequired: true } };
      }
      const title = parsed.kind === 'create' ? parsed.question.title : (parsed.patch.title ?? opened.targetTitle);
      const item = { id, rev, title: title || '题目草稿' };
      if (primary?.type === 'content.saveQuestion')
        receipts.set(primaryId, { ...item, question: { status: 'saved', undo_token: primaryId } });
      if (metaProposalId)
        receipts.set(metaProposalId, { ...item, question: { status: 'proposed', proposalId: metaProposalId } });
      return {
        ok: true as const,
        data: {
          status: primary?.type === 'content.saveQuestion' ? 'draft' : 'proposed', ref: id, rev, commandId: primaryId,
          ...(primary?.type === 'content.proposeQuestionMeta' && { proposalId: metaProposalId }),
          ...(primary?.type === 'content.saveQuestion' ? { undo_token: primaryId } : {}),
          ...(metaProposalId ? { metaProposalId } : {}),
        },
      };
    } catch (error) {
      return questionFailure(error, schema);
    }
  };
}

export async function reopenWorkspaceBasis(
  host: LearnerHost, tx: ReadTransaction, witnesses: readonly WorkspaceWitness[], maySend: ExternalSourceRecipient,
  submissionOnlyKeys: ReadonlySet<string> = new Set(), check?: ExternalSourceCheck,
) {
  if (host.learner !== tx.learner) throw new FactReadDeniedError('recipient', '读取范围不一致。');
  const unique = new Map(witnesses.map(w => [JSON.stringify([workspaceProofKey(w), w.epoch, w.type]), w]));
  const base = snapshotFactReaders(tx)(purpose, maySend);
  const inputs = [...unique.values()].map(workspaceInput);
  await base.preloadFollowing(inputs.map(w => w.id));
  await base.preloadPinned(inputs.filter(w => w.mode === 'pinned'));
  const reader = createExternalSourceReader(tx, {
    purpose, recipient: maySend, base, ...(check && { check }),
  });
  const bankWitnesses: WorkspaceWitness[] = [];
  let derivedSource = false;
  for (const witness of unique.values()) {
    const fact = await reader.reopen({ ...workspaceInput(witness), type: witness.type });
    if (fact.type === workbookAttemptType && submissionOnlyKeys.has(revKey(fact.ref))) continue;
    await readFrozenWorkbookRecord(reader, fact, (source, mode) => bankWitnesses.push(toWitness(source, mode)));
    if (fact.type === workspaceEntryType && ['observation', 'annotation'].includes(workspaceEntry(fact.value).kind)) derivedSource = true;
  }
  return { bankWitnesses, derivedSource };
}

export { workspaceInput, workspaceProofKey, type WorkspaceWitness };
export type SeenWorkspaceItem = { id: string; title: string; text: string; workspace: true };

const artifactTool = presentationTool(presentationCatalog.schema, presentationCatalog.bindings);
const displayTool = toolDef('mount_artifact',
  '仅在辅助讲解需要静态图时调用。无法提供作答或提交，遇到互动请求直接用正文解释。', { view: displayArtifactSchema() }, ['view']);
const learningOverviewTypes: readonly string[] = [goal.type, task.type];
const MOUNT_WRAPPER_KEYS = new Set(['view', 'predictionPrompt', 'sentenceBreaks', 'calcBindings']);
const MOUNT_VIEW_FOLD_KEYS = new Set([
  'version', 'id', 'revision', 'title', 'fallback', 'simpleSummary', 'specimenId', 'visualMode', 'detents',
  'presets', 'predictGate', 'calcSnapshots', 'capture', 'interaction', 'drawingId', 'sections', 'nodes', 'assessment_contract',
]);

function normalizeMountArtifactArgs(
  rawArgs: Record<string, unknown>,
): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  const out: Record<string, unknown> = {};
  const folded: Record<string, unknown> = {};
  const unknown: string[] = [];
  for (const [key, value] of Object.entries(rawArgs)) {
    if (value == null && key !== 'view') continue;
    if (MOUNT_WRAPPER_KEYS.has(key)) out[key] = value;
    else if (MOUNT_VIEW_FOLD_KEYS.has(key)) folded[key] = value;
    else unknown.push(key);
  }
  if (unknown.length)
    return { ok: false, message: `不支持的参数：${unknown.join('、')}；仅支持 view、predictionPrompt、sentenceBreaks 和 calcBindings。` };
  if (out.view === undefined && (Array.isArray(folded.sections) || Array.isArray(folded.nodes))) out.view = folded;
  else if (out.view && typeof out.view === 'object' && !Array.isArray(out.view) && Object.keys(folded).length) {
    const viewCopy: Record<string, unknown> = { ...(out.view as Record<string, unknown>) };
    for (const [k, v] of Object.entries(folded)) {
      if (k === 'assessment_contract' || viewCopy[k] == null || viewCopy[k] === '') viewCopy[k] = v;
    }
    out.view = viewCopy;
  }
  return { ok: true, args: out };
}

const isWholeNoteItem = (item: { sourceRef?: unknown }) => {
  const ref = sourceRefV1(item.sourceRef);
  return ref?.fact.type === organizerNoteType && ref.anchor.kind === 'whole';
};

type EntryBasis = Pick<WorkspaceWitness, 'id' | 'rev' | 'epoch'>;
function entryBasis(target: string, previous: readonly EntryBasis[], witnesses: Iterable<WorkspaceWitness>, required: WorkspaceWitness[]) {
  const byId = new Map(previous.map(w => [w.id, w]));
  for (const { id, rev, epoch } of witnesses) {
    if (id !== target && !byId.has(id)) byId.set(id, { id, rev, epoch });
  }
  for (const { id, rev, epoch } of required) {
    if (id === target) continue;
    const prev = byId.get(id);
    if (prev && (prev.rev !== rev || prev.epoch !== epoch))
      return toolError('basis_stale', 'evidence_refs', '本轮关联的依据已有其他版本，请重新打开后再保存。');
    byId.set(id, { id, rev, epoch });
  }
  return [...byId.values()];
}

type ReadValue = {
  id?: unknown; related?: unknown; title?: unknown; kind?: unknown; content?: unknown; sourceRef?: unknown;
  ok?: boolean; part?: { kind?: string }; lens?: string; items?: ReadValue[];
  results?: { id?: unknown }[]; observations?: { id?: unknown }[]; recentAttempts?: { id?: unknown }[];
};
type BoardEvidence = { sourceRef: SourceRefV1; anchorId: string; summary: string; page: number };
type LocalReadPayload = {
  board?: BoardEvidence;
  text: string; witnesses: WorkspaceWitness[]; assessmentBasis?: WorkspaceAssessmentBasis[];
  workbookProjection?: number; sourceProjection?: number; pythonAttemptsProjection?: number; submissionOnlyKeys?: string[];
  retentionBasis?: RetentionBasis[]; intakeImage?: IntakeImage; todoBasis?: { source: { id: string } };
};
// Older receipts could contain embedded prompts without witnessing the original paper.
const workbookProjectionVersion = 3;
const readItems = (name: string, value: ReadValue) => name === 'open_learning' ? (value.items ?? []) : [value];

function staleRead(name: string, args: Record<string, unknown>, payload: LocalReadPayload, legacyWorkbook: boolean) {
  if (payload.retentionBasis?.length) throw new TeachingError('evidence_scope', '保持依据已变化，本轮结果无法使用。');
  if (payload.assessmentBasis?.length || legacyWorkbook) throw new TeachingError('evidence_scope', '作答依据已变化，本轮结果无法使用。');
  if (name === 'python_attempts') throw new TeachingError('evidence_scope', '计算所选的依据已变化，请重新发送。');
  if (name === 'open_learning')
    return toolError('basis_stale', 'refs', '读取依据在打开后已变化。', { tool: name, args, why: '重新读取当前获准的版本。' });
  return toolError('basis_stale', undefined, '读取依据已变化，请重新查询。', { tool: name, args, why: '按当前用途重新读取。' });
}

function entryWriteFailure(error: unknown, reopen: Parameters<typeof toolError>[3], observation?: ReadonlyMap<string, WorkspaceWitness>) {
  if (error instanceof TeachingError) throw error;
  const field = observation && 'evidence_refs';
  if (isFactUnavailable(error)) return toolError('access_revoked', field ?? 'links', '写入所需的依据当前不可读。');
  if (error instanceof WorkspaceInputError) {
    const next = observation && { tool: 'open_learning', args: { refs: [...observation.keys()] }, why: '重新核对作答和版本。' };
    return toolError(error.toolCode, field ?? 'links', error.message, next);
  }
  if (isKernelErrorKind(error, 'revision_conflict'))
    return toolError('version_conflict', 'rev', '条目已更新。读取当前版本后重试。', reopen);
  if (isKernelErrorKind(error, 'protected_draft'))
    return toolError('invalid_args', 'id', '该记录由学习者保留。可省略 id 新建条目，再用 links 关联。');
  throw error;
}

type WorkspaceToolsOptions = {
  db: Db; turn: string; narrowSaves?: true; draftBasis?(): DraftWitness[];
  authorize: (tx: ReadTransaction) => Promise<void>; maySend: ExternalSourceRecipient;
  track: (input: WorkspaceWitness, checkAtDispatch?: true) => void;
  trackAssessment?: (basis: WorkspaceAssessmentBasis) => void;
  trackRetention?: (basis: RetentionBasis) => void; trackDiagnosis?: () => void;
  beliefTools?: boolean; presentationManifest?: (tx: ReadTransaction) => Promise<Manifest>;
  displayOnly?: boolean;
  readArtifactAssessmentWitness?: ReadArtifactAssessmentWitness | undefined;
  prior: WorkspaceWitness[]; learningBasis?(): readonly WorkspaceWitness[];
  pageBasis?: readonly WorkspaceWitness[]; jitBasis?: readonly WorkspaceWitness[];
  currentObject?: OpenedCurrentLearningObject | undefined;
};

export function openWorkspaceTools(options: WorkspaceToolsOptions) {
  const { db, turn, maySend, authorize } = options;
  const host = studioHost(db);
  const jitBasis = options.jitBasis ?? [];
  let publishedFormalArtifact = false;

  const sources = new Map(options.prior.map(w => [w.id, w]));
  const overviewBasis = new Map<string, WorkspaceWitness>();
  const writeBasis = new Map(options.prior.filter(w => w.writeBasis).map(w => [revKey(w), w]));
  const opened = new Map<string, SeenWorkspaceItem>();
  const openedAnswers = new Map<string, WorkspaceWitness>();
  const beliefEvidence = new Map<string, ReturnType<typeof openedAnswerCitations>[number]>();
  const produced = new Map<string, number>();
  const receipts = new Map<string, WorkspaceWriteReceipt>();
  const pageSources = new Map<string, WorkspaceWitness>();
  const pageOpened = new Map<string, WorkspaceWitness>();
  const relationOpened = new Map<string, { ref: SourceRefV1; witness: WorkspaceWitness }>();

  const retainForWrites = (w: WorkspaceWitness) => writeBasis.set(revKey(w), { ...w, writeBasis: true });
  const rememberPageSource = (w: WorkspaceWitness) => pageSources.set(revKey(w), w);
  const rememberPageOpen = (w: WorkspaceWitness) => pageOpened.set(revKey(w), w);
  const rememberRelationOpen = (ref: SourceRefV1, witness: WorkspaceWitness) => {
    if (ref.anchor.kind !== 'whole' && ref.anchor.kind !== 'block') return;
    const key = revKey(witness);
    const existing = relationOpened.get(key);
    if (existing?.ref.anchor.kind === 'whole' && ref.anchor.kind === 'block') return;
    relationOpened.delete(key);
    relationOpened.set(key, { ref, witness });
  };
  const admitSource = (w: WorkspaceWitness) => {
    sources.set(w.id, w);
    if (w.type === workspaceEntryType) retainForWrites(w);
  };
  [...(options.pageBasis ?? []), ...options.prior].forEach(rememberPageSource);
  const saveQuestion = options.draftBasis
    ? openWorkspaceQuestion(db, turn, maySend, authorize, options.draftBasis, pageOpened, receipts)
    : undefined;
  const saveRelation = openWorkspaceRelation({
    db, turn, opened: relationOpened, authorize, maySend,
    modelBasis: () => [...jitBasis, ...(options.learningBasis?.() ?? [])],
    saved: (key, receipt) => { receipts.set(key, receipt); },
  });
  const savePage = openWorkspaceTextbook({
    db, turn, maySend, opened: pageOpened,
    async authorize(tx) {
      await authorize(tx);
      const held = await listMemoryHolds(tx);
      if ([...pageSources.values(), ...pageOpened.values()].some(w => held.has(w.id)))
        throw new FactReadDeniedError('changed', '教材或来源已暂缓。');
    },
    basis: () => {
      (options.learningBasis?.() ?? []).forEach(rememberPageSource);
      pageSources.forEach(w => options.track(w, true));
      return [...pageSources.values()];
    },
    ...(options.currentObject?.root.type === textbookPageType ? { currentPage: options.currentObject.root } : {}),
    saved: (receipt, witness) => {
      receipts.set(receipt.page?.status === 'saved' ? receipt.page.undo_token : receipt.page!.proposalId, receipt);
      if (witness) rememberPageOpen(witness);
    },
  });
  if (options.currentObject && options.jitBasis === undefined) {
    const { view, root, basis, openedAnswer } = options.currentObject;
    basis.forEach(w => {
      options.track(w, true);
      rememberPageSource(w);
    });
    rememberPageOpen(root);
    rememberRelationOpen(view.sourceRef, root);
    admitSource(root);
    opened.set(root.id, { id: root.id, workspace: true, title: view.title, text: view.content });
    if (openedAnswer) openedAnswers.set(root.id, root);
  }

  async function readPosttestSlot(tx: ReadTransaction, ref: string | SourceRefV1, itemTrack: SourceTrack) {
    if (
      !options.beliefTools || typeof ref === 'string' || ref.fact.type !== posttestSubmissionType ||
      ref.anchor.kind !== 'answer-slot' || ref.anchor.slotId !== 'answer' || ref.anchor.path?.length
    )
      return undefined;
    const { itemId } = ref.anchor;
    const source = await openObjectiveActivity(tx, factId(ref.fact.id), purpose, maySend);
    const fragment = source?.ref.rev === ref.fact.rev ? source.fragments.find(i => i.anchor === itemId) : undefined;
    if (!source || !fragment) return undefined;
    itemTrack(source.fact, 'following');
    return {
      id: source.ref.id, rev: source.ref.rev, title: '后测原答',
      content: fragment.text.slice(0, 600).toWellFormed(), sourceRef: sourceReference(source.fact, ref.anchor),
    };
  }

  function rememberOpenedItem(item: ReadValue, ref: SourceRefV1 | undefined, byId: ReadonlyMap<string, WorkspaceWitness[]>) {
    if (typeof item.id !== 'string' || !byId.has(item.id)) return;
    opened.set(item.id, {
      id: item.id, workspace: true, title: String(item.title ?? item.kind ?? '学习记录'),
      text: String(item.content ?? JSON.stringify(item)).slice(0, 3000),
    });
    if (!ref) return;
    const w = byId.get(ref.fact.id)?.find(c => c.rev === ref.fact.rev && c.type === ref.fact.type);
    if (!w) return;
    if (item.ok !== false && item.part?.kind !== 'image_crop') {
      rememberPageOpen(w);
      if (item.part?.kind !== 'assessment') rememberRelationOpen(ref, w);
    }
    if (
      typeof item.content === 'string' && item.content.length && workspaceAttemptTypes.includes(ref.fact.type) &&
      (ref.anchor.kind === 'whole' || ref.anchor.kind === 'answer-slot')
    )
      openedAnswers.set(w.id, w);
  }

  function admitRead(name: string, args: Record<string, unknown>, value: ReadValue, { witnesses, todoBasis }: LocalReadPayload) {
    const items = readItems(name, value);
    const diagnosed = name === 'open_learning' && (args.lens === 'diagnose' || args.lens === 'trajectory') &&
      items.some(i => i.lens === args.lens);
    if (diagnosed) options.trackDiagnosis?.();
    const direct = new Set([value.id, args.related]);
    for (const item of items) {
      direct.add(item.id);
      direct.add(item.related);
      for (const group of [item.results, item.observations, item.recentAttempts])
        for (const hit of group ?? []) direct.add(hit.id);
    }
    const overview = name === 'read_workspace' && args.id === 'learner';
    const radar = name === 'read_learner_radar';
    for (const w of witnesses) {
      if (direct.has(w.id)) admitSource(w);
      if (diagnosed || (overview && learningOverviewTypes.includes(w.type)) || (radar && w.id !== todoBasis?.source.id))
        overviewBasis.set(w.id, w);
    }
    if (name === 'search_workspace' || radar) return;
    const byId = Map.groupBy(witnesses, w => w.id);
    const entries = items.map(item => ({ item, ref: sourceRefV1(item.sourceRef) }));
    for (const { item, ref } of entries) rememberOpenedItem(item, ref, byId);
    return { entries, byId };
  }

  function readBeliefCitations({ entries, byId }: NonNullable<ReturnType<typeof admitRead>>) {
    return host.snapshot(async tx => {
      await authorize(tx);
      const citations = [];
      for (const { item, ref } of entries) {
        if (
          !ref || item.ok === false || (ref.anchor.kind !== 'whole' && ref.anchor.kind !== 'answer-slot') ||
          (typeof item.content !== 'string' && typeof item.content !== 'number')
        ) continue;
        const source = await openObjectiveActivity(tx, factId(ref.fact.id), purpose, maySend);
        if (source?.ref.rev !== ref.fact.rev) continue;
        if (!byId.get(source.ref.id)?.some(w => w.rev === source.ref.rev && w.epoch === source.ref.accessEpoch)) continue;
        const itemId = ref.anchor.kind === 'answer-slot' ? ref.anchor.itemId : undefined;
        citations.push(...openedAnswerCitations(source, source.ref, String(item.content), itemId));
      }
      return citations;
    });
  }

  function admitPythonAttempts(value: ReadValue, text: string, witnesses: WorkspaceWitness[]) {
    if (value.ok !== true) return text;
    for (const w of witnesses) {
      admitSource(w);
      if (opened.has(w.id)) continue;
      opened.set(w.id, {
        id: w.id, workspace: true,
        title: w.type === workbookAttemptType ? '已提交作答' : '学习依据', text: '本轮 Python 统计所用的记录。',
      });
    }
    return JSON.stringify({ ...value, witnesses });
  }

  function trackRead(
    name: string, value: ReadValue, payload: LocalReadPayload,
    { bankWitnesses, derivedSource }: Awaited<ReturnType<typeof reopenWorkspaceBasis>>,
  ) {
    const checkAll = ['search_workspace', 'open_learning', 'python_attempts'].includes(name) ||
      (name === 'read_workspace' && value.sourceRef) || derivedSource || payload.intakeImage;
    for (const w of payload.witnesses) options.track(w, w.id === payload.todoBasis?.source.id || checkAll ? true : undefined);
    for (const w of bankWitnesses) options.track(w, true);
    payload.assessmentBasis?.forEach(b => options.trackAssessment?.(b));
    payload.retentionBasis?.forEach(b => options.trackRetention?.(b));
  }

  function retainImageBasis(witnesses: WorkspaceWitness[], ok: boolean, image: StudyImage | undefined) {
    if (!ok && !image) return;
    for (const w of witnesses) {
      if (image) {
        retainForWrites(w);
        rememberPageOpen(w);
      }
      if (ok) overviewBasis.set(w.id, w);
      rememberPageSource(w);
    }
  }

  async function read(
    name: string, args: Record<string, unknown>, step: number, priorRead?: Promise<unknown>, receiveImage?: ReceiveStudyImage,
  ) {
    const pythonAttempts = name === 'python_attempts';
    if (!isJson(args)) return toolError('invalid_args', 'args', '请将查询字段放在一个 JSON 对象里。');
    const selected = options.currentObject?.view.sourceRef.fact;
    if (name === 'read_workspace' && selected?.type === organizerNoteType) {
      const ref = typeof args.id === 'string' ? parseLearningReference(args.id) : sourceRefV1(args.id);
      if (ref && typeof ref !== 'string' && ref.fact.id === selected.id && ref.fact.rev !== selected.rev)
        return toolError('basis_stale', 'id', '请使用本轮选定的笔记版本。');
    }
    const raw = await recordLocalRead(
      db,
      { learner: studioLearner, ownerKind: 'session', ownerId: turn, stepKey: String(step), label: 'local:' + name, input: args as Json },
      async tx => {
        const witnesses = new Map<string, WorkspaceWitness>();
        const submissionOnlyKeys = new Set<string>();
        const fullAttemptKeys = new Set<string>();
        const track: SourceTrack = (fact, mode, submissionOnly) => {
          const k = revKey(fact.ref);
          if (!(mode === 'pinned' && witnesses.has(k))) witnesses.set(k, toWitness(fact, mode));
          if (fact.type === workbookAttemptType) {
            if (submissionOnly === true) submissionOnlyKeys.add(k);
            else fullAttemptKeys.add(k);
          }
        };
        const assessmentBasis: WorkspaceAssessmentBasis[] = [];
        const retentionBasis: RetentionBasis[] = [];
        const trackAssessment = options.trackAssessment ? (b: WorkspaceAssessmentBasis) => {
          if (!assessmentBasis.some(a => a.slot.derivationId === b.slot.derivationId)) assessmentBasis.push(b);
        } : undefined;
        const trackRetention = options.trackRetention ? (b: RetentionBasis) => {
          if (!retentionBasis.some(r => r.slot.derivationId === b.slot.derivationId)) retentionBasis.push(b);
        } : undefined;
        const access = { known: (id: string) => sources.has(id), track, maySend };
        let text: string;
        let intakeImage: IntakeImage | undefined;
        let board: BoardEvidence | undefined;
        const boardFor = async (id: string) => {
          if (board || !receiveImage) return;
          const links = await readBoardLinks(tx, id, maySend);
          for (const link of links) {
            const anchor = link.view.anchors.find(({ bbox: [x, y, right, bottom] }) => x || y || right < 1000 || bottom < 1000);
            if (!anchor) continue;
            for (const fact of link.witnesses) track(fact, 'pinned');
            board = { sourceRef: link.sourceRef, anchorId: anchor.id, summary: anchor.summary, page: anchor.page };
            return board;
          }
          return undefined;
        };
        let todoBasis: { source: { id: string } } | undefined;
        if (name === 'open_learning') {
          const parsed = parseOpenLearningArgs(args);
          if ('ok' in parsed) text = JSON.stringify(parsed);
          else if (parsed.part.kind === 'image_crop') {
            const plan = await planIntakeImage(tx, parsed.refs[0]!, parsed.part.crop, access);
            if (!('ok' in plan)) intakeImage = plan;
            text = JSON.stringify(intakeImage ? { ok: true } : plan);
          } else {
            text = JSON.stringify(
              await openLearningBatch(
                tx, parsed as OpenLearningArgs, {
                  ...access, board: boardFor, trackAssessment, trackRetention, currentObject: options.currentObject?.view,
                },
                async (ref, itemTrack) =>
                  (await readPosttestSlot(tx, ref, itemTrack)) ??
                  readWorkspaceReference(tx, ref, itemTrack, maySend, parsed.part.kind === 'assessment' ? trackAssessment : undefined),
              ),
            );
          }
        } else if (name === 'read_workspace') text = await workspaceRead(tx, args, track, maySend, trackAssessment);
        else if (name === 'read_learner_radar') {
          const radar = await readLearnerRadar(tx, args, maySend, track, options.trackRetention ? b => retentionBasis.push(b) : undefined);
          text = JSON.stringify(radar.view);
          todoBasis = radar.todoBasis;
        } else if (pythonAttempts) text = JSON.stringify(await readPythonAttempts(tx, args, access));
        else if (args.subject !== undefined) text = await searchCompanionSubject(tx, args, track, maySend, trackAssessment);
        else {
          const current = await readable(() => readOwnStudyTurn(tx, turn));
          const learnerRequest = current ? trySync(() => studyTurn(current.value).answer) ?? undefined : undefined;
          text = await workspaceSearch(tx, args, track, maySend, learnerRequest);
        }
        const onlyKeys = [...submissionOnlyKeys].filter(k => !fullAttemptKeys.has(k) && witnesses.get(k)?.type === workbookAttemptType);
        return JSON.stringify({
          text, witnesses: [...witnesses.values()], assessmentBasis, intakeImage, board, todoBasis, sourceProjection: 1,
          ...(pythonAttempts ? { pythonAttemptsProjection: 1 } : {}),
          workbookProjection: workbookProjectionVersion,
          ...(onlyKeys.length ? { submissionOnlyKeys: onlyKeys } : {}),
          ...(retentionBasis.length || name === 'read_learner_radar' ? { retentionBasis } : {}),
        });
      },
      authorize,
    );

    if (priorRead) await priorRead;
    const payload = JSON.parse(raw) as LocalReadPayload;
    const {
      witnesses, assessmentBasis = [], workbookProjection, sourceProjection,
      pythonAttemptsProjection, retentionBasis = [], intakeImage, submissionOnlyKeys = [],
    } = payload;
    const submissionOnlyBasis = new Set(submissionOnlyKeys);
    let text = payload.text;
    let value = JSON.parse(text);
    const workspaceReadout = name === 'read_workspace' || name === 'open_learning';
    const legacyWorkbookRead = workbookProjection !== workbookProjectionVersion && (
      ((workspaceReadout || name === 'search_workspace') && witnesses.some(w => w.type === workbookAttemptType)) ||
      (name === 'read_workspace' && value.sourceRef?.anchor.kind === 'whole' &&
        [workbookPaperType, workbookAttemptType].includes(value.sourceRef.fact.type))
    );
    if (sourceProjection !== 1 && workspaceReadout && readItems(name, value).some(isWholeNoteItem))
      throw new TeachingError('evidence_scope', '笔记读取规则已变化，请重新发送。');

    const current = await confirmExternalSourceRead(db, studioLearner, async (tx, check) => {
      if (legacyWorkbookRead || (pythonAttempts && pythonAttemptsProjection !== 1)) return false;
      const held = await listMemoryHolds(tx);
      if (witnesses.some(witness => held.has(witness.id))) return false;
      const reopened = await catchUnavailable(
        () => reopenWorkspaceBasis(host, tx, witnesses, maySend, submissionOnlyBasis, check),
        error => isWorkbookUnavailable(error) || isFactWitnessMismatch(error));
      if (!reopened) return false;
      if (reopened.derivedSource && sourceProjection !== 1) throw new TeachingError('evidence_scope', '观察的题源须重新核对，请重新发送。');
      if ((assessmentBasis.length && !options.trackAssessment) || (retentionBasis.length && !options.trackRetention)) return false;
      for (const basis of assessmentBasis) {
        const actual = await workspaceAssessmentBasis(tx, basis.slot, maySend);
        if (!actual || canonicalJsonString(actual) !== canonicalJsonString(basis)) return false;
      }
      if (!(await verifyRetentionBases(tx, retentionBasis, maySend))) return false;
      trackRead(name, value, payload, reopened);
      await authorize(tx);
      return true;
    }).catch(error => {
      if (isFactUnavailable(error) || isExternalSourceUnconfirmed(error)) return false;
      throw error;
    });

    if (!current) return staleRead(name, args, payload, legacyWorkbookRead);

    if (payload.board) {
      const { sourceRef, anchorId } = payload.board;
      const image = await host.lockedTx(async tx => {
        await authorize(tx);
        await reopenWorkspaceBasis(host, tx, witnesses, maySend, submissionOnlyBasis);
        // 本地回执可能重放，固定见证本身不能证明附加概念没有被暂缓。
        const [link] = await readBoardLinks(tx, sourceRef.fact.id, maySend);
        if (!link || canonicalJsonString(link.sourceRef) !== canonicalJsonString(sourceRef)) return;
        const source = link.witnesses.find(f => f.ref.id === sourceRef.textFact?.id);
        return source && { png: receiveImage && await readIntakeDiagramPng(host.boundDb(tx), source, anchorId) };
      });
      if (!image) return staleRead(name, args, payload, legacyWorkbookRead);
      if (image.png && image.png.length <= 1100 * 1024) receiveImage?.({ mediaType: 'image/png', data: image.png.toString('base64') });
    }
    if (intakeImage) {
      if (intakeImage.crop && !receiveImage) return toolError('image_unavailable', 'part', '当前调用入口不接收原图裁剪。');
      const result = await cropIntakeImage(db, intakeImage);
      value = result.value as typeof value;
      text = JSON.stringify(value);
      if (result.image) receiveImage?.(result.image);
      retainImageBasis(witnesses, value.ok, result.image);
    } else witnesses.forEach(rememberPageSource);

    if (pythonAttempts) return admitPythonAttempts(value, text, witnesses);
    const admitted = admitRead(name, args, value, payload);
    if (!admitted || !options.beliefTools || !workspaceReadout) return text;
    const citations = await readBeliefCitations(admitted);
    if (!citations.length) return text;
    citations.forEach(c => beliefEvidence.set(`${c.id}:${c.anchor}`, c));
    return JSON.stringify({ ...value, belief_evidence: citations });
  }

  function entryTarget(args: Record<string, unknown>, step: number) {
    if (!isJson(args)) return toolError('invalid_args', 'args', '请将保存字段放在一个 JSON 对象里。');
    const { id: target, rev: expected, ...fields } = args;
    if (target !== undefined && !isUlid(target))
      return toolError('invalid_args', 'id', '新建省略 id。修改时使用已打开记录的 id。');
    const id = target ?? stableId('workspace-entry', turn, String(step));
    const rev = target ? Math.max(produced.get(id) ?? 0, sources.get(id)?.rev ?? 0) : undefined;
    const reopen = { tool: 'open_learning', args: { refs: id }, why: '读取当前获准版本。' };
    if (target && !rev) return toolError('evidence_not_opened', 'id', '先打开要修改的记录。', reopen);
    if (expected !== undefined && expected !== rev) return toolError('version_conflict', 'rev', 'rev 与本轮读到的版本不符。', reopen);
    return { id, rev, fields, reopen };
  }

  function isOpenedAnswer(link: unknown) {
    if (typeof link !== 'string') return false;
    if (options.jitBasis !== undefined) return openedAnswers.has(link);
    return opened.has(link) && workspaceAttemptTypes.includes(sources.get(link)?.type ?? '');
  }

  async function save(args: Record<string, unknown>, step: number, observation?: ReadonlyMap<string, WorkspaceWitness>) {
    const target = entryTarget(args, step);
    if (typeof target === 'string') return target;
    const { id, rev, fields, reopen } = target;
    let entry: Record<string, unknown> = fields;
    let previousBasis: readonly EntryBasis[] = [];
    if (rev) {
      const original = await host.snapshot(tx => host.readOrNull(tx, purpose, factId(id), { mode: 'pinned', rev: rev as Revision }));
      if (!original) return toolError('access_revoked', 'id', '要修改的记录当前不可读。');
      if (original.type !== workspaceEntryType) {
        const hint = workspaceAttemptTypes.includes(original.type)
          ? '要补充作答，请先用 read_workspace 打开原答，再新建 kind="annotation" 的批注。'
          : '要整理这份材料，请新建 kind="page" 的教材页。';
        return toolError('invalid_args', 'id', `${hint} 省略 id，把原记录的 id 放入 links。`);
      }
      const { basis, ...savedFields } = workspaceEntry(original.value);
      previousBasis = basis;
      entry = { ...savedFields, ...fields };
    }

    const witnesses = new Map(observation ?? sources);
    const links: unknown[] = Array.isArray(entry.links) ? entry.links : [];
    for (const link of links) {
      if (typeof link !== 'string') continue;
      const linkRev = produced.get(link);
      if (linkRev === undefined) continue;
      const fact = await host.snapshot(tx => host.read(tx, purpose).fact(factId(link), { mode: 'pinned', rev: linkRev as Revision }));
      witnesses.set(link, toWitness(fact));
    }
    const changesEvidence = !rev || Object.hasOwn(fields, 'body') || Object.hasOwn(fields, 'links');
    if (changesEvidence && (entry.kind === 'observation' || entry.kind === 'annotation') && !links.some(isOpenedAnswer))
      return toolError('evidence_not_opened', 'links', '先打开原始作答，再把其 id 放入 links。');
    const required = [...(options.currentObject?.basis ?? []), ...writeBasis.values(), ...jitBasis];
    const basis = entryBasis(id, previousBasis, witnesses.values(), required);
    if (typeof basis === 'string') return basis;
    const key = commandId(stableId('workspace-command', turn, String(step)));
    await host.snapshot(authorize);
    try {
      const handle = host.commandHandler(
        [await studioModule('activity')], createStudioCommandHooks({ afterFactsChanged: authorize }),
      );
      const receipt = await handle({
        learner: studioLearner, actor: 'companion', purpose, id: key, type: saveWorkspaceEntryCommand,
        input: { id, ...(rev !== undefined ? { expectedRev: rev } : {}), entry: entry as Json, basis },
      });
      const written = receipt.wrote[0];
      if (written) {
        produced.set(written.id, written.rev);
        receipts.set(written.id, workspaceStoredReceipt(written, entry, key, Boolean(observation)));
      }
      return JSON.stringify(workspaceWriteResult(receipt.state, key, written, Boolean(observation)));
    } catch (error) {
      return entryWriteFailure(error, reopen, observation);
    }
  }

  async function recordObservation(args: Record<string, unknown>, step: number) {
    const input = observationToolInput(args, value => Boolean(parseLearningReference(value)));
    if ('ok' in input) return JSON.stringify(input);
    const evidence = new Map<string, WorkspaceWitness>();
    for (const rawRef of input.refs) {
      const ref = parseLearningReference(rawRef)!;
      const id = refId(ref);
      const w = openedAnswers.get(id);
      if (!w || (typeof ref !== 'string' && (w.rev !== ref.fact.rev || w.type !== ref.fact.type))) {
        return toolError('evidence_not_opened', 'evidence_refs', '请先打开这份原答。', {
          tool: 'open_learning', args: { refs: id }, why: '用本轮实际读到的原答支持观察。',
        });
      }
      evidence.set(id, w);
    }
    return save({ kind: 'observation', title: input.title, body: input.text, links: [...evidence.keys()] }, step, evidence);
  }

  async function execute(
    name: string, args: Record<string, unknown>, step: number, priorRead?: Promise<unknown>, receiveImage?: ReceiveStudyImage,
  ) {
    if (name === 'mount_artifact' && options.presentationManifest) {
      const normalized = normalizeMountArtifactArgs(args);
      if (!normalized.ok) return toolError('invalid_args', 'args', normalized.message);
      const result = (await mountArtifact(
        db, turn, step, normalized.args,
        async tx => {
          await authorize(tx);
          return options.presentationManifest!(tx);
        },
        options.readArtifactAssessmentWitness,
        options.displayOnly,
      )) as Record<string, unknown>;
      if (normalized.args.sentenceBreaks !== undefined && result.state === 'done') publishedFormalArtifact = true;
      return JSON.stringify(result);
    }
    if (options.narrowSaves && (name === 'save_workspace' || name === 'save_relation'))
      return toolError('tool_unavailable', 'name', '请按本轮目录选择保存工具。');
    if (options.narrowSaves && name === 'save_question' && saveQuestion) return JSON.stringify(await saveQuestion(args, step));
    const invalid = validateWorkspaceToolArgs(options.narrowSaves && name === 'save_edge' ? 'save_relation' : name, args);
    if (invalid) return JSON.stringify(invalid);
    if (name === 'record_observation') return recordObservation(args, step);
    if (name === 'save_page') return JSON.stringify(await savePage(args, step));
    if (name === (options.narrowSaves ? 'save_edge' : 'save_relation')) return JSON.stringify(await saveRelation(args, step));
    return name === 'save_workspace' ? save(args, step) : read(name, args, step, priorRead, receiveImage);
  }

  return {
    ...(options.narrowSaves && { narrowSaves: options.narrowSaves }),
    ...(options.presentationManifest && { presentationTool: options.displayOnly ? displayTool : artifactTool }),
    execute: (name: string, args: Record<string, unknown>, step: number, receiveImage?: ReceiveStudyImage) =>
      execute(name, args, step, undefined, receiveImage),
    preparePythonAttempts: async (args: Record<string, unknown>, step: number): Promise<PreparedPythonAttempts> =>
      JSON.parse(await read('python_attempts', args, step)),
    executeRead: execute,
    saveQuestion,
    openedBeliefEvidence({ id, rev, accessEpoch, anchor, excerpt }: ActivityCitation) {
      const hit = beliefEvidence.get(`${id}:${anchor}`);
      return hit?.rev === rev && hit.accessEpoch === accessEpoch && excerpt !== undefined && hit.excerpt.includes(excerpt);
    },
    knows: (id: string) => sources.has(id),
    recordWrite: (key: string, receipt: WorkspaceWriteReceipt) => {
      receipts.set(key, receipt);
    },
    publishedFormalArtifact: () => publishedFormalArtifact,
    reads: () => [...opened.values()],
    writes: () => [...receipts.values()],
    snapshot() {
      const hasState = publishedFormalArtifact || receipts.size > 0 || opened.size > 0 || beliefEvidence.size > 0 ||
        pageOpened.size > 0 || relationOpened.size > 0 || overviewBasis.size > 0 || openedAnswers.size > 0 || produced.size > 0;
      if (!hasState) return undefined;
      return {
        publishedFormalArtifact,
        sources: [...sources.entries()],
        overviewBasis: [...overviewBasis.entries()],
        writeBasis: [...writeBasis.entries()],
        opened: [...opened.entries()],
        openedAnswers: [...openedAnswers.entries()],
        beliefEvidence: [...beliefEvidence.entries()],
        produced: [...produced.entries()],
        receipts: [...receipts.entries()],
        pageSources: [...pageSources.entries()],
        pageOpened: [...pageOpened.entries()],
        relationOpened: [...relationOpened.entries()],
      };
    },
    restore(saved: unknown) {
      if (!saved || typeof saved !== 'object') return;
      const state = saved as Record<string, unknown>;
      if (state.publishedFormalArtifact === true) publishedFormalArtifact = true;
      const merge = <V>(target: Map<string, V>, raw: unknown) => {
        if (!Array.isArray(raw)) return;
        for (const entry of raw) {
          if (Array.isArray(entry) && typeof entry[0] === 'string') target.set(entry[0], entry[1] as V);
        }
      };
      merge(sources, state.sources);
      merge(overviewBasis, state.overviewBasis);
      merge(writeBasis, state.writeBasis);
      merge(opened, state.opened);
      merge(openedAnswers, state.openedAnswers);
      merge(beliefEvidence, state.beliefEvidence);
      merge(produced, state.produced);
      merge(receipts, state.receipts);
      merge(pageSources, state.pageSources);
      merge(pageOpened, state.pageOpened);
      merge(relationOpened, state.relationOpened);
    },
    basis() {
      const basis = new Map([...options.prior, ...sources.values(), ...overviewBasis.values()].map(w => [workspaceProofKey(w), w]));
      [...(options.learningBasis?.() ?? []), ...writeBasis.values()].forEach(w => basis.set(workspaceProofKey(w), w));
      jitBasis.forEach(w => basis.set(workspaceProofKey(w), { ...w, writeBasis: true, jitBasis: true }));
      return [...basis.values()];
    },
  };
}
