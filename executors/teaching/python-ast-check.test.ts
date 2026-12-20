import { describe, expect, it } from 'vitest';
import { answersEquivalent, compareMathematicalAnswers, runIsolatedPythonCheck } from './python-ast-check.ts';
import { assessWithAgent } from './skills/assessment-skill.ts';
import { MaintenanceSkill } from './skills/maintenance-skill.ts';
import { OnboardingSkill } from './skills/onboarding-skill.ts';
import { isSelfContainedPrompt, rigorIssue } from './skills/question-rigor.ts';
import { deps, mockChat } from './test/chat.ts';

describe('runIsolatedPythonCheck', () => {
  it('runs bounded arithmetic checks and rejects hostile expressions', async () => {
    await expect(runIsolatedPythonCheck('1 + 2 == 3')).resolves.toMatchObject({ ran: true, passed: true });
    await expect(runIsolatedPythonCheck('2 ** 3 == 9')).resolves.toMatchObject({ ran: true, passed: false });
    await expect(runIsolatedPythonCheck('__import__("os").system("id")')).resolves.toMatchObject({ ran: false });
    await expect(runIsolatedPythonCheck(`1${'+'.repeat(2_000)}1`)).resolves.toMatchObject({
      ran: false, detail: 'Python 验算表达式过长。',
    });
  });

  it('honours abort signals before spawning', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(runIsolatedPythonCheck('1 == 1', controller.signal)).resolves.toMatchObject({
      ran: false, detail: 'Python 验算已取消。',
    });
  });
});

describe('compareMathematicalAnswers', () => {
  it('leaves non-finite math evaluator outcomes unknown instead of flagging a conflict', () => {
    expect(compareMathematicalAnswers('2(1+sqrt(2))', '2(1+sqrt(2))')).toBeNull();
    expect(answersEquivalent('2(1+sqrt(2))', '2(1+sqrt(2))')).toBe(true);
    expect(compareMathematicalAnswers('2(1+sqrt(2)) m', '2(1+sqrt(2)) m')).toBeNull();
  });
});

it('MAN-620 出题完整度按结构与图依赖核验，评阅不从量规散文补满分', async () => {
  const ok = { answerable: true, requiresDiagram: false }, req = { answerable: true, requiresDiagram: true };
  const r = (c?: unknown) => ({ experiment: null, decimal: null, premises: [], completeness: c });
  const cases = [
    ['已知 a=2，求 a+1。', r(ok)], ['Given a=2, find a+1.', r(ok)], ['如图仅举例，已知 x=3 求 2x。', r(ok)],
    ['求线段长。', r(req), { source: '<Stage><Line/></Stage>' }], ['求线段长。', r(req)], ['仅写结论。', r()],
    ['求 x。', r({ ...ok, sharedStemQuotes: ['缺'] })],
    ['求该值。', r({ ...ok, referents: [{ reference: '该值', antecedent: '缺' }] })],
  ] as const;
  expect([...cases.map(([p, raw, i]) => !rigorIssue(raw, p, false, i)), isSelfContainedPrompt('求 x=1')])
    .toEqual([true, true, true, true, false, false, false, false, false]);
  const img = { nodes: [{ kind: 'asset', media: 'image', assetId: 'missing' }] };
  const okImg = { nodes: [{ kind: 'asset', media: 'image', assetId: 'ok-img' }] };
  expect([
    rigorIssue(r(req), '求线段长。', false, img),
    rigorIssue(r(req), '求线段长。', false, img, new Set(['ok-img'])),
    rigorIssue(r(req), '求线段长。', false, okImg, new Set(['ok-img'])),
    rigorIssue(r(req), '求线段长。', false, { source: '<Card title="<Stage>">假图</Card>' }),
    rigorIssue(r(req), '求线段长。', false, { source: '<Stage>' }),
  ]).toEqual(['missing_diagram', 'missing_diagram', undefined, 'missing_diagram', 'missing_diagram']);
  const multiPrompt = '已知质量 m = 2 kg，\n初速度 v0 = 3 m/s，求该物体的动能。';
  const multiQuote = '已知质量 m = 2 kg，\n初速度 v0 = 3 m/s';
  const multiRigor = {
    experiment: null, decimal: null, premises: [multiQuote],
    completeness: {
      answerable: true, requiresDiagram: false, sharedStemQuotes: [multiQuote],
      referents: [{ reference: '该物体', antecedent: '质量 m = 2 kg，\n初速度 v0 = 3 m/s' }],
    },
  };
  const obPlan = await OnboardingSkill.finalize({ lastText: JSON.stringify({
    disciplines: [{ key: 'phy', title: '物理' }],
    concepts: [{ key: 'c1', subject: 'phy', title: '动能', summary: '动能' }],
    starterQuestions: [{
      key: 'q1', subject: 'phy', title: '动能计算', prompt: multiPrompt, answer: '9 J',
      conceptKeys: ['c1'], rigor: multiRigor,
    }],
  }) } as never, { profileText: '物理', currentDate: '2026-01-01', timeZone: 'UTC' });
  const maintCtx = {
    concepts: [{ id: 'c1', title: '动能' }], edges: [], recentSignals: [], currentDate: '2026-01-01',
  };
  const maint = MaintenanceSkill.parse({
    shouldAct: true, rationale: '补题',
    suggestedQuestions: [{
      conceptId: 'c1', prompt: multiPrompt, answer: '9 J', explanation: '0.5*2*9=9',
      rationale: '巩固', rigor: multiRigor,
    }],
  }, '', maintCtx, 'initial');
  expect([obPlan.starterQuestions[0]?.key, maint.suggestedQuestions?.[0]?.conceptId]).toEqual(['q1', 'c1']);
  expect(rigorIssue(
    { ...multiRigor, completeness: { ...multiRigor.completeness, sharedStemQuotes: ['编造条件\n不存在'] } },
    multiPrompt.replace('\n', ' '),
  )).toBe('missing_shared_stem');
  const chk = { criterion: '步', status: 'correct', reference: '对', quote: 'x=2', earned: 4, possible: 4 };
  mockChat(() => JSON.stringify({ verdict: 'correct', checks: [chk] }));
  const run = (rubric: string, maximum?: number) => assessWithAgent(
    { question: '解', answer: 'x=2', rubric, ...(maximum === undefined ? {} : { maximum }) }, deps,
  );
  expect([(await run('总分 10 分')).score, (await run('按步', 4)).score]).toEqual([undefined, { earned: 4, maximum: 4 }]);
  await expect(run('按步', 0)).rejects.toThrow();
});
