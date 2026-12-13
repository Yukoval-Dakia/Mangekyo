import type { AssessmentResult } from './assessment-values.ts';
import {
  buildDerivationEcfView, revalidateRepairedChain, stepValidityAgainstReference, submittedSteps,
  type DerivationStepInput, type StepVerdict,
} from './derivation-ecf.ts';
import { optionalRecord } from './validation.ts';
import { normalizeExactWorkbookAnswer } from './workbook-reference-values.ts';
import type { WorkbookAnswer, WorkbookAttempt, WorkbookRubricAssessmentView } from './workbook-values.ts';

type StepCorrection = { repairedStepIndex?: number; correctedAnswer?: WorkbookAnswer; verdict?: string };
const sameStep = (a: string, b: string) => normalizeExactWorkbookAnswer(a) === normalizeExactWorkbookAnswer(b);

const hasCalculations = (steps: readonly DerivationStepInput[]) => steps.filter(s => /[=＝⇒→∴]/u.test(s.step)).length >= 2;

function markedStep(comments: readonly string[], count: number) {
  for (const comment of comments) {
    const match = /第\s*(\d+)\s*步[^。！？\n]{0,20}(?:错|漏|不符|不成立|偏差|有误)/u.exec(comment);
    const index = Number(match?.[1]) - 1;
    if (index >= 0 && index < count) return index;
  }
  return undefined;
}

function closestReference(steps: readonly DerivationStepInput[], references: readonly string[]) {
  let best: DerivationStepInput[] = [];
  let longest = -1;
  for (const text of references) {
    const reference = submittedSteps(text);
    if (reference.length !== steps.length) continue;
    const prefix = steps.findIndex(({ step }, i) => !sameStep(step, reference[i]!.step));
    if (prefix === -1) return reference;
    if (prefix > longest) {
      best = reference;
      longest = prefix;
    }
  }
  return best;
}

/** 只从已获准订正的冻结作答投影。评语仅用于定位，不把私有评分依据带回卷面。 */
export function workbookStepVerdicts(
  attempt: WorkbookAttempt, itemId: string, grades: readonly WorkbookRubricAssessmentView[],
  formal?: AssessmentResult, correction?: StepCorrection,
): readonly StepVerdict[] {
  const steps = submittedSteps(attempt.answers[itemId]);
  if (steps.length < 2) return [];
  const question = attempt.paper.questions.find(q => q.id === itemId);
  const item = attempt.paper.assessmentRelease?.items.find(i => i.itemId === itemId);
  if (!question || item?.criteria.some(c => c.evaluator.id === 'code-test-suite')) return [];
  const feedback = attempt.feedback.find(f => f.questionId === itemId);
  const comments = (formal?.outcomes ?? []).flatMap(o => {
    if (o.itemId !== itemId) return [];
    if ('feedback' in o && o.feedback) return [o.feedback];
    return o.state === 'partial' ? [o.reason] : [];
  });
  const grade = grades.findLast(g => g.questionId === itemId);
  if (grade) comments.push(grade.feedback);
  if (feedback?.explanation) comments.push(feedback.explanation);
  const expected = feedback?.expected;
  const answers = expected?.kind === 'exact' ? expected.values : [];
  const equivalents = item?.criteria.flatMap(c => {
    if (c.evaluator.id !== 'frozen-value-match') return [];
    const values = optionalRecord(c.parameters)?.equivalentAnswers;
    if (!Array.isArray(values)) return [];
    return values.flatMap(v => {
      const value = optionalRecord(v)?.value;
      return typeof value === 'string' ? [value] : [];
    });
  }) ?? [];
  const solutions = [...answers, ...equivalents];
  const explanation = feedback?.explanation;
  if (explanation && hasCalculations(submittedSteps(explanation))) solutions.push(explanation);
  const reference = closestReference(steps, solutions);
  const marked = markedStep(comments, steps.length);
  const explicit = /推导|列式|求证|证明|演算/u.test(question.prompt);
  if (!hasCalculations(steps) && !explicit && marked === undefined && !hasCalculations(reference)) return [];

  const compared = stepValidityAgainstReference(steps, reference, sameStep);
  const mismatch = compared.findIndex(s => s.valid === false);
  // 只有整题错判时，最后一行是待核对的结论，不能据此把前面的推导判对。
  const index = mismatch >= 0 ? mismatch : marked ?? steps.length - 1;
  const tentative = mismatch < 0 && marked === undefined;
  const minimalQuestion = !tentative
    ? '这一步用到的条件和运算都成立吗？'
    : '目前只能确认整题有偏差，能从结论往前核对吗？';
  const base = buildDerivationEcfView({
    steps: compared.map((s, i) => i === index ? { ...s, valid: false } : s), minimalQuestion,
  });
  const verdicts = base.stepVerdicts.map(v => {
    if (v.stepIndex < index && !compared[v.stepIndex]?.valid) return { ...v, status: 'unknown' as const };
    return tentative && v.stepIndex === index ? { ...v, tentative: true as const } : v;
  });
  const revised = submittedSteps(correction?.correctedAnswer);
  if (revised.length !== steps.length) return verdicts;
  // 兼容早期只保存整段订正文本的单步修补，绝不把多行改写当成单步重验。
  const changes = steps.flatMap((s, i) => s.step === revised[i]?.step ? [] : [i]);
  const repaired = correction?.repairedStepIndex ?? changes[0];
  if (repaired === undefined || !revised[repaired] || changes.some(i => i !== repaired)) return verdicts;
  const updated = verdicts.map(v => v.stepIndex === repaired ? { ...v, stepText: revised[repaired]!.step } : v);
  if (repaired !== index) return tentative ? updated : verdicts;
  const target = revised[repaired].step;
  const valid = correction?.verdict === 'correct' ||
    (reference[index] && sameStep(target, reference[index].step)) ||
    (index === steps.length - 1 && solutions.some(text => sameStep(target, text)));
  return revalidateRepairedChain(updated, index, valid);
}
