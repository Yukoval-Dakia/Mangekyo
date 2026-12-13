import type { StrokeHotspot } from './anchored-pdf-strokes.ts';
import type { PaperProcessPage } from './paper-process.ts';
import type { paperRunReview } from './paper-process-review.ts';
import { examPostmortem } from './exam-postmortem.ts';
import { compact } from './parse.ts';
import { assessPaperProcess, executionFingerprint, wisePaperFeedback, type ControlledPaperCompetence } from './paper-process-assessment.ts';

type Run = {
  readonly runId: string; readonly revision: number | null; readonly complete: boolean;
  readonly expected: readonly number[]; readonly review?: ReturnType<typeof paperRunReview> | undefined;
  readonly pages: readonly {
    readonly sourceId: string; readonly process: PaperProcessPage; readonly strokeHotspots?: readonly StrokeHotspot[];
  }[];
};
type LinkedCompetence = { readonly page: number; readonly evidence: ControlledPaperCompetence };

function assessRun(run: Run, linked?: LinkedCompetence) {
  return run.pages.map(({ sourceId, process, strokeHotspots }) => {
    // A returned image and an optional reading cannot witness the controlled submission.
    const assessment = assessPaperProcess(process, compact({ choices: run.review?.choices, strokeHotspots }));
    return {
      sourceId, page: process.page, width: process.width, height: process.height, state: process.state,
      assessment: linked?.page === process.page ? { ...assessment, competence_evidence: [linked.evidence] } : assessment,
      feedback: wisePaperFeedback(assessment) ?? null,
      ...(assessment.strokeHotspots ? { strokeHotspots: assessment.strokeHotspots } : {}),
    };
  });
}

const runPostmortem = (run: Run, assessments: ReturnType<typeof assessRun>, previous?: ReturnType<typeof examPostmortem>['contracts']) =>
  examPostmortem(compact({
    pages: run.pages.map(page => page.process), expected: run.expected, complete: run.complete,
    assessments: assessments.map(page => page.assessment), tailReason: run.review?.tailReason, previous,
  }));

export function projectPaperProcessReview(
  run: Run, earlier: readonly Run[], now: number, linked?: LinkedCompetence, fallbackExamAt?: number,
) {
  const pages = assessRun(run, linked);
  const history = earlier.map(prior => ({ run: prior, pages: assessRun(prior) }));
  const priorExam = history.find(({ run }) => run.review?.realExam && run.complete);
  const previous = priorExam ? runPostmortem(priorExam.run, priorExam.pages).contracts : undefined;
  const review = run.review ?? { realExam: false, choices: {} };
  const examAt = review.examAt !== undefined && (review.examAt >= now || fallbackExamAt === undefined)
    ? review.examAt : fallbackExamAt;
  return {
    runId: run.runId, revision: run.revision, review, pages,
    execution_fingerprint: executionFingerprint([{ run, pages }, ...history].map(item => ({
      id: item.run.runId, pages: item.pages.map(page => page.assessment),
    })), examAt === undefined ? undefined : { now, examAt }),
    postmortem: review.realExam ? runPostmortem(run, pages, previous) : null,
  };
}
