import { evidenceTime, instant } from './views/memory-evidence.ts';
import { DAY_MS, ERROR_STAGE_META, ERROR_STAGE_ORDER, normalizeWeaknessStatus, type ErrorStage } from './views/mastery.ts';

export type { ErrorStage } from './views/mastery.ts';
export type WeaknessNextAction = 'quick_paper' | 'start_classroom' | 'review_mistake';

export type WeaknessEvidenceRef = {
  readonly id: string;
  readonly rev: number;
  readonly itemId?: string;
  readonly href?: string;
};

export type WeaknessErrorSample = {
  readonly evidenceRef: WeaknessEvidenceRef;
  readonly occurredAt: string;
  readonly outcome: 'incorrect' | 'partial' | 'correct' | 'unknown';
  readonly helpLevel: 'independent' | 'hinted' | 'hint_l1' | 'hint_l2' | 'solution_seen' | 'unknown';
  readonly errorStage?: ErrorStage | null | undefined;
  readonly conceptId?: string | undefined;
  readonly corrected?: boolean | undefined;
};

export type WeaknessConceptInput = {
  readonly conceptId: string;
  readonly title: string;
  readonly status: 'solid' | 'steady' | 'fading' | 'decaying' | 'weak' | 'fragile' | 'unknown';
  readonly retrievability: number | null;
  readonly independentAttempts: number;
  readonly uncorrectedErrorCount?: number;
  readonly hasPracticeQuestions?: boolean;
  readonly evidenceRefs?: readonly WeaknessEvidenceRef[];
};

export type WeaknessAndErrorSummaryInput = {
  readonly asOf: string;
  readonly minSamples?: number;
  readonly recentWindowDays?: number;
  readonly errorSamples: readonly WeaknessErrorSample[];
  readonly concepts: readonly WeaknessConceptInput[];
};

export type TopErrorStageSummary = {
  readonly stage: ErrorStage;
  readonly label: string;
  readonly count: number;
  readonly recentWeight: number;
  readonly advice: string;
  readonly evidenceRefs: readonly WeaknessEvidenceRef[];
};

export type PriorityConceptSummary = {
  readonly conceptId: string;
  readonly title: string;
  readonly status: 'weak' | 'fading';
  readonly retrievability: number | null;
  readonly uncorrectedErrorCount: number;
  readonly nextAction: WeaknessNextAction;
  readonly reason: string;
  readonly evidenceRefs: readonly WeaknessEvidenceRef[];
};

export type WeaknessAndErrorSummaryView =
  | {
      readonly asOf: string;
      readonly status: 'insufficient_evidence';
      readonly sampleCount: number;
      readonly neededCount: number;
      readonly topErrorStages: readonly [];
      readonly priorityConcepts: readonly [];
      readonly summary: string;
    }
  | {
      readonly asOf: string;
      readonly status: 'ready';
      readonly sampleCount: number;
      readonly neededCount: number;
      readonly topErrorStages: readonly TopErrorStageSummary[];
      readonly priorityConcepts: readonly PriorityConceptSummary[];
      readonly summary: string;
    };

const VALID_STAGE_SET = new Set<string>(ERROR_STAGE_ORDER);

function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 240 && trimmed.isWellFormed() && !trimmed.includes('\0') ? trimmed : undefined;
}

function validRef(ref: WeaknessEvidenceRef | undefined): WeaknessEvidenceRef | undefined {
  if (!ref || typeof ref !== 'object') return undefined;
  const id = cleanText(ref.id);
  if (!id || !Number.isSafeInteger(ref.rev) || ref.rev < 1) return undefined;
  const itemId = ref.itemId === undefined ? undefined : cleanText(ref.itemId);
  if (ref.itemId !== undefined && !itemId) return undefined;
  const href = ref.href === undefined ? undefined : cleanText(ref.href);
  if (ref.href !== undefined && (!href || !/^\/(?!\/)[^\\\s]*$/u.test(href))) return undefined;
  return { id, rev: ref.rev, ...(itemId === undefined ? {} : { itemId }), ...(href === undefined ? {} : { href }) };
}

const refKey = (ref: WeaknessEvidenceRef): string => JSON.stringify([ref.id, ref.itemId ?? '']);

function uniqueRefs(refs: readonly WeaknessEvidenceRef[], limit = 5): readonly WeaknessEvidenceRef[] {
  const seen = new Set<string>();
  const result: WeaknessEvidenceRef[] = [];
  for (const raw of refs) {
    const ref = validRef(raw);
    if (!ref) continue;
    const key = refKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(ref);
    if (result.length >= limit) break;
  }
  return result;
}

function conceptReason(status: 'weak' | 'fading', uncorrected: number, retrievability: number | null, action: WeaknessNextAction): string {
  const parts: string[] = [];
  if (uncorrected > 0) parts.push(`还有 ${uncorrected} 道未订正错题`);
  parts.push(status === 'weak' ? '独立掌握度偏薄弱' : '近期记忆有回落趋势');
  if (retrievability !== null) parts.push(`当前可提取度约 ${Math.round(retrievability * 100)}%`);
  const actionText = action === 'review_mistake'
    ? '建议先补完原卷订正'
    : action === 'start_classroom' ? '题库尚缺自测题，建议先开 10 分钟微课' : '建议抽 3–5 题做独立自测巩固';
  return `${parts.join('，')}，${actionText}。`;
}

export function projectWeaknessAndErrorSummary(input: WeaknessAndErrorSummaryInput): WeaknessAndErrorSummaryView {
  const asOf = instant(input.asOf);
  const asOfMs = evidenceTime(asOf);
  const neededCount = input.minSamples ?? 2;
  const windowDays = input.recentWindowDays ?? 30;
  if (!Number.isSafeInteger(neededCount) || neededCount < 2) throw new Error('最小样本门槛至少为 2。');
  if (!Number.isSafeInteger(windowDays) || windowDays < 7 || windowDays > 180) throw new Error('近期统计窗口超出范围。');

  const halfLifeDays = Math.max(7, windowDays / 2);
  const sampledConceptIds = new Set<string>();
  const independentErrorKeys = new Set<string>();
  const dedupedSamples = new Map<string, { readonly stage: ErrorStage; readonly occurredMs: number; readonly weight: number; readonly ref: WeaknessEvidenceRef }>();

  for (const sample of input.errorSamples) {
    if (sample.helpLevel !== 'independent' || (sample.outcome !== 'incorrect' && sample.outcome !== 'partial')) continue;
    const ref = validRef(sample.evidenceRef);
    const occurredMs = evidenceTime(sample.occurredAt);
    if (!ref || !Number.isFinite(occurredMs) || occurredMs > asOfMs) continue;
    const key = refKey(ref);
    independentErrorKeys.add(key);
    const conceptId = cleanText(sample.conceptId);
    if (conceptId !== undefined) sampledConceptIds.add(conceptId);
    if (!sample.errorStage || !VALID_STAGE_SET.has(sample.errorStage) || dedupedSamples.has(key)) continue;
    const ageDays = Math.max(0, (asOfMs - occurredMs) / DAY_MS);
    dedupedSamples.set(key, { stage: sample.errorStage, occurredMs, weight: 0.5 ** (ageDays / halfLifeDays), ref });
  }

  const byConcept = new Map<string, {
    readonly conceptId: string; readonly title: string; readonly status: 'weak' | 'fading';
    readonly retrievability: number | null; readonly independentAttempts: number;
    readonly uncorrectedErrorCount: number; readonly hasPracticeQuestions?: boolean;
    readonly evidenceRefs: readonly WeaknessEvidenceRef[];
  }>();
  for (const row of input.concepts) {
    const conceptId = cleanText(row.conceptId);
    const title = cleanText(row.title);
    const status = normalizeWeaknessStatus(row.status);
    if (!conceptId || !title || !status) continue;
    const attempts = Number.isSafeInteger(row.independentAttempts) && row.independentAttempts >= 0 ? row.independentAttempts : 0;
    const uncorrected = row.uncorrectedErrorCount !== undefined && Number.isSafeInteger(row.uncorrectedErrorCount) && row.uncorrectedErrorCount >= 0
      ? row.uncorrectedErrorCount : 0;
    if (attempts < 1 && uncorrected < 1) continue;
    const retrievability = row.retrievability !== null && Number.isFinite(row.retrievability) && row.retrievability >= 0 && row.retrievability <= 1
      ? row.retrievability : null;
    const refs = uniqueRefs(row.evidenceRefs ?? []);
    const prior = byConcept.get(conceptId);
    if (!prior || (status === 'weak' && prior.status !== 'weak') || uncorrected > prior.uncorrectedErrorCount) {
      byConcept.set(conceptId, {
        conceptId, title, status: prior?.status === 'weak' ? 'weak' : status, retrievability,
        independentAttempts: Math.max(attempts, prior?.independentAttempts ?? 0),
        uncorrectedErrorCount: Math.max(uncorrected, prior?.uncorrectedErrorCount ?? 0),
        ...(row.hasPracticeQuestions === undefined ? {} : { hasPracticeQuestions: row.hasPracticeQuestions }),
        evidenceRefs: refs.length ? refs : (prior?.evidenceRefs ?? []),
      });
    }
  }

  const extraWeak = [...byConcept.values()].filter(c => c.independentAttempts >= 1 && !sampledConceptIds.has(c.conceptId)).length;
  const sampleCount = independentErrorKeys.size + extraWeak;
  if (sampleCount < neededCount) {
    return {
      asOf, status: 'insufficient_evidence', sampleCount, neededCount, topErrorStages: [], priorityConcepts: [],
      summary: `还差 ${neededCount - sampleCount} 条独立错题或复盘记录，积累后这里会总结你最常卡住的环节。`,
    };
  }

  const byStage = new Map<ErrorStage, { readonly stage: ErrorStage; readonly occurredMs: number; readonly weight: number; readonly ref: WeaknessEvidenceRef }[]>();
  for (const sample of dedupedSamples.values()) {
    const group = byStage.get(sample.stage) ?? [];
    group.push(sample);
    byStage.set(sample.stage, group);
  }
  const topErrorStages: TopErrorStageSummary[] = [...byStage.entries()]
    .map(([stage, rows]) => {
      const ordered = [...rows].sort((a, b) => b.occurredMs - a.occurredMs || refKey(a.ref).localeCompare(refKey(b.ref)));
      const { label, hint } = ERROR_STAGE_META[stage];
      return {
        stage, label, count: ordered.length,
        recentWeight: Number(ordered.reduce((sum, r) => sum + r.weight, 0).toFixed(2)),
        advice: `近期 ${ordered.length} 次独立错题集中在${label}环节，${hint}`,
        evidenceRefs: uniqueRefs(ordered.map(r => r.ref)),
      };
    })
    .sort((a, b) => b.count - a.count || b.recentWeight - a.recentWeight || ERROR_STAGE_ORDER.indexOf(a.stage) - ERROR_STAGE_ORDER.indexOf(b.stage));

  const priorityConcepts: PriorityConceptSummary[] = [...byConcept.values()]
    .sort((a, b) =>
      ((a.status === 'weak' ? 0 : 1) - (b.status === 'weak' ? 0 : 1)) ||
      (b.uncorrectedErrorCount - a.uncorrectedErrorCount) ||
      ((a.retrievability ?? 0.5) - (b.retrievability ?? 0.5)) ||
      a.conceptId.localeCompare(b.conceptId))
    .slice(0, 5)
    .map(c => {
      const nextAction: WeaknessNextAction = c.uncorrectedErrorCount > 0 ? 'review_mistake' : c.hasPracticeQuestions === false ? 'start_classroom' : 'quick_paper';
      return {
        conceptId: c.conceptId, title: c.title, status: c.status, retrievability: c.retrievability,
        uncorrectedErrorCount: c.uncorrectedErrorCount, nextAction,
        reason: conceptReason(c.status, c.uncorrectedErrorCount, c.retrievability, nextAction),
        evidenceRefs: c.evidenceRefs,
      };
    });

  const parts = [
    ...(topErrorStages[0] ? [`近期最常卡在「${topErrorStages[0].label}」（${topErrorStages[0].count} 次独立错题）`] : []),
    ...(priorityConcepts[0] ? [`优先巩固「${priorityConcepts[0].title}」`] : []),
  ];
  return {
    asOf, status: 'ready', sampleCount, neededCount, topErrorStages, priorityConcepts,
    summary: parts.length ? `${parts.join('，')}。` : `已积累 ${sampleCount} 条独立学习证据，当前暂无集中薄弱环节。`,
  };
}
