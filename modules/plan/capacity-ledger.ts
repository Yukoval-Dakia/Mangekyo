export const subjectPostureType = 'plan.subjectPosture';
export const CAPACITY_LEDGER_METHOD = 'plan/capacity-ledger@1';
export const BANKRUPTCY_RATIO_THRESHOLD = 1.5;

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
  readonly methodVersion: typeof CAPACITY_LEDGER_METHOD;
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

export function normalizeSubjectPosture(value: unknown): SubjectPosture | null {
  if (value === 'attack' || value === 'hold' || value === 'passive') return value;
  return null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function effectiveSubjectHours(subject: SubjectCapacityInput, weeks: number): number {
  const baseHours = typeof subject.requiredHours === 'number' && Number.isFinite(subject.requiredHours)
    ? Math.max(0, subject.requiredHours)
    : typeof subject.requiredWeeklyMinutes === 'number' && Number.isFinite(subject.requiredWeeklyMinutes)
      ? Math.max(0, (subject.requiredWeeklyMinutes * weeks) / 60)
      : 0;

  if (subject.posture === 'passive') return 0;
  if (subject.posture === 'hold') {
    const maint = typeof subject.maintenanceHours === 'number' && Number.isFinite(subject.maintenanceHours)
      ? Math.max(0, subject.maintenanceHours)
      : baseHours * 0.55;
    return Math.min(baseHours, maint);
  }
  return baseHours;
}

export function evaluateCapacityLedger(input: CapacityLedgerInput): CapacityLedgerResult {
  const weeks = Math.max(1, Number.isFinite(input.weeksRemaining) ? input.weeksRemaining! : 1);
  const weeklyHours = typeof input.weeklyAvailableHours === 'number' && Number.isFinite(input.weeklyAvailableHours)
    ? Math.max(0, input.weeklyAvailableHours)
    : typeof input.weeklyAvailableMinutes === 'number' && Number.isFinite(input.weeklyAvailableMinutes)
      ? Math.max(0, input.weeklyAvailableMinutes / 60)
      : 0;

  const availableHours = round1(weeklyHours * weeks);
  const availableWeeklyMinutes = Math.round(weeklyHours * 60);

  const summaries: SubjectCapacitySummary[] = input.subjects.map((subject) => {
    const hours = round1(effectiveSubjectHours(subject, weeks));
    return {
      subjectId: subject.subjectId,
      label: subject.label,
      posture: subject.posture,
      effectiveRequiredHours: hours,
      effectiveWeeklyMinutes: Math.round((hours / weeks) * 60),
    };
  });

  const requiredHours = round1(summaries.reduce((acc, s) => acc + s.effectiveRequiredHours, 0));
  const requiredWeeklyMinutes = Math.round((requiredHours / weeks) * 60);
  const loadRatio = availableHours > 0
    ? round1(requiredHours / availableHours)
    : requiredHours > 0
      ? 99
      : 0;

  const overbooked = availableHours > 0
    ? requiredHours > BANKRUPTCY_RATIO_THRESHOLD * availableHours
    : requiredHours > 0;

  if (!overbooked) {
    return {
      methodVersion: CAPACITY_LEDGER_METHOD,
      status: 'healthy',
      requiredHours,
      availableHours,
      requiredWeeklyMinutes,
      availableWeeklyMinutes,
      loadRatio,
      showBurndownChart: false,
      subjectSummaries: summaries,
      stopLossOrder: null,
    };
  }

  const ranked = [...summaries]
    .filter((s) => s.effectiveRequiredHours > 0)
    .sort((a, b) => {
      const aRoi = input.subjects.find((s) => s.subjectId === a.subjectId)?.roiScore ?? 0.5;
      const bRoi = input.subjects.find((s) => s.subjectId === b.subjectId)?.roiScore ?? 0.5;
      return (aRoi - bRoi) || (b.effectiveRequiredHours - a.effectiveRequiredHours);
    });

  const primary = ranked[0] ?? summaries[0] ?? {
    subjectId: 'general',
    label: '非主攻科目',
    posture: 'hold' as const,
    effectiveRequiredHours: requiredHours,
    effectiveWeeklyMinutes: requiredWeeklyMinutes,
  };
  const secondary = ranked[1] ?? primary;
  const deficitHours = round1(Math.max(0, requiredHours - availableHours));

  const optionASaved = round1(primary.effectiveRequiredHours);
  const optionBSaved = round1(
    secondary.posture === 'attack' ? secondary.effectiveRequiredHours * 0.45 : secondary.effectiveRequiredHours,
  );

  const optionA: StopLossOption = {
    id: 'optionA',
    label: `把「${primary.label}」切为托管（仅跟校内卷）`,
    detail: `立即释放约 ${optionASaved} 小时，保住核心主攻科目节奏。`,
    savedHours: optionASaved,
    targetSubjectId: primary.subjectId,
    suggestedPosture: 'passive',
  };

  const optionB: StopLossOption = {
    id: 'optionB',
    label: secondary.posture === 'attack'
      ? `把「${secondary.label}」从主攻降为护盘`
      : `把「${secondary.label}」暂设为托管`,
    detail: `释放约 ${optionBSaved} 小时，平滑未来 ${weeks} 周总负荷。`,
    savedHours: optionBSaved,
    targetSubjectId: secondary.subjectId,
    suggestedPosture: secondary.posture === 'attack' ? 'hold' : 'passive',
  };

  const stopLossOrder: StopLossOrder = {
    headline: '总账止损单',
    lines: [
      `未来 ${weeks} 周必要工时 ${requiredHours}h，超过可用学时 ${availableHours}h 的 ${loadRatio} 倍（缺口 ${deficitHours}h）。`,
      `当前超载主要由「${primary.label}」等并发推进引起，继续硬扛只会全线疲惫。`,
      '先做一笔一键减法，卸掉超额负荷即可恢复稳态：',
    ],
    overloadRatio: loadRatio,
    deficitHours,
    optionA,
    optionB,
  };

  return {
    methodVersion: CAPACITY_LEDGER_METHOD,
    status: 'overbooked',
    requiredHours,
    availableHours,
    requiredWeeklyMinutes,
    availableWeeklyMinutes,
    loadRatio,
    showBurndownChart: false,
    subjectSummaries: summaries,
    stopLossOrder,
  };
}
