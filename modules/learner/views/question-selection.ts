import type { CanonicalEvidenceSliceV1, CriterionObservationV2, EvidenceEventV1, EvidenceEventV2 } from '@mangekyo/kernel';
import { cognitiveRebuttal } from '../facts/cognition/rebuttal.ts';
import { questionFamilyIndex } from '@mangekyo/module-content/views/archetype-folding';
import { addSetValue, getOrInit } from '@mangekyo/module-content/views/content-guard';
import { crisisScopeFromSnap, FLOW_FACT_TYPES, type FlowGraphSnapshot } from './record-flow.ts';
import type { SliceOmission } from './evidence-refs.ts';
import { evidenceTime } from './memory-evidence.ts';
import {
  cognitiveRebuttalType, eventAttributionStatus, eventKcOutcome, eventKcPartialScore, formalItemCriteriaV2,
  projectCognitiveRebuttalsIntoEvents, type CognitiveRebuttalRecord,
} from './evidence-slice-v2.ts';
import type { CognitionRankedProbe } from './retention.ts';
import {
  arr, canonicalErrorStage, compareId, ERROR_STAGE_ORDER, extractReleaseCriteriaByItem, formatErrorStageLabel,
  isCrisisAttemptData, num as finite, parseTickOptional as parseTick, rec, resolvePaperItemSourceMap,
  str, ULID_RE, uniqueSorted, type ErrorStage,
} from './mastery.ts';

type Novelty = 'same' | 'isomorphic' | 'transfer';
type SemanticDims = { readonly representation?: string; readonly context?: string; readonly method?: string };
type WidenedOutcome<T> = T extends unknown
  ? Omit<T, 'outcome'> & {
      readonly outcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
      readonly fact_ref?: EvidenceEventV2['fact_ref']; readonly item_id?: string;
      readonly criteria?: readonly CriterionObservationV2[];
      readonly attribution_status?: EvidenceEventV2['attribution_status'];
    }
  : never;

export type LearnerEvidenceEvent = WidenedOutcome<EvidenceEventV1>;
export type LearnerEvidenceSliceV1 = Omit<CanonicalEvidenceSliceV1, 'events' | 'omissions'> & {
  readonly events: readonly LearnerEvidenceEvent[]; readonly omissions?: readonly SliceOmission[];
};
export type QuestionSelectionRequest = {
  readonly need?: string; readonly coverage?: readonly string[]; readonly conceptIds?: readonly string[];
  readonly durationMinutes?: number; readonly targetNovelty?: Novelty;
  readonly errorStageFocus?: readonly string[]; readonly excludeQuestionIds?: readonly string[]; readonly maxCandidates?: number;
};
export type SelectionBankQuestion = {
  readonly id: string; readonly rev: number; readonly title: string; readonly prompt: string;
  readonly status?: string; readonly conceptIds?: readonly string[]; readonly estMin?: number; readonly novelty?: Novelty;
};
export type SelectionQuestionMeta = SemanticDims & {
  readonly tags?: readonly {
    readonly kind: 'target_skill' | 'prerequisite' | 'optional_method' | 'discriminator';
    readonly term: string; readonly scope?: string;
  }[];
  readonly solutions?: readonly { readonly method: string }[]; readonly estimatedMinutes?: number;
};
export type RecalledSelectionCandidate = SemanticDims & {
  readonly id: string; readonly rev: number; readonly title: string; readonly prompt: string;
  readonly conceptIds: readonly string[]; readonly novelty: Novelty; readonly estMin: number;
  readonly semanticScore: number; readonly matchReasons: readonly string[];
};
export type ExposureLockReason = 'attempted' | 'posttest' | 'help_exposed' | 'variant_spoiled' | 'explicit_exclude';
export type ExposureLock = {
  readonly questionId: string; readonly reason: ExposureLockReason; readonly reasonLabel: string; readonly spoiledBy?: string;
};
export type UnifiedExposureLockResult = {
  readonly locks: readonly ExposureLock[]; readonly lockIds: readonly string[]; readonly lockById: ReadonlyMap<string, ExposureLock>;
};
export type SelectionProbeSource =
  | { readonly method_version: string; readonly ranked_probes: readonly CognitionRankedProbe[] }
  | { readonly kind: 'unavailable'; readonly reason: string };
export type SelectedQuestionPlanItem = SemanticDims & {
  readonly id: string; readonly ref: string; readonly rev: number; readonly title: string; readonly prompt: string;
  readonly estMin: number; readonly infoGain: number | null;
  readonly reasonCode: 'probe-unknown' | 'reduce-uncertainty' | 'semantic-fallback';
  readonly reasonLabel: string; readonly uncertainty: null;
  readonly coveredConcepts: readonly string[]; readonly conceptIds: readonly string[];
  readonly novelty: Novelty; readonly score: number; readonly semanticScore: number; readonly matchReasons: readonly string[];
};
export type EliminatedQuestionPlanItem = {
  readonly id: string; readonly rev: number; readonly title: string;
  readonly reasonCode:
    | 'exposed_attempted' | 'exposed_posttest' | 'exposed_help' | 'variant_spoiled' | 'explicit_exclude'
    | 'unmapped_concepts' | 'over_budget' | 'low_info_gain' | 'duplicate_coverage';
  readonly reasonLabel: string; readonly detail: string;
  readonly estMin?: number; readonly infoGain?: number | null; readonly exposedBy?: string; readonly conceptIds: readonly string[];
};
export type SelectionCoverageStatus = 'covered_high_gain' | 'covered_low_evidence' | 'uncovered_all_exposed' | 'uncovered_no_question';
export type SelectionCoverageReportEntry = {
  readonly target: string; readonly conceptId?: string; readonly kind: 'concept' | 'coverage'; readonly label: string;
  readonly status: SelectionCoverageStatus; readonly statusLabel: string;
  readonly matchedQuestionIds: readonly string[]; readonly selectedQuestionIds: readonly string[]; readonly detail: string;
};
export type SelectionGapKind =
  | 'zero_question_concept' | 'all_exposed_need_variant' | 'error_stage_unaddressed' | 'budget_shortfall' | 'deriver_unavailable';
export type SelectionGap = {
  readonly kind: SelectionGapKind; readonly detail: string; readonly target?: string; readonly conceptId?: string;
  readonly suggestedAction?: 'author_concept_gap' | 'author_mistake_variant'; readonly errorStage?: string;
};
export type QuestionSelectionPlan = {
  readonly selected: readonly SelectedQuestionPlanItem[]; readonly eliminated: readonly EliminatedQuestionPlanItem[];
  readonly estimatedMinutes: number; readonly coverageReport: readonly SelectionCoverageReportEntry[];
  readonly gaps: readonly SelectionGap[];
  readonly deriverStatus:
    | { readonly kind: 'ok'; readonly methodVersion: string }
    | { readonly kind: 'unavailable'; readonly reason: string };
  readonly exposureLockCount: number;
  readonly revalidation?: {
    readonly candidateRevs: Readonly<Record<string, number>>;
    readonly exposedByTarget: Readonly<Record<string, readonly { readonly id: string; readonly rev: number }[]>>;
  };
};

type SpoilsNext = 'none' | 'former' | 'latter' | 'both' | 'unknown';
type RawVariantEdge = { readonly fromId: string; readonly toId: string; readonly spoilsNext: SpoilsNext };

const FLOW_FACT_TYPE_SET = new Set<string>(FLOW_FACT_TYPES);
const EXPOSED_ELIM = new Set<EliminatedQuestionPlanItem['reasonCode']>(['exposed_attempted', 'exposed_posttest', 'exposed_help', 'variant_spoiled']);
const VALID_STAGES = new Set<string>(ERROR_STAGE_ORDER);
const VALID_HELP = new Set(['independent', 'hinted', 'hint_l1', 'hint_l2', 'solution_seen']);
const witnessedHelp = (level: string): level is Exclude<EvidenceEventV1['help_level'], 'unknown'> => VALID_HELP.has(level);
const SPOIL_MASK: Readonly<Record<SpoilsNext, number>> = { none: 0, latter: 1, former: 2, both: 3, unknown: 3 };
const WEAKNESS_BY_LEVEL: Readonly<Record<string, number>> = { unknown: 0.15, fragile: 0.3, developing: 0.18 };
const TAG_META = {
  target_skill: { weight: 1.2, reason: '语义标签命中目标技能' },
  prerequisite: { weight: 0.55, reason: '语义标签命中先修能力' },
  optional_method: { weight: 0.5, reason: '语义标签命中可选解法' },
  discriminator: { weight: 0.8, reason: '语义标签命中辨别条件' },
} as const;
const LOCK_META: Readonly<
  Record<ExposureLockReason, { readonly label: string; readonly rank: number; readonly elim: EliminatedQuestionPlanItem['reasonCode'] }>
> = {
  explicit_exclude: { label: '本次已排除', rank: 0, elim: 'explicit_exclude' },
  attempted: { label: '已作答曝光', rank: 1, elim: 'exposed_attempted' },
  posttest: { label: '复测已曝光', rank: 2, elim: 'exposed_posttest' },
  variant_spoiled: { label: '同族题解法已剧透', rank: 3, elim: 'variant_spoiled' },
  help_exposed: { label: '已看提示或解析', rank: 4, elim: 'exposed_help' },
};
const COVERED_COPY = {
  high: { status: 'covered_high_gain' as const, statusLabel: '已覆盖（高信息增益）', detail: '已选题能够以较高信息增益检验该目标。' },
  low: {
    status: 'covered_low_evidence' as const,
    statusLabel: '已覆盖（待补强证据）',
    detail: '已选题覆盖该目标，但证据强度或增益仍待补强。',
  },
  none: { status: 'uncovered_no_question' as const, statusLabel: '题库暂无对应题，建议补缺', detail: '题库中暂无可用于该目标的候选题。' },
};

const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const round = (value: number) => Math.round(value * 1000) / 1000;
const referencedFact = (snap: FlowGraphSnapshot, id?: string) => id ? snap.factsById.get(id) : undefined;
const estimateMinutes = (explicit: number | null, length: number) =>
  explicit !== null && explicit > 0 ? explicit : length < 120 ? 3 : length <= 320 ? 5 : 7;
const semanticDims = ({ representation, context, method }: SemanticDims) => ({
  ...(representation ? { representation } : {}), ...(context ? { context } : {}), ...(method ? { method } : {}),
});
const tokenIncludes = (haystack: string, needle: string) => Boolean(needle) && haystack.includes(needle);
const conceptTitle = (snap: FlowGraphSnapshot | undefined, conceptId: string) =>
  str(rec(snap?.factsById.get(conceptId)?.data).title) || str(rec(snap?.factsById.get(conceptId)?.data).canonicalName);
const normalizeSpoils = (value: unknown): SpoilsNext => {
  const raw = str(value);
  return raw === 'none' || raw === 'former' || raw === 'latter' || raw === 'both' ? raw : 'unknown';
};
const parseMs = (raw: string) => {
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

const edgeIds = (edge: Record<string, unknown>) =>
  [str(rec(rec(edge.from).sourceUse).id), str(rec(rec(edge.to).sourceUse).id)] as const;

function snapVariantEdges(snap: FlowGraphSnapshot | undefined): RawVariantEdge[] {
  const edges: RawVariantEdge[] = [];
  for (const fact of snap?.factsById.values() ?? []) {
    if (fact.type !== 'content.knowledgeEdge') continue;
    const data = rec(fact.data);
    if (str(data.kind) !== 'variant_of') continue;
    const [fromId, toId] = edgeIds(data);
    if (fromId && toId) edges.push({ fromId, toId, spoilsNext: normalizeSpoils(rec(data.variant).spoilsNext) });
  }
  return edges;
}

const snapHasQuestionFacts = (snap: FlowGraphSnapshot): boolean =>
  [...snap.factsById.values()].some(
    f => (f.type === 'content.asset' || f.type === 'activity.workspaceEntry') && str(rec(f.data).kind) === 'question',
  );

function isSnapQuestionAuthorized(snap: FlowGraphSnapshot, questionId: string, checkQuestions: boolean): boolean {
  const root = snap.factsById.get(questionId);
  if (!root) return !(ULID_RE.test(questionId) || checkQuestions);
  const visited = new Set<string>([questionId]);
  const queue = [root];
  while (queue.length) {
    for (const rawBasis of arr(rec(queue.shift()!.data).basis)) {
      const basis = rec(rawBasis);
      const basisId = str(basis.id);
      const basisType = str(basis.type);
      if (!basisId || !ULID_RE.test(basisId) || (basisType && !FLOW_FACT_TYPE_SET.has(basisType))) continue;
      const basisFact = snap.factsById.get(basisId);
      if (!basisFact) return false;
      if (!visited.has(basisId)) {
        if (visited.size - 1 >= 128) return false;
        visited.add(basisId);
        queue.push(basisFact);
      }
    }
  }
  return true;
}

function selectionQuestions(snap: FlowGraphSnapshot | undefined) {
  const byQ = new Map<string, Set<string>>();
  if (!snap) return { byQ, authorized: () => false };
  const decisions = new Map<string, boolean>();
  const checkQuestions = snapHasQuestionFacts(snap);
  const authorized = (id: string) => getOrInit(decisions, id, () => isSnapQuestionAuthorized(snap, id, checkQuestions));
  for (const fact of snap.factsById.values()) {
    if (fact.type !== 'content.knowledgeEdge') continue;
    const data = rec(fact.data);
    if (str(data.kind) !== 'targets_concept') continue;
    const [questionId, conceptId] = edgeIds(data);
    if (questionId && conceptId && snap.factsById.has(conceptId) && authorized(questionId)) {
      addSetValue(byQ, questionId, conceptId);
    }
  }
  return { byQ, authorized };
}

/** Four-dimension deterministic semantic recall over an authorized question bank snapshot. */
export function recallSelectionCandidates(
  request: QuestionSelectionRequest,
  input: {
    readonly snap?: FlowGraphSnapshot;
    readonly questions: readonly SelectionBankQuestion[];
    readonly questionMetas?: ReadonlyMap<string, SelectionQuestionMeta>;
  },
): readonly RecalledSelectionCandidate[] {
  const questions = input.questions.filter(q => q.status !== 'restricted');
  const ids = new Set(questions.map(q => q.id));
  const terms = uniqueSorted([str(request.need), ...(request.coverage ?? []).map(str)].filter(Boolean).map(normalize));
  const targetConcepts = uniqueSorted((request.conceptIds ?? []).map(str));
  const targetSet = new Set(targetConcepts);
  const tagTerms = [...terms, ...targetConcepts.map(id => normalize(conceptTitle(input.snap, id))).filter(Boolean)];
  const graphConceptIds = selectionQuestions(input.snap).byQ;
  const conceptOf = (q: SelectionBankQuestion) => uniqueSorted([...(q.conceptIds ?? []).map(str), ...(graphConceptIds.get(q.id) ?? [])]);

  const neighborIds = new Set<string>(
    targetConcepts.flatMap(t =>
      (input.snap?.neighborsById.get(t) ?? [])
        .filter(n => ['prereq_of', 'related_to', 'prerequisite', 'successor'].includes(n.relation))
        .map(n => n.targetId),
    ),
  );

  const scores = new Map<string, number>();
  const reasons = new Map<string, Set<string>>();
  const dimsById = new Map<string, SemanticDims>();
  const bump = (id: string, amount: number, reason: string) => {
    scores.set(id, (scores.get(id) ?? 0) + amount);
    addSetValue(reasons, id, reason);
  };
  const noExplicitTarget = terms.length === 0 && targetConcepts.length === 0;

  for (const q of questions) {
    const conceptIds = conceptOf(q);
    const directHits = conceptIds.filter(id => targetSet.has(id));
    if (directHits.length) bump(q.id, 1 + 0.15 * (directHits.length - 1), '直接命中目标概念');
    if (conceptIds.some(id => !targetSet.has(id) && neighborIds.has(id))) bump(q.id, 0.6, '关联目标概念先修或邻近知识点');

    const meta = input.questionMetas?.get(q.id);
    dimsById.set(q.id, semanticDims({
      representation: str(meta?.representation), context: str(meta?.context),
      method: str(meta?.method) || str(meta?.solutions?.[0]?.method),
    }));
    let metaScore = 0;
    for (const tag of meta?.tags?.length ? meta.tags : []) {
      const haystacks = [normalize(str(tag.term)), normalize(str(tag.scope))].filter(Boolean);
      if ((directHits.length && tag.kind === 'target_skill') || tagTerms.some(n => haystacks.some(h => h.includes(n) || n.includes(h)))) {
        metaScore += TAG_META[tag.kind].weight;
        addSetValue(reasons, q.id, TAG_META[tag.kind].reason);
      }
    }
    if (metaScore > 0) scores.set(q.id, (scores.get(q.id) ?? 0) + Math.min(1.6, metaScore));
    const titlePrompt = normalize(`${q.title}\n${q.prompt}`);
    const termHits = terms.filter(term => tokenIncludes(titlePrompt, term));
    if (termHits.length) bump(q.id, Math.min(0.9, 0.35 + 0.12 * (termHits.length - 1)), '题面自由词项命中');
    if (noExplicitTarget) {
      const weakness = conceptIds.reduce((best, id) => {
        const level = str(rec(rec(input.snap?.factsById.get(id)?.data).mastery).level);
        return Math.max(best, input.snap ? (WEAKNESS_BY_LEVEL[level] ?? 0.06) : 0);
      }, 0);
      bump(q.id, 0.1 + weakness + (graphConceptIds.has(q.id) ? 0.12 : 0), '题库候选（按图谱关联与薄弱度排序）');
    }
  }

  const directMatched = new Set(scores.keys());
  const recallVariant = (from: string, to: string) => {
    if (from !== to && directMatched.has(from) && ids.has(to)) bump(to, scores.has(to) ? 0.08 : 0.42, '同族安全变式题');
  };
  for (const { fromId, toId, spoilsNext } of snapVariantEdges(input.snap)) {
    const mask = SPOIL_MASK[spoilsNext];
    if (!(mask & 1)) recallVariant(fromId, toId);
    if (!(mask & 2)) recallVariant(toId, fromId);
  }

  const excluded = new Set((request.excludeQuestionIds ?? []).map(str).filter(Boolean));
  const limit = Math.max(1, Math.floor(finite(request.maxCandidates) ?? 64));
  return questions
    .filter(q => scores.has(q.id) && !excluded.has(q.id))
    .map(q => {
      const explicitMin = finite(input.questionMetas?.get(q.id)?.estimatedMinutes) ?? finite(q.estMin);
      const len = normalize(`${q.title}\n${q.prompt}`).length;
      const heldReasons = reasons.get(q.id) ?? new Set<string>();
      return {
        id: q.id,
        rev: q.rev,
        title: q.title,
        prompt: q.prompt,
        conceptIds: conceptOf(q),
        novelty: heldReasons.has('同族安全变式题') && q.novelty !== 'transfer' ? 'isomorphic' : (q.novelty ?? 'same'),
        estMin: estimateMinutes(explicitMin, len),
        semanticScore: round(clamp((scores.get(q.id) ?? 0) / 2.8, 0, 1)),
        matchReasons: [...heldReasons].sort(),
        ...(dimsById.get(q.id) ?? {}),
      } satisfies RecalledSelectionCandidate;
    })
    .sort((a, b) => b.semanticScore - a.semanticScore || compareId(a.id, b.id))
    .slice(0, limit);
}

/** Merge all real exposure channels and explicit exclusions into deterministic lock ids. */
export function buildUnifiedExposureLocks(input: {
  readonly snap?: FlowGraphSnapshot;
  readonly variantEdges?: readonly { readonly fromId: string; readonly toId: string; readonly spoilsNext?: SpoilsNext }[];
  readonly exposedQuestionIds?: ReadonlySet<string> | readonly string[];
  readonly sources?: {
    readonly attempted?: readonly string[];
    readonly posttest?: readonly string[];
    readonly helpExposed?: readonly string[];
    readonly explicitExclude?: readonly string[];
  };
}): UnifiedExposureLockResult {
  const locks = new Map<string, ExposureLock>();
  const putLock = (questionId: string, reason: ExposureLockReason, spoiledBy?: string) => {
    if (!questionId) return;
    const held = locks.get(questionId);
    if (held && LOCK_META[held.reason].rank <= LOCK_META[reason].rank) return;
    locks.set(questionId, { questionId, reason, reasonLabel: LOCK_META[reason].label, ...(spoiledBy ? { spoiledBy } : {}) });
  };

  const paperIds = new Set<string>();
  for (const fact of input.snap?.factsById.values() ?? []) {
    if (fact.type === 'activity.workbookAttempt') paperIds.add(str(rec(fact.data).paperId));
  }
  for (const id of paperIds) {
    const paper = rec(input.snap?.factsById.get(id)?.data);
    for (const item of arr(paper.questions)) putLock(str(rec(rec(item).sourceQuestionRef).id), 'attempted');
  }
  for (const id of input.exposedQuestionIds ?? []) putLock(str(id), 'attempted');
  for (const id of input.sources?.attempted ?? []) putLock(str(id), 'attempted');
  for (const id of (input.sources?.posttest ?? []).map(str)) putLock(id, 'posttest');
  for (const id of (input.sources?.helpExposed ?? []).map(str)) putLock(id, 'help_exposed');

  const adjacency = new Map<string, Set<string>>();
  for (const edge of [
    ...(input.variantEdges ?? []).map(e => ({ fromId: str(e.fromId), toId: str(e.toId), spoilsNext: normalizeSpoils(e.spoilsNext) })),
    ...snapVariantEdges(input.snap),
  ]) {
    if (!edge.fromId || !edge.toId || edge.fromId === edge.toId) continue;
    const mask = SPOIL_MASK[edge.spoilsNext];
    if (mask & 1) addSetValue(adjacency, edge.fromId, edge.toId);
    if (mask & 2) addSetValue(adjacency, edge.toId, edge.fromId);
  }

  const queue = [...locks.keys()].sort(compareId).map(id => ({ id, origin: id }));
  for (let head = 0; head < queue.length; head++) {
    const { id, origin } = queue[head]!;
    for (const next of adjacency.get(id) ?? []) {
      if (locks.has(next)) continue;
      putLock(next, 'variant_spoiled', origin);
      queue.push({ id: next, origin });
    }
  }
  for (const id of (input.sources?.explicitExclude ?? []).map(str)) putLock(id, 'explicit_exclude');

  const ordered = [...locks.values()].sort((a, b) => compareId(a.questionId, b.questionId));
  return { locks: ordered, lockIds: ordered.map(l => l.questionId), lockById: new Map(ordered.map(l => [l.questionId, l])) };
}

function buildQuestionFamilyLookup(snap: FlowGraphSnapshot | undefined): (questionId: string) => string {
  const { familyOf, link } = questionFamilyIndex();
  for (const fact of snap?.factsById.values() ?? []) {
    const data = rec(fact.data);
    if (fact.type === 'content.knowledgeEdge') {
      if (str(data.kind) !== 'variant_of') continue;
      const [from, to] = edgeIds(data);
      if (from && to) link(from, to);
      const tag = str(rec(data.variant).familyId);
      if (tag && (from || to)) link(from || to, `family:${tag}`);
      continue;
    }
    if (str(data.familyId)) link(fact.id, `family:${str(data.familyId)}`);
    for (const key of ['variantOf', 'variant_of']) {
      const target = str(data[key]) || str(rec(data[key]).id);
      if (target) link(fact.id, target);
    }
  }
  return familyOf;
}

const submissionTime = (data: Record<string, unknown>) => str(data.submittedAt) || str(data.occurredAt) || str(data.recordedAt);
const submissionPaperId = (data: Record<string, unknown>) => str(data.paperId) || str(rec(data.paper).id);

function exposurePaperLookup(snap: FlowGraphSnapshot) {
  const fallbacks = new Map<string, unknown[]>();
  for (const fact of snap.factsById.values()) {
    if (fact.type !== 'activity.retentionPosttestSubmission') continue;
    const data = rec(fact.data);
    const id = submissionPaperId(data);
    const questions = arr(rec(data.paper).questions);
    if (id && questions.length) fallbacks.set(id, questions);
  }
  const questionsFor = (id: string, paper = snap.factsById.get(id)) => {
    const questions = paper && arr(rec(paper.data).questions);
    return questions?.length ? questions : fallbacks.get(id) ?? questions;
  };
  return (id: string) => {
    if (!id) return { id, questions: [] };
    const fact = snap.factsById.get(id);
    const data = rec(fact?.data);
    const ref = fact?.type === 'activity.retentionPosttest' && !arr(data.questions).length ? str(rec(data.paper).id) : '';
    const nested = ref && questionsFor(ref);
    return nested ? { id: ref, questions: nested } : { id, questions: questionsFor(id, fact) ?? [] };
  };
}

function attemptedQuestions(data: Record<string, unknown>, resolvePaper: ReturnType<typeof exposurePaperLookup>) {
  const { id: paperId, questions } = resolvePaper(submissionPaperId(data));
  const focusIds = data.focusIds;
  const sourceByItem = new Map<string, string>();
  for (const raw of questions.length ? questions : arr(rec(data.paper).questions)) {
    const q = rec(raw);
    const item = str(q.id);
    if (!item || (Array.isArray(focusIds) && !focusIds.includes(item))) continue;
    const source = str(rec(q.sourceQuestionRef).id) || (paperId && `${paperId}#${item}`);
    if (source) sourceByItem.set(item, source);
  }
  const feedback = arr(data.feedback).map(rec);
  const answers = Object.entries(rec(data.answers));
  const attachments = Object.entries(rec(data.questionAttachments));
  if (!feedback.length && !answers.length && !attachments.length) return sourceByItem.values();
  const items = new Set([
    ...feedback.filter(row => str(row.result) !== 'unanswered').map(row => str(row.questionId)),
    ...answers.filter(([, v]) => typeof v === 'string' ? v.trim() : Array.isArray(v) ? v.length : v != null).map(([id]) => id),
    ...attachments.filter(([, files]) => arr(files).length).map(([id]) => id),
  ]);
  return [...items].map(item => sourceByItem.get(item)).filter(source => source !== undefined);
}

function helpQuestions(snap: FlowGraphSnapshot, data: Record<string, unknown>, lookup: (id: string, item: string) => string | undefined) {
  if (['prepared', 'offered', 'released'].includes(str(data.kind)) || str(data.phase) === 'permit') return [];
  const targets = [data.mount, data.target, rec(data.answer).target].map(rec);
  const activityIds = (target: Record<string, unknown>) => [str(target.activityId), str(rec(target.issuance).id)];
  const actIds = uniqueSorted(targets.flatMap(activityIds));
  const direct = [str(data.itemId), ...targets.map(target => str(rec(target.item).itemId))].filter(Boolean);
  const items = direct.length ? direct : actIds.map(id => str(rec(snap.factsById.get(id)?.data).itemId)).filter(Boolean);
  const resolved = new Set<string>();
  const resolveFor = (item: string, ids: readonly string[]) => {
    const mapped = ids.map(id => lookup(id, item)).filter(id => id !== undefined);
    if (mapped.length) for (const id of mapped) resolved.add(id);
    else if (snap.factsById.has(item)) resolved.add(item);
  };
  for (const item of new Set(items)) resolveFor(item, actIds);
  for (const entry of arr(data.alsoAppliesTo).map(rec)) {
    const item = str(entry.itemId);
    if (!item) continue;
    const ids = uniqueSorted(activityIds(entry));
    resolveFor(item, ids.length ? ids : actIds);
  }
  const contentId = str(rec(data.content).id);
  if (!resolved.size && contentId && snap.factsById.has(contentId)) resolved.add(contentId);
  return resolved;
}

function* snapPriorExposures(snap: FlowGraphSnapshot | undefined) {
  if (!snap) return;
  const scope = crisisScopeFromSnap(snap);
  const resolvePaper = exposurePaperLookup(snap);
  const resolveItem = (id: string, item: string) => {
    const paper = resolvePaper(id);
    const match = paper.questions.find(q => str(rec(q).id) === item);
    return match ? str(rec(rec(match).sourceQuestionRef).id) || `${paper.id}#${item}` : undefined;
  };
  for (const fact of snap.factsById.values()) {
    const data = rec(fact.data);
    const attempt = fact.type === 'activity.workbookAttempt' || fact.type === 'activity.retentionPosttestSubmission';
    const help = fact.type === 'activity.helpExposure';
    if (!attempt && !help && fact.type !== 'activity.recallSubmission') continue;
    if (attempt && isCrisisAttemptData(fact.id, data, scope, snap)) continue;
    const ms = parseMs(attempt ? submissionTime(data)
      : str(data.occurredAt) || str(data.submittedAt) || str(data.recordedAt) || (help ? str(data.displayedAt) : ''));
    const tick = parseTick(fact.createdTick);
    if (ms === null && tick === null) continue;
    if (attempt || help) {
      const ids = attempt ? attemptedQuestions(data, resolvePaper) : helpQuestions(snap, data, resolveItem);
      for (const questionId of ids) yield { questionId, ms, tick };
    } else {
      const item = str(data.itemId);
      if (item) yield { questionId: resolveItem(str(rec(data.issuance).id), item) || item, ms, tick };
    }
  }
}

/** Assign chronological `item_novelty` (`transfer` -> `isomorphic` -> `same`) over strictly earlier exposures. */
export function assignSelectionEventNovelty(
  rows: readonly { readonly questionId: string; readonly occurredAt: string; readonly recordedTick?: string }[],
  snap?: FlowGraphSnapshot,
): readonly Novelty[] {
  const familyOf = buildQuestionFamilyLookup(snap);
  // Event ties stay unseen. Snapshot exposures use ticks only when either instant is missing.
  type First = { event?: number; exposure?: number; tick?: bigint; undatedTick?: bigint };
  const questions = new Map<string, First>();
  const families = new Map<string, First>();
  const indexes = (id: string) => [
    getOrInit(questions, id, (): First => ({})), getOrInit(families, familyOf(id), (): First => ({})),
  ] as const;
  for (const { questionId, ms, tick } of snapPriorExposures(snap)) {
    for (const entry of indexes(questionId)) {
      if (ms !== null) entry.exposure = Math.min(ms, entry.exposure ?? Infinity);
      if (tick === null) continue;
      if (entry.tick === undefined || tick < entry.tick) entry.tick = tick;
      if (ms === null && (entry.undatedTick === undefined || tick < entry.undatedTick)) entry.undatedTick = tick;
    }
  }
  const events = rows.map(row => {
    const ms = parseMs(row.occurredAt);
    const [question, family] = indexes(row.questionId);
    for (const entry of [question, family]) entry.event = Math.min(ms ?? 0, entry.event ?? Infinity);
    return { question, family, ms, tick: parseTick(row.recordedTick) };
  });
  return events.map(({ question, family, ms, tick }) => {
    const earlier = (entry: First) => {
      const fallback = ms === null ? entry.tick : entry.undatedTick;
      return entry.event! < (ms ?? 0) || (ms !== null && (entry.exposure ?? Infinity) < ms) ||
        (tick !== null && fallback !== undefined && fallback < tick);
    };
    return earlier(question) ? 'same' : earlier(family) ? 'isomorphic' : 'transfer';
  });
}

function scoreNormOf(scoreText: string | undefined, row: Record<string, unknown>, assessmentOverridesVerdict: boolean): number | null {
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*\/\s*([0-9]+(?:\.[0-9]+)?)$/.exec((scoreText ?? '').trim());
  if (match) {
    const earned = Number(match[1]);
    const maximum = Number(match[2]);
    if (maximum > 0 && earned >= 0 && earned <= maximum) return earned / maximum;
  }
  if (assessmentOverridesVerdict) return null;
  const direct = finite(row.scoreNorm) ?? finite(row.score_norm) ?? finite(row.proportion);
  if (direct !== null && direct >= 0 && direct <= 1) return direct;
  const earned = finite(row.earned);
  const maximum = finite(row.maximum);
  return earned !== null && maximum !== null && maximum > 0 && earned >= 0 && earned <= maximum ? earned / maximum : null;
}

function* authorizedAttemptFeedback(snap: FlowGraphSnapshot, authorized: (id: string) => boolean, cutoff: number) {
  const scope = crisisScopeFromSnap(snap);
  for (const fact of snap.factsById.values()) {
    if (fact.type !== 'activity.workbookAttempt') continue;
    const data = rec(fact.data);
    if (isCrisisAttemptData(fact.id, data, scope, snap)) continue;
    const occurredAt = submissionTime(data);
    const occurredMs = evidenceTime(occurredAt);
    if (!Number.isFinite(occurredMs) || occurredMs > cutoff) continue;
    const paperId = str(data.paperId);
    const paperData = rec(referencedFact(snap, paperId)?.data ?? data.paper);
    const sourceByItem = resolvePaperItemSourceMap(snap, paperId, data.paper);
    const focusIds = data.focusIds;
    for (const rawRow of arr(data.feedback)) {
      const row = rec(rawRow);
      const itemId = str(row.questionId);
      if (Array.isArray(focusIds) && !focusIds.includes(itemId)) continue;
      const questionId = sourceByItem.get(itemId);
      if (!questionId || !authorized(questionId)) continue;
      yield { fact, data, paperData, row, itemId, questionId, occurredAt };
    }
  }
}

export type SelectionEvidenceAttempt = {
  readonly submission: { readonly id: string; readonly rev: number };
  readonly itemId?: string | undefined; readonly questionId: string;
  readonly basisRefs: readonly { readonly id: string; readonly type?: string | undefined }[];
  readonly occurredAt: string; readonly recordedTick?: string; readonly helpLevel: string; readonly conceptId: string;
  readonly outcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly scoreNorm?: number | undefined; readonly errorStage?: string | undefined;
  readonly criteria?: readonly CriterionObservationV2[] | undefined; readonly [key: string]: unknown;
};

export function selectionEvidenceRows(attempts: readonly SelectionEvidenceAttempt[], snap?: FlowGraphSnapshot) {
  const groups = Map.groupBy(attempts, row => `${row.submission.id}:${row.submission.rev}:${row.itemId ?? row.questionId}`);
  const grouped = [...groups.values()];
  const novelties = assignSelectionEventNovelty(
    grouped.map(([first]) => {
      const type = first!.basisRefs.find(r => r.id === first!.questionId)?.type ?? snap?.factsById.get(first!.questionId)?.type ?? '';
      const questionId = first!.itemId && (type === 'activity.workbookPaper' || type === 'activity.retentionPaper')
        ? `${first!.questionId}#${first!.itemId}`
        : first!.questionId;
      return { questionId, occurredAt: first!.occurredAt, ...(first!.recordedTick && { recordedTick: first!.recordedTick }) };
    }),
    snap,
  );
  const witnessedSubs = new Set(
    grouped.filter(([r]) => VALID_HELP.has(r!.helpLevel)).map(([r]) => `${r!.submission.id}:${r!.submission.rev}`),
  );
  const events: LearnerEvidenceEvent[] = [];
  const omissions = new Map<string, SliceOmission>();
  grouped.forEach((rows, index) => {
    const first = rows[0]!;
    const itemId = first.itemId ?? first.questionId;
    const subKey = `${first.submission.id}:${first.submission.rev}`;
    if (!rows.every(r => r.helpLevel === first.helpLevel) || !witnessedHelp(first.helpLevel)) {
      const omitItem = first.itemId ?? (witnessedSubs.has(subKey) ? first.questionId : undefined);
      omissions.set(`${subKey}:${omitItem ?? ''}`, {
        ref: { id: first.submission.id, rev: first.submission.rev },
        ...(omitItem ? { item_id: omitItem } : {}),
        reason: 'unwitnessed-independence',
      });
      return;
    }
    const concept_ids = uniqueSorted(rows.map(r => r.conceptId));
    const { outcome, criteria, errorStage } = first;
    events.push({
      ref: `${first.submission.id}#${itemId}`, rev: first.submission.rev,
      fact_ref: { id: first.submission.id, rev: first.submission.rev },
      item_id: itemId, occurred_at: first.occurredAt, concept_ids,
      item_novelty: novelties[index]!, help_level: first.helpLevel, outcome, claim_ids: [],
      ...(first.scoreNorm === undefined ? {} : { score_norm: first.scoreNorm }),
      ...((outcome === 'incorrect' || outcome === 'partial') && errorStage && VALID_STAGES.has(errorStage)
        ? { error_stage: errorStage as NonNullable<EvidenceEventV1['error_stage']> } : {}),
      ...(criteria?.length ? { criteria } : {}),
      attribution_status: eventAttributionStatus({ concept_ids, ...(criteria?.length ? { criteria } : {}) }),
    });
  });
  events.sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at) || compareId(a.ref, b.ref));
  return { events, omissions: [...omissions.values()] };
}

function selectionGrade(
  snap: FlowGraphSnapshot, row: Record<string, unknown>, assessment: ReturnType<FlowGraphSnapshot['assessmentsByKey']['get']>,
  release: Parameters<typeof formalItemCriteriaV2>[1],
) {
  const formal = assessment?.criteria?.length ? formalItemCriteriaV2(assessment.criteria, release) : undefined;
  const criteria = formal?.criteria.flatMap(c => {
    if (!c.kc_links.length) return [c];
    const kept = c.kc_links.filter(l => snap.factsById.has(l.kc_id));
    return kept.length ? [{ ...c, kc_links: kept }] : [];
  });
  // Only an originally unlinked rubric may fall back to question-level concepts.
  const concepts = formal?.criteria.some(c => c.kc_links.length) ? criteria?.flatMap(c => c.kc_links.map(l => l.kc_id)) : undefined;
  if (assessment?.hasFormalOutcomes && formal) return { ...formal, criteria, concepts };
  const reviewed = str(assessment?.verdict);
  const reported = str(row.result);
  const verdict = reviewed || reported;
  const outcome: SelectionEvidenceAttempt['outcome'] =
    verdict === 'correct' || verdict === 'incorrect' || verdict === 'partial' ? verdict : 'unknown';
  const scoreNorm = scoreNormOf(assessment?.scoreText, row, Boolean(reviewed) && reviewed !== reported);
  return { concepts, outcome, scoreNorm, errorStage: str(assessment?.errorStage) || str(row.errorStage), criteria: undefined };
}

function deriveEventsFromSnap(snap: FlowGraphSnapshot | undefined, asOfAt: string) {
  if (!snap) return { events: [] as LearnerEvidenceEvent[], omissions: [] as SliceOmission[] };
  const { byQ, authorized } = selectionQuestions(snap);
  const feedback = authorizedAttemptFeedback(snap, authorized, finite(Date.parse(asOfAt)) ?? Infinity);
  const releaseCache = new Map<Record<string, unknown>, ReturnType<typeof extractReleaseCriteriaByItem>>();
  const rows: SelectionEvidenceAttempt[] = [];

  for (const { fact, data, paperData, row, itemId, questionId, occurredAt } of feedback) {
    const release = getOrInit(releaseCache, paperData, () => extractReleaseCriteriaByItem(paperData));
    const grade = selectionGrade(snap, row, snap.assessmentsByKey.get(`${fact.id}:${itemId}`), release.get(itemId));
    const witness = snap.workbookEvidence?.get(`${fact.id}:${fact.rev}:${itemId}`);
    const helpLevel = snap.workbookEvidence ? witness?.helpLevel ?? 'unknown' : str(row.helpLevel) || str(data.helpLevel);
    for (const conceptId of uniqueSorted(grade.concepts ?? [...(byQ.get(questionId) ?? [])])) {
      if (witness && !witness.concepts.has(conceptId)) continue;
      rows.push({
        submission: { id: fact.id, rev: fact.rev }, basisRefs: [], itemId, questionId, occurredAt, conceptId, helpLevel,
        ...(fact.createdTick ? { recordedTick: fact.createdTick } : {}),
        outcome: grade.outcome, errorStage: grade.errorStage, scoreNorm: grade.scoreNorm ?? undefined, criteria: grade.criteria,
      });
    }
  }
  const { events, omissions } = selectionEvidenceRows(rows, snap);
  const rebuttals: CognitiveRebuttalRecord[] = [];
  for (const fact of snap.factsById.values()) {
    if (fact.type !== cognitiveRebuttalType) continue;
    try { rebuttals.push({ id: fact.id, rev: fact.rev, data: cognitiveRebuttal(fact.data) }); } catch { continue; }
  }
  if (!rebuttals.length) return { events, omissions };
  const projected = projectCognitiveRebuttalsIntoEvents(events as unknown as EvidenceEventV2[], rebuttals, asOfAt);
  projected.sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at) || compareId(a.ref, b.ref));
  return { events: projected as unknown as LearnerEvidenceEvent[], omissions };
}

// A bridge needs two distinct independent responses. Use the same item, rubric,
// authorization and omission rules as selection before scoring the anchor.
export function independentConceptMasteryFromSnap(snap: FlowGraphSnapshot, asOfAt: string): ReadonlyMap<string, number> {
  if (!snap.workbookEvidence) return new Map();
  const totals = new Map<string, Map<string, number>>();
  for (const event of deriveEventsFromSnap(snap, asOfAt).events) {
    if (event.help_level !== 'independent' || event.claim_ids.length) continue;
    for (const conceptId of event.concept_ids) {
      const outcome = eventKcOutcome(event, conceptId);
      if (outcome === 'unknown') continue;
      const scores = getOrInit(totals, conceptId, () => new Map<string, number>());
      scores.set(event.ref, outcome === 'partial' ? eventKcPartialScore(event, conceptId) : Number(outcome === 'correct'));
    }
  }
  return new Map([...totals].filter(([, scores]) => scores.size >= 2)
    .map(([id, scores]) => [id, [...scores.values()].reduce((a, b) => a + b, 0) / scores.size]));
}

const isLockResult = (input: readonly ExposureLock[] | readonly string[] | UnifiedExposureLockResult): input is UnifiedExposureLockResult =>
  !Array.isArray(input) && input !== null && typeof input === 'object' && 'lockIds' in input && 'lockById' in input;

/** Build a schema-tight canonical evidence slice, with deterministic byte-budget truncation. */
export function buildSelectionEvidenceSlice(input: {
  readonly clockWatermark: string; readonly asOfAt: string; readonly events?: readonly LearnerEvidenceEvent[];
  readonly omissions?: readonly SliceOmission[]; readonly budgetMin?: number | null;
  readonly deadlines?: CanonicalEvidenceSliceV1['constraints']['deadlines'];
  readonly exposureLocks: readonly ExposureLock[] | readonly string[] | UnifiedExposureLockResult;
  readonly candidates: readonly RecalledSelectionCandidate[]; readonly snap?: FlowGraphSnapshot;
  readonly maxCandidates?: number; readonly maxInputBytes?: number;
}) {
  const derived = input.events === undefined ? deriveEventsFromSnap(input.snap, input.asOfAt) : undefined;
  const omissions = [...(input.omissions ?? []), ...(derived?.omissions ?? [])];
  const scope = input.snap ? crisisScopeFromSnap(input.snap) : undefined;
  const eventIsCrisis = (ref: string) => {
    if (!input.snap || !scope) return false;
    const base = ref.split('#')[0] ?? '';
    if ([ref, base].some(id => Boolean(id) && (input.snap!.feedbackByTurnId.get(id)?.isCrisis || scope.turnIds.has(id) || scope.sessionIds.has(id))))
      return true;
    const attemptFact = input.snap.factsById.get(base);
    return attemptFact?.type === 'activity.workbookAttempt' && isCrisisAttemptData(base, rec(attemptFact.data), scope, input.snap);
  };
  const lockIds = isLockResult(input.exposureLocks)
    ? input.exposureLocks.lockIds : input.exposureLocks.map(item => (typeof item === 'string' ? item : item.questionId));
  const locks = uniqueSorted(lockIds.map(str));
  const budgetMin = typeof input.budgetMin === 'number' && Number.isFinite(input.budgetMin) && input.budgetMin >= 0 ? input.budgetMin : null;
  const maxCandidates = Math.max(1, Math.min(64, Math.floor(finite(input.maxCandidates) ?? 64)));
  const seen = new Set<string>();
  const unmapped: string[] = [];
  const pool: { candidate: RecalledSelectionCandidate; conceptIds: readonly string[] }[] = [];
  for (const candidate of input.candidates) {
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    const conceptIds = uniqueSorted((candidate.conceptIds ?? []).map(str));
    if (!conceptIds.length) { unmapped.push(candidate.id); continue; }
    pool.push({ candidate, conceptIds });
  }
  pool.sort((a, b) => b.candidate.semanticScore - a.candidate.semanticScore || compareId(a.candidate.id, b.candidate.id));
  let selectedPool = pool.slice(0, maxCandidates);
  const truncated = new Set<string>();
  const maxInputBytes = Math.max(1024, Math.floor(finite(input.maxInputBytes) ?? 240 * 1024));
  const byteLength = (slice: LearnerEvidenceSliceV1) => Buffer.byteLength(JSON.stringify(slice), 'utf8');
  const build = (events: readonly LearnerEvidenceEvent[], rows: typeof selectedPool): LearnerEvidenceSliceV1 => ({
    clock_watermark: input.clockWatermark, as_of_at: input.asOfAt, events,
    ...(omissions.length ? { omissions } : {}),
    constraints: { budget_min: budgetMin, locks, deadlines: input.deadlines ?? [] },
    candidate_pool: rows.map(({ candidate: c, conceptIds }) => ({
      ref: c.id, concept_ids: conceptIds, item_novelty: c.novelty, est_min: Number.isFinite(c.estMin) ? Math.max(0.1, c.estMin) : 5,
      ...semanticDims(c),
    })),
  });

  let events = (input.events ?? derived?.events ?? [])
    .filter(e => !eventIsCrisis(e.ref))
    .sort((a, b) => (parseMs(a.occurred_at) ?? 0) - (parseMs(b.occurred_at) ?? 0) || compareId(a.ref, b.ref));
  let slice = build(events, selectedPool);
  if (byteLength(slice) > maxInputBytes && events.length > 0) {
    let low = 0;
    let high = events.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (byteLength(build(events.slice(mid), selectedPool)) <= maxInputBytes) high = mid;
      else low = mid + 1;
    }
    events = events.slice(low);
    slice = build(events, selectedPool);
  }
  while (selectedPool.length > 1 && byteLength(slice) > maxInputBytes) {
    truncated.add(selectedPool[selectedPool.length - 1]!.candidate.id);
    selectedPool = selectedPool.slice(0, -1);
    slice = build(events, selectedPool);
  }
  return { slice, unmappedCandidateIds: uniqueSorted(unmapped), truncatedCandidateIds: [...truncated].sort() };
}

function* authorizedAssessments(snap: FlowGraphSnapshot, authorized: (id: string) => boolean) {
  const scope = crisisScopeFromSnap(snap);
  for (const [key, assessment] of snap.assessmentsByKey) {
    const [attemptId, itemId] = key.split(':');
    const attempt = referencedFact(snap, attemptId);
    if (attempt?.type !== 'activity.workbookAttempt') continue;
    const data = rec(attempt.data);
    if (isCrisisAttemptData(attempt.id, data, scope, snap)) continue;
    const paperId = str(data.paperId);
    const paper = referencedFact(snap, paperId);
    const live = rec(paper?.data);
    const frozen = rec(data.paper);
    const materialId = str(live.materialId) || str(frozen.materialId);
    if ((ULID_RE.test(paperId) && !paper) || (ULID_RE.test(materialId) && !snap.factsById.has(materialId))) continue;
    const sources = [...new Set([...arr(live.questions), ...arr(frozen.questions)].map(rec)
      .filter(q => str(q.id) === itemId).map(q => str(rec(q.sourceQuestionRef).id)).filter(Boolean))];
    if (sources.every(authorized)) yield { assessment, sources };
  }
}

function errorStageWeakConcepts(snap: FlowGraphSnapshot | undefined, focus: readonly string[]) {
  const byStage = new Map<ErrorStage, Set<string>>();
  for (const raw of focus) {
    const stage = canonicalErrorStage(raw);
    if (stage !== null) byStage.set(stage, new Set());
  }
  if (!snap || !byStage.size) return byStage;
  const add = (stage: string, ids: readonly string[]) => {
    const key = canonicalErrorStage(stage);
    const target = key === null ? undefined : byStage.get(key);
    if (!target) return;
    for (const id of ids) if (id && snap.factsById.has(id)) target.add(id);
  };
  for (const fact of snap.factsById.values()) {
    if (fact.type !== 'companion.memoryAssertion') continue;
    const data = rec(fact.data);
    const stages = new Set([str(data.errorStage), ...arr(data.evidence).map(e => str(rec(e).errorStage))].filter(Boolean));
    const ids = arr(data.links).map(link => str(rec(link).id));
    stages.forEach(stage => add(stage, ids));
  }
  const { byQ, authorized } = selectionQuestions(snap);
  for (const { assessment, sources } of authorizedAssessments(snap, authorized)) {
    const criteria = assessment.projectedCriteria;
    if (!criteria?.some(c => c.kc_links.length)) {
      add(str(assessment.errorStage), sources.flatMap(src => [...(byQ.get(src) ?? [])]));
      continue;
    }
    for (const c of criteria) {
      if (!c.error_stage || (c.outcome !== 'incorrect' && c.outcome !== 'partial')) continue;
      add(c.error_stage, c.kc_links.filter(link => link.weight > 0).map(link => link.kc_id));
    }
  }
  return byStage;
}

const makeGap = (
  kind: 'zero_question_concept' | 'all_exposed_need_variant', target: string, label: string, kindType: 'concept' | 'coverage', detail?: string,
): SelectionGap => ({
  kind, target, ...(kindType === 'concept' ? { conceptId: target } : {}),
  detail: detail ?? (kind === 'zero_question_concept' ? `目标「${label}」没有可召回候选题。` : `目标「${label}」的相关题均已曝光，需要生成安全变式。`),
  suggestedAction: kind === 'zero_question_concept' ? 'author_concept_gap' : 'author_mistake_variant',
});

function selectionCoverage(
  request: QuestionSelectionRequest, snap: FlowGraphSnapshot | undefined, candidates: readonly RecalledSelectionCandidate[],
  selected: readonly SelectedQuestionPlanItem[], lockById: ReadonlyMap<string, ExposureLock>,
) {
  const targets = [
    ...[...new Set((request.conceptIds ?? []).map(str).filter(Boolean))]
      .map(id => ({ target: id, kind: 'concept' as const, label: conceptTitle(snap, id) || id })),
    ...[...new Set((request.coverage ?? []).map(str).filter(Boolean))]
      .map(text => ({ target: text, kind: 'coverage' as const, label: text })),
  ];
  const coverageReport: SelectionCoverageReportEntry[] = [];
  const gaps: SelectionGap[] = [];
  const exposedByTarget: Record<string, readonly { readonly id: string; readonly rev: number }[]> = {};
  for (const t of targets) {
    const key = `${t.kind}:${t.target}`;
    const needle = normalize(t.target);
    const relevant = candidates.filter(c =>
      t.kind === 'concept' ? c.conceptIds.includes(t.target)
        : [c.title, c.prompt, ...c.matchReasons].some(value => tokenIncludes(normalize(value), needle)),
    );
    const lockedRelevant = relevant.filter(c => lockById.has(c.id)).map(c => ({ id: c.id, rev: c.rev }));
    if (lockedRelevant.length) exposedByTarget[key] = lockedRelevant;
    const relIds = new Set(relevant.map(c => c.id));
    const covering = selected.filter(item => relIds.has(item.id));
    const base = { target: t.target, ...(t.kind === 'concept' ? { conceptId: t.target } : {}), kind: t.kind, label: t.label };
    if (covering.length) {
      const ids = covering.map(item => item.id);
      coverageReport.push({
        ...base, ...(covering.some(i => (i.infoGain ?? 0) >= 0.25) ? COVERED_COPY.high : COVERED_COPY.low),
        matchedQuestionIds: ids, selectedQuestionIds: ids,
      });
    } else if (!relevant.length) {
      coverageReport.push({ ...base, ...COVERED_COPY.none, matchedQuestionIds: [], selectedQuestionIds: [] });
      gaps.push(makeGap('zero_question_concept', t.target, t.label, t.kind));
    } else {
      const allLocked = lockedRelevant.length === relevant.length;
      coverageReport.push({
        ...base, status: allLocked ? 'uncovered_all_exposed' : 'uncovered_no_question',
        statusLabel: allLocked ? '题库均已曝光，建议出变式' : '有候选但受预算或增益约束未纳入',
        matchedQuestionIds: allLocked ? [] : relevant.map(c => c.id).slice(0, 8), selectedQuestionIds: [],
        detail: allLocked ? '现有相关题均已作答、复测或看过解析，无法独立检验。'
          : '存在相关候选题，但受时长预算、名额或增益排序约束未纳入本次选排，并非题库缺口。',
      });
      if (allLocked) gaps.push(makeGap('all_exposed_need_variant', t.target, t.label, t.kind));
    }
  }
  return { coverageReport, gaps, exposedByTarget };
}

function selectedQuestion(
  c: RecalledSelectionCandidate, score: number, probe: CognitionRankedProbe | undefined, probesOk: boolean,
): SelectedQuestionPlanItem {
  const reasonCode = !probe ? 'semantic-fallback' : probe.reason_code === 'probe-unknown' ? 'probe-unknown' : 'reduce-uncertainty';
  const reasonLabel = !probesOk ? '语义与图谱覆盖优先（信息增益引擎暂不可用）'
    : reasonCode === 'probe-unknown' ? '探测未知能力边界'
      : reasonCode === 'reduce-uncertainty' ? '降低当前掌握不确定性' : '未进入信息增益排名，按语义匹配纳入';
  return {
    id: c.id, ref: c.id, rev: c.rev, title: c.title, prompt: c.prompt, estMin: c.estMin,
    infoGain: probe?.mi_per_min ?? null, reasonCode, reasonLabel, uncertainty: null,
    coveredConcepts: c.conceptIds, conceptIds: c.conceptIds, novelty: c.novelty,
    score: round(score), semanticScore: c.semanticScore, matchReasons: c.matchReasons,
    ...semanticDims(c),
  };
}

/** Deterministic greedy selection consuming cognition@6.1 `ranked_probes` with honest semantic fallback. */
export function finalizeQuestionSelection(input: {
  readonly request: QuestionSelectionRequest; readonly candidates: readonly RecalledSelectionCandidate[];
  readonly exposureLocks: UnifiedExposureLockResult | readonly ExposureLock[]; readonly infoGain: SelectionProbeSource;
  readonly snap?: FlowGraphSnapshot; readonly maxSelected?: number;
}): QuestionSelectionPlan {
  const { request, infoGain } = input;
  const lockById = isLockResult(input.exposureLocks)
    ? input.exposureLocks.lockById : new Map(input.exposureLocks.map(l => [l.questionId, l]));
  const candidates = [...new Map(input.candidates.map(c => [c.id, c])).values()].sort((a, b) => compareId(a.id, b.id));
  const budget = finite(request.durationMinutes);
  const maxSelected = clamp(Math.floor(finite(input.maxSelected) ?? 5), 1, 32);
  const probesOk = 'ranked_probes' in infoGain;
  const probeById = new Map<string, CognitionRankedProbe>();
  for (const p of probesOk ? infoGain.ranked_probes : []) {
    if ((probeById.get(p.ref)?.mi_per_min ?? -Infinity) < p.mi_per_min) probeById.set(p.ref, p);
  }
  const weak = errorStageWeakConcepts(input.snap, request.errorStageFocus ?? []);
  const focusedWeak = new Set([...weak.values()].flatMap(ids => [...ids]));

  const eliminated: EliminatedQuestionPlanItem[] = [];
  const budgetShortfalls: RecalledSelectionCandidate[] = [];
  const pushEliminated = (
    c: RecalledSelectionCandidate, reasonCode: EliminatedQuestionPlanItem['reasonCode'],
    reasonLabel: string, detail: string, exposedBy?: string,
  ) => eliminated.push({
    id: c.id, rev: c.rev, title: c.title, reasonCode, reasonLabel, detail, estMin: c.estMin,
    ...(probesOk ? { infoGain: probeById.get(c.id)?.mi_per_min ?? null } : {}),
    ...(exposedBy ? { exposedBy } : {}), conceptIds: c.conceptIds,
  });
  const priority = (c: RecalledSelectionCandidate) => {
    const probe = probeById.get(c.id);
    const gain = probe?.mi_per_min ?? 0;
    const base = (probesOk ? gain * 3 + c.semanticScore : c.semanticScore * 2) +
      (c.conceptIds.some(id => focusedWeak.has(id)) ? 0.18 : 0) +
      (request.targetNovelty !== undefined && c.novelty === request.targetNovelty ? 0.08 : 0);
    return { c, probe, base, highValue: probesOk ? gain >= 0.25 : c.semanticScore >= 0.35 };
  };
  const remaining = candidates.flatMap(c => {
    const lock = lockById.get(c.id);
    if (lock) {
      const detail = lock.reason === 'variant_spoiled'
        ? `同族题 ${lock.spoiledBy ?? ''} 的解法已曝光，本题无法独立检验迁移。` : `${lock.reasonLabel}，不能作为本次独立练习证据。`;
      pushEliminated(c, LOCK_META[lock.reason].elim, lock.reasonLabel, detail, lock.spoiledBy);
      return [];
    }
    if (!c.conceptIds.length) {
      pushEliminated(c, 'unmapped_concepts', '缺少知识点映射', '候选题没有可用概念映射，无法进入信息增益评估与覆盖核算。');
      return [];
    }
    return [priority(c)];
  });

  const selected: SelectedQuestionPlanItem[] = [];
  const covered = new Set<string>();
  const valueOf = ({ c, base }: typeof remaining[number]) => base + (c.conceptIds.some(id => !covered.has(id)) ? 0.18 : 0);
  let usedMinutes = 0;
  while (selected.length < maxSelected && remaining.length) {
    remaining.sort((a, b) => valueOf(b) - valueOf(a) || b.c.semanticScore - a.c.semanticScore || compareId(a.c.id, b.c.id));
    const next = remaining.shift()!;
    const { c } = next;
    if (budget !== null && usedMinutes + c.estMin > budget) {
      pushEliminated(c, 'over_budget', '超出时长预算', `预计用时 ${c.estMin} 分钟，加入后将超出本次 ${budget} 分钟预算。`);
      if (next.highValue) budgetShortfalls.push(c);
      continue;
    }
    selected.push(selectedQuestion(c, valueOf(next), next.probe, probesOk));
    usedMinutes += c.estMin;
    for (const cid of c.conceptIds) covered.add(cid);
  }
  for (const { c } of remaining) {
    const dup = c.conceptIds.every(id => covered.has(id));
    pushEliminated(
      c, dup ? 'duplicate_coverage' : 'low_info_gain', dup ? '知识点已覆盖' : '信息增益较低',
      dup ? '本题覆盖的知识点已由更高价值候选覆盖，继续加入只会重复占用时间。' : '在时长与名额约束下，本题的预期增益低于已选候选。',
    );
  }

  const { coverageReport, gaps, exposedByTarget } = selectionCoverage(request, input.snap, candidates, selected, lockById);
  for (const [stage, ids] of weak) {
    if (ids.size && ![...ids].some(id => covered.has(id))) {
      gaps.push({
        kind: 'error_stage_unaddressed', errorStage: stage,
        detail: `本次选排尚未覆盖与「${formatErrorStageLabel(stage)}」相关的薄弱概念。`,
      });
    }
  }
  for (const [index, c] of budgetShortfalls.sort((a, b) => compareId(a.id, b.id)).entries()) {
    if (index && c.conceptIds.some(cid => covered.has(cid))) continue;
    gaps.push({ kind: 'budget_shortfall', detail: `高价值候选「${c.title}」预计 ${c.estMin} 分钟，因时长预算不足未纳入。`, target: c.id });
  }
  if (!probesOk) {
    gaps.push({ kind: 'deriver_unavailable', detail: `信息增益引擎不可用：${infoGain.reason}；已按语义、图谱覆盖与时长预算诚实降级。` });
  }
  return {
    selected, eliminated: eliminated.slice(0, 16), estimatedMinutes: usedMinutes,
    coverageReport, gaps, exposureLockCount: lockById.size,
    deriverStatus: probesOk ? { kind: 'ok', methodVersion: infoGain.method_version } : { kind: 'unavailable', reason: infoGain.reason },
    revalidation: { candidateRevs: Object.fromEntries(candidates.map(c => [c.id, c.rev])), exposedByTarget },
  };
}

/** Re-filter a persisted selection plan against the current authorized snapshot before returning it. */
export function sanitizeSelectionPlan(
  plan: QuestionSelectionPlan, snap: FlowGraphSnapshot,
  authorizedSelectedIds?: ReadonlySet<string> | ReadonlyMap<string, number>,
  authorizedQuestionIds?: ReadonlySet<string> | ReadonlyMap<string, number>,
): QuestionSelectionPlan {
  const graphConceptIds = selectionQuestions(snap).byQ;
  const knownRevs = new Map<string, number>([
    ...Object.entries(plan.revalidation?.candidateRevs ?? {}),
    ...[...plan.selected, ...plan.eliminated].map(item => [item.id, item.rev] as const),
  ]);
  type Authorization = ReadonlySet<string> | ReadonlyMap<string, number>;
  const matchesAuth = (auth: Authorization, id: string, rev: number | undefined) => {
    if (!('get' in auth)) return auth.has(id);
    const current = auth.get(id);
    return current !== undefined && (rev === undefined || current === rev);
  };
  const isAuthQ = (id: string, rev = knownRevs.get(id)) => {
    if (authorizedQuestionIds) return matchesAuth(authorizedQuestionIds, id, rev) ||
      Boolean(authorizedSelectedIds && matchesAuth(authorizedSelectedIds, id, rev));
    const fact = snap.factsById.get(id);
    return Boolean(fact && (rev === undefined || fact.rev === rev));
  };
  const isAuthRef = (id: string) => {
    const fact = snap.factsById.get(id);
    return Boolean(fact && (fact.type !== 'content.asset' || str(rec(fact.data).kind) !== 'question' || isAuthQ(id)));
  };
  const allowedConcepts = (qId: string, ids: readonly string[]) =>
    ids.filter(c => snap.factsById.has(c) && (graphConceptIds.get(qId)?.has(c) ?? false));

  const selected = plan.selected
    .filter(item => (authorizedSelectedIds ? matchesAuth(authorizedSelectedIds, item.id, item.rev) : isAuthQ(item.id, item.rev)))
    .map(item => ({ ...item, conceptIds: allowedConcepts(item.id, item.conceptIds), coveredConcepts: allowedConcepts(item.id, item.coveredConcepts) }));
  const selectedById = new Map(selected.map(item => [item.id, item]));
  const eliminated = plan.eliminated.filter(item => isAuthQ(item.id, item.rev)).map(item => {
    const conceptIds = allowedConcepts(item.id, item.conceptIds);
    if (!item.exposedBy || isAuthRef(item.exposedBy)) return { ...item, conceptIds };
    const { exposedBy, ...rest } = item;
    const detail = rest.detail.includes(exposedBy) ? rest.detail.replaceAll(exposedBy, '').replace(/\s{2,}/g, ' ').trim() : rest.detail;
    return { ...rest, detail, conceptIds };
  });

  const gaps: SelectionGap[] = plan.gaps.filter(g =>
    g.kind === 'budget_shortfall' ? Boolean(g.target && isAuthQ(g.target))
      : (!g.conceptId || snap.factsById.has(g.conceptId)) &&
        (!g.target || !ULID_RE.test(g.target) || isAuthRef(g.target)),
  );
  const seenGaps = new Set(gaps.map(g => `${g.kind}:${g.conceptId ?? g.target ?? ''}`));
  const addZeroGap = (e: SelectionCoverageReportEntry, targetConcept: string, detail?: string) => {
    const t = e.kind === 'concept' ? targetConcept : e.target;
    if (seenGaps.has(`zero_question_concept:${t}`)) return;
    seenGaps.add(`zero_question_concept:${t}`);
    gaps.push(makeGap('zero_question_concept', t, e.label, e.kind, detail));
  };
  const promptText = (qId: string) => {
    const d = rec(snap.factsById.get(qId)?.data);
    const blocks = arr(d.blocks).map(b => {
      const body = rec(rec(b).body);
      return [str(body.text), str(body.markdown), str(body.prompt), str(body.content)].filter(Boolean).join(' ');
    }).filter(Boolean).join(' ');
    return [str(d.prompt), str(d.body), str(d.title), blocks].filter(Boolean).join(' ');
  };

  const downgraded = new Set<string>();
  const retained = new Set<string>();
  const coverageReport = plan.coverageReport
    .filter(e => e.kind !== 'concept' || snap.factsById.has(e.conceptId ?? e.target))
    .map(e => {
      const tc = e.conceptId ?? e.target;
      const tKey = `${e.kind}:${e.kind === 'concept' ? tc : e.target}`;
      const matchedQuestionIds = e.matchedQuestionIds.filter(
        qId => isAuthQ(qId) && (e.kind !== 'concept' || (graphConceptIds.get(qId)?.has(tc) ?? false)),
      );
      const selectedQuestionIds = e.selectedQuestionIds.filter(
        qId => selectedById.has(qId) && (e.kind !== 'concept' || selectedById.get(qId)!.conceptIds.includes(tc)),
      );
      if (selectedQuestionIds.length > 0) {
        const high = plan.deriverStatus.kind === 'ok' && selectedQuestionIds.some(qId => (selectedById.get(qId)?.infoGain ?? 0) >= 0.25);
        return { ...e, ...(high ? COVERED_COPY.high : COVERED_COPY.low), matchedQuestionIds, selectedQuestionIds };
      }
      if (e.status === 'uncovered_all_exposed') {
        const recorded = plan.revalidation?.exposedByTarget?.[tKey];
        const needle = normalize(e.target);
        const stillExposed = recorded
          ? recorded.some(ref => isAuthQ(ref.id, ref.rev) && (e.kind !== 'concept' || (graphConceptIds.get(ref.id)?.has(tc) ?? false)))
          : eliminated.some(x =>
              EXPOSED_ELIM.has(x.reasonCode) && (e.kind === 'concept' ? x.conceptIds.includes(tc)
                : tokenIncludes(normalize(x.title), needle) || tokenIncludes(normalize(promptText(x.id)), needle) ||
                  x.conceptIds.some(c => tokenIncludes(normalize(conceptTitle(snap, c)), needle))),
            );
        if (stillExposed) { retained.add(tKey); return { ...e, matchedQuestionIds, selectedQuestionIds }; }
        downgraded.add(tKey);
        addZeroGap(e, tc);
        return { ...e, ...COVERED_COPY.none, matchedQuestionIds: [], selectedQuestionIds: [] };
      }
      if (
        e.status === 'covered_high_gain' || e.status === 'covered_low_evidence' ||
        (e.status === 'uncovered_no_question' && e.matchedQuestionIds.length > 0 && !matchedQuestionIds.length)
      ) {
        addZeroGap(e, tc, `目标「${e.label}」原覆盖题已不可用，当前提案未覆盖该目标。`);
        return {
          ...e, status: 'uncovered_no_question' as const,
          statusLabel: matchedQuestionIds.length ? '有候选但受预算或增益约束未纳入' : COVERED_COPY.none.statusLabel,
          matchedQuestionIds, selectedQuestionIds,
          detail: matchedQuestionIds.length ? '原已选题不再可用，当前提案尚未覆盖该目标。' : '原覆盖题不再可用，当前提案已无法覆盖该目标。',
        };
      }
      return { ...e, matchedQuestionIds, selectedQuestionIds };
    });

  const finalGaps = gaps.filter(g => {
    if (g.kind !== 'all_exposed_need_variant') return true;
    const tKey = g.conceptId ? `concept:${g.conceptId}` : `coverage:${g.target ?? ''}`;
    if (downgraded.has(tKey)) return false;
    if (retained.has(tKey)) return true;
    return eliminated.some(e => EXPOSED_ELIM.has(e.reasonCode) && (!g.conceptId || e.conceptIds.includes(g.conceptId)));
  });
  const { revalidation: _revalidation, ...publicPlan } = plan;
  return {
    ...publicPlan, selected, eliminated, estimatedMinutes: selected.reduce((sum, item) => sum + item.estMin, 0),
    coverageReport, gaps: finalGaps,
  };
}
