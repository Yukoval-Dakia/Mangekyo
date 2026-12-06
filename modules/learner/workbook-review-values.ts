import { derivationId, factId, stableId, type FactId, type Manifest, type ReadContext, type Revision } from '@mangekyo/kernel';

export const workbookSelfEvaluationType = 'learner.workbookSelfEvaluation';
export const workbookGradeAppealType = 'learner.workbookGradeAppeal';
export const saveWorkbookSelfEvaluation = 'learner.saveWorkbookSelfEvaluation';
export const submitWorkbookAppeal = 'learner.submitWorkbookAppeal';
export const resolveWorkbookAppeal = 'learner.resolveWorkbookAppeal';

export function reviewObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('复查记录格式无效。');
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || !value.isWellFormed() || value.includes('\0'))
    throw new Error(label + '无效。');
  return value.trim();
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  const match = allowed.find(entry => entry === value);
  if (match === undefined) throw new Error(label + '无效。');
  return match;
}

export function reviewRevision(value: unknown): Revision {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('作答版本无效。');
  return value as Revision;
}

function instant(value: unknown) {
  const timestamp = text(value, '记录时间', 40);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(timestamp) ||
      !Number.isFinite(Date.parse(timestamp)) || new Date(timestamp).toISOString() !== timestamp)
    throw new Error('记录时间无效。');
  return timestamp;
}

function versionRef(value: unknown) {
  const row = reviewObject(value);
  return { id: reviewFactId(row.id), rev: reviewRevision(row.rev) };
}

function reviewFactId(value: unknown) {
  if (typeof value !== 'string') throw new Error('记录标识无效。');
  return factId(value);
}

export function workbookReviewTarget(value: unknown) {
  const row = reviewObject(value);
  const itemId = text(row.itemId, '题目标识', 40);
  if (!/^[A-Za-z0-9_-]+$/.test(itemId)) throw new Error('题目标识无效。');
  return { paperId: reviewFactId(row.paperId), attemptId: reviewFactId(row.attemptId), itemId };
}
export type WorkbookReviewTarget = ReturnType<typeof workbookReviewTarget>;

export function workbookReviewId(type: string, { paperId, attemptId, itemId }: WorkbookReviewTarget): FactId {
  return factId(stableId(type, paperId, attemptId, itemId));
}

function attemptBinding(value: unknown, target: WorkbookReviewTarget) {
  const attemptRef = versionRef(value);
  if (attemptRef.id !== target.attemptId) throw new Error('作答引用与复查记录不符。');
  return attemptRef;
}

export function selfEvaluationInput(value: unknown) {
  const row = reviewObject(value);
  const verdict = oneOf(row.verdict, ['mastered', 'partial', 'need_help'], '自评选项');
  const note = row.note === undefined || row.note === '' ? undefined : text(row.note, '自评备注', 1000);
  return { ...workbookReviewTarget(row), verdict, ...(note === undefined ? {} : { note }) };
}

export function workbookSelfEvaluation(value: unknown) {
  const row = reviewObject(value);
  const data = selfEvaluationInput(row);
  return { ...data, attemptRef: attemptBinding(row.attemptRef, data), recordedAt: instant(row.recordedAt) };
}

export function appealInput(value: unknown) {
  const row = reviewObject(value);
  return { ...workbookReviewTarget(row), reason: text(row.reason, '申诉理由', 2000) };
}

const verdicts = ['correct', 'partial', 'incorrect', 'pending'] as const;
function score(value: unknown) {
  const { earned, maximum } = reviewObject(value);
  if (typeof earned !== 'number' || typeof maximum !== 'number' || !Number.isFinite(earned) ||
      !Number.isFinite(maximum) || earned < 0 || maximum <= 0 || earned > maximum) throw new Error('评估分数无效。');
  return { earned, maximum };
}

function priorAssessment(value: unknown, target: WorkbookReviewTarget) {
  const row = reviewObject(value);
  return {
    attemptRef: attemptBinding(row.attemptRef, target),
    source: oneOf(row.source, ['feedback', 'rubric', 'formal'], '原判来源'),
    verdict: oneOf(row.verdict, [...verdicts, 'unanswered', 'self-check'], '原判结果'),
    feedback: row.feedback === '' ? '' : text(row.feedback, '原判反馈', 128_000),
    ...(row.score === undefined ? {} : { score: score(row.score) }),
    ...(row.assessmentId === undefined ? {} : { assessmentId: derivationId(text(row.assessmentId, '原判标识', 26)) }),
    ...(row.releaseRef === undefined ? {} : { releaseRef: versionRef(row.releaseRef) }),
  };
}
export type PriorWorkbookAssessment = ReturnType<typeof priorAssessment>;

export function workbookAppealScoring(row: Record<string, unknown>) {
  return {
    verdict: oneOf(row.verdict, verdicts, '复核判分'),
    ...(row.score === undefined ? {} : { score: score(row.score) }),
    resolvedAt: instant(row.resolvedAt),
  };
}

export function workbookAppealResolution(value: unknown) {
  const row = reviewObject(value);
  return {
    ...workbookAppealScoring(row),
    outcome: oneOf(row.outcome, ['upheld', 'partially_upheld', 'overturned'], '复核结论'),
    rationale: text(row.rationale, '复核说明', 16_000),
    model: text(row.model, '复核方法', 300),
  };
}
export type WorkbookAppealResolution = ReturnType<typeof workbookAppealResolution>;

export function resolveAppealEvaluation(
  prior: PriorWorkbookAssessment,
  evaluation: {
    readonly verdict: Exclude<WorkbookAppealResolution['verdict'], 'pending'>;
    readonly score?: WorkbookAppealResolution['score'];
    readonly feedback: string;
    readonly model: string;
  },
  resolvedAt: string,
): WorkbookAppealResolution {
  const sameVerdict = prior.verdict === evaluation.verdict;
  const sameScore = prior.score === undefined ||
    (prior.score.earned === evaluation.score?.earned && prior.score.maximum === evaluation.score?.maximum);
  const outcome = sameVerdict && sameScore ? 'upheld'
    : sameVerdict || evaluation.verdict === 'partial' ? 'partially_upheld' : 'overturned';
  const explanation = outcome === 'upheld' ? '独立复核与原判一致。'
    : outcome === 'partially_upheld' ? '独立复核调整了部分得分或判定。' : '独立复核得出不同判定。';
  return {
    outcome,
    verdict: evaluation.verdict,
    rationale: explanation + evaluation.feedback,
    model: evaluation.model,
    resolvedAt,
    ...(evaluation.score ? { score: evaluation.score } : {}),
  };
}

function appealRecord(value: unknown, target: WorkbookReviewTarget) {
  const row = reviewObject(value);
  const attemptRef = attemptBinding(row.attemptRef, target);
  const priorAssessmentSnapshot = priorAssessment(row.priorAssessmentSnapshot, target);
  if (priorAssessmentSnapshot.attemptRef.rev !== attemptRef.rev) throw new Error('原判与作答版本不符。');
  const entry = { attemptRef, reason: text(row.reason, '申诉理由', 2000), submittedAt: instant(row.submittedAt), priorAssessmentSnapshot };
  if (row.status === 'pending' && row.resolution === undefined) return { ...entry, status: 'pending' as const };
  if (row.status !== 'resolved') throw new Error('申诉状态无效。');
  const resolution = workbookAppealResolution(row.resolution);
  if (resolution.verdict === 'pending' || resolution.resolvedAt < entry.submittedAt) throw new Error('复核结论无效。');
  return { ...entry, status: 'resolved' as const, resolution };
}

export function workbookGradeAppeal(value: unknown) {
  const row = reviewObject(value);
  const target = workbookReviewTarget(row);
  if (!Array.isArray(row.history)) throw new Error('申诉历史无效。');
  return { ...target, ...appealRecord(row, target), history: row.history.map(entry => appealRecord(entry, target)) };
}

type ReviewWitness = ReturnType<typeof workbookReviewTarget> & {
  attemptRef: ReturnType<typeof versionRef>;
  now: string;
  prior?: PriorWorkbookAssessment;
  resolution?: WorkbookAppealResolution;
  assessmentBasis?: Manifest;
};
const witnessKey = Symbol('verifiedWorkbookReview');

export function bindWorkbookReviewWitness(read: ReadContext, witness: ReviewWitness): ReadContext {
  return Object.assign(read, { [witnessKey]: witness });
}

export function workbookReviewWitness(read: ReadContext, target: WorkbookReviewTarget): ReviewWitness {
  const witness = (read as ReadContext & { [witnessKey]?: ReviewWitness })[witnessKey];
  if (!witness || witness.paperId !== target.paperId || witness.attemptId !== target.attemptId || witness.itemId !== target.itemId)
    throw new Error('需要已核对的交卷题目。');
  return witness;
}
