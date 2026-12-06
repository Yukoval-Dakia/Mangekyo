import { readDocumentImage } from '@mangekyo/executor-document-extraction/image';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { toolFailure } from '../../../executors/teaching/learning-tools.ts';
import type { PreparedPythonAttempts } from '../../../executors/teaching/skills/companion-skill.ts';
import { learningToolError } from '../../../executors/teaching/tool-error.ts';
import {
  observationToolInput,
  openLearningSearchNext,
  parseOpenLearningArgs,
  presentationTool,
  validateWorkspaceToolArgs,
  workspaceStoredReceipt,
  workspaceWriteResult,
  type ImageCrop,
  type OpenLearningArgs,
  type ReceiveStudyImage,
  type StudyImage,
  type WorkspaceWriteReceipt,
} from '../../../executors/teaching/workspace-tools.ts';
import { canonicalJsonString } from '../../../kernel/src/commands/canonical.ts';
import { isUneditedCompanionDraft } from '../../../kernel/src/commands/writes.ts';
import {
  commandId,
  createAuthorizedFactReader,
  factId,
  isFactNotFound,
  isFactReadDenied,
  isFactUnavailable,
  isJson,
  isKernelErrorKind,
  readable,
  stableId,
  type Db,
  type ExternalSourceRecipient,
  type FactId,
  type FactSnapshot,
  type Json,
  type LearnerHost,
  type Manifest,
  type ReadTransaction,
  type Revision,
  type Tick,
} from '../../../kernel/src/host-api.ts';
import { validateInteractiveArtifactV1 } from '../../../kernel/src/presentation-contract.ts';
import { recordLocalRead } from '../../../kernel/src/work/effects.ts';
import { materialType } from '../../../modules/activity/library-values.ts';
import { organizerNoteType } from '../../../modules/activity/organizer-values.ts';
import { posttestSubmissionType } from '../../../modules/activity/views/retention-posttest.ts';
import { parseLearningReference, sourceReference, sourceRefV1, type SourceRefV1 } from '../../../modules/activity/source-values.ts';
import { readFrozenWorkbookRecord } from '../../../modules/activity/workbook-bank.ts';
import { workbookAttemptType, workbookPaperType, WorkbookSourceMismatch } from '../../../modules/activity/views/workbook-values.ts';
import { projectOpenedLearning, type OpenedLearningRecord } from '../../../modules/activity/workspace-source-projection.ts';
import {
  workspaceAttemptTypes,
  workspaceEntry,
  workspaceEntryType,
  workspaceInput,
  WorkspaceInputError,
  workspaceProofKey,
  type WorkspaceWitness,
} from '../../../modules/activity/workspace-values.ts';
import { intakeFactType, type IntakeOriginal } from '../../../modules/capture/views/intake-document.ts';
import { openedAnswerCitations } from '../../../modules/companion/belief.ts';
import type { ActivityCitation } from '../../../modules/companion/understanding.ts';
import { AssetBasisError, assetType } from '../../../modules/content/views/asset-contract.ts';
import { parseSaveQuestion, QuestionAuthoringError } from '../../../modules/content/question-authoring.ts';
import { questionMetaDraftId, questionStateId } from '../../../modules/content/views/question-state.ts';
import { textbookPageType } from '../../../modules/content/views/textbook-page.ts';
import { buildWorkspaceQuestionCommands, pickOpenLearningBatchFailure } from '../../../modules/content/workspace-slice.ts';
import { projectAgentRecordFlow } from '../../../modules/learner/views/record-flow.ts';
import { goalType } from '../../../modules/plan/goal-values.ts';
import { organizerTaskType } from '../../../modules/plan/organizer-task-values.ts';
import { presentationCatalog } from '../../../surfaces/shared/presentation/index.ts';
import type { ReadArtifactAssessmentWitness } from '../classroom-workbook/presentation-store.ts';
import { mountArtifact } from '../classroom-workbook/presentation-store.ts';
import { readWorkbookDiagnosis } from '../classroom-workbook/workbook-diagnosis.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { confirmExternalSourceRead, createExternalSourceReader } from '../core/external-source-host.ts';
import { purpose, studioHost, studioLearner, studioModule, teachingRead, toWitness, ulidExact } from '../core/identity.ts';
import { openIntakeObjects } from '../core/intake-lifecycle.ts';
import { intakeTextOf } from '../core/reading.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../core/record-flow.ts';
import { openObjectiveActivity } from '../core/studio-reads.ts';
import { openWorkspaceRelation } from '../knowledge/organizer.ts';
import { resolveSource, type SourceTrack, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { openWorkspaceTextbook } from '../knowledge/textbook.ts';
import { readLearnerRadar, verifyRetentionBases, type RetentionBasis } from '../research/learner-radar.ts';
import { readPythonAttempts } from './learning-sdk.ts';
import { workspaceAssessmentBasis, workspaceRead, workspaceSearch, type WorkspaceAssessmentBasis } from '../research/workspace-read.ts';
import type { OpenedCurrentLearningObject } from './current-learning-object.ts';

export type DraftWitness = { id: FactId; rev: number; epoch: Tick };
type IntakeImage = {
  sourceRef: SourceRefV1;
  title: string;
  crop?: ImageCrop;
  original: Pick<IntakeOriginal, 'size' | 'sha256' | 'mediaType'>;
};
type QuestionReceipt = {
  id: string;
  rev: number;
  title: string;
  question: { status: 'saved'; undo_token: string } | { status: 'proposed'; proposalId: string };
};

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
  const id = typeof ref === 'string' ? ref : ref.fact.id;
  const witnesses: FactSnapshot[] = [];
  const source = await resolveSource(tx, ref, { recipient: 'workspace', maySend: access.maySend, track: f => witnesses.push(f) });
  if (!source) return unreadable(tx, id, access.known(id), access.maySend);
  const { sourceRef, title } = source;
  const document = witnesses.find(f => f.type === intakeFactType && f.ref.id === sourceRef.textFact?.id);
  if (sourceRef.fact.type !== materialType || !document)
    return learningToolError('image_unavailable', 'refs', '请使用带 PNG 或 JPEG 原件的交入材料。');
  const { mediaType, size, sha256 } = intakeTextOf(document).original;
  if (mediaType !== 'image/png' && mediaType !== 'image/jpeg')
    return learningToolError('image_unavailable', 'refs', '原图裁剪目前支持 PNG 和 JPEG。');
  witnesses.forEach(w => access.track(w, 'pinned'));
  return { sourceRef, title, original: { mediaType, size, sha256 }, ...(crop && { crop }) } satisfies IntakeImage;
}

async function cropIntakeImage(db: Db, { sourceRef, title, original, crop }: IntakeImage): Promise<{ value: unknown; image?: StudyImage }> {
  const unavailable = () => ({
    value: learningToolError('image_unavailable', 'refs', '无法读取这份 PNG 或 JPEG 原件，原图上限为 1600 万像素。'),
  });
  try {
    const decoded = await readDocumentImage(await openIntakeObjects(db).read(sourceRef.fact.id, original), original.mediaType, crop, {
      maxInputPixels: 16_000_000,
      maxCropBytes: 1100 * 1024,
    });
    if (decoded.kind === 'unavailable') return unavailable();
    if (decoded.kind === 'too_large') return { value: learningToolError('image_unavailable', 'crop', '裁剪图超过大小上限，请缩小区域。') };
    const { width, height } = decoded;
    if (decoded.kind === 'out_of_bounds') {
      return {
        value: learningToolError('invalid_args', 'crop', `裁剪区域须完全位于 ${width} × ${height} 像素的原图内。`, {
          tool: 'open_learning',
          args: { refs: JSON.stringify(sourceRef), part: 'image_crop' },
          why: '先确认原图尺寸再选择区域。',
        }),
      };
    }
    const item = {
      id: sourceRef.fact.id,
      rev: sourceRef.fact.rev,
      title,
      sourceRef,
      part: { kind: 'image_crop', ...(crop && { crop }) },
      width,
      height,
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
    known: (id: string) => boolean;
    maySend: WorkspaceSourceRecipient;
    track: SourceTrack;
    currentObject?: { alias: string; sourceRef: SourceRefV1 } | undefined;
    trackAssessment?: ((basis: WorkspaceAssessmentBasis) => void) | undefined;
  },
  read: (id: string, track: SourceTrack) => Promise<string>,
) {
  let flowSnapPromise: ReturnType<typeof loadAuthorizedRecordFlowSnapshot> | undefined;
  const getFlowSnap = () => (flowSnapPromise ??= loadAuthorizedRecordFlowSnapshot(tx, { purpose, maySend: access.maySend }));
  const openOne = async (input: string) => {
    const current = access.currentObject?.alias === input ? access.currentObject.sourceRef : undefined;
    if ((input === 'current_attempt' || input === 'current_page') && !current)
      return learningToolError('not_found', 'refs', '本轮没有绑定这个当前学习对象。', openLearningSearchNext);
    const ref = current ?? parseLearningReference(input);
    if (!ref) return learningToolError('invalid_args', 'refs', '请使用 id 或 sourceRef。', openLearningSearchNext);
    const id = typeof ref === 'string' ? ref : ref.fact.id;
    const witnesses: Parameters<SourceTrack>[] = [];
    const track: SourceTrack = (...w) => {
      witnesses.push(w);
    };
    if (args.lens === 'diagnose') {
      const diagnosis = await readWorkbookDiagnosis(tx, ref, {
        maySend: access.maySend,
        track,
        ...(access.trackAssessment ? { trackAssessment: access.trackAssessment } : {}),
      });
      if (!diagnosis)
        return learningToolError(access.known(id) ? 'basis_stale' : 'not_found', 'refs', '没有可用于诊断的已交卷作答及获准题源。');
      for (const witness of witnesses) access.track(...witness);
      return { ok: true as const, ...diagnosis };
    }
    const value = JSON.parse(await read(current ? JSON.stringify(current) : input, track)) as OpenedLearningRecord;
    if (value.error || !value.sourceRef) return unreadable(tx, id, access.known(id), access.maySend);
    const root = witnesses.find(([fact]) => fact.ref.id === id && fact.ref.rev === value.sourceRef?.fact.rev)?.[0];
    const result = root
      ? (projectOpenedLearning(value, root, args.part) ??
        learningToolError(
          'not_found',
          'part',
          args.part.kind === 'block' ? '未找到所选教材块。' : '没有找到所选题项。',
          openLearningSearchNext,
        ))
      : value;
    if (result.ok !== false) {
      for (const [fact, mode] of witnesses) access.track(fact, fact === root && fact.type === textbookPageType ? 'pinned' : mode);
      const { snap, snapshots } = await getFlowSnap();
      const agentFlow = projectAgentRecordFlow(id, snap);
      if (agentFlow && agentFlow.witnessFactIds.every(fid => snapshots.has(fid))) {
        const { witnessFactIds, ...flow } = agentFlow;
        for (const fid of witnessFactIds) if (fid !== id || root?.type !== textbookPageType) access.track(snapshots.get(fid)!, 'following');
        return { ...result, flow };
      }
    }
    return result;
  };
  const items = [];
  for (const input of args.refs) items.push(await openOne(input));
  const failureCode = pickOpenLearningBatchFailure(items);
  return {
    items,
    ...(failureCode
      ? learningToolError(failureCode as Parameters<typeof learningToolError>[0], 'refs', '部分或全部引用未打开，详见逐项结果。')
      : { ok: true }),
  };
}

function parseQuestionRefId(ref: string): FactId {
  try {
    return factId(ref);
  } catch {
    /* try wire json */
  }
  try {
    const wire = JSON.parse(ref) as { fact?: { id?: unknown } };
    if (typeof wire.fact?.id === 'string') return factId(wire.fact.id);
  } catch {
    /* fall through */
  }
  throw new QuestionAuthoringError('invalid_args', 'ref', '题目标识无效。');
}

function openWorkspaceQuestion(
  db: Db,
  turn: string,
  maySend: WorkspaceSourceRecipient,
  authorize: (tx: ReadTransaction) => Promise<void>,
  witnesses: () => DraftWitness[],
  saved?: (receipt: QuestionReceipt, command: string) => void,
) {
  const host = studioHost(db, { actor: 'companion' });
  const schema = { tool: 'find_tools', args: { query: 'save_question' } };
  return async (args: Record<string, unknown>, step: number) => {
    try {
      const parsed = parseSaveQuestion(args);
      const id = parsed.kind === 'create' ? factId(stableId('learning-question', turn, String(step))) : parseQuestionRefId(parsed.ref);
      const interaction = parsed.kind === 'create' ? parsed.question.interaction : parsed.patch.interaction;
      if (interaction !== undefined && !validateInteractiveArtifactV1(interaction).ok)
        throw new QuestionAuthoringError('invalid_args', 'interaction', '交互题面无效。');
      const pins = [...new Map(witnesses().map(w => [`${w.id}:${w.rev}`, w])).values()];
      const opened = await confirmExternalSourceRead(db, studioLearner, async (tx, check) => {
        const read = createExternalSourceReader(tx, { purpose, recipient: maySend, check });
        await authorize(tx);
        const reopened = await Promise.all(
          pins
            .filter(w => parsed.kind === 'create' || w.id !== id)
            .map(async w => ({
              ...w,
              type: (await read.reopen({ id: w.id, rev: w.rev, accessEpoch: w.epoch, mode: 'pinned' })).type,
            })),
        );
        if (parsed.kind === 'create') return { pins: reopened };
        const targetPin = pins.find(w => w.id === id && w.rev === parsed.expected_rev) ?? pins.filter(w => w.id === id).at(-1);
        if (!targetPin) return { pins: reopened, notOpened: true as const };
        let commandPurpose = purpose;
        const targetFact = await read
          .reopen({ id: targetPin.id, rev: targetPin.rev, accessEpoch: targetPin.epoch, mode: 'pinned' })
          .catch(async error => {
            if (!isFactReadDenied(error) || error.reason !== 'purpose') throw error;
            const stored = await createAuthorizedFactReader(tx, 'storage', maySend).fact(targetPin.id, {
              mode: 'pinned',
              rev: targetPin.rev as Revision,
            });
            if (
              stored.purpose.includes(purpose) ||
              stored.purpose.includes('all') ||
              stored.type !== assetType ||
              stored.accessEpoch !== targetPin.epoch ||
              !(await isUneditedCompanionDraft(tx, targetPin.id))
            )
              throw error;
            commandPurpose = 'storage';
            return stored;
          });
        if (targetFact.type !== assetType || targetFact.ref.rev !== parsed.expected_rev)
          return { pins: reopened, versionConflict: true as const };
        const metaSnap = !Object.keys(parsed.patch).length
          ? await createAuthorizedFactReader(tx, commandPurpose, maySend)
              .fact(await questionMetaDraftId({ learner: studioLearner, id, rev: parsed.expected_rev }), { mode: 'following' })
              .catch(e => (isFactNotFound(e) ? undefined : Promise.reject(e)))
          : undefined;
        const targetTitle =
          typeof targetFact.value === 'object' && targetFact.value !== null
            ? String((targetFact.value as { title?: unknown }).title ?? '题目草稿')
            : '题目草稿';
        return {
          pins: reopened,
          commandPurpose,
          target: { epoch: targetFact.accessEpoch, targetTitle, ...(metaSnap ? { expectedMetaRev: metaSnap.ref.rev } : {}) },
        };
      });
      if ('notOpened' in opened) return toolFailure('evidence_not_opened', '请先打开本轮要修订的题目。', schema);
      if ('versionConflict' in opened) return toolFailure('version_conflict', '题目版本已变更，请重新打开。', schema, 'expected_rev');
      const commandPurpose = 'commandPurpose' in opened ? opened.commandPurpose! : purpose;
      const draftIds =
        commandPurpose === 'storage' && parsed.kind === 'revise'
          ? new Set<FactId>([
              id,
              await questionStateId(id),
              await questionMetaDraftId({ learner: studioLearner, id, rev: parsed.expected_rev }),
              await questionMetaDraftId({ learner: studioLearner, id, rev: (parsed.expected_rev + 1) as Revision }),
            ])
          : null;
      const handle = host.boundHandler(
        [await studioModule('content')],
        createStudioCommandHooks({ afterFactsChanged: authorize }),
        undefined,
        {
          bindCommandRead: (tx, _req, base) => {
            const teachingReader = createExternalSourceReader(tx, { purpose, recipient: maySend });
            const draftReader = draftIds ? createAuthorizedFactReader(tx, 'storage', maySend) : teachingReader;
            return {
              ...base,
              fact: ((fid, opts) => (draftIds?.has(fid) ? draftReader : teachingReader).fact(fid, opts)) as typeof base.fact,
            };
          },
        },
      );
      await host.snapshot(authorize);
      const commands = buildWorkspaceQuestionCommands(parsed, {
        id,
        learner: studioLearner,
        basis: opened.pins.filter(w => w.id !== id),
        ...(opened.target?.epoch === undefined ? {} : { questionEpoch: opened.target.epoch }),
        ...(opened.target?.expectedMetaRev === undefined ? {} : { expectedMetaRev: opened.target.expectedMetaRev as Revision }),
      });
      const cmdKey = (k: string) => commandId(stableId('learning-question-command', turn, String(step), k));
      let rev = parsed.kind === 'revise' ? parsed.expected_rev : 1;
      let metaProposalId: string | undefined;
      let executedKey: string | undefined;
      for (const command of commands.commands) {
        const receipt = await handle({
          actor: 'companion',
          purpose: commandPurpose,
          id: cmdKey(command.key),
          type: command.type,
          input: command.input,
        });
        rev = receipt.wrote.find(w => w.id === id)?.rev ?? rev;
        if (command.type === 'content.proposeQuestionMeta' && receipt.state === 'proposed') metaProposalId = receipt.commandId;
        if (command.key === 'question' || executedKey === undefined) executedKey = command.key;
      }
      const qCmd = commands.commands.find(c => c.type === 'content.saveQuestion');
      const question =
        qCmd && executedKey === qCmd.key
          ? { status: 'saved' as const, undo_token: cmdKey(qCmd.key) }
          : metaProposalId
            ? { status: 'proposed' as const, proposalId: metaProposalId }
            : undefined;
      if (question)
        saved?.(
          {
            id,
            rev,
            title: parsed.kind === 'create' ? parsed.question.title : (parsed.patch.title ?? opened.target?.targetTitle ?? '题目草稿'),
            question,
          },
          question.status === 'saved' ? question.undo_token : question.proposalId,
        );
      return {
        ok: true as const,
        data: {
          status: 'draft',
          ref: id,
          rev,
          commandId: cmdKey(executedKey ?? 'question'),
          ...(metaProposalId ? { metaProposalId } : {}),
        },
      };
    } catch (error) {
      if (isFactUnavailable(error)) return toolFailure('access_revoked', '题目草稿的依据已不可用。', schema);
      if (error instanceof QuestionAuthoringError) return toolFailure(error.code, error.message, schema, error.field);
      if (error instanceof AssetBasisError) return toolFailure('invalid_args', error.message, schema);
      if (error instanceof Error) {
        if (error.message.startsWith('Fact revision conflict') || error.message === 'Only an unedited companion draft can be revised')
          return toolFailure('version_conflict', '题目版本已变更，请重新打开。', schema, 'expected_rev');
        if (error.message.startsWith('教材依据已变更') || error.message.startsWith('题目来源未授权教学用途或依据已变化'))
          return toolFailure('basis_stale', '题目草稿的依据已变更。', schema);
        if (error.message.includes('重复或超过上限') || error.message.startsWith('教材依据重复'))
          return toolFailure('invalid_args', error.message, schema);
        if (/题目|评估|作答|题干|JSON/.test(error.message)) return toolFailure('invalid_args', '题面或评估契约无效。', schema);
      }
      throw error;
    }
  };
}

export async function reopenWorkspaceBasis(
  host: LearnerHost,
  tx: ReadTransaction,
  witnesses: readonly WorkspaceWitness[],
  maySend: ExternalSourceRecipient,
) {
  const reader = createExternalSourceReader(tx, {
    purpose: 'teaching',
    recipient: maySend,
    base: host.trackingReader(tx, 'teaching', maySend),
  });
  const bankWitnesses: WorkspaceWitness[] = [];
  let derivedSource = false;
  for (const witness of witnesses) {
    const fact = await reader.reopen({ ...workspaceInput(witness), type: witness.type });
    await readFrozenWorkbookRecord(reader, fact, (source, mode) => bankWitnesses.push(toWitness(source, mode)));
    if (fact.type === workspaceEntryType && ['observation', 'annotation'].includes(workspaceEntry(fact.value).kind)) derivedSource = true;
  }
  return { bankWitnesses, derivedSource };
}

export { workspaceInput, workspaceProofKey, type WorkspaceWitness };
export type SeenWorkspaceItem = { id: string; title: string; text: string; workspace: true };

const artifactTool = presentationTool(presentationCatalog.schema, presentationCatalog.bindings);
const learningOverviewTypes: readonly string[] = [goalType, organizerTaskType];
const MOUNT_WRAPPER_KEYS = new Set(['view', 'predictionPrompt', 'sentenceBreaks', 'calcBindings']);
const MOUNT_VIEW_FOLD_KEYS = new Set([
  'version',
  'id',
  'revision',
  'title',
  'fallback',
  'simpleSummary',
  'specimenId',
  'visualMode',
  'detents',
  'presets',
  'predictGate',
  'calcSnapshots',
  'capture',
  'interaction',
  'drawingId',
  'sections',
  'nodes',
  'assessment_contract',
]);

function normalizeMountArtifactArgs(
  rawArgs: Record<string, unknown>,
): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  const out: Record<string, unknown> = {};
  const folded: Record<string, unknown> = {};
  const unknown: string[] = [];
  for (const [key, value] of Object.entries(rawArgs)) {
    if (MOUNT_WRAPPER_KEYS.has(key) && (key === 'view' || value != null)) out[key] = value;
    else if (MOUNT_VIEW_FOLD_KEYS.has(key) && value != null) folded[key] = value;
    else if (!MOUNT_WRAPPER_KEYS.has(key) && !MOUNT_VIEW_FOLD_KEYS.has(key) && value != null) unknown.push(key);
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

const toolError = (
  code: Parameters<typeof learningToolError>[0],
  field: string | undefined,
  message: string,
  next?: { tool: string; args: Record<string, unknown>; why: string },
) => JSON.stringify(learningToolError(code, field, message, next));

const isWholeNoteItem = (item: { sourceRef?: unknown }) => {
  const ref = sourceRefV1(item.sourceRef);
  return ref?.fact.type === organizerNoteType && ref.anchor.kind === 'whole';
};

type ReadValue = {
  id?: unknown;
  related?: unknown;
  title?: unknown;
  kind?: unknown;
  content?: unknown;
  sourceRef?: unknown;
  ok?: boolean;
  part?: { kind?: string };
  lens?: string;
  results?: { id?: unknown }[];
  observations?: { id?: unknown }[];
  recentAttempts?: { id?: unknown }[];
};
type LocalReadPayload = {
  text: string;
  witnesses: WorkspaceWitness[];
  assessmentBasis?: WorkspaceAssessmentBasis[];
  workbookProjection?: number;
  sourceProjection?: number;
  pythonAttemptsProjection?: number;
  retentionBasis?: RetentionBasis[];
  intakeImage?: IntakeImage;
  todoBasis?: { source: { id: string } };
};
type WorkspaceToolsOptions = {
  db: Db;
  turn: string;
  narrowSaves?: true;
  draftBasis?(): DraftWitness[];
  authorize: (tx: ReadTransaction) => Promise<void>;
  maySend: ExternalSourceRecipient;
  track: (input: WorkspaceWitness, checkAtDispatch?: true) => void;
  trackAssessment?: (basis: WorkspaceAssessmentBasis) => void;
  trackRetention?: (basis: RetentionBasis) => void;
  trackDiagnosis?: () => void;
  beliefTools?: boolean;
  presentationManifest?: (tx: ReadTransaction) => Promise<Manifest>;
  readArtifactAssessmentWitness?: ReadArtifactAssessmentWitness | undefined;
  prior: WorkspaceWitness[];
  learningBasis?(): readonly WorkspaceWitness[];
  pageBasis?: readonly WorkspaceWitness[];
  jitBasis?: readonly WorkspaceWitness[];
  currentObject?: OpenedCurrentLearningObject | undefined;
};

export function openWorkspaceTools(options: WorkspaceToolsOptions) {
  const { db, turn, maySend, authorize } = options;
  const host = studioHost(db);
  const jitBasis = options.jitBasis ?? [];
  let publishedFormalArtifact = false;

  const sources = new Map(options.prior.map(w => [w.id, w]));
  const overviewBasis = new Map<string, WorkspaceWitness>();
  const writeBasis = new Map(options.prior.filter(w => w.writeBasis).map(w => [`${w.id}:${w.rev}`, w]));
  const opened = new Map<string, SeenWorkspaceItem>();
  const openedAnswers = new Map<string, WorkspaceWitness>();
  const beliefEvidence = new Map<string, ReturnType<typeof openedAnswerCitations>[number]>();
  const produced = new Map<string, number>();
  const receipts = new Map<string, WorkspaceWriteReceipt>();
  const pageSources = new Map<string, WorkspaceWitness>();
  const pageOpened = new Map<string, WorkspaceWitness>();
  const relationOpened = new Map<string, { ref: SourceRefV1; witness: WorkspaceWitness }>();

  const retainForWrites = (w: WorkspaceWitness) => writeBasis.set(`${w.id}:${w.rev}`, { ...w, writeBasis: true });
  const rememberPageSource = (w: WorkspaceWitness) => pageSources.set(`${w.id}:${w.rev}`, w);
  const rememberPageOpen = (w: WorkspaceWitness) => pageOpened.set(`${w.id}:${w.rev}`, w);
  const rememberRelationOpen = (ref: SourceRefV1, witness: WorkspaceWitness) => {
    if (ref.anchor.kind !== 'whole') return;
    const key = `${witness.id}:${witness.rev}`;
    relationOpened.delete(key);
    relationOpened.set(key, { ref, witness });
  };
  const admitSource = (w: WorkspaceWitness) => {
    sources.set(w.id, w);
    if (w.type === workspaceEntryType) retainForWrites(w);
  };
  [...(options.pageBasis ?? []), ...options.prior].forEach(rememberPageSource);
  const saveQuestion = options.draftBasis
    ? openWorkspaceQuestion(db, turn, maySend, authorize, options.draftBasis, (receipt, cmd) =>
        receipts.set(cmd, { ...receipt, title: receipt.title || '题目草稿' }),
      )
    : undefined;
  const saveRelation = openWorkspaceRelation({
    db,
    turn,
    opened: relationOpened,
    authorize,
    maySend,
    modelBasis: () => [...jitBasis, ...(options.learningBasis?.() ?? [])],
    saved: (key, receipt) => {
      receipts.set(key, receipt);
    },
  });
  const savePage = openWorkspaceTextbook({
    db,
    turn,
    authorize,
    maySend,
    opened: pageOpened,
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

  async function readPosttestSlot(tx: ReadTransaction, id: string, itemTrack: (fact: FactSnapshot, mode?: 'pinned' | 'following') => void) {
    const ref = parseLearningReference(id);
    if (
      !options.beliefTools ||
      !ref ||
      typeof ref === 'string' ||
      ref.fact.type !== posttestSubmissionType ||
      ref.anchor.kind !== 'answer-slot' ||
      ref.anchor.slotId !== 'answer' ||
      ref.anchor.path?.length
    )
      return undefined;
    const itemId = ref.anchor.itemId;
    const source = await openObjectiveActivity(tx, factId(ref.fact.id), purpose, maySend);
    const fragment = source?.ref.rev === ref.fact.rev ? source.fragments.find(i => i.anchor === itemId) : undefined;
    if (!source || !fragment) return undefined;
    itemTrack(source.fact, 'following');
    return JSON.stringify({
      id: source.ref.id,
      rev: source.ref.rev,
      title: '后测原答',
      content: fragment.text.slice(0, 600).toWellFormed(),
      sourceRef: sourceReference(source.fact, ref.anchor),
    });
  }

  async function read(
    name: string,
    args: Record<string, unknown>,
    step: number,
    priorRead?: Promise<unknown>,
    receiveImage?: ReceiveStudyImage,
  ) {
    const pythonAttempts = name === 'python_attempts';
    if (!isJson(args)) return toolError('invalid_args', 'args', '请将查询字段放在一个 JSON 对象里。');
    const raw = await recordLocalRead(
      db,
      {
        learner: studioLearner,
        ownerKind: 'session',
        ownerId: turn,
        stepKey: String(step),
        label: 'local:' + name,
        input: args as Json,
      },
      async tx => {
        const witnesses = new Map<string, WorkspaceWitness>();
        const track = (fact: FactSnapshot, mode?: 'pinned' | 'following') => {
          if (!(mode === 'pinned' && witnesses.has(`${fact.ref.id}:${fact.ref.rev}`)))
            witnesses.set(`${fact.ref.id}:${fact.ref.rev}`, toWitness(fact, mode));
        };
        const assessmentBasis: WorkspaceAssessmentBasis[] = [];
        const retentionBasis: RetentionBasis[] = [];
        const trackAssessment = options.trackAssessment ? (b: WorkspaceAssessmentBasis) => assessmentBasis.push(b) : undefined;
        const known = (id: string) => sources.has(id);
        let text: string;
        let intakeImage: IntakeImage | undefined;
        let todoBasis: { source: { id: string } } | undefined;
        if (name === 'open_learning') {
          const parsed = parseOpenLearningArgs(args);
          const access = { known, track, ...(trackAssessment ? { trackAssessment } : {}) };
          if ('ok' in parsed) text = JSON.stringify(parsed);
          else if (parsed.part.kind === 'image_crop') {
            const plan = await planIntakeImage(tx, parsed.refs[0]!, parsed.part.crop, { ...access, maySend });
            if ('ok' in plan) text = JSON.stringify(plan);
            else {
              intakeImage = plan;
              text = JSON.stringify({ ok: true });
            }
          } else {
            text = JSON.stringify(
              await openLearningBatch(
                tx,
                parsed as Parameters<typeof openLearningBatch>[1],
                { ...access, maySend, currentObject: options.currentObject?.view },
                async (id, itemTrack) =>
                  (await readPosttestSlot(tx, id, itemTrack)) ??
                  workspaceRead(tx, { id }, itemTrack, maySend, parsed.part.kind === 'assessment' ? trackAssessment : undefined),
              ),
            );
          }
        } else if (name === 'read_workspace') text = await workspaceRead(tx, args, track, maySend, trackAssessment);
        else if (name === 'read_learner_radar') {
          const radar = await readLearnerRadar(tx, args, maySend, track, options.trackRetention ? b => retentionBasis.push(b) : undefined);
          text = JSON.stringify(radar.view);
          todoBasis = radar.todoBasis;
        } else if (pythonAttempts) text = JSON.stringify(await readPythonAttempts(tx, args, { known, track, maySend }));
        else text = await workspaceSearch(tx, args, track, maySend);
        return JSON.stringify({
          text,
          witnesses: [...witnesses.values()],
          assessmentBasis,
          intakeImage,
          todoBasis,
          sourceProjection: 1,
          ...(pythonAttempts ? { pythonAttemptsProjection: 1 } : {}),
          ...(name === 'read_workspace' ? { workbookProjection: 1 } : {}),
          ...(name === 'read_learner_radar' ? { retentionBasis } : {}),
        });
      },
      authorize,
    );

    if (priorRead) await priorRead;
    const payload = JSON.parse(raw) as LocalReadPayload;
    const {
      witnesses,
      assessmentBasis = [],
      workbookProjection,
      sourceProjection,
      pythonAttemptsProjection,
      todoBasis,
      retentionBasis = [],
      intakeImage,
    } = payload;
    let text = payload.text;
    let value = JSON.parse(text);
    const legacyWorkbookRead =
      name === 'read_workspace' &&
      workbookProjection !== 1 &&
      value.sourceRef?.anchor.kind === 'whole' &&
      [workbookPaperType, workbookAttemptType].includes(value.sourceRef.fact.type);
    const storedItems: (typeof value)[] = name === 'open_learning' ? (value.items ?? []) : [value];
    if (sourceProjection !== 1 && (name === 'read_workspace' || name === 'open_learning') && storedItems.some(isWholeNoteItem)) {
      throw new TeachingError('evidence_scope', '笔记读取规则已变化，请重新发送。');
    }

    const current = await host.snapshot(async tx => {
      if (legacyWorkbookRead || (pythonAttempts && pythonAttemptsProjection !== 1)) return false;
      let bankWitnesses: WorkspaceWitness[] = [];
      let derivedSource = false;
      try {
        ({ bankWitnesses, derivedSource } = await reopenWorkspaceBasis(host, tx, witnesses, maySend));
      } catch (error) {
        if (isFactUnavailable(error) || error instanceof WorkbookSourceMismatch) return false;
        throw error;
      }
      if (derivedSource && sourceProjection !== 1) throw new TeachingError('evidence_scope', '观察的题源须重新核对，请重新发送。');
      if ((assessmentBasis.length && !options.trackAssessment) || (retentionBasis.length && !options.trackRetention)) return false;
      for (const basis of assessmentBasis) {
        const actual = await workspaceAssessmentBasis(tx, basis.slot, maySend);
        if (!actual || canonicalJsonString(actual) !== canonicalJsonString(basis)) return false;
      }
      if (!(await verifyRetentionBases(tx, retentionBasis, maySend))) return false;
      const directOpen = name === 'open_learning' || (name === 'read_workspace' && value.sourceRef);
      for (const w of witnesses)
        options.track(w, w.id === todoBasis?.source.id || pythonAttempts || derivedSource || intakeImage || directOpen ? true : undefined);
      for (const w of bankWitnesses) options.track(w, true);
      for (const basis of assessmentBasis) options.trackAssessment?.(basis);
      for (const basis of retentionBasis) options.trackRetention?.(basis);
      await authorize(tx);
      return true;
    });

    if (!current) {
      if (retentionBasis.length) throw new TeachingError('evidence_scope', '保持依据已变化，本轮结果无法使用。');
      if (assessmentBasis.length || legacyWorkbookRead) throw new TeachingError('evidence_scope', '作答依据已变化，本轮结果无法使用。');
      if (pythonAttempts) throw new TeachingError('evidence_scope', '计算所选的依据已变化，请重新发送。');
      const open = name === 'open_learning';
      return toolError('basis_stale', open ? 'refs' : undefined, open ? '读取依据在打开后已变化。' : '读取依据已变化，请重新查询。', {
        tool: name,
        args,
        why: open ? '重新读取当前获准的版本。' : '按当前用途重新读取。',
      });
    }

    if (intakeImage) {
      if (intakeImage.crop && !receiveImage) return toolError('image_unavailable', 'part', '当前调用入口不接收原图裁剪。');
      const result = await cropIntakeImage(db, intakeImage);
      value = result.value as typeof value;
      text = JSON.stringify(value);
      if (result.image) {
        receiveImage?.(result.image);
        witnesses.forEach(w => {
          retainForWrites(w);
          rememberPageOpen(w);
        });
      }
      if (value.ok) witnesses.forEach(w => overviewBasis.set(w.id, w));
      if (result.image || value.ok) witnesses.forEach(rememberPageSource);
    } else witnesses.forEach(rememberPageSource);

    if (pythonAttempts) {
      if (value.ok !== true) return text;
      for (const w of witnesses) {
        admitSource(w);
        if (!opened.has(w.id))
          opened.set(w.id, {
            id: w.id,
            workspace: true,
            title: w.type === workbookAttemptType ? '已提交作答' : '学习依据',
            text: '本轮 Python 统计所用的记录。',
          });
      }
      return JSON.stringify({ ...value, witnesses });
    }

    const values: ReadValue[] = name === 'open_learning' ? (value.items ?? []) : [value];
    if (name === 'open_learning' && args.lens === 'diagnose' && values.some(i => i.lens === 'diagnose')) {
      options.trackDiagnosis?.();
      witnesses.forEach(w => overviewBasis.set(w.id, w));
    }
    const direct = new Set([
      value.id,
      args.related,
      ...values.flatMap(i => [
        i.id,
        i.related,
        ...[...(i.results ?? []), ...(i.observations ?? []), ...(i.recentAttempts ?? [])].map(r => r.id),
      ]),
    ]);
    for (const w of witnesses) {
      if (direct.has(w.id)) admitSource(w);
      if (
        (name === 'read_workspace' && args.id === 'learner' && learningOverviewTypes.includes(w.type)) ||
        (name === 'read_learner_radar' && w.id !== todoBasis?.source.id)
      )
        overviewBasis.set(w.id, w);
    }
    if (name !== 'search_workspace' && name !== 'read_learner_radar') {
      for (const item of values) {
        if (typeof item.id !== 'string' || !witnesses.some(w => w.id === item.id)) continue;
        opened.set(item.id, {
          id: item.id,
          workspace: true,
          title: String(item.title ?? item.kind ?? '学习记录'),
          text: String(item.content ?? JSON.stringify(item)).slice(0, 3000),
        });
        const ref = sourceRefV1(item.sourceRef);
        const w = ref && witnesses.find(c => c.id === ref.fact.id && c.rev === ref.fact.rev && c.type === ref.fact.type);
        if (!ref || !w) continue;
        if (item.ok !== false && item.part?.kind !== 'image_crop') {
          rememberPageOpen(w);
          if (item.part?.kind !== 'assessment') rememberRelationOpen(ref, w);
        }
        if (
          typeof item.content === 'string' &&
          item.content.length &&
          workspaceAttemptTypes.includes(ref.fact.type) &&
          (ref.anchor.kind === 'whole' || ref.anchor.kind === 'answer-slot')
        )
          openedAnswers.set(w.id, w);
      }
    }

    if (options.beliefTools && (name === 'open_learning' || name === 'read_workspace')) {
      const citations = await host.snapshot(async tx => {
        await authorize(tx);
        const entries = [];
        for (const item of values) {
          const ref = sourceRefV1(item.sourceRef);
          if (
            !ref ||
            item.ok === false ||
            (ref.anchor.kind !== 'whole' && ref.anchor.kind !== 'answer-slot') ||
            (typeof item.content !== 'string' && typeof item.content !== 'number')
          )
            continue;
          const source = await openObjectiveActivity(tx, factId(ref.fact.id), purpose, maySend);
          if (
            source?.ref.rev === ref.fact.rev &&
            witnesses.some(w => w.id === source.ref.id && w.rev === source.ref.rev && w.epoch === source.ref.accessEpoch)
          ) {
            entries.push(
              ...openedAnswerCitations(
                source,
                source.ref,
                String(item.content),
                ref.anchor.kind === 'answer-slot' ? ref.anchor.itemId : undefined,
              ),
            );
          }
        }
        return entries;
      });
      if (citations.length) {
        citations.forEach(c => beliefEvidence.set(`${c.id}:${c.anchor}`, c));
        return JSON.stringify({ ...value, belief_evidence: citations });
      }
    }
    return text;
  }

  async function save(args: Record<string, unknown>, step: number, observation?: WorkspaceWitness[]) {
    if (!isJson(args)) return toolError('invalid_args', 'args', '请将保存字段放在一个 JSON 对象里。');
    const { id: target, rev: expected, ...fields } = args;
    if (target !== undefined && (typeof target !== 'string' || !ulidExact.test(target)))
      return toolError('invalid_args', 'id', '新建省略 id。修改时使用已打开记录的 id。');
    const id = typeof target === 'string' ? target : stableId('workspace-entry', turn, String(step));
    const rev = target ? Math.max(produced.get(id) ?? 0, sources.get(id)?.rev ?? 0) || undefined : undefined;
    const reopen = { tool: 'open_learning', args: { refs: id }, why: '读取当前获准版本。' };
    if (target && !rev) return toolError('evidence_not_opened', 'id', '先打开要修改的记录。', reopen);
    if (expected !== undefined && expected !== rev) return toolError('version_conflict', 'rev', 'rev 与本轮读到的版本不符。', reopen);

    let entry: Record<string, unknown> = fields;
    let previousBasis: readonly { id: string; rev: number; epoch: string }[] = [];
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

    const witnesses = observation ? new Map(observation.map(w => [w.id, w])) : new Map(sources);
    for (const link of Array.isArray(entry.links) ? entry.links : []) {
      if (typeof link === 'string' && produced.has(link)) {
        witnesses.set(
          link,
          toWitness(
            await host.snapshot(tx => host.read(tx, purpose).fact(factId(link), { mode: 'pinned', rev: produced.get(link) as Revision })),
          ),
        );
      }
    }
    const changesEvidence = !rev || Object.hasOwn(fields, 'body') || Object.hasOwn(fields, 'links');
    const hasOpenedAnswer =
      Array.isArray(entry.links) &&
      entry.links.some(
        link =>
          typeof link === 'string' &&
          (options.jitBasis !== undefined
            ? openedAnswers.has(link)
            : opened.has(link) && workspaceAttemptTypes.includes(sources.get(link)?.type ?? '')),
      );
    if (changesEvidence && (entry.kind === 'observation' || entry.kind === 'annotation') && !hasOpenedAnswer)
      return toolError('evidence_not_opened', 'links', '先打开原始作答，再把其 id 放入 links。');
    const basisById = new Map<string, { id: string; rev: number; epoch: string }>(previousBasis.map(w => [w.id, w]));
    for (const w of witnesses.values()) {
      if (w.id !== id && !basisById.has(w.id)) basisById.set(w.id, { id: w.id, rev: w.rev, epoch: w.epoch });
    }
    for (const { id: sourceId, rev: sRev, epoch } of [...(options.currentObject?.basis ?? []), ...writeBasis.values(), ...jitBasis]) {
      if (sourceId === id) continue;
      const prev = basisById.get(sourceId);
      if (prev && (prev.rev !== sRev || prev.epoch !== epoch))
        return toolError('basis_stale', 'evidence_refs', '本轮关联的依据已有其他版本，请重新打开后再保存。');
      basisById.set(sourceId, { id: sourceId, rev: sRev, epoch });
    }
    const key = commandId(stableId('workspace-command', turn, String(step)));
    await host.snapshot(authorize);
    try {
      const handle = host.commandHandler(
        [await studioModule('activity')],
        createStudioCommandHooks({ afterFactsChanged: tx => authorize(tx) }),
      );
      const receipt = await handle({
        learner: studioLearner,
        actor: 'companion',
        purpose,
        id: key,
        type: 'activity.saveWorkspaceEntry',
        input: { id, ...(rev !== undefined ? { expectedRev: rev } : {}), entry: entry as Json, basis: [...basisById.values()] },
      });
      const written = receipt.wrote[0];
      if (written) {
        produced.set(written.id, written.rev);
        receipts.set(written.id, workspaceStoredReceipt(written, entry, key, Boolean(observation)));
      }
      return JSON.stringify(workspaceWriteResult(receipt.state, key, written, Boolean(observation)));
    } catch (error) {
      if (error instanceof TeachingError) throw error;
      if (isFactUnavailable(error))
        return toolError('access_revoked', observation ? 'evidence_refs' : 'links', '写入所需的依据当前不可读。');
      if (error instanceof WorkspaceInputError)
        return toolError(
          error.message.includes('来源版本') ? 'basis_stale' : 'invalid_args',
          observation ? 'evidence_refs' : undefined,
          error.message,
          observation && { tool: 'open_learning', args: { refs: observation.map(w => w.id) }, why: '重新核对作答和版本。' },
        );
      if (isKernelErrorKind(error, 'revision_conflict'))
        return toolError('version_conflict', 'rev', '条目已更新。读取当前版本后重试。', reopen);
      if (error instanceof Error && error.message === 'Only an unedited companion draft can be revised')
        return toolError('invalid_args', 'id', '该记录由学习者保留。可省略 id 新建条目，再用 links 关联。');
      throw error;
    }
  }

  async function recordObservation(args: Record<string, unknown>, step: number) {
    const input = observationToolInput(args, value => Boolean(parseLearningReference(value)));
    if ('ok' in input) return JSON.stringify(input);
    const evidence = new Map<string, WorkspaceWitness>();
    for (const rawRef of input.refs) {
      const ref = parseLearningReference(rawRef)!;
      const id = typeof ref === 'string' ? ref : ref.fact.id;
      const w = openedAnswers.get(id);
      if (!w || (typeof ref !== 'string' && (w.rev !== ref.fact.rev || w.type !== ref.fact.type))) {
        return toolError('evidence_not_opened', 'evidence_refs', '请先打开这份原答。', {
          tool: 'open_learning',
          args: { refs: id },
          why: '用本轮实际读到的原答支持观察。',
        });
      }
      evidence.set(id, w);
    }
    return save({ kind: 'observation', title: input.title, body: input.text, links: [...evidence.keys()] }, step, [...evidence.values()]);
  }

  async function execute(
    name: string,
    args: Record<string, unknown>,
    step: number,
    priorRead?: Promise<unknown>,
    receiveImage?: ReceiveStudyImage,
  ) {
    if (name === 'mount_artifact' && options.presentationManifest) {
      const normalized = normalizeMountArtifactArgs(args);
      if (!normalized.ok) return toolError('invalid_args', 'args', normalized.message);
      const result = (await mountArtifact(
        db,
        turn,
        step,
        normalized.args,
        async tx => {
          await authorize(tx);
          return options.presentationManifest!(tx);
        },
        options.readArtifactAssessmentWitness,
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
    ...(options.presentationManifest && { presentationTool: artifactTool }),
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
    publishedFormalArtifact: () => publishedFormalArtifact,
    reads: () => [...opened.values()],
    writes: () => [...receipts.values()],
    basis() {
      const basis = new Map([...options.prior, ...sources.values(), ...overviewBasis.values()].map(w => [workspaceProofKey(w), w]));
      [...(options.learningBasis?.() ?? []), ...writeBasis.values()].forEach(w => basis.set(workspaceProofKey(w), w));
      jitBasis.forEach(w => basis.set(workspaceProofKey(w), { ...w, writeBasis: true, jitBasis: true }));
      return [...basis.values()];
    },
  };
}
