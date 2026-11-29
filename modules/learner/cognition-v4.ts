import type { MasteryBeliefV2 } from '@mangekyo/kernel';
import {
  evaluateRetention, freezeCognition, readPythonRetentionMethod, retentionBucketId, retentionSlice,
  type CognitionOutput, type RetentionForecast, type RetentionInput,
} from './retention.ts';
import { replayRetentionHistory, type RetentionHistoryEntry } from './retention-replay.ts';
import {
  evaluateShadowCalibrationPk, type ShadowCalibrationPkReport, type ShadowHardGates, type ShadowPromotionThresholds,
} from './shadow-calibration-pk.ts';

export const cognitionV4Method = 'learner/cognition@4' as const;
export const cognitionV4MethodVersion = 'cognition@4' as const;

export type PriorBundleSummary = {
  readonly version: string;
  readonly status: 'verified_file' | 'builtin_safe' | 'fallback_builtin_safe';
  readonly content_hash?: string;
  readonly fallback_reason?: string;
};

export type CognitionV4Result = Omit<CognitionOutput, 'beliefs_v2'> & {
  readonly method_version: 'cognition@4';
  readonly state: 'known' | 'unknown';
  readonly uncertainty:
    | { readonly kind: 'interval'; readonly low: number; readonly high: number }
    | { readonly kind: 'unknown'; readonly reason: string; readonly needed: string };
  readonly r_now?: number;
  readonly crossing_at?: string;
  readonly ranked_candidates: readonly {
    readonly ref: string;
    readonly info_gain: number;
    readonly est_min: number;
    readonly reason_code: string;
    readonly evidence_refs?: readonly { readonly ref: string; readonly rev: number }[];
  }[];
  readonly anomalies: readonly {
    readonly type: string;
    readonly refs: readonly string[];
    readonly evidence_refs?: readonly { readonly ref: string; readonly rev: number }[];
    readonly error_stage?: string;
  }[];
  readonly beliefs_v2: readonly MasteryBeliefV2[];
  readonly prior_bundle: PriorBundleSummary;
};

export type TristateInvariantCheck = {
  readonly ok: boolean;
  readonly mislabeledKcIds: readonly string[];
};

/**
 * Verifies the tristate projection iron rule: no KC whose `beliefs_v2` state is
 * `prior_belief` or `unknown` may ever appear as `state: 'known'` in `state_vector`.
 */
export function assertCognitionV4TristateInvariant(result: CognitionV4Result): TristateInvariantCheck {
  const stateByKc = new Map<string, MasteryBeliefV2['state']>();
  for (const belief of result.beliefs_v2) {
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

/**
 * Projects a `learner/cognition@4` result onto a frozen `RetentionForecast`.
 * Preserves the tristate boundary: `prior_belief` and `unknown` never project to
 * a `probabilistic` known forecast.
 */
export function projectCognitionV4RetentionEstimate(
  input: RetentionInput,
  output: CognitionV4Result,
): RetentionForecast {
  const method = readPythonRetentionMethod(cognitionV4MethodVersion);
  if (!method) throw new Error('cognition@4 retention method is not registered');
  const kcId = input.target.dimensions?.kcId ?? retentionBucketId(input);
  const belief = output.beliefs_v2.find(entry => entry.kc_id === kcId);
  if (belief && belief.state !== 'observed') {
    const reason = belief.state === 'prior_belief'
      ? `prior-belief-only:${belief.prior_reason}`
      : belief.reason;
    const needed = belief.state === 'unknown'
      ? (belief.needed[0] ?? 'independent-scored-attempt-in-target-dimension')
      : 'independent-scored-attempt-in-target-dimension';
    return evaluateRetention(method, input, { kind: 'unknown', reason, needed });
  }
  return freezeCognition(input, output);
}

export type ShadowCognitionV4Comparison = {
  readonly replay: Awaited<ReturnType<typeof replayRetentionHistory>>;
  readonly pk: ShadowCalibrationPkReport;
  readonly tristateMislabeledKcIds: readonly string[];
};

function validateExtraGateCount(raw: number | undefined, name: string): number {
  if (raw === undefined) return 0;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) {
    throw new RangeError(`Invalid hard gate audit count for ${name}: expected a non-negative integer`);
  }
  return raw;
}

export type CognitionV4Derive = (
  slice: ReturnType<typeof retentionSlice>,
  version: string,
) => Promise<CognitionV4Result>;

export function createCognitionV4HardGateAuditor(
  derive: CognitionV4Derive,
  extra?: Partial<ShadowHardGates>,
) {
  const extraTristate = validateExtraGateCount(extra?.tristateMislabelCount, 'tristateMislabelCount');
  const extraAssisted = validateExtraGateCount(extra?.assistedContaminationCount, 'assistedContaminationCount');
  const extraF37 = validateExtraGateCount(extra?.f37DriftCount, 'f37DriftCount');
  const mislabeled = new Set<string>();
  let assistedContaminationCount = 0;
  let f37DriftCount = 0;
  let auditedCount = 0;
  const auditedDerive: CognitionV4Derive = async (slice, version) => {
    const result = await derive(slice, version);
    auditedCount += 1;
    const check = assertCognitionV4TristateInvariant(result);
    for (const kcId of check.mislabeledKcIds) mislabeled.add(kcId);
    const hasAssisted = slice.events.some(event => event.help_level !== 'independent');
    if (hasAssisted) {
      const indepOnlySlice = {
        ...slice,
        events: slice.events.filter(event => event.help_level === 'independent'),
      };
      const indepOnly = await derive(indepOnlySlice, version);
      const observedMap = (res: CognitionV4Result) => new Map(
        res.beliefs_v2
          .filter((b): b is Extract<MasteryBeliefV2, { state: 'observed' }> => b.state === 'observed')
          .map(b => [b.kc_id, `${b.probability}:${b.stability_days}`]),
      );
      const fullMap = observedMap(result);
      const cleanMap = observedMap(indepOnly);
      if (fullMap.size !== cleanMap.size || [...fullMap].some(([k, v]) => cleanMap.get(k) !== v)) {
        assistedContaminationCount += 1;
      }
    }
    const firstObserved = result.beliefs_v2.find(b => b.state === 'observed');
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

export async function runShadowCognitionV4Comparison(
  history: Iterable<RetentionHistoryEntry> | AsyncIterable<RetentionHistoryEntry>,
  derive: CognitionV4Derive,
  options?: {
    readonly thresholds?: ShadowPromotionThresholds;
    readonly hardGates?: Partial<ShadowHardGates>;
  },
): Promise<ShadowCognitionV4Comparison> {
  const method = readPythonRetentionMethod(cognitionV4MethodVersion);
  if (!method) throw new Error('cognition@4 retention method is not registered');
  const auditor = createCognitionV4HardGateAuditor(derive, options?.hardGates);
  const replay = await replayRetentionHistory(history, method, auditor.derive);
  const thresholds: ShadowPromotionThresholds = {
    minIntervalCoverage: 0.8,
    ...options?.thresholds,
    requireHardGates: true,
  };
  const pk = evaluateShadowCalibrationPk(replay, thresholds, auditor.getHardGates());
  return { replay, pk, tristateMislabeledKcIds: auditor.mislabeledKcIds() };
}
