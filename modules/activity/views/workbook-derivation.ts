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

const NEGATED_STEP_FAULT = /(?:没|无|未|非|不(?:存在|是|算|会)?$)/u;
const STEP_FAULT = /第\s*(\d+)\s*步([^，,；;。！？\n第]{0,20}?)(?:错|漏|不符|不成立|偏差|有误)/gu;

function markedStep(comments: readonly string[], count: number, reviewed: ReadonlyMap<number, boolean>) {
  let earliest: number | undefined;
  for (const comment of comments) {
    for (const clause of comment.split(/[，,；;。！？\n]/u)) {
      for (const match of clause.matchAll(STEP_FAULT)) {
        if (NEGATED_STEP_FAULT.test(match[2]!.trim())) continue;
        const index = Number(match[1]) - 1;
        if (index >= 0 && index < count && !reviewed.get(index) && (earliest === undefined || index < earliest)) {
          earliest = index;
        }
      }
    }
  }
  return earliest;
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
  const { reviewed, hasChecks, numbered, structured } = reviewedSteps(steps, itemId, grade, formal, item?.criteria);
  const failed = steps.findIndex((_, i) => reviewed.get(i) === false);
  const textStep = failed < 0 && !structured ? markedStep(comments, steps.length, reviewed) : undefined;
  const marked = failed >= 0 ? failed : textStep;
  if (marked === undefined && hasChecks) return [];
  const explicit = /推导|列式|求证|证明|演算/u.test(question.prompt);
  if (!hasCalculations(steps) && !explicit && !hasCalculations(reference) && !numbered && textStep === undefined) return [];

  const compared = stepValidityAgainstReference(steps, reference, sameStep).map((s, i) =>
    reviewed.has(i) ? { ...s, valid: reviewed.get(i) } : s);
  const mismatch = compared.findIndex(s => s.valid === false);
  // 优先使用明确的逐步评阅依据；仅靠参考文本差异或整题错判时保持 tentative，避免把数学等价写法钉死为错误。
  const index = marked !== undefined ? marked : mismatch >= 0 ? mismatch : steps.length - 1;
  const tentative = marked === undefined;
  const minimalQuestion = !tentative
    ? '这一步用到的条件和运算都成立吗？'
    : mismatch >= 0
      ? '这一步和参考写法不同，条件和运算都成立吗？'
      : '目前只能确认整题有偏差，能从结论往前核对吗？';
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
