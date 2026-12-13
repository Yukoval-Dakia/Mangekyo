import { expect, it, vi } from 'vitest';
import { TeachingError, type CompletionTransport } from '@mangekyo/executor-llm-transport';
import { numberedAnswers } from './question-answer-comparison.ts';
import { verifyAuthoredQuestionDraft } from './question-verifier-skill.ts';
import { deps, mockChat } from '../test/chat.ts';

it.each([
  ['1/4', '0.25', '2^(-2)', 'verified'],
  ['2', '2', '3', 'conflict'],
  ['1e-31', '0', '1e-31', 'conflict'],
  ['{1/2,2}', '{2,0.5}', '{0.50,2}', 'verified'],
  ['{1/3,2}', '{2,(1)/(3)}', '{1/3,2}', 'verified'],
  ['[1/3,2)', '[(1)/(3),2)', '[1/3,2)', 'verified'],
  ['{1/2,2}', '{2}', '{0.50,2}', 'conflict'],
  ['{}', '∅', '\\emptyset', 'verified'],
  ['(-∞,0] ∪ (1,2)', '(1,2) ∪ (-inf,0]', 'Interval(-∞,0] ∪ (1,2)', 'verified'],
  ['(0,2]', '[0,2]', '(0,2]', 'conflict'],
  ['[0,1]', '[0,1]', '[0.0,1.000]', 'verified'],
  ['{1,1.000009}', '{1}', '{1}', 'conflict'],
  ['[0,1]', '[0,1]', '[0,1.000009]', 'conflict'],
  ['[0,1]', '[0,1]', '[1,0]', 'conflict'],
  ['接触电阻增大→电流减小→读数偏低', '接触电阻增大 -> 电流减小 -> 读数偏低。', '接触电阻增大⇒电流减小⇒读数偏低', 'verified'],
  ['接触电阻增大→电流减小→读数偏低', '接触电阻增大→电流增加→读数偏高', '接触电阻增大→电流减小→读数偏低', 'conflict'],
  ['2(1+sqrt(2))', '2(1+sqrt(2))', '2(1+sqrt(2))', 'verified'],
  ['2²', '4', '4', 'verified'],
  ['2²', '22', '22', 'conflict'],
  ['10⁻³', '0.001', '1e-3', 'verified'],
  ['10⁻³', '7', '7', 'conflict'],
  ['(1) 2²；(2) 10⁻³', '(1) 4；(2) 0.001', '①4；②1e-3', 'verified'],
  ['(1) 2²；(2) 10⁻³', '(1) 22；(2) 7', '(1) 22；(2) 7', 'conflict'],
  ['(1) sqrt(2) m；(2) 3 s', '(1) \\sqrt{2} m；(2) 3 s', '①sqrt(2) m；②3 s', 'verified'],
  ['(1) sqrt(2) m；(2) 3 s', '(1) sqrt(2) m；(2) 4 s', '(1) sqrt(2) m；(2) 3 s', 'conflict'],
  ['(0,0)', '(0,0)', '(0, 0)', 'verified'],
  ['(2,1)', '(2, 1)', '(2,1)', 'verified'],
])('compares the full authored answer %s with both blind solves', async (answer, first, second, status) => {
  const solutions = [first, second];
  const solve = mockChat((_, round) => JSON.stringify({ answer: solutions[round] }));
  const result = await verifyAuthoredQuestionDraft({ title: '临界值核对', prompt: '求所有临界条件。', answer }, { provider: deps.provider });
  expect(result).toMatchObject({ status, method: 'dual_solve' });
  if (status === 'verified') expect(result.summary).toBe('答案已核对');
  expect(result.solverAnswers).toEqual(solutions);
  expect(solve).toHaveBeenCalledTimes(2);
});

it.each([
  '(1) 功为 2 kJ；(2) 压强为 3 kPa',
  '（1）功为 2 kJ；（2）压强为 3 kPa',
  '①功为 2 kJ；②压强为 3 kPa',
  '1. 功为 2 kJ\n2. 压强为 3 kPa',
])('splits a numbered Chinese answer %s and checks each quantity', async answer => {
  const solve = mockChat((_, round) => JSON.stringify({
    answer: round === 0 ? ['W=2000 J', 'p=3000 Pa'] : '①做功等于 2000 J；②压强为 3 × 10^3 Pa',
  }));
  const result = await verifyAuthoredQuestionDraft(
    { title: '功和压强', prompt: '分别求功与压强。', answer }, { provider: deps.provider },
  );
  expect(result).toMatchObject({ status: 'verified', method: 'dual_solve' });
  expect(solve).toHaveBeenCalledTimes(2);
});

it('distinguishes part numbers from parenthesized function arguments and expressions', () => {
  expect([...numberedAnswers('(1) sqrt(2) m；(2) 3 s').entries()]).toEqual([[1, 'sqrt(2) m'], [2, '3 s']]);
  expect([...numberedAnswers('(1) (1)/(3)；(2) sin(2)').entries()]).toEqual([[1, '(1)/(3)'], [2, 'sin(2)']]);
  expect([...numberedAnswers('(1) x = (2)；(2) y = 3').entries()]).toEqual([[1, 'x = (2)'], [2, 'y = 3']]);
  expect([...numberedAnswers('①4②5').entries()]).toEqual([[1, '4'], [2, '5']]);
});

it('blocks a dimension mismatch in a structured part even when the magnitude matches', async () => {
  mockChat((_, round) => JSON.stringify({ answer: ['50 cm', round === 0 ? '3 N' : '3 Pa'] }));
  const result = await verifyAuthoredQuestionDraft({
    title: '距离和压强', prompt: '分别求距离与压强。', answer: '参考答案见分问', partAnswers: ['0.5 m', '3 N'],
  }, { provider: deps.provider });
  expect(result).toMatchObject({ status: 'conflict', summary: expect.stringContaining('第 2 问') });
});

it.each([
  ['电阻升高所以电流变小', '电阻增大导致电流降低', 'equivalent', 'unverified'],
  ['只改变光照强度并保持温度一致', '设置明暗两组，其他条件相同', 'equivalent', 'unverified'],
  ['把温度保持不变再比较电流', '比较时同时升高温度和减少电压', 'conflict', 'conflict'],
  ['选用相同体积的溶液', '各组测定反应速率', 'unknown', 'unverified'],
  ['温度升高→温度下降', '温度上升→温度降低', 'equivalent', 'unverified'],
  ['动能为 2 J', '势能为 2 J', 'conflict', 'conflict'],
  ['x=1', 'y=1', 'conflict', 'conflict'],
])('reviews qualitative differences between %s and %s', async (answer, paraphrase, verdict, status) => {
  const transport: CompletionTransport = vi.fn(async (_url, raw, _key, id, hooks) => {
    const body = JSON.parse(raw);
    expect(body.reasoning_effort).toBe('low');
    if (id.includes('-solve-')) {
      expect(JSON.stringify(body.messages)).not.toContain(answer);
      return { content: JSON.stringify({ answer: paraphrase }) };
    }
    expect(hooks.ttftMs).toBe(12_000);
    const { comparisons } = JSON.parse(body.messages[1].content);
    return { content: JSON.stringify({
      comparisons: comparisons.map(({ pair }: { pair: number }) => ({ pair, verdict, reason: '同一对象的关键条件已核对。' })),
    }) };
  });
  const result = await verifyAuthoredQuestionDraft(
    { title: '实验题', prompt: '写出结论或实验步骤。', answer },
    { provider: { ...deps.provider, reasoningEffort: 'high' }, requestId: 'semantic-review', transport },
  );
  expect(result).toMatchObject({ status, summary: expect.any(String) });
  expect(transport).toHaveBeenCalledTimes(3);
});

it('keeps the surviving solver when the other times out, even with a true Python check', async () => {
  const transport: CompletionTransport = vi.fn(async (_url, raw, _key, id, hooks) => {
    expect(JSON.parse(raw).reasoning_effort).toBe('low');
    expect(hooks).toMatchObject({ ttftMs: 45_000, idleMs: 45_000, maxRetries: 0 });
    if (id.includes('-solve-2')) throw new TeachingError('provider_timeout', '模拟盲解超时');
    return { content: '{"answer":"2"}' };
  });
  const result = await verifyAuthoredQuestionDraft(
    { title: '计算', prompt: '算出结果。', answer: '2', pythonCheck: '1 + 1 == 2' },
    { provider: { ...deps.provider, reasoningEffort: 'high' }, requestId: 'solver-timeout', timeoutMs: 90_000, transport },
  );
  expect(transport).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({
    status: 'unverified', method: 'python_only', solverAnswers: ['2'], pythonPassed: true,
    summary: expect.stringContaining('已完成 1/2 次答案核对；数值验算已通过'),
  });
});

it('degrades when the semantic judge is unavailable and honors a shorter caller budget', async () => {
  const transport: CompletionTransport = async (_url, _raw, _key, id, hooks) => {
    expect(hooks.ttftMs).toBe(800);
    if (!id.includes('-solve-')) throw new TeachingError('provider_unavailable', '语义复核不可用');
    return { content: '{"answer":"保持温度一致，比较两组。"}' };
  };
  const result = await verifyAuthoredQuestionDraft(
    { title: '实验', prompt: '写出操作步骤。', answer: '固定温度后作组间对照' },
    { provider: deps.provider, requestId: 'semantic-unavailable', timeoutMs: 800, transport },
  );
  expect(result).toMatchObject({ status: 'unverified', summary: expect.stringContaining('仍需复核') });
});

it('MAN-324 整题和小题只有占位式时不执行验算，也不记录通过', async () => {
  const pythonVerifier = vi.fn(async () => ({ ran: true, passed: true }));
  const draft = {
    title: '胰岛素对照实验', prompt: '说明如何设置对照组。', answer: '注射等量生理盐水。',
    pythonCheck: 'True', partPythonChecks: ['False', '1 == 1', '2 == 2', 'bool("insulin")', '"a" == "a"', 'True or 1 + 1 == 3'],
  };
  const result = await verifyAuthoredQuestionDraft(draft, { pythonVerifier });
  expect(pythonVerifier).not.toHaveBeenCalled();
  expect(result).toMatchObject({ method: 'none', pythonChecked: false, summary: '已完成 0/2 次答案核对。待人工核验。' });
  expect(result).not.toHaveProperty('pythonPassed');
});

it('MAN-324 组合题仅执行有计算内容的小题验算', async () => {
  const result = await verifyAuthoredQuestionDraft({
    title: '面积', prompt: '计算长 3 宽 4 的矩形面积。', answer: '12',
    pythonCheck: 'False', partPythonChecks: ['abs(3 * 4 - 12) < 1e-9', 'bool("insulin")'],
  });
  expect(result).toMatchObject({
    method: 'python_only', pythonChecked: true, pythonPassed: true, summary: expect.stringContaining('数值验算已通过'),
  });
});

it('runs the Python AST check without a model and blocks a false result', async () => {
  const draft = { title: '计算', prompt: '算出结果。', answer: '3' };
  const result = await verifyAuthoredQuestionDraft({ ...draft, pythonCheck: '1 + 1 == 3' });
  expect(result).toMatchObject({ status: 'conflict', pythonPassed: false, summary: '数值验算未通过' });
  await expect(verifyAuthoredQuestionDraft(draft)).resolves.toMatchObject({
    status: 'unverified', summary: expect.stringContaining('已完成 0/2 次答案核对'),
  });
});

it.each([
  [[], 'verified'],
  [undefined, 'unverified'],
  [[{ kind: 'missing-given', detail: '' }], 'unverified'],
  [[{ kind: 'missing-given', detail: '题干未给出反应容器恒压条件。' }], 'conflict'],
])('checks shared and part rubrics even on matching solves, with audit %j', async (qualitySignals, status) => {
  const part = { label: '甲', prompt: '体积变化如何？', answer: '增大', rubric: ['按恒压推理'] };
  const draft = {
    title: '气体', prompt: '定量理想气体升温。甲 体积变化如何？', answer: '增大', rubric: ['按给定边界分析'],
    parts: [part], partAnswers: [part.answer],
  };
  const messages: string[] = [];
  const transport: CompletionTransport = async (_url, raw, _key, id) => {
    const user = JSON.parse(raw).messages[1].content;
    if (id.includes('-solve-')) {
      messages.push(user);
      return { content: JSON.stringify({ answer: ['增大'] }) };
    }
    messages.push(user);
    return { content: JSON.stringify({ comparisons: [], qualitySignals }) };
  };
  const result = await verifyAuthoredQuestionDraft(draft, { provider: deps.provider, requestId: 'review', transport });
  expect(messages).toHaveLength(3);
  for (const blind of messages.slice(0, 2)) expect(blind).not.toMatch(/按恒压推理|按给定边界分析|增大/);
  expect(JSON.parse(messages[2]!)).toMatchObject({ rubric: draft.rubric, parts: [part], comparisons: [] });
  expect(result.status).toBe(status);
});
