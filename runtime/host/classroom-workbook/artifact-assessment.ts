import { sealCandidate, submitCandidate, type CandidatePolicy } from '../../../kernel/src/derivations/candidate.ts';
import { gatherSnapshot } from '../../../kernel/src/derivations/gather.ts';
import { createPropagationHooks, factId, isFactUnavailable, markSlotFailed, readSlotStatus, type Db, type ReadTransaction, type Revision } from '../../../kernel/src/host-api.ts';
import { failWork, readWork, type WorkRef } from '../../../kernel/src/work/index.ts';
import { artifactActionRecord } from '../../../modules/activity/artifact-action.ts';
import type { AssessmentPublicationTarget } from '../../../modules/activity/views/assessment-publication.ts';
import { assessmentRelease, assessmentSubmission, formalAssessmentValue, type AssessmentRelease, type AssessmentRevisionRef, type AssessmentSubmission } from '../../../modules/activity/views/assessment-values.ts';
import slot from '../../../modules/activity/slots/artifact-formal-assessment.ts';
import { evaluateSentenceBreaks, qualifySentenceBreakAssessment, sentenceBreakRelease, sentenceBreakWitness, type SentenceBreakPublicationEvidence } from '../../../modules/companion/sentence-break-assessment.ts';
import { artifactMount } from '../../../modules/content/artifact.ts';
import { sentenceBreakQuestion, type Artifact } from '../../../surfaces/shared/presentation/index.ts';
import { purpose, stableId, studioHost } from '../core/index.ts';
import { assessmentExecutionFailed, assessmentInputsBlocked, readFormalAssessment, type AssessmentScope } from './formal-assessment.ts';
import { sha256Canonical } from './shared.ts';

export const artifactAssessmentSlot = slot.type;
export const artifactAssessmentPolicy: CandidatePolicy = { slot, purpose, deriver: 'activity/artifact-formal-assessment-v1' };
const propagation = createPropagationHooks([]);
type FrozenInputs = { release: AssessmentRelease; submission: AssessmentSubmission };
class ArtifactAssessmentInputUnavailable extends Error {}

export type ReadArtifactAssessmentWitness = (target: AssessmentPublicationTarget, view: Artifact, predictionPrompt: string) => SentenceBreakPublicationEvidence | null | undefined;
export const artifactAssessmentDigest = (view: Artifact, predictionPrompt: string) => sha256Canonical({ view, predictionPrompt });
export const sentenceBreakGoldKey = (view: Artifact, prompt: string) => artifactAssessmentDigest({ ...view, id: 'sentence-break-gold' }, prompt);
export const readArtifactAssessment = (tx: ReadTransaction, releaseRef: AssessmentRevisionRef, submissionRef: AssessmentRevisionRef) =>
  readFormalAssessment(tx, artifactAssessmentSlot, releaseRef, submissionRef, purpose);

function releaseFor(ref: AssessmentRevisionRef, view: Artifact, prompt: string, rules: unknown) {
  const { itemId, slotId, breakpointIds } = sentenceBreakQuestion(view);
  const digest = artifactAssessmentDigest(view, prompt);
  if (Array.isArray(rules)) return sentenceBreakRelease(ref, itemId, slotId, breakpointIds, digest, rules);
  if (!rules || typeof rules !== 'object' || !('alternatives' in rules) || Object.keys(rules).some(k => k !== 'alternatives' && k !== 'maxBreaks')) throw new Error('断句规则须包含完整断法。');
  const limit = 'maxBreaks' in rules ? rules.maxBreaks : undefined;
  if (limit !== undefined && typeof limit !== 'number') throw new Error('断点上限须为正整数。');
  return sentenceBreakRelease(ref, itemId, slotId, breakpointIds, digest, rules.alternatives, limit === undefined ? {} : { maxBreaks: limit });
}

export const defaultReadArtifactAssessmentWitness: ReadArtifactAssessmentWitness = (target, view, predictionPrompt) => {
  try {
    const { itemId } = sentenceBreakQuestion(view);
    const registry = process.env.MANGEKYO_SENTENCE_BREAK_GOLD;
    if (itemId !== target.itemId || !registry) return null;
    const gold = (JSON.parse(registry) as Record<string, { rules: unknown; partial: { ids: string[]; earned: number } | null }>)[sentenceBreakGoldKey(view, predictionPrompt)];
    if (!gold || gold.partial === undefined) return null;
    return sentenceBreakWitness(releaseFor(target.releaseRef, view, predictionPrompt, gold.rules), gold.partial, tag => ({ id: factId(stableId('builtin-sb-witness', target.releaseRef.id, String(target.releaseRef.rev), itemId, tag)), rev: 1 as Revision }));
  } catch { return null; }
};

export function qualifyArtifactAssessment(releaseRef: AssessmentRevisionRef, view: Artifact, predictionPrompt: string, alternatives: unknown, readWitness?: ReadArtifactAssessmentWitness) {
  return qualifySentenceBreakAssessment(releaseFor(releaseRef, view, predictionPrompt, alternatives), target => readWitness?.(target, view, predictionPrompt), (witness, sample) => ({
    id: factId(stableId('sentence-break-verification', releaseRef.id, String(releaseRef.rev), witness.id, String(witness.rev), sample.id, String(sample.rev))), rev: 1 as Revision,
  }));
}

export async function executeArtifactAssessment(db: Db, ref: WorkRef, terminalFailure: boolean) {
  const host = studioHost(db);
  const work = await readWork(db, ref);
  if (work?.slotType !== artifactAssessmentSlot || work.deriver !== artifactAssessmentPolicy.deriver) return;
  const row = await host.snapshot(tx => readSlotStatus<AssessmentScope>(tx, artifactAssessmentSlot, work.slotKey));
  if (!row) throw new Error('Artifact assessment is missing its frozen scope');
  const { releaseRef, submissionRef, releaseEpoch, submissionEpoch } = row.scopeKeys;
  try {
    const snapshot = await gatherSnapshot(db, { learner: host.learner, purpose }, async ({ read }) => {
      const [mount, action] = await Promise.all([read.fact(releaseRef.id, { mode: 'pinned', rev: releaseRef.rev }), read.fact(submissionRef.id, { mode: 'pinned', rev: submissionRef.rev })]);
      if (mount.type !== 'content.mountedArtifact' || action.type !== 'activity.artifactAction' || mount.accessEpoch !== releaseEpoch || action.accessEpoch !== submissionEpoch) throw new ArtifactAssessmentInputUnavailable();
      const { assessment } = artifactMount(mount.value);
      const record = artifactActionRecord(action.value);
      if (!assessment || record.mountId !== mount.ref.id) throw new ArtifactAssessmentInputUnavailable();
      const release = assessmentRelease(assessment.release);
      const submission = assessmentSubmission(record.submission, release);
      if (release.releaseRef.id !== releaseRef.id || release.releaseRef.rev !== releaseRef.rev || submission.submissionRef.id !== submissionRef.id || submission.submissionRef.rev !== submissionRef.rev) throw new ArtifactAssessmentInputUnavailable();
      return { kind: 'input', data: { release, submission }, effects: [] };
    });
    const sealed = await sealCandidate(db, ref, artifactAssessmentPolicy, snapshot);
    if (sealed.kind !== 'sealed') return;
    if (terminalFailure) {
      await submitCandidate(db, ref, artifactAssessmentPolicy, sealed.id, { kind: 'failed', reason: assessmentExecutionFailed }, propagation);
      return;
    }
    const { release, submission } = sealed.plan.data as FrozenInputs;
    await submitCandidate(db, ref, artifactAssessmentPolicy, sealed.id, { kind: 'value', value: formalAssessmentValue(release, submission, evaluateSentenceBreaks(release, submission), []) }, propagation);
  } catch (error) {
    if (!(isFactUnavailable(error) || error instanceof ArtifactAssessmentInputUnavailable)) throw error;
    await failWork(db, ref, tx => markSlotFailed(tx, artifactAssessmentSlot, work.slotKey, { status: 'blocked', reason: assessmentInputsBlocked }));
  }
}
