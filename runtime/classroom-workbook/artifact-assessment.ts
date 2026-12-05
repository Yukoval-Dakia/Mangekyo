import { createHash } from 'node:crypto';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { sealCandidate, submitCandidate, type CandidatePolicy } from '../../kernel/src/derivations/candidate.ts';
import { gatherSnapshot } from '../../kernel/src/derivations/gather.ts';
import {
  createPropagationHooks, factId, isFactUnavailable, markSlotFailed,
  readSlotStatus, type Db, type ReadTransaction, type Revision,
} from '../../kernel/src/host-api.ts';
import { failWork, readWork, type WorkRef } from '../../kernel/src/work/index.ts';
import { artifactActionRecord } from '../../modules/activity/artifact-action.ts';
import type { AssessmentPublicationTarget } from '../../modules/activity/assessment-publication.ts';
import { assessmentRelease, assessmentSubmission, formalAssessmentValue, type AssessmentRelease, type AssessmentRevisionRef, type AssessmentSubmission } from '../../modules/activity/assessment-values.ts';
import { evaluateSentenceBreaks, qualifySentenceBreakAssessment, sentenceBreakEvaluator, sentenceBreakRelease, type SentenceBreakPublicationEvidence } from '../../modules/activity/sentence-break-assessment.ts';
import slot from '../../modules/activity/slots/artifact-formal-assessment.ts';
import { artifactMount } from '../../modules/content/artifact.ts';
import { sentenceBreakQuestion, type Artifact } from '../../surfaces/shared/presentation/index.ts';
import { purpose, stableId, studioHost } from '../host-core/identity.ts';
import { assessmentExecutionFailed, assessmentInputsBlocked, readFormalAssessment, type AssessmentScope } from './formal-assessment.ts';

export const artifactAssessmentSlot = slot.type;
export const artifactAssessmentPolicy: CandidatePolicy = { slot, purpose, deriver: 'activity/artifact-formal-assessment-v1' };
const propagation = createPropagationHooks([]);
type FrozenInputs = { release: AssessmentRelease; submission: AssessmentSubmission };
class ArtifactAssessmentInputUnavailable extends Error {}

export type ReadArtifactAssessmentWitness = (target: AssessmentPublicationTarget, view: Artifact, predictionPrompt: string) => SentenceBreakPublicationEvidence | null | undefined;
export function artifactAssessmentDigest(view: Artifact, predictionPrompt: string) { return createHash('sha256').update(canonicalJsonString({ view, predictionPrompt })).digest('hex'); }

/** Built-in F30 chat check-question formalization witness for sentence-breaks@1 (zero env-module dependency). */
export const defaultReadArtifactAssessmentWitness: ReadArtifactAssessmentWitness = (target, view, predictionPrompt) => {
  try {
    const { itemId, slotId, breakpointIds } = sentenceBreakQuestion(view);
    if (itemId !== target.itemId) return null;
    const rawAlts = (view as unknown as { sentenceBreaks?: unknown }).sentenceBreaks;
    const alternatives = Array.isArray(rawAlts) && rawAlts.length === 2 ? rawAlts : null;
    if (!alternatives) return null;
    const release = sentenceBreakRelease(
      target.releaseRef, itemId, slotId, breakpointIds, artifactAssessmentDigest(view, predictionPrompt), alternatives,
    );
    const [left, right] = (release.items[0]!.criteria[0]!.parameters as { alternatives: [string[], string[]] }).alternatives;
    const leftOnly = left.find(id => !right.includes(id));
    const rightOnly = right.find(id => !left.includes(id));
    if (!leftOnly || !rightOnly) return null;
    const mixed = breakpointIds.filter(id => id === leftOnly || id === rightOnly);
    const makeRef = (tag: string) => ({ id: factId(stableId('builtin-sb-witness', target.releaseRef.id, String(target.releaseRef.rev), itemId, tag)), rev: 1 as Revision });
    const witnessRef = makeRef('witness');
    const sampleSpecs = [
      { kind: 'normal' as const, tag: 'left', ids: left },
      { kind: 'alternative' as const, tag: 'right', ids: right },
      { kind: 'partial' as const, tag: 'mixed', ids: mixed },
      { kind: 'negative' as const, tag: 'empty', ids: [] as string[] },
    ];
    const samples = sampleSpecs.map(spec => {
      const sampleRef = makeRef(spec.tag);
      const submission = assessmentSubmission({
        releaseRef: target.releaseRef,
        submissionRef: sampleRef,
        answers: [{ itemId, slotId, schemaVersion: release.items[0]!.slots[0]!.schemaVersion, path: '', value: { kind: 'structured', value: { kind: 'selection', ids: spec.ids } } }],
      }, release);
      return { sampleRef, submission, expected: evaluateSentenceBreaks(release, submission) };
    });
    return {
      witness: {
        ref: witnessRef,
        origin: 'independent-solution',
        releaseRef: target.releaseRef,
        frozenItem: release.items[0]!,
        requiredSampleRefs: samples.map(s => s.sampleRef),
        requiredCoverage: sampleSpecs.map((spec, i) => ({
          kind: spec.kind,
          criterionId: release.items[0]!.criteria[0]!.criterionId,
          sampleRef: samples[i]!.sampleRef,
        })),
      },
      samples,
    };
  } catch {
    return null;
  }
};
export function qualifyArtifactAssessment(releaseRef: AssessmentRevisionRef, view: Artifact, predictionPrompt: string, alternatives: unknown, readWitness?: ReadArtifactAssessmentWitness) {
  const { itemId, slotId, breakpointIds } = sentenceBreakQuestion(view);
  const release = sentenceBreakRelease(releaseRef, itemId, slotId, breakpointIds, artifactAssessmentDigest(view, predictionPrompt), alternatives);
  return qualifySentenceBreakAssessment(release, target => readWitness?.(target, view, predictionPrompt), (witness, sample) => ({
    id: factId(stableId('sentence-break-verification', releaseRef.id, String(releaseRef.rev), witness.id, String(witness.rev), sample.id, String(sample.rev))), rev: 1 as Revision,
  }));
}
export function readArtifactAssessment(tx: ReadTransaction, releaseRef: AssessmentRevisionRef, submissionRef: AssessmentRevisionRef) {
  return readFormalAssessment(tx, artifactAssessmentSlot, releaseRef, submissionRef, purpose);
}

export async function executeArtifactAssessment(db: Db, ref: WorkRef, terminalFailure: boolean) {
  const host = studioHost(db), learner = host.learner, work = await readWork(db, ref);
  if (work?.slotType !== artifactAssessmentSlot || work.deriver !== artifactAssessmentPolicy.deriver) return;
  const row = await host.snapshot(tx => readSlotStatus<AssessmentScope>(tx, artifactAssessmentSlot, work.slotKey));
  if (!row) throw new Error('Artifact assessment is missing its frozen scope');
  const { releaseRef, submissionRef, releaseEpoch, submissionEpoch } = row.scopeKeys;
  try {
    const snapshot = await gatherSnapshot(db, { learner, purpose }, async ({ read }) => {
      const mount = await read.fact(releaseRef.id, { mode: 'pinned', rev: releaseRef.rev }), action = await read.fact(submissionRef.id, { mode: 'pinned', rev: submissionRef.rev });
      if (mount.type !== 'content.mountedArtifact' || action.type !== 'activity.artifactAction' || mount.accessEpoch !== releaseEpoch || action.accessEpoch !== submissionEpoch)
        throw new ArtifactAssessmentInputUnavailable();
      const { assessment } = artifactMount(mount.value), record = artifactActionRecord(action.value);
      if (!assessment || record.mountId !== mount.ref.id) throw new ArtifactAssessmentInputUnavailable();
      const release = assessmentRelease(assessment.release), submission = assessmentSubmission(record.submission, release);
      if (release.releaseRef.id !== releaseRef.id || release.releaseRef.rev !== releaseRef.rev || submission.submissionRef.id !== submissionRef.id || submission.submissionRef.rev !== submissionRef.rev)
        throw new ArtifactAssessmentInputUnavailable();
      return { kind: 'input', data: { release, submission }, effects: [] };
    });
    const sealed = await sealCandidate(db, ref, artifactAssessmentPolicy, snapshot);
    if (sealed.kind !== 'sealed') return;
    if (terminalFailure) { await submitCandidate(db, ref, artifactAssessmentPolicy, sealed.id, { kind: 'failed', reason: assessmentExecutionFailed }, propagation); return; }
    const { release, submission } = sealed.plan.data as FrozenInputs;
    await submitCandidate(db, ref, artifactAssessmentPolicy, sealed.id, { kind: 'value', value: formalAssessmentValue(release, submission, evaluateSentenceBreaks(release, submission), []) }, propagation);
  } catch (error) {
    if (!(isFactUnavailable(error) || error instanceof ArtifactAssessmentInputUnavailable)) throw error;
    await failWork(db, ref, tx => markSlotFailed(tx, artifactAssessmentSlot, work.slotKey, { status: 'blocked', reason: assessmentInputsBlocked }));
  }
}
