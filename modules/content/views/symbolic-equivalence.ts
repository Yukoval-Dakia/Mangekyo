import { compileAssessmentMathExpr, MathExpressionBudgetExceeded } from '@mangekyo/presentation-runtime/math-expr';
import type { AnswerSlot, AssessmentAnswerValue, AssessmentCriterion } from './assessment.ts';
import { criterionEvaluator, mathVariable, nonNegative, numericBounds, requireInputKinds } from './composable-grading.ts';
import { fields, intInRange, record, text } from './parse.ts';

export const symbolicEquivalenceEvaluator = { id: 'symbolic-equivalence', version: '1' } as const;

function readRule(criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]) {
  requireInputKinds(criterion, slots, ['text']);
  const params = record(criterion.parameters);
  fields(params, 'expected', 'variables', 'probeCount', 'tolerance', 'relativeTolerance', 'formalExpected', 'diagnosticRules');
  const variables = Object.entries(record(params.variables ?? {}));
  if (variables.length > 16) throw new Error('符号变量超出预算。');
  const names = variables.map(([name, range]) => {
    const { min, max } = numericBounds(range);
    if (min === max) throw new Error('探针区间须有非零宽度。');
    return mathVariable(name);
  });
  // Validate parameters from the existing rule format without sampling expressions.
  intInRange(params.probeCount ?? 16, names.length ? 4 : 1, 16, '探针数');
  nonNegative(params.tolerance ?? 1e-9, '绝对容差');
  nonNegative(params.relativeTolerance ?? 1e-8, '相对容差');
  const expected = text(params.expected, '参考表达式').trim();
  const formal = params.formalExpected === undefined ? undefined : text(params.formalExpected, '形式核验表达式').trim();
  compileAssessmentMathExpr(expected, names);
  if (formal !== undefined) compileAssessmentMathExpr(formal, names);
  return ([answer]: readonly AssessmentAnswerValue[]) => {
    if (answer?.kind !== 'text') throw new Error('符号判定须绑定文字作答。');
    const actual = answer.value.trim();
    if (actual !== expected) {
      try {
        compileAssessmentMathExpr(actual, names);
      } catch (error) {
        if (!(error instanceof SyntaxError) || error instanceof MathExpressionBudgetExceeded) throw error;
      }
      return { state: 'escalate' as const };
    }
    return {
      state: 'scored' as const, proportion: 1,
      ...(formal === undefined ? {} : { formalMatch: actual === formal }),
    };
  };
}

export const { validate: validateSymbolicEquivalence, evaluate: evaluateSymbolicEquivalence } =
  criterionEvaluator(symbolicEquivalenceEvaluator, readRule);
