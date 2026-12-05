import { expect, it } from 'vitest';
import { verifyAuthoredQuestionDraft } from './question-verifier-skill.ts';
import { deps, mockChat } from '../test/chat.ts';

it.each([
  ['{1/2,2}', '{2,0.5}', '{0.50,2}', 'verified'],
  ['{1/3,2}', '{2,(1)/(3)}', '{1/3,2}', 'verified'],
  ['[1/3,2)', '[(1)/(3),2)', '[1/3,2)', 'verified'],
  ['{1/2,2}', '{2}', '{0.50,2}', 'conflict'],
  ['(-∞,0] ∪ (1,2)', '(1,2) ∪ (-inf,0]', 'Interval(-∞,0] ∪ (1,2)', 'verified'],
  ['(0,2]', '[0,2]', '(0,2]', 'conflict'],
  ['[0,1]', '[0,1]', '[0.0,1.000]', 'verified'],
  ['{1,1.000009}', '{1}', '{1}', 'conflict'],
  ['[0,1]', '[0,1]', '[0,1.000009]', 'conflict'],
  ['接触电阻增大→电流减小→读数偏低', '接触电阻增大 -> 电流减小 -> 读数偏低。', '接触电阻增大⇒电流减小⇒读数偏低', 'verified'],
  ['接触电阻增大→电流减小→读数偏低', '电流减小→接触电阻增大→读数偏低', '接触电阻增大→电流减小→读数偏低', 'conflict'],
])('compares the full authored answer %s with both blind solves', async (answer, first, second, status) => {
  const solutions = [first, second];
  const solve = mockChat((_, round) => JSON.stringify({ answer: solutions[round] }));
  const result = await verifyAuthoredQuestionDraft({ title: '临界值核对', prompt: '求所有临界条件。', answer }, { provider: deps.provider });
  expect(result).toMatchObject({ status, method: 'dual_solve' });
  expect(result.solverAnswers).toEqual(solutions);
  expect(solve).toHaveBeenCalledTimes(2);
});
