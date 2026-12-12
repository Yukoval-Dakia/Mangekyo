import type { CanonicalEvidenceSliceV1, CriterionObservationV2, EvidenceEventV1, EvidenceEventV2 } from '@mangekyo/kernel';
import { crisisScopeFromSnap, FLOW_FACT_TYPES, type FlowGraphSnapshot } from './record-flow.ts';
import type { SliceOmission } from './evidence-refs.ts';
import {
  cognitiveRebuttal, cognitiveRebuttalType, eventAttributionStatus, eventKcOutcome, eventKcPartialScore, formalItemCriteriaV2,
  projectCognitiveRebuttalsIntoEvents, type CognitiveRebuttalRecord,
} from './evidence-slice-v2.ts';
import type { CognitionRankedProbe } from './retention.ts';
import {
  arr, canonicalErrorStage, compareId, ERROR_STAGE_ORDER, extractReleaseCriteriaByItem, formatErrorStageLabel,
  isCrisisAttemptData, num as finite, parseTickOptional as parseTick, rec, resolvePaperItemSourceMap,
  str, ULID_RE, uniqueSorted,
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
const tokenIncludes = (haystack: string, needle: string) => Boolean(needle) && haystack.includes(needle);
const conceptTitle = (snap: FlowGraphSnapshot | undefined, conceptId: string) =>
  str(rec(snap?.factsById.get(conceptId)?.data).title) || str(rec(snap?.factsById.get(conceptId)?.data).canonicalName);
const normalizeSpoils = (value: unknown): SpoilsNext => {
  const raw = str(value);
  return raw === 'none' || raw === 'former' || raw === 'latter' || raw === 'both' ? raw : 'unknown';
};
const addToSetMap = (map: Map<string, Set<string>>, key: string, value: string) => {
  const held = map.get(key) ?? new Set<string>();
  held.add(value);
  map.set(key, held);
};
const parseMs = (raw: string) => {
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

function snapVariantEdges(snap: FlowGraphSnapshot | undefined): RawVariantEdge[] {
  const edges: RawVariantEdge[] = [];
  for (const fact of snap?.factsById.values() ?? []) {
    if (fact.type !== 'content.knowledgeEdge') continue;
    const data = rec(fact.data);
    if (str(data.kind) !== 'variant_of') continue;
    const fromId = str(rec(rec(data.from).sourceUse).id);
    const toId = str(rec(rec(data.to).sourceUse).id);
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

function conceptsByQuestionMap(snap: FlowGraphSnapshot | undefined): Map<string, Set<string>> {
  const byQ = new Map<string, Set<string>>();
  if (!snap) return byQ;
  const checkQuestions = snapHasQuestionFacts(snap);
  for (const fact of snap.factsById.values()) {
    if (fact.type !== 'content.knowledgeEdge') continue;
    const data = rec(fact.data);
    if (str(data.kind) !== 'targets_concept') continue;
    const questionId = str(rec(rec(data.from).sourceUse).id);
    const conceptId = str(rec(rec(data.to).sourceUse).id);
    if (questionId && conceptId && snap.factsById.has(conceptId) && isSnapQuestionAuthorized(snap, questionId, checkQuestions)) {
      addToSetMap(byQ, questionId, conceptId);
    }
  }
  return byQ;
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
  const targetTitles = targetConcepts.map(id => normalize(conceptTitle(input.snap, id))).filter(Boolean);
  const graphConceptIds = conceptsByQuestionMap(input.snap);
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
    addToSetMap(reasons, id, reason);
  };
  const noExplicitTarget = terms.length === 0 && targetConcepts.length === 0;

  for (const q of questions) {
    const conceptIds = conceptOf(q);
    const directHits = conceptIds.filter(id => targetSet.has(id));
    if (directHits.length) bump(q.id, 1 + 0.15 * (directHits.length - 1), '直接命中目标概念');
    if (conceptIds.some(id => !targetSet.has(id) && neighborIds.has(id))) bump(q.id, 0.6, '关联目标概念先修或邻近知识点');

    const meta = input.questionMetas?.get(q.id);
    const method = str(meta?.method) || str(meta?.solutions?.[0]?.method);
    dimsById.set(q.id, {
      ...(str(meta?.representation) ? { representation: str(meta?.representation) } : {}),
      ...(str(meta?.context) ? { context: str(meta?.context) } : {}),
      ...(method ? { method } : {}),
    });
    if (meta?.tags?.length) {
      let metaScore = 0;
      for (const tag of meta.tags) {
        const haystacks = [normalize(str(tag.term)), normalize(str(tag.scope))].filter(Boolean);
        const matches = (needles: readonly string[]) => needles.some(n => haystacks.some(h => tokenIncludes(h, n) || tokenIncludes(n, h)));
        if (matches(terms) || matches(targetTitles) || conceptIds.some(id => targetSet.has(id) && tag.kind === 'target_skill')) {
          metaScore += TAG_META[tag.kind].weight;
          addToSetMap(reasons, q.id, TAG_META[tag.kind].reason);
        }
      }
      if (metaScore > 0) scores.set(q.id, (scores.get(q.id) ?? 0) + Math.min(1.6, metaScore));
    }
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

  const directMatched = [...scores.keys()];
  for (const edge of snapVariantEdges(input.snap)) {
    for (const srcId of directMatched) {
      const candId =
        edge.fromId === srcId && (edge.spoilsNext === 'none' || edge.spoilsNext === 'former')
          ? edge.toId
          : edge.toId === srcId && (edge.spoilsNext === 'none' || edge.spoilsNext === 'latter')
            ? edge.fromId
            : undefined;
      if (candId && candId !== srcId && ids.has(candId)) bump(candId, scores.has(candId) ? 0.08 : 0.42, '同族安全变式题');
    }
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
        estMin: explicitMin !== null && explicitMin > 0 ? explicitMin : len < 120 ? 3 : len <= 320 ? 5 : 7,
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
    const next: ExposureLock = { questionId, reason, reasonLabel: LOCK_META[reason].label, ...(spoiledBy ? { spoiledBy } : {}) };
    const held = locks.get(questionId);
    if (
      !held ||
      LOCK_META[reason].rank < LOCK_META[held.reason].rank ||
      (LOCK_META[reason].rank === LOCK_META[held.reason].rank && compareId(next.spoiledBy ?? '', held.spoiledBy ?? '') < 0)
    ) {
      locks.set(questionId, next);
    }
  };

  const snapAttempted = [...(input.snap?.factsById.values() ?? [])]
    .filter(f => f.type === 'activity.workbookAttempt')
    .flatMap(f =>
      arr(rec(input.snap!.factsById.get(str(rec(f.data).paperId))?.data).questions)
        .map(q => str(rec(rec(q).sourceQuestionRef).id))
        .filter(Boolean),
    );
  const exposedIds = input.exposedQuestionIds instanceof Set ? [...input.exposedQuestionIds] : [...(input.exposedQuestionIds ?? [])];
  for (const id of [...exposedIds, ...(input.sources?.attempted ?? []), ...snapAttempted].map(str)) putLock(id, 'attempted');
  for (const id of (input.sources?.posttest ?? []).map(str)) putLock(id, 'posttest');
  for (const id of (input.sources?.helpExposed ?? []).map(str)) putLock(id, 'help_exposed');

  const adjacency = new Map<string, Set<string>>();
  for (const edge of [
    ...(input.variantEdges ?? []).map(e => ({ fromId: str(e.fromId), toId: str(e.toId), spoilsNext: normalizeSpoils(e.spoilsNext) })),
    ...snapVariantEdges(input.snap),
  ]) {
    if (!edge.fromId || !edge.toId || edge.fromId === edge.toId) continue;
    const mask = SPOIL_MASK[edge.spoilsNext];
    if (mask & 1) addToSetMap(adjacency, edge.fromId, edge.toId);
    if (mask & 2) addToSetMap(adjacency, edge.toId, edge.fromId);
  }

  const sources = [...locks.keys()].filter(id => locks.get(id)?.reason !== 'variant_spoiled').sort(compareId);
  const spoiledOrigin = new Map<string, string>();
  const visited = new Set<string>(sources);
  const queue = sources.map(id => ({ id, origin: id }));
  while (queue.length) {
    const { id, origin } = queue.shift()!;
    for (const next of [...(adjacency.get(id) ?? [])].sort(compareId)) {
      if (visited.has(next)) continue;
      visited.add(next);
      spoiledOrigin.set(next, origin);
      queue.push({ id: next, origin });
    }
  }
  for (const [spoiledId, origin] of [...spoiledOrigin.entries()].sort(([a], [b]) => compareId(a, b)))
    putLock(spoiledId, 'variant_spoiled', origin);
  for (const id of (input.sources?.explicitExclude ?? []).map(str)) putLock(id, 'explicit_exclude');

  const ordered = [...locks.values()].sort(
    (a, b) => compareId(a.questionId, b.questionId) || LOCK_META[a.reason].rank - LOCK_META[b.reason].rank,
  );
  return { locks: ordered, lockIds: ordered.map(l => l.questionId), lockById: new Map(ordered.map(l => [l.questionId, l])) };
}

function buildQuestionFamilyLookup(snap: FlowGraphSnapshot | undefined): (questionId: string) => string {
  const parent = new Map<string, string>();
  const findRoot = (id: string): string => {
    let root = parent.get(id) ?? id;
    if (root !== id) root = findRoot(root);
    parent.set(id, root);
    return root;
  };
  const union = (a: string, b: string) => parent.set(findRoot(a), findRoot(b));
  for (const edge of snapVariantEdges(snap)) union(edge.fromId, edge.toId);
  for (const fact of snap?.factsById.values() ?? []) {
    const data = rec(fact.data);
    if (fact.type === 'content.knowledgeEdge') {
      const tag = str(data.kind) === 'variant_of' ? str(rec(data.variant).familyId) : '';
      if (!tag) continue;
      for (const endId of [str(rec(rec(data.from).sourceUse).id), str(rec(rec(data.to).sourceUse).id)])
        if (endId) union(endId, `family:${tag}`);
      continue;
    }
    if (str(data.familyId)) union(fact.id, `family:${str(data.familyId)}`);
    for (const key of ['variantOf', 'variant_of']) {
      const target = str(data[key]) || str(rec(data[key]).id);
      if (target) union(fact.id, target);
    }
  }
  return (questionId: string) => (parent.has(questionId) ? findRoot(questionId) : questionId);
}

function snapPriorExposures(snap: FlowGraphSnapshot | undefined) {
  if (!snap) return [];
  const scope = crisisScopeFromSnap(snap);
  const exposures: { questionId: string; ms: number | null; tick: bigint | null }[] = [];
  const paperFallbackById = new Map<string, Record<string, unknown>>();
  const issuancePaperById = new Map<string, { readonly id: string; readonly data: Record<string, unknown> }>();

  for (const fact of snap.factsById.values()) {
    if (fact.type !== 'activity.retentionPosttestSubmission') continue;
    const data = rec(fact.data);
    const pid = str(data.paperId) || str(rec(data.paper).id);
    if (pid && arr(rec(data.paper).questions).length) paperFallbackById.set(pid, rec(data.paper));
  }
  for (const fact of snap.factsById.values()) {
    if (fact.type !== 'activity.retentionPosttest') continue;
    const pid = str(rec(rec(fact.data).paper).id);
    if (!pid) continue;
    const directData = snap.factsById.get(pid) ? rec(snap.factsById.get(pid)!.data) : undefined;
    const pData = directData && arr(directData.questions).length ? directData : (paperFallbackById.get(pid) ?? directData);
    if (pData) issuancePaperById.set(fact.id, { id: pid, data: pData });
  }
  const resolvePaper = (id: string) => {
    if (!id) return undefined;
    const directData = snap.factsById.get(id) ? rec(snap.factsById.get(id)!.data) : undefined;
    if (directData && arr(directData.questions).length) return { id, data: directData };
    return (
      issuancePaperById.get(id) ??
      (paperFallbackById.has(id) ? { id, data: paperFallbackById.get(id)! } : directData ? { id, data: directData } : undefined)
    );
  };
  const resolvePaperItem = (paperOrIssuanceId: string, itemId: string) => {
    const paper = resolvePaper(paperOrIssuanceId);
    const match = arr(paper?.data.questions)
      .map(rec)
      .find(q => str(q.id) === itemId);
    return match && paper ? str(rec(match.sourceQuestionRef).id) || `${paper.id}#${itemId}` : undefined;
  };

  for (const fact of snap.factsById.values()) {
    const data = rec(fact.data);
    const tick = parseTick(fact.createdTick);
    if (fact.type === 'activity.workbookAttempt' || fact.type === 'activity.retentionPosttestSubmission') {
      if (isCrisisAttemptData(fact.id, data, scope, snap)) continue;
      const ms = parseMs(str(data.submittedAt) || str(data.occurredAt) || str(data.recordedAt));
      if (ms === null && tick === null) continue;
      const rawPaperId = str(data.paperId) || str(rec(data.paper).id);
      const resolved = resolvePaper(rawPaperId);
      const paperId = resolved?.id || rawPaperId;
      const paperData = resolved && arr(resolved.data.questions).length ? resolved.data : rec(data.paper);
      const sourceByItem = new Map<string, string>();
      for (const q of arr(paperData.questions).map(rec)) {
        const qItemId = str(q.id);
        const srcId = str(rec(q.sourceQuestionRef).id) || (paperId && qItemId ? `${paperId}#${qItemId}` : '');
        if (qItemId && srcId) sourceByItem.set(qItemId, srcId);
      }
      const feedbackRows = arr(data.feedback);
      const answersRec = rec(data.answers);
      const attachRec = rec(data.questionAttachments);
      const itemIds = new Set<string>(
        [
          ...feedbackRows
            .map(rec)
            .filter(r => str(r.result) !== 'unanswered')
            .map(r => str(r.questionId)),
          ...Object.entries(answersRec)
            .filter(([, v]) => (typeof v === 'string' ? v.trim().length > 0 : Array.isArray(v) ? v.length > 0 : v != null))
            .map(([k]) => k),
          ...Object.entries(attachRec)
            .filter(([, files]) => arr(files).length > 0)
            .map(([k]) => k),
        ].filter(Boolean),
      );
      if (!itemIds.size && !feedbackRows.length && !Object.keys(answersRec).length && !Object.keys(attachRec).length) {
        for (const qItemId of sourceByItem.keys()) itemIds.add(qItemId);
      }
      for (const itemId of itemIds) if (sourceByItem.has(itemId)) exposures.push({ questionId: sourceByItem.get(itemId)!, ms, tick });
    } else if (fact.type === 'activity.helpExposure') {
      if (['prepared', 'offered', 'released'].includes(str(data.kind)) || str(data.phase) === 'permit') continue;
      const ms = parseMs(str(data.occurredAt) || str(data.submittedAt) || str(data.recordedAt) || str(data.displayedAt));
      if (ms === null && tick === null) continue;
      const actIds = [
        ...new Set(
          [
            str(rec(data.mount).activityId),
            str(rec(data.target).activityId),
            str(rec(rec(data.answer).target).activityId),
            str(rec(rec(data.mount).issuance).id),
            str(rec(rec(data.target).issuance).id),
            str(rec(rec(rec(data.answer).target).issuance).id),
          ].filter(Boolean),
        ),
      ];
      const rawItems = new Set<string>(
        [
          str(data.itemId),
          str(rec(rec(data.mount).item).itemId),
          str(rec(rec(data.target).item).itemId),
          str(rec(rec(rec(data.answer).target).item).itemId),
        ].filter(Boolean),
      );
      if (!rawItems.size)
        for (const actId of actIds)
          if (str(rec(snap.factsById.get(actId)?.data).itemId)) rawItems.add(str(rec(snap.factsById.get(actId)?.data).itemId));
      const resolvedIds = new Set<string>();
      const resolveFor = (item: string, ids: readonly string[]) => {
        const mapped = ids.map(id => resolvePaperItem(id, item)).filter(Boolean) as string[];
        if (mapped.length) for (const m of mapped) resolvedIds.add(m);
        else if (snap.factsById.has(item)) resolvedIds.add(item);
      };
      for (const rawItem of rawItems) resolveFor(rawItem, actIds);
      for (const rawEntry of arr(data.alsoAppliesTo)) {
        const e = rec(rawEntry);
        if (!str(e.itemId)) continue;
        const entryActIds = [...new Set([str(e.activityId), str(rec(e.issuance).id)].filter(Boolean))];
        resolveFor(str(e.itemId), entryActIds.length ? entryActIds : actIds);
      }
      if (!resolvedIds.size && str(rec(data.content).id) && snap.factsById.has(str(rec(data.content).id)))
        resolvedIds.add(str(rec(data.content).id));
      for (const questionId of resolvedIds) exposures.push({ questionId, ms, tick });
    } else if (fact.type === 'activity.recallSubmission') {
      const ms = parseMs(str(data.occurredAt) || str(data.submittedAt) || str(data.recordedAt));
      if (ms === null && tick === null) continue;
      const resolved =
        (str(rec(data.issuance).id) && str(data.itemId) ? resolvePaperItem(str(rec(data.issuance).id), str(data.itemId)) : undefined) ||
        str(data.itemId);
      if (resolved) exposures.push({ questionId: resolved, ms, tick });
    }
  }
  return exposures;
}

/** Assign chronological `item_novelty` (`transfer` -> `isomorphic` -> `same`) over strictly earlier exposures. */
export function assignSelectionEventNovelty(
  rows: readonly { readonly questionId: string; readonly occurredAt: string; readonly recordedTick?: string }[],
  snap?: FlowGraphSnapshot,
): readonly Novelty[] {
  const familyOf = buildQuestionFamilyLookup(snap);
  const priorExposures = snapPriorExposures(snap);
  const sorted = rows
    .map((row, index) => ({
      questionId: row.questionId,
      family: familyOf(row.questionId),
      ms: parseMs(row.occurredAt),
      tick: parseTick(row.recordedTick),
      index,
    }))
    .sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0) || a.index - b.index);
  const novelties = new Array<Novelty>(rows.length).fill('transfer');
  const seenQuestions = new Set<string>();
  const seenFamilies = new Set<string>();
  for (let cursor = 0; cursor < sorted.length; ) {
    const nextGroup = sorted.findIndex((row, i) => i > cursor && (row.ms ?? 0) !== (sorted[cursor]!.ms ?? 0));
    const end = nextGroup === -1 ? sorted.length : nextGroup;
    const batch = sorted.slice(cursor, end);
    for (const row of batch) {
      let seenSame = seenQuestions.has(row.questionId);
      let seenFamily = seenSame || seenFamilies.has(row.family);
      if (!seenSame) {
        for (const exp of priorExposures) {
          const earlier =
            exp.ms !== null && row.ms !== null ? exp.ms < row.ms : exp.tick !== null && row.tick !== null ? exp.tick < row.tick : false;
          if (!earlier) continue;
          if (exp.questionId === row.questionId) {
            seenSame = true;
            break;
          }
          if (!seenFamily && familyOf(exp.questionId) === row.family) seenFamily = true;
        }
      }
      novelties[row.index] = seenSame ? 'same' : seenFamily ? 'isomorphic' : 'transfer';
    }
    for (const row of batch) {
      seenQuestions.add(row.questionId);
      seenFamilies.add(row.family);
    }
    cursor = end;
  }
  return novelties;
}

function isIsoUtc(value: string): boolean {
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!parts || parts[0] !== value || value.startsWith('0000')) return false;
  const normalized = `${parts[1]}.${(parts[2] ?? '').padEnd(3, '0')}Z`;
  const parsed = new Date(normalized);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === normalized;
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

function forEachAuthorizedAttemptFeedback(
  snap: FlowGraphSnapshot,
  onRow: (ctx: {
    fact: { readonly id: string; readonly rev: number; readonly createdTick?: string };
    data: Record<string, unknown>;
    paperId: string;
    paperData: Record<string, unknown>;
    row: Record<string, unknown>;
    itemId: string;
    questionId: string;
  }) => void,
) {
  const scope = crisisScopeFromSnap(snap);
  const checkQuestions = snapHasQuestionFacts(snap);
  for (const fact of snap.factsById.values()) {
    if (fact.type !== 'activity.workbookAttempt') continue;
    const data = rec(fact.data);
    if (isCrisisAttemptData(fact.id, data, scope, snap)) continue;
    const paperId = str(data.paperId);
    const paperData = rec((paperId ? snap.factsById.get(paperId)?.data : undefined) ?? data.paper);
    const sourceByItem = resolvePaperItemSourceMap(snap, paperId, data.paper);
    for (const rawRow of arr(data.feedback)) {
      const row = rec(rawRow);
      const itemId = str(row.questionId);
      const questionId = itemId ? sourceByItem.get(itemId) : undefined;
      if (itemId && questionId && isSnapQuestionAuthorized(snap, questionId, checkQuestions)) {
        onRow({ fact, data, paperId, paperData, row, itemId, questionId });
      }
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

function deriveEventsFromSnap(snap: FlowGraphSnapshot | undefined, asOfAt: string) {
  if (!snap) return { events: [] as LearnerEvidenceEvent[], omissions: [] as SliceOmission[] };
  const asOfMs = Date.parse(asOfAt);
  const conceptsByQuestion = conceptsByQuestionMap(snap);
  const releaseCache = new Map<Record<string, unknown>, ReturnType<typeof extractReleaseCriteriaByItem>>();
  const rows: SelectionEvidenceAttempt[] = [];

  forEachAuthorizedAttemptFeedback(snap, ({ fact, data, paperData, row, itemId, questionId }) => {
    const occurredAt = str(data.submittedAt) || str(data.occurredAt) || str(data.recordedAt);
    const occurredMs = Date.parse(occurredAt);
    if (!occurredAt || !isIsoUtc(occurredAt) || !Number.isFinite(occurredMs) || (Number.isFinite(asOfMs) && occurredMs > asOfMs)) return;
    let releaseCriteriaByItem = releaseCache.get(paperData);
    if (!releaseCriteriaByItem) {
      releaseCriteriaByItem = extractReleaseCriteriaByItem(paperData);
      releaseCache.set(paperData, releaseCriteriaByItem);
    }
    const assessment = snap.assessmentsByKey.get(`${fact.id}:${itemId}`);
    const formal = assessment?.criteria?.length ? formalItemCriteriaV2(assessment.criteria, releaseCriteriaByItem.get(itemId)) : undefined;
    const formalHasKcLinks = Boolean(formal?.criteria.some(c => c.kc_links.length > 0));
    const authorizedCriteria = formal?.criteria.flatMap(c => {
      if (!c.kc_links.length) return [c];
      const kept = c.kc_links.filter(l => snap.factsById.has(l.kc_id));
      return kept.length ? [{ ...c, kc_links: kept }] : [];
    });
    const criterionKcs = authorizedCriteria?.flatMap(c => c.kc_links.map(l => l.kc_id)) ?? [];
    const mapped = formalHasKcLinks ? criterionKcs : [...(conceptsByQuestion.get(questionId) ?? []), ...criterionKcs];
    const witness = snap.workbookEvidence?.get(`${fact.id}:${fact.rev}:${itemId}`);
    const helpLevel = snap.workbookEvidence ? witness?.helpLevel ?? 'unknown' : str(row.helpLevel) || str(data.helpLevel);
    const assessed = assessment?.hasFormalOutcomes ? formal : undefined;
    const av = str(assessment?.verdict), rv = str(row.result);
    const verdict = assessed?.outcome ?? (av || rv);
    const score = assessed ? assessed.scoreNorm : scoreNormOf(assessment?.scoreText, row, Boolean(av) && av !== rv);
    for (const conceptId of uniqueSorted(mapped)) {
      if (witness && !witness.concepts.has(conceptId)) continue;
      rows.push({
        submission: { id: fact.id, rev: fact.rev }, basisRefs: [], itemId, questionId, occurredAt, conceptId, helpLevel,
        ...(fact.createdTick ? { recordedTick: fact.createdTick } : {}),
        outcome: verdict === 'correct' || verdict === 'incorrect' || verdict === 'partial' ? verdict : 'unknown',
        errorStage: assessed ? assessed.errorStage : str(assessment?.errorStage) || str(row.errorStage),
        scoreNorm: score ?? undefined, criteria: assessed ? authorizedCriteria : undefined,
      });
    }
  });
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
      const scores = totals.get(conceptId) ?? new Map<string, number>();
      scores.set(event.ref, outcome === 'partial' ? eventKcPartialScore(event, conceptId) : Number(outcome === 'correct'));
      totals.set(conceptId, scores);
    }
  }
  const result = new Map<string, number>();
  for (const [id, scores] of totals) {
    if (scores.size >= 2) result.set(id, [...scores.values()].reduce((a, b) => a + b, 0) / scores.size);
  }
  return result;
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
      ...(c.representation ? { representation: c.representation } : {}),
      ...(c.context ? { context: c.context } : {}), ...(c.method ? { method: c.method } : {}),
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

function errorStageWeakConcepts(snap: FlowGraphSnapshot | undefined): ReadonlyMap<string, ReadonlySet<string>> {
  const byStage = new Map<string, Set<string>>();
  const add = (stage: string, conceptId: string) => {
    const key = canonicalErrorStage(stage);
    if (key && conceptId) addToSetMap(byStage, key, conceptId);
  };
  if (!snap) return byStage;
  for (const fact of snap.factsById.values()) {
    if (fact.type !== 'companion.memoryAssertion') continue;
    const data = rec(fact.data);
    for (const stage of new Set<string>([str(data.errorStage), ...arr(data.evidence).map(e => str(rec(e).errorStage))].filter(Boolean))) {
      for (const link of arr(data.links)) if (str(rec(link).id) && snap.factsById.has(str(rec(link).id))) add(stage, str(rec(link).id));
    }
  }
  const conceptsByQuestion = conceptsByQuestionMap(snap);
  const checkQuestions = snapHasQuestionFacts(snap);
  const scope = crisisScopeFromSnap(snap);
  for (const [key, assessment] of snap.assessmentsByKey) {
    const [attemptId, itemId] = key.split(':');
    const attempt = attemptId ? snap.factsById.get(attemptId) : undefined;
    if (attempt?.type !== 'activity.workbookAttempt') continue;
    const attemptData = rec(attempt.data);
    if (isCrisisAttemptData(attempt.id, attemptData, scope, snap)) continue;
    const paperId = str(attemptData.paperId);
    const paper = paperId ? snap.factsById.get(paperId) : undefined;
    const materialId = str(rec(paper?.data).materialId) || str(rec(attemptData.paper).materialId);
    if ((paperId && ULID_RE.test(paperId) && !paper) || (materialId && ULID_RE.test(materialId) && !snap.factsById.has(materialId)))
      continue;
    const srcIds = [
      ...new Set(
        [...arr(rec(paper?.data).questions), ...arr(rec(attemptData.paper).questions)]
          .map(rec)
          .filter(q => str(q.id) === itemId)
          .map(q => str(rec(q.sourceQuestionRef).id))
          .filter(Boolean),
      ),
    ];
    if (srcIds.length > 0 && !srcIds.every(srcId => isSnapQuestionAuthorized(snap, srcId, checkQuestions))) continue;
    if (assessment.projectedCriteria?.some(c => c.kc_links.length > 0)) {
      for (const c of assessment.projectedCriteria) {
        if ((c.outcome === 'incorrect' || c.outcome === 'partial') && c.error_stage) {
          for (const l of c.kc_links) if (l.weight > 0 && l.kc_id && snap.factsById.has(l.kc_id)) add(c.error_stage, l.kc_id);
        }
      }
      continue;
    }
    const stage = assessment.errorStage ? str(assessment.errorStage) : '';
    if (stage) for (const srcId of srcIds) for (const cid of conceptsByQuestion.get(srcId) ?? []) add(stage, cid);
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

/** Deterministic greedy selection consuming cognition@6.1 `ranked_probes` with honest semantic fallback. */
export function finalizeQuestionSelection(input: {
  readonly request: QuestionSelectionRequest; readonly candidates: readonly RecalledSelectionCandidate[];
  readonly exposureLocks: UnifiedExposureLockResult | readonly ExposureLock[]; readonly infoGain: SelectionProbeSource;
  readonly snap?: FlowGraphSnapshot; readonly maxSelected?: number;
}): QuestionSelectionPlan {
  const lockById = isLockResult(input.exposureLocks)
    ? input.exposureLocks.lockById : new Map(input.exposureLocks.map(l => [l.questionId, l]));
  const candidates = [...new Map(input.candidates.map(c => [c.id, c])).values()].sort((a, b) => compareId(a.id, b.id));
  const budget = finite(input.request.durationMinutes);
  const maxSelected = Math.max(1, Math.min(32, Math.floor(finite(input.maxSelected) ?? 5)));
  const probesOk = 'ranked_probes' in input.infoGain;
  const probeById = new Map<string, CognitionRankedProbe>();
  if (probesOk) {
    for (const p of input.infoGain.ranked_probes) {
      if ((probeById.get(p.ref)?.mi_per_min ?? -Infinity) < p.mi_per_min) probeById.set(p.ref, p);
    }
  }
  const weakConceptsByStage = errorStageWeakConcepts(input.snap);
  const errorFocus = new Set((input.request.errorStageFocus ?? []).map(str).filter(Boolean).map(canonicalErrorStage));
  const focusedWeak = new Set<string>([...errorFocus].flatMap(stage => [...(weakConceptsByStage.get(stage) ?? [])]));

  const eliminated: EliminatedQuestionPlanItem[] = [];
  const eliminatedIds = new Set<string>();
  const budgetShortfalls = new Set<string>();
  const pushEliminated = (
    c: RecalledSelectionCandidate, reasonCode: EliminatedQuestionPlanItem['reasonCode'],
    reasonLabel: string, detail: string, exposedBy?: string,
  ) => {
    if (eliminatedIds.has(c.id)) return;
    eliminatedIds.add(c.id);
    eliminated.push({
      id: c.id, rev: c.rev, title: c.title, reasonCode, reasonLabel, detail, estMin: c.estMin,
      ...(probesOk ? { infoGain: probeById.get(c.id)?.mi_per_min ?? null } : {}),
      ...(exposedBy ? { exposedBy } : {}), conceptIds: c.conceptIds,
    });
  };

  const eligible: RecalledSelectionCandidate[] = [];
  for (const c of candidates) {
    const lock = lockById.get(c.id);
    if (lock) {
      pushEliminated(
        c, LOCK_META[lock.reason].elim, lock.reasonLabel,
        lock.reason === 'variant_spoiled'
          ? `同族题 ${lock.spoiledBy ?? ''} 的解法已曝光，本题无法独立检验迁移。` : `${lock.reasonLabel}，不能作为本次独立练习证据。`,
        lock.spoiledBy,
      );
    } else if (!c.conceptIds.length) {
      pushEliminated(c, 'unmapped_concepts', '缺少知识点映射', '候选题没有可用概念映射，无法进入信息增益评估与覆盖核算。');
    } else eligible.push(c);
  }

  const selected: SelectedQuestionPlanItem[] = [];
  const selectedIds = new Set<string>();
  const coveredConcepts = new Set<string>();
  const valueOf = (c: RecalledSelectionCandidate) =>
    (probesOk ? (probeById.get(c.id)?.mi_per_min ?? 0) * 3 + c.semanticScore : c.semanticScore * 2) +
    (errorFocus.size > 0 && c.conceptIds.some(id => focusedWeak.has(id)) ? 0.18 : 0) +
    (input.request.targetNovelty !== undefined && c.novelty === input.request.targetNovelty ? 0.08 : 0) +
    (c.conceptIds.some(id => !coveredConcepts.has(id)) ? 0.18 : 0);

  let usedMinutes = 0;
  const remaining = [...eligible];
  while (selected.length < maxSelected && remaining.length) {
    remaining.sort((a, b) => valueOf(b) - valueOf(a) || b.semanticScore - a.semanticScore || compareId(a.id, b.id));
    const c = remaining.shift()!;
    if (budget !== null && usedMinutes + c.estMin > budget) {
      pushEliminated(c, 'over_budget', '超出时长预算', `预计用时 ${c.estMin} 分钟，加入后将超出本次 ${budget} 分钟预算。`);
      if ((probesOk && (probeById.get(c.id)?.mi_per_min ?? 0) >= 0.25) || (!probesOk && c.semanticScore >= 0.35))
        budgetShortfalls.add(c.id);
      continue;
    }
    const probe = probeById.get(c.id);
    const reasonCode: SelectedQuestionPlanItem['reasonCode'] =
      !probesOk || !probe ? 'semantic-fallback' : probe.reason_code === 'probe-unknown' ? 'probe-unknown' : 'reduce-uncertainty';
    const reasonLabel = !probesOk ? '语义与图谱覆盖优先（信息增益引擎暂不可用）'
      : reasonCode === 'probe-unknown' ? '探测未知能力边界'
        : reasonCode === 'reduce-uncertainty' ? '降低当前掌握不确定性' : '未进入信息增益排名，按语义匹配纳入';
    selected.push({
      id: c.id, ref: c.id, rev: c.rev, title: c.title, prompt: c.prompt, estMin: c.estMin,
      infoGain: probesOk ? (probe?.mi_per_min ?? null) : null, reasonCode, reasonLabel, uncertainty: null,
      coveredConcepts: c.conceptIds, conceptIds: c.conceptIds, novelty: c.novelty,
      score: round(valueOf(c)), semanticScore: c.semanticScore, matchReasons: c.matchReasons,
      ...(c.representation ? { representation: c.representation } : {}),
      ...(c.context ? { context: c.context } : {}), ...(c.method ? { method: c.method } : {}),
    });
    selectedIds.add(c.id);
    usedMinutes += c.estMin;
    for (const cid of c.conceptIds) coveredConcepts.add(cid);
  }
  for (const c of remaining) {
    if (selectedIds.has(c.id) || eliminatedIds.has(c.id)) continue;
    const dup = c.conceptIds.every(id => coveredConcepts.has(id));
    pushEliminated(
      c, dup ? 'duplicate_coverage' : 'low_info_gain', dup ? '知识点已覆盖' : '信息增益较低',
      dup ? '本题覆盖的知识点已由更高价值候选覆盖，继续加入只会重复占用时间。' : '在时长与名额约束下，本题的预期增益低于已选候选。',
    );
  }

  const targets = [
    ...(input.request.conceptIds ?? []).map(str).filter(Boolean)
      .map(id => ({ target: id, kind: 'concept' as const, label: conceptTitle(input.snap, id) || id })),
    ...(input.request.coverage ?? []).map(str).filter(Boolean)
      .map(text => ({ target: text, kind: 'coverage' as const, label: text })),
  ];
  const coverageReport: SelectionCoverageReportEntry[] = [];
  const gaps: SelectionGap[] = [];
  const seenTargets = new Set<string>();
  const exposedByTarget: Record<string, readonly { readonly id: string; readonly rev: number }[]> = {};
  for (const t of targets) {
    const key = `${t.kind}:${t.target}`;
    if (seenTargets.has(key)) continue;
    seenTargets.add(key);
    const needle = normalize(t.target);
    const relevant = candidates.filter(c =>
      t.kind === 'concept' ? c.conceptIds.includes(t.target)
        : Boolean(needle) && (tokenIncludes(normalize(c.title), needle) || tokenIncludes(normalize(c.prompt), needle) ||
          c.matchReasons.some(r => tokenIncludes(normalize(r), needle))),
    );
    const lockedRelevant = relevant.filter(c => lockById.has(c.id)).map(c => ({ id: c.id, rev: c.rev }));
    if (lockedRelevant.length) exposedByTarget[key] = lockedRelevant;
    const relIds = new Set(relevant.map(c => c.id));
    const covering = selected.filter(item => relIds.has(item.id));
    const base = { target: t.target, ...(t.kind === 'concept' ? { conceptId: t.target } : {}), kind: t.kind, label: t.label };
    if (covering.length) {
      const ids = covering.map(item => item.id);
      coverageReport.push({
        ...base, ...(probesOk && covering.some(i => (i.infoGain ?? 0) >= 0.25) ? COVERED_COPY.high : COVERED_COPY.low),
        matchedQuestionIds: ids, selectedQuestionIds: ids,
      });
    } else if (!relevant.length) {
      coverageReport.push({ ...base, ...COVERED_COPY.none, matchedQuestionIds: [], selectedQuestionIds: [] });
      gaps.push(makeGap('zero_question_concept', t.target, t.label, t.kind));
    } else {
      const allLocked = relevant.every(c => lockById.has(c.id));
      const allElim = relevant.every(c => eliminatedIds.has(c.id));
      coverageReport.push({
        ...base, status: allLocked ? 'uncovered_all_exposed' : 'uncovered_no_question',
        statusLabel: allLocked ? '题库均已曝光，建议出变式' : allElim ? '有候选但受预算或增益约束未纳入' : COVERED_COPY.none.statusLabel,
        matchedQuestionIds: allLocked ? [] : relevant.map(c => c.id).slice(0, 8), selectedQuestionIds: [],
        detail: allLocked ? '现有相关题均已作答、复测或看过解析，无法独立检验。'
          : allElim ? '存在相关候选题，但受时长预算、名额或增益排序约束未纳入本次选排，并非题库缺口。'
            : '相关候选未能在预算与名额内形成有效覆盖。',
      });
      if (allLocked) gaps.push(makeGap('all_exposed_need_variant', t.target, t.label, t.kind));
    }
  }
  for (const stage of errorFocus) {
    const stageWeak = [...(weakConceptsByStage.get(stage) ?? [])];
    if (stageWeak.length > 0 && !stageWeak.some(id => candidates.some(c => c.conceptIds.includes(id)) && coveredConcepts.has(id))) {
      gaps.push({ kind: 'error_stage_unaddressed', detail: `本次选排尚未覆盖与「${formatErrorStageLabel(stage)}」相关的薄弱概念。`, errorStage: stage });
    }
  }
  for (const id of [...budgetShortfalls].sort()) {
    const c = candidates.find(item => item.id === id);
    if (!c || (c.conceptIds.some(cid => coveredConcepts.has(cid)) && gaps.some(g => g.kind === 'budget_shortfall'))) continue;
    gaps.push({ kind: 'budget_shortfall', detail: `高价值候选「${c.title}」预计 ${c.estMin} 分钟，因时长预算不足未纳入。`, target: id });
  }
  if (!probesOk) {
    gaps.push({ kind: 'deriver_unavailable', detail: `信息增益引擎不可用：${input.infoGain.reason}；已按语义、图谱覆盖与时长预算诚实降级。` });
  }
  return {
    selected, eliminated: eliminated.slice(0, 16), estimatedMinutes: selected.reduce((sum, item) => sum + item.estMin, 0),
    coverageReport, gaps, exposureLockCount: lockById.size,
    deriverStatus: probesOk ? { kind: 'ok', methodVersion: input.infoGain.method_version } : { kind: 'unavailable', reason: input.infoGain.reason },
    revalidation: { candidateRevs: Object.fromEntries(candidates.map(c => [c.id, c.rev])), exposedByTarget },
  };
}

/** Re-filter a persisted selection plan against the current authorized snapshot before returning it. */
export function sanitizeSelectionPlan(
  plan: QuestionSelectionPlan, snap: FlowGraphSnapshot,
  authorizedSelectedIds?: ReadonlySet<string> | ReadonlyMap<string, number>,
  authorizedQuestionIds?: ReadonlySet<string> | ReadonlyMap<string, number>,
): QuestionSelectionPlan {
  const graphConceptIds = conceptsByQuestionMap(snap);
  const knownRevs = new Map<string, number>([
    ...Object.entries(plan.revalidation?.candidateRevs ?? {}),
    ...[...plan.selected, ...plan.eliminated].map(item => [item.id, item.rev] as const),
  ]);
  const matchesAuth = (auth: ReadonlySet<string> | ReadonlyMap<string, number>, id: string, rev?: number) => {
    if (typeof (auth as ReadonlyMap<string, number>).get !== 'function') return (auth as ReadonlySet<string>).has(id);
    const authRev = (auth as ReadonlyMap<string, number>).get(id);
    const expected = rev ?? knownRevs.get(id);
    return authRev !== undefined && (expected === undefined || authRev === expected);
  };
  const isAuthQ = (id: string, rev?: number) => {
    const expected = rev ?? knownRevs.get(id);
    if (authorizedQuestionIds) {
      return matchesAuth(authorizedQuestionIds, id, expected) ||
        Boolean(authorizedSelectedIds && matchesAuth(authorizedSelectedIds, id, expected));
    }
    const fact = snap.factsById.get(id);
    return Boolean(fact && (expected === undefined || fact.rev === expected));
  };
  const isAuthRef = (id: string, rev?: number) => {
    const fact = snap.factsById.get(id);
    return Boolean(fact && (fact.type === 'content.asset' && str(rec(fact.data).kind) === 'question' ? isAuthQ(id, rev ?? knownRevs.get(id)) : true));
  };
  const allowedConcepts = (qId: string, ids: readonly string[]) =>
    ids.filter(c => snap.factsById.has(c) && (graphConceptIds.get(qId)?.has(c) ?? false));

  const selected = plan.selected
    .filter(item => (authorizedSelectedIds ? matchesAuth(authorizedSelectedIds, item.id, item.rev) : isAuthQ(item.id, item.rev)))
    .map(item => ({ ...item, conceptIds: allowedConcepts(item.id, item.conceptIds), coveredConcepts: allowedConcepts(item.id, item.coveredConcepts) }));
  const selectedById = new Map(selected.map(item => [item.id, item]));
  const eliminated = plan.eliminated.filter(item => isAuthQ(item.id, item.rev)).map(item => {
    const conceptIds = allowedConcepts(item.id, item.conceptIds);
    if (!item.exposedBy || isAuthRef(item.exposedBy, knownRevs.get(item.exposedBy))) return { ...item, conceptIds };
    const { exposedBy, ...rest } = item;
    const detail = rest.detail.includes(exposedBy) ? rest.detail.replaceAll(exposedBy, '').replace(/\s{2,}/g, ' ').trim() : rest.detail;
    return { ...rest, detail, conceptIds };
  });

  const gaps: SelectionGap[] = plan.gaps.filter(g =>
    g.kind === 'budget_shortfall' ? Boolean(g.target && isAuthQ(g.target, knownRevs.get(g.target)))
      : (!g.conceptId || snap.factsById.has(g.conceptId)) &&
        (!g.target || !ULID_RE.test(g.target) || isAuthRef(g.target, knownRevs.get(g.target))),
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
        qId => isAuthQ(qId, knownRevs.get(qId)) && (e.kind !== 'concept' || (graphConceptIds.get(qId)?.has(tc) ?? false)),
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
