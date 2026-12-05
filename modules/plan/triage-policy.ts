import type { CampaignArcPhase } from './campaign-arc.ts';

export const triagePolicyType = 'plan.triagePolicy';
export const MAX_FOCUS_FRONTS = 3;

export type TriageTier = 'core' | 'focus' | 'capped' | 'parked';
export type StrategicRoiBucket = 'invest' | 'maintain' | 'strategic_blank';
export type TriageTierInput = TriageTier | StrategicRoiBucket;

export type TriageEntry = {
  readonly scopeId: string;
  readonly label?: string;
  readonly subjectId?: string;
  readonly tier: TriageTier;
  readonly capBoundary?: string;
  readonly revisitCondition?: string;
  readonly roiScore?: number;
  readonly source?: 'companion_utterance' | 'stop_loss_proposal' | 'manual';
  readonly updatedAt: string;
};

export type TriagePolicy = {
  readonly entries: readonly TriageEntry[];
  readonly maxFocusFronts: number;
};

export type TriageCandidate = {
  readonly id: string;
  readonly scopeId?: string;
  readonly schedulingUrgency?: number;
};

export type TriagedCandidate<T extends TriageCandidate> = T & {
  readonly triageTier: TriageTier;
  readonly roiBucket: StrategicRoiBucket;
  readonly effectiveUrgency: number;
};

export type TriageApplicationResult<T extends TriageCandidate> = {
  readonly admitted: readonly TriagedCandidate<T>[];
  readonly suppressed: readonly TriagedCandidate<T>[];
  readonly strategicBlankScopeIds: readonly string[];
};

export type ExamLossAttribution = {
  readonly scopeId: string;
  readonly tier: TriageTier;
  readonly attribution: 'planned_concession' | 'unexpected_gap';
  readonly label: string;
  readonly guiltFree: boolean;
  readonly note?: string;
};

export type TopicYieldObservation = {
  readonly scopeId: string;
  readonly label: string;
  readonly minutesSpentRecent: number;
  readonly masteryGainRecent: number;
  readonly examWeight: number;
};

export type StopLossTriageProposal = {
  readonly scopeId: string;
  readonly label: string;
  readonly suggestedTier: 'capped' | 'parked';
  readonly capBoundary?: string;
  readonly revisitCondition: string;
  readonly reason: string;
};

export function normalizeTriageTier(value: unknown): TriageTier | null {
  switch (value) {
    case 'core':
    case 'maintain':
      return 'core';
    case 'focus':
    case 'invest':
      return 'focus';
    case 'capped':
      return 'capped';
    case 'parked':
    case 'strategic_blank':
      return 'parked';
    default:
      return null;
  }
}

export function isStrategicBlankTier(tier: TriageTier): boolean {
  return tier === 'capped' || tier === 'parked';
}

export function toStrategicRoiBucket(tier: TriageTier): StrategicRoiBucket {
  if (tier === 'focus') return 'invest';
  if (tier === 'core') return 'maintain';
  return 'strategic_blank';
}

export function createEmptyTriagePolicy(maxFocusFronts = MAX_FOCUS_FRONTS): TriagePolicy {
  return { entries: [], maxFocusFronts: Math.max(1, Math.min(MAX_FOCUS_FRONTS, maxFocusFronts)) };
}

export function upsertTriageEntry(
  policy: TriagePolicy,
  entry: Omit<TriageEntry, 'tier'> & { readonly tier: TriageTierInput },
): { readonly policy: TriagePolicy; readonly replacedFocusScopeId?: string } {
  const tier = normalizeTriageTier(entry.tier);
  if (!tier) throw new Error('无效的战略分层档位。');
  const limit = Math.max(1, Math.min(MAX_FOCUS_FRONTS, policy.maxFocusFronts || MAX_FOCUS_FRONTS));
  const nextEntry: TriageEntry = {
    scopeId: entry.scopeId.trim(),
    ...(entry.label ? { label: entry.label.trim() } : {}),
    ...(entry.subjectId ? { subjectId: entry.subjectId.trim() } : {}),
    tier,
    ...(tier === 'capped' && entry.capBoundary ? { capBoundary: entry.capBoundary.trim() } : {}),
    ...(tier === 'parked' && entry.revisitCondition ? { revisitCondition: entry.revisitCondition.trim() } : {}),
    ...(typeof entry.roiScore === 'number' && Number.isFinite(entry.roiScore) ? { roiScore: entry.roiScore } : {}),
    ...(entry.source ? { source: entry.source } : {}),
    updatedAt: entry.updatedAt,
  };
  if (!nextEntry.scopeId) throw new Error('战略分层缺少板块标识。');

  const others = policy.entries.filter((item) => item.scopeId !== nextEntry.scopeId);
  let replacedFocusScopeId: string | undefined;

  if (tier === 'focus') {
    const activeFocus = others
      .filter((item) => item.tier === 'focus')
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    if (activeFocus.length >= limit) {
      const oldest = activeFocus[0]!;
      replacedFocusScopeId = oldest.scopeId;
      const updatedOthers = others.map((item) =>
        item.scopeId === oldest.scopeId ? { ...item, tier: 'core' as const, updatedAt: nextEntry.updatedAt } : item,
      );
      return {
        policy: { entries: [...updatedOthers, nextEntry], maxFocusFronts: limit },
        replacedFocusScopeId,
      };
    }
  }

  return {
    policy: { entries: [...others, nextEntry], maxFocusFronts: limit },
  };
}

export function getStrategicBlankScopeIds(policy: TriagePolicy): ReadonlySet<string> {
  return new Set(policy.entries.filter((e) => isStrategicBlankTier(e.tier)).map((e) => e.scopeId));
}

export function applyTriageToCandidates<T extends TriageCandidate>(
  candidates: readonly T[],
  policy: TriagePolicy,
): TriageApplicationResult<T> {
  const byScope = new Map(policy.entries.map((entry) => [entry.scopeId, entry]));
  const admitted: TriagedCandidate<T>[] = [];
  const suppressed: TriagedCandidate<T>[] = [];
  const blankIds = new Set<string>();

  for (const item of candidates) {
    const entry = item.scopeId ? byScope.get(item.scopeId) : undefined;
    const tier: TriageTier = entry?.tier ?? 'core';
    const baseUrgency = typeof item.schedulingUrgency === 'number' && Number.isFinite(item.schedulingUrgency)
      ? item.schedulingUrgency
      : 1;
    const blank = isStrategicBlankTier(tier);
    const enriched: TriagedCandidate<T> = {
      ...item,
      triageTier: tier,
      roiBucket: toStrategicRoiBucket(tier),
      effectiveUrgency: blank ? 0 : tier === 'focus' ? Math.max(baseUrgency, 1.25) : baseUrgency,
    };
    if (blank) {
      if (item.scopeId) blankIds.add(item.scopeId);
      suppressed.push(enriched);
    } else {
      admitted.push(enriched);
    }
  }

  return {
    admitted,
    suppressed,
    strategicBlankScopeIds: [...blankIds],
  };
}

export function attributeExamLoss(scopeId: string, policy: TriagePolicy): ExamLossAttribution {
  const entry = policy.entries.find((item) => item.scopeId === scopeId);
  const tier: TriageTier = entry?.tier ?? 'core';
  if (isStrategicBlankTier(tier)) {
    const note = tier === 'capped'
      ? (entry?.capBoundary ? `按封顶边界执行（${entry.capBoundary}）` : '已设封顶边界，策略性放行')
      : (entry?.revisitCondition ? `战略挂起，复议条件：${entry.revisitCondition}` : '已战略挂起，不计入追账');
    return {
      scopeId,
      tier,
      attribution: 'planned_concession',
      label: '计划内放行',
      guiltFree: true,
      note,
    };
  }
  return {
    scopeId,
    tier,
    attribution: 'unexpected_gap',
    label: '核心盘失分',
    guiltFree: false,
  };
}

export function proposeStopLossTriage(
  observations: readonly TopicYieldObservation[],
  policy: TriagePolicy,
  arcPhase: CampaignArcPhase,
): StopLossTriageProposal | null {
  const blankSet = getStrategicBlankScopeIds(policy);
  const candidates = observations
    .filter((obs) => !blankSet.has(obs.scopeId))
    .filter((obs) => {
      const lowYield = obs.minutesSpentRecent >= 90 && obs.masteryGainRecent <= 0.05;
      const convergeTrim = arcPhase === 'converge' && obs.examWeight <= 8 && obs.masteryGainRecent < 0.1;
      return lowYield || convergeTrim;
    })
    .sort((a, b) => (a.examWeight - b.examWeight) || (b.minutesSpentRecent - a.minutesSpentRecent));

  const worst = candidates[0];
  if (!worst) return null;
  const suggestedTier = worst.examWeight >= 5 ? 'capped' : 'parked';
  return {
    scopeId: worst.scopeId,
    label: worst.label,
    suggestedTier,
    ...(suggestedTier === 'capped' ? { capBoundary: '只保基础步分，不追压轴深坑' } : {}),
    revisitCondition: arcPhase === 'converge' ? '本次大考结束后复议' : '下阶段学时充裕后复议',
    reason: arcPhase === 'converge'
      ? `已进入考前封坑期，「${worst.label}」分值占比低且近期回报偏低，建议先战略留白。`
      : `「${worst.label}」近期投入 ${worst.minutesSpentRecent} 分钟但收益偏低，建议先止损留白。`,
  };
}
