import { workbookAppealGrade } from '../facts/workbook/appeal.ts';
import { workbookAppealGradeType } from './workbook-appeal-grade.ts';
import type {
  AssessmentRevisionRefWire, ConceptGraphNodeV2, CriterionObservationV2, FormalAssessmentWire,
  KliProfileV2, StudyStageV2, TargetLevelV2,
} from '@mangekyo/kernel';
import { eventAttributedKcIds, eventKcOutcome, formalItemCriteriaV2, type FormalCriterionOutcomeLike } from './evidence-slice-v2.ts';
import {
  arr, clip, DAY_MS, extractReleaseCriteriaByItem, formatErrorStageLabel, num, parseCriterionMeta,
  parseScoreText, parseTickOrZero, rec, str, summarizeCriteriaScore, ULID_RE,
} from './mastery.ts';

export { formatErrorStageLabel } from './mastery.ts';

export type RecordFlowMasteryLevel = 'unknown' | 'fragile' | 'developing' | 'solid';
export type RecordFlowIdentity = {
  readonly id: string; readonly rev: number; readonly kind: string; readonly title: string;
  readonly subject?: string; readonly updatedAt: string | null; readonly author: string;
};
export type RecordFlowPriorBelief = {
  readonly priorReason: string; readonly probability?: number; readonly interval?: readonly [number, number];
};
export type RecordFlowMastery = {
  readonly level: RecordFlowMasteryLevel; readonly score: number | null;
  readonly retrievability: number | null; readonly evidenceCount: number;
  readonly beliefState?: 'observed' | 'prior_belief' | 'unknown';
  readonly stabilityDays?: number | null; readonly priorBelief?: RecordFlowPriorBelief;
};
export type CognitionConceptEdgeKind = 'prereq_of' | 'confuses_with' | 'contrasts_with' | 'subskill_of' | 'encompasses';
export type CognitionConceptEdge = {
  readonly from_kc_id: string; readonly to_kc_id: string; readonly kind: CognitionConceptEdgeKind;
  readonly weight: number; readonly verified: boolean; readonly ref: { readonly id: string; readonly rev: number };
};
export type CognitionInputsFromSnap = {
  readonly conceptGraph: { readonly nodes: readonly ConceptGraphNodeV2[]; readonly edges: readonly CognitionConceptEdge[] };
  readonly examHorizonDays: number | null;
  readonly deadlines: readonly { readonly ref: string; readonly at: string }[];
};
export type RecordFlowMisconception = {
  readonly id: string; readonly summary: string; readonly errorStage?: string; readonly status: string;
  readonly supportCount: number; readonly contradictCount: number; readonly evidenceHref?: string;
};
export type RecordFlowAttempt = {
  readonly paperId: string; readonly paperTitle: string; readonly attemptId: string; readonly attemptRev?: number;
  readonly itemId: string; readonly verdict: string; readonly errorStage?: string; readonly scoreText?: string;
  readonly occurredAt: string | null; readonly href: string;
};
export type RecordFlowDiscussion = {
  readonly sessionId: string; readonly turnId: string; readonly title: string;
  readonly excerpt: string; readonly occurredAt: string | null; readonly href: string;
};
export type RecordFlowNeighbor = {
  readonly id: string; readonly title: string; readonly kind: string;
  readonly relation: string; readonly direction: 'in' | 'out'; readonly href: string;
};
export type RecordFlowNextAction = {
  readonly kind: 'practice' | 'review_mistake' | 'ask_companion' | 'open_graph';
  readonly label: string; readonly href: string;
};
export type RecordFlowProvenance = {
  readonly id: string; readonly rev?: number; readonly kind: string; readonly title: string;
  readonly relation: string; readonly originBadge: string; readonly excerpt?: string; readonly href: string | null;
};
export type RecordFlowView = {
  readonly identity: RecordFlowIdentity; readonly mastery: RecordFlowMastery;
  readonly misconceptions: readonly RecordFlowMisconception[]; readonly attempts: readonly RecordFlowAttempt[];
  readonly discussions: readonly RecordFlowDiscussion[]; readonly graphNeighbors: readonly RecordFlowNeighbor[];
  readonly provenance: readonly RecordFlowProvenance[]; readonly derived: readonly RecordFlowProvenance[];
  readonly nextActions: readonly RecordFlowNextAction[];
};
export type WorkspaceRecordFlowSummary = {
  readonly masteryLevel?: RecordFlowMasteryLevel; readonly errorStageCount: number; readonly attemptCount: number;
  readonly discussionCount: number; readonly neighborCount: number; readonly conceptTags: readonly string[];
  readonly originLabel?: string;
};
export type AgentRecordFlow = {
  readonly mastery: RecordFlowMastery; readonly misconceptions: readonly RecordFlowMisconception[];
  readonly recentAttempts: readonly RecordFlowAttempt[]; readonly graphNeighbors: readonly RecordFlowNeighbor[];
  readonly relatedDiscussions: readonly RecordFlowDiscussion[]; readonly provenance: readonly RecordFlowProvenance[];
  readonly witnessFactIds: readonly string[];
};
export type LearnerModelFlowSignal = AgentRecordFlow & Pick<RecordFlowIdentity, 'id' | 'kind' | 'title' | 'subject'> & {
  readonly remediated?: boolean;
};
export type GraphConceptFlowSource = {
  readonly remediated?: boolean;
  readonly id: string; readonly rev: number; readonly title: string; readonly subject?: string; readonly semesterTag?: string;
  readonly masteryLevel: RecordFlowMasteryLevel; readonly retrievability: number | null; readonly errorStageCount: number;
  readonly linkedQuestionCount: number; readonly linkedAttemptCount: number; readonly goalId?: string;
};
export type RawFlowFact = {
  readonly id: string; readonly type: string; readonly rev: number; readonly author: string;
  readonly createdTick: string; readonly data: unknown; readonly purpose?: readonly string[];
};
export type RawFlowDerivation = { readonly id: string; readonly slotType: string; readonly slotKey: string; readonly value: unknown; readonly manifest?: unknown; readonly effectiveTick?: string };
export type IndexedAssessmentCriterion = FormalCriterionOutcomeLike & { readonly interaction?: NonNullable<CriterionObservationV2['interaction']> };
export type CrisisScope = { readonly turnIds: ReadonlySet<string>; readonly sessionIds: ReadonlySet<string> };
export type BasisFactMeta = { readonly title?: string; readonly kind?: string };
export type SingleConceptFaultWitness = {
  readonly attemptId: string; readonly questionId: string; readonly conceptId: string; readonly conceptTitle: string;
  readonly errorStage: 'reading' | 'modeling' | 'execution'; readonly witnessKind: 'direct_criterion' | 'single_kc';
  readonly occurredAt: string;
};

type IndexedNeighbor = { readonly targetId: string; readonly relation: string; readonly direction: 'in' | 'out'; readonly edgeFactId?: string };
type IndexedAssessment = {
  readonly verdict?: string; readonly errorStage?: string; readonly scoreText?: string; readonly assessedAt?: string;
  readonly hasFormalOutcomes?: boolean; readonly criteria?: readonly IndexedAssessmentCriterion[];
  readonly projectedCriteria?: readonly CriterionObservationV2[];
};
type IndexedFeedback = { readonly turnId: string; readonly message: string; readonly referencedIds: readonly string[]; readonly writtenIds: readonly string[]; readonly isCrisis?: boolean };
type IndexedProvenanceLink = { readonly targetId: string; readonly rev?: number; readonly relation?: string; readonly excerpt?: string; readonly edgeFactId?: string };

export type FlowGraphSnapshot = {
  readonly unassistedRetries?: ReadonlySet<string>;
  readonly workbookEvidence?: ReadonlyMap<string, { helpLevel: string; concepts: ReadonlySet<string> }>;
  readonly factsById: ReadonlyMap<string, RawFlowFact>;
  readonly neighborsById: ReadonlyMap<string, readonly IndexedNeighbor[]>;
  readonly upstreamById: ReadonlyMap<string, readonly IndexedProvenanceLink[]>;
  readonly downstreamById: ReadonlyMap<string, readonly IndexedProvenanceLink[]>;
  readonly onboardingTaggedIds: ReadonlySet<string>;
  readonly attemptsByFact: ReadonlyMap<string, readonly RawFlowFact[]>;
  readonly assessmentsByKey: ReadonlyMap<string, IndexedAssessment>;
  readonly assertionsByRef: ReadonlyMap<string, readonly RawFlowFact[]>;
  readonly turnsByRef: ReadonlyMap<string, readonly RawFlowFact[]>;
  readonly feedbackByTurnId: ReadonlyMap<string, IndexedFeedback>;
  readonly paperIdsByQuestion: ReadonlyMap<string, readonly string[]>;
  readonly paperIdsByMaterial: ReadonlyMap<string, readonly string[]>;
  readonly masteryByConcept?: ReadonlyMap<string, RecordFlowMastery>;
};

export const FLOW_FACT_TYPES = [
  'content.asset', 'content.knowledgeEdge', 'content.textbookPage', 'activity.workspaceEntry',
  'activity.workbookPaper', 'activity.workbookAttempt', 'activity.workbookCorrection', workbookAppealGradeType,
  'activity.retentionPaper', 'activity.retentionPosttest', 'activity.retentionPosttestSubmission',
  'activity.recallIssuance', 'activity.recallSubmission', 'activity.helpExposure',
  'activity.studyTurn', 'activity.textMaterial', 'activity.intakeDocument', 'activity.organizerNote',
  'activity.studyRecord', 'activity.studyGoal', 'learner.studyMark', 'learner.cognitiveRebuttal', 'plan.organizerTask', 'plan.rule',
  'companion.memoryAssertion', 'capture.source',
] as const;

export const FLOW_DERIVATION_SLOT_TYPES = [
  'activity.workbookRubricAssessment', 'activity.workbookFormalAssessment',
  'activity.teachingFeedback', 'predict.forecast', 'learner.cognition',
] as const;

type FormalAssessmentResultWire = {
  readonly releaseRef?: AssessmentRevisionRefWire;
  readonly submissionRef: AssessmentRevisionRefWire;
  readonly outcomes: FormalAssessmentWire['result']['outcomes'];
};
type LegacyFormalAssessmentResult = Partial<FormalAssessmentResultWire> & { readonly items?: readonly unknown[] };
type FormalAssessmentForFlow = { readonly result: FormalAssessmentResultWire } & Omit<FormalAssessmentWire, 'result'>;
type AssertWire<T extends U, U> = T;
type _AssessmentRevisionRefWireCheck = AssertWire<AssessmentRevisionRefWire, { readonly id: string; readonly rev: number }>;
type _FormalAssessmentWireCheck = AssertWire<FormalAssessmentForFlow, FormalAssessmentWire>;

const UNKNOWN_MASTERY: RecordFlowMastery = Object.freeze({ level: 'unknown', score: null, retrievability: null, evidenceCount: 0 });
const CAPTURE_LOCAL_KINDS = new Set(['photo', 'pdf', 'text', 'document', 'url', 'voice', 'anki', 'paper-return']);
const TYPE_TO_KIND: Readonly<Record<string, string>> = {
  'activity.workbookPaper': 'paper', 'activity.workbookAttempt': 'attempt', 'content.textbookPage': 'textbook',
  'activity.textMaterial': 'material', 'activity.organizerNote': 'note', 'activity.studyGoal': 'goal',
  'plan.organizerTask': 'task', 'activity.studyTurn': 'discussion', 'companion.memoryAssertion': 'misconception',
};
const ORIGIN_BADGE_BY_KIND: Readonly<Record<string, string>> = {
  material: '原件', onboarding: '冷启动', textbook: '教材', question: '题库', paper: '试卷',
  attempt: '作答', discussion: '对话', external: '外部来源', discipline: '学科',
  concept: '概念', method: '概念', archetype: '概念', misconception: '错因', note: '笔记', page: '笔记',
};
const UPSTREAM_RELATION_BY_KIND: Readonly<Record<string, string>> = {
  material: '来自原件', external: '来自外部来源', discipline: '所属学科语境', textbook: '源自教材', question: '源于源题',
  paper: '对应试卷', discussion: '由同伴对话提取', concept: '源自概念', method: '源自概念', archetype: '源自概念',
};
const DERIVED_RELATION_BY_KIND: Readonly<Record<string, string>> = {
  paper: '派生试卷', question: '派生题目', concept: '派生概念', method: '派生概念', archetype: '派生概念',
  misconception: '派生错因', attempt: '派生作答', textbook: '派生教材',
};
const DERIVED_PRIORITY: Readonly<Record<string, number>> = {
  paper: 50, misconception: 45, attempt: 40, question: 35, concept: 30, method: 28, archetype: 28, textbook: 25,
};
const UPLOADED_ORIGIN_KINDS = new Set(['material', 'external', 'textbook', 'discussion']);
const CONCEPTUAL_KINDS = new Set(['concept', 'method', 'archetype']);
const CONTEXTUAL_KINDS = new Set(['concept', 'method', 'archetype', 'discipline']);
const AGENT_FLOW_KINDS = new Set(['concept', 'method', 'archetype', 'question', 'textbook', 'material', 'paper', 'attempt']);
const DRIP_ERROR_STAGES = ['reading', 'modeling', 'execution'] as const;
const ONBOARDING_PROVENANCE_ENTRY: RecordFlowProvenance = {
  id: 'onboarding', kind: 'onboarding', title: '初始学习画像建档', relation: '来自冷启动建档', originBadge: '冷启动', href: '/onboarding',
};
const crisisScopeCache = new WeakMap<FlowGraphSnapshot, CrisisScope>();

function addToMap<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
}

function addNeighbor(map: Map<string, IndexedNeighbor[]>, fromId: string, toId: string, relation: string, edgeFactId?: string) {
  if (!fromId || !toId || fromId === toId) return;
  const edge = edgeFactId ? { edgeFactId } : {};
  addToMap(map, fromId, { targetId: toId, relation, direction: 'out', ...edge });
  addToMap(map, toId, { targetId: fromId, relation, direction: 'in', ...edge });
}

function factKindFrom(type: string, data: Record<string, unknown>): string {
  if ((type === 'content.asset' || type === 'activity.workspaceEntry') && str(data.kind)) return str(data.kind);
  if (type === 'capture.source') {
    const k = str(data.kind);
    return k === 'external' || typeof data.sourceSelectionId === 'string' || typeof data.connectorId === 'string' || (k !== '' && !CAPTURE_LOCAL_KINDS.has(k))
      ? 'external' : 'material';
  }
  return TYPE_TO_KIND[type] ?? 'record';
}

const factKind = (fact: RawFlowFact) => factKindFrom(fact.type, rec(fact.data));
const rawTextOf = (data: Record<string, unknown>) =>
  str(data.title) || str(data.canonicalName) || str(data.name) || str(data.text) || str(data.prompt) || str(data.answer) || str(data.body);

export function describeBasisFact(type: string, data: unknown): BasisFactMeta {
  const d = rec(data);
  const title = clip(rawTextOf(d), 48);
  const kind = factKindFrom(type, d);
  return { ...(title ? { title } : {}), ...(kind && kind !== 'record' ? { kind } : {}) };
}

const factTitle = (fact: RawFlowFact): string => clip(rawTextOf(rec(fact.data)), 96) || `${factKind(fact)} · ${fact.id.slice(0, 8)}`;

function factSubject(fact: RawFlowFact | undefined): string | undefined {
  const data = rec(fact?.data);
  const scope = rec(data.scope);
  const found = str(data.subject) || str(data.discipline) || str(data.topic) || str(scope.subject) || str(scope.topic);
  return found ? clip(found, 64) : undefined;
}

function factUpdatedAt(fact: RawFlowFact): string | null {
  const data = rec(fact.data);
  for (const key of ['updatedAt', 'submittedAt', 'savedAt', 'occurredAt', 'capturedAt', 'createdAt', 'recordedAt']) {
    if (str(data[key])) return str(data[key]);
  }
  return null;
}

function factTags(fact: RawFlowFact): string[] {
  const out = [...new Set(arr(rec(fact.data).tags).map(item => (typeof item === 'string' ? str(item) : str(rec(item).term))).filter(Boolean))];
  const subj = factSubject(fact);
  if (subj && !out.includes(subj)) out.push(subj);
  return out;
}

function recordHref(fact: RawFlowFact, factsById: ReadonlyMap<string, RawFlowFact>): string {
  const kind = factKind(fact);
  if (kind === 'paper') return `/papers/${fact.id}`;
  if (kind === 'textbook') return `/textbooks/page?id=${fact.id}`;
  if (kind === 'attempt' && str(rec(fact.data).paperId)) return `/papers/${str(rec(fact.data).paperId)}?attempt=${fact.id}`;
  if (kind === 'discussion') return `/companion?session=${str(rec(fact.data).sessionId) || fact.id}`;
  if (kind === 'material' && factsById.has(fact.id)) return `/materials/saved/${fact.id}`;
  return `/materials/records/${fact.id}`;
}

function extractRefIdsFromValue(value: unknown, into: Set<string>, depth = 0): void {
  if (depth > 4 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) return value.forEach(item => extractRefIdsFromValue(item, into, depth + 1));
  const obj = rec(value);
  const addId = (id: unknown) => {
    if (typeof id === 'string' && ULID_RE.test(id)) into.add(id);
  };
  for (const key of ['id', 'factId', 'sourceId', 'materialId', 'paperId', 'attemptId', 'conceptId', 'questionId']) addId(obj[key]);
  for (const key of ['ref', 'fact', 'sourceRef', 'sourceUse', 'attachment', 'currentObject', 'inputs', 'reads', 'writes']) {
    if (key in obj) extractRefIdsFromValue(obj[key], into, depth + 1);
  }
  if (Array.isArray(obj.evidenceIds)) obj.evidenceIds.forEach(addId);
  else if ('evidenceIds' in obj) extractRefIdsFromValue(obj.evidenceIds, into, depth + 1);
}

export function recordFlowAttemptQuestions(attempt: unknown, currentPaper: unknown) {
  const byItem = new Map<string, Record<string, unknown>>();
  for (const paper of [rec(currentPaper), rec(rec(attempt).paper)]) {
    for (const raw of arr(paper.questions)) {
      const q = rec(raw);
      if (str(q.id)) byItem.set(str(q.id), q);
    }
  }
  return byItem;
}

/** Derive the session-wide D10 crisis scope once per snapshot. */
export function crisisScopeFromSnap(snap: FlowGraphSnapshot | undefined): CrisisScope {
  if (!snap) return { turnIds: new Set<string>(), sessionIds: new Set<string>() };
  const cached = crisisScopeCache.get(snap);
  if (cached) return cached;
  const sessionIds = new Set<string>();
  const turnIds = new Set<string>();
  for (const [turnId, fb] of snap.feedbackByTurnId) {
    if (!fb.isCrisis) continue;
    turnIds.add(turnId);
    const turn = snap.factsById.get(turnId);
    const sessionId = turn?.type === 'activity.studyTurn' && str(rec(turn.data).sessionId);
    sessionIds.add(sessionId || turnId);
  }
  if (sessionIds.size) {
    for (const fact of snap.factsById.values()) {
      const sid = fact.type === 'activity.studyTurn' && str(rec(fact.data).sessionId);
      if (sid && sessionIds.has(sid)) turnIds.add(fact.id);
    }
  }
  const scope: CrisisScope = { turnIds, sessionIds };
  crisisScopeCache.set(snap, scope);
  return scope;
}

function isCrisisStudyTurn(fact: RawFlowFact, snap: FlowGraphSnapshot): boolean {
  if (fact.type !== 'activity.studyTurn') return false;
  const scope = crisisScopeFromSnap(snap);
  return scope.turnIds.has(fact.id) || scope.sessionIds.has(str(rec(fact.data).sessionId) || fact.id);
}

export function memoryGraphNeighbors(snapshot: FlowGraphSnapshot, id: string) {
  const fact = snapshot.factsById.get(id);
  const frozenQuestions = fact?.type === 'activity.workbookAttempt'
    ? arr(rec(rec(fact.data).paper).questions).flatMap(q => {
        const targetId = str(rec(rec(q).sourceQuestionRef).id);
        return targetId ? [{ targetId, relation: 'contains_question', direction: 'out' as const }] : [];
      }) : [];
  const marks = [...snapshot.factsById.values()]
    .filter(f => f.type === 'learner.studyMark' && !rec(f.data).withdrawn && id === (rec(f.data).attemptId ?? rec(f.data).materialId ?? rec(f.data).paperId))
    .slice(0, 8)
    .map(mark => ({ targetId: mark.id, relation: 'study_mark', direction: 'out' as const, sourceId: mark.id }));
  const neighbors: IndexedNeighbor[] = [...frozenQuestions, ...(snapshot.neighborsById.get(id) ?? [])];
  return [
    ...neighbors.map(n => ({
      ...n,
      sourceId: n.edgeFactId ?? (n.relation === 'attempt_of' || n.relation === 'contains_question' ? (n.direction === 'out' ? id : n.targetId) : null),
    })),
    ...marks,
  ];
}

export function recordFlowStudyMarks(snapshot: FlowGraphSnapshot, conceptId: string) {
  const marks = new Map<string, { text: string; href: string }>();
  for (const attempt of recordFlowAttempts(conceptId, snapshot).slice(0, 4)) {
    for (const edge of memoryGraphNeighbors(snapshot, attempt.attemptId)) {
      if (edge.relation !== 'study_mark') continue;
      const mark = rec(snapshot.factsById.get(edge.targetId)?.data);
      const text = str(mark.head);
      if (mark.paperId !== attempt.paperId || mark.questionId !== attempt.itemId ||
          snapshot.factsById.get(attempt.paperId)?.rev !== mark.paperRev || !text || [...text].length > 40) continue;
      marks.set(edge.targetId, { text, href: attempt.href });
      if (marks.size === 4) return [...marks.values()];
    }
  }
  return [...marks.values()];
}

const activeErrorCount = (misconceptions: readonly RecordFlowMisconception[]) =>
  misconceptions.filter(m => Boolean(m.errorStage) || m.status === 'active' || m.status === 'observed').length;
const KLI_PROFILES = new Set<KliProfileV2>(['memory_discrimination', 'procedural_fluency', 'principle_intuition', 'open_construction']);
const STUDY_STAGES = new Set<StudyStageV2>(['learned', 'current', 'not_started', 'excluded']);
const TARGET_LEVELS = new Set<TargetLevelV2>(['school', 'exam', 'selective', 'olympiad']);
const MEMORY_KLI_RE = /思政|政治|历史|地理|生物|语文|古诗|文言|英语|日语|法语|词汇|单词|背诵|记忆|法条|法律|history|biology|politics|geography|vocab/i;
const OPEN_KLI_RE = /写作|作文|论文|论述|演讲|辩论|设计|创作|案例分析|实验设计|writing|essay|composition|design/i;
const PRINCIPLE_KLI_RE = /原理|哲学|经济|直觉|公理|定理证明|概念辨析|philosophy|economics|principle|intuition|theory/i;
const COGNITION_EDGES: Readonly<Record<string, CognitionConceptEdgeKind>> = {
  encompasses: 'encompasses', subskill_of: 'subskill_of', part_of: 'subskill_of', prereq_of: 'prereq_of',
  prerequisite: 'prereq_of', confuses_with: 'confuses_with', confusable: 'confuses_with', contrasts_with: 'contrasts_with',
};
const edgeEndpoint = (raw: unknown) => str(rec(rec(raw).sourceUse).id) || str(rec(raw).id) || str(raw);
const classifyFlowMastery = (score: number, rNow: number, cram: boolean): RecordFlowMasteryLevel =>
  score < 0.55 || rNow < 0.55 ? 'fragile' : score >= 0.80 && rNow >= 0.75 && !cram ? 'solid' : 'developing';
const parseProbInterval = (raw: unknown): readonly [number, number] | undefined => {
  if (!Array.isArray(raw) || raw.length !== 2) return undefined;
  const [lo, hi] = [num(raw[0]), num(raw[1])];
  return lo !== null && hi !== null && lo >= 0 && hi <= 1 && lo <= hi ? [lo, hi] : undefined;
};
const mkAssessment = (verdict?: string, errorStage?: string, scoreText?: string, assessedAt?: string): IndexedAssessment => ({
  ...(verdict ? { verdict } : {}), ...(errorStage ? { errorStage } : {}),
  ...(scoreText ? { scoreText } : {}), ...(assessedAt ? { assessedAt } : {}),
});
type RankedMastery = { readonly mastery: RecordFlowMastery; readonly tick: bigint; readonly rank: number; readonly id: string };
function indexCognitionDerivation(val: Record<string, unknown>, deriv: RawFlowDerivation, out: Map<string, RankedMastery>) {
  const tick = parseTickOrZero(deriv.effectiveTick);
  const put = (kcId: string, mastery: RecordFlowMastery, rank: number) => {
    if (!kcId || kcId.startsWith('frozen-item/')) return;
    const prev = out.get(kcId);
    if (!prev || tick > prev.tick || (tick === prev.tick && (rank > prev.rank || (rank === prev.rank && deriv.id > prev.id)))) {
      out.set(kcId, { mastery, tick, rank, id: deriv.id });
    }
  };
  const putObs = (kcId: string, score: number | null, rNow: number | null, ev: number, stab: number | null, cram: boolean) => {
    if (score === null || rNow === null || score < 0 || score > 1 || rNow < 0 || rNow > 1 || ev <= 0) return;
    put(kcId, {
      level: classifyFlowMastery(score, rNow, cram), score, retrievability: rNow, evidenceCount: ev,
      beliefState: 'observed', ...(stab !== null ? { stabilityDays: stab } : {}),
    }, 2);
  };
  const putPrior = (kcId: string, reason: string, prior: Record<string, unknown>) => {
    const probability = num(prior.probability);
    const interval = parseProbInterval(prior.interval);
    put(kcId, {
      ...UNKNOWN_MASTERY, beliefState: 'prior_belief',
      priorBelief: { priorReason: reason || 'graph', ...(probability !== null && { probability }), ...(interval && { interval }) },
    }, 1);
  };
  const putEstimate = (est: Record<string, unknown>) => {
    const kcId = str(rec(rec(rec(val.input).target).dimensions).kcId) || str(rec(est.bucket).kcId);
    const prior = rec(est.priorBelief);
    if (str(est.kind) === 'unknown' && str(prior.priorReason)) return putPrior(kcId, str(prior.priorReason), prior);
    if (str(est.kind) !== 'probabilistic') return;
    const rNow = num(est.probability);
    const ctrl = rec(est.controlState);
    const ev = num(ctrl.n_indep) ?? (arr(est.evidenceRefs).length || Math.ceil(num(est.effectiveEvidence) ?? 0));
    return putObs(kcId, num(est.masteryProb) ?? rNow, rNow, ev, num(est.stabilityDays) ?? num(ctrl.s_long), ctrl.cramming_risk === true);
  };
  const method = rec(val.method);
  if (str(method.id) === 'cognition' && ['6.1', '6'].includes(str(method.version))) return putEstimate(rec(val.estimate));
  if (!['cognition@6.1', 'cognition@6'].includes(str(val.method_version))) return;
  const seenKcs = new Set<string>();
  for (const raw of arr(val.beliefs_v2)) {
    const b = rec(raw);
    const kcId = str(b.kc_id);
    seenKcs.add(kcId);
    if (str(b.state) === 'prior_belief') putPrior(kcId, str(b.prior_reason), b);
    if (str(b.state) !== 'observed') continue;
    const [score, ctrl] = [num(b.probability), rec(b.control_state)];
    const [ev, stab] = [num(ctrl.n_indep) ?? arr(b.evidence_refs).length, num(b.stability_days) ?? num(ctrl.s_long)];
    putObs(kcId, score, num(b.r_now) ?? score, ev, stab, ctrl.cramming_risk === true);
  }
  for (const raw of arr(val.state_vector)) {
    const row = rec(raw);
    const kcId = str(row.concept_id);
    if (seenKcs.has(kcId) || str(row.state) !== 'known') continue;
    const [rNow, ev] = [num(row.r_now), arr(row.evidence_refs).length || Math.ceil(num(row.effective_evidence) ?? 0)];
    putObs(kcId, num(row.mastery_prob) ?? rNow, rNow, ev, num(row.stability_days), false);
  }
}
export function inferConceptKliProfile(fact: RawFlowFact | undefined, snap?: FlowGraphSnapshot): KliProfileV2 {
  const explicit = str(rec(fact?.data).kli_profile) || str(rec(fact?.data).kliProfile);
  if (KLI_PROFILES.has(explicit as KliProfileV2)) return explicit as KliProfileV2;
  const upstream = fact && snap
    ? (snap.upstreamById.get(fact.id) ?? []).map(l => snap.factsById.get(l.targetId))
      .filter((f): f is RawFlowFact => Boolean(f) && factKind(f!) === 'discipline')
      .map(f => `${factTitle(f)} ${factSubject(f) ?? ''} ${str(rec(rec(f.data).discipline_context).learningScope)}`) : [];
  const text = [...(fact ? [factSubject(fact) ?? '', factTitle(fact), ...factTags(fact)] : []), ...upstream].join(' ');
  return OPEN_KLI_RE.test(text) ? 'open_construction' : MEMORY_KLI_RE.test(text) ? 'memory_discrimination'
    : PRINCIPLE_KLI_RE.test(text) ? 'principle_intuition' : 'procedural_fluency';
}

function cognitionEdges(facts: readonly RawFlowFact[], kept: ReadonlySet<string>): CognitionConceptEdge[] {
  const edges: CognitionConceptEdge[] = [];
  const seen = new Set<string>();
  for (const f of facts) {
    const d = rec(f.data);
    const from = edgeEndpoint(d.from) || edgeEndpoint(d.from_ref);
    const to = edgeEndpoint(d.to) || edgeEndpoint(d.to_ref);
    const kind = COGNITION_EDGES[str(d.kind)];
    if (!kind || !from || !to || from === to || !kept.has(from) || !kept.has(to)) continue;
    const key = `${from}\0${to}\0${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({
      from_kc_id: from, to_kc_id: to, kind, weight: Math.min(1, Math.max(0, num(d.weight) ?? num(d.confidence) ?? 0.8)),
      verified: d.verified === true || Boolean(d.verification), ref: { id: f.id, rev: Math.max(1, f.rev) },
    });
  }
  edges.sort((a, b) => a.from_kc_id.localeCompare(b.from_kc_id) || a.to_kc_id.localeCompare(b.to_kc_id) || a.kind.localeCompare(b.kind));
  return edges.slice(0, 512);
}

export function buildCognitionInputsFromSnap(
  snap: FlowGraphSnapshot, options?: { readonly conceptIds?: readonly string[]; readonly asOfAt?: string },
): CognitionInputsFromSnap {
  const nodeIds = new Set((options?.conceptIds ?? []).map(str).filter(Boolean));
  const edgeFacts: RawFlowFact[] = [];
  const deadlines: { readonly ref: string; readonly at: string; readonly ms: number }[] = [];
  const asOfMs = Date.parse(options?.asOfAt ?? '') || Date.now();
  for (const f of snap.factsById.values()) {
    if (f.type === 'content.knowledgeEdge') edgeFacts.push(f);
    else if (f.type === 'plan.rule') {
      const d = rec(f.data);
      const rawDate = str(d.date);
      if (str(d.kind) !== 'exam' || !rawDate) continue;
      const ms = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? Date.parse(`${rawDate}T23:59:59.999Z`) : Date.parse(rawDate);
      if (Number.isFinite(ms) && ms >= asOfMs) deadlines.push({ ref: f.id, at: new Date(ms).toISOString(), ms });
    } else if (CONCEPTUAL_KINDS.has(factKind(f))) nodeIds.add(f.id);
  }
  const kept = [...nodeIds].sort().slice(0, 256);
  const nodes: ConceptGraphNodeV2[] = kept.map(kcId => {
    const f = snap.factsById.get(kcId);
    const d = rec(f?.data);
    const [stage, level] = [str(d.study_stage) || str(d.studyStage), str(d.target_level) || str(d.targetLevel)];
    return {
      kc_id: kcId, kli_profile: inferConceptKliProfile(f, snap),
      ...(STUDY_STAGES.has(stage as StudyStageV2) ? { study_stage: stage as StudyStageV2 } : {}),
      ...(TARGET_LEVELS.has(level as TargetLevelV2) ? { target_level: level as TargetLevelV2 } : {}),
    };
  });
  deadlines.sort((a, b) => a.ms - b.ms || a.ref.localeCompare(b.ref));
  const examHorizonDays = deadlines.length ? Math.round(((deadlines[0]!.ms - asOfMs) / DAY_MS) * 1000) / 1000 : null;
  return {
    conceptGraph: { nodes, edges: cognitionEdges(edgeFacts, new Set(kept)) },
    examHorizonDays, deadlines: deadlines.map(({ ref, at }) => ({ ref, at })),
  };
}

type FlowIndexState = {
  readonly factsById: ReadonlyMap<string, RawFlowFact>;
  readonly neighborsById: Map<string, IndexedNeighbor[]>;
  readonly upstreamById: Map<string, IndexedProvenanceLink[]>;
  readonly downstreamById: Map<string, IndexedProvenanceLink[]>;
  readonly onboardingTaggedIds: Set<string>;
  readonly attemptsByFact: Map<string, RawFlowFact[]>;
  readonly assessmentsByKey: Map<string, IndexedAssessment>;
  readonly assertionsByRef: Map<string, RawFlowFact[]>;
  readonly turnsByRef: Map<string, RawFlowFact[]>;
  readonly feedbackByTurnId: Map<string, IndexedFeedback>;
  readonly paperIdsByQuestion: Map<string, string[]>;
  readonly paperIdsByMaterial: Map<string, string[]>;
  readonly rankedMastery: Map<string, RankedMastery>;
};
type FormalOutcomeBucket = {
  criteria: IndexedAssessmentCriterion[]; verdict: string | undefined; errorStages: Set<string>; scoreText: string | undefined;
};
type FormalOutcomeRow = Readonly<ReturnType<typeof formalOutcomeRow>>;

function createFlowIndex(facts: readonly RawFlowFact[]): FlowIndexState {
  return {
    factsById: new Map(facts.map(f => [f.id, f])),
    neighborsById: new Map(), upstreamById: new Map(), downstreamById: new Map(), onboardingTaggedIds: new Set(),
    attemptsByFact: new Map(), assessmentsByKey: new Map(), assertionsByRef: new Map(), turnsByRef: new Map(),
    feedbackByTurnId: new Map(), paperIdsByQuestion: new Map(), paperIdsByMaterial: new Map(), rankedMastery: new Map(),
  };
}

function linkProvenance(
  state: FlowIndexState, childId: string, parentId: string,
  meta?: { readonly rev?: number; readonly upstreamRelation?: string; readonly derivedRelation?: string; readonly excerpt?: string; readonly edgeFactId?: string },
): void {
  if (!childId || !parentId || childId === parentId) return;
  const shared = { ...(meta?.excerpt ? { excerpt: meta.excerpt } : {}), ...(meta?.edgeFactId ? { edgeFactId: meta.edgeFactId } : {}) };
  const up = { targetId: parentId, ...(meta?.rev !== undefined ? { rev: meta.rev } : {}), ...shared };
  addToMap(state.upstreamById, childId, meta?.upstreamRelation ? { ...up, relation: meta.upstreamRelation } : up);
  addToMap(state.downstreamById, parentId, { targetId: childId, ...(meta?.derivedRelation ? { relation: meta.derivedRelation } : {}), ...shared });
}

function indexTeachingFeedback(state: FlowIndexState, deriv: RawFlowDerivation, val: Record<string, unknown>): void {
  if (val.carePause) {
    state.feedbackByTurnId.set(deriv.slotKey, { turnId: deriv.slotKey, message: '', referencedIds: [], writtenIds: [], isCrisis: true });
    return;
  }
  const refs = new Set<string>();
  extractRefIdsFromValue(deriv.manifest, refs);
  extractRefIdsFromValue(val, refs);
  const writtenIds = new Set<string>(arr(val.writes).map(w => str(rec(w).id) || str(rec(rec(w).ref).id)).filter(id => id && id !== deriv.slotKey));
  state.feedbackByTurnId.set(deriv.slotKey, {
    turnId: deriv.slotKey, message: clip(str(val.message) || str(val.rationale), 180),
    referencedIds: [...refs], writtenIds: [...writtenIds],
  });
}

function indexRubricAssessment(state: FlowIndexState, val: Record<string, unknown>): void {
  const attemptId = str(val.attemptId);
  const questionId = str(val.questionId);
  if (!attemptId || !questionId) return;
  const key = `${attemptId}:${questionId}`;
  const verdict = str(val.verdict);
  const errorStage = str(val.errorStage) || str(val.error_stage);
  const scoreText = parseScoreText(val.score);
  const assessedAt = str(val.assessedAt);
  const existing = state.assessmentsByKey.get(key);
  if (!existing?.hasFormalOutcomes) {
    state.assessmentsByKey.set(key, mkAssessment(verdict, errorStage, scoreText, assessedAt));
    return;
  }
  if (existing.verdict || !verdict) return;
  const stage = existing.errorStage || (verdict === 'correct' ? undefined : errorStage);
  state.assessmentsByKey.set(key, {
    ...existing, ...mkAssessment(verdict, stage, existing.scoreText || scoreText, existing.assessedAt || assessedAt),
  });
}

function formalOutcomeRow(item: Record<string, unknown>) {
  return {
    itemId: str(item.itemId) || str(item.questionId) || str(rec(item.item).id),
    criterionId: str(item.criterionId),
    state: str(item.state) || undefined,
    verdict: str(item.verdict) || str(item.result) || str(item.outcome) || undefined,
    errorStage: str(item.errorStage) || str(item.error_stage) || undefined,
    scoreText: parseScoreText(item.score),
  };
}

function appendFormalCriterion(
  bucket: FormalOutcomeBucket, item: Record<string, unknown>, row: FormalOutcomeRow,
  meta: ReturnType<typeof parseCriterionMeta> | undefined,
): void {
  const outcome = meta?.outcome || row.verdict;
  bucket.criteria.push({
    criterionId: row.criterionId, earned: num(item.earned) ?? meta?.earned ?? null,
    ...(row.state ? { state: row.state } : {}), ...(outcome ? { outcome } : {}),
    ...(meta?.maximum !== undefined ? { maximum: meta.maximum } : {}), ...(row.errorStage ? { errorStage: row.errorStage } : {}),
    ...(meta?.evaluator ? { evaluator: meta.evaluator } : {}), ...(meta?.inputs ? { inputs: meta.inputs } : {}),
    ...(meta?.kcLinks ? { kcLinks: meta.kcLinks } : {}), ...(meta?.interaction ? { interaction: meta.interaction } : {}),
  });
}

function groupFormalOutcomes(val: Record<string, unknown>, rawOutcomes: readonly unknown[]): Map<string, FormalOutcomeBucket> {
  const metaByKey = new Map<string, ReturnType<typeof parseCriterionMeta>>();
  for (const raw of arr(val.criteria)) {
    const parsed = parseCriterionMeta(raw);
    if (parsed.itemId && parsed.criterionId) metaByKey.set(`${parsed.itemId}:${parsed.criterionId}`, parsed);
  }
  const grouped = new Map<string, FormalOutcomeBucket>();
  for (const rawItem of rawOutcomes) {
    const item = rec(rawItem);
    const row = formalOutcomeRow(item);
    if (!row.itemId) continue;
    const bucket = grouped.get(row.itemId) ?? { criteria: [], errorStages: new Set<string>(), verdict: undefined, scoreText: undefined };
    bucket.verdict ??= row.verdict;
    bucket.scoreText ??= row.scoreText;
    if (row.errorStage) bucket.errorStages.add(row.errorStage);
    if (row.criterionId) appendFormalCriterion(bucket, item, row, metaByKey.get(`${row.itemId}:${row.criterionId}`));
    grouped.set(row.itemId, bucket);
  }
  return grouped;
}

function settleFormalGroups(state: FlowIndexState, attemptId: string, grouped: Map<string, FormalOutcomeBucket>): void {
  const attemptData = rec(state.factsById.get(attemptId)?.data);
  const attemptPaperId = str(attemptData.paperId);
  const releaseCriteriaByItem = extractReleaseCriteriaByItem(rec((attemptPaperId ? state.factsById.get(attemptPaperId)?.data : undefined) ?? attemptData.paper));
  for (const [itemId, bucket] of grouped) {
    const key = `${attemptId}:${itemId}`;
    const prior = state.assessmentsByKey.get(key);
    const singleStage = bucket.errorStages.size === 1 ? [...bucket.errorStages][0] : undefined;
    const projected = bucket.criteria.length ? formalItemCriteriaV2(bucket.criteria, releaseCriteriaByItem.get(itemId)) : undefined;
    const settled = projected?.outcome === 'unknown' ? undefined : projected;
    const verdict = settled?.outcome ?? bucket.verdict ?? prior?.verdict;
    const scoreText = (settled && summarizeCriteriaScore(settled.criteria).scoreText) ?? bucket.scoreText ?? prior?.scoreText;
    const stage = projected?.errorStage ?? singleStage ?? (settled ? undefined : prior?.errorStage);
    const errorStage = settled?.outcome === 'correct' ? undefined : stage;
    state.assessmentsByKey.set(key, {
      ...mkAssessment(verdict, errorStage, scoreText, prior?.assessedAt),
      ...(projected && { hasFormalOutcomes: true, criteria: bucket.criteria, projectedCriteria: projected.criteria }),
    });
  }
}

function indexFormalLegacyItems(state: FlowIndexState, attemptId: string, rawItems: readonly unknown[]): void {
  for (const rawItem of rawItems) {
    const item = rec(rawItem);
    const { itemId, verdict, errorStage, scoreText } = formalOutcomeRow(item);
    const questionId = str(item.questionId) || itemId;
    const key = `${attemptId}:${questionId}`;
    if (!attemptId || !questionId || state.assessmentsByKey.has(key)) continue;
    state.assessmentsByKey.set(key, mkAssessment(verdict, errorStage, scoreText));
  }
}

function indexFormalAssessment(state: FlowIndexState, val: Record<string, unknown>): void {
  const result = rec(val.result) as LegacyFormalAssessmentResult;
  const attemptId = str(rec(result.submissionRef).id) || str(val.attemptId) || str(rec(val.submissionRef).id);
  const rawOutcomes = arr(result.outcomes);
  if (rawOutcomes.length > 0 && attemptId) {
    settleFormalGroups(state, attemptId, groupFormalOutcomes(val, rawOutcomes));
    return;
  }
  indexFormalLegacyItems(state, attemptId, arr(result.items).length ? arr(result.items) : arr(val.items));
}

function indexFlowDerivations(state: FlowIndexState, derivations: readonly RawFlowDerivation[]): void {
  for (const deriv of derivations) {
    const rawVal = rec(deriv.value);
    const envelopeKind = str(rawVal.kind);
    if (['unknown', 'error', 'failed', 'rejected'].includes(envelopeKind)) continue;
    const val = envelopeKind === 'value' && rawVal.value !== null && typeof rawVal.value === 'object' && !Array.isArray(rawVal.value)
      ? rec(rawVal.value) : rawVal;
    if (deriv.slotType === 'predict.forecast' || deriv.slotType === 'learner.cognition') indexCognitionDerivation(val, deriv, state.rankedMastery);
    else if (deriv.slotType === 'activity.teachingFeedback') indexTeachingFeedback(state, deriv, val);
    else if (deriv.slotType === 'activity.workbookRubricAssessment') indexRubricAssessment(state, val);
    else if (deriv.slotType === 'activity.workbookFormalAssessment') indexFormalAssessment(state, val);
  }
}

function indexAppealGrades(state: FlowIndexState, facts: readonly RawFlowFact[]): void {
  for (const fact of facts) {
    if (fact.type !== workbookAppealGradeType) continue;
    const grade = workbookAppealGrade(fact.data);
    const attempt = state.factsById.get(grade.attemptId);
    if (attempt?.type !== 'activity.workbookAttempt' || attempt.rev !== grade.attemptRev || rec(attempt.data).paperId !== grade.paperId) continue;
    state.assessmentsByKey.set(`${grade.attemptId}:${grade.itemId}`, {
      verdict: grade.verdict, assessedAt: grade.resolvedAt, hasFormalOutcomes: true,
      ...(grade.score ? { scoreText: `${grade.score.earned}/${grade.score.maximum}` } : {}),
    });
  }
}

function indexKnowledgeEdgeFact(state: FlowIndexState, fact: RawFlowFact, data: Record<string, unknown>): void {
  const fromId = str(rec(rec(data.from).sourceUse).id);
  const toId = str(rec(rec(data.to).sourceUse).id);
  const relation = str(data.kind) || 'related_to';
  addNeighbor(state.neighborsById, fromId, toId, relation, fact.id);
  if (str(data.scope).startsWith('冷启动')) {
    if (fromId) state.onboardingTaggedIds.add(fromId);
    if (toId) state.onboardingTaggedIds.add(toId);
  }
  if (relation === 'derived_from') linkProvenance(state, fromId, toId, { edgeFactId: fact.id });
  else if (relation === 'maps_to_chapter') linkProvenance(state, fromId, toId, { upstreamRelation: '源自教材', edgeFactId: fact.id });
}

function indexWorkbookPaperFact(state: FlowIndexState, fact: RawFlowFact, data: Record<string, unknown>): void {
  const materialId = str(data.materialId);
  if (materialId) {
    addToMap(state.paperIdsByMaterial, materialId, fact.id);
    addNeighbor(state.neighborsById, fact.id, materialId, 'derived_from');
    linkProvenance(state, fact.id, materialId, { upstreamRelation: '来自原件', derivedRelation: '派生试卷' });
  }
  for (const rawQ of arr(data.questions)) {
    const q = rec(rawQ);
    const srcRef = rec(q.sourceQuestionRef);
    const sourceQId = str(srcRef.id);
    const sourceQRev = num(srcRef.rev);
    if (sourceQId) {
      addToMap(state.paperIdsByQuestion, sourceQId, fact.id);
      addNeighbor(state.neighborsById, fact.id, sourceQId, 'contains_question');
      linkProvenance(state, fact.id, sourceQId, { ...(sourceQRev !== null ? { rev: sourceQRev } : {}), upstreamRelation: '源于源题', derivedRelation: '派生试卷' });
    }
    for (const rawCid of arr(q.conceptIds)) {
      const cid = str(rawCid);
      if (cid) addNeighbor(state.neighborsById, fact.id, cid, 'targets_concept');
    }
  }
}

function indexWorkbookCorrectionFact(state: FlowIndexState, fact: RawFlowFact, data: Record<string, unknown>): void {
  const attemptId = str(rec(data.attempt).id);
  const paperId = str(data.paperId);
  if (attemptId) linkProvenance(state, fact.id, attemptId, { upstreamRelation: '订正原作答', derivedRelation: '错题订正' });
  if (paperId) linkProvenance(state, fact.id, paperId, { upstreamRelation: '对应试卷', derivedRelation: '错题订正' });
}

function indexWorkbookAttemptFact(state: FlowIndexState, fact: RawFlowFact, data: Record<string, unknown>): void {
  const paperId = str(data.paperId);
  addToMap(state.attemptsByFact, fact.id, fact);
  const paperData = rec(state.factsById.get(paperId)?.data);
  if (paperId) {
    addToMap(state.attemptsByFact, paperId, fact);
    addNeighbor(state.neighborsById, fact.id, paperId, 'attempt_of');
    linkProvenance(state, fact.id, paperId, { upstreamRelation: '对应试卷', derivedRelation: '派生作答' });
    if (str(paperData.materialId)) addToMap(state.attemptsByFact, str(paperData.materialId), fact);
  }
  for (const q of recordFlowAttemptQuestions(data, paperData).values()) {
    const sourceId = str(rec(q.sourceQuestionRef).id);
    if (sourceId) addToMap(state.attemptsByFact, sourceId, fact);
    for (const rawCid of arr(q.conceptIds)) {
      const cid = str(rawCid);
      if (cid) addToMap(state.attemptsByFact, cid, fact);
    }
  }
  const itemIds = new Set<string>([
    ...arr(data.feedback).map(r => str(rec(r).questionId)), ...arr(rec(data.paper).questions).map(r => str(rec(r).id)),
  ].filter(Boolean));
  for (const itemId of itemIds) {
    const criteria = state.assessmentsByKey.get(`${fact.id}:${itemId}`)?.projectedCriteria;
    for (const kcId of eventAttributedKcIds({ criteria }) ?? []) {
      addToMap(state.attemptsByFact, kcId, fact);
    }
  }
}

function linkAssertionEvidence(
  state: FlowIndexState, fact: RawFlowFact, refs: Set<string>,
  evidence: { readonly id: string; readonly rev: number | null; readonly excerpt: string; readonly recordRef: boolean },
): void {
  if (!evidence.id) return;
  if (evidence.recordRef) refs.add(evidence.id);
  linkProvenance(state, fact.id, evidence.id, {
    ...(evidence.rev !== null ? { rev: evidence.rev } : {}), upstreamRelation: '证据依据', derivedRelation: '派生错因',
    ...(evidence.excerpt ? { excerpt: evidence.excerpt } : {}),
  });
}

function indexMemoryAssertionFact(state: FlowIndexState, fact: RawFlowFact, data: Record<string, unknown>): void {
  const refs = new Set<string>();
  const quoteExcerpt = clip(str(data.quote_excerpt), 160);
  for (const link of arr(data.links)) {
    const id = str(rec(link).id);
    if (id) { refs.add(id); addToMap(state.downstreamById, id, { targetId: fact.id, relation: '派生错因' }); }
  }
  for (const ev of arr(data.evidence)) {
    linkAssertionEvidence(state, fact, refs, { id: str(rec(ev).id), rev: num(rec(ev).rev), excerpt: quoteExcerpt, recordRef: true });
  }
  for (const ev of arr(data.evidence_refs)) {
    linkAssertionEvidence(state, fact, refs, {
      id: str(rec(ev).id), rev: num(rec(ev).rev), excerpt: clip(str(rec(ev).excerpt) || quoteExcerpt, 160), recordRef: true,
    });
  }
  const sourceRef = rec(data.sourceRef);
  linkAssertionEvidence(state, fact, refs, {
    id: str(sourceRef.id) || str(rec(sourceRef.fact).id), rev: num(sourceRef.rev) ?? num(rec(sourceRef.fact).rev),
    excerpt: quoteExcerpt, recordRef: true,
  });
  const belief = rec(data.belief);
  if (str(belief.turn)) linkProvenance(state, fact.id, str(belief.turn), { upstreamRelation: '由同伴对话提取', derivedRelation: '派生错因' });
  for (const ob of arr(belief.objectBasis)) {
    linkAssertionEvidence(state, fact, refs, { id: str(rec(ob).id), rev: num(rec(ob).rev), excerpt: '', recordRef: false });
  }
  for (const refId of refs) addToMap(state.assertionsByRef, refId, fact);
}

function indexStudyTurnFact(state: FlowIndexState, fact: RawFlowFact, data: Record<string, unknown>, crisisSessionIds: ReadonlySet<string>): void {
  const fb = state.feedbackByTurnId.get(fact.id);
  if (fb?.isCrisis || crisisSessionIds.has(str(data.sessionId) || fact.id)) return;
  const refs = new Set<string>([
    str(rec(data.attachment).id), str(rec(data.currentObject).id), ...(fb?.referencedIds ?? []).filter(id => id !== fact.id),
  ].filter(Boolean));
  for (const writtenId of fb?.writtenIds ?? []) linkProvenance(state, writtenId, fact.id, { upstreamRelation: '由同伴对话提取' });
  for (const refId of refs) addToMap(state.turnsByRef, refId, fact);
}

function indexBasisLinks(state: FlowIndexState, fact: RawFlowFact, data: Record<string, unknown>): void {
  for (const rawLink of arr(data.links)) {
    const linkId = typeof rawLink === 'string' ? str(rawLink) : str(rec(rawLink).id);
    if (linkId) addNeighbor(state.neighborsById, fact.id, linkId, 'references');
  }
  for (const rawBasis of arr(data.basis)) {
    const bRec = rec(rawBasis);
    const bFact = rec(bRec.fact);
    const basisId = str(bRec.id) || str(bFact.id);
    if (!basisId) continue;
    const basisRev = num(bRec.rev) ?? num(bFact.rev);
    const excerpt = clip(str(bRec.excerpt) || str(bRec.quote), 160);
    addNeighbor(state.neighborsById, fact.id, basisId, 'based_on');
    linkProvenance(state, fact.id, basisId, { ...(basisRev !== null ? { rev: basisRev } : {}), ...(excerpt ? { excerpt } : {}) });
  }
}

function indexFlowFacts(state: FlowIndexState, facts: readonly RawFlowFact[], crisisSessionIds: ReadonlySet<string>): void {
  for (const fact of facts) {
    const data = rec(fact.data);
    if (fact.type === 'content.knowledgeEdge') indexKnowledgeEdgeFact(state, fact, data);
    else if (fact.type === 'activity.workbookPaper') indexWorkbookPaperFact(state, fact, data);
    else if (fact.type === 'activity.workbookCorrection') indexWorkbookCorrectionFact(state, fact, data);
    else if (fact.type === 'activity.workbookAttempt') indexWorkbookAttemptFact(state, fact, data);
    else if (fact.type === 'companion.memoryAssertion') indexMemoryAssertionFact(state, fact, data);
    else if (fact.type === 'activity.studyTurn') indexStudyTurnFact(state, fact, data, crisisSessionIds);
    else indexBasisLinks(state, fact, data);
  }
}

/** Index active facts and effective derivations into an in-memory multi-hop lookup graph. */
export function indexRecordFlowSnapshot(facts: readonly RawFlowFact[], derivations: readonly RawFlowDerivation[]): FlowGraphSnapshot {
  const state = createFlowIndex(facts);
  indexFlowDerivations(state, derivations);
  indexAppealGrades(state, facts);
  const { rankedMastery, ...index } = state;
  const snapshot: FlowGraphSnapshot = {
    ...index, masteryByConcept: new Map([...rankedMastery].map(([id, entry]) => [id, entry.mastery])),
  };
  indexFlowFacts(state, facts, crisisScopeFromSnap(snapshot).sessionIds);
  return snapshot;
}

function* relatedFacts(ids: ReadonlySet<string>, index: ReadonlyMap<string, readonly RawFlowFact[]>) {
  for (const id of ids) yield* index.get(id) ?? [];
}

function* attemptItems(data: Record<string, unknown>, paper?: unknown) {
  const questions = recordFlowAttemptQuestions(data, paper);
  for (const raw of arr(data.feedback)) {
    const feedback = rec(raw);
    const itemId = str(feedback.questionId);
    if (itemId) yield { itemId, feedback, question: questions.get(itemId) };
  }
}

const attemptHref = (paperId: string, attemptId: string, itemId: string) =>
  paperId ? `/papers/${paperId}?attempt=${attemptId}#${itemId}` : `/materials/records/${attemptId}`;

type AttemptItem = {
  attempt: RecordFlowAttempt;
  questionKey: string;
  time: number;
  unassisted: boolean;
  fullyCorrect: boolean;
};

function unassistedForReview(
  snap: FlowGraphSnapshot, key: string, conceptId: string | undefined, rawHelp: unknown,
) {
  if (!snap.workbookEvidence) return rawHelp === 'independent';
  const witness = snap.workbookEvidence.get(key);
  if (!witness) return snap.unassistedRetries?.has(key) === true;
  return witness.helpLevel === 'independent' && (!conceptId || witness.concepts.has(conceptId));
}

function summarizeAttempts(items: AttemptItem[]) {
  const recent = items.sort((a, b) => b.time - a.time || b.attempt.attemptId.localeCompare(a.attempt.attemptId)).slice(0, 20);
  const passedAt = new Map<string, number>();
  const unresolved: RecordFlowAttempt[] = [];
  let corrected = false;
  let stillIncorrect = false;
  for (const { attempt, questionKey, time, unassisted, fullyCorrect } of recent) {
    // Only strictly later submissions count. A later relapse stays open even after an earlier success.
    if (unassisted && fullyCorrect && time > 0 && !passedAt.has(questionKey)) passedAt.set(questionKey, time);
    if (attempt.verdict === 'correct') continue;
    const wrong = attempt.verdict === 'incorrect' || attempt.verdict === 'partial';
    if (time > 0 && (passedAt.get(questionKey) ?? 0) > time) {
      if (wrong) corrected = true;
      continue;
    }
    if (unassisted && wrong) stillIncorrect = true;
    unresolved.push(attempt);
  }
  return { attempts: recent.map(row => row.attempt), unresolved, corrected: corrected && !stillIncorrect };
}

function collectAttempts(target: RawFlowFact, relatedIds: ReadonlySet<string>, snap: FlowGraphSnapshot) {
  const conceptId = factKind(target) === 'concept' ? target.id : undefined;
  function itemResult(key: string, fb: Record<string, unknown>, question: Record<string, unknown> | undefined, direct: boolean) {
    const assessment = snap.assessmentsByKey.get(key);
    const criteria = assessment?.projectedCriteria;
    if (conceptId !== undefined && criteria?.length) {
      const verdict = eventKcOutcome({ criteria }, conceptId);
      if (verdict !== 'unknown') {
        const { scoreText, singleStage } = summarizeCriteriaScore(criteria, conceptId);
        return { verdict, scoreText, errorStage: verdict === 'correct' ? undefined : singleStage };
      }
      // An attributed item cannot lend its overall grade to an unscored concept.
      if (eventAttributedKcIds({ criteria })) return null;
    }
    const sourceId = str(rec(question?.sourceQuestionRef).id);
    const fromSource = sourceId && relatedIds.has(sourceId);
    const fromConcept = conceptId && arr(question?.conceptIds).some(id => str(id) === conceptId);
    if (!direct && !fromSource && !fromConcept) return null;
    const fallback = assessment?.hasFormalOutcomes ? undefined : fb;
    const verdict = assessment?.verdict || str(fallback?.result) || 'pending';
    const errorStage = verdict === 'correct' ? undefined : assessment?.errorStage || str(fallback?.errorStage);
    return { verdict, errorStage, scoreText: assessment?.scoreText ?? parseScoreText(fallback?.score) };
  }

  const candidateAttempts = new Map<string, RawFlowFact>();
  for (const attempt of relatedFacts(relatedIds, snap.attemptsByFact)) candidateAttempts.set(attempt.id, attempt);
  const items = new Map<string, AttemptItem>();
  for (const attempt of candidateAttempts.values()) {
    const data = rec(attempt.data);
    const paperId = str(data.paperId);
    const paper = paperId ? snap.factsById.get(paperId) : undefined;
    const paperData = rec(paper?.data);
    const paperTitle = paper ? factTitle(paper) : '练习卷';
    const occurredAt = str(data.submittedAt) || factUpdatedAt(attempt);
    const direct = target.id === attempt.id || target.id === paperId || (paper !== undefined && str(paperData.materialId) === target.id);
    for (const { itemId, feedback, question } of attemptItems(data, paperData)) {
      const sig = `${attempt.id}:${itemId}`;
      if (items.has(sig)) continue;
      const result = itemResult(sig, feedback, question, direct);
      if (!result) continue;
      const { verdict, errorStage, scoreText } = result;
      const row: RecordFlowAttempt = {
        paperId: paperId || attempt.id, paperTitle, attemptId: attempt.id, attemptRev: attempt.rev, itemId, verdict,
        ...(errorStage ? { errorStage } : {}), ...(scoreText ? { scoreText } : {}), occurredAt,
        href: attemptHref(paperId, attempt.id, itemId),
      };
      const source = rec(question?.sourceQuestionRef);
      const questionKey = str(source.id) && num(source.rev) !== null
        ? JSON.stringify(['source', source.id, source.rev]) : JSON.stringify(['item', row.paperId, itemId]);
      const evidenceKey = `${attempt.id}:${attempt.rev}:${itemId}`;
      const rawHelp = feedback.helpLevel === undefined ? data.helpLevel : feedback.helpLevel;
      const unassisted = unassistedForReview(snap, evidenceKey, conceptId, rawHelp);
      const itemVerdict = snap.assessmentsByKey.get(sig)?.verdict ?? verdict;
      items.set(sig, {
        attempt: row, questionKey, time: Date.parse(occurredAt ?? '') || 0, unassisted,
        fullyCorrect: verdict === 'correct' && itemVerdict === 'correct',
      });
    }
  }
  return summarizeAttempts([...items.values()]);
}

function assertionEvidence(evidence: unknown, snap: FlowGraphSnapshot, coveredAttemptItems: Set<string>) {
  let supportCount = 0;
  let contradictCount = 0;
  let evidenceHref: string | undefined;
  let errorStage: string | undefined;
  for (const raw of arr(evidence)) {
    const ev = rec(raw);
    const direction = str(ev.direction);
    if (direction === 'support') supportCount += 1;
    else if (direction === 'contradict') contradictCount += 1;
    const id = str(ev.id);
    const itemId = str(ev.itemId);
    if (!id || !itemId) continue;
    const key = `${id}:${itemId}`;
    coveredAttemptItems.add(key);
    errorStage ??= snap.assessmentsByKey.get(key)?.errorStage;
    evidenceHref ??= attemptHref(str(rec(snap.factsById.get(id)?.data).paperId), id, itemId);
  }
  const status = supportCount > contradictCount ? 'active' : contradictCount > 0 ? 'contested' : 'needs_review';
  return { ...(errorStage ? { errorStage } : {}), status, supportCount, contradictCount, ...(evidenceHref ? { evidenceHref } : {}) };
}

function collectMisconceptions(
  relatedIds: ReadonlySet<string>, attempts: readonly RecordFlowAttempt[], snap: FlowGraphSnapshot,
): RecordFlowMisconception[] {
  const out: RecordFlowMisconception[] = [];
  const seenAssertions = new Set<string>();
  const coveredAttemptItems = new Set<string>();
  for (const fact of relatedFacts(relatedIds, snap.assertionsByRef)) {
    if (seenAssertions.has(fact.id)) continue;
    seenAssertions.add(fact.id);
    const data = rec(fact.data);
    const summary = clip(str(data.text), 200);
    if (summary) out.push({ id: fact.id, summary, ...assertionEvidence(data.evidence, snap, coveredAttemptItems) });
  }
  for (const attempt of attempts) {
    const key = `${attempt.attemptId}:${attempt.itemId}`;
    if (!attempt.errorStage || attempt.verdict === 'correct' || coveredAttemptItems.has(key)) continue;
    const label = formatErrorStageLabel(attempt.errorStage);
    if (label === null) continue;
    coveredAttemptItems.add(key);
    out.push({
      id: `error:${key}`, summary: `${attempt.paperTitle}（题 ${attempt.itemId}）出现${label}阶段错因`,
      errorStage: attempt.errorStage, status: 'observed', supportCount: 1, contradictCount: 0, evidenceHref: attempt.href,
    });
  }
  return out.slice(0, 12);
}

function collectDiscussions(relatedIds: ReadonlySet<string>, snap: FlowGraphSnapshot): RecordFlowDiscussion[] {
  const bySession = new Map<string, { turn: RawFlowFact; tick: bigint }>();
  for (const turn of relatedFacts(relatedIds, snap.turnsByRef)) {
    if (isCrisisStudyTurn(turn, snap)) continue;
    const sessionId = str(rec(turn.data).sessionId) || turn.id;
    const tick = parseTickOrZero(turn.createdTick);
    const prev = bySession.get(sessionId);
    if (!prev || tick > prev.tick) bySession.set(sessionId, { turn, tick });
  }
  return [...bySession.entries()]
    .sort((a, b) => (b[1].tick > a[1].tick ? 1 : b[1].tick < a[1].tick ? -1 : 0))
    .slice(0, 10)
    .map(([sessionId, { turn }]) => {
      const data = rec(turn.data);
      const question = str(data.answer);
      return {
        sessionId, turnId: turn.id, title: clip(question || str(rec(data.attachment).title) || '同伴学习对话', 72),
        excerpt: clip(snap.feedbackByTurnId.get(turn.id)?.message || question || '查看本次同伴讨论记录', 160),
        occurredAt: factUpdatedAt(turn), href: `/companion?session=${sessionId}`,
      };
    });
}

function buildNextActions(
  identity: RecordFlowIdentity, attempts: readonly RecordFlowAttempt[], misconceptions: readonly RecordFlowMisconception[],
  neighbors: readonly RecordFlowNeighbor[], snap: FlowGraphSnapshot,
): RecordFlowNextAction[] {
  const actions: RecordFlowNextAction[] = [];
  const mistake = attempts.find(a => a.verdict === 'incorrect' || a.verdict === 'partial' || Boolean(a.errorStage));
  if (mistake) actions.push({ kind: 'review_mistake', label: `复盘错题：${clip(mistake.paperTitle, 24)}`, href: mistake.href });
  else if (misconceptions[0]?.evidenceHref) actions.push({ kind: 'review_mistake', label: '回看错因证据', href: misconceptions[0].evidenceHref });

  const directPaperId = identity.kind === 'paper' ? identity.id
    : snap.paperIdsByMaterial.get(identity.id)?.[0] ?? snap.paperIdsByQuestion.get(identity.id)?.[0] ?? neighbors.find(n => n.kind === 'paper')?.id;
  actions.push({ kind: 'practice', label: directPaperId ? '去做关联练习' : '发起针对练习', href: directPaperId ? `/papers/${directPaperId}` : `/papers?focus=${identity.id}` });

  const companionHref = identity.kind === 'material' ? `/companion?material=${identity.id}`
    : identity.kind === 'attempt' ? `/companion?record=attempt&id=${identity.id}&rev=${identity.rev}`
    : ['textbook', 'note', 'page'].includes(identity.kind) ? `/companion?record=page&id=${identity.id}&rev=${identity.rev}`
    : `/companion?about=${identity.id}`;
  actions.push({ kind: 'ask_companion', label: '带这条记录问同伴', href: companionHref });
  if (neighbors.length > 0 || CONCEPTUAL_KINDS.has(identity.kind)) {
    actions.push({ kind: 'open_graph', label: '在知识图谱中展开', href: `/materials?tab=graph&focus=${identity.id}` });
  }
  return actions;
}

function provenanceEntry(
  fact: RawFlowFact, link: IndexedProvenanceLink, factsById: ReadonlyMap<string, RawFlowFact>, direction: 'upstream' | 'derived',
): RecordFlowProvenance {
  const kind = factKind(fact);
  const fallback = direction === 'derived' ? DERIVED_RELATION_BY_KIND[kind] ?? '派生记录'
    : fact.type === 'capture.source' && kind === 'material' ? '来自交入原件' : UPSTREAM_RELATION_BY_KIND[kind] ?? '证据依据';
  const data = rec(fact.data);
  const rawExcerpt = str(data.summary) || str(data.excerpt) || str(rec(data.discipline_context).learningScope) || str(data.text);
  const excerpt = link.excerpt || (rawExcerpt ? clip(rawExcerpt, 120) : undefined);
  return {
    id: fact.id, rev: direction === 'derived' ? fact.rev : link.rev ?? fact.rev, kind, title: factTitle(fact),
    relation: link.relation ?? fallback, originBadge: ORIGIN_BADGE_BY_KIND[kind] ?? '记录',
    ...(excerpt ? { excerpt } : {}), href: kind === 'external' ? null : recordHref(fact, factsById),
  };
}

function collectProvenance(target: RawFlowFact, snap: FlowGraphSnapshot): RecordFlowProvenance[] {
  const out: RecordFlowProvenance[] = [];
  const visited = new Set<string>([target.id]);
  const queue = [target.id];
  for (const id of queue) {
    for (const link of snap.upstreamById.get(id) ?? []) {
      if (visited.has(link.targetId)) continue;
      const upstream = snap.factsById.get(link.targetId);
      if (!upstream || isCrisisStudyTurn(upstream, snap)) continue;
      visited.add(upstream.id);
      out.push(provenanceEntry(upstream, link, snap.factsById, 'upstream'));
      if (out.length === 10) return out;
      if (id === target.id) queue.push(upstream.id); // Only direct parents can produce second-hop evidence.
    }
  }
  const targetKind = factKind(target);
  const isOnboarding = !out.some(item => UPLOADED_ORIGIN_KINDS.has(item.kind)) && (
    targetKind === 'discipline' || snap.onboardingTaggedIds.has(target.id) ||
    ((CONCEPTUAL_KINDS.has(targetKind) || targetKind === 'question') && out.some(item => item.kind === 'discipline'))
  );
  if (isOnboarding) out.push(ONBOARDING_PROVENANCE_ENTRY);
  return out;
}

function collectDerived(target: RawFlowFact, snap: FlowGraphSnapshot): RecordFlowProvenance[] {
  const seen = new Map<string, { item: RecordFlowProvenance; priority: number; tick: bigint }>();
  for (const link of snap.downstreamById.get(target.id) ?? []) {
    if (link.targetId === target.id || seen.has(link.targetId)) continue;
    const child = snap.factsById.get(link.targetId);
    if (!child || isCrisisStudyTurn(child, snap)) continue;
    const item = provenanceEntry(child, link, snap.factsById, 'derived');
    seen.set(child.id, {
      item, priority: DERIVED_PRIORITY[item.kind] ?? 10, tick: parseTickOrZero(child.createdTick),
    });
  }
  return [...seen.values()]
    .sort((a, b) => b.priority - a.priority || (b.tick > a.tick ? 1 : b.tick < a.tick ? -1 : a.item.id.localeCompare(b.item.id)))
    .slice(0, 12).map(entry => entry.item);
}

function collectGraphNeighbors(targetId: string, snap: FlowGraphSnapshot): RecordFlowNeighbor[] {
  const neighborMap = new Map<string, RecordFlowNeighbor>();
  for (const edge of snap.neighborsById.get(targetId) ?? []) {
    const other = snap.factsById.get(edge.targetId);
    const sig = `${edge.targetId}:${edge.relation}:${edge.direction}`;
    if (!other || isCrisisStudyTurn(other, snap) || neighborMap.has(sig)) continue;
    neighborMap.set(sig, { id: other.id, title: factTitle(other), kind: factKind(other), relation: edge.relation, direction: edge.direction, href: recordHref(other, snap.factsById) });
  }
  return [...neighborMap.values()].slice(0, 24);
}

export function projectTextbookShelf(snap: FlowGraphSnapshot, id: string) {
  const target = snap.factsById.get(id);
  if (!target || isCrisisStudyTurn(target, snap)) return { graphNeighbors: [], exerciseCount: 0 };
  const graphNeighbors = collectGraphNeighbors(id, snap);
  const conceptIds = [...new Set(graphNeighbors.filter(n => n.kind === 'concept').map(n => n.id))];
  const questions = [...graphNeighbors, ...conceptIds.flatMap(cid => collectGraphNeighbors(cid, snap))].filter(n => n.kind === 'question');
  const subject = factSubject(target) ?? conceptIds.map(cid => factSubject(snap.factsById.get(cid))).find(Boolean);
  return { graphNeighbors, ...(subject ? { subject } : {}), exerciseCount: new Set(questions.map(n => n.id)).size };
}

function attemptContext(targetId: string, snap: FlowGraphSnapshot) {
  const target = snap.factsById.get(targetId);
  if (!target || isCrisisStudyTurn(target, snap)) return null;
  const graphNeighbors = collectGraphNeighbors(targetId, snap);
  const relatedIds = new Set<string>([
    targetId, ...graphNeighbors.filter(n => !CONTEXTUAL_KINDS.has(n.kind)).map(n => n.id),
    ...(snap.paperIdsByMaterial.get(targetId) ?? []), ...(snap.paperIdsByQuestion.get(targetId) ?? []),
  ]);
  return { target, graphNeighbors, relatedIds, ...collectAttempts(target, relatedIds, snap) };
}

export const recordFlowAttempts = (targetId: string, snap: FlowGraphSnapshot) =>
  attemptContext(targetId, snap)?.attempts ?? [];

function projectEvidence(targetId: string, snap: FlowGraphSnapshot) {
  const context = attemptContext(targetId, snap);
  if (!context) return null;
  const { target, graphNeighbors, relatedIds, attempts } = context;
  const subject = factSubject(target);
  const identity: RecordFlowIdentity = {
    id: target.id, rev: target.rev, kind: factKind(target), title: factTitle(target),
    ...(subject ? { subject } : {}), updatedAt: factUpdatedAt(target), author: target.author || 'unknown',
  };
  for (const a of attempts) relatedIds.add(a.attemptId);
  const misconceptions = collectMisconceptions(relatedIds, context.unresolved, snap);
  const mastery = snap.masteryByConcept?.get(targetId) ?? UNKNOWN_MASTERY;
  return {
    target, identity, mastery, misconceptions, attempts, discussions: collectDiscussions(relatedIds, snap),
    remediated: context.corrected && !misconceptions.length,
    graphNeighbors, provenance: collectProvenance(target, snap),
  };
}

export function projectRecordFlow(targetId: string, snap: FlowGraphSnapshot): RecordFlowView | null {
  const view = projectEvidence(targetId, snap);
  if (!view) return null;
  const { target, identity, attempts, misconceptions, graphNeighbors, remediated: _remediated, ...rest } = view;
  return {
    identity, attempts, misconceptions, graphNeighbors, ...rest, derived: collectDerived(target, snap),
    nextActions: buildNextActions(identity, attempts, misconceptions, graphNeighbors, snap),
  };
}

export function summarizeRecordFlowForList(ids: readonly string[], snap: FlowGraphSnapshot): Record<string, WorkspaceRecordFlowSummary> {
  const summaries: Record<string, WorkspaceRecordFlowSummary> = {};
  for (const id of ids) {
    const flow = projectEvidence(id, snap);
    if (!flow) { summaries[id] = { errorStageCount: 0, attemptCount: 0, discussionCount: 0, neighborCount: 0, conceptTags: [] }; continue; }
    const conceptTags = [...new Set([
      ...flow.graphNeighbors.filter(n => CONCEPTUAL_KINDS.has(n.kind)).map(n => n.title),
      ...factTags(flow.target),
    ])].slice(0, 4);
    const first = flow.provenance[0];
    const relation = first?.relation === '所属学科语境' ? '所属学科' : first?.relation;
    const originLabel = first && (first.kind === 'onboarding' ? '来自冷启动建档' : `${relation}：${clip(first.title, 24)}`);
    summaries[id] = {
      ...(flow.mastery.level !== 'unknown' ? { masteryLevel: flow.mastery.level } : {}),
      errorStageCount: activeErrorCount(flow.misconceptions), attemptCount: flow.attempts.length,
      discussionCount: flow.discussions.length, neighborCount: flow.graphNeighbors.length,
      conceptTags, ...(originLabel ? { originLabel } : {}),
    };
  }
  return summaries;
}

function sliceAgentFlow(
  flow: Omit<RecordFlowView, 'nextActions' | 'derived'>,
  caps: { readonly misconceptions: number; readonly attempts: number; readonly neighbors: number; readonly discussions: number; readonly provenance: number },
  snap: FlowGraphSnapshot,
): AgentRecordFlow {
  const misconceptions = flow.misconceptions.slice(0, caps.misconceptions);
  const recentAttempts = flow.attempts.slice(0, caps.attempts);
  const graphNeighbors = flow.graphNeighbors.slice(0, caps.neighbors);
  const relatedDiscussions = flow.discussions.slice(0, caps.discussions);
  const provenance = flow.provenance.slice(0, caps.provenance);
  const ids = new Set<string>([flow.identity.id]);
  const addIfPresent = (id: string | undefined) => { if (id && snap.factsById.has(id)) ids.add(id); };
  const addEdges = (links: readonly IndexedProvenanceLink[] | undefined, targets: ReadonlySet<string>) => {
    for (const link of links ?? []) if (targets.has(link.targetId)) addIfPresent(link.edgeFactId);
  };
  for (const { id } of flow.misconceptions) {
    addIfPresent(!snap.factsById.has(id) && id.startsWith('error:') ? id.slice(6).split(':')[0] : id);
  }
  for (const a of flow.attempts) { addIfPresent(a.attemptId); addIfPresent(a.paperId); }
  const neighborIds = new Set(graphNeighbors.map(n => n.id).filter(id => snap.factsById.has(id)));
  for (const id of neighborIds) ids.add(id);
  addEdges(snap.neighborsById.get(flow.identity.id), neighborIds);
  for (const d of relatedDiscussions) addIfPresent(d.turnId);
  const provenanceIds = new Set(provenance.map(p => p.id).filter(id => id !== 'onboarding' && snap.factsById.has(id)));
  for (const id of provenanceIds) ids.add(id);
  for (const id of [flow.identity.id, ...provenanceIds]) addEdges(snap.upstreamById.get(id), provenanceIds);
  return { mastery: flow.mastery, misconceptions, recentAttempts, graphNeighbors, relatedDiscussions, provenance, witnessFactIds: [...ids] };
}

export function agentFlowFromRecord(
  flow: Omit<RecordFlowView, 'nextActions' | 'derived'>, snap: FlowGraphSnapshot,
): AgentRecordFlow | null {
  return AGENT_FLOW_KINDS.has(flow.identity.kind)
    ? sliceAgentFlow(flow, { misconceptions: 4, attempts: 3, neighbors: 8, discussions: 3, provenance: 5 }, snap) : null;
}

export function projectAgentRecordFlow(targetId: string, snap: FlowGraphSnapshot): AgentRecordFlow | null {
  const flow = projectEvidence(targetId, snap);
  return flow && agentFlowFromRecord(flow, snap);
}

export function projectLearnerModelFlowSignals(focusIds: readonly string[], snap: FlowGraphSnapshot, limit = 3): readonly LearnerModelFlowSignal[] {
  const orderedIds = [...new Set(focusIds.filter(id => Boolean(id) && snap.factsById.has(id)))];
  if (orderedIds.length < limit) {
    const seen = new Set(orderedIds);
    const ranked = [...snap.factsById.values()]
      .filter(f => !seen.has(f.id) && CONCEPTUAL_KINDS.has(factKind(f)))
      .flatMap(f => {
        const flow = projectEvidence(f.id, snap);
        const strength = flow ? flow.misconceptions.length * 18 + flow.attempts.length * 8 + flow.discussions.length * 6 + flow.graphNeighbors.length * 2 : 0;
        return strength > 0 ? [{ id: f.id, strength }] : [];
      })
      .sort((a, b) => b.strength - a.strength || a.id.localeCompare(b.id));
    for (const entry of ranked) { if (orderedIds.length >= limit) break; orderedIds.push(entry.id); }
  }
  const signals: LearnerModelFlowSignal[] = [];
  for (const id of orderedIds) {
    const flow = projectEvidence(id, snap);
    if (!flow || !(flow.misconceptions.length || flow.attempts.length || flow.graphNeighbors.length || flow.discussions.length || flow.provenance.length)) continue;
    signals.push({
      id: flow.identity.id, kind: flow.identity.kind, title: flow.identity.title,
      ...(flow.remediated && { remediated: true }),
      ...(flow.identity.subject ? { subject: flow.identity.subject } : {}),
      ...sliceAgentFlow(flow, { misconceptions: 2, attempts: 4, neighbors: 4, discussions: 2, provenance: 3 }, snap),
    });
    if (signals.length >= limit) break;
  }
  return signals;
}

export function collectGraphConceptSources(snap: FlowGraphSnapshot, goalId?: string): readonly GraphConceptFlowSource[] {
  const sources: GraphConceptFlowSource[] = [];
  for (const fact of snap.factsById.values()) {
    if ((fact.type !== 'content.asset' && fact.type !== 'activity.workspaceEntry') || factKind(fact) !== 'concept') continue;
    const flow = projectEvidence(fact.id, snap);
    if (!flow) continue;
    const semesterTag = str(rec(fact.data).semesterTag);
    sources.push({
      id: fact.id, rev: fact.rev, title: flow.identity.title,
      ...(flow.identity.subject ? { subject: flow.identity.subject } : {}), ...(semesterTag ? { semesterTag } : {}),
      masteryLevel: flow.mastery.level, retrievability: flow.mastery.retrievability,
      errorStageCount: activeErrorCount(flow.misconceptions),
      ...(flow.remediated && { remediated: true }),
      linkedQuestionCount: flow.graphNeighbors.filter(n => n.kind === 'question').length,
      linkedAttemptCount: flow.attempts.length, ...(goalId ? { goalId } : {}),
    });
  }
  return sources;
}

function singleFaultTarget(
  assessment: IndexedAssessment | undefined, question: Record<string, unknown> | undefined, snap: FlowGraphSnapshot,
) {
  const failed = (c: IndexedAssessmentCriterion | CriterionObservationV2) =>
    c.outcome === 'incorrect' || c.outcome === 'partial' ||
    (typeof c.earned === 'number' && typeof c.maximum === 'number' && c.earned < c.maximum);
  const projected = assessment?.projectedCriteria;
  const direct = new Set((projected?.length
    ? projected.filter(failed).flatMap(c => c.kc_links.map(l => l.kc_id))
    : (assessment?.criteria ?? []).filter(failed).flatMap(c => (c.kcLinks ?? []).map(l => l.kcId))).filter(Boolean));
  const sourceId = str(rec(question?.sourceQuestionRef).id);
  if (direct.size > 1) return undefined;
  if (direct.size === 1) return { sourceId, conceptId: [...direct][0]!, witnessKind: 'direct_criterion' } as const;

  const candidates = sourceId
    ? new Set((snap.neighborsById.get(sourceId) ?? [])
        .filter(e => e.direction === 'out' && e.relation === 'targets_concept').map(e => e.targetId))
    : arr(question?.conceptIds).map(str).filter(Boolean);
  const concepts = [...candidates].filter(id => {
    const fact = snap.factsById.get(id);
    return fact && factKind(fact) === 'concept';
  });
  if (concepts.length !== 1 || !concepts[0]) return undefined;
  return { sourceId, conceptId: concepts[0], witnessKind: 'single_kc' } as const;
}

/** Extract recent uncorrected, strictly single-KC localized mistake witnesses for N6.2 fault-to-microcard dripping. */
export function collectSingleConceptFaultWitnesses(
  snap: FlowGraphSnapshot, pendingItemsByAttempt: ReadonlyMap<string, ReadonlySet<string>>,
): readonly SingleConceptFaultWitness[] {
  const witnesses: SingleConceptFaultWitness[] = [];
  for (const [attemptId, pendingItems] of pendingItemsByAttempt) {
    const attemptFact = pendingItems.size ? snap.factsById.get(attemptId) : undefined;
    if (attemptFact?.type !== 'activity.workbookAttempt') continue;
    const data = rec(attemptFact.data);
    const occurredAt = str(data.submittedAt) || '1970-01-01T00:00:00.000Z';
    for (const { itemId, feedback, question } of attemptItems(data)) {
      if (!pendingItems.has(itemId)) continue;
      const assessment = snap.assessmentsByKey.get(`${attemptId}:${itemId}`);
      const rawStage = assessment?.errorStage ?? (assessment?.hasFormalOutcomes ? undefined : str(feedback.errorStage));
      const errorStage = DRIP_ERROR_STAGES.find(stage => stage === rawStage);
      if (!errorStage) continue;
      const target = singleFaultTarget(assessment, question, snap);
      if (!target) continue;
      const { sourceId, conceptId, witnessKind } = target;
      const concept = snap.factsById.get(conceptId);
      witnesses.push({
        attemptId, questionId: sourceId || itemId, conceptId, conceptTitle: concept ? factTitle(concept) : conceptId,
        errorStage, witnessKind, occurredAt,
      });
    }
  }
  return witnesses.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || a.attemptId.localeCompare(b.attemptId) || a.questionId.localeCompare(b.questionId));
}
