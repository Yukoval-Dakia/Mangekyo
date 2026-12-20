import type { TriagePolicy } from './triage-policy.ts';
import { getStrategicBlankScopeIds } from './triage-policy.ts';

export const confirmAlignmentDecisionCommand = 'plan.confirmAlignmentDecision' as const;
export const LONG_HORIZON_DRIFT_THRESHOLD = 0.65;
export const LONG_HORIZON_GAP_THRESHOLD_DAYS = 4;
export const MAX_FOREGROUND_NEXT_STEPS = 2;

export type HorizonCapacitySnapshot = Readonly<{
  readonly status: 'observed' | 'unknown';
  readonly observed_active_days: number;
  readonly weekly_hours: readonly Readonly<{
    readonly week_index: number;
    readonly low: number;
    readonly median: number;
    readonly high: number;
    readonly ramp_factor: number;
  }>[];
}>;

export type HorizonTrajectorySnapshot = Readonly<{
  readonly goal_id: string;
  readonly status: 'observed' | 'unknown';
  readonly p_on_track: number | null;
  readonly p_on_track_interval: readonly [number, number];
  readonly required_effective_hours: number;
  readonly available_effective_hours_median: number;
  readonly capacity_shortfall_hours: number;
  readonly spacing_span_days: number;
  readonly latest_safe_start_at: string | null;
  readonly critical_path_concept_ids: readonly string[];
  readonly tradeoff_sensitivity: readonly Readonly<{
    readonly scope_id: string;
    readonly hours_freed: number;
    readonly delta_p_on_track: number;
    readonly current_tier: 'core' | 'focus' | 'capped' | 'parked';
  }>[];
  readonly drift_detected: boolean;
  readonly drift_reasons: readonly ('probability_below_threshold' | 'multi_day_gap' | 'deadline_tightened')[];
}>;

export type HorizonRiskSnapshot = Readonly<{
  readonly concept_id: string;
  readonly scope_id: string;
  readonly belief_state: 'observed' | 'prior_belief' | 'unknown';
  readonly ppr_radius: number;
  readonly target_error_prob: number;
  readonly exam_weight: number;
  readonly risk_score: number;
  readonly role: 'bottleneck_hub' | 'standard' | 'peripheral_detail';
}>;

export type HorizonBanditArmSnapshot = Readonly<{
  readonly candidate_id: string;
  readonly action_kind:
    | 'micro_practice' | 'counterexample_card' | 'minefield_block'
    | 'targeted_lesson' | 'deep_inquiry' | 'wait';
  readonly target_id: string;
  readonly intent_key: string;
  readonly context_bucket: string;
  readonly status: 'observed' | 'unknown';
  readonly posterior_lift_mean: number;
  readonly lift_interval: readonly [number, number];
  readonly intrusion_risk: number;
  readonly net_utility: number;
  readonly suppressed_by_tombstone: boolean;
  readonly cooled: boolean;
}>;

export type HorizonPrepRadarSnapshot = Readonly<{
  readonly window_days: readonly [7, 21];
  readonly prep_candidates: readonly Readonly<{
    readonly concept_id: string;
    readonly scope_id: string;
    readonly enter_in_days: number;
    readonly gaps: readonly ('graph_island' | 'missing_variants' | 'missing_minefield' | 'unverified_external_notes')[];
    readonly autonomy_color: 'green';
    readonly delivery_mode: 'prepared' | 'contextual_ready';
    readonly priority_score: number;
  }>[];
  readonly wait_transfer_probes: readonly Readonly<{
    readonly concept_id: string;
    readonly scope_id: string;
    readonly stubborn_error_count: number;
    readonly probe_delays_days: readonly [7, 14];
    readonly inquiry_kind: 'investigate_repeatedly_failing_concept';
    readonly dedup_key: string;
    readonly action: 'wait';
  }>[];
}>;

export type ForegroundNextStep = Readonly<{
  readonly conceptId: string;
  readonly scopeId: string;
  readonly title: string;
  readonly actionKind: HorizonBanditArmSnapshot['action_kind'];
  readonly role: HorizonRiskSnapshot['role'];
  readonly riskScore: number;
  readonly beliefState: HorizonRiskSnapshot['belief_state'];
  readonly estimatedMinutes: number;
  readonly note: string;
}>;

export type ZeroGuiltHorizonProjection = Readonly<{
  readonly asOf: string;
  readonly rescheduleMode: 'silent_smooth' | 'accelerated' | 'steady';
  readonly guiltFree: true;
  readonly overdueCount: 0;
  readonly overdueBadges: readonly [];
  readonly inactiveDays: number;
  readonly quietReweightSummary: string;
  readonly nextSteps: readonly ForegroundNextStep[];
}>;

export type DriftAlignmentOptionMutation =
  | Readonly<{
      readonly kind: 'triage_peripheral';
      readonly scopeId: string;
      readonly suggestedTier: 'capped' | 'parked';
      readonly label: string;
      readonly capBoundary?: string;
      readonly revisitCondition: string;
    }>
  | Readonly<{
      readonly kind: 'rebalance_weekly_cap';
      readonly weeklyAvailableHours: number;
      readonly phase: 'converge' | 'integrate';
    }>
  | Readonly<{
      readonly kind: 'adjust_goal_horizon';
      readonly goalId: string;
      readonly targetStatus: 'paused' | 'active';
    }>;

export type DriftAlignmentOption = Readonly<{
  readonly optionId: string;
  readonly label: string;
  readonly consequence: string;
  readonly projectedOnTrackProbability: number | null;
  readonly hoursDelta: number;
  readonly autonomyColor: 'red';
  readonly autonomyLevel: 3;
  readonly requiresExplicitConfirmation: true;
  readonly mutation: DriftAlignmentOptionMutation;
}>;

export type RedLightDriftAlignmentBrief = Readonly<{
  readonly briefId: string;
  readonly goalId: string;
  readonly goalTitle: string;
  readonly autonomyColor: 'red';
  readonly autonomyLevel: 3;
  readonly estimatedDecisionSeconds: 10;
  readonly requiresExplicitConfirmation: true;
  readonly driftReasons: readonly ('probability_below_threshold' | 'multi_day_gap' | 'deadline_tightened')[];
  readonly currentOnTrackProbability: number;
  readonly shortfallHours: number;
  readonly headline: string;
  readonly summary: string;
  readonly options: readonly DriftAlignmentOption[];
}>;

export type GreenLightPrepProjection = Readonly<{
  readonly autonomyColor: 'green';
  readonly autonomyLevel: 1;
  readonly interruptive: false;
  readonly preparedCandidates: readonly Readonly<{
    readonly conceptId: string;
    readonly scopeId: string;
    readonly enterInDays: number;
    readonly gaps: readonly string[];
    readonly deliveryMode: 'prepared' | 'contextual_ready';
    readonly priorityScore: number;
  }>[];
  readonly waitTransferInquiries: readonly Readonly<{
    readonly dedupKey: string;
    readonly kind: 'investigate_repeatedly_failing_concept';
    readonly conceptId: string;
    readonly scopeId: string;
    readonly probeDelaysDays: readonly [7, 14];
    readonly action: 'wait';
  }>[];
}>;

export function projectZeroGuiltHorizon(input: Readonly<{
  readonly asOf: string;
  readonly inactiveDays: number;
  readonly compressed: boolean;
  readonly triagePolicy: TriagePolicy;
  readonly riskRanking: readonly HorizonRiskSnapshot[];
  readonly banditArms: readonly HorizonBanditArmSnapshot[];
  readonly conceptTitles?: ReadonlyMap<string, string>;
  readonly earlyMasteryCompleted?: boolean;
}>): ZeroGuiltHorizonProjection {
  const blankScopes = getStrategicBlankScopeIds(input.triagePolicy);
  const rescheduleMode: ZeroGuiltHorizonProjection['rescheduleMode'] =
    input.inactiveDays >= 3 || input.compressed
      ? 'silent_smooth'
      : input.earlyMasteryCompleted === true
        ? 'accelerated'
        : 'steady';

  const bestArmByTarget = new Map<string, HorizonBanditArmSnapshot>();
  for (const arm of input.banditArms) {
    if (arm.suppressed_by_tombstone) continue;
    const prev = bestArmByTarget.get(arm.target_id);
    if (!prev || arm.net_utility > prev.net_utility) bestArmByTarget.set(arm.target_id, arm);
  }
  const activeNonBlank = input.riskRanking.filter(r => !blankScopes.has(r.scope_id));
  const picked: ForegroundNextStep[] = [];
  for (const row of activeNonBlank) {
    if (picked.length >= MAX_FOREGROUND_NEXT_STEPS) break;
    const arm = bestArmByTarget.get(row.concept_id);
    const hasBlockedOnly = !arm && input.banditArms.some(
      a => a.target_id === row.concept_id && a.suppressed_by_tombstone,
    );
    if (hasBlockedOnly) continue;
    const actionKind = arm?.action_kind ?? (rescheduleMode === 'silent_smooth' ? 'micro_practice' : 'wait');
    const estMinutes = rescheduleMode === 'silent_smooth' ? 8 : actionKind === 'wait' ? 0 : 12;
    const title = input.conceptTitles?.get(row.concept_id) ?? row.concept_id;
    const note = rescheduleMode === 'silent_smooth'
      ? '已按当前节奏静默重排窗口，先轻步稳住手感即可。'
      : row.role === 'bottleneck_hub'
        ? '优先稳住串联多处后续知识的关键枢纽点。'
        : '按当前窗口自然推进即可。';
    picked.push({
      conceptId: row.concept_id,
      scopeId: row.scope_id,
      title,
      actionKind,
      role: row.role,
      riskScore: row.risk_score,
      beliefState: row.belief_state,
      estimatedMinutes: estMinutes,
      note,
    });
  }

  const quietReweightSummary = rescheduleMode === 'silent_smooth'
    ? '后台已按当前实际带宽平滑重排窗口，只保留眼前最顺手的 1–2 步，不记旧账。'
    : rescheduleMode === 'accelerated'
      ? '前序目标已提前稳住，窗口已平滑衔接下一阶段核心点。'
      : '航线平稳，按当前最合理的 1–2 步推进即可。';

  return {
    asOf: input.asOf,
    rescheduleMode,
    guiltFree: true,
    overdueCount: 0,
    overdueBadges: [],
    inactiveDays: input.inactiveDays,
    quietReweightSummary,
    nextSteps: picked,
  };
}

export function buildDriftAlignmentBrief(input: Readonly<{
  readonly asOf: string;
  readonly inactiveDays: number;
  readonly capacity: HorizonCapacitySnapshot;
  readonly trajectories: readonly HorizonTrajectorySnapshot[];
  readonly goalTitles: ReadonlyMap<string, string>;
  readonly scopeLabels?: ReadonlyMap<string, string>;
  readonly decidedBriefIds: ReadonlySet<string>;
}>): RedLightDriftAlignmentBrief | null {
  const drifted = input.trajectories.find(
    t => t.status === 'observed' && t.drift_detected && t.p_on_track !== null,
  );
  if (!drifted || drifted.p_on_track === null) return null;

  const dayKey = input.asOf.slice(0, 10);
  const briefId = `drift:${drifted.goal_id}:${dayKey}`;
  if (input.decidedBriefIds.has(briefId)) return null;

  const goalTitle = input.goalTitles.get(drifted.goal_id) ?? drifted.goal_id;
  const options: DriftAlignmentOption[] = [];
  const topTradeoff = drifted.tradeoff_sensitivity[0];
  if (topTradeoff) {
    const label = input.scopeLabels?.get(topTradeoff.scope_id) ?? topTradeoff.scope_id;
    const afterProb = Math.min(0.99, Number((drifted.p_on_track + topTradeoff.delta_p_on_track).toFixed(4)));
    const suggestedTier = topTradeoff.hours_freed >= 3 ? 'parked' : 'capped';
    options.push({
      optionId: 'triage_peripheral',
      label: `战略留白「${label}」，保核心枢纽`,
      consequence: `可腾出约 ${topTradeoff.hours_freed.toFixed(1)} 小时，预计达成率抬升至 `
        + `${Math.round(afterProb * 100)}%，本轮后自动复议。`,
      projectedOnTrackProbability: afterProb,
      hoursDelta: Number((-topTradeoff.hours_freed).toFixed(2)),
      autonomyColor: 'red',
      autonomyLevel: 3,
      requiresExplicitConfirmation: true,
      mutation: {
        kind: 'triage_peripheral',
        scopeId: topTradeoff.scope_id,
        suggestedTier,
        label,
        ...(suggestedTier === 'capped' ? { capBoundary: '仅保基础步分，暂不深挖压轴' } : {}),
        revisitCondition: '本阶段节点结束或周学时恢复后复议',
      },
    });
  }

  const week1 = input.capacity.weekly_hours[0];
  const realisticHours = Math.max(2, Math.round((week1?.median ?? 6) * 10) / 10);
  const boostedHours = Math.max(realisticHours + 1.5, Math.round((week1?.high ?? 8) * 10) / 10);
  options.push({
    optionId: 'rebalance_weekly_cap',
    label: `保留全部范围，按每周 ${boostedHours} 小时收敛推进`,
    consequence: `不放弃任何模块，但未来几周需接近当前上限（约 ${boostedHours} 小时/周）并转入收敛节奏。`,
    projectedOnTrackProbability: Math.min(0.92, Number((drifted.p_on_track + 0.14).toFixed(4))),
    hoursDelta: Number((boostedHours - realisticHours).toFixed(2)),
    autonomyColor: 'red',
    autonomyLevel: 3,
    requiresExplicitConfirmation: true,
    mutation: {
      kind: 'rebalance_weekly_cap',
      weeklyAvailableHours: boostedHours,
      phase: 'converge',
    },
  });

  options.push({
    optionId: 'adjust_goal_horizon',
    label: `暂缓「${goalTitle}」当前目标节奏，先稳住现有底盘`,
    consequence: '将正式目标状态显式调整为暂停，后续仅保核心掌握不追赶原截止线，随时可恢复。',
    projectedOnTrackProbability: null,
    hoursDelta: Number((-drifted.capacity_shortfall_hours).toFixed(2)),
    autonomyColor: 'red',
    autonomyLevel: 3,
    requiresExplicitConfirmation: true,
    mutation: {
      kind: 'adjust_goal_horizon',
      goalId: drifted.goal_id,
      targetStatus: 'paused',
    },
  });

  const reasonSummary = drifted.drift_reasons.includes('multi_day_gap')
    ? `近 ${input.inactiveDays} 天节奏中断后，按真实带宽估算达成率约 ${Math.round(drifted.p_on_track * 100)}%。`
    : drifted.drift_reasons.includes('deadline_tightened')
      ? `新增/收紧考期后，有效学时存在约 ${drifted.capacity_shortfall_hours.toFixed(1)} 小时缺口。`
      : `多周前向仿真显示当前目标达成率约 ${Math.round(drifted.p_on_track * 100)}%，低于安全线。`;

  return {
    briefId,
    goalId: drifted.goal_id,
    goalTitle,
    autonomyColor: 'red',
    autonomyLevel: 3,
    estimatedDecisionSeconds: 10,
    requiresExplicitConfirmation: true,
    driftReasons: drifted.drift_reasons,
    currentOnTrackProbability: drifted.p_on_track,
    shortfallHours: drifted.capacity_shortfall_hours,
    headline: `10 秒航线对齐 · 「${goalTitle}」`,
    summary: `${reasonSummary}请拍板一个方向，未确认前不会修改你的目标或战略分层。`,
    options: options.slice(0, 3),
  };
}

export function projectGreenLightPrep(radar: HorizonPrepRadarSnapshot): GreenLightPrepProjection {
  return {
    autonomyColor: 'green',
    autonomyLevel: 1,
    interruptive: false,
    preparedCandidates: radar.prep_candidates.map(c => ({
      conceptId: c.concept_id,
      scopeId: c.scope_id,
      enterInDays: c.enter_in_days,
      gaps: c.gaps,
      deliveryMode: c.delivery_mode,
      priorityScore: c.priority_score,
    })),
    waitTransferInquiries: radar.wait_transfer_probes.map(w => ({
      dedupKey: w.dedup_key,
      kind: w.inquiry_kind,
      conceptId: w.concept_id,
      scopeId: w.scope_id,
      probeDelaysDays: w.probe_delays_days,
      action: w.action,
    })),
  };
}
