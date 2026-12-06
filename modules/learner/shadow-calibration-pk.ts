import type { MasteryBeliefV2, ShadowCalibrationPkWire } from '@mangekyo/kernel';
import type { CognitionOutput, retentionSlice } from './views/retention.ts';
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
  readonly brierDelta: number | null; readonly logLossDelta: number | null; readonly eceDelta: number | null;
  readonly coverageDelta: number | null; readonly intervalCoverageDelta: number | null; readonly baselineBeatMargin: number | null;
  readonly contaminatedCount: number; readonly missingIndependentCount: number; readonly nextEvidenceNeeded: number;
  readonly hardGates: ShadowHardGates; readonly hardGatePassed: boolean;
  readonly recorded: ShadowModelScorecard; readonly shadow: ShadowModelScorecard; readonly baseline: ShadowModelScorecard;
  readonly memoryLayerBoundary: 'read_only_proposal';
};
export type CognitionHardGateResult = CognitionOutput & { readonly beliefs_v2?: readonly MasteryBeliefV2[] };
export type CognitionHardGateDerive = (slice: ReturnType<typeof retentionSlice>, version: string) => Promise<CognitionHardGateResult>;

type AssertWire<T extends U, U> = T;
type _ShadowCalibrationPkWireCheck = AssertWire<ShadowCalibrationPkReport, ShadowCalibrationPkWire>;

const EPS = 1e-12;
const clamp01 = (v: number, fb: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fb);
const nonNeg = (v: number, fb: number) => (Number.isFinite(v) ? Math.max(0, v) : fb);
const sub = (a: number | null, b: number | null) => (a !== null && b !== null ? a - b : null);

function resolveThresholds(t?: ShadowPromotionThresholds): ResolvedShadowPromotionThresholds {
  return {
    minEligibleSamples: Math.max(1, Math.floor(Number.isFinite(t?.minEligibleSamples ?? 20) ? (t?.minEligibleSamples ?? 20) : 20)),
    maxCoverageDrop: clamp01(t?.maxCoverageDrop ?? 0.05, 0.05),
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

function scorecard(summary: RetentionReplaySummary['recorded']): ShadowModelScorecard {
  const ext = summary as RetentionReplaySummary['recorded'] & { readonly logLoss?: number | null; readonly intervalCoverage?: number | null };
  return {
    eligible: summary.eligible, scored: summary.scored, probabilityCoverage: summary.probabilityCoverage,
    brier: summary.brier, logLoss: ext.logLoss ?? null, intervalCoverage: ext.intervalCoverage ?? null,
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

export function evaluateShadowCalibrationPk(
  replaySummary: CalibrationSummary,
  thresholds?: ShadowPromotionThresholds,
  hardGates?: ShadowHardGatesInput,
): ShadowCalibrationPkReport {
  const resolved = resolveThresholds(thresholds);
  const meta = replaySummary as RetentionReplaySummary & {
    readonly method?: { readonly id?: string; readonly version?: string } | string;
    readonly shadowMethod?: string;
    readonly shadowMethods?: readonly { readonly id?: string; readonly version?: string }[];
  };
  const hardGatesRequired = resolved.requireHardGates || isTristateMethodRef(meta.shadowMethod) ||
    isTristateMethodRef(meta.method) || (Array.isArray(meta.shadowMethods) && meta.shadowMethods.some(isTristateMethodRef));

  const missingHardGates: string[] = [];
  const readGate = (key: keyof ShadowHardGates, label: string) => {
    const raw = hardGates?.[key];
    if (raw === undefined) { if (hardGatesRequired) missingHardGates.push(label); return 0; }
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && Number.isInteger(raw)) return raw;
    missingHardGates.push(`${label}非法`);
    return 0;
  };
  const resolvedGates: ShadowHardGates = {
    tristateMislabelCount: readGate('tristateMislabelCount', '三态误标计数'),
    assistedContaminationCount: readGate('assistedContaminationCount', '受助污染计数'),
    f37DriftCount: readGate('f37DriftCount', 'F37 漂移计数'),
  };
  const hardGatePassed = missingHardGates.length === 0 && resolvedGates.tristateMislabelCount === 0 &&
    resolvedGates.assistedContaminationCount === 0 && resolvedGates.f37DriftCount === 0;

  const paired = replaySummary.paired;
  const fullRec = scorecard(replaySummary.recorded);
  const fullSha = scorecard(replaySummary.shadow);
  const fullBase = scorecard(replaySummary.baseline);
  const cmpRec = paired ? scorecard(paired.recorded) : fullRec;
  const cmpSha = paired ? scorecard(paired.shadow) : fullSha;
  const cmpBase = scorecard(paired?.baselineCommon.baseline ?? replaySummary.baseline);
  const baseSha = paired ? scorecard(paired.baselineCommon.shadow) : cmpSha;
  const recorded: ShadowModelScorecard = { ...cmpRec, probabilityCoverage: fullRec.probabilityCoverage };
  const shadow: ShadowModelScorecard = { ...cmpSha, probabilityCoverage: fullSha.probabilityCoverage };
  const baseline: ShadowModelScorecard = { ...cmpBase, probabilityCoverage: fullBase.probabilityCoverage };
  const usableSamples = paired ? paired.recorded.eligible : 0;
  const nextEvidenceNeeded = Math.max(0, resolved.minEligibleSamples - usableSamples);
  const contaminatedCount = replaySummary.recorded.contaminated;
  const missingIndependentCount = replaySummary.recorded.missingIndependent;

  const reportBase = {
    thresholds: resolved,
    calibrationCurve: calibrationCurve(replaySummary),
    brierDelta: sub(recorded.brier, shadow.brier),
    logLossDelta: sub(recorded.logLoss, shadow.logLoss),
    eceDelta: sub(recorded.calibrationError, shadow.calibrationError),
    coverageDelta: sub(fullSha.probabilityCoverage, fullRec.probabilityCoverage),
    intervalCoverageDelta: sub(shadow.intervalCoverage, recorded.intervalCoverage),
    baselineBeatMargin: sub(baseline.brier, baseSha.brier),
    contaminatedCount, missingIndependentCount, nextEvidenceNeeded,
    hardGates: resolvedGates, hardGatePassed, recorded, shadow, baseline,
    memoryLayerBoundary: 'read_only_proposal' as const,
  };

  if (!hardGatePassed) {
    const failures = [
      ...(missingHardGates.length ? [`缺少必填硬门禁审计（${missingHardGates.join('、')}）`] : []),
      ...(resolvedGates.tristateMislabelCount > 0 ? [`三态误标 ${resolvedGates.tristateMislabelCount} 次`] : []),
      ...(resolvedGates.assistedContaminationCount > 0 ? [`受助污染 ${resolvedGates.assistedContaminationCount} 次`] : []),
      ...(resolvedGates.f37DriftCount > 0 ? [`F37 漂移 ${resolvedGates.f37DriftCount} 次`] : []),
    ];
    return { ...reportBase, verdict: 'keep_active', verdictReason: `硬门禁未通过（${failures.join('，')}），禁止晋升，继续保持当前线上模型。` };
  }

  const insufficient = !paired || usableSamples < resolved.minEligibleSamples ||
    recorded.eligible < resolved.minEligibleSamples || shadow.scored < resolved.minEligibleSamples ||
    recorded.scored < resolved.minEligibleSamples || recorded.brier === null || shadow.brier === null ||
    recorded.calibrationError === null || shadow.calibrationError === null ||
    recorded.probabilityCoverage === null || shadow.probabilityCoverage === null;
  if (insufficient) {
    const reasons = [
      ...(!paired ? ['摘要未提供成对样本交集，无法进行公平 PK 对比'] : []),
      '独立有效样本不足或评测指标尚未齐备',
      ...(contaminatedCount > 0 ? [`受助或污染样本 ${contaminatedCount} 条不计入独立评测`] : []),
      `还需 ${nextEvidenceNeeded} 条独立有效样本`,
    ];
    return { ...reportBase, verdict: 'insufficient_sample', verdictReason: `${reasons.join('，')}。` };
  }

  const coverageOk = fullSha.probabilityCoverage !== null && fullRec.probabilityCoverage !== null &&
    fullSha.probabilityCoverage >= fullRec.probabilityCoverage - resolved.maxCoverageDrop - EPS;
  const intervalCoverageOk = resolved.minIntervalCoverage <= 0 ||
    (shadow.intervalCoverage !== null && shadow.intervalCoverage >= resolved.minIntervalCoverage - EPS);
  const brierWins = shadow.brier <= recorded.brier - resolved.minBrierImprovement + EPS;
  const logLossFinite = shadow.logLoss !== null && recorded.logLoss !== null && Number.isFinite(shadow.logLoss) && Number.isFinite(recorded.logLoss);
  const logLossRegressed = logLossFinite && shadow.logLoss > recorded.logLoss + EPS;
  const logLossWins = resolved.minLogLossImprovement <= 0 ? !logLossRegressed : (logLossFinite && shadow.logLoss <= recorded.logLoss - resolved.minLogLossImprovement + EPS);
  const eceWins = shadow.calibrationError <= recorded.calibrationError - resolved.minCalibrationImprovement + EPS;
  const baselineOk = baseline.brier === null || (baseSha.brier !== null && baseSha.brier <= baseline.brier + EPS);

  if (coverageOk && intervalCoverageOk && brierWins && logLossWins && !logLossRegressed && eceWins && baselineOk) {
    return { ...reportBase, verdict: 'shadow_wins_ready', verdictReason: 'Shadow 模型的 Brier 评分与校准误差在同一样本交集上显著更优，LogLoss 未退化、覆盖率与硬门禁达标且不劣于基准模型，可以进入提议阶段。' };
  }
  const regressions = [
    ...(!coverageOk ? ['概率覆盖率下降超过允许范围'] : []),
    ...(!intervalCoverageOk ? [shadow.intervalCoverage === null ? '缺少有效区间覆盖率' : '区间覆盖率低于允许门槛'] : []),
    ...(!baselineOk ? ['Brier 评分劣于基准模型'] : []),
    ...(shadow.brier > recorded.brier + resolved.minBrierImprovement - EPS ? ['Brier 评分出现退化'] : []),
    ...(logLossRegressed ? ['LogLoss 评分出现退化'] : []),
    ...(shadow.calibrationError > recorded.calibrationError + resolved.minCalibrationImprovement - EPS ? ['校准误差出现退化'] : []),
  ];
  if (regressions.length) return { ...reportBase, verdict: 'keep_active', verdictReason: `${regressions.join('，')}，继续保持当前线上模型。` };
  const tiedReasons = [
    ...(!brierWins ? ['Brier 评分改善未达门槛'] : []),
    ...(!logLossWins ? ['LogLoss 改善未达门槛'] : []),
    ...(!eceWins ? ['校准误差改善未达门槛'] : []),
  ];
  return { ...reportBase, verdict: 'tied_keep_active', verdictReason: `Shadow 模型与当前线上模型尚未拉开足够优势（${tiedReasons.join('，')}），继续保持当前线上模型。` };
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

function validateExtraGateCount(raw: number | undefined, name: string): number {
  if (raw === undefined) return 0;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) {
    throw new RangeError(`Invalid hard gate audit count for ${name}: expected a non-negative integer`);
  }
  return raw;
}

export function createCognitionHardGateAuditor(derive: CognitionHardGateDerive, extra?: Partial<ShadowHardGates>) {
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
    for (const kcId of assertCognitionTristateInvariant(result).mislabeledKcIds) mislabeled.add(kcId);
    if (slice.events.some(event => event.help_level !== 'independent')) {
      const indepOnly = await derive({ ...slice, events: slice.events.filter(e => e.help_level === 'independent') }, version);
      const observedMap = (res: CognitionHardGateResult) => new Map(
        (res.beliefs_v2 ?? [])
          .filter((b): b is Extract<MasteryBeliefV2, { state: 'observed' }> => b.state === 'observed')
          .map(b => [b.kc_id, `${b.probability}:${b.stability_days}`]),
      );
      const fullMap = observedMap(result);
      const cleanMap = observedMap(indepOnly);
      if (fullMap.size !== cleanMap.size || [...fullMap].some(([k, v]) => cleanMap.get(k) !== v)) assistedContaminationCount += 1;
    }
    const firstObserved = (result.beliefs_v2 ?? []).find(b => b.state === 'observed');
    const probeResult = await derive({
      ...slice,
      candidate_pool: [...slice.candidate_pool, { ref: '__f37_audit_unanswered__', concept_ids: firstObserved ? [firstObserved.kc_id] : ['__f37_audit_kc__'], item_novelty: 'transfer' as const, est_min: 3 }],
    }, version);
    if (JSON.stringify(probeResult.beliefs_v2) !== JSON.stringify(result.beliefs_v2) ||
        JSON.stringify(probeResult.state_vector) !== JSON.stringify(result.state_vector)) f37DriftCount += 1;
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
