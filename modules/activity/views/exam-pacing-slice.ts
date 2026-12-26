import { readWorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  factId, isExternalSourceTransientError, isFactUnavailable, listLiveFactRows,
  type CanonicalEvidenceSliceV1, type EvidenceEventV1, type FactId, type FactSnapshot,
  type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel';
import type { AssessmentRelease, AssessmentRevisionRef, FormalAssessmentValue } from './assessment-values.ts';
import { practiceCustodyId, readPracticeCustody } from './sealed-practice.ts';
import {
  catchUnavailable, denialReasonOf, isInt32Revision, isUlid, openFactOrNull, readClockOrZero, sameJsonValue, tryOr,
} from './validation.ts';
import { workbookExamPacingEvent, workbookExamPacingItems } from './evidence.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { gradeRefsOf } from './workbook-read-helpers.ts';
import { workbookAttempt, workbookAttemptType, workbookPaperType, WorkbookSourceMismatch } from './workbook-values.ts';

type ExamPacingFormalResult = {
  readonly state: string; readonly releaseRef?: AssessmentRevisionRef;
  readonly score?: FormalAssessmentValue['score'] | null; readonly result?: FormalAssessmentValue['result'];
};
export type ExamPacingFormalReader = (
  tx: ReadTransaction, release: AssessmentRelease, submissionRef: AssessmentRevisionRef,
  epochs: { readonly releaseEpoch: string; readonly submissionEpoch: string },
) => Promise<ExamPacingFormalResult>;
export type GatheredExamPacingSlice = {
  readonly slice: CanonicalEvidenceSliceV1;
  readonly historyComplete: boolean;
  readonly checked: readonly {
    readonly attemptId: FactId; readonly attemptRev: Revision; readonly attemptEpoch: string;
    readonly paperId: FactId; readonly paperRev: Revision; readonly paperEpoch: string;
    readonly gradeRefs?: readonly string[];
    readonly formalComplete?: boolean;
  }[];
};

const unavailableErrorNames = new Set(['FactNotFoundError', 'FactReadDeniedError', 'FactRevisionNotFoundError', 'WorkbookSourceMismatch']);
const isUnavailableError = (error: unknown): boolean =>
  denialReasonOf(error) !== 'changed' && !isExternalSourceTransientError(error) &&
  (error instanceof WorkbookSourceMismatch || isFactUnavailable(error) ||
    (error instanceof Error && (unavailableErrorNames.has(error.name) || unavailableErrorNames.has(error.constructor?.name ?? ''))));
const isSkipError = (error: unknown) => isUnavailableError(error) ||
  (denialReasonOf(error) !== 'changed' && error instanceof Error && error.message === 'epoch_changed');
type SourceWitness = { readonly id: string; readonly rev: number; readonly accessEpoch: string | number };

function collectWitnesses(data: unknown, out: SourceWitness[] = []): SourceWitness[] {
  if (Array.isArray(data)) data.forEach(item => collectWitnesses(item, out));
  else if (data && typeof data === 'object') {
    const row = data as Record<string, unknown>;
    const epoch = typeof row.accessEpoch === 'string' || typeof row.accessEpoch === 'number' ? row.accessEpoch : row.epoch;
    if (isUlid(row.id) && isInt32Revision(row.rev) && (typeof epoch === 'string' || typeof epoch === 'number')) {
      out.push({ id: row.id, rev: row.rev, accessEpoch: epoch });
    }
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

async function verifyAttemptPaper(read: Pick<ReadContext, 'fact'>, attemptFact: FactSnapshot, paperId: FactId, paperRev: Revision) {
  if ((await readPracticeCustody(read, await practiceCustodyId(paperId)))?.value.paper.id === paperId) return;
  const paperFact = await read.fact(paperId, { mode: 'pinned', rev: paperRev });
  if (paperFact.type !== workbookPaperType) return;
  const attempt = workbookAttempt(attemptFact.value);
  if (attempt.paper.materialId !== null) await verifyWitnesses(read, await read.fact(factId(attempt.paper.materialId), { mode: 'following' }));
  await readFrozenWorkbookBank(read, attempt.paper);
  await verifyWitnesses(read, paperFact);
  await verifyWitnesses(read, attemptFact);
  return { paperFact, attempt };
}

export async function gatherExamPacingSlice(
  tx: ReadTransaction, read: Pick<ReadContext, 'fact'>, readFormal: ExamPacingFormalReader, paperIdFilter?: string, limit = 16,
): Promise<GatheredExamPacingSlice> {
  const [candidates, clock] = await Promise.all([
    listLiveFactRows(tx, {
      types: [workbookAttemptType], purpose: 'storage',
      // Exclude focused practice before LIMIT so it cannot displace a comparable full sitting.
      jsonClauses: [{ field: 'focusIds', op: 'inOrMissing', values: [] }],
      ...(paperIdFilter !== undefined ? { jsonField: ['paperId', paperIdFilter] as const } : {}),
      order: 'created_desc', limit: limit + 1,
    }, true),
    readClockOrZero(tx),
  ]);
  const events: EvidenceEventV1[] = [];
  const checked: GatheredExamPacingSlice['checked'][number][] = [];
  let maxOccurredAt = new Date().toISOString();
  for (const { id } of candidates.slice(0, limit)) {
    const attemptFact = await openFactOrNull(read, id, { mode: 'following' }, isUnavailableError);
    if (!attemptFact || attemptFact.type !== workbookAttemptType) continue;
    const attempt = tryOr(() => workbookAttempt(attemptFact.value));
    if (!attempt || attempt.focusIds || (paperIdFilter !== undefined && attempt.paperId !== paperIdFilter)) continue;
    const [paperId, paperRev] = [factId(attempt.paperId), (attempt.paperRev ?? 1) as Revision];
    const verified = await catchUnavailable(() => verifyAttemptPaper(read, attemptFact, paperId, paperRev), isSkipError);
    if (!verified) continue;
    const paperRef: AssessmentRevisionRef = { id: paperId, rev: paperRev };
    const release = attempt.paper.assessmentRelease;
    const formal = release
      ? await readFormal(tx, release, { id: attemptFact.ref.id, rev: attemptFact.ref.rev }, { releaseEpoch: verified.paperFact.accessEpoch, submissionEpoch: attemptFact.accessEpoch })
      : undefined;
    const appeals = await readWorkbookAppealGrades(read, paperId, attemptFact.ref, attempt.paper.questions);
    const { effectiveDurationMs, ...attemptWithoutDuration } = attempt;
    const completeFormal = formal?.state === 'complete' && formal.releaseRef
      ? { state: formal.state, releaseRef: formal.releaseRef, score: formal.score ?? null, ...(formal.result ? { result: formal.result } : {}) }
      : undefined;
    const timed = effectiveDurationMs === 0 ? attemptWithoutDuration : attempt;
    const event = workbookExamPacingEvent(attemptFact.ref, timed, paperRef, completeFormal, appeals);
    if (!event) continue;
    events.push(event, ...workbookExamPacingItems(attemptFact.ref, attempt, paperRef, completeFormal, appeals));
    if (attempt.submittedAt > maxOccurredAt) maxOccurredAt = attempt.submittedAt;
    checked.push({
      attemptId: attemptFact.ref.id, attemptRev: attemptFact.ref.rev, attemptEpoch: attemptFact.accessEpoch,
      paperId: paperRef.id, paperRev: paperRef.rev, paperEpoch: verified.paperFact.accessEpoch,
      ...(completeFormal && { formalComplete: true }),
      ...(appeals.size ? { gradeRefs: gradeRefsOf(appeals) } : {}),
    });
  }
  events.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.ref.localeCompare(b.ref));
  return {
    slice: { clock_watermark: clock, as_of_at: maxOccurredAt, events, constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [] },
    checked, historyComplete: checked.length === candidates.length,
  };
}

export async function verifyExamPacingSlice(read: Pick<ReadContext, 'fact'>, gathered: GatheredExamPacingSlice): Promise<boolean> {
  for (const item of gathered.checked) {
    const ok = await catchUnavailable(async () => {
      const attemptFact = await read.fact(item.attemptId, { mode: 'following' });
      if (attemptFact.ref.rev !== item.attemptRev || attemptFact.accessEpoch !== item.attemptEpoch) return false;
      const verified = await verifyAttemptPaper(read, attemptFact, item.paperId, item.paperRev);
      if (!verified || verified.paperFact.accessEpoch !== item.paperEpoch) return false;
      const appeals = await readWorkbookAppealGrades(read, item.paperId, attemptFact.ref, verified.attempt.paper.questions);
      return sameJsonValue(gradeRefsOf(appeals), item.gradeRefs ?? []);
    }, isSkipError);
    if (!ok) return false;
  }
  return true;
}
