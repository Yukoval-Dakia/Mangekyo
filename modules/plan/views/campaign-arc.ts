import type { CampaignPhase } from './campaign-and-micro.ts';
import { dayDistance, localDay, safeTimeZone } from '../validation.ts';

export const campaignArcType = 'plan.campaignArc';
export type CampaignArcPhase = 'sync' | 'integrate' | 'converge' | 'shield' | 'reset';
export type CampaignArcPhaseAlias = CampaignArcPhase | 'foundation' | 'sprint' | 'taper' | 'recovery' | 'steady' | 'decompress';
export type ExamMilestone = { readonly ref: string; readonly date: string; readonly title?: string; readonly major?: boolean };
export type DormantScope = {
  readonly scopeId: string;
  readonly label?: string;
  readonly semesterTag?: string;
  readonly wakeupDaysBeforeExam?: number;
};
export type CampaignPhaseGatePolicy = {
  readonly phase: CampaignArcPhase;
  readonly label: string;
  readonly description: string;
  readonly allowNewBlindSpots: boolean;
  readonly midTierConvergenceRatio: number;
  readonly calmShield: boolean;
  readonly suppressDiffs: boolean;
  readonly maxNewLoad: 'normal' | 'restricted' | 'paused';
  readonly legacyPhase: CampaignPhase;
};
export type CampaignArcState = {
  readonly phase: CampaignArcPhase;
  readonly source: 'manual' | 'deadline' | 'default';
  readonly daysToExam: number | null;
  readonly daysSinceExam: number | null;
  readonly daysToMajorExam: number | null;
  readonly activeExamRef?: string;
  readonly activeExamDate?: string;
  readonly activeExamTitle?: string;
  readonly dormantScopes: readonly DormantScope[];
  readonly activeDormantScopeIds: readonly string[];
  readonly wokenScopeIds: readonly string[];
  readonly policy: CampaignPhaseGatePolicy;
};
export type CampaignArcInput = {
  readonly now: string;
  readonly timeZone?: string;
  readonly exams?: readonly ExamMilestone[];
  readonly dormantScopes?: readonly DormantScope[];
  readonly manualOverride?: CampaignArcPhaseAlias | null;
  readonly integrateWindowDays?: number;
  readonly convergeStartDays?: number;
  readonly convergeEndDays?: number;
  readonly shieldWindowDays?: number;
  readonly resetWindowDays?: number;
};
export type CampaignGateCandidate = {
  readonly id: string;
  readonly scopeId?: string;
  readonly isNewBlindSpot?: boolean;
  readonly masteryState?: 'observed' | 'unknown';
  readonly kind?: string;
};
export type CampaignGateResult<T extends CampaignGateCandidate> = {
  readonly admitted: readonly T[];
  readonly blocked: readonly { readonly id: string; readonly reason: 'converge_no_new_blind_spot' | 'dormant_scope' | 'shield_calm' }[];
};

const PHASE_ALIASES: Readonly<Record<string, CampaignArcPhase>> = {
  sync: 'sync',
  foundation: 'sync',
  steady: 'sync',
  integrate: 'integrate',
  converge: 'converge',
  sprint: 'converge',
  shield: 'shield',
  taper: 'shield',
  reset: 'reset',
  recovery: 'reset',
  decompress: 'reset',
};

const PHASE_POLICIES: Readonly<Record<CampaignArcPhase, CampaignPhaseGatePolicy>> = {
  sync: {
    phase: 'sync',
    label: '跟课夯实',
    description: '跟随校内节奏稳步积累，允许按需补齐先修与薄弱点。',
    allowNewBlindSpots: true,
    midTierConvergenceRatio: 0.4,
    calmShield: false,
    suppressDiffs: false,
    maxNewLoad: 'normal',
    legacyPhase: 'steady',
  },
  integrate: {
    phase: 'integrate',
    label: '阶段整合',
    description: '串联单元主线与跨节母题，逐步收拢零散错因。',
    allowNewBlindSpots: true,
    midTierConvergenceRatio: 0.6,
    calmShield: false,
    suppressDiffs: false,
    maxNewLoad: 'normal',
    legacyPhase: 'steady',
  },
  converge: {
    phase: 'converge',
    label: '考前封坑收敛',
    description: 'D-14 至 D-3 正式封坑：硬禁开新盲区，80% 聚焦高频中档与稳分盘。',
    allowNewBlindSpots: false,
    midTierConvergenceRatio: 0.8,
    calmShield: false,
    suppressDiffs: false,
    maxNewLoad: 'restricted',
    legacyPhase: 'sprint',
  },
  shield: {
    phase: 'shield',
    label: '考前冷静护盾',
    description: '考前 48 小时降噪护心，暂停教材改写与新题追杀，只保留速览与自信盘。',
    allowNewBlindSpots: false,
    midTierConvergenceRatio: 0.9,
    calmShield: true,
    suppressDiffs: true,
    maxNewLoad: 'paused',
    legacyPhase: 'sprint',
  },
  reset: {
    phase: 'reset',
    label: '考后休整换档',
    description: '考后轻负荷归因与换档，暂缓高压推进，为下一阶段清场。',
    allowNewBlindSpots: false,
    midTierConvergenceRatio: 0.2,
    calmShield: true,
    suppressDiffs: false,
    maxNewLoad: 'paused',
    legacyPhase: 'decompress',
  },
};

export function normalizeCampaignArcPhase(value: unknown): CampaignArcPhase | null {
  return typeof value === 'string' ? (PHASE_ALIASES[value] ?? null) : null;
}

export function toLegacyCampaignPhase(phase: CampaignArcPhase): CampaignPhase {
  return PHASE_POLICIES[phase].legacyPhase;
}

export function isScopeDormant(scopeId: string, dormantScopes: readonly DormantScope[], daysToMajorExam: number | null): boolean {
  const match = dormantScopes.find(item => item.scopeId === scopeId);
  if (!match) return false;
  const wakeup = Number.isFinite(match.wakeupDaysBeforeExam) ? Math.max(1, Math.round(match.wakeupDaysBeforeExam!)) : 30;
  return daysToMajorExam === null || daysToMajorExam > wakeup;
}

export function resolveCampaignArc(input: CampaignArcInput): CampaignArcState {
  const tz = safeTimeZone(input.timeZone, 'UTC');
  const today = localDay(input.now, tz);
  const exams = (input.exams ?? []).map(e => ({ ...e, date: localDay(e.date, tz) ?? '' })).filter(e => e.date.length > 0);
  const dormantScopes = input.dormantScopes ?? [];

  const upcoming = today ? exams.filter(e => e.date >= today).sort((a, b) => a.date.localeCompare(b.date))[0] : undefined;
  const previous = today ? exams.filter(e => e.date < today).sort((a, b) => b.date.localeCompare(a.date))[0] : undefined;
  const upcomingMajor = today
    ? exams.filter(e => e.date >= today && e.major !== false).sort((a, b) => a.date.localeCompare(b.date))[0]
    : undefined;

  const daysToExam = today && upcoming ? dayDistance(today, upcoming.date) : null;
  const daysSinceExam = today && previous ? dayDistance(previous.date, today) : null;
  const daysToMajorExam = today && upcomingMajor ? dayDistance(today, upcomingMajor.date) : null;

  const shieldDays = input.shieldWindowDays ?? 2;
  const convergeStart = input.convergeStartDays ?? 14;
  const convergeEnd = input.convergeEndDays ?? 3;
  const integrateDays = input.integrateWindowDays ?? 28;
  const resetDays = input.resetWindowDays ?? 3;
  const manual = input.manualOverride != null ? normalizeCampaignArcPhase(input.manualOverride) : null;

  let phase: CampaignArcPhase = 'sync';
  let source: CampaignArcState['source'] = 'default';
  if (manual) {
    phase = manual;
    source = 'manual';
  } else if (daysToExam !== null && daysToExam >= 0 && daysToExam <= shieldDays) {
    phase = 'shield';
    source = 'deadline';
  } else if (daysToExam !== null && daysToExam >= convergeEnd && daysToExam <= convergeStart) {
    phase = 'converge';
    source = 'deadline';
  } else if (daysSinceExam !== null && daysSinceExam >= 1 && daysSinceExam <= resetDays) {
    phase = 'reset';
    source = 'deadline';
  } else if (daysToExam !== null && daysToExam > convergeStart && daysToExam <= integrateDays) {
    phase = 'integrate';
    source = 'deadline';
  }

  const activeExam = phase === 'reset' ? previous : (upcoming ?? previous);
  const activeDormantScopeIds: string[] = [];
  const wokenScopeIds: string[] = [];
  for (const scope of dormantScopes) {
    if (isScopeDormant(scope.scopeId, dormantScopes, daysToMajorExam)) activeDormantScopeIds.push(scope.scopeId);
    else wokenScopeIds.push(scope.scopeId);
  }

  return {
    phase,
    source,
    daysToExam,
    daysSinceExam,
    daysToMajorExam,
    ...(activeExam ? { activeExamRef: activeExam.ref, activeExamDate: activeExam.date } : {}),
    ...(activeExam?.title ? { activeExamTitle: activeExam.title } : {}),
    dormantScopes,
    activeDormantScopeIds,
    wokenScopeIds,
    policy: PHASE_POLICIES[phase],
  };
}

export function applyCampaignPhaseGate<T extends CampaignGateCandidate>(
  candidates: readonly T[],
  arc: CampaignArcState,
): CampaignGateResult<T> {
  const dormantSet = new Set(arc.activeDormantScopeIds);
  const admitted: T[] = [];
  const blocked: { id: string; reason: 'converge_no_new_blind_spot' | 'dormant_scope' | 'shield_calm' }[] = [];
  for (const item of candidates) {
    if (item.scopeId && dormantSet.has(item.scopeId)) {
      blocked.push({ id: item.id, reason: 'dormant_scope' });
    } else if (!arc.policy.allowNewBlindSpots && (item.isNewBlindSpot === true || item.masteryState === 'unknown')) {
      blocked.push({ id: item.id, reason: arc.policy.calmShield ? 'shield_calm' : 'converge_no_new_blind_spot' });
    } else {
      admitted.push(item);
    }
  }
  return { admitted, blocked };
}
