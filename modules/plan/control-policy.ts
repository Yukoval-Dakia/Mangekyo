/**
 * 3-Lane Lexicographic Controller + 4-Quadrant Non-Drilling Routing + Dual-Phase Interference + Zero-Magic-Number stoppingLine.
 * Pure domain projection consuming `cognition@6.1` outputs (`beliefs_v2`, `ranked_probes`, `stopping_signal`, `anomalies`).
 */
import type {
  CognitionAnomaly,
  CognitionBeliefSummary,
  CognitionControlState,
  CognitionEnvPolicy,
  CognitionOutput,
  CognitionRankedProbe,
  CognitionStoppingSignal,
} from '@mangekyo/module-learner/facts/retention';

export const TAU_PROBE_SQ = 0.65;

export type ControlLane = 'due_urgent' | 'high_uncertainty' | 'fire_maintenance';

export type LatentQuadrant =
  | 'mastered_stable'
  | 'mastered_fading'
  | 'cramming_illusion'
  | 'fragile_unformed'
  | 'uncalibrated';

export type InterferencePhase = 'encoding_stagger' | 'retrieval_contrast' | 'clear';

export type NonDrillingRoute = {
  readonly kcId: string;
  readonly lane: ControlLane;
  readonly quadrant: LatentQuadrant;
  readonly action: NonNullable<CognitionEnvPolicy['action']>;
  readonly localScale: CognitionEnvPolicy['local_scale'];
  readonly explanationDepth?: CognitionEnvPolicy['explanation_depth'];
  readonly representationShift: boolean;
  readonly interferencePhase: InterferencePhase;
  readonly interleaveMode: 'contrast_pair' | 'neutral';
  readonly rationale: string;
};

export type RankedControlProbe = CognitionRankedProbe & {
  readonly laneRank: 0 | 1 | 2;
};

export type SessionAttemptSample = {
  readonly correct: boolean;
  readonly latencyMs: number;
};

export type StoppingLine = {
  readonly stopRecommended: boolean;
  readonly reason: 'all_clear' | 'fatigue_early_stop' | 'exam_urgent' | 'due_for_review' | 'high_uncertainty' | 'no_observed_kcs' | (string & {});
  readonly fatigueEarlyStop: boolean;
  readonly dueCount: number;
  readonly highUncertaintyCount: number;
  readonly examUrgentCount: number;
  readonly headline: string;
  readonly tone: 'calm' | 'gentle' | 'active';
};

export type ControlPolicyProjection = {
  readonly lanes: Readonly<Record<ControlLane, readonly RankedControlProbe[]>>;
  readonly orderedProbes: readonly RankedControlProbe[];
  readonly routesByKc: ReadonlyMap<string, NonDrillingRoute>;
  readonly stoppingLine: StoppingLine;
};

const LANE_RANK: Readonly<Record<ControlLane, 0 | 1 | 2>> = {
  due_urgent: 0,
  high_uncertainty: 1,
  fire_maintenance: 2,
};

export function classifyInterferencePolicy(cs: Pick<CognitionControlState, 'i_enc' | 'i_ret' | 'r_long' | 'r_mrr'>): {
  readonly phase: InterferencePhase;
  readonly interleaveMode: 'contrast_pair' | 'neutral';
} {
  if (cs.i_enc >= 0.25 && cs.r_long < cs.r_mrr) {
    return { phase: 'encoding_stagger', interleaveMode: 'neutral' };
  }
  if ((cs.i_ret >= 0.40 && cs.r_long >= cs.r_mrr * 0.80) || (cs.i_enc >= 0.25 && cs.r_long >= cs.r_mrr)) {
    return { phase: 'retrieval_contrast', interleaveMode: 'contrast_pair' };
  }
  return { phase: 'clear', interleaveMode: 'neutral' };
}

export function classifyQuadrantRoute(
  belief: CognitionBeliefSummary,
  hasHighConfidenceError = false,
): NonDrillingRoute {
  const cs = belief.control_state;
  if (belief.state !== 'observed' || !cs) {
    return {
      kcId: belief.kc_id,
      lane: 'high_uncertainty',
      quadrant: 'uncalibrated',
      action: 'neutral_probe',
      localScale: belief.env_policy?.local_scale ?? 'expanded',
      representationShift: false,
      interferencePhase: 'clear',
      interleaveMode: 'neutral',
      rationale: belief.state === 'prior_belief'
        ? '仅有先验或 FIRe 隐式线索，先做低成本中性探针建立独立观测。'
        : '尚无独立观测证据，先做中性探针。',
    };
  }

  const isGated = cs.n_indep >= 2 && cs.var <= TAU_PROBE_SQ;
  const interference = classifyInterferencePolicy(cs);
  const lane: ControlLane = (cs.r_long < cs.r_mrr || cs.exam_urgency > 0)
    ? 'due_urgent'
    : (cs.var > TAU_PROBE_SQ || cs.n_indep < 2)
      ? 'high_uncertainty'
      : 'fire_maintenance';

  if (!isGated) {
    return {
      kcId: belief.kc_id,
      lane,
      quadrant: 'uncalibrated',
      action: 'neutral_probe',
      localScale: 'expanded',
      representationShift: false,
      interferencePhase: interference.phase,
      interleaveMode: interference.interleaveMode,
      rationale: '独立观测仍少或方差高于阈值，保持中性探针以降低不确定度。',
    };
  }

  const prob = belief.probability ?? 0.5;
  const highMu = cs.mu >= 0.2;
  const highRLong = cs.r_long >= cs.r_mrr * 0.95 && prob >= 0.80;
  const lowRLong = cs.r_long < cs.r_mrr;
  const cramming = cs.cramming_risk || (!highMu && cs.r_short >= 0.75 && lowRLong);

  // Quadrant 1: High mu, High R_long -> silent / collapsed (anti over-drilling)
  if (highMu && highRLong && !hasHighConfidenceError) {
    return {
      kcId: belief.kc_id,
      lane,
      quadrant: 'mastered_stable',
      action: 'silent',
      localScale: 'collapsed',
      representationShift: false,
      interferencePhase: interference.phase,
      interleaveMode: interference.interleaveMode,
      rationale: '高掌握且长时保持稳固，收起冗余练习，防止过度刷题。',
    };
  }

  // Quadrant 2: High mu, Low R_long -> minimal retrieval cue (anti expertise-reversal effect)
  if (highMu && lowRLong && !hasHighConfidenceError) {
    return {
      kcId: belief.kc_id,
      lane,
      quadrant: 'mastered_fading',
      action: 'retrieval_cue',
      localScale: 'rethickening',
      explanationDepth: 'retrieval_cue',
      representationShift: false,
      interferencePhase: interference.phase,
      interleaveMode: interference.interleaveMode,
      rationale: '高掌握但长时保持回落，仅给最小提取线索以防专业反转效应。',
    };
  }

  // Quadrant 3: Low mu, High R_short (cramming illusion) -> mandatory cross-modal representation shift
  if (cramming && !hasHighConfidenceError) {
    return {
      kcId: belief.kc_id,
      lane,
      quadrant: 'cramming_illusion',
      action: 'representation_shift',
      localScale: 'expanded',
      ...(interference.phase !== 'clear' ? { explanationDepth: 'minimal_contrast' as const } : {}),
      representationShift: true,
      interferencePhase: interference.phase,
      interleaveMode: interference.interleaveMode,
      rationale: '短时熟记偏高但潜能力偏低，强制跨模态表征切换，打破刷熟假象。',
    };
  }

  // Quadrant 4: Low mu, Low R_long (or active high-confidence misconception)
  if (hasHighConfidenceError) {
    return {
      kcId: belief.kc_id,
      lane,
      quadrant: 'fragile_unformed',
      action: 'counterexample',
      localScale: 'expanded',
      explanationDepth: 'minimal_contrast',
      representationShift: false,
      interferencePhase: interference.phase,
      interleaveMode: interference.interleaveMode,
      rationale: '存在高置信度误解，优先用最小反例纠偏。',
    };
  }

  if (interference.phase === 'retrieval_contrast') {
    return {
      kcId: belief.kc_id,
      lane,
      quadrant: 'fragile_unformed',
      action: 'representation_shift',
      localScale: 'expanded',
      explanationDepth: 'minimal_contrast',
      representationShift: true,
      interferencePhase: interference.phase,
      interleaveMode: 'contrast_pair',
      rationale: '提取期存在活跃易混竞争项，安排成对对比辨析。',
    };
  }

  return {
    kcId: belief.kc_id,
    lane,
    quadrant: 'fragile_unformed',
    action: 'micro_etude',
    localScale: 'expanded',
    explanationDepth: 'full_derivation',
    representationShift: false,
    interferencePhase: interference.phase,
    interleaveMode: interference.interleaveMode,
    rationale: '基础薄弱且保持偏低，安排微步拆解与完整推导。',
  };
}

export function rankControlProbes(probes: readonly CognitionRankedProbe[]): readonly RankedControlProbe[] {
  return [...probes]
    .map(probe => ({ ...probe, laneRank: LANE_RANK[probe.lane] }))
    .sort((a, b) =>
      a.laneRank - b.laneRank ||
      b.mi_per_min - a.mi_per_min ||
      a.est_min - b.est_min ||
      a.ref.localeCompare(b.ref),
    );
}

export function detectFatigueEarlyStop(samples: readonly SessionAttemptSample[]): boolean {
  if (samples.length < 3) return false;
  const tail3 = samples.slice(-3);
  if (tail3.every(s => !s.correct && s.latencyMs > 0 && s.latencyMs <= 1_200)) return true;
  if (samples.length < 4) return false;
  const recent = samples.slice(-6).filter(s => Number.isFinite(s.latencyMs) && s.latencyMs > 0);
  if (recent.length < 4) return false;
  const mid = Math.floor(recent.length / 2);
  const early = recent.slice(0, mid);
  const late = recent.slice(mid);
  const earlyMean = early.reduce((sum, s) => sum + s.latencyMs, 0) / early.length;
  const lateMean = late.reduce((sum, s) => sum + s.latencyMs, 0) / late.length;
  const lateMisses = late.filter(s => !s.correct).length;
  return lateMisses >= 2 && earlyMean > 0 && lateMean >= 1.8 * earlyMean;
}

export function projectStoppingLine(
  signal: CognitionStoppingSignal | undefined,
  recentAttempts: readonly SessionAttemptSample[] = [],
): StoppingLine {
  const localFatigue = detectFatigueEarlyStop(recentAttempts);
  const fatigueEarlyStop = signal?.reason === 'fatigue_early_stop' || localFatigue;
  const dueCount = signal?.due_count ?? 0;
  const highUncertaintyCount = signal?.high_uncertainty_count ?? 0;
  const examUrgentCount = signal?.exam_urgent_count ?? 0;
  const stopRecommended = Boolean(signal?.stop_recommended || fatigueEarlyStop);
  const reason = fatigueEarlyStop
    ? 'fatigue_early_stop'
    : (signal?.reason ?? (stopRecommended ? 'all_clear' : 'due_for_review'));

  if (fatigueEarlyStop) {
    return {
      stopRecommended: true,
      reason: 'fatigue_early_stop',
      fatigueEarlyStop: true,
      dueCount,
      highUncertaintyCount,
      examUrgentCount,
      headline: '最近几题节奏偏紧或显疲惫，先收一轮休息一下，收益更高。',
      tone: 'gentle',
    };
  }
  if (stopRecommended) {
    return {
      stopRecommended: true,
      reason,
      fatigueEarlyStop: false,
      dueCount,
      highUncertaintyCount,
      examUrgentCount,
      headline: '今日关键复习与高不确定点都已到位，可以安心收尾。',
      tone: 'calm',
    };
  }
  const headline = examUrgentCount > 0
    ? `还有 ${examUrgentCount} 个考前高优先级考点待巩固。`
    : dueCount > 0
      ? `还有 ${dueCount} 个知识点接近遗忘阈值，建议先完成这一轮。`
      : highUncertaintyCount > 0
        ? `还有 ${highUncertaintyCount} 个概念不确定度偏高，做几题就能摸清。`
        : '继续按当前节奏推进。';
  return {
    stopRecommended: false,
    reason,
    fatigueEarlyStop: false,
    dueCount,
    highUncertaintyCount,
    examUrgentCount,
    headline,
    tone: 'active',
  };
}

function highConfidenceErrorKcIds(
  beliefs: readonly CognitionBeliefSummary[],
  anomalies: readonly CognitionAnomaly[],
): ReadonlySet<string> {
  const hcRefs = new Set<string>();
  for (const anomaly of anomalies) {
    if (anomaly.type !== 'high-confidence-error') continue;
    for (const ref of anomaly.refs) hcRefs.add(ref);
  }
  const result = new Set<string>();
  for (const b of beliefs) {
    if (b.env_policy?.micro_response === 'counterexample' || b.env_policy?.action === 'counterexample') {
      result.add(b.kc_id);
    } else if (hcRefs.size && b.basis_refs?.some(r => hcRefs.has(r.id))) {
      result.add(b.kc_id);
    }
  }
  return result;
}

export function projectControlPolicy(
  output: Pick<CognitionOutput, 'beliefs_v2' | 'ranked_probes' | 'stopping_signal' | 'anomalies'>,
  recentAttempts: readonly SessionAttemptSample[] = [],
): ControlPolicyProjection {
  const beliefs = output.beliefs_v2 ?? [];
  const anomalies = output.anomalies ?? [];
  const hcKcs = highConfidenceErrorKcIds(beliefs, anomalies);
  const routesByKc = new Map<string, NonDrillingRoute>();
  for (const belief of beliefs) {
    routesByKc.set(belief.kc_id, classifyQuadrantRoute(belief, hcKcs.has(belief.kc_id)));
  }
  const orderedProbes = rankControlProbes(output.ranked_probes ?? []);
  const lanes: Record<ControlLane, RankedControlProbe[]> = {
    due_urgent: [],
    high_uncertainty: [],
    fire_maintenance: [],
  };
  for (const probe of orderedProbes) lanes[probe.lane].push(probe);
  return {
    lanes,
    orderedProbes,
    routesByKc,
    stoppingLine: projectStoppingLine(output.stopping_signal, recentAttempts),
  };
}
