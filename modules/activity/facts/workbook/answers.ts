import { choiceAnswer } from '@mangekyo/module-capture/views/intake-question-cards';
import { absRational, compareRationals, numericAnswerRational, subtractRationals } from '@mangekyo/module-content/views/parse';
import { normalizeExactWorkbookAnswer } from '../../views/workbook-reference-values.ts';
import type { WorkbookAnswer, WorkbookExpected, WorkbookFeedback, WorkbookQuestion } from '../../views/workbook-values.ts';

export function workbookAnswerResult(question: WorkbookQuestion, answer: WorkbookAnswer, hasAttachment: boolean) {
  let result: WorkbookFeedback['result'] = answer === null && !hasAttachment ? 'unanswered' : 'pending';
  let expected: WorkbookExpected | null = null;
  if (question.kind === 'numeric') {
    const actual = answer === null ? null : numericAnswerRational(answer);
    const [target, tol] = [numericAnswerRational(question.answer), numericAnswerRational(question.tolerance)];
    const matches = actual && target && tol && compareRationals(absRational(subtractRationals(actual, target)), tol) <= 0;
    if (actual) result = matches ? 'correct' : 'incorrect';
    expected = { kind: 'numeric', value: question.answer, tolerance: question.tolerance, unit: question.unit };
  } else if (question.kind === 'rubric') {
    expected = { kind: 'rubric', rubric: question.rubric, rubricVersion: question.rubricVersion };
  } else if (question.kind === 'exact') {
    if (question.selfCheck && result !== 'unanswered') result = 'self-check';
    else if (answer !== null) {
      const actual = question.choice ? choiceAnswer(question.choice, String(answer)) : normalizeExactWorkbookAnswer(String(answer));
      result = question.answers.some(exp => normalizeExactWorkbookAnswer(exp) === actual) ? 'correct' : 'incorrect';
    }
    expected = { kind: 'exact', values: [...question.answers] };
  }
  return { result, expected };
}
