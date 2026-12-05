import type { MasteryBeliefV2, ShadowCalibrationPkWire } from '@mangekyo/kernel';
import type { CognitionOutput, retentionSlice } from './retention.ts';
import { summarizeRetentionReplay } from './retention-replay.ts';

export type RetentionReplaySummary = ReturnType<typeof summarizeRetentionReplay>;
type CalibrationSummary = Omit<RetentionReplaySummary, 'paired'> & Partial<Pick<RetentionReplaySummary, 'paired'>>;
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
export type ResolvedShadowPromotionThresholds = {
  readonly minEligibleSamples: number;
  readonly maxCoverageDrop: number;
  readonly minBrierImprovement: number;
  readonly minCalibrationImprovement: number;
  readonly minLogLossImprovement: number;
  readonly minIntervalCoverage: number;
  readonly requireHardGates: boolean;
};
export type ShadowHardGates = {
  readonly tristateMislabelCount: number;
  readonly assistedContaminationCount: number;
  readonly f37DriftCount: number;
};
export type ShadowHardGatesInput = {
  readonly tristateMislabelCount?: number | null;
  readonly assistedContaminationCount?: number | null;
  readonly f37DriftCount?: number | null;
};
export type ShadowPkVerdict = 'insufficient_sample' | 'shadow_wins_ready' | 'keep_active' | 'tied_keep_active';
export type CalibrationCurveBin = {
  readonly binIndex: number;
  readonly from: number;
  readonly through: number;
  readonly label: string;
  readonly recordedCount: number;
  readonly recordedMeanPredicted: number | null;
  readonly recordedObservedRate: number | null;
  readonly recordedAbsoluteError: number | null;
  readonly shadowCount: number;
  readonly shadowMeanPredicted: number | null;
  readonly shadowObservedRate: number | null;
  readonly shadowAbsoluteError: number | null;
  readonly baselineCount: number;
  readonly baselineMeanPredicted: number | null;
  readonly baselineObservedRate: number | null;
  readonly baselineAbsoluteError: number | null;
};
export type ShadowModelScorecard = {
  readonly eligible: number;
  readonly scored: number;
  readonly probabilityCoverage: number | null;
  readonly brier: number | null;
  readonly logLoss: number | null;
  readonly intervalCoverage: number | null;
  readonly calibrationError: number | null;
  readonly classificationError: number | null;
};
export type ShadowCalibrationPkReport = {
  readonly verdict: ShadowPkVerdict;
  readonly verdictReason: string;
  readonly thresholds: ResolvedShadowPromotionThresholds;
  readonly calibrationCurve: readonly CalibrationCurveBin[];
  readonly brierDelta: number | null;
  readonly logLossDelta: number | null;
  readonly eceDelta: number | null;
  readonly coverageDelta: number | null;
  readonly intervalCoverageDelta: number | null;
  readonly baselineBeatMargin: number | null;
  readonly contaminatedCount: number;
  readonly missingIndependentCount: number;
  readonly nextEvidenceNeeded: number;
  readonly hardGates: ShadowHardGates;
  readonly hardGatePassed: boolean;
  readonly recorded: ShadowModelScorecard;
  readonly shadow: ShadowModelScorecard;
  readonly baseline: ShadowModelScorecard;
  readonly memoryLayerBoundary: 'read_only_proposal';
};

type AssertWire<T extends U, U> = T;
type _ShadowCalibrationPkWireCheck = AssertWire<ShadowCalibrationPkReport, ShadowCalibrationPkWire>;

const EPS = 1e-12;
const clamp01 = (value: number, fallback: number) => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
const nonNegative = (value: number, fallback: number) => Number.isFinite(value) ? Math.max(0, value) : fallback;

function resolveThresholds(thresholds: ShadowPromotionThresholds | undefined): ResolvedShadowPromotionThresholds {
  const minEligibleSamples = Math.max(1, Math.floor(Number.isFinite(thresholds?.minEligibleSamples ?? 20) ? thresholds?.minEligibleSamples ?? 20 : 20));
  return {
    minEligibleSamples,
    maxCoverageDrop: clamp01(thresholds?.maxCoverageDrop ?? 0.05, 0.05),
    minBrierImprovement: nonNegative(thresholds?.minBrierImprovement ?? 0.005, 0.005),
    minCalibrationImprovement: nonNegative(thresholds?.minCalibrationImprovement ?? 0.005, 0.005),
    minLogLossImprovement: nonNegative(thresholds?.minLogLossImprovement ?? 0, 0),
    minIntervalCoverage: clamp01(thresholds?.minIntervalCoverage ?? 0, 0),
    requireHardGates: Boolean(thresholds?.requireHardGates),
  };
}

function isValidGateCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && Number.isInteger(v);
}

function resolveHardGates(gates: ShadowHardGatesInput | undefined, required: boolean): {
  readonly gates: ShadowHardGates;
  readonly missing: readonly string[];
} {
  const missing: string[] = [];
  const readField = (key: keyof ShadowHardGates, label: string) => {
    const raw = gates?.[key];
    if (raw === undefined) {
      if (required) missing.push(label);
      return 0;
    }
    if (isValidGateCount(raw)) return raw;
    missing.push(`${label}非法`);
    return 0;
  };
  return {
    gates: {
      tristateMislabelCount: readField('tristateMislabelCount', '三态误标计数'),
      assistedContaminationCount: readField('assistedContaminationCount', '受助污染计数'),
      f37DriftCount: readField('f37DriftCount', 'F37 漂移计数'),
    },
    missing,
  };
}

function isCognitionTristateMethodRef(ref: { readonly id?: string; readonly version?: string } | string | undefined): boolean {
  if (!ref) return false;
  if (typeof ref === 'string') {
    return /^(?:learner\/)?cognition@[46](?:\.\d+)?$/.test(ref);
  }
  return (ref.id === 'cognition' || ref.id === 'learner/cognition') &&
    (ref.version === '6.1' || ref.version === '6' || ref.version === '4');
}

function isCognitionTristateSummary(summary: CalibrationSummary): boolean {
  const meta = summary as RetentionReplaySummary & {
    readonly method?: { readonly id?: string; readonly version?: string } | string;
    readonly shadowMethod?: string;
    readonly shadowMethods?: readonly { readonly id?: string; readonly version?: string }[];
  };
  if (isCognitionTristateMethodRef(meta.shadowMethod) || isCognitionTristateMethodRef(meta.method)) return true;
  return Array.isArray(meta.shadowMethods) && meta.shadowMethods.some(isCognitionTristateMethodRef);
}

function scorecard(summary: RetentionReplaySummary["recorded"]): ShadowModelScorecard {
  const extended = summary as RetentionReplaySummary["recorded"] & {
    readonly logLoss?: number | null;
    readonly intervalCoverage?: number | null;
  };
  return {
    eligible: summary.eligible,
    scored: summary.scored,
    probabilityCoverage: summary.probabilityCoverage,
    brier: summary.brier,
    logLoss: extended.logLoss ?? null,
    intervalCoverage: extended.intervalCoverage ?? null,
    calibrationError: summary.calibrationError,
    classificationError: summary.classificationError,
  };
}

function calibrationCurve(summary: CalibrationSummary): readonly CalibrationCurveBin[] {
  const paired = summary.paired;
  const recordedBins = (paired?.recorded ?? summary.recorded).bins;
  const shadowBins = (paired?.shadow ?? summary.shadow).bins;
  const baselineBins = (paired?.baselineCommon.baseline ?? paired?.baseline ?? summary.baseline).bins;
  return recordedBins.map((recorded, binIndex) => {
    const shadow = shadowBins[binIndex]!;
    const baseline = baselineBins[binIndex]!;
    return {
      binIndex,
      from: recorded.from,
      through: recorded.through,
      label: `${Math.round(recorded.from * 100)}%–${Math.round(recorded.through * 100)}%`,
      recordedCount: recorded.count,
      recordedMeanPredicted: recorded.meanPredicted,
      recordedObservedRate: recorded.observedRate,
      recordedAbsoluteError: recorded.absoluteError,
      shadowCount: shadow.count,
      shadowMeanPredicted: shadow.meanPredicted,
      shadowObservedRate: shadow.observedRate,
      shadowAbsoluteError: shadow.absoluteError,
      baselineCount: baseline.count,
      baselineMeanPredicted: baseline.meanPredicted,
      baselineObservedRate: baseline.observedRate,
      baselineAbsoluteError: baseline.absoluteError,
    };
  });
}

export function evaluateShadowCalibrationPk(replaySummary: CalibrationSummary,
  thresholds?: ShadowPromotionThresholds, hardGates?: ShadowHardGatesInput): ShadowCalibrationPkReport {
  const resolved = resolveThresholds(thresholds);
  const hardGatesRequired = resolved.requireHardGates || isCognitionTristateSummary(replaySummary);
  const { gates: resolvedGates, missing: missingHardGates } = resolveHardGates(hardGates, hardGatesRequired);
  const hardGatePassed = missingHardGates.length === 0 && resolvedGates.tristateMislabelCount === 0 &&
    resolvedGates.assistedContaminationCount === 0 && resolvedGates.f37DriftCount === 0;
  const paired = replaySummary.paired;
  // Probability coverage is a full-sample property; win/loss metrics compare on the
  // strict same-sample intersection so mismatched prediction sets cannot bias the PK.
  const fullRecorded = scorecard(replaySummary.recorded);
  const fullShadow = scorecard(replaySummary.shadow);
  const fullBaseline = scorecard(replaySummary.baseline);
  const pairedMissing = !paired;
  const cmpRecorded = paired ? scorecard(paired.recorded) : fullRecorded;
  const cmpShadow = paired ? scorecard(paired.shadow) : fullShadow;
  const cmpBaseline = scorecard(paired?.baselineCommon.baseline ?? replaySummary.baseline);
  // Compare shadow against baseline on their shared three-way intersection so
  // missing baseline probabilities cannot skew the baseline gate.
  const baselineShadow = paired ? scorecard(paired.baselineCommon.shadow) : cmpShadow;
  const recorded: ShadowModelScorecard = { ...cmpRecorded, probabilityCoverage: fullRecorded.probabilityCoverage };
  const shadow: ShadowModelScorecard = { ...cmpShadow, probabilityCoverage: fullShadow.probabilityCoverage };
  const baseline: ShadowModelScorecard = { ...cmpBaseline, probabilityCoverage: fullBaseline.probabilityCoverage };
  const contaminatedCount = replaySummary.recorded.contaminated;
  const missingIndependentCount = replaySummary.recorded.missingIndependent;
  const usableSamples = paired ? paired.recorded.eligible : 0;
  const nextEvidenceNeeded = Math.max(0, resolved.minEligibleSamples - usableSamples);
  const brierDelta = recorded.brier !== null && shadow.brier !== null ? recorded.brier - shadow.brier : null;
  const logLossDelta = recorded.logLoss !== null && shadow.logLoss !== null ? recorded.logLoss - shadow.logLoss : null;
  const eceDelta = recorded.calibrationError !== null && shadow.calibrationError !== null ? recorded.calibrationError - shadow.calibrationError : null;
  const coverageDelta = fullRecorded.probabilityCoverage !== null && fullShadow.probabilityCoverage !== null
    ? fullShadow.probabilityCoverage - fullRecorded.probabilityCoverage : null;
  const intervalCoverageDelta = recorded.intervalCoverage !== null && shadow.intervalCoverage !== null
    ? shadow.intervalCoverage - recorded.intervalCoverage : null;
  const baselineBeatMargin = baseline.brier !== null && baselineShadow.brier !== null ? baseline.brier - baselineShadow.brier : null;
  const reportBase = {
    thresholds: resolved,
    calibrationCurve: calibrationCurve(replaySummary),
    brierDelta, logLossDelta, eceDelta, coverageDelta, intervalCoverageDelta, baselineBeatMargin,
    contaminatedCount, missingIndependentCount, nextEvidenceNeeded,
    hardGates: resolvedGates, hardGatePassed,
    recorded, shadow, baseline, memoryLayerBoundary: 'read_only_proposal' as const,
  };
  if (!hardGatePassed) {
    const failures: string[] = [];
    if (missingHardGates.length > 0) failures.push(`缺少必填硬门禁审计（${missingHardGates.join('、')}）`);
    if (resolvedGates.tristateMislabelCount > 0) failures.push(`三态误标 ${resolvedGates.tristateMislabelCount} 次`);
    if (resolvedGates.assistedContaminationCount > 0) failures.push(`受助污染 ${resolvedGates.assistedContaminationCount} 次`);
    if (resolvedGates.f37DriftCount > 0) failures.push(`F37 漂移 ${resolvedGates.f37DriftCount} 次`);
    return {
      ...reportBase,
      verdict: 'keep_active',
      verdictReason: `硬门禁未通过（${failures.join('，')}），禁止晋升，继续保持当前线上模型。`,
    };
  }
  const insufficient = pairedMissing || usableSamples < resolved.minEligibleSamples ||
    recorded.eligible < resolved.minEligibleSamples || shadow.scored < resolved.minEligibleSamples ||
    recorded.scored < resolved.minEligibleSamples || recorded.brier === null || shadow.brier === null ||
    recorded.calibrationError === null || shadow.calibrationError === null || recorded.probabilityCoverage === null ||
    shadow.probabilityCoverage === null;
  if (insufficient) {
    const reasons = ['独立有效样本不足或评测指标尚未齐备'];
    if (pairedMissing) reasons.unshift('摘要未提供成对样本交集，无法进行公平 PK 对比');
    if (contaminatedCount > 0) reasons.push(`受助或污染样本 ${contaminatedCount} 条不计入独立评测`);
    reasons.push(`还需 ${nextEvidenceNeeded} 条独立有效样本`);
    return { ...reportBase, verdict: 'insufficient_sample', verdictReason: reasons.join('，') + '。' };
  }
  const coverageOk = fullShadow.probabilityCoverage !== null && fullRecorded.probabilityCoverage !== null &&
    fullShadow.probabilityCoverage >= fullRecorded.probabilityCoverage - resolved.maxCoverageDrop - EPS;
  const intervalCoverageOk = resolved.minIntervalCoverage <= 0
    ? true
    : shadow.intervalCoverage !== null && shadow.intervalCoverage >= resolved.minIntervalCoverage - EPS;
  const brierWins = shadow.brier <= recorded.brier - resolved.minBrierImprovement + EPS;
  const logLossFinite = shadow.logLoss !== null && recorded.logLoss !== null &&
    Number.isFinite(shadow.logLoss) && Number.isFinite(recorded.logLoss);
  const logLossRegressed = logLossFinite && shadow.logLoss > recorded.logLoss + EPS;
  const logLossWins = resolved.minLogLossImprovement <= 0
    ? !logLossRegressed
    : (logLossFinite && shadow.logLoss <= recorded.logLoss - resolved.minLogLossImprovement + EPS);
  const eceWins = shadow.calibrationError <= recorded.calibrationError - resolved.minCalibrationImprovement + EPS;
  const baselineOk = baseline.brier === null || (baselineShadow.brier !== null && baselineShadow.brier <= baseline.brier + EPS);
  if (coverageOk && intervalCoverageOk && brierWins && logLossWins && !logLossRegressed && eceWins && baselineOk) {
    return { ...reportBase, verdict: 'shadow_wins_ready', verdictReason: 'Shadow 模型的 Brier 评分与校准误差在同一样本交集上显著更优，LogLoss 未退化、覆盖率与硬门禁达标且不劣于基准模型，可以进入提议阶段。' };
  }
  const reasons: string[] = [];
  if (!coverageOk) reasons.push('概率覆盖率下降超过允许范围');
  if (!intervalCoverageOk) reasons.push(shadow.intervalCoverage === null ? '缺少有效区间覆盖率' : '区间覆盖率低于允许门槛');
  if (!baselineOk) reasons.push('Brier 评分劣于基准模型');
  if (shadow.brier > recorded.brier + resolved.minBrierImprovement - EPS) reasons.push('Brier 评分出现退化');
  if (logLossRegressed) reasons.push('LogLoss 评分出现退化');
  if (shadow.calibrationError > recorded.calibrationError + resolved.minCalibrationImprovement - EPS) reasons.push('校准误差出现退化');
  if (reasons.length) return { ...reportBase, verdict: 'keep_active', verdictReason: reasons.join('，') + '，继续保持当前线上模型。' };
  const tiedReasons: string[] = [];
  if (!brierWins) tiedReasons.push('Brier 评分改善未达门槛');
  if (!logLossWins) tiedReasons.push('LogLoss 改善未达门槛');
  if (!eceWins) tiedReasons.push('校准误差改善未达门槛');
  return { ...reportBase, verdict: 'tied_keep_active',
    verdictReason: `Shadow 模型与当前线上模型尚未拉开足够优势（${tiedReasons.join('，')}），继续保持当前线上模型。` };
}

export function evaluateShadowCalibrationPkFromCases(cases: RetentionReplayCases,
  thresholds?: ShadowPromotionThresholds, hardGates?: ShadowHardGatesInput): ShadowCalibrationPkReport {
  return evaluateShadowCalibrationPk(summarizeRetentionReplay(cases), thresholds, hardGates);
}

export type PriorBundleSummary = {
  readonly version: string;
  readonly status: 'verified_file' | 'builtin_safe' | 'fallback_builtin_safe';
  readonly content_hash?: string;
  readonly fallback_reason?: string;
};

export type TristateInvariantCheck = {
  readonly ok: boolean;
  readonly mislabeledKcIds: readonly string[];
};

export type CognitionHardGateResult = CognitionOutput & {
  readonly beliefs_v2?: readonly MasteryBeliefV2[];
};

export type CognitionHardGateDerive = (
  slice: ReturnType<typeof retentionSlice>,
  version: string,
) => Promise<CognitionHardGateResult>;

/**
 * Verifies the tristate projection iron rule: no KC whose `beliefs_v2` state is
 * `prior_belief` or `unknown` may ever appear as `state: 'known'` in `state_vector`.
 */
export function assertCognitionTristateInvariant(result: CognitionHardGateResult): TristateInvariantCheck {
  const stateByKc = new Map<string, MasteryBeliefV2['state']>();
  for (const belief of result.beliefs_v2 ?? []) {
    stateByKc.set(belief.kc_id, belief.state);
  }
  const mislabeled = new Set<string>();
  for (const row of result.state_vector) {
    if (row.state === 'known' && stateByKc.get(row.concept_id) !== 'observed') {
      mislabeled.add(row.concept_id);
    }
  }
  return { ok: mislabeled.size === 0, mislabeledKcIds: [...mislabeled].sort() };
}

function validateExtraGateCount(raw: number | undefined, name: string): number {
  if (raw === undefined) return 0;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) {
    throw new RangeError(`Invalid hard gate audit count for ${name}: expected a non-negative integer`);
  }
  return raw;
}

export function createCognitionHardGateAuditor(
  derive: CognitionHardGateDerive,
  extra?: Partial<ShadowHardGates>,
) {
  const extraTristate = validateExtraGateCount(extra?.tristateMislabelCount, 'tristateMislabelCount');
  const extraAssisted = validateExtraGateCount(extra?.assistedContaminationCount, 'assistedContaminationCount');
  const extraF37 = validateExtraGateCount(extra?.f37DriftCount, 'f37DriftCount');
  const mislabeled = new Set<string>();
  let assistedContaminationCount = 0;
  let f37DriftCount = 0;
  let auditedCount = 0;
  const auditedDerive: CognitionHardGateDerive = async (slice, version) => {
    const result = await derive(slice, version);
    auditedCount += 1;
    const check = assertCognitionTristateInvariant(result);
    for (const kcId of check.mislabeledKcIds) mislabeled.add(kcId);
    const hasAssisted = slice.events.some(event => event.help_level !== 'independent');
    if (hasAssisted) {
      const indepOnlySlice = {
        ...slice,
        events: slice.events.filter(event => event.help_level === 'independent'),
      };
      const indepOnly = await derive(indepOnlySlice, version);
      const observedMap = (res: CognitionHardGateResult) => new Map(
        (res.beliefs_v2 ?? [])
          .filter((b): b is Extract<MasteryBeliefV2, { state: 'observed' }> => b.state === 'observed')
          .map(b => [b.kc_id, `${b.probability}:${b.stability_days}`]),
      );
      const fullMap = observedMap(result);
      const cleanMap = observedMap(indepOnly);
      if (fullMap.size !== cleanMap.size || [...fullMap].some(([k, v]) => cleanMap.get(k) !== v)) {
        assistedContaminationCount += 1;
      }
    }
    const firstObserved = (result.beliefs_v2 ?? []).find(b => b.state === 'observed');
    const probeSlice = {
      ...slice,
      candidate_pool: [
        ...slice.candidate_pool,
        {
          ref: '__f37_audit_unanswered__',
          concept_ids: firstObserved ? [firstObserved.kc_id] : ['__f37_audit_kc__'],
          item_novelty: 'transfer' as const,
          est_min: 3,
        },
      ],
    };
    const probeResult = await derive(probeSlice, version);
    if (JSON.stringify(probeResult.beliefs_v2) !== JSON.stringify(result.beliefs_v2) ||
        JSON.stringify(probeResult.state_vector) !== JSON.stringify(result.state_vector)) {
      f37DriftCount += 1;
    }
    return result;
  };
  return {
    derive: auditedDerive,
    auditedCalls: () => auditedCount,
    getHardGates: (): ShadowHardGates => ({
      tristateMislabelCount: extraTristate + mislabeled.size,
      assistedContaminationCount: extraAssisted + assistedContaminationCount,
      f37DriftCount: extraF37 + f37DriftCount,
    }),
    mislabeledKcIds: () => [...mislabeled].sort(),
  };
}
