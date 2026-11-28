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

export async function runShadowCognitionV4Comparison(
  history: Iterable<RetentionHistoryEntry> | AsyncIterable<RetentionHistoryEntry>,
  derive: (slice: ReturnType<typeof retentionSlice>, version: string) => Promise<CognitionV4Result>,
  options?: {
    readonly thresholds?: ShadowPromotionThresholds;
    readonly hardGates?: Partial<ShadowHardGates>;
  },
): Promise<ShadowCognitionV4Comparison> {
  const method = readPythonRetentionMethod(cognitionV4MethodVersion);
  if (!method) throw new Error('cognition@4 retention method is not registered');
  const mislabeled = new Set<string>();
  const auditedDerive = async (slice: ReturnType<typeof retentionSlice>, version: string) => {
    const result = await derive(slice, version);
    const check = assertCognitionV4TristateInvariant(result);
    for (const kcId of check.mislabeledKcIds) mislabeled.add(kcId);
    return result;
  };
  const replay = await replayRetentionHistory(history, method, auditedDerive);
  const thresholds: ShadowPromotionThresholds = {
    minIntervalCoverage: 0.8,
    ...options?.thresholds,
  };
  const hardGates: ShadowHardGates = {
    tristateMislabelCount: (options?.hardGates?.tristateMislabelCount ?? 0) + mislabeled.size,
    assistedContaminationCount: options?.hardGates?.assistedContaminationCount ?? 0,
    f37DriftCount: options?.hardGates?.f37DriftCount ?? 0,
  };
  const pk = evaluateShadowCalibrationPk(replay, thresholds, hardGates);
  return { replay, pk, tristateMislabeledKcIds: [...mislabeled].sort() };
}
