import { expect, it } from 'vitest';
import { MaintenanceSkill } from './maintenance-skill.ts';

it('MAN-286 后台补题只接受通过自检的完整题干，保留 Python 验算表达式', () => {
  const context = { concepts: [{ id: 'c', title: '溶液' }], edges: [], recentSignals: [], currentDate: '2026-12-14' };
  const rigor = { experiment: null, premises: [], decimal: null };
  const question = {
    conceptId: 'c', prompt: '(1) 求该混合液的 pH。', answer: '7', explanation: '恰好中和。', rationale: '巩固酸碱中和', rigor,
  };
  const sharedStem = '25℃ 时等体积混合 0.1 mol/L 盐酸和 0.1 mol/L NaOH 溶液。';
  const complete = { ...question, sharedStem, pythonCheck: '14 / 2 == 7' };
  const proposal = MaintenanceSkill.parse({
    shouldAct: true, suggestedQuestions: [
      question, { ...complete, rigor: undefined }, { ...complete, rigor: { ...rigor, premises: ['不存在的条件'] } },
      { ...complete, rigor: { ...rigor, decimal: { calculatorAllowed: false, constants: [] } } }, complete,
    ],
  }, '', context);
  expect(proposal.suggestedQuestions).toMatchObject([{ prompt: sharedStem + ' ' + question.prompt, pythonCheck: complete.pythonCheck }]);
});
