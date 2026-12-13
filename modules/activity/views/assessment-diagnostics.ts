import { nonEmptyText, token, type AssessmentAnswerValue, type AssessmentCriterion } from '@mangekyo/module-content/views/assessment';
import { fitsAssessmentAnswerBudget } from '@mangekyo/module-content/views/assessment-budget';
import { choice, jsonDeepEqual, record } from '@mangekyo/module-content/views/parse';
import { assessmentErrorStages } from './assessment-values.ts';
import { optionalRecord } from './validation.ts';

export function diagnosticRules(criterion: AssessmentCriterion) {
  const rules = optionalRecord(criterion.parameters)?.diagnosticRules;
  if (rules === undefined) return [];
  if (!Array.isArray(rules) || rules.length > 8) throw new Error('每条标准最多支持 8 条错因规则。');
  const ids = new Set<string>();
  return rules.map(rule => {
    const { ruleId, when, errorStage, misconceptionTag, feedback } = record(rule);
    const id = token(ruleId, '诊断规则标识');
    if (ids.has(id)) throw new Error('诊断规则标识重复。');
    ids.add(id);
    const { answers } = record(when);
    if (!Array.isArray(answers) || answers.length !== criterion.inputs.length ||
        !answers.every(answer => ['numeric', 'text', 'trace', 'structured'].includes(String(optionalRecord(answer)?.kind))) ||
        !fitsAssessmentAnswerBudget(answers.map((value, i) => ({ slotId: criterion.inputs[i]!.slotId, value })))) {
      throw new Error('错因规则须为每个输入声明一个有界典型错答。');
    }
    return {
      answers, errorStage: choice(errorStage, assessmentErrorStages, '错步分类'),
      misconceptionTag: nonEmptyText(misconceptionTag, '错因标签'),
      ...(feedback === undefined ? {} : { feedback: nonEmptyText(feedback, '错因反馈') }),
    };
  });
}

export function matchDiagnostic(
  rules: ReturnType<typeof diagnosticRules>, answers: readonly AssessmentAnswerValue[],
) {
  const match = rules.find(rule => jsonDeepEqual(rule.answers, answers));
  if (!match) return {};
  const { answers: _, ...diagnostic } = match;
  return diagnostic;
}
