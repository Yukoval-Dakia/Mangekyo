import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import type { PythonDeriverHost } from '../../../executors/python-deriver/host.ts';
import { openLocalQuestionVerifiers } from '../../../executors/teaching/iqdb-local-effect.ts';
import { authorQuestionsWithModel, type PythonCheckVerifier } from '../../../executors/teaching/skills/question-author-skill.ts';
import { sealCandidate, submitCandidate, type CandidatePolicy } from '../../../kernel/src/derivations/candidate.ts';
import { gatherSnapshot } from '../../../kernel/src/derivations/gather.ts';
import { readCurrentSlotOutcome } from '../../../kernel/src/derivations/revalidate.ts';
import {
  commandId, createPropagationHooks, factId, FactNotFoundError, guardAccess, isFactNotFound, isFactReadDenied,
  listCompletedEffects, listLiveFactRows, readAvailable, readFactRevHistory, readFactsWithRevs, readLearnerClock,
  readSlotStatus, revalidateManifest, stableId,
  type CommandHooks, type Db, type DbTransaction, type EvidenceEventV1, type FactId, type Json, type ReadContext,
  type ReadTransaction, type Revision, type Tick,
} from '../../../kernel/src/host-api.ts';
import { assertDeletionWatermark, deletionWatermark } from '../../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { recordLocalRead } from '../../../kernel/src/work/effects.ts';
import { failWork, readReadyWork, requestCatalogedWork, runEffect, type WorkRef } from '../../../kernel/src/work/index.ts';
import {
  bankProposalView, inspectTeachingBankQuestion, parsePaper, parseProposal, questionSourceMaterialIds,
  recordedReferences, selectBankQuestions, storedIqdbQuestionView, type QuestionRef,
} from '../../../modules/activity/iqdb-selection.ts';
import { setWorkspaceTeachingCommand } from '../../../modules/activity/workspace-values.ts';
import { intakeFactType } from '../../../modules/capture/views/intake-document.ts';
import verificationDeriver from '../../../modules/content/derivers/question-verification.ts';
import { parseExamSpecProfile, type ExamSpecProfile } from '../../../modules/content/views/exam-spec.ts';
import {
  intakeGraphSteps, listIntakeQuestionEdgeIds, syncIntakeQuestionGraphCommand,
} from '../../../modules/content/intake-question-graph.ts';
import { buildAuthoredQuestionCommands } from '../../../modules/content/question-authoring.ts';
import {
  bindQuestionExecution, independentQuestionExecutions, matchesQuestionExecution, verificationSteps,
} from '../../../modules/content/views/question-effects.ts';
import { readQuestionPartMaterial } from '../../../modules/content/views/question-part-material.ts';
import {
  backgroundSummary, buildQuestionStructure, groupQuestionBank, partOrderFromScope,
  type QuestionStructure, type StructureBankRow,
} from '../../../modules/content/views/question-structure.ts';
import {
  gather as gatherQuestionVerification, projectQuestionBlocks, questionVerificationEffectResult,
  questionVerificationKey, questionVerificationType, settle as settleQuestionVerification,
  type QuestionVerificationEffectReceipt,
} from '../../../modules/content/question-verification.ts';
import { verifyVerbatimGrounding } from '../../../modules/content/views/reading-preflight.ts';
import { foldArchetypeClusters } from '../../../modules/content/views/archetype-folding.ts';
import {
  assetType, freezeQuestionAssessment, parseAsset, publicQuestionBlocks, questionPrompt, questionSolutionFields,
  resolveQuestionSharedMaterials, type QuestionAsset,
} from '../../../modules/content/views/asset-contract.ts';
import { resolveKnowledgeEntity, type ResolvableEntityInput } from '../../../modules/content/views/entity-resolver.ts';
import {
  intakeSharedParentSources, materialType, refreshIntakeQuestionSourcesCommand,
} from '../../../modules/content/views/intake-question-bank.ts';
import { knowledgeEdgeType, parseKnowledgeEdge } from '../../../modules/content/views/knowledge-edge.ts';
import {
  classifySetQuestionTeachingError, parseQuestionMetaDraft, parseQuestionVerificationKey,
  parseSetQuestionTeachingInput, questionMetaDraftId, readQuestionState,
} from '../../../modules/content/views/question-state.ts';
import { findUnexposedVariantInPool } from '../../../modules/content/views/variant-pool.ts';
import { buildConceptAuthoringContext } from '../../../modules/learner/authoring-context.ts';
import {
  assignSelectionEventNovelty, buildSelectionEvidenceSlice, buildUnifiedExposureLocks, finalizeQuestionSelection,
  recallSelectionCandidates, sanitizeSelectionPlan,
  type QuestionSelectionPlan, type SelectionProbeSource, type SelectionQuestionMeta,
} from '../../../modules/learner/views/question-selection.ts';
import { buildCognitionInputsFromSnap, type FlowGraphSnapshot } from '../../../modules/learner/views/record-flow.ts';
import { foldingInputsFromSnapshots } from '../../../modules/plan/archetype-folding-input.ts';
import {
  clientRequest, RequestError, requestError, resolveAuthorizedProvider, rethrowEndpointError, runConfirmedEndpointEffect,
} from '../core/endpoint-kit.ts';
import { parseRequest, purpose, storageRead, studioHost, teachingRead, ulidExact } from '../core/identity.ts';
import { intakeIdFor } from '../core/intake-lifecycle.ts';
import { authoringWitnesses, loadAuthorizedRecordFlowSnapshot } from '../core/record-flow.ts';
import { listStoredQuestionIds } from '../core/studio-reads.ts';

const PROPOSAL_LABEL = 'iqdb-proposal';
const NON_BASIS_SOURCES = new Set([
  'activity.workbookAttempt', 'activity.workbookPaper', 'activity.retentionPosttestSubmission', 'activity.recallSubmission',
]);
const EXPOSED_TEACHING_TYPES = [
  'activity.workbookAttempt', 'activity.retentionPosttestSubmission', 'activity.helpExposure',
  'activity.recallSubmission', 'activity.workbookPaper', 'activity.workbookPresentation',
] as const;

export type QuestionRefItem = { readonly id: FactId; readonly rev: Revision };
export type IssueBank = (
  tx: DbTransaction,
  input: { requestId: string; questionRefs: readonly QuestionRefItem[]; deletionWatermark: string },
) => Promise<{ id: FactId }>;
export type IqdbAuthoringDeps = {
  savePaper?: (input: Record<string, unknown>) => Promise<{ id: string }>;
  loadProvider?: () => Promise<ProviderSettings>;
  authorQuestions?: typeof authorQuestionsWithModel;
  pythonVerifier?: PythonCheckVerifier;
  pythonHost?: PythonDeriverHost;
  examSpec?: ExamSpecProfile;
  groundedPassageText?: string;
};
export type SelectionEvidenceAttempt = {
  readonly submission: { readonly id: string; readonly rev: number };
  readonly itemId?: string | undefined; readonly questionId: string;
  readonly basisRefs: readonly { readonly id: string; readonly type?: string | undefined }[];
  readonly occurredAt: string; readonly recordedTick: Tick; readonly helpLevel: string; readonly conceptId: string;
  readonly outcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly scoreNorm?: number | undefined; readonly errorStage?: string | undefined;
  readonly criteria?: readonly unknown[] | undefined; readonly [key: string]: unknown;
};

const rec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const hasTeaching = (p: readonly string[]) => p.includes('teaching') || p.includes('all');
const recordHref = (id: string) => `/materials/records/${encodeURIComponent(id)}`;
const paperHref = (id: string) => `/papers/${encodeURIComponent(id)}`;
const jsonText = (v: unknown): string | undefined =>
  v == null ? undefined : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
const tryParseEdge = (data: unknown) => {
  try { return parseKnowledgeEdge(data as Json); } catch { return null; }
};
const tryParseQuestion = (fact: { type: string; value: Json } | undefined): QuestionAsset | null => {
  if (fact?.type !== assetType) return null;
  try {
    const asset = parseAsset(fact.value);
    return asset.kind === 'question' ? asset : null;
  } catch { return null; }
};

export function questionContractHints(asset: QuestionAsset) {
  const base = questionSolutionFields(asset);
  const criteria = asset.assessment_contract ?? [];
  const params = criteria.map(c => rec(c.parameters));
  const equivalentAnswers = params.flatMap(p =>
    Array.isArray(p.equivalentAnswers)
      ? p.equivalentAnswers.map(e => jsonText(rec(e).value)?.trim()).filter((v): v is string => Boolean(v))
      : [],
  );
  const rubric = base.rubric ?? params.map(p => jsonText(p.rubric)?.trim()).find(Boolean);
  const answer = base.answer ?? params.map(p => jsonText(p.referenceAnswer ?? p.value)?.trim()).find(Boolean) ?? equivalentAnswers[0];
  const kcIds = criteria.flatMap(c =>
    Array.isArray(c.kcLinks) ? c.kcLinks.map(l => jsonText(rec(l).kcId)).filter((v): v is string => Boolean(v)) : [],
  );
  return { answer, rubric, equivalentAnswers, kcIds };
}

/** Map vetted controlled-attempt evidence to canonical events; unwitnessed independence becomes an omission. */
export function selectionEvidenceRows(attempts: readonly SelectionEvidenceAttempt[], snap?: FlowGraphSnapshot) {
  const groups = new Map<string, SelectionEvidenceAttempt[]>();
  for (const row of attempts) {
    const key = `${row.submission.id}:${row.submission.rev}:${row.itemId ?? row.questionId}`;
    const held = groups.get(key);
    if (held) held.push(row);
    else groups.set(key, [row]);
  }
  const grouped = [...groups.values()];
  const novelties = assignSelectionEventNovelty(
    grouped.map(([first]) => {
      const type = first!.basisRefs.find(r => r.id === first!.questionId)?.type ?? snap?.factsById.get(first!.questionId)?.type ?? '';
      const questionId = first!.itemId && (type === 'activity.workbookPaper' || type === 'activity.retentionPaper')
        ? `${first!.questionId}#${first!.itemId}`
        : first!.questionId;
      return { questionId, occurredAt: first!.occurredAt, recordedTick: first!.recordedTick };
    }),
    snap,
  );
  const witnessedSubs = new Set(
    grouped.filter(([r]) => r!.helpLevel !== 'unknown').map(([r]) => `${r!.submission.id}:${r!.submission.rev}`),
  );
  const events: EvidenceEventV1[] = [];
  const omissions = new Map<
    string,
    { readonly ref: { readonly id: string; readonly rev: number }; readonly item_id?: string; readonly reason: string }
  >();
  grouped.forEach((rows, index) => {
    const first = rows[0]!;
    const itemId = first.itemId ?? first.questionId;
    const subKey = `${first.submission.id}:${first.submission.rev}`;
    if (first.helpLevel === 'unknown') {
      const omitItem = first.itemId ?? (witnessedSubs.has(subKey) ? first.questionId : undefined);
      omissions.set(`${subKey}:${omitItem ?? ''}`, {
        ref: { id: first.submission.id, rev: first.submission.rev },
        ...(omitItem ? { item_id: omitItem } : {}),
        reason: 'unwitnessed-independence',
      });
      return;
    }
    events.push({
      ref: `${first.submission.id}#${itemId}`, rev: first.submission.rev,
      fact_ref: { id: first.submission.id, rev: first.submission.rev },
      item_id: itemId, occurred_at: first.occurredAt,
      concept_ids: [...new Set(rows.map(r => r.conceptId))].sort(),
      item_novelty: novelties[index]!, help_level: first.helpLevel, outcome: first.outcome, claim_ids: [],
      ...(first.scoreNorm === undefined ? {} : { score_norm: first.scoreNorm }),
      ...((first.outcome === 'incorrect' || first.outcome === 'partial') && first.errorStage !== undefined
        ? { error_stage: first.errorStage }
        : {}),
      ...(first.criteria?.length ? { criteria: first.criteria } : {}),
    } as EvidenceEventV1);
  });
  events.sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at) || a.ref.localeCompare(b.ref));
  return { events, omissions: [...omissions.values()] };
}

export function conceptLinksFromSnap(
  snap: { factsById: ReadonlyMap<string, { id: string; rev: number; type: string; data: unknown }> },
  authorizedQuestions?: ReadonlyMap<string, number>,
  assetFactType = 'content.asset',
) {
  const links = [];
  for (const fact of snap.factsById.values()) {
    const data = fact.type === 'content.knowledgeEdge' ? rec(fact.data) : undefined;
    if (data?.kind !== 'targets_concept') continue;
    const fromUse = rec(rec(data.from).sourceUse);
    const [questionId, questionRev, conceptId] = [
      String(fromUse.id ?? ''), Number(fromUse.rev), String(rec(rec(data.to).sourceUse).id ?? ''),
    ];
    const qFact = snap.factsById.get(questionId);
    if (
      !ulidExact.test(questionId) || !ulidExact.test(conceptId) || !qFact || !snap.factsById.has(conceptId) ||
      !Number.isSafeInteger(questionRev) || questionRev < 1 ||
      (authorizedQuestions && qFact.type === assetFactType && !authorizedQuestions.has(questionId))
    )
      continue;
    links.push({
      questionId: factId(questionId), questionRev: questionRev as Revision, conceptId: factId(conceptId),
      edgeRef: { id: factId(fact.id), rev: fact.rev as Revision, type: 'content.knowledgeEdge' },
    });
  }
  return links;
}

export async function loadExposedQuestionIds(tx: ReadTransaction): Promise<ReadonlySet<string>> {
  const [teachingRows, assessmentPapers] = await Promise.all([
    readFactsWithRevs(tx, { types: EXPOSED_TEACHING_TYPES, purpose: 'teaching' }),
    readFactsWithRevs(tx, { types: ['activity.workbookPaper'], purpose: 'workbook-assessment' }),
  ]);
  const exposed = new Set<string>();
  const add = (v: unknown) => {
    const id = jsonText(v);
    if (id !== undefined) exposed.add(id);
  };
  const addQs = (qs: unknown, match?: (q: Record<string, unknown>) => boolean) => {
    if (!Array.isArray(qs)) return;
    for (const q of qs) if (!match || match(rec(q))) add(rec(rec(q).sourceQuestionRef).id);
  };
  const teachingPapers = new Map<string, unknown>();
  for (const row of teachingRows) {
    if (row.type === 'activity.workbookPaper') {
      teachingPapers.set(row.id, row.data);
      addQs(rec(row.data).questions);
    }
  }
  for (const row of assessmentPapers) {
    const data = rec(row.data);
    if (row.purpose.includes('workbook-assessment') && Object.hasOwn(data, 'assessmentRelease')) addQs(data.questions);
  }
  const presentations: { paperId: string; rev: number; items: Set<string> }[] = [];
  for (const row of teachingRows) {
    const data = rec(row.data);
    if (row.type === 'activity.workbookAttempt' || row.type === 'activity.retentionPosttestSubmission') {
      addQs(rec(data.paper).questions);
    } else if (row.type === 'activity.helpExposure' || row.type === 'activity.recallSubmission') {
      if (Object.hasOwn(data, 'itemId')) add(data.itemId);
      if (Object.hasOwn(data, 'content')) add(rec(data.content).id);
      const [m, t, a] = [rec(data.mount), rec(data.target), rec(rec(data.answer).target)];
      const itemId = jsonText(rec(m.item).itemId) ?? jsonText(rec(t.item).itemId) ?? jsonText(rec(a.item).itemId);
      const actId = jsonText(m.activityId) ?? jsonText(t.activityId) ?? jsonText(a.activityId);
      if (itemId !== undefined) exposed.add(itemId);
      if (actId !== undefined && itemId !== undefined) addQs(rec(teachingPapers.get(actId)).questions, q => jsonText(q.id) === itemId);
    } else if (row.type === 'activity.workbookPresentation') {
      if (jsonText(data.kind) !== 'question' || (jsonText(data.phase) ?? '') === 'permit') continue;
      const paper = rec(data.paper);
      const [paperId, revText] = [jsonText(paper.id), jsonText(paper.rev)];
      const items = new Set((Array.isArray(data.items) ? data.items : []).map(jsonText).filter((v): v is string => v !== undefined));
      if (paperId && revText && /^[1-9][0-9]{0,8}$/.test(revText) && items.size) {
        presentations.push({ paperId, rev: Number(revText), items });
      }
    }
  }
  if (presentations.length) {
    const paperIds = [...new Set(presentations.map(p => p.paperId))];
    const [paperFacts, paperRevs] = await Promise.all([
      readFactsWithRevs(tx, { ids: paperIds }),
      readFactRevHistory(tx, { factIds: paperIds, kind: 'value' }),
    ]);
    const liveTeaching = new Set<string>(paperFacts.filter(f => hasTeaching(f.purpose)).map(f => f.id));
    const revData = new Map(paperRevs.filter(r => hasTeaching(r.purpose)).map(r => [`${r.factId}:${r.rev}`, r.data]));
    for (const p of presentations) {
      if (liveTeaching.has(p.paperId)) {
        addQs(rec(revData.get(`${p.paperId}:${p.rev}`)).questions, q => {
          const qId = jsonText(q.id);
          return qId !== undefined && p.items.has(qId);
        });
      }
    }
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
    concepts.push({
      id: factId(id), kind: 'concept', canonicalName: title,
      aliases: Array.isArray(d.aliases) ? d.aliases.filter((a): a is string => typeof a === 'string') : [],
      ...(d.embedding && typeof d.embedding === 'object'
        ? { embedding: d.embedding as NonNullable<ResolvableEntityInput['embedding']> }
        : {}),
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
    const group = membersByRoot.get(root) ?? new Set([root]);
    group.add(c.id);
    membersByRoot.set(root, group);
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
    concept_graph: cogInputs.conceptGraph, events: slice.events,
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

export const inspectQuestion = (tx: ReadTransaction, id: FactId, pinned?: QuestionRef['rev'], allowUnverifiedPractice = false) =>
  readAvailable(() =>
    inspectTeachingBankQuestion(
      { ...teachingRead(tx), slot: readCurrentQuestionVerification(tx) },
      storageRead(tx),
      id,
      pinned,
      allowUnverifiedPractice ? { allowUnverifiedPractice: true } : undefined,
    ),
  );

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

  async function listQuestions(tx: ReadTransaction, teachingOnly = false) {
    const { rows } = await listStoredQuestionIds(tx, assetType, purpose);
    const questions: (NonNullable<Awaited<ReturnType<typeof inspectQuestion>>>['public'] & { teachingAuthorized: boolean })[] = [];
    for (const { id, purpose: purposes } of rows) {
      const strict = hasTeaching(purposes) ? await inspect(tx, id) : undefined;
      const opened = strict
        ? { view: strict, teachingAuthorized: true }
        : await storedIqdbQuestionView(tx, { id, purposes, teachingOnly, teachingPurpose: purpose });
      if (opened) questions.push({ ...opened.view.public, teachingAuthorized: opened.teachingAuthorized });
    }
    return questions;
  }

  const issueBankRefs = async (requestId: string, questionRefs: readonly QuestionRefItem[]) => {
    const issued = await host.lockedTx(async tx =>
      issueBank(tx, { requestId: stableId('iqdb-author-paper', requestId), questionRefs, deletionWatermark: await deletionWatermark(tx) }),
    );
    return { paperId: issued.id, paperHref: paperHref(issued.id) };
  };

  return {
    questions: () =>
      host.snapshot(async tx => {
        const { rows } = await projectQuestionBankStructure(tx, await listQuestions(tx));
        const { snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'storage' });
        return {
          questions: rows,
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
          const { snap } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose });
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
            ? new RequestError(409, '这个请求标识已经用于另一份提案。')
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
              (await loadAuthorizedRecordFlowSnapshot(tx, { purpose })).snap,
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
          return { kind: 'bank' as const, issued: await issueBank(tx, { requestId: input.requestId, questionRefs: refs, deletionWatermark: watermark }) };
        }
        if (verificationConfigured || !authoring?.savePaper || inspected.some(item => !item || !(item.public.status === 'release_ready' || item.public.practiceReady))) {
          throw requestError(409, '请重新选择当前获准且已独立验收的固定题版。');
        }
        const read = teachingRead(tx);
        const { snap } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose });
        const linkConceptMap = new Map<string, FactId[]>();
        for (const link of conceptLinksFromSnap(snap)) {
          const list = linkConceptMap.get(link.questionId) ?? [];
          if (!list.includes(link.conceptId)) list.push(link.conceptId);
          linkConceptMap.set(link.questionId, list);
        }
        const questions = await Promise.all(refs.map(async ref => {
          const asset = tryParseQuestion(await read.fact(ref.id, { mode: 'pinned', rev: ref.rev }));
          if (!asset) throw requestError(409, '题目当前不可读取。');
          const sharedMaterials = await resolveQuestionSharedMaterials(read, asset);
          const { answer, rubric, equivalentAnswers, kcIds } = questionContractHints(asset);
          const conceptIds = [...new Set([...(linkConceptMap.get(ref.id) ?? []), ...kcIds])].filter(cid => ulidExact.test(cid));
          const shared = {
            prompt: questionPrompt(asset), sourceQuestionRef: { id: ref.id, rev: ref.rev },
            ...(sharedMaterials.length ? { sharedMaterials } : {}), ...(conceptIds.length ? { conceptIds } : {}),
          };
          if (equivalentAnswers.length && !rubric) return { kind: 'exact' as const, answers: [...new Set(equivalentAnswers)], ...shared };
          if (answer && !rubric) return { kind: 'exact' as const, answers: [answer], ...shared };
          return {
            kind: 'rubric' as const,
            rubric: [answer && `参考答案：${answer}`, rubric].filter(Boolean).join('\n') || '请独立完成并结合解析核对。',
            ...(answer ? { explanation: answer } : {}), ...shared,
          };
        }));
        return { kind: 'unverified' as const, questions };
      });
      if (outcome.kind === 'bank') return outcome.issued;
      const saved = await authoring!.savePaper!({
        requestId: stableId('iqdb-unverified-paper', input.requestId),
        materialId: null,
        title: '题库自编练习（未核验）',
        questions: outcome.questions,
      });
      return { id: factId(saved.id), verificationStatus: 'unverified_ai' as const };
    },

    setTeaching: async (id: string, raw: Record<string, unknown>) => {
      if (!exec) throw requestError(503, '当前服务不支持题库教学授权。');
      const { questionId, requestId, expectedRev, allowed, includeSourceMaterial } = validated(() =>
        parseSetQuestionTeachingInput(id, raw),
      );
      try {
        return await host.lockedCommand(
          modules,
          hooks!,
          async (tx, lockedExec) => {
            const read = host.read(tx, 'storage');
            const question = await read.fact(questionId, { mode: 'following' });
            if (question.type !== assetType || question.ref.rev !== expectedRev) throw requestError(409, '题目基版已变化，请刷新后再试。');
            const metadata = await read.fact(await questionMetaDraftId(question.ref), { mode: 'following' });
            const shared = allowed && includeSourceMaterial ? await intakeSharedParentSources(read, question) : undefined;
            const materialIds = new Set([...questionSourceMaterialIds(question, metadata), ...(shared ? [shared.material.ref.id] : [])]);
            const sources = await Promise.all(
              [...materialIds].map(async materialId => {
                const material = await read.fact(materialId, { mode: 'following' });
                const intakeId = (await host.readOrNull(tx, 'storage', intakeIdFor(materialId), { mode: 'following' }))?.ref.id;
                return {
                  id: materialId, rev: material.ref.rev, ...(intakeId ? { intakeId } : {}),
                  teaching: hasTeaching(material.purpose),
                };
              }),
            );
            const pending = allowed && includeSourceMaterial ? sources.filter(s => !s.teaching) : [];
            if (pending.length && !(activity && capture))
              throw requestError(409, '题目来源未授权教学用途，请先开放对应来源材料的教学权限。');
            const run = (type: string, cmdKey: string, input: Json) =>
              lockedExec({ learner: tx.learner, actor: 'learner', purpose: 'storage', type, id: commandId(cmdKey), input });
            for (const s of pending) {
              await run(setWorkspaceTeachingCommand, stableId('iqdb-question-source-teaching', questionId, s.id, requestId), {
                id: s.id, expectedRev: s.rev, enabled: true, ...(s.intakeId ? { intakeId: s.intakeId } : {}),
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
              questionRev = await refresh(questionId, questionRev);
            }
            const receipt = await execute('content.setQuestionTeaching', questionId, questionRev, allowed);
            const rev = receipt.wrote.find(w => w.id === questionId)?.rev ?? questionRev;
            if (shared) {
              const edgeIds = await listIntakeQuestionEdgeIds(tx, [questionId, shared.parent.ref.id]);
              for (const step of edgeIds.length ? intakeGraphSteps : []) {
                await run(syncIntakeQuestionGraphCommand, stableId('iqdb-intake-graph', questionId, requestId, step), {
                  id: questionId, expectedRev: rev, edgeIds, step,
                });
              }
            }
            return {
              id: questionId, rev, teachingAuthorized: allowed,
              changed: receipt.wrote.length > 0 || questionRev !== expectedRev,
              sourceMaterialAuthorized: sources.every(s => s.teaching || pending.some(p => p.id === s.id)),
            };
          },
          cross,
        );
      } catch (error) {
        const mapped = classifySetQuestionTeachingError(error, {
          notFound: isFactNotFound(error), deniedReason: isFactReadDenied(error) ? error.reason : undefined,
        });
        if (mapped) throw requestError(mapped.status, mapped.message);
        throw error;
      }
    },

    author: async (raw: Record<string, unknown>, signal?: AbortSignal) => {
      if (!exec) throw requestError(503, '当前服务不支持题库自主命题。');
      const requestId = clientRequest(raw.requestId);
      const { mode, count, format } = raw;
      if (mode !== 'concept_gap' && mode !== 'mistake_variant') throw requestError(400, '出题模式无效。');
      const optId = (v: unknown, msg: string) => {
        if (v === undefined) return undefined;
        if (typeof v !== 'string' || !ulidExact.test(v)) throw requestError(400, msg);
        return factId(v);
      };
      const [conceptId, sourceQuestionId, attemptId] = [
        optId(raw.conceptId, '知识点标识无效。'),
        optId(raw.sourceQuestionId, '原题标识无效。'),
        optId(raw.attemptId, '作答标识无效。'),
      ];
      if (count !== undefined && (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 3))
        throw requestError(400, '出题数量须为 1 到 3。');
      if (format !== undefined && format !== 'text' && format !== 'interactive' && format !== 'auto')
        throw requestError(400, '题型格式无效。');
      const issuePaper = raw.issuePaper === true;

      const resolution = (await resolveAuthorizedProvider({ task: 'authoring', loadProvider: authoring?.loadProvider }))!;
      const prepared = await host.snapshot(async tx => {
        const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose, maySend: resolution.maySend });
        const context = buildConceptAuthoringContext(
          {
            mode, ...(conceptId ? { conceptId } : {}),
            ...(sourceQuestionId ? { sourceQuestionId } : {}), ...(attemptId ? { attemptId } : {}),
          },
          snap,
        );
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
          const interactive = Boolean(asset?.blocks.some(b => b.body.kind === 'interaction'));
          const formatOk = format === 'text' ? !interactive : format !== 'interactive' || interactive;
          if (cand && asset && questionPrompt(asset).trim() && formatOk) {
            return { kind: 'pool' as const, id: cand.ref.id, rev: cand.ref.rev, asset, interactive };
          }
        }
        if (!context.hasSufficientBasis) throw requestError(404, '当前还没有足够的学习资料或原题记录作为出题依据。', 'no_sufficient_basis');
        if (mode === 'mistake_variant' && !context.sourceQuestion?.prompt?.trim())
          throw requestError(400, '缺少原题题干，无法生成变式。', 'invalid_input');
        const witnesses = authoringWitnesses(snapshots, [
          ...context.witnessFactIds,
          ...(context.concept ? [context.concept.id] : []),
          ...(context.sourceQuestion ? [context.sourceQuestion.id] : []),
          ...context.sourceSnippets.map(s => s.id),
          ...context.mistakes.map(m => m.attemptId),
        ]);
        return { kind: 'ai' as const, context, witnesses, snapshots };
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

      const authored = await runConfirmedEndpointEffect(
        db,
        {
          scope: 'iqdb-author', requestId, facts: prepared.snapshots, maySend: resolution.maySend, purpose, signal,
          input: {
            mode, ...(conceptId ? { conceptId } : {}), ...(sourceQuestionId ? { sourceQuestionId } : {}),
            ...(attemptId ? { attemptId } : {}), ...(count ? { count } : {}), ...(format ? { format } : {}),
            ...(issuePaper ? { issuePaper } : {}), provider: resolution.provider.model,
          } as Json,
          missing: () => new Error('出题模型未给出确定回执。'),
        },
        providerEffectId =>
          authorFn(prepared.context, {
            mode, ...(count !== undefined ? { count } : {}), ...(format !== undefined ? { format } : {}),
            provider: resolution.provider, requestId: providerEffectId, verify: true,
            ...(signal ? { signal } : {}), ...(authoring?.pythonVerifier ? { pythonVerifier: authoring.pythonVerifier } : {}),
          }),
      );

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
      const built = await buildAuthoredQuestionCommands({
        learner: host.scope.learner, requestId, mode, witnesses,
        existingQuestionPrompts: context.existingQuestionPrompts, purpose,
        drafts: authored.questions.map(q => ({ ...q, sourceIds: q.sourceIds.filter(isBasis) })),
        conceptIds: [...new Set([...(context.concept ? [context.concept.id] : []), ...(context.sourceQuestion?.conceptIds ?? [])])],
        ...(context.sourceQuestion ? { sourceQuestionId: context.sourceQuestion.id } : {}),
        ...((context.sourceQuestion?.attemptId ?? context.mistakes[0]?.attemptId)
          ? { mistakeWitnessId: context.sourceQuestion?.attemptId ?? context.mistakes[0]!.attemptId }
          : {}),
      }).catch(rethrowEndpointError);
      const verifiedIds = new Set(
        built.questions.filter(q => authored.questions[q.draftIndex]?.verification?.status === 'verified').map(q => q.id),
      );
      const savedAssets: { id: FactId; rev: number; asset: QuestionAsset }[] = [];
      for (const cmd of built.commands) {
        const receipt = await exec({
          actor: 'companion', purpose, type: cmd.type,
          id: commandId(stableId('iqdb-author', requestId, cmd.key)), input: cmd.input,
        });
        if (cmd.type === 'content.saveQuestion' && verifiedIds.has(factId(String(cmd.input.id)))) {
          const qId = factId(String(cmd.input.id));
          savedAssets.push({
            id: qId, rev: receipt.wrote.find(w => w.id === qId)?.rev ?? 1, asset: parseAsset(cmd.input.asset) as QuestionAsset,
          });
        }
      }
      let paper: { paperId?: string; paperHref?: string } = {};
      if (issuePaper && savedAssets.length) {
        if (savedAssets.some(i => i.asset.blocks.some(b => b.body.kind === 'interaction') || i.asset.assessment_contract !== undefined)) {
          paper = await issueBankRefs(requestId, savedAssets.map(i => ({ id: i.id, rev: i.rev as Revision })));
        } else if (authoring?.savePaper) {
          const questions = await host.snapshot(tx =>
            Promise.all(
              savedAssets.map(async i => {
                const sol = questionSolutionFields(i.asset);
                const rubric = [sol.answer && `参考答案：${sol.answer}`, sol.rubric].filter(Boolean).join('\n') || '请独立完成并核对解析。';
                const sharedMaterials = await resolveQuestionSharedMaterials(host.read(tx, purpose), i.asset);
                if (i.asset.blocks.some(b => b.body.kind === 'sharedMaterial') && !sharedMaterials.length)
                  throw requestError(409, '组合题的共用题干暂不可读取。');
                return {
                  kind: 'rubric' as const, prompt: questionPrompt(i.asset), rubric,
                  ...(sharedMaterials.length ? { sharedMaterials } : {}),
                };
              }),
            ),
          );
          const saved = await authoring.savePaper({
            requestId: stableId('iqdb-author-paper', requestId), materialId: null,
            title: (context.topic ? `${context.topic}巩固练习` : '针对性巩固练习').slice(0, 120),
            questions,
          });
          paper = { paperId: saved.id, paperHref: paperHref(saved.id) };
        }
      }
      return {
        source: 'ai_authored' as const,
        ...(examSpec
          ? { examSpec: { region: examSpec.region, examType: examSpec.examType, subject: examSpec.subject, status: examSpec.status } }
          : {}),
        questions: built.questions.map(({ draftIndex, ...q }) => {
          const m = authored.questions[draftIndex];
          return {
            ...q, href: recordHref(q.id),
            ...(m?.format ? { format: m.format } : {}), ...(m?.verification ? { verification: m.verification } : {}),
          };
        }),
        ...paper,
      };
    },
  };
}

const verificationPolicy: CandidatePolicy = { slot: { type: questionVerificationType }, deriver: verificationDeriver.name, purpose };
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

export function readCurrentQuestionVerification(tx: ReadTransaction): ReadContext['slot'] {
  return async <Value>(slot: Parameters<ReadContext['slot']>[0], { mode }: Parameters<ReadContext['slot']>[1]) => {
    if (mode !== 'following' || slot.type !== questionVerificationType || slot.learner !== tx.learner)
      throw new FactNotFoundError('核验槽不可用。');
    const outcome = await readCurrentSlotOutcome<Value>(tx, slot, verificationPolicy.deriver, purpose);
    if (!outcome) throw new FactNotFoundError('需要当前有效的独立核验。');
    return outcome;
  };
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
  const snapshot = await gatherSnapshot(db, scope, async ctx => {
    if ((await readQuestionState(ctx.read, version.id)).state.recheck !== version.recheck)
      throw new FactNotFoundError('题目复验代次已变。');
    const plan = await gatherQuestionVerification(ctx, version);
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
  await submitCandidate(db, ref, verificationPolicy, sealed.id, settleQuestionVerification(sealed, receipts), verificationPropagation);
}

type BankListEntry = {
  readonly id: string; readonly rev: Revision; readonly title: string;
  readonly prompt: string; readonly status: string; readonly teachingAuthorized: boolean;
  readonly practiceReady?: boolean; readonly verificationStatus?: string;
};
type BankStructureWire = {
  readonly summary: string; readonly prompt: string; readonly material: QuestionStructure['sharedMaterial'];
  readonly blocks: readonly QuestionStructure['blocks'][number][];
  readonly parts: readonly {
    readonly id: string; readonly rev: number; readonly label: string; readonly order: number;
    readonly title: string; readonly prompt: string;
    readonly blocks: readonly QuestionStructure['blocks'][number][]; readonly status?: string;
  }[];
};
type ProjectedBankEntry = BankListEntry & {
  readonly compound: {
    readonly key: string; readonly partCount: number;
    readonly practiceRefs: readonly { readonly id: string; readonly rev: Revision }[]; readonly readyCount: number;
  } | null;
  readonly structure: BankStructureWire | null;
  readonly partOf: { readonly id: string; readonly rev: Revision; readonly order: number } | null;
};
type AuthorizedAssetReader = (id: string, rev: Revision) => Promise<QuestionAsset | null>;

async function loadPartOfLinks(tx: ReadTransaction, ids: readonly string[]) {
  const idSet = new Set(ids);
  const rows = ids.length ? await listLiveFactRows(tx, { types: [knowledgeEdgeType], purpose: 'teaching', order: 'id' }) : [];
  const links = new Map<string, { id: FactId; edge: ReturnType<typeof parseKnowledgeEdge> }>();
  for (const row of rows) {
    const raw = rec(row.data);
    if (raw.kind !== 'part_of' || !idSet.has(String(rec(rec(raw.from).sourceUse).id ?? ''))) continue;
    const edge = tryParseEdge(row.data);
    if (
      edge?.kind === 'part_of' && edge.from.kind === 'question' &&
      edge.to.kind === 'question' && edge.from.sourceUse.id !== edge.to.sourceUse.id
    ) {
      links.set(`${edge.from.sourceUse.id}:${edge.from.sourceUse.rev}`, { id: row.id, edge });
    }
  }
  return links;
}

export async function workbookPartEdges(tx: ReadTransaction, ids: readonly string[]) {
  return Object.fromEntries([...(await loadPartOfLinks(tx, ids))].map(([k, link]) => [k, link.id]));
}

function sharedMaterialParent(asset: QuestionAsset, learner: string): { readonly id: FactId; readonly rev: Revision } | null {
  for (const block of publicQuestionBlocks(asset)) {
    if (block.body.kind !== 'sharedMaterial' || block.body.source.type !== 'content.asset') continue;
    const { fact } = block.body.source;
    if (fact.learner === learner && fact.id && fact.rev) return { id: factId(fact.id), rev: fact.rev };
  }
  return null;
}

function teachingAssetReader(tx: ReadTransaction): AuthorizedAssetReader {
  const read = teachingRead(tx);
  return async (id, rev) => {
    try {
      return tryParseQuestion(await read.fact(factId(id), { mode: 'pinned', rev }));
    } catch {
      return null;
    }
  };
}

const toStructureWire = (s: QuestionStructure): BankStructureWire => ({
  summary: backgroundSummary(s), prompt: s.prompt, material: s.sharedMaterial, blocks: s.blocks,
  parts: s.parts.map(({ status, ...part }) => ({ ...part, ...(status ? { status } : {}) })),
});

export async function projectQuestionBankStructure(
  tx: ReadTransaction,
  entries: readonly BankListEntry[],
  options: { readonly readAsset?: AuthorizedAssetReader } = {},
): Promise<{ readonly rows: readonly ProjectedBankEntry[]; readonly groupedIds: ReadonlySet<string> }> {
  if (!entries.length) return { rows: [], groupedIds: new Set() };
  const read = options.readAsset ?? teachingAssetReader(tx);
  const sources = teachingRead(tx);
  const [assets, structures, allowed] = [
    new Map<string, QuestionAsset>(), new Map<string, QuestionStructure>(), new Map<string, Revision>(),
  ];
  const authorized = entries.filter(e => e.teachingAuthorized);
  const partLinks = await loadPartOfLinks(tx, authorized.map(e => e.id));
  for (const entry of authorized) {
    const asset = await read(factId(entry.id), entry.rev).catch(() => null);
    if (!asset) continue;
    try {
      const ref = { id: factId(entry.id), rev: entry.rev };
      const slots = asset.response_schema && asset.assessment_contract && asset.blocks.some(b => b.body.kind === 'interaction')
        ? freezeQuestionAssessment(asset, ref).items[0]?.slots
        : undefined;
      const projected = await projectQuestionBlocks(sources, asset, slots, ref, true);
      if (projected.kind === 'blocked') continue;
      structures.set(entry.id, buildQuestionStructure({ asset, blocks: projected.blocks }));
    } catch {
      continue;
    }
    assets.set(entry.id, asset);
    allowed.set(entry.id, entry.rev);
  }
  const edgeByPart = new Map<string, { readonly id: FactId; readonly rev: Revision; readonly order: number }>();
  const restricted = new Set<string>();
  for (const { edge, id } of partLinks.values()) {
    const [child, parent] = [edge.from.sourceUse, edge.to.sourceUse];
    if (allowed.get(child.id) !== child.rev) continue;
    if (!sharedMaterialParent(assets.get(child.id)!, tx.learner)) restricted.add(child.id);
    if (allowed.get(parent.id) !== parent.rev) continue;
    try {
      await readQuestionPartMaterial(sources, child, (await sources.fact(id, { mode: 'following' })).ref);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      continue;
    }
    restricted.delete(child.id);
    edgeByPart.set(child.id, { id: parent.id, rev: parent.rev, order: partOrderFromScope(edge.scope) ?? Number.MAX_SAFE_INTEGER });
  }
  const grouped = groupQuestionBank(
    entries.map((entry): StructureBankRow => {
      const [edge, asset, structure] = [edgeByPart.get(entry.id), assets.get(entry.id), structures.get(entry.id) ?? null];
      const parent = asset ? sharedMaterialParent(asset, tx.learner) : null;
      const shared = parent && parent.id !== entry.id && allowed.get(parent.id) === parent.rev ? parent : null;
      return {
        id: entry.id, rev: entry.rev, status: restricted.has(entry.id) ? 'restricted' : entry.status,
        title: structure?.title || entry.title, prompt: structure?.prompt || entry.prompt,
        structure, partOf: edge && (!parent || shared?.id === edge.id) ? edge : null, sharedMaterialParent: shared,
      };
    }),
  );
  const originals = new Map(entries.map(e => [e.id, e]));
  const compoundByParent = new Map(
    grouped.groups.map(group => {
      const practiceRefs = group.parts
        .filter(p => p.status === 'release_ready' || originals.get(p.id)?.practiceReady === true)
        .map(p => ({ id: p.id, rev: p.rev }));
      return [
        group.parent.id,
        { key: `${group.parent.id}:${group.parent.rev}`, partCount: group.parts.length, practiceRefs, readyCount: practiceRefs.length },
      ] as const;
    }),
  );
  return {
    rows: grouped.rows.map(
      (row): ProjectedBankEntry => ({
        ...originals.get(row.id)!,
        ...(restricted.has(row.id) ? { status: 'restricted' } : {}),
        title: row.title, prompt: row.prompt, partOf: row.partOf,
        compound: compoundByParent.get(row.id) ?? null,
        structure: row.structure ? toStructureWire(row.structure) : null,
      }),
    ),
    groupedIds: grouped.groupedIds,
  };
}
