import type { CandidatePolicy } from '../../../kernel/src/derivations/candidate.ts';
import { parseManifest, readEffectiveDerivation, readSlotStatus, type DbTransaction, type FactSnapshot, type ReadTransaction, type Tick } from '../../../kernel/src/index.ts';
import { requestCatalogedWork } from '../../../kernel/src/work/index.ts';
import { settledAssessmentState, type AssessmentRevisionRef, type FormalAssessmentValue } from '../../../modules/activity/views/assessment-values.ts';
import { manifestEpochsMatch, projectFormalAssessmentFallback } from '../../../modules/learner/diagnosis-slice.ts';
import { stableId } from '../core/index.ts';
import { manifestValidFor } from './shared.ts';

export const assessmentExecutionFailed = '自动评估执行失败。';
export const assessmentInputsBlocked = '冻结依据已变化或不可读取。';
export type AssessmentScope = { releaseRef: AssessmentRevisionRef; submissionRef: AssessmentRevisionRef; releaseEpoch: string; submissionEpoch: string };

export const formalAssessmentSlotKey = (type: string, release: AssessmentRevisionRef, submission: AssessmentRevisionRef) =>
  stableId(type, release.id, String(release.rev), submission.id, String(submission.rev));

export async function registerFormalAssessment(tx: DbTransaction, tick: Tick, policy: CandidatePolicy, release: FactSnapshot, submission: FactSnapshot) {
  const scope: AssessmentScope = {
    releaseRef: { id: release.ref.id, rev: release.ref.rev }, submissionRef: { id: submission.ref.id, rev: submission.ref.rev },
    releaseEpoch: release.accessEpoch, submissionEpoch: submission.accessEpoch,
  };
  await requestCatalogedWork(tx, tick, { slotType: policy.slot.type, slotKey: formalAssessmentSlotKey(policy.slot.type, scope.releaseRef, scope.submissionRef), deriver: policy.deriver }, JSON.stringify(scope));
}

export async function readFormalAssessment(
  tx: ReadTransaction, type: string, releaseRef: AssessmentRevisionRef, submissionRef: AssessmentRevisionRef, purpose: string,
  expectedEpochs?: { readonly releaseEpoch?: string; readonly submissionEpoch?: string },
) {
  const slotKey = formalAssessmentSlotKey(type, releaseRef, submissionRef);
  const [status, current] = await Promise.all([readSlotStatus(tx, type, slotKey), readEffectiveDerivation(tx, { slotType: type, slotKey, requireCurrent: true })]);
  const refs = { releaseRef, submissionRef };
  const envelope = current?.value as { kind?: string; value?: FormalAssessmentValue } | null | undefined;
  if (current && envelope?.kind === 'value' && envelope.value) {
    const manifest = parseManifest(current.manifest);
    if (!(await manifestValidFor(tx, manifest, purpose)) || !manifestEpochsMatch(manifest, releaseRef.id, submissionRef.id, expectedEpochs)) {
      return { ...refs, state: 'blocked' as const, reason: assessmentInputsBlocked, score: null };
    }
    return { ...refs, ...envelope.value, state: settledAssessmentState(envelope.value), derivationId: current.id };
  }
  return projectFormalAssessmentFallback(status ? { last_error: status.lastError as { readonly status: string; readonly reason: string } | null } : undefined, refs, assessmentExecutionFailed);
}
