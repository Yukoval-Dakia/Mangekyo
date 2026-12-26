import type { ExamPacingReviewWire, LongBreakReentryPlanWire as BaseReentryWire } from '@mangekyo/kernel';
import { binaryEntropy } from './practice-value.ts';
import type { EvidenceEventV1 } from '@mangekyo/kernel';

type ExamPacingScoreLike = { readonly earned: number; readonly maximum: number };
type ExamPacingRefLike = { readonly id: string; readonly rev: number };
type ExamPacingProcessItemLike = {
  readonly item_id: string;
  readonly position: number;
  readonly evidence_ref: ExamPacingRefLike;
  readonly occurred_at: string;
  readonly skipped?: boolean;
  readonly returned?: boolean;
  readonly estimated_duration_ms?: number;
  readonly effective_duration_ms?: number;
  readonly over_estimate?: boolean;
  readonly later_score_context?: 'timely-skip-with-later-credit' | 'overrun-with-later-shortfall';
};
type ExamPacingItemAnchorLike = {
  readonly item_id: string;
  readonly position: number;
  readonly evidence_ref: ExamPacingRefLike;
  readonly occurred_at: string;
};
export type ExamPacingWithinAttemptLike = {
  readonly attempt_ref: ExamPacingRefLike;
  readonly process: { readonly kind: 'unknown' } | { readonly kind: 'observed'; readonly items: readonly ExamPacingProcessItemLike[] };
  readonly later_scores:
    | { readonly kind: 'unknown' }
    | { readonly kind: 'observed'; readonly items: readonly (ExamPacingItemAnchorLike & { readonly score: ExamPacingScoreLike })[] };
};
type ExamPacingObservedAttemptLike = {
  readonly id: string;
  readonly kind: 'observed';
  readonly effective_duration_ms: number;
  readonly score: ExamPacingScoreLike;
  readonly score_rate: number;
  readonly paper_key?: string;
  readonly scale_key?: string;
};
type ExamPacingUnknownAttemptLike = {
  readonly id: string;
  readonly kind: 'unknown';
  readonly missing: readonly ('effective_duration_ms' | 'score' | 'paper_key' | 'scale_key')[];
};
export type ExamPacingAttemptRowLike = ExamPacingObservedAttemptLike | ExamPacingUnknownAttemptLike;
export type ExamPacingResultLike = {
  readonly method_version: 'plan/exam-pacing@1';
  readonly attempts: readonly ExamPacingAttemptRowLike[];
  readonly within_attempt?: readonly ExamPacingWithinAttemptLike[];
  readonly strategy:
    | { readonly kind: 'unknown'; readonly reason: 'insufficient-comparable-attempts' }
    | {
        readonly kind: 'observed';
        readonly comparisons: readonly {
          readonly slower_attempt_id: string;
          readonly faster_attempt_id: string;
          readonly extra_duration_ms: number;
          readonly score_rate_gap: number;
        }[];
      };
};

type PacingMissingField = 'effective_duration_ms' | 'score' | 'paper_key' | 'scale_key';
export type ExamPacingBottleneckItem = {
  readonly attemptId: string;
  readonly attemptRev: number;
  readonly itemId: string;
  readonly position: number;
  readonly effectiveDurationMs?: number;
  readonly estimatedDurationMs?: number;
  readonly overrunRatio?: number;
  readonly laterShortfallCount: number;
  readonly summaryLabel: string;
};
export type ExamPacingPositiveExample = {
  readonly attemptId: string;
  readonly attemptRev: number;
  readonly itemId: string;
  readonly position: number;
  readonly skipped: boolean;
  readonly returned: boolean;
  readonly laterCreditCount: number;
  readonly summaryLabel: string;
};
export type ExamPacingTradeoff = {
  readonly attemptId: string;
  readonly attemptRev: number;
  readonly previousAttemptId: string;
  readonly previousSubmittedAt: string;
  readonly slowerAttemptId: string;
  readonly fasterAttemptId: string;
  readonly extraDurationMs: number;
  readonly scoreRateGap: number;
  readonly summaryLabel: string;
};
export type ExamPacingReview = {
  readonly methodVersion: 'plan/exam-pacing@1';
  readonly status: 'ready' | 'unknown';
  readonly headline: string;
  readonly observedAttemptCount: number;
  readonly unknownAttemptCount: number;
  readonly missingFields: readonly PacingMissingField[];
  readonly missingReasons: readonly string[];
  readonly bottleneckItems: readonly ExamPacingBottleneckItem[];
  readonly positiveStrategyExamples: readonly ExamPacingPositiveExample[];
  readonly crossAttemptTradeoffs: readonly ExamPacingTradeoff[];
  readonly formalProcesses?: readonly ExamPacingRefLike[];
};

const pacingFields: readonly PacingMissingField[] = ['effective_duration_ms', 'score', 'paper_key', 'scale_key'];
const fieldReasons: Record<PacingMissingField, string> = {
  effective_duration_ms: '缺少整场有效作答时长，无法判断整场节奏。',
  score: '缺少得分，无法判断时间投入换来的结果。',
  paper_key: '缺少试卷标识，无法确认不同考次是否可比。',
  scale_key: '缺少评分尺度标识，无法确认得分率是否可比。',
};

function missingData(result: ExamPacingResultLike): { fields: readonly PacingMissingField[]; reasons: readonly string[] } {
  const listed = result.attempts.flatMap(row =>
    row.kind === 'unknown'
      ? row.missing
      : [...(row.paper_key === undefined ? ['paper_key' as const] : []), ...(row.scale_key === undefined ? ['scale_key' as const] : [])],
  );
  const fields = pacingFields.filter(field => listed.includes(field));
  return { fields, reasons: fields.map(field => fieldReasons[field]) };
}

function processExamples(result: ExamPacingResultLike) {
  const bottleneckItems: ExamPacingBottleneckItem[] = [];
  const positiveStrategyExamples: ExamPacingPositiveExample[] = [];
  for (const within of result.within_attempt ?? []) {
    const later = within.later_scores.kind === 'observed' ? within.later_scores.items : [];
    const laterShortfallCount = later.filter(item => item.score.earned < item.score.maximum).length;
    const laterCreditCount = later.filter(item => item.score.earned > 0).length;
    if (within.process.kind !== 'observed') continue;
    for (const item of within.process.items) {
      if (item.later_score_context === 'overrun-with-later-shortfall') {
        const overrunRatio =
          item.effective_duration_ms !== undefined && item.estimated_duration_ms !== undefined && item.estimated_duration_ms > 0
            ? item.effective_duration_ms / item.estimated_duration_ms
            : undefined;
        bottleneckItems.push({
          attemptId: within.attempt_ref.id,
          attemptRev: within.attempt_ref.rev,
          itemId: item.item_id,
          position: item.position,
          ...(item.effective_duration_ms !== undefined ? { effectiveDurationMs: item.effective_duration_ms } : {}),
          ...(item.estimated_duration_ms !== undefined ? { estimatedDurationMs: item.estimated_duration_ms } : {}),
          ...(overrunRatio !== undefined ? { overrunRatio } : {}),
          laterShortfallCount,
          summaryLabel: '用时超过预计，后半卷有题未拿满分。',
        });
      }
      if (item.later_score_context === 'timely-skip-with-later-credit') {
        positiveStrategyExamples.push({
          attemptId: within.attempt_ref.id,
          attemptRev: within.attempt_ref.rev,
          itemId: item.item_id,
          position: item.position,
          skipped: item.skipped === true,
          returned: item.returned === true,
          laterCreditCount,
          summaryLabel: '先跳过，后半卷有题拿到了分。',
        });
      }
    }
  }
  return { bottleneckItems, positiveStrategyExamples };
}

function tradeoffs(result: ExamPacingResultLike, events: readonly EvidenceEventV1[]): readonly ExamPacingTradeoff[] {
  if (result.strategy.kind !== 'observed') return [];
  const { comparisons } = result.strategy;
  // 引擎仅返回部分取舍。先在获准整卷中定下前一次，再核对这对是否确有取舍。
  const history = events.filter(e => e.exam_pacing && e.effective_duration_ms && e.exam_pacing.score &&
    e.exam_pacing.paper_key && e.exam_pacing.scale_key);
  const rows: ExamPacingTradeoff[] = [];
  for (const current of history) {
    const same = history.filter(e => e.exam_pacing?.paper_key === current.exam_pacing?.paper_key &&
      e.exam_pacing?.scale_key === current.exam_pacing?.scale_key &&
      e.exam_pacing?.score?.maximum === current.exam_pacing?.score?.maximum);
    const at = Date.parse(current.occurred_at);
    if (same.some(e => !Number.isFinite(Date.parse(e.occurred_at)) ||
      (e.ref !== current.ref && Date.parse(e.occurred_at) === at))) continue;
    const earlier = same.filter(e => Date.parse(e.occurred_at) < at)
      .sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at));
    const previous = earlier[0];
    if (!previous || (earlier[1] && Date.parse(previous.occurred_at) === Date.parse(earlier[1].occurred_at))) continue;
    const pair = comparisons.find(c =>
      (c.slower_attempt_id === current.ref && c.faster_attempt_id === previous.ref) ||
      (c.faster_attempt_id === current.ref && c.slower_attempt_id === previous.ref));
    if (!pair) continue;
    const faster = pair.faster_attempt_id === current.ref;
    const format = (n: number) => n.toLocaleString('zh-CN', { maximumFractionDigits: 1 });
    const minutes = pair.extra_duration_ms / 60_000;
    const duration = minutes < 0.1 ? '不足 0.1 分钟' : `${format(minutes)} 分钟`;
    const points = Number((pair.score_rate_gap * 100).toPrecision(12));
    const gap = points < 0.1 ? '不足 0.1' : format(points);
    const score = points === 0 ? '得分率相同' : `得分率${faster ? '高' : '低'} ${gap} 个百分点`;
    rows.push({
      attemptId: current.ref, attemptRev: current.rev, previousAttemptId: previous.ref,
      previousSubmittedAt: previous.occurred_at,
      slowerAttemptId: pair.slower_attempt_id, fasterAttemptId: pair.faster_attempt_id,
      extraDurationMs: pair.extra_duration_ms, scoreRateGap: pair.score_rate_gap,
      summaryLabel: `本次${faster ? '少' : '多'}用 ${duration}，${score}。`,
    });
  }
  return rows;
}

export function projectExamPacingReview(result: ExamPacingResultLike, events: readonly EvidenceEventV1[] = []): ExamPacingReview {
  const observedAttemptCount = result.attempts.filter(row => row.kind === 'observed').length;
  const unknownAttemptCount = result.attempts.length - observedAttemptCount;
  const missing = missingData(result);
  const examples = processExamples(result);
  const crossAttemptTradeoffs = tradeoffs(result, events);
  const process = (result.within_attempt ?? []).filter(within => within.process.kind === 'observed');
  const scoredProcess = process.some(within => within.later_scores.kind === 'observed' && within.later_scores.items.length);
  if (!observedAttemptCount && !scoredProcess && !examples.bottleneckItems.length && !examples.positiveStrategyExamples.length) {
    const missingFields = [...missing.fields];
    const reasons = missingFields.map(field => fieldReasons[field]);
    if (result.attempts.length === 0) reasons.push('当前没有可用考次，暂不生成节奏建议。');
    return {
      methodVersion: 'plan/exam-pacing@1',
      status: 'unknown',
      headline: process.length && missingFields.includes('score')
        ? '已有逐题过程记录，缺少可比较的正式评分，暂不生成配速建议。'
        : '整卷配速证据还不够，暂不生成建议。',
      observedAttemptCount,
      unknownAttemptCount,
      missingFields,
      missingReasons: reasons,
      bottleneckItems: [],
      positiveStrategyExamples: [],
      crossAttemptTradeoffs: [],
    };
  }
  const headline = examples.bottleneckItems.length
    ? `已发现 ${examples.bottleneckItems.length} 道题的耗时挤压后段现象。`
    : examples.positiveStrategyExamples.length
      ? `已发现 ${examples.positiveStrategyExamples.length} 个及时跳过后稳住后段的例子。`
      : crossAttemptTradeoffs.length
        ? `已发现 ${crossAttemptTradeoffs.length} 组跨次节奏取舍。`
        : '已有考场节奏观测，可以继续积累可比证据。';
  return {
    methodVersion: 'plan/exam-pacing@1',
    status: 'ready',
    headline,
    observedAttemptCount,
    unknownAttemptCount,
    missingFields: missing.fields,
    missingReasons: missing.reasons,
    bottleneckItems: examples.bottleneckItems,
    positiveStrategyExamples: examples.positiveStrategyExamples,
    crossAttemptTradeoffs,
  };
}

export type LongBreakConceptCandidate = {
  readonly conceptId: string;
  readonly title: string;
  readonly retentionProbability: number | null;
  readonly examWeight?: number;
  readonly overdueReviewCount?: number;
  readonly refused?: boolean;
  readonly activityId?: string;
};
export type TextbookAnchor = {
  readonly pageRev?: number;
  readonly kind: 'thoughtPin' | 'core'; readonly conceptId: string; readonly pageId: string; readonly blockId: string;
};
export type WarmStartAnchor = ({ readonly kind: 'shelf' } | TextbookAnchor) & { readonly minutes: 2 };
export type LongBreakReentryPlanWire = BaseReentryWire & { readonly warmStartAnchor: WarmStartAnchor | null };

export function selectWarmStartAnchor(buckets: BaseReentryWire['buckets'], anchors: readonly TextbookAnchor[]): WarmStartAnchor {
  for (const { conceptId } of [...buckets.likelyFaded, ...buckets.uncertainNeedsProbe, ...buckets.likelyStillSolid]) {
    const matches = anchors.filter(item => item.conceptId === conceptId);
    const anchor = matches.find(item => item.kind === 'thoughtPin') ?? matches[0];
    if (anchor) return { ...anchor, minutes: 2 };
  }
  return { kind: 'shelf', minutes: 2 };
}

export type LongBreakReentryInput = {
  readonly anchors?: readonly TextbookAnchor[];
  readonly inactiveDays: number;
  readonly minInactiveDays?: number;
  readonly maxProbeCount?: number;
  readonly totalOverdueCount?: number;
  readonly concepts: readonly (LongBreakConceptCandidate & { readonly condition?: 'steady' | 'shaky' })[];
  readonly lockedActivityIds?: readonly string[];
};
type ReentryBucket = 'likelyStillSolid' | 'likelyFaded' | 'uncertainNeedsProbe';
export type LongBreakConceptBucketItem = LongBreakConceptCandidate & { readonly examWeight: number; readonly bucket: ReentryBucket };
export type LongBreakProbeItem = LongBreakConceptBucketItem & { readonly informationGainScore: number; readonly reasonLabel: string };
export type LongBreakReentryPlan = {
  readonly warmStartAnchor: WarmStartAnchor | null;
  readonly triggered: boolean;
  readonly inactiveDays: number;
  readonly minInactiveDays: number;
  readonly maxProbeCount: number;
  readonly headline: string;
  readonly reassuranceMessage: string;
  readonly buckets: {
    readonly likelyStillSolid: readonly LongBreakConceptBucketItem[];
    readonly likelyFaded: readonly LongBreakConceptBucketItem[];
    readonly uncertainNeedsProbe: readonly LongBreakConceptBucketItem[];
  };
  readonly probeItems: readonly LongBreakProbeItem[];
  readonly lockedActivityIds: readonly string[];
  readonly filteredRefusedCount: number;
  readonly rawOverdueCount: number;
  readonly suppressedOverdueCount: number;
};

type AssertWire<T extends U, U> = T;
type _ExamPacingReviewWireCheck = AssertWire<ExamPacingReview, ExamPacingReviewWire>;
type _LongBreakReentryPlanWireCheck = AssertWire<LongBreakReentryPlan, LongBreakReentryPlanWire>;

function finiteInteger(value: number | undefined, fallback: number, minimum: number): number {
  return Number.isFinite(value ?? fallback) ? Math.max(minimum, Math.floor(value ?? fallback)) : fallback;
}
function validProbability(probability: number | null): number | null {
  return probability !== null && Number.isFinite(probability) ? Math.min(1, Math.max(0, probability)) : null;
}
function bucketFor(probability: number | null): ReentryBucket {
  const p = validProbability(probability);
  return p !== null && p >= 0.7 ? 'likelyStillSolid' : p !== null && p < 0.45 ? 'likelyFaded' : 'uncertainNeedsProbe';
}
function informationGain(probability: number | null): number {
  const p = validProbability(probability);
  return p === null ? 1 : binaryEntropy(p);
}

export function buildLongBreakReentryPlan(input: LongBreakReentryInput): LongBreakReentryPlan {
  const minInactiveDays = finiteInteger(input.minInactiveDays, 7, 1);
  const maxProbeCount = Math.min(5, finiteInteger(input.maxProbeCount, 4, 1));
  const available = input.concepts
    .filter(concept => concept.refused !== true)
    .map(({ condition, ...concept }) => ({
      ...concept,
      examWeight: Number.isFinite(concept.examWeight ?? 1) ? Math.max(0, concept.examWeight ?? 1) : 1,
      // 当天已核验的掌握状态包含误解和失误，不能只凭记忆保持率判稳。
      bucket: condition === 'shaky' ? 'likelyFaded' as const
        : condition === 'steady' ? 'likelyStillSolid' as const : bucketFor(concept.retentionProbability),
    }));
  const sortByInformation = (a: LongBreakConceptBucketItem, b: LongBreakConceptBucketItem) =>
    informationGain(b.retentionProbability) * b.examWeight - informationGain(a.retentionProbability) * a.examWeight ||
    a.conceptId.localeCompare(b.conceptId);
  const uncertain = available.filter(item => item.bucket === 'uncertainNeedsProbe').sort(sortByInformation);
  const faded = available.filter(item => item.bucket === 'likelyFaded').sort(sortByInformation);
  const solid = available.filter(item => item.bucket === 'likelyStillSolid');
  const triggered = input.inactiveDays >= minInactiveDays;
  const candidates = triggered ? [...uncertain, ...faded].slice(0, maxProbeCount) : [];
  const probeItems = candidates.map(item => ({
    ...item,
    informationGainScore: informationGain(item.retentionProbability) * item.examWeight,
    reasonLabel:
      item.bucket === 'uncertainNeedsProbe' ? '记忆把握仍不确定，先用一道轻量摸底题确认。' : '这项内容可能已变淡，先用一道轻量摸底题确认。',
  }));
  const conceptOverdueSum = input.concepts.reduce((sum, item) => sum + finiteInteger(item.overdueReviewCount, 0, 0), 0);
  const rawOverdueCount = Math.max(finiteInteger(input.totalOverdueCount, 0, 0), conceptOverdueSum);
  const lockedActivityIds = [...new Set(input.lockedActivityIds ?? [])];
  const buckets = { likelyStillSolid: solid, likelyFaded: faded, uncertainNeedsProbe: uncertain };
  return {
    triggered,
    warmStartAnchor: triggered ? selectWarmStartAnchor(buckets, input.anchors ?? []) : null,
    inactiveDays: input.inactiveDays,
    minInactiveDays,
    maxProbeCount,
    headline: triggered ? '欢迎回来，按今天的状态接着走就行' : '按你的节奏继续学习',
    reassuranceMessage: triggered
      ? '旧日程已安静收起，不欠账。花 2 分钟翻翻自己的教材就好。'
      : '近期节奏连续，无需开启长假回归摸底。',
    buckets,
    probeItems,
    lockedActivityIds,
    filteredRefusedCount: input.concepts.length - available.length,
    rawOverdueCount,
    suppressedOverdueCount: triggered ? Math.max(0, rawOverdueCount - probeItems.length) : 0,
  };
}
