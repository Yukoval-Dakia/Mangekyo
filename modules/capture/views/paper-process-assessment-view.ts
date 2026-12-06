import type { PaperProcessPage } from '../paper-process.ts';
import type { paperRunReview } from '../paper-process-review.ts';
import { examPostmortem } from '../exam-postmortem.ts';
import { assessPaperProcess, executionFingerprint, wisePaperFeedback, type ControlledPaperCompetence } from '../paper-process-assessment.ts';

type Run = {
  readonly runId: string;
  readonly revision: number | null;
  readonly complete: boolean;
  readonly expected: readonly number[];
  readonly review?: ReturnType<typeof paperRunReview> | undefined;
  readonly pages: readonly { readonly sourceId: string; readonly process: PaperProcessPage }[];
};

type LinkedCompetence = { readonly page: number; readonly evidence: ControlledPaperCompetence };

function assessRun(run: Run, linked?: LinkedCompetence) {
  return run.pages.map(({ sourceId, process }) => {
    // A returned image and an optional reading cannot witness the controlled submission.
    const assessment = assessPaperProcess(process, run.review ? { choices: run.review.choices } : {});
    return {
      sourceId, page: process.page, width: process.width, height: process.height, state: process.state,
      assessment: linked?.page === process.page ? { ...assessment, competence_evidence: [linked.evidence] } : assessment,
      feedback: wisePaperFeedback(assessment) ?? null,
    };
  });
}

function runPostmortem(run: Run, assessments: ReturnType<typeof assessRun>, previous?: ReturnType<typeof examPostmortem>['contracts']) {
  return examPostmortem({
    pages: run.pages.map(page => page.process), expected: run.expected, complete: run.complete,
    assessments: assessments.map(page => page.assessment),
    ...(run.review?.tailReason ? { tailReason: run.review.tailReason } : {}),
    ...(previous ? { previous } : {}),
  });
}

export function projectPaperProcessReview(run: Run, earlier: readonly Run[], now: number, linked?: LinkedCompetence) {
  const pages = assessRun(run, linked);
  const priorExam = earlier.find(prior => prior.review?.realExam && prior.complete);
  const previous = priorExam ? runPostmortem(priorExam, assessRun(priorExam)).contracts : undefined;
  const review = run.review ?? { realExam: false, choices: {} };
  const examAt = review.examAt;
  return {
    runId: run.runId, revision: run.revision, review, pages,
    execution_fingerprint: executionFingerprint([run, ...earlier].map(item => ({
      id: item.runId, pages: (item === run ? pages : assessRun(item)).map(page => page.assessment),
    })), examAt === undefined ? undefined : { now, examAt }),
    postmortem: review.realExam ? runPostmortem(run, pages, previous) : null,
  };
}
