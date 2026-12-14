import type { CriterionObservationV2, EvidenceEventV1 } from '@mangekyo/kernel';
import { parseEventRefKey } from './evidence-refs.ts';
import type { FormalReleaseCriterionLike } from './evidence-slice-v2.ts';
import type { CrisisScope, FlowGraphSnapshot } from './record-flow.ts';
import type { CognitionBeliefSummary, CognitionEnvPolicy, CognitionOutput, CognitionPriorBeliefMeta } from './retention.ts';

export const DAY_MS = 86_400_000;
export const MASTERY_CROSSING_PROBABILITY = 0.60;
// The scheduler's variable r_mrr is not necessarily the mastery threshold.
export const masteryCrossing = (at?: string, target?: number) =>
  target === MASTERY_CROSSING_PROBABILITY && at && Number.isFinite(Date.parse(at)) ? at : undefined;

export const MASTERY_HALF_LIFE_DAYS = 7;
export const DECIMAL_TICK_RE = /^(0|[1-9][0-9]*)$/u;
export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export type CanonicalMasteryState = 'steady' | 'decaying' | 'fragile' | 'unknown';
export type ConceptMasteryStatus = 'steady' | 'fading' | 'fragile' | 'unknown';
export type GraphMasteryStatus = 'solid' | 'fading' | 'weak' | 'unknown';
export type CanonicalDerivationOrigin = 'canonical_root' | 'derived_on_fly';
export type ErrorStage = NonNullable<EvidenceEventV1['error_stage']>;

export const rec = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
export const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
export const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
export const cognitionEdgeWeight = (weight: unknown) => Math.min(1, Math.max(0, num(weight) ?? 0.8));

// 只区分 cognition@6.1 已算出的两种干扰，提取竞争优先。
export function projectInterference(control: unknown): { readonly interferenceKind?: 'retrieval' | 'encoding' } {
  const state = rec(control);
  if ((num(state.i_ret) ?? 0) >= 0.40) return { interferenceKind: 'retrieval' };
  if ((num(state.i_enc) ?? 0) >= 0.25) return { interferenceKind: 'encoding' };
  return {};
}

export const compareId = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
export const uniqueSorted = (values: readonly string[]): readonly string[] => [...new Set(values.filter(Boolean))].sort();
export const parseTickOptional = (value: unknown): bigint | null =>
  typeof value === 'string' && DECIMAL_TICK_RE.test(value) ? BigInt(value) : null;
export const parseTickOrZero = (value: string | undefined): bigint =>
  value && /^\d+$/.test(value) ? BigInt(value) : 0n;

export function clip(value: string, max: number): string {
  const cleaned = value.replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

export function nearFlashCrossing(crossing: string, nowMs: number): boolean {
  const remaining = Date.parse(crossing) - nowMs;
  return remaining > 0 && remaining <= DAY_MS;
}

export function parseProbInterval(raw: unknown): readonly [number, number] | undefined {
  if (!Array.isArray(raw) || raw.length !== 2) return undefined;
  const [lo, hi] = [num(raw[0]), num(raw[1])];
  return lo !== null && hi !== null && lo >= 0 && hi <= 1 && lo <= hi ? [lo, hi] : undefined;
}

export const wideMasteryInterval = (interval?: readonly [number, number]) =>
  interval !== undefined && interval[1] - interval[0] > 0.50;

// The display threshold is stricter than the 0.60 crossing used for exam projections.
const STEADY_MIN_RETRIEVABILITY = 0.72;
export function classifyMasteryState(params: {
  readonly isWeak: boolean;
  readonly retrievability: number | null;
  readonly interval?: readonly [number, number] | undefined;
  readonly crossingAt?: string | undefined;
  readonly nowMs: number;
  readonly elapsedDays?: number;
  readonly quality?: number;
}): Exclude<CanonicalMasteryState, 'unknown'> {
  if (params.isWeak) return 'fragile';
  if (wideMasteryInterval(params.interval)) return 'decaying';
  if (params.retrievability !== null) {
    const decaying = params.retrievability < STEADY_MIN_RETRIEVABILITY ||
      (params.crossingAt !== undefined && nearFlashCrossing(params.crossingAt, params.nowMs));
    return decaying ? 'decaying' : 'steady';
  }
  const retentionFactor = 2 ** (-(params.elapsedDays ?? 0) / MASTERY_HALF_LIFE_DAYS);
  return (params.quality ?? 1) * retentionFactor <= MASTERY_CROSSING_PROBABILITY ? 'decaying' : 'steady';
}

export const toConceptMasteryStatus = (state: CanonicalMasteryState): ConceptMasteryStatus =>
  state === 'decaying' ? 'fading' : state;

const GRAPH_STATUS_BY_STATE: Readonly<Record<CanonicalMasteryState, GraphMasteryStatus>> = {
  steady: 'solid', decaying: 'fading', fragile: 'weak', unknown: 'unknown',
};
export const toGraphMasteryStatus = (state: CanonicalMasteryState): GraphMasteryStatus => GRAPH_STATUS_BY_STATE[state];

export function normalizeWeaknessStatus(status: string): 'weak' | 'fading' | null {
  if (status === 'weak' || status === 'fragile') return 'weak';
  if (status === 'fading' || status === 'decaying') return 'fading';
  return null;
}

export function indexBeliefsByKc(output: CognitionOutput | null | undefined): ReadonlyMap<string, CognitionBeliefSummary> {
  return new Map((output?.beliefs_v2 ?? []).map(belief => [belief.kc_id, belief]));
}

export function extractPriorBeliefMeta(belief: CognitionBeliefSummary | undefined): CognitionPriorBeliefMeta | undefined {
  if (belief?.state !== 'prior_belief') return undefined;
  return {
    priorReason: belief.prior_reason ?? 'graph',
    ...(belief.probability !== undefined ? { probability: belief.probability } : {}),
    ...(belief.interval ? { interval: belief.interval } : {}),
    ...(belief.basis_refs ? { basisRefs: belief.basis_refs } : {}),
  };
}

const CANONICAL_FORM_TERMS = ['canonical', 'root', 'principle', 'invariant', 'axiom', 'concept'];
const DERIVED_FORM_TERMS = ['derived', 'procedure', 'corollary', 'application', 'technique'];

export function deriveCanonicalOrigin(envPolicy?: CognitionEnvPolicy): CanonicalDerivationOrigin | undefined {
  if (!envPolicy) return undefined;
  const form = envPolicy.knowledge_form.trim().toLowerCase();
  if (CANONICAL_FORM_TERMS.some(term => form.includes(term))) return 'canonical_root';
  if (DERIVED_FORM_TERMS.some(term => form.includes(term))) return 'derived_on_fly';
  return envPolicy.explanation_depth === 'full_derivation' || envPolicy.explanation_depth === 'minimal_contrast'
    ? 'derived_on_fly' : 'canonical_root';
}

export function extractEventCoordinates(event: {
  readonly ref: string;
  readonly rev: number;
  readonly fact_ref?: { readonly id?: unknown; readonly rev?: unknown };
  readonly item_id?: unknown;
}): { readonly baseId: string; readonly rev: number; readonly itemId: string | null } {
  const parsed = parseEventRefKey(event.ref);
  return {
    baseId: event.fact_ref && typeof event.fact_ref.id === 'string' ? event.fact_ref.id : parsed.baseId,
    rev: event.fact_ref && typeof event.fact_ref.rev === 'number' ? event.fact_ref.rev : event.rev,
    itemId: typeof event.item_id === 'string' && event.item_id.length > 0 ? event.item_id : parsed.itemId,
  };
}

export function buildFallbackCriterion(
  event: { readonly outcome: string; readonly score_norm?: number; readonly error_stage?: string },
  kcIds: readonly string[],
  weight: number,
  criterionId = 'question_fallback',
  evaluatorId = 'question-fallback',
) {
  return {
    criterion_id: criterionId, input_refs: [], earned: null, maximum: 1, outcome: event.outcome,
    ...(event.score_norm !== undefined ? { score_norm: event.score_norm } : {}),
    ...(event.error_stage !== undefined ? { error_stage: event.error_stage } : {}),
    kc_links: kcIds.map(kc_id => ({ kc_id, weight, role: 'target' as const, source: 'question_fallback' as const })),
    evaluator: { id: evaluatorId, version: '1' },
  };
}

export const ERROR_STAGE_ORDER: readonly ErrorStage[] = ['reading', 'modeling', 'strategy', 'execution', 'expression'];

export const ERROR_STAGE_META: Readonly<Record<ErrorStage, { readonly shortLabel: string; readonly label: string;
  readonly hint: string }>> = {
  reading: { shortLabel: '审题漏条件', label: '审题与条件读取', hint: '交卷前先逐条圈出已知条件与限定范围，再动笔推导。' },
  modeling: { shortLabel: '概念与建模', label: '概念与建模', hint: '先用自己的话写出核心关系式并核对适用条件，再代入数值。' },
  strategy: { shortLabel: '思路与策略', label: '思路与策略选择', hint: '卡壳时先列两种可能切入路径，挑步骤更短的一条验证。' },
  execution: { shortLabel: '计算与执行', label: '计算与过程执行', hint: '关键变形多写一步中间量，交卷前用特殊值或量纲反检。' },
  expression: { shortLabel: '表达规范', label: '规范表达与作答', hint: '最后核对单位、正负号、区间开闭与结论是否完整回应题问。' },
};

export function canonicalErrorStage(value: unknown): ErrorStage | null {
  const lowered = str(value).toLowerCase();
  const stage = lowered === 'comprehension' ? 'reading' : lowered;
  return Object.hasOwn(ERROR_STAGE_META, stage) ? stage as ErrorStage : null;
}

export function formatErrorStageLabel(stage: ErrorStage): string;
export function formatErrorStageLabel(stage: unknown): string | null;
export function formatErrorStageLabel(stage: unknown): string | null {
  const canonical = canonicalErrorStage(stage);
  return canonical === null ? null : ERROR_STAGE_META[canonical].shortLabel;
}

export function parseScoreText(score: unknown): string | undefined {
  const s = rec(score);
  const earned = num(s.earned);
  const maximum = num(s.maximum);
  return earned !== null && maximum !== null && maximum > 0 ? `${earned}/${maximum}` : undefined;
}

export function summarizeCriteriaScore(criteria: readonly CriterionObservationV2[], kcId?: string) {
  let earned = 0;
  let maximum = 0;
  const stages = new Set<string>();
  for (const c of criteria) {
    if (kcId && !c.kc_links.some(link => link.kc_id === kcId && link.weight > 0)) continue;
    if (c.earned !== null && c.maximum !== null && c.maximum > 0) {
      earned += Math.min(c.maximum, Math.max(0, c.earned));
      maximum += c.maximum;
    }
    if ((c.outcome === 'incorrect' || c.outcome === 'partial') && c.error_stage) stages.add(c.error_stage);
  }
  return {
    scoreText: maximum > 0 ? `${earned}/${maximum}` : undefined,
    singleStage: stages.size === 1 ? [...stages][0] : undefined,
  };
}

export function parseCriterionMeta(raw: unknown) {
  const c = rec(raw);
  const evalRec = rec(c.evaluator);
  const evaluator = str(evalRec.id) && str(evalRec.version) ? { id: str(evalRec.id), version: str(evalRec.version) } : undefined;
  const inputs = arr(c.inputs).map(rec).filter(i => str(i.slotId) && typeof i.path === 'string')
    .map(i => ({ slotId: str(i.slotId), path: i.path as string }));
  const kcLinks = arr(c.kcLinks).map(rec).filter(l => str(l.kcId) && num(l.weight) !== null).map(l => ({
    kcId: str(l.kcId),
    weight: num(l.weight)!,
    role: (str(l.role) === 'prerequisite' ? 'prerequisite' : 'target') as 'target' | 'prerequisite',
    source: (str(l.source) === 'authored' || str(l.source) === 'verified_edge' ? str(l.source)
      : 'question_fallback') as 'authored' | 'verified_edge' | 'question_fallback',
  }));
  const inter = str(c.interaction);
  return {
    itemId: str(c.itemId) || str(c.questionId),
    criterionId: str(c.criterionId),
    maximum: c.maximum === null ? null : num(c.maximum) ?? undefined,
    outcome: str(c.outcome) || undefined,
    earned: num(c.earned) ?? undefined,
    ...(evaluator ? { evaluator } : {}),
    ...(inputs.length ? { inputs } : {}),
    ...(kcLinks.length ? { kcLinks } : {}),
    ...(inter === 'conjunctive' || inter === 'compensatory' ? { interaction: inter as 'conjunctive' | 'compensatory' } : {}),
  };
}

export function extractReleaseCriteriaByItem(paperData: Record<string, unknown>): Map<string, FormalReleaseCriterionLike[]> {
  const byItem = new Map<string, FormalReleaseCriterionLike[]>();
  for (const rawItem of arr(rec(paperData.assessmentRelease).items)) {
    const item = rec(rawItem);
    const itemId = str(item.itemId);
    if (!itemId) continue;
    const parsed = arr(item.criteria).map(parseCriterionMeta).filter(c => c.criterionId).map(c => ({
      criterionId: c.criterionId,
      maximum: c.maximum ?? null,
      inputs: c.inputs ?? [],
      evaluator: c.evaluator ?? { id: 'workbook-formal-assessment', version: '1' },
      ...(c.kcLinks ? { kcLinks: c.kcLinks } : {}),
      ...(c.interaction ? { interaction: c.interaction } : {}),
    }));
    if (parsed.length) byItem.set(itemId, parsed);
  }
  return byItem;
}

export function isCrisisAttemptData(attemptId: string, data: Record<string, unknown>, scope: CrisisScope,
  snap: FlowGraphSnapshot): boolean {
  const sessionId = str(data.sessionId);
  const turnId = str(data.turnId) || str(data.studyTurnId);
  return (Boolean(sessionId) && scope.sessionIds.has(sessionId)) ||
    [attemptId, sessionId, turnId].some(id => Boolean(id) && (scope.turnIds.has(id) || snap.feedbackByTurnId.get(id)?.isCrisis));
}

export function resolvePaperItemSourceMap(snap: FlowGraphSnapshot, paperId: string, fallbackPaper?: unknown): Map<string, string> {
  const paperData = rec((paperId ? snap.factsById.get(paperId)?.data : undefined) ?? fallbackPaper);
  const sourceByItem = new Map<string, string>();
  for (const rawQ of arr(paperData.questions)) {
    const q = rec(rawQ);
    const qItemId = str(q.id);
    const srcId = str(rec(q.sourceQuestionRef).id);
    if (qItemId && srcId) sourceByItem.set(qItemId, srcId);
  }
  return sourceByItem;
}

export type CorrectionEvidenceLike = {
  readonly occurredAt: string; readonly outcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly evidenceKind?: 'attempt' | 'correction';
  readonly submission: { readonly id: string; readonly rev: number; readonly type: string };
};

export function summarizeCorrectionMastery(params: {
  readonly baseStatus: ConceptMasteryStatus; readonly latestIndependentAt: string | null;
  readonly hasActiveMisconception: boolean; readonly corrections: readonly CorrectionEvidenceLike[]; readonly asOfMs: number;
}) {
  const valid = params.corrections
    .filter(c => (c.evidenceKind === 'correction' || c.submission.type === 'activity.workbookCorrection') &&
      (c.outcome === 'correct' || c.outcome === 'incorrect' || c.outcome === 'partial') &&
      Number.isFinite(Date.parse(c.occurredAt)) && Date.parse(c.occurredAt) <= params.asOfMs)
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || compareId(a.submission.id, b.submission.id));
  const latest = valid.at(-1);
  if (!latest || params.baseStatus === 'unknown') return { status: params.baseStatus, correctionCount: valid.length,
    resolvedByCorrection: false };
  const latestIndepMs = params.latestIndependentAt ? Date.parse(params.latestIndependentAt) : NaN;
  const afterIndep = !Number.isFinite(latestIndepMs) || Date.parse(latest.occurredAt) >= latestIndepMs;
  const resolved = params.baseStatus === 'fragile' && !params.hasActiveMisconception && afterIndep && latest.outcome === 'correct';
  return {
    status: resolved ? ('fading' as const) : params.baseStatus, correctionCount: valid.length,
    lastCorrectionAt: latest.occurredAt, latestCorrectionOutcome: latest.outcome as 'correct' | 'incorrect' | 'partial',
    resolvedByCorrection: resolved,
  };
}
