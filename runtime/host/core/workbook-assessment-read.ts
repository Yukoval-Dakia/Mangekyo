import { isDeepStrictEqual } from 'node:util';
import * as k from '@mangekyo/kernel';
import { gradeManifestValid, querySlotDerivations, unchangedAssessmentBasis } from '@mangekyo/module-activity/views/learning-attempt-read';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { isLocalQuestionCriterion } from '@mangekyo/module-activity/views/question-assessment';
import { settledAssessmentState, type AssessmentRelease, type AssessmentRevisionRef, type FormalAssessmentValue } from '@mangekyo/module-activity/views/assessment-values';
import { readWorkbookQuestionAttachments, verifyWorkbookAttachmentManifestInputs } from '@mangekyo/module-activity/views/workbook-attachments';
import {
  workbookAssessmentPurpose, workbookAttempt, workbookAttemptType, workbookFormalAssessmentType,
  workbookPaper, workbookPaperType, WorkbookSourceMismatch,
  workbookRubricAssessmentType, workbookRubricAssessmentVersion,
} from '@mangekyo/module-activity/views/workbook-values';
import * as wb from '@mangekyo/module-activity/views/workbook-assessment-values';
import { readFrozenWorkbookBank } from '@mangekyo/module-activity/views/workbook-bank';
import { manifestEpochsMatch, projectFormalAssessmentFallback } from '@mangekyo/module-learner/views/diagnosis-slice';
import { listMemoryHolds } from './memory-holds.ts';
import { stableId } from './identity.ts';
import { factReader, grantsPurpose, manifestValidFor, trySync } from './read-support.ts';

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

const learningUse = (use: string) => use === 'teaching' || use === 'background-research';

export async function gradeAttachmentIds(
  tx: k.ReadTransaction, attemptId: string, paperId: string, questionId?: string, held?: ReadonlySet<string>,
) {
  const read = factReader(tx, storagePurpose);
  const submission = await k.readAvailable(() => read.fact(k.factId(attemptId), { mode: 'following' }));
  if (submission?.type !== workbookAttemptType) return;
  const attempt = workbookAttempt(submission.value);
  if (attempt.paperId !== paperId) return;
  if (!attempt.questionAttachments) return new Set<string>();
  const items = questionId === undefined ? attempt.paper.assessmentRelease?.items.map(item => item.itemId) : [questionId];
  if (!items) return;
  return boundAssessmentPhotos(tx, attempt, items, held ?? await listMemoryHolds(tx));
}

export async function boundAssessmentPhotos(
  tx: k.ReadTransaction, attempt: ReturnType<typeof workbookAttempt>, items: readonly string[], held: ReadonlySet<string>,
) {
  const ids = new Set<string>();
  const read = factReader(tx, storagePurpose);
  for (const item of items) {
    const expected = attempt.questionAttachments?.[item];
    if (!expected?.length) continue;
    const photos = await readWorkbookQuestionAttachments(async id => {
      if (held.has(id)) return null;
      return await k.readAvailable(() => read.fact(id, { mode: 'following', requirePurpose: workbookAssessmentPurpose })) ?? null;
    }, attempt, item);
    if (photos.length !== expected.length) return;
    for (const photo of photos) ids.add(photo.originalId);
  }
  return ids;
}

// Competition outputs identify attempts, without individual item IDs. Recheck every bound photo.
export async function competitionPhotosAllowed(
  tx: k.ReadTransaction, fact: k.FactSnapshot, held: ReadonlySet<string>,
) {
  if (fact.type !== workbookAttemptType) return true;
  const attempt = trySync(() => workbookAttempt(fact.value));
  if (!attempt) return false;
  const items = Object.keys(attempt.questionAttachments ?? {});
  return !items.length || !!await boundAssessmentPhotos(tx, attempt, items, held);
}

export async function readFormalAssessment(
  tx: k.ReadTransaction,
  type: string,
  releaseRef: AssessmentRevisionRef,
  submissionRef: AssessmentRevisionRef,
  purpose: string,
  expectedEpochs?: { readonly releaseEpoch?: string; readonly submissionEpoch?: string },
  held?: ReadonlySet<string>,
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
    const local = type === workbookAssessmentSlot && learningUse(purpose)
      ? await gradeAttachmentIds(tx, submissionRef.id, releaseRef.id, undefined, held) : new Set<string>();
    const valid = local && (local.size
      ? await manifestValidFor(tx, manifest, manifest.purpose) && await gradeManifestValid(tx, manifest, purpose, local)
      : await manifestValidFor(tx, manifest, purpose));
    if (
      !valid ||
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

type AssessmentSlot = Awaited<ReturnType<typeof k.listSlotStates>>[number];
type AssessmentDerivation = Awaited<ReturnType<typeof k.readSlotDerivations>>[number];

function savedAssessmentValue(deriv: AssessmentDerivation, slot: AssessmentSlot, cutoff?: k.Tick) {
  const { effectiveTick, gatherTick, selectionEndedTick } = deriv;
  if (slot.currentId === null) {
    if (deriv.lifecycle !== 'stale' || (deriv.error as { reason?: unknown } | null)?.reason !== 'fact-access-changed') return;
  } else if (deriv.id !== slot.currentId || deriv.lifecycle !== 'effective' || deriv.invalidatedTick !== null) return;
  if (!isDeepStrictEqual(deriv.scopeKeys, slot.scopeKeys) || effectiveTick === null || selectionEndedTick !== null) return;
  const tick = BigInt(effectiveTick);
  if (tick < BigInt(gatherTick) || (cutoff !== undefined && tick > BigInt(cutoff))) return;
  const envelope = deriv.value as { kind?: unknown; value?: FormalAssessmentValue } | null;
  return envelope?.kind === 'value' ? envelope.value : undefined;
}

async function latestAssessmentSlot(tx: k.ReadTransaction, release: AssessmentRevisionRef, submission: AssessmentRevisionRef) {
  const expected = JSON.parse(JSON.stringify(release)) as unknown;
  const slots = await k.listSlotStates(tx, { slotTypes: [workbookAssessmentSlot] });
  let best: { slot: AssessmentSlot; scope: Partial<AssessmentScope>; rev: number } | undefined;
  for (const slot of slots) {
    const scope = slot.scopeKeys as Partial<AssessmentScope> | null;
    if (scope?.submissionRef?.id !== submission.id || !isDeepStrictEqual(scope.releaseRef, expected)) continue;
    const rev = Number(scope.submissionRef.rev);
    if (!Number.isInteger(rev) || rev > submission.rev) continue;
    // 同一修订保留按变更时钟排序的第一条，选定后核验失败不能回退到旧修订。
    if (!best || rev > best.rev) best = { slot, scope, rev };
  }
  return best;
}

export async function readSavedWorkbookAssessment(
  tx: k.ReadTransaction,
  releaseRef: AssessmentRevisionRef,
  submission: k.FactSnapshot,
  paper: k.FactSnapshot,
  cutoff?: k.Tick,
  requiredPurpose = storagePurpose,
  maySend?: (fact: k.FactSnapshot) => boolean,
  held?: ReadonlySet<string>,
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
  const bestSlot = await latestAssessmentSlot(tx, releaseRef, submission.ref);
  const derivId = bestSlot?.slot.currentId ?? bestSlot?.slot.lastId;
  if (!bestSlot || !derivId) return;
  const [deriv] = await k.readSlotDerivations(tx, {
    slotTypes: [workbookAssessmentSlot], slotKey: bestSlot.slot.slotKey, id: derivId, derivers: [selectedPolicy.deriver],
    isShadow: false, limit: 1,
  });
  if (!deriv) return;
  const value = savedAssessmentValue(deriv, bestSlot.slot, cutoff);
  if (!value) return;
  const { submissionRef, releaseEpoch, submissionEpoch } = bestSlot.scope;
  if (!submissionRef || !wb.sameAssessmentRef(value.result.releaseRef, releaseRef)) return;
  if (!wb.sameAssessmentRef(value.result.submissionRef, submissionRef)) return;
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
  if (learningUse(requiredPurpose)) {
    const local = await gradeAttachmentIds(tx, submission.ref.id, releaseRef.id, undefined, held);
    if (!local || extra.length !== local.size || extra.some(input => input.kind !== 'fact' || !local.delete(input.id))) return;
  }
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
  readonly held?: ReadonlySet<string>;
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
    access?.held,
  );
  if (bank && 'criteria' in result && result.criteria) return { ...result, ...wb.publicBankAssessment(result) };
  if (result.state !== 'blocked' || 'derivationId' in result) return result;
  try {
    const { submission, paper } = opened ?? (await openPair());
    if (wb.sameAssessmentRef(submission.ref, submissionRef))
      return (await readSavedWorkbookAssessment(
        tx, release.releaseRef, submission, paper, undefined, use, maySend, access?.held,
      )) ?? result;
  } catch (error) {
    if (!isAssessmentReadFailure(error)) throw error;
  }
  return result;
}

const rubricPropagation = k.createPropagationHooks([]);

export async function carryRubricAssessments(tx: k.DbTransaction, tick: k.Tick, changes: readonly k.FactChange[]) {
  const ids = changes.filter(c => c.kind === 'set_purpose').map(c => c.ref.id);
  if (!ids.length) return;
  for (const row of await querySlotDerivations(tx, { mode: 'archived', slotType: workbookRubricAssessmentType, ids })) {
    const basis = await unchangedAssessmentBasis(tx, row);
    if (!basis || (!basis.teaching && !basis.research) || !k.isJson(row.value)) continue;
    const manifest = k.parseManifest({ version: 1, learner: tx.learner, purpose: storagePurpose, gatherTick: tick, inputs: basis.inputs });
    const use = basis.teaching ? 'teaching' : 'background-research';
    if (!await gradeManifestValid(tx, manifest, use, basis.attachmentIds)) continue;
    await k.storeSettledValue(tx, tick, {
      kind: 'carry', id: k.derivationId(k.stableId('rubric-purpose-carry', row.id, tick)),
      slotType: workbookRubricAssessmentType, key: row.slot_key, deriver: workbookRubricAssessmentVersion,
      scope: { paperId: basis.assessment.paperId, attemptId: basis.assessment.attemptId, originalAssessmentId: row.original_id ?? row.id },
      value: row.value, manifest,
    }, rubricPropagation);
  }
}
