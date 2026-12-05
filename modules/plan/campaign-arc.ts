import type { CampaignPhase } from './campaign-and-micro.ts';

export const campaignArcType = 'plan.campaignArc';

export type CampaignArcPhase = 'sync' | 'integrate' | 'converge' | 'shield' | 'reset';

export type CampaignArcPhaseAlias = CampaignArcPhase | 'foundation' | 'sprint' | 'taper' | 'recovery' | 'steady' | 'decompress';

export type ExamMilestone = {
  readonly ref: string;
  readonly date: string;
  readonly title?: string;
  readonly major?: boolean;
};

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

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DEFAULT_WAKEUP_DAYS = 30;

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
  switch (value) {
    case 'sync':
    case 'foundation':
    case 'steady':
      return 'sync';
    case 'integrate':
      return 'integrate';
    case 'converge':
    case 'sprint':
      return 'converge';
    case 'shield':
    case 'taper':
      return 'shield';
    case 'reset':
    case 'recovery':
    case 'decompress':
      return 'reset';
    default:
      return null;
  }
}

export function phaseGatePolicy(phase: CampaignArcPhase): CampaignPhaseGatePolicy {
  return PHASE_POLICIES[phase];
}

export function toLegacyCampaignPhase(phase: CampaignArcPhase): CampaignPhase {
  return PHASE_POLICIES[phase].legacyPhase;
}

function isValidIsoDay(value: string): boolean {
  const m = value.match(ISO_DAY_RE);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function safeTz(tz?: string): string {
  if (!tz || !tz.trim()) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz.trim() });
    return tz.trim();
  } catch {
    return 'UTC';
  }
}

function toLocalDay(value: string, timeZone: string): string | undefined {
  const trimmed = value.trim();
  if (isValidIsoDay(trimmed)) return trimmed;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return undefined;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  const day = `${pick('year')}-${pick('month')}-${pick('day')}`;
  return isValidIsoDay(day) ? day : undefined;
}

function diffDays(fromDay: string, toDay: string): number {
  const a = Date.parse(`${fromDay}T00:00:00Z`);
  const b = Date.parse(`${toDay}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

export function isScopeDormant(
  scopeId: string,
  dormantScopes: readonly DormantScope[],
  daysToMajorExam: number | null,
): boolean {
  const match = dormantScopes.find((item) => item.scopeId === scopeId);
  if (!match) return false;
  const wakeup = Number.isFinite(match.wakeupDaysBeforeExam)
    ? Math.max(1, Math.round(match.wakeupDaysBeforeExam!))
    : DEFAULT_WAKEUP_DAYS;
  return daysToMajorExam === null || daysToMajorExam > wakeup;
}

export function resolveCampaignArc(input: CampaignArcInput): CampaignArcState {
  const tz = safeTz(input.timeZone);
  const today = toLocalDay(input.now, tz);
  const exams = (input.exams ?? [])
    .map((exam) => ({ ...exam, date: toLocalDay(exam.date, tz) ?? '' }))
    .filter((exam) => exam.date.length > 0);
  const dormantScopes = input.dormantScopes ?? [];

  const upcoming = today === undefined
    ? undefined
    : exams.filter((e) => e.date >= today).sort((a, b) => a.date.localeCompare(b.date))[0];
  const previous = today === undefined
    ? undefined
    : exams.filter((e) => e.date < today).sort((a, b) => b.date.localeCompare(a.date))[0];
  const upcomingMajor = today === undefined
    ? undefined
    : exams.filter((e) => e.date >= today && e.major !== false).sort((a, b) => a.date.localeCompare(b.date))[0];

  const daysToExam = today !== undefined && upcoming ? diffDays(today, upcoming.date) : null;
  const daysSinceExam = today !== undefined && previous ? diffDays(previous.date, today) : null;
  const daysToMajorExam = today !== undefined && upcomingMajor ? diffDays(today, upcomingMajor.date) : null;

  const shieldDays = input.shieldWindowDays ?? 2;
  const convergeStart = input.convergeStartDays ?? 14;
  const convergeEnd = input.convergeEndDays ?? 3;
  const integrateDays = input.integrateWindowDays ?? 28;
  const resetDays = input.resetWindowDays ?? 3;

  let phase: CampaignArcPhase = 'sync';
  let source: CampaignArcState['source'] = 'default';

  const manual = input.manualOverride !== undefined && input.manualOverride !== null
    ? normalizeCampaignArcPhase(input.manualOverride)
    : null;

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
    if (isScopeDormant(scope.scopeId, dormantScopes, daysToMajorExam)) {
      activeDormantScopeIds.push(scope.scopeId);
    } else {
      wokenScopeIds.push(scope.scopeId);
    }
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
      continue;
    }
    const isNewBlind = item.isNewBlindSpot === true || item.masteryState === 'unknown';
    if (!arc.policy.allowNewBlindSpots && isNewBlind) {
      blocked.push({
        id: item.id,
        reason: arc.policy.calmShield ? 'shield_calm' : 'converge_no_new_blind_spot',
      });
      continue;
    }
    admitted.push(item);
  }
  return { admitted, blocked };
}
