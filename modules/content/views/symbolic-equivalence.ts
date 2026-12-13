import type { AnswerSlot, AssessmentAnswerValue, AssessmentCriterion } from './assessment.ts';
import { criterionEvaluator, requireInputKinds } from './composable-grading.ts';
import { fields, record, text } from './parse.ts';

export const symbolicEquivalenceEvaluator = { id: 'symbolic-equivalence', version: '1' } as const;

function readRule(criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]) {
  requireInputKinds(criterion, slots, ['text']);
  const params = record(criterion.parameters);
  // 旧快照中的四个探针字段仅保留字段名兼容，字面比较不读取它们。
  fields(params, 'expected', 'formalExpected', 'diagnosticRules', 'variables', 'probeCount', 'tolerance', 'relativeTolerance');
  const expected = text(params.expected, '参考表达式').trim();
  const formal = params.formalExpected === undefined ? expected : text(params.formalExpected, '形式核验表达式').trim();
  return ([answer]: readonly AssessmentAnswerValue[]) => {
    if (answer?.kind !== 'text') throw new Error('符号判定须绑定文字作答。');
    const actual = text(answer.value, '符号作答').trim();
    if (actual !== expected) return { state: 'escalate' as const };
    return { state: 'scored' as const, proportion: 1, formalMatch: actual === formal };
  };
}

export const { validate: validateSymbolicEquivalence, evaluate: evaluateSymbolicEquivalence } =
  criterionEvaluator(symbolicEquivalenceEvaluator, readRule);
