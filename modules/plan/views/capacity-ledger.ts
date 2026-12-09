import { roundTo } from '../validation.ts';

export const subjectPostureType = 'plan.subjectPosture';
const METHOD = 'plan/capacity-ledger@1' as const;
const BANKRUPTCY_RATIO = 1.5;

export type SubjectPosture = 'attack' | 'hold' | 'passive';
export type SubjectCapacityInput = {
  readonly subjectId: string;
  readonly label: string;
  readonly posture: SubjectPosture;
  readonly requiredHours?: number;
  readonly requiredWeeklyMinutes?: number;
  readonly maintenanceHours?: number;
  readonly roiScore?: number;
};
export type SubjectCapacitySummary = {
  readonly subjectId: string;
  readonly label: string;
  readonly posture: SubjectPosture;
  readonly effectiveRequiredHours: number;
  readonly effectiveWeeklyMinutes: number;
};
export type StopLossOption = {
  readonly id: 'optionA' | 'optionB';
  readonly label: string;
  readonly detail: string;
  readonly savedHours: number;
  readonly targetSubjectId: string;
  readonly suggestedPosture: SubjectPosture;
};
export type StopLossOrder = {
  readonly headline: string;
  readonly lines: readonly [string, string, string];
  readonly overloadRatio: number;
  readonly deficitHours: number;
  readonly optionA: StopLossOption;
  readonly optionB: StopLossOption;
};
export type CapacityLedgerInput = {
  readonly subjects: readonly SubjectCapacityInput[];
  readonly weeklyAvailableHours?: number;
  readonly weeklyAvailableMinutes?: number;
  readonly weeksRemaining?: number;
};
export type CapacityLedgerResult = {
  readonly methodVersion: typeof METHOD;
  readonly status: 'healthy' | 'overbooked';
  readonly requiredHours: number;
  readonly availableHours: number;
  readonly requiredWeeklyMinutes: number;
  readonly availableWeeklyMinutes: number;
  readonly loadRatio: number;
  readonly showBurndownChart: false;
  readonly subjectSummaries: readonly SubjectCapacitySummary[];
  readonly stopLossOrder: StopLossOrder | null;
};

const round1 = (v: number) => roundTo(v, 10);
const posFinite = (v: number | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : null);

export function normalizeSubjectPosture(value: unknown): SubjectPosture | null {
  return value === 'attack' || value === 'hold' || value === 'passive' ? value : null;
}

function effectiveSubjectHours(subject: SubjectCapacityInput, weeks: number): number {
  const base =
    posFinite(subject.requiredHours) ??
    (posFinite(subject.requiredWeeklyMinutes) !== null ? (posFinite(subject.requiredWeeklyMinutes)! * weeks) / 60 : 0);
  if (subject.posture === 'passive') return 0;
  if (subject.posture === 'hold') return Math.min(base, posFinite(subject.maintenanceHours) ?? base * 0.55);
  return base;
}

export function evaluateCapacityLedger(input: CapacityLedgerInput): CapacityLedgerResult {
  const weeks = Math.max(1, Number.isFinite(input.weeksRemaining) ? input.weeksRemaining! : 1);
  const weeklyHours =
    posFinite(input.weeklyAvailableHours) ??
    (posFinite(input.weeklyAvailableMinutes) !== null ? posFinite(input.weeklyAvailableMinutes)! / 60 : 0);
  const availableHours = round1(weeklyHours * weeks);
  const availableWeeklyMinutes = Math.round(weeklyHours * 60);

  const subjectSummaries: SubjectCapacitySummary[] = input.subjects.map(s => {
    const hours = round1(effectiveSubjectHours(s, weeks));
    return {
      subjectId: s.subjectId,
      label: s.label,
      posture: s.posture,
      effectiveRequiredHours: hours,
      effectiveWeeklyMinutes: Math.round((hours / weeks) * 60),
    };
  });
  const requiredHours = round1(subjectSummaries.reduce((acc, s) => acc + s.effectiveRequiredHours, 0));
  const requiredWeeklyMinutes = Math.round((requiredHours / weeks) * 60);
  const loadRatio = availableHours > 0 ? round1(requiredHours / availableHours) : requiredHours > 0 ? 99 : 0;
  const overbooked = availableHours > 0 ? requiredHours > BANKRUPTCY_RATIO * availableHours : requiredHours > 0;

  let stopLossOrder: StopLossOrder | null = null;
  if (overbooked) {
    const roiById = new Map(input.subjects.map(s => [s.subjectId, s.roiScore ?? 0.5]));
    const ranked = subjectSummaries
      .filter(s => s.effectiveRequiredHours > 0)
      .sort((a, b) => roiById.get(a.subjectId)! - roiById.get(b.subjectId)! || b.effectiveRequiredHours - a.effectiveRequiredHours);
    const primary = ranked[0] ??
      subjectSummaries[0] ?? {
        subjectId: 'general',
        label: '非主攻科目',
        posture: 'hold' as const,
        effectiveRequiredHours: requiredHours,
        effectiveWeeklyMinutes: requiredWeeklyMinutes,
      };
    const secondary = ranked[1] ?? primary;
    const deficitHours = round1(Math.max(0, requiredHours - availableHours));
    const optASaved = round1(primary.effectiveRequiredHours);
    const optBSaved = round1(secondary.posture === 'attack' ? secondary.effectiveRequiredHours * 0.45 : secondary.effectiveRequiredHours);
    stopLossOrder = {
      headline: '总账止损单',
      lines: [
        `未来 ${weeks} 周必要工时 ${requiredHours}h，超过可用学时 ${availableHours}h 的 ${loadRatio} 倍（缺口 ${deficitHours}h）。`,
        `当前超载主要由「${primary.label}」等并发推进引起，继续硬扛只会全线疲惫。`,
        '先做一笔一键减法，卸掉超额负荷即可恢复稳态：',
      ],
      overloadRatio: loadRatio,
      deficitHours,
      optionA: {
        id: 'optionA',
        label: `把「${primary.label}」切为托管（仅跟校内卷）`,
        detail: `立即释放约 ${optASaved} 小时，保住核心主攻科目节奏。`,
        savedHours: optASaved,
        targetSubjectId: primary.subjectId,
        suggestedPosture: 'passive',
      },
      optionB: {
        id: 'optionB',
        label: secondary.posture === 'attack' ? `把「${secondary.label}」从主攻降为护盘` : `把「${secondary.label}」暂设为托管`,
        detail: `释放约 ${optBSaved} 小时，平滑未来 ${weeks} 周总负荷。`,
        savedHours: optBSaved,
        targetSubjectId: secondary.subjectId,
        suggestedPosture: secondary.posture === 'attack' ? 'hold' : 'passive',
      },
    };
  }

  return {
    methodVersion: METHOD,
    status: overbooked ? 'overbooked' : 'healthy',
    requiredHours,
    availableHours,
    requiredWeeklyMinutes,
    availableWeeklyMinutes,
    loadRatio,
    showBurndownChart: false,
    subjectSummaries,
    stopLossOrder,
  };
}
