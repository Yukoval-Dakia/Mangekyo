import { isAssessmentErrorStage, type AssessmentCriterion } from '../../views/assessment-values.ts';
import { optionalRecord, sameJsonValue } from '../../views/validation.ts';
import type { WorkbookEvaluation } from '../../views/workbook-assessment-values.ts';
import { gradingText as text, workbookChecks, type GradingConstraints } from '../../views/workbook-grading-rules.ts';

export function parseWorkbookReply(value: unknown, checkLinkBudget: boolean) {
  const { state, reportedModel, feedback, quote, earned, error_stage, materialEvidence: links } = optionalRecord(value) ?? {};
  if (!text(reportedModel, 256)) return null;
  if (
    (error_stage != null && !isAssessmentErrorStage(error_stage)) ||
    (checkLinkBudget && links !== undefined && (!Array.isArray(links) || links.length > 100 || JSON.stringify(links).length > 150_000))
  ) return null;
  if (state === 'insufficient-evidence') return { state, reportedModel } as const;
  if (!text(feedback, 5400) || !text(quote, 500)) return null;
  const checks = workbookChecks(optionalRecord(value)?.checks);
  const details = {
    ...(error_stage == null ? {} : { error_stage }), ...(links === undefined ? {} : { materialEvidence: links }),
    ...(checks && { checks }),
  };
  if (state === 'qualitative') return { state, reportedModel, feedback, quote, ...details } as const;
  return state === 'scored' && typeof earned === 'number' && Number.isFinite(earned)
    ? ({ state, reportedModel, feedback, quote, earned, ...details } as const)
    : null;
}

export function assessWorkbookReceipt(
  key: { itemId: string; criterionId: string }, criterion: AssessmentCriterion, answer: string, routeId: string,
  receipt: { providerEffectId: string; denied: boolean; result: unknown }, hasAttachments: boolean, constraints?: GradingConstraints,
): WorkbookEvaluation {
  const trace = { effectId: receipt.providerEffectId, routeId };
  const fail = (
    state: 'failed' | 'blocked' | 'insufficient-evidence', reason: string, rcpt: WorkbookEvaluation['receipt'] = trace,
  ): WorkbookEvaluation => ({ outcome: { ...key, state, reason }, receipt: rcpt });
  if (receipt.denied) return fail('blocked', '自动评估额度不足。');
  const mismatch = () => fail('failed', '评估结论、分值或引文无法与冻结标准和作答核对。');
  const reply = parseWorkbookReply(receipt.result, false);
  if (!reply) return mismatch();
  const observed = { ...trace, reportedModel: reply.reportedModel };
  if (reply.state === 'insufficient-evidence') return fail('insufficient-evidence', '作答无法支持该标准的正式判断。', observed);
  if (!answer.includes(reply.quote) && !hasAttachments) return mismatch();
  const pairs = new Map<string, { quote: string; materialQuote: string }>();
  const { materialEvidence = [] } = reply;
  if (!Array.isArray(materialEvidence)) return fail('failed', '评阅引文无法与作答和原文核对。');
  for (const link of materialEvidence) {
    const ref = constraints?.criterionRef?.[link?.criterionRef];
    if (
      !ref || !text(link.criterionRef, 100) || pairs.has(link.criterionRef) || ref.paragraphId !== link.paragraphId ||
      !sameJsonValue(ref.charSpan, link.charSpan) || !text(link.quote, 500) || !text(link.materialQuote, 500) ||
      !answer.includes(link.quote) || !constraints?.paragraphs?.[ref.paragraphId]?.slice(...ref.charSpan).includes(link.materialQuote)
    ) return fail('failed', '评阅引文无法与作答和原文核对。');
    pairs.set(link.criterionRef, { quote: link.quote, materialQuote: link.materialQuote });
  }
  const links = pairs.size ? { materialEvidence: Object.fromEntries(pairs) } : {};
  const checks = reply.checks;
  if (checks?.some(check => !answer.includes(check.evidence) && !hasAttachments)) return mismatch();
  if (checks?.some(check => check.possible !== undefined)) {
    if (reply.state !== 'scored' || checks.some(check => check.earned === undefined || check.possible === undefined)) return mismatch();
    const sum = (field: 'earned' | 'possible') => checks.reduce((total, check) => total + check[field]!, 0);
    if (Math.abs(sum('earned') - reply.earned) > 1e-6 || Math.abs(sum('possible') - (criterion.maximum ?? 0)) > 1e-8) return mismatch();
  }
  const verified = { receipt: { ...observed, quote: reply.quote, ...(checks?.length && { checks }) }, ...links };
  const feedback = { feedback: reply.feedback, evidence: criterion.inputs };
  const stage = reply.error_stage ? { errorStage: reply.error_stage } : {};
  if (reply.state === 'qualitative' && criterion.maximum === null) {
    return { outcome: { ...key, state: 'qualitative', ...feedback, ...stage }, ...verified };
  }
  if (reply.state === 'scored' && criterion.maximum !== null && reply.earned >= 0 && reply.earned <= criterion.maximum) {
    const scored = { ...key, state: 'scored' as const, earned: reply.earned, ...feedback };
    return { outcome: reply.earned < criterion.maximum ? { ...scored, ...stage } : scored, ...verified };
  }
  return mismatch();
}
