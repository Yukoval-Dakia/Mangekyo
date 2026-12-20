import {
  hasExactKeys, hasKeys, isBoundedNumber, isNonEmptyString, isSafeInt, isUtcTimestamp,
} from './schema-helpers.ts';

export const longHorizonMpcMethod = 'faculty/long-horizon-mpc@1' as const;

export type TimeSlot = 'morning' | 'afternoon' | 'evening' | 'late_night';
export type MpcBeliefState = 'observed' | 'prior_belief' | 'unknown';
export type MpcTriageTier = 'core' | 'focus' | 'capped' | 'parked';
export type MpcEdgeKind = 'prereq_of' | 'encompasses' | 'confusable' | 'related_to' | 'targets_concept';
export type BanditActionKind =
  | 'micro_practice'
  | 'counterexample_card'
  | 'minefield_block'
  | 'targeted_lesson'
  | 'deep_inquiry'
  | 'wait';
export type BanditFeedback = 'accept' | 'dismiss' | 'undo' | 'neutral';
export type TombstoneReason = 'dismiss' | 'undo' | 'refusal';

export type MpcRollingDayInput = Readonly<{
  readonly day: string;
  readonly active_minutes: number;
  readonly completed_items: number;
  readonly total_items: number;
  readonly skipped_items: number;
  readonly help_events: number;
  readonly late_night: boolean;
  readonly empty_session: boolean;
  readonly time_slot?: TimeSlot | null;
}>;

export type MpcGoalInput = Readonly<{
  readonly goal_id: string;
  readonly title: string;
  readonly deadline_at: string | null;
  readonly target_mastery: number;
  readonly concept_ids: readonly string[];
  readonly priority_weight: number;
  readonly exam_added_or_tightened?: boolean;
}>;

export type MpcConceptInput = Readonly<{
  readonly concept_id: string;
  readonly scope_id: string;
  readonly belief_state: MpcBeliefState;
  readonly mastery_prob: number | null;
  readonly stability_days: number | null;
  readonly retrievability: number | null;
  readonly exam_weight: number;
  readonly est_first_study_hours: number;
  readonly fire_compression_factor: number;
  readonly variant_count: number;
  readonly has_minefield_block: boolean;
  readonly unverified_external_notes: number;
  readonly stubborn_error_count: number;
  readonly triage_tier: MpcTriageTier;
  readonly campaign_enter_days: number | null;
}>;

export type MpcEdgeInput = Readonly<{
  readonly from_id: string;
  readonly to_id: string;
  readonly kind: MpcEdgeKind;
  readonly weight: number;
}>;

export type BanditCandidateInput = Readonly<{
  readonly candidate_id: string;
  readonly action_kind: BanditActionKind;
  readonly target_id: string;
  readonly intent_key: string;
  readonly context_bucket: string;
  readonly cost_minutes: number;
  readonly intrusion_cost: number;
}>;

export type BanditObservationInput = Readonly<{
  readonly action_kind: BanditActionKind;
  readonly target_id: string;
  readonly intent_key: string;
  readonly context_bucket: string;
  readonly lift_delta: number | null;
  readonly feedback: BanditFeedback;
  readonly cost_minutes: number;
  readonly age_days: number;
}>;

export type BanditTombstoneInput = Readonly<{
  readonly tombstone_key: string;
  readonly action_kind: BanditActionKind | '*';
  readonly target_id: string;
  readonly intent_key: string;
  readonly reason: TombstoneReason;
}>;

export type LongHorizonMpcInput = Readonly<{
  readonly as_of: string;
  readonly seed: number;
  readonly horizon_weeks: number;
  readonly rolling_load: Readonly<{
    readonly days: readonly MpcRollingDayInput[];
    readonly inactive_days: number;
    readonly declared_weekly_hours: number | null;
    readonly compressed: boolean;
  }>;
  readonly goals: readonly MpcGoalInput[];
  readonly concepts: readonly MpcConceptInput[];
  readonly edges: readonly MpcEdgeInput[];
  readonly bandit_candidates: readonly BanditCandidateInput[];
  readonly bandit_observations: readonly BanditObservationInput[];
  readonly tombstones: readonly BanditTombstoneInput[];
}>;

export type LongHorizonCapacityResult = Readonly<{
  readonly status: 'observed' | 'unknown';
  readonly reason: 'sufficient_history' | 'insufficient_history';
  readonly observed_active_days: number;
  readonly fatigue_decay_lambda: number;
  readonly fatigue_decay_curve: readonly number[];
  readonly slot_bandwidth: readonly Readonly<{
    readonly slot: TimeSlot;
    readonly status: 'observed' | 'unknown';
    readonly sample_days: number;
    readonly effective_yield: number | null;
    readonly mean_minutes: number | null;
  }>[];
  readonly weekly_hours: readonly Readonly<{
    readonly week_index: number;
    readonly low: number;
    readonly median: number;
    readonly high: number;
    readonly ramp_factor: number;
  }>[];
}>;

export type LongHorizonTrajectoryResult = Readonly<{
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
    readonly current_tier: MpcTriageTier;
  }>[];
  readonly drift_detected: boolean;
  readonly drift_reasons: readonly ('probability_below_threshold' | 'multi_day_gap' | 'deadline_tightened')[];
}>;

export type PrepGapKind = 'graph_island' | 'missing_variants' | 'missing_minefield' | 'unverified_external_notes';
export type LongHorizonPrepRadarResult = Readonly<{
  readonly window_days: readonly [7, 21];
  readonly prep_candidates: readonly Readonly<{
    readonly concept_id: string;
    readonly scope_id: string;
    readonly enter_in_days: number;
    readonly gaps: readonly PrepGapKind[];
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

export type RiskRadiusRow = Readonly<{
  readonly concept_id: string;
  readonly scope_id: string;
  readonly belief_state: MpcBeliefState;
  readonly ppr_radius: number;
  readonly target_error_prob: number;
  readonly exam_weight: number;
  readonly risk_score: number;
  readonly role: 'bottleneck_hub' | 'standard' | 'peripheral_detail';
}>;

export type BanditArmResult = Readonly<{
  readonly candidate_id: string;
  readonly action_kind: BanditActionKind;
  readonly target_id: string;
  readonly intent_key: string;
  readonly context_bucket: string;
  readonly status: 'observed' | 'unknown';
  readonly effective_samples: number;
  readonly posterior_lift_mean: number;
  readonly lift_interval: readonly [number, number];
  readonly intrusion_risk: number;
  readonly thompson_sample: number;
  readonly net_utility: number;
  readonly suppressed_by_tombstone: boolean;
  readonly cooled: boolean;
}>;

export type LongHorizonBanditResult = Readonly<{
  readonly status: 'observed' | 'unknown';
  readonly adaptive_exploration_rate: number;
  readonly cooled_tombstone_count: number;
  readonly arms: readonly BanditArmResult[];
  readonly selected_candidate_id: string | null;
}>;

export type LongHorizonMpcResult = Readonly<{
  readonly method_version: typeof longHorizonMpcMethod;
  readonly as_of: string;
  readonly seed: number;
  readonly mutates_three_state_beliefs: false;
  readonly capacity: LongHorizonCapacityResult;
  readonly trajectories: readonly LongHorizonTrajectoryResult[];
  readonly prep_radar: LongHorizonPrepRadarResult;
  readonly risk_ranking: readonly RiskRadiusRow[];
  readonly bandit: LongHorizonBanditResult;
}>;

const SLOTS = new Set<string>(['morning', 'afternoon', 'evening', 'late_night']);
const BELIEFS = new Set<string>(['observed', 'prior_belief', 'unknown']);
const TIERS = new Set<string>(['core', 'focus', 'capped', 'parked']);
const EDGES = new Set<string>(['prereq_of', 'encompasses', 'confusable', 'related_to', 'targets_concept']);
const ACTIONS = new Set<string>([
  'micro_practice', 'counterexample_card', 'minefield_block', 'targeted_lesson', 'deep_inquiry', 'wait',
]);
const FEEDBACKS = new Set<string>(['accept', 'dismiss', 'undo', 'neutral']);
const TOMB_REASONS = new Set<string>(['dismiss', 'undo', 'refusal']);
const DRIFT_REASONS = new Set<string>(['probability_below_threshold', 'multi_day_gap', 'deadline_tightened']);
const PREP_GAPS = new Set<string>([
  'graph_island', 'missing_variants', 'missing_minefield', 'unverified_external_notes',
]);
const ROLES = new Set<string>(['bottleneck_hub', 'standard', 'peripheral_detail']);

const isInterval = (v: unknown, lo: number, hi: number) =>
  Array.isArray(v) && v.length === 2 && isBoundedNumber(v[0], lo, hi)
  && isBoundedNumber(v[1], lo, hi) && v[0] <= v[1];

function isRollingLoadInput(value: unknown): boolean {
  if (!hasExactKeys(value, ['days', 'inactive_days', 'declared_weekly_hours', 'compressed'])) return false;
  if (!Array.isArray(value.days) || value.days.length > 60) return false;
  if (!isSafeInt(value.inactive_days, 0, 3650) || typeof value.compressed !== 'boolean') return false;
  if (value.declared_weekly_hours !== null && !isBoundedNumber(value.declared_weekly_hours, 0.5, 80)) return false;
  const seenDays = new Set<string>();
  return value.days.every(row => {
    if (!hasKeys(
      row,
      ['day', 'active_minutes', 'completed_items', 'total_items', 'skipped_items',
        'help_events', 'late_night', 'empty_session'],
      ['time_slot'],
    )) return false;
    if (!isNonEmptyString(row.day) || seenDays.has(row.day)) return false;
    seenDays.add(row.day);
    return isBoundedNumber(row.active_minutes, 0, 1440)
      && isSafeInt(row.total_items, 0, 10_000)
      && isSafeInt(row.completed_items, 0, row.total_items)
      && isSafeInt(row.skipped_items, 0, row.total_items)
      && row.completed_items + row.skipped_items <= row.total_items
      && isSafeInt(row.help_events, 0, 10_000)
      && typeof row.late_night === 'boolean'
      && typeof row.empty_session === 'boolean'
      && (row.time_slot === undefined || row.time_slot === null
        || (typeof row.time_slot === 'string' && SLOTS.has(row.time_slot)));
  });
}

function isGoalsInput(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > 16) return false;
  const seen = new Set<string>();
  return value.every(g => {
    if (!hasKeys(g, ['goal_id', 'title', 'deadline_at', 'target_mastery', 'concept_ids', 'priority_weight'],
      ['exam_added_or_tightened'])) return false;
    if (!isNonEmptyString(g.goal_id) || seen.has(g.goal_id) || !isNonEmptyString(g.title)) return false;
    seen.add(g.goal_id);
    if (g.deadline_at !== null && !isUtcTimestamp(g.deadline_at)) return false;
    if (!isBoundedNumber(g.target_mastery, 0.05, 1) || !isBoundedNumber(g.priority_weight, 0.01, 10)) return false;
    if (!Array.isArray(g.concept_ids) || g.concept_ids.length > 128 || !g.concept_ids.every(isNonEmptyString)) {
      return false;
    }
    return g.exam_added_or_tightened === undefined || typeof g.exam_added_or_tightened === 'boolean';
  });
}

function isConceptsInput(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > 256) return false;
  const seen = new Set<string>();
  return value.every(c => {
    if (!hasExactKeys(c, [
      'concept_id', 'scope_id', 'belief_state', 'mastery_prob', 'stability_days',
      'retrievability', 'exam_weight', 'est_first_study_hours', 'fire_compression_factor',
      'variant_count', 'has_minefield_block', 'unverified_external_notes',
      'stubborn_error_count', 'triage_tier', 'campaign_enter_days',
    ])) return false;
    if (!isNonEmptyString(c.concept_id) || seen.has(c.concept_id) || !isNonEmptyString(c.scope_id)) return false;
    seen.add(c.concept_id);
    if (typeof c.belief_state !== 'string' || !BELIEFS.has(c.belief_state)) return false;
    if (c.belief_state === 'unknown' && c.mastery_prob !== null) return false;
    if (c.belief_state !== 'unknown' && c.mastery_prob === null) return false;
    if (c.mastery_prob !== null && !isBoundedNumber(c.mastery_prob, 0, 1)) return false;
    if (c.stability_days !== null && !isBoundedNumber(c.stability_days, 0.1, 3650)) return false;
    if (c.retrievability !== null && !isBoundedNumber(c.retrievability, 0, 1)) return false;
    if (!isBoundedNumber(c.exam_weight, 0, 10) || !isBoundedNumber(c.est_first_study_hours, 0.1, 40)) return false;
    if (!isBoundedNumber(c.fire_compression_factor, 0.25, 1)) return false;
    if (!isSafeInt(c.variant_count, 0, 10_000) || typeof c.has_minefield_block !== 'boolean') return false;
    if (!isSafeInt(c.unverified_external_notes, 0, 10_000) || !isSafeInt(c.stubborn_error_count, 0, 10_000)) {
      return false;
    }
    if (typeof c.triage_tier !== 'string' || !TIERS.has(c.triage_tier)) return false;
    return c.campaign_enter_days === null || isSafeInt(c.campaign_enter_days, 0, 90);
  });
}

function isEdgesInput(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 1024 && value.every(e =>
    hasExactKeys(e, ['from_id', 'to_id', 'kind', 'weight'])
    && isNonEmptyString(e.from_id) && isNonEmptyString(e.to_id)
    && typeof e.kind === 'string' && EDGES.has(e.kind)
    && isBoundedNumber(e.weight, 0.01, 1),
  );
}

function isBanditInputs(candidates: unknown, observations: unknown, tombstones: unknown): boolean {
  if (!Array.isArray(candidates) || candidates.length > 32) return false;
  if (!Array.isArray(observations) || observations.length > 256) return false;
  if (!Array.isArray(tombstones) || tombstones.length > 256) return false;
  const seen = new Set<string>();
  const okC = candidates.every(c => {
    if (!hasExactKeys(c, [
      'candidate_id', 'action_kind', 'target_id', 'intent_key', 'context_bucket', 'cost_minutes', 'intrusion_cost',
    ])) return false;
    if (!isNonEmptyString(c.candidate_id) || seen.has(c.candidate_id)) return false;
    seen.add(c.candidate_id);
    return typeof c.action_kind === 'string' && ACTIONS.has(c.action_kind)
      && isNonEmptyString(c.target_id) && isNonEmptyString(c.intent_key) && isNonEmptyString(c.context_bucket)
      && isBoundedNumber(c.cost_minutes, 0, 180) && isBoundedNumber(c.intrusion_cost, 0, 1);
  });
  const okO = observations.every(o =>
    hasExactKeys(o, [
      'action_kind', 'target_id', 'intent_key', 'context_bucket', 'lift_delta', 'feedback', 'cost_minutes', 'age_days',
    ])
    && typeof o.action_kind === 'string' && ACTIONS.has(o.action_kind)
    && typeof o.feedback === 'string' && FEEDBACKS.has(o.feedback)
    && isNonEmptyString(o.target_id) && isNonEmptyString(o.intent_key) && isNonEmptyString(o.context_bucket)
    && (o.lift_delta === null || isBoundedNumber(o.lift_delta, -1, 1))
    && isBoundedNumber(o.cost_minutes, 0, 180) && isBoundedNumber(o.age_days, 0, 3650),
  );
  const okT = tombstones.every(t =>
    hasExactKeys(t, ['tombstone_key', 'action_kind', 'target_id', 'intent_key', 'reason'])
    && isNonEmptyString(t.tombstone_key) && isNonEmptyString(t.target_id) && isNonEmptyString(t.intent_key)
    && typeof t.action_kind === 'string' && (t.action_kind === '*' || ACTIONS.has(t.action_kind))
    && typeof t.reason === 'string' && TOMB_REASONS.has(t.reason),
  );
  return okC && okO && okT;
}

export function isLongHorizonMpcInput(value: unknown): value is LongHorizonMpcInput {
  if (!hasExactKeys(value, [
    'as_of', 'seed', 'horizon_weeks', 'rolling_load', 'goals',
    'concepts', 'edges', 'bandit_candidates', 'bandit_observations', 'tombstones',
  ])) return false;
  return isUtcTimestamp(value.as_of)
    && isSafeInt(value.seed, 0, Number.MAX_SAFE_INTEGER)
    && isSafeInt(value.horizon_weeks, 1, 12)
    && isRollingLoadInput(value.rolling_load)
    && isGoalsInput(value.goals)
    && isConceptsInput(value.concepts)
    && isEdgesInput(value.edges)
    && isBanditInputs(value.bandit_candidates, value.bandit_observations, value.tombstones);
}

function isCapacityResult(value: unknown, horizonWeeks: number): boolean {
  if (!hasExactKeys(value, [
    'status', 'reason', 'observed_active_days', 'fatigue_decay_lambda',
    'fatigue_decay_curve', 'slot_bandwidth', 'weekly_hours',
  ])) return false;
  if (value.status !== 'observed' && value.status !== 'unknown') return false;
  if (value.reason !== 'sufficient_history' && value.reason !== 'insufficient_history') return false;
  if (!isSafeInt(value.observed_active_days, 0, 60) || !isBoundedNumber(value.fatigue_decay_lambda, 0, 1)) return false;
  if (!Array.isArray(value.fatigue_decay_curve) || value.fatigue_decay_curve.length !== 7
    || !value.fatigue_decay_curve.every(v => isBoundedNumber(v, 0, 1))) return false;
  if (!Array.isArray(value.slot_bandwidth) || value.slot_bandwidth.length !== 4
    || !value.slot_bandwidth.every(s =>
      hasExactKeys(s, ['slot', 'status', 'sample_days', 'effective_yield', 'mean_minutes'])
      && typeof s.slot === 'string' && SLOTS.has(s.slot)
      && (s.status === 'observed' || s.status === 'unknown')
      && isSafeInt(s.sample_days, 0, 60)
      && (s.effective_yield === null || isBoundedNumber(s.effective_yield, 0, 1))
      && (s.mean_minutes === null || isBoundedNumber(s.mean_minutes, 0, 1440)),
    )) return false;
  return Array.isArray(value.weekly_hours) && value.weekly_hours.length === horizonWeeks
    && value.weekly_hours.every((w, i) =>
      hasExactKeys(w, ['week_index', 'low', 'median', 'high', 'ramp_factor'])
      && w.week_index === i + 1
      && isBoundedNumber(w.low, 0, 200) && isBoundedNumber(w.median, w.low, 200)
      && isBoundedNumber(w.high, w.median, 200) && isBoundedNumber(w.ramp_factor, 0.1, 1.5),
    );
}

function isTrajectoriesResult(
  value: unknown,
  expectedCount: number,
  allowedGoals?: ReadonlySet<string>,
  allowedConcepts?: ReadonlySet<string>,
  allowedScopes?: ReadonlySet<string>,
): boolean {
  if (!Array.isArray(value) || value.length !== expectedCount) return false;
  const seenGoals = new Set<string>();
  return value.every(t => {
    if (!hasExactKeys(t, [
      'goal_id', 'status', 'p_on_track', 'p_on_track_interval', 'required_effective_hours',
      'available_effective_hours_median', 'capacity_shortfall_hours', 'spacing_span_days',
      'latest_safe_start_at', 'critical_path_concept_ids', 'tradeoff_sensitivity',
      'drift_detected', 'drift_reasons',
    ])) return false;
    if (!isNonEmptyString(t.goal_id) || seenGoals.has(t.goal_id)) return false;
    if (allowedGoals && !allowedGoals.has(t.goal_id)) return false;
    seenGoals.add(t.goal_id);
    if ((t.status !== 'observed' && t.status !== 'unknown')
      || (t.status === 'unknown' ? t.p_on_track !== null : !isBoundedNumber(t.p_on_track, 0, 1))
      || !isInterval(t.p_on_track_interval, 0, 1)
      || !isBoundedNumber(t.required_effective_hours, 0, 10_000)
      || !isBoundedNumber(t.available_effective_hours_median, 0, 10_000)
      || !isBoundedNumber(t.capacity_shortfall_hours, 0, 10_000)
      || !isSafeInt(t.spacing_span_days, 1, 60)
      || (t.latest_safe_start_at !== null && !isNonEmptyString(t.latest_safe_start_at))) return false;
    if (!Array.isArray(t.critical_path_concept_ids)) return false;
    const seenCrit = new Set<string>();
    for (const cid of t.critical_path_concept_ids) {
      if (!isNonEmptyString(cid) || seenCrit.has(cid)) return false;
      if (allowedConcepts && !allowedConcepts.has(cid)) return false;
      seenCrit.add(cid);
    }
    if (!Array.isArray(t.tradeoff_sensitivity)) return false;
    const seenScopes = new Set<string>();
    for (const tr of t.tradeoff_sensitivity) {
      if (!hasExactKeys(tr, ['scope_id', 'hours_freed', 'delta_p_on_track', 'current_tier'])) return false;
      if (!isNonEmptyString(tr.scope_id) || seenScopes.has(tr.scope_id)) return false;
      if (allowedScopes && !allowedScopes.has(tr.scope_id)) return false;
      seenScopes.add(tr.scope_id);
      if (!isBoundedNumber(tr.hours_freed, 0, 10_000) || !isBoundedNumber(tr.delta_p_on_track, 0, 1)
        || typeof tr.current_tier !== 'string' || !TIERS.has(tr.current_tier)) return false;
    }
    return typeof t.drift_detected === 'boolean'
      && Array.isArray(t.drift_reasons)
      && t.drift_reasons.every(r => typeof r === 'string' && DRIFT_REASONS.has(r));
  });
}

function isPrepRadarResult(value: unknown, conceptScopes?: ReadonlyMap<string, string>): boolean {
  if (!hasExactKeys(value, ['window_days', 'prep_candidates', 'wait_transfer_probes'])) return false;
  if (!Array.isArray(value.window_days) || value.window_days[0] !== 7 || value.window_days[1] !== 21) return false;
  const seenPrep = new Set<string>();
  if (!Array.isArray(value.prep_candidates) || !value.prep_candidates.every(p => {
    if (!hasExactKeys(p, [
      'concept_id', 'scope_id', 'enter_in_days', 'gaps', 'autonomy_color', 'delivery_mode', 'priority_score',
    ])) return false;
    if (!isNonEmptyString(p.concept_id) || !isNonEmptyString(p.scope_id) || seenPrep.has(p.concept_id)) return false;
    if (conceptScopes && conceptScopes.get(p.concept_id) !== p.scope_id) return false;
    seenPrep.add(p.concept_id);
    return isSafeInt(p.enter_in_days, 7, 21)
      && Array.isArray(p.gaps) && p.gaps.length > 0 && p.gaps.every(g => typeof g === 'string' && PREP_GAPS.has(g))
      && p.autonomy_color === 'green'
      && (p.delivery_mode === 'prepared' || p.delivery_mode === 'contextual_ready')
      && isBoundedNumber(p.priority_score, 0, 100);
  })) return false;
  const seenWait = new Set<string>();
  return Array.isArray(value.wait_transfer_probes) && value.wait_transfer_probes.every(w => {
    if (!hasExactKeys(w, [
      'concept_id', 'scope_id', 'stubborn_error_count', 'probe_delays_days',
      'inquiry_kind', 'dedup_key', 'action',
    ])) return false;
    if (!isNonEmptyString(w.concept_id) || !isNonEmptyString(w.scope_id) || seenWait.has(w.concept_id)) return false;
    if (conceptScopes && conceptScopes.get(w.concept_id) !== w.scope_id) return false;
    seenWait.add(w.concept_id);
    return isSafeInt(w.stubborn_error_count, 2, 10_000)
      && Array.isArray(w.probe_delays_days) && w.probe_delays_days[0] === 7 && w.probe_delays_days[1] === 14
      && w.inquiry_kind === 'investigate_repeatedly_failing_concept'
      && isNonEmptyString(w.dedup_key) && w.action === 'wait';
  });
}

function isRiskRankingResult(
  value: unknown,
  expectedCount: number,
  conceptScopes?: ReadonlyMap<string, string>,
): boolean {
  if (!Array.isArray(value) || value.length !== expectedCount) return false;
  const seen = new Set<string>();
  return value.every(r => {
    if (!hasExactKeys(r, [
      'concept_id', 'scope_id', 'belief_state', 'ppr_radius', 'target_error_prob', 'exam_weight', 'risk_score', 'role',
    ])) return false;
    if (!isNonEmptyString(r.concept_id) || !isNonEmptyString(r.scope_id) || seen.has(r.concept_id)) return false;
    if (conceptScopes && conceptScopes.get(r.concept_id) !== r.scope_id) return false;
    seen.add(r.concept_id);
    return typeof r.belief_state === 'string' && BELIEFS.has(r.belief_state)
      && isBoundedNumber(r.ppr_radius, 0.5, 50) && isBoundedNumber(r.target_error_prob, 0, 1)
      && isBoundedNumber(r.exam_weight, 0, 10) && isBoundedNumber(r.risk_score, 0, 1000)
      && typeof r.role === 'string' && ROLES.has(r.role);
  });
}

function isBanditResult(
  value: unknown,
  expectedCount: number,
  candidatesById?: ReadonlyMap<string, BanditCandidateInput>,
): boolean {
  if (!hasExactKeys(value, [
    'status', 'adaptive_exploration_rate', 'cooled_tombstone_count', 'arms', 'selected_candidate_id',
  ])) return false;
  if (value.status !== 'observed' && value.status !== 'unknown') return false;
  if (!isBoundedNumber(value.adaptive_exploration_rate, 0, 1)
    || !isSafeInt(value.cooled_tombstone_count, 0, expectedCount)) return false;
  if (value.selected_candidate_id !== null && !isNonEmptyString(value.selected_candidate_id)) return false;
  if (!Array.isArray(value.arms) || value.arms.length !== expectedCount) return false;
  const seen = new Set<string>();
  const eligibleIds = new Set<string>();
  const okArms = value.arms.every(a => {
    if (!hasExactKeys(a, [
      'candidate_id', 'action_kind', 'target_id', 'intent_key', 'context_bucket', 'status',
      'effective_samples', 'posterior_lift_mean', 'lift_interval', 'intrusion_risk',
      'thompson_sample', 'net_utility', 'suppressed_by_tombstone', 'cooled',
    ])) return false;
    if (!isNonEmptyString(a.candidate_id) || seen.has(a.candidate_id)) return false;
    seen.add(a.candidate_id);
    if (typeof a.action_kind !== 'string' || !ACTIONS.has(a.action_kind)) return false;
    if (!isNonEmptyString(a.target_id) || !isNonEmptyString(a.intent_key)
      || !isNonEmptyString(a.context_bucket)) return false;
    if (candidatesById) {
      const cand = candidatesById.get(a.candidate_id);
      if (!cand || cand.action_kind !== a.action_kind || cand.target_id !== a.target_id
        || cand.intent_key !== a.intent_key || cand.context_bucket !== a.context_bucket) return false;
    }
    if ((a.status !== 'observed' && a.status !== 'unknown')
      || !isBoundedNumber(a.effective_samples, 0, 10_000)
      || !isBoundedNumber(a.posterior_lift_mean, -1, 1)
      || !isInterval(a.lift_interval, -1, 1)
      || !isBoundedNumber(a.intrusion_risk, 0, 1)
      || !isBoundedNumber(a.thompson_sample, -20, 20)
      || !isBoundedNumber(a.net_utility, -1000, 20)
      || typeof a.suppressed_by_tombstone !== 'boolean'
      || typeof a.cooled !== 'boolean') return false;
    if (!a.suppressed_by_tombstone) eligibleIds.add(a.candidate_id);
    return true;
  });
  if (!okArms) return false;
  return value.selected_candidate_id === null || eligibleIds.has(value.selected_candidate_id);
}

export function isLongHorizonMpcResult(value: unknown, input?: LongHorizonMpcInput): value is LongHorizonMpcResult {
  if (!hasExactKeys(value, [
    'method_version', 'as_of', 'seed', 'mutates_three_state_beliefs',
    'capacity', 'trajectories', 'prep_radar', 'risk_ranking', 'bandit',
  ])) return false;
  if (value.method_version !== longHorizonMpcMethod || value.mutates_three_state_beliefs !== false) return false;
  if (!isUtcTimestamp(value.as_of) || !isSafeInt(value.seed, 0, Number.MAX_SAFE_INTEGER)) return false;
  if (input && (value.as_of !== input.as_of || value.seed !== input.seed)) return false;
  const capWeeks = input?.horizon_weeks
    ?? (value.capacity as { weekly_hours?: unknown[] })?.weekly_hours?.length ?? 0;
  const goalCount = input?.goals.length
    ?? (Array.isArray(value.trajectories) ? value.trajectories.length : 0);
  const conceptCount = input?.concepts.length
    ?? (Array.isArray(value.risk_ranking) ? value.risk_ranking.length : 0);
  const armCount = input?.bandit_candidates.length
    ?? (value.bandit as { arms?: unknown[] })?.arms?.length ?? 0;
  const allowedGoals = input ? new Set(input.goals.map(g => g.goal_id)) : undefined;
  const conceptScopes = input ? new Map(input.concepts.map(c => [c.concept_id, c.scope_id])) : undefined;
  const allowedConcepts = conceptScopes ? new Set(conceptScopes.keys()) : undefined;
  const allowedScopes = conceptScopes ? new Set(conceptScopes.values()) : undefined;
  const candidatesById = input ? new Map(input.bandit_candidates.map(c => [c.candidate_id, c])) : undefined;
  return isCapacityResult(value.capacity, capWeeks)
    && isTrajectoriesResult(value.trajectories, goalCount, allowedGoals, allowedConcepts, allowedScopes)
    && isPrepRadarResult(value.prep_radar, conceptScopes)
    && isRiskRankingResult(value.risk_ranking, conceptCount, conceptScopes)
    && isBanditResult(value.bandit, armCount, candidatesById);
}
