import { isDeepStrictEqual } from 'node:util';
import * as k from '@mangekyo/kernel';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { isLocalQuestionCriterion } from '@mangekyo/module-activity/views/question-assessment';
import { settledAssessmentState, type AssessmentRelease, type AssessmentRevisionRef, type FormalAssessmentValue } from '@mangekyo/module-activity/views/assessment-values';
import { verifyWorkbookAttachmentManifestInputs } from '@mangekyo/module-activity/views/workbook-attachments';
import {
  workbookAttemptType, workbookFormalAssessmentType, workbookPaper, workbookPaperType, WorkbookSourceMismatch,
} from '@mangekyo/module-activity/views/workbook-values';
import * as wb from '@mangekyo/module-activity/views/workbook-assessment-values';
import { readFrozenWorkbookBank } from '@mangekyo/module-activity/views/workbook-bank';
import { manifestEpochsMatch, projectFormalAssessmentFallback } from '@mangekyo/module-learner/views/diagnosis-slice';
import { stableId } from './identity.ts';
import { grantsPurpose, manifestValidFor } from './read-support.ts';

export const assessmentExecutionFailed = '自动评估执行失败。';
export const assessmentInputsBlocked = '冻结依据已变化或不可读取。';
export type AssessmentScope = {
  releaseRef: AssessmentRevisionRef;
  submissionRef: AssessmentRevisionRef;
  releaseEpoch: string;
  submissionEpoch: string;
};

export const formalAssessmentSlotKey = (type: string, release: AssessmentRevisionRef, submission: AssessmentRevisionRef) =>
  stableId(type, release.id, String(release.rev), submission.id, String(submission.rev));

const workbookAssessmentSlot = workbookFormalAssessmentType;
export const isAssessmentReadFailure = (error: unknown) =>
  k.isFactUnavailable(error) || error instanceof WorkbookSourceMismatch || error instanceof wb.AssessmentInputUnavailable;

export async function readFormalAssessment(
  tx: k.ReadTransaction,
  type: string,
  releaseRef: AssessmentRevisionRef,
  submissionRef: AssessmentRevisionRef,
  purpose: string,
  expectedEpochs?: { readonly releaseEpoch?: string; readonly submissionEpoch?: string },
) {
  const slotKey = formalAssessmentSlotKey(type, releaseRef, submissionRef);
  const [status, current] = await Promise.all([
    k.readSlotStatus(tx, type, slotKey),
    k.readEffectiveDerivation(tx, { slotType: type, slotKey, requireCurrent: true }),
  ]);
  const refs = { releaseRef, submissionRef };
  const envelope = current?.value as { kind?: string; value?: FormalAssessmentValue } | null | undefined;
  if (current && envelope?.kind === 'value' && envelope.value) {
    const manifest = k.parseManifest(current.manifest);
    if (
      !(await manifestValidFor(tx, manifest, purpose)) ||
      !manifestEpochsMatch(manifest, releaseRef.id, submissionRef.id, expectedEpochs)
    ) {
      return { ...refs, state: 'blocked' as const, reason: assessmentInputsBlocked, score: null };
    }
    return { ...refs, ...envelope.value, state: settledAssessmentState(envelope.value), derivationId: current.id };
  }
  return projectFormalAssessmentFallback(
    status ? { last_error: status.lastError as { readonly status: string; readonly reason: string } | null } : undefined,
    refs,
    assessmentExecutionFailed,
  );
}

const factReader = (tx: k.ReadTransaction, use: string, maySend?: (fact: k.FactSnapshot) => boolean) =>
  maySend ? k.createAuthorizedFactReader(tx, use, maySend) : k.createCommandReadContext(tx, use);

export async function authorizeBankBasis(
  tx: k.ReadTransaction,
  release: AssessmentRevisionRef,
  purpose = storagePurpose,
  maySend?: (fact: k.FactSnapshot) => boolean,
) {
  const read = factReader(tx, purpose, maySend);
  const paper = await read.fact(release.id, { mode: 'pinned', rev: release.rev });
  if (paper.type !== workbookPaperType) throw new wb.AssessmentInputUnavailable();
  await readFrozenWorkbookBank(read, workbookPaper(paper.value));
}

export async function readSavedWorkbookAssessment(
  tx: k.ReadTransaction,
  releaseRef: AssessmentRevisionRef,
  submission: k.FactSnapshot,
  paper: k.FactSnapshot,
  cutoff?: k.Tick,
  requiredPurpose = storagePurpose,
  maySend?: (fact: k.FactSnapshot) => boolean,
) {
  if (paper.ref.id !== releaseRef.id || submission.type !== workbookAttemptType || paper.type !== workbookPaperType) return;
  const selectedPolicy = wb.workbookAssessmentPolicyFor(workbookPaper(paper.value));
  if (
    ![paper, submission].every(
      f => grantsPurpose(f.purpose, selectedPolicy.purpose) && grantsPurpose(f.purpose, requiredPurpose) && (!maySend || maySend(f)),
    )
  )
    return;
  if (selectedPolicy === wb.workbookBankAssessmentPolicy) await authorizeBankBasis(tx, releaseRef, requiredPurpose, maySend);
  const expectedRelease = JSON.parse(JSON.stringify(releaseRef)) as unknown;
  const bestSlot = (await k.listSlotStates(tx, { slotTypes: [workbookAssessmentSlot] }))
    .map(slot => ({ slot, scope: slot.scopeKeys as Partial<AssessmentScope> | null }))
    .filter((e): e is { slot: Awaited<ReturnType<typeof k.listSlotStates>>[number]; scope: AssessmentScope } => {
      const subRev = Number(e.scope?.submissionRef?.rev);
      return Boolean(
        e.scope?.releaseRef && isDeepStrictEqual(e.scope.releaseRef, expectedRelease) &&
        e.scope.submissionRef?.id === submission.ref.id && Number.isInteger(subRev) && subRev <= submission.ref.rev,
      );
    })
    .sort((a, b) => Number(b.scope.submissionRef.rev) - Number(a.scope.submissionRef.rev))[0];
  const derivId = bestSlot?.slot.currentId ?? bestSlot?.slot.lastId;
  if (!bestSlot || !derivId) return;
  const [deriv] = await k.readSlotDerivations(tx, {
    slotTypes: [workbookAssessmentSlot], slotKey: bestSlot.slot.slotKey, id: derivId, derivers: [selectedPolicy.deriver],
    isShadow: false, limit: 1,
  });
  if (!deriv) return;
  const stateOk =
    (deriv.id === bestSlot.slot.currentId && deriv.lifecycle === 'effective' && deriv.invalidatedTick === null) ||
    (bestSlot.slot.currentId === null && deriv.lifecycle === 'stale' &&
      (deriv.error as { reason?: unknown } | null)?.reason === 'fact-access-changed');
  const usable =
    stateOk && isDeepStrictEqual(deriv.scopeKeys, bestSlot.slot.scopeKeys) && deriv.effectiveTick !== null &&
    BigInt(deriv.effectiveTick) >= BigInt(deriv.gatherTick) && deriv.selectionEndedTick === null &&
    (cutoff === undefined || BigInt(deriv.effectiveTick) <= BigInt(cutoff));
  const envelope = usable ? (deriv.value as { kind?: unknown; value?: FormalAssessmentValue } | null) : null;
  if (envelope?.kind !== 'value' || !envelope.value) return;
  const { value } = envelope;
  const { submissionRef, releaseEpoch, submissionEpoch } = bestSlot.scope;
  if (!wb.sameAssessmentRef(value.result.releaseRef, releaseRef) || !wb.sameAssessmentRef(value.result.submissionRef, submissionRef))
    return;
  const manifest = k.parseManifest(deriv.manifest);
  if (manifest.learner !== tx.learner || manifest.purpose !== selectedPolicy.purpose || manifest.inputs.length < 2) return;
  for (const [original, current, epoch, mode] of [
    [releaseRef, paper.ref, releaseEpoch, 'pinned'],
    [submissionRef, submission.ref, submissionEpoch, 'following'],
  ] as const) {
    if (
      !manifest.inputs.some(
        input =>
          input.kind === 'fact' &&
          input.id === original.id &&
          input.rev === original.rev &&
          input.accessEpoch === epoch &&
          input.mode === mode,
      ) ||
      !(await k.revisionsOnlyChangeGrants(tx, original.id, original.rev, current.rev))
    )
      return;
  }
  const extra = manifest.inputs.filter(
    input =>
      !(
        input.kind === 'fact' &&
        ((input.id === releaseRef.id && input.mode === 'pinned') || (input.id === submissionRef.id && input.mode === 'following'))
      ),
  );
  if (
    extra.length !== manifest.inputs.length - 2 ||
    (extra.length &&
      !(await verifyWorkbookAttachmentManifestInputs(
        k.createCommandReadContext(tx, selectedPolicy.purpose),
        extra,
        isAssessmentReadFailure,
      )))
  )
    return;
  return {
    ...(selectedPolicy === wb.workbookBankAssessmentPolicy ? wb.publicBankAssessment(value) : value),
    releaseRef,
    submissionRef,
    state: settledAssessmentState(value),
    derivationId: deriv.id,
  };
}

export type WorkbookAssessmentReadAccess = {
  readonly purpose?: string;
  readonly maySend?: (fact: k.FactSnapshot) => boolean;
  readonly releaseEpoch?: string;
  readonly submissionEpoch?: string;
};

export async function readWorkbookAssessment(
  tx: k.ReadTransaction,
  release: AssessmentRelease,
  submissionRef: AssessmentRevisionRef,
  access?: WorkbookAssessmentReadAccess,
) {
  const use = access?.purpose ?? storagePurpose;
  const maySend = access?.maySend;
  const bank = release.items.some(item =>
    item.criteria.some(criterion => isLocalQuestionCriterion(criterion) || criterion.source.ref.id !== release.releaseRef.id),
  );
  const blocked = {
    releaseRef: release.releaseRef,
    submissionRef,
    state: 'blocked' as const,
    reason: assessmentInputsBlocked,
    score: null,
  };
  const openPair = async () => {
    const read = factReader(tx, use, maySend);
    const [submission, paper] = await Promise.all([
      read.fact(k.factId(submissionRef.id), { mode: 'following' }),
      read.fact(k.factId(release.releaseRef.id), { mode: 'following' }),
    ]);
    return { submission, paper };
  };
  let opened: { submission: k.FactSnapshot; paper: k.FactSnapshot } | undefined;
  try {
    if (bank) await authorizeBankBasis(tx, release.releaseRef, use, maySend);
    if (access) {
      opened = await openPair();
      if (
        !wb.sameAssessmentRef(opened.submission.ref, submissionRef) ||
        (access.releaseEpoch !== undefined && opened.paper.accessEpoch !== access.releaseEpoch) ||
        (access.submissionEpoch !== undefined && opened.submission.accessEpoch !== access.submissionEpoch)
      )
        return blocked;
    }
  } catch (error) {
    if (!isAssessmentReadFailure(error)) throw error;
    return blocked;
  }
  const result = await readFormalAssessment(
    tx,
    workbookAssessmentSlot,
    release.releaseRef,
    submissionRef,
    use,
    opened ? { releaseEpoch: opened.paper.accessEpoch, submissionEpoch: opened.submission.accessEpoch } : undefined,
  );
  if (bank && 'criteria' in result && result.criteria) return { ...result, ...wb.publicBankAssessment(result) };
  if (result.state !== 'blocked' || 'derivationId' in result) return result;
  try {
    const { submission, paper } = opened ?? (await openPair());
    if (wb.sameAssessmentRef(submission.ref, submissionRef))
      return (await readSavedWorkbookAssessment(tx, release.releaseRef, submission, paper, undefined, use, maySend)) ?? result;
  } catch (error) {
    if (!isAssessmentReadFailure(error)) throw error;
  }
  return result;
}
