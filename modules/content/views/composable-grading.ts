import type { AnswerSlot, AssessmentAnswerValue, AssessmentCriterion, AssessmentEvaluatorRef } from './assessment.ts';
import { boundedDiagnosticRules, fitsAssessmentAnswerBudget } from './assessment-budget.ts';
import { finiteNumber, isPlainObject, record } from './parse.ts';
import { declaredSlotKinds } from './question-evaluators.ts';

export type ComposableGrade = { readonly state: 'scored'; readonly proportion: number; readonly formalMatch?: boolean }
  | { readonly state: 'escalate' }
  | { readonly state: 'ungradable'; readonly reason: string };

export const scored = (proportion: number): ComposableGrade => ({ state: 'scored', proportion });
export const fastPass = (matched: boolean): ComposableGrade => matched ? scored(1) : { state: 'escalate' };
export const structured = (answer: AssessmentAnswerValue | undefined) =>
  answer?.kind === 'structured' && isPlainObject(answer.value) ? answer.value : undefined;

export function requireInputKinds(
  criterion: AssessmentCriterion, slots: readonly AnswerSlot[] | undefined, kinds: readonly AssessmentAnswerValue['kind'][],
) {
  if (criterion.inputs.length !== kinds.length || (slots && declaredSlotKinds(criterion, slots).some((kind, i) => kind !== kinds[i]))) {
    throw new Error('判定器输入与作答字段不匹配。');
  }
}

export function boundedList(value: unknown, maximum: number, label: string): readonly unknown[] {
  if (!Array.isArray(value) || !value.length || value.length > maximum) throw new Error(`${label}需要 1–${maximum} 项。`);
  return value;
}

export function nonNegative(value: unknown, label: string): number {
  const number = finiteNumber(value, label);
  if (number < 0) throw new Error(`${label}须为非负数。`);
  return number;
}

export function criterionEvaluator(
  ref: AssessmentEvaluatorRef,
  read: (criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]) => (answers: readonly AssessmentAnswerValue[]) => ComposableGrade,
) {
  const validate = (criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]) => {
    if (criterion.evaluator.id !== ref.id || criterion.evaluator.version !== ref.version || criterion.maximum === null) {
      throw new Error('确定性判定须绑定已知版本与冻结满分。');
    }
    boundedDiagnosticRules(record(criterion.parameters).diagnosticRules);
    return read(criterion, slots);
  };
  return {
    validate(criterion: AssessmentCriterion, slots: readonly AnswerSlot[]) { validate(criterion, slots); },
    evaluate(criterion: AssessmentCriterion, answers: readonly AssessmentAnswerValue[]): ComposableGrade {
      try {
        if (answers.length !== criterion.inputs.length ||
            !fitsAssessmentAnswerBudget(answers.map((value, i) => ({ slotId: criterion.inputs[i]!.slotId, value })))) {
          return { state: 'ungradable', reason: '确定性判定缺少输入或作答超出预算。' };
        }
        return validate(criterion)(answers);
      } catch {
        return { state: 'ungradable', reason: '作答或判定规则无效，或超出确定性验算预算。' };
      }
    },
  };
}

export function mathVariable(value: unknown): string {
  if (typeof value !== 'string' || value.length > 64 || !/^[A-Za-z_]\w*$/.test(value) ||
      ['__proto__', 'constructor', 'prototype', 'PI', 'pi', 'E', 'e'].includes(value)) throw new Error('数学变量无效。');
  return value;
}

export function numericBounds(value: unknown): { min: number; max: number } {
  const { min, max } = record(value);
  const bounds = { min: finiteNumber(min, '下界'), max: finiteNumber(max, '上界') };
  if (bounds.min > bounds.max || !Number.isFinite(bounds.max - bounds.min)) throw new Error('数值范围无效。');
  return bounds;
}
