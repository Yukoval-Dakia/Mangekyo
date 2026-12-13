import type { ResolvedCodeSandboxRunner } from '@mangekyo/executor-code-sandbox';
import type {
  AssessmentCriterion, AssessmentCriterionOutcome, AssessmentRelease, AssessmentSubmission,
} from '@mangekyo/module-activity/views/assessment-values';
import {
  diagnoseCodeSandbox, planCodeSandboxCriterion, readCodeSandboxBatch, scoreCodeSandbox, untrustedSandboxReport,
} from '@mangekyo/module-activity/views/code-sandbox-assessment';

export type CodeSandboxRunner = ResolvedCodeSandboxRunner['run'];

export async function evaluateCodeSandboxCriterion(
  item: AssessmentRelease['items'][number], criterion: AssessmentCriterion, submission: AssessmentSubmission, run?: CodeSandboxRunner,
): Promise<AssessmentCriterionOutcome> {
  const plan = planCodeSandboxCriterion(item, criterion, submission, !!run);
  if ('state' in plan) return plan;
  let diagnosis;
  try {
    let report;
    for (const batch of plan.batches) {
      report = readCodeSandboxBatch(batch, await run!(batch.input), report);
    }
    if (!report) return untrustedSandboxReport(plan.key);
    diagnosis = diagnoseCodeSandbox(plan, report);
  } catch {
    return untrustedSandboxReport(plan.key);
  }
  const trace = diagnosis.traceInput ? await run!(diagnosis.traceInput).catch(() => undefined) : undefined;
  return scoreCodeSandbox(diagnosis, trace);
}
