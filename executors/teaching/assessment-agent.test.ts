import {expect, it} from 'vitest';
import { assessmentQuote } from './skills/assessment-evidence.ts';
import { assessWithAgent } from './skills/assessment-skill.ts';
import {bodyOf, chatReply, deps, mockChat, toolCall, watchFetch} from './test/chat.ts';

it.each([
  ['150÷3=45', 'partial'], ['150÷3=50', 'pending'],
])('checks the grader’s quotation %s against the original answer', async (quote, expected) => {
  const value = {verdict: 'partial', checks: [
    {criterion: '总量模型', status: 'correct', reference: '用总路程除以总时间', quote},
    {criterion: '除法', status: 'incorrect', reference: '150÷3=50', quote}]};
  mockChat(() => JSON.stringify(value));
  const result = await assessWithAgent({question:'求平均速度', answer:'150÷3=45', rubric:'看模型与数值'}, deps);
  expect(result.verdict).toBe(expected);
  expect(result.evidence).toEqual(expected === 'pending' ? [] : ['150÷3=45']);
  expect(result.checks).toEqual(expected === 'pending' ? undefined : [
    { criterion: '总量模型', status: 'met', evidence: quote, quote, reference: '用总路程除以总时间' },
    { criterion: '除法', status: 'unmet', evidence: quote, quote, reference: '150÷3=50' },
  ]);
});

it('sends only the approved search topic and reuses the completed search on replay', async () => {
  const received: string[] = []; let round = 0;
  watchFetch().mockImplementation(async (url, init) => {
    if (url === 'https://api.exa.ai/search') {received.push(bodyOf(init).query);
      return Response.json({results: [{title: 'Gravity', url: 'https://example.test/reference', highlights: ['Earth attracts objects.']}]});
    }
    if (round++ === 0) return chatReply([toolCall('first', 'exa_search', {query:'private student submission'})]);
    return chatReply(JSON.stringify({verdict:'correct', checks:[{criterion:'力', status:'correct', reference:'重力', quote:'重力'}]}));
  });
  const journal = new Map<string, string>();
  const run = () => assessWithAgent({question:'力的名称？', answer:'重力', rubric:'名称正确'}, {
    ...deps, allowSearch:true, exaApiKey:'test-key', publicSearchQuery:'gravity',
    runEffect:async (step, invoke) => {
      if (!journal.has(step.requestDigest)) journal.set(step.requestDigest, await invoke(String(step.index)));
      return journal.get(step.requestDigest)!;
    }});
  const first = await run();
  expect(first.verdict).toBe('correct');
  expect(await run()).toEqual(first);
  expect(received).toEqual(['gravity']);
});

it('uses the explicit total when individual criteria also mention their maxima', async () => {
  const checks = [{criterion:'面积', status:'correct', reference:'面积为6', quote:'6', earned:2, possible:2},
    {criterion:'周长', status:'incorrect', reference:'周长为10', quote:'8', earned:0, possible:1}];
  mockChat(({messages}) => {
    expect(JSON.parse(messages.at(-1)!.content).maximum).toBe(3);
    return JSON.stringify({verdict:'partial', checks});
  });
  const result = await assessWithAgent({question:'2×3的矩形面积和周长？', answer:'6 和 8',
    rubric:'面积满分2分，周长满分1分，总分3分。'}, deps);
  expect(result.score).toEqual({earned:2, maximum:3});
});

it('keeps ordinary rubric grading to one model round', async () => {
  const fetch = mockChat(() => JSON.stringify({verdict: 'correct', checks: [
    {criterion: '除法', status: 'correct', reference: '150÷3=50', quote: '50'},
  ]}));
  const result = await assessWithAgent({question: '150÷3？', answer: '50', rubric: '商正确'}, deps);
  expect(result.verdict).toBe('correct');
  expect(fetch).toHaveBeenCalledTimes(1);
  const body = bodyOf(fetch.mock.calls[0]?.[1]);
  expect(body.messages[0].content).toContain('主动调用 python_check');
  expect(body.tools.map((tool: {function: {name: string}}) => tool.function.name)).toEqual(['open_tool_result', 'python_check']);
});

it('admits witnessed 5-value error_stage and rejects invalid or full-credit values', async () => {
  const checks = [{criterion:'除法', status:'incorrect', reference:'150÷3=50', quote:'150÷3=45'}];
  const run = (reply: object, answer = '150÷3=45') => (mockChat(() => JSON.stringify(reply)), assessWithAgent({question:'平均速度', answer, rubric:'看算式'}, deps));
  expect((await run({verdict:'partial', error_stage:'execution', checks})).errorStage).toBe('execution');
  expect((await run({verdict:'partial', checks})).errorStage).toBeUndefined();
  expect((await run({verdict:'correct', error_stage:'execution', checks:[{criterion:'答案', status:'correct', reference:'50', quote:'50'}]}, '50')).errorStage).toBeUndefined();
  expect(await run({verdict:'partial', error_stage:'guessing', checks})).toMatchObject({verdict:'pending'});
});

it.each([
  ['moduleScope', '政治与法治', '经济与社会', '说明政府依法行政', 'modeling'],
  ['requiredActor', '基层政府', '村委会', '基层政府管理村务', 'reading'],
] as const)('applies the %s hard gate to an otherwise full-score model grade', async (field, value, expected, quote, errorStage) => {
  mockChat(() => JSON.stringify({ verdict: 'correct', gates: { [field]: { value, quote } },
    checks: [{ criterion: '原理', status: 'correct', reference: '解释原理', quote, earned: 4, possible: 4 }] }));
  const outcome = await assessWithAgent({ question: '结合材料回答', answer: quote, rubric: '总分4分。', [field]: expected }, deps);
  expect(outcome).toMatchObject({ verdict: 'incorrect', score: { earned: 0, maximum: 4 }, errorStage, evidence: [quote] });
});

it.each([false, true])('grounds linked criteria in their frozen paragraph spans (quoted=%s)', async quoted => {
  const quote = quoted ? '村民代表参加议事会，体现民主协商。' : '体现民主协商。';
  mockChat(() => JSON.stringify({ verdict: quoted ? 'correct' : 'partial', checks: [
    { criterion: '原理', status: 'correct', reference: '民主协商', quote: '民主协商', earned: 2, possible: 2 },
    { criterion: '材料', criterionRef: 'link', status: quoted ? 'correct' : 'incorrect', reference: '引用活动',
      quote, earned: quoted ? 2 : 0, possible: 2, ...(quoted ? { materialQuote: '参加议事会' } : { principleMet: true }) },
  ] }));
  const outcome = await assessWithAgent({ question: '结合材料解释', answer: quote, rubric: '总分4分。',
    criterionRef: { link: { paragraphId: 'p2', charSpan: [0, 9] } }, paragraphs: { p2: '村民代表参加议事会。' } }, deps);
  if (quoted) expect(outcome).toMatchObject({ verdict: 'correct', score: { earned: 4, maximum: 4 },
    materialEvidence: [{ criterionRef: 'link', paragraphId: 'p2', charSpan: [0, 9], materialQuote: '参加议事会', quote }] });
  else expect(outcome).toMatchObject({ verdict: 'partial', score: { earned: 2, maximum: 4 }, errorStage: 'expression' });
});

it('rejects a valid material quotation when it falls outside the criterion span', async () => {
  const answer = '开会并投票。';
  mockChat(() => JSON.stringify({ verdict: 'correct', checks: [{ criterion: '材料', criterionRef: 'link',
    status: 'correct', reference: '会议记录', quote: answer, materialQuote: '投票' }] }));
  const result = await assessWithAgent({ question: '引用材料', answer, rubric: '结合指定材料。',
    criterionRef: { link: { paragraphId: 'p', charSpan: [0, 2] } }, paragraphs: { p: answer } }, deps);
  expect(result).toMatchObject({ verdict: 'pending', evidence: [] });
});

it('MAN-107 复核只发送目标声明，模型无法借量规总分给开放作答计分', async () => {
  const declaration = { checkId: 'support', label: '论据' };
  const input = {
    question: '说明理由', answer: '引文足以说明此事。', rubric: '总分5分。\n@check support | 论据',
    critique: { verifiableChecks: [declaration], focusCheckId: 'support', ungradableDimensions: [] },
  };
  const critique = {
    verifiableChecks: [{ ...declaration, state: 'unknown', observation: '缺证' }], ungradableDimensions: [],
  };
  const fetch = mockChat(() => JSON.stringify({ critique, verdict: 'correct' }));
  const result = await assessWithAgent(input, deps);
  expect(result).toMatchObject({ verdict: 'pending', critiqueRaw: critique });
  expect(result.score).toBeUndefined();
  const messages = bodyOf(fetch.mock.calls[0]?.[1]).messages;
  expect(messages[0].content).toContain('最多 3 处');
  expect(messages[0].content).toContain('严禁整段代写');
  expect(JSON.parse(messages.at(-1).content)).toEqual(input);
  mockChat(() => JSON.stringify({ critique, score: { earned: 1, maximum: 5 } }));
  expect((await assessWithAgent(input, deps)).critiqueRaw).toBeUndefined();
});

it.each(['解：\\frac{1}{2}，\n得分。', '解：\\frac{9}{2}，\n得分。'])(
  '规范化作答和材料引用，同时拒收不同数值的引文 %s', async quote => {
    const answer = '解 : \\frac { 1 }{2}, 得分。';
    const material = '原文（试验），　记录。';
    mockChat(() => JSON.stringify({ verdict: 'correct', checks: [
      { criterion: '计算', status: 'correct', reference: '按原文计算', criterionRef: 'ref', quote,
        materialQuote: '原文(试验),\n记录.' },
    ] }));
    const result = await assessWithAgent({
      question: '请结合材料', answer, rubric: '核对计算', criterionRef: { ref: { paragraphId: 'p', charSpan: [0, material.length] } },
      paragraphs: { p: material },
    }, deps);
    if (quote.includes('{9}')) expect(result.verdict).toBe('pending');
    else expect(result).toMatchObject({
      verdict: 'correct', checks: [{ quote: answer }], materialEvidence: [{ materialQuote: material, quote: answer }],
    });
  },
);

it('保留上下标数学结构，不把 10-3 与 10⁻³ 或 x2 与 x²/x₂ 误判为同一引文', async () => {
  expect(assessmentQuote('10-3', '10⁻³')).toBeUndefined();
  expect(assessmentQuote('10⁻³', '10-3')).toBeUndefined();
  expect(assessmentQuote('x2', 'x²')).toBeUndefined();
  expect(assessmentQuote('x²', 'x2')).toBeUndefined();
  expect(assessmentQuote('x2', 'x₂')).toBeUndefined();
  expect(assessmentQuote('x²', 'x₂')).toBeUndefined();
  expect(assessmentQuote('1.34 × 10⁻³ mol/L', '1.34×10^-3 mol/L')).toBe('1.34 × 10⁻³ mol/L');
  expect(assessmentQuote('H₂O 与 x²', 'H_2O与x^2')).toBe('H₂O 与 x²');
  mockChat(() => JSON.stringify({
    verdict: 'correct',
    checks: [{ criterion: '浓度', status: 'correct', reference: '10⁻³', quote: '10⁻³', earned: 1, possible: 1 }],
  }));
  const result = await assessWithAgent({ question: '写出浓度', answer: '10-3', rubric: '总分1分。' }, deps);
  expect(result.verdict).toBe('pending');
  expect(result.evidence).toEqual([]);
});

it('支持 ... 与 …… 省略号有序多段引文，同时拒收乱序、编造或超长越界引文', async () => {
  const answer = '对照组置于黑暗环境，实验组置于光照环境，培养一段时间后测定氧气释放量，预期实验组氧气释放量高于对照组，说明光能促进光合作用。';
  expect(assessmentQuote(answer, '实验组置于光照环境……预期实验组氧气释放量高于对照组')).toBe(
    '实验组置于光照环境，培养一段时间后测定氧气释放量，预期实验组氧气释放量高于对照组',
  );
  expect(assessmentQuote(answer, '对照组置于黑暗环境...测定氧气释放量...说明光能促进光合作用')).toBe(
    '对照组置于黑暗环境，实验组置于光照环境，培养一段时间后测定氧气释放量，预期实验组氧气释放量高于对照组，说明光能促进光合作用',
  );
  expect(assessmentQuote(answer, '……说明光能促进光合作用……')).toBe('说明光能促进光合作用');
  expect(assessmentQuote(answer, '预期实验组氧气释放量高于对照组……实验组置于光照环境')).toBeUndefined();
  expect(assessmentQuote(answer, '实验组置于光照环境……预期对照组高于实验组')).toBeUndefined();
  expect(assessmentQuote(answer, '……')).toBeUndefined();
  expect(assessmentQuote('溶液浓度为 10⁻³ mol/L 且满足 x² = 4', '10-3……x2')).toBeUndefined();

  const longAnswer = '实验组置于光照环境，' + '控制温度湿度与二氧化碳浓度保持一致，'.repeat(32) + '预期实验组氧气释放量显著高于对照组。';
  const longExcerpt = assessmentQuote(longAnswer, '实验组置于光照环境……预期实验组氧气释放量显著高于对照组');
  expect(longExcerpt).toBe('预期实验组氧气释放量显著高于对照组');
  expect(longAnswer.includes(longExcerpt!)).toBe(true);

  mockChat(() => JSON.stringify({
    verdict: 'correct',
    checks: [{
      criterion: '实验预期', status: 'correct', reference: '写明光照组高于黑暗组',
      quote: '实验组置于光照环境……预期实验组氧气释放量高于对照组', earned: 4, possible: 4,
    }],
  }));
  const graded = await assessWithAgent({ question: '写明实验预期', answer, rubric: '总分4分。' }, deps);
  expect(graded).toMatchObject({ verdict: 'correct', score: { earned: 4, maximum: 4 } });
  expect(answer.includes(graded.checks![0]!.quote)).toBe(true);
});
