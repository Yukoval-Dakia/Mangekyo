import type { MasteryBeliefV2, ShadowCalibrationPkWire } from '@mangekyo/kernel';
import type { CognitionOutput, retentionSlice } from './retention.ts';
import { isReplayObservationId, summarizeRetentionReplay } from './retention-replay.ts';

export type RetentionReplaySummary = ReturnType<typeof summarizeRetentionReplay>;
type CalibrationSummary = Omit<RetentionReplaySummary, 'paired'> & {
  readonly paired?: RetentionReplaySummary['paired'];
  readonly cases?: unknown;
};
export type RetentionReplayCases = Parameters<typeof summarizeRetentionReplay>[0];

export type ShadowPromotionThresholds = {
  readonly minEligibleSamples?: number;
  readonly maxCoverageDrop?: number;
  readonly minBrierImprovement?: number;
  readonly minCalibrationImprovement?: number;
  readonly minLogLossImprovement?: number;
  readonly minIntervalCoverage?: number;
  readonly requireHardGates?: boolean;
};
export type ResolvedShadowPromotionThresholds = Required<ShadowPromotionThresholds>;
export type ShadowHardGates = {
  readonly tristateMislabelCount: number;
  readonly assistedContaminationCount: number;
  readonly f37DriftCount: number;
};
export type ShadowHardGatesInput = { readonly [K in keyof ShadowHardGates]?: number | null };
export type ShadowPkVerdict = 'insufficient_sample' | 'shadow_wins_ready' | 'keep_active' | 'tied_keep_active';
export type CalibrationCurveBin = {
  readonly binIndex: number; readonly from: number; readonly through: number; readonly label: string;
  readonly recordedCount: number; readonly recordedMeanPredicted: number | null; readonly recordedObservedRate: number | null; readonly recordedAbsoluteError: number | null;
  readonly shadowCount: number; readonly shadowMeanPredicted: number | null; readonly shadowObservedRate: number | null; readonly shadowAbsoluteError: number | null;
  readonly baselineCount: number; readonly baselineMeanPredicted: number | null; readonly baselineObservedRate: number | null; readonly baselineAbsoluteError: number | null;
};
export type ShadowModelScorecard = {
  readonly eligible: number; readonly scored: number; readonly probabilityCoverage: number | null;
  readonly brier: number | null; readonly logLoss: number | null; readonly intervalCoverage: number | null;
  readonly calibrationError: number | null; readonly classificationError: number | null;
};
export type ShadowCalibrationPkReport = {
  readonly verdict: ShadowPkVerdict; readonly verdictReason: string;
  readonly thresholds: ResolvedShadowPromotionThresholds;
  readonly calibrationCurve: readonly CalibrationCurveBin[];
  readonly missingPairedCount: number | null;
  readonly brierGainSE: number | null;
  readonly brierDelta: number | null; readonly logLossDelta: number | null; readonly eceDelta: number | null;
  readonly coverageDelta: number | null; readonly intervalCoverageDelta: number | null; readonly baselineBeatMargin: number | null;
  readonly contaminatedCount: number; readonly missingIndependentCount: number; readonly nextEvidenceNeeded: number;
  readonly hardGates: ShadowHardGates; readonly hardGatePassed: boolean;
  readonly recorded: ShadowModelScorecard; readonly shadow: ShadowModelScorecard; readonly baseline: ShadowModelScorecard;
  readonly memoryLayerBoundary: 'read_only_proposal';
};
export type CognitionHardGateResult = CognitionOutput & { readonly beliefs_v2?: readonly MasteryBeliefV2[] };
export type CognitionHardGateSlice = ReturnType<typeof retentionSlice>;
export type CognitionHardGateAuditInputs = {
  readonly independent?: CognitionHardGateSlice;
  readonly probe: CognitionHardGateSlice;
};
export type CognitionHardGateAuditResults = {
  readonly independent?: CognitionHardGateResult;
  readonly probe: CognitionHardGateResult;
};

type AssertWire<T extends U, U> = T;
type _ShadowCalibrationPkWireCheck = AssertWire<ShadowCalibrationPkReport, ShadowCalibrationPkWire>;

const EPS = 1e-12;
const MIN_PAIRS = 20;
const BRIER_Z = 1.96;
const clamp01 = (v: number, fb: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fb);
const nonNeg = (v: number, fb: number) => (Number.isFinite(v) ? Math.max(0, v) : fb);
const sub = (a: number | null, b: number | null) => (a !== null && b !== null ? a - b : null);

function resolveThresholds(t?: ShadowPromotionThresholds): ResolvedShadowPromotionThresholds {
  return {
    minEligibleSamples: Math.max(MIN_PAIRS, Math.ceil(nonNeg(t?.minEligibleSamples ?? MIN_PAIRS, MIN_PAIRS))),
    maxCoverageDrop: 0,
    minBrierImprovement: nonNeg(t?.minBrierImprovement ?? 0.005, 0.005),
    minCalibrationImprovement: nonNeg(t?.minCalibrationImprovement ?? 0.005, 0.005),
    minLogLossImprovement: nonNeg(t?.minLogLossImprovement ?? 0, 0),
    minIntervalCoverage: clamp01(t?.minIntervalCoverage ?? 0, 0),
    requireHardGates: Boolean(t?.requireHardGates),
  };
}

function isTristateMethodRef(ref: { readonly id?: string; readonly version?: string } | string | undefined): boolean {
  if (!ref) return false;
  if (typeof ref === 'string') return /^(?:learner\/)?cognition@[46](?:\.\d+)?$/.test(ref);
  return (ref.id === 'cognition' || ref.id === 'learner/cognition') && (ref.version === '6.1' || ref.version === '6' || ref.version === '4');
}

function scorecard(summary: RetentionReplaySummary['recorded'], probabilityCoverage: number | null): ShadowModelScorecard {
  return {
    eligible: summary.eligible, scored: summary.scored, probabilityCoverage,
    brier: summary.brier, logLoss: summary.logLoss ?? null, intervalCoverage: summary.intervalCoverage ?? null,
    calibrationError: summary.calibrationError, classificationError: summary.classificationError,
  };
}

function calibrationCurve(summary: CalibrationSummary): readonly CalibrationCurveBin[] {
  const p = summary.paired;
  const rBins = (p?.recorded ?? summary.recorded).bins;
  const sBins = (p?.shadow ?? summary.shadow).bins;
  const bBins = (p?.baselineCommon.baseline ?? p?.baseline ?? summary.baseline).bins;
  return rBins.map((r, binIndex) => {
    const s = sBins[binIndex]!;
    const b = bBins[binIndex]!;
    return {
      binIndex, from: r.from, through: r.through, label: `${Math.round(r.from * 100)}%–${Math.round(r.through * 100)}%`,
      recordedCount: r.count, recordedMeanPredicted: r.meanPredicted, recordedObservedRate: r.observedRate, recordedAbsoluteError: r.absoluteError,
      shadowCount: s.count, shadowMeanPredicted: s.meanPredicted, shadowObservedRate: s.observedRate, shadowAbsoluteError: s.absoluteError,
      baselineCount: b.count, baselineMeanPredicted: b.meanPredicted, baselineObservedRate: b.observedRate, baselineAbsoluteError: b.absoluteError,
    };
  });
}

const validGateCount = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

function auditHardGates(
  summary: CalibrationSummary & { readonly method?: Parameters<typeof isTristateMethodRef>[0] },
  force: boolean, input?: ShadowHardGatesInput,
) {
  const required = force || isTristateMethodRef(summary.shadowMethod) || isTristateMethodRef(summary.method) ||
    (Array.isArray(summary.shadowMethods) && summary.shadowMethods.some(isTristateMethodRef));
  const missing: string[] = [];
  const failures: string[] = [];
  const readGate = (key: keyof ShadowHardGates, label: string) => {
    const raw = input?.[key];
    if (!validGateCount(raw)) {
      if (required || raw !== undefined) missing.push(`${label}计数${raw === undefined ? '' : '非法'}`);
      return 0;
    }
    if (raw > 0) failures.push(`${label} ${raw} 次`);
    return raw;
  };
  const hardGates = {
    tristateMislabelCount: readGate('tristateMislabelCount', '三态误标'),
    assistedContaminationCount: readGate('assistedContaminationCount', '受助污染'),
    f37DriftCount: readGate('f37DriftCount', 'F37 漂移'),
  };
  if (missing.length) failures.unshift(`缺少必填硬门禁审计（${missing.join('、')}）`);
  return { hardGates, failures };
}

type ScoredModel = ShadowModelScorecard & { brier: number; calibrationError: number; probabilityCoverage: number };

function hasScores(card: ShadowModelScorecard, minimum: number): card is ScoredModel {
  if (card.scored < minimum) return false;
  return card.brier !== null && card.calibrationError !== null && card.probabilityCoverage !== null;
}

export function evaluateShadowCalibrationPk(
  replaySummary: CalibrationSummary,
  thresholds?: ShadowPromotionThresholds,
  hardGates?: ShadowHardGatesInput,
): ShadowCalibrationPkReport {
  const resolved = resolveThresholds(thresholds);
  const { hardGates: resolvedGates, failures } = auditHardGates(replaySummary, resolved.requireHardGates, hardGates);
  const { paired } = replaySummary;
  const comparison = paired ?? replaySummary;
  const recorded = scorecard(comparison.recorded, replaySummary.recorded.probabilityCoverage);
  const shadow = scorecard(comparison.shadow, replaySummary.shadow.probabilityCoverage);
  const baseline = scorecard(paired?.baselineCommon.baseline ?? replaySummary.baseline, replaySummary.baseline.probabilityCoverage);
  const baselineShadow = paired ? paired.baselineCommon.shadow : shadow;
  const minimum = resolved.minEligibleSamples;
  const nextEvidenceNeeded = Math.max(0, minimum - (paired ? recorded.scored : 0));
  // 交集由同一条独立后测的两个有效概率组成。候选额外覆盖的题不能抵消缺测。
  const missingPairedCount = paired ? replaySummary.recorded.scored - recorded.scored : null;
  const brierGainSE = paired?.brierGainSE ?? null;
  const { contaminated: contaminatedCount, missingIndependent: missingIndependentCount } = replaySummary.recorded;
  const reportBase = {
    thresholds: resolved, missingPairedCount, brierGainSE,
    calibrationCurve: calibrationCurve(replaySummary),
    brierDelta: sub(recorded.brier, shadow.brier),
    logLossDelta: sub(recorded.logLoss, shadow.logLoss),
    eceDelta: sub(recorded.calibrationError, shadow.calibrationError),
    coverageDelta: sub(shadow.probabilityCoverage, recorded.probabilityCoverage),
    intervalCoverageDelta: sub(shadow.intervalCoverage, recorded.intervalCoverage),
    baselineBeatMargin: sub(baseline.brier, baselineShadow.brier),
    contaminatedCount, missingIndependentCount, nextEvidenceNeeded,
    hardGates: resolvedGates, hardGatePassed: !failures.length, recorded, shadow, baseline,
    memoryLayerBoundary: 'read_only_proposal' as const,
  };

  if (failures.length) {
    const verdictReason = `硬门禁未通过（${failures.join('，')}），禁止晋升，继续保持当前线上模型。`;
    return { ...reportBase, verdict: 'keep_active', verdictReason };
  }
  if (paired && replaySummary.recorded.scored >= minimum &&
      (missingPairedCount !== 0 || shadow.scored !== recorded.scored)) {
    return { ...reportBase, verdict: 'keep_active', verdictReason: '候选模型未逐条覆盖线上模型已评分的独立后测。' };
  }
  // 旧摘要可能曾按预测标识凑足配对数，缺少独立后测去重计数时必须重新回放。
  const { cases } = replaySummary;
  const identified = cases === undefined ||
    (Array.isArray(cases) && cases.every(row => isReplayObservationId(row?.observationId)));
  if (!paired || !identified || paired.distinctObservationCount !== recorded.scored ||
      !validGateCount(replaySummary.recorded.scored) || replaySummary.recorded.scored < minimum ||
      recorded.eligible < minimum || !hasScores(recorded, minimum) || !hasScores(shadow, minimum) ||
      brierGainSE === null || !Number.isFinite(brierGainSE) || brierGainSE < 0) {
    const reasons = [
      ...(!paired ? ['摘要未提供成对样本交集，无法进行公平 PK 对比'] : []),
      '独立有效样本不足或评测指标尚未齐备',
      ...(contaminatedCount > 0 ? [`受助或污染样本 ${contaminatedCount} 条不计入独立评测`] : []),
      nextEvidenceNeeded > 0 ? `还需 ${nextEvidenceNeeded} 条独立有效样本` : '需要用逐条预测重新计算配对统计量',
    ];
    return { ...reportBase, verdict: 'insufficient_sample', verdictReason: `${reasons.join('，')}。` };
  }

  const baselineOk = baseline.brier === null || (baselineShadow.brier !== null && baselineShadow.brier <= baseline.brier + EPS);
  return { ...reportBase, ...compareScores(recorded, shadow, baselineOk, resolved, brierGainSE) };
}

function compareLogLoss(recorded: number | null, shadow: number | null, minimum: number) {
  if (shadow === null || recorded === null || !Number.isFinite(shadow) || !Number.isFinite(recorded)) {
    return { regressed: false, wins: minimum <= 0 };
  }
  const regressed = shadow > recorded + EPS;
  return { regressed, wins: minimum <= 0 ? !regressed : shadow <= recorded - minimum + EPS };
}

function compareScores(
  recorded: ScoredModel, shadow: ScoredModel, baselineOk: boolean, resolved: ResolvedShadowPromotionThresholds,
  brierGainSE: number,
): Pick<ShadowCalibrationPkReport, 'verdict' | 'verdictReason'> {
  const coverageOk = shadow.probabilityCoverage >= recorded.probabilityCoverage - resolved.maxCoverageDrop - EPS;
  const intervalCoverageOk = resolved.minIntervalCoverage <= 0 ||
    (shadow.intervalCoverage !== null && shadow.intervalCoverage >= resolved.minIntervalCoverage - EPS);
  const brierWins = shadow.brier <= recorded.brier - resolved.minBrierImprovement + EPS;
  // 配对均值差正态近似的双侧 95% 下界必须大于零，恒定正改善允许零方差。
  const significant = recorded.brier - shadow.brier > BRIER_Z * brierGainSE + EPS;
  const logLoss = compareLogLoss(recorded.logLoss, shadow.logLoss, resolved.minLogLossImprovement);
  const eceWins = shadow.calibrationError <= recorded.calibrationError - resolved.minCalibrationImprovement + EPS;
  if (coverageOk && intervalCoverageOk && brierWins && significant &&
      logLoss.wins && !logLoss.regressed && eceWins && baselineOk) {
    return {
      verdict: 'shadow_wins_ready',
      verdictReason: '配对 Brier 改善显著，校准误差改善达标，LogLoss 未退化，逐条覆盖、硬门禁和基准检查通过，可以进入提议阶段。',
    };
  }
  const regressions = [
    ...(!coverageOk ? ['概率覆盖率下降超过允许范围'] : []),
    ...(!intervalCoverageOk ? [shadow.intervalCoverage === null ? '缺少有效区间覆盖率' : '区间覆盖率低于允许门槛'] : []),
    ...(!baselineOk ? ['Brier 评分劣于基准模型'] : []),
    ...(shadow.brier > recorded.brier + resolved.minBrierImprovement - EPS ? ['Brier 评分出现退化'] : []),
    ...(logLoss.regressed ? ['LogLoss 评分出现退化'] : []),
    ...(shadow.calibrationError > recorded.calibrationError + resolved.minCalibrationImprovement - EPS ? ['校准误差出现退化'] : []),
  ];
  if (regressions.length) return { verdict: 'keep_active', verdictReason: `${regressions.join('，')}，继续保持当前线上模型。` };
  const tiedReasons = [
    ...(!brierWins ? ['Brier 评分改善未达门槛'] : []),
    ...(!significant ? ['配对 Brier 改善未通过显著性检验'] : []),
    ...(!logLoss.wins ? ['LogLoss 改善未达门槛'] : []),
    ...(!eceWins ? ['校准误差改善未达门槛'] : []),
  ];
  return {
    verdict: 'tied_keep_active',
    verdictReason: `Shadow 模型与当前线上模型尚未拉开足够优势（${tiedReasons.join('，')}），继续保持当前线上模型。`,
  };
}

export function evaluateShadowCalibrationPkFromCases(
  cases: RetentionReplayCases,
  thresholds?: ShadowPromotionThresholds,
  hardGates?: ShadowHardGatesInput,
): ShadowCalibrationPkReport {
  return evaluateShadowCalibrationPk(summarizeRetentionReplay(cases), thresholds, hardGates);
}

/** Verifies the tristate projection iron rule: only `observed` KCs may appear `known` in `state_vector`. */
export function assertCognitionTristateInvariant(result: CognitionHardGateResult) {
  const stateByKc = new Map((result.beliefs_v2 ?? []).map(b => [b.kc_id, b.state]));
  const mislabeled = new Set<string>();
  for (const row of result.state_vector) {
    if (row.state === 'known' && stateByKc.get(row.concept_id) !== 'observed') mislabeled.add(row.concept_id);
  }
  return { ok: mislabeled.size === 0, mislabeledKcIds: [...mislabeled].sort() };
}

function validateExtraGateCount(raw = 0, name: string): number {
  if (!validGateCount(raw)) {
    throw new RangeError(`Invalid hard gate audit count for ${name}: expected a non-negative integer`);
  }
  return raw;
}

export function createCognitionHardGateAuditor(extra?: Partial<ShadowHardGates>) {
  const extraTristate = validateExtraGateCount(extra?.tristateMislabelCount, 'tristateMislabelCount');
  const extraAssisted = validateExtraGateCount(extra?.assistedContaminationCount, 'assistedContaminationCount');
  const extraF37 = validateExtraGateCount(extra?.f37DriftCount, 'f37DriftCount');
  const mislabeled = new Set<string>();
  let assistedContaminationCount = 0;
  let f37DriftCount = 0;
  let auditedCount = 0;

  const prepare = (slice: CognitionHardGateSlice, result: CognitionHardGateResult): CognitionHardGateAuditInputs => {
    const independent = slice.events.some(event => event.help_level !== 'independent')
      ? { ...slice, events: slice.events.filter(event => event.help_level === 'independent') }
      : undefined;
    const firstObserved = (result.beliefs_v2 ?? []).find(b => b.state === 'observed');
    return {
      ...(independent ? { independent } : {}),
      probe: {
        ...slice,
        candidate_pool: [...slice.candidate_pool, {
          ref: '__f37_audit_unanswered__',
          concept_ids: firstObserved ? [firstObserved.kc_id] : ['__f37_audit_kc__'],
          item_novelty: 'transfer' as const,
          est_min: 3,
        }],
      },
    };
  };

  const record = (
    result: CognitionHardGateResult,
    auditResults: CognitionHardGateAuditResults,
  ) => {
    auditedCount += 1;
    for (const kcId of assertCognitionTristateInvariant(result).mislabeledKcIds) mislabeled.add(kcId);
    if (auditResults.independent) {
      const observedMap = (res: CognitionHardGateResult) => new Map(
        (res.beliefs_v2 ?? [])
          .filter((b): b is Extract<MasteryBeliefV2, { state: 'observed' }> => b.state === 'observed')
          .map(b => [b.kc_id, `${b.probability}:${b.stability_days}`]),
      );
      const fullMap = observedMap(result);
      const cleanMap = observedMap(auditResults.independent);
      if (fullMap.size !== cleanMap.size || [...fullMap].some(([k, v]) => cleanMap.get(k) !== v)) assistedContaminationCount += 1;
    }
    const probeResult = auditResults.probe;
    if (JSON.stringify(probeResult.beliefs_v2) !== JSON.stringify(result.beliefs_v2) ||
        JSON.stringify(probeResult.state_vector) !== JSON.stringify(result.state_vector)) f37DriftCount += 1;
  };
  return {
    prepare,
    record,
    auditedCalls: () => auditedCount,
    getHardGates: (): ShadowHardGates => ({
      tristateMislabelCount: extraTristate + mislabeled.size,
      assistedContaminationCount: extraAssisted + assistedContaminationCount,
      f37DriftCount: extraF37 + f37DriftCount,
    }),
    mislabeledKcIds: () => [...mislabeled].sort(),
  };
}
