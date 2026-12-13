import type { EvidenceEventV2, FactSnapshot } from '@mangekyo/kernel';
import { findAudioAsset } from './shadow-observation.ts';
import {
  mountedArtifactType, shadowObservation, shadowObservationType, shadowThinThreshold,
} from './shadow-observation-values.ts';
import { optionalRecord } from './validation.ts';

export const shadowEvidenceLabel = '跟读自评';
export const shadowRatingLabel = { correct: '这句我读对了', needs_work: '还差口气' } as const;
const warmupDelayMs = 24 * 60 * 60 * 1000;

/** Callers reopen both facts under the requested authorization before projecting. */
export function projectShadowObservationEvidence(
  observation: FactSnapshot, mount: FactSnapshot, asOf: string,
) {
  if (observation.type !== shadowObservationType || mount.type !== mountedArtifactType ||
      observation.ref.learner !== mount.ref.learner) return;
  const { mountId, mountRev, nodeId, note, selfAssessment } = shadowObservation(observation.value);
  if (!selfAssessment || mountId !== mount.ref.id || mountRev !== mount.ref.rev) return;
  const node = findAudioAsset(optionalRecord(mount.value)?.view, nodeId);
  const age = Date.parse(asOf) - Date.parse(selfAssessment.recordedAt);
  if (!node || !Number.isFinite(age) || age < 0) return;
  const { rating, recordedAt, consecutiveCorrect } = selfAssessment;
  return {
    ref: { id: observation.ref.id, rev: observation.ref.rev }, mountId, nodeId,
    sentence: node.label, sourceLabel: shadowEvidenceLabel, rating, ratingLabel: shadowRatingLabel[rating], recordedAt, note,
    needsWarmup: rating === 'needs_work' && age >= warmupDelayMs,
    thin: rating === 'correct' && consecutiveCorrect >= shadowThinThreshold,
  };
}

export type ShadowObservationEvidence = NonNullable<ReturnType<typeof projectShadowObservationEvidence>>;

/** Assisted events have zero weight in the independent mastery update. */
export function shadowCognitionEvent(observation: ShadowObservationEvidence, conceptId: string): EvidenceEventV2 {
  return {
    ref: observation.ref.id, rev: observation.ref.rev, fact_ref: observation.ref, occurred_at: observation.recordedAt,
    concept_ids: [conceptId], item_novelty: 'same', help_level: 'hinted', method: 'shadow_self_assessment',
    outcome: observation.rating === 'correct' ? 'correct' : 'incorrect',
    attribution_status: 'single_kc_fallback', claim_ids: [],
  };
}
