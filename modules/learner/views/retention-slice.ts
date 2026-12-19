import type { CanonicalEvidenceSliceV2, ConceptGraphNodeV2, EvidenceEventV1, EvidenceEventV2, Tick } from '@mangekyo/kernel';
import { buildCanonicalEvidenceSliceV2, eventAttributionStatus, type EvidenceSliceAuthorizationV2 } from './evidence-slice-v2.ts';
import type { RetentionForecast, RetentionObservation, RetentionTarget } from './retention.ts';
import {
  evaluateShadowCalibrationPk, type RetentionReplaySummary, type ShadowHardGatesInput,
} from './shadow-calibration-pk.ts';
import { ULID_RE } from './mastery.ts';

export type ComparableRetentionRow = {
  readonly observation: RetentionObservation;
  readonly helpLevel: EvidenceEventV1['help_level'] | 'unknown';
  readonly novelty: EvidenceEventV1['item_novelty'];
  readonly concepts: readonly string[];
  readonly recordedAt: Tick;
  readonly duration?: number | undefined;
  readonly itemModel?: EvidenceEventV2['item_model'];
  readonly kliProfile?: ConceptGraphNodeV2['kli_profile'];
};
export type FreezeScopeLike = {
  readonly target: { readonly itemId: string; readonly condition: string };
  readonly window: { readonly through: string };
  readonly priorAttemptIds: readonly string[];
};

export function matchesRetentionFreezeScope(
  stored: FreezeScopeLike,
  expected: { readonly itemId: string; readonly condition: string; readonly through: string; readonly priorAttemptIds: readonly string[] },
): boolean {
  return stored.target.itemId === expected.itemId && stored.target.condition === expected.condition &&
    stored.window.through === expected.through && stored.priorAttemptIds.length === expected.priorAttemptIds.length &&
    stored.priorAttemptIds.every((id, index) => id === expected.priorAttemptIds[index]);
}

export function checkRetentionFreezeEligibility(input: {
  readonly condition: string; readonly sealed: boolean; readonly witnessedVariant: boolean; readonly supportsVariant: boolean;
}): string | null {
  return input.condition === 'variant' && (!input.sealed || !input.witnessedVariant || !input.supportsVariant)
    ? '变式保持预测需要受控题、有依据的变式交卷及支持变式的方法。' : null;
}

export function buildRetentionForecastPayload(input: {
  readonly snapshotTick: Tick; readonly cutoff: Tick; readonly target: RetentionTarget;
  readonly window: RetentionForecast['input']['window']; readonly targetDimensions: readonly string[];
  readonly rows: readonly ComparableRetentionRow[]; readonly method: string;
  readonly conceptGraph?: CanonicalEvidenceSliceV2['concept_graph']; readonly authorization?: EvidenceSliceAuthorizationV2;
}): { readonly ok: true; readonly value: {
  readonly target: RetentionTarget; readonly window: RetentionForecast['input']['window'];
  readonly observations: RetentionObservation[]; readonly canonicalEvidence: CanonicalEvidenceSliceV2; readonly method: string;
} } | { readonly ok: false; readonly message: string } {
  const observations: RetentionObservation[] = [];
  const events: EvidenceEventV2[] = [];
  const omissions: NonNullable<CanonicalEvidenceSliceV2['omissions']>[number][] = [];
  const inferredNodes = new Map<string, ConceptGraphNodeV2>((input.conceptGraph?.nodes ?? []).map(n => [n.kc_id, n]));
  for (const { observation, helpLevel, novelty, concepts, recordedAt, duration, itemModel, kliProfile } of input.rows) {
    if (observation.submittedAt > input.window.requestedAt || BigInt(recordedAt) > BigInt(input.cutoff)) {
      return { ok: false, message: '交卷在预测发起时尚未登记。' };
    }
    if (novelty === 'same') observations.push(observation);
    if (helpLevel === 'unknown') { omissions.push({ ref: observation.submission, reason: 'unwitnessed-independence' }); continue; }
    for (const kc of concepts) if (kliProfile && !inferredNodes.has(kc)) inferredNodes.set(kc, { kc_id: kc, kli_profile: kliProfile });
    const score = observation.result === 'unknown' ? undefined : (observation.scoreNorm ?? (observation.result === 'correct' ? 1 : 0));
    events.push({
      ref: observation.submission.id, rev: observation.submission.rev,
      fact_ref: { id: observation.submission.id, rev: observation.submission.rev },
      occurred_at: observation.submittedAt, concept_ids: concepts, item_novelty: novelty, help_level: helpLevel,
      outcome: observation.result, claim_ids: [], attribution_status: eventAttributionStatus({ concept_ids: concepts }),
      ...(observation.result === 'incorrect' && observation.errorStage !== undefined ? { error_stage: observation.errorStage } : {}),
      ...(score === undefined ? {} : { score_norm: score }),
      ...(duration === undefined ? {} : { effective_duration_ms: duration }),
      ...(itemModel ? { item_model: itemModel } : {}),
    });
  }
  observations.sort((a, b) => (BigInt(a.admittedAt) < BigInt(b.admittedAt) ? -1 : 1));
  const conceptGraph = input.conceptGraph || inferredNodes.size > 0
    ? { nodes: [...inferredNodes.values()], edges: input.conceptGraph?.edges ?? [] } : undefined;
  const canonicalEvidence = buildCanonicalEvidenceSliceV2({
    clock_watermark: input.snapshotTick, as_of_at: input.window.requestedAt,
    authorization: input.authorization ?? { purpose: ['cognition'], recipient_id: 'retention-forecast', inputs: [] },
    ...(conceptGraph ? { concept_graph: conceptGraph } : {}), events, omissions,
    constraints: { budget_min: null, locks: [], deadlines: [{ ref: input.target.paper.id, at: input.window.through }] },
    candidate_pool: [],
  });
  const [kcId] = input.targetDimensions;
  const target = kcId && input.targetDimensions.length === 1 ? { ...input.target, dimensions: { kcId } } : input.target;
  return { ok: true, value: { target, window: input.window, observations, canonicalEvidence, method: input.method } };
}

export function unwrapPythonRetentionOutcome(
  response: { readonly kind: 'failed'; readonly reason: string } | { readonly kind: string; readonly outcome: { readonly kind: string; readonly value?: unknown } },
): unknown {
  if (response.kind === 'failed') throw new Error((response as { readonly reason: string }).reason);
  const outcome = 'outcome' in response ? response.outcome : undefined;
  if (outcome?.kind !== 'value') throw new Error('Python 保持力方法未返回计算结果。');
  return outcome.value;
}

export function parseRetentionComparisonStart(input: Record<string, unknown>, isRegisteredMethod: (method: string) => boolean) {
  const { method, reconciliationKeys } = input;
  if (typeof method !== 'string' || !isRegisteredMethod(method) || !Array.isArray(reconciliationKeys) ||
      !reconciliationKeys.length || reconciliationKeys.length > 32 ||
      reconciliationKeys.some(key => typeof key !== 'string' || !ULID_RE.test(key)) ||
      new Set(reconciliationKeys).size !== reconciliationKeys.length) return null;
  return { method, keys: [...reconciliationKeys].sort() as string[] };
}

export function matchesRetentionComparisonPlan(
  stored: { readonly method: string; readonly pairs: readonly { readonly reconciliationKey: string }[] },
  method: string, keys: readonly string[],
): boolean {
  return stored.method === method && stored.pairs.length === keys.length && stored.pairs.every((p, i) => p.reconciliationKey === keys[i]);
}

export function projectRetentionComparisonState(key: string, jobState: string, valid: boolean, shadowRow?: { readonly value: unknown }) {
  if (!valid) return { key, state: 'stale' as const };
  if (jobState === 'blocked') return { key, state: 'blocked' as const };
  if (jobState !== 'satisfied') return { key, state: 'pending' as const };
  if (!shadowRow) return { key, state: 'stale' as const };
  let shadowCalibrationPk;
  try {
    const summary = shadowRow.value as RetentionReplaySummary & { hardGates?: ShadowHardGatesInput };
    shadowCalibrationPk = evaluateShadowCalibrationPk(summary, undefined, summary.hardGates);
  }
  catch { shadowCalibrationPk = undefined; }
  return { key, state: 'complete' as const, ...shadowRow, ...(shadowCalibrationPk === undefined ? {} : { shadowCalibrationPk }) };
}

export function checkPythonAttemptMeta(
  controlled: boolean, scopePaperId: string | undefined, attemptPaperId: string, requestedRev: number | undefined, actualRev: number,
): 'not_found' | 'basis_stale' | null {
  if (!controlled && scopePaperId && attemptPaperId !== scopePaperId) return 'not_found';
  return requestedRev !== undefined && requestedRev !== actualRev ? 'basis_stale' : null;
}

export function projectPythonAttemptRow<TResult extends string>(input: {
  readonly id: string; readonly paperId: string; readonly submittedAt: string; readonly controlled: boolean;
  readonly feedback: readonly { readonly questionId: string; readonly result: TResult }[];
  readonly effectiveDurationMs?: number | undefined; readonly formalScore?: { readonly earned: number; readonly maximum: number } | null | undefined;
}) {
  return {
    id: input.id, paper_id: input.paperId, submitted_at: input.submittedAt,
    ...(input.controlled ? { activity_kind: 'controlled_posttest' as const } : {}),
    results: input.feedback.map(({ questionId, result }) => ({ question_id: questionId, result })),
    ...(input.effectiveDurationMs === undefined ? {} : { effective_duration_ms: input.effectiveDurationMs }),
    ...(input.formalScore ? { formal_score: input.formalScore } : {}),
  };
}

export function buildPythonAttemptsResult<TRow, TCode extends string>(rows: TRow[], issues: { index: number; code: TCode }[]) {
  return rows.length
    ? { ok: true as const, rows, issues }
    : { ok: false as const, code: issues[0]!.code, field: 'refs' as const, message: '本次选择没有可用于计算的作答。', issues };
}
