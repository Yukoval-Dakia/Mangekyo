import {
  buildDerivationEcfView, revalidateRepairedChain, stepValidityAgainstReference, submittedSteps,
  type DerivationStepInput, type StepVerdict,
} from './derivation-ecf.ts';
import { parseTraceSteps } from './question-assessment.ts';
import { optionalRecord } from './validation.ts';
import { normalizeExactWorkbookAnswer } from './workbook-reference-values.ts';
import { reviewedSteps, type StepAssessment } from './workbook-step-checks.ts';
import type { WorkbookAnswer, WorkbookAttempt, WorkbookRubricAssessmentView } from './workbook-values.ts';

type StepCorrection = { repairedStepIndex?: number; correctedAnswer?: WorkbookAnswer; verdict?: string };
const sameStep = (a: string, b: string) => normalizeExactWorkbookAnswer(a) === normalizeExactWorkbookAnswer(b);

const hasCalculations = (steps: readonly DerivationStepInput[]) => steps.filter(s => /[=＝⇒→∴]/u.test(s.step)).length >= 2;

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

/** 只从已获准订正的冻结作答投影，仅依据有效判据、题步绑定与结构化参考比对，缺证据不猜测首错。 */
export function workbookStepVerdicts(
  attempt: WorkbookAttempt, itemId: string, grades: readonly WorkbookRubricAssessmentView[],
  formal?: StepAssessment, correction?: StepCorrection,
): readonly StepVerdict[] {
  const question = attempt.paper.questions.find(q => q.id === itemId);
  const item = attempt.paper.assessmentRelease?.items.find(i => i.itemId === itemId);
  const answer = attempt.answers[itemId];
  const [slot] = item?.slots ?? [];
  const isTrace = item?.slots.length === 1 && slot?.fields.length === 1 && slot.fields[0]?.kind === 'trace';
  const lines = isTrace && typeof answer === 'string' ? parseTraceSteps(answer).map(step => step.step).join('\n') : answer;
  const steps = submittedSteps(lines);
  if (steps.length < 2) return [];
  if (!question || item?.criteria.some(c => c.evaluator.id === 'code-test-suite')) return [];
  const feedback = attempt.feedback.find(f => f.questionId === itemId);
  const grade = grades.findLast(g => g.questionId === itemId);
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
  const { reviewed, hasChecks, numbered, structured, blocked } = reviewedSteps(
    steps, itemId, grade, formal, item?.criteria,
  );
  if (blocked) return [];
  const failed = steps.findIndex((_, i) => reviewed.get(i) === false);
  if (failed < 0 && hasChecks) return [];
  if (!isTrace && !hasCalculations(steps) && !hasCalculations(reference) && !numbered && failed < 0) return [];

  const compared = stepValidityAgainstReference(steps, reference, sameStep).map((s, i) =>
    reviewed.has(i) ? { ...s, valid: reviewed.get(i) } : s);
  const mismatch = compared.findIndex(s => s.valid === false);
  // 仅依据明确判据、题步绑定或参考步骤分歧定位首错；缺证据时不猜最后一步。
  const index = failed >= 0 ? failed : mismatch;
  if (index < 0) return [];
  const tentative = failed < 0;
  const minimalQuestion = !tentative
    ? '这一步用到的条件和运算都成立吗？'
    : '这一步和参考写法不同，条件和运算都成立吗？';
  const base = buildDerivationEcfView({
    steps: compared.map((s, i) => {
      if (i === index) return { ...s, valid: false };
      if (i < index && !s.valid) return { step: s.step };
      return s;
    }),
    minimalQuestion,
  });
  const verdicts = base.stepVerdicts.map(v => {
    if (reviewed.get(v.stepIndex)) return {
      ...v, status: structured && v.stepIndex > index ? 'carried_forward_valid' as const : 'valid' as const,
    };
    if (v.stepIndex === failed) return { ...v, tentative: false };
    if (v.stepIndex < index && !compared[v.stepIndex]?.valid) return { ...v, status: 'unknown' as const };
    return tentative && v.stepIndex === index ? { ...v, tentative: true as const } : v;
  });
  const revised = submittedSteps(correction?.correctedAnswer);
  if (revised.length !== steps.length) return verdicts;
  // 兼容早期只保存整段订正文本的单步修补，绝不把多行改写当成单步重验。
  const changes = steps.flatMap((s, i) => s.step === revised[i]?.step ? [] : [i]);
  const repaired = correction?.repairedStepIndex ?? changes[0];
  if (repaired === undefined || !revised[repaired] || changes.some(i => i !== repaired)) return verdicts;
  const target = revised[repaired].step;
  const updated = verdicts.map(v => v.stepIndex === repaired ? { ...v, stepText: target } : v);
  const stepMatchesRef = Boolean(reference[repaired] && sameStep(target, reference[repaired].step));
  const valid = correction?.verdict === 'correct' ||
    stepMatchesRef ||
    (repaired === steps.length - 1 && solutions.some(text => sameStep(target, text)));
  if (repaired !== index) {
    if (!tentative) return verdicts;
    if (correction?.verdict === 'correct') {
      return updated.map(v => v.status === 'first_divergence' ? { ...v, status: 'valid' as const } : v);
    }
    return stepMatchesRef ? updated.map(v => v.stepIndex === repaired ? { ...v, status: 'valid' as const } : v) : updated;
  }
  return revalidateRepairedChain(updated, index, valid);
}
