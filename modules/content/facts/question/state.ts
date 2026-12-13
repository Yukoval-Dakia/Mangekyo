import { arithmeticPractice as parseArithmeticPractice } from '../../views/arithmetic-practice.ts';
import { choice, compact, fields, list, nonNegInt, opt, pageId, record, text } from '../../views/parse.ts';

const dispositionActions = ['resume', 'stop', 'withdraw', 'recheck'] as const;

export function parseQuestionDisposition(input: unknown) {
  const value = record(input);
  fields(value, 'action', 'scope', 'reason');
  const [action, scope, reason] = [choice(value.action, dispositionActions, '题目处置方式'), text(value.scope, '影响用途'), text(value.reason, '处置原因')];
  if (scope.length > 160 || (action === 'withdraw' && scope !== 'all')) throw new Error('题目处置范围无效。');
  if (reason.length > 2000) throw new Error('题目处置原因过长。');
  return { action, scope, reason } as const;
}

export function parseQuestionState(input: unknown) {
  const value = record(input);
  fields(value, 'questionId', 'restrictions', 'last', 'recheck', 'arithmeticPractice');
  const restrictions = list(value.restrictions).map(parseQuestionDisposition);
  if (restrictions.length > 32 || new Set(restrictions.map(entry => entry.scope)).size !== restrictions.length ||
      restrictions.some(entry => entry.action !== 'stop' && entry.action !== 'withdraw')) throw new Error('题目停发记录无效。');
  return {
    questionId: pageId(value.questionId), restrictions, recheck: nonNegInt(value.recheck, '复验代次'),
    last: value.last === null ? null : parseQuestionDisposition(value.last),
    ...compact({ arithmeticPractice: opt(value.arithmeticPractice, parseArithmeticPractice) }),
  };
}
