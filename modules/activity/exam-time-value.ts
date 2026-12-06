import { readWorkbookAppealGrades, type WorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  factId, FactNotFoundError, readLearnerClock,
  type EvidenceEventV1, type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';
import { readActivitySubmissionBirth, type ActivityEvidenceReadScope } from './evidence-read.ts';
import { sameJsonValue } from './validation.ts';
import {
  buildWorkbookExamTimeValueInput,
  type ExamTimeValueEstimate, type ExamTimeValueFormalInput, type ExamTimeValueRef, type ExamTimeValueSliceRequest,
} from './views/evidence.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import {
  workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, WorkbookSourceMismatch, type WorkbookAttempt,
} from './views/workbook-values.ts';

export {
  buildWorkbookExamTimeValueInput, examTimeValueMethod, projectWorkbookExamTimeValue, unknownExamTimeValue,
  type ExamTimeValueEstimate, type ExamTimeValueFormalInput, type ExamTimeValueItem,
  type ExamTimeValueRef, type ExamTimeValueSliceRequest, type ExamTimeValueState, type ExamTimeValueView,
} from './views/evidence.ts';

type FactReader = { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> };
type ExamTimeValueChecks<TFormal> = {
  readonly isUnavailable: (error: unknown) => boolean; readonly isPurposeDenied: (error: unknown) => boolean;
  readonly onlyGrantsChanged: (id: FactId, before: Revision, after: Revision) => Promise<boolean>;
  readonly readFormal: (
    release: NonNullable<WorkbookAttempt['paper']['assessmentRelease']>, attemptRef: ExamTimeValueRef,
    epochs: { releaseEpoch: string; submissionEpoch: string },
  ) => Promise<TFormal>;
};
export type AuthorizedExamTimeValueBundle = {
  readonly paperRef: ExamTimeValueRef; readonly attemptRef: ExamTimeValueRef;
  readonly paperEpoch: string; readonly submissionEpoch: string; readonly gradeRefs?: readonly string[];
  readonly attempt: WorkbookAttempt; readonly request: ExamTimeValueSliceRequest; readonly purpose: string;
};

export const gradeRefsOf = (appeals: WorkbookAppealGrades) => [...appeals.values()].map(g => `${g.ref.id}@${g.ref.rev}`);
const isTimeValueUnavailable = (error: unknown, isUnavailable: (error: unknown) => boolean) =>
  error instanceof FactNotFoundError || error instanceof WorkbookSourceMismatch || isUnavailable(error);

async function openFrozenPaperAndSources(
  read: FactReader, paperId: FactId, paperRev: Revision, attemptPaper: WorkbookAttempt['paper'],
  isPurposeDenied: (error: unknown) => boolean,
  onlyGrantsChanged: (id: FactId, before: Revision, after: Revision) => Promise<boolean>,
) {
  const matches = (fact: FactSnapshot) => fact.type === workbookPaperType && sameJsonValue(workbookPaper(fact.value), attemptPaper);
  let paper: FactSnapshot | undefined;
  try {
    const pinned = await read.fact(paperId, { mode: 'pinned', rev: paperRev });
    paper = matches(pinned) ? pinned : undefined;
  } catch (error) {
    if (!isPurposeDenied(error)) throw error;
    const current = await read.fact(paperId, { mode: 'following' });
    paper = matches(current) && await onlyGrantsChanged(paperId, paperRev, current.ref.rev) ? current : undefined;
  }
  if (!paper) return;
  if (attemptPaper.materialId !== null) await read.fact(factId(attemptPaper.materialId), { mode: 'following' });
  await readFrozenWorkbookBank(read as Pick<ReadContext, 'fact'>, attemptPaper);
  return paper;
}

export async function gatherAuthorizedExamTimeValueBundle(ports: ExamTimeValueChecks<ExamTimeValueFormalInput> & {
  readonly tx: ActivityEvidenceReadScope; readonly read: FactReader;
  readonly paperId: FactId; readonly attemptId: FactId; readonly purpose: string; readonly asOfAt: string;
  readonly estimates?: readonly ExamTimeValueEstimate[];
  readonly errorStages?: Readonly<Record<string, NonNullable<EvidenceEventV1['error_stage']>>>;
}): Promise<AuthorizedExamTimeValueBundle | undefined> {
  try {
    const submission = await ports.read.fact(ports.attemptId, { mode: 'following' });
    if (submission.type !== workbookAttemptType) return;
    const attempt = workbookAttempt(submission.value);
    if (attempt.paperId !== ports.paperId || attempt.paperRev === undefined || !attempt.paper.assessmentRelease) return;
    const birth = await readActivitySubmissionBirth(ports.tx, submission.ref, workbookAttemptType);
    if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt) return;
    const paper = await openFrozenPaperAndSources(ports.read, ports.paperId, attempt.paperRev, attempt.paper, ports.isPurposeDenied, ports.onlyGrantsChanged);
    if (!paper) return;
    const paperRef: ExamTimeValueRef = { id: ports.paperId, rev: attempt.paperRev };
    const attemptRef: ExamTimeValueRef = { id: ports.attemptId, rev: submission.ref.rev };
    const [formal, watermark, appeals] = await Promise.all([
      ports.readFormal(attempt.paper.assessmentRelease, attemptRef, { releaseEpoch: paper.accessEpoch, submissionEpoch: submission.accessEpoch }),
      readLearnerClock(ports.tx as unknown as ReadTransaction).catch(() => '0' as Tick),
      readWorkbookAppealGrades(ports.read, attempt.paperId, submission.ref, attempt.paper.questions),
    ]);
    const built = buildWorkbookExamTimeValueInput({
      learner: ports.tx.learner, paperRef, attemptRef, attempt, watermark, asOfAt: ports.asOfAt, formal, appeals,
      ...(ports.estimates ? { estimates: ports.estimates } : {}), ...(ports.errorStages ? { errorStages: ports.errorStages } : {}),
    });
    return built && {
      paperRef, attemptRef, paperEpoch: paper.accessEpoch, submissionEpoch: submission.accessEpoch,
      attempt, request: built.request, purpose: ports.purpose,
      ...(appeals.size ? { gradeRefs: gradeRefsOf(appeals) } : {}),
    };
  } catch (error) {
    if (isTimeValueUnavailable(error, ports.isUnavailable)) return;
    throw error;
  }
}

export async function revalidateAuthorizedExamTimeValueBundle(ports: ExamTimeValueChecks<
  Pick<ExamTimeValueFormalInput, 'state' | 'derivationId'>
> & { readonly read: FactReader; readonly bundle: AuthorizedExamTimeValueBundle }): Promise<boolean> {
  const { bundle } = ports;
  try {
    const submission = await ports.read.fact(bundle.attemptRef.id, { mode: 'following' });
    const release = bundle.attempt.paper.assessmentRelease;
    if (submission.type !== workbookAttemptType || !release ||
        submission.ref.rev !== bundle.attemptRef.rev || submission.accessEpoch !== bundle.submissionEpoch) return false;
    const paper = await openFrozenPaperAndSources(ports.read, bundle.paperRef.id, bundle.paperRef.rev, bundle.attempt.paper, ports.isPurposeDenied, ports.onlyGrantsChanged);
    if (!paper || paper.accessEpoch !== bundle.paperEpoch) return false;
    const appeals = await readWorkbookAppealGrades(ports.read, bundle.paperRef.id, submission.ref, bundle.attempt.paper.questions);
    if (!sameJsonValue(gradeRefsOf(appeals), bundle.gradeRefs ?? [])) return false;
    const formal = await ports.readFormal(release, bundle.attemptRef, { releaseEpoch: bundle.paperEpoch, submissionEpoch: bundle.submissionEpoch });
    return (formal.state === 'complete' || formal.state === 'partial') && Boolean(formal.derivationId);
  } catch (error) {
    if (isTimeValueUnavailable(error, ports.isUnavailable)) return false;
    throw error;
  }
}
