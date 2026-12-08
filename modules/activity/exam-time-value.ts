import { readWorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  FactNotFoundError,
  type EvidenceEventV1, type FactId, type FactSnapshot, type ReadContext, type ReadTransaction,
} from '@mangekyo/kernel';
import { readActivitySubmissionBirth, type ActivityEvidenceReadScope } from './evidence-read.ts';
import { isDenialReason, readClockOrZero, sameJsonValue } from './validation.ts';
import {
  buildWorkbookExamTimeValueInput,
  type ExamTimeValueEstimate, type ExamTimeValueFormalInput, type ExamTimeValueRef, type ExamTimeValueSliceRequest,
} from './views/evidence.ts';
import { gradeRefsOf, openFrozenPaperAndSources } from './workbook-read-helpers.ts';
import { workbookAttempt, workbookAttemptType, WorkbookSourceMismatch, type WorkbookAttempt } from './views/workbook-values.ts';

export {
  buildWorkbookExamTimeValueInput, examTimeValueMethod, projectWorkbookExamTimeValue, unknownExamTimeValue,
  type ExamTimeValueEstimate, type ExamTimeValueFormalInput, type ExamTimeValueItem, type ExamTimeValueRef,
  type ExamTimeValueSliceRequest, type ExamTimeValueState, type ExamTimeValueView,
} from './views/evidence.ts';
export { gradeRefsOf } from './workbook-read-helpers.ts';

type FactReader = { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> };
type FormalReader<TFormal> = (
  release: NonNullable<WorkbookAttempt['paper']['assessmentRelease']>,
  attemptRef: ExamTimeValueRef,
  epochs: { releaseEpoch: string; submissionEpoch: string },
) => Promise<TFormal>;
export type AuthorizedExamTimeValueBundle = {
  readonly paperRef: ExamTimeValueRef; readonly attemptRef: ExamTimeValueRef;
  readonly paperEpoch: string; readonly submissionEpoch: string; readonly gradeRefs?: readonly string[];
  readonly attempt: WorkbookAttempt; readonly request: ExamTimeValueSliceRequest; readonly purpose: string;
};

const isTimeValueUnavailable = (error: unknown) =>
  error instanceof FactNotFoundError || error instanceof WorkbookSourceMismatch || isDenialReason(error);

export async function gatherAuthorizedExamTimeValueBundle(input: {
  readonly tx: ReadTransaction & ActivityEvidenceReadScope; readonly read: FactReader;
  readonly readFormal: FormalReader<ExamTimeValueFormalInput>; readonly paperId: FactId; readonly attemptId: FactId;
  readonly purpose: string; readonly asOfAt: string; readonly estimates?: readonly ExamTimeValueEstimate[];
  readonly errorStages?: Readonly<Record<string, NonNullable<EvidenceEventV1['error_stage']>>>;
}): Promise<AuthorizedExamTimeValueBundle | undefined> {
  try {
    const submission = await input.read.fact(input.attemptId, { mode: 'following' });
    if (submission.type !== workbookAttemptType) return;
    const attempt = workbookAttempt(submission.value);
    if (attempt.paperId !== input.paperId || attempt.paperRev === undefined || !attempt.paper.assessmentRelease) return;
    const birth = await readActivitySubmissionBirth(input.tx, submission.ref, workbookAttemptType);
    if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt) return;
    const paper = await openFrozenPaperAndSources(input.tx, input.read, input.paperId, attempt.paperRev, attempt.paper);
    if (!paper) return;
    const [paperRef, attemptRef]: [ExamTimeValueRef, ExamTimeValueRef] = [
      { id: input.paperId, rev: attempt.paperRev }, { id: input.attemptId, rev: submission.ref.rev },
    ];
    const [formal, watermark, appeals] = await Promise.all([
      input.readFormal(attempt.paper.assessmentRelease, attemptRef, { releaseEpoch: paper.accessEpoch, submissionEpoch: submission.accessEpoch }),
      readClockOrZero(input.tx),
      readWorkbookAppealGrades(input.read, attempt.paperId, submission.ref, attempt.paper.questions),
    ]);
    const built = buildWorkbookExamTimeValueInput({
      learner: input.tx.learner, paperRef, attemptRef, attempt, watermark, asOfAt: input.asOfAt, formal, appeals,
      ...(input.estimates ? { estimates: input.estimates } : {}), ...(input.errorStages ? { errorStages: input.errorStages } : {}),
    });
    return built && {
      paperRef, attemptRef, paperEpoch: paper.accessEpoch, submissionEpoch: submission.accessEpoch,
      attempt, request: built.request, purpose: input.purpose, ...(appeals.size ? { gradeRefs: gradeRefsOf(appeals) } : {}),
    };
  } catch (error) {
    if (isTimeValueUnavailable(error)) return;
    throw error;
  }
}

export async function revalidateAuthorizedExamTimeValueBundle(input: {
  readonly tx: ReadTransaction; readonly read: FactReader; readonly bundle: AuthorizedExamTimeValueBundle;
  readonly readFormal: FormalReader<Pick<ExamTimeValueFormalInput, 'state' | 'derivationId'>>;
}): Promise<boolean> {
  const { bundle } = input;
  try {
    const submission = await input.read.fact(bundle.attemptRef.id, { mode: 'following' });
    const release = bundle.attempt.paper.assessmentRelease;
    if (submission.type !== workbookAttemptType || !release || submission.ref.rev !== bundle.attemptRef.rev || submission.accessEpoch !== bundle.submissionEpoch) {
      return false;
    }
    const paper = await openFrozenPaperAndSources(input.tx, input.read, bundle.paperRef.id, bundle.paperRef.rev, bundle.attempt.paper);
    if (!paper || paper.accessEpoch !== bundle.paperEpoch) return false;
    const appeals = await readWorkbookAppealGrades(input.read, bundle.paperRef.id, submission.ref, bundle.attempt.paper.questions);
    if (!sameJsonValue(gradeRefsOf(appeals), bundle.gradeRefs ?? [])) return false;
    const formal = await input.readFormal(release, bundle.attemptRef, { releaseEpoch: bundle.paperEpoch, submissionEpoch: bundle.submissionEpoch });
    return (formal.state === 'complete' || formal.state === 'partial') && Boolean(formal.derivationId);
  } catch (error) {
    if (isTimeValueUnavailable(error)) return false;
    throw error;
  }
}
