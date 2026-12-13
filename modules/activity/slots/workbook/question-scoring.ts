import { compareRationals, numericAnswerRational } from '@mangekyo/module-content/views/parse';
import {
  assessmentSubmission, type AssessmentAnswerValue, type AssessmentCriterion, type AssessmentRelease, type AssessmentRevisionRef,
} from '../../views/assessment-values.ts';
import { sameJsonValue } from '../../views/validation.ts';

type Item = AssessmentRelease['items'][number];
export const frozenValueEvaluator = { id: 'frozen-value-match', version: '1' } as const;

export function frozenAnswerSets(item: Item, criterion: AssessmentCriterion, releaseRef: AssessmentRevisionRef) {
  const raw = criterion.parameters as { alternatives?: unknown; value?: unknown; diagnosticRules?: unknown } | null;
  const { diagnosticRules: _, ...parameters } = raw ?? {};
  let sets = parameters?.alternatives;
  if (Object.keys(parameters).length === 1 && Object.hasOwn(parameters, 'value') && criterion.inputs.length === 1) {
    const addr = criterion.inputs[0]!;
    const kind = item.slots.find(s => s.slotId === addr.slotId)?.fields.find(f => f.path === addr.path)?.kind;
    sets = [[{ kind, value: parameters.value, ...(kind === 'numeric' ? { unit: null } : {}) }]];
  }
  if (!sameJsonValue(criterion.evaluator, frozenValueEvaluator) || criterion.maximum === null || Object.keys(parameters).length !== 1 ||
      !Array.isArray(sets) || !sets.length || sets.length > 16) {
    throw new Error('固定值规则需要满分和 1–16 套作答方案。');
  }
  const parsedSets = sets.map(set => {
    if (!Array.isArray(set) || set.length !== criterion.inputs.length) throw new Error('每套方案须覆盖所有标准输入。');
    const parsed = assessmentSubmission({
      releaseRef, submissionRef: releaseRef,
      answers: criterion.inputs.map((input, i) => ({
        ...input, itemId: item.itemId, schemaVersion: item.slots.find(s => s.slotId === input.slotId)?.schemaVersion, value: set[i],
      })),
    }, { releaseRef, items: [item] });
    if (parsed.overBudgetItems?.length) throw new Error('固定方案超出作答预算。');
    if (parsed.answers.some(({ value }) => value.kind === 'attachment')) throw new Error('固定值规则不评估附件引用。');
    return parsed.answers.map(({ value }) => value);
  });
  if (parsedSets.some((set, i) => parsedSets.slice(0, i).some(other => sameJsonValue(set, other)))) throw new Error('作答方案不能重复。');
  return parsedSets;
}

export function matchesFrozenValue(expected: AssessmentAnswerValue, actual: AssessmentAnswerValue) {
  if (expected.kind !== 'numeric' || actual.kind !== 'numeric') return sameJsonValue(expected, actual);
  const [left, right] = [numericAnswerRational(expected.value), numericAnswerRational(actual.value)];
  return expected.unit === actual.unit && left !== null && right !== null && compareRationals(left, right) === 0;
}

export function bestFrozenMatch(
  item: Item, criterion: AssessmentCriterion, releaseRef: AssessmentRevisionRef, answers: readonly AssessmentAnswerValue[],
) {
  const plans = frozenAnswerSets(item, criterion, releaseRef);
  const matches = plans.map(plan => plan.filter((value, i) => answers[i] !== undefined && matchesFrozenValue(value, answers[i])).length);
  return Math.max(...matches) / answers.length;
}
