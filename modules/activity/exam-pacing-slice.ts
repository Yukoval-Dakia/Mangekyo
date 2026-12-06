import { readWorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  factId,
  isExternalSourceTransientError,
  isFactUnavailable,
  listFactIds,
  readLearnerClock,
  type CanonicalEvidenceSliceV1,
  type EvidenceEventV1,
  type FactId,
  type FactSnapshot,
  type ReadContext,
  type ReadTransaction,
  type Revision,
  type Tick,
} from '@mangekyo/kernel';
import type { AssessmentRelease, AssessmentRevisionRef, FormalAssessmentValue } from './views/assessment-values.ts';
import { gradeRefsOf } from './exam-time-value.ts';
import { isInt32Revision, isUlid, openFactOrNull, sameJsonValue, tryOr } from './validation.ts';
import { workbookExamPacingEvent, workbookExamPacingItems } from './views/evidence.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { workbookAttempt, workbookAttemptType, workbookPaperType, WorkbookSourceMismatch } from './views/workbook-values.ts';

type ExamPacingFormalResult = {
  readonly state: string;
  readonly releaseRef?: AssessmentRevisionRef;
  readonly score?: FormalAssessmentValue['score'] | null;
  readonly result?: FormalAssessmentValue['result'];
};
export type ExamPacingSliceDeps = {
  readonly read: Pick<ReadContext, 'fact'>;
  readonly isPracticeWorkbook: (tx: ReadTransaction, paperId: FactId) => Promise<boolean>;
  readonly readFormal: (
    tx: ReadTransaction,
    release: AssessmentRelease,
    submissionRef: AssessmentRevisionRef,
    epochs: { readonly releaseEpoch: string; readonly submissionEpoch: string },
  ) => Promise<ExamPacingFormalResult>;
};
export type GatheredExamPacingSlice = {
  readonly slice: CanonicalEvidenceSliceV1;
  readonly checked: readonly {
    readonly attemptId: FactId;
    readonly attemptRev: Revision;
    readonly attemptEpoch: string;
    readonly paperId: FactId;
    readonly paperRev: Revision;
    readonly paperEpoch: string;
    readonly gradeRefs?: readonly string[];
  }[];
};

const unavailableErrorNames = new Set(['FactNotFoundError', 'FactReadDeniedError', 'FactRevisionNotFoundError', 'WorkbookSourceMismatch']);
const isUnavailableError = (error: unknown): boolean =>
  !isExternalSourceTransientError(error) &&
  (error instanceof WorkbookSourceMismatch ||
    isFactUnavailable(error) ||
    (error instanceof Error && (unavailableErrorNames.has(error.name) || unavailableErrorNames.has(error.constructor?.name ?? ''))));
const isSkipError = (error: unknown) => isUnavailableError(error) || (error instanceof Error && error.message === 'epoch_changed');
type SourceWitness = { readonly id: string; readonly rev: number; readonly accessEpoch: string | number };

function collectWitnesses(data: unknown, out: SourceWitness[] = []): SourceWitness[] {
  if (Array.isArray(data)) data.forEach(item => collectWitnesses(item, out));
  else if (data && typeof data === 'object') {
    const row = data as Record<string, unknown>;
    const epoch = typeof row.accessEpoch === 'string' || typeof row.accessEpoch === 'number' ? row.accessEpoch : row.epoch;
    if (isUlid(row.id) && isInt32Revision(row.rev) && (typeof epoch === 'string' || typeof epoch === 'number'))
      out.push({ id: row.id, rev: row.rev, accessEpoch: epoch });
    Object.values(row).forEach(value => collectWitnesses(value, out));
  }
  return out;
}

async function verifyWitnesses(read: Pick<ReadContext, 'fact'>, fact: FactSnapshot, seen = new Set<string>()) {
  for (const use of collectWitnesses(fact.value)) {
    const key = `${use.id}:${use.rev}:${use.accessEpoch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const dep = await read.fact(factId(use.id), { mode: 'pinned', rev: use.rev as Revision });
    if (dep.accessEpoch !== String(use.accessEpoch)) throw new Error('epoch_changed');
    await verifyWitnesses(read, dep, seen);
  }
}

async function verifyAttemptPaper(
  tx: ReadTransaction,
  deps: ExamPacingSliceDeps,
  attemptFact: FactSnapshot,
  paperId: FactId,
  paperRev: Revision,
) {
  if (await deps.isPracticeWorkbook(tx, paperId)) return;
  const paperFact = await deps.read.fact(paperId, { mode: 'pinned', rev: paperRev });
  if (paperFact.type !== workbookPaperType) return;
  const attempt = workbookAttempt(attemptFact.value);
  if (attempt.paper.materialId !== null)
    await verifyWitnesses(deps.read, await deps.read.fact(factId(attempt.paper.materialId), { mode: 'following' }));
  await readFrozenWorkbookBank(deps.read, attempt.paper);
  await verifyWitnesses(deps.read, paperFact);
  await verifyWitnesses(deps.read, attemptFact);
  return { paperFact, attempt };
}

export async function gatherExamPacingSlice(
  tx: ReadTransaction,
  deps: ExamPacingSliceDeps,
  paperIdFilter?: string,
  limit = 16,
): Promise<GatheredExamPacingSlice> {
  const [candidates, clock] = await Promise.all([
    listFactIds(tx, {
      types: [workbookAttemptType],
      purpose: 'storage',
      ...(paperIdFilter !== undefined ? { jsonField: ['paperId', paperIdFilter] as const } : {}),
      order: 'created_desc',
      limit,
    }),
    readLearnerClock(tx).catch(() => '0' as Tick),
  ]);
  const events: EvidenceEventV1[] = [];
  const checked: GatheredExamPacingSlice['checked'][number][] = [];
  let maxOccurredAt = new Date().toISOString();
  for (const id of candidates) {
    const attemptFact = await openFactOrNull(deps.read, id, { mode: 'following' }, isUnavailableError);
    if (!attemptFact || attemptFact.type !== workbookAttemptType) continue;
    const attempt = tryOr(() => workbookAttempt(attemptFact.value));
    if (!attempt || (paperIdFilter !== undefined && attempt.paperId !== paperIdFilter)) continue;
    const [paperId, paperRev] = [factId(attempt.paperId), (attempt.paperRev ?? 1) as Revision];
    let verified;
    try {
      verified = await verifyAttemptPaper(tx, deps, attemptFact, paperId, paperRev);
    } catch (error) {
      if (isSkipError(error)) continue;
      throw error;
    }
    if (!verified) continue;
    const paperRef: AssessmentRevisionRef = { id: paperId, rev: paperRev };
    const release = attempt.paper.assessmentRelease;
    const formal = release
      ? await deps.readFormal(
          tx,
          release,
          { id: attemptFact.ref.id, rev: attemptFact.ref.rev },
          { releaseEpoch: verified.paperFact.accessEpoch, submissionEpoch: attemptFact.accessEpoch },
        )
      : undefined;
    const appeals = await readWorkbookAppealGrades(deps.read, paperId, attemptFact.ref, attempt.paper.questions);
    const { effectiveDurationMs, ...attemptWithoutDuration } = attempt;
    const completeFormal =
      formal?.state === 'complete' && formal.releaseRef
        ? {
            state: formal.state,
            releaseRef: formal.releaseRef,
            score: formal.score ?? null,
            ...(formal.result ? { result: formal.result } : {}),
          }
        : undefined;
    events.push(
      workbookExamPacingEvent(
        attemptFact.ref,
        effectiveDurationMs === 0 ? attemptWithoutDuration : attempt,
        paperRef,
        completeFormal,
        appeals,
      ) as EvidenceEventV1,
      ...workbookExamPacingItems(attemptFact.ref, attempt, paperRef, completeFormal, appeals),
    );
    if (attempt.submittedAt > maxOccurredAt) maxOccurredAt = attempt.submittedAt;
    checked.push({
      attemptId: attemptFact.ref.id,
      attemptRev: attemptFact.ref.rev,
      attemptEpoch: attemptFact.accessEpoch,
      paperId: paperRef.id,
      paperRev: paperRef.rev,
      paperEpoch: verified.paperFact.accessEpoch,
      ...(appeals.size ? { gradeRefs: gradeRefsOf(appeals) } : {}),
    });
  }
  events.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.ref.localeCompare(b.ref));
  return {
    slice: {
      clock_watermark: clock,
      as_of_at: maxOccurredAt,
      events,
      constraints: { budget_min: null, locks: [], deadlines: [] },
      candidate_pool: [],
    },
    checked,
  };
}

export async function verifyExamPacingSlice(
  tx: ReadTransaction,
  deps: ExamPacingSliceDeps,
  gathered: GatheredExamPacingSlice,
): Promise<boolean> {
  for (const item of gathered.checked) {
    try {
      const attemptFact = await deps.read.fact(item.attemptId, { mode: 'following' });
      if (attemptFact.ref.rev !== item.attemptRev || attemptFact.accessEpoch !== item.attemptEpoch) return false;
      const verified = await verifyAttemptPaper(tx, deps, attemptFact, item.paperId, item.paperRev);
      if (!verified || verified.paperFact.accessEpoch !== item.paperEpoch) return false;
      const appeals = await readWorkbookAppealGrades(deps.read, item.paperId, attemptFact.ref, verified.attempt.paper.questions);
      if (!sameJsonValue(gradeRefsOf(appeals), item.gradeRefs ?? [])) return false;
    } catch (error) {
      if (isSkipError(error)) return false;
      throw error;
    }
  }
  return true;
}
