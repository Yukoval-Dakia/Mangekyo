import { propose_revision } from '../core/propose-revision.ts';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import { openLocalQuestionVerifiers } from '@mangekyo/teaching/iqdb-local-effect';
import {
  authorQuestionsWithModel, questionFailureMessage, type PythonCheckVerifier,
} from '@mangekyo/teaching/skills/question-author-skill';
import {
  assertDeletionWatermark, deletionWatermark, gatherSnapshot, sealCandidate, submitCandidate, type CandidatePolicy,
  failWork, readReadyWork, recordLocalRead, requestCatalogedWork, runEffect, type LoadedModule, type WorkRef,
  classifyKernelError, commandId, createPropagationHooks, factId, FactNotFoundError, guardAccess,
  listCompletedEffects, listFactsStatus, listLiveFactRows, readAvailable, readEdgeDirectory,
  readFactRevHistory, readFactsWithRevs, readLearnerClock, readObjectCatalog,
  listTombstonedIds, readSlotStatus, revalidateManifest, snapshotFactReaders, stableId,
  type CommandHooks, type Db, type DbTransaction, type FactId, type Json, type JsonObject,
  type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import {
  bankProposalView, parsePaper, parseProposal, questionSourceMaterialIds,
  inspectTeachingBankQuestion, recordedReferences, selectBankQuestions, storedIqdbQuestionView, type QuestionRef,
} from '@mangekyo/module-activity/views/iqdb-selection';
import { isPositiveRevision } from '@mangekyo/module-activity/views/validation';
import { setWorkspaceTeachingCommand } from '@mangekyo/module-activity/views/workspace-entry-values';
import { intakeFactType, IntakeLearningConflict } from '@mangekyo/module-capture/views/intake-document';
import { parseExamSpecProfile, type ExamSpecProfile } from '@mangekyo/module-content/views/exam-spec';
import { syncTeachingGraph } from './teaching-cascade.ts';
import { withSilentCompletion } from '../core/silent-action-effects.ts';
import { buildAuthoredQuestionCommands, checkIqdbAuthoringTarget } from './authoring.ts';
import {
  bindQuestionExecution, independentQuestionExecutions, matchesQuestionExecution, verificationSteps,
} from '@mangekyo/module-content/views/question-effects';
import { isQuestionPartEdge, readQuestionPartMaterial } from '@mangekyo/module-content/views/question-part-material';
import {
  backgroundSummary, buildQuestionStructure, groupQuestionBank, partOrderFromScope,
  type QuestionStructure, type StructureBankRow,
} from '@mangekyo/module-content/views/question-structure';
import {
  projectQuestionBlocks, questionVerificationDeriver, questionVerificationEffectResult, questionVerificationKey,
  questionVerificationMethodVersion, questionVerificationType, settle as settleQuestionVerification,
  type QuestionVerification, type QuestionVerificationBasis, type QuestionVerificationEffectReceipt,
} from '@mangekyo/module-content/views/question-verification';
import { verifyVerbatimGrounding } from '@mangekyo/module-content/views/reading-preflight';
import { foldArchetypeClusters } from '@mangekyo/module-content/views/archetype-folding';
import {
  AssetBasisError, assetType, authoredVerificationSummary, interactiveQuestionSlots, publicQuestionBlocks,
  questionAsset, questionContractHints, questionPrompt, questionSolutionFields, resolveQuestionSharedMaterials,
  type QuestionAsset,
} from '@mangekyo/module-content/views/asset-contract';
import { resolveKnowledgeEntity, type ResolvableEntityInput } from '@mangekyo/module-content/views/entity-resolver';
import {
  intakeSharedParentSources, materialType, refreshIntakeQuestionSourcesCommand,
} from '@mangekyo/module-content/views/intake-question-bank';
import { knowledgeEdgeType, parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import {
  parseQuestionMetaDraft, parseQuestionVerificationKey, questionKey, questionMetaDraftId,
  type QuestionMaturity, questionStateId, readQuestionState,
} from '@mangekyo/module-content/views/question-state';
import { getOrInit } from '@mangekyo/module-content/views/content-guard';
import { compact, ContentDomainError, hasPurpose, jsonText, pageId } from '@mangekyo/module-content/views/parse';
import { findUnexposedVariantInPool } from '@mangekyo/module-content/views/variant-pool';
import { arr, rec, str } from '@mangekyo/module-learner/views/mastery';
import {
  buildSelectionEvidenceSlice, buildUnifiedExposureLocks, finalizeQuestionSelection,
  recallSelectionCandidates, sanitizeSelectionPlan,
  type QuestionSelectionPlan, type SelectionProbeSource, type SelectionQuestionMeta,
} from '@mangekyo/module-learner/views/question-selection';
import { buildCognitionInputsFromSnap, type FlowGraphSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { foldingInputsFromSnapshots } from '@mangekyo/module-plan/views/archetype-folding-input';
import {
  authoringTransport, clientRequest, endpointFactId, RequestError, requestError, resolveAuthorizedProvider, rethrowEndpointError,
  runConfirmedEndpointEffect,
} from '../core/endpoint-kit.ts';
import {
  fieldError, loadedDeriver, parseRequest, purpose, requestText, studioHost, studioModule, teachingRead, ulidExact,
} from '../core/identity.ts';
import { intakeIdFor } from '../core/intake-lifecycle.ts';
import { trySync } from '../core/read-support.ts';
import { authoringWitnesses } from '../core/record-flow.ts';
import { listStoredQuestionIds } from '@mangekyo/module-content/views/question-bank';
import { displayQuestion } from '@mangekyo/module-activity/views/workbook-presentation';
import { bankExposureCounts, bankReaders, inspectQuestion, questionBankSnapshot } from './iqdb-read.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { loadAuthoringBasis } from './learner-context.ts';

export { inspectQuestion, questionBankSnapshot, readCurrentQuestionVerification } from './iqdb-read.ts';

const PROPOSAL_LABEL = 'iqdb-proposal';
const NON_BASIS_SOURCES = new Set([
  'activity.workbookAttempt', 'activity.workbookPaper', 'activity.retentionPosttestSubmission', 'activity.recallSubmission',
]);
const EXPOSED_TEACHING_TYPES = [
  'activity.workbookAttempt', 'activity.retentionPosttestSubmission', 'activity.helpExposure',
  'activity.recallSubmission', 'activity.workbookPaper', 'activity.workbookPresentation',
] as const;

export type QuestionRefItem = Readonly<QuestionRef>;
export type IssueBank = (
  tx: DbTransaction,
  input: { requestId: string; deletionWatermark?: string; allowUnverifiedPractice?: true } & (
    { questionRefs: readonly QuestionRefItem[] } | { draft: { title: string; questions: readonly JsonObject[] } }
  ),
) => Promise<{ id: FactId; verificationStatus?: 'unverified_ai' }>;
export type IqdbAuthoringDeps = {
  savePaper?: (input: Record<string, unknown>) => Promise<{ id: string }>;
  loadProvider?: () => Promise<ProviderSettings>;
  authorQuestions?: typeof authorQuestionsWithModel;
  mkxCanary?: boolean;
  pythonVerifier?: PythonCheckVerifier;
  pythonHost?: PythonDeriverHost;
  examSpec?: ExamSpecProfile;
  groundedPassageText?: string;
};
const hasTeaching = (purposes: readonly string[]) => hasPurpose(purposes, purpose);
const recordHref = (id: string) => `/materials/records/${encodeURIComponent(id)}`;
const paperHref = (id: string) => `/papers/${encodeURIComponent(id)}`;
const tryParseEdge = (data: unknown) => trySync(() => parseKnowledgeEdge(data));
const tryParseQuestion = (fact: { type: string; value: Json } | undefined): QuestionAsset | null =>
  fact?.type === assetType ? trySync(() => questionAsset(fact.value)) ?? null : null;

const sourcePermissionRequired = '题目来源未授权教学用途，请先开放对应来源材料的教学权限。';
const questionRevisionChanged = '题目基版已变化，请刷新后再试。';
function parseSetQuestionTeachingInput(id: string, raw: Record<string, unknown> | undefined) {
  const { requestId, expectedRev, allowed, includeSourceMaterial } = raw ?? {};
  if (typeof requestId !== 'string' || !requestId.trim() || !isPositiveRevision(expectedRev) || typeof allowed !== 'boolean' ||
      (includeSourceMaterial !== undefined && typeof includeSourceMaterial !== 'boolean')) {
    throw new Error('题库教学授权请求无效。');
  }
  return { questionId: pageId(id), requestId, expectedRev, allowed, includeSourceMaterial };
}

export function classifySetQuestionTeachingError(error: unknown) {
  if (error instanceof IntakeLearningConflict) return requestError(409, error.message, error.code);
  if (error instanceof AssetBasisError) return requestError(409, sourcePermissionRequired, 'source_teaching_required');
  if (error instanceof ContentDomainError) {
    if (error.reason === 'revision_conflict') {
      return requestError(409, questionRevisionChanged, 'question_revision_conflict');
    }
    if (error.reason === 'state_conflict') {
      return requestError(409, error.message, error.code ?? 'question_state_conflict');
    }
    if (error.reason === 'invalid_input') return requestError(400, error.message, error.code ?? 'invalid_request');
  }
  const { kind, reason } = classifyKernelError(error);
  if (kind === 'not_found' || (reason !== undefined && reason !== 'purpose')) {
    return requestError(404, '找不到这道题。', 'question_not_found');
  }
  if (reason === 'purpose') return requestError(409, sourcePermissionRequired, 'source_teaching_required');
  if (kind === 'revision_conflict') return requestError(409, questionRevisionChanged, 'question_revision_conflict');
  if (kind === 'duplicate_command') {
    return requestError(409, '教学授权和上次提交的不同，请刷新后重试。', 'duplicate_request_conflict');
  }
  return error;
}

export function parseAuthorRequest(raw: Record<string, unknown>) {
  const requestId = clientRequest(raw.requestId);
  const { mode, count, format } = raw;
  if (mode !== 'concept_gap' && mode !== 'mistake_variant') throw fieldError('mode', '出题模式无效。', mode);
  const optId = (field: string, label: string) => raw[field] === undefined ? undefined : endpointFactId(raw[field], label, field);
  const conceptId = optId('conceptId', '知识点标识');
  const sourceQuestionId = optId('sourceQuestionId', '原题标识');
  const attemptId = optId('attemptId', '作答标识');
  const subject = raw.subject === undefined ? undefined : requestText(raw.subject, 'subject', '请选择已有学科。', 64);
  const mistakeItemId = raw.mistakeItemId === undefined
    ? undefined : requestText(raw.mistakeItemId, 'mistakeItemId', '错题题号无效。', 128);
  if (subject && (mode !== 'concept_gap' || conceptId || attemptId || sourceQuestionId))
    throw fieldError('subject', '请只选择一个补题方向。', subject);
  if (mistakeItemId && (!attemptId || conceptId))
    throw fieldError('mistakeItemId', '请选择一次作答中的错题。', mistakeItemId);
  if (count !== undefined && (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 3))
    throw fieldError('count', '出题数量须为 1 到 3。', count);
  if (format !== undefined && format !== 'text' && format !== 'interactive' && format !== 'auto')
    throw fieldError('format', '题型格式无效。', format);
  const topic = typeof raw.topic === 'string' ? raw.topic.trim().slice(0, 200) || undefined : undefined;
  const topicInput = compact({ conceptId, subject, topic, sourceQuestionId, attemptId, mistakeItemId });
  return { requestId, mode, topicInput, authorOptions: compact({ count, format } as const), issuePaper: raw.issuePaper === true } as const;
}

export async function loadExposedQuestionIds(tx: ReadTransaction): Promise<ReadonlySet<string>> {
  const held = await listMemoryHolds(tx);
  const [teachingRows, assessmentPapers, counts] = await Promise.all([
    readObjectCatalog(tx, { types: EXPOSED_TEACHING_TYPES, purpose: 'teaching', order: 'changed_desc' }),
    readFactsWithRevs(tx, { types: ['activity.workbookPaper'], purpose: 'workbook-assessment' }),
    bankExposureCounts(tx, held),
  ]);
  const exposed = new Set(counts.keys());
  const add = (v: unknown) => {
    const id = jsonText(v);
    if (id !== undefined) exposed.add(id);
  };
  const addQs = (qs: unknown, items?: ReadonlySet<string>) => {
    for (const value of arr(qs)) {
      const q = rec(value);
      const id = items && jsonText(q.id);
      if (!items || (id !== undefined && items.has(id))) add(rec(q.sourceQuestionRef).id);
    }
  };
  // 旧卷与评测预留继续防重，只有实际送达的回执参与曝光计数。
  for (const row of teachingRows) {
    if (!held.has(row.id) && row.type === 'activity.workbookPaper') addQs(rec(row.data).questions);
  }
  for (const row of assessmentPapers) {
    if (held.has(row.id)) continue;
    const data = rec(row.data);
    if (row.purpose.includes('workbook-assessment') && Object.hasOwn(data, 'assessmentRelease')) addQs(data.questions);
  }
  const presentations: { paperId: string; rev: number; items: Set<string> }[] = [];
  for (const row of teachingRows) {
    if (held.has(row.id)) continue;
    const data = rec(row.data);
    if (row.type === 'activity.workbookAttempt' || row.type === 'activity.retentionPosttestSubmission') {
      addQs(rec(data.paper).questions);
    } else if (row.type === 'activity.helpExposure' || row.type === 'activity.recallSubmission') {
      if (row.type === 'activity.helpExposure' &&
          (['prepared', 'offered', 'released'].includes(str(data.kind)) || str(data.phase) === 'permit')) continue;
      if (Object.hasOwn(data, 'itemId')) add(data.itemId);
      if (Object.hasOwn(data, 'content')) add(rec(data.content).id);
      const itemId = (target: unknown) => jsonText(rec(rec(target).item).itemId);
      add(itemId(data.mount) ?? itemId(data.target) ?? itemId(rec(data.answer).target));
    } else if (row.type === 'activity.workbookPresentation') {
      if (data.kind !== 'question' || data.phase === 'permit') continue;
      const paper = rec(data.paper);
      const [paperId, revText] = [jsonText(paper.id), jsonText(paper.rev)];
      const items = new Set(arr(data.items).map(jsonText).filter((v): v is string => v !== undefined));
      if (paperId && revText && /^[1-9][0-9]{0,8}$/.test(revText) && items.size) {
        presentations.push({ paperId, rev: Number(revText), items });
      }
    }
  }
  if (presentations.length) {
    const paperIds = [...new Set(presentations.map(p => p.paperId))];
    const [paperFacts, paperRevs] = await Promise.all([
      readFactsWithRevs(tx, { ids: paperIds }),
      readFactRevHistory(tx, { factIds: paperIds, revs: [...new Set(presentations.map(p => p.rev))], kind: 'value' }),
    ]);
    const liveTeaching = new Set<string>(paperFacts.filter(f => hasTeaching(f.purpose)).map(f => f.id));
    const revData = new Map(paperRevs.filter(r => hasTeaching(r.purpose)).map(r => [`${r.factId}:${r.rev}`, r.data]));
    for (const p of presentations) {
      if (!held.has(p.paperId) && liveTeaching.has(p.paperId)) {
        addQs(rec(revData.get(`${p.paperId}:${p.rev}`)).questions, p.items);
      }
    }
  }
  for (const id of held) exposed.delete(id);
  const refs = [...exposed].filter(id => ulidExact.test(id) && !counts.has(id)).map(id => factId(id));
  for (const id of await listTombstonedIds(tx, 'fact', refs)) exposed.delete(id);
  const assets = await listFactsStatus(tx, refs, assetType);
  const snapshots = snapshotFactReaders(tx)(purpose, () => true);
  await snapshots.preloadFollowing(assets.map(row => row.id));
  await snapshots.preloadFollowing(await Promise.all(assets.map(row => questionStateId(row.id))));
  const read = { ...snapshots, fact: snapshots.fact as ReturnType<typeof teachingRead>['fact'] };
  for (const row of assets) {
    if (!await displayQuestion(read, row.id)) exposed.delete(row.id);
  }
  return exposed;
}

function resolveProposalConceptIds(
  snap: FlowGraphSnapshot,
  input: { readonly need: string; readonly coverage: readonly string[]; readonly conceptIds?: readonly string[] },
): readonly string[] {
  const concepts: ResolvableEntityInput[] = [];
  const parentById = new Map<string, string>();
  for (const [id, fact] of snap.factsById) {
    const d = rec(fact.data);
    const isConcept = fact.type === 'knowledge.concept' ||
      ((fact.type === assetType || fact.type === 'activity.workspaceEntry') && d.kind === 'concept');
    if (!isConcept) continue;
    const title = [d.title, d.canonicalName, d.canonical_name, d.name]
      .find((v): v is string => typeof v === 'string' && Boolean(v.trim()))
      ?.trim();
    if (!title) continue;
    const rawMerged = typeof d.merged_into === 'string' ? d.merged_into : typeof d.mergedInto === 'string' ? d.mergedInto : undefined;
    if (rawMerged) parentById.set(id, rawMerged);
    // 提案只按名称查询，单侧的实体向量无法计算相似度。
    concepts.push({
      id: factId(id), kind: 'concept', canonicalName: title,
      aliases: Array.isArray(d.aliases) ? d.aliases.filter((a): a is string => typeof a === 'string') : [],
      ...(rawMerged ? { merged_into: factId(rawMerged) } : {}),
    });
  }
  const rootOf = (id: string) => {
    let cur = id;
    for (const seen = new Set([cur]); parentById.has(cur) && !seen.has(parentById.get(cur)!); seen.add(cur)) cur = parentById.get(cur)!;
    return cur;
  };
  const membersByRoot = new Map<string, Set<string>>();
  for (const c of concepts) {
    const root = rootOf(c.id);
    getOrInit(membersByRoot, root, () => new Set([root])).add(c.id);
  }
  const merged = new Set<string>();
  const addWithMerged = (id: string) => {
    merged.add(id);
    for (const m of membersByRoot.get(rootOf(id)) ?? []) merged.add(m);
  };
  for (const explicitId of input.conceptIds ?? []) addWithMerged(explicitId);
  if (!concepts.length) return [...merged];
  const needFull = input.need.trim();
  const queries = [...new Set([
    ...input.coverage,
    ...(needFull.length >= 2 ? [needFull] : []),
    ...needFull.split(/[\s,，、;；/]+/).filter(t => t.length >= 2),
  ])].slice(0, 24);
  for (const query of queries) {
    const res = resolveKnowledgeEntity({ kind: 'concept', name: query }, concepts);
    if (res.targetId) addWithMerged(res.targetId);
    else if (res.decision === 'needs_agent_disambiguation') {
      for (const c of res.candidates.filter(cand => cand.score > 0.7)) addWithMerged(c.entityId);
    }
  }
  return [...merged];
}

async function deriveSelectionInfoGain(
  pythonHost: PythonDeriverHost,
  prepared: {
    snap: FlowGraphSnapshot; clockWatermark: Tick;
    selectionRequest: { conceptIds?: readonly string[]; durationMinutes?: number | null };
    candidates: ReturnType<typeof recallSelectionCandidates>;
    exposureLocks: ReturnType<typeof buildUnifiedExposureLocks>;
  },
): Promise<SelectionProbeSource> {
  const asOfAt = new Date().toISOString();
  const targetConceptIds = [
    ...(prepared.selectionRequest.conceptIds ?? []),
    ...prepared.candidates.flatMap(c => c.conceptIds),
  ];
  const cogInputs = buildCognitionInputsFromSnap(prepared.snap, { conceptIds: targetConceptIds, asOfAt });
  const { slice } = buildSelectionEvidenceSlice({
    clockWatermark: prepared.clockWatermark, asOfAt,
    budgetMin: prepared.selectionRequest.durationMinutes ?? null,
    deadlines: cogInputs.deadlines, exposureLocks: prepared.exposureLocks,
    candidates: prepared.candidates, snap: prepared.snap, maxInputBytes: 200 * 1024,
  });
  if (!slice.candidate_pool.length) return { kind: 'unavailable', reason: '无已映射知识点的候选题。' };
  const wireSlice = {
    schema_version: 'v2' as const, clock_watermark: slice.clock_watermark, as_of_at: slice.as_of_at,
    authorization: { purpose: [purpose], recipient_id: PROPOSAL_LABEL, inputs: [] },
    concept_graph: {
      edges: cogInputs.conceptGraph.edges,
      // v2 协议必填。仅在 Python 边界使用 cognition 的默认先验，领域图谱保留未分类状态。
      nodes: cogInputs.conceptGraph.nodes.map(node => ({
        ...node, kli_profile: node.kli_profile ?? 'procedural_fluency' as const,
      })),
    },
    events: slice.events,
    ...(slice.omissions?.length ? { omissions: slice.omissions } : {}),
    constraints: { ...slice.constraints, ...(cogInputs.examHorizonDays !== null ? { exam_horizon_days: cogInputs.examHorizonDays } : {}) },
    candidate_pool: slice.candidate_pool,
  };
  try {
    const res = await pythonHost.derive('learner/cognition@6.1', wireSlice, { priorBundle: 'shipped' });
    if (res.kind === 'ok' && res.outcome.kind === 'value') {
      const val = rec(res.outcome.value);
      if (Array.isArray(val.ranked_probes)) {
        type ProbeList = Extract<SelectionProbeSource, { readonly ranked_probes: unknown }>['ranked_probes'];
        return {
          method_version: typeof val.method_version === 'string' ? val.method_version : 'cognition@6.1',
          ranked_probes: val.ranked_probes as ProbeList,
        };
      }
      return { kind: 'unavailable', reason: '未配置推导器。' };
    }
    return {
      kind: 'unavailable',
      reason: res.kind === 'failed' ? res.reason : res.outcome.kind === 'unknown' ? res.outcome.reason : '信息增益推导结果无效。',
    };
  } catch (err) {
    return { kind: 'unavailable', reason: err instanceof Error ? err.message : '信息增益推导失败。' };
  }
}

export function openIqdb(
  db: Db,
  verificationConfigured: boolean,
  issueBank: IssueBank,
  content?: LoadedModule,
  hooks?: CommandHooks,
  activity?: LoadedModule,
  capture?: LoadedModule,
  authoring?: IqdbAuthoringDeps,
) {
  const host = studioHost(db);
  const modules = [content, activity, capture].filter((m): m is LoadedModule => Boolean(m));
  const cross = activity
    ? { crossModuleWrites: { [setWorkspaceTeachingCommand]: { set_purpose: [materialType, intakeFactType] } } }
    : undefined;
  const exec = modules.length && hooks ? host.boundHandler(modules, hooks, undefined, cross) : undefined;
  const authorFn = authoring?.authorQuestions ?? authorQuestionsWithModel;
  const validated = <T>(parse: () => T) => parseRequest(parse, '题库请求无效。');

  const inspect = (tx: ReadTransaction, id: FactId, pinned?: QuestionRef['rev']) =>
    inspectQuestion(tx, id, pinned, !verificationConfigured);

  async function listQuestions(tx: ReadTransaction, teachingOnly = false, create = snapshotFactReaders(tx)) {
    const { rows } = await listStoredQuestionIds(tx, assetType, purpose);
    if (!rows.length) return [];
    const readers = await bankReaders(tx, rows.map(row => row.id), create);
    const questions: (NonNullable<Awaited<ReturnType<typeof inspectQuestion>>>['public'] & { teachingAuthorized: boolean })[] = [];
    for (const { id, purpose: purposes } of rows) {
      const strict = hasTeaching(purposes) ? await readAvailable(() => inspectTeachingBankQuestion(
        readers.teaching, readers.storage, id, undefined, verificationConfigured ? undefined : { allowUnverifiedPractice: true },
      )) : undefined;
      const opened = strict
        ? { view: strict, teachingAuthorized: true }
        : await storedIqdbQuestionView(readers, { id, purposes, teachingOnly });
      if (opened) questions.push({ ...opened.view.public, teachingAuthorized: opened.teachingAuthorized });
    }
    return questions;
  }

  type SavedQuestion = { id: FactId; rev: number; asset: QuestionAsset };
  const hasInteraction = (asset: QuestionAsset) => asset.blocks.some(b => b.body.kind === 'interaction' || b.body.kind === 'mkx');
  const issueBankRefs = async (requestId: string, questionRefs: readonly QuestionRefItem[]) => {
    const issued = await host.lockedTx(async tx =>
      issueBank(tx, {
        requestId: stableId('iqdb-author-paper', requestId), questionRefs,
        deletionWatermark: await deletionWatermark(tx),
        ...(!verificationConfigured ? { allowUnverifiedPractice: true as const } : {}),
      }),
    );
    const { id, verificationStatus } = issued;
    return { paperId: id, paperHref: paperHref(id), ...(verificationStatus ? { verificationStatus } : {}) };
  };

  async function issueAuthoredPaper(requestId: string, saved: SavedQuestion[], topic: string) {
    if (saved.some(({ asset }) => hasInteraction(asset) || asset.assessment_contract !== undefined))
      return issueBankRefs(requestId, saved.map(({ id, rev }) => ({ id, rev: rev as Revision })));
    if (!authoring?.savePaper) return {};
    const questions = await host.snapshot(tx => Promise.all(saved.map(async ({ asset }) => {
      const solution = questionSolutionFields(asset);
      const rubric = [solution.answer && `参考答案：${solution.answer}`, solution.rubric].filter(Boolean).join('\n') || '请独立完成并核对解析。';
      const sharedMaterials = await resolveQuestionSharedMaterials(host.read(tx, purpose), asset);
      if (asset.blocks.some(b => b.body.kind === 'sharedMaterial') && !sharedMaterials.length)
        throw requestError(409, '组合题的共用题干暂不可读取。');
      return {
        kind: 'rubric' as const, prompt: questionPrompt(asset), rubric,
        ...(sharedMaterials.length ? { sharedMaterials } : {}),
      };
    })));
    const paper = await authoring.savePaper({
      requestId: stableId('iqdb-author-paper', requestId), materialId: null,
      title: (topic ? `${topic}巩固练习` : '针对性巩固练习').slice(0, 120), questions,
    });
    return { paperId: paper.id, paperHref: paperHref(paper.id) };
  }

  return {
    questions: () =>
      host.snapshot(async tx => {
        const readers = snapshotFactReaders(tx);
        const entries = await listQuestions(tx, false, readers);
        const { rows } = await projectQuestionBankStructure(tx, entries, {}, readers);
        const { snapshots, conceptsFor, held } = await questionBankSnapshot(tx, { purpose: 'storage', directory: 'bank' });
        const counts = await bankExposureCounts(tx, held);
        const local = readers('storage', fact => !held.has(fact.ref.id));
        const sources = new Map<string, FactId>();
        for (const row of rows) {
          const fact = snapshots.get(row.id);
          const asset = fact?.ref.rev === row.rev ? tryParseQuestion(fact) : null;
          const originals = asset?.intakeConfirmed ? asset.basis?.filter(w => w.type === materialType) : undefined;
          if (originals?.length === 1 && !held.has(intakeIdFor(originals[0]!.id))) sources.set(row.id, originals[0]!.id);
        }
        await local.preloadFollowing([...new Set(sources.values())].flatMap(id => [id, intakeIdFor(id)]));
        const questions = await Promise.all(rows.map(async row => {
          const fact = snapshots.get(row.id);
          const asset = fact?.ref.rev === row.rev ? tryParseQuestion(fact) : null;
          if (!asset) return row;
          const conceptIds = conceptsFor(row.id);
          const source = sources.get(row.id);
          const material = source && await readAvailable(() => local.fact(source, { mode: 'following' }));
          const doc = source && await readAvailable(() => local.fact(intakeIdFor(source), { mode: 'following' }));
          const visible = material?.type === materialType && doc?.type === intakeFactType;
          const verificationSummary = row.verificationStatus === 'pending' || row.verificationStatus === 'unverified_ai'
            ? authoredVerificationSummary(asset) : undefined;
          return {
            ...row,
            ...(visible && { sourceMaterialId: material.ref.id }),
            ...(visible && (!hasTeaching(material.purpose) || !hasTeaching(doc.purpose)) && { sourceTeachingRequired: true }),
            ...(conceptIds.length ? { conceptIds } : {}),
            ...(verificationSummary ? { verificationStatus: 'unverified_ai' as const, verificationSummary } : {}),
          };
        }));
        return {
          questions: questions.map(row => ({ ...row, exposureCount: counts.get(row.id) ?? 0 })),
          archetypeFolding: foldArchetypeClusters({ ...foldingInputsFromSnapshots(snapshots), requiredPurpose: 'storage' }),
        };
      }),

    proposals: async ({ deletionWatermark: _, ...raw }: Record<string, unknown>, watermark: string) => {
      const input = validated(() => parseProposal(raw));
      const proposalId = stableId(PROPOSAL_LABEL, input.requestId);
      let selectionPlan: ReturnType<typeof finalizeQuestionSelection> | undefined;
      let selectedRefs = input.questionRefs;

      if (!input.questionRefs.length) {
        const prepared = await host.snapshot(async tx => {
          await assertDeletionWatermark(tx, watermark);
          const { snap } = await questionBankSnapshot(tx, { purpose, workbookEvidence: Boolean(authoring?.pythonHost) });
          const questions = await listQuestions(tx, true);
          const authQ = new Set<string>(questions.map(q => q.id));
          const authorizedSnap: FlowGraphSnapshot = {
            ...snap,
            factsById: new Map(
              [...snap.factsById].filter(([id, f]) => !(f.type === assetType && rec(f.data).kind === 'question' && !authQ.has(id))),
            ),
          };
          const metas = new Map<string, SelectionQuestionMeta>();
          const read = teachingRead(tx);
          for (const q of questions) {
            const metaId = await questionMetaDraftId({ learner: tx.learner, id: q.id, rev: q.rev });
            const meta = await readAvailable(() => read.fact(metaId, { mode: 'following' }));
            const draft = meta && parseQuestionMetaDraft(meta.value);
            if (draft && draft.id === q.id && draft.expectedRev === q.rev) metas.set(q.id, draft.append_metadata ?? {});
          }
          const resolvedConceptIds = resolveProposalConceptIds(authorizedSnap, input);
          const selectionRequest = resolvedConceptIds.length ? { ...input, conceptIds: resolvedConceptIds } : input;
          return {
            snap: authorizedSnap,
            clockWatermark: await readLearnerClock(tx),
            selectionRequest,
            keywordRefs: selectBankQuestions(input, questions),
            candidates: recallSelectionCandidates(selectionRequest, { snap: authorizedSnap, questions, questionMetas: metas }),
            exposureLocks: buildUnifiedExposureLocks({
              snap: authorizedSnap,
              exposedQuestionIds: await loadExposedQuestionIds(tx),
              ...(input.excludeQuestionIds?.length ? { sources: { explicitExclude: input.excludeQuestionIds } } : {}),
            }),
          };
        });
        const hasReceipt =
          (await host.snapshot(tx => listCompletedEffects(tx, { ownerKind: 'session', ownerId: proposalId, label: PROPOSAL_LABEL }))).rows
            .length > 0;
        const infoGain: SelectionProbeSource = !hasReceipt && authoring?.pythonHost
          ? await deriveSelectionInfoGain(authoring.pythonHost, prepared)
          : { kind: 'unavailable', reason: hasReceipt ? '已复用提案回执。' : '未配置推导器。' };
        const livePlan = finalizeQuestionSelection({
          request: prepared.selectionRequest, candidates: prepared.candidates,
          exposureLocks: prepared.exposureLocks, snap: prepared.snap, infoGain,
        });
        const blocked = new Set([
          ...prepared.candidates.filter(c => c.conceptIds.length).map(c => c.id),
          ...prepared.exposureLocks.lockIds,
          ...livePlan.selected.map(i => i.id),
        ]);
        selectionPlan = livePlan;
        selectedRefs = [
          ...livePlan.selected.map(s => ({ id: factId(s.id), rev: s.rev as Revision })),
          ...prepared.keywordRefs.filter(r => !blocked.has(r.id)).slice(0, 5),
        ].slice(0, 20);
      }

      const saved = await recordLocalRead(
        db,
        {
          ...host.scope, ownerKind: 'session', ownerId: proposalId, stepKey: 'plan',
          label: PROPOSAL_LABEL, input: input as unknown as Json,
        },
        async () => JSON.stringify({ ...input, questionRefs: selectedRefs, ...(selectionPlan ? { selectionPlan } : {}) }),
        tx => assertDeletionWatermark(tx, watermark),
      ).catch(e =>
        Promise.reject(
          e instanceof Error && e.message === 'Workspace read receipt does not match the request'
            ? new RequestError(409, '上次提交的是另一份提案，请刷新后重试。')
            : e,
        ),
      );

      const persisted = JSON.parse(saved) as { selectionPlan?: QuestionSelectionPlan };
      return host.lockedTx(async tx => {
        await assertDeletionWatermark(tx, watermark);
        const requested = recordedReferences(saved);
        const selected: NonNullable<Awaited<ReturnType<typeof inspectQuestion>>>[] = [];
        for (const ref of requested) {
          const opened = await inspect(tx, ref.id, ref.rev);
          if (!opened) continue;
          if (verificationConfigured && opened.public.status === 'needs_verification' && !opened.reviewed)
            await enqueueQuestionVerification(tx, opened.version);
          selected.push(opened);
        }
        const view = bankProposalView(input, proposalId, requested, selected);
        const plan = persisted.selectionPlan
          ? sanitizeSelectionPlan(
              persisted.selectionPlan,
              (await questionBankSnapshot(tx, { purpose })).snap,
              new Map(selected.map(q => [q.public.id, q.public.rev])),
              new Map((await listQuestions(tx, true)).map(q => [q.id, q.rev])),
            )
          : undefined;
        if (!plan) return view;
        const { estimatedMinutes, selected: chosen, eliminated, coverageReport, deriverStatus, exposureLockCount } = plan;
        return {
          ...view, selectionPlan: plan, estimatedMinutes, selected: chosen,
          eliminated, coverageReport, deriverStatus, exposureLockCount,
        };
      });
    },

    papers: async ({ deletionWatermark: _, ...raw }: Record<string, unknown>, watermark: string) => {
      const input = validated(() => parsePaper(raw));
      const outcome = await host.lockedTx(async tx => {
        await assertDeletionWatermark(tx, watermark);
        const refs = input.sourceRef
          ? [input.sourceRef]
          : await listCompletedEffects(tx, { ownerKind: 'session', ownerId: input.proposalId!, label: PROPOSAL_LABEL }).then(
              ({ rows: [saved] }) => {
                if (!saved) throw requestError(404, '找不到这份题库提案。');
                return recordedReferences(saved.result as string);
              },
            );
        if (!refs.length) throw requestError(409, '请重新选择当前获准且已独立验收的固定题版。');
        const inspected = await Promise.all(refs.map(ref => inspect(tx, ref.id, ref.rev)));
        if (inspected.every(item => item?.public.status === 'release_ready')) {
          return {
            kind: 'bank' as const,
            issued: await issueBank(tx, { requestId: input.requestId, questionRefs: refs, deletionWatermark: watermark })
          };
        }
        if (verificationConfigured || inspected.some(item => !item?.public.practiceReady)) {
          throw requestError(409, '请重新选择当前获准且已独立验收的固定题版。');
        }
        const read = teachingRead(tx);
        const { conceptsFor } = await questionBankSnapshot(tx, {
          purpose, directory: { questions: refs.map(ref => ref.id) },
        });
        const questions = await Promise.all(refs.map(async (ref, index) => {
          const asset = tryParseQuestion(await read.fact(ref.id, { mode: 'pinned', rev: ref.rev }));
          if (!asset) throw requestError(409, '题目当前不可读取。');
          const { answer, rubric, equivalentAnswers } = questionContractHints(asset);
          const conceptIds = conceptsFor(ref.id).filter(cid => ulidExact.test(cid)).slice(0, 20);
          const sourceQuestionRef = { id: ref.id, rev: ref.rev };
          const concepts = conceptIds.length ? { conceptIds } : {};
          const item = inspected[index]!;
          if (item.public.status === 'release_ready' || item.unverifiedBankContract) return { sourceQuestionRef, ...concepts };
          const sharedMaterials = await resolveQuestionSharedMaterials(read, asset);
          const shared = {
            prompt: questionPrompt(asset), sourceQuestionRef, ...concepts,
            ...(sharedMaterials.length ? { sharedMaterials } : {}),
          };
          if (equivalentAnswers.length && !rubric) return { kind: 'exact' as const, answers: [...new Set(equivalentAnswers)], ...shared };
          if (answer && !rubric) return { kind: 'exact' as const, answers: [answer], ...shared };
          return {
            kind: 'rubric' as const,
            rubric: [answer && `参考答案：${answer}`, rubric].filter(Boolean).join('\n') || '请独立完成并结合解析核对。',
            ...(answer ? { explanation: answer } : {}), ...shared,
          };
        }));
        const requestId = stableId('iqdb-unverified-paper', input.requestId);
        const draft = { title: '题库自编练习（未核验）', questions };
        if (inspected.some(item => item?.public.status === 'release_ready' || item?.unverifiedBankContract)) {
          const issued = await issueBank(tx, { requestId, draft, deletionWatermark: watermark, allowUnverifiedPractice: true });
          return { kind: 'bank' as const, issued: { ...issued, verificationStatus: 'unverified_ai' as const } };
        }
        if (!authoring?.savePaper) throw requestError(409, '当前服务无法发放未核验的行内练习。');
        return { kind: 'unverified' as const, requestId, draft };
      });
      if (outcome.kind === 'bank') return outcome.issued;
      const saved = await authoring!.savePaper!({
        requestId: outcome.requestId,
        materialId: null,
        ...outcome.draft,
      });
      return { id: factId(saved.id), verificationStatus: 'unverified_ai' as const };
    },

    setTeaching: async (id: string, raw: Record<string, unknown>) => {
      if (!exec) throw requestError(503, '当前服务不支持题库教学授权。', 'service_unavailable');
      const { questionId, requestId, expectedRev, allowed, includeSourceMaterial } = validated(() =>
        parseSetQuestionTeachingInput(id, raw),
      );
      try {
        let commandReader: ReturnType<ReturnType<typeof snapshotFactReaders>> | undefined;
        return await host.tx(async tx => {
            const reader = snapshotFactReaders(tx)('storage', () => true);
            commandReader = reader;
            const stateId = await questionStateId(questionId);
            const priorMetaId = await questionMetaDraftId({ learner: tx.learner, id: questionId, rev: expectedRev });
            await reader.preloadFollowingLocked([questionId, stateId, priorMetaId]);
            const lockedExec = host.boundHandler(modules, hooks!, tx, {
              ...cross,
              bindCommandRead: (_tx, _request, base) => ({
                ...base,
                fact: ((fact, options) => commandReader ? commandReader.fact(fact, options) : base.fact(fact, options)) as typeof base.fact,
              }),
            });
            const baseRead = host.read(tx, 'storage');
            const read = { ...baseRead, fact: reader.fact as typeof baseRead.fact };
            const question = await read.fact(questionId, { mode: 'following' });
            if (question.type !== assetType || question.ref.rev !== expectedRev) {
              throw requestError(409, questionRevisionChanged, 'question_revision_conflict');
            }
            const metadata = await read.fact(await questionMetaDraftId(question.ref), { mode: 'following' });
            const authorizeSources = allowed && includeSourceMaterial === true;
            const shared = authorizeSources ? await intakeSharedParentSources(read, question) : undefined;
            const materialIds = new Set([...questionSourceMaterialIds(question, metadata), ...(shared ? [shared.material.ref.id] : [])]);
            await reader.preloadFollowing([...materialIds].flatMap(id => [id, intakeIdFor(id)]));
            const sources = await Promise.all(
              [...materialIds].map(async materialId => {
                const material = await read.fact(materialId, { mode: 'following' });
                const intake = await readAvailable(() => read.fact(intakeIdFor(materialId), { mode: 'following' }));
                return {
                  id: materialId, rev: material.ref.rev, intakeId: intake?.ref.id, witnesses: intake ? [material, intake] : [material],
                  teaching: hasTeaching(material.purpose),
                };
              }),
            );
            const pending = authorizeSources ? sources.filter(source => !source.teaching) : [];
            if (pending.length && !(activity && capture)) {
              throw requestError(409, sourcePermissionRequired, 'source_teaching_required');
            }
            const run = async (type: string, cmdKey: string, input: Json) => {
              const result = await lockedExec({
                learner: tx.learner, actor: 'learner', purpose: 'storage', type, id: commandId(cmdKey), input,
              });
              if (result.wrote.length > 0) commandReader = undefined;
              return result;
            };
            for (const source of pending) {
              await run(setWorkspaceTeachingCommand, stableId('iqdb-question-source-teaching', questionId, source.id, requestId), {
                id: source.id, expectedRev: source.rev, enabled: true, ...(source.intakeId ? { intakeId: source.intakeId } : {}),
              });
            }
            const execute = (type: string, target: FactId, rev: Revision, enable?: boolean) =>
              run(
                type,
                target === questionId && type === 'content.setQuestionTeaching'
                  ? stableId('iqdb-question-teaching', questionId, requestId)
                  : stableId('iqdb-shared-source-teaching', type, questionId, target, requestId),
                { id: target, expectedRev: rev, ...(enable === undefined ? {} : { allowed: enable }) },
              );
            const refresh = async (target: FactId, rev: Revision) =>
              (await execute(refreshIntakeQuestionSourcesCommand, target, rev)).wrote.find(w => w.id === target)?.rev ?? rev;
            let questionRev = question.ref.rev;
            if (shared) {
              await execute(
                'content.setQuestionTeaching',
                shared.parent.ref.id,
                await refresh(shared.parent.ref.id, shared.parent.ref.rev),
                true,
              );
            }
            if (allowed && materialIds.size) questionRev = await refresh(questionId, questionRev);
            const receipt = await execute('content.setQuestionTeaching', questionId, questionRev, allowed);
            const rev = receipt.wrote.find(w => w.id === questionId)?.rev ?? questionRev;
            const refreshed = allowed
              ? await syncTeachingGraph(db, tx, hooks!, questionId, requestId, shared?.parent.ref.id)
              : undefined;
            return {
              id: questionId, rev: refreshed ?? rev, teachingAuthorized: allowed,
              changed: refreshed !== undefined || receipt.wrote.length > 0 || questionRev !== expectedRev,
              sourceMaterialAuthorized: authorizeSources || sources.every(source => source.teaching),
            };
        });
      } catch (error) {
        throw classifySetQuestionTeachingError(error);
      }
    },

    author: async (raw: Record<string, unknown>, signal?: AbortSignal) => {
      if (!exec) throw requestError(503, '当前服务不支持题库自主命题。');
      const { requestId, mode, topicInput, authorOptions, issuePaper } = parseAuthorRequest(raw);
      const resolution = (await resolveAuthorizedProvider({ task: 'authoring', loadProvider: authoring?.loadProvider }))!;
      const prepared = await host.snapshot(async tx => {
        const { snapshots, context } = await loadAuthoringBasis(tx, {
          mode, ...topicInput, surface: 'copilot',
        }, resolution.maySend);
        const authorize = await checkIqdbAuthoringTarget(tx, topicInput, context, snapshots, resolution.maySend);
        if (mode === 'mistake_variant' && raw.forceGenerate !== true && context.sourceQuestion?.id) {
          const edges: { id: FactId; edge: ReturnType<typeof parseKnowledgeEdge> }[] = [];
          for (const s of snapshots.values()) {
            const edge = s.type === knowledgeEdgeType ? tryParseEdge(s.value) : null;
            if (edge) edges.push({ id: s.ref.id, edge });
          }
          const exposed = await loadExposedQuestionIds(tx);
          const hit = await findUnexposedVariantInPool({
            sourceQuestionId: factId(context.sourceQuestion.id),
            edges,
            isExposed: async qId => {
              if (exposed.has(qId) || snapshots.get(qId)?.type !== assetType) return true;
              const insp = await inspectQuestion(tx, qId as FactId);
              if (!insp || insp.public.status !== 'release_ready') return true;
              const a = tryParseQuestion(snapshots.get(qId));
              return !a || !questionPrompt(a).trim();
            },
          });
          const cand = hit ? snapshots.get(hit.questionId) : undefined;
          const asset = tryParseQuestion(cand);
          const interactive = Boolean(asset && hasInteraction(asset));
          const { format } = authorOptions;
          const formatOk = format === 'text' ? !interactive : format !== 'interactive' || interactive;
          if (cand && asset && questionPrompt(asset).trim() && formatOk) {
            return { kind: 'pool' as const, id: cand.ref.id, rev: cand.ref.rev, asset, interactive };
          }
        }
        if (!context.hasSufficientBasis) throw requestError(404, '当前还没有足够的学习资料或原题记录作为出题依据。', 'no_sufficient_basis');
        if (mode === 'mistake_variant' && !context.sourceQuestion?.prompt?.trim())
          throw requestError(400, '缺少原题题干，无法生成变式。', 'invalid_input');
        const witnesses = authoringWitnesses(snapshots, context.witnessFactIds);
        return { kind: 'ai' as const, context, witnesses, snapshots, authorize };
      });

      if (prepared.kind === 'pool') {
        const paper = issuePaper ? await issueBankRefs(requestId, [{ id: prepared.id, rev: prepared.rev as Revision }]) : {};
        return {
          source: 'variant_pool' as const,
          questions: [{
            id: prepared.id, prompt: questionPrompt(prepared.asset),
            href: recordHref(prepared.id), format: prepared.interactive ? 'interactive' : 'text',
          }],
          ...paper,
        };
      }

      const canary = authoring?.mkxCanary && authorOptions.format !== 'text' ? { mkxCanary: true } : {};
      const authored = await runConfirmedEndpointEffect(
        db,
        {
          scope: 'iqdb-author', requestId, facts: prepared.snapshots, maySend: resolution.maySend, purpose, signal,
          authorize: prepared.authorize, provider: resolution.provider,
          input: {
            mode, ...topicInput, ...authorOptions, ...canary,
            ...(issuePaper ? { issuePaper } : {}), provider: resolution.provider.model,
          } as Json,
          missing: () => new Error('出题模型未给出确定回执。'),
        },
        providerEffectId =>
          authorFn(prepared.context, {
            mode, ...authorOptions, ...canary,
            provider: resolution.provider, requestId: providerEffectId, verify: true, transport: authoringTransport,
            ...(signal ? { signal } : {}), ...(authoring?.pythonVerifier ? { pythonVerifier: authoring.pythonVerifier } : {}),
          }),
      ).catch(error => {
        // Replayed failures bypass the current authoring skill.
        if (error instanceof RequestError && error.responseCode === 'model_failed') {
          throw requestError(error.status, questionFailureMessage(error.message), error.responseCode);
        }
        throw error;
      });

      const examSpec = raw.examSpec !== undefined ? parseExamSpecProfile(raw.examSpec) : authoring?.examSpec;
      const groundedText = typeof raw.groundedPassageText === 'string' && raw.groundedPassageText.trim()
        ? raw.groundedPassageText
        : authoring?.groundedPassageText;
      if (
        groundedText && raw.requireVerbatim === true &&
        authored.questions.some(q => !verifyVerbatimGrounding(q.prompt, groundedText).grounded)
      )
        throw requestError(422, '生成的阅读题干包含未落在权威原文中的句子，已拒绝入库。', 'ungrounded_passage');
      const { context, witnesses, snapshots } = prepared;
      const isBasis = (sId: string) => {
        const t = snapshots.get(sId)?.type;
        return Boolean(t && !NON_BASIS_SOURCES.has(t));
      };
      const { concept, conceptIds, sourceQuestion, mistakes } = context;
      const mistakeWitnessId = sourceQuestion?.attemptId ?? mistakes[0]?.attemptId;
      const built = await buildAuthoredQuestionCommands({
        learner: host.scope.learner, requestId, mode, witnesses,
        existingQuestionPrompts: context.existingQuestionPrompts, purpose,
        drafts: authored.questions.map(q => ({ ...q, sourceIds: q.sourceIds.filter(isBasis) })),
        conceptIds: [...new Set([...conceptIds, ...(concept ? [concept.id] : []), ...(sourceQuestion?.conceptIds ?? [])])],
        ...(sourceQuestion ? { sourceQuestionId: sourceQuestion.id } : {}),
        ...(mistakeWitnessId ? { mistakeWitnessId } : {}),
      }).catch(rethrowEndpointError);
      const verifiedIds = new Set(
        built.questions.filter(q => authored.questions[q.draftIndex]?.verification?.status === 'verified').map(q => q.id),
      );
      const savedAssets: SavedQuestion[] = [];
      for (const cmd of built.commands) {
        const { receipt } = await propose_revision(exec, {
          actor: 'companion', purpose, type: cmd.type,
          id: commandId(stableId('iqdb-author', requestId, cmd.key)), input: cmd.input,
        });
        if (cmd.type !== 'content.saveQuestion') continue;
        const id = factId(String(cmd.input.id));
        if (!verifiedIds.has(id)) continue;
        const rev = receipt.wrote.find(w => w.id === id)?.rev ?? 1;
        savedAssets.push({ id, rev, asset: questionAsset(cmd.input.asset) });
      }
      const paper =
        issuePaper && savedAssets.length ? await issueAuthoredPaper(requestId, savedAssets, context.topic) : {};
      return {
        source: 'ai_authored' as const,
        ...(examSpec
          ? { examSpec: { region: examSpec.region, examType: examSpec.examType, subject: examSpec.subject, status: examSpec.status } }
          : {}),
        questions: built.questions.map(({ draftIndex, ...q }) => {
          const m = authored.questions[draftIndex];
          return {
            ...q, href: recordHref(q.id),
            ...(m?.format ? { format: m.format } : {}),
            ...(m?.verification ? {
              verification: m.verification,
              verificationStatus: m.verification.status === 'verified' ? 'verified' as const : 'unverified_ai' as const,
            } : {}),
          };
        }),
        ...paper,
      };
    },
  };
}

const verificationPolicy: CandidatePolicy = { slot: { type: questionVerificationType }, deriver: questionVerificationDeriver, purpose };
const verificationPropagation = createPropagationHooks([]);
type QuestionVersion = NonNullable<ReturnType<typeof parseQuestionVerificationKey>>;

export async function openLocalQuestionEffects(setting?: string) {
  if (!setting) return undefined;
  try {
    const targets = await openLocalQuestionVerifiers(setting, verificationSteps.map(s => s.stepKey));
    if (!independentQuestionExecutions([...targets.values()].map(t => t.execution))) throw new Error('多个核验步骤使用了同一可执行模块。');
    return targets;
  } catch {
    console.error('题库独立核验不可用。请为三次求解和契约验收分别配置本机核验模块。');
    return undefined;
  }
}

export async function enqueueQuestionVerification(tx: DbTransaction, version: QuestionVersion) {
  const slotKey = questionVerificationKey(version);
  if (await readSlotStatus(tx, questionVerificationType, slotKey)) return;
  await tx.withLearnerWrite(tick =>
    requestCatalogedWork(
      tx, tick, { slotType: questionVerificationType, slotKey, deriver: verificationPolicy.deriver }, JSON.stringify(version),
    ),
  );
}

export async function executeQuestionVerification(
  db: Db,
  ref: WorkRef,
  host: Awaited<ReturnType<typeof openLocalQuestionEffects>>,
  terminal = false,
): Promise<void> {
  if (!host || terminal) return void (await failWork(db, ref));
  const learnerHost = studioHost(db);
  const scope = { learner: learnerHost.learner, purpose };
  const work = await learnerHost.snapshot(tx => readReadyWork(tx, ref));
  if (!work || work.deriver !== verificationPolicy.deriver || work.slotType !== verificationPolicy.slot.type) return;
  const version = parseQuestionVerificationKey(work.slotKey);
  if (!version) return void (await failWork(db, ref));
  const deriver = loadedDeriver<QuestionVersion, QuestionVerificationBasis, QuestionVerification>(
    await studioModule('content'), `${verificationPolicy.deriver}@${questionVerificationMethodVersion}`, verificationPolicy.slot.type,
  );
  const snapshot = await gatherSnapshot(db, scope, async ctx => {
    if ((await readQuestionState(ctx.read, version.id)).state.recheck !== version.recheck)
      throw new FactNotFoundError('题目复验代次已变。');
    const plan = await deriver.gather(ctx, version);
    if (plan.kind !== 'input') throw new Error('题目核验输入未就绪。');
    return { ...plan, effects: plan.effects.map(req => bindQuestionExecution(req, host.get(req.stepKey)!.execution)) };
  });
  const sealed = await sealCandidate(db, ref, verificationPolicy, snapshot);
  if (sealed.kind !== 'sealed') return;
  const failCandidate = (reason: string) =>
    submitCandidate(db, ref, verificationPolicy, sealed.id, { kind: 'failed', reason }, verificationPropagation);
  const targets = sealed.plan.effects.map(request => ({ request, target: host.get(request.stepKey) }));
  if (targets.some(({ request, target }) => !target || !matchesQuestionExecution(request, target.execution))) {
    await failCandidate('已封存的核验模块已变更，请重新核验。');
    return;
  }
  const receipts: QuestionVerificationEffectReceipt[] = [];
  for (const { request, target } of targets) {
    if (!target) throw new Error('缺少已封存的核验模块。');
    const authorize = async (tx: ReadTransaction) => {
      if (!(await readReadyWork(tx, ref)) || (await revalidateManifest(tx, sealed.manifest)).kind !== 'valid')
        throw new FactNotFoundError('核验依据已变化。');
      for (const input of sealed.manifest.inputs) {
        if (input.kind !== 'fact') throw new Error('核验依据必须是已打开的事实。');
        await guardAccess(tx, input, { purpose, maySend: () => true });
      }
    };
    const receipt = await runEffect(
      db,
      { ...scope, ownerKind: 'derivation', ownerId: sealed.id, ...request },
      async invocationId => {
        const { result } = await learnerHost.lockedTx(async tx => {
          await authorize(tx);
          return { result: target.invoke(request, invocationId).then(value => ({ value }), () => null) };
        });
        const reply = await result;
        if (!reply) throw new Error('核验接收方未给出确定回执。');
        return questionVerificationEffectResult(invocationId, reply.value, target.execution);
      },
      authorize,
      { manifest: sealed.manifest, work: ref },
    );
    if (receipt.kind === 'unknown') {
      await failCandidate('独立核验回执待核对。');
      return;
    }
    receipts.push({ ownerId: sealed.id, request, state: 'done', result: receipt.result });
  }
  const outcome = settleQuestionVerification(sealed, receipts);
  const hooks = outcome.kind === 'value'
    ? withSilentCompletion(verificationPropagation, 'verification', sealed.manifest, { status: outcome.value.status })
    : verificationPropagation;
  await submitCandidate(db, ref, verificationPolicy, sealed.id, outcome, hooks);
}

type BankListEntry = {
  readonly id: string; readonly rev: Revision; readonly title: string;
  readonly prompt: string; readonly status: string; readonly teachingAuthorized: boolean;
  readonly maturity: QuestionMaturity;
  readonly practiceReady?: boolean; readonly verificationStatus?: string;
};
type BankStructureWire = Pick<QuestionStructure, 'prompt' | 'blocks' | 'parts'> & {
  readonly summary: string; readonly material: QuestionStructure['sharedMaterial'];
};
type ProjectedBankEntry = BankListEntry & {
  readonly compound: {
    readonly key: string; readonly partCount: number;
    readonly practiceRefs: readonly { readonly id: string; readonly rev: Revision }[]; readonly readyCount: number;
  } | null;
  readonly structure: BankStructureWire | null;
  readonly partOf: StructureBankRow['partOf'];
};
type AuthorizedAssetReader = (id: string, rev: Revision) => Promise<QuestionAsset | null>;

async function loadPartOfLinks(tx: ReadTransaction, ids: readonly string[]) {
  const idSet = new Set(ids);
  const rows = ids.length ? await readEdgeDirectory(tx, {
    anchors: ids, direction: 'out', relations: ['part_of'], purpose: 'teaching', order: 'id',
  }) : [];
  const links = new Map<string, QuestionRefItem & { edge: ReturnType<typeof parseKnowledgeEdge> }>();
  for (const row of rows) {
    const sourceId = rec(rec(rec(row.data).from).sourceUse).id;
    if (typeof sourceId !== 'string' || !idSet.has(sourceId)) continue;
    const edge = tryParseEdge(row.data);
    if (!edge || !isQuestionPartEdge(edge)) continue;
    links.set(questionKey(edge.from.sourceUse), { id: row.id, rev: row.currentRev as Revision, edge });
  }
  return links;
}

export async function workbookPartEdges(tx: ReadTransaction, ids: readonly string[]) {
  return Object.fromEntries([...(await loadPartOfLinks(tx, ids))].map(([k, link]) => [k, link.id]));
}

function sharedMaterialParent(asset: QuestionAsset, learner: string): { readonly id: FactId; readonly rev: Revision } | null {
  for (const block of publicQuestionBlocks(asset)) {
    if (block.body.kind !== 'sharedMaterial' || block.body.source.type !== assetType) continue;
    const { fact } = block.body.source;
    if (fact.learner === learner && fact.id && fact.rev) return { id: factId(fact.id), rev: fact.rev };
  }
  return null;
}

const toStructureWire = (s: QuestionStructure): BankStructureWire => ({
  summary: backgroundSummary(s), prompt: s.prompt, material: s.sharedMaterial, blocks: s.blocks, parts: s.parts,
});

export async function projectQuestionBankStructure(
  tx: ReadTransaction,
  entries: readonly BankListEntry[],
  options: { readonly readAsset?: AuthorizedAssetReader } = {},
  readers = snapshotFactReaders(tx),
): Promise<{ readonly rows: readonly ProjectedBankEntry[]; readonly groupedIds: ReadonlySet<string> }> {
  if (!entries.length) return { rows: [], groupedIds: new Set() };
  const snapshots = readers(purpose, () => true);
  const sources = { ...teachingRead(tx), fact: snapshots.fact as ReturnType<typeof teachingRead>['fact'] };
  const read: AuthorizedAssetReader = options.readAsset ?? (async (id, rev) =>
    tryParseQuestion(await sources.fact(factId(id), { mode: 'pinned', rev })));
  const allowed = new Map<string, {
    rev: Revision; structure: QuestionStructure; parent: StructureBankRow['sharedMaterialParent'];
  }>();
  const authorized = entries.filter(e => e.teachingAuthorized);
  if (!options.readAsset) {
    for (let i = 0; i < authorized.length; i += 128) {
      const pins = authorized.slice(i, i + 128).map(entry => ({ id: factId(entry.id), rev: entry.rev }));
      await snapshots.preloadPinned(pins);
    }
  }
  const partLinks = await loadPartOfLinks(tx, authorized.map(e => e.id));
  await snapshots.preloadPinned([...partLinks.values()].map(({ id, rev }) => ({ id, rev })));
  for (const entry of authorized) {
    const asset = await read(factId(entry.id), entry.rev).catch(() => null);
    if (!asset) continue;
    try {
      const ref = { id: factId(entry.id), rev: entry.rev };
      const projected = await projectQuestionBlocks(sources, asset, interactiveQuestionSlots(asset, ref), ref, true);
      if (projected.kind === 'blocked') continue;
      allowed.set(entry.id, {
        rev: entry.rev, structure: buildQuestionStructure({ asset, blocks: projected.blocks }),
        parent: sharedMaterialParent(asset, tx.learner),
      });
    } catch {
      continue;
    }
  }
  const edgeByPart = new Map<string, NonNullable<StructureBankRow['partOf']>>();
  const restricted = new Set<string>();
  for (const { edge, id, rev } of partLinks.values()) {
    const [child, parent] = [edge.from.sourceUse, edge.to.sourceUse];
    const part = allowed.get(child.id);
    if (part?.rev !== child.rev) continue;
    if (!part.parent) restricted.add(child.id);
    if (allowed.get(parent.id)?.rev !== parent.rev) continue;
    try {
      await readQuestionPartMaterial(sources, child, { id, rev });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      continue;
    }
    restricted.delete(child.id);
    edgeByPart.set(child.id, { id: parent.id, rev: parent.rev, order: partOrderFromScope(edge.scope) ?? Number.MAX_SAFE_INTEGER });
  }
  const grouped = groupQuestionBank(
    entries.map((entry): StructureBankRow => {
      const edge = edgeByPart.get(entry.id);
      const { structure = null, parent } = allowed.get(entry.id) ?? {};
      const shared = parent && parent.id !== entry.id && allowed.get(parent.id)?.rev === parent.rev ? parent : null;
      return {
        id: entry.id, rev: entry.rev, status: restricted.has(entry.id) ? 'restricted' : entry.status,
        title: structure?.title || entry.title, prompt: structure?.prompt || entry.prompt,
        structure, partOf: edge && (!parent || shared?.id === edge.id) ? edge : null, sharedMaterialParent: shared,
      };
    }),
  );
  const originals = new Map(entries.map(entry => {
    const status = restricted.has(entry.id) ? 'restricted' : entry.status;
    const blocked = status === 'restricted' || entry.verificationStatus === 'rejected';
    return [entry.id, blocked ? { ...entry, status, practiceReady: false, maturity: 'raw_intake' as const } : entry];
  }));
  const compoundByParent = new Map(
    grouped.groups.map(group => {
      const practiceRefs = group.parts
        .filter(p => p.status !== 'restricted' && originals.get(p.id)?.maturity === 'practice_ready')
        .map(p => ({ id: p.id, rev: p.rev }));
      return [
        group.parent.id,
        { key: group.key, partCount: group.parts.length, practiceRefs, readyCount: practiceRefs.length },
      ] as const;
    }),
  );
  return {
    rows: grouped.rows.map(
      (row): ProjectedBankEntry => ({
        ...originals.get(row.id)!,
        title: row.title, prompt: row.prompt, partOf: row.partOf,
        compound: compoundByParent.get(row.id) ?? null,
        structure: row.structure ? toStructureWire(row.structure) : null,
      }),
    ),
    groupedIds: grouped.groupedIds,
  };
}
